import { Coords2, Coords3 } from "../../types";
import {
  BLUE_LIGHT,
  BlockUtils,
  ChunkUtils,
  GREEN_LIGHT,
  LightColor,
  LightUtils,
  RED_LIGHT,
  SUNLIGHT,
} from "../../utils";

import { Block, BlockRotation } from "./block";
import { Chunk } from "./chunk";

export { packLightSeeds, unpackLightSeeds } from "./light-seeds";

export type LightNode = {
  voxel: Coords3;
  level: number;
};

export type BoundingBox = {
  min: Coords3;
  shape: Coords3;
};

export type LightJob = {
  jobId: string;
  color: LightColor;
  lightOps: {
    removals: Coords3[];
    floods: LightNode[];
    /**
     * Removal-BFS nodes left over from a prior job that hit the worker's
     * node budget (see `light-worker.ts`'s `removeLightsBatch`). Unlike
     * `removals`, these already had their own light zeroed and must not be
     * re-read/re-zeroed — only their neighbours still need visiting.
     */
    pendingRemovals?: LightNode[];
  };
  boundingBox: BoundingBox;
  retryCount: number;
  batchId: number;
};

export type LightBatchResult = {
  color: LightColor;
  modifiedChunks: LightWorkerModifiedChunk[];
  borderNeighbors: LightWorkerBorderNeighbor[];
  boundingBox: BoundingBox;
};

export type LightBatch = {
  batchId: number;
  totalJobs: number;
  completedJobs: number;
  results: LightBatchResult[];
  jobs: LightJob[];
  /**
   * Jobs of this batch that have not been handed to a worker yet, grouped by
   * the chunk snapshot they share. Dispatch copies every chunk a group's
   * light can reach, so groups wait here as cheap descriptors instead of as
   * multi-megabyte copies.
   */
  pendingDispatch: LightJobGroup[];
};

/**
 * The jobs of one batch that read the same chunks, sent to one worker over
 * one snapshot.
 *
 * A batch builds a job per colour, and an edit's four colours cover almost
 * the same box: sent apart, each carried its own copy of every chunk in it,
 * so a fire spreading through a forest copied the same sixty chunks four
 * times a batch. The worker runs a group's jobs one after another on the one
 * copy; a chunk's light word holds all four channels and each job's result
 * is merged through its own colour mask, so they do not disturb each other.
 */
export type LightJobGroup = {
  jobs: LightJob[];
  /** The chunk rectangle the snapshot is laid out on, inclusive. */
  minChunk: Coords2;
  maxChunk: Coords2;
  /**
   * For each cell of the rectangle (x major, z minor, the order the
   * snapshot is sent in), whether any seed's light can reach that chunk.
   * Light travels at most `maxLightLevel` columns sideways from where it
   * starts — the same bound a job's box is built from — so a chunk further
   * than that from every seed is sent as absent, and the worker's floods
   * stop at it. A box grown around seeds along a diagonal or a ring is
   * mostly such chunks.
   */
  reachable: boolean[];
  reachableCount: number;
};

export type LightOperations = {
  removals: {
    sunlight: Coords3[];
    red: Coords3[];
    green: Coords3[];
    blue: Coords3[];
  };
  floods: {
    sunlight: LightNode[];
    red: LightNode[];
    green: LightNode[];
    blue: LightNode[];
  };
  hasOperations: boolean;
};

export type ProcessedUpdate = {
  voxel: Coords3;
  oldId: number;
  newId: number;
  oldBlock: Block;
  newBlock: Block;
  oldRotation: BlockRotation;
  newRotation: BlockRotation;
  oldStage: number;
  stage: number;
};

export type LightWorkerResult = {
  jobId: string;
  modifiedChunks: LightWorkerModifiedChunk[];
  /**
   * Rows whose meshes sample a changed border in another chunk, including
   * rows outside the range of this chunk's own light writes.
   */
  borderNeighbors: LightWorkerBorderNeighbor[];
  /**
   * Set when the worker hit its node budget mid-flood (e.g. a long open
   * sunlight shaft under a floating island) and deferred the rest of the
   * BFS rather than dropping it. The caller resubmits these as a follow-up
   * job on the same bounding box so the region ends up fully lit instead of
   * permanently partial.
   */
  pendingFloods?: LightNode[];
  pendingRemovals?: LightNode[];
};

export type LightWorkerBorderNeighbor = {
  coords: Coords2;
  minY: number;
  maxY: number;
};

export type LightWorkerModifiedChunk = {
  /** Attached on return. A replacement LOAD supersedes this result. */
  snapshot?: object;
  coords: Coords2;
  lights: Uint32Array;
  minY: number;
  maxY: number;
};

export const VOXEL_NEIGHBORS = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 0, 1],
  [0, 0, -1],
  [0, 1, 0],
  [0, -1, 0],
];

export type VoxelLightVolumeOptions = {
  chunkSize: number;
  maxHeight: number;
  maxLightLevel: number;
  minChunk: [number, number];
  maxChunk: [number, number];
};

