import { AdditiveBlending } from "three/webgpu";
import {
  abs,
  cameraPosition,
  clamp,
  cross,
  dot,
  exp,
  float,
  floor,
  Fn,
  length,
  max,
  min,
  mix,
  normalize,
  output,
  positionWorld,
  pow,
  select,
  smoothstep,
  sqrt,
  step,
  vec2,
  vec3,
  vec4,
} from "three/tsl";

import { WATER_OPTICS, WATER_VIEW_EXTINCTION } from "../water-optics";

import type { ChunkUniforms, ShaderLightingUniforms } from "./chunk-uniforms";
import {
  groundMistNode,
  groundMistTintNode,
  type GroundMistUniforms,
} from "./ground-mist";
import type { FloatNode, Vec2Node, Vec3Node, Vec4Node } from "./types";
import { waterlineViewNode } from "./water-view";

/** The inputs every fogged surface reads: the chunk set and the beam. */
export type SkyFogInputs = Pick<
  ChunkUniforms,
  | "fogColor"
  | "fogNear"
  | "fogFar"
  | "fogHeightOrigin"
  | "fogHeightDensity"
  | "fogVerticalBlend"
  | "aerialHaze"
  | "skyFogTopColor"
  | "skyFogMiddleColor"
  | "skyFogBottomColor"
  | "skyFogOffset"
  | "skyFogVoidOffset"
  | "skyFogExponent"
  | "skyFogExponent2"
  | "skyFogDimension"
  | "skyFogStrength"
  | "skyGlowSunDirection"
  | "skyGlowColor"
  | "skySunHaloColor"
  | "skyMoonHaloColor"
  | "skySunDiscColor"
  | "skyMoonDiscColor"
  | "skyDiscRadii"
  | "skyMoonFace"
  | "cameraSubmersion"
  | "cameraWaterPlaneY"
  | "underwaterAmbient"
  | "underwaterViewScale"
> &
  Pick<ShaderLightingUniforms, "directSunlight"> &
  // The view split at the waterline (Water 2.0): where a caller has it,
  // each pixel takes the side of the water its own view starts on.
  Partial<
    Pick<
      ChunkUniforms,
      | "cameraWaterline"
      | "waterlineState"
      | "waterPixelAngle"
      | "underwaterAbyssTint"
      | "underwaterTurbid"
    >
  > &
  // Mist over low ground, where a caller has it.
  Partial<GroundMistUniforms>;

/** What the air between the eye and a surface takes of its view. */
export type AirShare = {
  /** All of it, 0 (none) to 1: distance, fog line, haze and ground mist. */
  all: FloatNode;
  /** What the ground mist takes of it, where a caller has one. */
  mist: FloatNode | null;
};

const WATER_VIEW_EXTINCTION_VEC = vec3(
  WATER_VIEW_EXTINCTION.red,
  WATER_VIEW_EXTINCTION.green,
  WATER_VIEW_EXTINCTION.blue,
);

/** The sky's own light: its glow toward the sun and moon, and their discs. */
export type SkyGlowInputs = Pick<
  SkyFogInputs,
  | "skyGlowSunDirection"
  | "skyGlowColor"
  | "skySunHaloColor"
  | "skyMoonHaloColor"
  | "skySunDiscColor"
  | "skyMoonDiscColor"
  | "skyDiscRadii"
  | "skyMoonFace"
  | "directSunlight"
>;

/** Half the width of the moon's terminator, as a cosine: soft, not a knife. */
const MOON_TERMINATOR_SOFTNESS = 0.07;

/**
 * How much of the moon's face is lit at a point on its disc: 0 in shadow,
 * 1 in light. The disc is shaded as the sphere it stands for, so the
 * terminator is the ellipse a real moon shows and a crescent has horns.
 * `across` is the point's offset across the terminator in disc radii, and
 * `mu` the cosine of its angle off the centre of the face (1 at the centre,
 * 0 at the limb). `phase` is the light's direction in that frame, (across,
 * toward the eye): (0, 1) a full moon, (0, -1) a new one, (1, 0) the
 * positive half lit. A host that draws the moon shades it with this, and so
 * does the fog that carries the moon, so the two never disagree.
 */
