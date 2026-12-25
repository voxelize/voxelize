import {
  abs,
  clamp,
  cos,
  dFdx,
  dFdy,
  exp,
  float,
  Fn,
  If,
  length,
  log2,
  Loop,
  mat2,
  max,
  mix,
  sin,
  smoothstep,
  sqrt,
  texture,
  vec2,
  vec3,
} from "three/tsl";
import {
  DataTexture,
  LinearFilter,
  LinearMipmapLinearFilter,
  NoColorSpace,
  RepeatWrapping,
  RGBAFormat,
  UnsignedByteType,
  Vector4,
} from "three/webgpu";

import { uniformArray, worldUniform } from "./shading/uniforms";

/** A node sampling the shared tile: the chunk uniforms' slot, or `texture(getWaterWaveTexture())`. */
export type WaveMapNode = {
  sample(uv: unknown): { level(lod: unknown): unknown; grad(dx: unknown, dy: unknown): unknown };
};
import type { FloatNode, Vec2Node, Vec3Node, Vec4Node } from "./shading/types";
import {
  makeRidgeLattices,
  ridgedHeight,
  type WaterNormalTextureOptions,
} from "./water-normal-texture";

/**
 * One layer of the shared wave field: the baked tile (`WATER_WAVES.texture`)
 * laid over the water at one world scale, heading and speed.
 */
export type WaterWaveLayer = {
  /** World size (blocks) of one repeat of the tile. */
  readonly tileBlocks: number;
  /** The pattern's velocity, blocks per second, along world x and z. */
  readonly drift: readonly [number, number];
  /** Turns the tile (radians) so the layers' crests do not line up. */
  readonly rotation: number;
  /**
   * Scales the tile along its turned axes: a larger factor repeats sooner,
   * so ridges run long across the other axis, the way wind ripples run
   * across the wind.
   */
  readonly stretch: readonly [number, number];
  /**
   * The layer's height range in blocks: the tile's normalized height (0..1)
   * times this. Its slopes and curvature follow from it, so the surface the
   * vertices ride, the normal every effect reads and the caustics are one
   * field.
   */
  readonly amplitude: number;
  /**
   * Whether the vertex stage moves the surface by this layer. A water face
   * is a block across, so only layers several blocks long can move its
   * corners; finer layers are in the normal, the caustics and the CPU's
   * height only through their slope.
   */
  readonly displaces: boolean;
};

const WAVE_LAYERS: readonly WaterWaveLayer[] = Object.freeze([
  Object.freeze({
    tileBlocks: 40,
    drift: [0.5, 0.3] as const,
    rotation: 0.0,
    stretch: [1.0, 1.0] as const,
    amplitude: 0.117,
    displaces: true,
  }),
  Object.freeze({
    tileBlocks: 10,
    drift: [-0.25, 0.45] as const,
    rotation: 1.1,
    stretch: [1.0, 1.8] as const,
    amplitude: 0.036,
    displaces: true,
  }),
  Object.freeze({
    tileBlocks: 2.8,
    drift: [-0.3, -0.25] as const,
    rotation: 2.3,
    stretch: [1.0, 1.6] as const,
    amplitude: 0.0145,
    displaces: false,
  }),
]);

/**
 * The one wave field every view of the water reads (Water 2.0). The vertex
 * swell, the surface normal (reflection, refraction, glint, the Snell window
 * and the mirror under it), the caustics on whatever lies under the water,
 * the camera's waterline and anything floating sample it, on the GPU
 * (`waveSlopeNode`, `waveHeightNode`, `causticFocusNode`) and on the CPU
 * (`WaterWaveField`) alike, from the same baked tile and the same clock.
 * Interactive ripples (`WaterRipples`) add to it.
 */
export const WATER_WAVES = Object.freeze({
  /**
   * How the tile is baked: ridged noise, whose folds are sharp crests
   * between smooth troughs (the wind-ripple silhouette), wrapped so the
   * tile is seamless. Red/green: the slope, blue: the height, alpha: the
   * curvature (see {@link WATER_WAVES.curvatureStretch}).
   */
  texture: Object.freeze({
    size: 256,
    latticePeriod: 4,
    octaves: 2,
    gain: 0.5,
    ridgeSharpness: 1.3,
    seed: 1337,
    anisotropy: 4,
  }) as Readonly<WaterNormalTextureOptions>,

  /**
   * The stretch the alpha channel's curvature is baked for: the tile's
   * Laplacian taken with its v axis squeezed this much (h_uu + s^2 h_vv).
   * The two ripple layers, the ones that focus light, are stretched about
   * this much; the swell layer's own curvature is too gentle to focus any.
   */
  curvatureStretch: [1, 1.7] as const,

  /**
   * A swell, the ripples riding it, and the capillary texture riding those.
   * Most of the slope sits in the fine layer: that is the glitter; a coarse
   * layer with the same slope reads as marble veins.
   */
  layers: WAVE_LAYERS,

  /**
   * The fine layer's slope is modulated by the swell layer's height, so the
   * capillary ripples come in patches (calm water between gusts). Below
   * this share of its slope the fine layer never drops.
   */
  ripplePatchFloor: 0.3,
});

