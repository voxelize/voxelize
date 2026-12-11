import { Vector3 } from "three/webgpu";
import { describe, expect, it, vi } from "vitest";

import { acesFit, acesFitHdr, lightResponse } from "./block-light-transfer";
import {
  adaptedExposure,
  ADAPTATION_SETTLE_SHARE,
  adaptStep,
  applyHdrSettings,
  completeColorGrade,
  createHdrSettings,
  darknessForDaylight,
  DEFAULT_HDR_SETTINGS,
  hdrEmissiveLight,
  exposureLimits,
  filmicShoulder,
  filmicShoulderInverse,
  filmicToneMap,
  gradeForTime,
  HDR_QUALITY_PRESETS,
  NEUTRAL_COLOR_GRADE,
  resolveColorGrade,
} from "./hdr";
import { RENDER_QUALITIES } from "./render-effects";
import { WorldRendering } from "./world-rendering";

const ADAPT = DEFAULT_HDR_SETTINGS.adaptation;

describe("the filmic tone map", () => {
  it("leaves light under the knee exactly as it is", () => {
    for (const x of [0, 0.01, 0.18, 0.5, 0.69]) {
      expect(filmicShoulder(x, 0.7)).toBe(x);
    }
  });

  it("rolls light past the knee off smoothly: continuous in value and slope, below white at any brightness", () => {
    const knee = 0.7;
    const h = 1e-6;
    // Value and slope match the identity at the knee.
    expect(filmicShoulder(knee + h, knee)).toBeCloseTo(knee + h, 9);
    const slope = (filmicShoulder(knee + 2 * h, knee) - filmicShoulder(knee + h, knee)) / h;
    expect(slope).toBeCloseTo(1, 4);
    let previous = filmicShoulder(knee, knee);
    for (let x = knee + 0.05; x < 1e4; x *= 1.3) {
      const y = filmicShoulder(x, knee);
      expect(y).toBeGreaterThan(previous); // never flat: detail survives
      expect(y).toBeLessThan(1); // never clipped
      previous = y;
    }
    expect(filmicShoulder(1e9, knee)).toBeCloseTo(1, 6);
  });

  it("inverts below white (a shown value names the light that made it)", () => {
    for (const x of [0.1, 0.7, 0.9, 1.5, 4, 32]) {
      expect(filmicShoulderInverse(filmicShoulder(x, 0.7), 0.7)).toBeCloseTo(x, 6);
    }
    expect(filmicShoulderInverse(1, 0.7)).toBe(Infinity);
  });

  it("holds a colour's hue through the shoulder: a lava orange stays orange", () => {
    const lava = [2.4, 0.8, 0.12] as const;
    const [r, g, b] = filmicToneMap(lava, 0.7, 0);
    expect(g / r).toBeCloseTo(lava[1] / lava[0], 9);
    expect(b / r).toBeCloseTo(lava[2] / lava[0], 9);
    expect(r).toBeLessThan(1);
    // A per-channel shoulder (the old `highlights`) skews it toward yellow.
    const perChannel = lava.map((c) => filmicShoulder(c, 0.7));
    expect(perChannel[1] / perChannel[0]).toBeGreaterThan(g / r);
  });

  it("runs light far past white toward white only by its desaturation", () => {
    const sun = [40, 18, 6] as const;
    const kept = filmicToneMap(sun, 0.7, 0);
    const whitened = filmicToneMap(sun, 0.7, 0.15);
    const spread = (c: number[]) => Math.max(...c) - Math.min(...c);
    expect(spread(whitened)).toBeLessThan(spread(kept));
    expect(Math.max(...whitened)).toBeCloseTo(Math.max(...kept), 9);
    // Under the knee nothing whitens.
    const grass = filmicToneMap([0.2, 0.35, 0.1], 0.7, 0.15);
    expect(grass).toEqual([0.2, 0.35, 0.1]);
  });
});

