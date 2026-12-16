import type { Coords3 } from "../../types";
import { BlockUtils } from "../../utils/block-utils";
import { LightColor, LightUtils } from "../../utils/light-utils";

import type { LightOperations, VoxelLightVolume } from "./lighting";

type SeedNode = { voxel: Coords3; level: number };

/** Only for the world's private, unscheduled work. Keep the existing
 * prefix in place as new edit slices arrive behind a busy worker. */
export function accumulateLightSeeds(
  pending: LightOperations | null,
  slice: LightOperations,
): LightOperations {
  if (!pending) return slice;
  // A single large fill can exceed the argument limit of push(...items).
  for (const key of ["sunlight", "red", "green", "blue"] as const) {
    const removals = pending.removals[key];
    const floods = pending.floods[key];
    for (const voxel of slice.removals[key]) removals.push(voxel);
    for (const node of slice.floods[key]) floods.push(node);
  }
  pending.hasOperations ||= slice.hasOperations;
  return pending;
}

/**
 * Start from the field left by removals, in both the worker and sync paths.
 * A queued edit can be undone or replaced before the job gets its snapshot.
 * Neighbours and resumed flood nodes already hold their light. Only a live
 * emitter or the open sky can raise a seed above what the cell now holds.
 */
export function prepareLightFlood(
  space: Omit<VoxelLightVolume, "options">,
  seeds: SeedNode[],
  color: LightColor,
  maxHeight: number,
): SeedNode[] {
  const floods = LightUtils.resolveDeferredSeeds(
    space,
    seeds,
    color,
    maxHeight,
  );
  for (const node of floods) {
    const [x, y, z] = node.voxel;
    if (color === "SUNLIGHT") {
      const current = space.getSunlightAt(x, y, z);
      if (current >= node.level) continue;
      const block = space.getBlockAt(x, y, z);
      if (
        y !== maxHeight - 1 ||
        !block ||
        !LightUtils.canEnterInto(
          BlockUtils.getBlockRotatedTransparency(
            block,
            space.getVoxelRotationAt(x, y, z),
          ),
          0,
          -1,
          0,
        )
      ) {
        node.level = 0;
        continue;
      }
      node.level = LightUtils.beerLambertTransmit(
        node.level,
        block.lightAttenuation,
      );
      if (node.level > current) space.setSunlightAt(x, y, z, node.level);
    } else {
      const current = space.getTorchLightAt(x, y, z, color);
      if (current >= node.level) continue;
      const block = space.getBlockAt(x, y, z);
      const emission = block
        ? BlockUtils.getBlockTorchLightLevelAt(block, color, node.voxel, space)
        : 0;
      node.level = Math.max(current, emission);
      if (node.level > current)
        space.setTorchLightAt(x, y, z, node.level, color);
    }
  }
  return floods;
}

/** What one light job starts from. */
export type LightSeeds = {
  removals: Coords3[];
  floods: SeedNode[];
  pendingRemovals?: SeedNode[];
};

/**
 * A job's seeds as one list of integers, for the trip to a light worker: how
 * many removals, floods and pending removals, then each removal's voxel and
 * each node's voxel and level. A relight after a crater carries tens of
 * thousands of seeds, and posting them as objects made the page clone every
 * one on its main thread (tens of ms in a single frame); the list's buffer
 * is handed over instead, and the worker rebuilds the nodes on its own time.
 */
export function packLightSeeds(lightOps: LightSeeds): Int32Array {
  const { removals, floods } = lightOps;
  const pending = lightOps.pendingRemovals ?? [];
  const packed = new Int32Array(
    3 + removals.length * 3 + (floods.length + pending.length) * 4,
  );
  packed[0] = removals.length;
  packed[1] = floods.length;
  packed[2] = pending.length;
  let at = 3;
  for (let i = 0; i < removals.length; i += 1) {
    const voxel = removals[i];
    packed[at++] = voxel[0];
    packed[at++] = voxel[1];
    packed[at++] = voxel[2];
  }
  for (const nodes of [floods, pending]) {
    for (let i = 0; i < nodes.length; i += 1) {
      const { voxel, level } = nodes[i];
      packed[at++] = voxel[0];
      packed[at++] = voxel[1];
      packed[at++] = voxel[2];
      packed[at++] = level;
    }
  }
  return packed;
}

/** The seeds {@link packLightSeeds} packed, as a job holds them. */
export function unpackLightSeeds(packed: Int32Array): LightSeeds {
  const removals: Coords3[] = new Array(packed[0]);
  const floods: SeedNode[] = new Array(packed[1]);
  const pending: SeedNode[] = new Array(packed[2]);
  let at = 3;
  for (let i = 0; i < removals.length; i += 1) {
    removals[i] = [packed[at], packed[at + 1], packed[at + 2]];
    at += 3;
  }
  for (const nodes of [floods, pending]) {
    for (let i = 0; i < nodes.length; i += 1) {
      nodes[i] = {
        voxel: [packed[at], packed[at + 1], packed[at + 2]],
        level: packed[at + 3],
      };
      at += 4;
    }
  }
  return pending.length > 0
    ? { removals, floods, pendingRemovals: pending }
    : { removals, floods };
}
