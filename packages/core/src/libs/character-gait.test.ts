import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Character } from "./character";
import { resetFrameClock, setFrameTime } from "./frame-clock";

beforeEach(() => {
  vi.stubGlobal("document", { createElement: () => ({ width: 0, height: 0 }) });
});
afterEach(() => {
  resetFrameClock();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function walk(start: number, late = 0, offset = 0) {
  const now = vi.spyOn(performance, "now").mockReturnValue(start);
  const actor = new Character({ isPaintedOnBuild: false, positionLerp: 1 });
  const poses = [];
  let x = offset;
  actor.set([x, 2, 3], [0, 0, -1]);
  actor.snapToTarget();
  for (let i = 0; i < 100; i++) {
    const issued = start + i * (1000 / 60);
    setFrameTime(issued);
    now.mockReturnValue(issued + (i % 2 ? late : 0));
    // Start, stop and restart on exactly the same frames in every pass.
    if ((i >= 10 && i < 50) || i >= 65) x += 0.09;
    actor.set([x, 2, 3], [0, 0, -1]);
    actor.update();
    expect(actor.position.x).toBe(x);
    poses.push([
      actor.leftArmGroup.rotation.x,
      actor.rightArmGroup.rotation.x,
      actor.leftLegGroup.rotation.x,
      actor.rightLegGroup.rotation.x,
    ]);
  }
  now.mockRestore();
  return poses;
}

describe("walking limbs", () => {
  it("shows the same stride when alternate callbacks run 10 ms late", () => {
    expect(walk(5000, 10)).toEqual(walk(5000));
  });

  it("does not multiply page age by the new speed at a start or stop", () => {
    const young = walk(1000);
    // A whole number of idle cycles later the starting pose is identical.
    const old = walk(1000 + (85 * 2 * Math.PI * 100) / 0.06);
    for (let i = 0; i < young.length; i++) {
      expect(old[i][3]).toBeCloseTo(young[i][3], 7);
    }
  });

  it("bounds the change in reach on start, stop and restart", () => {
    const poses = walk(2500);
    for (const frame of [10, 50, 65]) {
      expect(Math.abs(poses[frame][3] - poses[frame - 1][3])).toBeLessThan(0.5);
    }
  });

  it("keeps the same pose far from the origin and swings opposite limbs together", () => {
    const poses = walk(1000);
    expect(walk(1000, 0, 1000000)).toEqual(poses);
    expect(Math.max(...poses.map((p) => p[3]))).toBeGreaterThan(1);
    for (const [left, right, a, b] of poses) {
      expect(left).toBeCloseTo(b, 7);
      expect(right).toBeCloseTo(a, 7);
    }
  });
});
