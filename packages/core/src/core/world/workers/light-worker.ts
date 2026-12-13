import { Coords2, Coords3 } from "../../../types";
import { BlockUtils } from "../../../utils/block-utils";
import { ChunkUtils } from "../../../utils/chunk-utils";
import { LightColor, LightUtils } from "../../../utils/light-utils";
import { Block, BlockRotation } from "../block";
import type { LightNode } from "../index";
import { unpackLightSeeds } from "../light-seeds";
import { RawChunk } from "../raw-chunk";
import { Registry } from "../registry";
import type { LightJobOptions } from "./job-options";

let registry: Registry;

const warnedUnknownBlockIds = new Set<number>();

function resolveBlockOrAir(id: number): Block | null {
  // Unknown ids resolve to air so a registry gap degrades to a lighting
  // artifact instead of killing the worker. Mirrors the air fallback of the
  // server's registry (registry.rs get_block_by_id / light_pass_info).
  const block = registry.blocksById.get(id);
  if (block) {
    return block;
  }
  if (!warnedUnknownBlockIds.has(id)) {
    warnedUnknownBlockIds.add(id);
    console.warn(`[light-worker] Unknown block id ${id}; treating as air.`);
  }
  return registry.blocksById.get(0) ?? null;
}

const VOXEL_NEIGHBORS = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 0, 1],
  [0, 0, -1],
  [0, 1, 0],
  [0, -1, 0],
];

const ALL_TRANSPARENT = [true, true, true, true, true, true];

interface VoxelAccess {
  hasChunkAt(vx: number, vz: number): boolean;
  getVoxelAt(vx: number, vy: number, vz: number): number;
  getVoxelRotationAt(vx: number, vy: number, vz: number): BlockRotation;
  getVoxelStageAt(vx: number, vy: number, vz: number): number;
  getSunlightAt(vx: number, vy: number, vz: number): number;
  getTorchLightAt(
    vx: number,
    vy: number,
    vz: number,
    color: LightColor,
  ): number;
  setSunlightAt(vx: number, vy: number, vz: number, level: number): void;
  setTorchLightAt(
    vx: number,
    vy: number,
    vz: number,
    level: number,
    color: LightColor,
  ): void;
}

type ModifiedChunk = {
  chunk: RawChunk;
  minY: number;
  maxY: number;
};

/**
 * A chunk whose light data this job did not touch but whose mesh reads a
 * voxel it did: the light in a border column belongs to one chunk while the
 * faces it shades can belong to the chunk next door (a wall's face is lit by
 * the air in front of it). Only the coordinates and the y-range travel back;
 * there are no lights to merge, the neighbour just needs remeshing.
 */
type BorderNeighbor = {
  coords: Coords2;
  minY: number;
  maxY: number;
};

/**
 * Exact map keys for chunk and voxel coordinates. These caches used to key
 * on a 32-bit XOR hash, and distinct cells share one: chunk (-1,-1) and
 * (1,1) hash alike, so a job around the origin wrote one chunk's light into
 * the other, and voxel collisions handed a flood the wrong block (stone
 * read as air). Unique while |cz| < 2^21 and |vx| < 2^19, far past any
 * world's extent, and y < 4096.
 */
function chunkKey(cx: number, cz: number): number {
  return cx * 4194304 + cz;
}

function voxelKey(vx: number, vy: number, vz: number): number {
  return (vx * 4194304 + vz) * 4096 + vy;
}

class BoundedSpace implements VoxelAccess {
  private modifiedChunks = new Map<number, ModifiedChunk>();
  private borderNeighbors = new Map<number, BorderNeighbor>();

  constructor(
    private chunkGrid: (RawChunk | null)[][],
    private gridWidth: number,
    private gridDepth: number,
    private gridOffsetX: number,
    private gridOffsetZ: number,
    private chunkSize: number,
  ) {}

  private getChunkByCoords(cx: number, cz: number): RawChunk | null {
    const localX = cx - this.gridOffsetX;
    const localZ = cz - this.gridOffsetZ;

    if (
      localX < 0 ||
      localX >= this.gridWidth ||
      localZ < 0 ||
      localZ >= this.gridDepth
    ) {
      return null;
    }

    return this.chunkGrid[localX][localZ];
  }

