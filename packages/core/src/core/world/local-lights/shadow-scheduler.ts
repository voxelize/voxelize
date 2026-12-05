import { vec4 } from "three/tsl";
import {
  Box3,
  Group,
  NodeMaterial,
  Object3D,
  PerspectiveCamera,
  Scene,
  Renderer,
} from "three/webgpu";
import type { Material, Mesh } from "three/webgpu";

import { boundsIntersectSphere } from "../dynamic-caster-bounds";
import { ScissoredDepthClear } from "../scissored-depth-clear";
import { BorrowedCasterScene, markShadowView } from "../shadow-casters";

import {
  LIGHT_FLAG_SHADOW_REQUEST,
  LIGHT_FLAG_FIXTURE_SHADOW,
  LIGHT_FLAG_STATIC,
  LIGHT_SHAPE_SPOT,
  LightSourceRegistry,
} from "./registry";
import {
  LocalShadowAtlas,
  orientPointFaceCamera,
  orientSpotCamera,
  POINT_FACE_GUARD_TAN_HALF,
  SHADOW_FACE_FORWARD,
  SPOT_GUARD_SCALE,
} from "./shadow-atlas";
import { ShadowFrameLedger } from "./shadow-ledger";
import { defaultLocalLightsOptions, LocalLightStats } from "./types";

const LUMA_R = 0.2126;
const LUMA_G = 0.7152;
const LUMA_B = 0.0722;

/** All six cube faces present. */
const FULL_FACE_MASK = 0b111111;

/** Conservative world-space radius of an entity caster, in blocks. */
const ENTITY_CASTER_RADIUS = 1.6;

/**
 * A caster whose body holds its light casts nothing in that light: seen from
 * inside a player's legs (standing on a torch), the body fills whole cube
 * faces and throws giant blown-up shadows across the walls and ceiling. The
 * body's bounds count with this margin (blocks), so a light brushing a hip
 * or a shoulder lets go too; at that range a shadow is all smear anyway.
 */
const LIGHT_INSIDE_CASTER_MARGIN = 0.25;
/** Only entities whose origin is this close (blocks) get their bounds read. */
const LIGHT_INSIDE_CASTER_REACH = 3;

/** Anchor movement (blocks) beyond which a moving light's maps are stale. */
const MOVE_EPSILON = 0.01;

/**
 * Shadow cameras start half a block out: a light sits in its emitter's own
 * cell, and a 90-degree face clipped there loses exactly that cell. Its
 * own model (a lamp's base, a torch's stick) cannot shade the light it
 * holds; at a quarter block a hanging lamp stamped its base's shadow on
 * the floor below it. Nothing nearer could occlude anything lit anyway: a
 * neighbouring block's face sits on the cell's boundary.
 */
const SHADOW_NEAR = 0.5;

/**
 * The near plane of a fixture-shadowed light (`fixtureShadow`, while the
 * world's `renderEffects.fixtureShadows` is on; experimental): a fixture's
 * cap and bars past it could occlude the light they hold. Not effective on
 * a lamp whose caps sit flush on its core (0.14 block from its centre):
 * clipped here, and a point light's shadow of them would be far too wide
 * (the glass and light docs page). The shading takes a near plane under
 * `SHADOW_NEAR` as a fixture's and adds eight taps.
 */
export const FIXTURE_SHADOW_NEAR = 0.2;

/** Scratch views for the face-render camera calls; zero per-face allocation. */
const pointViewScratch = {
  light: [0, 0, 0] as [number, number, number],
  face: 0,
  tanHalf: 0,
  near: SHADOW_NEAR,
  far: 1,
};
const spotViewScratch = {
  light: [0, 0, 0] as [number, number, number],
  direction: [0, 0, 0] as [number, number, number],
  tanHalf: 0,
  near: SHADOW_NEAR,
  far: 1,
};

export type ShadowInvalidationCause =
  | "blockEdit"
  | "chunkMeshed"
  | "eviction"
  | "tierChange"
  | "manualRegion"
  | "lightMoved"
  | "lightRotated"
  | "incompleteDraw";

export interface ShadowInvalidationEntry {
  frame: number;
  slot: number;
  cause: ShadowInvalidationCause;
}

/** Packed per-record shadow data destined for texels 4–5 of the light row. */
export interface ShadowTexelRecord {
  slot: number;
  staticMask: number;
  dynamicMask: number;
  near: number;
  far: number;
  tanHalf: number;
  /** 0..1: how much of the shadow shows while it fades in or out. */
  weight: number;
}

interface ShadowSlot {
  /** Registry slot index of the owner, or -1 when empty. */
  index: number;
  /** Where its faces start: `SHADOW_NEAR`, or a fixture's nearer plane. */
  near: number;
  generation: number;
  /** Anchor position the cached static faces were rendered from. */
  x: number;
  y: number;
  z: number;
  far: number;
  tanHalf: number;
  isSpot: boolean;
  /** Spot only: cone direction and outer cosine the cached faces were aimed
   * with, so a rotated or re-angled cone re-renders instead of sampling a
   * map that still points the old way. */
  dirX: number;
  dirY: number;
  dirZ: number;
  cosOuter: number;
  /** The owning light mutates position (held/orbit lights). */
  isMovingLight: boolean;
  /** Mount-aware faces this light may ever render (bitmask). */
  allowedMask: number;
  /** Static faces whose cached content is valid and sampleable. */
  staticMask: number;
  /** Static faces queued for a (re-)render, drained through the ledger. */
  staticPending: number;
  /** Dynamic overlay faces holding casters as of the last overlay pass. */
  dynamicMask: number;
  /**
   * Fingerprint of each face's caster arrangement as of its last overlay
   * render: quantized caster positions folded with the light anchor. A face
   * whose casters have not moved re-serves its existing overlay cell instead
   * of re-rendering — idle creatures beside a torch otherwise re-render the
   * full overlay budget every frame forever.
   */
  overlayHashes: Int32Array;
  /**
   * 0..1 share of the shadow shown: it rises once every face the light may
   * render has a map, and falls before the slot changes hands, so a torch's
   * shadows fade rather than appear face by face or vanish in one frame.
   */
  shadowWeight: number;
  /** Fading out, to be handed to `successor` once the weight reaches 0. */
  isRetiring: boolean;
  successor: number;
  successorGeneration: number;
}

/**
 * The L3 tier: decides which clustered lights earn a shadow slot (with
 * eviction hysteresis so orbiting the camera does not thrash the atlas),
 * owns the cached-static / dynamic-overlay face state machine per slot, and
 * renders the faces the {@link ShadowFrameLedger} grants each frame.
 *
 * A frame with zero shadow slots costs one integer compare in `update` and
 * an early return in `render`.
 */
export class LocalShadowScheduler {
  readonly atlas: LocalShadowAtlas;

  /** Ring buffer of the most recent invalidations, for the debug HUD. */
  readonly invalidationLog: ShadowInvalidationEntry[] = [];

  private readonly registry: LightSourceRegistry;
  private readonly slots: ShadowSlot[] = [];
  private maxSlots: number;
  private faceCostUnits: number;
  private evictionRatio: number;
  private evictionFrames: number;

