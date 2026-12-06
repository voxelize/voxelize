import { abs, select, vec2 } from "three/tsl";

import type { Vec2Node, Vec3Node } from "./types";

/**
 * A greedy face's coordinates inside its atlas cell, from its normal and
 * its position (`local`, wrapped once per block for the texel, unwrapped
 * for the mip gradients). The chunk mesher lays a face's texture this way
 * (`greedyFaceUv` matches its corners' uvs), and the sun's coloured light
 * looks a face's texel up the same way where the sun ray through a
 * receiver crosses it (`sunTransmittance`).
 */
export function greedyFaceUv(normal: Vec3Node, local: Vec3Node): Vec2Node {
  const absNormal = abs(normal);
  return select(
    absNormal.y.greaterThan(0.5),
    select(
      normal.y.greaterThan(0),
      vec2(local.x.oneMinus(), local.z),
      vec2(local.x, local.z.oneMinus()),
    ),
    select(
      absNormal.x.greaterThan(0.5),
      select(
        normal.x.greaterThan(0),
        vec2(local.z.oneMinus(), local.y),
        vec2(local.z, local.y),
      ),
      select(
        normal.z.greaterThan(0),
        vec2(local.x, local.y),
        vec2(local.x.oneMinus(), local.y),
      ),
    ),
  );
}

/**
 * The CPU twin of {@link greedyFaceUv}: a face's coordinates inside its
 * atlas cell (0..1 each) for a point `local` (already wrapped to 0..1 per
 * block) on a face with outward `normal`.
 */
export function greedyFaceUvCpu(
  normal: readonly [number, number, number],
  local: readonly [number, number, number],
): [number, number] {
  const [nx, ny, nz] = normal;
  const [x, y, z] = local;
  if (Math.abs(ny) > 0.5) return ny > 0 ? [1 - x, z] : [x, 1 - z];
  if (Math.abs(nx) > 0.5) return nx > 0 ? [1 - z, y] : [z, y];
  return nz > 0 ? [x, y] : [1 - x, y];
}
