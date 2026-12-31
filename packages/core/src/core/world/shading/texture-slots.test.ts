import { RenderTarget, WGSLNodeBuilder } from "three/webgpu";
import { Fn, float, vec2, vec3, vec4 } from "three/tsl";
import { describe, expect, it } from "vitest";

import {
  createChunkUniforms,
  createShaderLightingUniforms,
  makeSceneColorTexture,
} from "./chunk-uniforms";
import {
  materialTexture,
  placeholderTexture,
  slotStandIn,
  textureSlot,
  type TextureSlotKind,
} from "./uniforms";
import {
  createVolumetricCloudUniforms,
  makeCloudNoiseVolume,
} from "./volumetric-clouds";

/**
 * The WGSL three's WebGPU builder emits for `fn` (a function node with a
 * layout), as the fragment stage builds it.
 */
function generatedWgsl(fn: unknown): string {
  const Builder = WGSLNodeBuilder as unknown as new (
    object: null,
    renderer: object,
  ) => { shaderStage: string; buildFunctionCode(shaderNode: unknown): string };
  const builder = new Builder(null, {
    debug: { diagnostics: { keywords: false } },
    hasFeature: () => false,
    backend: { utils: { getTextureSampleData: () => ({ primarySamples: 1 }) } },
  });
  builder.shaderStage = "fragment";
  return builder.buildFunctionCode(
    (fn as { shaderNode: unknown }).shaderNode,
  );
}

/**
 * Every `textureLoad` in `code` whose coordinates are scaled by a size the
 * code read off another texture: `[loaded, sized by]` pairs.
 */
function loadsSizedByAnotherTexture(code: string): [string, string][] {
  const sizeOf = new Map<string, string>();
  for (const [, variable, texture] of code.matchAll(
    /(\w+) = textureDimensions\( (\w+)/g,
  )) {
    sizeOf.set(variable, texture);
  }
  const foreign: [string, string][] = [];
  const loads = [...code.matchAll(/textureLoad\( (\w+), ([^;]+)/g)];
  expect(loads.length).toBeGreaterThan(0);
  for (const [, texture, rest] of loads) {
    for (const [, variable] of rest.matchAll(/vec2<f32>\( (\w+) \)/g)) {
      const sized = sizeOf.get(variable);
      if (sized && sized !== texture) foreign.push([texture, sized]);
    }
  }
  return foreign;
}

/**
 * three works out a texture's size once per shader and texture object
 * (`WGSLNodeBuilder.generateTextureDimension` caches by the texture, not the
 * binding), and a slot read without filtering is loaded at its uv times that
 * size. Two slots starting from one shared placeholder therefore loaded the
 * second with the first's size: clear ice loaded its glass layer (the
 * screen's size, the view's path through the ice in its alpha) with the
 * translucent shadow atlas's 1x1 placeholder size wherever the coloured sun
 * layer was off, so every pixel read texel (0, 0), found no path, and the
 * ice drew with no tint (Medium; any preset whose glass program built
 * before the layers existed).
 */
describe("texture slots", () => {
  const kinds: TextureSlotKind[] = ["color", "depth", "float", "uint"];

  it("never start from one texture: each holds its own stand-in of its kind", () => {
    for (const kind of kinds) {
      const a = textureSlot(kind);
      const b = textureSlot(kind);
      expect(a.value).not.toBe(b.value);
      expect(a.value).toBe(slotStandIn(a));
      expect(a.value).not.toBe(placeholderTexture(kind));
      expect((a.value.image as { width: number }).width).toBe(1);
    }
    expect(
      (slotStandIn(textureSlot("depth")) as { isDepthTexture?: boolean })
        .isDepthTexture,
    ).toBe(true);
  });

  it("load the glass layer with its own size, read after the translucent shadow atlas in one program", () => {
    const chunk = createChunkUniforms();
    const lighting = createShaderLightingUniforms();
    // As the chunk shading reads them: the sun's translucent layer first
    // (`sunTransmittance`), then the glass layer (a volume's path).
    const read = Fn(() => {
      const uv = vec2(0.5, 0.5);
      const sun = lighting.translucentShadowAtlas.sample(uv).level(float(0));
      const layer = chunk.glassLayer.sample(uv).level(float(0));
      return vec4(sun.r, layer.a, 0, 1);
    }).setLayout({ name: "readLayers", type: "vec4", inputs: [] });
    const code = generatedWgsl(read);
    expect(loadsSizedByAnotherTexture(code)).toEqual([]);
  });

  it("load every slot with its own size, however many of a kind one program reads", () => {
    const slots = [
      textureSlot("color"),
      textureSlot("color"),
      textureSlot("color"),
    ];
    const read = Fn(() => {
      const uv = vec2(0.25, 0.75);
      return vec4(
        slots[0].sample(uv).level(float(0)).r,
        slots[1].sample(uv).level(float(0)).g,
        slots[2].sample(uv).level(float(0)).b,
        1,
      );
    }).setLayout({ name: "readSlots", type: "vec4", inputs: [] });
    const code = generatedWgsl(read);
    expect(code.match(/textureDimensions\(/g)?.length).toBe(3);
    expect(loadsSizedByAnotherTexture(code)).toEqual([]);
  });

  it("a material texture with nothing to hold falls back to its slot's own stand-in", () => {
    const material = { map: null };
    const slot = materialTexture("color", material, "map");
    expect(slot.value).toBe(slotStandIn(slot));
    expect(slot.value).not.toBe(placeholderTexture("color"));
  });

  it("keeps gradient sampling when the first drawn map is a nearest placeholder", () => {
    const map = placeholderTexture("color");
    const initial = [map.minFilter, map.magFilter];
    const slot = materialTexture("color", { map }, "map", "gradient");
    const read = Fn(() =>
      slot.sample(vec2(0.5, 0.5)).grad(vec2(0.1, 0), vec2(0, 0.1)),
    ).setLayout({ name: "readMap", type: "vec4", inputs: [] });
    expect(generatedWgsl(read)).toContain("textureSampleGrad(");
    expect([map.minFilter, map.magFilter]).toEqual(initial);
  });

  it("read the scene's colour alike before its first copy and after it", () => {
    const { sceneColor } = createChunkUniforms();
    const program = () =>
      generatedWgsl(
        Fn(() => sceneColor.sample(vec2(0.5, 0.5)).level(float(0))).setLayout({
          name: "readScene",
          type: "vec4",
          inputs: [],
        }),
      );
    // What a load warmup builds the water with, before a frame was drawn.
    const early = program();
    expect(early).toContain("textureSampleLevel(");
    // Sorted, the water reads a copy of the frame; with the blended layers
    // accumulated, the scene target itself.
    sceneColor.value = makeSceneColorTexture(8, 6);
    expect(program()).toBe(early);
    sceneColor.value = new RenderTarget(8, 6).texture;
    expect(program()).toBe(early);
  });

  it("read a cloud deck's noise alike before the worker's volume lands and after it", () => {
    const { noise } = createVolumetricCloudUniforms();
    const program = () =>
      generatedWgsl(
        Fn(() => noise.sample(vec3(0.5, 0.5, 0.5)).level(float(0))).setLayout({
          name: "readNoise",
          type: "vec4",
          inputs: [],
        }),
      );
    const early = program();
    expect(early).toContain("textureSampleLevel(");
    noise.value = makeCloudNoiseVolume(
      new Uint8Array(2 * 2 * 2 * 4),
      [2, 2, 2],
    );
    expect(program()).toBe(early);
  });

  it("asks for a slot's stand-in only of a slot", () => {
    expect(() => slotStandIn({})).toThrow(/textureSlot/);
  });
});
