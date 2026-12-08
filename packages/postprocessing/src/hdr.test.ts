import {
  HalfFloatType,
  PerspectiveCamera,
  type Renderer,
  RenderTarget,
} from "three/webgpu";
import { describe, expect, it } from "vitest";

import { Effect, type EffectInputs } from "./effect";
import { AutoExposureEffect } from "./effects/auto-exposure";
import { BloomEffect } from "./effects/bloom";
import {
  ColorGradeEffect,
  NEUTRAL_GRADE_VALUES,
  whiteBalanceGains,
} from "./effects/color-grade";
import { ToneMapEffect } from "./effects/tone-map";
import { HdrEffects, type HdrFrameSettings } from "./hdr";

const frame = (patch: Partial<HdrFrameSettings> = {}): HdrFrameSettings => ({
  enabled: true,
  exposure: { compensation: 0 },
  adaptation: {
    enabled: true,
    target: 0.18,
    strength: 0.7,
    minExposure: -2,
    maxExposure: 2.5,
    toBrightSeconds: 0.6,
    toDarkSeconds: 2.5,
    deadband: 0.15,
    centerWeight: 0.5,
  },
  tonemap: { operator: "filmic", knee: 0.7, desaturation: 0.15 },
  bloom: {
    enabled: true,
    threshold: 1,
    knee: 0.5,
    strength: 0.15,
    radius: 0.65,
    levels: 6,
  },
  grade: { ...NEUTRAL_GRADE_VALUES, enabled: true },
  ...patch,
});

/** A source that hands out `next()` each frame and counts the calls. */
const source = (next: () => HdrFrameSettings) => {
  const calls: number[] = [];
  return {
    calls,
    resolveHdrFrame({ delta }: { delta: number }) {
      calls.push(delta);
      return next();
    },
  };
};

/** No WebGPU backend: the meter is fixed and nothing is drawn. */
const renderer = {} as unknown as Renderer;
const camera = new PerspectiveCamera();
const hdrFrame = new RenderTarget(16, 9, { type: HalfFloatType });

