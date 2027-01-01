import { float, Fn, If, int, Loop, sin, step, vec3 } from "three/tsl";

import type { ChunkUniforms } from "./chunk-uniforms";
import type { FloatNode, Vec3Node } from "./types";

/** So many crowns shake at once. */
export const MAX_SHAKING_CROWNS = 4;

/** A tree's crown that somebody, or a gust, shakes. */
export type ShakingCrown = {
  /** The middle of its trunk. */
  x: number;
  z: number;
  /** How high up its leaves begin. It rocks about the trunk there, and
   * nothing below moves. */
  foot: number;
  /**
   * Whatever sways and is no farther from the trunk than this shakes along
   * (blocks). Let it end in the air beside the leaves: a canopy it cuts
   * through tears open there.
   */
  reach: number;
};

/** How a crown leans and trembles right now. */
export type CrownShake = {
  /** How far it leans over towards +x and +z (radians, and small). */
  leanX: number;
  leanZ: number;
  /** How far its loose sprays tremble on top of that (blocks). */
  tremble?: number;
  /** Where in the trembling they are (radians, once round in 2π). */
  phase?: number;
};

type ShakingUniforms = Pick<
  ChunkUniforms,
  "shakingCrowns" | "crownShakes" | "shakingCrownCount"
>;

/**
 * The crowns that shake: every block in one of them that sways in the wind
 * (`World.setBlockSway`, `customShaders.sway`) leans with it, and its loose
 * sprays tremble. Write them anew every frame: `clear`, then `add` for each,
 * with a lean that swings from side to side and dies away.
 *
 * @example
 * ```ts
 * const swing = 0.05 * Math.exp(-3 * since) * Math.sin(20 * since);
 * world.shaking.clear();
 * world.shaking.add(
 *   { x: 0.5, z: 0.5, foot: 68, reach: 6 },
 *   { leanX: swing, leanZ: 0, tremble: 0.1, phase: 30 * since },
 * );
 * ```
 */
export class CrownShaking {
  constructor(private readonly uniforms: ShakingUniforms) {}

  get count() {
    return this.uniforms.shakingCrownCount.value;
  }

  /** Every crown stands still. */
  clear() {
    this.uniforms.shakingCrownCount.value = 0;
  }

  /** One more crown that shakes. Says whether there was room for it. */
  add(
    { foot, reach, x, z }: ShakingCrown,
    { leanX, leanZ, phase = 0, tremble = 0 }: CrownShake,
  ) {
    const { crownShakes, shakingCrownCount, shakingCrowns } = this.uniforms;
    const i = shakingCrownCount.value;
    if (i >= shakingCrowns.value.length) return false;
    shakingCrowns.value[i].set(x, foot, z, reach);
    crownShakes.value[i].set(leanX, leanZ, tremble, phase);
    shakingCrownCount.value = i + 1;
    return true;
  }
}

/** 1 for a place in a crown, 0 beside it and below its leaves. `x` and `z` go
 * from its trunk to the place, `over` up from its foot. */
export const inCrownNode = Fn(
  ([x, over, z, reach]: [FloatNode, FloatNode, FloatNode, FloatNode]) =>
    step(x.mul(x).add(z.mul(z)), reach.mul(reach)).mul(step(0, over)),
  { x: "float", over: "float", z: "float", reach: "float", return: "float" },
);

/**
 * How far a crown's lean carries a place in it: what is high up goes aside,
 * and the twigs far out go up on one side and down on the other. It turns as
 * one stiff thing, because a canopy's faces are merged into long ones whose
 * corners meet the sides of others: only a push that grows evenly along every
 * line leaves them closed.
 */
export const leantNode = Fn(
  ([x, over, z, leanX, leanZ]: [
    FloatNode,
    FloatNode,
    FloatNode,
    FloatNode,
    FloatNode,
  ]) =>
    vec3(
      leanX.mul(over),
      leanX.mul(x).add(leanZ.mul(z)).mul(-1),
      leanZ.mul(over),
    ),
  {
    x: "float",
    over: "float",
    z: "float",
    leanX: "float",
    leanZ: "float",
    return: "vec3",
  },
);

/** How far a loose spray trembles at a place in a crown, every corner of it
 * in its own time. */
export const trembledNode = Fn(
  ([x, over, z, tremble, phase]: [
    FloatNode,
    FloatNode,
    FloatNode,
    FloatNode,
    FloatNode,
  ]) => {
    const where = x.mul(2.3).add(over.mul(1.7)).add(z.mul(2.9));
    const far = tremble.mul(sin(phase.add(where)));
    return vec3(far, far.mul(0.5), far.mul(-1));
  },
  {
    x: "float",
    over: "float",
    z: "float",
    tremble: "float",
    phase: "float",
    return: "vec3",
  },
);

/** One vertex of a crown. */
type CrownVertex = {
  /** How far the wind moves its block: 0 for a trunk, which holds still. */
  sways: FloatNode;
  /** How freely it moves by itself: 0 on the side of a leaf cube, 1 at the
   * tip of a spray. */
  loose: FloatNode;
  /** Where it is in the world when nothing moves it. */
  rest: Vec3Node;
};

/** How far a vertex moves for the crowns that shake. */
export function shakingOffset(
  u: ShakingUniforms,
  { loose, rest, sways }: CrownVertex,
): Vec3Node {
  const offset = vec3(0).toVar();
  const count = int(u.shakingCrownCount);
  If(sways.greaterThan(0).and(count.greaterThan(0)), () => {
    Loop(
      { start: int(0), end: count, type: "int", condition: "<" },
      ({ i }) => {
        const crown = u.shakingCrowns.node.element(i);
        const shake = u.crownShakes.node.element(i);
        const at = rest.sub(crown.xyz);
        const leant = leantNode(at.x, at.y, at.z, shake.x, shake.y) as Vec3Node;
        const trembled = trembledNode(
          at.x,
          at.y,
          at.z,
          shake.z,
          shake.w,
        ) as Vec3Node;
        offset.addAssign(
          leant
            .add(trembled.mul(loose))
            .mul(float(inCrownNode(at.x, at.y, at.z, crown.w) as FloatNode)),
        );
      },
    );
  });
  return offset;
}
