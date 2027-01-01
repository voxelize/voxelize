import {
  Color,
  DataTexture,
  FramebufferTexture,
  LinearFilter,
  Matrix4,
  type Texture,
  type TextureNode,
  type UniformArrayNode,
  type UniformNode,
  Vector2,
  Vector3,
  Vector4,
} from "three/webgpu";

import {
  createSurfaceWeatherUniforms,
  type SurfaceWeatherUniforms,
} from "../surface-weather";
import { WATER_OPTICS } from "../water-optics";
import { createWaterWaveTexture } from "../water-waves";

import { MAX_SHAKING_CROWNS } from "./crown-shaking";
import { MAX_PARTING_FEET } from "./plant-parting";
import { textureSlot, uniformArray, worldUniform } from "./uniforms";
import { createWaterModelUniforms } from "./water-model-uniforms";

/**
 * A uniform array the CPU edits in place: `value` is the array of three
 * objects (or numbers) writers mutate, `node` the TSL buffer that copies
 * them to the GPU once a render.
 */
export type ArrayUniform<T, N extends ArrayElementType> = {
  readonly value: T[];
  readonly node: UniformArrayNode<N>;
};

type ArrayElementType = "vec2" | "vec3" | "vec4" | "color";

export function arrayUniform<
  T extends Vector2 | Vector3 | Vector4 | Color,
  N extends ArrayElementType,
>(values: T[], type: N): ArrayUniform<T, N> {
  return {
    value: values,
    node: uniformArray(values, type) as unknown as UniformArrayNode<N>,
  };
}

/**
 * The frame a scene colour capture lands in: the frame drawn before the
 * water (`World.captureWaterRefraction`). Linear filtered so the refracted
 * floor bends smoothly between texels.
 */
export function makeSceneColorTexture(
  width = 1,
  height = 1,
): FramebufferTexture {
  const texture = new FramebufferTexture(width, height);
  texture.minFilter = LinearFilter;
  texture.magFilter = LinearFilter;
  return texture;
}

/**
 * Every world-wide input the chunk shading reads, as TSL nodes: `node.value`
 * is what the host writes, as it wrote the `{ value }` records these
 * replace. One set per world (`ChunkRenderer.uniforms`).
 */
