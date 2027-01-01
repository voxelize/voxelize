import {
  abs,
  attribute,
  batchColor,
  cameraPosition,
  ceil,
  clamp,
  cross,
  dFdx,
  dFdy,
  Discard,
  dot,
  exp,
  float,
  floor,
  Fn,
  frontFacing,
  If,
  int,
  ivec2,
  length,
  max,
  min,
  mix,
  normalize,
  positionWorld,
  pow,
  reflect,
  select,
  sign,
  smoothstep,
  step,
  texture,
  uint,
  uvec2,
  varying,
  vec2,
  vec3,
  vec4,
} from "three/tsl";
import {
  Color,
  DoubleSide,
  NodeMaterial,
  type Texture,
  Vector2,
  Vector4,
} from "three/webgpu";

import {
  FAR_FLUID_LAYER,
  FAR_LAYER_SIZE,
  FAR_TINTED_LAYER,
  FAR_WALL_LAYER,
} from "../far-terrain-materials";
import { FAR_FACE_KIND, FAR_NO_WATER } from "../far-terrain-mesh";
import type { SurfaceWeatherUniforms } from "../surface-weather";
import { WATER_OPTICS } from "../water-optics";

import type { ChunkUniforms, ShaderLightingUniforms } from "./chunk-uniforms";
import { farSeam } from "./far-seam";
import { farStrataShade, type FarTerrainStrata } from "./far-strata";
import { shadeSkyTint } from "./shade-tint";
import { skyFog, skyGlow, type SkyFogInputs } from "./sky-fog";
import { surfaceWeather } from "./surface-weather";
import type {
  BoolNode,
  FloatNode,
  UVec2Node,
  Vec2Node,
  Vec3Node,
  Vec4Node,
} from "./types";
import { ownUniform, textureSlot } from "./uniforms";

/**
 * Everything the far layer reads from the world: the chunks' sky fog and
 * daylight, their seam (written by the far layer), their weather, and the
 * chunk water's sky and tint.
 */
export type FarTerrainSharedUniforms = {
  /** Same construction-time choice as the chunk program. */
  readonly hardSeam?: boolean;
} & SkyFogInputs &
  SurfaceWeatherUniforms &
  Pick<
    ChunkUniforms,
    | "sunlightIntensity"
    | "minLightLevel"
    | "baseAmbient"
    | "faceShades"
    | "farCoverMask"
    | "farCover"
    | "farSeam"
  > &
  Pick<
    ShaderLightingUniforms,
    | "sunDirection"
    | "sunColor"
    | "ambientColor"
    | "skyTopColor"
    | "skyMiddleColor"
    | "waterFresnelStrength"
    | "waterTint"
    | "waterLookMirror"
    | "celestialDirection"
    | "directSunlight"
  >;

/**
 * The chunk fragment's daylight terms for an open face in full sun (no
 * shadow, no occlusion, no block light), as the numbers both shaders use.
 * The chunk material (chunk-material.ts) is the source of truth;
 * far-terrain.test.ts reads both and fails when either side changes alone.
 */
export const CHUNK_DAYLIGHT = {
  /** `max(rawNdotL * 0.85 + 0.15, 0)`: the wrapped sun. */
  sunWrap: { scale: 0.85, bias: 0.15 },
  /** `smoothstep(0.75, 0.95, texLuma)`: how bright a texture counts as. */
  brightTexture: { from: 0.75, to: 0.95 },
  /** `mix(1, 0.7, isBrightTex)`: the sun a bright texture keeps. */
  brightTextureSun: 0.7,
  /** `ambientColor * 0.4`: the sky ambient a face looking down gets. */
  groundAmbient: 0.4,
  /** `mix(0.72, 1, shadow)`: the sky ambient a shaded face keeps. */
  shadedAmbient: 0.72,
  /** `ambientColor * 0.04 * (1 - shadow)`: light bounced into shade. */
  bounce: 0.04,
  /** `vec3(0.025, 0.03, 0.04) * sunVisibility`: starlight under open sky. */
  starlight: [0.025, 0.03, 0.04],
  /** Daylight white balance. */
  daylightBalance: [1, 1, 1],
  /** The ACES fit `(x (2.51 x + 0.03)) / (x (2.43 x + 0.59) + 0.14)`. */
  toneMap: { a: 2.51, b: 0.03, c: 2.43, d: 0.59, e: 0.14 },
} as const;

/**
 * The chunk water's Fresnel on a top face, as the numbers both shaders use;
 * far-terrain.test.ts fails when either side changes alone.
 */
export const CHUNK_WATER_FRESNEL = { base: 0.04, max: 0.56 };

/**
 * How much of its tint the chunk water's colour takes with distance, on a
 * top face where the vertical term is 0: `near` up close, toward `far` as
 * `1 - exp(-distance * perBlock)` grows, scaled by `reach`.
 */
export const CHUNK_WATER_TINT = {
  near: 0.1,
  far: 0.28,
  perBlock: 0.008,
  reach: 0.72,
} as const;

/** What a crown's inside keeps of the light on its leaves. */
const FAR_CROWN_INSIDE = 0.75;

/**
 * How a crown's leaves lose the sun with depth below its top: the share lit
 * falls off over `depth` blocks toward `floor`, measured against generated
 * trees in loaded chunks at the same pose.
 */
const FAR_CROWN_SUN = { depth: 8, floor: 0.35 } as const;

/**
 * What a sea floor's own cover (seagrass, kelp, the gravel and clay patches,
 * the shade between them) leaves of its bare top's colour: over a polar
 * bay and a sea lagoon the loaded floor, drawn without its water, averaged
 * 0.68 of the sand top the far layer paints it with, lit alike.
 */
const FAR_SEABED_COVER = 0.68;

const FAR_SHADOW_SOFT = 1.5;
const FAR_SHADOW_BIAS = 1;
const FAR_SEA_MIN_DEPTH = 0.25;

/** `seaLevel` of a world with no far water. */
export const FAR_NO_SEA = -1e9;

/**
 * The depth the far water plane writes: behind every far surface, so the
 * sea floor under it always draws over it, whichever is drawn first, and
 * still in front of the sky.
 */
const FAR_SEA_PLANE_DEPTH = 0.999999;

/**
 * Blocks of water a far lake or river is drawn over: the tiles carry its
 * surface, not its bed. A lake wide enough to be seen from afar is six to
 * eight deep; the rest is what its weedy bed hides of itself.
 */