  /** getIsOpaqueAt hook, wired by the world; null skips mount awareness. */
  getIsOpaqueAt: ((vx: number, vy: number, vz: number) => boolean) | null =
    null;

  /** Called whenever packed shadow texels must be rewritten. */
  onShadowDataChanged: (() => void) | null = null;

  private frame = 0;
  private challengerIndex = -1;
  private challengerGeneration = 0;
  private challengerFrames = 0;

  private readonly depthMaterial: NodeMaterial;
  private readonly faceCamera = markShadowView(new PerspectiveCamera());
  private readonly casterBatch = new BorrowedCasterScene();
  /** Clears one atlas cell: a WebGPU clear would wipe the whole atlas. */
  private readonly cellClear = new ScissoredDepthClear();
  private readonly borrowedCasters: Object3D[] = [];
  /**
   * Each entity's world bounds, read at most once per shadow frame (and only
   * for an entity right beside a light), for {@link bodyHoldsLight}.
   */
  private readonly bodyBounds = new WeakMap<
    Object3D,
    { frame: number; box: Box3 }
  >();
  private bodyFrame = 0;
  private readonly hiddenObjects: { object: Object3D; visible: boolean }[] = [];
  private readonly poolMaterialSwaps: {
    mesh: Mesh;
    material: Material | Material[];
  }[] = [];
  private readonly viewportScratch: [number, number, number] = [0, 0, 0];

  /** Overlay-owned casters hidden for the duration of a world-cell render. */
  private readonly worldPassHidden: Object3D[] = [];

  /**
   * Static world geometry near one light, borrowed for its world-cell depth
   * renders so a 13-block torch never pays a traversal of the whole scene
   * graph.
   */
  private readonly worldCellCasters = new BorrowedCasterScene();
  private readonly worldCellRoots: Object3D[] = [];
  /** What a load warmup compiles the casters' depth draws through. */
  private readonly warmupCasters = new BorrowedCasterScene();

  /** Per-slot pool subset scratch; rebuilt for each slot that renders. */
  private readonly slotPoolsScratch: Group[] = [];

  /**
   * Static caster collection hook, wired by the world: append every world
   * root (chunk group, region arena page) whose geometry can occlude a
   * light at `(x, y, z)`
   * with range `radius` to `out`. Null falls back to rendering the whole
   * scene per face, which stays correct but pays full-graph traversal.
   */
  getStaticCasterRoots:
    | ((
        x: number,
        y: number,
        z: number,
        radius: number,
        out: Object3D[],
      ) => void)
    | null = null;

  /** Scratch for per-frame candidate scoring; no per-frame allocation. */
  private readonly candidateScores: Float64Array;
  private readonly candidateIndices: Uint32Array;
  private readonly candidateOrder: Uint32Array;

  private statsEvictions = 0;
  private statsInvalidations = 0;
  private cachedSlotFrames = 0;
  private activeSlotFrames = 0;

  private readonly shadowFadeMs: number;
  private readonly now: () => number;
  private lastUpdateAt = Number.NaN;
  /** Reused by recordForIndex: callers read it at once and keep nothing. */
  private readonly recordScratch: ShadowTexelRecord = {
    slot: -1,
    staticMask: 0,
    dynamicMask: 0,
    near: SHADOW_NEAR,
    far: 1,
    tanHalf: POINT_FACE_GUARD_TAN_HALF,
    weight: 0,
  };

  constructor(
    registry: LightSourceRegistry,
    options: {
      maxShadowedLights: number;
      shadowAtlasSize: number;
      shadowSlotSize: number;
      shadowEvictionHysteresis: { ratio: number; frames: number };
      shadowFadeMs?: number;
      /** Clock for the shadow fades; tests inject one. */
      now?: () => number;
    },
  ) {
    this.registry = registry;
    this.shadowFadeMs =
      options.shadowFadeMs ?? defaultLocalLightsOptions.shadowFadeMs;
    this.now = options.now ?? (() => performance.now());
    this.atlas = new LocalShadowAtlas(
      options.shadowAtlasSize,
      options.shadowSlotSize,
    );
    this.maxSlots = Math.min(
      options.maxShadowedLights,
      this.atlas.capacitySlots,
    );
    this.faceCostUnits = Math.max((options.shadowSlotSize / 256) ** 2, 1);
    this.evictionRatio = options.shadowEvictionHysteresis.ratio;
    this.evictionFrames = options.shadowEvictionHysteresis.frames;

    for (let s = 0; s < this.maxSlots; s++) this.slots.push(makeEmptySlot());

    // Depth alone: the shading reads the atlas's depth texture.
    this.depthMaterial = new NodeMaterial();
    this.depthMaterial.name = "voxelize-local-shadow-depth";
    this.depthMaterial.fragmentNode = vec4(0);
    this.depthMaterial.colorWrite = false;
    this.depthMaterial.fog = false;

    this.candidateScores = new Float64Array(registry.capacity);
    this.candidateIndices = new Uint32Array(registry.capacity);
    this.candidateOrder = new Uint32Array(registry.capacity);
  }

  get activeSlotCount(): number {
    let count = 0;
    for (const slot of this.slots) if (slot.index >= 0) count++;
    return count;
  }

  get slotCapacity(): number {
    return this.maxSlots;
  }

  /**
   * Quality-tier change: new caps and atlas geometry. Every cached map is
   * dropped (the atlas may have been reallocated at a new size).
   */
  setTierCaps(
    maxShadowedLights: number,
    atlasSize: number,
    slotSize: number,
  ): void {
    // Idempotent on identical caps: re-applying the current tier (a
    // settings screen "apply", a world re-init on the same quality) must
    // not wipe every cached shadow map for nothing. Only an actual change
    // of atlas geometry or slot count invalidates.
    const atlasUnchanged =
      atlasSize === this.atlas.size && slotSize === this.atlas.cellSize;
    this.atlas.resize(atlasSize, slotSize);
    this.faceCostUnits = Math.max((slotSize / 256) ** 2, 1);
    const newMax = Math.min(maxShadowedLights, this.atlas.capacitySlots);
    if (atlasUnchanged && newMax === this.maxSlots) return;
    // Invalidate while the outgoing holders are still registered: the
    // texel rewrite must see them to clear their packed shadow claims.
    // Rebuilding the slot array first would make this a no-op (empty
    // slots look like "nothing to invalidate"), leaving a slot-count-only
    // change — high↔medium share one atlas geometry — with stale claims
    // packed against a still-bound atlas until the next selection pack.
    this.invalidateAll("tierChange");
    if (newMax !== this.maxSlots) {
      this.maxSlots = newMax;
      this.slots.length = 0;
      for (let s = 0; s < newMax; s++) this.slots.push(makeEmptySlot());
    }
  }

  /** Whether fixture-shadowed lights draw their own fixture (`fixtureShadows`). */
  private isFixtureShadowOn = false;

  private nearOf(flags: number): number {
    return this.isFixtureShadowOn && (flags & LIGHT_FLAG_FIXTURE_SHADOW) !== 0
      ? FIXTURE_SHADOW_NEAR
      : SHADOW_NEAR;
  }

