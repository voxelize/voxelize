import {
  abs,
  dot,
  float,
  floor,
  Fn,
  fract,
  max,
  mix,
  mod,
  select,
  smoothstep,
  step,
  vec2,
  vec3,
} from "three/tsl";

import type { FloatNode, Vec2Node } from "./types";

/**
 * Falling water on the texel-stepped look (`renderEffects.smoothWater` off),
 * drawn like the block art beside it: five flat tones on the blocks' own
 * 1/16-block grid, sliding down the fall a whole texel at a time.
 *
 * Three layers of one value noise, each several texels wide and many times as
 * long, and each falling at a pace of its own, so the pattern never comes
 * down as one printed roll:
 *  - the sheet, how thick the water is: its thin patches show the rock behind;
 *  - the strands, brighter ropes of water running down it, pale at the core;
 *  - the tears, small and quick, which fray the strands' sides and ends.
 *
 * No bright mark here is narrower than a quarter of a block and none is white:
 * marks a texel or two wide on a flat sheet read as sticks pasted over the
 * water, however few there are. White is the foam's, where the water lands.
 */
export const FALLS_ART = Object.freeze({
  /** Texels per block, the block art's own grid. */
  texels: 16,
  /**
   * Each layer's patches: about this many texels across and down, falling at
   * this share of the fall's speed.
   */
  sheet: Object.freeze({ across: 9, down: 64, pace: 0.8 }),
  strand: Object.freeze({ across: 11, down: 48, pace: 1 }),
  tear: Object.freeze({ across: 6, down: 16, pace: 1.15 }),
  /** How far a tear moves a strand's edge, as a share of the noise. */
  tearing: 0.5,
  /**
   * Strands and their pale cores are this many texels wide at the least.
   * Bars two texels wide and two blocks tall still read as stripes, however
   * soft their blue.
   */
  broad: 4,
  /**
   * A patch ends in a ragged edge and never in a ruled line: its columns, this
   * many texels wide, hang up to `comb` texels (short of it) below each other.
   * A texel wide, they were the teeth of a comb, the same at every end.
   */
  fray: 2,
  comb: 3,
  /** The sheet is thin below this share of its noise and thick from this. */
  thinBelow: 0.42,
  thickFrom: 0.62,
  /** Where a strand starts in its noise: in still water, in churned water. */
  strandClear: 0.7,
  strandChurned: 0.55,
  /**
   * Strands are falling water. Where the surface only tilts (the spread that
   * runs out below a fall, a fifth of a block down a block) they sink back
   * into the sheet: from the first of these, the up of its normal, to none
   * at the second. Cut off at every block line of nearly level water, they
   * lay on it like splinters of blue glass.
   */
  calm: Object.freeze([0.88, 0.95] as const),
  /**
   * How much further into a strand its pale core starts, on a wall. A fold is
   * a block long: a pale patch cut off at its ends read as a shard on it.
   */
  core: 0.2,
  /**
   * How much of a fold (the surface tipping over an edge) the thicker tones
   * climb from that edge, and how ragged they start. Above that it is the
   * thin film of the level water it comes from.
   */
  climb: 0.6,
  climbRagged: 0.5,
  /**
   * The tones, thin film to pale core. How bright each draws the water's
   * body, how far it goes from there to the light on it (in the water's own
   * hue: `tint`), and how solid it is. The film is the level water's own
   * look over a bed, so a stream does not change where it tips over an edge.
   */
  bright: Object.freeze([1, 1.08, 1.16, 1.25, 1.25] as const),
  lift: Object.freeze([0, 0.03, 0.07, 0.14, 0.28] as const),
  alpha: Object.freeze([0.4, 0.47, 0.56, 0.66, 0.74] as const),
  tint: 0.6,
  /**
   * The share of its Fresnel mirror the sheet keeps: churned water scatters,
   * and a smooth sky laid over the patches washed them out to a pale slab.
   */
  mirror: 0.15,
  /**
   * Pixels a texel must cover before the patches draw. Below, the sheet takes
   * its mean tone, so a fall far off does not flicker.
   */
  detailFrom: 0.2,
  detailTo: 0.45,
  /** The mean of the tones as drawn, in still water and in churned water. */
  farBright: Object.freeze([1.112, 1.146] as const),
  farLift: Object.freeze([0.061, 0.098] as const),
  farAlpha: Object.freeze([0.516, 0.561] as const),
  /** The same (bright, lift, alpha) of the sheet with no strands on it. */
  farCalm: Object.freeze([1.074, 0.031, 0.471] as const),
});

const A = FALLS_ART;

type Layer = { across: number; down: number; pace: number };

/** Each layer reads its own part of the lattice. */
const PLACE = Object.freeze({
  sheet: [131, 57],
  strand: [262, 114],
  tear: [524, 228],
} as const);

/**
 * A hash of a 2D lattice point to 0..1 without a sine (Hoskins' hash12),
 * the lattice wrapped to 4096 so the float stays exact far from the origin.
 */
