import * as THREE from "three/webgpu";

import type { World } from "../../core/world";
import type { Coords3 } from "../../types";
import { updateShownMatrixWorld } from "../../utils/shown-matrix-walk";

import {
  BudgetedDrain,
  BudgetedWorkOutcome,
  createBudgetedDrain,
} from "./frame-budget";
import { WantedVariant, WarmablePool, isWarmablePool } from "./pool-warmup";
import type { InPictureTest } from "./skinned-instance-pool";

/// A pool's per-frame advance. Pools whose own `update` takes other
/// arguments register with an adapter instead.
export type RosterUpdate = (
  deltaTime: number,
  renderer: THREE.Renderer,
) => void;

export type RosterPool = THREE.Object3D & {
  /** Own visibility for every instance mesh in this subtree. The roster
   * will skip the count walk while this is true. Updates still run. */
  readonly managesInstanceVisibility?: boolean;
  /** Leaves out of a picture what is not in it ({@link InstancedEntityRoster.cullTo}). */
  cullTo?(isInPicture: InPictureTest): void;
  dispose(): void;
};

export type UpdatingRosterPool = RosterPool & {
  update(deltaTime: number, renderer: THREE.Renderer): void;
};

export interface RosterWarmupOptions {
  /// Frame time one slice of the warmup may spend baking. A variant cannot
  /// be split, so a slice always bakes at least one and ends once the
  /// accumulated cost reaches this.
  budgetMs: number;
  /// Awaited before the drain starts, e.g. the catalog of cached atlases.
  before?: () => Promise<void>;
  /// Awaited after the drain empties and before `warm` resolves, e.g. the
  /// decodes of atlases restored from a cache.
  after?: () => Promise<void>;
  /// Asked with the key a pool will bake next (`peekNextVariantKey`); false
  /// ends the slice so the frame goes on without it, e.g. while a worker is
  /// still painting that variant's atlas. Unasked for pools without keys.
  isVariantReady?: (key: string) => boolean;
  /// The variants this world can hold, when that is not all of them: only
  /// these are baked, counted and waited for ({@link WantedVariant}). A game
  /// with hundreds of creatures otherwise bakes every one of them, and builds
  /// the shaders of every family, before a world with a dozen may be entered.
  isWanted?: WantedVariant;
}

export interface RosterWarmupStats {
  variantCount: number;
  variantTotal: number;
  bakeMs: number;
}

/**
 * Owns a game's instanced entity pools: adds them to the scene, advances
 * them every frame, bakes every variant during the load phase under a frame
 * budget, and disposes them together.
 *
 * The warmup is the point. Baking a variant the first time an entity of it
 * appears converts one loading stall into a hitch every time something new
 * walks into view, so the join flow awaits {@link warm} and the player is
 * held out of the world until the whole roster is baked. Pools take part by
 * implementing {@link WarmablePool}; a pool that does not is never warmed
 * and should report its on-demand builds through `noteLazyBake`.
 *
 * A warmed roster is mostly meshes with nothing in them yet, hidden until
 * an entity takes a slot. The scene's per-frame world-matrix walk passes
 * over whatever is hidden in here; a mesh's matrix is brought up to date by
 * the walk of the frame it is shown in.
 */
export class InstancedEntityRoster extends THREE.Group {
  private readonly entries: {
    pool: RosterPool;
    update: RosterUpdate | null;
  }[] = [];
  private warmablePools: (THREE.Object3D & WarmablePool)[] | null = null;
  private warmupIndex = 0;
  private warmupDrain: BudgetedDrain | null = null;
  private warmup: Promise<void> | null = null;
  private warmupBudgetMs = 0;
  private isVariantReady: ((key: string) => boolean) | null = null;
  private isWanted: WantedVariant | undefined;
  private resolveDrained: (() => void) | null = null;
  /// Variants the drain itself baked in the pool it is currently walking.
  /// A variant an arriving entity built on demand before the drain reached
  /// it is not in here - the drain skips it - which is why the count below
  /// is settled per pool from the pool's own roster size once it drains.
  private currentPoolBakedCount = 0;
  private drainedPoolVariantCount = 0;
  private warmupBakeMs = 0;
  protected isDisposed = false;
  private readonly meshWalk: THREE.Object3D[] = [];

