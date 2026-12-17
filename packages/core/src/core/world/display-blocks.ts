import type { Coords3 } from "../../types";
import { LightUtils } from "../../utils/light-utils";

import type { Block } from "./block";
import { applyBlockOverrides, type BlockOverride } from "./block-overrides";
import type { ProcessedUpdate, VoxelLightVolume } from "./lighting";
import type { RawChunk } from "./raw-chunk";

/**
 * Display overrides (`World.setDisplayBlockOverrides`): changes the client
 * draws over the server's blocks (ice you can see into, stained glass that
 * colours the torchlight through it) while the server keeps its own blocks,
 * and with them the light every gameplay system reads. The client's copy
 * of the registry takes them after the world's overrides, so its mesh and
 * light workers mesh and light the drawn blocks; a chunk still arrives lit
 * the server's way, so each of its drawn blocks is relit on arrival as if
 * it had just turned from the server's block into the drawn one
 * (`displayRelightUpdates`). From then on the client's own relight of every
 * edit, its own and the server's alike, keeps that light.
 */

/** What a registry's display overrides changed. */
export type DisplayBlocks = {
  /** Each changed block as the server has it, by id. */
  serverBlocks: Map<number, Block>;
  /** 1 at each changed id (indexed by the voxel's id bits). */
  ids: Uint8Array;
  /** Names the registry does not hold, left out. */
  unknown: string[];
};

/** The id bits of a voxel value (`BlockUtils.extractID`). */
const ID_MASK = 0xffff;

/**
 * Applies `overrides` over a registry already holding the world's own
 * overrides, remembering the blocks they replace.
 */
export function applyDisplayBlockOverrides(
  registry: {
    blocksByName: Map<string, Block>;
    blocksById: Map<number, Block>;
  },
  overrides: readonly BlockOverride[],
): DisplayBlocks {
  const serverBlocks = new Map<number, Block>();
  for (const entry of overrides) {
    const block = registry.blocksByName.get(entry.name.toLowerCase());
    if (block && !serverBlocks.has(block.id)) serverBlocks.set(block.id, block);
  }
  const { unknown } = applyBlockOverrides(registry, overrides);
  const ids = new Uint8Array(ID_MASK + 1);
  for (const id of serverBlocks.keys()) ids[id & ID_MASK] = 1;
  return { serverBlocks, ids, unknown };
}

/**
 * Every voxel of a chunk's voxel data (`RawChunk.voxels`, laid out
 * [size][maxHeight][size]) whose block a display override changed, in world
 * coordinates. If available, `offsets` must be a complete list of candidates
 * in storage order for the current words and overrides.
 */
export function findDisplayVoxels(
  voxels: ArrayLike<number>,
  size: number,
  maxHeight: number,
  min: Coords3,
  ids: Uint8Array,
  offsets?: Uint32Array,
): Coords3[] {
  const found: Coords3[] = [];
  const column = size * maxHeight;
  const length = offsets?.length ?? voxels.length;
  for (let i = 0; i < length; i++) {
    const index = offsets ? offsets[i] : i;
    if (ids[voxels[index] & ID_MASK] === 0) continue;
    const x = Math.floor(index / column);
    const rest = index - x * column;
    const y = Math.floor(rest / size);
    const z = rest - y * size;
    found.push([min[0] + x, y, min[2] + z]);
  }
  return found;
}

/** Whether a block's drawn copy lets less torchlight through than the
 * server's: a filter added or deepened, more attenuation, opaque. */
export function dimsTorchlight(server: Block, drawn: Block): boolean {
  const filter = (block: Block) => block.lightFilter ?? [0, 0, 0];
  const [a, b] = [filter(server), filter(drawn)];
  return (
    b[0] > a[0] ||
    b[1] > a[1] ||
    b[2] > a[2] ||
    (drawn.lightAttenuation ?? 0) > (server.lightAttenuation ?? 0) ||
    (drawn.isOpaque && !server.isOpaque)
  );
}

type RimRemovals = Record<"red" | "green" | "blue", Coords3[]>;

/**
 * One incoming column, for the duration of one relight. Two filters on a
 * wall often cover almost the same rim. Remember even dark samples and
 * skip whole runs of 32 visited heights at once. Iterate low bits first
 * so the flood receives each channel in the original first-visit order.
 */
export class DisplayRimBatch {
  private readonly words: number;
  private readonly visited: Uint32Array;

  constructor(private readonly chunk: RawChunk) {
    const { size, maxHeight } = chunk.options;
    this.words = Math.ceil(maxHeight / 32);
    this.visited = new Uint32Array(size * size * this.words);
  }