describe("HdrEffects", () => {
  it("builds the HDR stages in order: meter, bloom, tone map, grade", () => {
    const hdr = new HdrEffects({ source: source(() => frame()), camera });
    expect(hdr.isHdr).toBe(true);
    expect(hdr.frameBufferType).toBe(HalfFloatType);
    expect(hdr.effects.map((effect) => effect.name)).toEqual([
      "auto-exposure",
      "bloom",
      "tone-map",
      "color-grade",
    ]);
    // The bloom keeps the frame's energy and measures exposed light.
    expect(hdr.bloom.blendFunction).toBe("src");
    expect(hdr.toneMap?.operator).toBe("filmic");
  });

  it("draws an 8-bit frame with no tone map: the bloom screened, the grade kept", () => {
    const hdr = new HdrEffects({
      source: source(() => frame({ enabled: false })),
      camera,
    });
    expect(hdr.isHdr).toBe(false);
    expect(hdr.toneMap).toBeNull();
    expect(hdr.effects.map((effect) => effect.name)).toEqual([
      "auto-exposure",
      "bloom",
      "color-grade",
    ]);
    expect(hdr.bloom.blendFunction).toBe("screen");
    // No eye adaptation on an 8-bit frame.
    expect(hdr.meter.settings.enabled).toBe(false);
  });

  it("reads the world's settings once a frame and writes them into the effects", () => {
    let current = frame();
    const s = source(() => current);
    const hdr = new HdrEffects({ source: s, camera });
    const before = s.calls.length;
    current = frame({
      bloom: { ...frame().bloom, enabled: false },
      tonemap: { operator: "agx", knee: 0.6, desaturation: 0.3 },
      exposure: { compensation: 1 },
      grade: { ...NEUTRAL_GRADE_VALUES, saturation: 1.3, enabled: true },
    });
    hdr.meter.update(renderer, hdrFrame, { delta: 1 / 60 });
    expect(s.calls.length).toBe(before + 1);
    expect(s.calls.at(-1)).toBeCloseTo(1 / 60, 9);
    // Bloom off: no blur chain and no glow.
    expect(hdr.bloom.isEnabled).toBe(false);
    expect(hdr.toneMap?.operator).toBe("agx");
    expect(hdr.toneMap?.knee.value).toBeCloseTo(0.6, 9);
    expect(hdr.meter.compensation).toBe(1);
    expect(hdr.grade.saturation.value).toBeCloseTo(1.3, 9);
  });

  it("grades nothing while the grade is off, a LUT included", () => {
    const hdr = new HdrEffects({
      source: source(() =>
        frame({ grade: { ...NEUTRAL_GRADE_VALUES, saturation: 2, enabled: false } }),
      ),
      camera,
    });
    expect(hdr.grade.saturation.value).toBe(1);
    expect(hdr.grade.contrast.value).toBe(0);
    // The pass-through gate: a LUT's share (set by hand) is left out too.
    expect(hdr.grade.isEnabled).toBe(false);
  });

  it("tells the world what kind of frame it draws, and unbinds only its own", () => {
    const binds: Array<[boolean | null, object | undefined]> = [];
    const s = {
      ...source(() => frame()),
      bindFrame: (isHdr: boolean | null, owner?: object) => binds.push([isHdr, owner]),
    };
    const hdr = new HdrEffects({ source: s, camera });
    expect(binds).toEqual([[true, hdr]]);
    hdr.dispose();
    expect(binds.at(-1)).toEqual([null, hdr]);
    const ldr = new HdrEffects({ source: { ...s, resolveHdrFrame: () => frame({ enabled: false }) }, camera });
    expect(binds.at(-1)).toEqual([false, ldr]);
  });

  it("follows the settings from whichever of its effects updates first, once a frame", () => {
    let current = frame({ enabled: false });
    const s = source(() => current);
    const hdr = new HdrEffects({ source: s, camera });
    const before = s.calls.length;
    current = frame({
      enabled: false,
      grade: { ...NEUTRAL_GRADE_VALUES, saturation: 1.4, enabled: true },
    });
    // A chain without the meter: the grade drives, once for the frame.
    const context = { depth: null, delta: 0.05 };
    hdr.grade.update(renderer, hdrFrame, context);
    hdr.grade.update(renderer, hdrFrame, context);
    expect(s.calls.length).toBe(before + 1);
    expect(hdr.grade.saturation.value).toBeCloseTo(1.4, 9);
    // The next frame (a new context) reads them again.
    hdr.grade.update(renderer, hdrFrame, { depth: null, delta: 0.05 });
    expect(s.calls.length).toBe(before + 2);
  });

  it("steps the grade's easing by a capture's fixed step, as the meter steps", () => {
    const s = source(() => frame());
    const hdr = new HdrEffects({ source: s, camera });
    hdr.meter.stepSeconds = 0.25;
    hdr.grade.update(renderer, hdrFrame, { depth: null, delta: 5 });
    expect(s.calls.at(-1)).toBe(0.25);
  });

  it("snaps the world's eye (the grade's darkness) with the exposure", () => {
    let resets = 0;
    const s = {
      ...source(() => frame()),
      resetAdaptation: () => {
        resets++;
      },
    };
    const hdr = new HdrEffects({ source: s, camera });
    hdr.resetAdaptation();
    expect(resets).toBe(1);
  });

  it("blooms what reaches white on an 8-bit frame, whatever the HDR threshold", () => {
    // The default threshold (1, exposed) blooms nothing where nothing passes white.
    const hdr = new HdrEffects({
      source: source(() => frame({ enabled: false })),
      camera,
    });
    expect(hdr.bloom.threshold.value).toBeLessThanOrEqual(0.9);
    expect(hdr.bloom.threshold.value + hdr.bloom.smoothing.value).toBeLessThanOrEqual(1);
    expect(hdr.bloom.intensity.value).toBeGreaterThan(0);
    // A game's own 8-bit bloom under the cap is kept as it is.
    const own = new HdrEffects({
      source: source(() =>
        frame({ enabled: false, bloom: { ...frame().bloom, threshold: 0.85, knee: 0.1 } }),
      ),
      camera,
    });
    expect(own.bloom.threshold.value).toBeCloseTo(0.85, 9);
    expect(own.bloom.smoothing.value).toBeCloseTo(0.1, 9);
    // On an HDR frame the threshold is the exposed one, as set.
    const hdrBloom = new HdrEffects({ source: source(() => frame()), camera });
    expect(hdrBloom.bloom.threshold.value).toBe(1);
  });

  it("places effects of one's own where they belong", () => {
    class Marker extends Effect {
      fragment({ color }: EffectInputs) {
        return color;
      }
    }
    const names = (hdr: HdrEffects) =>
      hdr
        .effectsWith({
          scene: [new Marker("fog")],
          lens: [new Marker("flare")],
          display: [new Marker("vignette")],
        })
        .map((effect) => effect.name);
    expect(names(new HdrEffects({ source: source(() => frame()), camera }))).toEqual([
      "fog",
      "auto-exposure",
      "bloom",
      "flare",
      "tone-map",
      "vignette",
      "color-grade",
    ]);
    // An 8-bit frame has no tone map to place.
    expect(
      names(new HdrEffects({ source: source(() => frame({ enabled: false })), camera })),
    ).toEqual(["fog", "auto-exposure", "bloom", "flare", "vignette", "color-grade"]);
  });
});

