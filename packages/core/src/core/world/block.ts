import { AABB } from "@voxelize/aabb";

import { Coords3 } from "../../types";

import type { BranchShape, BranchSocket } from "./branch";
import { UV } from "./uv";

/**
 * The wire shape of a block rotation inside server-authored block rules: the
 * Rust `BlockRotation` enum serializes as a single-key object mapping the axis
 * to the y-rotation angle in radians, e.g. `{ "PX": 0 }`.
 */
export type SerializedBlockRotation = {
  [K in "PX" | "NX" | "PY" | "NY" | "PZ" | "NZ"]?: number;
};

export type BlockSimpleRule = {
  offset: Coords3;
  id?: number;
  rotation?: BlockRotation | SerializedBlockRotation;
  stage?: number;
};

export enum BlockRuleLogic {
  And = "and",
  Or = "or",
  Not = "not",
  // Add more logic types as needed
}

export type BlockRule =
  | { type: "none" }
  | ({ type: "simple" } & BlockSimpleRule)
  | { type: "combination"; logic: BlockRuleLogic; rules: BlockRule[] };

export interface BlockConditionalPart {
  rule: BlockRule;
  faces: Block["faces"];
  aabbs: Block["aabbs"];
  isTransparent: Block["isTransparent"];
  isPassable?: boolean;
  redLightLevel?: number;
  greenLightLevel?: number;
  blueLightLevel?: number;
}

export interface BlockDynamicPattern {
  parts: BlockConditionalPart[];
}

/**
 * One other voxel a coupled block is stored together with: where it sits
 * in this block's unrotated local frame, and the block id it must hold. Mirrors the
 * server `CoupledPart`.
 */
export type CoupledPart = {
  offset: Coords3;
  id: number;
};

/**
 * A block type in the world. This is defined by the server.
 */