/**
 * The narrow slice of the world that the client-side lighting algorithms
 * sense and mutate: voxel/block lookups plus light reads and writes. The
 * {@link World} satisfies this structurally, and tests can substitute a
 * plain in-memory implementation.
 */
export interface VoxelLightVolume {
  options: VoxelLightVolumeOptions;
  getBlockAt(px: number, py: number, pz: number): Block | null;
  getVoxelAt(px: number, py: number, pz: number): number;
  getVoxelRotationAt(px: number, py: number, pz: number): BlockRotation;
  /**
   * What light-level rules naming a rotation compare against, where
   * `getVoxelRotationAt` hides state kept in the rotation bits (see
   * `RuleLookups.getVoxelRuleRotationAt`).
   */
  getVoxelRuleRotationAt?(px: number, py: number, pz: number): BlockRotation;
  getVoxelStageAt(px: number, py: number, pz: number): number;
  getSunlightAt(px: number, py: number, pz: number): number;
  setSunlightAt(px: number, py: number, pz: number, level: number): void;
  getTorchLightAt(
    px: number,
    py: number,
    pz: number,
    color: LightColor,
  ): number;
  setTorchLightAt(
    px: number,
    py: number,
    pz: number,
    level: number,
    color: LightColor,
  ): void;
}

export function floodLight(
  world: VoxelLightVolume,
  queue: LightNode[],
  color: LightColor,
  min?: Coords3,
  max?: Coords3,
) {
  if (!queue.length) {
    return;
  }

  const { maxHeight, minChunk, maxChunk, maxLightLevel, chunkSize } =
    world.options;

  const [startCX, startCZ] = minChunk;
  const [endCX, endCZ] = maxChunk;

  const isSunlight = color === "SUNLIGHT";

  const blockCache = new Map<string, Block | null>();
  const rotationCache = new Map<string, BlockRotation>();

  const getCachedBlock = (vx: number, vy: number, vz: number): Block | null => {
    const key = `${vx},${vy},${vz}`;
    let block = blockCache.get(key);
    if (block === undefined) {
      block = world.getBlockAt(vx, vy, vz);
      blockCache.set(key, block);
    }
    return block;
  };

  const getCachedRotation = (
    vx: number,
    vy: number,
    vz: number,
  ): BlockRotation => {
    const key = `${vx},${vy},${vz}`;
    let rotation = rotationCache.get(key);
    if (!rotation) {
      rotation = world.getVoxelRotationAt(vx, vy, vz);
      rotationCache.set(key, rotation);
    }
    return rotation;
  };

  // Compact processed prefixes away so a large flood's queue holds only
  // its live frontier, mirroring the light worker's guard.
  const queueCompactInterval = 8192;
  let head = 0;
  while (head < queue.length) {
    if (head >= queueCompactInterval) {
      queue.splice(0, head);
      head = 0;
    }
    const node = queue[head++];
    const { voxel, level } = node;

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
      BlockUtils.getBlockTorchLightLevelAt(sourceBlock, color, voxel, world) > 0
        ? [true, true, true, true, true, true]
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

      const nextVoxel = [nvx, nvy, nvz] as Coords3;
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
          ? world.getSunlightAt(nvx, nvy, nvz)
          : world.getTorchLightAt(nvx, nvy, nvz, color)) >= nextLevel
      ) {
        continue;
      }

      if (isSunlight) {
        world.setSunlightAt(nvx, nvy, nvz, nextLevel);
      } else {
        world.setTorchLightAt(nvx, nvy, nvz, nextLevel, color);
      }

      queue.push({ voxel: nextVoxel, level: nextLevel });
    }
  }
}

export function removeLight(
  world: VoxelLightVolume,
  voxel: Coords3,
  color: LightColor,
) {
  const { maxHeight, maxLightLevel, chunkSize, minChunk, maxChunk } =
    world.options;

  const fill: LightNode[] = [];
  const queue: LightNode[] = [];

  const isSunlight = color === "SUNLIGHT";
  const [vx, vy, vz] = voxel;

  queue.push({
    voxel,
    level: isSunlight
      ? world.getSunlightAt(vx, vy, vz)
      : world.getTorchLightAt(vx, vy, vz, color),
  });

  if (isSunlight) {
    world.setSunlightAt(vx, vy, vz, 0);
  } else {
    world.setTorchLightAt(vx, vy, vz, 0, color);
  }

  let iterationCount = 0;
  const startTime = performance.now();

  let head = 0;
  while (head < queue.length) {
    iterationCount++;
    const node = queue[head++];
    const { voxel, level } = node;

    const [vx, vy, vz] = voxel;

    for (const [ox, oy, oz] of VOXEL_NEIGHBORS) {
      const nvy = vy + oy;

      if (nvy < 0 || nvy >= maxHeight) {
        continue;
      }

      const nvx = vx + ox;
      const nvz = vz + oz;
      const [ncx, ncz] = ChunkUtils.mapVoxelToChunk([nvx, nvy, nvz], chunkSize);

      if (
        ncx < minChunk[0] ||
        ncz < minChunk[1] ||
        ncx > maxChunk[0] ||
        ncz > maxChunk[1]
      ) {
        continue;
      }

      const nBlock = world.getBlockAt(nvx, nvy, nvz);
      if (!nBlock) {
        continue;
      }
      const rotation = world.getVoxelRotationAt(nvx, nvy, nvz);
      const nTransparency = BlockUtils.getBlockRotatedTransparency(
        nBlock,
        rotation,
      );

      if (
        (isSunlight
          ? true
          : BlockUtils.getBlockTorchLightLevel(nBlock, color) === 0) &&
        !LightUtils.canEnterInto(nTransparency, ox, oy, oz)
      ) {
        continue;
      }

      const nVoxel = [nvx, nvy, nvz] as Coords3;
      const nl = isSunlight
        ? world.getSunlightAt(nvx, nvy, nvz)
        : world.getTorchLightAt(nvx, nvy, nvz, color);

      if (nl === 0) {
        continue;
      }

      if (
        nl < level ||
        (isSunlight &&
          oy === -1 &&
          level === maxLightLevel &&
          nl === maxLightLevel)
      ) {
        queue.push({ voxel: nVoxel, level: nl });

        if (isSunlight) {
          world.setSunlightAt(nvx, nvy, nvz, 0);
        } else {
          world.setTorchLightAt(nvx, nvy, nvz, 0, color);
        }
      } else if (isSunlight && oy === -1 ? nl > level : nl >= level) {
        fill.push({ voxel: nVoxel, level: nl });
      }
    }
  }

  const endTime = performance.now();
  console.log(
    `removeLight executed in ${
      endTime - startTime
    }ms with ${iterationCount} iterations, color: ${color}`,
  );

  floodLight(world, fill, color);
}

