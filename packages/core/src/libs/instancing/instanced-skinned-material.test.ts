import { Color, DataTexture, DoubleSide, FloatType, RGBAFormat, Texture } from "three/webgpu";
import { describe, expect, it } from "vitest";

import { sharedEntityShadowUniforms } from "../../core/world/entity-shadow-uniforms";
import { isLightConesCovered } from "../../core/world/light-cones";

import {
  atlasCellOf,
  tintPigmentOf,
  type InstancedSkinnedMaterialOptions,
  InstancedSkinnedMaterial,
} from "./instanced-skinned-material";

const bones = () =>
  new DataTexture(new Float32Array(16 * 4), 4, 4, RGBAFormat, FloatType);

const make = (options: InstancedSkinnedMaterialOptions = {}, width = 4) =>
  new InstancedSkinnedMaterial(bones(), width, 4, 1, options);

describe("instanced skinned materials", () => {
  it("share one program across kinds and coats with the same options", () => {
    const fox = make({ partCount: 6, receiveShadows: true });
    const wolf = make(
      {
        partCount: 6,
        receiveShadows: true,
        map: new Texture(),
        color: new Color(0.4, 0.3, 0.2),
        opacity: 0.5,
        shadowSelfBoundsMargin: 0.4,
      },
      8,
    );
    expect(wolf.customProgramCacheKey()).toBe(fox.customProgramCacheKey());
    // What differs between them is per-material data, read each draw.
    expect(wolf.boneTexture).not.toBe(fox.boneTexture);
    expect(wolf.boneTextureWidth).toBe(8);
    expect(wolf.tint.equals(new Color(0.4, 0.3, 0.2))).toBe(true);
    expect(wolf.opacityValue).toBe(0.5);
    expect(wolf.shadowSelfBoundsMargin).toBe(0.4);
    expect(wolf.colorMap).not.toBe(fox.colorMap);
  });

  it("key apart the options their graph is built from", () => {
    const base = make().customProgramCacheKey();
    expect(make({ useFaceUV: true }).customProgramCacheKey()).not.toBe(base);
    expect(make({ useVertexColor: true }).customProgramCacheKey()).not.toBe(base);
    expect(
      make({
        emissiveFace: { partIndex: 0, faceIndex: 4, color: new Color(1, 1, 0) },
      }).customProgramCacheKey(),
    ).not.toBe(base);
  });

  it("read the world's shadow block in world, one studio block otherwise", () => {
    const inWorld = make();
    expect(inWorld.shadowUniforms).toBe(sharedEntityShadowUniforms);
    const portrait = make({ isEnvironmentBound: false });
    const thumbnail = make({ isEnvironmentBound: false, side: DoubleSide });
    expect(portrait.shadowUniforms).not.toBe(sharedEntityShadowUniforms);
    expect(thumbnail.shadowUniforms).toBe(portrait.shadowUniforms);
    // A studio graph never serves a world material.
    expect(portrait.customProgramCacheKey()).not.toBe(
      inWorld.customProgramCacheKey(),
    );
  });

  it("count as shading with the light cones", () => {
    expect(isLightConesCovered(make())).toBe(true);
  });

  it("find a face's cell whichever side of the whole number its part index lands", () => {
    // A rasterizer may hand a varying back a hair off what every vertex
    // gave it. Unrounded, a face 0 of part 3 fell into part 2's last cell
    // (row 2, column 5) wherever the index came in under 3, and every such
    // face was stippled with another part's paint.
    for (const drift of [0, -1e-6, 1e-6, -3e-4, 3e-4, -0.49, 0.49]) {
      for (const part of [0, 3, 17, 43]) {
        for (let face = 0; face < 6; face++) {
          expect(atlasCellOf(part + drift, face, 6)).toEqual({ row: part, col: face });
        }
      }
    }
    // An atlas laid out wider than a part: parts run on along the rows.
    expect(atlasCellOf(1 - 1e-6, 0, 12)).toEqual({ row: 0, col: 6 });
    expect(atlasCellOf(2 + 1e-6, 5, 12)).toEqual({ row: 1, col: 5 });
  });

  it("tint an individual's pigment and spare the white of its teeth", () => {
    const dark: [number, number, number] = [0.6, 0.6, 0.6];
    // Hide: a mid-brown coat takes the whole tint.
    const hide = tintPigmentOf([0.2, 0.12, 0.06], dark);
    [0.2, 0.12, 0.06].forEach((channel, i) =>
      expect(hide[i]).toBeCloseTo(channel * 0.6, 9),
    );
    // Enamel and a glint keep their paint.
    expect(tintPigmentOf([0.9, 0.88, 0.8], dark)).toEqual([0.9, 0.88, 0.8]);
    expect(tintPigmentOf([1, 1, 1], dark)).toEqual([1, 1, 1]);
    // Between them the tint eases off, never past either end.
    const pale = tintPigmentOf([0.62, 0.62, 0.62], dark);
    expect(pale[0]).toBeGreaterThan(0.62 * 0.6);
    expect(pale[0]).toBeLessThan(0.62);
    // A neutral tint is the paint.
    expect(tintPigmentOf([0.3, 0.2, 0.1], [1, 1, 1])).toEqual([0.3, 0.2, 0.1]);
  });
});