const FAR_FRESH_DEPTH = 9;

/**
 * What a lake's own cover (seagrass, eelgrass, leaf litter: over a third of
 * a swamp lake's bed by count) leaves of its bare bed's colour, set
 * against loaded lake water over the same pixels.
 */
const FAR_LAKE_BED_COVER = 0.3;

/** A floating cover's lower spray of leaves: where it lies, and its shade. */
const FAR_PAD_SHIFT = [0.41, 0.63] as const;
const FAR_PAD_UNDER_SHADE = 0.5;

/** Blocks down a far lake's side that are still its surface (see the land shader). */
const FAR_FLUID_RIM = 0.2;

/** Blocks under the far plane a view ray's cover is asked at again. */
const FAR_SEA_ENTRY_SINK = 0.25;

const DOWNWELLING = vec3(
  WATER_OPTICS.downwellingExtinction.red,
  WATER_OPTICS.downwellingExtinction.green,
  WATER_OPTICS.downwellingExtinction.blue,
);

/** The far layer's own uniforms, written by `FarTerrain`. */
export function createFarTerrainUniforms(textures: {
  layers: Texture;
  materials: Texture;
  shadow: Texture;
  depth: Texture;
  look: Texture;
}) {
  const layers = texture(textures.layers);
  layers.mergeable = false;
  layers.updateMatrix = false;
  return {
    /** The block faces' 16x16 texels, one layer each. */
    layers,
    /** Per class: three texels of layer codes and cover shares. */
    materials: textureSlot("float", textures.materials),
    /** Per texel, the height the sun's line through the far land stands at. */
    shadowMap: textureSlot("float", textures.shadow),
    /** (origin x, origin z, blocks per texel, texels); texels 0 for none. */
    shadowWindow: ownUniform(new Vector4(0, 0, 1, 0)),
    /** Per texel, the sea's depth under the far water plane (/ DEPTH_RANGE). */
    depthMap: textureSlot("float", textures.depth),
    depthWindow: ownUniform(new Vector4(0, 0, 1, 1)),
    /** Per texel of the depth map's window, the water's regional look
     * (premultiplied RGBA, a chunk's `waterTints` encoding). */
    lookMap: textureSlot("float", textures.look),
    /** Past this far from `ringCenter` the layer draws nothing. */
    ringOuter: ownUniform(0),
    ringCenter: ownUniform(new Vector2()),
    /** The outer band (start, end) across which the layer thins into the fog. */
    farEdge: ownUniform(new Vector2(Infinity, Infinity)),
    seabedColor: ownUniform(new Color()),
    waterColor: ownUniform(new Color()),
    /**
     * The mean of the water block's own texture (linear): what turned water
     * takes its brightness from, as the chunk water does from its texture.
     * `waterColor` until the materials name a fluid.
     */
    waterTexture: ownUniform(new Color()),
    /** The far water plane's y; far below any land where there is none. */
    seaLevel: ownUniform(FAR_NO_SEA),
    /**
     * How far under the top of its top block water's surface lies: a lake's
     * level is its water top (a whole block) less this.
     */
    waterDip: ownUniform(0.125),
  };
}

export type FarTerrainUniforms = ReturnType<typeof createFarTerrainUniforms>;

