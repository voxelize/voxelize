import { positionWorld, uniform } from "three/tsl";
import { Vector3, Vector4, WGSLNodeBuilder } from "three/webgpu";
import { describe, expect, it } from "vitest";

import {
  CLASSIC_ABYSS_TINT,
  underwaterAbyssTint,
  WATER_OPTICS,
} from "../water-optics";
import {
  bakeWaterWaves,
  causticFocus,
  causticFocusNode,
  refractedTiltPerSlope,
  rippleRing,
  WATER_RIPPLE,
  WaterRipples,
  WaterWaveField,
  WATER_CAUSTICS,
} from "../water-waves";

import type { FloatNode, Vec3Node, Vec4Node } from "./types";
import {
  waterlineSplitNode,
  waterlineViewNode,
  waterRefractionOffset,
  waterRefractionOffsetNode,
} from "./water-view";

// Water 2.0: the shared water model's math, on the CPU and in the WGSL the
// shaders compile (read by the same small evaluator as `water-spill.test.ts`).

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
const dotOf = (a: V, b: V) => a.reduce((sum, x, k) => sum + x * b[k], 0);
const CALLS: Record<string, (...args: V[]) => V> = {
  smoothstep: (e0, e1, x) =>
    x.map((v, k) => {
      const lo = e0[e0.length === 1 ? 0 : k];
      const hi = e1[e1.length === 1 ? 0 : k];
      const t = clamp01((v - lo) / (hi - lo));
      return t * t * (3 - 2 * t);
    }),
  max: (a, b) => zip(a, b, Math.max),
  min: (a, b) => zip(a, b, Math.min),
  abs: (a) => a.map(Math.abs),
  dot: (a, b) => [dotOf(a, b)],
  refract: (i, n, [eta]) => {
    const d = dotOf(n, i);
    const k = 1 - eta * eta * (1 - d * d);
    if (k < 0) return i.map(() => 0);
    const s = eta * d + Math.sqrt(k);
    return i.map((x, j) => eta * x - s * n[j]);
  },
  "vec3<f32>": vec(3),
};
const OPS: Record<string, (x: number, y: number) => number> = {
  "+": (x, y) => x + y,
  "-": (x, y) => x - y,
  "*": (x, y) => x * y,
  "/": (x, y) => x / y,
};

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
function generated(node: unknown): (inputs: Record<string, number | V>) => V {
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
      Object.entries(inputs).map(([name, value]) => [
        name,
        Array.isArray(value) ? value : [value],
      ]),
    );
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

const unit = (x: number, y: number, z: number): [number, number, number] => {
  const length = Math.hypot(x, y, z);
  return [x / length, y / length, z / length];
};

describe("the shared wave field", () => {
  const field = new WaterWaveField(bakeWaterWaves());

  it("bakes the same tile every time, with slopes that average flat", () => {
    const a = bakeWaterWaves();
    const b = bakeWaterWaves();
    expect(Buffer.from(a.data).equals(Buffer.from(b.data))).toBe(true);
    let sx = 0;
    let sy = 0;
    for (let i = 0; i < a.size * a.size; i++) {
      sx += a.data[i * 4] / 255 - 0.5;
      sy += a.data[i * 4 + 1] / 255 - 0.5;
    }
    // A tile's slope integrates to zero: far water mips toward a flat mirror.
    expect(Math.abs(sx / (a.size * a.size))).toBeLessThan(0.01);
    expect(Math.abs(sy / (a.size * a.size))).toBeLessThan(0.01);
  });

  it("is one surface: the slope every view reads is the gradient of the height the vertices ride", () => {
    // The vertex swell (`waveHeightNode`, here `heightAt`) and the normal's
    // slope (`slopeAt`, the same decode as `waveSlopeNode`'s) come from one
    // tile, turned and stretched alike: a central difference of the height
    // is the slope, up to the tile's 8-bit steps.
    let worst = 0;
    let scale = 0;
    for (let i = 0; i < 200; i++) {
      const x = (i * 7.31) % 97;
      const z = (i * 3.17) % 89;
      const t = 1000 + i * 137;
      const e = 0.05;
      const dx =
        (field.heightAt(x + e, z, t, 1, 1) - field.heightAt(x - e, z, t, 1, 1)) /
        (2 * e);
      const dz =
        (field.heightAt(x, z + e, t, 1, 1) - field.heightAt(x, z - e, t, 1, 1)) /
        (2 * e);
      const [sx, sz] = field.slopeAt(x, z, t, 1, 1);
      worst = Math.max(worst, Math.abs(dx - sx), Math.abs(dz - sz));
      scale = Math.max(scale, Math.abs(sx), Math.abs(sz));
    }
    expect(scale).toBeGreaterThan(0.005);
    expect(worst).toBeLessThan(scale * 0.35);
  });

  it("scales with the amplitude setting and drifts smoothly", () => {
    const h1 = field.heightAt(12.3, -4.5, 90_000, 1, 1);
    const h2 = field.heightAt(12.3, -4.5, 90_000, 2, 1);
    expect(h2).toBeCloseTo(h1 * 2, 6);
    expect(Math.abs(field.heightAt(12.3, -4.5, 90_000, 0, 1))).toBe(0);
    let last = field.heightAt(3, 3, 50_000, 1, 1);
    for (let t = 50_016; t < 52_000; t += 16) {
      const next = field.heightAt(3, 3, t, 1, 1);
      expect(Math.abs(next - last)).toBeLessThan(0.002);
      last = next;
    }
  });
});