export function createChunkUniforms() {
  return {
    // Weather on surfaces (surface-weather.ts): off until a host sets it.
    ...createSurfaceWeatherUniforms(),
    fogColor: worldUniform(new Color("#B1CCFD")),
    fogNear: worldUniform(100),
    fogFar: worldUniform(200),
    fogHeightOrigin: worldUniform(80),
    fogHeightDensity: worldUniform(0.005),
    /** 0..1 blend from horizontal to true 3D fog distance (caves). */
    fogVerticalBlend: worldUniform(0),
    /**
     * Aerial perspective (`skyFog`): x the haze per block of path at the
     * base height, y that base height, z the height over which the air
     * thins by e, w the most of the sky it can lay over a surface. Off
     * (w 0) unless the host turns it on.
     */
    aerialHaze: worldUniform(new Vector4(0, 64, 140, 0)),
    /**
     * Ground mist (`skyFog`), a low layer over water and low ground: x the
     * haze per block of path at its base and under it, y the height of that
     * base, z the height over which it thins by e, w the most of the sky it
     * can lay over a surface. Off (w 0) unless the host turns it on.
     */
    groundMist: worldUniform(new Vector4(0, 64, 3, 0)),
    /**
     * The banks it lies in: x how much thicker and thinner it gets (0 even,
     * 1 bare in the gaps), y how many blocks from one bank to the next, z
     * and w how far they have drifted along x and z (blocks).
     */
    groundMistBanks: worldUniform(new Vector4(0, 32, 0, 0)),
    /**
     * How it looks: x how many blocks round the eye stay clear of it, y how
     * much of the colour of the sky behind it takes on, from 0 (a grey as
     * bright as that sky) to 1 (the sky's own, as the haze does).
     */
    groundMistLook: worldUniform(new Vector2(0, 1)),
    windDirection: worldUniform(new Vector2(0.7, 0.7)),
    windOffset: worldUniform(new Vector2(0, 0)),
    windSpeed: worldUniform(1.0),
    ao: worldUniform(new Vector4(45.0, 105.0, 180.0, 255.0)),
    /** Biome tints by stage index (linear RGB multipliers). */
    stageTints: arrayUniform(
      Array.from({ length: 16 }, () => new Vector3(1, 1, 1)),
      "vec3",
    ),
    /**
     * The colour table: 16 linear RGB multipliers a face with a pigment mask
     * takes by its voxel stage. Entry 0 is the untinted material.
     */
    pigmentTints: arrayUniform(
      Array.from({ length: 16 }, () => new Vector3(1, 1, 1)),
      "vec3",
    ),
    /**
     * The feet that rooted plants make way for (`PlantParting`): where they
     * are in the world, and in w how hard they push. The first
     * `partingCount` of them are read.
     */
    parting: arrayUniform(
      Array.from({ length: MAX_PARTING_FEET }, () => new Vector4()),
      "vec4",
    ),
    partingCount: worldUniform(0, "int"),
    /**
     * The crowns that shake (`CrownShaking`): the trunk, the height their
     * leaves begin at (y) and their reach (w). Beside them how far they lean
     * towards x and z, how far their sprays tremble and where in it they are.
     * The first `shakingCrownCount` are read.
     */
    shakingCrowns: arrayUniform(
      Array.from({ length: MAX_SHAKING_CROWNS }, () => new Vector4()),
      "vec4",
    ),
    crownShakes: arrayUniform(
      Array.from({ length: MAX_SHAKING_CROWNS }, () => new Vector4()),
      "vec4",
    ),
    shakingCrownCount: worldUniform(0, "int"),
    faceShades: worldUniform(new Vector4(0.7, 0.85, 0.62, 1.0)),
    minLightLevel: worldUniform(0.04),
    baseAmbient: worldUniform(0.005),
    sunlightIntensity: worldUniform(1),
    time: worldUniform(0),
    lightIntensityAdjustment: worldUniform(0.8),
    atlasSize: worldUniform(16),
    showGreedyDebug: worldUniform(0),
    /**
     * The far layer's chunk-coverage mask and its placement, written by
     * `FarTerrain`: chunk fragments read them to yield their outer half
     * chunk to the far layer across a dithered band (see far-seam.ts).
     */
    farCoverMask: textureSlot("color", null, "filtered"),
    /** x, y: mask origin in chunk columns; z: blocks per chunk; w: texels per side. */
    farCover: worldUniform(new Vector4(0, 0, 16, 1)),
    /** The seam band's ramp scale; 0 keeps the loaded edge hard. */
    farSeam: worldUniform(0),
    skyFogTopColor: worldUniform(new Color(0.4, 0.6, 0.9)),
    skyFogMiddleColor: worldUniform(new Color(0.7, 0.8, 0.95)),
    skyFogBottomColor: worldUniform(new Color(0.15, 0.18, 0.25)),
    skyFogOffset: worldUniform(0),
    skyFogVoidOffset: worldUniform(1200),
    skyFogExponent: worldUniform(0.6),
    skyFogExponent2: worldUniform(1.2),
    skyFogDimension: worldUniform(2000),
    skyFogStrength: worldUniform(1.0),
    /**
     * The sky's own light, the same values the sky dome draws with
     * (`Sky.glow`), so every fogged surface glows toward the sun and moon
     * exactly as the sky behind it does. Black adds nothing.
     */
    skyGlowSunDirection: worldUniform(new Vector3(0, 1, 0)),
    skyGlowColor: worldUniform(new Color(0, 0, 0)),
    skySunHaloColor: worldUniform(new Color(0, 0, 0)),
    skyMoonHaloColor: worldUniform(new Color(0, 0, 0)),
    skySunDiscColor: worldUniform(new Color(0, 0, 0)),
    skyMoonDiscColor: worldUniform(new Color(0, 0, 0)),
    skyDiscRadii: worldUniform(new Vector2(0.07, 0.07)),
    /**
     * The moon's face: its phase as `moonPhaseLit` reads it in xy ((0, 1)
     * is full), and in z how many texels across it is drawn (0: smooth).
     */
    skyMoonFace: worldUniform(new Vector3(0, 1, 0)),
    /**
     * What the water refracts: a copy of the frame drawn before it, or with
     * order-independent transparency the scene target's own colour, read
     * while the blended layers draw elsewhere.
     */
    // A placeholder until the first refraction copy lands
    // (`World.captureWaterRefraction`): a capture is never bound uncopied.
    sceneColor: textureSlot("color", null, "filtered"),
    sceneTextureSize: worldUniform(new Vector2(1, 1)),
    waterRefractionReady: worldUniform(0),
    /**
     * The depth of the water near the panes in view, and how to read it
     * (`WaterDepthPass`): which side of the water each pane fragment draws.
     */
    waterDepth: textureSlot("depth"),
    waterDepthState: worldUniform(0),
    waterDepthViewport: worldUniform(new Vector2(1, 1)),
    waterDepthClip: worldUniform(new Vector2(0.1, 1000)),
    /**
     * Behind each pixel, the nearest place the water near the panes ends
     * (`WaterDepthPass`), and the frame's own depth as the water starts to
     * draw: the two ends of the run of water a tank window shows.
     */
    waterExitDepth: textureSlot("depth"),
    waterExitReady: worldUniform(0),
    sceneDepth: textureSlot("depth"),
    sceneDepthReady: worldUniform(0),
    waterRefractionStrength: worldUniform(0.08),
    /**
     * 1 while blocks declared glass draw as panes (`World.setRenderEffects`):
     * at 0 they draw as ordinary see-through blocks.
     */
    glassPanes: worldUniform(1),
    /**
     * 1 while glass panes draw their depth (`renderEffects.glassDepth`): the
     * tint deepens with the path through the block (Beer-Lambert) and the
     * faces catch a Fresnel rim of sky, so a glass cube's faces separate.
     */
    glassDepth: worldUniform(0),
    /**
     * Per pixel, the product of what every pane in front of the scene lets
     * through (the accumulation's transmittance layer), while `ready` is 1
     * this frame: a pane filters what lies behind it by every pane in the
     * pixel, so a yellow pane over a blue one shows green.
     */
    glassLayer: textureSlot("color"),
    glassLayerReady: worldUniform(0),
    /**
     * 1 while the glass layer's alpha holds the view's path through the
     * glass volumes in view this frame (`GlassOptics.volume`: the
     * order-independent transparency's volume pass adds each of their
     * faces' signed view depths into it). Read only by a volume's panes; no
     * texture of its own (the glass programs are at WebGPU's sixteen).
     */
    glassVolumeReady: worldUniform(0),
    // The shared wave field's tile (`water-waves.ts`): baked once a page
    // (about 30 ms of CPU, in the load phase), read by the vertex swell, the
    // surface normal and the caustics alike.
    waterNormalMap: textureSlot("color", createWaterWaveTexture()),
    cameraSubmersion: worldUniform(0),
    cameraWaterPlaneY: worldUniform(0),
    underwaterAmbient: worldUniform(new Color(0, 0, 0)),
    /** The water's view extinction against its tuned clarity (sun-scaled). */
    underwaterViewScale: worldUniform(1),
    /**
     * The turned share of the water around the camera
     * (`WaterOptics.turbidScatter`): its in-scatter times its share, and the
     * share (`lookAmount`). The fog takes the view apart into that share,
     * through fully turned water, and the rest through plain water.
     */
    underwaterTurbid: worldUniform(new Vector4(0, 0, 0, 0)),
    ...createWaterModelUniforms(),
  };
}