describe("the eye's adaptation", () => {
  it("brings a scene at the target to its compensation, and pulls brighter and darker scenes part of the way", () => {
    const target = Math.log2(ADAPT.target);
    expect(adaptedExposure(target, ADAPT)).toBeCloseTo(0, 9);
    expect(adaptedExposure(target, ADAPT, 0.5)).toBeCloseTo(0.5, 9);
    // One stop darker: lifted by strength (0.7) of a stop.
    expect(adaptedExposure(target - 1, ADAPT)).toBeCloseTo(ADAPT.strength, 9);
    expect(adaptedExposure(target + 1, ADAPT)).toBeCloseTo(-ADAPT.strength, 9);
  });

  it("stays within its limits however dark or bright the scene", () => {
    expect(adaptedExposure(-40, ADAPT)).toBe(ADAPT.maxExposure);
    expect(adaptedExposure(40, ADAPT)).toBe(ADAPT.minExposure);
  });

  it("adapts to brighter light faster than to darker light", () => {
    const delta = 1 / 60;
    const settled = (adapted: number) => ({ adapted, isMoving: false });
    const up = adaptStep(settled(-4), 0, delta, ADAPT).adapted - -4;
    const down = 0 - adaptStep(settled(0), -4, delta, ADAPT).adapted;
    expect(up).toBeGreaterThan(0);
    expect(down).toBeGreaterThan(0);
    expect(up).toBeGreaterThan(down * 3);
  });

  it("does not pump: a settled eye ignores changes within the dead band, and it never overshoots", () => {
    const settled = { adapted: -2, isMoving: false };
    expect(adaptStep(settled, -2 + ADAPT.deadband * 0.9, 1, ADAPT)).toEqual(settled);
    expect(adaptStep(settled, -2 - ADAPT.deadband * 0.9, 1, ADAPT)).toEqual(settled);
    // A small wobble of the view around a settled eye leaves it settled.
    let state = settled;
    for (let i = 0; i < 600; i++) {
      const wobble = Math.sin(i * 0.7) * ADAPT.deadband * 0.8;
      state = adaptStep(state, -2 + wobble, 1 / 60, ADAPT);
    }
    expect(state).toEqual(settled);
    // A real change: approached monotonically, never passed, and settled.
    state = { adapted: -6, isMoving: false };
    let previous = state.adapted;
    for (let i = 0; i < 600; i++) {
      state = adaptStep(state, 0, 1 / 60, ADAPT);
      expect(state.adapted).toBeGreaterThanOrEqual(previous);
      expect(state.adapted).toBeLessThanOrEqual(0);
      previous = state.adapted;
    }
    expect(state.isMoving).toBe(false);
  });

  it("settles within a fifth of the dead band, whichever side it came from", () => {
    // The band once left the eye at its edge: the same pose settled 0.15
    // stop either side of its light depending on where the eye came from.
    const settle = (from: number) => {
      let state = { adapted: from, isMoving: false };
      for (let i = 0; i < 60 * 30; i++) state = adaptStep(state, 0, 1 / 60, ADAPT);
      return state;
    };
    const fromDark = settle(-3);
    const fromBright = settle(3);
    const limit = ADAPT.deadband * ADAPTATION_SETTLE_SHARE;
    expect(Math.abs(fromDark.adapted)).toBeLessThanOrEqual(limit + 1e-9);
    expect(Math.abs(fromBright.adapted)).toBeLessThanOrEqual(limit + 1e-9);
    expect(Math.abs(fromDark.adapted - fromBright.adapted)).toBeLessThan(ADAPT.deadband / 2);
    expect(fromDark.isMoving).toBe(false);
    expect(fromBright.isMoving).toBe(false);
    // Once moving it follows changes inside the band too, until settled.
    const moving = adaptStep({ adapted: -1, isMoving: true }, -0.95, 1, ADAPT);
    expect(moving.adapted).toBeGreaterThan(-1);
  });

  it("moves the same however the time is cut into frames", () => {
    const free = { ...ADAPT, deadband: 0 };
    let fine = { adapted: -5, isMoving: false };
    for (let i = 0; i < 60; i++) fine = adaptStep(fine, 0, 1 / 60, free);
    const coarse = adaptStep({ adapted: -5, isMoving: false }, 0, 1, free);
    expect(fine.adapted).toBeCloseTo(coarse.adapted, 9);
  });
});

