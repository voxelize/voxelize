import {
  abs,
  cameraPosition,
  cameraProjectionMatrix,
  cameraViewMatrix,
  clamp,
  dot,
  exp,
  float,
  floor,
  Fn,
  fract,
  If,
  length,
  max,
  min,
  mix,
  normalize,
  pow,
  reflect,
  refract,
  screenCoordinate,
  select,
  smoothstep,
  step,
  vec2,
  vec3,
  vec4,
} from "three/tsl";
import type { Vector4 } from "three/webgpu";

import { OIT_COVERING_WEIGHT_MAX } from "../oit-covering";
import { GLASS_LAYER_ALPHA_BASE } from "./transmittance-blending";
import type { ChunkUniforms, ShaderLightingUniforms } from "./chunk-uniforms";
import { ndcToTargetUv, perspectiveDepthToViewZ } from "./conventions";
import type { AirShare, SkyFogShading } from "./sky-fog";
import type { FloatNode, Vec2Node, Vec3Node, Vec4Node } from "./types";

/**
 * How a block declared glass (`World.setBlockGlass`) bends, mirrors and
 * tints the light through its faces. Every value is a scale on a physical
 * default, so `{}` is plain window glass.
 */
export type GlassOptics = {
  /**
   * How far a face shifts what is seen through it, as a share of the shift
   * through a slab of this glass one block thick (1). 0 keeps the view
   * straight.
   */
  refraction: number;
  /**
   * The index of refraction: how much the slab bends the view, and how
   * much a face mirrors head-on (`((n - 1) / (n + 1))²`, 4% at 1.5).
   */
  ior: number;
  /** Scale on what the faces mirror (the sky, by Fresnel). */
  reflection: number;
  /**
   * How far a coloured texel filters the light through it: 1 a stained
   * pane that turns the scene behind it its own hue, 0 the alpha-blended
   * sheet it draws as without glass.
   */
  tint: number;
  /** Scale on the sun's highlight on the faces. */
  highlight: number;
  /**
   * 1 draws the pane in its texture's mean colour and opacity instead of
   * its texels: a stained texture's lattice (coloured cells between lead
   * nodes) and a pale texture's speckle become one even sheet of colour,
   * in the view and in the coloured light it lets through. 0 (the default)
   * draws the texels.
   */
  smooth: number;
  /**
   * Above 0 the block is a solid of its kind, not a pane: ice, not window
   * glass. It draws only its front faces, and how much of what lies behind
   * comes through follows the view's path through the whole solid (to its
   * nearest back face behind the pixel, or the scene if nearer), not one
   * face's alpha: this much light is lost per block of path (Beer-Lambert),
   * the rest scattered as the solid's own lit colour, so a thin edge is
   * clear and a thick pillar milky. Its back faces feed the path (the
   * volume pass of the order-independent transparency). 0 (the default)
   * draws a pane as before.
   */
  volume: number;
  /**
   * With `volume`: white streaks frozen into the solid (0..1), straight
   * lines on the block texture's grid in layers under each face (see
   * `volumeInclusions`), in world space so they never repeat block by
   * block.
   */
  veins: number;
  /** With `volume`: a glow toward the solid's grazing rims (0..1). */
  glow: number;
  /**
   * With `volume`: the share of the light the solid takes from the view
   * that it scatters (whitens) rather than absorbs (0..1, default 1). 1 is
   * milky ice, thicker whiter; 0 is clear ice: the path only deepens its
   * faint tint, and what scatters is a frosted white skin on its faces
   * (stronger toward grazing) plus its streaks and bubbles.
   */
  milk: number;
  /**
   * With `volume`: white bubbles and specks frozen into the solid (0..1),
   * single texels and 2x2 flattened discs in its layers (see
   * `volumeInclusions`): no per-block repeat.
   */
  bubbles: number;
};

export const DEFAULT_GLASS_OPTICS: Readonly<GlassOptics> = Object.freeze({
  refraction: 1,
  ior: 1.5,
  reflection: 1,
  tint: 1,
  highlight: 1,
  smooth: 0,
  volume: 0,
  veins: 0,
  glow: 0,
  milk: 1,
  bubbles: 0,
});

