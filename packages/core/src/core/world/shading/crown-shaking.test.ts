import { describe, expect, it } from "vitest";

import { createChunkUniforms } from "./chunk-uniforms";
import { compiledFunction } from "./compiled-function";
import {
  CrownShaking,
  inCrownNode,
  leantNode,
  MAX_SHAKING_CROWNS,
  trembledNode,
} from "./crown-shaking";

const inCrown = compiledFunction(inCrownNode);
const leant = compiledFunction(leantNode);
const trembled = compiledFunction(trembledNode);

describe("a crown somebody shakes", () => {
  const lean = { leanX: 0.05, leanZ: -0.02 };
  const moved = ([x, over, z]: number[]) => leant({ x, over, z, ...lean });

  it("rocks about its trunk as one stiff thing", () => {
    expect(moved([0, 0, 0]).map(Math.abs)).toEqual([0, 0, 0]);
    // The top goes aside, the twigs on that side down and the others up.
    expect(moved([0, 6, 0])[0]).toBeCloseTo(0.3, 6);
    expect(moved([0, 6, 0])[2]).toBeCloseTo(-0.12, 6);
    expect(moved([5, 0, 0])[1]).toBeCloseTo(-0.25, 6);
    expect(moved([-5, 0, 0])[1]).toBeCloseTo(0.25, 6);
    // Nothing in it comes nearer to anything else.
    const [a, b] = [
      [4, 1, -3],
      [-2, 5, 2],
    ];
    const far = (p: number[], q: number[]) =>
      Math.hypot(...p.map((value, axis) => value - q[axis]));
    const now = (p: number[]) =>
      moved(p).map((offset, axis) => offset + p[axis]);
    expect(far(now(a), now(b))).toBeCloseTo(far(a, b), 1);
  });

  it("stays closed where a short face meets the side of a long one", () => {
    // The long one only has corners at its ends: what lies between them goes
    // where the line between the two goes.
    for (const [from, to] of [
      [
        [2, 0, 3],
        [2, 5, 3],
      ],
      [
        [-4, 2, 1],
        [5, 2, 1],
      ],
      [
        [1, 3, -5],
        [1, 3, 4],
      ],
    ]) {
      const ends = [moved(from), moved(to)];
      for (let share = 0; share <= 1; share += 0.25)
        moved(from.map((p, axis) => p + (to[axis] - p) * share)).forEach(
          (far, axis) =>
            expect(far).toBeCloseTo(
              ends[0][axis] * (1 - share) + ends[1][axis] * share,
              9,
            ),
        );
    }
  });

  it("leaves alone what is beside it and below its leaves", () => {
    const is = (x: number, over: number, z: number) =>
      inCrown({ x, over, z, reach: 5 })[0];
    expect(is(0, 0, 0)).toBe(1);
    expect(is(3, 9, -4)).toBe(1);
    expect(is(3.1, 2, -4)).toBe(0);
    expect(is(1, -0.01, 1)).toBe(0);
  });

  it("has sprays that tremble, each corner in its own time", () => {
    const far = { tremble: 0.1, phase: 1 };
    const corners = [0, 0.5, 1].map(
      (x) => trembled({ x, over: 2, z: 0, ...far })[0],
    );
    expect(new Set(corners.map((c) => c.toFixed(3))).size).toBe(3);
    for (let phase = 0; phase < 7; phase += 0.1)
      for (const part of trembled({ x: 1, over: 2, z: 3, tremble: 0.1, phase }))
        expect(Math.abs(part)).toBeLessThanOrEqual(0.1);
    expect(
      trembled({ x: 1, over: 2, z: 3, tremble: 0, phase: 2 }).map(Math.abs),
    ).toEqual([0, 0, 0]);
  });
});

describe("the crowns that shake", () => {
  it("are written anew every frame, as many as there is room for", () => {
    const uniforms = createChunkUniforms();
    const shaking = new CrownShaking(uniforms);
    expect(shaking.count).toBe(0);
    const crown = { x: 25.5, z: 9.5, foot: 27, reach: 6 };
    for (let i = 0; i < MAX_SHAKING_CROWNS; i++)
      expect(shaking.add(crown, { leanX: i, leanZ: -i })).toBe(true);
    expect(shaking.add(crown, { leanX: 9, leanZ: 9 })).toBe(false);
    expect(shaking.count).toBe(MAX_SHAKING_CROWNS);
    shaking.clear();
    expect(shaking.count).toBe(0);
    shaking.add(crown, { leanX: 0.1, leanZ: 0.2, tremble: 0.3, phase: 4 });
    expect(uniforms.shakingCrowns.value[0].toArray()).toEqual([
      25.5, 27, 9.5, 6,
    ]);
    expect(uniforms.crownShakes.value[0].toArray()).toEqual([0.1, 0.2, 0.3, 4]);
  });
});