export type Block = {
  /**
   * The block id.
   */
  id: number;

  /**
   * The name of the block.
   */
  name: string;

  /**
   * The red light level of the block.
   */
  redLightLevel: number;

  /**
   * The green light level of the block.
   */
  greenLightLevel: number;

  /**
   * The blue light level of the block.
   */
  blueLightLevel: number;

  /**
   * Whether or not is the block rotatable.
   */
  rotatable: boolean;

  /**
   * Whether or not the block is rotatable around the y-axis (has to face either PX or NX).
   */
  yRotatable: boolean;

  yRotatableSegments: "All" | "Eight" | "Four";

  /**
   * Whether or not is this block empty. By default, only "air" is empty.
   */
  isEmpty: boolean;

  /**
   * Whether or not is the block a fluid block.
   */
  isFluid: boolean;

  /**
   * The force applied to entities in this fluid, pushing them in the flow direction.
   */
  fluidFlowForce: number;

  /**
   * Multiplier applied to entity ground friction while standing on this block.
   * 1 is normal grip; lower values are slipperier.
   */
  groundFrictionMultiplier: number;

  /**
   * Multiplier applied to an entity's swim speed while this block is the
   * fluid at its feet. 1 is normal swim speed; a viscous fluid (lava) should
   * be lower.
   */
  swimSpeedMultiplier: number;

  /**
   * Whether this block can hold the world's waterlogging fluid alongside
   * itself. Whether a given voxel actually does is per-voxel state, read with
   * `World.getVoxelWaterloggedAt`.
   */
  isWaterloggable: boolean;

  /**
   * Whether this is the fluid that waterlogging fills voxels with.
   */
  isWaterloggingFluid: boolean;

  /**
   * Whether or not is this block a light source.
   */
  isLight: boolean;

  /**
   * Whether or not should physics ignore this block.
   */
  isPassable: boolean;

  /**
   * Whether or not can entities climb this block.
   */
  isClimbable: boolean;

  /**
   * Whether or not is this block opaque (not transparent).
   */
  isOpaque: boolean;

  /**
   * Whether or not is this block see-through (can be opaque and see-through at the same time).
   */
  isSeeThrough: boolean;

  /**
   * Whether or not is this block transparent viewing from all six sides. The sides
   * are defined as PX, PY, PZ, NX, NY, NZ.
   */
  isTransparent: [boolean, boolean, boolean, boolean, boolean, boolean];

  transparentStandalone: boolean;

  /**
   * With `transparentStandalone`, how many voxels in from either side of a
   * mass of this block the faces between its voxels are still meshed, along
   * each face's axis; 0 meshes every layer. A depth also makes a see-through
   * cube a cutout mass, drawn single-sided with inward copies of its surface
   * (see `isClosedCutoutCube`).
   */
  standaloneFaceDepth: number;

  /**
   * Whether this block is plant decoration — a grass tuft, a flower, a crop.
   * The mesher uses it to jitter diagonal faces; the renderer uses it to decide
   * what {@link WorldClientOptions.plantDetailDistance} may stop drawing.
   */
  isPlant: boolean;

  /**
   * Vertical-run id shared by blocks that should shade/sway as one column
   * (peony bottom+top, kelp+lantern). Zero means the block never stacks.
   * Mirrors the server `stack_group` field.
   */
  stackGroup: number;

  /**
   * Whether every voxel of this block is meshed as its own geometry (never
   * merged into the chunk's shared buffers) so `World.blockAnimations` can
   * move one voxel's faces on their own — a door leaf swinging on its hinge.
   * Mirrors the server `is_animated` field.
   */
  isAnimated: boolean;

  /**
   * Whether this block is drawn into the sun's shadow maps. `null` defers
   * to {@link blockCastsShadow}'s rule of thumb; a block the rule gets wrong
   * (a door: see-through to the mesher, a plank slab to the eye) says so
   * here. Mirrors the server `casts_shadow` field.
   */
  castsShadow: boolean | null;

  /**
   * The other voxels of the multi-voxel unit this block is one part of — a
   * door's other leaf, a tall flower's other half. Empty for an ordinary
   * block. The server keeps such units whole at update intake; the client
   * mirrors that in `World.updateVoxels` so predictions land on the same
   * voxels. Mirrors the server `coupled_parts` field.
   */
  coupledParts: CoupledPart[];

  /**
   * Whether this part is its unit's anchor: the part that is placed, picked
   * and dropped, and whose rotation and stage the other parts follow.
   */
  isCoupledAnchor: boolean;

  /**
   * A list of block face data that this block has.
   */
  faces: {
    corners: { pos: [number, number, number]; uv: number[] }[];
    dir: [number, number, number];
    independent: boolean;
    isolated: boolean;
    textureGroup: string | null;
    range: UV;
    name: string;
    /**
     * Emissive output of this face; `0` shades normally. Declared server-side
     * with the block and rendered full-bright by the chunk shader.
     */
    emissive?: number;
    stageTintMask?: number;
    /**
     * Stage bits that pick this face's colour-table entry. `0` (or
     * absent) means the face is never tinted from the table.
     */
    pigmentMask?: number;
    /**
     * Shade with the chunk's regional colour on the neutral palette, never
     * reading the stage. Mirrors the server face's `regional_tint`.
     */
    regionalTint?: boolean;
  }[];

  /**
   * A list of axis-aligned bounding boxes that this block has.
   */
  aabbs: AABB[];

  /**
   * How high, in blocks above its voxel's floor, the bodies the server
   * simulates find this block standing (each of its boxes raised to it).
   * Absent for a block with no barrier. The client's own body still collides
   * with the declared boxes; the physics engine reads it through
   * `World.getBarrierTopAt` only to keep automatic moves (auto-jump,
   * auto-step) from carrying the body over. Mirrors the server
   * `barrier_height` field.
   */
  barrierHeight?: number;

  /**
   * Optical density for Beer-Lambert light transmission through this block.
   * `0` keeps normal air rules. `1` is leaves-scale. `2` is water-scale.
   */
  lightAttenuation: number;

  /**
   * Coloured-light filter: block-light levels taken off each torch-light
   * channel `[red, green, blue]` on entering the block, on top of the usual
   * step (`Block::light_filter` on the server). A stained pane removes the
   * channels it does not pass; filters in a row multiply. Absent or
   * `[0, 0, 0]` filters nothing; sunlight is never filtered.
   */
  lightFilter?: [number, number, number];

  /**
   * Whether or not does the block generate dynamic faces or AABB's. If this is true, the block will use
   * `dynamicFn` to generate the faces and AABB's.
   */
  isDynamic: boolean;

  dynamicPatterns: BlockDynamicPattern[];

  /**
   * Draws every voxel of this block as a branch of the radius its stage
   * holds, joined to its neighbours. `null` for an ordinary block. Mirrors
   * the server `branch` field; collision and picking follow the drawn shape
   * through {@link branchAABBsAt}.
   */
  branch: BranchShape | null;

  /** The branches this block takes without being one (a leaf, a soil). */
  branchSockets: BranchSocket[];

  /**
   * Draws every voxel of this block as a cell of a wide branch section: its
   * slice of the tube of the core its raw bits point at, wearing that core's
   * faces. Mirrors the server `branch_shell`.
   */
  branchShell: boolean;

  /**
   * The faces a voxel wears instead of {@link faces} while its stage holds
   * any of `mask`'s bits: the same cube in another look, each face standing
   * in for the face toward the same side. `null` (or absent) for a block
   * with one look. Mirrors the server `stage_faces`.
   */
  stageFaces?: { mask: number; faces: Block["faces"] } | null;

  /**
   * Loose quads a voxel wears over its cube while one of its six neighbours
   * is empty, turned, leant by up to `tilt` radians and nudged by up to
   * `jitter` blocks per voxel;
   * `stageFaces` (when not empty) are worn instead while the stage picks
   * {@link stageFaces}. They share the atlas. `null` (or absent) for a
   * block without them. Mirrors the server `tufts`.
   */
  tufts?: {
    faces: Block["faces"];
    stageFaces?: Block["faces"];
    jitter: number;
    tilt?: number;
  } | null;

  /**
   * Raw bits 16-23 of this block's voxels hold the block's own state, not a
   * rotation: {@link World.getVoxelRotationAt} reads the identity rotation
   * for it, and its rotation cannot be set. Mirrors the server
   * `rotation_bits_are_state`.
   */
  rotationBitsAreState: boolean;

  /**
   * If this block is dynamic, this function will be called to generate the faces and AABB's. By default, this
   * just returns the faces and AABB's that are defined in the block data.
   *
   * @param pos The position of the block.
   * @param world The world instance.
   * @returns The dynamic faces and AABB's of the block.
   */
  dynamicFn: (pos: Coords3) => {
    faces: Block["faces"];
    aabbs: Block["aabbs"];
    isTransparent: Block["isTransparent"];
  };

  /**
   * A set of block face names that are independent (high resolution or animated). This is generated on the client side.
   */
  independentFaces: Set<string>;

  isolatedFaces: Set<string>;

  isEntity: boolean;

  /** Server-authored initial data for this block's entity. */
  defaultEntityJson?: string | null;
};