  /**
   * Whether the chunk holding this column was sent with the job. A chunk
   * that is not loaded or not ready arrives as null and reads as air with
   * no light; a flood must stop at it rather than pass through that phantom
   * air and come back into a loaded chunk where real terrain would have
   * blocked it. The chunk brings its own light when it arrives.
   */
  hasChunkAt(vx: number, vz: number): boolean {
    return (
      this.getChunkByCoords(
        Math.floor(vx / this.chunkSize),
        Math.floor(vz / this.chunkSize),
      ) !== null
    );
  }

  private recordModifiedChunk(
    cx: number,
    cz: number,
    vx: number,
    vy: number,
    vz: number,
  ): void {
    const chunk = this.getChunkByCoords(cx, cz);
    if (!chunk) {
      return;
    }

    const key = chunkKey(cx, cz);
    const existing = this.modifiedChunks.get(key);
    if (!existing) {
      this.modifiedChunks.set(key, { chunk, minY: vy, maxY: vy });
    } else {
      existing.minY = Math.min(existing.minY, vy);
      existing.maxY = Math.max(existing.maxY, vy);
    }

    // A border voxel shades faces in the adjacent chunk (and, through
    // vertex light averaging, the diagonal one at a corner). Those meshes
    // must rebuild even though no light value of theirs moved — the classic
    // symptom is a torch lighting the floor of its own chunk while the wall
    // next door, one chunk over, stays black until a reload.
    const lx = vx - cx * this.chunkSize;
    const lz = vz - cz * this.chunkSize;
    const dxs = lx === 0 ? [-1] : lx === this.chunkSize - 1 ? [1] : [];
    const dzs = lz === 0 ? [-1] : lz === this.chunkSize - 1 ? [1] : [];
    if (dxs.length === 0 && dzs.length === 0) return;
    for (const dx of [...dxs, 0]) {
      for (const dz of [...dzs, 0]) {
        if (dx === 0 && dz === 0) continue;
        this.recordBorderNeighbor(cx + dx, cz + dz, vy);
      }
    }
  }

  private recordBorderNeighbor(cx: number, cz: number, vy: number): void {
    const key = chunkKey(cx, cz);
    const existing = this.borderNeighbors.get(key);
    if (!existing) {
      this.borderNeighbors.set(key, { coords: [cx, cz], minY: vy, maxY: vy });
      return;
    }
    existing.minY = Math.min(existing.minY, vy);
    existing.maxY = Math.max(existing.maxY, vy);
  }

  getVoxelAt(vx: number, vy: number, vz: number): number {
    const [cx, cz] = ChunkUtils.mapVoxelToChunk([vx, vy, vz], this.chunkSize);
    const chunk = this.getChunkByCoords(cx, cz);
    return chunk?.getVoxel(vx, vy, vz) ?? 0;
  }

  getVoxelRotationAt(vx: number, vy: number, vz: number): BlockRotation {
    const [cx, cz] = ChunkUtils.mapVoxelToChunk([vx, vy, vz], this.chunkSize);
    const chunk = this.getChunkByCoords(cx, cz);
    return chunk?.getVoxelRotation(vx, vy, vz) ?? new BlockRotation();
  }

  getVoxelStageAt(vx: number, vy: number, vz: number): number {
    const [cx, cz] = ChunkUtils.mapVoxelToChunk([vx, vy, vz], this.chunkSize);
    const chunk = this.getChunkByCoords(cx, cz);
    return chunk?.getVoxelStage(vx, vy, vz) ?? 0;
  }

  getSunlightAt(vx: number, vy: number, vz: number): number {
    const [cx, cz] = ChunkUtils.mapVoxelToChunk([vx, vy, vz], this.chunkSize);
    const chunk = this.getChunkByCoords(cx, cz);
    return chunk?.getSunlight(vx, vy, vz) ?? 0;
  }

  getTorchLightAt(
    vx: number,
    vy: number,
    vz: number,
    color: LightColor,
  ): number {
    const [cx, cz] = ChunkUtils.mapVoxelToChunk([vx, vy, vz], this.chunkSize);
    const chunk = this.getChunkByCoords(cx, cz);
    return chunk?.getTorchLight(vx, vy, vz, color) ?? 0;
  }