describe("the chunk light's response", () => {
  it("is the ACES fit below 1 in an HDR frame, so a day's light looks as it did", () => {
    for (const x of [0, 0.05, 0.3, 0.7, 1]) {
      expect(acesFitHdr(x)).toBeCloseTo(acesFit(x), 12);
      expect(lightResponse(x, true)).toBe(lightResponse(x, false));
    }
  });

  it("keeps growing past 1 in an HDR frame, where the 8-bit response flattens under 1.04", () => {
    const h = 1e-6;
    const slopeBelow = (acesFitHdr(1) - acesFitHdr(1 - h)) / h;
    const slopeAbove = (acesFitHdr(1 + h) - acesFitHdr(1)) / h;
    expect(slopeAbove).toBeCloseTo(slopeBelow, 4);
    expect(acesFitHdr(4)).toBeGreaterThan(1.4);
    expect(acesFit(1e6)).toBeLessThan(1.04);
    expect(lightResponse(4, false)).toBeLessThan(1.04);
  });
});

describe("HDR settings and presets", () => {
  it("draws a world that sets nothing in HDR with every stage on and a neutral grade", () => {
    const settings = createHdrSettings();
    expect(settings.enabled).toBe(true);
    expect(settings.adaptation.enabled).toBe(true);
    expect(settings.bloom.enabled).toBe(true);
    expect(settings.tonemap.operator).toBe("filmic");
    expect(gradeForTime(settings.grade, 0.4)).toEqual(
      completeColorGrade({}, NEUTRAL_COLOR_GRADE),
    );
  });

  it("gives every quality a preset of the public settings: Low the 8-bit frame, Medium and up HDR", () => {
    for (const quality of RENDER_QUALITIES) {
      expect(HDR_QUALITY_PRESETS[quality]).toBeDefined();
    }
    expect(HDR_QUALITY_PRESETS.low.enabled).toBe(false);
    expect(HDR_QUALITY_PRESETS.low.adaptation?.enabled).toBe(false);
    for (const quality of ["medium", "high", "ultra"] as const) {
      expect(HDR_QUALITY_PRESETS[quality].enabled).toBe(true);
      expect(HDR_QUALITY_PRESETS[quality].adaptation?.enabled).toBe(true);
    }
    // Medium's bloom chain is the cheaper one.
    expect(HDR_QUALITY_PRESETS.medium.bloom?.levels).toBeLessThan(
      HDR_QUALITY_PRESETS.high.bloom?.levels ?? 0,
    );
    // A preset only names settings that exist.
    const keys = new Set(Object.keys(DEFAULT_HDR_SETTINGS));
    for (const preset of Object.values(HDR_QUALITY_PRESETS)) {
      for (const key of Object.keys(preset)) expect(keys.has(key)).toBe(true);
    }
  });

  it("hands out copies: a world's tuning never reaches the defaults or a preset", () => {
    const a = createHdrSettings(HDR_QUALITY_PRESETS.high);
    a.bloom.enabled = false;
    a.grade.day.saturation = 2;
    const b = createHdrSettings(HDR_QUALITY_PRESETS.high);
    expect(b.bloom.enabled).toBe(true);
    expect(b.grade.day.saturation).toBeUndefined();
    expect(DEFAULT_HDR_SETTINGS.bloom.enabled).toBe(true);
  });

  it("applies a patch in place, so a renderer holding the sections sees it", () => {
    const settings = createHdrSettings();
    const bloom = settings.bloom;
    applyHdrSettings(settings, { bloom: { strength: 0.3 }, exposure: { compensation: 1 } });
    expect(settings.bloom).toBe(bloom);
    expect(bloom.strength).toBe(0.3);
    expect(bloom.enabled).toBe(true);
    expect(settings.exposure.compensation).toBe(1);
  });
});