/** The baked tile and what the decode needs to turn its bytes into blocks. */
export type WaterWaveBake = {
  /** RGBA8: slope u, slope v (encoded -1..1), height 0..1, curvature (encoded -1..1). */
  data: Uint8Array;
  size: number;
  /** Tile slope (per tile, per unit of normalized height) at an encoded slope of 1. */
  slopeScale: number;
  /** Tile curvature (per tile squared, per unit height) at an encoded curvature of 1. */
  curvatureScale: number;
  /** The mean of the encoded height (0..1): the rest level the swell rides around. */
  meanHeight: number;
};

/**
 * Bakes the shared tile: the ridged height field, its slopes and its
 * stretched Laplacian, normalized into RGBA8. Deterministic: the same
 * options bake the same bytes on every client.
 */
export function bakeWaterWaves(
  options: WaterNormalTextureOptions = WATER_WAVES.texture,
  curvatureStretch: readonly [number, number] = WATER_WAVES.curvatureStretch,
): WaterWaveBake {
  const { size } = options;
  if (size < 2 || (size & (size - 1)) !== 0) {
    throw new Error(`water wave tile size must be a power of two, got ${size}`);
  }
  const lattices = makeRidgeLattices(options);
  const heights = new Float32Array(size * size);
  let minHeight = Number.POSITIVE_INFINITY;
  let maxHeight = Number.NEGATIVE_INFINITY;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const h = ridgedHeight(x / size, y / size, options, lattices);
      heights[y * size + x] = h;
      if (h < minHeight) minHeight = h;
      if (h > maxHeight) maxHeight = h;
    }
  }
  const span = Math.max(maxHeight - minHeight, 1e-6);
  for (let i = 0; i < heights.length; i += 1) {
    heights[i] = (heights[i] - minHeight) / span;
  }
  const at = (x: number, y: number) =>
    heights[((y + size) % size) * size + ((x + size) % size)];
  const su2 = curvatureStretch[0] * curvatureStretch[0];
  const sv2 = curvatureStretch[1] * curvatureStretch[1];
  const slopes = new Float32Array(size * size * 2);
  const curvatures = new Float32Array(size * size);
  let maxSlope = 0;
  let maxCurvature = 0;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const h = at(x, y);
      // Per texel; times `size` per tile, times `size^2` for curvature.
      const sx = (at(x + 1, y) - at(x - 1, y)) * 0.5;
      const sy = (at(x, y + 1) - at(x, y - 1)) * 0.5;
      const uu = at(x + 1, y) - 2 * h + at(x - 1, y);
      const vv = at(x, y + 1) - 2 * h + at(x, y - 1);
      const lap = su2 * uu + sv2 * vv;
      const i = y * size + x;
      slopes[i * 2] = sx;
      slopes[i * 2 + 1] = sy;
      curvatures[i] = lap;
      maxSlope = Math.max(maxSlope, Math.abs(sx), Math.abs(sy));
      maxCurvature = Math.max(maxCurvature, Math.abs(lap));
    }
  }
  const data = new Uint8Array(size * size * 4);
  let heightSum = 0;
  for (let i = 0; i < size * size; i += 1) {
    const enc = (v: number) =>
      Math.round((Math.max(-1, Math.min(1, v)) * 0.5 + 0.5) * 255);
    data[i * 4] = enc(slopes[i * 2] / maxSlope);
    data[i * 4 + 1] = enc(slopes[i * 2 + 1] / maxSlope);
    const b = Math.round(heights[i] * 255);
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = enc(curvatures[i] / maxCurvature);
    heightSum += b / 255;
  }
  return {
    data,
    size,
    slopeScale: maxSlope * size,
    curvatureScale: maxCurvature * size * size,
    meanHeight: heightSum / (size * size),
  };
}

let bakedWaves: WaterWaveBake | null = null;
let bakedTexture: DataTexture | null = null;

/** The shared tile, baked once a page (about 30 ms) on first use. */
export function getWaterWaveBake(): WaterWaveBake {
  if (!bakedWaves) bakedWaves = bakeWaterWaves();
  return bakedWaves;
}

/**
 * A GPU copy of the shared tile (the bytes are the page's one bake): a
 * world makes its own for its water materials, the vertex swell and the
 * caustics, and frees it with itself (`World.dispose`).
 */
export function createWaterWaveTexture(): DataTexture {
  const bake = getWaterWaveBake();
  const texture = new DataTexture(
    bake.data,
    bake.size,
    bake.size,
    RGBAFormat,
    UnsignedByteType,
  );
  // Slopes and heights are data, not colour.
  texture.colorSpace = NoColorSpace;
  texture.wrapS = RepeatWrapping;
  texture.wrapT = RepeatWrapping;
  texture.magFilter = LinearFilter;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = WATER_WAVES.texture.anisotropy;
  texture.name = "water-waves";
  texture.needsUpdate = true;
  return texture;
}

/**
 * The page's own copy of the tile, made on first use, for nodes built
 * without a world's map (`waveHeightNode` and friends called alone). A
 * world's materials read the world's copy (`createWaterWaveTexture`).
 */
