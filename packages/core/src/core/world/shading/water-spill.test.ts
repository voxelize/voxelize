import { WGSLNodeBuilder } from "three/webgpu";
import { describe, expect, it } from "vitest";

import { WATER_OPTICS } from "../water-optics";

import {
  waterBodyLightNode,
  waterLightNormalNode,
  waterSpillNode,
} from "./water-surface";

type V = number[];

const zip = (a: V, b: V, f: (x: number, y: number) => number): V =>
  (a.length >= b.length ? a : b).map((_, k) =>
    f(a[a.length === 1 ? 0 : k], b[b.length === 1 ? 0 : k]),
  );
const vec =
  (n: number) =>
  (...parts: V[]): V => {
    const flat = parts.flat();
    return flat.length === 1 ? new Array(n).fill(flat[0]) : flat;
  };
const clamp01 = (x: number) => Math.min(Math.max(x, 0), 1);
const CALLS: Record<string, (...args: V[]) => V> = {
  mix: (a, b, t) =>
    (a.length >= b.length ? a : b).map((_, k) => {
      const x = a[a.length === 1 ? 0 : k];
      const y = b[b.length === 1 ? 0 : k];
      const s = t[t.length === 1 ? 0 : k];
      return x + (y - x) * s;
    }),
  smoothstep: (e0, e1, x) =>
    x.map((v, k) => {
      const lo = e0[e0.length === 1 ? 0 : k];
      const hi = e1[e1.length === 1 ? 0 : k];
      const t = clamp01((v - lo) / (hi - lo));
      return t * t * (3 - 2 * t);
    }),
  clamp: (x, lo, hi) => zip(zip(x, lo, Math.max), hi, Math.min),
  max: (a, b) => zip(a, b, Math.max),
  length: (a) => [Math.hypot(...a)],
  normalize: (a) => {
    const length = Math.hypot(...a);
    return a.map((x) => x / length);
  },
  "vec3<f32>": vec(3),
};
const OPS: Record<string, (x: number, y: number) => number> = {
  "+": (x, y) => x + y,
  "-": (x, y) => x - y,
  "*": (x, y) => x * y,
  "/": (x, y) => x / y,
};

// TSL parenthesizes every operator it emits, so no precedence is needed
// (the same reader as `noise.test.ts`, with the calls the mirror makes).
function evaluate(source: string, scope: Map<string, V>): V {
  const tokens = source.match(/\d+(?:\.\d+)?(?:e[-+]?\d+)?|\w+(?:<f32>)?|\S/g);
  if (!tokens) throw new Error(`no WGSL expression in "${source}"`);
  let at = 0;
  const operand = (): V => {
    const token = tokens[at++];
    let value: V;
    if (token === "-") {
      value = operand().map((x) => -x);
    } else if (token === "(") {
      value = expression();
      at++;
    } else if (/^\d/.test(token)) {
      value = [Number(token)];
    } else if (tokens[at] === "(") {
      const call = CALLS[token];
      if (!call) throw new Error(`no JS for the WGSL call ${token}`);
      const args: V[] = [];
      do {
        at++;
        args.push(expression());
      } while (tokens[at] === ",");
      at++;
      value = call(...args);
    } else {
      const named = scope.get(token);
      if (!named) throw new Error(`unknown WGSL name ${token}`);
      value = named;
    }
    return value;
  };
  const expression = (): V => {
    let value = operand();
    while (tokens[at] in OPS) {
      const op = OPS[tokens[at++]];
      value = zip(value, operand(), op);
    }
    return value;
  };
  return expression();
}

/** The WGSL WebGPU compiles for a TSL function, run statement by statement. */
function generated<Inputs extends Record<string, number>>(
  node: unknown,
): (inputs: Inputs) => V {
  const Builder = WGSLNodeBuilder as unknown as new (
    object: null,
    renderer: object,
  ) => { buildFunctionCode(shaderNode: unknown): string };
  const code = new Builder(null, {
    debug: { diagnostics: { keywords: false } },
  }).buildFunctionCode((node as { shaderNode: unknown }).shaderNode);
  const statements = code
    .slice(code.indexOf("{") + 1, code.lastIndexOf("}"))
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => statement !== "" && !statement.startsWith("var "));
  return (inputs) => {
    const scope = new Map<string, V>(
      Object.entries(inputs).map(([name, value]) => [name, [value]]),
    );
    for (const statement of statements) {
      if (statement.startsWith("return ")) {
        return evaluate(statement.slice("return ".length), scope);
      }
      const [, name, value] = /^(?:let )?(\w+) = ([^]+)$/.exec(statement) ?? [];
      if (!name)
        throw new Error(`cannot run the WGSL statement "${statement}"`);
      scope.set(name, evaluate(value, scope));
    }
    throw new Error(`no return in\n${code}`);
  };
}