describe("the grade by the hour and the eye", () => {
  const grade = {
    day: { saturation: 1.1 },
    keys: [
      { at: 0.75, grade: { temperature: 0.3 } },
      { at: 0.25, grade: { temperature: -0.2 } },
    ],
    dark: { saturation: 0.6, contrast: 0.2 },
  };

  it("is each key's grade at its hour, with the day's fields where the key names none", () => {
    const dusk = gradeForTime(grade, 0.75);
    expect(dusk.temperature).toBeCloseTo(0.3, 9);
    expect(dusk.saturation).toBeCloseTo(1.1, 9);
    expect(gradeForTime(grade, 0.25).temperature).toBeCloseTo(-0.2, 9);
  });

  it("blends between keys smoothly and wraps round midnight", () => {
    const halfway = gradeForTime(grade, 0.5).temperature;
    expect(halfway).toBeCloseTo(0.05, 9);
    // Midnight is halfway from the evening key (0.75) to the morning one (0.25).
    expect(gradeForTime(grade, 0).temperature).toBeCloseTo(0.05, 9);
    expect(gradeForTime(grade, 0.99).temperature).toBeGreaterThan(0.05);
    let previous = gradeForTime(grade, 0.25).temperature;
    for (let t = 0.26; t <= 0.75; t += 0.01) {
      const value = gradeForTime(grade, t).temperature;
      expect(value).toBeGreaterThanOrEqual(previous - 1e-12);
      previous = value;
    }
  });

  it("blends the dark grade in by the eye's darkness", () => {
    expect(resolveColorGrade(grade, 0.5, 0).saturation).toBeCloseTo(1.1, 9);
    expect(resolveColorGrade(grade, 0.5, 1).saturation).toBeCloseTo(0.6, 9);
    expect(resolveColorGrade(grade, 0.5, 0.5).saturation).toBeCloseTo(0.85, 9);
    // The dark grade's missing fields are the hour's.
    expect(resolveColorGrade(grade, 0.75, 1).temperature).toBeCloseTo(0.3, 9);
    expect(darknessForDaylight({ darkBelow: 0.12, dayAbove: 0.55 }, 1)).toBe(0);
    expect(darknessForDaylight({ darkBelow: 0.12, dayAbove: 0.55 }, 0)).toBe(1);
  });

  it("switches at once, never to NaN, when the dark and day edges meet", () => {
    // Equal edges were 0 / 0: a NaN darkness the easing then carried for good.
    for (const edge of [0, 0.3, 1]) {
      const edges = { darkBelow: edge, dayAbove: edge };
      for (const daylight of [0, edge, 1]) {
        expect(Number.isFinite(darknessForDaylight(edges, daylight))).toBe(true);
      }
      expect(darknessForDaylight(edges, edge)).toBe(0);
    }
    expect(darknessForDaylight({ darkBelow: 0.3, dayAbove: 0.3 }, 0.1)).toBe(1);
  });
});

describe("emissive faces on an HDR frame", () => {
  // The lantern's panel texel (linear), measured off the 8-bit frame: red
  // past white at the lit level, green and blue under it.
  const panel: [number, number, number] = [0.9, 0.489, 0.082];
  const lamp = panel.map((v) => v * 1.75) as [number, number, number];
  const shoulder = { knee: 0.7, desaturation: 0.15 };
  const hsv = ([r, g, b]: readonly number[]) => {
    const toDisplay = (v: number) =>
      v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
    const [R, G, B] = [r, g, b].map((v) => toDisplay(Math.min(v, 1)));
    const max = Math.max(R, G, B);
    const min = Math.min(R, G, B);
    return { saturation: (max - min) / max, hue: (60 * (G - B)) / (max - min) };
  };
  // The 8-bit frame: each channel capped at white.
  const eightBit = hsv(lamp.map((v) => Math.min(v, 1)));

  it("carries the 8-bit colour (each channel capped at white) past white by its level", () => {
    const [r, g, b] = hdrEmissiveLight(lamp, 1.75, 1.5);
    expect(r).toBeCloseTo(2.125, 6);
    expect(g).toBeCloseTo(0.489 * 1.75 * 2.125, 6);
    expect(b).toBeCloseTo(0.082 * 1.75 * 2.125, 6);
    // Past white for a bloom that takes only light past white.
    expect(0.2126 * r + 0.7152 * g + 0.0722 * b).toBeGreaterThan(1.5);
  });

  it("keeps the 8-bit hue and saturation through the filmic curve, where whitening paled it", () => {
    const kept = hsv(
      filmicToneMap(hdrEmissiveLight(lamp, 1.75, 1.5, shoulder), 0.7, 0.15),
    );
    expect(Math.abs(kept.saturation - eightBit.saturation)).toBeLessThan(0.03);
    expect(Math.abs(kept.hue - eightBit.hue)).toBeLessThan(2);
    // Without the shoulder taken into account the curve's whitening pales
    // and yellows it (blue lifted toward red).
    const pale = hsv(filmicToneMap(hdrEmissiveLight(lamp, 1.75, 1.5), 0.7, 0.15));
    expect(pale.saturation).toBeLessThan(eightBit.saturation - 0.08);
  });

  it("leaves a level-1 face and a curve without whitening alone, and gives no glow at a gain of 0", () => {
    expect(hdrEmissiveLight([0.4, 0.5, 0.6], 1, 1.5, shoulder)).toEqual([
      0.4, 0.5, 0.6,
    ]);
    expect(
      hdrEmissiveLight(lamp, 1.75, 1.5, { knee: 0.7, desaturation: 0 }),
    ).toEqual(hdrEmissiveLight(lamp, 1.75, 1.5));
    expect(hdrEmissiveLight(lamp, 1.75, 0)).toEqual([1, lamp[1], lamp[2]]);
    // Never below zero, never NaN.
    for (const v of hdrEmissiveLight([1, 0, 0.01], 3.5, 3, shoulder)) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(Number.isFinite(v)).toBe(true);
    }
  });

  it("is an HDR setting: on by default, patched like the rest", () => {
    expect(DEFAULT_HDR_SETTINGS.emissive.gain).toBe(1.5);
    const settings = createHdrSettings({ emissive: { gain: 2 } });
    expect(settings.emissive.gain).toBe(2);
    applyHdrSettings(settings, { emissive: { gain: 1 } });
    expect(settings.emissive.gain).toBe(1);
    expect(DEFAULT_HDR_SETTINGS.emissive.gain).toBe(1.5);
  });

  it("follows the bound frame, the gain and the curve, writing the world only on a change", () => {
    const calls: [number, number, number][] = [];
    const rendering = new WorldRendering({
      dayFraction: () => 0.5,
      daylightAt: () => 1,
      setHdrLight: () => {},
      setEmissive: (gain, knee, desaturation) =>
        calls.push([gain, knee, desaturation]),
    });
    // Nothing bound: the 8-bit emissive light, no whitening to undo.
    expect(calls).toEqual([[0, 0.7, 0]]);
    rendering.bindFrame(true);
    expect(calls.at(-1)).toEqual([1.5, 0.7, 0.15]);
    rendering.syncWorld();
    rendering.syncWorld();
    expect(calls).toHaveLength(2);
    rendering.hdr.emissive.gain = 2;
    rendering.syncWorld();
    expect(calls.at(-1)).toEqual([2, 0.7, 0.15]);
    // Another curve has no whitening to undo.
    rendering.hdr.tonemap.operator = "aces";
    rendering.syncWorld();
    expect(calls.at(-1)).toEqual([2, 0.7, 0]);
    rendering.bindFrame(false);
    expect(calls.at(-1)).toEqual([0, 0.7, 0]);
  });
});

