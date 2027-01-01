import { float, Fn, positionWorld, vec2, vec3 } from "three/tsl";
import { PerspectiveCamera, WGSLNodeBuilder } from "three/webgpu";
import { describe, expect, it } from "vitest";

import {
  createChunkUniforms,
  createShaderLightingUniforms,
} from "./chunk-uniforms";
import { compiledFunction } from "./compiled-function";
import {
  groundMistTintNode,
  mistAlongNode,
  mistBanksNode,
} from "./ground-mist";
import { skyFog, type SkyFogInputs, type SkyFogShading } from "./sky-fog";
import type { FloatNode, Vec3Node } from "./types";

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

/** The WGSL of a function of the fog, as a surface's shader would have it. */
const fogCode = (
  inputs: SkyFogInputs,
  of: (fog: SkyFogShading) => FloatNode,
) => {
  const entry = Fn(() => of(skyFog(inputs))).setLayout({
    name: "fogProbe",
    type: "float",
    inputs: [],
  });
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

  /** How often the mist is worked out: each time behind its comparison. */
  const mistsIn = (code: string) =>
    code.match(/if \( \( voxelizeWorld\.\w+\.w > 0\.0 \) \)/g)?.length ?? 0;
  /** Asked for twice, as a pane of glass does. */
  const twice = (fog: SkyFogShading) =>
    fog.fogFactor(positionWorld).add(fog.fogFactor(positionWorld));
  const finished = (fog: SkyFogShading) =>
    fog.apply(vec3(0.5), positionWorld, float(1)).x as FloatNode;

  it("is worked out behind one comparison, and no name comes twice", () => {
    const code = fogCode(chunk, twice);
    expect(mistsIn(code)).toBe(2);
    expect(code.match(/\bif \(/g)).toHaveLength(2);
    const names = [...code.matchAll(/\bvar (\w+)/g)].map(([, name]) => name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("is worked out once for its share and its colour", () => {
    expect(mistsIn(fogCode(chunk, finished))).toBe(1);
  });

  it("is not in the shader of a caller that has none", () => {
    const { groundMist, groundMistBanks, groundMistLook, ...rest } = chunk;
    expect(groundMist.value.w).toBe(0);
    expect(groundMistBanks.value.x).toBe(0);
    expect(groundMistLook.value.toArray()).toEqual([0, 1]);
    expect(fogCode(rest, twice)).not.toMatch(/\bif \(/);
    expect(mistsIn(fogCode(rest, finished))).toBe(0);
  });
});

describe("the colour of ground mist", () => {
  const { groundMist, groundMistBanks, groundMistLook } = createChunkUniforms();
  const tint = compiledFunction(
    Fn(
      ([r, g, b, part, takes]: FloatNode[]) =>
        groundMistTintNode(
          {
            groundMist,
            groundMistBanks,
            groundMistLook: vec2(0, takes) as unknown as typeof groundMistLook,
          },
          vec3(r, g, b) as Vec3Node,
          part,
        ),
      {
        r: "float",
        g: "float",
        b: "float",
        part: "float",
        takes: "float",
        return: "vec3",
      },
    ),
  );
  const dawn = { r: 0.9, g: 0.45, b: 0.4 };
  const bright = (c: number[]) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  const spread = (c: number[]) => Math.max(...c) - Math.min(...c);

  it("is the sky's own unless the host asks for less", () => {
    const [r, g, b] = tint({ ...dawn, part: 1, takes: 1 });
    expect([r, g, b].map((v) => +v.toFixed(5))).toEqual([0.9, 0.45, 0.4]);
  });

  it("is as bright as the sky behind it with as much colour as it takes", () => {
    const sky = [dawn.r, dawn.g, dawn.b];
    for (const takes of [0, 0.3, 0.7]) {
      const mist = tint({ ...dawn, part: 1, takes });
      expect(bright(mist)).toBeCloseTo(bright(sky), 5);
      expect(spread(mist)).toBeCloseTo(spread(sky) * takes, 5);
    }
  });

  it("leaves the colour of the haze that is no mist alone", () => {
    const mist = tint({ ...dawn, part: 0, takes: 0 });
    expect(spread(mist)).toBeCloseTo(0.5, 5);
  });
});
