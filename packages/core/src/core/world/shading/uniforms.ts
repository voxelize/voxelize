import {
  type Color,
  DataTexture,
  NodeUpdateType,
  DepthTexture,
  FloatType,
  LinearFilter,
  type Matrix3,
  type Matrix4,
  NearestFilter,
  RedIntegerFormat,
  RGBAFormat,
  type Texture,
  type UniformNode,
  UnsignedByteType,
  UnsignedIntType,
  type Vector2,
  type Vector3,
  type Vector4,
} from "three/webgpu";
import {
  float,
  OnObjectUpdate,
  renderGroup,
  sharedUniformGroup,
  texture as textureNode,
  uniform,
  uniformArray as objectUniformArray,
} from "three/tsl";

import { ownDepthSampleCount } from "../depth-sample-count";

import { markMaterialPropertyRead } from "./draw-refresh";

/**
 * The world's shading inputs that every chunk material (and the far layer,
 * entities, effects) reads alike: fog, sky, sun, shadows, water, wind,
 * clock. One shared group, so they live in one uniform buffer per render
 * context, written once a render instead of once a draw. A shared group's
 * buffer is uploaded only when its version moves, so it updates per render
 * (as three's own `renderGroup`): without one it would hold its first
 * values for good.
 */
export const worldShadingGroup = /*@__PURE__*/ sharedUniformGroup(
  "voxelizeWorld",
  0,
  NodeUpdateType.RENDER,
);

/**
 * The TSL type a uniform of value `T` takes in shading code. A `Color`
 * uniform is built as `color` and generates as a vec3; typing it as one
 * lets colours mix with the vectors they are lit by.
 */
export type UniformTypeOf<T> = T extends Color
  ? "vec3"
  : T extends Matrix4
    ? "mat4"
    : T extends Matrix3
      ? "mat3"
      : T extends Vector4
        ? "vec4"
        : T extends Vector3
          ? "vec3"
          : T extends Vector2
            ? "vec2"
            : T extends number
              ? "float"
              : never;

/** Number literals widen: a uniform made from `100` holds any number. */
type Widen<T> = T extends number ? number : T;

export type ValueUniform<T> = UniformNode<UniformTypeOf<T>, Widen<T>>;

/** A uniform owned by one material or object (per-draw group). */
export function ownUniform<T extends number | Vector2 | Vector3 | Vector4 | Color | Matrix3 | Matrix4>(
  value: T,
  type?: "int" | "uint",
): ValueUniform<T> {
  const make = uniform as unknown as (value: T, type?: string) => unknown;
  return make(value, type) as ValueUniform<T>;
}

/**
 * A uniform that holds for one render pass, in three's shared `render`
 * group (beside the camera's): one buffer for every draw, uploaded once a
 * render. A value changed mid-render must move the group on
 * (`renderGroup.needsUpdate = true`) to reach the draws after it.
 */
export function passUniform<T extends number | Vector2 | Vector3 | Vector4 | Color | Matrix3 | Matrix4>(
  value: T,
  type?: "int" | "uint",
): ValueUniform<T> {
  const node = ownUniform(value, type);
  node.setGroup(renderGroup);
  return node;
}

/**
 * A world-wide uniform. The node is the value's home: `node.value` is what
 * the CPU writes, exactly as the `{ value }` records it replaces.
 */
export function worldUniform<T extends number | Vector2 | Vector3 | Vector4 | Color | Matrix3 | Matrix4>(
  value: T,
  type?: "int" | "uint",
): ValueUniform<T> {
  const node = ownUniform(value, type);
  node.setGroup(worldShadingGroup);
  return node;
}

/**
 * A uniform array of world-wide data (light cones, the clustered lights'
 * air members, the biome and pigment tables, the sway table), in the
 * world's group: written once a render. In TSL's default group, the
 * object's, three writes the whole array again for every draw that reads
 * it, unchanged or not: ~600 writes a frame over a large world's chunk
 * draws.
 * Its values must hold still within a render, as every world uniform's do.
 */
