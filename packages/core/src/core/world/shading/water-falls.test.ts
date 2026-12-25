import { WGSLNodeBuilder } from "three/webgpu";
import { describe, expect, it } from "vitest";

import {
  FALLS_ART,
  fallFrameNode,
  fallToneNode,
  fallTones,
} from "./water-falls";

// Falling water on the texel-stepped look: broad flat-toned patches sliding
// down the fall. The pattern's rules on the CPU twin, and the twin against
// the shader the GPU compiles.

const T = FALLS_ART.texels;
const fallTone = (...at: Parameters<typeof fallTones>) => fallTones(...at)[0];
const WIDE = 192;
const TALL = 320;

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
const CALLS: Record<string, (...args: V[]) => V> = {
  abs: (a) => a.map(Math.abs),
  dot: (a, b) => [a.reduce((sum, x, k) => sum + x * b[k], 0)],
  floor: (a) => a.map(Math.floor),
  fract: (a) => a.map((x) => x - Math.floor(x)),
  max: (a, b) => zip(a, b, Math.max),
  mix: (a, b, t) =>
    zip(
      a,
      zip(
        zip(b, a, (y, x) => y - x),
        t,
        (d, s) => d * s,
      ),
      (x, d) => x + d,
    ),
  step: (edge, x) => zip(edge, x, (e, v) => (v < e ? 0 : 1)),
  tsl_mod_vec2: (a, b) => zip(a, b, (x, m) => x - m * Math.floor(x / m)),
  "vec2<f32>": vec(2),
  "vec3<f32>": vec(3),
};
const OPS: Record<string, (x: number, y: number) => number> = {
  "+": (x, y) => x + y,
  "-": (x, y) => x - y,
  "*": (x, y) => x * y,
  "/": (x, y) => x / y,
};

// TSL parenthesizes every operator it emits, so no precedence is needed (the
// same reader as `noise.test.ts`, with the calls the sheet makes).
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
    while (tokens[at] === ".") {
      const from = value;
      value = [...tokens[at + 1]].map((c) => from["xyzw".indexOf(c)]);
      at += 2;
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

/** The WGSL the GPU compiles for a function, run statement by statement. */
function compiledFunction(
  node: unknown,
): (inputs: Record<string, number>) => V {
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
      if (statement.startsWith("return "))
        return evaluate(statement.slice("return ".length), scope);
      const [, name, value] = /^(?:let )?(\w+) = ([^]+)$/.exec(statement) ?? [];
      if (!name)
        throw new Error(`cannot run the WGSL statement "${statement}"`);
      scope.set(name, evaluate(value, scope));
    }
    throw new Error(`no return in\n${code}`);
  };
}

const compiled = {
  tone: compiledFunction(fallToneNode),
  frame: compiledFunction(fallFrameNode),
};