export const moonPhaseLit = (
  across: FloatNode,
  mu: FloatNode,
  phase: Vec2Node,
): FloatNode =>
  // Biased by the phase's own depth so a full moon is lit to its limb and a
  // new one dark to it, where `mu` runs out and the dot product is zero.
  smoothstep(
    -MOON_TERMINATOR_SOFTNESS,
    MOON_TERMINATOR_SOFTNESS,
    across.mul(phase.x).add(mu.add(MOON_TERMINATOR_SOFTNESS).mul(phase.y)),
  ) as FloatNode;

/**
 * One texel of a moon drawn in pixels, decided at the texel's centre `q`
 * (in disc radii) and held across it: `inside` the disc or not, `lit` or
 * in shadow, with no shades between. `mu` is the cosine of the centre's
 * angle off the face. Texel `k` of a face `n` texels across has its centre
 * at `(k + 0.5) / (n / 2)`, counted from the middle of the face. As with
 * {@link moonPhaseLit}, the host's moon and the fog's are both made of
 * this, texel for texel.
 */
export const moonTexelFace = (q: Vec2Node, phase: Vec2Node) => {
  const rr = dot(q, q);
  const mu = sqrt(max(rr.oneMinus(), 0)) as FloatNode;
  return {
    inside: step(rr, 1) as FloatNode,
    lit: step(0.5, moonPhaseLit(q.y, mu, phase)) as FloatNode,
    mu,
  };
};

/**
 * The sky's own light along a unit ray. The sky dome draws it and every
 * fogged surface tints toward it, so a ridge hazed into a sunset glows
 * exactly like the sky behind it.
 */
export function skyGlow(u: SkyGlowInputs) {
  // Angle from each disc's centre as a chord: radians while small, and
  // monotonic all the way round, with no acos. The moon is opposite the sun.
  const discAngles = (ray: Vec3Node) => {
    const sunDot = dot(ray, u.skyGlowSunDirection);
    return {
      sunDot,
      sun: sqrt(max(sunDot.mul(-2).add(2), 0)),
      moon: sqrt(max(sunDot.mul(2).add(2), 0)),
      radii: max(u.skyDiscRadii, vec2(1e-3)),
    };
  };

  /**
   * The sky's own light along the unit ray `ray`: a broad aura around the
   * sun, alive before it rises (the "light is coming" of pre-dawn); a band
   * along the horizon on the sun's side; and round each disc a corona
   * hugging its limb inside the halo the haze scatters wider. All of it is
   * the beam's: cloud veils it.
   */
  const glow = (ray: Vec3Node): Vec3Node => {
    const angles = discAngles(ray);
    const aura = pow(max(angles.sunDot, 0), 14);
    const rayFlat = normalize(ray.xz.add(vec2(1e-5, 0)));
    const sunFlat = normalize(u.skyGlowSunDirection.xz.add(vec2(1e-5, 0)));
    const side = clamp(dot(rayFlat, sunFlat).mul(0.5).add(0.5), 0, 1);
    const band = exp(abs(ray.y).mul(-5.5)).mul(side).mul(side);
    // The corona runs on from the limb, in disc radii past it.
    const beyond = max(
      vec2(angles.sun, angles.moon).sub(angles.radii),
      0,
    ).div(angles.radii);
    return u.skyGlowColor
      .mul(min(aura.mul(0.85).add(band.mul(0.55)), 1))
      .add(
        u.skySunHaloColor.mul(
          exp(beyond.x.mul(-2.4))
            .add(exp(angles.sun.mul(-10)).mul(0.6))
            .add(exp(angles.sun.mul(-3.2)).mul(0.22)),
        ),
      )
      .add(
        u.skyMoonHaloColor.mul(
          exp(beyond.y.mul(-3))
            .mul(2.5)
            .add(exp(angles.moon.mul(-14)).mul(0.7))
            .add(exp(angles.moon.mul(-4)).mul(0.15)),
        ),
      )
      .mul(u.directSunlight);
  };

  /**
   * The sun's and the moon's discs along `ray`, for the fog alone (the host
   * draws the discs in the sky). Terrain hides a disc by depth even where
   * its fog has made it the sky's own colour, so without these a sun
   * setting behind a hazed-out ridge vanished in mid-air.
   */
  const discs = (ray: Vec3Node): Vec3Node => {
    const angles = discAngles(ray);
    const cover = smoothstep(
      angles.radii.mul(0.9),
      angles.radii.mul(1.1),
      vec2(angles.sun, angles.moon),
    ).oneMinus();
    const horizon = smoothstep(-0.035, 0.05, ray.y);
    // The moon's lit part alone, on the plane a host's billboard draws it
    // on: `along` the moon's path and `across` it. The sky spins about Z
    // and the moon's centre has no Z, so across the terminator is Z itself:
    // the same picture from moonrise to moonset.
    const moonDirection = u.skyGlowSunDirection.negate();
    const facing = dot(ray, moonDirection);
    const along = normalize(
      cross(vec3(0, 0, 1), moonDirection).add(vec3(1e-6, 0, 0)),
    );
    const onMoon = vec2(dot(ray, along), ray.z)
      .div(max(facing, 1e-4))
      .div(angles.radii.y);
    const phase = u.skyMoonFace.xy;
    const moonRadius = angles.moon.div(angles.radii.y);
    const smoothMoon = cover.y.mul(
      moonPhaseLit(
        onMoon.y,
        sqrt(max(moonRadius.mul(moonRadius).oneMinus(), 0)),
        phase,
      ),
    );
    // A moon drawn in texels is carried in the same texels.
    const half = max(u.skyMoonFace.z, 1).mul(0.5);
    const texel = moonTexelFace(
      floor(onMoon.mul(half)).add(0.5).div(half),
      phase,
    );
    const moon = select(
      u.skyMoonFace.z.greaterThan(0.5),
      texel.inside.mul(texel.lit).mul(step(0, facing)),
      smoothMoon,
    );
    return u.skySunDiscColor
      .mul(cover.x)
      .add(u.skyMoonDiscColor.mul(moon))
      .mul(horizon)
      .mul(u.directSunlight);
  };

  return { glow, discs };
}