/** The constants of the pane model below. */
export const GLASS = Object.freeze({
  /** Blocks of glass a face's shift is worked out through. */
  slabThickness: 1,
  /** Least cosine of the ray inside the slab (caps the grazing path). */
  minInsideCos: 0.3,
  /** Blocks in front of a pane past which the scene counts as in front. */
  foregroundBias: 0.05,
  /**
   * The share of the slab's shift taken where the scene's depth cannot be
   * read (a background half again as far as the pane: 1 / 1.5).
   */
  fallbackNearness: 0.67,
  /** How strongly a saturated texel filters (alpha times this, capped at 1). */
  filterGain: 1.7,
  /** The saturation over which a texel turns from a frame line to a filter. */
  colouredFrom: 0.12,
  colouredTo: 0.45,
  /** The share of a filtering texel's own lit colour kept over the filter. */
  stainedSheen: 0.15,
  /**
   * The depth pass (`renderEffects.glassDepth`): the path through a block
   * the tint deepens over is clamped to this range, in blocks (a ray
   * clipping an edge still tints a little; a grazing one at most this).
   */
  depthPathMin: 0.35,
  depthPathMax: 2.5,
  /**
   * The sky every face mirrors at least, with the depth pass on: faint, so
   * a face's own tint still reads first (a grazing side reads deeper by its
   * path, not paler by its mirror).
   */
  depthSkyFloor: 0.03,
  /** The Fresnel rim's strength and falloff (power of 1 - cos incidence). */
  depthRim: 0.15,
  depthRimPower: 4,
  /** The texel alpha at and above which a texel lets no light through. */
  solidAlpha: 0.99,
  /** The weight a clear pane takes among the layers in its pixel. */
  clearWeight: 0.1,
  /**
   * The haze over which the air in front of a pane turns from the fog's
   * own colour to the view behind the pane, so in total haze the pane is
   * that view.
   */
  hazeGoneFrom: 0.6,
  /** The voxel sunlight over which a face counts as open to the sky. */
  skyOpenFrom: 0.35,
  skyOpenTo: 0.95,
  /** What a face mirrors of a sky it cannot see, as a share of the sky. */
  enclosedReflection: 0.18,
  /**
   * Below the horizon the mirror shows the ground, not the sky: the light
   * reaching the face (its lit colour over its albedo) on a ground this
   * pale. Mirroring the sky's colour there, a pane's underside drew pale
   * blue under a ruby roof.
   */
  groundReflection: 0.3,
  /** The mirrored ray's height over which the mirror turns from sky to ground. */
  mirrorHorizon: [0.05, -0.3] as const,
  /** The sun's mirror image: a sharp core and a soft sheen around it. */
  highlightCorePower: 3000,
  highlightCore: 6,
  highlightSheenPower: 180,
  highlightSheen: 0.25,
  /**
   * A volume's path (`GlassOptics.volume`), clamped to this range in blocks:
   * an edge seen through still scatters a little, and a path the volume
   * pass cannot end (nothing behind) counts at most this.
   */
  volumePathMin: 0.1,
  volumePathMax: 8,
  /**
   * How much of its art's hue a volume keeps (0 white, 1 the art's own):
   * clear ice is all but colourless, a faint cyan only where it is thick.
   * Kept whole, the ice art's blue read as blue glass or water.
   */
  volumeHueSaturation: 0.3,
  /**
   * How strongly a volume's hue absorbs over its path (an exponent per
   * block on its kept hue): a block of clear ice tints what lies behind it
   * by a few percent, three blocks a faint cyan (Beer-Lambert).
   */
  volumeAbsorb: 0.5,
  /**
   * How far a milky volume's scattered colour whitens its hue (0 its own
   * colour, 1 white).
   */
  volumeMilk: 0.25,
  /**
   * How strongly the light a milky volume scatters takes its hue (an
   * exponent on its colour over its peak), reached as the path grows past a
   * block or so (`1 - exp(-path * volumeScatterSaturate)`).
   */
  volumeScatterAbsorb: 1.6,
  volumeScatterSaturate: 1.5,
  /**
   * The share of the light through a milky volume's face its frosted
   * surface scatters, however thin the solid behind it.
   */
  volumeSurfaceFrost: 0.35,
  /**
   * Clear ice's frosted skin seen face-on: a milky white haze over what
   * lies behind, which still shows through (real ice photographed from
   * above reads pale and frosted, never a clear blue pane).
   */
  volumeClearSkin: 0.26,
  /** The skin toward grazing: its strength there and its falloff. */
  volumeEdgeSkin: 0.8,
  volumeEdgeSkinPower: 2,
  /**
   * The colour clear ice scatters (its skin and what is frozen in it): a
   * cool white, times the brightness of the light reaching it.
   */
  volumeWhite: [0.95, 0.98, 1] as const,
  /**
   * A thick volume's own glow: past its first block, the scattered light
   * takes its kept hue at this rate per block (a faint cyan in a deep
   * fill, none in a sheet).
   */
  volumeDeepGlow: 0.35,
  /**
   * What is frozen into clear ice: white bubbles, specks and streaks in
   * layers under each face, at these depths (blocks along the face's
   * normal), read where the view's ray crosses each layer (so they shift
   * with the view as things inside a solid do). They lie on the block
   * texture's grid (`inclusionTexels` a block) in world space: crisp
   * squares and lines as the pixel art draws, never a repeat block by block.
   */
  inclusionDepths: [0.15, 0.42, 0.75] as const,
  inclusionTexels: 16,
  /** The share of a layer's texels that are specks (single texels). */
  inclusionSpeck: 0.025,
  /** The share of a layer's 2x2 texel cells that are flattened bubbles. */
  inclusionCoin: 0.012,
  /**
   * The share of a layer's texel rows that hold a streak in each span of
   * `inclusionStreakSpan` texels, a streak's least and most length
   * (texels). Within a patch a span square, a layer's streaks all run one
   * way (a fracture's own direction; a patch is not a block, so the
   * direction never changes on the block grid): crossing ways in one spot
   * drew a maze.
   */
  inclusionStreak: 0.04,
  inclusionStreakSpan: 24,
  inclusionStreakMin: 4,
  inclusionStreakMax: 14,
  /** How opaque a white inclusion is, nearest layer first. */
  inclusionOpacity: 0.75,
  inclusionLayerFade: 0.25,
  /**
   * Past this view depth (blocks) a texel is under two pixels: the
   * inclusions fade into their mean whiteness (`inclusionFar`) so they
   * never shimmer.
   */
  inclusionFadeFrom: 16,
  inclusionFadeTo: 32,
  inclusionFar: 0.14,
  /** The rim glow's falloff (power of 1 - cos incidence). */
  glowPower: 3,
  /**
   * The scene's depth the volume pass measures a solid's run against, at
   * most (blocks): with the sky behind, the sums it adds stay within half
   * float's precision (an eighth of a block here).
   */
  volumeSceneCap: 256,
});