export function getWaterWaveTexture(): DataTexture {
  if (!bakedTexture) bakedTexture = createWaterWaveTexture();
  return bakedTexture;
}

/**
 * The wave field's runtime knobs (`WaterSettings.waves`), shared by every
 * material that reads the field, so the vertex swell, the normal, the
 * caustics and the CPU's heights (`WaterWaveField`) always agree.
 */
export const WATER_WAVE_UNIFORMS = {
  /** Scales every layer's height, slope and curvature. */
  amplitude: worldUniform(1),
  /** Scales how fast the layers drift. */
  speed: worldUniform(1),
};

/** A layer's tile coordinate at world `x`/`z` and `seconds` (CPU). */
function layerUvAt(
  layer: WaterWaveLayer,
  x: number,
  z: number,
  seconds: number,
): [number, number] {
  const c = Math.cos(layer.rotation);
  const s = Math.sin(layer.rotation);
  const px = x + layer.drift[0] * seconds;
  const pz = z + layer.drift[1] * seconds;
  // mat2(c, s, -s, c) * p in TSL is column-major: (c px - s pz, s px + c pz).
  return [
    ((c * px - s * pz) * layer.stretch[0]) / layer.tileBlocks,
    ((s * px + c * pz) * layer.stretch[1]) / layer.tileBlocks,
  ];
}

/** A layer's tile coordinate at a world position and time (GPU). */
export function waveLayerUvNode(
  layer: WaterWaveLayer,
  xz: Vec2Node,
  seconds: FloatNode,
): Vec2Node {
  const c = Math.cos(layer.rotation);
  const s = Math.sin(layer.rotation);
  return mat2(c, s, -s, c)
    .mul(xz.add(vec2(layer.drift[0], layer.drift[1]).mul(seconds)))
    .mul(
      vec2(
        layer.stretch[0] / layer.tileBlocks,
        layer.stretch[1] / layer.tileBlocks,
      ),
    ) as unknown as Vec2Node;
}

/**
 * A layer's tile slope (encoded, -1..1 per axis) turned back into world
 * slope: blocks of rise per block, along world x and z.
 */
export function layerSlopeToWorld(
  layer: WaterWaveLayer,
  encoded: Vec2Node,
  bake: WaterWaveBake,
  amplitude: FloatNode,
): Vec2Node {
  const c = Math.cos(layer.rotation);
  const s = Math.sin(layer.rotation);
  // d(uv)/d(xz) = diag(stretch / tile) * R; slope_world = R^T * (stretch /
  // tile * slope_uv). R^T is mat2(c, -s, s, c) in TSL's column order.
  const scale =
    (layer.amplitude * bake.slopeScale) / layer.tileBlocks;
  const stretched = encoded.mul(vec2(layer.stretch[0], layer.stretch[1]));
  return mat2(c, -s, s, c)
    .mul(stretched)
    .mul(amplitude.mul(scale)) as unknown as Vec2Node;
}

/** World curvature (Laplacian, per block) of a layer from its encoded alpha. */
export function layerCurvatureToWorld(
  layer: WaterWaveLayer,
  encoded: FloatNode,
  bake: WaterWaveBake,
  amplitude: FloatNode,
): FloatNode {
  // The bake's stretch stands in for the layer's own; scale its u axis.
  const su = layer.stretch[0];
  const scale =
    (layer.amplitude * bake.curvatureScale * su * su) /
    (layer.tileBlocks * layer.tileBlocks);
  return encoded.mul(amplitude.mul(scale)) as FloatNode;
}

/**
 * The swell's lift (blocks) at world `xz` and shader clock `timeMs`: the
 * displacing layers' heights about their rest level. Samples at level 0,
 * so it may run in a vertex stage or any control flow.
 */
export function waveHeightNode(
  xz: Vec2Node,
  timeMs: FloatNode,
  options: { amplitude?: FloatNode; speed?: FloatNode; map?: WaveMapNode } = {},
): FloatNode {
  const bake = getWaterWaveBake();
  const map = options.map ?? texture(getWaterWaveTexture());
  const seconds = timeMs
    .mul(0.001)
    .mul(options.speed ?? WATER_WAVE_UNIFORMS.speed) as FloatNode;
  const amplitude = (options.amplitude ??
    WATER_WAVE_UNIFORMS.amplitude) as FloatNode;
  let sum: FloatNode = float(0);
  for (const layer of WATER_WAVES.layers) {
    if (!layer.displaces) continue;
    const texel = map
      .sample(waveLayerUvNode(layer, xz, seconds))
      .level(float(0)) as unknown as Vec4Node;
    sum = sum.add(
      texel.b.sub(bake.meanHeight).mul(layer.amplitude),
    ) as FloatNode;
  }
  return sum.mul(amplitude) as FloatNode;
}

/**
 * Each layer's tile coordinate and screen derivatives at a fragment, taken
 * in uniform control flow so samples in later branches can use them: the
 * tile's mips average the ripples flat as they go subpixel, the field's own
 * distance fade.
 */
