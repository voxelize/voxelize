import { Color } from "three/webgpu";
import { describe, expect, it } from "vitest";

import { biomeTintAttribute } from "./biome-tint";
import { turnedWaterAt, turnedWaterIn, turnWater } from "./water-places";

/** The fluid bit (18) of a vertex's light word, and a tinted land vertex. */
const FLUID = 1 << 18;
const LAND = 0x80000000;

const milk = turnWater([
  { min: [18, 9, 2], max: [30, 14, 12], color: "#8fd6cf", amount: 0.8 },
]);
const { r, g, b } = new Color("#8fd6cf");
const bytes = [r, g, b, 1].map((value) => Math.round(value * 0.8 * 255));

/** The tint of vertices of the section at (16, 8, 0), 8 blocks high. */
function tints(
  points: number[][],
  {
    light = FLUID,
    land,
    water,
    units = 1,
    bias = 0,
  }: {
    light?: number;
    land?: Uint8Array;
    water?: Uint8Array;
    units?: number;
    bias?: number;
  } = {},
) {
  const at = points.flat().map((value) => (value + bias) * units);
  const { array } = biomeTintAttribute(
    units === 1 ? new Float32Array(at) : new Uint16Array(at),
    new Uint32Array(points.length).fill(light),
    land,
    16,
    units,
    bias,
    water,
    turnedWaterIn(milk, [16, 8, 0], [16, 8, 16]),
  );
  return points.map((_, i) => Array.from(array.slice(i * 4, i * 4 + 4)));
}

describe("water of one place", () => {
  it("wears its look inside the box and is plain over, under and beside it", () => {
    const plain = [0, 0, 0, 0];
    expect(
      tints([
        [4, 1.875, 5],
        [4, 0.875, 5],
        [4, 6.5, 5],
        [1.5, 1.875, 5],
        [4, 1.875, 13],
      ]),
    ).toEqual([bytes, plain, plain, plain, plain]);
  });

  it("goes before what the chunk says of its water, and leaves land alone", () => {
    const brown = new Uint8Array(
      [1, 2, 3, 4].flatMap(() => [102, 72, 33, 204]),
    );
    expect(
      tints(
        [
          [4, 1.875, 5],
          [4, 0.5, 5],
        ],
        { water: brown },
      ),
    ).toEqual([bytes, [102, 72, 33, 204]]);
    const land = new Uint8Array(12).fill(128);
    expect(tints([[4, 1.875, 5]], { land, light: LAND })).toEqual([
      [128, 128, 128, 0],
    ]);
  });

  it("reads packed positions as it reads plain ones", () => {
    const points = [
      [4, 1.875, 5],
      [4, 0.875, 5],
    ];
    expect(tints(points, { units: 256, bias: 8 })).toEqual(tints(points));
  });

  it("asks nothing of a section it does not reach into", () => {
    expect(turnedWaterIn(milk, [16, 16, 0], [16, 8, 16])).toBeUndefined();
    expect(turnedWaterIn(milk, [48, 8, 0], [16, 8, 16])).toBeUndefined();
    expect(turnedWaterIn([], [16, 8, 0], [16, 8, 16])).toBeUndefined();
  });

  it("tells an eye in it the same look, and drops a place that has not turned", () => {
    const look = turnedWaterAt(milk, 20, 9.5, 5)?.look;
    expect(look?.amount).toBe(0.8);
    expect(look?.g).toBeCloseTo(g, 5);
    expect(turnedWaterAt(milk, 20, 8.5, 5)).toBeUndefined();
    expect(
      turnWater([{ min: [0, 0, 0], max: [1, 1, 1], color: 0, amount: 0 }]),
    ).toEqual([]);
  });
});
