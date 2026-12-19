import { Coords2, Coords3 } from "../../../types";
import { BlockUtils } from "../../../utils/block-utils";
import { LightColor, LightUtils } from "../../../utils/light-utils";
import { Block, BlockRotation } from "../block";
import type { LightNode } from "../index";
import { prepareLightFlood, unpackLightSeeds } from "../light-seeds";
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

type ModifiedChunk = {
  chunk: RawChunk;
  before?: Uint8Array;
  minY: number;
  maxY: number;
};

/**
 * Rows whose meshes read light from a neighbouring chunk's border.
 * A wall's face is lit by the air in front of it, even if the light
 * inside the wall never changes.
 */
type BorderNeighbor = {
  coords: Coords2;
  minY: number;
  maxY: number;
};

/**
 * Distinct chunk keys while |cz| < 2^21. An XOR hash maps (-1,-1) and
 * (1,1) alike, which can put one chunk's light into the other.
 */
function chunkKey(cx: number, cz: number): number {
  return cx * 4194304 + cz;
}

class BoundedSpace {
  private modifiedChunks = new Map<number, ModifiedChunk>();
  private borderNeighbors = new Map<number, BorderNeighbor>();

  constructor(
    private chunkGrid: (RawChunk | null)[][],
    private gridWidth: number,
    private gridDepth: number,
    private gridOffsetX: number,
    private gridOffsetZ: number,
    private chunkSize: number,
    private removalColor: LightColor | undefined,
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

  // Presence, reads and writes must all pick the same chunk. Divide before
  // flooring: 49 * (1 / 49) rounds below 1 and misses the first column.
  chunkAt(vx: number, vz: number) {
    return this.getChunkByCoords(
      Math.floor(vx / this.chunkSize),
      Math.floor(vz / this.chunkSize),
    );
  }

  private recordModifiedChunk(
    chunk: RawChunk,
    vx: number,
    vy: number,
    vz: number,
  ): void {
    const [cx, cz] = chunk.coords;
    const key = chunkKey(cx, cz);
    let change = this.modifiedChunks.get(key);
    if (!change) {
      change = { chunk, minY: vy, maxY: vy };
      if (this.removalColor)
        change.before = new Uint8Array(chunk.lights.data.length);
      this.modifiedChunks.set(key, change);
    } else {
      change.minY = Math.min(change.minY, vy);
      change.maxY = Math.max(change.maxY, vy);
    }

    const x = vx - chunk.min[0];
    const z = vz - chunk.min[2];
    // Pure floods only raise levels. A removal can clear and then restore a
    // whole region. Remember the first value per cell for this job alone:
    // other colours and other boxes can share this chunk in the same worker.
    if (change.before && this.removalColor) {
      const i = (x * chunk.options.maxHeight + vy) * this.chunkSize + z;
      if (!change.before[i])
        change.before[i] = 1 + levelOf(chunk.lights.data[i], this.removalColor);
    } else {
      this.recordBorders(cx, cz, x, vy, z);
    }
  }

  private recordBorders(
    cx: number,
    cz: number,
    x: number,
    y: number,
    z: number,
  ) {
    // At a corner vertex lighting also reads the diagonal. A one-cell
    // chunk has neighbours on both sides of the same cell.
    const last = this.chunkSize - 1;
    if (x === 0) this.recordBorderNeighbor(cx - 1, cz, y);
    if (x === last) this.recordBorderNeighbor(cx + 1, cz, y);
    if (z === 0) {
      this.recordBorderNeighbor(cx, cz - 1, y);
      if (x === 0) this.recordBorderNeighbor(cx - 1, cz - 1, y);
      if (x === last) this.recordBorderNeighbor(cx + 1, cz - 1, y);
    }
    if (z === last) {
      this.recordBorderNeighbor(cx, cz + 1, y);
      if (x === 0) this.recordBorderNeighbor(cx - 1, cz + 1, y);
      if (x === last) this.recordBorderNeighbor(cx + 1, cz + 1, y);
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

  getBlockAt(vx: number, vy: number, vz: number) {
    return resolveBlockOrAir(this.getVoxelAt(vx, vy, vz));
  }

  getVoxelAt(vx: number, vy: number, vz: number): number {
    const chunk = this.chunkAt(vx, vz);
    return chunk?.getVoxel(vx, vy, vz) ?? 0;
  }

  getVoxelRotationAt(vx: number, vy: number, vz: number): BlockRotation {
    const chunk = this.chunkAt(vx, vz);
    return chunk?.getVoxelRotation(vx, vy, vz) ?? new BlockRotation();
  }

  /** Rules naming a rotation read the raw bits, state or not. */
  getVoxelRuleRotationAt(vx: number, vy: number, vz: number): BlockRotation {
    return this.getVoxelRotationAt(vx, vy, vz);
  }

  getVoxelStageAt(vx: number, vy: number, vz: number): number {
    const chunk = this.chunkAt(vx, vz);
    return chunk?.getVoxelStage(vx, vy, vz) ?? 0;
  }

  getSunlightAt(vx: number, vy: number, vz: number): number {
    const chunk = this.chunkAt(vx, vz);
    return chunk?.getSunlight(vx, vy, vz) ?? 0;
  }

  getTorchLightAt(
    vx: number,
    vy: number,
    vz: number,
    color: LightColor,
  ): number {
    const chunk = this.chunkAt(vx, vz);
    return chunk?.getTorchLight(vx, vy, vz, color) ?? 0;
  }

  setSunlightAt(vx: number, vy: number, vz: number, level: number): void {
    const chunk = this.chunkAt(vx, vz);
    if (chunk) {
      this.recordModifiedChunk(chunk, vx, vy, vz);
      chunk.setSunlight(vx, vy, vz, level);
    }
  }

  setTorchLightAt(
    vx: number,
    vy: number,
    vz: number,
    level: number,
    color: LightColor,
  ): void {
    const chunk = this.chunkAt(vx, vz);
    if (chunk) {
      this.recordModifiedChunk(chunk, vx, vy, vz);
      chunk.setTorchLight(vx, vy, vz, level, color);
    }
  }

  /** Finalise this job before the next job can edit the same buffers. */
  finish() {
    const color = this.removalColor;
    if (color) {
      for (const [key, change] of this.modifiedChunks) {
        const { before, chunk, minY, maxY } = change;
        if (!before) continue;
        const { size, maxHeight } = chunk.options;
        const [cx, cz] = chunk.coords;
        const lights = chunk.lights.data;
        change.minY = maxHeight;
        change.maxY = -1;
        for (let x = 0; x < size; x++) {
          for (let y = minY; y <= maxY; y++) {
            const row = (x * maxHeight + y) * size;
            for (let z = 0; z < size; z++) {
              const i = row + z;
              if (!before[i] || before[i] === 1 + levelOf(lights[i], color))
                continue;
              change.minY = Math.min(change.minY, y);
              change.maxY = Math.max(change.maxY, y);
              this.recordBorders(cx, cz, x, y, z);
            }
          }
        }
        if (change.maxY < 0) this.modifiedChunks.delete(key);
      }
    }
    return {
      modifiedChunks: Array.from(
        this.modifiedChunks.values(),
        ({ chunk, minY, maxY }) => ({
          coords: chunk.coords,
          lights: chunk.lights.data,
          minY,
          maxY,
        }),
      ),
      // Keep border marks independent. A LOAD can replace the neighbour
      // before merge, invalidating its own writes but not this edge.
      borderNeighbors: Array.from(this.borderNeighbors.values()),
    };
  }
}

// Processed BFS prefixes are compacted away in blocks so a large flood's
// queue holds only its live frontier, not every node it ever visited — a
// blast-sized region used to retain millions of nodes and OOM the worker
// (which kills the whole renderer).
const QUEUE_COMPACT_INTERVAL = 8192;

// Rotation is encoded in the voxel itself. Upright words use the block's
// faces directly. Read the bits even on blocks marked non-rotatable to
// preserve the interpretation of old saves and stateful blocks.
function transparency(block: Block, raw: number) {
  return (raw & 0x00ff0000) === 0
    ? block.isTransparent
    : BlockUtils.getBlockRotatedTransparency(
        block,
        BlockUtils.extractRotation(raw),
      );
}

function levelOf(raw: number, color: LightColor) {
  switch (color) {
    case "SUNLIGHT":
      return LightUtils.extractSunlight(raw);
    case "RED":
      return LightUtils.extractRedLight(raw);
    case "GREEN":
      return LightUtils.extractGreenLight(raw);
    case "BLUE":
      return LightUtils.extractBlueLight(raw);
  }
}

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
  space: BoundedSpace,
  queue: LightNode[],
  color: LightColor,
  min: Coords3 | undefined,
  max: Coords3 | undefined,
  options: LightJobOptions,
): LightNode[] {
  const { maxHeight, minChunk, maxChunk, maxLightLevel, chunkSize } = options;

  // Clip once to the intersection of the world and job, both half-open.
  // Sunlight also travels down columns below the seed box.
  const x0 = Math.max(minChunk[0] * chunkSize, min?.[0] ?? -Infinity);
  const z0 = Math.max(minChunk[1] * chunkSize, min?.[2] ?? -Infinity);
  const x1 = Math.min((maxChunk[0] + 1) * chunkSize, max?.[0] ?? Infinity);
  const z1 = Math.min((maxChunk[1] + 1) * chunkSize, max?.[2] ?? Infinity);
  const isSunlight = color === "SUNLIGHT";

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

    const directSun = isSunlight && level === maxLightLevel;
    if (level === 0 || (level === 1 && !directSun)) continue;

    const [vx, vy, vz] = voxel;
    const raw = space.chunkAt(vx, vz)?.getRawValue(vx, vy, vz) ?? 0;
    const sourceBlock = resolveBlockOrAir(BlockUtils.extractID(raw));
    if (!sourceBlock) continue;
    const sourceTransparency =
      !isSunlight &&
      BlockUtils.getBlockTorchLightLevelAt(sourceBlock, color, voxel, space) > 0
        ? ALL_TRANSPARENT
        : transparency(sourceBlock, raw);

    for (const [ox, oy, oz] of VOXEL_NEIGHBORS) {
      const nvy = vy + oy;
      if (nvy < 0 || nvy >= maxHeight) continue;
      const nvx = vx + ox;
      const nvz = vz + oz;
      if (nvx < x0 || nvx >= x1 || nvz < z0 || nvz >= z1) continue;

      // A missing chunk is a hard stop. Elsewhere the field often already
      // holds at least the most this step can give, even before filtering.
      const chunk = space.chunkAt(nvx, nvz);
      if (!chunk) continue;
      const current = levelOf(chunk.getRawLight(nvx, nvy, nvz), color);
      if (current >= (directSun && oy === -1 ? level : level - 1)) continue;

      const nextRaw = chunk.getRawValue(nvx, nvy, nvz);
      const nBlock = resolveBlockOrAir(BlockUtils.extractID(nextRaw));
      if (!nBlock) continue;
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

      if (
        current >= nextLevel ||
        !LightUtils.canEnter(
          sourceTransparency,
          transparency(nBlock, nextRaw),
          ox,
          oy,
          oz,
        )
      )
        continue;

      if (isSunlight) {
        space.setSunlightAt(nvx, nvy, nvz, nextLevel);
      } else {
        space.setTorchLightAt(nvx, nvy, nvz, nextLevel, color);
      }

      queue.push({ voxel: [nvx, nvy, nvz], level: nextLevel });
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
  space: BoundedSpace,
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
      const chunk = space.chunkAt(nvx, nvz);
      if (!chunk) continue;
      const nl = levelOf(chunk.getRawLight(nvx, nvy, nvz), color);
      if (nl === 0) continue;

      const raw = chunk.getRawValue(nvx, nvy, nvz);
      const nBlock = resolveBlockOrAir(BlockUtils.extractID(raw));
      if (!nBlock) continue;
      const nVoxel: Coords3 = [nvx, nvy, nvz];
      const dynamicTorchLightLevel = isSunlight
        ? 0
        : BlockUtils.getBlockTorchLightLevelAt(nBlock, color, nVoxel, space);

      if (
        dynamicTorchLightLevel === 0 &&
        !LightUtils.canEnterInto(transparency(nBlock, raw), ox, oy, oz)
      )
        continue;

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
        queue.push({ voxel: nVoxel, level: nl });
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
        fill.push({ voxel: nVoxel, level: nl });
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
  let pendingFloods: LightNode[] = [];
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

    if (pendingRemovals.length) {
      // An unfinished removal still has old light beyond its frontier.
      // Carry both the boundary and unopened seeds to the last pass. There
      // prepareLightFlood checks them against the surviving light.
      pendingFloods = fillQueue.concat(lightOps.floods);
    } else if (fillQueue.length > 0) {
      for (const node of fillQueue) {
        const [vx, vy, vz] = node.voxel;
        if (color === "SUNLIGHT") {
          space.setSunlightAt(vx, vy, vz, node.level);
        } else {
          space.setTorchLightAt(vx, vy, vz, node.level, color);
        }
      }

      pendingFloods = floodLight(
        space,
        fillQueue,
        color,
        min,
        maxCoords,
        options,
      );
    }
  }

  if (!pendingRemovals.length && lightOps.floods.length) {
    const floods = prepareLightFlood(
      space,
      lightOps.floods,
      color,
      options.maxHeight,
    );
    const tail = floodLight(space, floods, color, min, maxCoords, options);
    if (tail.length) pendingFloods = pendingFloods.concat(tail);
  }

  return {
    jobId,
    ...space.finish(),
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
          job.lightOps.removals.length || job.lightOps.pendingRemovals?.length
            ? job.color
            : undefined,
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