  setSunlightAt(vx: number, vy: number, vz: number, level: number): void {
    const [cx, cz] = ChunkUtils.mapVoxelToChunk([vx, vy, vz], this.chunkSize);
    const chunk = this.getChunkByCoords(cx, cz);
    if (chunk) {
      chunk.setSunlight(vx, vy, vz, level);
      this.recordModifiedChunk(cx, cz, vx, vy, vz);
    }
  }

  setTorchLightAt(
    vx: number,
    vy: number,
    vz: number,
    level: number,
    color: LightColor,
  ): void {
    const [cx, cz] = ChunkUtils.mapVoxelToChunk([vx, vy, vz], this.chunkSize);
    const chunk = this.getChunkByCoords(cx, cz);
    if (chunk) {
      chunk.setTorchLight(vx, vy, vz, level, color);
      this.recordModifiedChunk(cx, cz, vx, vy, vz);
    }
  }

  getModifiedChunks(): ModifiedChunk[] {
    return Array.from(this.modifiedChunks.values());
  }

  /** Border-adjacent chunks to remesh, minus those already modified. */
  getBorderNeighbors(): BorderNeighbor[] {
    return Array.from(this.borderNeighbors.entries())
      .filter(([key]) => !this.modifiedChunks.has(key))
      .map(([, neighbor]) => neighbor);
  }
}

// Processed BFS prefixes are compacted away in blocks so a large flood's
// queue holds only its live frontier, not every node it ever visited — a
// blast-sized region used to retain millions of nodes and OOM the worker
// (which kills the whole renderer).
const QUEUE_COMPACT_INTERVAL = 8192;

// Voxel-keyed caches are cleared once they reach this many entries; a
// region-scale flood otherwise grows them without bound.
const VOXEL_CACHE_LIMIT = 1 << 19;

// Hard ceiling on BFS work per wave, as a multiple of the job's box volume.
// A healthy flood touches each voxel a handful of times; anything beyond
// this is pathological, and bailing out with partial light beats OOMing the
// worker — a worker OOM takes the entire renderer (the player's tab) down.
const MAX_NODES_PER_VOLUME = 4;

function nodeBudgetFor(min: Coords3 | undefined, max: Coords3 | undefined) {
  if (!min || !max) return Number.POSITIVE_INFINITY;
  const volume =
    Math.max(1, max[0] - min[0]) *
    Math.max(1, max[1] - min[1]) *
    Math.max(1, max[2] - min[2]);
  return volume * MAX_NODES_PER_VOLUME;
}

/**
 * Floods light outward from `queue` up to `nodeBudgetFor(min, max)` visits.
 * A healthy flood always drains its queue; a pathological one (e.g. a long
 * open sunlight shaft under a floating island) can exceed the budget before
 * draining it. Returns the still-unvisited tail of the queue in that case —
 * every node in it already has its OWN light value committed to `space`
 * (see the `setSunlightAt`/`setTorchLightAt` calls below, which run before
 * a node is pushed), so the caller can resume the BFS from exactly this
 * frontier in a follow-up job instead of leaving it half-lit forever.
 */
