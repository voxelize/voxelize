import assert from "node:assert/strict";

import * as THREE from "three/webgpu";
import { afterEach, beforeEach, describe, it } from "vitest";

import { InstancedEntityRoster } from "./instanced-entity-roster";
import {
  type WantedVariant,
  warmNextRosterEntry,
  warmableRosterCount,
} from "./pool-warmup";

/// A pool with a roster of variants, each "baked" by marking it warm.
class FakePool extends THREE.Group {
  readonly warm = new Set<string>();
  readonly updates: number[] = [];
  isDisposed = false;
  readonly mesh: THREE.InstancedMesh;

  constructor(
    readonly variants: readonly string[],
    readonly hasBabies = false,
    readonly family = "walker",
  ) {
    super();
    this.mesh = new THREE.InstancedMesh(
      new THREE.BufferGeometry(),
      new THREE.MeshBasicNodeMaterial(),
      4,
    );
    this.mesh.count = 0;
    this.add(this.mesh);
  }

  warmNextVariant(isWanted?: WantedVariant): boolean {
    return warmNextRosterEntry(
      this.variants,
      this.hasBabies,
      (type, baby) =>
        this.warm.has(`${type}:${baby}`) ||
        isWanted?.(this.family, type, baby) === false,
      (type, baby) => this.warm.add(`${type}:${baby}`),
    );
  }

  warmableVariantCount(isWanted?: WantedVariant): number {
    return warmableRosterCount(
      this.variants,
      this.hasBabies,
      isWanted && ((type, baby) => isWanted(this.family, type, baby)),
    );
  }

  update(deltaTime: number): void {
    this.updates.push(deltaTime);
  }

  dispose(): void {
    this.isDisposed = true;
  }
}

class RendererOnlyPool extends THREE.Group {
  readonly renderers: unknown[] = [];
  update(renderer: THREE.Renderer): void {
    this.renderers.push(renderer);
  }
  dispose(): void {}
}

const frames: FrameRequestCallback[] = [];
const renderer = {} as THREE.Renderer;

beforeEach(() => {
  frames.length = 0;
  globalThis.requestAnimationFrame = (callback) => frames.push(callback);
  globalThis.cancelAnimationFrame = () => {};
});

afterEach(() => {
  frames.length = 0;
});

async function drainFrames(): Promise<void> {
  for (let guard = 0; guard < 100 && frames.length > 0; guard++) {
    frames.shift()?.(0);
    await Promise.resolve();
  }
}