describe("interactive ripples", () => {
  it("are rings whose slope and curvature are those of their height", () => {
    const age = 0.8;
    const e = 1e-3;
    for (const [dx, dz] of [
      [0.9, 0.3],
      [-0.6, 1.1],
      [1.3, -0.2],
    ]) {
      const ring = rippleRing(dx, dz, age, 0.06);
      const h = (x: number, z: number) => rippleRing(x, z, age, 0.06).height;
      const gx = (h(dx + e, dz) - h(dx - e, dz)) / (2 * e);
      const gz = (h(dx, dz + e) - h(dx, dz - e)) / (2 * e);
      expect(ring.slopeX).toBeCloseTo(gx, 2);
      expect(ring.slopeZ).toBeCloseTo(gz, 2);
      const lap =
        (h(dx + e, dz) + h(dx - e, dz) + h(dx, dz + e) + h(dx, dz - e) - 4 * h(dx, dz)) /
        (e * e);
      // The ring's Laplacian drops only the envelope's curvature.
      expect(Math.abs(ring.laplacian - lap)).toBeLessThan(
        Math.abs(lap) * 0.35 + 0.05,
      );
    }
  });

  it("write the very nodes the shaders read, adopted from the chunk uniforms", () => {
    const nodes = WaterRipples.createNodes(4);
    const ripples = new WaterRipples(16, {
      sourcesNode: nodes.waterRippleSources,
      countNode: nodes.waterRippleCount,
    });
    expect(ripples.capacity).toBe(4);
    ripples.add({ x: 3, z: -2, strength: 0.05 }, 1000);
    const array = (nodes.waterRippleSources as unknown as { array: { x: number }[] })
      .array;
    expect(array[0].x).toBe(3);
    expect(nodes.waterRippleCount.value).toBe(1);
    expect(ripples.heightAt(3.45, -2, 1000 + 300)).not.toBe(0);
    for (let i = 0; i < 6; i++) ripples.add({ x: i, z: 0, strength: 0.01 }, 2000);
    expect(nodes.waterRippleCount.value).toBe(4);
  });

  it("run over the water they were given, not over a pool above or below it", () => {
    const ripples = new WaterRipples(4);
    const lift = (surfaceY?: number) => ripples.heightAt(0.45, 0, 300, surfaceY);
    ripples.add({ x: 0, y: 4, z: 0, strength: 0.05 }, 0);
    const own = lift(3.875);
    expect(own).not.toBe(0);
    // The pool at the top of a fall, and one under its own bed.
    expect(lift(21)).toBe(0);
    expect(lift(1)).toBe(0);
    // Anyone who does not say which water they mean gets every ring.
    expect(lift()).toBe(own);
    // A ring with no height runs over every surface in the column.
    ripples.clear();
    ripples.add({ x: 0, z: 0, strength: 0.05 }, 0);
    expect(lift(3.875)).toBe(own);
    expect(lift(21)).toBe(own);
  });

  it("run outward, fade, and end", () => {
    const front = (age: number) => {
      let best = 0;
      let at = 0;
      for (let r = 0; r < 8; r += 0.01) {
        const env = rippleRing(r, 0, age, 0.06).envelope;
        if (env > best) {
          best = env;
          at = r;
        }
      }
      return { at, best };
    };
    const early = front(0.5);
    const late = front(2);
    expect(late.at).toBeGreaterThan(early.at + 1.5);
    expect(late.best).toBeLessThan(early.best);
    expect(rippleRing(1, 0, WATER_RIPPLE.lifetime + 0.1, 0.06).height).toBe(0);
    expect(rippleRing(1, 0, -0.1, 0.06).height).toBe(0);
  });
});