const groundMistOf = (u: SkyFogInputs): GroundMistUniforms | null => {
  const { groundMist, groundMistBanks, groundMistLook } = u;
  return groundMist && groundMistBanks && groundMistLook
    ? { groundMist, groundMistBanks, groundMistLook }
    : null;
};

/** The sky's fog over one world's uniforms: its glow, gradient and haze. */
export function skyFog(u: SkyFogInputs) {
  const { glow, discs } = skyGlow(u);
  const groundMist = groundMistOf(u);

  /** The sky dome's two-ramp gradient along `ray` (camera-centred, as the dome draws it). */
  const dome = (ray: Vec3Node): Vec3Node => {
    const domePos = ray.mul(u.skyFogDimension);
    const h = normalize(domePos.add(u.skyFogOffset)).y;
    const h2 = normalize(domePos.add(u.skyFogVoidOffset)).y;
    const upper = mix(
      u.skyFogMiddleColor,
      u.skyFogTopColor,
      max(pow(max(h, 0), u.skyFogExponent), 0),
    );
    return mix(
      upper,
      u.skyFogBottomColor,
      max(pow(max(h2.negate(), 0), u.skyFogExponent2), 0),
    );
  };

  /**
   * How much fog a fragment at `worldPosition` takes, before the reveal and
   * the camera's submersion: distance fog (horizontal outdoors, true 3D
   * under cover), ground fog below the fog line, the haze of the air and the
   * mist on low ground (open air only). `flatDistance`, when
   * given, replaces the horizontal distance (a cloud deck hazes by its
   * distance scaled down, so it thins far later than the ground below).
   */
  const fogShare = (
    worldPosition: Vec3Node,
    flatDistance?: FloatNode,
  ): AirShare => {
    const flat = flatDistance ?? length(worldPosition.xz.sub(cameraPosition.xz));
    const depth = mix(
      flat,
      length(worldPosition.sub(cameraPosition)),
      u.fogVerticalBlend,
    );
    const distFog = smoothstep(u.fogNear, u.fogFar, depth);
    const heightFog = exp(
      u.fogHeightDensity
        .negate()
        .mul(max(u.fogHeightOrigin.sub(worldPosition.y), 0)),
    ).oneMinus();
    const heightDistScale = smoothstep(
      u.fogNear.mul(0.3),
      u.fogFar.mul(0.6),
      depth,
    );
    const range = max(distFog, heightFog.mul(heightDistScale));
    // Aerial perspective: the air between the eye and a far ridge scatters
    // the sky's light into the view, so each ridge sits a step paler and
    // bluer than the one before it, long before the range fog closes in.
    // Thickest low, thinning with the height the path runs at (its
    // midpoint); open air only: under rock the walls are near.
    const air = u.aerialHaze;
    const pathHeight = max(
      mix(cameraPosition.y, worldPosition.y, 0.5).sub(air.y),
      0,
    );
    const density = air.x.mul(exp(pathHeight.div(max(air.z, 1)).negate()));
    const aerial = exp(depth.mul(density).negate())
      .oneMinus()
      .mul(air.w)
      .mul(u.fogVerticalBlend.oneMinus());
    const clear = range.oneMinus().mul(aerial.oneMinus());
    if (!groundMist) return { all: clear.oneMinus(), mist: null };
    // Kept, for it is read for its share and again for its colour.
    const mist = groundMistNode(groundMist, worldPosition)
      .mul(u.fogVerticalBlend.oneMinus())
      .toVar();
    return { all: clear.mul(mist.oneMinus()).oneMinus(), mist };
  };

  /** All of {@link fogShare}. */
  const fogFactor = (
    worldPosition: Vec3Node,
    flatDistance?: FloatNode,
  ): FloatNode => fogShare(worldPosition, flatDistance).all;

  /**
   * The colour fog tints toward along `ray`: the sky behind, with its glow.
   * The discs come through only where the haze is all but total
   * ({@link haze}). What `share` says is ground mist has the mist's colour.
   */
  const fogTint = (
    ray: Vec3Node,
    withGlow: boolean,
    share?: AirShare,
  ): Vec3Node => {
    const tint = mix(u.fogColor, dome(ray), u.skyFogStrength);
    if (!withGlow) return tint;
    // The sky's own light belongs to open air: under rock (the same cover
    // that switches the fog to true 3D distance) there is no sky to see
    // through the walls, and a halo lit far cave walls pale blue-white.
    const lit = tint.add(
      glow(ray).mul(u.skyFogStrength).mul(u.fogVerticalBlend.oneMinus()),
    );
    return groundMist && share?.mist
      ? groundMistTintNode(
          groundMist,
          lit,
          share.mist.div(max(share.all, 1e-4)),
        )
      : lit;
  };

  /**
   * `color` hazed toward the sky along `ray` by `factor`. A solid surface
   * hazed out entirely is the sky, sun and moon included, so a sun setting
   * behind a ridge does not vanish in mid-air; one only partly hazed is
   * still a ridge, and the disc behind it stays hidden (weighting the disc
   * by the haze put half a moon over half-hazed trees). A see-through veil
   * (`isSolid` false: a cloud) lets the disc through as it hazes, so a sun
   * low behind the far, hazed deck still burns through it. `mist` is what
   * of `factor` the ground mist takes ({@link AirShare}).
   */
  const haze = (
    color: Vec3Node,
    ray: Vec3Node,
    factor: FloatNode,
    isSolid = true,
    mist: FloatNode | null = null,
  ): Vec3Node =>
    mix(color, fogTint(ray, true, { all: factor, mist }), factor).add(
      discs(ray)
        .mul(u.skyFogStrength)
        .mul(u.fogVerticalBlend.oneMinus())
        .mul(isSolid ? smoothstep(0.92, 1, factor) : factor),
    ) as Vec3Node;

  const underwater = underwaterFog(u);

  /**
   * The sky fog's share of the view at `worldPosition`, 0 (none) to 1 (all
   * of it): {@link fogShare} out of the water, under the terrain fade-in
   * (`reveal` 0 is all fog). What {@link apply} hazes a surface by, and what
   * a glass pane takes after its optics. "Out of the water" is the side of
   * the surface this pixel's view starts on: the eye's, or at the waterline
   * each pixel's own (`submersion`, as {@link apply} reads it).
   */
  const air = (
    worldPosition: Vec3Node,
    reveal: FloatNode,
    flatDistance?: FloatNode,
    submersion: FloatNode = submersionOf(worldPosition),
  ): AirShare => {
    const { all, mist } = fogShare(worldPosition, flatDistance);
    const dry = submersion.oneMinus();
    return {
      all: mix(1, all.mul(dry), reveal),
      mist: mist && mist.mul(dry).mul(reveal),
    };
  };

  /**
   * The finished fog on `color` at `worldPosition`: the sky fog (into the
   * sky's own colour, glow and discs), then the water the camera looks
   * through. `reveal` 0 draws the surface as pure fog tint (the terrain
   * fade-in), 1 fogs it normally. Additive effects (`isEmission`) only
   * attenuate. `flatDistance` as in {@link fogFactor}; `isSolid` as in
   * {@link haze}.
   */
  const apply = (
    color: Vec3Node,
    worldPosition: Vec3Node,
    reveal: FloatNode,
    isEmission = false,
    flatDistance?: FloatNode,
    isSolid = true,
  ): Vec3Node => {
    const ray = normalize(worldPosition.sub(cameraPosition));
    // The side of the water this pixel's view starts on: the eye's, or at
    // the waterline each pixel's own, with the meniscus between.
    const split = waterlineOf(worldPosition);
    const submersion = split?.submersion ?? u.cameraSubmersion;
    const { all, mist } = air(worldPosition, reveal, flatDistance, submersion);
    const fogged = isEmission
      ? color.mul(all.oneMinus())
      : haze(color, ray, all, isSolid, mist);
    const seen = underwater(fogged, worldPosition, isEmission, submersion);
    // The meniscus: the waterline seen edge-on, a thin dark line.
    return split
      ? (seen.mul(split.meniscus.mul(-0.65).add(1)) as Vec3Node)
      : seen;
  };

  const waterlineOf = (worldPosition: Vec3Node) =>
    u.cameraWaterline && u.waterlineState && u.waterPixelAngle
      ? waterlineViewNode(
          {
            cameraSubmersion: u.cameraSubmersion,
            cameraWaterline: u.cameraWaterline as unknown as Vec4Node,
            waterlineState: u.waterlineState as unknown as Vec3Node,
            waterPixelAngle: u.waterPixelAngle,
          },
          worldPosition,
        )
      : null;

  /** The side of the water a pixel's view of `worldPosition` starts on (see {@link apply}). */
  function submersionOf(worldPosition: Vec3Node): FloatNode {
    return waterlineOf(worldPosition)?.submersion ?? u.cameraSubmersion;
  }

  /**
   * {@link underwaterFog} on the side of the water each pixel's view starts
   * on, as {@link apply} takes it: what a glass pane is fogged with before
   * its optics, the waterline's split included.
   */
  const underwaterAt = (
    color: Vec3Node,
    worldPosition: Vec3Node,
    isEmission = false,
    submersion: FloatNode = submersionOf(worldPosition),
  ): Vec3Node => underwater(color, worldPosition, isEmission, submersion);

  return {
    glow,
    discs,
    dome,
    fogShare,
    fogFactor,
    fogTint,
    haze,
    underwater: underwaterAt,
    air,
    apply,
  };
}

