import type { Coords3 } from "../../types";

import type { Block } from "./block";
import { applyBlockOverrides, type BlockOverride } from "./block-overrides";
import type { ProcessedUpdate, VoxelLightVolume } from "./lighting";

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
 * coordinates.
 */
export function findDisplayVoxels(
  voxels: ArrayLike<number>,
  size: number,
  maxHeight: number,
  min: Coords3,
  ids: Uint8Array,
): Coords3[] {
  const found: Coords3[] = [];
  const column = size * maxHeight;
  for (let index = 0; index < voxels.length; index++) {
    if (ids[voxels[index] & ID_MASK] === 0) continue;
    const x = Math.floor(index / column);
    const rest = index - x * column;
    const y = Math.floor(rest / size);
    const z = rest - y * size;
    found.push([min[0] + x, y, min[2] + z]);
  }
  return found;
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