  /**
   * Turns fixture shadows on or off (`renderEffects.fixtureShadows`): a
   * fixture-shadowed light's faces then start just outside its core and
   * are drawn again; every other light is untouched.
   */
  setFixtureShadows(isOn: boolean): void {
    if (this.isFixtureShadowOn === isOn) return;
    this.isFixtureShadowOn = isOn;
    const { flags } = this.registry;
    for (const slot of this.slots) {
      if (slot.index < 0) continue;
      const near = this.nearOf(flags[slot.index]);
      if (near === slot.near) continue;
      slot.near = near;
      slot.staticMask = 0;
      slot.dynamicMask = 0;
      slot.staticPending = slot.allowedMask;
      slot.overlayHashes.fill(0);
    }
    this.onShadowDataChanged?.();
  }

  invalidateAll(cause: ShadowInvalidationCause): void {
    let changed = false;
    for (let s = 0; s < this.slots.length; s++) {
      const slot = this.slots[s];
      if (slot.index < 0) continue;
      slot.staticMask = 0;
      slot.dynamicMask = 0;
      slot.staticPending = slot.allowedMask;
      // The atlas itself is gone: the shadow fades back in once re-rendered.
      slot.shadowWeight = 0;
      this.logInvalidation(s, cause);
      changed = true;
    }
    if (changed) this.onShadowDataChanged?.();
  }

  /**
   * A voxel changed. Cached static maps of every slot whose range sphere
   * intersects the edited voxel re-render through the FIFO; edits outside
   * every range cost one AABB test per active slot.
   */
  notifyBlockEdit(vx: number, vy: number, vz: number): void {
    this.invalidateBox(vx, vy, vz, vx + 1, vy + 1, vz + 1, "blockEdit");
  }

  /** Public API: invalidate every cached map intersecting a world region. */
  invalidateRegion(region: {
    min: [number, number, number];
    max: [number, number, number];
  }): void {
    const { min, max } = region;
    this.invalidateBox(
      min[0],
      min[1],
      min[2],
      max[0],
      max[1],
      max[2],
      "manualRegion",
    );
  }

  /**
   * A chunk's mesh (re-)built. Cached maps that reach into the chunk baked
   * whatever geometry existed at render time; streaming in late meshes must
   * refresh them or lights shine through terrain that "wasn't there yet".
   */
  notifyChunkMeshed(area: {
    minX: number;
    minZ: number;
    maxX: number;
    maxZ: number;
    maxHeight: number;
  }): void {
    this.invalidateBox(
      area.minX,
      0,
      area.minZ,
      area.maxX,
      area.maxHeight,
      area.maxZ,
      "chunkMeshed",
    );
  }

  private invalidateBox(
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
    cause: ShadowInvalidationCause,
  ): void {
    let changed = false;
    for (let s = 0; s < this.slots.length; s++) {
      const slot = this.slots[s];
      if (slot.index < 0) continue;
      const dx = Math.max(minX - slot.x, 0, slot.x - maxX);
      const dy = Math.max(minY - slot.y, 0, slot.y - maxY);
      const dz = Math.max(minZ - slot.z, 0, slot.z - maxZ);
      if (dx * dx + dy * dy + dz * dz > slot.far * slot.far) continue;
      // The stale map is this same light's, a few blocks of geometry out of
      // date at worst, and it keeps sampling until the re-render replaces
      // it. Blanking it lights every shadowed corner of the room until the
      // budgeted FIFO gets round to it — a flash on every nearby remesh.
      slot.staticPending = slot.allowedMask;
      this.logInvalidation(s, cause);
      this.statsInvalidations++;
      changed = true;
    }
    if (changed) this.onShadowDataChanged?.();
  }

  /**
   * Reconcile shadow slots against the clustered selection. Runs every
   * frame; the scoring loop is O(clustered ≤ 255) and the whole pass is a
   * no-op micro-loop when nothing shadow-requesting is selected.
   */
  update(
    selectedIndices: Uint32Array,
    selectedCount: number,
    cameraX: number,
    cameraY: number,
    cameraZ: number,
    stats: LocalLightStats,
    /**
     * Lights still rendered while they fade out of the clustered set: a
     * holder among them keeps its slot (and its shadow) until it is gone,
     * but they never take or challenge for one.
     */
    retainedIndices?: Uint32Array,
    retainedCount = 0,
  ): void {
    this.frame++;
    const registry = this.registry;
    const { positions, ranges, colors, intensities, priorityBiases, flags } =
      registry;

    // 1. Score the shadow-requesting subset of the clustered selection.
    let candidateCount = 0;
    for (let rank = 0; rank < selectedCount; rank++) {
      const i = selectedIndices[rank];
      if ((flags[i] & LIGHT_FLAG_SHADOW_REQUEST) === 0) continue;
      const dx = positions[i * 3] - cameraX;
      const dy = positions[i * 3 + 1] - cameraY;
      const dz = positions[i * 3 + 2] - cameraZ;
      const d2 = dx * dx + dy * dy + dz * dz;
      const luma =
        intensities[i] *
        (colors[i * 3] * LUMA_R +
          colors[i * 3 + 1] * LUMA_G +
          colors[i * 3 + 2] * LUMA_B);
      const range = ranges[i];
      this.candidateIndices[candidateCount] = i;
      this.candidateScores[candidateCount] =
        (luma * range * range) / Math.max(d2, 1) + priorityBiases[i];
      candidateCount++;
    }

    let changed = false;

    // 2. Drop holders that died, left the clustered set, or lost the flag.
    for (let s = 0; s < this.slots.length; s++) {
      const slot = this.slots[s];
      if (slot.index < 0) continue;
      const isAlive =
        registry.generationAt(slot.index) === slot.generation &&
        registry.isEnabledAt(slot.index);
      let isCandidate = false;
      if (isAlive) {
        for (let c = 0; c < candidateCount; c++) {
          if (this.candidateIndices[c] === slot.index) {
            isCandidate = true;
            break;
          }
        }
        for (let r = 0; !isCandidate && r < retainedCount; r++) {
          if (retainedIndices?.[r] === slot.index) isCandidate = true;
        }
      }
      if (!isCandidate) {
        this.releaseSlot(s);
        changed = true;
      }
    }

    if (candidateCount > 0 || this.activeSlotCount > 0) {
      changed = this.reconcileSelection(candidateCount) || changed;
      changed = this.refreshSlotGeometry() || changed;
    }
    changed = this.advanceShadowFades(candidateCount) || changed;

    if (changed) this.onShadowDataChanged?.();

    for (const slot of this.slots) {
      if (slot.index < 0) continue;
      this.activeSlotFrames++;
      if (!slot.isMovingLight && slot.staticPending === 0) {
        this.cachedSlotFrames++;
      }
    }

    stats.shadowed = this.activeSlotCount;
    stats.atlasEvictions = this.statsEvictions;
    stats.shadowInvalidations = this.statsInvalidations;
    stats.atlasOccupancy =
      this.maxSlots === 0 ? 0 : this.activeSlotCount / this.maxSlots;
    stats.shadowCacheHitRate =
      this.activeSlotFrames === 0
        ? 1
        : this.cachedSlotFrames / this.activeSlotFrames;
  }

