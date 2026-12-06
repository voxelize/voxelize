import { readFileSync } from "node:fs";
import path from "node:path";

import { Vector3 } from "three/webgpu";
import { describe, expect, it } from "vitest";

import type { Coords3 } from "../../types";

import {
  distanceToFrame,
  segmentCrosses,
  throughMatrix,
  transformPointThrough,
  transformVectorThrough,
  type PortalFrame,
} from "./frame";

/** The server's own fixtures: both sides answer the same questions alike. */
const fixtures: {
  frames: Record<string, PortalFrame>;
  transforms: {
    name: string;
    from: string;
    to: string;
    position: Coords3;
    direction: Coords3;
    velocity: Coords3;
    expected: { position: Coords3; direction: Coords3; velocity: Coords3 };
  }[];
  crossings: {
    name: string;
    frame: string;
    from: Coords3;
    to: Coords3;
    crosses: boolean;
  }[];
  distances: {
    name: string;
    frame: string;
    position: Coords3;
    distance: number;
  }[];
} = JSON.parse(
  readFileSync(
    path.join(__dirname, "../../../../../server/world/portals/fixtures.json"),
    "utf8",
  ),
);

const expectClose = (actual: Coords3, expected: Coords3) => {
  actual.forEach((value, i) => expect(value).toBeCloseTo(expected[i], 4));
};

describe("portal frames, against the server's fixtures", () => {
  for (const {
    name,
    from,
    to,
    position,
    direction,
    velocity,
    expected,
  } of fixtures.transforms) {
    it(`carries a pose through: ${name}`, () => {
      const a = fixtures.frames[from];
      const b = fixtures.frames[to];
      expectClose(transformPointThrough(a, b, position), expected.position);
      expectClose(transformVectorThrough(a, b, direction), expected.direction);
      expectClose(transformVectorThrough(a, b, velocity), expected.velocity);
      expectClose(transformPointThrough(b, a, expected.position), position);
    });

    it(`moves a camera as it moves a point: ${name}`, () => {
      const a = fixtures.frames[from];
      const b = fixtures.frames[to];
      const moved = new Vector3(...position).applyMatrix4(throughMatrix(a, b));
      expectClose(moved.toArray() as Coords3, expected.position);
    });
  }

  for (const { name, frame, from, to, crosses } of fixtures.crossings) {
    it(`tells a crossing: ${name}`, () => {
      expect(segmentCrosses(fixtures.frames[frame], from, to)).toBe(crosses);
    });
  }

  for (const { name, frame, position, distance } of fixtures.distances) {
    it(`measures the distance: ${name}`, () => {
      expect(distanceToFrame(fixtures.frames[frame], position)).toBeCloseTo(
        distance,
        4,
      );
    });
  }
});
