import { Fn, vec3 } from "three/tsl";
import { WGSLNodeBuilder } from "three/webgpu";
import { describe, expect, it } from "vitest";

import type { FloatNode } from "./types";
import {
  FALLS_ART,
  fallAirNode,
  fallFootNode,
  fallFrameNode,
  fallFroth,
  fallFrothNode,
  fallLookNode,
  fallMeanLookNode,
  fallTone,
  fallToneNode,
  foamWebNode,
} from "./water-falls";

// Falling water on the texel-stepped look: layers of flat-toned ribbons
// pouring down the fall. The pattern's rules on the CPU twin, and the twin
// against the shader the GPU compiles.

const T = FALLS_ART.texels;
const WIDE = 192;
const TALL = 320;

type V = number[];
type V3 = [number, number, number];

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
  clamp: (a, low, high) => zip(zip(a, low, Math.max), high, Math.min),
  dot: (a, b) => [a.reduce((sum, x, k) => sum + x * b[k], 0)],
  floor: (a) => a.map(Math.floor),
  fract: (a) => a.map((x) => x - Math.floor(x)),
  max: (a, b) => zip(a, b, Math.max),
  min: (a, b) => zip(a, b, Math.min),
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
  foot: compiledFunction(fallFootNode),
  froth: compiledFunction(fallFrothNode),
  web: compiledFunction(foamWebNode),
  air: compiledFunction(
    Fn(([below, foam]: [FloatNode, FloatNode]) => fallAirNode(below, foam), {
      below: "float",
      foam: "float",
      return: "float",
    }),
  ),
  look: compiledFunction(
    Fn(
      ([tone, air]: [FloatNode, FloatNode]) => {
        const { bright, lift, alpha } = fallLookNode(tone, air);
        return vec3(bright, lift, alpha);
      },
      { tone: "float", air: "float", return: "vec3" },
    ),
  ),
  mean: compiledFunction(
    Fn(
      ([air]: [FloatNode]) => {
        const { bright, lift, alpha } = fallMeanLookNode(air);
        return vec3(bright, lift, alpha);
      },
      { air: "float", return: "vec3" },
    ),
  ),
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

type Picks = (tone: number) => boolean;

/**
 * The share of a wall's marks that are sticks: under three texels wide and
 * more than five times as tall. The white stripes were 88 to 93%.
 */
function stickShare(tones: number[][], isMark: Picks): number {
  const left = tones.map((row) => row.map(isMark));
  let marked = 0;
  let sticks = 0;
  for (let row = 0; row < TALL; row += 1)
    for (let column = 0; column < WIDE; column += 1) {
      if (!left[row][column]) continue;
      left[row][column] = false;
      const mark = [[row, column]];
      // The list grows while it is walked, until the whole mark is in it.
      for (const [r, c] of mark)
        for (const [y, x] of [
          [r + 1, c],
          [r - 1, c],
          [r, c + 1],
          [r, c - 1],
        ])
          if (left[y]?.[x]) {
            left[y][x] = false;
            mark.push([y, x]);
          }
      const rows = mark.map(([r]) => r);
      const height = Math.max(...rows) - Math.min(...rows) + 1;
      const width = mark.length / height;
      marked += mark.length;
      if (width < 3 && height > 5 * width) sticks += mark.length;
    }
  return sticks / marked;
}

/**
 * How far a mark's side runs straight down, in texels, where a random bit of
 * the outline lies. The panes ran on for 20 to 25, over a block.
 */
function straightSide(tones: number[][], isMark: Picks): number {
  let texels = 0;
  let squares = 0;
  for (let column = 0; column + 1 < WIDE; column += 1)
    for (const isLeft of [true, false]) {
      let run = 0;
      for (let row = 0; row <= TALL; row += 1) {
        const here = row < TALL && isMark(tones[row][column]);
        const beside = row < TALL && isMark(tones[row][column + 1]);
        if (here !== beside && here === isLeft) {
          run += 1;
          continue;
        }
        texels += run;
        squares += run * run;
        run = 0;
      }
    }
  return squares / texels;
}

