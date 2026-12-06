import { afterEach, describe, expect, it } from "vitest";

import { setFrameTime } from "../frame-clock";

import { PortalCrossingEffect } from "./portal-crossing";

describe("PortalCrossingEffect", () => {
  afterEach(() => setFrameTime(null));

  const at = (effect: PortalCrossingEffect, ms: number) => {
    setFrameTime(ms);
    effect.update();
    return effect.uniforms.strength.value;
  };

  it("rests until played", () => {
    const daze = new PortalCrossingEffect();
    expect(daze.isActive).toBe(false);
    expect(at(daze, 1000)).toBe(0);
  });

  it("rises to full strength, eases off and ends after its duration", () => {
    const daze = new PortalCrossingEffect({ durationMs: 1000 });
    setFrameTime(1000);
    daze.play();
    expect(daze.isActive).toBe(true);

    expect(at(daze, 1060)).toBeCloseTo(0.5, 5);
    expect(at(daze, 1120)).toBeCloseTo(1, 5);
    const easing = at(daze, 1500);
    expect(easing).toBeGreaterThan(0);
    expect(easing).toBeLessThan(1);
    expect(at(daze, 1990)).toBeLessThan(easing);

    expect(at(daze, 2000)).toBe(0);
    expect(daze.isActive).toBe(false);
  });

  it("starts over when played mid-daze", () => {
    const daze = new PortalCrossingEffect({ durationMs: 1000 });
    setFrameTime(0);
    daze.play();
    at(daze, 900);
    daze.play();
    expect(at(daze, 1500)).toBeGreaterThan(0);
    expect(daze.isActive).toBe(true);
  });
});
