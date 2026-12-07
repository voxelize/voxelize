import { describe, expect, it } from "vitest";

import { coveringAlpha, OIT_COVERING_ALPHA, OIT_PHASE_IDLE } from "./oit-covering";
import { OIT_PHASE_ALL, OIT_PHASE_BEHIND } from "./order-independent-transparency";
import {
  applyFoliageVariant,
  applySmoothWaterVariant,
  DEFAULT_WORLD_RENDER_EFFECTS,
  parseRenderQuality,
  RENDER_QUALITIES,
  WORLD_QUALITY_PRESETS,
} from "./render-effects";
import { WATER_QUALITY_PRESETS } from "./water-settings";

describe("world quality presets", () => {
  it("draws as before at low: every optional effect off, the classic water", () => {
    expect(WORLD_QUALITY_PRESETS.low).toEqual({
      glass: false,
      translucentShadows: false,
      foliage: false,
      smoothWater: false,
      glassDepth: false,
      fixtureShadows: false,
      water: WATER_QUALITY_PRESETS.low,
    });
  });

  it("only ever adds effects as the quality rises", () => {
    const keys = (
      Object.keys(WORLD_QUALITY_PRESETS.low) as (keyof typeof WORLD_QUALITY_PRESETS.low)[]
    ).filter((key) => key !== "water");
    for (let i = 1; i < RENDER_QUALITIES.length; i++) {
      const lower = WORLD_QUALITY_PRESETS[RENDER_QUALITIES[i - 1]];
      const higher = WORLD_QUALITY_PRESETS[RENDER_QUALITIES[i]];
      for (const key of keys) {
        if (lower[key]) expect(higher[key]).toBe(true);
      }
    }
  });

  it("defaults to every optional world effect off", () => {
    expect(DEFAULT_WORLD_RENDER_EFFECTS).toBe(WORLD_QUALITY_PRESETS.low);
  });

  it("keeps the experimental glass panes out of every preset", () => {
    for (const quality of RENDER_QUALITIES) {
      expect(WORLD_QUALITY_PRESETS[quality].glass).toBe(false);
    }
    // Coloured sun shadows stay the world's half of high and ultra.
    expect(WORLD_QUALITY_PRESETS.high.translucentShadows).toBe(true);
    expect(WORLD_QUALITY_PRESETS.ultra.translucentShadows).toBe(true);
  });

  it("keeps translucent foliage, smooth water and the glass depth pass out of every preset", () => {
    for (const quality of RENDER_QUALITIES) {
      expect(WORLD_QUALITY_PRESETS[quality].foliage).toBe(false);
      expect(WORLD_QUALITY_PRESETS[quality].smoothWater).toBe(false);
      expect(WORLD_QUALITY_PRESETS[quality].glassDepth).toBe(false);
      expect(WORLD_QUALITY_PRESETS[quality].fixtureShadows).toBe(false);
    }
  });

  it("reads a quality name and nothing else", () => {
    for (const quality of RENDER_QUALITIES) {
      expect(parseRenderQuality(quality)).toBe(quality);
    }
    expect(parseRenderQuality("epic")).toBeNull();
    expect(parseRenderQuality("")).toBeNull();
    expect(parseRenderQuality(null)).toBeNull();
    expect(parseRenderQuality(2)).toBeNull();
  });
});

describe("covering fragments in the accumulation", () => {
  it("writes an alpha past every ordinary one, its weight above the mark", () => {
    expect(OIT_COVERING_ALPHA).toBeGreaterThan(1);
    expect(coveringAlpha(0.1)).toBeCloseTo(OIT_COVERING_ALPHA + 0.1);
    // Clamped: a weight is a share.
    expect(coveringAlpha(-1)).toBe(OIT_COVERING_ALPHA);
    expect(coveringAlpha(4)).toBe(OIT_COVERING_ALPHA + 1);
  });

  it("idles below every accumulation phase", () => {
    expect(OIT_PHASE_IDLE).toBeLessThan(OIT_PHASE_ALL);
    // Whatever splits on `phase > 0.5` reads the idle phase as all.
    expect(OIT_PHASE_IDLE > 0.5).toBe(false);
    expect(OIT_PHASE_BEHIND > OIT_PHASE_IDLE + 0.5).toBe(true);
  });
});

describe("translucent foliage (renderEffects.foliage)", () => {
  const material = (kind: string) => {
    const m = {
      kind,
      isFoliage: false,
      builds: 0,
      setVariant(options: { foliage: boolean }) {
        m.isFoliage = options.foliage;
        m.builds++;
      },
    };
    return m;
  };

  it("builds nothing while off: no material is switched", () => {
    const materials = [material("cutout"), material("seeThrough"), material("opaque")];
    expect(applyFoliageVariant(materials, false)).toBe(0);
    expect(materials.every((m) => m.builds === 0 && !m.isFoliage)).toBe(true);
  });

  it("switches only the cutouts, once, and back", () => {
    const materials = [
      material("cutout"),
      material("cutout"),
      material("seeThrough"),
      material("fluid"),
    ];
    expect(applyFoliageVariant(materials, true)).toBe(2);
    expect(materials.map((m) => m.isFoliage)).toEqual([true, true, false, false]);
    // Already on: nothing rebuilds again.
    expect(applyFoliageVariant(materials, true)).toBe(0);
    expect(applyFoliageVariant(materials, false)).toBe(2);
    expect(materials.every((m) => !m.isFoliage)).toBe(true);
  });
});

describe("smooth water (renderEffects.smoothWater)", () => {
  const material = (kind: string) => {
    const m = {
      kind,
      isSmoothWater: false,
      builds: 0,
      setVariant(options: { smoothWater: boolean }) {
        m.isSmoothWater = options.smoothWater;
        m.builds++;
      },
    };
    return m;
  };

  it("switches only the fluids, once, and back; nothing while off", () => {
    const materials = [material("fluid"), material("seeThrough"), material("cutout")];
    expect(applySmoothWaterVariant(materials, false)).toBe(0);
    expect(applySmoothWaterVariant(materials, true)).toBe(1);
    expect(materials.map((m) => m.isSmoothWater)).toEqual([true, false, false]);
    expect(applySmoothWaterVariant(materials, true)).toBe(0);
    expect(applySmoothWaterVariant(materials, false)).toBe(1);
    expect(materials.every((m) => !m.isSmoothWater)).toBe(true);
  });
});