  override updateMatrixWorld(force?: boolean): void {
    updateShownMatrixWorld(this, force === true);
  }

  /** Adds a pool whose `update(deltaTime, renderer)` advances it. */
  register<T extends UpdatingRosterPool>(pool: T): T;
  /** Adds a pool advanced by `update`, or not per frame at all when null. */
  register<T extends RosterPool>(pool: T, update: RosterUpdate | null): T;
  register<T extends RosterPool>(pool: T, update?: RosterUpdate | null): T {
    this.add(pool);
    const advance =
      update !== undefined
        ? update
        : (deltaTime: number, renderer: THREE.Renderer) =>
            (pool as unknown as UpdatingRosterPool).update(deltaTime, renderer);
    this.entries.push({ pool, update: advance });
    this.warmablePools = null;
    return pool;
  }

  /** Registered pools, in registration order. */
  get pools(): readonly RosterPool[] {
    return this.entries.map((entry) => entry.pool);
  }

  /**
   * Bakes every variant of every warmable pool (or, with
   * {@link RosterWarmupOptions.isWanted}, those the world wants), a slice
   * per frame, and resolves once the roster is complete. Calling it again
   * returns the same promise. Neither it nor its hooks' absence ever rejects
   * on its own.
   */
  warm(options: RosterWarmupOptions): Promise<void> {
    if (this.warmup) return this.warmup;
    this.warmupBudgetMs = options.budgetMs;
    this.isVariantReady = options.isVariantReady ?? null;
    this.isWanted = options.isWanted;
    const ready = options.before ? options.before() : Promise.resolve();
    this.warmup = ready
      .then(
        () =>
          new Promise<void>((resolve) => {
            if (this.isDisposed) {
              // Disposed while the hook was still pending: there is no
              // roster left to bake into, and nothing waits on the answer.
              resolve();
              return;
            }
            this.resolveDrained = resolve;
            this.startDrain();
          }),
      )
      .then(() => (options.after ? options.after() : undefined));
    return this.warmup;
  }

  /// Changes the warmup's slice budget, e.g. smaller while the join still
  /// reads the network and larger once only loading is left. Takes effect
  /// at once if the drain is running, else when it starts.
  setWarmupBudget(budgetMs: number): void {
    if (budgetMs === this.warmupBudgetMs) return;
    this.warmupBudgetMs = budgetMs;
    if (this.warmupDrain && this.resolveDrained && !this.isDisposed) {
      this.startDrain();
    }
  }

  private startDrain(): void {
    const resolve = this.resolveDrained;
    if (!resolve) return;
    this.warmupDrain?.cancel();
    this.warmupDrain = createBudgetedDrain(
      this.warmupBudgetMs,
      () => this.warmNextVariant(),
      () => {
        this.resolveDrained = null;
        resolve();
      },
    );
    this.warmupDrain.schedule();
  }

  /// What the warmup actually did, so a loading log can separate the cost of
  /// baking from the wall clock it was spread over.
  readWarmupStats(): RosterWarmupStats {
    return {
      variantCount: this.drainedPoolVariantCount + this.currentPoolBakedCount,
      variantTotal: this.getWarmablePools().reduce(
        (sum, pool) => sum + pool.warmableVariantCount(this.isWanted),
        0,
      ),
      bakeMs: Math.round(this.warmupBakeMs),
    };
  }

  update(deltaTime: number, renderer: THREE.Renderer): void {
    for (const entry of this.entries) {
      entry.update?.(deltaTime, renderer);
    }
    this.hideEmptyInstanceMeshes();
  }

  private readonly pictureMatrix = new THREE.Matrix4();
  private readonly pictureFrustum = new THREE.Frustum();
  private readonly bodySphere = new THREE.Sphere();
  private readonly bodyMin: Coords3 = [0, 0, 0];
  private readonly bodyMax: Coords3 = [0, 0, 0];
  private sight: Pick<World, "isBoxInSight"> | null = null;