  /** Restart the cache-hit measurement window (benchmark harnesses). */
  resetCacheCounters(): void {
    this.cachedSlotFrames = 0;
    this.activeSlotFrames = 0;
  }

  /**
   * Fill empty slots in score order; evict only through sustained-challenger
   * hysteresis so selection jitter never thrashes cached maps.
   */
  private reconcileSelection(candidateCount: number): boolean {
    let changed = false;

    // Highest-score-first candidate order (insertion sort into preallocated
    // scratch — candidate counts are tiny); ties break on lower slot index,
    // matching the clustered selection's rule.
    const order = this.candidateOrder;
    const scores = this.candidateScores;
    const indices = this.candidateIndices;
    for (let c = 0; c < candidateCount; c++) {
      let insert = c;
      while (insert > 0) {
        const previous = order[insert - 1];
        const isWorse =
          scores[previous] < scores[c] ||
          (scores[previous] === scores[c] && indices[previous] > indices[c]);
        if (!isWorse) break;
        order[insert] = previous;
        insert--;
      }
      order[insert] = c;
    }

    // Fill empty slots immediately — hysteresis guards eviction, not entry.
    for (let o = 0; o < candidateCount; o++) {
      const index = indices[order[o]];
      if (this.holderSlotOf(index) >= 0) continue;
      let empty = -1;
      for (let s = 0; s < this.slots.length; s++) {
        if (this.slots[s].index < 0) {
          empty = s;
          break;
        }
      }
      if (empty < 0) break;
      this.assignSlot(empty, index);
      changed = true;
    }

    // One handover at a time: while a holder fades out for its successor,
    // nobody else is challenged.
    for (let s = 0; s < this.slots.length; s++) {
      if (this.slots[s].index >= 0 && this.slots[s].isRetiring) {
        return changed;
      }
    }

    // Eviction: the single best unheld candidate challenges the weakest
    // holder; it must out-score it by `ratio` for `frames` consecutive
    // frames before the swap happens.
    let weakestSlot = -1;
    let weakestScore = Infinity;
    for (let s = 0; s < this.slots.length; s++) {
      const slot = this.slots[s];
      if (slot.index < 0) continue;
      let score = 0;
      for (let c = 0; c < candidateCount; c++) {
        if (this.candidateIndices[c] === slot.index) {
          score = this.candidateScores[c];
          break;
        }
      }
      if (score < weakestScore) {
        weakestScore = score;
        weakestSlot = s;
      }
    }

    let challenger = -1;
    let challengerScore = 0;
    for (let o = 0; o < candidateCount; o++) {
      const index = indices[order[o]];
      if (this.holderSlotOf(index) < 0) {
        challenger = index;
        challengerScore = scores[order[o]];
        break;
      }
    }

    if (
      challenger >= 0 &&
      weakestSlot >= 0 &&
      challengerScore > weakestScore * this.evictionRatio
    ) {
      const generation = this.registry.generationAt(challenger);
      if (
        challenger === this.challengerIndex &&
        generation === this.challengerGeneration
      ) {
        this.challengerFrames++;
      } else {
        this.challengerIndex = challenger;
        this.challengerGeneration = generation;
        this.challengerFrames = 1;
      }
      if (this.challengerFrames >= this.evictionFrames) {
        // The holder's shadow fades out first; advanceShadowFades hands
        // the slot over once it is gone.
        const slot = this.slots[weakestSlot];
        slot.isRetiring = true;
        slot.successor = challenger;
        slot.successorGeneration = generation;
        this.challengerIndex = -1;
        this.challengerFrames = 0;
        changed = true;
      }
    } else {
      this.challengerIndex = -1;
      this.challengerFrames = 0;
    }

    return changed;
  }

  /**
   * One frame of shadow fades: a holder whose faces all exist fades its
   * shadow in; a retiring holder fades out and then hands its slot to the
   * challenger that won it (if that light still wants one).
   */
  private advanceShadowFades(candidateCount: number): boolean {
    const now = this.now();
    const elapsed = Number.isFinite(this.lastUpdateAt)
      ? Math.max(now - this.lastUpdateAt, 0)
      : 0;
    this.lastUpdateAt = now;
    const step = this.shadowFadeMs > 0 ? elapsed / this.shadowFadeMs : 1;
    let changed = false;
    for (let s = 0; s < this.slots.length; s++) {
      const slot = this.slots[s];
      if (slot.index < 0) continue;
      if (slot.isRetiring) {
        slot.shadowWeight = Math.max(slot.shadowWeight - step, 0);
        changed = true;
        if (slot.shadowWeight > 0) continue;
        const successor = slot.successor;
        const generation = slot.successorGeneration;
        this.releaseSlot(s);
        this.logInvalidation(s, "eviction");
        this.statsEvictions++;
        let isWanted = false;
        for (let c = 0; c < candidateCount; c++) {
          if (this.candidateIndices[c] === successor) {
            isWanted = true;
            break;
          }
        }
        if (
          isWanted &&
          this.registry.generationAt(successor) === generation &&
          this.holderSlotOf(successor) < 0
        ) {
          this.assignSlot(s, successor);
        }
        continue;
      }
      // Faces render over a few frames through the budgeted FIFO; the
      // shadow waits for all of them rather than appearing face by face.
      if (
        slot.shadowWeight < 1 &&
        (slot.staticPending === 0 || slot.isMovingLight)
      ) {
        slot.shadowWeight = Math.min(slot.shadowWeight + step, 1);
        changed = true;
      }
    }
    return changed;
  }

  private holderSlotOf(index: number): number {
    for (let s = 0; s < this.slots.length; s++) {
      if (this.slots[s].index === index) return s;
    }
    return -1;
  }

  /** Track anchor movement and spot-direction-derived parameters. */
  private refreshSlotGeometry(): boolean {
    const { positions, ranges, aux } = this.registry;
    let changed = false;
    for (let s = 0; s < this.slots.length; s++) {
      const slot = this.slots[s];
      if (slot.index < 0) continue;
      const i = slot.index;
      const x = positions[i * 3];
      const y = positions[i * 3 + 1];
      const z = positions[i * 3 + 2];
      const far = Math.max(ranges[i], SHADOW_NEAR + 0.5);
      const moved =
        Math.abs(x - slot.x) > MOVE_EPSILON ||
        Math.abs(y - slot.y) > MOVE_EPSILON ||
        Math.abs(z - slot.z) > MOVE_EPSILON ||
        Math.abs(far - slot.far) > MOVE_EPSILON;
      // A spot's cached face aims along its cone: rotating the cone (or
      // widening it) stales the map exactly like moving the anchor, so the
      // atlas must not keep aiming the old way after setDirection.
      let rotated = false;
      if (slot.isSpot) {
        const dx = aux[i * 4];
        const dy = aux[i * 4 + 1];
        const dz = aux[i * 4 + 2];
        const cosOuter = aux[i * 4 + 3];
        rotated =
          Math.abs(dx - slot.dirX) > MOVE_EPSILON ||
          Math.abs(dy - slot.dirY) > MOVE_EPSILON ||
          Math.abs(dz - slot.dirZ) > MOVE_EPSILON ||
          Math.abs(cosOuter - slot.cosOuter) > MOVE_EPSILON;
        if (rotated) {
          slot.dirX = dx;
          slot.dirY = dy;
          slot.dirZ = dz;
          slot.cosOuter = cosOuter;
          slot.tanHalf = spotGuardTanHalf(cosOuter);
        }
      }
      if (!moved && !rotated) continue;
      slot.x = x;
      slot.y = y;
      slot.z = z;
      slot.far = far;
      slot.allowedMask = this.computeAllowedMask(slot);
      slot.staticMask &= slot.allowedMask;
      slot.dynamicMask &= slot.allowedMask;
      slot.staticPending = slot.allowedMask;
      if (!slot.isMovingLight) {
        this.logInvalidation(s, moved ? "lightMoved" : "lightRotated");
      }
      changed = true;
    }
    return changed;
  }