/**
 * Batch remove light from multiple voxels that previously emitted the same light color.
 * This drastically improves performance when many contiguous light sources are removed at once.
 */
export function removeLightsBatch(
  world: VoxelLightVolume,
  voxels: Coords3[],
  color: LightColor,
) {
  if (!voxels.length) return;

  const { maxHeight, maxLightLevel } = world.options;
  const isSunlight = color === "SUNLIGHT";

  const queue: LightNode[] = [];
  const fill: LightNode[] = [];
  const emitters: LightNode[] = [];

  // Initialise the queue with all voxels to be cleared.
  voxels.forEach(([vx, vy, vz]) => {
    const level = isSunlight
      ? world.getSunlightAt(vx, vy, vz)
      : world.getTorchLightAt(vx, vy, vz, color);
    if (level === 0) return;

    // Push into queue and immediately clear the light so we don't visit twice.
    queue.push({ voxel: [vx, vy, vz], level });
    if (isSunlight) {
      world.setSunlightAt(vx, vy, vz, 0);
    } else {
      world.setTorchLightAt(vx, vy, vz, 0, color);
    }
  });

  let head = 0;
  while (head < queue.length) {
    const { voxel, level } = queue[head++];
    const [vx, vy, vz] = voxel;

    for (const [ox, oy, oz] of VOXEL_NEIGHBORS) {
      const nvy = vy + oy;
      if (nvy < 0 || nvy >= maxHeight) continue;

      const nvx = vx + ox;
      const nvz = vz + oz;

      const nBlock = world.getBlockAt(nvx, nvy, nvz);
      if (!nBlock) {
        continue;
      }
      const rotation = world.getVoxelRotationAt(nvx, nvy, nvz);
      const nTransparency = BlockUtils.getBlockRotatedTransparency(
        nBlock,
        rotation,
      );

      const emissionLevel = isSunlight
        ? 0
        : BlockUtils.getBlockTorchLightLevelAt(
            nBlock,
            color,
            [nvx, nvy, nvz],
            world,
          );

      if (
        emissionLevel === 0 &&
        !LightUtils.canEnterInto(nTransparency, ox, oy, oz)
      ) {
        continue;
      }

      const nl = isSunlight
        ? world.getSunlightAt(nvx, nvy, nvz)
        : world.getTorchLightAt(nvx, nvy, nvz, color);
      if (nl === 0) continue;

      // Mirrors the light worker's removeLightsBatch: a remaining emitter the
      // front crosses is reseeded at its own level, and light at or above the
      // front is refill boundary, never zeroed.
      if (emissionLevel > 0) {
        emitters.push({ voxel: [nvx, nvy, nvz], level: emissionLevel });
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
          world.setSunlightAt(nvx, nvy, nvz, 0);
        } else {
          world.setTorchLightAt(nvx, nvy, nvz, 0, color);
        }
      } else if (isSunlight && oy === -1 ? nl > level : nl >= level) {
        fill.push({ voxel: [nvx, nvy, nvz], level: nl });
      }
    }
  }

  const liveFill = LightUtils.retainLiveFillNodes(fill, (vx, vy, vz) =>
    isSunlight
      ? world.getSunlightAt(vx, vy, vz)
      : world.getTorchLightAt(vx, vy, vz, color),
  );
  const dedupedFill = LightUtils.dedupeFillQueue(liveFill.concat(emitters));
  for (const node of dedupedFill) {
    const [vx, vy, vz] = node.voxel;
    if (isSunlight) {
      world.setSunlightAt(vx, vy, vz, node.level);
    } else {
      world.setTorchLightAt(vx, vy, vz, node.level, color);
    }
  }

  floodLight(world, dedupedFill, color);
}