/**
 * The sun, the cascades and the water: the lighting half of the chunk
 * shading's inputs (`ChunkRenderer.shaderLightingUniforms`).
 */
export function createShaderLightingUniforms() {
  return {
    /**
     * The shading light: held above a minimum elevation, tilted off the
     * sun's plane, and blended toward the moon through twilight, so terrain
     * shading and shadows stay readable at every hour. Not where the sun is
     * drawn.
     */
    sunDirection: worldUniform(new Vector3(0.5, 1.0, 0.3).normalize()),
    /**
     * The celestial disc above the horizon as the sky box actually draws it
     * (`getVisibleDiscDirection`): the sun by day, the moon by night, never
     * clamped or tilted. Specular reflections read this, so the sun on the
     * water sits under the sun in the sky.
     */
    celestialDirection: worldUniform(new Vector3(0.5, 1.0, 0.0).normalize()),
    sunColor: worldUniform(new Color(1.0, 0.98, 0.9)),
    ambientColor: worldUniform(new Color(0.15, 0.17, 0.2)),
    shadowMap0: textureSlot("depth"),
    shadowMap1: textureSlot("depth"),
    shadowMap2: textureSlot("depth"),
    shadowMatrix0: worldUniform(new Matrix4()),
    shadowMatrix1: worldUniform(new Matrix4()),
    shadowMatrix2: worldUniform(new Matrix4()),
    cascadeSplit0: worldUniform(16),
    cascadeSplit1: worldUniform(48),
    cascadeSplit2: worldUniform(128),
    shadowBias: worldUniform(0.00018),
    shadowNormalBias: worldUniform(0.0015),
    shadowSlopeBiasScale: worldUniform(0.0012),
    shadowSlopeBiasMin: worldUniform(0.00012),
    shadowTopFaceBiasScale: worldUniform(1.0),
    shadowSideFaceBiasScale: worldUniform(1.0),
    shadowStrength: worldUniform(1.0),
    /**
     * The sun through see-through casters (`CSMRenderer`'s translucent
     * layer): the near cascades side by side, per texel the light the
     * nearest see-through caster lets through (rgb) and its depth (a). One
     * texture: the chunk shading is close to WebGPU's sixteen per stage.
     * Read only while `translucentShadowStrength` is above 0
     * (`sunTransmittance`).
     */
    translucentShadowAtlas: textureSlot("color"),
    /**
     * How many regions lie side by side in it: the near cascades' light,
     * then (while `translucentLatticeOn`) their lattice halves.
     */
    translucentShadowLayers: worldUniform(2),
    translucentShadowStrength: worldUniform(0),
    /**
     * 1 while the layer carries its lattice half (`translucent-lattice.ts`):
     * a receiver in a see-through face's light takes that face's own texel
     * where its sun ray crosses the face, so a stained pane's lead lattice
     * lands on the floor as drawn, as sharp as the texture and wherever the
     * layer's texels fall. The frame below is the one the half was drawn in
     * (`TranslucentLatticeFrame`), held until it is drawn again.
     */
    translucentLatticeOn: worldUniform(0),
    translucentLatticeOrigin: worldUniform(new Vector3()),
    translucentLatticeSunward0: worldUniform(new Vector3(0, 1, 0)),
    translucentLatticeSunward1: worldUniform(new Vector3(0, 1, 0)),
    translucentLatticeAxisU0: worldUniform(new Vector3()),
    translucentLatticeAxisU1: worldUniform(new Vector3()),
    translucentLatticeAxisV0: worldUniform(new Vector3()),
    translucentLatticeAxisV1: worldUniform(new Vector3()),
    /**
     * The sun's intensity as the sky gives it (the chunk set's own copy
     * keeps a floor of 0.05): what entity shadows fade with at night.
     */
    sunlightIntensity: worldUniform(1.0),
    /**
     * How much shadow-map depth one block toward the sun spans (cascade 0),
     * for an entity measuring its own body in the map.
     */
    shadowDepthPerBlock: worldUniform(0),
    /**
     * The share of the sun (the moon by night) that reaches the world as a
     * direct beam, 0..1: 1 under a clear sky, falling as cloud veils the
     * disc. What only a beam draws (glints on water, caustics, the disc
     * seen through the surface from below) scales by it; diffuse daylight
     * (`sunlightIntensity`) does not. A host with weather lowers it.
     */
    directSunlight: worldUniform(1.0),
    waterTint: worldUniform(new Color("#1F8BD8")),
    waterAbsorption: worldUniform(1),
    waterLevel: worldUniform(86),
    waterStreakStrength: worldUniform(0.1),
    waterFresnelStrength: worldUniform(0.5),
    /**
     * The share of the sky's mirror that fully turned water keeps (a
     * regional look: a muddy pool, a swamp's tea); the sun's glint keeps
     * `WATER_OPTICS.regionalLook.reflectionKeep` whatever this is.
     * The engine's own is `WATER_OPTICS.regionalLook.reflectionKeep`; a
     * host lowers it where turned water lies in shallow pools whose sky
     * reflection, seen at a grazing angle beside a dark bank, reads as a
     * hole in the ground.
     */
    waterLookMirror: worldUniform(WATER_OPTICS.regionalLook.reflectionKeep),
    /** 0..1 scale on the caustic net seen on submerged faces from below. */
    bedCausticScale: worldUniform(1),
    skyTopColor: worldUniform(new Color(0.4, 0.6, 0.9)),
    skyMiddleColor: worldUniform(new Color(0.7, 0.8, 0.95)),
    shadowDebugMode: worldUniform(0),
  };
}

export type ChunkUniforms = ReturnType<typeof createChunkUniforms> &
  SurfaceWeatherUniforms;
export type ShaderLightingUniforms = ReturnType<
  typeof createShaderLightingUniforms
>;

/** A texture input: `node.value` swaps the texture it reads. */
export type TextureInput = TextureNode & { value: Texture };
export type ScalarInput = UniformNode<number>;
export type { DataTexture };
