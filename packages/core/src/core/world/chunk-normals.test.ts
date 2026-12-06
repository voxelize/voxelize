import { describe, expect, it } from "vitest";

import { computeNormalsFromBuffers } from "./chunk-normals";

const flatNormal = (a: number[], b: number[], c: number[]) => {
  const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const n = [
    e1[1] * e2[2] - e1[2] * e2[1],
    e1[2] * e2[0] - e1[0] * e2[2],
    e1[0] * e2[1] - e1[1] * e2[0],
  ];
  const len = Math.hypot(n[0], n[1], n[2]);
  return n.map((v) => v / len);
};

describe("chunk normals (the mesher's packing's twin)", () => {
  // Split along 1-2, as the mesher splits a quad.
  const indices = [0, 1, 2, 2, 1, 3];

  it("meets a bent quad's halves on one normal: the sum of theirs, not the last triangle's", () => {
    // A water surface sloping to one corner (corner 0 a block down): the
    // last-written triangle's normal on the shared corners shaded one half
    // as level and the other as a slope, a lighter triangle on the fall.
    const corners = [
      [0, 0, 1],
      [1, 1, 1],
      [0, 1, 0],
      [1, 1, 0],
    ];
    const normals = computeNormalsFromBuffers(corners.flat(), indices);
    const at = (v: number) => Array.from(normals.slice(v * 3, v * 3 + 3));
    const sloped = flatNormal(corners[0], corners[1], corners[2]);
    const level = flatNormal(corners[2], corners[1], corners[3]);
    const sum = sloped.map((v, i) => v + level[i]);
    const between = sum.map((v) => v / Math.hypot(sum[0], sum[1], sum[2]));
    at(0).forEach((v, i) => expect(v).toBeCloseTo(sloped[i], 6));
    at(3).forEach((v, i) => expect(v).toBeCloseTo(level[i], 6));
    for (const v of [1, 2]) {
      at(v).forEach((value, i) => expect(value).toBeCloseTo(between[i], 6));
    }
  });

  it("keeps a flat quad's own normal at every corner, bit for bit", () => {
    const corners = [0, 1, 1, 1, 1, 1, 0, 1, 0, 1, 1, 0];
    const normals = computeNormalsFromBuffers(corners, indices);
    // What each vertex always took: the last triangle's normal (the two
    // differ only in a zero's sign), signed zeros and all.
    const lastWins = new Float32Array(12);
    for (let i = 0; i < indices.length; i += 3) {
      const [a, b, c] = [indices[i], indices[i + 1], indices[i + 2]];
      const pick = (v: number) => corners.slice(v * 3, v * 3 + 3);
      const e1 = pick(b).map((v, k) => v - pick(a)[k]);
      const e2 = pick(c).map((v, k) => v - pick(a)[k]);
      const n = [
        e1[1] * e2[2] - e1[2] * e2[1],
        e1[2] * e2[0] - e1[0] * e2[2],
        e1[0] * e2[1] - e1[1] * e2[0],
      ];
      const len = Math.sqrt(n[0] * n[0] + n[1] * n[1] + n[2] * n[2]);
      for (const v of [a, b, c]) {
        n.forEach((value, k) => (lastWins[v * 3 + k] = value / len));
      }
    }
    Array.from(normals).forEach((value, i) =>
      expect(Object.is(value, lastWins[i])).toBe(true),
    );
  });
});
