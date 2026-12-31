import {
  abs,
  float,
  Fn,
  If,
  int,
  Loop,
  max,
  min,
  oneMinus,
  smoothstep,
  sqrt,
  vec3,
} from "three/tsl";

import type { ChunkUniforms } from "./chunk-uniforms";
import type { FloatNode, Vec2Node, Vec3Node } from "./types";

/** So many feet part the plants at once. */
export const MAX_PARTING_FEET = 32;

/** A plant feels feet that are nearer than this to its middle (blocks). A body
 * is up to a block wide and a plant as well, so what stands beside somebody
 * leans well before it is this near, and nothing sticks through them. Whoever
 * looks ahead does not see the ground right before their own feet either. */
const REACH = 1.5;
/** Feet nearer than this stand on it: it lies down more than it leans. */
const UNDER = 0.3;
/** Feet push a plant with all their strength while they are within the first
 * of these of the height of its root, and not at all past the second. */
const LEVEL = [0.8, 1.5] as const;
/** How far the tip of a plant goes aside, and how far down under the feet,
 * for every block that it is tall. */
const ASIDE = 0.8;
const DOWN = 0.45;
/** What is taller than this bends no farther than that. */
const TALL = 1.2;

type PartingUniforms = Pick<ChunkUniforms, "parting" | "partingCount">;

/**
 * Whom rooted plants make way for: a block with a rooted sway
 * (`World.setBlockSway`) leans away from the feet beside it, lies down under
 * the ones on it, and holds at its root. Write the feet anew every frame,
 * the nearest to the camera first: `clear`, then `add` for each.
 *
 * @example
 * ```ts
 * const { aabb } = controls.body;
 * world.parting.clear();
 * world.parting.add(
 *   (aabb.minX + aabb.maxX) / 2,
 *   aabb.minY,
 *   (aabb.minZ + aabb.maxZ) / 2,
 * );
 * ```
 */
export class PlantParting {
  constructor(private readonly uniforms: PartingUniforms) {}

  get count() {
    return this.uniforms.partingCount.value;
  }

  /** Nobody is there. */
  clear() {
    this.uniforms.partingCount.value = 0;
  }

  /**
   * Feet at a place in the world. `push` is how hard they push (1 for
   * somebody who walks), less for somebody small, and below 0 for a plant
   * that swings back over the place somebody has just left. Says whether
   * there was room for them.
   */
  add(x: number, y: number, z: number, push = 1) {
    const { parting, partingCount } = this.uniforms;
    if (partingCount.value >= parting.value.length) return false;
    parting.value[partingCount.value++].set(x, y, z, push);
    return true;
  }
}

/**
 * What one pair of feet does to a plant: how far it leans along x and z
 * (up to 1 together), and how far it is pressed down (up to 1). `x` and `z`
 * go from the feet to the middle of the plant, `level` from them up to its
 * root.
 */
export const partedNode = Fn(
  ([x, z, level, push]: [FloatNode, FloatNode, FloatNode, FloatNode]) => {
    const far = sqrt(x.mul(x).add(z.mul(z)));
    const beside = oneMinus(smoothstep(LEVEL[0], LEVEL[1], abs(level)));
    const hard = push.mul(beside);
    // Feet that stand on it leave it nowhere to lean to.
    const aside = hard
      .mul(oneMinus(smoothstep(UNDER / 2, REACH, far)))
      .div(max(far, UNDER));
    const under = hard.mul(oneMinus(smoothstep(0, UNDER * 2, far)));
    return vec3(x.mul(aside), z.mul(aside), under);
  },
  { x: "float", z: "float", level: "float", push: "float", return: "vec3" },
);

/**
 * How far a vertex of a plant goes that leans so far and is pressed down so
 * far, `height` over its root. The stem keeps its length: what goes aside
 * comes down.
 */
export const bentNode = Fn(
  ([x, z, pressed, height]: [FloatNode, FloatNode, FloatNode, FloatNode]) => {
    const far = sqrt(x.mul(x).add(z.mul(z)));
    // Several pairs of feet push it no farther than one.
    const share = float(ASIDE).div(max(far, 1));
    const stem = min(height, TALL);
    const bend = far.mul(share);
    const drop = oneMinus(sqrt(oneMinus(bend.mul(bend))));
    return vec3(
      x.mul(share).mul(stem),
      stem
        .mul(drop)
        .add(height.mul(DOWN).mul(max(pressed, 0)))
        .mul(-1),
      z.mul(share).mul(stem),
    );
  },
  { x: "float", z: "float", pressed: "float", height: "float", return: "vec3" },
);

/** One vertex of a plant, in blocks of the world. */
type PlantVertex = {
  /** 1 for a plant that is rooted, 0 for a canopy or a curtain. */
  rooted: FloatNode;
  /** How far over its root the vertex is, and how high its root. */
  height: FloatNode;
  rootY: FloatNode;
  /** The middle of the whole plant (x, z): it leans as one. */
  middle: Vec2Node;
};

/** How far a vertex moves for all the feet round its plant. */
export function partingOffset(
  u: PartingUniforms,
  { height, middle, rooted, rootY }: PlantVertex,
): Vec3Node {
  const offset = vec3(0).toVar("plantParting");
  const count = int(u.partingCount);
  If(rooted.greaterThan(0.5).and(count.greaterThan(0)), () => {
    const all = vec3(0).toVar("plantLean");
    Loop(
      { start: int(0), end: count, type: "int", condition: "<" },
      ({ i }) => {
        const feet = u.parting.node.element(i);
        const away = middle.sub(feet.xz);
        all.addAssign(
          partedNode(away.x, away.y, rootY.sub(feet.y), feet.w) as Vec3Node,
        );
      },
    );
    offset.assign(bentNode(all.x, all.y, min(all.z, 1), height) as Vec3Node);
  });
  return offset;
}