/** The share of the pattern's edges that step by a single tone. */
function smallSteps(tones: number[][]): number {
  let edges = 0;
  let small = 0;
  for (let row = 0; row + 1 < TALL; row += 1)
    for (let column = 0; column + 1 < WIDE; column += 1) {
      const here = tones[row][column];
      for (const there of [tones[row][column + 1], tones[row + 1][column]]) {
        if (there === here) continue;
        edges += 1;
        small += Number(Math.abs(there - here) === 1);
      }
    }
  return small / edges;
}

/** Each tone's brightness, lift and opacity, with this much air in the water. */
const looks = (air: number) =>
  FALLS_ART.alpha.map((_, tone) => compiled.look({ tone, air }));

const isThick = (tone: number) => tone >= 2;
const isBright = (tone: number) => tone >= 3;
const isPale = (tone: number) => tone >= 4;
/** Water under the lip, part way to churned, and churned. */
const AIR = [0.65, 0.85, 1];
/** The most a world that asks for more foam gets. */
const [FOAMIEST] = compiled.air({ below: 12, foam: 2 });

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
        air: roll() * 1.2,
      };
      const { across, height, toEdge, fallen, air } = inputs;
      expect(compiled.tone(inputs), JSON.stringify(inputs)).toEqual([
        fallTone(across, height, toEdge, fallen, air),
      ]);
    }
  });

  it("draws one flat tone per texel, and all five of them", () => {
    const seen = new Set<number>();
    const roll = dice(11);
    for (let k = 0; k < 600; k += 1) {
      const across = (Math.floor(roll() * 900) + 0.03) / T;
      const height = (Math.floor(roll() * 900) + 0.03) / T;
      const tone = fallTone(across, height, 0, 0, 1);
      seen.add(tone);
      expect(fallTone(across + 0.94 / T, height + 0.94 / T, 0, 0, 1)).toBe(
        tone,
      );
    }
    expect([...seen].sort()).toEqual([0, 1, 2, 3, 4]);
  });

  it.each(AIR)("has no sticks in it at %f air", (air) => {
    const tones = wall(air);
    expect(stickShare(tones, isThick)).toBeLessThan(0.05);
    expect(stickShare(tones, isBright)).toBeLessThan(0.05);
    if (air >= 0.85) expect(stickShare(tones, isPale)).toBeLessThan(0.1);
  });

  it.each(AIR)("has no panes in it at %f air: its sides wander", (air) => {
    const tones = wall(air);
    for (const isMark of [isThick, isBright, isPale])
      expect(straightSide(tones, isMark)).toBeLessThan(12);
  });

  it.each(AIR)("has no islands in it at %f air: an edge is one step", (air) => {
    expect(smallSteps(wall(air))).toBeGreaterThan(0.9);
  });

  it.each([0, ...AIR, FOAMIEST])(
    "is water at %f air: see-through, no white, no jump between tones",
    (air) => {
      const tones = looks(air);
      // The film is the body of the level water it comes from, not lit.
      expect(tones[0].slice(0, 2)).toEqual([1, 0]);
      expect(FALLS_ART.tint).toBeGreaterThan(0.4);
      tones.forEach(([bright, lift, alpha], tone) => {
        expect(alpha).toBeLessThan(0.85);
        expect(lift).toBeLessThan(0.4);
        if (tone === 0) return;
        const before = tones[tone - 1];
        expect(alpha - before[2]).toBeGreaterThan(0);
        expect(alpha - before[2]).toBeLessThan(0.13);
        expect(lift - before[1]).toBeLessThan(0.2);
        expect(bright - before[0]).toBeLessThan(0.15);
      });
    },
  );

  it("is level water at the lip and thickens as it churns", () => {
    const solid = (air: number) => looks(air).map(([, , alpha]) => alpha);
    solid(0).forEach((alpha, tone) =>
      expect(alpha).toBeCloseTo(FALLS_ART.alpha[tone]),
    );
    const [lip, part, churned] = [0, 0.5, 1].map(solid);
    lip.forEach((alpha, tone) => {
      expect(part[tone]).toBeGreaterThan(alpha);
      expect(churned[tone]).toBeGreaterThan(part[tone]);
    });
    // Its thinnest film keeps back more than half of what lies behind it, and
    // a world that asks for more foam makes it no thicker.
    expect(churned[0]).toBeGreaterThan(0.5);
    expect(solid(FOAMIEST)).toEqual(churned);
  });

  it("tips over an edge glassy, and gathers into ribbons as it falls", () => {
    const brightAt = (below: number) =>
      shareOf(wall(compiled.air({ below, foam: 1 })[0]), isBright);
    const { gather } = FALLS_ART;
    const [lip, part, foot, far] = [0, gather / 2, gather, 12].map(brightAt);
    expect(lip).toBe(0);
    expect(part).toBeGreaterThan(0.02);
    expect(part).toBeLessThan(0.15);
    expect(foot).toBeGreaterThan(0.25);
    expect(far).toBe(foot);
    // The world's own scale: none at all, and more without ever closing.
    expect(compiled.air({ below: 12, foam: 0 })).toEqual([0]);
    expect(shareOf(wall(FOAMIEST), isBright)).toBeLessThan(0.6);
  });

  it("shows the rock through its thin patches all the way down", () => {
    for (const air of [0, ...AIR]) {
      const isClear = looks(air).map(([, , alpha]) => alpha < 0.63);
      expect(shareOf(wall(air), (tone) => isClear[tone])).toBeGreaterThan(0.2);
    }
  });

  it("falls: a block of water later, the ribbons stand a block lower", () => {
    const now = wall(1);
    const later = wall(1, 1);
    const agreement = (down: number) => {
      let same = 0;
      let n = 0;
      for (let row = 0; row + T <= TALL - 1; row += 1)
        for (let column = 0; column < WIDE; column += 1) {
          same += Number(
            isThick(later[row][column]) === isThick(now[row + down][column]),
          );
          n += 1;
        }
      return same / n;
    };
    // Row 0 is the lowest: what is at a row now came from `T` rows above it.
    expect(agreement(T)).toBeGreaterThan(0.9);
    expect(agreement(0)).toBeLessThan(agreement(T) - 0.1);
  });

  it("comes down in layers of its own paces, never as one printed roll", () => {
    const paces = FALLS_ART.ribbons.map(({ pace }) => pace);
    expect(new Set(paces).size).toBe(paces.length);
    const now = wall(1);
    const later = wall(1, 6);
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
    const filmAt = (toEdge: number) => {
      let film = 0;
      for (let column = 0; column < WIDE; column += 1)
        for (let row = 0; row < 64; row += 1)
          film += Number(
            fallTone((column + 0.5) / T, (row + 0.5) / T, toEdge, 0, 0) === 0,
          );
      return film / (WIDE * 64);
    };
    expect(filmAt(1)).toBe(1);
    expect(filmAt(0.6)).toBeGreaterThan(filmAt(0.4));
    expect(filmAt(0)).toBeLessThan(0.5);
  });

  it("fades to the mean of its own tones where a texel is under a pixel", () => {
    for (const air of [0, 0.5, ...AIR]) {
      const tones = wall(air).flat();
      const drawn = looks(air);
      const mean = (value: (look: V) => number) =>
        tones.reduce((sum, tone) => sum + value(drawn[tone]), 0) / tones.length;
      const solid = mean(([, , alpha]) => alpha);
      // What shows of a tone's colour is as strong as the tone is solid.
      const shown = [0, 1].map(
        (k) => mean((look) => look[2] * look[k]) / solid,
      );
      compiled
        .mean({ air })
        .forEach((far, k) =>
          expect(Math.abs(far - [...shown, solid][k])).toBeLessThan(0.015),
        );
    }
  });
});