function floodLight(
  space: VoxelAccess,
  queue: LightNode[],
  color: LightColor,
  min: Coords3 | undefined,
  max: Coords3 | undefined,
  options: LightJobOptions,
): LightNode[] {
  const { maxHeight, minChunk, maxChunk, maxLightLevel, chunkSize } = options;

  const [startCX, startCZ] = minChunk;
  const [endCX, endCZ] = maxChunk;

  const isSunlight = color === "SUNLIGHT";

  const blockCache = new Map<number, Block | null>();
  const rotationCache = new Map<number, BlockRotation>();

  const getCachedBlock = (vx: number, vy: number, vz: number): Block | null => {
    const key = voxelKey(vx, vy, vz);
    let block = blockCache.get(key);
    if (block === undefined) {
      const id = space.getVoxelAt(vx, vy, vz);
      block = resolveBlockOrAir(id);
      if (blockCache.size >= VOXEL_CACHE_LIMIT) blockCache.clear();
      blockCache.set(key, block);
    }
    return block;
  };

  const getCachedRotation = (
    vx: number,
    vy: number,
    vz: number,
  ): BlockRotation => {
    const key = voxelKey(vx, vy, vz);
    let rotation = rotationCache.get(key);
    if (!rotation) {
      rotation = space.getVoxelRotationAt(vx, vy, vz);
      if (rotationCache.size >= VOXEL_CACHE_LIMIT) rotationCache.clear();
      rotationCache.set(key, rotation);
    }
    return rotation;
  };

  const nodeBudget = nodeBudgetFor(min, max);
  let processedNodes = 0;

  let head = 0;
  let budgetExceeded = false;
  while (head < queue.length) {
    if (head >= QUEUE_COMPACT_INTERVAL) {
      queue.splice(0, head);
      head = 0;
    }
    if (++processedNodes > nodeBudget) {
      budgetExceeded = true;
      break;
    }
    const { voxel, level } = queue[head++];

    if (level === 0) {
      continue;
    }

    const [vx, vy, vz] = voxel;
    const sourceBlock = getCachedBlock(vx, vy, vz);
    if (!sourceBlock) {
      continue;
    }
    const sourceRotation = getCachedRotation(vx, vy, vz);
    const sourceTransparency =
      !isSunlight &&
      BlockUtils.getBlockTorchLightLevelAt(sourceBlock, color, voxel, {
        getVoxelAt: (x, y, z) => space.getVoxelAt(x, y, z),
        getVoxelRotationAt: (x, y, z) => space.getVoxelRotationAt(x, y, z),
        getVoxelStageAt: (x, y, z) => space.getVoxelStageAt(x, y, z),
      }) > 0
        ? ALL_TRANSPARENT
        : BlockUtils.getBlockRotatedTransparency(sourceBlock, sourceRotation);

    for (const [ox, oy, oz] of VOXEL_NEIGHBORS) {
      const nvy = vy + oy;

      if (nvy < 0 || nvy >= maxHeight) {
        continue;
      }

      const nvx = vx + ox;
      const nvz = vz + oz;

      const [ncx, ncz] = ChunkUtils.mapVoxelToChunk([nvx, nvy, nvz], chunkSize);

      if (
        ncx < startCX ||
        ncx > endCX ||
        ncz < startCZ ||
        ncz > endCZ ||
        (min && (nvx < min[0] || nvz < min[2])) ||
        (max && (nvx >= max[0] || nvz >= max[2]))
      ) {
        continue;
      }

      if (!space.hasChunkAt(nvx, nvz)) {
        continue;
      }

      const nextVoxel: Coords3 = [nvx, nvy, nvz];
      const nBlock = getCachedBlock(nvx, nvy, nvz);
      if (!nBlock) {
        continue;
      }
      const nRotation = getCachedRotation(nvx, nvy, nvz);
      const nTransparency = BlockUtils.getBlockRotatedTransparency(
        nBlock,
        nRotation,
      );
      const nextLevel = LightUtils.filteredLightLevel(
        LightUtils.floodLightNextLevel(
          isSunlight,
          nBlock.lightAttenuation,
          oy,
          level,
          maxLightLevel,
        ),
        nBlock.lightFilter,
        color,
      );

      if (nextLevel <= 0) {
        continue;
      }

      if (
        !LightUtils.canEnter(sourceTransparency, nTransparency, ox, oy, oz) ||
        (isSunlight
          ? space.getSunlightAt(nvx, nvy, nvz)
          : space.getTorchLightAt(nvx, nvy, nvz, color)) >= nextLevel
      ) {
        continue;
      }

      if (isSunlight) {
        space.setSunlightAt(nvx, nvy, nvz, nextLevel);
      } else {
        space.setTorchLightAt(nvx, nvy, nvz, nextLevel, color);
      }

      queue.push({ voxel: nextVoxel, level: nextLevel });
    }
  }

  if (!budgetExceeded) {
    return [];
  }

  const pending = queue.slice(head);
  console.warn(
    `[light-worker] flood exceeded node budget (${nodeBudget}); deferring ` +
      `${pending.length} unvisited node(s) to a follow-up job instead of ` +
      `leaving them unlit`,
  );
  return pending;
}