  private assignSlot(s: number, index: number): void {
    const { positions, ranges, shapes, flags, aux } = this.registry;
    const slot = this.slots[s];
    slot.index = index;
    slot.generation = this.registry.generationAt(index);
    slot.x = positions[index * 3];
    slot.y = positions[index * 3 + 1];
    slot.z = positions[index * 3 + 2];
    slot.far = Math.max(ranges[index], SHADOW_NEAR + 0.5);
    slot.near = this.nearOf(flags[index]);
    slot.isSpot = shapes[index] === LIGHT_SHAPE_SPOT;
    slot.isMovingLight = (flags[index] & LIGHT_FLAG_STATIC) === 0;
    if (slot.isSpot) {
      slot.dirX = aux[index * 4];
      slot.dirY = aux[index * 4 + 1];
      slot.dirZ = aux[index * 4 + 2];
      slot.cosOuter = aux[index * 4 + 3];
      slot.tanHalf = spotGuardTanHalf(slot.cosOuter);
    } else {
      slot.dirX = 0;
      slot.dirY = 0;
      slot.dirZ = 0;
      slot.cosOuter = 0;
      slot.tanHalf = POINT_FACE_GUARD_TAN_HALF;
    }
    slot.allowedMask = this.computeAllowedMask(slot);
    slot.staticMask = 0;
    slot.dynamicMask = 0;
    slot.staticPending = slot.allowedMask;
    slot.overlayHashes.fill(0);
    slot.shadowWeight = 0;
    slot.isRetiring = false;
    slot.successor = -1;
  }

  private releaseSlot(s: number): void {
    const slot = this.slots[s];
    slot.index = -1;
    slot.generation = 0;
    slot.staticMask = 0;
    slot.dynamicMask = 0;
    slot.staticPending = 0;
    slot.allowedMask = FULL_FACE_MASK;
    slot.dirX = 0;
    slot.dirY = 0;
    slot.dirZ = 0;
    slot.cosOuter = 0;
    slot.overlayHashes.fill(0);
    slot.shadowWeight = 0;
    slot.isRetiring = false;
    slot.successor = -1;
  }

  /**
   * Mount-aware face skipping: a face whose first half-block is buried in an
   * opaque neighbor (the wall a torch hangs on, the ceiling a lantern hangs
   * from) never renders and never samples. Spots always use exactly face 0.
   */
  private computeAllowedMask(slot: ShadowSlot): number {
    if (slot.isSpot) return 0b1;
    if (!this.getIsOpaqueAt) return FULL_FACE_MASK;
    const vx = Math.floor(slot.x);
    const vy = Math.floor(slot.y);
    const vz = Math.floor(slot.z);
    let mask = 0;
    for (let f = 0; f < 6; f++) {
      const fwd = SHADOW_FACE_FORWARD[f];
      const isMount = this.getIsOpaqueAt(vx + fwd[0], vy + fwd[1], vz + fwd[2]);
      if (!isMount) mask |= 1 << f;
    }
    // A light entirely encased in opaque blocks keeps all faces rather than
    // none: rendering into stone is cheap (everything z-fails) and honest.
    return mask === 0 ? FULL_FACE_MASK : mask;
  }

  /**
   * Texel provider for the clustered packer. The record is scratch reused
   * by the next call (the packer runs every frame a shadow fades).
   */
  recordForIndex(index: number): ShadowTexelRecord | null {
    for (let s = 0; s < this.slots.length; s++) {
      const slot = this.slots[s];
      if (slot.index !== index) continue;
      if (this.registry.generationAt(index) !== slot.generation) return null;
      const record = this.recordScratch;
      record.slot = s;
      record.staticMask = slot.staticMask;
      record.dynamicMask = slot.dynamicMask;
      record.near = slot.near;
      record.far = slot.far;
      record.tanHalf = slot.tanHalf;
      record.weight = slot.shadowWeight;
      return record;
    }
    return null;
  }

  /**
   * Estimated dynamic face units this frame wants, for the ledger
   * reservation taken before CSM renders its cascades. Mirrors exactly what
   * `render` will draw through the dynamic tier — a moving light's pending
   * world refreshes plus every slot's entity overlay faces — so an idle
   * held light with no casters nearby reserves nothing and never squeezes
   * the CSM far cascades or the static FIFO.
   */
  estimateDynamicDemand(entities?: Object3D[]): number {
    this.bodyFrame++;
    let faces = 0;
    for (const slot of this.slots) {
      if (slot.index < 0) continue;
      if (slot.isMovingLight && slot.staticPending !== 0) {
        faces += popcount(slot.staticPending & slot.allowedMask);
      }
      if (!entities || entities.length === 0) continue;
      for (let f = 0; f < 6; f++) {
        const bit = 1 << f;
        if ((slot.allowedMask & bit) === 0) continue;
        const fingerprint = this.overlayFaceFingerprint(slot, f, entities);
        if (fingerprint === 0) continue;
        // Mirror render()'s skip: a face whose casters have not moved serves
        // its existing cell and reserves nothing.
        if (
          fingerprint === slot.overlayHashes[f] &&
          (slot.dynamicMask & bit) !== 0
        ) {
          continue;
        }
        faces++;
      }
    }
    return faces * this.faceCostUnits;
  }

  /**
   * Builds the pipelines the shadow frame draws with before the first
   * shadowed light needs them: the cell clear, and the depth draws of the
   * static casters within `reach` blocks of `around` (the chunk groups, the
   * region arena pages and GPU terrain buckets there) and of `entities`, each
   * with the override material and into a target of the atlas's formats,
   * as a face render draws them. Built the first time a torch shadowed
   * them, they were skipped for the frames their pipelines took, and the
   * torch's shadows had no terrain in them. Resolves once they are built.
   */
  compilePrograms(
    renderer: Renderer,
    casters: {
      around?: { x: number; y: number; z: number };
      reach?: number;
      entities?: Object3D[];
      /** Casters drawn wherever a light is, hidden or not (GPU buckets). */
      always?: Object3D[];
      /** Instanced pools, drawn with their own depth materials. */
      pools?: Object3D[];
    } = {},
  ): Promise<void> {
    const twin = this.atlas.makeFormatTwin();
    const roots: Object3D[] = [];
    if (casters.around && this.getStaticCasterRoots) {
      const { x, y, z } = casters.around;
      this.getStaticCasterRoots(x, y, z, casters.reach ?? 32, roots);
    }
    if (casters.entities) roots.push(...casters.entities);
    if (casters.always) roots.push(...casters.always);
    const previousTarget = renderer.getRenderTarget();
    renderer.setRenderTarget(twin);
    // compileAsync reads the target when it is called.
    const compiling = this.warmupCasters.compile(
      renderer,
      this.faceCamera,
      roots,
      this.depthMaterial,
      casters.pools ?? [],
    );
    renderer.setRenderTarget(previousTarget);
    return Promise.all([this.cellClear.prepare(renderer, twin), compiling])
      .then(() => undefined)
      .finally(() => {
        twin.depthTexture?.dispose();
        twin.dispose();
      });
  }