export function prepareWaveLayers(xz: Vec2Node, timeMs: FloatNode) {
  const seconds = timeMs
    .mul(0.001)
    .mul(WATER_WAVE_UNIFORMS.speed) as FloatNode;
  return WATER_WAVES.layers.map((layer) => {
    const uv = waveLayerUvNode(layer, xz, seconds).toVar() as Vec2Node;
    return {
      layer,
      uv,
      dx: dFdx(uv).toVar() as Vec2Node,
      dy: dFdy(uv).toVar() as Vec2Node,
    };
  });
}

export type PreparedWaveLayers = ReturnType<typeof prepareWaveLayers>;

/**
 * The field's world slope (and the medium and fine layers' crest heights,
 * for highlights) from prepared layers. `isIsotropic` reads each layer at
 * one level from its footprint instead of an anisotropic gradient read.
 */
export function waveSlopeNode(
  prepared: PreparedWaveLayers,
  isIsotropic: boolean,
  map: WaveMapNode = texture(getWaterWaveTexture()),
): {
  slope: Vec2Node;
  crestMedium: FloatNode;
  crestFine: FloatNode;
  swell: FloatNode;
} {
  const bake = getWaterWaveBake();
  const amplitude = WATER_WAVE_UNIFORMS.amplitude as unknown as FloatNode;
  const texels = prepared.map((p) =>
    isIsotropic
      ? (map
          .sample(p.uv)
          .level(
            max(log2(max(length(p.dx), length(p.dy)).mul(bake.size)), 0),
          ) as unknown as Vec4Node)
      : (map.sample(p.uv).grad(p.dx, p.dy) as unknown as Vec4Node),
  );
  const last = prepared.length - 1;
  const patch = mix(WATER_WAVES.ripplePatchFloor, 1, texels[0].b);
  let slope: Vec2Node = vec2(0);
  prepared.forEach((p, index) => {
    const layerSlope = layerSlopeToWorld(
      p.layer,
      texels[index].rg.mul(2).sub(1) as unknown as Vec2Node,
      bake,
      amplitude,
    );
    slope = slope.add(
      index === last && index !== 0 ? layerSlope.mul(patch) : layerSlope,
    ) as Vec2Node;
  });
  return {
    slope,
    crestMedium: texels[Math.min(1, last)].b as unknown as FloatNode,
    crestFine: texels[last].b as unknown as FloatNode,
    swell: texels[0].b as unknown as FloatNode,
  };
}

/**
 * The field's curvature (Laplacian, per block) at world `xz`: what focuses
 * sunlight into caustics. Read at an explicit level (`lod`, in tile texels'
 * log2 of the finest layer), so it may run anywhere; the coarse swell is
 * left out (its focal length is far past any bed).
 */
export function waveCurvatureNode(
  xz: Vec2Node,
  timeMs: FloatNode,
  lod: FloatNode,
  map: WaveMapNode = texture(getWaterWaveTexture()),
): FloatNode {
  const bake = getWaterWaveBake();
  const seconds = timeMs
    .mul(0.001)
    .mul(WATER_WAVE_UNIFORMS.speed) as FloatNode;
  const amplitude = WATER_WAVE_UNIFORMS.amplitude as unknown as FloatNode;
  const fine = WATER_WAVES.layers[WATER_WAVES.layers.length - 1];
  let sum: FloatNode = float(0);
  WATER_WAVES.layers.forEach((layer, index) => {
    if (index === 0) return;
    // Each layer's level from the finest one's, by their tile sizes.
    const level = max(
      lod.sub(Math.log2(layer.tileBlocks / fine.tileBlocks)),
      0,
    );
    const texel = map
      .sample(waveLayerUvNode(layer, xz, seconds))
      .level(level) as unknown as Vec4Node;
    sum = sum.add(
      layerCurvatureToWorld(
        layer,
        texel.a.mul(2).sub(1) as unknown as FloatNode,
        bake,
        amplitude,
      ),
    ) as FloatNode;
  });
  return sum;
}

/**
 * How the caustics reach the image (`causticLightNode`), shared by the bed
 * seen from above (the water shading), from below (the chunk shading) and
 * the bodies in the water (the entity shading). The light the waves gather
 * lies on the bed in soft rippling cells, bright and readable in sunlit
 * shallows and fading with depth: the lens is read over a few of the
 * tile's texels (`lensLevels`), so the light gathers under each ripple's
 * whole crest, not on its hairline fold; the sun's disc bounds every
 * line; patches of calm water between gusts carry less.
 *
 * Tuned against the classic caustic web the engine drew before Water 2.0
 * (`waterCausticWeb`, still the glass programs' and `caustics.enabled`
 * off): the same brightness range on sand and the same slow fade with
 * depth, from the waves themselves. The first Water 2.0 caustics read the
 * raw curvature (a net of hairline filaments) and faded out by 9 blocks:
 * on the bed they were all but gone.
 */