/** Shading every far-layer surface shares. */
function farCommon(shared: FarTerrainSharedUniforms, u: FarTerrainUniforms) {
  const seam = farSeam(shared);
  const fog = skyFog(shared);
  const D = CHUNK_DAYLIGHT;

  /** Whether a chunk draws real terrain over a world xz. */
  const isCovered = (xz: Vec2Node): BoolNode => {
    const texel = seam.texelAt(xz);
    return seam.isInside(texel).and(seam.hard(texel).greaterThan(0.5));
  };

  /** Hide past the reach, measured from the viewer the tiles were picked
   * around. Returns the horizontal distance from the ring's centre. */
  const reachDiscard = (p: Vec3Node): FloatNode => {
    const horizontal = length(p.xz.sub(u.ringCenter)).toVar("farHorizontal");
    Discard(horizontal.greaterThanEqual(u.ringOuter));
    return horizontal;
  };

  /**
   * Hide under every chunk that draws real terrain, except the pixels the
   * chunk's outer half yields across the seam band (far-seam.ts). `xz` is
   * where the surface is asked about: its own position, or for an upright
   * face half a block into the column it belongs to (`landCoverDiscard`).
   */
  const hideUnderChunks = (xz: Vec2Node) => {
    const texel = seam.texelAt(xz).toVar("farTexel");
    If(seam.isInside(texel).and(seam.hard(texel).greaterThan(0.5)), () => {
      if (shared.hardSeam) {
        Discard();
        return;
      }
      Discard(
        shared.farSeam
          .lessThanEqual(0)
          .or(seam.weight(texel).greaterThan(seam.dither())),
      );
    });
  };

  /** A level surface's cover rule: under the chunks, and past the reach. */
  const coverDiscard = (p: Vec3Node): FloatNode => {
    hideUnderChunks(p.xz);
    return reachDiscard(p);
  };

  /**
   * The land's cover rule. A wall, a skirt or a crown's side can stand
   * exactly on the line a chunk ends on, where its own position belongs to
   * the chunk on either side by the last bit of a float: it is asked about
   * half a block behind its face (`outward` is its geometric normal), in
   * the column it belongs to, so it draws exactly when that column does. A
   * seam ({@link FAR_FACE_KIND.seam}) belongs to both its columns and draws
   * only where the chunks cover one and not the other: the loaded edge.
   */
  const landCoverDiscard = (
    p: Vec3Node,
    outward: Vec3Node,
    isSeam: BoolNode,
  ): FloatNode => {
    const across = vec2(
      select(abs(outward.x).greaterThan(0.5), sign(outward.x), float(0)),
      select(abs(outward.z).greaterThan(0.5), sign(outward.z), float(0)),
    )
      .mul(0.5)
      .toVar("farAcross");
    If(isSeam, () => {
      const ahead = select(isCovered(p.xz.add(across)), float(1), float(0));
      const behind = select(isCovered(p.xz.sub(across)), float(1), float(0));
      Discard(abs(ahead.sub(behind)).lessThan(0.5));
    }).Else(() => {
      hideUnderChunks(p.xz.sub(across));
    });
    return reachDiscard(p);
  };

  /**
   * The sun on a point as the far land and canopy toward the sun let it
   * through (far-terrain-shadow): 1 above the shadow line over its texel,
   * 0 below it, softened across a couple of blocks since a texel is eight.
   */
  const terrainSun = (p: Vec3Node): FloatNode => {
    const w = u.shadowWindow;
    const uv = p.xz.sub(w.xy).div(w.z.mul(w.w));
    const isInside = uv.x
      .greaterThanEqual(0)
      .and(uv.y.greaterThanEqual(0))
      .and(uv.x.lessThanEqual(1))
      .and(uv.y.lessThanEqual(1));
    const line = u.shadowMap.sample(uv).level(float(0)).r;
    const lit = smoothstep(
      line.sub(FAR_SHADOW_SOFT),
      line.add(FAR_SHADOW_SOFT),
      p.y.add(FAR_SHADOW_BIAS),
    );
    return select(w.w.greaterThan(0).and(isInside), lit, float(1));
  };

  /**
   * Light an albedo as the chunk material lights an open face in sun
   * ({@link CHUNK_DAYLIGHT}), with `occlusion` where the chunks have their
   * vertex occlusion and `shadow` (1 lit, 0 shaded) where they have their
   * cascades: a shaded face loses the sun and keeps `shadedAmbient` of the
   * sky, plus the bounce. Returns the light.
   */
  const daylight = (
    albedo: Vec3Node,
    normal: Vec3Node,
    occlusion: FloatNode,
    shadow: FloatNode,
  ): Vec3Node => {
    const ndotl = max(
      dot(normal, shared.sunDirection).mul(D.sunWrap.scale).add(D.sunWrap.bias),
      0,
    );
    const brightTexture = smoothstep(
      D.brightTexture.from,
      D.brightTexture.to,
      dot(albedo, vec3(0.2126, 0.7152, 0.0722)),
    );
    const sun = shared.sunColor
      .mul(ndotl)
      .mul(shadow)
      .mul(shared.sunlightIntensity)
      .mul(mix(1, D.brightTextureSun, brightTexture));
    const hemisphere = normal.y.mul(0.5).add(0.5);
    const skyAmbient = mix(
      shared.ambientColor.mul(D.groundAmbient),
      shared.ambientColor,
      hemisphere,
    )
      .mul(mix(D.shadedAmbient, 1, shadow))
      .mul(
        shadeSkyTint(
          shared.skyTopColor,
          shared.sunlightIntensity,
          shadow,
          float(1),
        ),
      );
    const bounce = shared.ambientColor
      .mul(D.bounce)
      .mul(shadow.oneMinus())
      .mul(shared.sunlightIntensity);
    const ambientFloor = max(shared.minLightLevel.add(shared.baseAmbient), 0);
    const globalAmbient = vec3(...D.starlight).add(
      shared.ambientColor.mul(ambientFloor),
    );
    const a = abs(normal);
    const weights = a.div(max(a.x.add(a.y).add(a.z), 0.0001));
    const verticalShade = select(
      normal.y.greaterThan(0),
      shared.faceShades.w,
      shared.faceShades.z,
    );
    const faceShade = weights.x
      .mul(shared.faceShades.x)
      .add(weights.z.mul(shared.faceShades.y))
      .add(weights.y.mul(verticalShade));
    const light = skyAmbient
      .add(sun)
      .add(bounce)
      .add(globalAmbient)
      .mul(vec3(...D.daylightBalance))
      .mul(occlusion)
      .mul(faceShade)
      .toVar("farLight");
    const { a: ta, b: tb, c: tc, d: td, e: te } = D.toneMap;
    const mapped = light
      .mul(light.mul(ta).add(tb))
      .div(light.mul(light.mul(tc).add(td)).add(te));
    return max(mapped, vec3(ambientFloor).mul(faceShade));
  };

  /**
   * The chunks' sky fog on a lit colour, then the layer thinning into it
   * across the outer `farEdge` band, then the camera's water.
   */
  const fogged = (
    color: Vec3Node,
    p: Vec3Node,
    horizontal: FloatNode,
  ): Vec3Node => {
    const ray = normalize(p.sub(cameraPosition));
    const dry = shared.cameraSubmersion.oneMinus();
    const { all, mist } = fog.fogShare(p);
    const sky = fog.haze(color, ray, all.mul(dry), true, mist && mist.mul(dry));
    const edged = fog.haze(
      sky,
      ray,
      smoothstep(u.farEdge.x, u.farEdge.y, horizontal).mul(dry),
    );
    return fog.underwater(edged, p);
  };

  return {
    seam,
    isCovered,
    coverDiscard,
    landCoverDiscard,
    terrainSun,
    daylight,
    fogged,
  };
}

/** Integer hash of a cell, 0..1, exact at any coordinate. */
const coverHash = (cell: Vec2Node): FloatNode => {
  const q = uvec2(ivec2(floor(cell)) as never) as unknown as UVec2Node;
  const h0 = q.x.mul(uint(0x8da6b343)).bitXor(q.y.mul(uint(0xd8163841)));
  const h1 = h0.bitXor(h0.shiftRight(uint(13))).mul(uint(0x5bd1e995));
  const h2 = h1.bitXor(h1.shiftRight(uint(15)));
  return float(h2.bitAnd(uint(0xffffff))).div(16777216);
};

/**
 * The land: each face's block picked from the class table by what the
 * face is (a top picks one of its flat covers per cell, a wall shows the
 * strata down from its column's ground, a crown its leaves), with the
 * climate tint on the faces that take it. A cell of `step` blocks wears
 * its block's 16 texels across the whole cell, as one big block: a cell
 * subtends about the same angle at every level (far-terrain-lod), so the
 * texels stay a pixel or two wide out to the reach instead of filtering
 * down to the face's mean, and the distant land keeps its pixel grain.
 */