describe("WorldRendering", () => {
  const host = () => {
    const calls: boolean[] = [];
    let daylight = 1;
    let hour = 0.5;
    return {
      calls,
      setDaylight: (value: number) => (daylight = value),
      setHour: (value: number) => (hour = value),
      host: {
        dayFraction: () => hour,
        daylightAt: () => daylight,
        setHdrLight: (isOn: boolean) => calls.push(isOn),
      },
    };
  };
  const camera = { getWorldPosition: (v: Vector3) => v.set(0, 64, 0) };

  it("keeps the light of before until an HDR frame is bound, whatever hdr.enabled says", () => {
    const h = host();
    // HDR by default, but nothing draws an HDR frame yet: a host without
    // the effects sees no change.
    const rendering = new WorldRendering(h.host);
    expect(rendering.hdr.enabled).toBe(true);
    expect(rendering.isHdrLight).toBe(false);
    expect(h.calls).toEqual([false]);
    rendering.bindFrame(true);
    rendering.syncWorld();
    expect(rendering.isHdrLight).toBe(true);
    expect(h.calls).toEqual([false, true]);
  });

  it("follows the frame as built, warning once when hdr.enabled no longer matches it", () => {
    const h = host();
    const rendering = new WorldRendering(h.host);
    const chain = {};
    rendering.bindFrame(true, chain);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Low applied live: the frame is still the HDR one built.
    rendering.setHdr(HDR_QUALITY_PRESETS.low);
    rendering.syncWorld();
    expect(rendering.isHdrLight).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
    // The chain rebuilt for it (8-bit) replaces the HDR one; the old one's
    // dispose leaves the new binding alone.
    const rebuilt = {};
    rendering.bindFrame(false, rebuilt);
    rendering.bindFrame(null, chain);
    expect(rendering.isHdrLight).toBe(false);
    expect(h.calls).toEqual([false, true, false]);
    rendering.bindFrame(null, rebuilt);
    expect(rendering.isHdrLight).toBe(false);
  });

  it("resolves a frame: the grade for the hour, eased into the dark, and a reset once", () => {
    const h = host();
    const rendering = new WorldRendering(h.host, {
      grade: { day: { saturation: 1.2 }, dark: { saturation: 0.5 }, darkSeconds: 1 },
    });
    let frame = rendering.resolveHdrFrame({ camera, delta: 0.016 });
    expect(frame.grade.saturation).toBeCloseTo(1.2, 9);
    expect(frame.resetAdaptation).toBe(false);
    h.setDaylight(0);
    frame = rendering.resolveHdrFrame({ camera, delta: 0.1 });
    // Eased: part of the way into the dark after a tenth of a second.
    expect(frame.grade.saturation).toBeLessThan(1.2);
    expect(frame.grade.saturation).toBeGreaterThan(1.0);
    for (let i = 0; i < 100; i++) frame = rendering.resolveHdrFrame({ camera, delta: 0.1 });
    expect(frame.grade.saturation).toBeCloseTo(0.5, 3);
    rendering.resetAdaptation();
    expect(rendering.resolveHdrFrame({ camera, delta: 0.016 }).resetAdaptation).toBe(true);
    expect(rendering.resolveHdrFrame({ camera, delta: 0.016 }).resetAdaptation).toBe(false);
  });

  it("reads live edits from the next frame on (one line to turn the bloom off)", () => {
    const rendering = new WorldRendering(host().host);
    rendering.hdr.bloom.enabled = false;
    rendering.hdr.exposure.compensation = -0.5;
    const frame = rendering.resolveHdrFrame({ camera, delta: 0.016 });
    expect(frame.bloom.enabled).toBe(false);
    expect(frame.exposure.compensation).toBe(-0.5);
    // The frame is a copy: editing it changes nothing in the settings.
    frame.bloom.enabled = true;
    expect(rendering.hdr.bloom.enabled).toBe(false);
  });
});

