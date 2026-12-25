import {
  abs,
  clamp,
  dot,
  float,
  floor,
  Fn,
  fract,
  max,
  min,
  mix,
  mod,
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
 * Four layers of torn ribbons pour over each other, each at a pace of its
 * own, and a point's tone is how many of them cross it: none is a thin film
 * that shows the rock behind, all four a pale core. Long ribbons, broad and
 * narrow, make it pour; the last layer is short and wide and tears them.
 *
 * Three looks before it say why. Dashes a texel wide in every column, nearly
 * white, stood on the sheet like sticks pasted over it. Patches five times as
 * tall as wide, on columns a quarter of a block wide, hung there like panes
 * of blue glass. And bright strands straight on the thin film were islands on
 * a map: an edge here is one small step of tone, so no shape stands alone.
 * No tone is white: white is the foam's, where the water lands.
 */
export const FALLS_ART = Object.freeze({
  /** Texels per block, the block art's own grid. */
  texels: 16,
  /**
   * The ribbons. Each layer's are about this many texels across and down and
   * fall at this share of the fall's speed. They lie where its noise is past
   * `glassy` in water tipping over an edge (past 1: nowhere), and past
   * `churned` once it has gathered.
   */
  ribbons: Object.freeze([
    Object.freeze({
      across: 15,
      down: 37,
      pace: 0.8,
      glassy: 0.48,
      churned: 0.44,
    }),
    Object.freeze({
      across: 10,
      down: 44,
      pace: 1,
      glassy: 0.75,
      churned: 0.48,
    }),
    Object.freeze({
      across: 6.5,
      down: 30,
      pace: 0.9,
      glassy: 1,
      churned: 0.5,
    }),
    Object.freeze({
      across: 7,
      down: 13,
      pace: 1.1,
      glassy: 1,
      churned: 0.45,
    }),
  ]),
  /**
   * A ribbon never ends in a ruled line: its columns, this many texels wide,
   * hang up to `hang` texels below each other.
   */
  fray: 2,
  hang: 7,
  /**
   * Water gathers into ribbons as it falls: glassy where it tips over an
   * edge, so no ribbon is cut off along it, and churned this many blocks
   * below. A fold and the spread below a fall stay glassy, and a step a block
   * high is clear for most of its drop, so a stream down low steps is calm.
   */
  gather: 1,
  /**
   * How much of a fold (the surface tipping over an edge) the ribbons climb
   * from that edge, and how ragged they start. Above that it is the thin film
   * of the level water it comes from.
   */
  climb: 0.6,
  climbRagged: 0.5,
  /**
   * The tones, thin film to pale core. How bright each draws the water's
   * body, how far it goes from there to the light on it (in the water's own
   * hue: `tint`), and how solid it is before air thickens it (`body`). The
   * film is the level water's own look over a bed, so a stream does not change
   * where it tips over an edge.
   */
  bright: Object.freeze([1, 1.1, 1.2, 1.3, 1.34] as const),
  lift: Object.freeze([0, 0.04, 0.11, 0.22, 0.34] as const),
  alpha: Object.freeze([0.4, 0.5, 0.62, 0.74, 0.8] as const),
  tint: 0.6,
  /**
   * The share of the light through it that churned water keeps back. As clear
   * all the way down as at its lip, a short fall was a pane of blue glass.
   */
  body: 0.24,
  /**
   * The share of its Fresnel mirror the sheet keeps: churned water scatters,
   * and a smooth sky laid over the ribbons washed them out to a pale slab.
   */
  mirror: 0.15,
  /**
   * Where a fall lands, the water round its foot froths: whole texels of
   * foam in clumps about `size` texels wide, thickest beside the sheet,
   * broken further off and gone `reach` texels away. A clump is foam where
   * the noise is past `close` at the sheet and `open` at the far end.
   *
   * It has three flat tones, rim to core. Each starts `from` that far past
   * the clump's edge, is `alpha` solid and takes this much of the water's own
   * `hue`, like the ribbons. The pool shows through even the core: solid
   * white lay round the foot like a slab of snow.
   *
   * Beside the sheet a clump has to be `heldBy` thicker to brighten, less and
   * less over `held` texels, so there it is mostly the light blue of the
   * ribbons running into it. White right against the sheet ruled a bar along
   * the whole landing.
   *
   * It churns where it stands, two noises passing each other at `churn`
   * blocks a second, on the pool's own grid. Laid along the sheet and drifting
   * out from it, it was cut on a slant at every corner, where the two sides
   * meet.
   */
  froth: Object.freeze({
    size: 4,
    reach: 11,
    close: 0.36,
    open: 0.76,
    from: Object.freeze([0, 0.08, 0.17] as const),
    alpha: Object.freeze([0.36, 0.58, 0.82] as const),
    hue: Object.freeze([1, 0.6, 0.1] as const),
    held: 5,
    heldBy: 0.26,
    churn: Object.freeze([0.35, 0.2] as const),
    /**
     * The web of foam that rings churn up over the pool (`water.foam`) takes
     * the same tones, each from where the web is this dense. Drawn smooth, it
     * ran through the froth like cracks in glass.
     */
    web: Object.freeze([0.12, 0.38, 0.68] as const),
  }),
  /**
   * Pixels a texel must cover before the ribbons draw. Below, the sheet takes
   * its mean tone, so a fall far off does not flicker.
   */
  detailFrom: 0.2,
  detailTo: 0.45,
  /**
   * The mean of the tones as drawn, in glassy water and in churned water;
   * `body` thickens the last like the tones it is the mean of.
   */
  farBright: Object.freeze([1.08, 1.226] as const),
  farLift: Object.freeze([0.033, 0.158] as const),
  farAlpha: Object.freeze([0.47, 0.64] as const),
});

const A = FALLS_ART;

type Ribbon = {
  across: number;
  down: number;
  pace: number;
  glassy: number;
  churned: number;
};

/** Each layer reads its own part of the noise, and frays in its own way. */
const PLACE = [
  [131, 57],
  [262, 114],
  [393, 171],
  [524, 228],
] as const;
const FRAY = [1, 7, 13, 29] as const;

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

/**
 * Where a layer's ribbons lie, 0 or 1: its noise at a texel, slid down by
 * whole texels as the water falls.
 */
const ribbonNode = (
  { across, down, pace, glassy, churned }: Ribbon,
  k: number,
  column: FloatNode,
  row: FloatNode,
  ragged: FloatNode,
  run: FloatNode,
  air: FloatNode,
): FloatNode => {
  const hang = floor(fract(ragged.mul(FRAY[k])).mul(A.hang));
  const at = vec2(
    column.div(across).add(PLACE[k][0]),
    row
      .add(hang)
      .add(floor(run.mul(pace)))
      .div(down)
      .add(PLACE[k][1]),
  ) as Vec2Node;
  return step(mix(glassy, churned, air), valueNoiseNode(at)) as FloatNode;
};

/**
 * Where a point of the falling body lies on the sheet, in blocks: across it,
 * up it, and the level distance to the edge the water runs over (0 on a
 * wall). A wall reads `x - z` across, the same for every wall that meets at a
 * corner, and its height. A fold (the surface tipping over an edge) is laid
 * out from the edge of its own block, so its ribbons run on over that edge
 * and down the wall below.
 *
 * All of a fold's layout is local to its block. A folded face blends the
 * normals of its two triangles, and a direction read off a blended normal and
 * multiplied by a world position turned the pattern to noise a hundred blocks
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
 * The sheet's tone at a point: how many of its four layers of ribbons cross
 * there, 0 the thin film to 4 a pale core. `across`, `height` and `toEdge`
 * are {@link fallFrameNode}'s, `fallen` is how far the water has come down by
 * now (blocks), `air` how churned it is (0 glassy, 1 churned, a little past
 * it where a world asks for more).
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
    const row = floor(height.mul(A.texels)).toVar();
    const run = fallen.mul(A.texels).toVar();
    const ragged = hash21Node(
      vec2(floor(column.div(A.fray)), 9) as Vec2Node,
    ).toVar();
    const [first, ...rest] = A.ribbons.map((ribbon, k) =>
      ribbonNode(ribbon, k, column, row, ragged, run, air),
    );
    const climb = ragged.sub(0.5).mul(A.climbRagged).add(A.climb);
    return rest
      .reduce((sum, ribbon) => sum.add(ribbon) as FloatNode, first)
      .mul(step(toEdge, climb));
  },
  {
    across: "float",
    height: "float",
    toEdge: "float",
    fallen: "float",
    air: "float",
    return: "float",
  },
);

/**
 * How far a point of the water round a fall's foot lies from the falling sheet
 * (blocks), and whether a sheet stands there at all (1 or 0).
 *
 * The mesher raises the surface where it meets a standing column, so the
 * surface leans off the sheet (`lean`, the level part of its normal) and its
 * water flows the way it leans. It raises it to meet a rock over the water
 * too, but nothing flows down that lean: read as a foot, it drew long bars of
 * froth down the pool beside a fall. A sheet stands on the block grid, so a
 * point is as far from it as it is into its own block. Round a corner a block
 * leans both ways, and `fallen`, how far the surface has come down from its
 * raised height (1 at the water's level), tells the outside of the corner from
 * the inside of one.
 */
export const fallFootNode = /*@__PURE__*/ Fn(
  ([x, z, leanX, leanZ, flowX, flowZ, fallen]: [
    FloatNode,
    FloatNode,
    FloatNode,
    FloatNode,
    FloatNode,
    FloatNode,
    FloatNode,
  ]) => {
    const lean = vec2(leanX, leanZ).toVar();
    const way = step(vec2(0), lean).mul(2).sub(1).toVar();
    // Per axis: how far in from the side it leans off, and if a sheet is there.
    const into = fract(vec2(x, z).mul(way)).toVar();
    const stands = step(vec2(0.004), abs(lean))
      .mul(step(vec2(0.02), vec2(flowX, flowZ).mul(way)))
      .toVar();
    const round = mix(
      min(into.x, into.y),
      max(into.x, into.y),
      step(into.x.add(into.y).mul(0.5), fallen),
    );
    return vec2(
      mix(dot(into, stands), round, stands.x.mul(stands.y)),
      max(stands.x, stands.y),
    );
  },
  {
    x: "float",
    z: "float",
    leanX: "float",
    leanZ: "float",
    flowX: "float",
    flowZ: "float",
    fallen: "float",
    return: "vec2",
  },
);

/** A value of the froth's three tones, rim to core. */
const ofFroth = (
  [rim, body, core]: readonly [number, number, number],
  isBody: FloatNode,
  isCore: FloatNode,
): FloatNode => mix(mix(rim, body, isBody), core, isCore) as FloatNode;

/** The froth's two noises read parts of their own too. */
const FROTH_PLACE = [
  [655, 285],
  [786, 342],
] as const;

/**
 * The froth at a point of the pool (blocks), `away` from the sheet
 * ({@link fallFootNode}): how much of it is foam, in flat steps from 0 to 1,
 * and how much of the water's hue that foam takes.
 */
export const fallFrothNode = /*@__PURE__*/ Fn(
  ([x, z, away, seconds]: [FloatNode, FloatNode, FloatNode, FloatNode]) => {
    const F = A.froth;
    const texel = floor(vec2(x, z).mul(A.texels)).toVar();
    const run = seconds.mul(A.texels).toVar();
    const [first, second] = FROTH_PLACE.map((place, k) => {
      const [fast, slow] = F.churn;
      const shift = k === 0 ? vec2(fast, slow) : vec2(-slow, -fast);
      return valueNoiseNode(
        texel
          .add(floor(run.mul(shift)))
          .div(F.size)
          .add(vec2(...place)) as Vec2Node,
      );
    });
    const out = floor(away.mul(A.texels)).toVar();
    const past = first
      .add(second)
      .mul(0.5)
      .sub(mix(F.close, F.open, out.div(F.reach)))
      .toVar();
    const held = max(out.div(F.held).oneMinus(), 0).mul(F.heldBy);
    const thick = past.sub(held).toVar();
    const isBody = step(F.from[1], thick).toVar();
    const isCore = step(F.from[2], thick).toVar();
    return vec2(
      ofFroth(F.alpha, isBody, isCore)
        .mul(step(F.from[0], past))
        .mul(step(out, F.reach - 0.5)),
      ofFroth(F.hue, isBody, isCore),
    );
  },
  { x: "float", z: "float", away: "float", seconds: "float", return: "vec2" },
);

/**
 * A texel of the web of foam that rings churn up, `dense` there (0..1), in the
 * froth's tones: how much of it is foam, of the densest (0..1), and how much
 * of the water's hue that foam takes.
 */
export const foamWebNode = /*@__PURE__*/ Fn(
  ([dense]: [FloatNode]) => {
    const F = A.froth;
    const isBody = step(F.web[1], dense).toVar();
    const isCore = step(F.web[2], dense).toVar();
    return vec2(
      ofFroth(F.alpha, isBody, isCore)
        .div(F.alpha[2])
        .mul(step(F.web[0], dense)),
      ofFroth(F.hue, isBody, isCore),
    );
  },
  { dense: "float", return: "vec2" },
);

/** The value of a tone, thin film to pale core: each a step on from the last. */
const ofTone = (tone: FloatNode, values: readonly number[]): FloatNode =>
  values
    .slice(1)
    .reduce(
      (sum, value, k) =>
        sum.add(step(k + 0.5, tone).mul(value - values[k])) as FloatNode,
      float(values[0]) as FloatNode,
    );

/**
 * How churned falling water is, `below` blocks under the edge it fell from:
 * the air {@link fallToneNode} takes. `foam` is the world's own scale of it
 * (0..2).
 */
export const fallAirNode = (below: FloatNode, foam: FloatNode): FloatNode =>
  min(clamp(below.div(A.gather), 0, 1).mul(foam), 1.15) as FloatNode;

/** How solid a tone is with this much air in the water. */
const thickenedNode = (alpha: FloatNode, air: FloatNode): FloatNode =>
  alpha
    .oneMinus()
    .mul(min(air, 1).mul(A.body).oneMinus())
    .oneMinus() as FloatNode;

/**
 * How a tone is drawn: how bright the water's body, how far it goes to the
 * light on it, how solid it is.
 */
export const fallLookNode = (tone: FloatNode, air: FloatNode) => ({
  bright: ofTone(tone, A.bright),
  lift: ofTone(tone, A.lift),
  alpha: thickenedNode(ofTone(tone, A.alpha), air),
});

/**
 * {@link fallLookNode} of the whole pattern at once: the mean of its tones.
 * Ribbons gather faster and faster, about halfway between the air and its
 * square.
 */
export const fallMeanLookNode = (air: FloatNode) => {
  const gathered = air.mul(air.add(1)).mul(0.5).toVar();
  return {
    bright: mix(...A.farBright, gathered) as FloatNode,
    lift: mix(...A.farLift, gathered) as FloatNode,
    alpha: thickenedNode(mix(...A.farAlpha, gathered) as FloatNode, air),
  };
};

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

/** {@link valueNoiseNode} on the CPU. */
function valueNoise(x: number, y: number): number {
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
export function fallTone(
  across: number,
  height: number,
  toEdge: number,
  fallen: number,
  air: number,
): number {
  const column = Math.floor(across * A.texels);
  const row = Math.floor(height * A.texels);
  const run = fallen * A.texels;
  const ragged = hash21(Math.floor(column / A.fray), 9);
  if (toEdge > (ragged - 0.5) * A.climbRagged + A.climb) return 0;
  return A.ribbons.filter(({ across, down, pace, glassy, churned }, k) => {
    const hang = Math.floor(fract1(ragged * FRAY[k]) * A.hang);
    const noise = valueNoise(
      column / across + PLACE[k][0],
      (row + hang + Math.floor(run * pace)) / down + PLACE[k][1],
    );
    return noise >= between(glassy, churned, air);
  }).length;
}

/** How much of a point is foam ({@link fallFrothNode}), on the CPU. */
export function fallFroth(
  x: number,
  z: number,
  away: number,
  seconds: number,
): number {
  const F = A.froth;
  const out = Math.floor(away * A.texels);
  if (out >= F.reach) return 0;
  const [fast, slow] = F.churn;
  const run = seconds * A.texels;
  const noises = [
    [fast, slow],
    [-slow, -fast],
  ].map(([alongX, alongZ], k) =>
    valueNoise(
      (Math.floor(x * A.texels) + Math.floor(run * alongX)) / F.size +
        FROTH_PLACE[k][0],
      (Math.floor(z * A.texels) + Math.floor(run * alongZ)) / F.size +
        FROTH_PLACE[k][1],
    ),
  );
  const past =
    (noises[0] + noises[1]) / 2 - between(F.close, F.open, out / F.reach);
  if (past < F.from[0]) return 0;
  const thick = past - Math.max(1 - out / F.held, 0) * F.heldBy;
  return F.alpha[Number(thick >= F.from[1]) + Number(thick >= F.from[2])];
}