export function createFarLandMaterial(
  shared: FarTerrainSharedUniforms,
  u: FarTerrainUniforms,
  strata?: Required<FarTerrainStrata>,
  wallSpan = 0,
  wallPanels = 1,
  hasTopMaps = false,
): NodeMaterial {
  const common = farCommon(shared, u);
  const sea = farSea(shared, u, common);
  const weather = surfaceWeather(shared);

  const material = new NodeMaterial();
  material.name = "far-terrain-land";
  material.side = DoubleSide;
  material.fog = false;
  material.lights = false;

  // The integer attributes arrive as integers; the shading wants floats.
  const farMaterial = varying(
    attribute("aFarMaterial", "vec4"),
    "vFarMaterial",
  );
  farMaterial.setInterpolation("flat");
  const farColumn = varying(attribute("aFarColumn", "vec2"), "vFarColumn");
  farColumn.setInterpolation("flat");
  const farTint = varying(attribute("aFarTint", "vec4"), "vFarTint");
  farTint.setInterpolation("flat");

  material.fragmentNode = Fn((builder) => {
    // The tile's fade, from its instance colour (far-terrain-batch): its
    // opacity, and whether it is the one dissolving in.
    const object = builder.object as { _colorsTexture?: unknown };
    const fade = object._colorsTexture
      ? (batchColor as unknown as Vec4Node)
      : vec4(1, 1, 1, 1);
    const fadeOpacity = fade.r;
    const isFadingIn = fade.g.greaterThan(0.5);
    // A tile dissolving in draws the pixels under its opacity; one
    // dissolving out the rest, so a swap never shows both or neither.
    const fadeDither = common.seam.dither();
    Discard(
      select(
        isFadingIn,
        fadeDither.greaterThanEqual(fadeOpacity),
        fadeDither.lessThan(fadeOpacity.oneMinus()),
      ),
    );
    const p = positionWorld.toVar("farP");

    const faceNormal = normalize(cross(dFdx(p), dFdy(p))).toVar("farNormal");
    If(dot(faceNormal, cameraPosition.sub(p)).lessThan(0), () => {
      faceNormal.assign(faceNormal.negate());
    });
    const normal = faceNormal;

    const cls = int(farMaterial.x.add(0.5));
    const kind = int(farMaterial.y.add(0.5)).toVar("farKind");
    const isSeam = kind
      .equal(FAR_FACE_KIND.seam)
      .or(kind.equal(FAR_FACE_KIND.crownSeam));
    // The water this face lies under: the fresh water standing over its
    // column, a lake's or a river's, when it carries one (far-terrain-mesh;
    // crowns and trunks carry their canopy there instead), else the sea.
    const hasFreshWater = farColumn.y
      .greaterThan(FAR_NO_WATER + 1)
      .and(
        kind
          .equal(FAR_FACE_KIND.top)
          .or(kind.equal(FAR_FACE_KIND.wall))
          .or(kind.equal(FAR_FACE_KIND.bottom))
          .or(kind.equal(FAR_FACE_KIND.seam)),
      );
    const waterLevel = select(
      hasFreshWater,
      farColumn.y.sub(u.waterDip),
      u.seaLevel,
    ).toVar("farWaterLevel");
    // The face's own normal, whichever side of it is seen.
    const outward = select(frontFacing, normal, normal.negate());
    const horizontal = common.landCoverDiscard(p, outward, isSeam);
    const row = (column: number) =>
      u.materials.load(ivec2(column, cls)) as unknown as Vec4Node;
    const m0 = row(0).toVar("farM0");
    const m1 = row(1).toVar("farM1");
    const m2 = row(2).toVar("farM2");
    const tint = farTint.rgb.mul(1 / 128);

    // In cells, a wall's rows counted down from its column's ground so the
    // top cell's side starts at the ground, as a block's does.
    const cellStep = max(farTint.a, 1).toVar("farStep");
    const c = vec3(p.x, p.y.sub(farColumn.x), p.z)
      .div(cellStep)
      .toVar("farCell");
    const isFlat = abs(normal.y).greaterThan(0.5);
    // The chunk mesher's face orientation (greedyFaceUv), unwrapped.
    const uv = select(
      isFlat,
      select(
        normal.y.greaterThan(0),
        vec2(c.x.negate(), c.z),
        vec2(c.x, c.z.negate()),
      ),
      select(
        abs(normal.x).greaterThan(0.5),
        vec2(select(normal.x.greaterThan(0), c.z.negate(), c.z), c.y),
        vec2(select(normal.z.greaterThan(0), c.x, c.x.negate()), c.y),
      ),
    ).toVar("farUv");
    // Derivatives up front, in uniform control flow: every branch below
    // samples with them.
    const dx = dFdx(uv).toVar("farDx");
    const dy = dFdy(uv).toVar("farDy");
    const blockFootprint = max(length(dFdx(p)), length(dFdy(p))).toVar(
      "farBlockFootprint",
    );
    const uvFootprint = max(length(dx), length(dy)).toVar("farUvFootprint");

    // `scale` 1 wears the face across the whole cell; the cell's size in
    // blocks tiles it block by block.
    const layerTexel = (
      flagged: FloatNode,
      scale: FloatNode | number = 1,
    ): Vec4Node => {
      const code = select(
        flagged.greaterThanEqual(FAR_FLUID_LAYER),
        flagged.sub(FAR_FLUID_LAYER),
        flagged,
      );
      const isTinted = code.greaterThanEqual(FAR_TINTED_LAYER);
      const layer = select(isTinted, code.sub(FAR_TINTED_LAYER), code);
      const texel = u.layers
        .sample(uv.mul(scale))
        .depth(int(max(layer, 0)))
        .grad(dx.mul(scale), dy.mul(scale)) as unknown as Vec4Node;
      return vec4(select(isTinted, texel.rgb.mul(tint), texel.rgb), texel.a);
    };
    const layerColor = (code: FloatNode): Vec3Node => layerTexel(code).rgb;

    // No extra shade path, samples or uniforms unless the world opts in.
    const selfLight = wallSpan ? float(0).toVar("farSelfLight") : null;
    const albedo = vec3(0).toVar("farAlbedo");
    const shadow = float(1).toVar("farShadow");
    const blockTop = () => {
      // Flat covers are whole cells of their own, chosen per cell. Once a
      // cell shrinks under a couple of pixels the choice would sparkle, so
      // the covers blend in by share instead.
      const choice = coverHash(c.xz);
      const code = select(
        choice.lessThan(m1.x),
        m0.y,
        select(
          choice.lessThan(m1.y),
          m0.z,
          select(choice.lessThan(m1.z), m0.w, m0.x),
        ),
      );
      albedo.assign(layerColor(code));
      // Under water too: patches chosen cell by cell are a floor of pepper
      // through it, where the loaded floor's lie in beds.
      const blend = max(
        smoothstep(0.35, 0.8, uvFootprint),
        step(p.y, waterLevel),
      );
      If(blend.greaterThan(0), () => {
        const mixed = layerColor(m0.x).mul(m1.z.oneMinus()).toVar("farMixed");
        If(m1.x.greaterThan(0), () => {
          mixed.addAssign(layerColor(m0.y).mul(m1.x));
        });
        If(m1.y.greaterThan(m1.x), () => {
          mixed.addAssign(layerColor(m0.z).mul(m1.y.sub(m1.x)));
        });
        If(m1.z.greaterThan(m1.y), () => {
          mixed.addAssign(layerColor(m0.w).mul(m1.z.sub(m1.y)));
        });
        albedo.assign(mix(albedo, mixed, blend));
      });
    };
    If(kind.equal(FAR_FACE_KIND.top), () => {
      if (hasTopMaps && selfLight) {
        // The image replaces all flat covers. One filtered sample,
        // aligned to the same world origin across tile boundaries.
        If(m0.y.lessThan(-1), () => {
          const layer = m0.y.negate().sub(2);
          const top = layerTexel(layer, cellStep.div(wallSpan)).toVar("farTop");
          albedo.assign(top.rgb);
          selfLight.assign(top.a);
        }).Else(blockTop);
      } else {
        blockTop();
      }
    })
      .ElseIf(
        kind.equal(FAR_FACE_KIND.crown).or(kind.equal(FAR_FACE_KIND.crownSeam)),
        () => {
          // A crown's class is its species': leaves on every face, see-through
          // where the leaves are. Through a gap shows the crown's far side
          // from within, in the canopy's own shade, and through a gap there
          // whatever stands behind the tree, as through a leaf block's gaps.
          const leaves = layerTexel(m0.x).toVar("farLeaves");
          // A gap under a few pixels wide winks in and out as the view
          // moves, so the cut eases off as the texels shrink and the gap
          // shows its shade.
          const texelFootprint = uvFootprint.mul(FAR_LAYER_SIZE);
          Discard(
            leaves.a.lessThan(
              smoothstep(0.3, 0.6, texelFootprint).oneMinus().mul(0.5),
            ),
          );
          // A seam through a crown is its outside from either side.
          If(frontFacing.or(kind.equal(FAR_FACE_KIND.crownSeam)), () => {
            albedo.assign(leaves.rgb);
            // The sun on a crown's outer leaves, as the leaves above let it
            // through: the chunks' cascades shade a canopy's lower leaves and
            // its underside wholly. Each block is lit or shaded on its own,
            // dappled, until blocks shrink under a few pixels and take the
            // share lit instead.
            const depth = max(farColumn.y.sub(p.y), 0);
            const lit = mix(
              FAR_CROWN_SUN.floor,
              1,
              exp(depth.negate().div(FAR_CROWN_SUN.depth)),
            );
            const block = floor(p.sub(normal.mul(0.5)));
            const dapple = step(
              coverHash(
                vec2(
                  block.x.add(block.y.mul(31)),
                  block.z.sub(block.y.mul(17)),
                ),
              ),
              lit,
            );
            shadow.assign(
              select(
                normal.y.lessThan(-0.5),
                float(0),
                mix(dapple, lit, smoothstep(0.25, 0.5, blockFootprint)),
              ),
            );
          }).Else(() => {
            albedo.assign(leaves.rgb.mul(FAR_CROWN_INSIDE));
            shadow.assign(0);
          });
        },
      )
      .ElseIf(kind.equal(FAR_FACE_KIND.afloat), () => {
        // What floats on the water (a pond's lily pads), block by block as
        // the loaded water wears it, the water showing between its leaves.
        // Leaf by leaf up close; once a leaf is under a few pixels it would
        // wink out whole, so it keeps its share of the pixels instead.
        const soften = smoothstep(
          0.3,
          0.6,
          uvFootprint.mul(cellStep).mul(FAR_LAYER_SIZE),
        );
        const leafOf = (texel: Vec4Node): FloatNode =>
          mix(step(0.5, texel.a), texel.a, soften);
        // The loaded pad is a mat: its leaves lie over a second, lower
        // spray of them in their shade. The same face again, turned a
        // quarter and shifted, darker, under the first.
        const under = (
          u.layers
            .sample(
              vec2(uv.y, uv.x.negate())
                .mul(cellStep)
                .add(vec2(...FAR_PAD_SHIFT)),
            )
            .depth(int(max(m0.x, 0)))
            .grad(
              vec2(dx.y, dx.x.negate()).mul(cellStep),
              vec2(dy.y, dy.x.negate()).mul(cellStep),
            ) as unknown as Vec4Node
        ).toVar("farAfloatUnder");
        const leaves = layerTexel(m0.x, cellStep).toVar("farAfloat");
        const over = leafOf(leaves).toVar("farAfloatOver");
        Discard(
          max(over, leafOf(under)).lessThanEqual(
            mix(float(0.5), common.seam.dither(), soften),
          ),
        );
        albedo.assign(
          mix(under.rgb.mul(FAR_PAD_UNDER_SHADE), leaves.rgb, over),
        );
      })
      .ElseIf(kind.equal(FAR_FACE_KIND.trunk), () => {
        albedo.assign(layerColor(m2.y));
      })
      .ElseIf(kind.equal(FAR_FACE_KIND.bottom), () => {
        albedo.assign(layerColor(wallSpan ? m2.w : m2.z));
      })
      .Else(() => {
        // A wall: the ground block's side for its top cell, the side block
        // for the cells sideDepth blocks reach into, and the deep block
        // below.
        // (A fluid's column has no cap: under its surface is its bed, and
        // its own side would be a wall of water texture where the loaded
        // chunks' water looks out through their edge.)
        const depth = c.y.negate();
        const deepStart = ceil(m1.w.div(cellStep)).add(1);
        const code = select(
          depth.lessThan(1).and(m0.x.lessThan(FAR_FLUID_LAYER)),
          m2.x,
          select(depth.lessThan(deepStart), m2.y, m2.z),
        );
        // A plain layer, with the optional world-aligned strata on its
        // deep cells (wall map panels keep their own pattern).
        const plainWall = () => {
          albedo.assign(layerColor(code));
          // Compile the extra arithmetic only for worlds that request it.
          if (strata) {
            If(depth.greaterThanEqual(deepStart), () => {
              albedo.mulAssign(
                farStrataShade(p, outward, blockFootprint, strata),
              );
            });
          }
        };
        if (selfLight) {
          If(code.greaterThanEqual(FAR_WALL_LAYER), () => {
            // Cancel the cell step so the pattern stays the same size
            // across LOD levels. Gradients were taken before branching.
            const first = code.sub(FAR_WALL_LAYER);
            const scale = cellStep.div(wallSpan);
            // Select a panel by depth below the top in world blocks.
            // The panel boundaries never enter the texture gradients.
            const layer = wallPanels > 1
              ? first.add(floor(depth.mul(scale)).mod(wallPanels))
              : first;
            const texel = layerTexel(layer, scale).toVar("farWall");
            albedo.assign(texel.rgb);
            selfLight.assign(texel.a);
          }).Else(plainWall);
        } else {
          plainWall();
        }
      });

    If(weather.isActive, () => {
      albedo.assign(weather.farAlbedo(albedo, p, normal, blockFootprint));
    });
    const occlusion = farMaterial.z.div(255);
    shadow.assign(min(shadow, common.terrainSun(p)));
    const light = common.daylight(albedo, normal, occlusion, shadow);
    const lit = albedo.mul(light).toVar("farLit");
    if (selfLight) lit.assign(mix(lit, albedo, selfLight));
    const fogAt = vec3(p).toVar("farFogAt");
    // A lake or a river standing above the far sea is a top of its own
    // class, at its surface: drawn as that water over its bed (the class's
    // side block), a few blocks down, not as a sheet of its texture. The
    // rim of its sides is water too: where the loaded chunks end, their
    // water lies an eighth of a block under it.
    If(
      m0.x
        .greaterThanEqual(FAR_FLUID_LAYER)
        .and(
          kind.equal(FAR_FACE_KIND.top).or(
            kind
              .equal(FAR_FACE_KIND.wall)
              .or(kind.equal(FAR_FACE_KIND.seam))
              .and(p.y.greaterThan(farColumn.x.sub(FAR_FLUID_RIM))),
          ),
        )
        .and(p.y.greaterThanEqual(u.seaLevel))
        .and(shared.cameraSubmersion.lessThan(0.5)),
      () => {
        // Its bed block by block, under the weed a lake's bed carries.
        const bed = layerTexel(m2.y, cellStep)
          .rgb.mul(FAR_LAKE_BED_COVER)
          .toVar("farBed");
        lit.assign(
          sea.seen(
            bed.mul(common.daylight(bed, normal, occlusion, shadow)),
            float(FAR_FRESH_DEPTH),
            p,
          ),
        );
      },
    );
    // A lake's bed is weedy (seagrass, eelgrass, litter): what that leaves
    // of the bare bed the tiles carry.
    If(hasFreshWater.and(p.y.lessThan(waterLevel)), () => {
      lit.mulAssign(FAR_LAKE_BED_COVER);
    });
    sea.through(p, lit, fogAt, horizontal, waterLevel);
    return vec4(common.fogged(lit, fogAt, horizontal), 1);
  })();
  return material;
}