/**
 * Which faces of `block` let light through as it is turned. A block that is
 * not turned answers with its own list, not a copy: a mass edit asks this
 * twice a voxel. Read it, never change it.
 */
function transparencyAsTurned(
  block: Block,
  rotation: BlockRotation,
): boolean[] {
  if (block && Math.abs(rotation.value) < Number.EPSILON) {
    return block.isTransparent;
  }
  return BlockUtils.getBlockRotatedTransparency(block, rotation);
}

/** Whether a block's coloured-light filter takes anything off. */
function hasLightFilter(filter: readonly number[] | undefined): boolean {
  return !!filter && (filter[0] > 0 || filter[1] > 0 || filter[2] > 0);
}

/** Whether two blocks filter torch light alike (absent = none). */
function isSameLightFilter(
  a: readonly number[] | undefined,
  b: readonly number[] | undefined,
): boolean {
  if (!hasLightFilter(a) && !hasLightFilter(b)) return true;
  return !!a && !!b && a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

function isSameTransparency(a: boolean[], b: boolean[]): boolean {
  for (let side = 0; side < 6; side += 1) {
    if (a[side] !== b[side]) return false;
  }
  return true;
}

/**
 * A lamp outside the loaded disc can still light its rim. The client lacks
 * the old source and the obstructions in its chunk, so only a new snapshot
 * can settle that edge. Look for new RGB in the packet or old RGB crossing
 * a reachable border. Batch a whole packet before scanning each rim once.
 */
export function queueLightSpillRefresh(
  updates: { vx: number; vy: number; vz: number; light?: number }[],
  world: {
    options: VoxelLightVolumeOptions;
    getChunkByCoords(cx: number, cz: number): Chunk | undefined;
  },
  refresh: Set<string>,
  inFlight: WeakSet<object>,
) {
  const { chunkSize: size, maxLightLevel, maxHeight } = world.options;
  const reach = maxLightLevel - 1;
  const borders = new Map<Chunk, { lo: number; hi: number }>();
  for (const { vx, vy, vz, light = 0 } of updates) {
    const level = Math.max(
      LightUtils.extractRedLight(light),
      LightUtils.extractGreenLight(light),
      LightUtils.extractBlueLight(light),
    );
    for (
      let x = Math.floor((vx - reach) / size);
      x <= Math.floor((vx + reach) / size);
      x++
    ) {
      for (
        let z = Math.floor((vz - reach) / size);
        z <= Math.floor((vz + reach) / size);
        z++
      ) {
        const chunk = world.getChunkByCoords(x, z);
        if (!chunk?.isReady || refresh.has(chunk.name)) continue;
        const distance =
          Math.max(0, chunk.min[0] - vx, vx - chunk.max[0] + 1) +
          Math.max(0, chunk.min[2] - vz, vz - chunk.max[2] + 1);
        if (distance > reach) continue;
        // The previous snapshot may still be in transit with the lamp on.
        if (level > distance || inFlight.has(chunk.voxelSnapshotId)) {
          refresh.add(chunk.name);
          continue;
        }
        const dy = reach - distance;
        const range = borders.get(chunk);
        if (range) {
          range.lo = Math.min(range.lo, vy - dy);
          range.hi = Math.max(range.hi, vy + dy);
        } else borders.set(chunk, { lo: vy - dy, hi: vy + dy });
      }
    }
  }
  for (const [chunk, { lo, hi }] of borders) {
    if (refresh.has(chunk.name)) continue;
    const [x, , z] = chunk.min;
    rim: for (let y = Math.max(0, lo); y <= Math.min(hi, maxHeight - 1); y++) {
      for (let i = 0; i < size; i++) {
        const light =
          chunk.getRawLight(x, y, z + i) |
          chunk.getRawLight(x + size - 1, y, z + i) |
          chunk.getRawLight(x + i, y, z) |
          chunk.getRawLight(x + i, y, z + size - 1);
        if (light & 0xfff) {
          refresh.add(chunk.name);
          break rim;
        }
      }
    }
  }
}

// Each worker only merges light within its job's columns. Bound the
// pending area once per colour so a faraway edit in the dark stays cheap,
// without testing every edited voxel against every job. Sun shafts can
// reach well below the job's seeds, so height does not bound the columns.
function pendingColumns(jobs: readonly LightJob[], color: LightColor) {
  let x0 = Infinity,
    z0 = Infinity,
    x1 = -Infinity,
    z1 = -Infinity;
  for (const job of jobs) {
    if (job.color !== color) continue;
    const { min, shape } = job.boundingBox;
    x0 = Math.min(x0, min[0]);
    z0 = Math.min(z0, min[2]);
    x1 = Math.max(x1, min[0] + shape[0]);
    z1 = Math.max(z1, min[2] + shape[2]);
  }
  return (x: number, z: number) => x >= x0 && x < x1 && z >= z0 && z < z1;
}

export function analyzeLightOperations(
  world: VoxelLightVolume,
  processedUpdates: ProcessedUpdate[],
  pendingJobs: readonly LightJob[] = [],
): LightOperations {
  const { maxHeight, maxLightLevel } = world.options;

  const redRemoval: Coords3[] = [];
  const greenRemoval: Coords3[] = [];
  const blueRemoval: Coords3[] = [];
  const sunlightRemoval: Coords3[] = [];

  const redFlood: LightNode[] = [];
  const greenFlood: LightNode[] = [];
  const blueFlood: LightNode[] = [];
  const sunFlood: LightNode[] = [];

  // An earlier batch may still be lighting a cell that reads dark here.
  // For those channels let the worker check for zero on its own snapshot.
  const pendingSun = pendingColumns(pendingJobs, SUNLIGHT);
  const pendingRed = pendingColumns(pendingJobs, RED_LIGHT);
  const pendingGreen = pendingColumns(pendingJobs, GREEN_LIGHT);
  const pendingBlue = pendingColumns(pendingJobs, BLUE_LIGHT);
  const removeAt = (voxel: Coords3, changesSky: boolean) => {
    const [x, y, z] = voxel;
    if (changesSky && (pendingSun(x, z) || world.getSunlightAt(x, y, z)))
      sunlightRemoval.push(voxel);
    if (pendingRed(x, z) || world.getTorchLightAt(x, y, z, RED_LIGHT))
      redRemoval.push(voxel);
    if (pendingGreen(x, z) || world.getTorchLightAt(x, y, z, GREEN_LIGHT))
      greenRemoval.push(voxel);
    if (pendingBlue(x, z) || world.getTorchLightAt(x, y, z, BLUE_LIGHT))
      blueRemoval.push(voxel);
  };

  for (const update of processedUpdates) {
    const { voxel, oldBlock, newBlock, oldRotation, newRotation } = update;
    const [, vy] = voxel;

    const currentTransparency = transparencyAsTurned(oldBlock, oldRotation);
    const updatedTransparency = transparencyAsTurned(newBlock, newRotation);

    // Emission and colour filters affect only torch light. Changing a
    // transparent lamp in open sky used to remove and refill the entire
    // column below it. Dynamic emission still needs the RGB analysis.
    const changesSky =
      oldBlock.isOpaque !== newBlock.isOpaque ||
      oldBlock.lightAttenuation !== newBlock.lightAttenuation ||
      !isSameTransparency(currentTransparency, updatedTransparency);
    if (
      !changesSky &&
      !oldBlock.isLight &&
      !newBlock.isLight &&
      !oldBlock.dynamicPatterns &&
      !newBlock.dynamicPatterns &&
      isSameLightFilter(oldBlock.lightFilter, newBlock.lightFilter)
    ) {
      continue;
    }

    // Clear the cell whose optics changed. The removal front crosses its
    // old field in every direction. Targeting the neighbour of a closing
    // face directly can erase a surviving lamp, even in just one colour.
    removeAt(voxel, changesSky);

    if (newBlock.isLight || newBlock.dynamicPatterns) {
      const emit = (color: LightColor, queue: LightNode[]) => {
        const level = BlockUtils.getBlockTorchLightLevelAt(
          newBlock,
          color,
          voxel,
          world,
        );
        if (level > 0) queue.push({ voxel, level });
      };
      emit(RED_LIGHT, redFlood);
      emit(GREEN_LIGHT, greenFlood);
      emit(BLUE_LIGHT, blueFlood);
    }

    // A fully blocked channel had no removal front to re-light it.
    if (
      !newBlock.isOpaque &&
      (oldBlock.isOpaque ||
        oldBlock.lightAttenuation > newBlock.lightAttenuation ||
        oldBlock.lightFilter?.some(
          (level, i) => level > (newBlock.lightFilter?.[i] ?? 0),
        ) ||
        updatedTransparency.some((open, i) => open && !currentTransparency[i]))
    ) {
      // The same edit can remove the lamp beside this opening. Neighbours
      // are only sources after removals have finished, never at analysis.
      const opening = { voxel, level: LightUtils.LEVEL_FROM_NEIGHBORS };
      if (changesSky) sunFlood.push(opening);
      redFlood.push(opening);
      greenFlood.push(opening);
      blueFlood.push(opening);
    }
    if (
      changesSky &&
      vy === maxHeight - 1 &&
      LightUtils.canEnterInto(updatedTransparency, 0, -1, 0)
    ) {
      sunFlood.push({ voxel, level: maxLightLevel });
    }
  }

  const hasOperations =
    redRemoval.length > 0 ||
    greenRemoval.length > 0 ||
    blueRemoval.length > 0 ||
    sunlightRemoval.length > 0 ||
    redFlood.length > 0 ||
    greenFlood.length > 0 ||
    blueFlood.length > 0 ||
    sunFlood.length > 0;

  return {
    removals: {
      sunlight: sunlightRemoval,
      red: redRemoval,
      green: greenRemoval,
      blue: blueRemoval,
    },
    floods: {
      sunlight: sunFlood,
      red: redFlood,
      green: greenFlood,
      blue: blueFlood,
    },
    hasOperations,
  };
}

/** Every removal and flood seed across all colors — the work a batch buys. */
export function countLightSeeds(ops: LightOperations): number {
  const { removals, floods } = ops;
  return (
    removals.sunlight.length +
    removals.red.length +
    removals.green.length +
    removals.blue.length +
    floods.sunlight.length +
    floods.red.length +
    floods.green.length +
    floods.blue.length
  );
}

const LIGHT_OPS_KEY: Record<LightColor, keyof LightOperations["removals"]> = {
  SUNLIGHT: "sunlight",
  RED: "red",
  GREEN: "green",
  BLUE: "blue",
};

/**
 * Put built jobs back into an operation set — the inverse of
 * {@link buildLightJobs}.
 *
 * A memory-pressure shed drops a job's serialized chunk copies, which is the
 * allocation that matters, but it must not drop the seeds the job carried:
 * they describe voxel changes that are already applied and already meshed
 * with their old light, and nothing else ever comes back for them. A pit cut
 * into stone under pressure used to stay black until a reload, because the
 * shed nulled the pending ops and the log counted them as zero. Boxes and
 * clusters are recomputed when the seeds are built into jobs again, so only
 * the seeds need to survive.
 */
export function foldLightJobsBack(
  accumulated: LightOperations | null,
  jobs: Pick<LightJob, "color" | "lightOps">[],
): LightOperations | null {
  if (jobs.length === 0) return accumulated;

  const folded: LightOperations = accumulated
    ? mergeLightOperations(accumulated, {
        removals: { sunlight: [], red: [], green: [], blue: [] },
        floods: { sunlight: [], red: [], green: [], blue: [] },
        hasOperations: accumulated.hasOperations,
      })
    : {
        removals: { sunlight: [], red: [], green: [], blue: [] },
        floods: { sunlight: [], red: [], green: [], blue: [] },
        hasOperations: false,
      };

  for (const { color, lightOps } of jobs) {
    const key = LIGHT_OPS_KEY[color];
    folded.removals[key] = folded.removals[key].concat(lightOps.removals);
    folded.floods[key] = folded.floods[key].concat(lightOps.floods);
  }

  folded.hasOperations = countLightSeeds(folded) > 0;
  return folded.hasOperations ? folded : accumulated;
}

export function mergeLightOperations(
  existing: LightOperations,
  newOps: LightOperations,
): LightOperations {
  return {
    removals: {
      sunlight: [...existing.removals.sunlight, ...newOps.removals.sunlight],
      red: [...existing.removals.red, ...newOps.removals.red],
      green: [...existing.removals.green, ...newOps.removals.green],
      blue: [...existing.removals.blue, ...newOps.removals.blue],
    },
    floods: {
      sunlight: [...existing.floods.sunlight, ...newOps.floods.sunlight],
      red: [...existing.floods.red, ...newOps.floods.red],
      green: [...existing.floods.green, ...newOps.floods.green],
      blue: [...existing.floods.blue, ...newOps.floods.blue],
    },
    hasOperations: true,
  };
}

export function buildLightJobs(
  lightOps: LightOperations,
  batchId: number,
  options: VoxelLightVolumeOptions,
  allocateJobId: (color: LightColor) => string,
): LightJob[] {
  const { maxLightLevel, chunkSize, minChunk, maxChunk, maxHeight } = options;

  const colorData: {
    color: LightColor;
    removals: Coords3[];
    floods: LightNode[];
  }[] = [
    {
      color: "SUNLIGHT",
      removals: lightOps.removals.sunlight,
      floods: lightOps.floods.sunlight,
    },
    {
      color: "RED",
      removals: lightOps.removals.red,
      floods: lightOps.floods.red,
    },
    {
      color: "GREEN",
      removals: lightOps.removals.green,
      floods: lightOps.floods.green,
    },
    {
      color: "BLUE",
      removals: lightOps.removals.blue,
      floods: lightOps.floods.blue,
    },
  ];

  const jobsForBatch: LightJob[] = [];

  // Ops separated by more than twice the max light level cannot influence
  // each other's light, so they split into independent jobs with small
  // boxes. One merged box used to span every scattered random-tick update
  // across the render distance — and every chunk in that box got
  // serialized per color, a renderer-killing burst.
  const clusterReach = maxLightLevel * 2;

  type LightCluster = {
    minX: number;
    minY: number;
    minZ: number;
    maxX: number;
    maxY: number;
    maxZ: number;
    removals: Coords3[];
    floods: LightNode[];
  };

  // The world's own extent. Light is stored in chunks, so a seed outside
  // them has nowhere to be written and is never made into work: an update
  // for a voxel past the world's edge (a bounded world, an edit sent out of
  // range) used to leave a job whose clamped box had negative size, which
  // threw in the grouping below on every later batch.
  const worldMinX = minChunk[0] * chunkSize;
  const worldMinZ = minChunk[1] * chunkSize;
  const worldMaxX = (maxChunk[0] + 1) * chunkSize - 1;
  const worldMaxZ = (maxChunk[1] + 1) * chunkSize - 1;
  const isInWorld = (voxel: Coords3) =>
    voxel[0] >= worldMinX &&
    voxel[0] <= worldMaxX &&
    voxel[2] >= worldMinZ &&
    voxel[2] <= worldMaxZ &&
    voxel[1] >= 0 &&
    voxel[1] < maxHeight;

  colorData.forEach(({ color, removals: allRemovals, floods: allFloods }) => {
    const removals = allRemovals.filter(isInWorld);
    const floods = allFloods.filter((node) => isInWorld(node.voxel));
    if (removals.length === 0 && floods.length === 0) return;

    const clusters: LightCluster[] = [];

    const place = (x: number, y: number, z: number): LightCluster => {
      for (const cluster of clusters) {
        if (
          x >= cluster.minX - clusterReach &&
          x <= cluster.maxX + clusterReach &&
          y >= cluster.minY - clusterReach &&
          y <= cluster.maxY + clusterReach &&
          z >= cluster.minZ - clusterReach &&
          z <= cluster.maxZ + clusterReach
        ) {
          cluster.minX = Math.min(cluster.minX, x);
          cluster.minY = Math.min(cluster.minY, y);
          cluster.minZ = Math.min(cluster.minZ, z);
          cluster.maxX = Math.max(cluster.maxX, x);
          cluster.maxY = Math.max(cluster.maxY, y);
          cluster.maxZ = Math.max(cluster.maxZ, z);
          return cluster;
        }
      }
      const fresh: LightCluster = {
        minX: x,
        minY: y,
        minZ: z,
        maxX: x,
        maxY: y,
        maxZ: z,
        removals: [],
        floods: [],
      };
      clusters.push(fresh);
      return fresh;
    };

    for (const voxel of removals) {
      place(voxel[0], voxel[1], voxel[2]).removals.push(voxel);
    }
    for (const node of floods) {
      place(node.voxel[0], node.voxel[1], node.voxel[2]).floods.push(node);
    }

    // Growing bounds can bring clusters into reach of one another.
    let didMerge = true;
    while (didMerge) {
      didMerge = false;
      outer: for (let i = 0; i < clusters.length; i++) {
        for (let j = i + 1; j < clusters.length; j++) {
          const a = clusters[i];
          const b = clusters[j];
          if (
            a.minX - clusterReach <= b.maxX &&
            b.minX - clusterReach <= a.maxX &&
            a.minY - clusterReach <= b.maxY &&
            b.minY - clusterReach <= a.maxY &&
            a.minZ - clusterReach <= b.maxZ &&
            b.minZ - clusterReach <= a.maxZ
          ) {
            a.minX = Math.min(a.minX, b.minX);
            a.minY = Math.min(a.minY, b.minY);
            a.minZ = Math.min(a.minZ, b.minZ);
            a.maxX = Math.max(a.maxX, b.maxX);
            a.maxY = Math.max(a.maxY, b.maxY);
            a.maxZ = Math.max(a.maxZ, b.maxZ);
            a.removals = a.removals.concat(b.removals);
            a.floods = a.floods.concat(b.floods);
            clusters.splice(j, 1);
            didMerge = true;
            break outer;
          }
        }
      }
    }

    for (const cluster of clusters) {
      let minX = cluster.minX - maxLightLevel;
      let minY = cluster.minY - maxLightLevel;
      let minZ = cluster.minZ - maxLightLevel;
      let maxX = cluster.maxX + maxLightLevel;
      let maxY = cluster.maxY + maxLightLevel;
      let maxZ = cluster.maxZ + maxLightLevel;

      minX = Math.max(minX, worldMinX);
      minZ = Math.max(minZ, worldMinZ);
      maxX = Math.min(maxX, worldMaxX);
      maxZ = Math.min(maxZ, worldMaxZ);
      minY = Math.max(minY, 0);
      maxY = Math.min(maxY, maxHeight - 1);

      const boundingBox: BoundingBox = {
        min: [minX, minY, minZ],
        shape: [maxX - minX + 1, maxY - minY + 1, maxZ - minZ + 1],
      };

      const jobId = allocateJobId(color);
      jobsForBatch.push({
        jobId,
        color,
        lightOps: { removals: cluster.removals, floods: cluster.floods },
        boundingBox,
        retryCount: 0,
        batchId,
      });
    }
  });

  return jobsForBatch;
}

function lightJobChunkRect(job: LightJob, chunkSize: number) {
  const { min, shape } = job.boundingBox;
  // buildLightJobs never makes one; said by name here, because the array
  // sized from this rectangle would otherwise fail as "Invalid array length".
  if (!(shape[0] > 0 && shape[2] > 0)) {
    throw new Error(
      `light job ${job.jobId} has an empty box (min ${min.join(",")}, shape ${shape.join(",")})`,
    );
  }
  return {
    minX: Math.floor(min[0] / chunkSize),
    minZ: Math.floor(min[2] / chunkSize),
    maxX: Math.floor((min[0] + shape[0] - 1) / chunkSize),
    maxZ: Math.floor((min[2] + shape[2] - 1) / chunkSize),
  };
}

/**
 * Sort a batch's jobs into the groups that share a chunk snapshot: jobs
 * whose chunk rectangles touch go to one worker together, and jobs with no
 * chunk in common stay apart so they still run side by side.
 */
export function groupLightJobs(
  jobs: LightJob[],
  options: Pick<VoxelLightVolumeOptions, "chunkSize" | "maxLightLevel">,
): LightJobGroup[] {
  const { chunkSize, maxLightLevel } = options;

  type Rect = { minX: number; minZ: number; maxX: number; maxZ: number };
  const pending: { rect: Rect; jobs: LightJob[] }[] = jobs.map((job) => ({
    rect: lightJobChunkRect(job, chunkSize),
    jobs: [job],
  }));

  // A grown rectangle can reach one it did not touch before.
  let didMerge = true;
  while (didMerge) {
    didMerge = false;
    outer: for (let i = 0; i < pending.length; i++) {
      for (let j = i + 1; j < pending.length; j++) {
        const a = pending[i].rect;
        const b = pending[j].rect;
        if (
          a.minX <= b.maxX &&
          b.minX <= a.maxX &&
          a.minZ <= b.maxZ &&
          b.minZ <= a.maxZ
        ) {
          a.minX = Math.min(a.minX, b.minX);
          a.minZ = Math.min(a.minZ, b.minZ);
          a.maxX = Math.max(a.maxX, b.maxX);
          a.maxZ = Math.max(a.maxZ, b.maxZ);
          pending[i].jobs = pending[i].jobs.concat(pending[j].jobs);
          pending.splice(j, 1);
          didMerge = true;
          break outer;
        }
      }
    }
  }

  return pending.map(({ rect, jobs: groupJobs }) => {
    const depth = rect.maxZ - rect.minZ + 1;
    const reachable: boolean[] = new Array(
      (rect.maxX - rect.minX + 1) * depth,
    ).fill(false);
    let reachableCount = 0;

    const reach = (vx: number, vz: number) => {
      const fromX = Math.max(
        rect.minX,
        Math.floor((vx - maxLightLevel) / chunkSize),
      );
      const toX = Math.min(
        rect.maxX,
        Math.floor((vx + maxLightLevel) / chunkSize),
      );
      const fromZ = Math.max(
        rect.minZ,
        Math.floor((vz - maxLightLevel) / chunkSize),
      );
      const toZ = Math.min(
        rect.maxZ,
        Math.floor((vz + maxLightLevel) / chunkSize),
      );
      for (let cx = fromX; cx <= toX; cx++) {
        for (let cz = fromZ; cz <= toZ; cz++) {
          const index = (cx - rect.minX) * depth + (cz - rect.minZ);
          if (!reachable[index]) {
            reachable[index] = true;
            reachableCount++;
          }
        }
      }
    };

    for (const { lightOps } of groupJobs) {
      for (const voxel of lightOps.removals) reach(voxel[0], voxel[2]);
      for (const { voxel } of lightOps.floods) reach(voxel[0], voxel[2]);
      for (const { voxel } of lightOps.pendingRemovals ?? []) {
        reach(voxel[0], voxel[2]);
      }
    }

    return {
      jobs: groupJobs,
      minChunk: [rect.minX, rect.minZ],
      maxChunk: [rect.maxX, rect.maxZ],
      reachable,
      reachableCount,
    };
  });
}

/**
 * Write one colour of a worker's light for `chunk` over the chunk's own,
 * inside the job's box and between rows `minY` and `maxY` (both included):
 * the rows the job wrote into, as the worker reports them. The rest of the
 * worker's copy is the chunk as it stood when the copy was made.
 */
export function mergeSingleColorResult(
  chunk: Chunk,
  lights: Uint32Array,
  color: LightColor,
  boundingBox: BoundingBox,
  minY = 0,
  maxY = Infinity,
) {
  const currentLights = chunk.lights.data;
  const mask = getLightColorMask(color);
  const inverseMask = ~mask >>> 0;
  const [minX, , minZ] = boundingBox.min;
  const [shapeX, , shapeZ] = boundingBox.shape;
  const maxX = minX + shapeX;
  const maxZ = minZ + shapeZ;
  const [chunkMinX, , chunkMinZ] = chunk.min;
  const { size, maxHeight } = chunk.options;

  const startX = Math.max(minX, chunkMinX);
  const endX = Math.min(maxX, chunkMinX + size);
  const startZ = Math.max(minZ, chunkMinZ);
  const endZ = Math.min(maxZ, chunkMinZ + size);
  const startY = Math.max(0, minY);
  const endY = Math.min(maxHeight, maxY + 1);

  for (let vx = startX; vx < endX; vx++) {
    const column = (vx - chunkMinX) * maxHeight * size;
    for (let vy = startY; vy < endY; vy++) {
      const row = column + vy * size - chunkMinZ;
      for (let vz = startZ; vz < endZ; vz++) {
        const index = row + vz;
        currentLights[index] =
          (currentLights[index] & inverseMask) | (lights[index] & mask);
      }
    }
  }
}

export function getLightColorMask(color: LightColor): number {
  switch (color) {
    case "SUNLIGHT":
      return 0xf000;
    case "RED":
      return 0x0f00;
    case "GREEN":
      return 0x00f0;
    case "BLUE":
      return 0x000f;
  }
}