/** The water shader's own face weights (`waterSurface`): top and side. */
const smoothstep = (e0: number, e1: number, x: number) => {
  const t = Math.min(Math.max((x - e0) / (e1 - e0), 0), 1);
  return t * t * (3 - 2 * t);
};
const faceOf = (normal: [number, number, number]) => ({
  normalY: normal[1],
  sideFace: smoothstep(
    0.45,
    0.9,
    Math.max(Math.abs(normal[0]), Math.abs(normal[2])),
  ),
});
const unit = (x: number, y: number, z: number): [number, number, number] => {
  const length = Math.hypot(x, y, z);
  return [x / length, y / length, z / length];
};

type SpillInputs = {
  normalY: number;
  sideFace: number;
  isPane: number;
  submersion: number;
};
type LightNormalInputs = {
  normalX: number;
  normalY: number;
  normalZ: number;
  submersion: number;
};

describe("water running over an edge", () => {
  const spillOf = generated<SpillInputs>(waterSpillNode);
  const spill = (inputs: SpillInputs) => spillOf(inputs)[0];
  const inAir = { isPane: 0, submersion: 0 };

  it("is its own body on a terrace's front and on a slope down to the next level", () => {
    // The front of a terrace (or a fall) standing in the air.
    expect(spill({ ...faceOf([1, 0, 0]), ...inAir })).toBeCloseTo(1, 6);
    // A surface corner dropped to the next level's spill (0.875 to 0.1
    // over a block), and a 45-degree slope.
    for (const normal of [unit(0.775, 1, 0), unit(1, 1, 0), unit(0, 1, -0.6)]) {
      expect(spill({ ...faceOf(normal), ...inAir })).toBeGreaterThan(0.9);
    }
    // So it is drawn at the spill's alpha at least: as solid as the body.
    expect(WATER_OPTICS.spillAlpha).toBeGreaterThanOrEqual(
      WATER_OPTICS.refractedSurfaceAlphaFloor,
    );
  });

  it("shows none of the bed a slope refracts: the body all the way", () => {
    // A slope refracts the bed below it and a free wall does not, so any
    // share of the bed left in a slope draws it lighter than the wall
    // beside it while the refraction capture is live.
    expect(WATER_OPTICS.spillBody).toBe(1);
  });

  it("leaves a level surface, a tank window and the view from under water as they were", () => {
    expect(spill({ ...faceOf([0, 1, 0]), ...inAir })).toBeCloseTo(0, 6);
    expect(
      spill({ ...faceOf([1, 0, 0]), isPane: 1, submersion: 0 }),
    ).toBeCloseTo(0, 6);
    expect(
      spill({ ...faceOf(unit(1, 1, 0)), isPane: 0, submersion: 1 }),
    ).toBeCloseTo(0, 6);
    // The underside of the water is no slope.
    expect(spill({ ...faceOf([0, -1, 0]), ...inAir })).toBeCloseTo(0, 6);
  });
});

describe("the light a fluid face takes", () => {
  const spillOf = generated<SpillInputs>(waterSpillNode);
  const spill = (inputs: SpillInputs) => spillOf(inputs)[0];
  const lightNormalOf = generated<LightNormalInputs>(waterLightNormalNode);
  const lightNormal = (normal: [number, number, number], submersion = 0) =>
    lightNormalOf({
      normalX: normal[0],
      normalY: normal[1],
      normalZ: normal[2],
      submersion,
    });
  const expectNormal = (actual: V, expected: [number, number, number]) => {
    expect(actual).toHaveLength(3);
    actual.forEach((value, k) => expect(value).toBeCloseTo(expected[k], 5));
  };

  it("lights a slope down to the next level as the wall it runs into", () => {
    // The folds of Ian's cascade: corners dropped most of a block, facing
    // down the stream (-z), across it (+x) and down a corner diagonal.
    for (const [normal, wall] of [
      [unit(0, 1, -0.6), [0, 0, -1]],
      [unit(0.775, 1, 0), [1, 0, 0]],
      [unit(-1, 1, -1), unit(-1, 0, -1)],
      [unit(0, 0.6, -1), [0, 0, -1]],
    ] as [[number, number, number], [number, number, number]][]) {
      expectNormal(lightNormal(normal), wall);
    }
    // So the sun meets the slope as it meets the wall: the facet no longer
    // catches a light the wall beside it turns from.
    const sun = unit(0.3, 0.9, 0.35);
    const ndotl = (n: V) => n[0] * sun[0] + n[1] * sun[1] + n[2] * sun[2];
    expect(ndotl(lightNormal(unit(0, 1, -0.6)))).toBeCloseTo(
      ndotl([0, 0, -1]),
      5,
    );
  });

  it("leaves a level surface, a wall, the underside and the view from under water their own normal", () => {
    for (const normal of [
      [0, 1, 0],
      [1, 0, 0],
      [0, 0, -1],
      [0, -1, 0],
    ] as [number, number, number][]) {
      expectNormal(lightNormal(normal), normal);
    }
    // A stream losing an eighth of a block each block is all but level:
    // its light turns by under a degree.
    const stream = unit(0, 1, -0.125);
    const turned = lightNormal(stream);
    const cos =
      turned[0] * stream[0] + turned[1] * stream[1] + turned[2] * stream[2];
    expect(Math.acos(Math.min(cos, 1)) * (180 / Math.PI)).toBeLessThan(1);
    // From under the water a slope is the surface overhead.
    expectNormal(lightNormal(unit(0, 1, -0.6), 1), unit(0, 1, -0.6));
  });

  it("turns as far as the face is water running over an edge", () => {
    // Between steep and level the normal turns by the spill's own slope
    // weight: half a slope is lit half way to its wall.
    const [, , levelFrom, levelTo] = WATER_OPTICS.spillSlope;
    const y = (levelFrom + levelTo) / 2;
    const normal = [0, y, -Math.sqrt(1 - y * y)] as [number, number, number];
    const lit = lightNormal(normal);
    const weight = 1 - smoothstep(levelFrom, levelTo, y);
    const mixed = normal.map((n, k) => n + ([0, 0, -1][k] - n) * weight);
    const length = Math.hypot(...mixed);
    expectNormal(lit, mixed.map((n) => n / length) as [number, number, number]);
    expect(spill({ ...faceOf(normal), isPane: 0, submersion: 0 })).toBeCloseTo(
      weight,
      5,
    );
  });
});