/**
 * A material's glass values as the shader reads them: three vec4s,
 * (refraction, ior, tint, highlight), (reflection, smooth, volume, veins)
 * and (glow, milk, bubbles, -).
 */
export function packGlassOptics(
  optics: GlassOptics,
  a: Vector4,
  b: Vector4,
  c?: Vector4,
) {
  a.set(optics.refraction, optics.ior, optics.tint, optics.highlight);
  b.set(
    optics.reflection,
    optics.smooth > 0.5 ? 1 : 0,
    Math.max(optics.volume ?? 0, 0),
    Math.min(Math.max(optics.veins ?? 0, 0), 1),
  );
  const unit = (value: number | undefined, fallback: number) =>
    Math.min(Math.max(value ?? fallback, 0), 1);
  c?.set(unit(optics.glow, 0), unit(optics.milk, 1), unit(optics.bubbles, 0), 0);
}

/** Whether a glass declaration draws a solid (`GlassOptics.volume`). */
export function isVolumeGlass(optics: Partial<GlassOptics> | null): boolean {
  return (optics?.volume ?? 0) > 0;
}

/**
 * How a glass texel treats the light through it: a saturated texel
 * (stained glass) filters it by its hue (`filterAmount` of the way to the
 * full filter), a pale one (a frame line, frost) scatters `frost` of it as
 * its own lit colour, the alpha blend it draws with without glass.
 * `transmitTint` is what reaches the far side of a filtering texel.
 */
export function glassTexel(albedo: Vec3Node, alpha: FloatNode, tint: FloatNode) {
  const peak = max(max(albedo.x, albedo.y), albedo.z);
  const trough = min(min(albedo.x, albedo.y), albedo.z);
  const saturation = peak.sub(trough).div(max(peak, 1e-4));
  const coloured = smoothstep(GLASS.colouredFrom, GLASS.colouredTo, saturation);
  const filterAmount = clamp(
    alpha.mul(coloured).mul(tint).mul(GLASS.filterGain),
    0,
    1,
  );
  const frost = clamp(alpha.mul(coloured.mul(tint).oneMinus()), 0, 1);
  const filter = albedo.div(max(peak, 0.05));
  const transmitTint = mix(vec3(1), filter, filterAmount);
  return { filterAmount, frost, transmitTint };
}

/**
 * What a pane mirrors along a ray rising `mirroredY` (its mirrored view
 * direction's height): the sky above the horizon (dimmed where the face
 * sees no sky, `skyOpen` 0), and below it the ground, lit as the face is
 * lit (`groundLight`). A face turned down, seen from below, mirrors the
 * ground alone: mirroring the sky there, a ruby roof's underside drew a
 * pale blue film.
 */
export const glassMirrorNode = /*@__PURE__*/ Fn(
  ([skyLit, groundLight, skyOpen, mirroredY]: [
    Vec3Node,
    Vec3Node,
    FloatNode,
    FloatNode,
  ]) =>
    mix(
      skyLit.mul(mix(GLASS.enclosedReflection, 1, skyOpen)),
      groundLight,
      smoothstep(GLASS.mirrorHorizon[0], GLASS.mirrorHorizon[1], mirroredY),
    ),
  {
    skyLit: "vec3",
    groundLight: "vec3",
    skyOpen: "float",
    mirroredY: "float",
    return: "vec3",
  },
);

/**
 * The light a see-through texel lets through to what lies behind it, for
 * the sun's translucent caster layer: what a stained texel's filter passes,
 * less what a pale texel scatters; nothing through a solid texel (at or
 * above the solid alpha of the see-through split, `GLASS.solidAlpha`).
 */
export function glassTransmittance(albedo: Vec3Node, alpha: FloatNode): Vec3Node {
  const { frost, transmitTint } = glassTexel(albedo, alpha, float(1));
  return select(
    alpha.greaterThanEqual(GLASS.solidAlpha),
    vec3(0),
    transmitTint.mul(frost.oneMinus()),
  );
}

export type GlassPaneInputs = {
  chunk: ChunkUniforms;
  lighting: ShaderLightingUniforms;
  sky: SkyFogShading;
  worldPosition: Vec3Node;
  /** The face's outward normal (the pane is drawn from its front). */
  normal: Vec3Node;
  /** Distance along the view to the fragment, in blocks. */
  viewDepth: FloatNode;
  /** The texel's colour (linear, tinted) and alpha. */
  albedo: Vec3Node;
  alpha: FloatNode;
  /**
   * The texel as the surface shading lit it, before the sky fog (`haze`
   * takes that).
   */
  lit: Vec3Node;
  /**
   * The sky fog's share of the view at the face, 0..1 (`SkyFogShading.air`):
   * the air between the eye and the pane.
   */
  haze: AirShare;
  /** The sun reaching the face (cascades), 0..1. */
  shadow: FloatNode;
  /** The voxel's sunlight, 0..1: how open the face is to the sky. */
  sunExposure: FloatNode;
  /**
   * (refraction, ior, tint, highlight), (reflection, smooth, volume, veins)
   * and (glow, -, -, -) (`packGlassOptics`).
   */
  opticsA: Vec4Node;
  opticsB: Vec4Node;
  opticsC?: Vec4Node;
  /**
   * 1 for the depth pass (`renderEffects.glassDepth`): the tint deepens
   * with the view's path through the block, and a Fresnel rim of sky.
   */
  depth?: FloatNode;
};

