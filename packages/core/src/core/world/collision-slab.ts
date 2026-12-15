import { AABB } from "@voxelize/aabb";

import type { Coords3 } from "../../types";

import {
  type BlockConditionalPart,
  type BlockRotation,
  NY_ROTATION,
  PY_ROTATION,
} from "./block";

/**
 * Mirror the server's CollisionSlab::turned in voxel-local space. A side
 * mount tips a prism out of the XZ plane, so use its declared boxes there.
 * The bounds include the corners where the slab crosses a voxel edge.
 */
export function slabSweepBox(
  slab: NonNullable<BlockConditionalPart["collisionSlab"]>,
  rotation?: BlockRotation,
): AABB | undefined {
  const { start, end, minY, maxY, halfWidth } = slab;
  if (!Array.isArray(start) || !Array.isArray(end)) return undefined;
  const a: Coords3 = [start[0], 0, start[1]];
  const b: Coords3 = [end[0], 0, end[1]];
  const inverted = rotation?.value === NY_ROTATION;
  if (rotation) {
    if (rotation.value !== PY_ROTATION && rotation.value !== NY_ROTATION)
      return undefined;
    rotation.rotateNode(a);
    rotation.rotateNode(b);
  }
  const dx = b[0] - a[0];
  const dz = b[2] - a[2];
  const length = Math.hypot(dx, dz);
  // A stale or malformed registry must leave the ordinary boxes solid.
  if (
    !Number.isFinite(length) ||
    length <= 0 ||
    !Number.isFinite(halfWidth) ||
    halfWidth <= 0 ||
    !Number.isFinite(minY) ||
    !Number.isFinite(maxY) ||
    minY >= maxY
  )
    return undefined;
  const widthScale = halfWidth / length;
  const padX = Math.abs(dz) * widthScale;
  const padZ = Math.abs(dx) * widthScale;
  const box = new AABB(
    Math.min(a[0], b[0]) - padX,
    inverted ? 1 - maxY : minY,
    Math.min(a[2], b[2]) - padZ,
    Math.max(a[0], b[0]) + padX,
    inverted ? 1 - minY : maxY,
    Math.max(a[2], b[2]) + padZ,
  );
  box.slab = { start: [a[0], a[2]], end: [b[0], b[2]], halfWidth };
  return box;
}