const hash21Node = (p: Vec2Node): FloatNode => {
  const q = mod(p, 4096).toVar();
  const p3 = fract(vec3(q.x, q.y, q.x).mul(0.1031)).toVar();
  p3.addAssign(dot(p3, p3.yzx.add(33.33)));
  return fract(p3.x.add(p3.y).mul(p3.z)) as FloatNode;
};

/** Value noise in 0..1 with eased cells: {@link hash21Node} at the corners. */
const valueNoiseNode = (p: Vec2Node): FloatNode => {
  const cell = floor(p).toVar();
  const t = fract(p).toVar();
  const s = t.mul(t).mul(t.mul(-2).add(3)).toVar();
  const at = (x: number, y: number) =>
    hash21Node(cell.add(vec2(x, y)) as Vec2Node);
  return mix(
    mix(at(0, 0), at(1, 0), s.x),
    mix(at(0, 1), at(1, 1), s.x),
    s.y,
  ) as FloatNode;
};

/** A layer's noise at a texel, slid down by whole texels as the water falls. */
const layerNode = (
  { across, down, pace }: Layer,
  [x, y]: readonly [number, number],
  column: FloatNode,
  row: FloatNode,
  run: FloatNode,
): FloatNode =>
  valueNoiseNode(
    vec2(
      column.div(across).add(x),
      row
        .add(floor(run.mul(pace)))
        .div(down)
        .add(y),
    ) as Vec2Node,
  );

/**
 * Where a point of the falling body lies on the sheet, in blocks: across it,
 * up it, and the level distance to the edge the water runs over (0 on a
 * wall). A wall reads `x - z` across, the same for every wall that meets at a
 * corner, and its height. A fold (the surface tipping over an edge) is laid
 * out from the edge of its own block, so its patches run on over that edge
 * and down the wall below.
 *
 * All of a fold's layout is local to its block. A folded face blends the
 * normals of its two triangles, and a direction read off a blended normal and
 * multiplied by a world position turned the patches to noise a hundred blocks
 * from the origin.
 */
export const fallFrameNode = /*@__PURE__*/ Fn(
  ([x, y, z, normalX, normalY, normalZ]: [
    FloatNode,
    FloatNode,
    FloatNode,
    FloatNode,
    FloatNode,
    FloatNode,
  ]) => {
    const at = vec2(x, z);
    const lean = vec2(normalX, normalZ);
    const texel = floor(at.mul(A.texels)).add(0.5).div(A.texels).toVar();
    // The block's own edges on the sides the surface leans to, and which of
    // the two its water reaches first: along x (1) or along z (0).
    const edge = floor(texel)
      .add(step(vec2(0), lean))
      .toVar();
    const reach = abs(edge.sub(texel)).toVar();
    const pull = lean.mul(lean).toVar();
    const alongX = step(
      reach.x.mul(pull.y).add(1e-6),
      reach.y.mul(pull.x),
    ).toVar();
    const isFold = step(0.02, abs(normalY)).toVar();
    const toEdge = mix(reach.y, reach.x, alongX).mul(isFold).toVar();
    // The height the surface has at that edge, down its own slope.
    const drop = abs(lean)
      .div(max(normalY, 0.2))
      .mul(abs(edge.sub(at)))
      .toVar();
    return vec3(
      mix(x.sub(z), mix(x.sub(edge.y), edge.x.sub(z), alongX), isFold),
      y.sub(mix(drop.y, drop.x, alongX).mul(isFold)).add(toEdge),
      toEdge,
    );
  },
  {
    x: "float",
    y: "float",
    z: "float",
    normalX: "float",
    normalY: "float",
    normalZ: "float",
    return: "vec3",
  },
);

/**
 * The sheet's tone at a point: 0 the thin film, 1 the body, 2 thick, 3 a
 * strand, 4 a strand's pale core. `across`, `height` and `toEdge` are
 * {@link fallFrameNode}'s, `fallen` is how far the water has come down by now
 * (blocks), `air` how churned it is (0..1). The second value is the tone of
 * the sheet there, under any strand: what {@link fallLookNode} calms it to.
 */
export const fallToneNode = /*@__PURE__*/ Fn(
  ([across, height, toEdge, fallen, air]: [
    FloatNode,
    FloatNode,
    FloatNode,
    FloatNode,
    FloatNode,
  ]) => {
    const column = floor(across.mul(A.texels)).toVar();
    const broad = floor(column.div(A.broad)).mul(A.broad).toVar();
    const ragged = hash21Node(vec2(broad, 5) as Vec2Node).toVar();
    const hang = floor(
      hash21Node(vec2(floor(column.div(A.fray)), 9) as Vec2Node).mul(A.comb),
    );
    const row = floor(height.mul(A.texels)).add(hang).toVar();
    const run = fallen.mul(A.texels).toVar();
    const sheet = layerNode(A.sheet, PLACE.sheet, column, row, run).toVar();
    const strand = layerNode(A.strand, PLACE.strand, broad, row, run)
      .add(
        layerNode(A.tear, PLACE.tear, broad, row, run).sub(0.5).mul(A.tearing),
      )
      .toVar();
    const from = mix(A.strandClear, A.strandChurned, air).toVar();
    const water = step(A.thinBelow, sheet)
      .add(step(A.thickFrom, sheet))
      .toVar();
    const rope = step(from.add(A.core), strand).mul(step(toEdge, 0)).add(3);
    const climb = ragged.sub(0.5).mul(A.climbRagged).add(A.climb);
    return vec2(mix(water, rope, step(from, strand)), water).mul(
      step(toEdge, climb),
    );
  },
  {
    across: "float",
    height: "float",
    toEdge: "float",
    fallen: "float",
    air: "float",
    return: "vec2",
  },
);