export const uniformArray: typeof objectUniformArray = (values, nodeType) => {
  const node = objectUniformArray(values, nodeType);
  node.setGroup(worldShadingGroup);
  return node;
};

/** What kind of texture a slot will hold, which fixes its binding type. */
export type TextureSlotKind =
  | "color"
  | "depth"
  | "float"
  | "uint";

/**
 * How the textures a slot will hold are read: texel by texel (nearest both
 * ways, as every data texture and atlas), or filtered between them. three
 * writes the first as loads and the second as samples, by the texture a slot
 * holds while the program builds: two programs, and each stays as built.
 */
export type TextureSlotRead = "texels" | "filtered";

const placeholders = new Map<TextureSlotKind, Texture>();

/** A new 1x1 texture of `kind`, white (colour) or zero. */
function makeStandIn(
  kind: TextureSlotKind,
  read: TextureSlotRead = "texels",
): Texture {
  let texture: Texture;
  switch (kind) {
    case "depth": {
      // Single-sample whatever target is bound when it first binds.
      texture = ownDepthSampleCount(new DepthTexture(1, 1), 0);
      break;
    }
    case "float": {
      texture = new DataTexture(
        new Float32Array(4),
        1,
        1,
        RGBAFormat,
        FloatType,
      );
      break;
    }
    case "uint": {
      texture = new DataTexture(
        new Uint32Array(1),
        1,
        1,
        RedIntegerFormat,
        UnsignedIntType,
      );
      break;
    }
    default: {
      texture = new DataTexture(
        new Uint8Array([255, 255, 255, 255]),
        1,
        1,
        RGBAFormat,
        UnsignedByteType,
      );
    }
  }
  const filter = read === "filtered" ? LinearFilter : NearestFilter;
  texture.minFilter = filter;
  texture.magFilter = filter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  texture.name = `voxelize-placeholder-${kind}`;
  return texture;
}

/**
 * A 1x1 stand-in of the right kind for a texture that comes later, shared
 * by every caller of a kind (a material's map before its atlas). A binding's
 * type is fixed when its shader is built, so a depth input has to start
 * with a depth texture, an integer input with an integer one. A texture
 * slot never holds this one: it has its own ({@link slotStandIn}).
 */
export function placeholderTexture(kind: TextureSlotKind): Texture {
  const cached = placeholders.get(kind);
  if (cached) return cached;
  const texture = makeStandIn(kind);
  placeholders.set(kind, texture);
  return texture;
}

/** Each texture slot's own stand-in, by its node. */
const standIns = new WeakMap<object, Texture>();

/**
 * The texture `slot` (a {@link textureSlot}) holds while it has none of its
 * own: its own 1x1 stand-in of its kind, never another slot's. Point a slot
 * whose texture went away back at this, not at {@link placeholderTexture}.
 */
export function slotStandIn(slot: object): Texture {
  const standIn = standIns.get(slot);
  if (!standIn) throw new Error("not a texture slot (textureSlot)");
  return standIn;
}

/**
 * A texture input whose texture can be swapped at runtime (`node.value =
 * texture`), starting from `initial` or the slot's own stand-in of `kind`
 * ({@link slotStandIn}).
 *
 * No two slots ever hold one stand-in. three's WGSL builder works out a
 * texture's size once per shader and texture object
 * (`WGSLNodeBuilder.generateTextureDimension` caches the
 * `textureDimensions(...)` it emits by the texture, not the binding), and a
 * slot read without filtering (a nearest-filtered or integer texture) is
 * loaded at its uv times that size. Two slots holding one shared
 * placeholder when a program built therefore loaded the second with the
 * first's size for good: clear ice read its glass layer (screen-sized) with
 * the translucent shadow atlas's size (1x1 wherever the coloured sun layer
 * is off), so every pixel loaded texel (0, 0), found no thickness and drew
 * the ice with no tint.
 *
 * `read` says how the textures that come later filter ({@link
 * TextureSlotRead}); the stand-in filters alike. A slot for a filtered
 * texture that began with a nearest stand-in gave every shader reading it
 * two programs: whatever a load warmup built before the texture came never
 * drew, and the right one was built again in view (the water's, the largest
 * of a world, left the picture without water until it was ready).
 */
