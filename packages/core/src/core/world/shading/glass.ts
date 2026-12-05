import {
  abs,
  cameraPosition,
  cameraProjectionMatrix,
  cameraViewMatrix,
  clamp,
  dot,
  float,
  floor,
  If,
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

import type { ChunkUniforms, ShaderLightingUniforms } from "./chunk-uniforms";
import { ndcToTargetUv, perspectiveDepthToViewZ } from "./conventions";
import type { SkyFogShading } from "./sky-fog";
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
};

export const DEFAULT_GLASS_OPTICS: Readonly<GlassOptics> = Object.freeze({
  refraction: 1,
  ior: 1.5,
  reflection: 1,
  tint: 1,
  highlight: 1,
  smooth: 0,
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
  /** The voxel sunlight over which a face counts as open to the sky. */
  skyOpenFrom: 0.35,
  skyOpenTo: 0.95,
  /** What a face mirrors of a sky it cannot see, as a share of the sky. */
  enclosedReflection: 0.18,
  /** The mirror darkens toward the ground below the horizon to this share. */
  groundReflection: 0.3,
  /** The sun's mirror image: a sharp core and a soft sheen around it. */
  highlightCorePower: 3000,
  highlightCore: 6,
  highlightSheenPower: 180,
  highlightSheen: 0.25,
});

/**
 * A material's glass values as the shader reads them: two vec4s,
 * (refraction, ior, tint, highlight) and (reflection, smooth, -, -).
 */
export function packGlassOptics(
  optics: GlassOptics,
  a: Vector4,
  b: Vector4,
) {
  a.set(optics.refraction, optics.ior, optics.tint, optics.highlight);
  b.set(optics.reflection, optics.smooth > 0.5 ? 1 : 0, 0, 0);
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
  /** The texel as the surface shading lit (and fogged) it. */
  lit: Vec3Node;
  /** The sun reaching the face (cascades), 0..1. */
  shadow: FloatNode;
  /** The voxel's sunlight, 0..1: how open the face is to the sky. */
  sunExposure: FloatNode;
  /** (refraction, ior, tint, highlight) and (reflection, -, -, -). */
  opticsA: Vec4Node;
  opticsB: Vec4Node;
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

  // What lies behind, shifted as a slab one block thick shifts it.
  const screenUv = screenCoordinate
    .div(max(c.sceneTextureSize, vec2(1)))
    .toVar("glassScreenUv");
  const toZ = (depth: FloatNode) =>
    perspectiveDepthToViewZ(depth, c.waterDepthClip.x, c.waterDepthClip.y);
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
  const towardGround = smoothstep(0.05, -0.3, mirrored.y);
  const reflection = skyLit
    .mul(mix(1, GLASS.groundReflection, towardGround))
    .mul(mix(GLASS.enclosedReflection, 1, skyOpen));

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
  If(c.glassLayerReady.greaterThan(0.5), () => {
    const layer = c.glassLayer.sample(screenUv).level(float(0)).rgb;
    others.assign(clamp(layer.div(max(own, vec3(1e-3))), vec3(0), vec3(1)));
  });
  const transmitted = behind
    .mul(transmitTint)
    .mul(others)
    .mul(fresnel.oneMinus());
  const pane = transmitted.add(reflection.mul(fresnel));
  const color = mix(pane, i.lit, frost)
    .add(i.lit.mul(filterAmount).mul(GLASS.stainedSheen))
    .add(highlight);
  const weight = max(i.alpha.mul(i.alpha), GLASS.clearWeight);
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