describe("AutoExposureEffect", () => {
  it("falls back to the compensation alone where nothing meters (no compute)", () => {
    const meter = new AutoExposureEffect();
    meter.compensation = 1;
    meter.update(renderer, hdrFrame, { delta: 1 / 60 });
    expect(meter.isMetering).toBe(false);
    const fixed = (meter as unknown as { u: { fixed: { value: number } } }).u.fixed;
    expect(fixed.value).toBe(2);
  });

  it("steps by a fixed time when a capture asks for one", () => {
    const meter = new AutoExposureEffect();
    meter.stepSeconds = 0.25;
    meter.update(renderer, hdrFrame, { delta: 5 });
    const delta = (meter as unknown as { u: { delta: { value: number } } }).u.delta;
    expect(delta.value).toBe(0.25);
  });
});

describe("the grade's white balance", () => {
  it("keeps luminance and warms toward red for a positive temperature", () => {
    for (const [temperature, tint] of [
      [0.5, 0],
      [-0.5, 0],
      [0, 0.5],
      [0.3, -0.4],
    ]) {
      const [r, g, b] = whiteBalanceGains(temperature, tint);
      expect(0.2126 * r + 0.7152 * g + 0.0722 * b).toBeCloseTo(1, 9);
    }
    const [r, , b] = whiteBalanceGains(0.5, 0);
    expect(r).toBeGreaterThan(b);
    const [, gm] = whiteBalanceGains(0, 0.5);
    expect(gm).toBeLessThan(1);
    expect(whiteBalanceGains(0, 0)).toEqual([1, 1, 1]);
  });

  it("clamps what would break the curve (a zero gamma, a pivot at an end)", () => {
    const grade = new ColorGradeEffect({ gamma: [0, 1, 1], pivot: 1 });
    expect(grade.gamma.value.x).toBeGreaterThan(0);
    expect(grade.pivot.value).toBeLessThan(1);
  });
});

describe("the tone map and bloom options", () => {
  it("knows the filmic curve and takes an exposure input", () => {
    const meter = new AutoExposureEffect();
    const toneMap = new ToneMapEffect({ operator: "filmic", exposureNode: meter.exposure });
    expect(toneMap.operator).toBe("filmic");
    toneMap.setOperator("aces");
    expect(toneMap.operator).toBe("aces");
  });

  it("skips its blur chain while off, and lays no glow from an earlier frame", () => {
    const bloom = new BloomEffect({ composite: "conserve", isHdr: true });
    bloom.isEnabled = false;
    // A renderer with no methods at all: any draw or compute would throw.
    expect(() => bloom.update(renderer, hdrFrame)).not.toThrow();
    // The fragment's gate: the last chain's texture is multiplied out.
    const gate = (bloom as unknown as { gate: { value: number } }).gate;
    expect(gate.value).toBe(0);
    bloom.isEnabled = true;
    expect(gate.value).toBe(1);
    expect(bloom.isEnabled).toBe(true);
  });
});
