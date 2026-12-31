import { describe, expect, it } from "vitest";

import { createChunkUniforms } from "./chunk-uniforms";
import { compiledFunction } from "./compiled-function";
import {
  bentNode,
  MAX_PARTING_FEET,
  partedNode,
  PlantParting,
} from "./plant-parting";

const parted = compiledFunction(partedNode);
const bent = compiledFunction(bentNode);

/** Where the tip of a plant one block tall goes that stands so far from the
 * feet. */
const tip = (x: number, z = 0, { level = 0, push = 1, height = 1 } = {}) => {
  const [leanX, leanZ, pressed] = parted({ x, z, level, push });
  return bent({ x: leanX, z: leanZ, pressed, height });
};

describe("plants that make way for feet", () => {
  it("lean away from the feet beside them, and less from far ones", () => {
    let last = Infinity;
    for (let x = 0.35; x < 1.7; x += 0.05) {
      const [aside, down] = tip(x);
      expect(aside).toBeLessThanOrEqual(last);
      expect(aside).toBeGreaterThanOrEqual(0);
      expect(down).toBeLessThanOrEqual(0);
      last = aside;
    }
    expect(tip(0.4)[0]).toBeGreaterThan(0.4);
    // Two boxes a block wide would touch here.
    expect(tip(0.9)[0]).toBeGreaterThan(0.25);
    expect(tip(1.55)).toEqual([0, -0, 0]);
    // The other way round on the other side.
    expect(tip(0, -0.5)[2]).toBeCloseTo(-tip(0.5)[0], 6);
  });

  it("lie down under the feet, without a jump from one side to the other", () => {
    expect(tip(0)[1]).toBeLessThan(-0.4);
    for (let x = -1.2; x < 1.2; x += 0.01)
      for (const axis of [0, 1])
        expect(Math.abs(tip(x + 0.01)[axis] - tip(x)[axis])).toBeLessThan(0.05);
  });

  it("hold at the root and keep the length of their stem", () => {
    expect(tip(0.4, 0, { height: 0 })).toEqual([0, -0, 0]);
    const [aside, down] = tip(0.62);
    expect(Math.hypot(aside, 1 + down)).toBeCloseTo(1, 6);
  });

  it("do not feel feet on another floor, and swing back after some", () => {
    expect(tip(0.4, 0, { level: 1.6 })).toEqual([0, -0, 0]);
    expect(tip(0.4, 0, { level: -1.6 })).toEqual([0, -0, 0]);
    const [back, down] = tip(0.4, 0, { push: -0.4 });
    expect(back).toBeLessThan(-0.1);
    expect(down).toBeGreaterThan(-0.1);
  });

  it("have room for so many feet at once", () => {
    const uniforms = createChunkUniforms();
    const parting = new PlantParting(uniforms);
    expect(parting.count).toBe(0);
    for (let i = 0; i < MAX_PARTING_FEET; i++)
      expect(parting.add(i, 24, -i, 0.5)).toBe(true);
    expect(parting.add(0, 0, 0)).toBe(false);
    expect(uniforms.partingCount.value).toBe(MAX_PARTING_FEET);
    expect(uniforms.parting.value[3].toArray()).toEqual([3, 24, -3, 0.5]);
    parting.clear();
    expect(parting.count).toBe(0);
  });
});