/**
 * The far sea, seen from above by the chunk water's own optics (the
 * refraction branch of its top face), so the two agree where the loaded
 * chunks end: the sea floor dimmed over the path down and back, the water's
 * colour growing with thickness and toward grazing angles, past a few
 * blocks the deep in-scatter of the diver's fog colour, the sky mirrored by
 * the same Fresnel, and the floor showing through what the surface leaves
 * to the blend. `waterColor` is the colour the chunk water lays over a
 * floor (its lit texture, toward its tint).
 *
 * The chunk water composites the floor that was drawn behind it; the far
 * layer has no such pass, so its water is drawn by what lies under it: the
 * sea's, and a lake's or a river's, whose bed the tiles carry with the
 * level of the water over it. A far
 * floor under the water (far-terrain-mesh builds it) shades itself as that
 * floor seen through the surface its view ray came in by (`through`), and
 * the water plane, which every floor draws over, is only the deep water no
 * floor stands under. So the floor's own blocks, its steps and its sand
 * bars carry on past the loaded chunks, where a flat sheet of one colour
 * used to begin along a stepped line.
 */
function farSea(
  shared: FarTerrainSharedUniforms,
  u: FarTerrainUniforms,
  common: ReturnType<typeof farCommon>,
) {
  const glow = skyGlow(shared);
  const W = WATER_OPTICS;
  const R = W.regionalLook;

  /** How much of the chunk water's swell is left at a distance, 1 to 0. */
  const baseWaveLod = (distance: FloatNode): FloatNode =>
    smoothstep(
      W.baseWaveFadeStartBlocks,
      W.baseWaveFadeEndBlocks,
      distance,
    ).oneMinus();

  /** ...and of its ripples. */
  const rippleLod = (distance: FloatNode): FloatNode =>
    smoothstep(
      W.rippleFadeStartBlocks,
      W.rippleFadeEndBlocks,
      distance,
    ).oneMinus();

  /**
   * The chunk water's Fresnel on its flat surface, at the strength it has
   * at this distance (whole up close, `distantFresnelFactor` of it once the
   * swell has faded: the far water is not always far, a short render
   * radius puts it a few chunks off), in the same three flat steps between
   * the floor and the ceiling of the reflection.
   */
  const fresnelOf = (cosView: FloatNode, distance: FloatNode): FloatNode => {
    const span = CHUNK_WATER_FRESNEL.max - CHUNK_WATER_FRESNEL.base;
    const raw = clamp(
      pow(clamp(cosView, 0, 1).oneMinus(), 5)
        .mul(shared.waterFresnelStrength)
        .add(CHUNK_WATER_FRESNEL.base),
      0.01,
      CHUNK_WATER_FRESNEL.max,
    ).mul(mix(W.distantFresnelFactor, 1, baseWaveLod(distance)));
    return floor(raw.sub(CHUNK_WATER_FRESNEL.base).div(span).mul(3).add(0.5))
      .div(3)
      .mul(span)
      .add(CHUNK_WATER_FRESNEL.base);
  };

  /**
   * The sun on the surface as the chunk water mirrors it: its two lobes
   * round the mirror direction, and the glint of the disc, tight up close
   * and wide and dim once the ripples have faded, in the same flat steps.
   */
  const sunOnWater = (toCamera: Vec3Node, distance: FloatNode): Vec3Node => {
    const beam = shared.sunlightIntensity.mul(shared.directSunlight);
    const halfVec = normalize(shared.celestialDirection.add(toCamera));
    let spec32: FloatNode = max(halfVec.y, 0);
    for (let k = 0; k < 5; k++) spec32 = spec32.mul(spec32);
    const lobes = spec32
      .mul(beam)
      .mul(W.specularBroadTopStrength + W.specularBroadBaseStrength)
      .add(
        spec32.mul(spec32).mul(spec32).mul(beam).mul(W.specularMediumStrength),
      );
    const alignment = max(
      dot(reflect(toCamera.negate(), vec3(0, 1, 0)), shared.celestialDirection),
      0,
    );
    const near = smoothstep(
      W.sunGlintStartCos,
      W.sunGlintFullCos,
      alignment,
    ).mul(W.sunGlintStrength);
    const far = smoothstep(
      W.sunGlintFarStartCos,
      W.sunGlintFullCos,
      alignment,
    ).mul(W.sunGlintFarStrength);
    const glint = floor(
      mix(far, near, rippleLod(distance))
        .div(W.sunGlintStrength)
        .mul(3)
        .add(0.5),
    )
      .div(3)
      .mul(W.sunGlintStrength);
    return shared.sunColor.mul(lobes.add(glint.mul(beam)));
  };

  const skyMirror = (toCamera: Vec3Node): Vec3Node => {
    const reflectDir = reflect(toCamera.negate(), vec3(0, 1, 0));
    const skyH = normalize(
      reflectDir.mul(shared.skyFogDimension).add(shared.skyFogOffset),
    ).y;
    return mix(
      shared.skyMiddleColor,
      shared.skyTopColor,
      pow(max(skyH, 0), shared.skyFogExponent),
    ).add(glow.glow(reflectDir));
  };

  const seabed = u.seabedColor.mul(FAR_SEABED_COVER);

  /**
   * The lit surface as the chunk water draws it: the lit floor seen through
   * the column (dimmed over the path down and back, under the water's
   * colour as it thickens and toward grazing views), the water's colour
   * taking more of its tint with distance, the deep body's in-scatter
   * (daylight let down through the surface, not lit again), the sky mirror,
   * and all of it over the lit floor by the surface's opacity, which the
   * deep body and grazing views close.
   */
  const surface = (
    floorLit: Vec3Node,
    light: Vec3Node,
    seaDepth: FloatNode,
    fresnel: FloatNode,
    toCamera: Vec3Node,
    viewDistance: FloatNode,
    look: Vec4Node,
  ): Vec3Node => {
    // The regional look of the water here (a muddy pool, a swamp), as the
    // chunk water wears it: the colour it takes, and how far it has turned
    // from the world's plain water.
    const lookColor = look.rgb.div(max(look.a, 1e-3)).toVar();
    const turned = pow(clamp(look.a, 0, 1).oneMinus(), R.amountCurve)
      .oneMinus()
      .toVar();
    const bodyTint = mix(shared.waterTint, lookColor, turned);
    const texture = u.waterColor.mul(light).toVar();
    const baseWater = mix(
      texture,
      mix(
        lookColor
          .mul(dot(u.waterTexture.mul(light), vec3(0.2126, 0.7152, 0.0722)))
          .mul(R.bodyGain),
        texture,
        R.textureKeep,
      ),
      turned,
    ).toVar();

    const floorDepth = min(seaDepth, W.floorAbsorptionMaxDepth);
    // Turned water is thick with what colours it: the bed under it is lost
    // within a couple of blocks.
    const bodyHides = turned
      .mul(exp(floorDepth.mul(-R.bodyDensity)).oneMinus())
      .toVar();
    const floorShade = exp(
      DOWNWELLING.negate().mul(floorDepth).mul(W.floorAbsorptionPathScale),
    )
      .mul(bodyHides.oneMinus())
      .mul(W.wetFloorDarken);
    const thicknessScatter = exp(floorDepth.mul(-W.shallowScatterDensity))
      .oneMinus()
      .mul(W.shallowScatterMaxMix);
    const tintShare = exp(viewDistance.mul(-CHUNK_WATER_TINT.perBlock))
      .oneMinus()
      .mul(
        (CHUNK_WATER_TINT.far - CHUNK_WATER_TINT.near) * CHUNK_WATER_TINT.reach,
      )
      .add(CHUNK_WATER_TINT.near);
    const water = mix(baseWater, bodyTint, tintShare);
    const color = mix(
      floorLit.mul(floorShade),
      water,
      mix(
        clamp(fresnel.mul(0.28).add(thicknessScatter).add(0.12), 0, 1),
        1,
        bodyHides,
      ),
    ).toVar();
    const deepTransmit = exp(
      max(seaDepth.sub(W.deepSurfaceClearDepth), 0).mul(
        -W.deepSurfaceExtinction,
      ),
    ).toVar();
    const deepScatter = shared.underwaterAmbient
      .mul(
        vec3(
          W.deepSurfaceScatterScale.red,
          W.deepSurfaceScatterScale.green,
          W.deepSurfaceScatterScale.blue,
        ),
      )
      .mul(
        exp(
          DOWNWELLING.negate()
            .mul(min(seaDepth, 16))
            .mul(W.aboveSurfaceScatterDepthScale),
        ),
      );
    // Deep turned water stays its own colour, and mirrors less of the sky.
    const mirrored = mix(
      mix(mix(deepScatter, color, turned), color, deepTransmit),
      skyMirror(toCamera),
      fresnel.mul(mix(1, shared.waterLookMirror, turned)),
    ).add(
      sunOnWater(toCamera, viewDistance).mul(mix(1, R.reflectionKeep, turned)),
    );
    const alpha = max(
      mix(
        W.refractedSurfaceAlphaFloor,
        1,
        fresnel.mul(fresnel).mul(W.fresnelAlphaStrength),
      ),
      bodyHides,
    )
      .oneMinus()
      .mul(deepTransmit)
      .oneMinus();
    return mix(floorLit, mirrored, alpha);
  };

  /**
   * The sea's surface at `at` (a point of it), over a floor `seaDepth`
   * blocks down whose lit colour is `floorLit` (the bare seabed's when
   * null).
   */
  const seen = (
    floorLit: Vec3Node | null,
    seaDepth: FloatNode,
    at: Vec3Node,
  ): Vec3Node => {
    const toCamera = normalize(cameraPosition.sub(at)).toVar();
    const fresnel = fresnelOf(
      toCamera.y,
      length(cameraPosition.sub(at)),
    ).toVar();
    const light = common
      .daylight(seabed, vec3(0, 1, 0), float(1), common.terrainSun(at))
      .toVar();
    const w = u.depthWindow;
    // A look texel is the field at its lattice point, not over its cell.
    const look = u.lookMap
      .sample(at.xz.sub(w.xy).div(w.z.mul(w.w)).add(float(0.5).div(w.w)))
      .level(float(0)) as unknown as Vec4Node;
    return surface(
      floorLit ?? seabed.mul(light).toVar(),
      light,
      seaDepth,
      fresnel,
      toCamera,
      length(cameraPosition.sub(at)),
      look,
    );
  };

  /**
   * A lit far surface under water (the sea's, or the fresh water whose
   * `level` its face carries), as the eye above the water sees it: itself
   * through the surface where its view ray came in, when that is the far
   * water. Where the ray came in through a loaded chunk's water the
   * surface stays as lit: that water composites it itself. Rewrites `lit`,
   * and `fogAt` and `reach` to the point of the surface the fog is
   * measured to.
   */
  const through = (
    p: Vec3Node,
    lit: Vec3Node,
    fogAt: Vec3Node,
    reach: FloatNode,
    level: FloatNode = u.seaLevel as unknown as FloatNode,
  ) => {
    const above = cameraPosition.y.sub(level);
    If(
      p.y
        .lessThan(level)
        .and(above.greaterThan(0.01))
        .and(shared.cameraSubmersion.lessThan(0.5)),
      () => {
        const entry = mix(
          cameraPosition,
          p,
          above.div(cameraPosition.y.sub(p.y)),
        ).toVar();
        // The chunks' water lies a little under the far plane and swells,
        // so a ray that crosses the plane just inside the loaded edge can
        // still pass over their last water and out: asked again where it
        // has sunk a quarter block, and only a ray inside the chunks at
        // both is left to their water. Otherwise a row of dry sand pixels
        // ran along the loaded edge.
        const sunk = mix(
          cameraPosition,
          p,
          min(above.add(FAR_SEA_ENTRY_SINK).div(cameraPosition.y.sub(p.y)), 1),
        );
        If(
          common.isCovered(entry.xz).and(common.isCovered(sunk.xz)).not(),
          () => {
            (lit as unknown as { assign(v: Vec3Node): void }).assign(
              seen(lit, level.sub(p.y), entry),
            );
            (fogAt as unknown as { assign(v: Vec3Node): void }).assign(entry);
            (reach as unknown as { assign(v: FloatNode): void }).assign(
              length(entry.xz.sub(u.ringCenter)),
            );
          },
        );
      },
    );
  };

  return { seabed, seen, through };
}