/**
 * The view's path through the block behind a glass face, in blocks: from
 * the face along the view to where the ray leaves the block's unit cell.
 */
export function glassPathLength(
  worldPosition: Vec3Node,
  normal: Vec3Node,
  viewDir: Vec3Node,
): FloatNode {
  const dir = viewDir.negate();
  const cell = floor(worldPosition.sub(normal.mul(0.5)));
  // No axis divides by zero: a component too small to cross the cell
  // takes a tiny one of its sign (the ray never leaves through that side).
  const nonZero = (d: FloatNode) =>
    select(
      abs(d).lessThan(1e-4),
      select(d.lessThan(0), float(-1e-4), float(1e-4)),
      d,
    );
  const safe = vec3(nonZero(dir.x), nonZero(dir.y), nonZero(dir.z));
  const far = cell.add(step(vec3(0), safe));
  const t = far.sub(worldPosition).div(safe);
  const exit = min(min(t.x, t.y), t.z);
  return clamp(exit, GLASS.depthPathMin, GLASS.depthPathMax);
}

/** A hash of a cell (whole-number coordinates) to 0..1, no sine. */
function cellHash(cell: Vec3Node): FloatNode {
  const p = fract(cell.mul(0.1031)).toVar();
  p.assign(p.add(dot(p, p.zyx.add(31.32))));
  return fract(p.x.add(p.y).mul(p.z));
}

/**
 * What is frozen into clear ice where the view's ray crosses its layers:
 * 0 nothing, toward 1 white (`GLASS.inclusion*`). Each layer lies a fixed
 * depth under the face, on the block texture's grid in world space: single
 * specks, 2x2 flattened bubbles and straight streaks along the grid, crisp,
 * different in every block (no repeat, no dither). A layer the ray leaves
 * the solid before counts nothing; past `inclusionFadeTo` the layers fade
 * into their mean.
 */
export function volumeInclusions(i: {
  worldPosition: Vec3Node;
  normal: Vec3Node;
  viewDir: Vec3Node;
  cosIncidence: FloatNode;
  path: FloatNode;
  viewDepth: FloatNode;
  streaks: FloatNode;
  bubbles: FloatNode;
}): FloatNode {
  const texels = GLASS.inclusionTexels;
  const n = i.normal;
  const isFlat = abs(n.y).greaterThan(0.5);
  const isAlongX = abs(n.x).greaterThan(0.5);
  // The face's own two axes: x and z on a top or bottom face; the
  // horizontal one and y on a side, so a side's streaks run level.
  const across = (q: Vec3Node) =>
    select(isFlat, vec2(q.x, q.z), select(isAlongX, vec2(q.z, q.y), vec2(q.x, q.y)));
  const depthOf = (q: Vec3Node) =>
    select(isFlat, q.y, select(isAlongX, q.x, q.z));
  const clear = float(1).toVar("iceInclusionsClear");
  const cos = max(i.cosIncidence, 0.25);
  GLASS.inclusionDepths.forEach((depth, k) => {
    const along = float(depth).div(cos);
    const q = i.worldPosition.sub(i.viewDir.mul(along));
    const texel = floor(across(q).mul(texels));
    // The layer's own plane in the solid, in texels (one per depth).
    const layer = floor(depthOf(q).mul(texels));
    const speck = step(cellHash(vec3(texel, layer)), float(GLASS.inclusionSpeck));
    const coin = step(
      cellHash(vec3(floor(texel.mul(0.5)), layer.add(0.5))),
      float(GLASS.inclusionCoin),
    );
    const span = float(GLASS.inclusionStreakSpan);
    const streakAlong = (u: FloatNode, v: FloatNode, salt: number) => {
      const segment = floor(u.div(span));
      const seed = cellHash(vec3(segment, v, layer.add(salt)));
      const start = fract(seed.mul(7.31)).mul(span);
      const length = fract(seed.mul(13.7))
        .mul(GLASS.inclusionStreakMax - GLASS.inclusionStreakMin)
        .add(GLASS.inclusionStreakMin);
      const at = u.sub(segment.mul(span));
      return step(seed, float(GLASS.inclusionStreak))
        .mul(step(start, at))
        .mul(step(at, start.add(length)));
    };
    // Level streaks on a side; on a top or bottom face, one way or the
    // other in each patch (`inclusionStreakSpan` texels square).
    const patch = floor(texel.div(span));
    const crossways = step(cellHash(vec3(patch, layer.add(0.125))), float(0.5)).mul(
      select(isFlat, float(1), float(0)),
    );
    const streak = mix(
      streakAlong(texel.x, texel.y, 0.25),
      streakAlong(texel.y, texel.x, 0.75),
      crossways,
    );
    const white = max(
      streak.mul(i.streaks),
      max(speck, coin).mul(i.bubbles),
    );
    const weight = step(along, i.path).mul(
      GLASS.inclusionOpacity * (1 - GLASS.inclusionLayerFade * k),
    );
    clear.assign(clear.mul(white.mul(weight).oneMinus()));
  });
  const near = smoothstep(
    GLASS.inclusionFadeFrom,
    GLASS.inclusionFadeTo,
    i.viewDepth,
  ).oneMinus();
  const far = max(i.streaks, i.bubbles).mul(GLASS.inclusionFar);
  return mix(far, clear.oneMinus(), near);
}

