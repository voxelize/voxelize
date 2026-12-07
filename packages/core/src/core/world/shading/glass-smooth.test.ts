import { Vector4 } from "three/webgpu";
import { describe, expect, it } from "vitest";

import { DEFAULT_GLASS_OPTICS, meanGlassTexel, packGlassOptics } from "./glass";

/** RGBA8 pixels from [r, g, b, a] texels. */
const pixels = (texels: number[][]) => Uint8ClampedArray.from(texels.flat());

const toLinear = (byte: number) => {
  const c = byte / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
};

describe("smooth glass panes (GlassOptics.smooth)", () => {
  it("is off by default and packs into the second optics vector", () => {
    expect(DEFAULT_GLASS_OPTICS.smooth).toBe(0);
    const a = new Vector4();
    const b = new Vector4();
    packGlassOptics(DEFAULT_GLASS_OPTICS, a, b);
    expect(b.y).toBe(0);
    packGlassOptics({ ...DEFAULT_GLASS_OPTICS, smooth: 1 }, a, b);
    expect(b.y).toBe(1);
  });

  it("packs a solid's milk (default 1: milky) and bubbles (default 0) into the third optics vector", () => {
    const a = new Vector4();
    const b = new Vector4();
    const c = new Vector4();
    packGlassOptics({ ...DEFAULT_GLASS_OPTICS, volume: 1, glow: 0.3 }, a, b, c);
    expect([c.x, c.y, c.z]).toEqual([0.3, 1, 0]);
    // Clear ice: the path only deepens its tint; bubbles inside.
    packGlassOptics(
      { ...DEFAULT_GLASS_OPTICS, volume: 1, milk: 0, bubbles: 0.5 },
      a,
      b,
      c,
    );
    expect([c.y, c.z]).toEqual([0, 0.5]);
    // Out of range values clamp to 0..1.
    packGlassOptics({ ...DEFAULT_GLASS_OPTICS, milk: 3, bubbles: -1 }, a, b, c);
    expect([c.y, c.z]).toEqual([1, 0]);
  });

  it("draws a stained lattice as its cells' colour, the lead counting only in its opacity", () => {
    // A lattice of red cells (alpha 150) between black lead nodes (255) and
    // a hole, as a stained-glass texture draws it.
    const red = [200, 20, 20, 150];
    const lead = [10, 10, 10, 255];
    const hole = [0, 0, 0, 0];
    const mean = meanGlassTexel(pixels([red, red, red, lead, hole]), 0.1, 0.99);
    expect(mean).not.toBeNull();
    const [r, g, b, a] = mean!;
    // The colour is the cells' (lead excluded), in linear light.
    expect(r).toBeCloseTo(toLinear(200), 5);
    expect(g).toBeCloseTo(toLinear(20), 5);
    expect(b).toBeCloseTo(toLinear(20), 5);
    // The opacity is every kept texel's (the hole left out).
    expect(a).toBeCloseTo((150 * 3 + 255) / 4 / 255, 5);
  });

  it("keeps every texel's colour when none is translucent, and nothing for an empty texture", () => {
    const mean = meanGlassTexel(pixels([[255, 255, 255, 255], [0, 0, 0, 255]]), 0.1, 0.99);
    expect(mean![0]).toBeCloseTo(0.5, 5);
    expect(mean![3]).toBeCloseTo(1, 5);
    expect(meanGlassTexel(pixels([[9, 9, 9, 0]]), 0.1, 0.99)).toBeNull();
  });
});