export type SkyFogShading = ReturnType<typeof skyFog>;

/** The inputs of the fog the camera looks through under water. */
export type UnderwaterFogInputs = {
  cameraSubmersion: FloatNode;
  cameraWaterPlaneY: FloatNode;
  underwaterAmbient: Vec3Node;
  underwaterViewScale: FloatNode;
  /** The abyss's tint (`underwaterAbyssTint`); the classic grey tilt without it. */
  underwaterAbyssTint?: Vec3Node;
  /**
   * The turned share of the water around the camera (`underwaterTurbid`:
   * its in-scatter times its share, and the share). Without it the whole
   * view takes `underwaterViewScale` as one extinction.
   */
  underwaterTurbid?: Vec4Node;
};

/**
 * The water's in-scatter along a ray of unit direction `y` up, against the
 * ambient: brighter toward the surface the light comes from, and toward the
 * abyss's own colour looking down (`abyss`; the classic tilt without one).
 * One function for the fog, the sky dome and the underside's mirror.
 */
export function underwaterInScatterNode(
  ambient: Vec3Node,
  y: FloatNode,
  abyss?: Vec3Node,
): Vec3Node {
  const up = ambient.mul(y.mul(WATER_OPTICS.underwaterInScatterTilt).add(1));
  if (!abyss) return up as Vec3Node;
  return select(
    y.greaterThanEqual(0),
    up,
    ambient.mul(mix(vec3(1), abyss, clamp(y.negate(), 0, 1))),
  ) as unknown as Vec3Node;
}