  /**
   * Render the faces the ledger grants. Order inside the local tier:
   * moving-light refreshes and entity overlays (dynamic units, reserved)
   * first, then the invalidated-static FIFO (free units only).
   */
  render(
    renderer: Renderer,
    scene: Scene,
    ledger: ShadowFrameLedger,
    entities: Object3D[] | undefined,
    instancePools: Group[] | undefined,
    skipShadowObjects: readonly Object3D[],
    stats: LocalLightStats,
    poolBounds?: readonly (Box3 | null)[],
  ): void {
    if (this.activeSlotCount === 0) return;
    this.bodyFrame++;

    const start = performance.now();
    const isNewAtlas = !this.atlas.isAllocated;
    const target = this.atlas.ensureAllocated();
    const previousTarget = renderer.getRenderTarget();
    if (isNewAtlas) {
      // A new atlas caches nothing, so one whole-target clear is right, and
      // it covers the frames before the cell clear's pipeline exists (a
      // draw waiting on its pipeline is skipped, and a new depth texture
      // reads 0: every cell would shadow everything).
      renderer.setRenderTarget(target);
      renderer.clear(false, true, false);
      void this.cellClear.prepare(renderer, target);
      renderer.setRenderTarget(previousTarget);
    }
    const originalOverride = scene.overrideMaterial;

    let facesStatic = 0;
    let facesDynamic = 0;
    let texelsChanged = false;
    let arePoolsSwapped = false;

    // Objects flagged skipShadow (fluids, glass, plants) hide exactly as
    // they do for CSM — one caster rule set, two consumers.
    const hidden = this.hiddenObjects;
    hidden.length = 0;
    for (const object of skipShadowObjects) {
      if (object.visible) {
        hidden.push({ object, visible: true });
        object.visible = false;
      }
    }

    renderer.setRenderTarget(target);
    // Every face clears its own cell (`renderFace`); a render that cleared
    // on its own would clear the whole atlas, every cached cell with it.
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;

    for (let s = 0; s < this.slots.length; s++) {
      const slot = this.slots[s];
      if (slot.index < 0) continue;

      if (slot.isMovingLight && slot.staticPending !== 0) {
        // A moving light's world cache cannot survive its own motion:
        // pending faces re-render world-only depth through the reserved
        // dynamic tier. Entities never bake into these cells — they ride
        // the per-frame overlay below like every other slot, so a held
        // light that stops moving keeps live caster shadows instead of a
        // frozen imprint of wherever they stood at the last refresh.
        for (let f = 0; f < 6; f++) {
          const bit = 1 << f;
          if ((slot.staticPending & bit) === 0) continue;
          if (!ledger.requestLocal("dynamic", this.faceCostUnits)) break;
          this.renderFace(renderer, scene, slot, s, f, false, {
            includeWorld: true,
            excludeEntities: entities,
            excludePools: instancePools,
          });
          slot.staticPending &= ~bit;
          slot.staticMask |= bit;
          facesDynamic++;
          texelsChanged = true;
        }
      }

      // Entity overlay faces re-render while a caster stands in them AND the
      // caster arrangement has actually changed; a face whose fingerprint is
      // unchanged keeps serving its existing overlay cell. Cached world
      // faces are never touched.
      let overlayMask = 0;
      if (entities && entities.length > 0) {
        // Only pools with an instance inside this light's reach render into
        // its overlay faces: an instanced roster is dozens of pool groups,
        // and paying a `renderer.render` per pool per face for creatures
        // nowhere near the light was most of the local-shadow frame cost.
        // Without bounds the pool list passes through untrimmed.
        const slotPools = this.slotPoolsScratch;
        slotPools.length = 0;
        if (instancePools && instancePools.length > 0) {
          for (let p = 0; p < instancePools.length; p++) {
            const bounds = poolBounds?.[p];
            if (
              bounds &&
              !boundsIntersectSphere(
                bounds,
                slot.x,
                slot.y,
                slot.z,
                slot.far,
                ENTITY_CASTER_RADIUS,
              )
            ) {
              continue;
            }
            slotPools.push(instancePools[p]);
          }
        }
        for (let f = 0; f < 6; f++) {
          const bit = 1 << f;
          if ((slot.allowedMask & bit) === 0) continue;
          const fingerprint = this.overlayFaceFingerprint(slot, f, entities);
          if (fingerprint === 0) continue;
          if (
            fingerprint === slot.overlayHashes[f] &&
            (slot.dynamicMask & bit) !== 0
          ) {
            // Nothing moved: the cell already holds this exact arrangement.
            overlayMask |= bit;
            continue;
          }
          if (!ledger.requestLocal("dynamic", this.faceCostUnits)) {
            // Denied: keep sampling last frame's overlay rather than
            // popping the caster's shadow off for a frame.
            overlayMask |= slot.dynamicMask & bit;
            continue;
          }
          if (instancePools && slotPools.length > 0 && !arePoolsSwapped) {
            arePoolsSwapped = true;
            this.applyPoolDepthSwaps(instancePools);
          }
          this.renderFace(renderer, scene, slot, s, f, true, {
            includeWorld: false,
            entities,
            instancePools: slotPools,
          });
          slot.overlayHashes[f] = fingerprint;
          overlayMask |= bit;
          facesDynamic++;
        }
      }
      if (overlayMask !== slot.dynamicMask) {
        slot.dynamicMask = overlayMask;
        texelsChanged = true;
      }
    }

    // Invalidated static faces, FIFO across slots, free budget only.
    for (let s = 0; s < this.slots.length; s++) {
      const slot = this.slots[s];
      if (slot.index < 0 || slot.isMovingLight || slot.staticPending === 0) {
        continue;
      }
      for (let f = 0; f < 6; f++) {
        const bit = 1 << f;
        if ((slot.staticPending & bit) === 0) continue;
        if (!ledger.requestLocal("static", this.faceCostUnits)) break;
        this.renderFace(renderer, scene, slot, s, f, false, {
          includeWorld: true,
          excludeEntities: entities,
          excludePools: instancePools,
        });
        slot.staticPending &= ~bit;
        slot.staticMask |= bit;
        facesStatic++;
        texelsChanged = true;
      }
    }

    if (arePoolsSwapped) this.restorePoolDepthSwaps();
    for (const { object, visible } of hidden) object.visible = visible;
    scene.overrideMaterial = originalOverride;
    renderer.autoClear = autoClear;
    renderer.setRenderTarget(previousTarget);

    if (texelsChanged) this.onShadowDataChanged?.();

    stats.shadowFacesStatic = facesStatic;
    stats.shadowFacesDynamic = facesDynamic;
    stats.shadowFacesRendered = facesStatic + facesDynamic;
    const elapsed = performance.now() - start;
    stats.shadowScheduleMs = elapsed;
    if (elapsed > stats.shadowScheduleMsPeak) {
      stats.shadowScheduleMsPeak = elapsed;
    }
  }