export const WATER_CAUSTICS = Object.freeze({
  /**
   * Depth (blocks) over which each wave layer's focusing fades
   * (`exp(-depth / reach)`), per layer of `WATER_WAVES.layers` (swell,
   * ripples, capillary texture): the capillary glitter is a shallows'
   * thing, the ripples' cells reach the bed of a deep pool.
   */
  layerReach: [30, 20, 1.6] as const,
  /**
   * Mip levels above the bed's own footprint the lens's curvature is read
   * at: averaged over about eight of the tile's texels, so the light
   * gathers in soft cells under each ripple, not in hairline filaments.
   */
  lensLevels: 3,
  /**
   * The share of the focused light's contrast the water takes per block of
   * depth (`exp(-depth * depthFalloff)`), as the classic web faded.
   */
  depthFalloff: 0.08,
  /** Past this depth (blocks) the caustics are under a tenth and not drawn. */
  cutoffBlocks: 28,
  /** The sun's disc: no line sharper than this share of the area a ray tube spreads to, softer deeper. */
  blurBase: 0.35,
  blurPerBlock: 0.04,
  /** How much of the physical focus reaches the image: the classic web's range on sand. */
  contrast: 2.4,
  floor: 0.85,
  ceiling: 2.6,
  /** Calm patches between gusts (the swell's troughs) keep this share. */
  patchFloor: 0.6,
  /** Blocks of bed one pixel covers between which the net fades (it would only sparkle past them). */
  footprintFade: [0.035, 0.11] as const,
  /** The sun's height (its direction's y) between which caustics come on: none at dusk and night. */
  sunRise: [0.18, 0.55] as const,
});

/**
 * The light the waves focus onto a point `depth` blocks under the surface,
 * against the plain light (1): the field's curvature where the sun's
 * refracted ray to it crossed the surface (`entryXZ`), each layer weighted
 * by how far its focusing reaches at that depth, through `causticFocusNode`,
 * softened (`contrast`, `floor`, `ceiling`), and faded by depth, by the
 * bed's footprint on the screen (`footprintBlocks`), by the swell's calm
 * patches and by the sun's height (`sunHeight`, the celestial direction's
 * y). `strength` is the setting's (0..2). Reads the tile at explicit
 * levels, so it runs in any control flow.
 */
export function causticLightNode(input: {
  entryXZ: Vec2Node;
  depth: FloatNode;
  timeMs: FloatNode;
  footprintBlocks: FloatNode;
  sunHeight: FloatNode;
  /** The tilt a unit of slope gives the refracted sun, over its steepness. */
  tilt: FloatNode;
  strength: FloatNode;
  map: WaveMapNode;
  /** The live rings' Laplacian at the entry point, if the caller has it. */
  ringLaplacian?: FloatNode;
}): FloatNode {
  const C = WATER_CAUSTICS;
  const bake = getWaterWaveBake();
  const seconds = input.timeMs
    .mul(0.001)
    .mul(WATER_WAVE_UNIFORMS.speed) as FloatNode;
  const amplitude = WATER_WAVE_UNIFORMS.amplitude as unknown as FloatNode;
  let lap: FloatNode = float(0);
  let swell: FloatNode = float(0.5);
  WATER_WAVES.layers.forEach((layer, index) => {
    // The layer's texels across the bed's footprint: its own mip level,
    // and the lens read a few levels softer (`lensLevels`).
    const level = max(
      log2(
        max(
          input.footprintBlocks.mul(
            (Math.max(layer.stretch[0], layer.stretch[1]) / layer.tileBlocks) *
              bake.size,
          ),
          1,
        ),
      ),
      0,
    ).add(C.lensLevels);
    const texel = input.map
      .sample(waveLayerUvNode(layer, input.entryXZ, seconds))
      .level(level) as unknown as Vec4Node;
    if (index === 0) swell = texel.b as unknown as FloatNode;
    const reach = C.layerReach[Math.min(index, C.layerReach.length - 1)];
    lap = lap.add(
      layerCurvatureToWorld(
        layer,
        texel.a.mul(2).sub(1) as unknown as FloatNode,
        bake,
        amplitude,
      ).mul(exp(input.depth.div(-reach))),
    ) as FloatNode;
  });
  if (input.ringLaplacian) {
    const fineReach = C.layerReach[C.layerReach.length - 1];
    lap = lap.add(
      input.ringLaplacian.mul(exp(input.depth.div(-fineReach))),
    ) as FloatNode;
  }
  const focus = causticFocusNode(
    lap,
    input.depth,
    input.tilt,
    input.depth.mul(C.blurPerBlock).add(C.blurBase),
  );
  const soft = clamp(
    focus.sub(1).mul(C.contrast).add(1),
    C.floor,
    C.ceiling,
  );
  const shown = exp(input.depth.mul(-C.depthFalloff))
    .mul(
      smoothstep(
        C.footprintFade[0],
        C.footprintFade[1],
        input.footprintBlocks,
      ).oneMinus(),
    )
    .mul(mix(C.patchFloor, 1, smoothstep(0.25, 0.75, swell)))
    .mul(smoothstep(C.sunRise[0], C.sunRise[1], input.sunHeight))
    .mul(input.strength);
  return mix(float(1), soft, clamp(shown, 0, 2)) as FloatNode;
}

/** How foam is drawn (`WaterSettings.foam` sets its strength and width). */
export const WATER_FOAM = Object.freeze({
  /** Foam fades out between these distances (blocks): its lace is subpixel past them. */
  fadeStartBlocks: 22,
  fadeEndBlocks: 40,
});

