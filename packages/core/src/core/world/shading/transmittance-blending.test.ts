import {
  AddEquation,
  CustomBlending,
  DoubleSide,
  DstColorFactor,
  MeshBasicNodeMaterial,
  MinEquation,
  OneFactor,
  OneMinusSrcAlphaFactor,
  SrcAlphaFactor,
  SrcColorFactor,
  ZeroFactor,
  type Material,
} from "three/webgpu";
import { describe, expect, it } from "vitest";

import {
  applyThicknessBlending,
  applyTransmittanceBlending,
  faceTransmittance,
} from "./transmittance-blending";

type Rgba = [number, number, number, number];

/**
 * One fragment over the target, by the material's blend state, the way the
 * GPU applies it (WebGPU ignores the factors of a min or max operation).
 */
function blend(material: Material, dst: Rgba, src: Rgba): Rgba {
  const factor = (name: number, channel: number): number => {
    switch (name) {
      case ZeroFactor:
        return 0;
      case OneFactor:
        return 1;
      case SrcColorFactor:
        return src[channel];
      case DstColorFactor:
        return dst[channel];
      case SrcAlphaFactor:
        return src[3];
      case OneMinusSrcAlphaFactor:
        return 1 - src[3];
      default:
        throw new Error(`blend factor ${name} not emulated`);
    }
  };
  const apply = (
    equation: number,
    srcFactor: number,
    dstFactor: number,
    channel: number,
  ) => {
    if (equation === MinEquation) return Math.min(src[channel], dst[channel]);
    if (equation === AddEquation) {
      return src[channel] * factor(srcFactor, channel) + dst[channel] * factor(dstFactor, channel);
    }
    throw new Error(`blend equation ${equation} not emulated`);
  };
  const m = material as Material & {
    blendEquation: number;
    blendSrc: number;
    blendDst: number;
    blendEquationAlpha: number;
    blendSrcAlpha: number;
    blendDstAlpha: number;
  };
  return [0, 1, 2, 3].map((channel) =>
    channel < 3
      ? apply(m.blendEquation, m.blendSrc, m.blendDst, channel)
      : apply(m.blendEquationAlpha, m.blendSrcAlpha, m.blendDstAlpha, channel),
  ) as Rgba;
}

/** A block of stained glass as the sun's ray crosses it: two faces. */
function castBlock(material: Material, layer: Rgba, transmittance: [number, number, number], depth: number) {
  const face: Rgba = [...transmittance.map(faceTransmittance), depth] as Rgba;
  return blend(material, blend(material, layer, face), face);
}

const CLEARED: Rgba = [1, 1, 1, 1];
const YELLOW: [number, number, number] = [0.95, 0.85, 0.1];
const BLUE: [number, number, number] = [0.15, 0.5, 0.95];

describe("the translucent caster layer's blending", () => {
  const caster = applyTransmittanceBlending(new MeshBasicNodeMaterial());

  it("multiplies casters together and keeps the nearest one's depth, testing no depth among them", () => {
    expect(caster.blending).toBe(CustomBlending);
    expect(caster.depthTest).toBe(false);
    expect(caster.depthWrite).toBe(false);
    expect(caster.side).toBe(DoubleSide);
  });

  it("lets green through a yellow pane and a blue one (yellow x blue), in either order", () => {
    const yellowThenBlue = castBlock(caster, castBlock(caster, CLEARED, YELLOW, 0.4), BLUE, 0.6);
    const blueThenYellow = castBlock(caster, castBlock(caster, CLEARED, BLUE, 0.6), YELLOW, 0.4);
    for (const layer of [yellowThenBlue, blueThenYellow]) {
      const [r, g, b, depth] = layer;
      // Per channel: the product of what each pane lets through.
      expect(r).toBeCloseTo(YELLOW[0] * BLUE[0], 6);
      expect(g).toBeCloseTo(YELLOW[1] * BLUE[1], 6);
      expect(b).toBeCloseTo(YELLOW[2] * BLUE[2], 6);
      // Green: the one channel both panes pass.
      expect(g).toBeGreaterThan(r * 2);
      expect(g).toBeGreaterThan(b * 2);
      // The nearest caster's depth, for a receiver to compare its own with.
      expect(depth).toBeCloseTo(0.4, 6);
    }
  });

  it("filters once per block, through both of its faces", () => {
    const [r, g, b] = castBlock(caster, CLEARED, YELLOW, 0.5);
    expect([r, g, b].map((v) => +v.toFixed(6))).toEqual(YELLOW);
  });

  it("stops the light at a solid texel, whatever lies before it", () => {
    const [r, g, b] = castBlock(caster, castBlock(caster, CLEARED, YELLOW, 0.3), [0, 0, 0], 0.5);
    expect([r, g, b]).toEqual([0, 0, 0]);
  });
});

describe("a glass volume's thickness", () => {
  it("adds its faces' signed depths into the layer's alpha and leaves its colour", () => {
    const material = applyThicknessBlending(new MeshBasicNodeMaterial());
    expect(material.side).toBe(DoubleSide);
    expect(material.depthWrite).toBe(false);
    expect(material.depthTest).toBe(true);
    // The panes' transmittance first (green through, alpha kept at 0), then
    // a pillar's front face at 20 blocks and its back face at 22.
    let pixel: Rgba = [0.2, 0.9, 0.3, 0];
    pixel = blend(material, pixel, [0, 0, 0, -20]);
    pixel = blend(material, pixel, [0, 0, 0, 22]);
    expect(pixel.slice(0, 3)).toEqual([0.2, 0.9, 0.3]);
    expect(pixel[3]).toBeCloseTo(2);
    // Two pillars in a row: their thicknesses add, in any order.
    pixel = blend(material, pixel, [0, 0, 0, 31]);
    pixel = blend(material, pixel, [0, 0, 0, -30]);
    expect(pixel[3]).toBeCloseTo(3);
  });
});
