import { float, Fn, vec3 } from "three/tsl";
import { WGSLNodeBuilder } from "three/webgpu";
import { expect, it } from "vitest";

import { LIGHT_CONES, LightCones } from "../light-cones";

import { createShaderLightingUniforms } from "./chunk-uniforms";
import { lightConeShading } from "./light-cones";
import { sunTransmittance } from "./shadows";
import { textureSlot } from "./uniforms";

// Each shader gets a fresh builder. Three caches laid-out functions on
// the backend, so a new material should only build the outer loop.
function compile(backend: object, entry: { shaderNode: unknown }) {
  const Builder = WGSLNodeBuilder as unknown as new (
    object: null,
    renderer: object,
  ) => { shaderStage: string; buildFunctionCode(node: unknown): string };
  const builder = new Builder(null, {
    backend,
    hasFeature: () => false,
    debug: { diagnostics: { keywords: false } },
  });
  builder.shaderStage = "fragment";
  const build = builder.buildFunctionCode.bind(builder);
  const helpers: string[] = [];
  builder.buildFunctionCode = (node) => {
    const code = build(node);
    helpers.push(code);
    return code;
  };
  const loop = build(entry.shaderNode);
  return { loop, helpers };
}

function buildScatter(backend: object) {
  const shading = lightConeShading(new LightCones().uniforms);
  const entry = Fn(() =>
    shading.scatter(vec3(0), vec3(0, 0, 1), float(10)),
  ).setLayout({ name: "scatterProbe", type: "vec3", inputs: [] });
  return compile(backend, entry);
}

it("builds cone intersection and scatter once per backend without capturing the lights", () => {
  const backend = {};
  const first = buildScatter(backend);
  expect(first.helpers).toHaveLength(2);
  const math = first.helpers.join("\n");
  expect(math).not.toMatch(/nodeUniform/);
  expect(math.match(/\bexp\(/g)).toHaveLength(LIGHT_CONES.scatterSamples);
  expect(first.loop).toContain("nodeUniform");
  expect(first.loop).toContain("continue;");

  const next = buildScatter(backend);
  expect(next.helpers).toHaveLength(0);
  expect(next.loop).toEqual(first.loop);
  expect(buildScatter({}).helpers).toEqual(first.helpers);
});

it("shares the eight shadow crossings while sampling each material's own textures", () => {
  const backend = {
    utils: { getTextureSampleData: () => ({ primarySamples: 1 }) },
  };
  const build = () => {
    const sunlight = sunTransmittance(createShaderLightingUniforms());
    const entry = Fn(() =>
      sunlight({
        worldPosition: vec3(1, 2, 3),
        normal: vec3(0, 1, 0),
        viewDepth: float(10),
        lattice: {
          atlas: textureSlot("color"),
          atlasCells: float(64),
          isOn: float(1),
          footprintX: vec3(1, 0, 0),
          footprintY: vec3(0, 0, 1),
        },
      }),
    ).setLayout({ name: "shadowProbe", type: "vec3", inputs: [] });
    return compile(backend, entry);
  };
  const first = build();
  const crossing = first.helpers.find((code) =>
    code.includes("-> mat3x3<f32>"),
  );
  const name = crossing?.match(/fn (\w+)\(/)?.[1];
  if (!name) throw new Error("Missing shared lattice function");
  expect(crossing).not.toMatch(/texture|nodeUniform/);
  expect(first.loop.split(`${name}(`)).toHaveLength(9);
  expect(first.loop).toContain("textureLoad");
  const next = build();
  expect(next.helpers).toHaveLength(0);
  expect(next.loop).toEqual(first.loop);
});