/**
 * A glass face drawn from the front while the blended layers accumulate: a
 * thin dielectric over the scene drawn before it. What lies behind is read
 * from the scene target at the place a slab of the glass one block thick
 * shifts it to (a shift that shrinks with the distance behind the pane, so
 * the far hills hardly move and a block just behind the glass moves by a
 * third of itself at 45°), filtered by the texel's hue where the texel is
 * coloured; the face mirrors the sky by Schlick's Fresnel, and the sun as a
 * sharp highlight. A white texel (a frame line) keeps the alpha-blended
 * look it draws with without glass, over the refracted scene. Returns the
 * colour and the weight the pane takes among the layers in its pixel.
 */
export function glassPane(i: GlassPaneInputs): {
  color: Vec3Node;
  weight: FloatNode;
} {
  const { chunk: c, lighting: l } = i;
  const toCamera = cameraPosition.sub(i.worldPosition);
  const viewDir = normalize(toCamera);
  const normal = i.normal;
  const cosIncidence = clamp(dot(normal, viewDir), 0, 1);

  const ior = max(i.opticsA.y, 1.0001);
  const r0 = ior.sub(1).div(ior.add(1));
  const f0 = r0.mul(r0);
  const fresnel = f0
    .add(f0.oneMinus().mul(pow(cosIncidence.oneMinus(), 5)))
    .mul(i.opticsB.x)
    .toVar("glassFresnel");

  // A frame line (a pale texel) blends as it always has; a coloured texel
  // filters what lies behind it.
  const texel = glassTexel(i.albedo, i.alpha, i.opticsA.z);
  const filterAmount = texel.filterAmount;
  const frost = texel.frost.toVar("glassFrost");
  const transmitTint = texel.transmitTint.toVar("glassTransmitTint");

  // The depth pass: a block's tint deepens along the view's path through it
  // (Beer-Lambert: the face-on block keeps its tint, a grazing path or a
  // side seen edge-on reads deeper), and every face mirrors a little sky,
  // more toward its rim, so the faces of a glass cube read apart.
  if (i.depth) {
    If(i.depth.greaterThan(0.5), () => {
      const path = glassPathLength(i.worldPosition, normal, viewDir);
      transmitTint.assign(pow(max(transmitTint, vec3(1e-4)), vec3(path)));
      frost.assign(frost.oneMinus().pow(path).oneMinus());
      const rim = pow(cosIncidence.oneMinus(), GLASS.depthRimPower).mul(
        GLASS.depthRim,
      );
      fresnel.assign(
        clamp(fresnel.add(rim.add(GLASS.depthSkyFloor).mul(i.opticsB.x)), 0, 1),
      );
    });
  }

  const screenUv = screenCoordinate
    .div(max(c.sceneTextureSize, vec2(1)))
    .toVar("glassScreenUv");
  const toZ = (depth: FloatNode) =>
    perspectiveDepthToViewZ(depth, c.waterDepthClip.x, c.waterDepthClip.y);

  // A volume (`GlassOptics.volume`): the face of a solid of its kind, seen
  // from its front only. Before the blended layers, its faces add their
  // signed view depths into the glass layer's alpha (the volume pass), so
  // per pixel that alpha is the view's path through the solids in front of
  // the scene. Beer-Lambert over that path: its kept hue (mostly white)
  // absorbs a little per block; a milky one scatters `1 - exp(-volume *
  // path)` as its own lit colour (`frost`). Clear ice is a frosted white
  // skin over what lies behind, with white bubbles and streaks frozen in
  // layers under its faces (`volumeInclusions`); nothing repeats block by
  // block.
  const volume = i.opticsB.z;
  const isVolume = volume.greaterThan(0);
  // `shadowDebugMode` 9: a volume shows its path (red, blocks / 4), the
  // thickness its pass summed (green, blocks / 4) and whether it drew (blue).
  const volumeDebug = vec3(0).toVar("glassVolumeDebug");
  // What a volume scatters: the light reaching its face (the lit texel over
  // its albedo) on a whitened hue, milky rather than the texture's grey.
  const scatter = vec3(i.lit).toVar("glassVolumeScatter");
  If(isVolume, () => {
    const path = glassPathLength(i.worldPosition, normal, viewDir).toVar(
      "glassVolumePath",
    );
    If(c.glassVolumeReady.greaterThan(0.5), () => {
      // View-axis depths to a distance along this pixel's ray.
      // The pass drew: its sum is the path (along the view's axis), and
      // never the block's own (that jumps from block to block).
      const thickness = c.glassLayer
        .sample(screenUv)
        .level(float(0))
        .a.sub(GLASS_LAYER_ALPHA_BASE);
      const alongRay = length(toCamera).div(max(i.viewDepth, 1e-3));
      path.assign(thickness.mul(alongRay));
      volumeDebug.assign(vec3(0, thickness.mul(0.25), 1));
    });
    path.assign(clamp(path, GLASS.volumePathMin, GLASS.volumePathMax));
    volumeDebug.assign(vec3(path.mul(0.25), volumeDebug.y, volumeDebug.z));
    const through = exp(volume.mul(path).negate());
    // `milk` of the light the path takes scatters (whitens); the rest is
    // absorbed, and only deepens the tint (`transmitTint`). Clear ice
    // (`milk` 0) is a frosted skin over what lies behind and the white
    // things frozen into it.
    const milk = i.opticsC ? i.opticsC.y : float(1);
    // Its frosted skin, stronger toward grazing: a rim or a sheet's edge
    // seen along it is white, not a sliver of whatever a thin wedge of
    // clear ice refracts (a warm-lit bed drew a tan line along the lip of
    // a clear sheet).
    const skin = mix(
      mix(float(GLASS.volumeClearSkin), float(GLASS.volumeSurfaceFrost), milk),
      float(GLASS.volumeEdgeSkin),
      pow(cosIncidence.oneMinus(), GLASS.volumeEdgeSkinPower),
    );
    const inclusions = volumeInclusions({
      worldPosition: i.worldPosition,
      normal,
      viewDir,
      cosIncidence,
      path,
      viewDepth: i.viewDepth,
      streaks: i.opticsB.w,
      bubbles: i.opticsC ? i.opticsC.z : float(0),
    });
    const clearFrost = skin.oneMinus().mul(inclusions.oneMinus()).oneMinus();
    const milkyFrost = through
      .mul(skin.oneMinus())
      .mul(inclusions.oneMinus())
      .oneMinus();
    frost.assign(clamp(mix(clearFrost, milkyFrost, milk), 0, 1));
    const peak = max(max(max(i.albedo.x, i.albedo.y), i.albedo.z), 0.05);
    const hue = clamp(i.albedo.div(peak), vec3(1e-3), vec3(1));
    // The hue it keeps: mostly white (`volumeHueSaturation`).
    const kept = mix(vec3(1), hue, GLASS.volumeHueSaturation);
    // The light reaching the solid. Clear ice's scatter (its skin and what
    // is frozen in it) takes the light's brightness, not its hue, and reads
    // a cool white whatever lights it (a lantern's warm light on the
    // submerged edge of a clear sheet, seen through the water, drew an olive
    // line along its lip); past its first block a thick fill glows a faint
    // cyan, its kept hue.
    const reaching = i.lit.div(max(i.albedo, vec3(0.05)));
    const brightness = dot(reaching, vec3(0.2126, 0.7152, 0.0722));
    const deep = exp(
      max(path.sub(1), 0).mul(GLASS.volumeDeepGlow).negate(),
    ).oneMinus();
    const clearScatter = mix(
      vec3(...GLASS.volumeWhite),
      kept.mul(kept),
      deep.mul(0.5),
    ).mul(brightness);
    const milkyScatter = reaching
      .mul(mix(hue, vec3(1), GLASS.volumeMilk))
      .mul(
        pow(
          hue,
          vec3(
            exp(path.mul(GLASS.volumeScatterSaturate).negate())
              .oneMinus()
              .mul(GLASS.volumeScatterAbsorb),
          ),
        ),
      );
    scatter.assign(mix(clearScatter, milkyScatter, milk));
    transmitTint.assign(pow(kept, vec3(path.mul(GLASS.volumeAbsorb))));
  });

  // What lies behind, shifted as a slab one block thick shifts it.
  const sampleUv = vec2(screenUv).toVar("glassSampleUv");
  If(i.opticsA.x.greaterThan(0).and(c.sceneDepthReady.greaterThan(0.5)), () => {
    const incident = viewDir.negate();
    const inside = refract(incident, normal, float(1).div(ior));
    const insideCos = max(dot(inside, normal.negate()), GLASS.minInsideCos);
    const exit = i.worldPosition.add(
      inside.mul(float(GLASS.slabThickness).div(insideCos)),
    );
    const travelled = exit.sub(i.worldPosition);
    const shift = travelled.sub(incident.mul(dot(travelled, incident)));
    const project = (p: Vec3Node) => {
      const view = cameraViewMatrix.mul(vec4(p, 1)) as unknown as Vec4Node;
      const clip = cameraProjectionMatrix.mul(view) as unknown as Vec4Node;
      return ndcToTargetUv(clip.xy.div(max(clip.w, 1e-4)) as Vec2Node);
    };
    const uvShift = project(i.worldPosition.add(shift)).sub(
      project(i.worldPosition),
    );
    const behindZ = toZ(c.sceneDepth.sample(screenUv).level(float(0)).r);
    // The scene behind the pane's own pixel lies behind the pane, or the
    // depth read cannot be trusted this frame: then the shift is taken for
    // a background half again as far as the pane, and nothing is rejected.
    const isDepthSane = behindZ.greaterThan(i.viewDepth.sub(GLASS.foregroundBias));
    const nearness = select(
      isDepthSane,
      i.viewDepth.div(max(behindZ, i.viewDepth)),
      float(GLASS.fallbackNearness),
    );
    const shifted = clamp(
      screenUv.add(uvShift.mul(nearness).mul(i.opticsA.x)),
      vec2(0.001),
      vec2(0.999),
    );
    // What stands in front of the pane is not behind it: keep the
    // straight view there.
    const shiftedZ = toZ(c.sceneDepth.sample(shifted).level(float(0)).r);
    const isForeground = isDepthSane.and(
      shiftedZ.lessThan(i.viewDepth.sub(GLASS.foregroundBias)),
    );
    sampleUv.assign(select(isForeground, screenUv, shifted));
  });
  const behind = c.sceneColor.sample(sampleUv).level(float(0)).rgb;

  // The sky along the mirrored ray, as the water reads it.
  const mirrored = reflect(viewDir.negate(), normal);
  const skyH = normalize(mirrored.mul(c.skyFogDimension).add(c.skyFogOffset)).y;
  const skyLit = mix(
    l.skyMiddleColor,
    l.skyTopColor,
    pow(max(skyH, 0), c.skyFogExponent),
  ).add(i.sky.glow(mirrored));
  const skyOpen = smoothstep(GLASS.skyOpenFrom, GLASS.skyOpenTo, i.sunExposure);
  const groundLight = i.lit
    .div(max(i.albedo, vec3(0.05)))
    .mul(GLASS.groundReflection);
  const reflection = glassMirrorNode(skyLit, groundLight, skyOpen, mirrored.y);

  // The sun's image in the face.
  const half = normalize(l.celestialDirection.add(viewDir));
  const nDotH = max(dot(normal, half), 0);
  const sunBeam = c.sunlightIntensity
    .mul(l.directSunlight)
    .mul(i.shadow)
    .mul(skyOpen)
    .mul(i.opticsA.w);
  const highlight = l.sunColor.mul(
    pow(nDotH, GLASS.highlightCorePower)
      .mul(GLASS.highlightCore)
      .add(pow(nDotH, GLASS.highlightSheenPower).mul(GLASS.highlightSheen))
      .mul(sunBeam)
      .mul(fresnel.add(0.04)),
  );

  // Glass behind glass, or in front of it: the pixel's product of what
  // every pane lets through (the accumulation's transmittance layer) over
  // this pane's own share, so a yellow pane and a blue one each pass the
  // scene as green. Without the layer this frame, the pane alone.
  const own = glassTransmittance(i.albedo, i.alpha);
  const others = vec3(1).toVar("glassOthers");
  const layerDebug = vec3(1).toVar("glassLayerDebug");
  If(c.glassLayerReady.greaterThan(0.5), () => {
    const layer = c.glassLayer.sample(screenUv).level(float(0)).rgb;
    layerDebug.assign(layer);
    // A solid draws no share into the layer (its path sets what it lets
    // through), so the layer is the other panes' alone.
    others.assign(
      clamp(
        select(isVolume, layer, layer.div(max(own, vec3(1e-3)))),
        vec3(0),
        vec3(1),
      ),
    );
  });
  const transmitted = behind
    .mul(transmitTint)
    .mul(others)
    .mul(fresnel.oneMinus());
  const pane = transmitted.add(reflection.mul(fresnel));
  // A volume's rims glow faintly toward grazing (`GlassOptics.glow`).
  const glow = i.opticsC
    ? select(isVolume, i.opticsC.x, float(0))
    : float(0);
  const rimGlow = pow(cosIncidence.oneMinus(), GLASS.glowPower).mul(glow);
  // A volume's colour is its own (`scatter`): no stained sheen of its art.
  const shaded = mix(pane, select(isVolume, scatter, i.lit), frost)
    .add(
      i.lit
        .mul(filterAmount)
        .mul(GLASS.stainedSheen)
        .mul(select(isVolume, float(0), float(1))),
    )
    .add(mix(i.lit, reflection, 0.5).mul(rimGlow))
    .add(highlight);
  // `shadowDebugMode` 9: a volume's path (see `volumeDebug`); 11-13, any
  // pane: what it reads behind it, its own tint, the other panes' share.
  const mode = l.shadowDebugMode;
  const paneDebug = select(
    mode.lessThan(11.5),
    behind,
    select(
      mode.lessThan(12.5),
      transmitTint,
      select(
        mode.lessThan(13.5),
        others,
        select(mode.lessThan(14.5), layerDebug, own),
      ),
    ),
  );
  // The air between the eye and the pane. What lies behind was drawn hazed
  // already, that air included, and the pane tinted its light with the
  // rest: a stained pane in total haze still drew the haze in its own
  // colour, and stood out of it from any distance. The air dims only what
  // the pane itself sends (its frost, sheen, mirror and the sun's image)
  // and adds its light untinted: the share of it the pane filtered out of
  // the view behind is handed back. Toward total haze that light is the
  // view behind itself (a cloud deck hazes out far later than the ground),
  // so the pane is gone where the ground beside it is.
  const through = transmitTint
    .mul(others)
    .mul(fresnel.oneMinus())
    .mul(frost.oneMinus());
  const air = mix(
    i.sky.fogTint(viewDir.negate(), true, i.haze),
    behind,
    smoothstep(GLASS.hazeGoneFrom, 1, i.haze.all),
  );
  const hazed = mix(shaded, mix(air, behind, through), i.haze.all);
  const color = select(
    isVolume.and(mode.greaterThan(8.5)).and(mode.lessThan(9.5)),
    volumeDebug,
    select(
      mode.greaterThan(10.5).and(mode.lessThan(15.5)),
      paneDebug,
      hazed,
    ),
  );
  // A volume weighs in its pixel as much as it hides: by its opacity's odds
  // (frost / (1 - frost)), so a solid all but opaque outweighs any pane
  // behind it in the weighted mix, which knows no order (OIT_COVERING_WEIGHT_MAX).
  const volumeWeight = frost.div(
    max(frost.oneMinus(), 1 / OIT_COVERING_WEIGHT_MAX),
  );
  const weight = max(
    max(i.alpha.mul(i.alpha), select(isVolume, volumeWeight, float(0))),
    GLASS.clearWeight,
  );
  return { color, weight };
}

