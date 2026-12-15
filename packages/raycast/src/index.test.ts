import { AABB } from "@voxelize/aabb";
import { describe, expect, it } from "vitest";

import { raycast, raycastAABB } from ".";

const unitBlockAt = (x: number, y: number, z: number) =>
  new AABB(x, y, z, x + 1, y + 1, z + 1);

describe("raycastAABB", () => {
  it("only supports a ledge probe directly above the slanted surface", () => {
    const rail = unitBlockAt(0, 0, 0);
    rail.slab = { start: [0, 0], end: [1, 1], halfWidth: 0.1 };
    expect(raycastAABB([0.1, 1.2, 0.9], [0, -1, 0], rail)).toBeNull();
    const down = raycastAABB([0.2, 1.2, 0.3], [0, -1, 0], rail);
    expect(down?.axis).toBe(1);
    expect(down?.distance).toBeCloseTo(0.2);
    const across = raycastAABB([0, 0.5, 0.5], [1, 0, 0], rail);
    expect(across?.axis).toBe(0);
    expect(across?.distance).toBeCloseTo(0.5 - 0.1 * Math.SQRT2);
    expect(raycastAABB([0, 0.5, 0.5], [1, 0, 0], rail, 0.3)).toBeNull();
    const exit = raycastAABB([0.5, 0.5, 0.5], [0, 0, -1], rail);
    expect(exit?.distance).toBeCloseTo(0.1 * Math.SQRT2);
  });

  it("hits a block straight ahead at the near face", () => {
    const hit = raycastAABB([0.5, 0.5, 0.5], [1, 0, 0], unitBlockAt(3, 0, 0));
    expect(hit).toEqual({ axis: 0, distance: 2.5 });
  });

  it("stays finite when the origin sits exactly on a face plane of a zero-component axis", () => {
    // Facing +x with no z component, standing on the z = 40 voxel boundary:
    // the old slab test divided (minZ - originZ) = 0 by nz = 0 and produced
    // a NaN "hit". A NaN distance reached the third-person camera and put the
    // whole camera rig (audio listener included) at NaN.
    const hit = raycastAABB([10, 0.5, 40], [1, 0, 0], unitBlockAt(12, 0, 40));
    expect(hit).toEqual({ axis: 0, distance: 2 });
  });

  it("misses a block the ray runs alongside on a zero-component axis", () => {
    const hit = raycastAABB([10, 0.5, 41.5], [1, 0, 0], unitBlockAt(12, 0, 40));
    expect(hit).toBeNull();
  });

  it("reports the exit face when the origin is inside the block", () => {
    const hit = raycastAABB([0.5, 0.5, 0.5], [0, 0, 1], unitBlockAt(0, 0, 0));
    expect(hit).toEqual({ axis: 2, distance: 0.5 });
  });

  it("respects the max distance", () => {
    expect(
      raycastAABB([0.5, 0.5, 0.5], [1, 0, 0], unitBlockAt(3, 0, 0), 2),
    ).toBeNull();
  });
});

describe("raycast", () => {
  it("returns the closer of a post and angled span in either order", () => {
    const post = new AABB(0.375, 0, 0.375, 0.625, 1, 0.625);
    const span = unitBlockAt(0, 0, 0);
    span.slab = { start: [0, 0], end: [0.5, 0.5], halfWidth: 0.1 };
    for (const parts of [
      [post, span],
      [span, post],
    ]) {
      const hit = raycast(() => parts, [0, 0.5, 0.4], [1, 0, 0], 1);
      expect(hit?.point[0]).toBeCloseTo(0.4 - 0.1 * Math.SQRT2);
    }
  });

  it("walks the grid to the first solid voxel and returns a finite hit point", () => {
    const solid = new Set(["12,0,40"]);
    const result = raycast(
      (vx, vy, vz) =>
        solid.has(`${vx},${vy},${vz}`) ? [unitBlockAt(vx, vy, vz)] : [],
      [10, 0.5, 40],
      [1, 0, 0],
      8,
    );
    expect(result).toEqual({
      point: [12, 0.5, 40],
      normal: [-1, 0, 0],
      voxel: [12, 0, 40],
    });
  });

  it("returns null past the max distance", () => {
    const result = raycast(() => [], [0, 0, 0], [1, 0, 0], 4);
    expect(result).toBeNull();
  });
});