/** The fraction (1 - 1/n) a unit of surface slope tilts a refracted ray by. */
export function refractedTiltPerSlope(refractiveIndex: number): number {
  return 1 - 1 / refractiveIndex;
}

/**
 * Light focused by the surface onto a point `depth` blocks under it, given
 * the surface's curvature `laplacian` where the sun's ray to that point
 * crossed it: 1 is the light a flat surface lets down; above 1 a ripple's
 * lens gathers it, below 1 it spreads. A ripple running long one way focuses
 * like a cylinder lens: the area light passes through scales by `1 + d k
 * lap` (k the tilt a unit slope gives a refracted ray), and the light by its
 * inverse. `blur` bounds the focus: the sun is a disc, not a point, so no
 * line of light is ever sharper than that.
 */
export const causticFocusNode = /*@__PURE__*/ Fn(
  ([laplacian, depth, tilt, blur]: [FloatNode, FloatNode, FloatNode, FloatNode]) => {
    const area = float(1).add(depth.mul(tilt).mul(laplacian));
    return float(1).div(max(abs(area), blur));
  },
  {
    laplacian: "float",
    depth: "float",
    tilt: "float",
    blur: "float",
    return: "float",
  },
);

/** {@link causticFocusNode} on the CPU (same formula, for tests and tools). */
export function causticFocus(
  laplacian: number,
  depth: number,
  tilt: number,
  blur: number,
): number {
  return 1 / Math.max(Math.abs(1 + depth * tilt * laplacian), blur);
}

/**
 * The shared field on the CPU: heights and slopes of the displacing layers,
 * read from the same bytes the GPU samples (bilinear, as its level-0 reads
 * filter), so a floating thing, the camera's bob and the waterline ride
 * exactly the surface that is drawn.
 */
export class WaterWaveField {
  constructor(private readonly bake: WaterWaveBake = getWaterWaveBake()) {}

  /** Bilinear read of channel `channel` (0..3) at tile coordinate u, v (GPU wrap). */
  sample(u: number, v: number, channel: number): number {
    const { size, data } = this.bake;
    // Texel centres at (i + 0.5) / size, as the GPU filters.
    const x = u * size - 0.5;
    const y = v * size - 0.5;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    const wrap = (i: number) => ((i % size) + size) % size;
    const read = (xi: number, yi: number) =>
      data[(wrap(yi) * size + wrap(xi)) * 4 + channel] / 255;
    const top = read(x0, y0) * (1 - fx) + read(x0 + 1, y0) * fx;
    const bottom = read(x0, y0 + 1) * (1 - fx) + read(x0 + 1, y0 + 1) * fx;
    return top * (1 - fy) + bottom * fy;
  }

  /**
   * How far (blocks) the swell lifts the surface at world `x`/`z` and
   * shader clock `timeMs`: what the vertex stage adds (`waveHeightNode`).
   */
  heightAt(
    x: number,
    z: number,
    timeMs: number,
    amplitude = WATER_WAVE_UNIFORMS.amplitude.value as number,
    speed = WATER_WAVE_UNIFORMS.speed.value as number,
  ): number {
    const seconds = timeMs * 0.001 * speed;
    let sum = 0;
    for (const layer of WATER_WAVES.layers) {
      if (!layer.displaces) continue;
      const [u, v] = layerUvAt(layer, x, z, seconds);
      sum += (this.sample(u, v, 2) - this.bake.meanHeight) * layer.amplitude;
    }
    return sum * amplitude;
  }

  /** The displacing layers' world slope (rise per block along x, z). */
  slopeAt(
    x: number,
    z: number,
    timeMs: number,
    amplitude = WATER_WAVE_UNIFORMS.amplitude.value as number,
    speed = WATER_WAVE_UNIFORMS.speed.value as number,
  ): [number, number] {
    const seconds = timeMs * 0.001 * speed;
    let sx = 0;
    let sz = 0;
    for (const layer of WATER_WAVES.layers) {
      if (!layer.displaces) continue;
      const [u, v] = layerUvAt(layer, x, z, seconds);
      const eu = (this.sample(u, v, 0) * 2 - 1) * layer.stretch[0];
      const ev = (this.sample(u, v, 1) * 2 - 1) * layer.stretch[1];
      const c = Math.cos(layer.rotation);
      const s = Math.sin(layer.rotation);
      const scale =
        (layer.amplitude * this.bake.slopeScale * amplitude) /
        layer.tileBlocks;
      // R^T * e: (c eu + s ev, -s eu + c ev).
      sx += (c * eu + s * ev) * scale;
      sz += (-s * eu + c * ev) * scale;
    }
    return [sx, sz];
  }
}

let sharedField: WaterWaveField | null = null;

/** The page's one CPU view of the shared field. */
export function getWaterWaveField(): WaterWaveField {
  if (!sharedField) sharedField = new WaterWaveField();
  return sharedField;
}

/**
 * One interactive ripple: a ring of waves running out from where something
 * met the water (a body falling in, a swimmer's stroke, a fall's foot, a
 * raindrop), fading as it spreads.
 */