/**
 * The face name of a chunk geometry holding a block's tufts
 * ({@link Block.tufts}), apart from its cube. Mirrors the mesher's
 * `TUFTS_FACE_NAME`.
 */
export const TUFTS_FACE_NAME = "voxelize:tufts";

/**
 * Every face a block can draw: its own, then its stage faces
 * ({@link Block.stageFaces}), then its tufts ({@link Block.tufts}), all of
 * which share its atlas.
 */
export function everyFaceOf(
  block: Pick<Block, "faces" | "stageFaces" | "tufts">,
) {
  if (!block.stageFaces && !block.tufts) return block.faces;
  return [
    ...block.faces,
    ...(block.stageFaces?.faces ?? []),
    ...(block.tufts?.faces ?? []),
    ...(block.tufts?.stageFaces ?? []),
  ];
}

/**
 * The faces a voxel of `block` at `stage` wears: its stage faces while the
 * stage holds any of their bits, its own otherwise (the mesher's
 * `Block::faces_at`).
 */
export function facesAt(
  block: Pick<Block, "faces" | "stageFaces">,
  stage: number,
): Block["faces"] {
  return block.stageFaces && (stage & block.stageFaces.mask) !== 0
    ? block.stageFaces.faces
    : block.faces;
}

/**
 * A block update to make on the server.
 */
export type BlockUpdate = {
  /**
   * The voxel x-coordinate.
   */
  vx: number;

  /**
   * The voxel y-coordinate.
   */
  vy: number;

  /**
   * The voxel z-coordinate.
   */
  vz: number;

  /**
   * The voxel type.
   */
  type: number;

  /**
   * The optional rotation of the updated block.
   */
  rotation?: number;

  /**
   * The optional y-rotation of the updated block.
   */
  yRotation?: number;

  /**
   * Bits 16-23 of the word for a block whose rotation bits are state
   * ({@link Block.rotationBitsAreState}), written exactly as they are and
   * never decoded as a rotation. Only the server authors them; a client
   * update leaves them zero.
   */
  stateBits?: number;

  /**
   * The optional stage of the updated block.
   */
  stage?: number;

  /**
   * Whether the updated voxel holds the world's waterlogging fluid alongside
   * its block.
   */
  isWaterlogged?: boolean;

  /**
   * The level of the waterlogging fluid the updated voxel holds, 0 through 7.
   */
  waterlogLevel?: number;
};