/** The value of a tone, thin film to pale core. */
const ofTone = (tone: FloatNode, values: readonly number[]): FloatNode =>
  values.reduceRight<FloatNode>(
    (after, value, k) =>
      k === values.length - 1
        ? (float(value) as FloatNode)
        : (select(tone.lessThan(k + 0.5), float(value), after) as FloatNode),
    float(0) as FloatNode,
  );

/** How far a surface has levelled out of falling, 0..1, by its normal's up. */
export const fallCalmNode = (up: FloatNode): FloatNode =>
  smoothstep(A.calm[0], A.calm[1], up) as FloatNode;

/**
 * How {@link fallToneNode}'s tones are drawn: how bright the water's body,
 * how far it goes to the light on it, how solid it is. `calm` is
 * {@link fallCalmNode}'s.
 */
export const fallLookNode = (tones: Vec2Node, calm: FloatNode) => {
  const drawn = (values: readonly number[]) =>
    mix(ofTone(tones.x, values), ofTone(tones.y, values), calm) as FloatNode;
  return {
    bright: drawn(A.bright),
    lift: drawn(A.lift),
    alpha: drawn(A.alpha),
  };
};

/** {@link fallLookNode} of the whole pattern at once: the mean of its tones. */
export const fallMeanLookNode = (air: FloatNode, calm: FloatNode) => ({
  bright: mix(mix(...A.farBright, air), A.farCalm[0], calm) as FloatNode,
  lift: mix(mix(...A.farLift, air), A.farCalm[1], calm) as FloatNode,
  alpha: mix(mix(...A.farAlpha, air), A.farCalm[2], calm) as FloatNode,
});

const fract1 = (v: number) => v - Math.floor(v);
const wrap = (v: number, m: number) => v - m * Math.floor(v / m);
const between = (a: number, b: number, t: number) => a + (b - a) * t;

/** {@link hash21Node} on the CPU. */
function hash21(x: number, y: number): number {
  let a = fract1(wrap(x, 4096) * 0.1031);
  let b = fract1(wrap(y, 4096) * 0.1031);
  let c = a;
  const d = a * (b + 33.33) + b * (c + 33.33) + c * (a + 33.33);
  a += d;
  b += d;
  c += d;
  return fract1((a + b) * c);
}

/** {@link layerNode} on the CPU. */
function layer(
  { across, down, pace }: Layer,
  [atX, atY]: readonly [number, number],
  column: number,
  row: number,
  run: number,
): number {
  const x = column / across + atX;
  const y = (row + Math.floor(run * pace)) / down + atY;
  const [cellX, cellY] = [Math.floor(x), Math.floor(y)];
  const ease = (t: number) => t * t * (3 - 2 * t);
  const side = (i: number) =>
    between(
      hash21(cellX, cellY + i),
      hash21(cellX + 1, cellY + i),
      ease(x - cellX),
    );
  return between(side(0), side(1), ease(y - cellY));
}

/** {@link fallToneNode} on the CPU, for tests and tools. */
export function fallTones(
  across: number,
  height: number,
  toEdge: number,
  fallen: number,
  air: number,
): [tone: number, sheet: number] {
  const column = Math.floor(across * A.texels);
  const broad = Math.floor(column / A.broad) * A.broad;
  if (toEdge > (hash21(broad, 5) - 0.5) * A.climbRagged + A.climb)
    return [0, 0];
  const hang = Math.floor(hash21(Math.floor(column / A.fray), 9) * A.comb);
  const row = Math.floor(height * A.texels) + hang;
  const run = fallen * A.texels;
  const strand =
    layer(A.strand, PLACE.strand, broad, row, run) +
    (layer(A.tear, PLACE.tear, broad, row, run) - 0.5) * A.tearing;
  const sheet = layer(A.sheet, PLACE.sheet, column, row, run);
  const water = (sheet >= A.thinBelow ? 1 : 0) + (sheet >= A.thickFrom ? 1 : 0);
  const from = between(A.strandClear, A.strandChurned, air);
  if (strand < from) return [water, water];
  return [strand >= from + A.core && toEdge <= 0 ? 4 : 3, water];
}
