import { describe, expect, it } from "vitest";

import { advanceDrift } from "./system";

// A particle spawned already aged (`SpawnMotion.ageSeconds`) starts where
// its drift would have carried it: the frame-by-frame step, run ahead.

function layerOf(values: {
  vel: [number, number, number];
  rise: number;
  drag: number;
}) {
  const one = (v: number) => Float32Array.of(v);
  return {
    posX: one(0),
    posY: one(0),
    posZ: one(0),
    velX: one(values.vel[0]),
    velY: one(values.vel[1]),
    velZ: one(values.vel[2]),
    riseAccel: one(values.rise),
    dragPerSec: one(values.drag),
    swayFreq: one(0),
    swayVelX: one(0),
    swayVelZ: one(0),
    spinPhase: one(0),
    age: one(0),
  };
}

describe("a particle spawned already aged", () => {
  it("is where its drift, stepped frame by frame, would have carried it, and that old", () => {
    const aged = layerOf({ vel: [0.6, 2, -0.3], rise: -12, drag: 1.6 });
    advanceDrift(aged, 0, 0.9);
    // The same drift stepped as the layer's update steps it, at 20 frames
    // a second (the aged spawn's own step; a faster frame rate lands a few
    // percent away, as the update itself does).
    const framed = layerOf({ vel: [0.6, 2, -0.3], rise: -12, drag: 1.6 });
    const dt = 0.9 / 18;
    for (let f = 0; f < 18; f += 1) {
      framed.velY[0] += framed.riseAccel[0] * dt;
      const drag = Math.max(0, 1 - framed.dragPerSec[0] * dt);
      framed.velX[0] *= drag;
      framed.velY[0] *= drag;
      framed.velZ[0] *= drag;
      framed.posX[0] += framed.velX[0] * dt;
      framed.posY[0] += framed.velY[0] * dt;
      framed.posZ[0] += framed.velZ[0] * dt;
    }
    expect(aged.age[0]).toBeCloseTo(0.9, 5);
    expect(aged.posX[0]).toBeCloseTo(framed.posX[0], 5);
    expect(aged.posY[0]).toBeCloseTo(framed.posY[0], 5);
    expect(aged.posZ[0]).toBeCloseTo(framed.posZ[0], 5);
    // A drop thrown up has come back down past where it started.
    expect(aged.posY[0]).toBeLessThan(0);
  });

  it("drifts flecks on a pool out and slows them, as their drag says", () => {
    const fleck = layerOf({ vel: [0.5, 0, 0], rise: 0, drag: 1.6 });
    advanceDrift(fleck, 0, 0.5);
    const early = fleck.posX[0];
    advanceDrift(fleck, 0, 1);
    expect(fleck.age[0]).toBeCloseTo(1.5, 5);
    expect(fleck.posX[0]).toBeGreaterThan(early);
    expect(fleck.posX[0] - early).toBeLessThan(early);
    expect(fleck.posY[0]).toBe(0);
  });
});
