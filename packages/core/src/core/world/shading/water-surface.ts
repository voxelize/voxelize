import {
  abs,
  cameraFar,
  cameraNear,
  cameraPosition,
  cameraProjectionMatrix,
  cameraViewMatrix,
  ceil,
  clamp,
  cos,
  Discard,
  dFdx,
  dFdy,
  dot,
  exp,
  float,
  floor,
  fract,
  Fn,
  If,
  length,
  log2,
  mat2,
  max,
  min,
  mix,
  normalize,
  pow,
  reflect,
  refract,
  screenCoordinate,
  select,
  sin,
  smoothstep,
  sqrt,
  step,
  vec2,
  vec3,
  vec4,
} from "three/tsl";

import { SURFACE_WEATHER as S } from "../surface-weather";
import {
  FLOW_CREST_PHASE_PER_HEIGHT,
  UNDERSIDE_CRITICAL_COS,
  WATER_OPTICS as W,
  WATER_PANE_EXTINCTION,
} from "../water-optics";
import {
  causticLightNode,
  prepareWaveLayers,
  WATER_CAUSTICS,
  WATER_FOAM,
  refractedTiltPerSlope,
  rippleFieldNode,
  WATER_WAVES,
  waveCurvatureNode,
  waveSlopeNode,
  type WaveMapNode,
} from "../water-waves";

import type { BlendedPassInputs } from "./chunk-material";
import type { ChunkUniforms, ShaderLightingUniforms } from "./chunk-uniforms";
import type { ChunkVaryings } from "./chunk-vertex";
import { ndcToTargetUv, perspectiveDepthToViewZ } from "./conventions";
import type { LocalLightShading } from "./local-lights";
import { simplexNoise3Node } from "./noise";
import { outwardFacing } from "./outward-face";
import { type SkyFogShading, underwaterInScatterNode } from "./sky-fog";
import type { SurfaceWeatherShading } from "./surface-weather";
import type { FloatNode, Vec2Node, Vec3Node, Vec4Node } from "./types";
import { sunShadow } from "./shadows";
import { marchWaterReflection } from "./water-reflection";
import {
  FALLS_ART,
  fallAirNode,
  fallFootNode,
  fallFrameNode,
  fallFrothNode,
  fallLookNode,
  fallMeanLookNode,
  fallToneNode,
  foamWebNode,
} from "./water-falls";
import { waterlineViewNode, waterRefractionOffsetNode } from "./water-view";

const vec3Of = (c: { red: number; green: number; blue: number }) =>
  vec3(c.red, c.green, c.blue);

const DOWNWELLING = vec3Of(W.downwellingExtinction);
const PANE_EXTINCTION = vec3Of(WATER_PANE_EXTINCTION);
const R = W.regionalLook;

export type WaterSurfaceInputs = {
  v: ChunkVaryings;
  /** The water's texture as lit like any face (outgoingLight). */
  lit: Vec3Node;
  /** The texture alpha after the alpha test. */
  alpha: FloatNode;
  totalLight: Vec3Node;
  shadow: FloatNode;
  sunExposure: FloatNode;
  voxelLight: Vec4Node;
};

export type WaterSurfaceDeps = {
  chunk: ChunkUniforms;
  lighting: ShaderLightingUniforms;
  sky: SkyFogShading;
  weather: SurfaceWeatherShading;
  local: LocalLightShading;
  /**
   * Shade continuously in world space (`renderEffects.smoothWater`): no
   * step per 1/16-block texel in the ripples, the Snell window, the rain
   * rings, the reflection's strength or the sun's glint. A program of its
   * own; without it the water builds exactly as before.
   */
  isSmooth?: boolean;
  /**
   * The order-independent pass the water draws in (its phase and the
   * separating surface: the depth of the water near the panes). While the
   * pass splits at that surface, the frame the water reads lacks what draws
   * after it (glass standing above this water, solid ice among it), so the
   * refraction reads only pixels this surface covers.
   */
  blended?: BlendedPassInputs | null;
};

/**
 * How far a fluid face is a slope down to a lower level, 0..1: its normal y
 * inside `WATER_OPTICS.spillSlope`, steep enough to be water running over
 * an edge and short of level.
 */
const spillSlopeOf = (normalY: FloatNode) => {
  const [steepFrom, steepTo, levelFrom, levelTo] = W.spillSlope;
  return smoothstep(steepFrom, steepTo, normalY).mul(
    smoothstep(levelFrom, levelTo, normalY).oneMinus(),
  );
};

/**
 * The normal a fluid face takes its light by (the chunk lighting's sun,
 * sky and face shade; the water's own reflection keeps the face's normal).
 * Water sloping down to a lower level is the face of the falling body, the
 * same water as the wall it runs into, so it is lit as that wall: its
 * normal laid level, by how far it is a slope (`spillSlopeOf`). Lit as its
 * own facet, each fold of a cascade (the triangles a surface takes where a
 * corner drops to the next level) turned to the sun and the sky that the
 * walls beside it turn from: lighter triangles among the walls, N.L 0.87
 * against 0.31 at midday, read as faces missing. A level surface and a wall
 * keep their own normal, and from under the water every face does.
 */
export const waterLightNormalNode = /*@__PURE__*/ Fn(
  ([normalX, normalY, normalZ, submersion]: [
    FloatNode,
    FloatNode,
    FloatNode,
    FloatNode,
  ]) => {
    const level = vec3(normalX, 0, normalZ);
    const run = max(length(level), 1e-4);
    const weight = spillSlopeOf(normalY).mul(
      clamp(submersion, 0, 1).oneMinus(),
    );
    return normalize(
      mix(vec3(normalX, normalY, normalZ), level.div(run), weight),
    );
  },
  {
    normalX: "float",
    normalY: "float",
    normalZ: "float",
    submersion: "float",
    return: "vec3",
  },
);

/**
 * How the falling body of water takes the light, against the surface model
 * every face takes: (sun share, sky weight, face shade). Water running over
 * an edge (`spill`, `waterSpillNode`) is one moving, aerated volume: light
 * enters it wherever it reaches it and scatters through it, so it is lit as
 * one mass, not as the block facets the mesher cuts it into. Every one of
 * its faces takes one face shade (the sides' mean) and the sky as a side,
 * and its sun is mostly the scattered share (`WATER_OPTICS.spillVolumeLight`),
 * with only a gentle wrapped lean toward the sun. Lit as facets, a fold of a
 * stepped stream facing -z beside a wall facing -x took face shade 0.85
 * against 0.7 and another sun: a lighter triangle on every corner where a
 * fold faces another axis than the wall beside it, read as a face missing.
 * A level surface, a window and anything seen from under the water
 * (`spill` 0) keep the surface model.
 */
export const waterBodyLightNode = /*@__PURE__*/ Fn(
  ([rawNdotL, surfaceNdotL, skyward, surfaceShade, sideShade, spill]: [
    FloatNode,
    FloatNode,
    FloatNode,
    FloatNode,
    FloatNode,
    FloatNode,
  ]) => {
    const body = rawNdotL
      .mul(W.spillVolumeLight.directional)
      .add(W.spillVolumeLight.scattered);
    return vec3(
      mix(surfaceNdotL, body, spill),
      mix(skyward, 0.5, spill),
      mix(surfaceShade, sideShade, spill),
    );
  },
  {
    rawNdotL: "float",
    surfaceNdotL: "float",
    skyward: "float",
    surfaceShade: "float",
    sideShade: "float",
    spill: "float",
    return: "vec3",
  },
);

/** How far a face is a side, as the water shading weighs it (`sideFace`). */
export const waterSideFaceOf = (normal: Vec3Node): FloatNode =>
  smoothstep(0.45, 0.9, max(abs(normal.x), abs(normal.z))) as FloatNode;

/**
 * How much a water face is water running over an edge, 0..1 (see
 * `WATER_OPTICS.spillAlpha`): a wall in the air (`sideFace`, not a tank
 * window `isPane`) or a surface sloping down to a lower level (normal y
 * inside `spillSlope`), seen from the air. A level surface, a window and
 * anything seen from under the water are not.
 */
export const waterSpillNode = /*@__PURE__*/ Fn(
  ([normalY, sideFace, isPane, submersion]: [
    FloatNode,
    FloatNode,
    FloatNode,
    FloatNode,
  ]) => {
    const wall = sideFace.mul(isPane.oneMinus());
    return clamp(max(wall, spillSlopeOf(normalY)), 0, 1).mul(
      clamp(submersion, 0, 1).oneMinus(),
    );
  },
  {
    normalY: "float",
    sideFace: "float",
    isPane: "float",
    submersion: "float",
    return: "float",
  },
);

/**
 * The slope-map gradients of every surface normal layer at this fragment,
 * taken at the top of the fragment (uniform control flow) so the samples in
 * the top-face branch can use them: the map's mip chain averages the
 * ripples flat as they go subpixel, which is the only distance fade the
 * ripple normal needs.
 */