/**
 * Per-channel (Beer-Lambert) fog along the camera's underwater view path,
 * clamped at the waterline plane so geometry above the surface only takes
 * the submerged segment. Emission loses light along the ray but gains no
 * ambient water light. Mixed in by the camera's submersion, so dry it is
 * the colour unchanged.
 *
 * Water that has partly turned to a regional look (`underwaterTurbid`) is
 * seen through as two shares, the way its surface shows it from above: the
 * turned share of the view passes through fully turned water (plain water's
 * extinction times `1 + regionalLook.viewExtinctionBoost`) and fades into
 * the look's own scatter within a block or two; the rest passes through
 * plain water. What lies ahead stays in sight under a veil as thick as the
 * water has turned, and wholly turned water is the one thick fog it was.
 */
export function underwaterFog(u: UnderwaterFogInputs) {
  return (
    color: Vec3Node,
    worldPosition: Vec3Node,
    isEmission = false,
    /** This pixel's side of the water (the waterline split); the eye's otherwise. */
    submersion: FloatNode = u.cameraSubmersion,
  ): Vec3Node => {
    const ray = worldPosition.sub(cameraPosition);
    const dist = max(length(ray), 1e-4);
    const toPlane = u.cameraWaterPlaneY
      .sub(cameraPosition.y)
      .mul(dist)
      .div(max(ray.y, 1e-4));
    const path = ray.y
      .greaterThan(1e-4)
      .select(min(dist, max(toPlane, 0)), dist);
    const turbid = u.underwaterTurbid;
    if (!turbid) {
      const transmit = exp(
        WATER_VIEW_EXTINCTION_VEC.negate().mul(path).mul(u.underwaterViewScale),
      );
      const inScatter = underwaterInScatterNode(
        u.underwaterAmbient,
        ray.y.div(dist),
        u.underwaterAbyssTint,
      );
      const fogged = isEmission
        ? color.mul(transmit)
        : color.mul(transmit).add(inScatter.mul(transmit.oneMinus()));
      return submersion
        .greaterThan(0.001)
        .select(mix(color, fogged, submersion), color);
    }
    // `underwaterViewScale` carries both shares as one number
    // (`1 + boost * share` times the plain water's); taken apart again here.
    const boost = WATER_OPTICS.regionalLook.viewExtinctionBoost;
    const share = turbid.w;
    const plainScale = u.underwaterViewScale.div(share.mul(boost).add(1));
    const plainDepth = WATER_VIEW_EXTINCTION_VEC.mul(path).mul(plainScale);
    const plain = exp(plainDepth.negate());
    const turned = exp(plainDepth.mul(-(1 + boost)));
    const transmit = mix(plain, turned, share);
    // The tilt toward the light (and the abyss) is a factor on the scatter,
    // so each share's own colour takes it: the mixed ambient less the
    // turned share's is the plain water's share.
    const tilt = (ambient: Vec3Node) =>
      underwaterInScatterNode(ambient, ray.y.div(dist), u.underwaterAbyssTint);
    const inScatter = tilt(
      max(u.underwaterAmbient.sub(turbid.xyz), 0) as Vec3Node,
    )
      .mul(plain.oneMinus())
      .add(tilt(turbid.xyz as Vec3Node).mul(turned.oneMinus()));
    const fogged = isEmission
      ? color.mul(transmit)
      : color.mul(transmit).add(inScatter);
    return submersion
      .greaterThan(0.001)
      .select(mix(color, fogged, submersion), color);
  };
}

/**
 * The world's fog as a scene fog node (`Scene.fogNode`): every node
 * material in the world that leaves `fog` on (the default) takes the same
 * sky fog and camera water the chunks wear, after its own shading. Additive
 * materials only fade, adding no fog colour. Materials that apply the fog
 * themselves (chunks, entity pools, the sky) turn `fog` off.
 */
export function worldFogNode(u: SkyFogInputs) {
  const fog = skyFog(u);
  return Fn((builder) => {
    const material = builder.material as { blending?: number } | null;
    const isAdditive = material?.blending === AdditiveBlending;
    return vec4(
      fog.apply(output.rgb, positionWorld, float(1), isAdditive),
      output.a,
    );
  })();
}