export type WaterRippleInput = {
  /** World position of the source, on the water. */
  x: number;
  z: number;
  /**
   * Height of the water it runs over. Water further than
   * `WATER_RIPPLE.levelReach` above or below stays still, so a fall's foot
   * does not churn the pool at its top. Left out, the ring runs over every
   * surface in the column.
   */
  y?: number;
  /**
   * The ring's peak height in blocks at its start, before it spreads (a
   * body falling in about 0.06, a swimmer's stroke about 0.02).
   */
  strength: number;
  /** Shader clock (ms) it starts at; the world's clock now if left out. */
  atMs?: number;
};

/** How a ring runs: one shape for every source, scaled by its strength. */
export const WATER_RIPPLE = Object.freeze({
  /** Wave speed, blocks per second (short capillary-gravity waves). */
  speed: 1.4,
  /** Wavelength of the ring's crests, blocks. */
  wavelength: 0.55,
  /** Width of the wave packet at its start, and how fast it widens (blocks, blocks/s). */
  width: 0.35,
  widthGrowth: 0.45,
  /** Seconds over which a ring's height falls to 1/e. */
  decay: 1.1,
  /** Distance (blocks) over which spreading halves the height (cylindrical spreading). */
  spreadRadius: 0.6,
  /** A ring past this age (seconds) is dropped. */
  lifetime: 4,
  /**
   * A ring with a height of its own (`WaterRippleInput.y`) shows in full on
   * water this close to it (blocks up or down), and not past the second.
   */
  levelReach: [1, 2] as const,
});

/** How much of a ring at height `y` shows on water at `surfaceY` (0..1, CPU). */
function ringShareAt(surfaceY: number, y: number): number {
  const [full, none] = WATER_RIPPLE.levelReach;
  const t = Math.min(
    Math.max((Math.abs(surfaceY - y) - full) / (none - full), 0),
    1,
  );
  return 1 - t * t * (3 - 2 * t);
}

/**
 * The live interactive ripples, packed for the shaders: a fixed-size ring
 * buffer (the oldest is overwritten), two vec4 per ripple, and the count in
 * use.
 */
export class WaterRipples {
  readonly capacity: number;
  /**
   * Every ripple's (x, z, start ms, strength), then every ripple's (height,
   * 1 where it has one, 0, 0). One buffer: a second would take one of the few
   * a shader stage may bind.
   */
  readonly sources: Vector4[];
  readonly sourcesNode: ReturnType<typeof uniformArray>;

  /** A fresh pair of the nodes a `WaterRipples` writes (sources, count). */
  static createNodes(capacity = 16) {
    const ripples = new WaterRipples(capacity);
    return {
      waterRippleSources: ripples.sourcesNode,
      waterRippleCount: ripples.countNode,
    };
  }
  /** How many slots hold a ripple (0..capacity). */
  readonly countNode: ReturnType<typeof worldUniform<number>>;
  private next = 0;
  private live = 0;

  /**
   * `nodes` adopts a pair made earlier (`createWaterRippleNodes`, the chunk
   * uniforms' `waterRippleSources`/`waterRippleCount`): the shaders read
   * them, this writes them.
   */
  constructor(
    capacity = 16,
    nodes?: {
      sourcesNode: ReturnType<typeof uniformArray>;
      countNode: ReturnType<typeof worldUniform<number>>;
    },
  ) {
    if (nodes) {
      this.sourcesNode = nodes.sourcesNode;
      this.countNode = nodes.countNode;
      // A uniform array node keeps its values in `array` (its `value` is null).
      this.sources = (nodes.sourcesNode as unknown as { array: Vector4[] })
        .array;
      this.capacity = this.sources.length / 2;
      return;
    }
    this.capacity = Math.max(1, Math.floor(capacity));
    this.sources = Array.from(
      { length: this.capacity * 2 },
      () => new Vector4(0, 0, -1e9, 0),
    );
    this.sourcesNode = uniformArray(this.sources, "vec4");
    this.countNode = worldUniform(0);
  }

  /** Adds a ring at the shader clock `nowMs`. */
  add(input: WaterRippleInput, nowMs: number) {
    const at = input.atMs ?? nowMs;
    this.sources[this.next].set(input.x, input.z, at, input.strength);
    this.sources[this.capacity + this.next].set(
      input.y ?? 0,
      input.y === undefined ? 0 : 1,
      0,
      0,
    );
    this.next = (this.next + 1) % this.capacity;
    this.live = Math.min(this.live + 1, this.capacity);
    this.countNode.value = this.live;
  }

  /** Drops every ring. */
  clear() {
    for (const source of this.sources) source.set(0, 0, -1e9, 0);
    this.live = 0;
    this.next = 0;
    this.countNode.value = 0;
  }

  /**
   * The rings' height at world `x`/`z` and shader clock `timeMs` (CPU), on
   * the water at `surfaceY`; left out, every ring over the spot counts.
   */
  heightAt(x: number, z: number, timeMs: number, surfaceY?: number): number {
    let sum = 0;
    for (let i = 0; i < this.live; i += 1) {
      const s = this.sources[i];
      const level = this.sources[this.capacity + i];
      const share =
        surfaceY === undefined || level.y === 0
          ? 1
          : ringShareAt(surfaceY, level.x);
      sum += rippleRing(
        x - s.x,
        z - s.y,
        (timeMs - s.z) * 0.001,
        s.w * share,
      ).height;
    }
    return sum;
  }
}