function rippleLayers(
  chunk: ChunkUniforms,
  worldPosition: Vec3Node,
  isSmooth: boolean,
) {
  // The surface is drawn per 1/16-block texel: ripples sampled at texel
  // centres, so they step like the block art. Smooth water samples them
  // where the fragment is, continuous across texels and blocks. Either way
  // the layers are the shared wave field's (`water-waves.ts`): the swell
  // the vertices ride, and the field the caustics and the camera read.
  const rippleXZ = isSmooth
    ? worldPosition.xz
    : floor(worldPosition.xz.mul(16)).add(0.5).div(16);
  return prepareWaveLayers(rippleXZ as Vec2Node, chunk.time);
}

/** Projects a world point into the frame's uv (as the frame was drawn). */
const projectToUv = (p: Vec3Node): Vec2Node => {
  const view = cameraViewMatrix.mul(vec4(p, 1)) as unknown as Vec4Node;
  const clip = cameraProjectionMatrix.mul(view) as unknown as Vec4Node;
  return ndcToTargetUv(clip.xy.div(max(clip.w, 1e-4)) as Vec2Node);
};

/** The tilt a unit of surface slope gives a ray refracted into the water. */
const REFRACTED_TILT = refractedTiltPerSlope(W.refractiveIndex);

/** Past this depth (blocks) the caustics are not drawn (`WATER_CAUSTICS.cutoffBlocks`). */
const WATER_CAUSTICS_FADE_END = WATER_CAUSTICS.cutoffBlocks;

/** The share of the bed's light, seen through the water, that is the direct sun the caustics move. */
const WATER_CAUSTICS_SUN_SHARE = 0.8;

/**
 * The fluid branch of the chunk shading: the water surface seen from the
 * air (ripples, flow, reflection, glint, refraction through the floor, a
 * tank window's run of water) and from below (the Snell window), with the
 * water's own absorption on top. Discards the faces water should not show.
 */