/**
 * The far water plane: the deep water no far floor stands under. It writes
 * the farthest depth, so every floor under the sea draws over it (see
 * {@link farSea}); its depth comes from the far tiles' own floor heights,
 * for the tiles that build no floor.
 */
export function createFarWaterMaterial(
  shared: FarTerrainSharedUniforms,
  u: FarTerrainUniforms,
  depthRange: number,
): NodeMaterial {
  const common = farCommon(shared, u);
  const sea = farSea(shared, u, common);

  const material = new NodeMaterial();
  material.name = "far-terrain-water";
  material.side = DoubleSide;
  material.fog = false;
  material.lights = false;
  material.depthNode = float(FAR_SEA_PLANE_DEPTH);
  material.fragmentNode = Fn(() => {
    const p = positionWorld.toVar("farP");
    const horizontal = common.coverDiscard(p);
    const w = u.depthWindow;
    const depthUv = p.xz.sub(w.xy).div(w.z.mul(w.w)).toVar("farDepthUv");
    const seaDepth = u.depthMap
      .sample(depthUv)
      .level(float(0))
      .r.mul(depthRange)
      .toVar("farSeaDepth");
    // No sea where the tiles stand at or above it. A lake or shore level
    // with the sea has its own top an eighth of a block over this plane,
    // and a few hundred blocks out the depth buffer cannot part them: the
    // two fought in bands, the sea's side painted as the sand of a zero
    // depth.
    const inMap = depthUv.x
      .greaterThanEqual(0)
      .and(depthUv.y.greaterThanEqual(0))
      .and(depthUv.x.lessThanEqual(1))
      .and(depthUv.y.lessThanEqual(1));
    Discard(inMap.and(seaDepth.lessThan(FAR_SEA_MIN_DEPTH)));
    const color = sea.seen(null, seaDepth, p);
    return vec4(common.fogged(color, p, horizontal), 1);
  })();
  return material;
}