  read(x: number, z: number, y0: number, y1: number, out: RimRemovals) {
    const { min, options } = this.chunk;
    const offset = ((x - min[0]) * options.size + z - min[2]) * this.words;
    const first = y0 >>> 5;
    const last = y1 >>> 5;
    for (let word = first; word <= last; word++) {
      const low = word === first ? -1 << (y0 & 31) : -1;
      const high = word === last ? -1 >>> (31 - (y1 & 31)) : -1;
      const i = offset + word;
      let bits = low & high & ~this.visited[i];
      if (!bits) continue;
      this.visited[i] |= bits;
      for (; bits; bits &= bits - 1) {
        const y = word * 32 + 31 - Math.clz32(bits & -bits);
        const light = this.chunk.getRawLight(x, y, z);
        if (LightUtils.extractRedLight(light)) out.red.push([x, y, z]);
        if (LightUtils.extractGreenLight(light)) out.green.push([x, y, z]);
        if (LightUtils.extractBlueLight(light)) out.blue.push([x, y, z]);
      }
    }
  }
}

/**
 * Torchlight to take away where a chunk that just arrived meets a block
 * already relit for its drawn copy (in a loaded neighbour) that lets less
 * through than the server's (`dimsTorchlight`): the chunk brings the
 * server's light, which came through the server's block and is brighter
 * than the drawn block now passes, so a removal from the block itself
 * never reaches it (a removal only takes light dimmer than where it
 * starts). Every voxel on the chunk's rim within the light's reach of the
 * block, with light in a colour, is a removal of that colour; the flood
 * that follows lights them again through the drawn block. `chunkMin` and
 * `chunkMax` are the chunk's first and last voxels (inclusive).
 * Supply a shared output to append disjoint batches in discovery order.
 */
export function displayRimRemovals(
  volume: Pick<VoxelLightVolume, "options" | "getTorchLightAt">,
  voxel: Coords3,
  chunkMin: Coords3,
  chunkMax: Coords3,
  reach: number,
  batch?: DisplayRimBatch,
  removals: RimRemovals = { red: [], green: [], blue: [] },
): RimRemovals {
  const [vx, vy, vz] = voxel;
  const x0 = Math.max(chunkMin[0], vx - reach);
  const x1 = Math.min(chunkMax[0], vx + reach);
  const z0 = Math.max(chunkMin[2], vz - reach);
  const z1 = Math.min(chunkMax[2], vz + reach);
  const y0 = Math.max(0, vy - reach);
  const y1 = Math.min(volume.options.maxHeight - 1, vy + reach);
  if (x0 > x1 || z0 > z1) return removals;
  if (batch) {
    for (let x = x0; x <= x1; x++) {
      if (x === chunkMin[0] || x === chunkMax[0]) {
        for (let z = z0; z <= z1; z++) batch.read(x, z, y0, y1, removals);
      } else {
        // Interior rows can touch at most two ends. Visit low z first
        // and let the bitset coalesce all overlaps between filters.
        if (z0 === chunkMin[2]) batch.read(x, z0, y0, y1, removals);
        if (z1 === chunkMax[2]) batch.read(x, z1, y0, y1, removals);
      }
    }
    return removals;
  }
  const onRim = (x: number, z: number) =>
    x === chunkMin[0] ||
    x === chunkMax[0] ||
    z === chunkMin[2] ||
    z === chunkMax[2];
  for (let x = x0; x <= x1; x++) {
    for (let z = z0; z <= z1; z++) {
      if (!onRim(x, z)) continue;
      for (let y = y0; y <= y1; y++) {
        if (volume.getTorchLightAt(x, y, z, "RED") > 0) {
          removals.red.push([x, y, z]);
        }
        if (volume.getTorchLightAt(x, y, z, "GREEN") > 0) {
          removals.green.push([x, y, z]);
        }
        if (volume.getTorchLightAt(x, y, z, "BLUE") > 0) {
          removals.blue.push([x, y, z]);
        }
      }
    }
  }
  return removals;
}

/**
 * The light updates that turn the server's light round `voxels` into the
 * drawn blocks' light: each voxel as if its block had just turned from the
 * server's (`serverBlocks`) into the one the volume holds now, so the
 * client's light analysis floods sunlight into see-through ice and takes a
 * stained pane's filter off the torchlight passing it. A voxel no longer
 * holding a changed block is left out.
 */
export function displayRelightUpdates(
  volume: VoxelLightVolume,
  voxels: readonly Coords3[],
  serverBlocks: ReadonlyMap<number, Block>,
): ProcessedUpdate[] {
  const updates: ProcessedUpdate[] = [];
  for (const [x, y, z] of voxels) {
    const id = volume.getVoxelAt(x, y, z);
    const oldBlock = serverBlocks.get(id);
    const newBlock = volume.getBlockAt(x, y, z);
    if (!oldBlock || !newBlock) continue;
    const rotation = volume.getVoxelRotationAt(x, y, z);
    const stage = volume.getVoxelStageAt(x, y, z);
    updates.push({
      voxel: [x, y, z],
      oldId: id,
      newId: id,
      oldBlock,
      newBlock,
      oldRotation: rotation,
      newRotation: rotation,
      oldStage: stage,
      stage,
    });
  }
  return updates;
}