/**
 * Removes light from `voxels` (or resumes an in-progress removal seeded by
 * `continuation`, see `floodLight`'s doc comment for why a resumed node
 * needs no re-zeroing) and returns the boundary `fill` nodes that must be
 * re-flooded, plus any removal-BFS nodes still unvisited when the node
 * budget was hit — the caller resumes those in a follow-up job rather than
 * dropping them, which would leave stale light behind.
 */
function removeLightsBatch(
  space: VoxelAccess,
  voxels: Coords3[],
  color: LightColor,
  min: Coords3 | undefined,
  max: Coords3 | undefined,
  options: LightJobOptions,
  continuation: LightNode[] = [],
): { fill: LightNode[]; pendingRemovals: LightNode[] } {
  if (!voxels.length && !continuation.length)
    return { fill: [], pendingRemovals: [] };

  const { maxHeight, maxLightLevel } = options;

  const fill: LightNode[] = [];
  const emitters: LightNode[] = [];
  const queue: LightNode[] = [...continuation];

  const isSunlight = color === "SUNLIGHT";

  voxels.forEach(([vx, vy, vz]) => {
    const level = isSunlight
      ? space.getSunlightAt(vx, vy, vz)
      : space.getTorchLightAt(vx, vy, vz, color);
    if (level === 0) return;

    queue.push({ voxel: [vx, vy, vz], level });
    if (isSunlight) {
      space.setSunlightAt(vx, vy, vz, 0);
    } else {
      space.setTorchLightAt(vx, vy, vz, 0, color);
    }
  });

  const nodeBudget = nodeBudgetFor(min, max);
  let processedNodes = 0;

  let head = 0;
  let budgetExceeded = false;
  while (head < queue.length) {
    if (head >= QUEUE_COMPACT_INTERVAL) {
      queue.splice(0, head);
      head = 0;
    }
    if (++processedNodes > nodeBudget) {
      budgetExceeded = true;
      break;
    }
    const { voxel, level } = queue[head++];
    const [vx, vy, vz] = voxel;

    for (const [ox, oy, oz] of VOXEL_NEIGHBORS) {
      const nvy = vy + oy;
      if (nvy < 0 || nvy >= maxHeight) continue;

      const nvx = vx + ox;
      const nvz = vz + oz;

      // An unlit neighbour is neither removed nor refilled, so its block is
      // only read once it holds light: most of a removal front's neighbours
      // are dark, and a dynamic emitter's level costs a pattern evaluation.
      // Mirrors the server's `Lights::remove_lights`.
      const nl = isSunlight
        ? space.getSunlightAt(nvx, nvy, nvz)
        : space.getTorchLightAt(nvx, nvy, nvz, color);
      if (nl === 0) continue;

      const nBlockId = space.getVoxelAt(nvx, nvy, nvz);
      const nBlock = resolveBlockOrAir(nBlockId);
      if (!nBlock) continue;
      const rotation = space.getVoxelRotationAt(nvx, nvy, nvz);
      const nTransparency = BlockUtils.getBlockRotatedTransparency(
        nBlock,
        rotation,
      );
      const nVoxel: Coords3 = [nvx, nvy, nvz];
      const dynamicTorchLightLevel = isSunlight
        ? 0
        : BlockUtils.getBlockTorchLightLevelAt(nBlock, color, nVoxel, {
            getVoxelAt: (x, y, z) => space.getVoxelAt(x, y, z),
            getVoxelRotationAt: (x, y, z) => space.getVoxelRotationAt(x, y, z),
            getVoxelStageAt: (x, y, z) => space.getVoxelStageAt(x, y, z),
          });

      if (
        dynamicTorchLightLevel === 0 &&
        !LightUtils.canEnterInto(nTransparency, ox, oy, oz)
      ) {
        continue;
      }

      // A remaining emitter the front crosses shines again at its own level,
      // whichever branch it lands in below: one lit brighter by the removed
      // light (a dim lamp beside a bright one) is zeroed like any cell, and
      // the liveness filter cannot keep it as fill once its value is gone.
      if (!isSunlight && dynamicTorchLightLevel > 0) {
        emitters.push({ voxel: nVoxel, level: dynamicTorchLightLevel });
      }

      if (
        nl < level ||
        (isSunlight &&
          oy === -1 &&
          level === maxLightLevel &&
          nl === maxLightLevel)
      ) {
        queue.push({ voxel: [nvx, nvy, nvz], level: nl });
        if (isSunlight) {
          space.setSunlightAt(nvx, nvy, nvz, 0);
        } else {
          space.setTorchLightAt(nvx, nvy, nvz, 0, color);
        }
      } else if (isSunlight && oy === -1 ? nl > level : nl >= level) {
        // Light at or above the front came from somewhere else: it is the
        // boundary to reflood from, never something to zero. Zeroing it too
        // chased every connected field of this colour back to its emitters,
        // far past the job box the result is merged through, and cut the
        // surviving light off in a straight line on the box edge.
        fill.push({ voxel: [nvx, nvy, nvz], level: nl });
      }
    }
  }

  const liveFill = LightUtils.retainLiveFillNodes(fill, (vx, vy, vz) =>
    isSunlight
      ? space.getSunlightAt(vx, vy, vz)
      : space.getTorchLightAt(vx, vy, vz, color),
  ).concat(emitters);

  const pendingRemovals = budgetExceeded ? queue.slice(head) : [];
  if (budgetExceeded) {
    console.warn(
      `[light-worker] removal exceeded node budget (${nodeBudget}); deferring ` +
        `${pendingRemovals.length} unvisited node(s) to a follow-up job instead of ` +
        `leaving stale light behind`,
    );
  }

  return { fill: LightUtils.dedupeFillQueue(liveFill), pendingRemovals };
}