export function textureSlot(
  kind: TextureSlotKind,
  initial?: Texture | null,
  read: TextureSlotRead = "texels",
) {
  const standIn = makeStandIn(kind, read);
  const node = textureNode(initial ?? standIn);
  standIns.set(node, standIn);
  // A slot is its own binding: merged by texture (three's default), every
  // slot still holding one placeholder would bind as one, and the shadow
  // maps assigned later would all read the first.
  node.mergeable = false;
  // A slot's textures are data and atlases, never offset or repeated: with
  // three's default every sample of it would transform its uv by the
  // texture matrix, a mat3 uniform rewritten per draw (seven or more per
  // chunk draw). Its samples are clones (`sample`, `load`), and three's
  // `TextureNode.clone` drops the flag, so every clone carries it on here
  // (a host whose three is patched to keep it loses nothing).
  return withoutTextureMatrix(node);
}

/** Turns off `node`'s texture matrix, and that of every clone made of it. */
function withoutTextureMatrix<T extends { updateMatrix: boolean; clone(): T }>(
  node: T,
): T {
  node.updateMatrix = false;
  const clone = node.clone.bind(node);
  node.clone = () => withoutTextureMatrix(clone());
  return node;
}

/*
 * Material families with one graph.
 *
 * three keys a node material's graph by the identity of the nodes the
 * material holds (`NodeMaterial.customProgramCacheKey` hashes each node
 * property's id). A family whose every material makes its own uniform nodes
 * (one material per creature variant, say) therefore builds one graph per
 * material, each the same shader: hundreds of builds at load and one more
 * for every variant met in play. Instead, such a family keeps its inputs as
 * plain values on the material and reads them per draw, from nodes made
 * while the graph builds (`materialValue`, `materialTexture`); three's own
 * `map` and `color` work the same way.
 */

/**
 * A texture the drawn material holds in `property`, of `kind`: built from
 * the building material's texture and re-pointed before each draw at the
 * drawn one's. Call it while the graph builds (inside a setup method).
 * Use "gradient" for colour slots that can later receive a mipmapped map.
 */
export function materialTexture(
  kind: TextureSlotKind,
  material: object,
  property: string,
  sampling: "auto" | "gradient" = "auto",
) {
  const own = (owner: object) =>
    ((owner as Record<string, unknown>)[property] as Texture | null) ?? null;
  const node = textureSlot(kind, own(material));
  const standIn = slotStandIn(node);
  // WebGPU compiles a nearest-only binding to textureLoad, discarding
  // gradients even after a filtered map replaces the original. Build
  // with this slot's own filterable texel. The draw below still binds the
  // actual map and its sampler, including nearest-only pixel art.
  if (
    sampling === "gradient" &&
    kind === "color" &&
    node.value.minFilter === NearestFilter &&
    node.value.magFilter === NearestFilter
  ) {
    standIn.magFilter = LinearFilter;
    node.value = standIn;
  }
  const read = (owner: object) => own(owner) ?? standIn;
  const repoint = OnObjectUpdate(({ material: drawn }) => {
    if (drawn) node.value = read(drawn);
  });
  // It reads nothing but this property: a draw can skip it while the
  // property holds the texture it last bound (`narrowRefresh`).
  markMaterialPropertyRead(repoint, property);
  return node;
}

/**
 * The node a material whose inputs are plain values holds. three re-uploads
 * a node material's bindings each draw only while the material holds a node
 * of its own (`NodeMaterialObserver.containsNode`), and otherwise only when
 * one of three's own material properties changes; every material of a
 * family shares this one, so it keeps their one graph.
 */
export const perDrawInputs = /*@__PURE__*/ float(0);