export function waterSurface(deps: WaterSurfaceDeps) {
  const { chunk: c, lighting: l, sky, weather, local } = deps;
  const isSmooth = deps.isSmooth === true;
  const extinctionMu = DOWNWELLING.mul(
    l.waterAbsorption.mul(W.surfaceAbsorptionScale),
  );

  /** Prepared at the top of the fragment, before any branch. */
  const prepare = (v: ChunkVaryings) => ({
    layers: rippleLayers(c, v.worldPosition, isSmooth),
  });

  const shade = (
    inputs: WaterSurfaceInputs,
    prepared: ReturnType<typeof prepare>,
  ) => {
    const { v, totalLight, shadow, sunExposure, voxelLight } = inputs;
    const color = vec3(inputs.lit).toVar();
    const alpha = float(inputs.alpha).toVar();

    const waveTime = c.time.mul(0.0005);
    const wPos = v.worldPosition;
    const normal = v.worldNormal;
    const absNormal = abs(normal);
    const sideFace = smoothstep(0.45, 0.9, max(absNormal.x, absNormal.z));
    // Which side of the water this pixel's view starts on: the eye's own
    // submersion, or, while the camera is at the surface, each pixel's own
    // (`waterlineViewNode`): half the view under, half over.
    const view = waterlineViewNode(c, wPos);
    const submersion = view.submersion;
    // Water running over an edge (a terrace's front, a fall, a slope down
    // to the next level) is the falling body, whatever its tilt
    // (`waterSpillNode`). A fold of a stepped stream tilts up as much as
    // 0.6 to 0.9, and was shaded as level water by its tilt alone (the
    // ripples' normal, the top's sky mirror and crests, the bed refracted
    // through it) while the wall beside it was shaded as falling water: two
    // materials meeting along the fold's edge, a lighter triangle on every
    // corner. The body is one material: what is falling is no top.
    const spill = waterSpillNode(
      normal.y,
      sideFace,
      v.isFluidPane,
      submersion,
    ).toVar("waterSpill");
    const topFace = smoothstep(0.45, 0.9, normal.y)
      .mul(spill.oneMinus())
      .toVar("waterTopFace");

    // The regional look of the water here (a muddy pool, a swamp): how far
    // it has turned from the world's plain water, and the colour it takes.
    // Blended across the chunk's corners, so one water shades into another
    // over many blocks and never along an edge.
    const lookColor = v.waterLook.xyz.div(max(v.waterLook.w, 1e-3)).toVar();
    // Shaped (`amountCurve`): an even mix of the plain water with a look
    // reads grey, so the look comes on early and the mix stays at the rim.
    const turned = pow(clamp(v.waterLook.w, 0, 1).oneMinus(), R.amountCurve)
      .oneMinus()
      .toVar();
    const bodyTint = mix(l.waterTint, lookColor, turned).toVar();
    // Falling water and its froth take light in the water's own hue, so their
    // bright tones stay water and never turn to white paint on it.
    const waterHue = mix(
      vec3(1),
      bodyTint.div(max(max(bodyTint.x, bodyTint.y), max(bodyTint.z, 1e-3))),
      FALLS_ART.tint,
    );

    // In air, only the outward water face draws: the near wall, its back,
    // the far wall and the surface's underside would otherwise stack into
    // a milky pane. Under water both sides keep, so the surface shows from
    // below. Which side a draw shows is read per draw (`outwardFacing`): the
    // eye goes under and comes up again without a program being built.
    const isOutward = outwardFacing.toVar("waterOutward");
    If(submersion.lessThan(0.5).and(isOutward.not()), () => {
      Discard();
    });
    // While the view is split both sides draw (`setFluidMaterialSides`):
    // a pixel under the line sees the water from below, its back faces
    // only, as the whole view does with the eye under the surface.
    If(
      view.isLive
        .greaterThan(0.5)
        .and(submersion.greaterThanEqual(0.5))
        .and(isOutward),
      () => {
        Discard();
      },
    );
    // While the view is split, each pixel looks from its lens point: water
    // between the eye and the lens is behind the view.
    If(
      view.isLive
        .greaterThan(0.5)
        .and(length(cameraPosition.sub(wPos)).lessThan(c.cameraWaterline.w)),
      () => {
        Discard();
      },
    );
    // Under water, a vertical fluid face below the local surface is a seam
    // between two water voxels, not a boundary the eye can meet.
    If(
      submersion
        .greaterThanEqual(0.5)
        .and(sideFace.greaterThan(0.5))
        .and(v.isFluidPane.lessThan(0.5))
        .and(v.waterSurfaceY.sub(wPos.y).greaterThan(0.02)),
      () => {
        Discard();
      },
    );

    // A vertical face pressed against a see-through solid (a tank window)
    // is a pane: it draws at every angle as the tinted sheet of water it is.
    // Smooth water also takes a face it shows downward into the air as a
    // window: the underside of water over a glass ceiling, seen from the air
    // pocket below (a tunnel under a pond), is the water above, drawn through
    // its run to the surface; without it that face drew as a near-clear
    // surface and the water overhead vanished.
    const airSideFace = (
      isSmooth
        ? max(
            sideFace.mul(v.isFluidPane),
            smoothstep(0.45, 0.9, normal.y.negate()),
          )
        : sideFace.mul(v.isFluidPane)
    ).mul(submersion.oneMinus());
    const toCamera = cameraPosition.sub(wPos);
    const viewDir = normalize(toCamera);
    // Stepped water shades a top face texel by texel, from each 1/16-block
    // texel's centre: the view that sets its Fresnel, its reflection (sky
    // and frame), its Snell window and its highlights is the texel's, so a
    // reflected cloud or shore reads as crisp texels like the block art, not
    // an airbrushed smear. The geometry behind the surface (refraction,
    // depth) keeps each pixel's own ray.
    const shadePos = isSmooth
      ? wPos
      : mix(
          wPos,
          vec3(
            floor(wPos.x.mul(16)).add(0.5).div(16),
            wPos.y,
            floor(wPos.z.mul(16)).add(0.5).div(16),
          ),
          step(0.5, normal.y),
        );
    const shadeDir = isSmooth ? viewDir : normalize(cameraPosition.sub(shadePos));
    const geoNdotV = max(dot(normal, viewDir), 0);
    const distToCamera = length(toCamera);
    const paneZ = v.viewDepth;
    const screenUv = screenCoordinate.div(max(c.sceneTextureSize, vec2(1)));

    // The water a tank window looks into: from this pane to the first thing
    // behind it in the frame, but never past where the water ends.
    const paneTransmit = vec3(1).toVar();
    If(airSideFace.greaterThan(0.001), () => {
      const run = float(W.paneFallbackPathBlocks).toVar();
      If(
        c.waterExitReady
          .greaterThan(0.5)
          .or(c.sceneDepthReady.greaterThan(0.5)),
        () => {
          const toZ = (depth: FloatNode) =>
            perspectiveDepthToViewZ(
              depth,
              c.waterDepthClip.x,
              c.waterDepthClip.y,
            );
          const endZ = float(c.waterDepthClip.y).toVar();
          If(c.waterExitReady.greaterThan(0.5), () => {
            endZ.assign(min(endZ, toZ(c.waterExitDepth.sample(screenUv).r)));
          });
          If(c.sceneDepthReady.greaterThan(0.5), () => {
            endZ.assign(min(endZ, toZ(c.sceneDepth.sample(screenUv).r)));
          });
          run.assign(
            max(endZ.sub(paneZ), 0).mul(distToCamera).div(max(paneZ, 1e-3)),
          );
          // With only one of the two measured the run may overshoot.
          If(
            c.sceneDepthReady.lessThan(0.5).or(c.waterExitReady.lessThan(0.5)),
            () => {
              run.assign(min(run, W.paneFallbackPathBlocks));
            },
          );
        },
      );
      run.assign(min(run, W.paneMaxPathBlocks));
      paneTransmit.assign(exp(PANE_EXTINCTION.negate().mul(run)));
    });

    const rippleLod = smoothstep(
      W.rippleFadeStartBlocks,
      W.rippleFadeEndBlocks,
      distToCamera,
    ).oneMinus();
    const baseWaveLod = smoothstep(
      W.baseWaveFadeStartBlocks,
      W.baseWaveFadeEndBlocks,
      distToCamera,
    ).oneMinus();
    // How much of the sky this surface sees: open water 1, a pool sealed in
    // rock 0. Gates everything the sky and the sun put on the water.
    const skyOpen = smoothstep(
      W.skyExposureNone,
      W.skyExposureFull,
      sunExposure,
    );

    // The surface normal: top faces read the tileable ripple slope map at
    // three world scales (a swell, ripples on it, capillary texture on
    // those) plus the flow crests; sides keep the geometric normal.
    const waterNormal = vec3(normal).toVar();
    const causticLens = float(0).toVar();
    const crestMed = float(0.5).toVar();
    const crestFine = float(0.5).toVar();
    const flowTilt = vec2(0).toVar();
    const flowCrest = float(0).toVar();
    const ringCrest = float(0).toVar();
    const rippleLaplacian = float(0).toVar("waterRippleLaplacian");
    const foam = float(0).toVar("waterFoam");
    const foamHue = vec3(1).toVar("waterFoamHue");
    const rippleEnvelope = float(0).toVar("waterRippleEnvelope");
    If(topFace.greaterThan(0.001).and(normal.y.greaterThanEqual(0.5)), () => {
      // Flow: the rest height's contours are the crests of a flow running
      // downstream, continuous across the sheet; the wobble bends them so
      // they read as water, not as a survey map.
      const wobble = sin(
        wPos.x.mul(1.7).add(wPos.z.mul(1.1)).add(waveTime.mul(0.9)),
      )
        .mul(0.5)
        .add(
          sin(wPos.z.mul(2.3).sub(wPos.x.mul(0.7)).sub(waveTime.mul(1.3))).mul(
            0.35,
          ),
        );
      const phase = v.fluidRestY
        .mul(-FLOW_CREST_PHASE_PER_HEIGHT)
        .sub(waveTime.mul(W.flowBandSpeed))
        .add(wobble);
      const flowWave = cos(phase).mul(rippleLod);
      flowTilt.assign(v.fluidFlow.mul(flowWave));
      flowCrest.assign(flowWave.mul(min(length(v.fluidFlow), 1)));

      // The shared wave field's slope (smooth water reads each layer at one
      // isotropic level: with its continuous uv the gradients are real, and
      // a gradient read of the anisotropic tile takes up to that many
      // trilinear taps per layer on every grazing pixel, where the stepped
      // water's texel-constant uv reads one bilinear tap), plus the live
      // interactive ripples: one field, so the reflection, the refraction,
      // the caustics and the Snell window all bend with a splash. The
      // normal leans down the field's rise (`-gradient`).
      const field = waveSlopeNode(
        prepared.layers,
        isSmooth,
        c.waterNormalMap as unknown as WaveMapNode,
      );
      // Rings are a near thing (their crests are under a pixel far off).
      const ringSlope = vec2(0).toVar("waterRingSlope");
      If(c.waterRippleCount.greaterThan(0).and(rippleLod.greaterThan(0.001)), () => {
        // Stepped water reads the rings at the texel centre, as the field.
        const ringXZ = isSmooth
          ? wPos.xz
          : floor(wPos.xz.mul(16)).add(0.5).div(16);
        const rings = rippleFieldNode(
          c,
          ringXZ as Vec2Node,
          v.fluidRestY,
          c.time,
        );
        rippleLaplacian.assign(rings.laplacian);
        rippleEnvelope.assign(rings.envelope);
        ringSlope.assign(rings.slope.mul(rippleLod));
      });
      const slopeSum = field.slope.add(ringSlope).negate().toVar();
      crestMed.assign(field.crestMedium);
      crestFine.assign(field.crestFine);
      // The bump eases off toward grazing incidence, on the geometric
      // normal so the ripples cannot pump their own fade.
      const bumpScale = mix(W.grazingBumpKeep, 1, geoNdotV);
      const slope = slopeSum
        .mul(bumpScale)
        .add(flowTilt.mul(W.flowSlopeAmplitude))
        .toVar();

      // Rain rings on open water, where it rains rather than snows.
      If(c.surfaceWeather.x.greaterThan(0), () => {
        const sample = weather.sample(wPos.xz);
        const rain = clamp(c.surfaceWeather.x, 0, 1);
        const ringRain = rain
          .mul(skyOpen)
          .mul(weather.openAt(wPos, normal))
          .mul(weather.above(wPos.xz, wPos.y, sample.a).oneMinus())
          .mul(
            smoothstep(S.ringFadeFrom, S.ringFadeTo, distToCamera).oneMinus(),
          );
        If(ringRain.greaterThan(0), () => {
          const seconds = c.time.mul(0.001);
          const rippleXZ = isSmooth
            ? wPos.xz
            : floor(wPos.xz.mul(16)).add(0.5).div(16);
          const rings = weather.rings(rippleXZ, seconds, rain);
          const keep = ringRain.div(max(rain, 1e-4));
          slope.addAssign(rings.xy.mul(S.ringSlope).mul(keep));
          ringCrest.assign(min(rings.z, 1).mul(keep));
        });
      });

      const bent = normalize(vec3(slope.x, 1, slope.y));
      // A facet steep enough to reflect the view back into the water eases
      // toward flat, so the reflection never samples the sky from below.
      const foldProbe = reflect(shadeDir.negate(), bent);
      const foldback = pow(
        max(dot(normal, foldProbe), 0).oneMinus(),
        W.reflectionFoldbackExponent,
      ).mul(W.reflectionFoldbackStrength);
      waterNormal.assign(normalize(mix(bent, normal, foldback)));
      causticLens.assign(
        smoothstep(0, W.causticLensSlope, length(slope)).oneMinus(),
      );
    });

    const ndotv = max(dot(waterNormal, shadeDir), 0);
    const fresnelBase = mix(0.01, 0.04, topFace);
    const fresnelMax = mix(0.22, 0.56, topFace);
    const fresnelRaw = clamp(
      fresnelBase.add(l.waterFresnelStrength.mul(pow(ndotv.oneMinus(), 5))),
      0.01,
      fresnelMax,
    ).mul(mix(W.distantFresnelFactor, 1, baseWaveLod));
    // Three flat steps between the floor and the ceiling of the reflection.
    const fresnelSpan = fresnelMax.sub(fresnelBase);
    const fresnelStep = fresnelBase.add(
      floor(
        fresnelRaw.sub(fresnelBase).div(max(fresnelSpan, 1e-4)).mul(3).add(0.5),
      )
        .div(3)
        .mul(fresnelSpan),
    );
    // Head-on tank walls keep none of the lake-surface gloss.
    const airSideWeight = airSideFace.mul(ndotv);
    const airSideGloss = mix(1, W.airSideFaceGlossScale, airSideWeight);
    // Falling water is churned and aerated: it mirrors little
    // (`WATER_OPTICS.spillMirror`); a calm surface mirrors by Fresnel.
    const fresnel = (isSmooth ? fresnelRaw : fresnelStep)
      .mul(airSideGloss)
      .mul(mix(1, W.spillMirror, spill));

    const reflectDir = reflect(shadeDir.negate(), waterNormal);
    // The dome the sky draws, along the reflected ray, with its own light.
    const skyH = normalize(
      reflectDir.mul(c.skyFogDimension).add(c.skyFogOffset),
    ).y;
    const skyLit = mix(
      l.skyMiddleColor,
      l.skyTopColor,
      pow(max(skyH, 0), c.skyFogExponent),
    ).add(sky.glow(reflectDir));
    // A surface that sees no sky mirrors the rock around it instead, with a
    // faint sheen of the water's own tint so the ripples still show.
    const skyAboveOrEnclosed = mix(
      totalLight
        .mul(W.enclosedReflectance)
        .add(bodyTint.mul(W.enclosedTintFloor * W.enclosedSheenStrength)),
      skyLit,
      skyOpen,
    );
    // From below, the surface transmits sky only within the Snell window.
    const snellWindow = smoothstep(
      0.55,
      0.78,
      abs(dot(waterNormal, shadeDir)),
    ).mul(topFace);
    const skyReflection = mix(
      skyAboveOrEnclosed,
      mix(c.underwaterAmbient, skyAboveOrEnclosed, snellWindow),
      submersion,
    );
    // What the surface mirrors of the frame drawn before it: the trees
    // along the bank, the far shore, a mountain. Where the march finds
    // nothing (sky, or off the frame) the sky reflection stays.
    const reflection = vec3(skyReflection).toVar("waterReflection");
    If(
      topFace
        .greaterThan(0.5)
        .and(submersion.lessThan(0.5))
        .and(reflectDir.y.greaterThan(0))
        .and(c.sceneDepthReady.greaterThan(0.5))
        .and(c.waterRefractionReady.greaterThan(0.5))
        .and(c.waterScreenReflections.greaterThan(0.5)),
      () => {
        const mirrored = marchWaterReflection(
          c,
          shadePos.add(normal.mul(0.05)),
          reflectDir,
          distToCamera,
        );
        reflection.assign(mix(skyReflection, mirrored.color, mirrored.weight));
      },
    );

    // Lobes, glint and caustics all mirror the drawn disc and are the
    // sun's beam: a sky that scatters it leaves none to mirror.
    const sunBeam = c.sunlightIntensity.mul(l.directSunlight).mul(skyOpen);
    const halfVec = normalize(l.celestialDirection.add(shadeDir));
    let spec32: FloatNode = max(dot(waterNormal, halfVec), 0);
    for (let k = 0; k < 5; k++) spec32 = spec32.mul(spec32);
    const specMed = spec32
      .mul(spec32)
      .mul(spec32)
      .mul(sunBeam)
      .mul(W.specularMediumStrength);
    const lobes = spec32
      .mul(sunBeam)
      .mul(
        topFace
          .mul(W.specularBroadTopStrength)
          .add(W.specularBroadBaseStrength),
      )
      .add(specMed);
    // Texel-stepped water (the block art's look): the sun's lobes in flat
    // quarter steps per texel, crisp-edged, so no soft airbrushed blob
    // spreads over the surface; the faint skirt of a lobe rounds to none.
    const specular = l.sunColor
      .mul(isSmooth ? lobes : floor(lobes.mul(4).add(0.5)).div(4))
      .toVar();
    // The reflected sun: a tight disc up close, where the rippled normal
    // shatters it into glitter; wider and dimmer far off.
    const sunAlignment = max(dot(reflectDir, l.celestialDirection), 0);
    const glintNear = smoothstep(
      W.sunGlintStartCos,
      W.sunGlintFullCos,
      sunAlignment,
    ).mul(W.sunGlintStrength);
    const glintFar = smoothstep(
      W.sunGlintFarStartCos,
      W.sunGlintFullCos,
      sunAlignment,
    ).mul(W.sunGlintFarStrength);
    // The glint in three flat steps: sparks, not a soft blob (smooth water:
    // the continuous glint, so no stepped edge rings it).
    const glintLevel = mix(glintFar, glintNear, rippleLod);
    const glint = (
      isSmooth
        ? glintLevel
        : floor(glintLevel.div(W.sunGlintStrength).mul(3).add(0.5))
            .div(3)
            .mul(W.sunGlintStrength)
    )
      .mul(topFace)
      .mul(submersion.oneMinus());
    specular.addAssign(l.sunColor.mul(glint.mul(sunBeam)));
    // The lobes and the glint are the sun's own light mirrored, so they
    // reach only water the sun reaches: the shadow map and the voxel's
    // sunlight, as the sun's diffuse light and the caustics take them.
    // Root cause of glints sparkling at a wall's foot in its shadow: they
    // were scaled by the sky's beam alone (`sunBeam`), never by the
    // shadow. Stepped water reads the shadow at the texel's centre, so a
    // shadow's edge falls on the texel grid like the block art's, each
    // texel lit or shaded whole; the read is only made where the sun's
    // mirror shows at all.
    const sunVisible = clamp(shadow.mul(sunExposure), 0, 1).toVar(
      "waterSunVisible",
    );
    if (!isSmooth) {
      If(
        topFace
          .greaterThan(0.5)
          .and(dot(specular, vec3(1 / 3)).greaterThan(0.002)),
        () => {
          sunVisible.assign(
            clamp(
              sunShadow(l)({
                worldPosition: shadePos,
                normal,
                viewDepth: v.viewDepth,
                sunExposure,
                ndotl: dot(normal, l.sunDirection),
                options: { isFast: true },
              }).mul(sunExposure),
              0,
              1,
            ),
          );
        },
      );
    }
    specular.mulAssign(sunVisible);
    specular.mulAssign(airSideGloss);
    // Torch sparkle: the clustered lights are the only local sources with a
    // position to reflect. A tank window takes none (a flat mirror smeared
    // a lamp's glare across the glass).
    specular.addAssign(
      local
        .specular(shadePos, waterNormal, shadeDir, voxelLight.xyz)
        .mul(airSideFace.oneMinus()),
    );

    // Turned water gives up the texture's own blue for its colour, at the
    // texture's brightness, so the ripple art still reads in it.
    const baseWater = mix(
      inputs.lit,
      mix(
        lookColor
          .mul(dot(inputs.lit, vec3(0.2126, 0.7152, 0.0722)))
          .mul(R.bodyGain),
        inputs.lit,
        R.textureKeep,
      ),
      turned,
    );
    const depthFactor = exp(distToCamera.mul(-0.008)).oneMinus();
    const verticalDepthFactor = exp(
      max(v.waterSurfaceY.sub(wPos.y), 0).mul(-W.downwellingExtinction.green),
    ).oneMinus();
    // The tint is the water's colour, lit the way the surface stands where
    // it sees no sky, down to a floor that keeps it from going black.
    const enclosedLight = max(
      clamp(totalLight, 0, 1),
      vec3(W.enclosedTintFloor),
    );
    const waterTint = bodyTint.mul(mix(enclosedLight, vec3(1), skyOpen));
    const waterColor = mix(
      mix(baseWater, waterTint, 0.1),
      mix(baseWater, waterTint, 0.28),
      max(depthFactor, verticalDepthFactor).mul(0.72),
    ).toVar();
    // Head-on air-side faces stay a coloured window, not a frosted pane.
    waterColor.assign(
      mix(waterColor, bodyTint, airSideWeight.mul(W.airSideFaceTintMix)),
    );
    // What the run behind a window scatters toward the eye.
    const paneScatter = mix(
      c.underwaterAmbient,
      lookColor.mul(R.scatterGain),
      turned,
    ).mul(mix(enclosedLight, vec3(1), skyOpen));
    const paneFog = dot(paneTransmit, vec3(1 / 3)).oneMinus();

    // Falling water draws its own sheet over all of this (below).
    const isUnderSheet = c.waterFalls.x
      .greaterThan(0.5)
      .and(spill.greaterThan(0.999));
    const streakStrength = select(
      isUnderSheet,
      float(0),
      sideFace.mul(l.waterStreakStrength).mul(airSideGloss),
    );
    If(streakStrength.greaterThan(0.001), () => {
      const sideCoord = mix(wPos.z, wPos.x, step(absNormal.x, absNormal.z));
      const streakNoise = simplexNoise3Node(
        vec3(sideCoord.mul(1.4), wPos.y.mul(0.32).sub(waveTime.mul(0.75)), 17),
      );
      const fineNoise = simplexNoise3Node(
        vec3(sideCoord.mul(5), wPos.y.mul(0.9).sub(waveTime.mul(1.4)), 27),
      );
      const streak = smoothstep(
        0.35,
        0.95,
        streakNoise.mul(0.7).add(fineNoise.mul(0.3)),
      );
      const streakColor = mix(
        waterColor.mul(0.96),
        waterColor.add(waterTint.mul(0.08)),
        streak,
      );
      waterColor.assign(mix(waterColor, streakColor, streakStrength));
    });

    const surfaceRipple = float(0).toVar();
    If(topFace.mul(rippleLod).greaterThan(0.001), () => {
      // Crests of the medium and fine layers catch the sky.
      const crest = crestMed.mul(0.6).add(crestFine.mul(0.4));
      surfaceRipple.assign(
        smoothstep(W.crestHighlightStart, W.crestHighlightFull, crest).mul(
          rippleLod,
        ),
      );
      // Turned water is dull: its crests catch half the sky clear ones do.
      const highlight = mix(
        waterColor,
        skyReflection,
        mix(0.34, 0.34 * R.crestKeep, turned),
      );
      waterColor.assign(
        mix(
          waterColor,
          highlight,
          topFace.mul(surfaceRipple).mul(l.waterStreakStrength).mul(1.8),
        ),
      );
      // Crest tops of the flow train, broken up by the still ripple field.
      const band = smoothstep(0.15, 0.95, flowCrest).mul(
        crestMed.mul(2).sub(1).mul(0.3).add(0.7),
      );
      waterColor.assign(
        mix(waterColor, highlight, topFace.mul(band).mul(W.flowStreakStrength)),
      );
    });

    // The water the refraction sample is seen through: the column under a
    // top face down to its floor, or a wall's own voxel of water.
    const wallDepth = sideFace
      .mul(v.isFluidPane.oneMinus())
      .mul(W.wallPathBlocks);
    const floorDepth = min(
      v.fluidDepthBelow.mul(topFace).add(wallDepth),
      W.floorAbsorptionMaxDepth,
    );
    // Turned water is thick with what colours it: the bed under it is
    // lost within a couple of blocks, and no caustics reach it.
    const bodyHides = turned.mul(
      exp(floorDepth.mul(-R.bodyDensity)).oneMinus(),
    );
    // Down and back over the depth that absorbs (`absorbingDepth`), so a
    // shallow bed keeps its colour, as it does seen from below.
    const floorTransmit = exp(
      DOWNWELLING.negate()
        .mul(floorDepth.mul(floorDepth).div(floorDepth.add(W.shallowClearDepth)))
        .mul(W.floorAbsorptionPathScale),
    ).mul(bodyHides.oneMinus());
    const wetFloor = mix(1, W.wetFloorDarken, topFace);
    const caustic = causticLens
      .mul(causticLens)
      .mul(exp(v.fluidDepthBelow.mul(-W.causticDepthFalloff)))
      .mul(shadow.mul(sunExposure).mul(sunBeam))
      .mul(rippleLod)
      .mul(topFace)
      .mul(mix(1, R.causticKeep, turned));
    // With the field's caustics on (`waterCaustics.x`), the bed's light is
    // focused in the refraction below (`causticGain`), not by this lens.
    const isFieldCaustics = c.waterCaustics.x.greaterThan(0.5);
    const floorShade = floorTransmit
      .mul(wetFloor)
      .mul(
        select(isFieldCaustics, float(1), caustic.mul(W.causticStrength).add(1)),
      );
    const thicknessScatter = exp(floorDepth.mul(-W.shallowScatterDensity))
      .oneMinus()
      .mul(W.shallowScatterMaxMix);

    // The refraction composites the floor itself, so alpha left to the
    // blend only shows the dry ground a second time.
    const refractionLive = c.waterRefractionReady.mul(
      step(0.5, submersion).oneMinus(),
    );
    // From the air a wall is as much the surface as the top and takes its
    // opacity floor; from inside it is the way out and stays clear.
    const wallOpacity = mix(
      W.submergedWallAlphaScale,
      1,
      submersion.oneMinus(),
    );
    const refractionFace = max(topFace, sideFace.mul(wallOpacity));
    // What the capture is composited through: the surface (onto the bed
    // below it) and a tank window (onto the run of water behind it). A free
    // wall standing in air (a cascade, a column falling past a ledge) is the
    // water's own body: refracting the sky behind it through a block of
    // water that tints almost nothing drew it as clear glass, and the sides
    // of every waterfall vanished.
    const refracts = max(topFace, airSideFace);
    If(refractionFace.greaterThan(0.01), () => {
      const alphaFloor = mix(
        W.surfaceAlphaFloor,
        W.refractedSurfaceAlphaFloor,
        refractionLive.mul(refracts),
      )
        .mul(refractionFace)
        .mul(airSideFace.oneMinus());
      alpha.assign(max(alpha, alphaFloor));
    });
    alpha.mulAssign(mix(1, W.airSideFaceAlphaScale, airSideWeight));
    // A window shows the water behind it: with the capture live it draws
    // that view itself; without it the run's fog is a layer over the scene.
    alpha.assign(
      mix(alpha, mix(max(alpha, paneFog), 1, refractionLive), airSideFace),
    );
    // Seen from inside, a side face that is not a pane is the way out of
    // the water or the wall along an unloaded neighbour: both clear.
    const submergedSideClear = submersion
      .mul(sideFace)
      .mul(v.isFluidPane.oneMinus());
    alpha.mulAssign(submergedSideClear.oneMinus());
    alpha.assign(
      mix(
        alpha,
        1,
        fresnel.mul(fresnel).mul(topFace).mul(W.fresnelAlphaStrength),
      ),
    );
    // What the blend lets through is the frame behind the surface, drawn a
    // second time: the bed, and any body standing in the water. Turned
    // water covers both by its own opacity, with the capture or without.
    alpha.assign(max(alpha, bodyHides.mul(topFace)));

    // The body's own colour, before the refraction lays the bed in it:
    // what water running over an edge shows (see `spill` below).
    const bodyColor = vec3(waterColor).toVar("waterBodyColor");

    const refractedUv = vec2(screenUv).toVar();
    // `shadowDebugMode` 10: where the refraction's read is checked against
    // the water's own surface (blue), the surface is in the separator
    // (green) and a read was off it and fell back (red).
    const refractionDebug = vec3(0).toVar("waterRefractionDebug");

    If(
      c.waterRefractionReady
        .greaterThan(0.5)
        .and(refracts.greaterThan(0.01))
        .and(submersion.lessThan(0.5)),
      () => {
        // The view bends at the rippled surface and runs on to what lies
        // behind it: the image there shifts by where the bent ray ends
        // against where a flat surface's would, at the depth of what the
        // frame drew behind this pixel (`waterRefractionOffsetNode`). So the
        // shift grows with the water behind the surface and is nothing where
        // the water meets what it lies on: a rock or a shore at the waterline
        // never wobbles. (The shift was a fixed share of the screen per unit
        // of slope, whatever lay behind: up to ~40 pixels of warp on rock
        // under a film of water, and opaque pixels in front of the surface
        // pulled in.) Grazing views still fade it, where the displaced read
        // no longer lands behind the surface. `waterRefractionStrength` at
        // its default (0.08) is the physical shift.
        const incidence = smoothstep(
          W.refractionGrazingCutoffCos,
          W.refractionFullStrengthCos,
          clamp(dot(normal, viewDir), 0, 1),
        );
        const behindRun = float(0).toVar("waterBehindRun");
        If(c.sceneDepthReady.greaterThan(0.5), () => {
          const behindZ = perspectiveDepthToViewZ(
            c.sceneDepth.sample(screenUv).level(float(0)).r,
            c.waterDepthClip.x,
            c.waterDepthClip.y,
          );
          behindRun.assign(
            max(behindZ.sub(paneZ), 0).mul(distToCamera).div(max(paneZ, 1e-3)),
          );
        }).Else(() => {
          behindRun.assign(
            v.fluidDepthBelow.mul(topFace).div(max(geoNdotV, 0.2)),
          );
        });
        behindRun.assign(min(behindRun, W.paneMaxPathBlocks));
        const behindDepth = behindRun.mul(geoNdotV).toVar("waterBehindDepth");
        const shift = waterRefractionOffsetNode(
          viewDir.negate(),
          normal,
          waterNormal,
          float(1 / W.refractiveIndex),
          behindDepth,
        ).mul(c.waterRefractionStrength.mul(1 / 0.08).mul(incidence));
        const behindPoint = wPos
          .add(viewDir.negate().mul(behindRun))
          .toVar("waterBehindPoint");
        refractedUv.assign(
          clamp(projectToUv(behindPoint.add(shift)), vec2(0.001), vec2(0.999)),
        );
        // What stands in front of the surface is not behind it: a read that
        // lands on it (a rock rising out of the water, a bank) keeps the
        // straight view, so nothing opaque is ever pulled into the water.
        If(c.sceneDepthReady.greaterThan(0.5), () => {
          const readZ = perspectiveDepthToViewZ(
            c.sceneDepth.sample(refractedUv).level(float(0)).r,
            c.waterDepthClip.x,
            c.waterDepthClip.y,
          );
          If(readZ.lessThan(paneZ.sub(0.05)), () => {
            refractedUv.assign(screenUv);
          });
        });
        const blended = deps.blended;
        if (blended) {
          // Split at the water (phase above OIT_PHASE_ALL): what stands
          // above this surface (a sheet of ice's rim, a pillar in a pond)
          // draws after the water, so the frame holds what lies behind it
          // there: the dark water under the ice. A ripple that bends the
          // read up across the waterline found it, a sawtooth of dark gaps
          // along the lip. A read must land on this surface (the
          // separator, where this water is drawn into it); off it, the
          // water shows what lies straight below.
          If(blended.phase.greaterThan(0.5), () => {
            const surfaceZ = (uv: Vec2Node) =>
              perspectiveDepthToViewZ(
                blended.separatorDepth.sample(uv).level(float(0)).r,
                cameraNear,
                cameraFar,
              );
            const ownZ = surfaceZ(screenUv);
            const tolerance = paneZ.mul(0.1).add(0.5);
            const isTracked = abs(ownZ.sub(paneZ)).lessThan(tolerance);
            const isOffSurface = abs(
              surfaceZ(refractedUv).sub(ownZ),
            ).greaterThan(tolerance);
            If(isTracked.and(isOffSurface), () => {
              refractedUv.assign(screenUv);
            });
            refractionDebug.assign(
              vec3(
                select(isTracked.and(isOffSurface), float(1), float(0)),
                select(isTracked, float(1), float(0)),
                1,
              ),
            );
          });
        }
        // Caustics from the same field (`waterCaustics`): the sun's ray to
        // the bed point this pixel sees crossed the surface up-sun of it;
        // the field's curvature there focuses the light (each ripple a
        // lens), exactly as `causticFocusNode` lights the bed seen from
        // below. Only the sunlit share of the bed's light is focused.
        const causticGain = float(1).toVar("waterCausticGain");
        If(
          isFieldCaustics
            .and(topFace.greaterThan(0.5))
            .and(behindDepth.lessThan(WATER_CAUSTICS_FADE_END)),
          () => {
          const sunIn = refract(
            l.celestialDirection.negate(),
            vec3(0, 1, 0),
            1 / W.refractiveIndex,
          );
          const sunDown = max(sunIn.y.negate(), 0.2);
          // Up the sun's refracted ray from the bed to the surface (stepped
          // water: from the bed texel's centre, so the light is per texel).
          const bedXZ = isSmooth
            ? behindPoint.xz
            : floor(behindPoint.xz.mul(16)).add(0.5).div(16);
          const entry = bedXZ.sub(sunIn.xz.mul(behindDepth.div(sunDown)));
          // The bed's footprint on the screen (it lies about level).
          const footprint = length(behindPoint.sub(cameraPosition))
            .mul(c.waterPixelAngle)
            .div(max(viewDir.y, 0.15));
          const gain = causticLightNode({
            entryXZ: entry as Vec2Node,
            depth: behindDepth,
            timeMs: c.time,
            footprintBlocks: footprint,
            sunHeight: l.celestialDirection.y,
            tilt: float(REFRACTED_TILT).div(sunDown),
            strength: c.waterCaustics.y.mul(mix(1, R.causticKeep, turned)),
            map: c.waterNormalMap as unknown as WaveMapNode,
            ringLaplacian: rippleLaplacian,
          });
          // Only the bed's sunlit share is focused.
          const sunlit = clamp(shadow.mul(sunExposure).mul(sunBeam), 0, 1);
          causticGain.assign(
            mix(1, gain, sunlit.mul(WATER_CAUSTICS_SUN_SHARE)),
          );
          },
        );
        // The floor lit through the column, wet, lensed by the surface.
        const floorSeen = c.sceneColor
          .sample(refractedUv)
          .rgb.mul(floorShade)
          .mul(causticGain);

        // Through a window, the scene lies at the end of its run of water.
        const refracted = mix(
          floorSeen,
          floorSeen
            .mul(paneTransmit)
            .add(paneScatter.mul(paneTransmit.oneMinus())),
          airSideFace,
        );
        const tintAmount = fresnel
          .mul(0.28)
          .add(0.12)
          .add(surfaceRipple.mul(0.08))
          .add(thicknessScatter)
          .mul(mix(1, W.airSideFaceRefractionTintScale, airSideFace));
        waterColor.assign(
          mix(refracted, waterColor, mix(tintAmount, 1, bodyHides)),
        );
      },
    ).Else(() => {
      // No floor to shade: the caustics land on the surface layer instead.
      waterColor.mulAssign(caustic.mul(W.causticStrength * 0.5).add(1));
      waterColor.assign(
        mix(
          waterColor,
          paneScatter,
          airSideFace.mul(smoothstep(0, 0.3, paneFog)),
        ),
      );
    });

    // The bed fades with the measured local column, deepened by the frame's
    // depth where the mesher's few blocks of depth stop.
    If(topFace.greaterThan(0.5).and(submersion.lessThan(0.5)), () => {
      const columnDepth = float(v.fluidDepthBelow).toVar();
      If(c.sceneDepthReady.greaterThan(0.5), () => {
        const behindZ = perspectiveDepthToViewZ(
          c.sceneDepth.sample(refractedUv).r,
          c.waterDepthClip.x,
          c.waterDepthClip.y,
        );
        const behindPath = max(behindZ.sub(paneZ), 0)
          .mul(distToCamera)
          .div(max(paneZ, 1e-3));
        columnDepth.assign(behindPath.mul(max(viewDir.y, 0)));
      });
      const deepTransmit = exp(
        max(columnDepth.sub(W.deepSurfaceClearDepth), 0).mul(
          -W.deepSurfaceExtinction,
        ),
      );
      const deepScatter = mix(
        baseWater,
        c.underwaterAmbient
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
                .mul(min(columnDepth, 16))
                .mul(W.aboveSurfaceScatterDepthScale),
            ),
          ),
        skyOpen,
      );
      // Deep turned water stays its own colour: it has no clear depth to
      // fade into.
      waterColor.assign(
        mix(mix(deepScatter, waterColor, turned), waterColor, deepTransmit),
      );
      alpha.assign(alpha.oneMinus().mul(deepTransmit).oneMinus());

      // Foam (`waterFoam`): white water where the surface meets anything a
      // hand's depth under it (a shore, a rock, a creature standing in it),
      // and where rings churn it (a fall's foot, a splash), laced by the
      // shared tile's crests, drifting with the field: a band that thins
      // away from the contact, not a line per block.
      If(c.waterFoam.x.greaterThan(0), () => {
        const contact = smoothstep(
          c.waterFoam.y,
          0,
          columnDepth,
        );
        const churn = clamp(rippleEnvelope.mul(14), 0, 1).toVar();
        // Foam is a near thing: past a few dozen blocks its lace is under a
        // pixel and would only sparkle, so it fades out (never a speckle).
        const near = smoothstep(
          WATER_FOAM.fadeStartBlocks,
          WATER_FOAM.fadeEndBlocks,
          distToCamera,
        ).oneMinus();
        // The lace: the tile laid `blocks` wide, drifting. Read once per block
        // texel, one reading takes in all of the tile that texel covers.
        const laceAt = (
          at: Vec2Node,
          blocks: number,
          [alongX, alongZ]: readonly [number, number],
          texelsPerBlock = Infinity,
        ) => {
          const size = WATER_WAVES.texture.size / blocks;
          return c.waterNormalMap
            .sample(
              at
                .mul(1 / blocks)
                .add(vec2(waveTime.mul(alongX), waveTime.mul(alongZ))),
            )
            .level(
              log2(
                max(
                  distToCamera.mul(c.waterPixelAngle).mul(size),
                  Math.max(size / texelsPerBlock, 1),
                ),
              ),
            ).b;
        };
        // Dense where there is much of it, breaking into the lace's crests
        // away from there.
        const foamOf = (amount: FloatNode, lace: FloatNode) => {
          const threshold = amount.oneMinus().mul(0.85);
          return smoothstep(threshold, threshold.add(0.3), lace).mul(
            sqrt(amount),
          ) as FloatNode;
        };
        const amount = (isSmooth ? max(contact, churn) : contact)
          .mul(near)
          .toVar("waterFoamAmount") as FloatNode;
        If(amount.greaterThan(0.002), () => {
          const lace = laceAt(wPos.xz as Vec2Node, 1.7, [0.11, -0.07]);
          foam.assign(foamOf(amount, lace as FloatNode).mul(c.waterFoam.x));
        });
        // On stepped water the web that rings churn up is drawn like the
        // froth it runs out from: whole texels, in the froth's own tones. Two
        // readings of the lace make it, one turned and larger: alone, each
        // showed the same star again at every tile.
        if (!isSmooth) {
          If(churn.mul(near).greaterThan(0.002), () => {
            const { x, y: z } = shadePos.xz;
            const turned = vec2(
              x.mul(0.8).sub(z.mul(0.6)),
              x.mul(0.6).add(z.mul(0.8)),
            ) as Vec2Node;
            const lace = sqrt(
              laceAt(shadePos.xz as Vec2Node, 1.7, [0.11, -0.07], 16).mul(
                laceAt(turned, 2.3, [-0.06, 0.1], 16),
              ),
            ).mul(1.05);
            const web = foamWebNode(
              foamOf(churn as FloatNode, lace as FloatNode),
            ).toVar();
            const share = web.x.mul(near).mul(c.waterFoam.x).toVar();
            If(share.greaterThan(foam), () => {
              foam.assign(share);
              foamHue.assign(mix(vec3(1), waterHue, web.y));
            });
          });
        }
      });

      // Where a fall lands, the pool froths round its foot (`fallFrothNode`).
      // Water raised past its own level meets a standing column or a rock, and
      // `fallFootNode` tells which; all other water stops at that comparison.
      if (!isSmooth) {
        // How far the surface stands below the top of its block.
        const short = ceil(v.fluidRestY.sub(1e-3)).sub(v.fluidRestY).toVar();
        const level = 1 - W.fluidSurfaceHeight;
        const isRaised = short.lessThan(level - 0.002);
        If(c.waterFalls.x.greaterThan(0.5).and(isRaised), () => {
          const foot = fallFootNode(
            wPos.x,
            wPos.z,
            normal.x,
            normal.z,
            v.fluidFlow.x,
            v.fluidFlow.y,
            short.div(level),
          ).toVar();
          const near = smoothstep(
            WATER_FOAM.fadeStartBlocks,
            WATER_FOAM.fadeEndBlocks,
            distToCamera,
          ).oneMinus();
          const froth = fallFrothNode(
            wPos.x,
            wPos.z,
            foot.x,
            c.time.mul(0.001),
          ).toVar();
          const share = froth.x
            .mul(foot.y)
            .mul(min(c.waterFalls.y, 1))
            .mul(near)
            .toVar();
          If(share.greaterThan(foam), () => {
            foam.assign(share);
            foamHue.assign(mix(vec3(1), waterHue, froth.y));
          });
        });
      }
    });

    // Water running over an edge (a terrace's front, a fall, a slope down
    // to the next level) is moving water: its own body, not a window onto
    // the bed (`WATER_OPTICS.spillAlpha`).
    // Falling water and rapids (`water.falls`): one moving, aerated sheet of
    // the same water, in the sheet's own frame, across the fall and down it.
    // Air taken in grows with how far the water has fallen below its column's
    // top. Stepped water draws the sheet in overlapping flat-toned ribbons
    // (`water-falls.ts`). Smooth water lays the shared wave tile on it
    // (down the flow on water running to a drop), stretched long and running
    // down at the fall's speed: streaks of water pouring, whitewater toward
    // the foot, the water's own tinted body see-through between them.
    // Root cause of the "flat opaque slab": water running over an edge drew
    // its plain lit tint at 0.9 alpha whatever its height or motion (its
    // streaks moved the colour by a few percent), so a fall, a cascade's
    // risers and its folds read as one painted box per step.
    const isSheet = c.waterFalls.x
      .greaterThan(0.5)
      .and(submersion.lessThan(0.5));
    // Only where the surface tilts toward a drop: every spread flows, and a
    // film of flowing water treated as rapids drew as a tinted sheet over
    // the stone it runs on (the /dev pool turned blue).
    const rapids = topFace
      .mul(min(length(v.fluidFlow), 1))
      .mul(smoothstep(W.falls.rapidsTilt[0], W.falls.rapidsTilt[1], normal.y))
      .mul(W.falls.rapidsShare);
    const sheetShare = max(spill, rapids).toVar("waterSheetShare");
    const fallsSheetShare = select(
      c.waterFalls.x.greaterThan(0.5).and(submersion.lessThan(0.5)),
      sheetShare,
      float(0),
    );
    If(isSheet.and(sheetShare.greaterThan(0.001)), () => {
      const F = W.falls;
      const seconds = c.time.mul(0.001);
      const isWall = spill.greaterThan(rapids);
      const footprint = distToCamera
        .mul(c.waterPixelAngle)
        .div(max(geoNdotV, 0.25));
      const drop = v.waterSurfaceY.sub(wPos.y);
      const whiteLight = totalLight.mul(0.94).add(skyAboveOrEnclosed.mul(0.06));
      let sheetColor: Vec3Node;
      let sheetAlpha: FloatNode;
      if (isSmooth) {
        const fallen = clamp(drop.div(F.aerateBlocks), 0, 1);
        // A steep fold (a cascade's step) is churned from the first step: its
        // own column is short, so the height fallen in it says too little
        // (cascades read as dark clear wedges, the folds layered blue on
        // blue). A wall (a fall's face) and level water keep the ramp.
        const fold = smoothstep(F.foldTilt[0], F.foldTilt[1], normal.y).mul(
          smoothstep(F.foldTilt[2], F.foldTilt[3], normal.y),
        );
        const aeration = clamp(
          max(
            fallen.mul(F.aerationGain).add(F.aerationBase),
            fold.mul(F.foldAeration),
          ),
          0,
          1,
        ).mul(c.waterFalls.y);
        // A wall's frame: its horizontal axis across, the height down. Water
        // running to a drop: across and along its flow.
        const flow = normalize(v.fluidFlow.add(vec2(1e-4, 0)));
        const across = select(
          isWall,
          mix(wPos.z, wPos.x, step(absNormal.x, absNormal.z)),
          dot(wPos.xz, vec2(flow.y.negate(), flow.x)),
        );
        const along = select(
          isWall,
          wPos.y.add(seconds.mul(F.speed)),
          dot(wPos.xz, flow).negate().add(seconds.mul(F.speed * 0.6)),
        );
        const levelFor = (blocks: number) =>
          log2(max(footprint.mul(W.surfaceNormalTexture.size / blocks), 1));
        const coarse = c.waterNormalMap
          .sample(vec2(across.div(F.streakWide), along.div(F.streakLong)))
          .level(levelFor(F.streakWide)) as unknown as Vec4Node;
        const fine = c.waterNormalMap
          .sample(
            vec2(
              across.div(F.streakFine).add(0.37),
              along.mul(1.35).div(F.streakLong * 0.45),
            ),
          )
          .level(levelFor(F.streakFine)) as unknown as Vec4Node;
        const streak = coarse.b.mul(0.62).add(fine.b.mul(0.38));
        const white = smoothstep(
          aeration.oneMinus(),
          aeration.oneMinus().add(F.whiteSoftness),
          streak,
        );
        const body = bodyColor.mul(mix(0.82, 1.18, streak));
        sheetColor = mix(body, whiteLight, white.mul(0.92)) as Vec3Node;
        sheetAlpha = mix(F.clearAlpha, 0.97, white) as FloatNode;
      } else {
        // Stepped water draws the sheet as the block art draws running water
        // (`water-falls.ts`): layers of torn ribbons in a few flat tones,
        // pouring down a texel at a time. Root cause of the white stripes:
        // every texel column was a run of dashes of its own, nearly white on
        // a flat blue body, so a fall seen close was a wall of bars one texel
        // wide.
        const at = fallFrameNode(
          wPos.x,
          wPos.y,
          wPos.z,
          normal.x,
          normal.y,
          normal.z,
        ).toVar();
        // `waterSurfaceY` counts whole blocks of water over a wall's point,
        // the block at the edge among them: the texel's own depth in its
        // block carries the drop on between them, or the ribbons would widen
        // at every block line. Only a wall falls; a fold and a tilted top
        // stay glassy.
        const below = drop
          .sub(fract(floor(wPos.y.mul(16)).add(0.5).div(16)))
          .mul(step(absNormal.y, 0.02));
        const air = fallAirNode(below, c.waterFalls.y).toVar();
        const run = seconds.mul(F.speed);
        const look = fallLookNode(
          fallToneNode(at.x, at.y, at.z, run, air).toVar(),
          air,
        );
        // Far off, where a texel is under a pixel, the ribbons give way to
        // their mean: no flicker as sub-pixel texels slide by.
        const mean = fallMeanLookNode(air);
        const detail = smoothstep(
          FALLS_ART.detailFrom,
          FALLS_ART.detailTo,
          float(1 / FALLS_ART.texels).div(max(footprint, 1e-5)),
        );
        sheetColor = mix(
          bodyColor.mul(mix(mean.bright, look.bright, detail)),
          whiteLight.mul(waterHue),
          mix(mean.lift, look.lift, detail),
        ) as Vec3Node;
        sheetAlpha = mix(mean.alpha, look.alpha, detail) as FloatNode;
      }
      waterColor.assign(mix(waterColor, sheetColor, sheetShare));
      // A falling face is as see-through as its sheet; water running to a
      // drop keeps at least the surface's own opacity.
      alpha.assign(
        mix(alpha, select(isWall, sheetAlpha, max(alpha, sheetAlpha)), sheetShare),
      );
    }).ElseIf(spill.greaterThan(0.001), () => {
      waterColor.assign(mix(waterColor, bodyColor, spill.mul(W.spillBody)));
      alpha.assign(max(alpha, spill.mul(W.spillAlpha)));
    });

    // ...and it mirrors less of it: silt scatters light back out of the
    // body, so the water shows its own colour where clear water shows sky.
    // How much of the sky's mirror turned water keeps is the host's
    // (`waterLookMirror`); the sun's glint on its ripples keeps the
    // engine's share, so turned water that mirrors little sky still reads
    // as wet.
    color.assign(
      mix(
        waterColor,
        reflection,
        fresnel
          .mul(mix(1, l.waterLookMirror, turned))
          .mul(isSmooth ? 1 : mix(1, FALLS_ART.mirror, fallsSheetShare)),
      ).add(specular.mul(mix(1, R.reflectionKeep, turned))),
    );
    // Foam is white and rough: lit like a surface (the light this face
    // takes, with the sky's share), mirroring nothing.
    If(foam.greaterThan(0.001), () => {
      const foamLight = totalLight.mul(0.92).add(skyAboveOrEnclosed.mul(0.08));
      const foamColor = isSmooth ? foamLight : foamLight.mul(foamHue);
      color.assign(mix(color, foamColor, foam));
      alpha.assign(max(alpha, foam));
    });
    // A rain ring's crest catches the sky it mirrors.
    If(ringCrest.greaterThan(0), () => {
      color.assign(
        mix(
          color,
          weather.skyAlong(reflectDir).mul(1.15),
          ringCrest.mul(S.ringCrest).mul(topFace),
        ),
      );
    });

    // From below, the surface is a Snell window evaluated per 1/16-block
    // texel: inside the critical angle the frame drawn before the water,
    // dimming toward the rim by Fresnel; beyond it a mirror of the water
    // below, broken by the sun's glitter. The rim is decided per texel, so
    // it is a ragged pixel edge the ripples keep moving.
    If(submersion.greaterThan(0.5).and(topFace.greaterThan(0.5)), () => {
      const snellXZ = isSmooth
        ? wPos.xz
        : floor(wPos.xz.mul(16)).add(0.5).div(16);
      const ray = normalize(
        vec3(snellXZ.x, wPos.y, snellXZ.y).sub(cameraPosition),
      );
      const snellNormal = normalize(
        mix(
          vec3(0, 1, 0),
          waterNormal,
          rippleLod.mul(W.undersideWindowRippleKeep),
        ),
      );
      const cosI = clamp(dot(ray, snellNormal), 0, 1);
      const sinT2 = cosI
        .mul(cosI)
        .oneMinus()
        .mul(W.refractiveIndex * W.refractiveIndex);
      const inside = step(sinT2, 1);
      const cosT = sqrt(max(sinT2.oneMinus(), 0));
      const transmitted = inside.mul(
        pow(cosT.oneMinus(), 5).mul(0.98).add(0.02).oneMinus(),
      );

      // Beyond the window: the in-scatter along the reflected ray, lifted
      // toward the lit bed where the water under the surface is shallow.
      const down = reflect(ray, snellNormal);
      const shallow = smoothstep(
        0,
        W.undersideShallowBedDepth,
        v.fluidDepthBelow,
      )
        .oneMinus()
        .mul(W.undersideShallowBedLift);
      // The ripples as three flat steps of light and shade on the mirror
      // (smooth water: the continuous shade).
      const rippleFacing = clamp(
        dot(
          waterNormal.xz,
          normalize(l.celestialDirection.xz.add(vec2(1e-4))),
        ).mul(6),
        -1,
        1,
      );
      const ripple = isSmooth ? rippleFacing : floor(rippleFacing.add(0.5));
      const rippleShade = ripple.mul(W.undersideReflectionRipple).add(1);
      const mirror = mix(
        underwaterInScatterNode(
          c.underwaterAmbient,
          down.y,
          c.underwaterAbyssTint,
        ).mul(W.undersideReflectionScale),
        c.underwaterAmbient.mul(vec3(1.18, 1.12, 0.98)),
        shallow,
      ).mul(rippleShade);

      // The dry world's share through the surface, under the same ripple
      // shade so the band past the rim keeps moving with the waves.
      const leak = mix(
        W.undersideSceneGrazingShare,
        1,
        clamp(cosI.div(UNDERSIDE_CRITICAL_COS), 0, 1),
      ).mul(W.undersideSceneTransmit);

      // The sun through a ripple facet: a texel whose ray leaves the water
      // toward the sun glints, inside the window and at its rim.
      const out = refract(ray, snellNormal.negate(), W.refractiveIndex);
      const glitter = inside
        .mul(
          step(
            W.undersideGlitterCos,
            dot(out, l.celestialDirection).div(max(length(out), 1e-4)),
          ),
        )
        .mul(sunBeam)
        .mul(sunVisible);

      const snellAlpha = float(1).toVar();
      If(
        c.waterRefractionReady
          .greaterThan(0.5)
          .and(c.waterUndersideMirror.greaterThan(0.5))
          .and(c.sceneDepthReady.greaterThan(0.5)),
        () => {
          // One surface, both ways, from the field's normal: inside the
          // window the view leaves the water bent away from the vertical
          // (`out`), marched through the frame drawn before the water, so
          // the bank, a tree or the shore show squeezed into the window as
          // a real one shows them, and the sky along the bent ray where it
          // meets nothing; past the rim the surface reflects everything, and
          // the reflected ray marched down through the same frame mirrors
          // the bed and whatever is in the water (total internal
          // reflection), the water's in-scatter along it where it finds
          // nothing. One march a pixel: inside, the reflected share is the
          // in-scatter.
          const isInside = sinT2.lessThan(1);
          const airDir = normalize(out.add(vec3(0, 1e-4, 0)));
          const marchDir = select(isInside, airDir, down);
          const mirrored = marchWaterReflection(
            c,
            wPos.add(vec3(0, select(isInside, float(0.05), float(-0.05)), 0)),
            marchDir,
            distToCamera,
            "underside",
            { thicknessScale: 2.6, edgeFade: 0.16 },
          );
          const airH = normalize(
            airDir.mul(c.skyFogDimension).add(c.skyFogOffset),
          ).y;
          const airSky = mix(
            l.skyMiddleColor,
            l.skyTopColor,
            pow(max(airH, 0), c.skyFogExponent),
          ).add(sky.glow(airDir));
          const windowColor = mix(airSky, mirrored.color, mirrored.weight);
          // The mirror the frame cannot supply (the ray left the frame or ran
          // far) is the water's in-scatter, no brighter than what it mirrors.
          const reflected = mix(
            mirror.mul(1 / W.undersideReflectionScale),
            mirrored.color,
            mirrored.weight.mul(0.85),
          );
          color.assign(
            select(
              isInside,
              mix(mirror, windowColor.mul(W.undersideWindowGain), transmitted),
              reflected,
            ),
          );
        },
      ).ElseIf(c.waterRefractionReady.greaterThan(0.5), () => {
        // The frame drawn before water, shifted along the ripple slope more
        // toward the rim, where the surface bends the view most.
        const snellUv = screenUv.add(
          snellNormal.xz
            .mul(cosI.oneMinus())
            .mul(W.refractionSlopeScale * W.undersideDistortion)
            .mul(c.waterRefractionStrength),
        );
        const scene = c.sceneColor.sample(
          clamp(snellUv, vec2(0.001), vec2(0.999)),
        ).rgb;
        color.assign(
          mix(
            mix(mirror, scene.mul(rippleShade), leak),
            scene.mul(W.undersideWindowGain),
            transmitted,
          ),
        );
      }).Else(() => {
        // No capture: the scene behind shows through the blend instead.
        snellAlpha.assign(transmitted.oneMinus().mul(leak.oneMinus()));
        color.assign(mirror);
      });
      color.addAssign(
        l.sunColor
          .mul(glitter)
          .mul(W.undersideGlitterStrength)
          .div(max(snellAlpha, 0.05)),
      );
      alpha.assign(snellAlpha);
    });

    // Light the water over a point has taken. A falling sheet is lit from its
    // open side, not down through its own height: in stepped water its tones
    // carry that light, so a tall fall does not darken block by block.
    const litDepth = max(v.waterSurfaceY.sub(wPos.y), 0);
    color.mulAssign(
      exp(
        extinctionMu
          .negate()
          .mul(isSmooth ? litDepth : litDepth.mul(fallsSheetShare.oneMinus())),
      ),
    );
    If(
      l.shadowDebugMode
        .greaterThan(9.5)
        .and(l.shadowDebugMode.lessThan(10.5))
        .and(topFace.greaterThan(0.5)),
      () => {
        color.assign(refractionDebug);
        alpha.assign(1);
      },
    );

    return { color, alpha };
  };

  return { prepare, shade };
}

export type WaterSurfaceShading = ReturnType<typeof waterSurface>;