type PackedLightWorkerJob = Omit<LightWorkerJob, "lightOps"> & {
  seeds: Int32Array;
};

type LightWorkerJob = {
  jobId: string;
  color: LightColor;
  boundingBox: { min: Coords3; shape: Coords3 };
  lightOps: {
    removals: Coords3[];
    floods: LightNode[];
    pendingRemovals?: LightNode[];
  };
};

/** One job's removals and floods, written into `space`. */
function runLightJob(
  job: LightWorkerJob,
  space: BoundedSpace,
  options: LightJobOptions,
) {
  const { jobId, color, boundingBox, lightOps } = job;

  const { min, shape } = boundingBox;
  const maxCoords: Coords3 = [
    min[0] + shape[0],
    min[1] + shape[1],
    min[2] + shape[2],
  ];

  // Nodes a prior job on this same box couldn't finish before hitting its
  // node budget. Gathered here and sent back again (as `pendingFloods` /
  // `pendingRemovals`) if this job bails too, so a pathological region
  // (e.g. a long open sunlight shaft under a floating island) converges
  // over a few follow-up jobs instead of shipping with a permanently
  // half-lit hole.
  const pendingFloods: LightNode[] = [];
  let pendingRemovals: LightNode[] = [];

  if (lightOps.removals.length > 0 || lightOps.pendingRemovals?.length) {
    const { fill: fillQueue, pendingRemovals: stillPendingRemovals } =
      removeLightsBatch(
        space,
        lightOps.removals,
        color,
        min,
        maxCoords,
        options,
        lightOps.pendingRemovals ?? [],
      );
    pendingRemovals = stillPendingRemovals;

    if (fillQueue.length > 0) {
      for (const node of fillQueue) {
        const [vx, vy, vz] = node.voxel;
        if (color === "SUNLIGHT") {
          space.setSunlightAt(vx, vy, vz, node.level);
        } else {
          space.setTorchLightAt(vx, vy, vz, node.level, color);
        }
      }

      pendingFloods.push(
        ...floodLight(space, fillQueue, color, min, maxCoords, options),
      );
    }
  }

  // A deferred seed names an opened cell and asks for its neighbours' light
  // as it stands in this snapshot — which already carries every earlier
  // batch's result, unlike the main thread at analysis time. A leftover
  // flood node from a prior bailed-out job is already fully resolved (a
  // concrete level, not a deferred lookup), so it passes through as-is.
  const floods: LightNode[] = LightUtils.resolveDeferredSeeds(
    space,
    lightOps.floods,
    color,
    options.maxHeight,
  );

  if (floods.length > 0) {
    // A seed only ever raises its cell. The removal's refill above may
    // already have brought brighter light back into it — a dim lamp placed
    // inside a torch's glow — and writing the seed over that left the
    // lamp's own cell darker than the server's, which keeps the max too.
    floods.forEach((node) => {
      const [vx, vy, vz] = node.voxel;
      if (color === "SUNLIGHT") {
        if (space.getSunlightAt(vx, vy, vz) < node.level) {
          space.setSunlightAt(vx, vy, vz, node.level);
        }
      } else if (space.getTorchLightAt(vx, vy, vz, color) < node.level) {
        space.setTorchLightAt(vx, vy, vz, node.level, color);
      }
    });

    pendingFloods.push(
      ...floodLight(space, floods, color, min, maxCoords, options),
    );
  }

  return {
    jobId,
    modifiedChunks: space.getModifiedChunks().map((chunk) => ({
      coords: chunk.chunk.coords,
      lights: chunk.chunk.lights.data,
      minY: chunk.minY,
      maxY: chunk.maxY,
    })),
    borderNeighbors: space.getBorderNeighbors(),
    pendingFloods: pendingFloods.length > 0 ? pendingFloods : undefined,
    pendingRemovals: pendingRemovals.length > 0 ? pendingRemovals : undefined,
  };
}