  dispose(): void {
    this.atlas.dispose();
    this.depthMaterial.dispose();
    this.cellClear.dispose();
    for (let s = 0; s < this.slots.length; s++) this.releaseSlot(s);
  }

  // ── internals ────────────────────────────────────────────────────────────

  private renderFace(
    renderer: Renderer,
    scene: Scene,
    slot: ShadowSlot,
    slotId: number,
    face: number,
    isDynamicCell: boolean,
    casters: {
      includeWorld: boolean;
      entities?: Object3D[];
      instancePools?: Group[];
      /**
       * Overlay-owned casters that must never bake into a world cell: the
       * scene graph contains them as children, so a world depth pass would
       * otherwise stamp whatever pose and position they hold this instant
       * into a cache that outlives both.
       */
      excludeEntities?: Object3D[];
      excludePools?: Group[];
    },
  ): void {
    const camera = this.faceCamera;
    // Built in the renderer's clip convention, and marked so: a camera three
    // finds in the other one gets its projection rebuilt from its fov.
    camera.coordinateSystem = renderer.coordinateSystem;
    if (slot.isSpot) {
      const i = slot.index;
      const view = spotViewScratch;
      view.light[0] = slot.x;
      view.light[1] = slot.y;
      view.light[2] = slot.z;
      view.direction[0] = this.registry.aux[i * 4];
      view.direction[1] = this.registry.aux[i * 4 + 1];
      view.direction[2] = this.registry.aux[i * 4 + 2];
      view.tanHalf = slot.tanHalf;
      view.near = slot.near;
      view.far = slot.far;
      orientSpotCamera(camera, view);
    } else {
      const view = pointViewScratch;
      view.light[0] = slot.x;
      view.light[1] = slot.y;
      view.light[2] = slot.z;
      view.face = face;
      view.tanHalf = slot.tanHalf;
      view.near = slot.near;
      view.far = slot.far;
      orientPointFaceCamera(camera, view);
    }

    const cell = this.atlas.cellIndex(slotId, face, isDynamicCell);
    const viewport = this.viewportScratch;
    this.atlas.cellViewport(cell, viewport);
    const target = this.atlas.ensureAllocated();
    // Cells are laid out from the atlas's bottom row, as the shading reads
    // them (shading/local-lights.ts); the renderer's viewports run from its
    // top-left corner.
    const top = target.height - viewport[1] - viewport[2];
    target.viewport.set(viewport[0], top, viewport[2], viewport[2]);
    target.scissor.set(viewport[0], top, viewport[2], viewport[2]);
    renderer.setRenderTarget(target);
    this.cellClear.clear(renderer);

    if (casters.includeWorld) {
      if (this.getStaticCasterRoots) {
        // Static occluders for a local light are the chunk groups and region
        // arena pages within its range sphere. Drawing only those skips the
        // full scene-graph traversal (and every hide/restore) a whole-scene
        // depth pass pays per face — for a torch that reaches 13 blocks,
        // that was thousands of objects visited to draw a handful. They are
        // borrowed, not reparented: an arena page is a direct child of the
        // world, whose listeners hear every move.
        const roots = this.worldCellRoots;
        roots.length = 0;
        this.getStaticCasterRoots(slot.x, slot.y, slot.z, slot.far, roots);
        this.worldCellCasters.render(
          renderer,
          camera,
          roots,
          this.depthMaterial,
        );
        roots.length = 0;
      } else {
        // Entity casters live exclusively in the per-frame dynamic overlay.
        // They are also children of the world scene, so without this they
        // would render into the cached cell too — freezing their current
        // pose and position into depth that gets sampled long after they
        // walked away (the stamped-silhouette bug). Hide them for the world
        // pass; exact visibility is restored before returning.
        const hiddenCasters = this.worldPassHidden;
        hiddenCasters.length = 0;
        if (casters.excludeEntities) {
          for (const entity of casters.excludeEntities) {
            if (entity.visible) {
              hiddenCasters.push(entity);
              entity.visible = false;
            }
          }
        }
        if (casters.excludePools) {
          for (const pool of casters.excludePools) {
            if (pool.visible) {
              hiddenCasters.push(pool);
              pool.visible = false;
            }
          }
        }
        scene.overrideMaterial = this.depthMaterial;
        renderer.render(scene, camera);
        scene.overrideMaterial = null;
        for (const object of hiddenCasters) object.visible = true;
        hiddenCasters.length = 0;
      }
    }

    // Nothing walked the graph this frame unless the world's automatic
    // update is off (the frame loop's single walk); a caster drawn on its
    // own then brings its matrices up to date first, as it always has.
    const isGraphStale = scene.matrixWorldAutoUpdate;

    // An overlay face's casters draw from borrowed lists: the near
    // entities in one call without reparenting them, and the slot's pools
    // in one more.
    if (casters.entities && casters.entities.length > 0) {
      const near = this.borrowedCasters;
      near.length = 0;
      for (const entity of casters.entities) {
        if (!this.castsInSlot(slot, entity)) continue;
        near.push(entity);
      }
      this.casterBatch.render(
        renderer,
        camera,
        near,
        this.depthMaterial,
        isGraphStale,
      );
      near.length = 0;
    }

    // Depth materials were swapped in once for the whole shadow frame by
    // `render()` (lazily, on the first face that has pools to draw), so a
    // face render is just the draws.
    if (casters.instancePools && casters.instancePools.length > 0) {
      this.casterBatch.render(
        renderer,
        camera,
        casters.instancePools,
        null,
        isGraphStale,
      );
    }
  }

  /**
   * Swap every pool mesh onto its depth material for the duration of one
   * shadow frame. Per-face swapping traversed every pool once per rendered
   * face — up to slots x faces full-roster traversals a frame for the same
   * result this single pass produces.
   */
  private applyPoolDepthSwaps(instancePools: readonly Group[]): void {
    const swaps = this.poolMaterialSwaps;
    swaps.length = 0;
    for (const pool of instancePools) {
      pool.traverse((child) => {
        const mesh = child as Mesh;
        if (mesh.isMesh && mesh.customDepthMaterial) {
          swaps.push({ mesh, material: mesh.material });
          mesh.material = mesh.customDepthMaterial;
        }
      });
    }
  }

  private restorePoolDepthSwaps(): void {
    const swaps = this.poolMaterialSwaps;
    for (const { mesh, material } of swaps) mesh.material = material;
    swaps.length = 0;
  }