/**
 * One ring's height, radial slope, Laplacian and envelope at offset (dx,
 * dz) from its source, `age` seconds after it started (CPU; the shader's
 * `rippleFieldNode` evaluates the same).
 */
export function rippleRing(
  dx: number,
  dz: number,
  age: number,
  strength: number,
): { height: number; slopeX: number; slopeZ: number; laplacian: number; envelope: number } {
  const R = WATER_RIPPLE;
  if (age < 0 || age > R.lifetime || strength === 0) {
    return { height: 0, slopeX: 0, slopeZ: 0, laplacian: 0, envelope: 0 };
  }
  const r = Math.hypot(dx, dz);
  const k = (2 * Math.PI) / R.wavelength;
  const width = R.width + R.widthGrowth * age;
  const offset = r - R.speed * age;
  const packet = Math.exp(-((offset / width) ** 2));
  const fade =
    strength *
    Math.exp(-age / R.decay) *
    Math.sqrt(R.spreadRadius / (R.spreadRadius + r));
  const envelope = fade * packet;
  const phase = k * offset;
  const height = envelope * Math.sin(phase);
  const dPacket = (-2 * offset) / (width * width);
  const dhdr = envelope * (dPacket * Math.sin(phase) + k * Math.cos(phase));
  const inv = r > 1e-4 ? 1 / r : 0;
  return {
    height,
    slopeX: dhdr * dx * inv,
    slopeZ: dhdr * dz * inv,
    laplacian: -k * k * height + dhdr * inv,
    envelope,
  };
}

/**
 * Every live ring summed at world `xz` and shader clock `timeMs`, on the
 * water at `surfaceY` (GPU): slope (blocks per block, x and z), Laplacian and
 * envelope (how much ring passes here, for foam). Loops over the rings in use
 * only, and works out only those that run over this water.
 */
export function rippleFieldNode(
  ripples: {
    waterRippleSources: WaterRipples["sourcesNode"];
    waterRippleCount: WaterRipples["countNode"];
  },
  xz: Vec2Node,
  surfaceY: FloatNode,
  timeMs: FloatNode,
): { slope: Vec2Node; laplacian: FloatNode; envelope: FloatNode } {
  const R = WATER_RIPPLE;
  const k = (2 * Math.PI) / R.wavelength;
  // Unnamed: a shader reads the rings more than once (the surface's normal,
  // the caustics' entry point), and a fixed name is renamed with a warning.
  const slope = vec2(0).toVar();
  const laplacian = float(0).toVar();
  const envelope = float(0).toVar();
  const sources = ripples.waterRippleSources as unknown as {
    array: Vector4[];
    element(index: unknown): Vec4Node;
  };
  const capacity = sources.array.length / 2;
  Loop(
    {
      start: 0,
      end: ripples.waterRippleCount as unknown as FloatNode,
      type: "int",
    },
    ({ i }: { i: FloatNode }) => {
      const s = sources.element(i);
      const age = timeMs.sub(s.z).mul(0.001);
      const level = sources.element(i.add(capacity));
      const share = smoothstep(
        ...R.levelReach,
        abs(surfaceY.sub(level.x)).mul(level.y),
      ).oneMinus();
      const isHere = age
        .greaterThanEqual(0)
        .and(age.lessThan(R.lifetime))
        .and(share.greaterThan(0));
      If(isHere, () => {
        const d = xz.sub(s.xy);
        const r = length(d);
        const width = age.mul(R.widthGrowth).add(R.width);
        const offset = r.sub(age.mul(R.speed));
        const packet = exp(offset.div(width).mul(offset.div(width)).negate());
        const fade = s.w
          .mul(share)
          .mul(exp(age.div(-R.decay)))
          .mul(sqrt(float(R.spreadRadius).div(r.add(R.spreadRadius))));
        const env = fade.mul(packet);
        const phase = offset.mul(k);
        const height = env.mul(sin(phase));
        const dPacket = offset.mul(-2).div(width.mul(width));
        const dhdr = env.mul(dPacket.mul(sin(phase)).add(cos(phase).mul(k)));
        const inv = float(1).div(max(r, 1e-4));
        slope.addAssign(d.mul(dhdr.mul(inv)));
        laplacian.addAssign(height.mul(-k * k).add(dhdr.mul(inv)));
        envelope.addAssign(abs(env));
      });
    },
  );
  return {
    slope: slope as unknown as Vec2Node,
    laplacian: laplacian as unknown as FloatNode,
    envelope: envelope as unknown as FloatNode,
  };
}

/**
 * The surface normal of a height field with world slope `slope` (rise per
 * block along x and z): up, leaning down the slope.
 */
export const waveNormalOf = (slope: Vec2Node): Vec3Node =>
  vec3(slope.x.negate(), 1, slope.y.negate()).normalize() as unknown as Vec3Node;