describe("caustics: the light the waves focus", () => {
  const tilt = refractedTiltPerSlope(WATER_OPTICS.refractiveIndex);
  const focusOf = generated(causticFocusNode);

  it("is the plain light under a flat surface or at the surface itself", () => {
    expect(causticFocus(0, 4, tilt, 0.1)).toBe(1);
    expect(causticFocus(-3, 0, tilt, 0.1)).toBe(1);
  });

  it("gathers under a crest (a converging lens) up to its focus and spreads under a trough", () => {
    // A crest curves down (negative Laplacian): the light under it gathers,
    // brightest at the focal depth 1 / (k * |lap|), bounded by the sun's disc.
    const lap = -2;
    const focal = 1 / (tilt * -lap);
    expect(causticFocus(lap, focal * 0.5, tilt, 0.1)).toBeCloseTo(2, 6);
    expect(causticFocus(lap, focal, tilt, 0.1)).toBeCloseTo(10, 6);
    expect(causticFocus(2, focal, tilt, 0.1)).toBeCloseTo(0.5, 6);
  });

  it("moves light, never makes it: the focus is the inverse of the area a ray tube is spread over", () => {
    for (const lap of [-3, -1, -0.2, 0.4, 2.5]) {
      for (const depth of [0.5, 1, 1.5]) {
        const area = Math.abs(1 + depth * tilt * lap);
        if (area < 0.05) continue;
        expect(causticFocus(lap, depth, tilt, 0.01) * area).toBeCloseTo(1, 9);
      }
    }
  });

  it("lies on the bed as the classic web did: soft cells, the web's slow fade with depth, never a harsher net", () => {
    const C = WATER_CAUSTICS;
    // The same fade with depth as the classic web (Ian, 9 Dec: "i like the
    // previous Seabed and caustics"): readable on a bed six blocks down,
    // where the first field caustics had faded to under half.
    expect(C.depthFalloff).toBe(WATER_OPTICS.bedCausticDepthFalloff);
    expect(Math.exp(-6 * C.depthFalloff)).toBeGreaterThan(0.6);
    expect(C.cutoffBlocks * C.depthFalloff).toBeGreaterThan(2);
    // The lens is read soft, so light gathers in cells, not hairlines.
    expect(C.lensLevels).toBeGreaterThanOrEqual(2);
    // Never brighter than the web at its brightest (1 + its 2.4 gain), nor
    // darker in its cells than a gentle shade.
    expect(C.ceiling).toBeLessThanOrEqual(1 + WATER_OPTICS.bedCausticStrength);
    expect(C.floor).toBeGreaterThanOrEqual(0.8);
  });

  it("is the same in the shader as on the CPU", () => {
    for (const [lap, depth, blur] of [
      [-2, 1.2, 0.12],
      [3, 4, 0.2],
      [0, 3, 0.1],
      [-6, 0.66, 0.15],
    ]) {
      expect(
        focusOf({ laplacian: lap, depth, tilt, blur })[0],
      ).toBeCloseTo(causticFocus(lap, depth, tilt, blur), 5);
    }
  });
});