describe("the eye under water", () => {
  const camera = { getWorldPosition: (v: Vector3) => v.set(0, 60, 0) };
  const hostAt = (submersion: number) => ({
    dayFraction: () => 0.5,
    daylightAt: () => 1,
    setHdrLight: () => {},
    submersion: () => submersion,
  });

  it("never stops down below the submerged floor in daylit shallows", () => {
    const dry = new WorldRendering(hostAt(0)).resolveHdrFrame({ camera, delta: 0.016 });
    expect(dry.adaptation.minExposure).toBe(DEFAULT_HDR_SETTINGS.adaptation.minExposure);
    const wet = new WorldRendering(hostAt(1)).resolveHdrFrame({ camera, delta: 0.016 });
    expect(wet.adaptation.minExposure).toBe(0);
    // A bright surface overhead metering high still leaves the exposure at 0.
    expect(Math.max(adaptedExposure(4, wet.adaptation), wet.adaptation.minExposure)).toBe(0);
    // It still opens up in dark water.
    expect(wet.adaptation.maxExposure).toBe(DEFAULT_HDR_SETTINGS.adaptation.maxExposure);
  });

  it("leaves the floor alone when a world turns it off", () => {
    const rendering = new WorldRendering(hostAt(1), {
      adaptation: { submergedMinExposure: null },
    });
    const frame = rendering.resolveHdrFrame({ camera, delta: 0.016 });
    expect(frame.adaptation.minExposure).toBe(DEFAULT_HDR_SETTINGS.adaptation.minExposure);
  });
});

describe("night stays night", () => {
  it("opens the eye only to the night cap under a dark sky, fully by day", () => {
    const a = DEFAULT_HDR_SETTINGS.adaptation;
    expect(exposureLimits(a, 0.05, 0).maxExposure).toBeCloseTo(a.nightMaxExposure ?? 0, 9);
    expect(exposureLimits(a, 1, 0).maxExposure).toBe(a.maxExposure);
    const dusk = exposureLimits(a, 0.4, 0).maxExposure;
    expect(dusk).toBeGreaterThan(a.nightMaxExposure ?? 0);
    expect(dusk).toBeLessThan(a.maxExposure);
    // Off: the day's limit at every hour.
    expect(exposureLimits({ ...a, nightMaxExposure: null }, 0.05, 0).maxExposure).toBe(a.maxExposure);
    // A dark night scene is lifted by the cap at most, not by the day's 2.5 stops.
    expect(Math.min(adaptedExposure(-7, a), exposureLimits(a, 0.05, 0).maxExposure)).toBe(0.5);
  });
});
