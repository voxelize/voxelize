import { describe, expect, it } from "vitest";

import { AABB } from ".";

describe("intersectsFootprint", () => {
  it("requires area inside a box and allows overhang", () => {
    const box = new AABB(0, 0, 0, 1, 1, 1);
    expect(box.intersectsFootprint(-0.25, 0.5, 0.25, 0.1)).toBe(false);
    expect(box.intersectsFootprint(-0.24, 0.5, 0.25, 0.1)).toBe(true);
  });

  it("checks sides, end caps and corners at both orientations", () => {
    for (const sign of [-1, 1]) {
      const box = new AABB(-0.1, 0, -0.1, 0.7, 1, 0.9);
      box.slab = {
        start: [0, sign < 0 ? 0.8 : 0],
        end: [0.6, sign > 0 ? 0.8 : 0],
        halfWidth: 0.1,
      };
      const shifted = box.clone().translate([8192, 0, -1024]);
      const overlaps = (x: number, z: number) =>
        shifted.intersectsFootprint(
          8192 + x,
          -1024 + (sign > 0 ? z : 0.8 - z),
          0.1,
          0.05,
        );
      expect(overlaps(0.3, 0.4)).toBe(true);
      expect(overlaps(0.3 + 0.8 * 0.209, 0.4 - 0.6 * 0.209)).toBe(true);
      expect(overlaps(0.3 + 0.8 * 0.211, 0.4 - 0.6 * 0.211)).toBe(false);
      expect(overlaps(0.6 + 0.6 * 0.101, 0.8 + 0.8 * 0.101)).toBe(false);
      expect(overlaps(-0.6 * 0.099, -0.8 * 0.099)).toBe(true);
      expect(overlaps(-0.19, 0.05)).toBe(false);
    }
  });
});