describe("refraction: only what lies behind the surface moves", () => {
  const offsetOf = generated(waterRefractionOffsetNode);
  const eta = 1 / WATER_OPTICS.refractiveIndex;
  const down = unit(0.3, -1, 0.2);
  const up: [number, number, number] = [0, 1, 0];
  const rippled = unit(-0.12, 1, 0.05);

  it("shifts nothing where the water meets what it lies on (the rock shimmer)", () => {
    // Root cause of the rock "shimmer" (Dec 2026): the refracted read was a
    // fixed share of the screen per unit of slope, whatever lay behind the
    // surface, so stone under a film of water tore into a moving mosaic.
    // At the contact the bent and the straight rays meet the same point.
    const contact = waterRefractionOffset(down, up, rippled, eta, 0);
    for (const v of contact) expect(Math.abs(v)).toBeLessThan(1e-9);
  });

  it("shifts nothing through a flat surface (no apparent-depth tearing)", () => {
    const flat = waterRefractionOffset(down, up, up, eta, 5);
    for (const v of flat) expect(Math.abs(v)).toBeLessThan(1e-9);
  });

  it("grows with the water behind the surface, as a ray bent by the slope would", () => {
    const shallow = waterRefractionOffset(down, up, rippled, eta, 0.25);
    const deep = waterRefractionOffset(down, up, rippled, eta, 4);
    const size = (v: [number, number, number]) => Math.hypot(...v);
    expect(size(deep) / size(shallow)).toBeCloseTo(16, 3);
    // About (1 - 1/n) of the slope per block of depth, straight down.
    const straight = waterRefractionOffset([0, -1, 0], up, rippled, eta, 1);
    const slope = Math.hypot(rippled[0], rippled[2]) / rippled[1];
    expect(Math.hypot(straight[0], straight[2])).toBeCloseTo(
      refractedTiltPerSlope(WATER_OPTICS.refractiveIndex) * slope,
      1,
    );
  });

  it("is the same in the shader as on the CPU", () => {
    for (const depth of [0, 0.4, 3]) {
      const gpu = offsetOf({
        incident: down,
        flatNormal: up,
        rippledNormal: rippled,
        eta,
        depthBehind: depth,
      });
      const cpu = waterRefractionOffset(down, up, rippled, eta, depth);
      gpu.forEach((v, k) => expect(v).toBeCloseTo(cpu[k], 5));
    }
  });
});

describe("the waterline", () => {
  const splitOf = generated(waterlineSplitNode);

  it("splits the view on a pixel-wide edge where each pixel's lens point meets the surface", () => {
    const pixel = 0.3 * 0.0016;
    expect(splitOf({ below: 0.05, pixel })[0]).toBe(1);
    expect(splitOf({ below: -0.05, pixel })[0]).toBe(0);
    expect(splitOf({ below: 0, pixel })[0]).toBeCloseTo(0.5, 6);
    // Two pixels either side is all one side or the other: no band, no pop.
    expect(splitOf({ below: pixel * 2, pixel })[0]).toBe(1);
    expect(splitOf({ below: -pixel * 2, pixel })[0]).toBe(0);
  });

  it("builds where no shader function is running (a material that fogs as it is made, like the clouds)", () => {
    // The fog every material takes reads the split; the clouds build theirs
    // at construction, outside any shader function, where a bare branch has
    // no stack to join (the page threw "reading 'If'" on every load).
    const view = () =>
      waterlineViewNode(
        {
          cameraSubmersion: uniform(0) as unknown as FloatNode,
          cameraWaterline: uniform(
            new Vector4(86.875, 0, 0, 0.3),
          ) as unknown as Vec4Node,
          waterlineState: uniform(new Vector3(1, 0.6, 0.5)) as unknown as Vec3Node,
          waterPixelAngle: uniform(0.0016) as unknown as FloatNode,
        },
        positionWorld as unknown as Vec3Node,
      );
    expect(view).not.toThrow();
    const { submersion, meniscus, isLive } = view();
    expect(submersion).toBeTruthy();
    expect(meniscus).toBeTruthy();
    expect(isLive).toBeTruthy();
  });
});

describe("one colour of deep water, from above and from below", () => {
  it("is the abyss a diver looks down into, seen through the surface", () => {
    const abyss = underwaterAbyssTint();
    const W = WATER_OPTICS;
    const n = W.refractiveIndex;
    // What leaves the water through a calm surface: (1 - F) / n^2 of it.
    const leave = (1 - 0.02) / (n * n);
    const depth = 16 * W.aboveSurfaceScatterDepthScale;
    // The deep sea's colour from above (the surface shading's deep scatter
    // over a full column) is the abyss's, through the surface.
    expect(abyss.red * leave).toBeCloseTo(
      W.deepSurfaceScatterScale.red * Math.exp(-W.downwellingExtinction.red * depth),
      6,
    );
    expect(abyss.blue * leave).toBeCloseTo(
      W.deepSurfaceScatterScale.blue * Math.exp(-W.downwellingExtinction.blue * depth),
      6,
    );
    // And it is bluer than the water around the eye (red is taken first),
    // where the classic fog looked down into a grey dimming of it.
    expect(abyss.blue).toBeGreaterThan(abyss.green);
    expect(abyss.green).toBeGreaterThan(abyss.red);
    expect(CLASSIC_ABYSS_TINT).toBeCloseTo(1 - W.underwaterInScatterTilt, 9);
  });
});