/** sRGB byte to linear light, the way a texture sampled as sRGB reads. */
const SRGB_TO_LINEAR = Array.from({ length: 256 }, (_, byte) => {
  const c = byte / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
});

/**
 * The mean of a texture's texels as a smooth glass pane draws them (`smooth`):
 * the colour of its translucent texels (the coloured cells, not the lead
 * between them; every kept texel when none is translucent), averaged in
 * linear light as the shading reads texels, and the opacity of every texel
 * that is not a hole. `pixels` are RGBA8 sRGB. Null with no kept texel.
 */
export function meanGlassTexel(
  pixels: ArrayLike<number>,
  holeAlpha: number,
  solidAlpha: number,
): [number, number, number, number] | null {
  const hole = holeAlpha * 255;
  const solid = solidAlpha * 255;
  let kept = 0;
  let alpha = 0;
  const tint = [0, 0, 0];
  const all = [0, 0, 0];
  let tinted = 0;
  for (let i = 0; i + 3 < pixels.length; i += 4) {
    const a = pixels[i + 3];
    if (a < hole) continue;
    kept++;
    alpha += a;
    for (let c = 0; c < 3; c++) all[c] += SRGB_TO_LINEAR[pixels[i + c]];
    if (a < solid) {
      tinted++;
      for (let c = 0; c < 3; c++) tint[c] += SRGB_TO_LINEAR[pixels[i + c]];
    }
  }
  if (kept === 0) return null;
  const rgb = tinted > 0 ? tint.map((v) => v / tinted) : all.map((v) => v / kept);
  return [rgb[0], rgb[1], rgb[2], alpha / kept / 255];
}