export type BlockUpdateWithSource = {
  update: BlockUpdate;
  source: "client" | "server";
  /**
   * Whether this client wrote the update itself, through
   * `World.updateVoxels`, rather than hearing of it from the server. `source`
   * only says whether the write is also sent: a prediction of an edit the
   * game commits through a method of its own is server-sourced and still
   * the player's own edit, so it is this that picks the urgent mesh lane.
   */
  isOwnEdit?: boolean;
};

/**
 * The numerical representation of the positive Y rotation.
 */
export const PY_ROTATION = 0;

/**
 * The numerical representation of the negative Y rotation.
 */
export const NY_ROTATION = 1;

/**
 * The numerical representation of the positive X rotation.
 */
export const PX_ROTATION = 2;

/**
 * The numerical representation of the negative X rotation.
 */
export const NX_ROTATION = 3;

/**
 * The numerical representation of the positive Z rotation.
 */
export const PZ_ROTATION = 4;

/**
 * The numerical representation of the negative Z rotation.
 */
export const NZ_ROTATION = 5;

/**
 * The amount of Y-rotation segments should be allowed for y-rotatable blocks. In other words,
 * the amount of times the block can be rotated around the y-axis within 360 degrees.
 *
 * The accepted Y-rotation values will be from `0` to `Y_ROTATION_SEGMENTS - 1`.
 */
export const Y_ROT_SEGMENTS = 16;

/**
 * A rotational map used to get the closest y-rotation representation to a y-rotation value.
 *
 * Rotation value -> index
 */
export const Y_ROT_MAP: [number, number][] = [];
export const Y_ROT_MAP_EIGHT: [number, number][] = [];
export const Y_ROT_MAP_FOUR: [number, number][] = [];

for (let i = 0; i < Y_ROT_SEGMENTS; i++) {
  const toPush: [number, number][] = [
    [(i / Y_ROT_SEGMENTS) * Math.PI * 2, i],
    [(i / Y_ROT_SEGMENTS) * Math.PI * 2 - Math.PI * 2, i],
  ];
  Y_ROT_MAP.push(...toPush);
  if (i % 2 === 0) {
    Y_ROT_MAP_EIGHT.push(...toPush);
  }
  if (i % 4 === 0) {
    Y_ROT_MAP_FOUR.push(...toPush);
  }
}

const PI = Math.PI;
const PI_2 = Math.PI / 2.0;

/**
 * A block rotation consists of two rotations: one is the axis this block is pointing towards,
 * and the other is the rotation around that axis (y-rotation). Y-rotation is only applicable
 * to the positive and negative x-axis.
 */
export class BlockRotation {
  /**
   * The axis this block is pointing towards.
   */
  public value: number;

  /**
   * The rotation around the axis this block is pointing towards, rounded to the nearest
   * (360 / 16) degrees.
   */
  public yRotation: number;

  /**
   * Create a new block rotation.
   *
   * @param value The axis this block is pointing towards.
   * @param yRotation The rotation around the axis this block is pointing towards, rounded to the nearest (360 / 16) degrees.
   */
  constructor(value = PY_ROTATION, yRotation = 0) {
    this.value = value;
    this.yRotation = yRotation;
  }

  /**
   * Encode two rotations into a new block rotation instance.
   *
   * @param value The axis this block is pointing towards.
   * @param yRotation The rotation around the axis this block is pointing towards.
   * @returns A new block rotation.
   */
  static encode = (value: number, yRotation = 0) => {
    const yEncoded = (yRotation * Math.PI * 2.0) / Y_ROT_SEGMENTS;
    return new BlockRotation(value, yEncoded);
  };

  /**
   * Decode a block rotation into two rotations.
   *
   * @param rotation The block rotation to decode.
   * @returns Two values, the first is the axis this block is pointing towards, and
   *   the second is the rotation around that axis.
   */
  static decode = (rotation: BlockRotation) => {
    const value = rotation.value;
    const yDecoded =
      Math.round((rotation.yRotation * Y_ROT_SEGMENTS) / (Math.PI * 2.0)) %
      Y_ROT_SEGMENTS;

    return [value, yDecoded];
  };

