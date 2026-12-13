import { describe, expect, it } from "vitest";

import { cornerWeight } from "./cull-corners";

describe("cull corner weights", () => {
  it("weights a tip, an edge and a flat face, saturating at one", () => {
    const data = new Uint8Array(8).fill(255);
    const weight = (x: number, y: number, z: number) =>
      cornerWeight(data, [4, 2, 1], [0, 0, 0], [2, 2, 2], x, y, z);
    expect(weight(0, 0, 0)).toBe(0.25);
    expect(weight(1, 2, 0)).toBe(0.5);
    expect(weight(1, 1, 2)).toBe(1);
    expect(weight(1, 1, 1)).toBe(1);
    data.fill(0);
    expect(weight(1, 1, 1)).toBe(0);
  });

  it("respects strides and ignores bytes outside the declared bounds", () => {
    const data = new Uint8Array(64).fill(255);
    const stride = [2, 1, 12];
    // Only x=1..2, y=0, z=1..2 are valid around (2, 1, 2).
    data[14] = 10;
    data[16] = 20;
    data[26] = 30;
    data[28] = 40;
    const sample = (x: number, y: number, z: number) =>
      cornerWeight(data, stride, [1, 0, 1], [3, 1, 3], x, y, z);
    expect(sample(2, 1, 2)).toBe(100 / (4 * 255));
    expect(sample(1, 0, 1)).toBe(10 / (4 * 255));
    expect(sample(3, 1, 3)).toBe(40 / (4 * 255));
  });

  it("shares the same vertex across adjacent padded meshes", () => {
    // Each mesh emits two x columns, with one extra sample on both sides.
    const left = new Uint8Array(16);
    const right = new Uint8Array(16);
    for (let i = 0; i < left.length; i++) {
      left[i] = i;
      right[i] = i + 8;
    }
    const sample = (data: Uint8Array, x: number) =>
      cornerWeight(data, [4, 2, 1], [0, 0, 0], [4, 2, 2], x, 1, 1);
    expect(sample(left, 3)).toBe(92 / (4 * 255));
    expect(sample(left, 3)).toBe(sample(right, 1));
  });
});