const smoothstepCpu = (edge0: number, edge1: number, x: number) => {
  const t = Math.min(Math.max((x - edge0) / (edge1 - edge0), 0), 1);
  return t * t * (3 - 2 * t);
};

/**
 * The light one texel lets through, as `glassTransmittance` computes it on
 * the GPU (linear `rgb`, `alpha` 0..1): nothing through a solid texel, a
 * coloured texel's filter less what a pale one scatters.
 */
export function glassTransmittanceCpu(
  rgb: readonly [number, number, number],
  alpha: number,
): [number, number, number] {
  if (alpha >= GLASS.solidAlpha) return [0, 0, 0];
  const peak = Math.max(rgb[0], rgb[1], rgb[2]);
  const trough = Math.min(rgb[0], rgb[1], rgb[2]);
  const saturation = (peak - trough) / Math.max(peak, 1e-4);
  const coloured = smoothstepCpu(GLASS.colouredFrom, GLASS.colouredTo, saturation);
  const filterAmount = Math.min(Math.max(alpha * coloured * GLASS.filterGain, 0), 1);
  const frost = Math.min(Math.max(alpha * (1 - coloured), 0), 1);
  const out: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const filter = rgb[c] / Math.max(peak, 0.05);
    out[c] = (1 + (filter - 1) * filterAmount) * (1 - frost);
  }
  return out;
}

