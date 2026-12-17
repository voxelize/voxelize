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
  const count = offsets?.length ?? voxels.length;
  for (let i = 0; i < count; i++) {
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

/**
 * Torchlight to take away where a chunk that just arrived meets a block
 * already relit for its drawn copy (in a loaded neighbour) that lets less
 * through than the server's (`dimsTorchlight`): the chunk brings the
 * server's light, which came through the server's block and is brighter
 * than the drawn block now passes, so a removal from the block itself
 * never reaches it (a removal only takes light dimmer than where it
 * starts). Every voxel on the chunk's rim within the light's reach of the
 * block, with light in a colour, is a removal of that colour; the flood
 * that follows lights them again through the drawn block.
 */
export function displayRimRemovals(
  chunk: RawChunk,
  dimmers: readonly Coords3[],
  removals = {
    red: [] as Coords3[],
    green: [] as Coords3[],
    blue: [] as Coords3[],
  },
) {
  const { size, maxHeight, maxLightLevel: reach } = chunk.options;
  const [minX, , minZ] = chunk.min;
  const maxX = minX + size - 1;
  const maxZ = minZ + size - 1;
  // Nearby blocks often cover the same rim. Mark visits before reading
  // light, including dark cells. Each edge gets one row, corners on X.
  const seen = dimmers.length > 1 ? new Uint8Array(4 * size * maxHeight) : null;
  for (const [vx, vy, vz] of dimmers) {
    const x0 = Math.max(minX, vx - reach);
    const x1 = Math.min(maxX, vx + reach);
    const z0 = Math.max(minZ, vz - reach);
    const z1 = Math.min(maxZ, vz + reach);
    const y0 = Math.max(0, vy - reach);
    const y1 = Math.min(maxHeight - 1, vy + reach);
    for (let x = x0; x <= x1; x++) {
      for (let z = z0; z <= z1; z++) {
        let column: number;
        if (x === minX) column = z - minZ;
        else if (x === maxX) column = size + z - minZ;
        else if (z === minZ) column = 2 * size + x - minX;
        else if (z === maxZ) column = 3 * size + x - minX;
        else continue;
        for (let y = y0; y <= y1; y++) {
          if (seen) {
            const index = column * maxHeight + y;
            if (seen[index]) continue;
            seen[index] = 1;
          }
          const light = chunk.getRawLight(x, y, z);
          if (LightUtils.extractRedLight(light)) removals.red.push([x, y, z]);
          if (LightUtils.extractGreenLight(light))
            removals.green.push([x, y, z]);
          if (LightUtils.extractBlueLight(light)) removals.blue.push([x, y, z]);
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