/**
 * The floor under the far water, for the chunk water to see through. Where
 * the loaded chunks end over open water, a view into their water runs out
 * of their floor before it reaches the bottom: the chunk water composites
 * what is behind it (its refraction capture), and there the far layer had
 * nothing, so a band of sky tinted blue ran along the loaded edge, as wide
 * as the water is deep and the view is low. This plane, past the loaded
 * chunks and deep enough for any sea the depth map holds, is that floor:
 * the seabed's colour, lit as the chunks light an open floor in sun. Seen
 * through the far sea's own surface it is that sea's deep floor
 * ({@link farSea}), and from under the water (where the far layer is fog
 * anyway) it draws nothing.
 */
export function createFarSeabedMaterial(
  shared: FarTerrainSharedUniforms,
  u: FarTerrainUniforms,
): NodeMaterial {
  const common = farCommon(shared, u);
  const sea = farSea(shared, u, common);
  const material = new NodeMaterial();
  material.name = "far-terrain-seabed";
  material.side = DoubleSide;
  material.fog = false;
  material.lights = false;
  material.fragmentNode = Fn(() => {
    const p = positionWorld.toVar("farP");
    const horizontal = common.coverDiscard(p);
    Discard(shared.cameraSubmersion.greaterThan(0.5));
    const albedo = u.seabedColor.mul(FAR_SEABED_COVER);
    const light = common.daylight(albedo, vec3(0, 1, 0), float(1), float(1));
    const lit = albedo.mul(light).toVar("farLit");
    const fogAt = vec3(p).toVar("farFogAt");
    sea.through(p, lit, fogAt, horizontal);
    return vec4(common.fogged(lit, fogAt, horizontal), 1);
  })();
  return material;
}