describe("InstancedEntityRoster", () => {
  it("warms every variant of every warmable pool in registration order", async () => {
    const roster = new InstancedEntityRoster();
    const walkers = roster.register(new FakePool(["tall", "short"], true));
    const swimmers = roster.register(new FakePool(["striped"]));
    const order: string[] = [];

    const done = roster.warm({
      budgetMs: 1000,
      before: async () => void order.push("before"),
      after: async () => void order.push("after"),
    });
    await Promise.resolve();
    await drainFrames();
    await done;

    assert.deepEqual(
      [...walkers.warm],
      ["tall:false", "tall:true", "short:false", "short:true"],
    );
    assert.deepEqual([...swimmers.warm], ["striped:false"]);
    assert.deepEqual(order, ["before", "after"]);
    assert.deepEqual(roster.readWarmupStats().variantCount, 5);
    assert.deepEqual(roster.readWarmupStats().variantTotal, 5);
    assert.equal(roster.warm({ budgetMs: 1 }), done);
  });

  it("bakes, counts and waits for only the variants a world wants", async () => {
    const roster = new InstancedEntityRoster();
    const walkers = roster.register(new FakePool(["tall", "short"], true));
    const swimmers = roster.register(new FakePool(["striped"], false, "fish"));
    const asked: string[] = [];

    const done = roster.warm({
      budgetMs: 1000,
      isWanted: (family, variant, isBaby) => {
        asked.push(family);
        return family === "walker" && (variant === "short" || !isBaby);
      },
    });
    assert.equal(roster.readWarmupStats().variantTotal, 3);
    await Promise.resolve();
    await drainFrames();
    await done;

    assert.deepEqual(
      [...walkers.warm],
      ["tall:false", "short:false", "short:true"],
    );
    assert.deepEqual([...swimmers.warm], []);
    assert.deepEqual(new Set(asked), new Set(["walker", "fish"]));
    assert.equal(roster.readWarmupStats().variantCount, 3);
  });

  it("counts a variant built on demand before the drain reached it", async () => {
    const roster = new InstancedEntityRoster();
    const pool = roster.register(new FakePool(["tall", "short"]));
    pool.warm.add("short:false");

    const done = roster.warm({ budgetMs: 1000 });
    await Promise.resolve();
    await drainFrames();
    await done;

    assert.equal(roster.readWarmupStats().variantCount, 2);
  });

  it("advances each pool with its own update signature and hides empty meshes", () => {
    const roster = new InstancedEntityRoster();
    const walkers = roster.register(new FakePool(["tall"]));
    const odd = roster.register(new RendererOnlyPool(), (_, r) =>
      odd.update(r),
    );

    roster.update(0.016, renderer);
    assert.deepEqual(walkers.updates, [0.016]);
    assert.deepEqual(odd.renderers, [renderer]);
    assert.equal(walkers.mesh.visible, false);

    walkers.mesh.count = 1;
    roster.update(0.016, renderer);
    assert.equal(walkers.mesh.visible, true);
  });

  it("leaves a hidden mesh out of the world-matrix walk until it is shown", () => {
    const roster = new InstancedEntityRoster();
    const pool = roster.register(new FakePool(["a"]));
    const scene = new THREE.Scene();
    scene.add(roster);
    const renderer = {} as THREE.Renderer;

    // Empty, so the roster hides it; moving it is not seen by the walk.
    roster.update(0.016, renderer);
    assert.equal(pool.mesh.visible, false);
    pool.mesh.position.set(3, 0, 0);
    scene.updateMatrixWorld();
    assert.equal(pool.mesh.matrixWorld.elements[12], 0);

    // The frame an entity takes a slot, the same walk brings it up to date.
    pool.mesh.count = 1;
    roster.update(0.016, renderer);
    scene.updateMatrixWorld();
    assert.equal(pool.mesh.matrixWorld.elements[12], 3);

    // A shown mesh is walked every frame, as anywhere in a scene.
    pool.mesh.position.set(5, 0, 0);
    scene.updateMatrixWorld();
    assert.equal(pool.mesh.matrixWorld.elements[12], 5);
  });

  it("recomputes a mesh whose pool moved while it was hidden", () => {
    const roster = new InstancedEntityRoster();
    const pool = roster.register(new FakePool(["a"]));
    pool.mesh.matrixAutoUpdate = false;
    const scene = new THREE.Scene();
    scene.add(roster);
    const renderer = {} as THREE.Renderer;
    roster.update(0.016, renderer);
    scene.updateMatrixWorld();

    pool.position.set(0, 7, 0);
    scene.updateMatrixWorld();
    assert.equal(pool.mesh.matrixWorld.elements[13], 0);

    // The pool holds still from here; the mesh must still catch up.
    pool.matrixAutoUpdate = false;
    pool.mesh.count = 1;
    roster.update(0.016, renderer);
    scene.updateMatrixWorld();
    assert.equal(pool.mesh.matrixWorld.elements[13], 7);
  });

  it("keeps a pool part's own matrix walk", () => {
    class OwnWalk extends THREE.Group {
      walks = 0;
      override updateMatrixWorld(force?: boolean): void {
        this.walks += 1;
        super.updateMatrixWorld(force);
      }
    }
    const roster = new InstancedEntityRoster();
    const pool = roster.register(new FakePool(["a"]));
    const part = new OwnWalk();
    const leaf = new THREE.Object3D();
    leaf.position.set(0, 0, 2);
    part.add(leaf);
    pool.add(part);
    const scene = new THREE.Scene();
    scene.add(roster);

    scene.updateMatrixWorld();
    assert.equal(part.walks, 1);
    assert.equal(leaf.matrixWorld.elements[14], 2);

    part.visible = false;
    scene.updateMatrixWorld();
    assert.equal(part.walks, 1);
  });

  it("disposes every pool and resolves a warmup that never got to start", async () => {
    const roster = new InstancedEntityRoster();
    const pool = roster.register(new FakePool(["tall"]));
    let release = () => {};
    const done = roster.warm({
      budgetMs: 1000,
      before: () => new Promise<void>((resolve) => (release = resolve)),
    });
    roster.dispose();
    release();
    await done;

    assert.equal(pool.isDisposed, true);
    assert.equal(pool.warm.size, 0);
    assert.deepEqual(roster.listShadowCasterPools(), [pool]);
  });

  it("yields a slice while the next variant is not ready, then bakes it", async () => {
    class KeyedPool extends FakePool {
      peekNextVariantKey(): string | null {
        const next = this.variants.find(
          (type) => !this.warm.has(`${type}:false`),
        );
        return next ?? null;
      }
    }
    const pool = new KeyedPool(["a", "b"]);
    const roster = new InstancedEntityRoster();
    roster.register(pool);
    const ready = new Set(["a"]);
    const warmed = roster.warm({
      budgetMs: 1000,
      isVariantReady: (key) => ready.has(key),
    });
    await Promise.resolve();
    frames.shift()?.(0);
    await Promise.resolve();
    assert.deepEqual([...pool.warm], ["a:false"], "b waits for its asset");
    ready.add("b");
    roster.setWarmupBudget(500);
    await drainFrames();
    await warmed;
    assert.deepEqual([...pool.warm], ["a:false", "b:false"]);
  });
});
