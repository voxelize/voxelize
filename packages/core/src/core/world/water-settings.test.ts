import { describe, expect, it } from "vitest";

import { WORLD_QUALITY_PRESETS } from "./render-effects";
import {
  DEFAULT_WATER_SETTINGS,
  resolveWaterSettings,
  WATER_QUALITY_PRESETS,
} from "./water-settings";

describe("water settings (Water 2.0)", () => {
  it("works with none set: the default is the whole model at no extra pass", () => {
    const water = resolveWaterSettings(DEFAULT_WATER_SETTINGS, undefined);
    expect(water).toEqual(DEFAULT_WATER_SETTINGS);
    expect(water.caustics.enabled).toBe(true);
    expect(water.ripples.enabled).toBe(true);
    expect(water.reflections.underside).toBe(true);
    expect(water.waterline.enabled).toBe(true);
    expect(water.foam.enabled).toBe(false);
  });

  it("changes one effect in a line, keeping every other value", () => {
    const water = resolveWaterSettings(DEFAULT_WATER_SETTINGS, {
      caustics: { strength: 1.5 },
    });
    expect(water.caustics).toEqual({ enabled: true, strength: 1.5 });
    expect(water.waves).toEqual(DEFAULT_WATER_SETTINGS.waves);
    expect(water.foam).toEqual(DEFAULT_WATER_SETTINGS.foam);
    const foamy = resolveWaterSettings(water, { foam: { enabled: true } });
    expect(foamy.foam.enabled).toBe(true);
    expect(foamy.caustics.strength).toBe(1.5);
  });

  it("clamps numbers to their documented ranges and ignores what is not a value", () => {
    const water = resolveWaterSettings(DEFAULT_WATER_SETTINGS, {
      waves: { amplitude: 9, speed: -1 },
      caustics: { strength: Number.NaN },
      waterline: { lensDepth: 0, meniscus: 2 },
      foam: { contactWidth: 5, enabled: "yes" as unknown as boolean },
    });
    expect(water.waves.amplitude).toBe(3);
    expect(water.waves.speed).toBe(0);
    expect(water.caustics.strength).toBe(DEFAULT_WATER_SETTINGS.caustics.strength);
    expect(water.waterline.lensDepth).toBe(0.02);
    expect(water.waterline.meniscus).toBe(1);
    expect(water.foam.contactWidth).toBe(1);
    expect(water.foam.enabled).toBe(DEFAULT_WATER_SETTINGS.foam.enabled);
  });

  it("maps each render quality onto its water: low the classic water, high adds foam", () => {
    const low = WATER_QUALITY_PRESETS.low;
    expect(low.caustics.enabled).toBe(false);
    expect(low.ripples.enabled).toBe(false);
    expect(low.reflections.underside).toBe(false);
    expect(low.waterline.enabled).toBe(false);
    expect(low.reflections.screenSpace).toBe(true);
    // Falling water is a sheet at every quality: off, a fall is a flat slab.
    expect(low.falls.enabled).toBe(true);
    expect(WATER_QUALITY_PRESETS.medium).toEqual(DEFAULT_WATER_SETTINGS);
    expect(WATER_QUALITY_PRESETS.high.foam.enabled).toBe(true);
    expect(WATER_QUALITY_PRESETS.ultra.foam.enabled).toBe(true);
    // The world presets carry the water half, so one setting switches both.
    for (const quality of ["low", "medium", "high", "ultra"] as const) {
      expect(WORLD_QUALITY_PRESETS[quality].water).toBe(
        WATER_QUALITY_PRESETS[quality],
      );
    }
  });
});
