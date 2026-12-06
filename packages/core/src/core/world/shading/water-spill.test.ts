import { WGSLNodeBuilder } from "three/webgpu";
import { describe, expect, it } from "vitest";

import { WATER_OPTICS } from "../water-optics";
import { waterSpillNode } from "./water-surface";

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

/** The WGSL WebGPU compiles for `waterSpillNode`, run statement by statement. */
function generatedSpill(): (inputs: {
  normalY: number;
  sideFace: number;
  isPane: number;
  submersion: number;
}) => number {
  const Builder = WGSLNodeBuilder as unknown as new (
    object: null,
    renderer: object,
  ) => { buildFunctionCode(shaderNode: unknown): string };
  const code = new Builder(null, {
    debug: { diagnostics: { keywords: false } },
  }).buildFunctionCode(
    (waterSpillNode as unknown as { shaderNode: unknown }).shaderNode,
  );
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
        return evaluate(statement.slice("return ".length), scope)[0];
      }
      const [, name, value] = /^(?:let )?(\w+) = ([^]+)$/.exec(statement) ?? [];
      if (!name) throw new Error(`cannot run the WGSL statement "${statement}"`);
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
  sideFace: smoothstep(0.45, 0.9, Math.max(Math.abs(normal[0]), Math.abs(normal[2]))),
});
const unit = (x: number, y: number, z: number): [number, number, number] => {
  const length = Math.hypot(x, y, z);
  return [x / length, y / length, z / length];
};

describe("water running over an edge", () => {
  const spill = generatedSpill();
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

  it("leaves a level surface, a tank window and the view from under water as they were", () => {
    expect(spill({ ...faceOf([0, 1, 0]), ...inAir })).toBeCloseTo(0, 6);
    expect(spill({ ...faceOf([1, 0, 0]), isPane: 1, submersion: 0 })).toBeCloseTo(0, 6);
    expect(spill({ ...faceOf(unit(1, 1, 0)), isPane: 0, submersion: 1 })).toBeCloseTo(0, 6);
    // The underside of the water is no slope.
    expect(spill({ ...faceOf([0, -1, 0]), ...inAir })).toBeCloseTo(0, 6);
  });
});
