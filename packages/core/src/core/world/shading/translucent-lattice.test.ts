import { describe, expect, it } from "vitest";

import { SEE_THROUGH_ALPHA_TEST } from "../chunk-materials";
import { greedyFaceUvCpu } from "./face-uv";
import {
  LATTICE_HOLE_ALPHA,
  type LatticeAxis,
  type LatticeFace,
  latticeCrossing,
  latticeTexelAt,
  packLatticeFace,
  unpackLatticeFace,
} from "./translucent-lattice";

/** `value` as a half float stores it (round to nearest, 10 mantissa bits). */
const toHalf = (value: number) => {
  if (value === 0 || !Number.isFinite(value)) return value;
  const magnitude = Math.abs(value);
  const exponent = Math.max(Math.floor(Math.log2(magnitude)), -14);
  const step = 2 ** (exponent - 10);
  return Math.sign(value) * Math.round(magnitude / step) * step;
};

const normalize = (v: [number, number, number]): [number, number, number] => {
  const length = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / length, v[1] / length, v[2] / length];
};

/** The atlas the chunk shading lays out: 64 cells a side, 32 pixels a cell
 * (a 16-texel texture inside a quarter-cell margin). */
const CELLS = 64;
const PIXELS = CELLS * 32;

/**
 * The world centre of texel (column `i`, row `j`) of a block's face, worked
 * out from the face's own orientation (the inverse of `greedyFaceUv`, written
 * out per face rather than through it).
 */
const texelCentre = (
  axis: LatticeAxis,
  sign: 1 | -1,
  block: [number, number, number],
  i: number,
  j: number,
): [number, number, number] => {
  const u = (i + 0.5) / 16;
  const v = (j + 0.5) / 16;
  const [bx, by, bz] = block;
  if (axis === 0) {
    const x = bx + (sign > 0 ? 1 : 0);
    return sign > 0 ? [x, by + v, bz + 1 - u] : [x, by + v, bz + u];
  }
  if (axis === 1) {
    const y = by + (sign > 0 ? 1 : 0);
    return sign > 0 ? [bx + 1 - u, y, bz + v] : [bx + u, y, bz + 1 - v];
  }
  const z = bz + (sign > 0 ? 1 : 0);
  return sign > 0 ? [bx + u, by + v, z] : [bx + 1 - u, by + v, z];
};

describe("the sun's lattice half: a see-through face, as the receivers find it", () => {
  it("holds a face exactly in half floats: its plane from a whole-block origin, its cell, its plane code", () => {
    const origin: [number, number, number] = [-657, 88, 79];
    for (const axis of [0, 1, 2] as const) {
      for (const sign of [1, -1] as const) {
        for (const offset of [-127.9375, -40, -0.5, 0, 0.4375, 3, 64.0625, 127]) {
          const face: LatticeFace = {
            axis,
            sign,
            plane: origin[axis] + offset,
            cell: [63, 255],
            meanLuminance: 0.25,
          };
          const packed = packLatticeFace(face, origin);
          const stored = packed.map(toHalf) as [number, number, number, number];
          expect(unpackLatticeFace(stored, origin)).toEqual(face);
        }
      }
    }
    // No face, and the layer's clear (1, 1, 1, 1): nothing to look up.
    expect(unpackLatticeFace(packLatticeFace(null, origin), origin)).toBeNull();
    expect(unpackLatticeFace([1, 1, 1, 1], origin)).toBeNull();
  });

  it("looks up the texel the face draws where the receiver's sun ray crosses it (a known geometry)", () => {
    // Stained glass filling x 10..11, y 6..7, z 3..4; its +x face, in atlas
    // cell (3, 7); the sun up 45 degrees over +x.
    const face: LatticeFace = {
      axis: 0,
      sign: 1,
      plane: 11,
      cell: [3, 7],
      meanLuminance: 0.4,
    };
    const sunward = normalize([1, 1, 0]);
    // The floor at y 5: the ray from (9.3, 5, 3.4) crosses x = 11 at
    // y 6.7, z 3.4, the face's texel (16 * (1 - 0.4), 16 * 0.7) = (9, 11).
    const crossing = latticeCrossing([9.3, 5, 3.4], sunward, face)!;
    expect(crossing.at[0]).toBeCloseTo(11, 9);
    expect(crossing.at[1]).toBeCloseTo(6.7, 9);
    expect(crossing.at[2]).toBeCloseTo(3.4, 9);
    expect(latticeTexelAt([9.3, 5, 3.4], sunward, face, CELLS, PIXELS)).toEqual([
      3 * 32 + 8 + 9,
      7 * 32 + 8 + 11,
    ]);
    // On the face itself, or on its sun side: it filters nothing there.
    expect(latticeTexelAt([11, 6.5, 3.5], sunward, face, CELLS, PIXELS)).toBeNull();
    expect(latticeTexelAt([12, 6.5, 3.5], sunward, face, CELLS, PIXELS)).toBeNull();
    // A sun along the face: no crossing.
    expect(latticeCrossing([9, 5, 3], [0, 1, 0], face)).toBeNull();
  });

  it("gives every receiver in a face's light exactly the texel whose light reaches it, for every texel, face and sun", () => {
    // Each texel's centre on the face, carried down the sun to the floor:
    // the receiver there must read that same texel back. The lookup holds
    // no grid of its own: it is the texture's, at any sun.
    const suns = [
      normalize([0.6, 1, 0.3]),
      normalize([-0.5, 0.8, -0.7]),
      normalize([0.15, 1, -0.9]),
    ];
    const block: [number, number, number] = [-657, 89, 79];
    const cell: [number, number] = [21, 40];
    let checked = 0;
    for (const sunward of suns) {
      for (const axis of [0, 1, 2] as const) {
        for (const sign of [1, -1] as const) {
          // Only faces the sun reaches through from the front or back.
          if (Math.abs(sunward[axis]) < 0.1) continue;
          const plane = block[axis] + (sign > 0 ? 1 : 0);
          const face: LatticeFace = { axis, sign, plane, cell, meanLuminance: 0.3 };
          for (let i = 0; i < 16; i++) {
            for (let j = 0; j < 16; j++) {
              const at = texelCentre(axis, sign, block, i, j);
              // The receiver 2.5 blocks down the sun from the texel.
              const receiver: [number, number, number] = [
                at[0] - sunward[0] * 2.5,
                at[1] - sunward[1] * 2.5,
                at[2] - sunward[2] * 2.5,
              ];
              expect(latticeTexelAt(receiver, sunward, face, CELLS, PIXELS)).toEqual([
                cell[0] * 32 + 8 + i,
                cell[1] * 32 + 8 + j,
              ]);
              checked++;
            }
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(256 * 12);
  });

  it("orients each face's texels as the chunk shading draws them (greedyFaceUv)", () => {
    // The +z face reads x across and y up; the +x face reads -z across.
    expect(greedyFaceUvCpu([0, 0, 1], [0.25, 0.5, 0.9])).toEqual([0.25, 0.5]);
    expect(greedyFaceUvCpu([1, 0, 0], [0.9, 0.5, 0.25])).toEqual([0.75, 0.5]);
    expect(greedyFaceUvCpu([0, -1, 0], [0.25, 0.9, 0.5])).toEqual([0.25, 0.5]);
  });

  it("lets a hole's light through whole, as the see-through materials' alpha test drops it", () => {
    expect(LATTICE_HOLE_ALPHA).toBe(SEE_THROUGH_ALPHA_TEST);
  });
});