  /**
   * Leaves out of the picture `camera` is about to draw every variant with
   * no living body in it, and, given the world, every variant whose bodies
   * its walls hide ({@link World.isBoxInSight}). Their shadows stay. Call
   * it before each picture, not once a frame: the answer is for one camera.
   * @example
   * world.addViewListener((camera) => roster.cullTo(camera, world));
   */
  cullTo(
    camera: THREE.Camera,
    sight: Pick<World, "isBoxInSight"> | null = null,
  ): void {
    this.sight = sight;
    this.pictureFrustum.setFromProjectionMatrix(
      this.pictureMatrix.multiplyMatrices(
        camera.projectionMatrix,
        camera.matrixWorldInverse,
      ),
      camera.coordinateSystem,
      camera.reversedDepth,
    );
    for (const { pool } of this.entries) pool.cullTo?.(this.isInPicture);
  }

  private readonly isInPicture: InPictureTest = (x, y, z, radius) => {
    const { bodyMax: max, bodyMin: min, bodySphere, sight } = this;
    bodySphere.center.set(x, y, z);
    bodySphere.radius = radius;
    if (!this.pictureFrustum.intersectsSphere(bodySphere)) return false;
    if (!sight) return true;
    min[0] = x - radius;
    min[1] = y - radius;
    min[2] = z - radius;
    max[0] = x + radius;
    max[1] = y + radius;
    max[2] = z + radius;
    return sight.isBoxInSight(min, max);
  };

  /**
   * Every pool that is a group, for the shadow passes. Derived from the
   * scene graph rather than listed by hand: a hand list once left three
   * families out, so they only ever cast the bind-pose silhouette of the
   * generic depth material.
   */
  listShadowCasterPools(): THREE.Group[] {
    const pools: THREE.Group[] = [];
    for (const child of this.children) {
      if ((child as THREE.Group).isGroup) pools.push(child as THREE.Group);
    }
    return pools;
  }

  dispose(): void {
    this.isDisposed = true;
    this.warmupDrain?.cancel();
    for (const entry of this.entries) entry.pool.dispose();
  }

  private getWarmablePools(): (THREE.Object3D & WarmablePool)[] {
    if (!this.warmablePools) {
      this.warmablePools = this.entries
        .map((entry) => entry.pool)
        .filter((pool): pool is RosterPool & WarmablePool =>
          isWarmablePool(pool),
        );
    }
    return this.warmablePools;
  }

  private warmNextVariant(): BudgetedWorkOutcome {
    const pools = this.getWarmablePools();
    while (this.warmupIndex < pools.length) {
      const pool = pools[this.warmupIndex];
      if (this.isVariantReady) {
        const key = pool.peekNextVariantKey?.(this.isWanted) ?? null;
        if (key !== null && !this.isVariantReady(key)) return "yield";
      }
      const startedAt = performance.now();
      if (pool.warmNextVariant(this.isWanted)) {
        this.currentPoolBakedCount += 1;
        this.warmupBakeMs += performance.now() - startedAt;
        return "worked";
      }
      // Nothing left in this pool means every variant it advertises is
      // warm, including any an arriving entity built before the drain got
      // there; the meter counts the pool's roster, not the drain's bakes.
      this.drainedPoolVariantCount += pool.warmableVariantCount(this.isWanted);
      this.currentPoolBakedCount = 0;
      this.warmupIndex += 1;
    }
    return "exhausted";
  }

  /**
   * Warmup bakes every variant so the first live spawn does not hitch, which
   * leaves many InstancedMeshes in the graph at count 0. three.js still walks
   * those for frustum culling and the shadow pass, so an empty mesh is not
   * free. Hide them until a slot is actually allocated.
   */
  private hideEmptyInstanceMeshes(): void {
    const stack = this.meshWalk;
    const pools = this.children;
    for (let i = 0; i < pools.length; i++) {
      const pool = pools[i] as RosterPool;
      if (!pool.managesInstanceVisibility) stack.push(pool);
    }
    while (stack.length > 0) {
      const node = stack.pop() as THREE.Object3D;
      const instanced = node as THREE.InstancedMesh;
      if (instanced.isInstancedMesh) {
        const isShown = instanced.count > 0;
        if (instanced.visible !== isShown) instanced.visible = isShown;
      }
      const children = node.children;
      for (let i = 0; i < children.length; i++) stack.push(children[i]);
    }
  }
}