  /**
   * Resolve a rotation that may still be in its server-serialized rule shape
   * (`{ "PX": angle }`) into a block rotation instance. Server-authored block
   * rules arrive as raw JSON and are handed to the wasm mesher untouched, so
   * they are normalized here at evaluation time instead of at parse time.
   */
  static fromServerRotation = (
    rotation: BlockRotation | SerializedBlockRotation,
  ): BlockRotation => {
    if (rotation instanceof BlockRotation) {
      return rotation;
    }

    const axes: [keyof SerializedBlockRotation, number][] = [
      ["PY", PY_ROTATION],
      ["NY", NY_ROTATION],
      ["PX", PX_ROTATION],
      ["NX", NX_ROTATION],
      ["PZ", PZ_ROTATION],
      ["NZ", NZ_ROTATION],
    ];
    for (const [axis, value] of axes) {
      const yRotation = rotation[axis];
      if (yRotation !== undefined) {
        return new BlockRotation(value, yRotation);
      }
    }

    throw new Error(
      `Unrecognized block rotation shape in block rule: ${JSON.stringify(
        rotation,
      )}`,
    );
  };

  /**
   * Rotate a 3D coordinate by this block rotation.
   *
   * @param node A 3D coordinate in the form of [x, y, z] to be rotated by this block rotation.
   * @param yRotate Whether or not should the y-rotation be applied.
   * @param translate Whether or not should the translation be applied.
   */
  public rotateNode = (node: Coords3, yRotate = true, translate = true) => {
    if (yRotate && this.yRotation !== 0) {
      node[0] -= 0.5;
      node[2] -= 0.5;
      BlockRotation.rotateY(node, this.yRotation);
      node[0] += 0.5;
      node[2] += 0.5;
    }

    switch (this.value) {
      case PX_ROTATION: {
        BlockRotation.rotateZ(node, -PI_2);
        if (translate) node[1] += 1;
        break;
      }
      case NX_ROTATION: {
        BlockRotation.rotateZ(node, PI_2);
        if (translate) node[0] += 1;
        break;
      }
      case PY_ROTATION: {
        break;
      }
      case NY_ROTATION: {
        BlockRotation.rotateX(node, PI);
        if (translate) {
          node[1] += 1;
          node[2] += 1;
        }
        break;
      }
      case PZ_ROTATION: {
        BlockRotation.rotateX(node, PI_2);
        if (translate) node[1] += 1;
        break;
      }
      case NZ_ROTATION: {
        BlockRotation.rotateX(node, -PI_2);
        if (translate) node[2] += 1;
        break;
      }
    }
  };