describe("the froth where a fall lands", () => {
  const { froth } = FALLS_ART;
  const SIDE = 160;
  /** The pool's texels all `out` texels from a sheet, at a moment. */
  const pool = (out: number, seconds = 0): number[] =>
    Array.from({ length: SIDE * SIDE }, (_, k) =>
      fallFroth(
        ((k % SIDE) + 0.5) / T,
        (Math.floor(k / SIDE) + 0.5) / T,
        (out + 0.5) / T,
        seconds,
      ),
    );
  const cover = (texels: number[], isPicked = (foam: number) => foam > 0) =>
    texels.filter(isPicked).length / texels.length;
  const isLight = (foam: number) => foam > froth.alpha[0];
  const isWhite = (foam: number) => foam === froth.alpha[2];

  it("is drawn by the GPU as the CPU twin says, near the origin and far from it", () => {
    const roll = dice(19);
    const seen = new Set<string>();
    for (let k = 0; k < 600; k += 1) {
      const far = k % 2 === 0 ? 40 : 30000;
      const inputs = {
        x: (roll() - 0.5) * far,
        z: (roll() - 0.5) * far,
        away: roll() * 0.8,
        seconds: roll() * 4000,
      };
      const [foam, hue] = compiled.froth(inputs);
      const { x, z, away, seconds } = inputs;
      expect(foam, JSON.stringify(inputs)).toBeCloseTo(
        fallFroth(x, z, away, seconds),
        6,
      );
      if (foam > 0) seen.add(`${foam.toFixed(3)} ${hue.toFixed(3)}`);
    }
    // Three flat tones, each with its own share of the water's hue.
    expect([...seen].sort()).toEqual(
      froth.alpha.map((a, k) => `${a.toFixed(3)} ${froth.hue[k].toFixed(3)}`),
    );
  });

  it("runs the sheet's blue out over the pool, with no white bar along the landing", () => {
    // White closed up against the sheet ruled a bar as wide as the fall.
    const against = pool(0);
    expect(cover(against)).toBeGreaterThan(0.6);
    expect(cover(against, isLight)).toBeLessThan(0.15);
    let longest = 0;
    let run = 0;
    against.forEach((foam, k) => {
      run = isLight(foam) && k % SIDE > 0 ? run + 1 : Number(isLight(foam));
      longest = Math.max(longest, run);
    });
    expect(longest).toBeLessThan(T);
    // Its white stands off the sheet, a few texels out.
    const white = [0, 5].map((out) => cover(pool(out), isWhite));
    expect(white[1]).toBeGreaterThan(white[0] * 2);
  });

  it("is thickest beside the sheet, breaks up further off and is gone past its reach", () => {
    const covers = [0, 3, 6, 9].map((out) => cover(pool(out)));
    for (let k = 1; k < covers.length; k += 1)
      expect(covers[k]).toBeLessThan(covers[k - 1] - 0.1);
    expect(covers[3]).toBeLessThan(0.2);
    expect(cover(pool(froth.reach))).toBe(0);
  });

  it("is clumps that brighten in small steps from a blue rim, never a slab of white", () => {
    const { alpha, hue } = froth;
    for (let out = 0; out < froth.reach; out += 1)
      expect(cover(pool(out), isWhite)).toBeLessThan(0.15);
    for (let tone = 1; tone < alpha.length; tone += 1) {
      expect(alpha[tone] - alpha[tone - 1]).toBeGreaterThan(0.1);
      expect(alpha[tone] - alpha[tone - 1]).toBeLessThan(0.3);
      expect(hue[tone]).toBeLessThan(hue[tone - 1]);
    }
    // The rim is all the water's hue, and the pool shows through the core.
    expect(hue[0]).toBe(1);
    expect(Math.max(...alpha)).toBeLessThan(0.85);
  });

  it("is whole texels", () => {
    const roll = dice(23);
    for (let k = 0; k < 400; k += 1) {
      const texel = [roll, roll, roll].map((r) => Math.floor(r() * 9));
      const [low, high] = [0.03, 0.97].map((at) =>
        fallFroth(...(texel.map((t) => (t + at) / T) as V3), 0),
      );
      expect(high).toBe(low);
    }
  });

  it("lends its tones to the web that rings churn up over the pool", () => {
    // Drawn smooth, the web ran through the froth like cracks in glass.
    const steps = new Set<string>();
    let last = 0;
    for (let k = 0; k <= 200; k += 1) {
      const [foam, hue] = compiled.web({ dense: k / 200 });
      expect(foam).toBeGreaterThanOrEqual(last);
      last = foam;
      if (foam > 0) steps.add(`${foam.toFixed(3)} ${hue.toFixed(3)}`);
    }
    // The densest is all of the world's own foam strength.
    expect([...steps]).toEqual(
      froth.alpha.map(
        (a, k) =>
          `${(a / froth.alpha[2]).toFixed(3)} ${froth.hue[k].toFixed(3)}`,
      ),
    );
    // Thin foam breaks off instead of misting over the pool.
    expect(compiled.web({ dense: froth.web[0] / 2 })[0]).toBe(0);
  });

  it("churns where it stands", () => {
    // A quarter of a second changes some of it. Whichever way it is slid by
    // hand, no slide accounts for the change: it is not a roll going by.
    const [now, later] = [pool(3), pool(3, 0.25)];
    const alike = (dx: number, dz: number) => {
      let same = 0;
      for (let z = 8; z < SIDE - 8; z += 1)
        for (let x = 8; x < SIDE - 8; x += 1)
          if (now[(z + dz) * SIDE + x + dx] > 0 === later[z * SIDE + x] > 0)
            same += 1;
      return same / (SIDE - 16) ** 2;
    };
    expect(alike(0, 0)).toBeGreaterThan(0.6);
    for (let dz = -4; dz <= 4; dz += 1)
      for (let dx = -4; dx <= 4; dx += 1)
        expect(alike(dx, dz)).toBeLessThan(0.95);
  });
});

