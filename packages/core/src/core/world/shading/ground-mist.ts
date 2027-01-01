import {
  abs,
  cameraPosition,
  dot,
  exp,
  float,
  Fn,
  If,
  length,
  max,
  min,
  mix,
  sin,
  step,
  vec2,
  vec3,
} from "three/tsl";

import type { ChunkUniforms } from "./chunk-uniforms";
import type { FloatNode, Vec3Node } from "./types";

/** What ground mist is made of: see {@link ChunkUniforms}. */
export type GroundMistUniforms = Pick<
  ChunkUniforms,
  "groundMist" | "groundMistBanks" | "groundMistLook"
>;

/** A line of sight that rises or falls by less than this counts as level. */
const LEVEL = 0.02;
/** Mist never thins faster than this (blocks): a hard sheet is no mist. */
const THINNEST = 0.1;
/** How bright the eye sees red, green and blue. */
const LUMINANCE = vec3(0.2126, 0.7152, 0.0722);

/**
 * What a straight line of sight goes through in air that is 1 thick at the
 * base and thins by e for every 1 of height: how thick that air is on the
 * mean, and how far along the line the middle of it lies (0 at the eye, 1 at
 * the end). `eye` and `end` are the heights of the two over the base. Exact,
 * so mist looks as thin from above as it is, and closes in with distance for
 * somebody who stands in it.
 */
export const mistAlongNode = Fn(
  ([eye, end]: [FloatNode, FloatNode]) => {
    const rise = max(abs(end.sub(eye)), LEVEL);
    const left = exp(rise.negate());
    const gone = left.oneMinus();
    const mean = exp(min(eye, end).negate()).mul(gone).div(rise);
    // The middle as seen from the lower end, where most of the mist is.
    const middle = float(1).div(rise).sub(left.div(gone));
    return vec2(mean, mix(middle.oneMinus(), middle, step(eye, end)));
  },
  { eye: "float", end: "float", return: "vec2" },
);

/**
 * Banks and gaps, -1 to 1 and 0 on the mean, for a place in turns of a bank's
 * width: a few sines that bend one another, so that no grid shows and no
 * texture is read.
 */
export const mistBanksNode = Fn(
  ([x, z]: [FloatNode, FloatNode]) => {
    const along = sin(x.mul(0.83).add(sin(z.mul(0.47).add(1.3)).mul(1.7)));
    const across = sin(z.mul(1.13).add(sin(x.mul(0.39).add(4.1)).mul(1.9)));
    const torn = sin(
      x
        .mul(2.1)
        .add(z.mul(1.7))
        .add(sin(z.mul(0.9)).mul(2)),
    );
    return along.add(across).add(torn.mul(0.5)).mul(0.4);
  },
  { x: "float", z: "float", return: "float" },
);

/**
 * How much of the view at `worldPosition` the ground mist takes, from 0 to
 * the most it may. Without mist it costs one comparison.
 */
export function groundMistNode(
  {
    groundMist: mist,
    groundMistBanks: banks,
    groundMistLook: look,
  }: GroundMistUniforms,
  worldPosition: Vec3Node,
): FloatNode {
  return Fn(() => {
    const share = float(0).toVar();
    If(mist.w.greaterThan(0), () => {
      const thins = max(mist.z, THINNEST);
      const over = (y: FloatNode) => max(y.sub(mist.y), 0).div(thins);
      const view = worldPosition.sub(cameraPosition);
      const along = mistAlongNode(
        over(cameraPosition.y),
        over(worldPosition.y),
      ).toVar();
      // The banks are read where the line goes through the mist, not where
      // it ends: two things behind one another stand in the same mist.
      const at = cameraPosition.xz
        .add(view.xz.mul(along.y))
        .add(banks.zw)
        .mul(2 * Math.PI)
        .div(max(banks.y, 1));
      const thick = max(mistBanksNode(at.x, at.y).mul(banks.x).add(1), 0);
      const beyond = max(length(view).sub(look.x), 0);
      const depth = beyond.mul(mist.x).mul(along.x).mul(thick);
      share.assign(exp(depth.negate()).oneMinus().mul(mist.w));
    });
    return share;
  })() as FloatNode;
}

/**
 * The colour of air that is `part` ground mist (0 to 1) before a sky of the
 * colour `sky`. Mist is lit from all round and not only by the sky behind
 * it: a low sun that turns the haze on a far ridge to fire leaves only a
 * breath of warmth in it, and what stands in it keeps its own colours.
 */
export const groundMistTintNode = (
  { groundMistLook: look }: GroundMistUniforms,
  sky: Vec3Node,
  part: FloatNode,
): Vec3Node => {
  const grey = vec3(dot(sky, LUMINANCE));
  return mix(sky, grey, look.y.oneMinus().mul(part)) as Vec3Node;
};
