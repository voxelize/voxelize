import { describe, expect, it } from "vitest";

import {
  POSITION_STRIDE,
  SWAY_ANCHOR_X_SHIFT,
  SWAY_ANCHOR_Z_SHIFT,
  SWAY_PROFILE_MASK,
  packQuantizedPositions,
  padByteVectors,
  swayRootY,
  swaySampleCoordinate,
  swaysAsOne,
} from "./vertex-layout";

// Vertex formats WebGPU reads as they are: three widened a three-wide
// 16-bit position to 32 bits on every upload, and re-padded three-wide
// bytes vertex by vertex.
describe("chunk vertex layout", () => {
  it("packs quantized positions four-wide, the sway profile fourth", () => {
    const source = new Uint16Array([1, 2, 3, 400, 500, 600]);
    const packed = packQuantizedPositions(source, 7);
    expect(POSITION_STRIDE).toBe(4);
    expect(Array.from(packed)).toEqual([1, 2, 3, 7, 400, 500, 600, 7]);
  });

  it("writes into a given range of a larger array", () => {
    const out = new Uint16Array(12).fill(9);
    packQuantizedPositions(new Uint16Array([1, 2, 3]), 0, out.subarray(4, 8));
    expect(Array.from(out)).toEqual([9, 9, 9, 9, 1, 2, 3, 0, 9, 9, 9, 9]);
  });

  it("roots a plant at the floor of a sunk hitbox, never above its cell's", () => {
    expect(swayRootY([])).toBe(0);
    expect(swayRootY([{ minY: 0 }, { minY: 0.5 }])).toBe(0);
    expect(swayRootY([{ minY: 0.25 }])).toBe(0);
    expect(swayRootY([{ minY: -0.125 }, { minY: 0 }])).toBe(-0.125);
  });

  it("pads byte vectors four-wide", () => {
    expect(Array.from(padByteVectors(new Int8Array([1, -2, 3])))).toEqual([
      1, -2, 3, 0,
    ]);
  });
});

const UNITS = 64;

type Corner = [number, number, number];

/** The two sheets of a crossed plant `width` blocks wide, turned `turn`. */
function crossedSheets(width: number, turn = 0): Corner[][] {
  const half = width / 2;
  const sheet = (angle: number): Corner[] => {
    const [dx, dz] = [Math.cos(angle) * half, Math.sin(angle) * half];
    return [
      [0.5 - dx, 0, 0.5 - dz],
      [0.5 + dx, 0, 0.5 + dz],
      [0.5 - dx, 1, 0.5 - dz],
      [0.5 + dx, 1, 0.5 + dz],
    ];
  };
  return [sheet(Math.PI / 4 + turn), sheet(-Math.PI / 4 + turn)];
}

/** `sheets` standing in cell `cell`, quantized as the mesher's output is. */
function quantized(sheets: Corner[][], cell: Corner): Uint16Array {
  return Uint16Array.from(
    sheets
      .flat()
      .flatMap((corner) =>
        corner.map((value, axis) => Math.round((value + cell[axis]) * UNITS)),
      ),
  );
}

/** Where each vertex of a packed geometry samples the wind, as "x,z". */
function samplePoints(packed: Uint16Array): string[] {
  const points: string[] = [];
  for (let o = 0; o < packed.length; o += POSITION_STRIDE) {
    const lane = packed[o + 3];
    points.push(
      [
        swaySampleCoordinate(packed[o] / UNITS, lane, SWAY_ANCHOR_X_SHIFT),
        swaySampleCoordinate(packed[o + 2] / UNITS, lane, SWAY_ANCHOR_Z_SHIFT),
      ].join(","),
    );
  }
  return points;
}

// The wind is noise read at a point. Read at each vertex's own place, the
// two sheets of a crossed plant leant apart and its stem drew double.
describe("a plant's sway anchor", () => {
  const cell: Corner = [37, 40, 33];
  const middle = `${cell[0] + 0.5},${cell[2] + 0.5}`;

  it.each([
    ["a narrow cross", crossedSheets(0.6)],
    ["a cross corner to corner of its cell", crossedSheets(Math.SQRT2)],
    ["sprays reaching into the cells around", crossedSheets(1.7 * Math.SQRT2)],
    ["sprays turned off the diagonals", crossedSheets(1.7 * Math.SQRT2, 0.32)],
  ])("gives every vertex of %s one point to read the wind at", (_, sheets) => {
    const packed = packQuantizedPositions(
      quantized(sheets, cell),
      5,
      undefined,
      UNITS,
    );
    expect(new Set(samplePoints(packed))).toEqual(new Set([middle]));
    for (let o = 3; o < packed.length; o += POSITION_STRIDE) {
      expect(packed[o] & SWAY_PROFILE_MASK).toBe(5);
    }
  });

  it("keeps two plants side by side on points of their own", () => {
    const sheets = crossedSheets(1.7 * Math.SQRT2);
    const source = new Uint16Array(48);
    source.set(quantized(sheets, cell));
    source.set(quantized(sheets, [cell[0] + 1, cell[1], cell[2]]), 24);
    const points = samplePoints(
      packQuantizedPositions(source, 1, undefined, UNITS),
    );
    expect(new Set(points.slice(0, 8))).toEqual(new Set([middle]));
    expect(new Set(points.slice(8))).toEqual(
      new Set([`${cell[0] + 1.5},${cell[2] + 0.5}`]),
    );
  });

  it("leaves a vertex on its own position when nothing anchors it", () => {
    const source = quantized(crossedSheets(0.6), cell);
    const packed = packQuantizedPositions(source, 5);
    const points = samplePoints(packed);
    for (let v = 0; v < points.length; v++) {
      expect(packed[v * POSITION_STRIDE + 3]).toBe(5);
      expect(points[v]).toBe(
        `${source[v * 3] / UNITS},${source[v * 3 + 2] / UNITS}`,
      );
    }
  });

  it("leaves geometry that is not whole quads unanchored", () => {
    const packed = packQuantizedPositions(
      new Uint16Array([1, 2, 3, 4, 5, 6, 7, 8, 9]),
      2,
      undefined,
      UNITS,
    );
    expect(Array.from(packed)).toEqual([1, 2, 3, 2, 4, 5, 6, 2, 7, 8, 9, 2]);
  });
});

describe("what sways as one", () => {
  const face = (corners: Corner[]) => ({
    corners: corners.map((pos) => ({ pos })),
  });
  const cubeSide = face([
    [1, 0, 0],
    [1, 1, 0],
    [1, 0, 1],
    [1, 1, 1],
  ]);

  it("is a plant standing alone in its cell", () => {
    expect(swaysAsOne(crossedSheets(0.6).map(face))).toBe(true);
    expect(swaysAsOne(crossedSheets(Math.SQRT2).map(face))).toBe(true);
    expect(swaysAsOne(crossedSheets(1.7 * Math.SQRT2).map(face))).toBe(true);
  });

  it("is not a block that tiles with its neighbours, nor one with no faces", () => {
    expect(swaysAsOne([cubeSide])).toBe(false);
    expect(swaysAsOne([...crossedSheets(0.6).map(face), cubeSide])).toBe(false);
    expect(swaysAsOne([])).toBe(false);
  });
});
