import { WGSLNodeBuilder } from "three/webgpu";
import { describe, expect, it } from "vitest";

import { GLASS, glassMirrorNode } from "./glass";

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

/** The WGSL WebGPU compiles for `glassMirrorNode`, run statement by statement. */
function generatedMirror(): (inputs: {
  skyLit: V;
  groundLight: V;
  skyOpen: number;
  mirroredY: number;
}) => V {
  const Builder = WGSLNodeBuilder as unknown as new (
    object: null,
    renderer: object,
  ) => { buildFunctionCode(shaderNode: unknown): string };
  const code = new Builder(null, {
    debug: { diagnostics: { keywords: false } },
  }).buildFunctionCode(
    (glassMirrorNode as unknown as { shaderNode: unknown }).shaderNode,
  );
  const statements = code
    .slice(code.indexOf("{") + 1, code.lastIndexOf("}"))
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => statement !== "" && !statement.startsWith("var "));
  return ({ skyLit, groundLight, skyOpen, mirroredY }) => {
    const scope = new Map<string, V>([
      ["skyLit", skyLit],
      ["groundLight", groundLight],
      ["skyOpen", [skyOpen]],
      ["mirroredY", [mirroredY]],
    ]);
    for (const statement of statements) {
      if (statement.startsWith("return ")) {
        return evaluate(statement.slice("return ".length), scope);
      }
      const [, name, value] = /^(?:let )?(\w+) = ([^]+)$/.exec(statement) ?? [];
      if (!name) throw new Error(`cannot run the WGSL statement "${statement}"`);
      scope.set(name, evaluate(value, scope));
    }
    throw new Error(`no return in\n${code}`);
  };
}

describe("a glass pane's mirror", () => {
  const mirror = generatedMirror();
  const skyBlue = [0.35, 0.55, 1.0];
  // The floor under a ruby roof, lit pink by the pool, as a face sees it.
  const groundUnderRuby = [0.5, 0.22, 0.22];

  it("mirrors only the ground along a ray going down: a stained roof's underside takes no sky-blue film", () => {
    // A face turned down, seen from below: its mirrored ray falls.
    const underside = mirror({
      skyLit: skyBlue,
      groundLight: groundUnderRuby,
      skyOpen: 1,
      mirroredY: -0.7,
    });
    for (let k = 0; k < 3; k++) {
      expect(underside[k]).toBeCloseTo(groundUnderRuby[k], 6);
    }
    // No blue beyond the ground's own.
    expect(underside[2]).toBeLessThan(underside[0]);
  });

  it("mirrors the sky above the horizon, a share of it where the face sees no sky", () => {
    const open = mirror({ skyLit: skyBlue, groundLight: groundUnderRuby, skyOpen: 1, mirroredY: 0.6 });
    const enclosed = mirror({ skyLit: skyBlue, groundLight: groundUnderRuby, skyOpen: 0, mirroredY: 0.6 });
    for (let k = 0; k < 3; k++) {
      expect(open[k]).toBeCloseTo(skyBlue[k], 6);
      expect(enclosed[k]).toBeCloseTo(skyBlue[k] * GLASS.enclosedReflection, 6);
    }
  });

  it("turns from sky to ground across the horizon band, never brighter than either", () => {
    const [top, bottom] = GLASS.mirrorHorizon;
    let previous = Infinity;
    for (let y = top + 0.05; y >= bottom - 0.05; y -= 0.025) {
      const blue = mirror({ skyLit: skyBlue, groundLight: groundUnderRuby, skyOpen: 1, mirroredY: y })[2];
      expect(blue).toBeLessThanOrEqual(previous + 1e-9);
      expect(blue).toBeGreaterThanOrEqual(groundUnderRuby[2] - 1e-9);
      expect(blue).toBeLessThanOrEqual(skyBlue[2] + 1e-9);
      previous = blue;
    }
  });
});