  /**
   * Rotate an axis aligned bounding box by this block rotation, recalculating the new
   * maximum and minimum coordinates to this AABB.
   *
   * @param aabb The axis aligned bounding box to be rotated.
   * @param yRotate Whether or not should the y-rotation be applied.
   * @param translate Whether or not should the translation be applied.
   * @returns A new axis aligned bounding box.
   */
  public rotateAABB = (aabb: AABB, yRotate = true, translate = true) => {
    if (this.value === PY_ROTATION && (this.yRotation === 0 || !yRotate)) {
      return aabb.clone();
    }

    const min = [aabb.minX, aabb.minY, aabb.minZ] as Coords3;
    const max = [aabb.maxX, aabb.maxY, aabb.maxZ] as Coords3;

    let minX = null;
    let minZ = null;
    let maxX = null;
    let maxZ = null;

    if (yRotate && this.yRotation !== 0) {
      const min1 = [aabb.minX, aabb.minY, aabb.minZ];
      const min2 = [aabb.minX, aabb.minY, aabb.maxZ];
      const min3 = [aabb.maxX, aabb.minY, aabb.minZ];
      const min4 = [aabb.maxX, aabb.minY, aabb.maxZ];

      [min1, min2, min3, min4].forEach((min) => {
        this.rotateNode(min as Coords3, true, true);
        minX = minX === null ? min[0] : Math.min(minX, min[0]);
        minZ = minZ === null ? min[2] : Math.min(minZ, min[2]);
      });

      const max1 = [aabb.minX, aabb.maxY, aabb.minZ];
      const max2 = [aabb.minX, aabb.maxY, aabb.maxZ];
      const max3 = [aabb.maxX, aabb.maxY, aabb.minZ];
      const max4 = [aabb.maxX, aabb.maxY, aabb.maxZ];

      [max1, max2, max3, max4].forEach((max) => {
        this.rotateNode(max as Coords3, true, true);
        maxX = maxX === null ? max[0] : Math.max(maxX, max[0]);
        maxZ = maxZ === null ? max[2] : Math.max(maxZ, max[2]);
      });
    }

    this.rotateNode(min, yRotate, translate);
    this.rotateNode(max, yRotate, translate);

    // Rotation leaves float dust (1e-17) where a coordinate should be exactly
    // zero; snap only that. A genuinely negative bound is real geometry: a
    // wall panel's box runs from -1 to 2 so it can span three voxels, and
    // clamping its negative side to 0 silently cut a third off every rotated
    // panel's raycast target, highlight, and footprint.
    const EPSILON = 0.0001;
    const justify = (num: number) => (Math.abs(num) < EPSILON ? 0 : num);

    min[0] = justify(min[0]);
    min[1] = justify(min[1]);
    min[2] = justify(min[2]);
    max[0] = justify(max[0]);
    max[1] = justify(max[1]);
    max[2] = justify(max[2]);

    const realMin = [
      minX !== null ? justify(minX) : Math.min(min[0], max[0]),
      Math.min(min[1], max[1]),
      minZ !== null ? justify(minZ) : Math.min(min[2], max[2]),
    ];

    const realMax = [
      maxX !== null ? justify(maxX) : Math.max(min[0], max[0]),
      Math.max(min[1], max[1]),
      maxZ !== null ? justify(maxZ) : Math.max(min[2], max[2]),
    ];

    return new AABB(
      realMin[0],
      realMin[1],
      realMin[2],
      realMax[0],
      realMax[1],
      realMax[2],
    );
  };

  public rotateTransparency([px, py, pz, nx, ny, nz]: [
    boolean,
    boolean,
    boolean,
    boolean,
    boolean,
    boolean,
  ]) {
    const rot = this.value;

    if (Math.abs(rot) < Number.EPSILON) {
      return [px, py, pz, nx, ny, nz];
    }

    const positive = [1.0, 2.0, 3.0];
    const negative = [4.0, 5.0, 6.0];

    this.rotateNode(positive as Coords3, true, false);
    this.rotateNode(negative as Coords3, true, false);

    const p = positive.map((n) => {
      if (n === 1.0) return px;
      if (n === 2.0) return py;
      if (n === 3.0) return pz;
      if (n === 4.0) return nx;
      if (n === 5.0) return ny;
      return nz;
    });

    const n = negative.map((n) => {
      if (n === 1.0) return px;
      if (n === 2.0) return py;
      if (n === 3.0) return pz;
      if (n === 4.0) return nx;
      if (n === 5.0) return ny;
      return nz;
    });

    return [p[0], p[1], p[2], n[0], n[1], n[2]];
  }

  // Reference:
  // https://www.khanacademy.org/computer-programming/cube-rotated-around-x-y-and-z/4930679668473856

  /**
   * Rotate a 3D coordinate around the X axis.
   */
  private static rotateX = (node: Coords3, theta: number) => {
    const sinTheta = Math.sin(theta);
    const cosTheta = Math.cos(theta);

    const [, y, z] = node;

    node[1] = y * cosTheta - z * sinTheta;
    node[2] = z * cosTheta + y * sinTheta;
  };

  /**
   * Rotate a 3D coordinate around the Y axis.
   */
  private static rotateY = (node: Coords3, theta: number) => {
    const sinTheta = Math.sin(theta);
    const cosTheta = Math.cos(theta);

    const [x, , z] = node;

    node[0] = x * cosTheta + z * sinTheta;
    node[2] = z * cosTheta - x * sinTheta;
  };

  /**
   * Rotate a 3D coordinate around the Z axis.
   */
  private static rotateZ = (node: Coords3, theta: number) => {
    const sinTheta = Math.sin(theta);
    const cosTheta = Math.cos(theta);

    const [x, y] = node;

    node[0] = x * cosTheta - y * sinTheta;
    node[1] = y * cosTheta + x * sinTheta;
  };
}