/** A repeatable run of numbers in 0..1. */
function dice(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** The tones of a wall of falling water, `WIDE` by `TALL` texels. */
const wall = (air: number, fallen = 0): number[][] =>
  Array.from({ length: TALL }, (_, row) =>
    Array.from({ length: WIDE }, (_, column) =>
      fallTone((column + 0.5) / T, (row + 0.5) / T, 0, fallen, air),
    ),
  );

const shareOf = (tones: number[][], isPicked: (tone: number) => boolean) =>
  tones.flat().filter(isPicked).length / (WIDE * TALL);

/** A quarter of a block: a narrower mark, more than a few texels tall, reads
 * as a stick on the water. */
const SLIM = T / 4;

/**
 * How wide the marks of a wall are, and how tall the slim ones stand. A mark
 * the wall's own side cuts off is as wide as it looks past that side.
 */
function marks(tones: number[][], isMark: (tone: number) => boolean) {
  const widths: number[] = [];
  const stick = new Array<number>(WIDE).fill(0);
  let tallestStick = 0;
  for (const row of tones) {
    for (let column = 0; column < WIDE; column += 1) {
      const start = column;
      while (column < WIDE && isMark(row[column])) column += 1;
      const width = column - start;
      if (width > 0) widths.push(width);
      const isSlim = width < SLIM && start > 0 && column < WIDE;
      for (let k = start; k < column; k += 1) {
        stick[k] = isSlim ? stick[k] + 1 : 0;
        tallestStick = Math.max(tallestStick, stick[k]);
      }
      if (column < WIDE) stick[column] = 0;
    }
  }
  const marked = widths.reduce((sum, width) => sum + width, 0);
  return {
    meanWidth: marked / widths.length,
    slimmest: Math.min(...widths),
    tallestStick,
  };
}

const isStrand = (tone: number) => tone >= 3;
const isPale = (tone: number) => tone >= 4;
const AIR = [0.4, 0.58, 0.95];

describe("the falling sheet's pixel art", () => {
  it("is drawn by the GPU as the CPU twin says, near the origin and far from it", () => {
    const roll = dice(7);
    for (let k = 0; k < 400; k += 1) {
      const far = k % 2 === 0 ? 40 : 30000;
      const inputs = {
        across: (roll() - 0.5) * far,
        height: roll() * 200,
        toEdge: k % 3 === 0 ? roll() : 0,
        fallen: roll() * 4000,
        air: roll(),
      };
      const { across, height, toEdge, fallen, air } = inputs;
      expect(compiled.tone(inputs), JSON.stringify(inputs)).toEqual(
        fallTones(across, height, toEdge, fallen, air),
      );
    }
  });

  it("draws one flat tone per texel, and all five of them", () => {
    const seen = new Set<number>();
    const roll = dice(11);
    for (let k = 0; k < 600; k += 1) {
      const across = (Math.floor(roll() * 900) + 0.03) / T;
      const height = (Math.floor(roll() * 900) + 0.03) / T;
      const tone = fallTone(across, height, 0, 0, 0.7);
      seen.add(tone);
      expect(fallTone(across + 0.94 / T, height + 0.94 / T, 0, 0, 0.7)).toBe(
        tone,
      );
    }
    expect([...seen].sort()).toEqual([0, 1, 2, 3, 4]);
  });

  // The white stripes: 86% of the light texels stood in marks one texel wide,
  // up to 90 texels tall, on a flat sheet. Only the ragged ends of a patch
  // are slim now, never a single texel and never tall.
  it.each(AIR)("has no sticks in it at %f air: its marks are broad", (air) => {
    const tones = wall(air);
    for (const [isMark, width] of [
      [isStrand, 7],
      [isPale, 4],
    ] as const) {
      const { meanWidth, slimmest, tallestStick } = marks(tones, isMark);
      expect(meanWidth).toBeGreaterThan(width);
      expect(slimmest).toBeGreaterThan(1);
      expect(tallestStick).toBeLessThan(FALLS_ART.comb);
    }
  });

  it("is water from end to end: see-through, no white, no jump between tones", () => {
    const { bright, lift, alpha } = FALLS_ART;
    // The film is the level water it comes from, neither lit nor thickened.
    expect([bright[0], lift[0]]).toEqual([1, 0]);
    expect(Math.max(...alpha)).toBeLessThan(0.85);
    expect(Math.max(...lift)).toBeLessThan(0.4);
    expect(FALLS_ART.tint).toBeGreaterThan(0.4);
    for (let tone = 1; tone < alpha.length; tone += 1) {
      const step = alpha[tone] - alpha[tone - 1];
      expect(step).toBeGreaterThan(0);
      expect(step).toBeLessThan(0.13);
      expect(lift[tone] - lift[tone - 1]).toBeLessThan(0.2);
      expect(bright[tone] - bright[tone - 1]).toBeLessThan(0.15);
    }
  });

  it("shows the rock through thin patches, and thickens with air without closing", () => {
    const strands = [0, 0.4, 0.7, 0.95].map((air) =>
      shareOf(wall(air), isStrand),
    );
    expect([...strands].sort((a, b) => a - b)).toEqual(strands);
    expect(strands[0]).toBeGreaterThan(0.1);
    expect(strands[3]).toBeLessThan(0.5);
    for (const air of AIR)
      expect(shareOf(wall(air), (tone) => tone === 0)).toBeGreaterThan(0.18);
  });

  it("falls: a block of water later, each strand stands a block lower", () => {
    const now = wall(0.7);
    const later = wall(0.7, 1);
    const agreement = (down: number) => {
      let same = 0;
      let n = 0;
      for (let row = 0; row + T <= TALL - 1; row += 1)
        for (let column = 0; column < WIDE; column += 1) {
          same += Number(
            isStrand(later[row][column]) === isStrand(now[row + down][column]),
          );
          n += 1;
        }
      return same / n;
    };
    // Row 0 is the lowest: what is at a row now came from `T` rows above it.
    expect(agreement(T)).toBeGreaterThan(0.95);
    expect(agreement(0)).toBeLessThan(agreement(T) - 0.1);
  });

  it("comes down in layers of its own paces, never as one printed roll", () => {
    const paces = [FALLS_ART.sheet, FALLS_ART.strand, FALLS_ART.tear].map(
      ({ pace }) => pace,
    );
    expect(new Set(paces).size).toBe(3);
    const now = wall(0.7);
    const later = wall(0.7, 6);
    let same = 0;
    let n = 0;
    for (let row = 0; row + 6 * T < TALL; row += 1)
      for (let column = 0; column < WIDE; column += 1) {
        same += Number(later[row][column] === now[row + 6 * T][column]);
        n += 1;
      }
    expect(same / n).toBeLessThan(0.8);
  });

  it("starts as a film on a fold and thickens in ragged tongues toward the edge", () => {
    const strandsAt = (toEdge: number) => {
      let film = 0;
      for (let column = 0; column < WIDE; column += 1)
        for (let row = 0; row < 64; row += 1)
          film += Number(
            fallTone((column + 0.5) / T, (row + 0.5) / T, toEdge, 0, 0.58) ===
              0,
          );
      return film / (WIDE * 64);
    };
    expect(strandsAt(1)).toBe(1);
    expect(strandsAt(0.6)).toBeGreaterThan(strandsAt(0.4));
    expect(strandsAt(0)).toBeLessThan(0.4);
  });

  it("lies calm where the water only runs out, under strands that fall", () => {
    // The up of a surface that drops this many blocks in a block.
    const up = (drop: number) => 1 / Math.hypot(1, drop);
    // A step or a lip pours; the spread below it tilts a fifth or a quarter.
    const [from, to] = FALLS_ART.calm;
    expect(up(0.6)).toBeLessThan(from);
    expect(up(0.25)).toBeGreaterThan(to);
    // What a strand sinks back into is the sheet it stands on: no strand, and
    // the same water beside it.
    const roll = dice(5);
    let strands = 0;
    for (let k = 0; k < 2000; k += 1) {
      const [tone, sheet] = fallTones(roll() * 90, roll() * 90, 0, 0, 0.6);
      expect(sheet).toBeLessThan(3);
      if (tone >= 3) strands += 1;
      else expect(tone).toBe(sheet);
    }
    expect(strands).toBeGreaterThan(400);
  });

  it("fades to the mean of its own tones where a texel is under a pixel", () => {
    for (const air of [0, 0.4, 0.95]) {
      const tones = wall(air);
      const mean = (values: readonly number[]) =>
        tones.flat().reduce((sum, tone) => sum + values[tone], 0) /
        (WIDE * TALL);
      const far = (ends: readonly [number, number]) =>
        ends[0] + (ends[1] - ends[0]) * air;
      expect(far(FALLS_ART.farBright)).toBeCloseTo(mean(FALLS_ART.bright), 1);
      expect(
        Math.abs(far(FALLS_ART.farLift) - mean(FALLS_ART.lift)),
      ).toBeLessThan(0.02);
      expect(
        Math.abs(far(FALLS_ART.farAlpha) - mean(FALLS_ART.alpha)),
      ).toBeLessThan(0.02);
    }
    let [bright, lift, alpha] = [0, 0, 0];
    for (let column = 0; column < WIDE; column += 1)
      for (let row = 0; row < TALL; row += 1) {
        const [, sheet] = fallTones(column / T, row / T, 0, 0, 0);
        bright += FALLS_ART.bright[sheet] / (WIDE * TALL);
        lift += FALLS_ART.lift[sheet] / (WIDE * TALL);
        alpha += FALLS_ART.alpha[sheet] / (WIDE * TALL);
      }
    [bright, lift, alpha].forEach((mean, k) =>
      expect(Math.abs(FALLS_ART.farCalm[k] - mean)).toBeLessThan(0.02),
    );
  });
});

describe("where a point lies on the sheet", () => {
  const frame = ([x, y, z]: number[], [normalX, normalY, normalZ]: number[]) =>
    compiled.frame({ x, y, z, normalX, normalY, normalZ });
  const tilted = (x: number, y: number, z: number) => {
    const length = Math.hypot(x, y, z);
    return [x / length, y / length, z / length];
  };

  it("runs on from a fold over its edge into the wall below", () => {
    // A block's worth of water tipping over its east edge, down 0.8.
    const normal = tilted(0.8, 1, 0);
    for (const z of [3.04, 3.5, 3.97]) {
      const [across, height, toEdge] = frame([8.999, 5.1, z], normal);
      const under = frame([9, 5.1, z], [1, 0, 0]);
      expect(across).toBeCloseTo(under[0], 5);
      expect(height).toBeCloseTo(under[1] + toEdge, 2);
      expect(toEdge).toBeLessThan(1 / T);
      expect(under[2]).toBe(0);
    }
  });

  it("is laid down the fold: a texel toward the edge is a texel along it", () => {
    for (const [lean, step] of [
      [tilted(0.8, 1, 0), [1, 0]],
      [tilted(-0.8, 1, 0), [-1, 0]],
      [tilted(0, 1, 0.8), [0, 1]],
      [tilted(0, 1, -0.8), [0, -1]],
    ]) {
      const y = (x: number, z: number) =>
        7 - (lean[0] * (x - 20.5) + lean[2] * (z - 40.5)) / lean[1];
      const [x0, z0] = [
        20.5 - step[0] * 0.2 + 0.01,
        40.5 - step[1] * 0.2 + 0.01,
      ];
      const [x1, z1] = [x0 + step[0] / T, z0 + step[1] / T];
      const a = frame([x0, y(x0, z0), z0], lean);
      const b = frame([x1, y(x1, z1), z1], lean);
      expect(b[0]).toBeCloseTo(a[0], 6);
      expect(a[1] - b[1]).toBeCloseTo(1 / T, 6);
      expect(a[2] - b[2]).toBeCloseTo(1 / T, 6);
    }
  });

  it("turns a corner between two walls without a seam", () => {
    const corner = [12, 6.2, 31];
    expect(frame(corner, [1, 0, 0])).toEqual(frame(corner, [0, 0, 1]));
  });

  it("holds still under a fold's blended normal, however far from the origin", () => {
    const at = [30000.31, 70.4, -21000.62];
    const steady = frame(at, tilted(0.5, 1, 0.2));
    for (const wobble of [-0.03, 0.03]) {
      const moved = frame(at, tilted(0.5 + wobble, 1, 0.2 - wobble));
      moved.forEach((value, k) =>
        expect(Math.abs(value - steady[k])).toBeLessThan(0.5 / T),
      );
    }
  });
});