/**
 * The light a see-through face lets through on average (linear rgb): the
 * mean of `glassTransmittanceCpu` over every texel of the face, a hole
 * (alpha below `holeAlpha`) letting all of it through. What the sun's
 * translucent caster lets through over the whole face
 * (`ChunkMaterialOptions.castsMean`), holes and all: no pattern finer than
 * the face is left in the layer to alias, and the face's own texels come
 * back where a receiver can resolve them (`castsLattice`, measured against
 * this mean). `pixels` are RGBA8 sRGB. Null with no texel. With
 * `holesPassLight` false (a framed block, whose faces draw their frame
 * alone), the mean is over the texels that are not holes.
 */
export function meanGlassTransmittance(
  pixels: ArrayLike<number>,
  holeAlpha: number,
  holesPassLight = true,
): [number, number, number] | null {
  const hole = holeAlpha * 255;
  let kept = 0;
  const sum = [0, 0, 0];
  for (let i = 0; i + 3 < pixels.length; i += 4) {
    const a = pixels[i + 3];
    if (a < hole) {
      // A framed block's faces are drawn as their frame alone (joined
      // glass): its holes are no part of what casts.
      if (!holesPassLight) continue;
      kept++;
      for (let c = 0; c < 3; c++) sum[c] += 1;
      continue;
    }
    kept++;
    const through = glassTransmittanceCpu(
      [
        SRGB_TO_LINEAR[pixels[i]],
        SRGB_TO_LINEAR[pixels[i + 1]],
        SRGB_TO_LINEAR[pixels[i + 2]],
      ],
      a / 255,
    );
    for (let c = 0; c < 3; c++) sum[c] += through[c];
  }
  if (kept === 0) return null;
  return [sum[0] / kept, sum[1] / kept, sum[2] / kept];
}
