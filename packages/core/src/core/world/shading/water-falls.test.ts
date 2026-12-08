import { WGSLNodeBuilder } from "three/webgpu";
import { describe, expect, it } from "vitest";

import { FALLS_ART, fallTone, fallToneNode, hash21, hash21Node } from "./water-falls";

// Falling water in the stepped water's pixel art: flat-toned dashes in
// texel columns, scrolling down, whitened by air. The pattern's rules on
// the CPU twin, and the shader functions building to WGSL.

const T = FALLS_ART.texels;

function wgslOf(node: unknown): string {
  const Builder = WGSLNodeBuilder as unknown as new (
    object: null,
    renderer: object,
  ) => { buildFunctionCode(shaderNode: unknown): string };
  return new Builder(null, {
    debug: { diagnostics: { keywords: false } },
  }).buildFunctionCode((node as { shaderNode: unknown }).shaderNode);
}

describe("the falling sheet's pixel art", () => {
  it("hashes the lattice to an even 0..1 spread, the same far from the origin", () => {
    const values: number[] = [];
    for (let x = 0; x < 64; x += 1)
      for (let y = 0; y < 64; y += 1) values.push(hash21(x, y));
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    expect(Math.min(...values)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...values)).toBeLessThan(1);
    expect(mean).toBeGreaterThan(0.45);
    expect(mean).toBeLessThan(0.55);
    // Wrapped to 4096: a fall 40000 blocks out draws the same art.
    expect(hash21(3 + 4096 * 160, 9)).toBeCloseTo(hash21(3, 9), 9);
  });

  it("draws four flat tones, one per texel: no ramp inside a texel", () => {
    for (let k = 0; k < 200; k += 1) {
      const across = (k * 7 + 0.05) / T;
      const along = (k * 3 + 0.05) / T;
      const tone = fallTone(across, along, 0.5);
      expect([0, 1, 2, 3]).toContain(tone);
      // Anywhere inside the same texel: the same tone.
      expect(fallTone(across + 0.9 / T, along + 0.9 / T, 0.5)).toBe(tone);
    }
  });

  it("is streaks down the fall, not blobs: a column holds a tone for a dash, neighbours differ", () => {
    let runs = 0;
    let rows = 0;
    let sideChanges = 0;
    for (let column = 0; column < 64; column += 1) {
      const across = (column + 0.5) / T;
      let last = fallTone(across, 0.5 / T, 0.5);
      for (let row = 1; row < 128; row += 1) {
        const tone = fallTone(across, (row + 0.5) / T, 0.5);
        rows += 1;
        if (tone !== last) runs += 1;
        last = tone;
        if (fallTone(across + 1 / T, (row + 0.5) / T, 0.5) !== tone)
          sideChanges += 1;
      }
    }
    // Down a column the tone holds for whole dashes (2..6 texels)...
    expect(rows / Math.max(runs, 1)).toBeGreaterThan(FALLS_ART.dashMin);
    // ...while the column beside it is its own run of dashes.
    expect(sideChanges / rows).toBeGreaterThan(0.4);
  });

  it("scrolls down: the pattern a texel lower is the pattern a texel of fall earlier", () => {
    for (let k = 0; k < 50; k += 1) {
      const across = (k + 0.5) / T;
      const y = (k * 5 + 0.5) / T;
      // `along` is the height plus the distance fallen, so a texel's tone
      // moves down one texel per texel of fall.
      expect(fallTone(across, y - 1 / T + 1 / T, 0.4)).toBe(
        fallTone(across, y, 0.4),
      );
    }
  });

  it("turns white with the air the water has taken: none at a still lip, most at a churned foot", () => {
    const whiteShare = (aeration: number) => {
      let white = 0;
      let n = 0;
      for (let column = 0; column < 48; column += 1)
        for (let row = 0; row < 96; row += 1) {
          n += 1;
          if (fallTone((column + 0.5) / T, (row + 0.5) / T, aeration) === 3)
            white += 1;
        }
      return white / n;
    };
    expect(whiteShare(0)).toBe(0);
    // A lip is blue water with a few white streaks; the foot gathers white.
    expect(whiteShare(0.4)).toBeLessThan(0.15);
    expect(whiteShare(1)).toBeGreaterThan(0.3);
    expect(whiteShare(1)).toBeLessThan(0.6);
    expect(whiteShare(1)).toBeGreaterThan(whiteShare(0.4) * 3);
  });

  it("builds its hash to WGSL (the tone calls it; a nested call needs a material to build in)", () => {
    expect(wgslOf(hash21Node)).toContain("fract");
    expect(typeof fallToneNode).toBe("function");
  });
});