  /**
   * Whether an entity draws into this light's overlay: a caster, in reach,
   * and not wrapped around the light itself. The fingerprint and the draw
   * share this, so a face holding only such a body renders nothing.
   */
  private castsInSlot(slot: ShadowSlot, entity: Object3D): boolean {
    if (entity.userData.castsShadow === false) return false;
    if (!this.isEntityNearSlot(slot, entity)) return false;
    return !this.bodyHoldsLight(slot, entity);
  }

  /** The light sits inside the entity's bounds (plus the margin). */
  private bodyHoldsLight(slot: ShadowSlot, entity: Object3D): boolean {
    const dx = entity.position.x - slot.x;
    const dy = entity.position.y - slot.y;
    const dz = entity.position.z - slot.z;
    const reach = LIGHT_INSIDE_CASTER_REACH;
    if (dx * dx + dy * dy + dz * dz > reach * reach) return false;
    let cached = this.bodyBounds.get(entity);
    if (cached === undefined) {
      cached = { frame: -1, box: new Box3() };
      this.bodyBounds.set(entity, cached);
    }
    if (cached.frame !== this.bodyFrame) {
      cached.box.setFromObject(entity);
      cached.frame = this.bodyFrame;
    }
    const box = cached.box;
    const m = LIGHT_INSIDE_CASTER_MARGIN;
    return (
      !box.isEmpty() &&
      slot.x >= box.min.x - m &&
      slot.x <= box.max.x + m &&
      slot.y >= box.min.y - m &&
      slot.y <= box.max.y + m &&
      slot.z >= box.min.z - m &&
      slot.z <= box.max.z + m
    );
  }

  private isEntityNearSlot(slot: ShadowSlot, entity: Object3D): boolean {
    const dx = entity.position.x - slot.x;
    const dy = entity.position.y - slot.y;
    const dz = entity.position.z - slot.z;
    const reach = slot.far + ENTITY_CASTER_RADIUS;
    return dx * dx + dy * dy + dz * dz <= reach * reach;
  }

  /**
   * Caster fingerprint of one face: every entity intersecting the face's
   * frustum folds its quantized rendered position (and the light anchor)
   * into a hash; `0` means no caster intersects. A spot slot's single face
   * renders along its *cone*, not the cube-face basis, so the axis comes
   * from the slot's aim and the lateral bound is the exact distance from
   * that axis (visible spot response is circular; casters outside it cannot
   * darken anything the light shows).
   *
   * Positions and root rotations are the smoothed, rendered `Object3D`
   * transforms, so a walking or turning creature changes the fingerprint
   * every frame (live shadow) while an idle one holds it steady and serves
   * from the existing overlay cell. Pose-only motion — limb animation, idle
   * sway — deliberately does not refresh: reading it would mean traversing
   * every caster subtree per face per frame, which is the cost this
   * fingerprint exists to remove, and an unmoving caster's frozen shadow
   * silhouette is imperceptible next to re-rendering the whole overlay
   * budget every frame.
   */
  private overlayFaceFingerprint(
    slot: ShadowSlot,
    face: number,
    entities: Object3D[],
  ): number {
    const fwd = SHADOW_FACE_FORWARD[face];
    const fx = slot.isSpot ? slot.dirX : fwd[0];
    const fy = slot.isSpot ? slot.dirY : fwd[1];
    const fz = slot.isSpot ? slot.dirZ : fwd[2];
    let hash = 0;
    for (const entity of entities) {
      if (!this.castsInSlot(slot, entity)) continue;
      const rx = entity.position.x - slot.x;
      const ry = entity.position.y - slot.y;
      const rz = entity.position.z - slot.z;
      const w = rx * fx + ry * fy + rz * fz;
      if (w < -ENTITY_CASTER_RADIUS) continue;
      const limit = Math.max(w, 0) * slot.tanHalf + ENTITY_CASTER_RADIUS;
      if (slot.isSpot) {
        const lateralSq = Math.max(rx * rx + ry * ry + rz * rz - w * w, 0);
        if (lateralSq > limit * limit) continue;
      } else {
        const uAbs = Math.abs(rx * (1 - Math.abs(fwd[0])));
        const vAbs = Math.abs(ry * (1 - Math.abs(fwd[1])));
        const sAbs = Math.abs(rz * (1 - Math.abs(fwd[2])));
        if (Math.max(uAbs, vAbs, sAbs) > limit) continue;
      }
      if (hash === 0) {
        // Seed with the anchor so a moving light refreshes its overlays
        // even when its casters hold still relative to the world.
        hash = 1;
        hash = (Math.imul(hash, 31) + (Math.round(slot.x * 64) | 0)) | 0;
        hash = (Math.imul(hash, 31) + (Math.round(slot.y * 64) | 0)) | 0;
        hash = (Math.imul(hash, 31) + (Math.round(slot.z * 64) | 0)) | 0;
      }
      hash = (Math.imul(hash, 31) + (Math.round(rx * 64) | 0)) | 0;
      hash = (Math.imul(hash, 31) + (Math.round(ry * 64) | 0)) | 0;
      hash = (Math.imul(hash, 31) + (Math.round(rz * 64) | 0)) | 0;
      const q = entity.quaternion;
      hash = (Math.imul(hash, 31) + (Math.round(q.x * 50) | 0)) | 0;
      hash = (Math.imul(hash, 31) + (Math.round(q.y * 50) | 0)) | 0;
      hash = (Math.imul(hash, 31) + (Math.round(q.z * 50) | 0)) | 0;
      hash = (Math.imul(hash, 31) + (Math.round(q.w * 50) | 0)) | 0;
      // A zero fold result would read as "no casters"; nudge it off zero.
      if (hash === 0) hash = 1;
    }
    return hash;
  }

  private logInvalidation(slot: number, cause: ShadowInvalidationCause): void {
    this.invalidationLog.push({ frame: this.frame, slot, cause });
    if (this.invalidationLog.length > 32) this.invalidationLog.shift();
  }
}

function makeEmptySlot(): ShadowSlot {
  return {
    index: -1,
    near: SHADOW_NEAR,
    generation: 0,
    x: 0,
    y: 0,
    z: 0,
    far: 1,
    tanHalf: POINT_FACE_GUARD_TAN_HALF,
    isSpot: false,
    dirX: 0,
    dirY: 0,
    dirZ: 0,
    cosOuter: 0,
    isMovingLight: false,
    allowedMask: FULL_FACE_MASK,
    staticMask: 0,
    dynamicMask: 0,
    staticPending: 0,
    overlayHashes: new Int32Array(6),
    shadowWeight: 0,
    isRetiring: false,
    successor: -1,
    successorGeneration: 0,
  };
}

/** Guarded half-FOV tangent for a spot cone's authored outer cosine. */
function spotGuardTanHalf(cosOuterRaw: number): number {
  const cosOuter = Math.min(Math.max(cosOuterRaw, 0.05), 0.999);
  return (Math.sqrt(1 - cosOuter * cosOuter) / cosOuter) * SPOT_GUARD_SCALE;
}

function popcount(mask: number): number {
  let count = 0;
  let m = mask;
  while (m) {
    count += m & 1;
    m >>= 1;
  }
  return count;
}
