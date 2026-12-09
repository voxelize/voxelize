import { dot, float, floor, Fn, fract, mod, step, vec2, vec3 } from "three/tsl";

import type { FloatNode, Vec2Node } from "./types";

/**
 * Falling water drawn the way the block art draws running water (the
 * texel-stepped water, `renderEffects.smoothWater` off): every 1/16-block
 * column of a falling sheet is a run of dashes, each dash one flat tone, the
 * whole pattern scrolling down the fall a texel at a time. Air turns dashes
 * white from the top of the tone range down, so a fall is blue water in
 * streaks at its lip and white water at its foot. No blur and no ramp: four
 * flat tones, like the textures beside it.
 */
export const FALLS_ART = Object.freeze({
  /** Texels per block, the block art's own grid. */
  texels: 16,
  /** A column's dashes are `dashMin .. dashMin + dashSpread - 1` texels long. */
  dashMin: 4,
  dashSpread: 8,
  /**
   * How much a column's own lean (lighter or darker all the way down) weighs
   * against each dash's: a fall reads as streams of water side by side, not
   * as static.
   */
  columnBias: 0.5,
  /** Dashes below this hash are the deep tone (none: a dark dash read as a solid slab). */
  deepBelow: 0,
  /**
   * How much of the tone range air can whiten (a fully aerated foot). The
   * sheet takes the air squared, so a lip stays clear blue water and white
   * dashes gather sparsely toward the foot.
   */
  foamShare: 0.15,
  /** The light tone sits just under the white: a band of this width. */
  lightBand: 0.15,
  /** The tones, as shares of the body colour / of the way to white. */
  deepShade: 0.8,
  bodyShade: 1,
  lightMix: 0.35,
  /** The white tone's share of the way to white: churned water, still water. */
  whiteMix: 0.8,
  /**
   * Opacity of each tone, deep to white: falling water is a see-through
   * sheet, the rock behind it plain through the body (at 0.5 its cobbles
   * read as the sheet's own grey), its light and white dashes a little
   * more solid.
   */
  alpha: Object.freeze([0.4, 0.4, 0.7, 0.85] as const),
  /**
   * The share of its Fresnel mirror the stepped sheet keeps: churned water
   * scatters, and a smooth sky gradient laid over the dashes washed them
   * out to a pale slab.
   */
  mirror: 0.15,
  /**
   * Texels a pixel must cover before the dashes draw (`detail`): below,
   * the sheet takes its mean tone, so a fall far off does not flicker as
   * dashes smaller than a pixel scroll through it.
   */
  detailFrom: 0.6,
  detailTo: 1.3,
});

const A = FALLS_ART;

/**
 * A hash of a 2D lattice point to 0..1 without a sine (Hoskins' hash12),
 * the lattice wrapped to 4096 so the float stays exact far from the origin.
 */
export const hash21Node = /*@__PURE__*/ Fn(
  ([p]: [Vec2Node]) => {
    const q = mod(p, 4096);
    const p3 = fract(vec3(q.x, q.y, q.x).mul(0.1031));
    const p4 = p3.add(dot(p3, p3.yzx.add(33.33)));
    return fract(p4.x.add(p4.y).mul(p4.z));
  },
  { p: "vec2", return: "float" },
);

const fract1 = (v: number) => v - Math.floor(v);
const mod1 = (v: number, m: number) => v - m * Math.floor(v / m);

/** {@link hash21Node} on the CPU, for tests and tools. */
export function hash21(x: number, y: number): number {
  const qx = mod1(x, 4096);
  const qy = mod1(y, 4096);
  let a = fract1(qx * 0.1031);
  let b = fract1(qy * 0.1031);
  let c = fract1(qx * 0.1031);
  const d = a * (b + 33.33) + b * (c + 33.33) + c * (a + 33.33);
  a += d;
  b += d;
  c += d;
  return fract1((a + b) * c);
}

/**
 * The sheet's tone at a point (0 deep, 1 body, 2 light, 3 white): `across`
 * the fall and `along` it in blocks (along already scrolled by the fall's
 * speed), `aeration` 0..1.
 */
export const fallToneNode = /*@__PURE__*/ Fn(
  ([across, along, aeration]: [FloatNode, FloatNode, FloatNode]) => {
    const column = floor(across.mul(A.texels));
    const columnHash = hash21Node(vec2(column, 7));
    const dash = floor(columnHash.mul(A.dashSpread)).add(A.dashMin);
    const row = floor(along.mul(A.texels)).add(floor(columnHash.mul(61)));
    const h = hash21Node(vec2(column, floor(row.div(dash))))
      .mul(1 - A.columnBias)
      .add(hash21Node(vec2(column, 13)).mul(A.columnBias));
    const whiteFrom = float(1).sub(aeration.mul(aeration).mul(A.foamShare));
    return step(A.deepBelow, h)
      .add(step(whiteFrom.sub(A.lightBand), h))
      .add(step(whiteFrom, h));
  },
  { across: "float", along: "float", aeration: "float", return: "float" },
);

/** {@link fallToneNode} on the CPU. */
export function fallTone(across: number, along: number, aeration: number): number {
  const column = Math.floor(across * A.texels);
  const columnHash = hash21(column, 7);
  const dash = Math.floor(columnHash * A.dashSpread) + A.dashMin;
  const row = Math.floor(along * A.texels) + Math.floor(columnHash * 61);
  const h =
    hash21(column, Math.floor(row / dash)) * (1 - A.columnBias) +
    hash21(column, 13) * A.columnBias;
  const whiteFrom = 1 - aeration * aeration * A.foamShare;
  return (
    (h >= A.deepBelow ? 1 : 0) +
    (h >= whiteFrom - A.lightBand ? 1 : 0) +
    (h >= whiteFrom ? 1 : 0)
  );
}