describe("how far the pool lies from the falling sheet", () => {
  const LEAN = 0.124;
  // The water at the end of a front flows off to both sides.
  const D = Math.SQRT1_2;
  /** A point of a raised surface: its place, lean, flow and how far down it is. */
  const foot = (at: number[], lean: number[], flow: number[], fallen = 0) => {
    const [away, isFoot] = compiled.foot({
      x: at[0],
      z: at[1],
      leanX: lean[0],
      leanZ: lean[1],
      flowX: flow[0],
      flowZ: flow[1],
      fallen,
    });
    return isFoot === 0 ? null : away;
  };

  it.each([
    { side: "-x", lean: [LEAN, 0], flow: [1, 0], away: 0.25 },
    { side: "+x", lean: [-LEAN, 0], flow: [-1, 0], away: 0.75 },
    { side: "-z", lean: [0, LEAN], flow: [D, D], away: 0.7 },
    { side: "+z", lean: [0, -LEAN], flow: [-D, -D], away: 0.3 },
  ])("counts from its $side side", ({ lean, flow, away }) => {
    expect(foot([4.25, -7.3], lean, flow)).toBeCloseTo(away, 9);
  });

  it("goes round the outside of a corner and into the inside of one", () => {
    // Past a column's corner the surface has come down as far as the further
    // of the two sides; between two columns, only as far as the nearer.
    const at = [5.6, 9.2];
    const lean = [LEAN * 0.7, LEAN * 0.3];
    expect(foot(at, lean, [0.8, 0.5], 0.6)).toBeCloseTo(0.6, 9);
    expect(foot(at, lean, [0.5, 0.5], 0.2)).toBeCloseTo(0.2, 9);
  });

  it("is nowhere where the surface only rises to meet rock", () => {
    // The pool runs in under the cliff beside a fall: a block off, the surface
    // leans off the rock (+z) while the water runs along it (+x).
    for (const flow of [
      [1, 0],
      [D, -D],
      [0, 0],
    ])
      expect(foot([5.5, 9.1], [0, LEAN], flow, 0.1)).toBeNull();
  });

  it("still counts from the sheet in the block beside it", () => {
    // Between the sheet (-x) and the rock (-z): both raise the surface, and
    // the water runs off the sheet and back in under the rock.
    const at = [5.5, 9.1];
    const lean = [LEAN * 0.3, LEAN * 0.7];
    expect(foot(at, lean, [0.8, -0.3], 0.1)).toBeCloseTo(0.5, 9);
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
