import { describe, expect, it } from "vitest";
import { StreamCorridor } from "./stream-corridor";

const corridor = () => new StreamCorridor({ minSpeed: 20, halfWidth: 2.5 });

describe("stream corridor", () => {
  it("paces only distant rows, without banking them, and resets on stops and jumps", () => {
    const options = {
      minSpeed: 18,
      halfWidth: 2.5,
      frontierIntervalMs: 80,
      maxContinuousSpeed: 48,
    };
    for (const frontierIntervalMs of [-1, NaN, Infinity]) {
      expect(
        () => new StreamCorridor({ ...options, frontierIntervalMs }),
      ).toThrow(/frontierIntervalMs/);
    }
    for (const interval of [undefined, 0, 80, 1000]) {
      const c = new StreamCorridor({
        ...options,
        frontierIntervalMs: interval,
      });
      c.sample(0, 0, 0, 16);
      expect(c.immediateRadiusSquared).toBe(Infinity);
      c.sample(6, 0, 160, 16);
      expect(c.immediateRadiusSquared).toBe(interval ? 16 : Infinity);
      const row = (now: number) =>
        Array.from({ length: 20 }, () => c.takeFrontierSlot(now)).filter(
          Boolean,
        ).length;
      expect(row(160)).toBe(interval ? 5 : 20);
      expect(row(239)).toBe(interval ? 0 : 20);
      expect(row(240)).toBe(!interval ? 20 : interval === 80 ? 5 : 0);
      expect(row(480)).toBe(interval ? 5 : 20);
      c.sample(6, 0, 480, 16);
      expect(c.immediateRadiusSquared).toBe(Infinity);
      c.sample(6, -6, 640, 16);
      expect(row(640)).toBe(interval ? 5 : 20);
      c.sample(6, -26, 1140, 16);
      expect(c.immediateRadiusSquared).toBe(Infinity);
      c.sample(6, -32, 1300, 16);
      expect(row(1300)).toBe(interval ? 5 : 20);
      c.sample(199, 199, 1360, 16);
      expect(c.immediateRadiusSquared).toBe(Infinity);
    }
  });

  it("splits rows without banking or losing throughput at 120 Hz", () => {
    const options = { minSpeed: 18, halfWidth: 2.5 };
    for (const frontierBatchSize of [0, -1, 1.2, Infinity, NaN]) {
      expect(
        () => new StreamCorridor({ ...options, frontierBatchSize }),
      ).toThrow(/frontierBatchSize/);
    }
    for (const [frontierBatchSize, frontierIntervalMs, limit] of [
      [2, 32, 2],
      [10, 80, 5],
      [2, 0, 10],
    ]) {
      const c = new StreamCorridor({
        ...options,
        frontierBatchSize,
        frontierIntervalMs,
      });
      c.sample(0, 0, 0, 16);
      c.sample(6, 0, 160, 16);
      const batch = (now: number) =>
        Array.from({ length: 10 }, () => c.takeFrontierSlot(now)).filter(
          Boolean,
        ).length;
      const frames = Array.from({ length: 120 }, (_, i) =>
        batch(160 + (i * 1000) / 120),
      );
      expect(Math.max(...frames)).toBe(limit);
      expect(frames.reduce((total, n) => total + n)).toBe(
        frontierIntervalMs ? 60 : 1200,
      );
      expect(batch(5000)).toBe(limit);
    }
  });

  it("retains the budget on a brief stop, clearing it for jumps and long strides", () => {
    const c = new StreamCorridor({
      minSpeed: 18,
      halfWidth: 2.5,
      maxContinuousSpeed: 48,
      frontierIntervalMs: 200,
      frontierBatchSize: 1,
      paceAfterStop: true,
    });
    c.sample(0, 0, 0, 16);
    expect(c.immediateRadiusSquared).toBe(Infinity);
    c.sample(6, 0, 160, 16);
    expect(c.takeFrontierSlot(300)).toBe(true);
    c.sample(6, 0, 320, 16);
    expect(c.direction).toBeUndefined();
    expect(c.includes(-7, 0)).toBe(true);
    expect(c.takeFrontierSlot(320)).toBe(false);
    c.sample(6, 6, 480, 16);
    expect(c.takeFrontierSlot(480)).toBe(false);
    expect(c.takeFrontierSlot(500)).toBe(true);
    c.sample(6, 6, 640, 16);
    c.sample(6, 6, 820, 16);
    expect(c.immediateRadiusSquared).toBe(16);
    c.sample(6, 26, 1320, 16);
    expect(c.immediateRadiusSquared).toBe(Infinity);
    c.sample(6, 26, 1480, 16);
    expect(c.immediateRadiusSquared).toBe(16);
    c.sample(206, 26, 1500, 16);
    expect(c.immediateRadiusSquared).toBe(Infinity);
  });

  it("bounds full-height work to the seams under the camera", () => {
    const options = { minSpeed: 18, halfWidth: 2, fullHeightRadius: 2 };
    const c = new StreamCorridor(options);
    expect(corridor().footprint(0.5, 0.5, 16)).toBeUndefined();
    expect(c.footprint(0.5, 0.5, 16)).toEqual({ x: -1, z: -1 });
    expect(c.footprint(-0.5, -31, 16)).toEqual({ x: 1, z: -1 });
    expect(c.footprint(14, 8, 16)).toEqual({ x: 1, z: 0 });
    expect(c.footprint(-14, 45, 16)).toEqual({ x: 0, z: 0 });
    expect(c.footprint(3.5, 2.5, 2)).toEqual({ x: 1, z: -1 });
    for (const fullHeightRadius of [-1, Infinity, NaN])
      expect(
        () => new StreamCorridor({ ...options, fullHeightRadius }),
      ).toThrow(/fullHeightRadius/);
  });
  it("keeps the initial disc, then limits a new frontier without shortening it", () => {
    const c = corridor();
    c.sample(-4, 1, 40, 16);
    expect(c.includes(0, 9)).toBe(true);
    c.sample(4, 1, 240, 16);
    expect(c.includes(9, 0)).toBe(true);
    expect(c.includes(8, 2)).toBe(true);
    expect(c.includes(-2, -1)).toBe(true);
    expect(c.includes(8, -3)).toBe(false);
    expect(c.includes(-4, 0)).toBe(false);
    expect(c.includes(0, 3)).toBe(false);
  });
  it("tracks diagonal travel and reversals", () => {
    const c = corridor();
    c.sample(0, 0, 0, 16);
    c.sample(-3, 3, 200, 16);
    expect(c.includes(-5, 6)).toBe(true);
    expect(c.includes(-6, 1)).toBe(false);
    expect(c.includes(6, -6)).toBe(false);
    c.sample(1, -1, 400, 16);
    expect(c.includes(-5, 6)).toBe(false);
    expect(c.includes(6, -6)).toBe(true);
  });
  it("smooths small steps and restores side fill when slowing", () => {
    const c = corridor();
    c.sample(0, 0, 0, 16);
    for (let i = 1; i <= 10; i++) c.sample(i * 0.36, 0, i * 20, 16);
    expect(c.includes(0, 8)).toBe(true);
    c.sample(9, 0, 400, 16);
    expect(c.direction).toEqual({ x: 1, z: 0 });
    expect(c.includes(0, 8)).toBe(false);
    c.sample(12.6, 0, 600, 16);
    expect(c.includes(0, 8)).toBe(false);
    c.sample(12.6, 0, 800, 16);
    expect(c.direction).toBeUndefined();
    expect(c.includes(0, 8)).toBe(true);
  });
  it("starts over after a jump or a long pause", () => {
    const c = corridor();
    c.sample(0, 0, 0, 16);
    c.sample(6, 0, 200, 16);
    c.sample(46, 0, 203, 16);
    expect(c.includes(0, -5)).toBe(true);
    c.sample(52, 0, 403, 16);
    expect(c.includes(0, -5)).toBe(false);
    c.sample(78, 0, 1503, 16);
    expect(c.includes(0, -5)).toBe(true);
  });
  it("retains a plausible slow-frame heading and both seams on a sharp turn", () => {
    const c = new StreamCorridor({
      minSpeed: 17,
      halfWidth: 2.5,
      maxContinuousSpeed: 48,
    });
    c.sample(0, 0, 0, 16);
    c.sample(-35, 0, 902, 16);
    expect(c.direction).toEqual({ x: -1, z: 0 });
    expect(c.needsThirdColumn).toBe(true);
    expect(c.includes(1, 3)).toBe(true);
    expect(c.includes(-1, -3)).toBe(true);
    expect(c.includes(-5, 3)).toBe(false);
    // A pose advanced just after the preceding update.
    c.sample(-35, 34, 1380, 16);
    expect(c.direction).toEqual({ x: 0, z: 1 });
    expect(c.includes(1, 8)).toBe(true);
    c.sample(-35, 45, 1670, 16);
    expect(c.needsThirdColumn).toBe(false);
    expect(c.includes(3, 1)).toBe(false);
    c.sample(-35, 86, 1930, 16);
    expect(c.direction).toBeUndefined();
    c.sample(-35, 124, 4200, 16);
    expect(c.direction).toBeUndefined();
    c.sample(-35, 190, 4450, 16);
    expect(c.direction).toBeUndefined();
  });
  it("can steady distant requests across steering corrections while meshes track the last stride", () => {
    const options = { minSpeed: 17, halfWidth: 2.5, maxContinuousSpeed: 48 };
    const direct = new StreamCorridor(options);
    const c = new StreamCorridor({ ...options, smoothLongStrides: true });
    for (let i = 0; i <= 6; i++) {
      const x = i % 2 ? 5 : -5;
      direct.sample(x, i * 16, i * 900, 16);
      c.sample(x, i * 16, i * 900, 16);
      if (i < 2) continue;
      const across = x < 0 ? 1 : -1;
      expect(c.direction).toEqual(direct.direction);
      expect(c.needsThirdColumn).toBe(true);
      expect(direct.includes(0, 5)).toBe(false);
      expect(direct.includes(across, 4)).toBe(false);
      expect(c.includes(0, 5)).toBe(true);
      expect(c.includes(across, 4)).toBe(true);
      expect(c.includes(across, 8)).toBe(true);
      expect(c.includes(3, 8)).toBe(false);
    }
    // A right angle to the whole path, acute to the last step.
    c.sample(-21, 96, 6300, 16);
    expect(c.includes(-8, 0)).toBe(true);
    expect(c.includes(0, 8)).toBe(false);
    c.sample(-21, 80, 7200, 16);
    expect(c.includes(0, -8)).toBe(true);
    c.sample(-21, 96, 8100, 16);
    expect(c.includes(0, 8)).toBe(true);
  });
  it("uses only consecutive plausible whole-column strides", () => {
    const options = {
      minSpeed: 17,
      halfWidth: 2.5,
      maxContinuousSpeed: 48,
      smoothLongStrides: true,
    };
    for (const [x, z, interval] of [
      [5, 16, 900], // stopped
      [8, 24, 300], // short step
      [5, 90, 200], // jump
      [5, 32, 2100], // long pause
    ]) {
      const c = new StreamCorridor(options);
      c.sample(-5, 0, 0, 16);
      c.sample(5, 16, 900, 16);
      c.sample(x, z, 900 + interval, 16);
      c.sample(x - 10, z + 16, 1800 + interval, 16);
      expect(c.includes(1, 8)).toBe(false);
      expect(c.includes(-5, 8)).toBe(true);
    }
    // Both steps fit the normal two-column cutoff, but the first one
    // exceeds the declared speed even with interpolation headroom.
    const c = new StreamCorridor(options);
    c.sample(-5, 0, 0, 16);
    c.sample(5, 16, 160, 16);
    c.sample(-5, 32, 1060, 16);
    expect(c.includes(1, 8)).toBe(false);
  });
  it("rejects nonfinite values, nonpositive speed and too narrow a swath", () => {
    for (const edgeWaitMs of [-1, NaN, Infinity])
      expect(
        () => new StreamCorridor({ minSpeed: 1, halfWidth: 2, edgeWaitMs }),
      ).toThrow(/edgeWaitMs/);
    for (const minSpeed of [0, -1, NaN, Infinity])
      expect(() => new StreamCorridor({ minSpeed, halfWidth: 2 })).toThrow(
        /minSpeed/,
      );
    for (const halfWidth of [1.5, NaN, Infinity])
      expect(() => new StreamCorridor({ minSpeed: 1, halfWidth })).toThrow(
        /halfWidth/,
      );
    for (const maxContinuousSpeed of [0, 17, NaN, Infinity])
      expect(
        () =>
          new StreamCorridor({
            minSpeed: 18,
            halfWidth: 2,
            maxContinuousSpeed,
          }),
      ).toThrow(/maxContinuousSpeed/);
  });
});
