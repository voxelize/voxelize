import { Color, type ColorRepresentation } from "three/webgpu";

import type { waterLookInChunk } from "./biome-tint";

/**
 * Water of one place that has a look of its own: a milky hot spring in a
 * cave, a dyer's vat, a basin of lye (`WorldClientOptions.waterPlaces`).
 *
 * A region's look (`Chunk.waterTints`) covers whole columns of the map and
 * fades from one chunk corner to the next. This one ends at its box: water
 * above and below it in the same columns stays what it is. Lay the edges of
 * the box through rock or air, or let the water run out of it over a fall:
 * between two vertices on either side the look fades.
 */
export type WaterPlace = {
  /** The box in blocks, from `min` to `max`. A vertex of a water face inside
   * it takes the look. */
  min: readonly [number, number, number];
  max: readonly [number, number, number];
  /** The colour the water takes on in full light. */
  color: ColorRepresentation;
  /** How far it has turned from the world's plain water, 0 to 1. Turned
   * water is turbid: at 1 half a block of it hides what lies under it. */
  amount: number;
};

/** A place ready to be written into vertices. */
export type TurnedWater = Pick<WaterPlace, "min" | "max"> & {
  /** The colour (linear) premultiplied by the amount, and the amount: one
   * corner of a chunk's `waterTints`. */
  bytes: readonly [number, number, number, number];
  look: NonNullable<ReturnType<typeof waterLookInChunk>>;
};

/** The places a geometry reaches into, and where its zero lies in the world. */
export type TurnedWaterHere = {
  places: readonly TurnedWater[];
  origin: readonly [number, number, number];
};

export function turnWater(places: readonly WaterPlace[]): TurnedWater[] {
  return places
    .filter(({ amount }) => amount > 0)
    .map(({ min, max, color, amount }) => {
      const a = Math.min(1, amount);
      const { r, g, b } = new Color(color);
      const byte = (value: number) =>
        Math.round(Math.max(0, Math.min(1, value)) * a * 255);
      return {
        min,
        max,
        bytes: [byte(r), byte(g), byte(b), Math.round(a * 255)],
        look: { r, g, b, amount: a },
      };
    });
}

/** The place this point lies in: the first of them that holds it. */
export function turnedWaterAt(
  places: readonly TurnedWater[],
  x: number,
  y: number,
  z: number,
): TurnedWater | undefined {
  for (const place of places) {
    const { min, max } = place;
    if (
      x >= min[0] &&
      x <= max[0] &&
      y >= min[1] &&
      y <= max[1] &&
      z >= min[2] &&
      z <= max[2]
    ) {
      return place;
    }
  }
  return undefined;
}

/** The places that reach into a box of `size` blocks at `origin`, or
 * undefined where all water is what the chunk says it is. */
export function turnedWaterIn(
  places: readonly TurnedWater[],
  origin: readonly [number, number, number],
  size: readonly [number, number, number],
): TurnedWaterHere | undefined {
  if (places.length === 0) return undefined;
  const here = places.filter(({ min, max }) =>
    size.every(
      (length, axis) =>
        max[axis] >= origin[axis] && min[axis] <= origin[axis] + length,
    ),
  );
  return here.length > 0 ? { places: here, origin } : undefined;
}