onmessage = function (e) {
  const { type } = e.data;

  if (type === "init") {
    registry = Registry.deserialize(e.data.registryData);
    // Light reads a block's levels, transparency and pattern rules, never
    // its faces, and the faces are most of a registry: with them each light
    // worker held twice what it uses.
    for (const block of registry.blocksById.values()) {
      block.faces = [];
      for (const pattern of block.dynamicPatterns ?? []) {
        for (const part of pattern.parts) part.faces = [];
      }
    }
    return;
  }

  if (type === "batchOperations") {
    const { chunksData, chunkGridDimensions, chunkGridOffset, options } =
      e.data;

    // A group of jobs shares this one snapshot (`jobs`), each with its
    // seeds packed into one list of integers; a lone job may still arrive
    // with its fields on the message itself and is answered in the same
    // flat shape.
    const grouped = Array.isArray(e.data.jobs);
    const jobs: LightWorkerJob[] = grouped
      ? (e.data.jobs as PackedLightWorkerJob[]).map(
          ({ jobId, color, boundingBox, seeds }) => ({
            jobId,
            color,
            boundingBox,
            lightOps: unpackLightSeeds(seeds),
          }),
        )
      : [
          {
            jobId: e.data.jobId,
            color: e.data.color,
            boundingBox: e.data.boundingBox,
            lightOps: e.data.lightOps,
          },
        ];

    const [gridWidth, gridDepth] = chunkGridDimensions;
    const [gridOffsetX, gridOffsetZ] = chunkGridOffset;

    const chunkGrid: (RawChunk | null)[][] = [];
    let idx = 0;
    for (let x = 0; x < gridWidth; x++) {
      chunkGrid[x] = [];
      for (let z = 0; z < gridDepth; z++) {
        const data = chunksData[idx++];
        chunkGrid[x][z] = data ? RawChunk.deserialize(data) : null;
      }
    }

    // Each job keeps its own record of what it wrote, over the chunks they
    // all share: a later job reads the earlier ones' light, as it would have
    // had they landed first, and a chunk's lights go back once however many
    // jobs wrote into it.
    const results = jobs.map((job) =>
      runLightJob(
        job,
        new BoundedSpace(
          chunkGrid,
          gridWidth,
          gridDepth,
          gridOffsetX,
          gridOffsetZ,
          options.chunkSize,
        ),
        options,
      ),
    );

    const transferBuffers = Array.from(
      new Set(
        results.flatMap((result) =>
          result.modifiedChunks.map((chunk) => chunk.lights.buffer),
        ),
      ),
    ).filter((buffer): buffer is ArrayBuffer => buffer instanceof ArrayBuffer);

    postMessage(grouped ? { results } : results[0], {
      transfer: transferBuffers,
    });
  }
};
