import { Fn, positionWorld } from "three/tsl";
import { PerspectiveCamera, WGSLNodeBuilder } from "three/webgpu";
import { describe, expect, it } from "vitest";

import {
  createChunkUniforms,
  createShaderLightingUniforms,
} from "./chunk-uniforms";
import { compiledFunction } from "./compiled-function";
import { mistAlongNode, mistBanksNode } from "./ground-mist";
import { skyFog, type SkyFogInputs } from "./sky-fog";

const along = compiledFunction(mistAlongNode);
const banks = compiledFunction(mistBanksNode);

/** The same line of sight, walked in small steps through the mist. */
const walked = (eye: number, end: number, steps = 20000) => {
  let sum = 0;
  let middle = 0;
  for (let i = 0; i < steps; i++) {
    const share = (i + 0.5) / steps;
    const thick = Math.exp(-(eye + (end - eye) * share));
    sum += thick;
    middle += thick * share;
  }
  return [sum / steps, middle / sum];
};

describe("ground mist along a line of sight", () => {
  it("is the mist that lies on it, from any height to any other", () => {
    for (const eye of [0, 0.4, 2.3, 9, 30])
      for (const end of [0, 0.1, 1.5, 2.3, 8, 45]) {
        if (Math.abs(end - eye) < 0.05) continue;
        const [mean, middle] = along({ eye, end });
        const [sum, half] = walked(eye, end);
        expect(mean / sum).toBeCloseTo(1, 3);
        expect(middle).toBeCloseTo(half, 3);
      }
  });

  it("does not jump where the line of sight is level", () => {
    for (const eye of [0, 1, 2.3]) {
      const level = along({ eye, end: eye });
      expect(level[0]).toBeCloseTo(Math.exp(-eye), 1);
      let last = along({ eye, end: eye + 0.3 });
      for (let end = eye + 0.3; end > Math.max(eye - 0.3, 0); end -= 0.01) {
        const now = along({ eye, end });
        expect(Math.abs(now[0] - last[0])).toBeLessThan(0.02);
        expect(Math.abs(now[1] - last[1])).toBeLessThan(0.02);
        last = now;
      }
    }
  });

  it("stays finite from far above and from under the base", () => {
    for (const [eye, end] of [
      [400, 0],
      [0, 400],
      [400, 400],
    ])
      for (const value of along({ eye, end })) {
        expect(Number.isFinite(value)).toBe(true);
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(1);
      }
  });
});

describe("the banks of ground mist", () => {
  it("lie between bare and twice as thick, and are as thick on the mean", () => {
    let sum = 0;
    let low = 0;
    let high = 0;
    let count = 0;
    for (let x = 0; x < 200; x += 0.7)
      for (let z = 0; z < 200; z += 0.7) {
        const [value] = banks({ x, z });
        sum += value;
        low = Math.min(low, value);
        high = Math.max(high, value);
        count++;
      }
    expect(Math.abs(sum / count)).toBeLessThan(0.05);
    expect(low).toBeGreaterThanOrEqual(-1);
    expect(low).toBeLessThan(-0.85);
    expect(high).toBeLessThanOrEqual(1);
    expect(high).toBeGreaterThan(0.85);
  });
});

/** The WGSL of the fog of one surface, asked for twice as a pane of glass does. */
const fogCode = (inputs: SkyFogInputs) => {
  const entry = Fn(() => {
    const fog = skyFog(inputs);
    return fog.fogFactor(positionWorld).add(fog.fogFactor(positionWorld));
  }).setLayout({ name: "fogProbe", type: "float", inputs: [] });
  const Builder = WGSLNodeBuilder as unknown as new (
    object: null,
    renderer: object,
  ) => {
    camera: PerspectiveCamera;
    setShaderStage(stage: string): void;
    buildFunctionCode(node: unknown): string;
  };
  const builder = new Builder(null, {
    backend: {},
    hasFeature: () => false,
    debug: { diagnostics: { keywords: false } },
  });
  builder.camera = new PerspectiveCamera();
  builder.setShaderStage("fragment");
  return builder.buildFunctionCode(
    (entry as unknown as { shaderNode: unknown }).shaderNode,
  );
};

describe("ground mist in the fog of a surface", () => {
  const { directSunlight } = createShaderLightingUniforms();
  const chunk = { ...createChunkUniforms(), directSunlight };

  it("is worked out behind one comparison, and no name comes twice", () => {
    const code = fogCode(chunk);
    expect(code.match(/\bif \(/g)).toHaveLength(2);
    const names = [...code.matchAll(/\bvar (\w+)/g)].map(([, name]) => name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("is not in the shader of a caller that has none", () => {
    const { groundMist, groundMistBanks, ...rest } = chunk;
    expect(groundMist.value.w).toBe(0);
    expect(groundMistBanks.value.x).toBe(0);
    expect(fogCode(rest)).not.toMatch(/\bif \(/);
  });
});