describe("the falling body of water is lit as one volume", () => {
  type BodyInputs = {
    rawNdotL: number;
    surfaceNdotL: number;
    skyward: number;
    surfaceShade: number;
    sideShade: number;
    spill: number;
  };
  const bodyOf = generated<BodyInputs>(waterBodyLightNode);
  // The engine's per-axis face shades (x = +-X, y = +-Z).
  const SHADE_X = 0.7;
  const SHADE_Z = 0.85;
  const sideShade = (SHADE_X + SHADE_Z) / 2;
  const sun = unit(-0.6, 0.7, -0.2);
  const faceLight = (normal: [number, number, number], spill: number) => {
    const raw = normal[0] * sun[0] + normal[1] * sun[1] + normal[2] * sun[2];
    const [ndotl, , shade] = bodyOf({
      rawNdotL: raw,
      surfaceNdotL: Math.max(raw * 0.85 + 0.15, 0),
      skyward: normal[1] * 0.5 + 0.5,
      surfaceShade: Math.abs(normal[0]) > Math.abs(normal[2]) ? SHADE_X : SHADE_Z,
      sideShade,
      spill,
    });
    return { light: ndotl * shade, shade };
  };

  it("meets itself at a corner without a step: a fold facing -z beside a wall facing -x", () => {
    // The residual of the falls review: where a fold of a stepped stream
    // faces another axis than the wall beside it, the two took face shades
    // 0.85 and 0.7 and their own suns, a lighter triangle on the corner.
    const fold = [0, 0, -1] as [number, number, number];
    const wall = [-1, 0, 0] as [number, number, number];
    const before = Math.abs(
      faceLight(fold, 0).light / faceLight(wall, 0).light - 1,
    );
    const after = Math.abs(
      faceLight(fold, 1).light / faceLight(wall, 1).light - 1,
    );
    // A low sun straight at the wall and 70 degrees off the fold: 42% before,
    // under 11% after (only the gentle lean toward the sun differs).
    expect(before).toBeGreaterThan(0.3);
    expect(after).toBeLessThan(0.11);
    expect(faceLight(fold, 1).shade).toBeCloseTo(faceLight(wall, 1).shade, 6);
  });

  it("keeps its sunlit side brighter, and leaves a level surface as it was", () => {
    const sunward = unit(-1, 0, 0);
    const away = unit(1, 0, 0);
    expect(faceLight(sunward, 1).light).toBeGreaterThan(
      faceLight(away, 1).light,
    );
    const level = [0, 1, 0] as [number, number, number];
    const raw = level[1] * sun[1];
    const [ndotl, skyward, shade] = bodyOf({
      rawNdotL: raw,
      surfaceNdotL: Math.max(raw * 0.85 + 0.15, 0),
      skyward: 1,
      surfaceShade: 1,
      sideShade,
      spill: 0,
    });
    expect(ndotl).toBeCloseTo(Math.max(raw * 0.85 + 0.15, 0), 6);
    expect(skyward).toBe(1);
    expect(shade).toBe(1);
  });
});
