import type { Engine } from "@voxelize/physics-engine";
import type { ColorRepresentation, Object3D, Texture } from "three/webgpu";

/**
 * What this engine needs from a Voxelize world, spelled out structurally so
 * the package never has to depend on `@voxelize/core` (which the monorepo
 * builds last, and which will one day want to draw particles of its own).
 * A real `World` satisfies every member of it.
 */
export interface ParticleWorld {
  isInitialized: boolean;
  add(object: Object3D): void;
  remove(object: Object3D): void;
  getVoxelAt(px: number, py: number, pz: number): number;
  getBlockAt(px: number, py: number, pz: number): ParticleBlock | null;
  getBlockFaceMaterial(
    idOrName: number | string,
    faceName?: string,
  ): { map: Texture | null } | undefined;
  getLightValuesAt(
    vx: number,
    vy: number,
    vz: number,
  ): ParticleLightValues | null;
  /**
   * The water column over a point, or null out of water. Water does not dim
   * the light grid, so this is where a particle learns how deep it is.
   */
  measureWaterColumnAt(
    x: number,
    y: number,
    z: number,
  ): { depth: number } | null;
  /**
   * Whether a voxel holds water, its own or a waterlogged block's: which
   * side of the surface a soft particle there draws on. Without it the
   * system asks `getBlockAt`, which misses waterlogging.
   */
  isFluidOrWaterloggedAt?(vx: number, vy: number, vz: number): boolean;
  registry: { blocksById: Map<number, ParticleBlock> };
  chunkRenderer: { uniforms: ParticleLightUniforms };
  options: { maxLightLevel: number };
  physics: Engine;
  /**
   * Seconds on a clock every client of the world agrees on. Ambient sites
   * count their beats on it, so every player sees the same emission at the
   * same moment. Optional: without it beats run on local time.
   */
  readonly sharedClock?: number;
  /**
   * Called on every voxel change, so ambient sites can recheck themselves
   * the moment a block is placed or broken. Returns the unsubscribe.
   */
  addBlockUpdateListener?(
    listener: (args: { voxel: [number, number, number] }) => void,
  ): () => void;
}

export interface ParticleBlock {
  id: number;
  name: string;
  isEmpty: boolean;
  isPassable: boolean;
  isFluid: boolean;
  faces: ParticleBlockFace[];
}

export interface ParticleBlockFace {
  name: string;
  isolated: boolean;
  textureGroup: string | null;
  range: UVRegion;
}

export interface ParticleLightValues {
  sunlight: number;
  red: number;
  green: number;
  blue: number;
}

export interface ParticleLightUniforms {
  sunlightIntensity: { value: number };
  minLightLevel: { value: number };
  baseAmbient: { value: number };
}

export type ParticleBlendMode = "additive" | "normal";

/**
 * Cubes read as chips and embers, quads as flat things that tumble, and
 * billboards always face the camera — the sprite look, for anything that
 * should read the same from every angle.
 */
export type ParticleShape = "cube" | "quad" | "billboard";

export type ParticleRange = { min: number; max: number };

/** A rectangle of a texture, in UV space — a block face's slot in the atlas. */
export type UVRegion = {
  startU: number;
  endU: number;
  startV: number;
  endV: number;
};

export type ParticleTexture = {
  /** Layer identity. Two configs sharing a key share one draw call. */
  key: string;
  map: Texture;
  /** Region sampled when a spawn does not name its own. */
  region: UVRegion;
  /** Portion of the region one particle samples; 1 is the whole face. */
  patchFraction: number;
  /**
   * Whole regions to choose between: each particle takes one at random (the
   * spawn's seeded source when it has one) in place of `region`, so a puff
   * drawn three ways comes out as three different puffs. A spawn that names
   * its own `textureRegion` still wins.
   */
  variants?: readonly UVRegion[];
};

/**
 * Collide with the world instead of drifting through it, using the same
 * physics engine that moves players and creatures. Bodies are pooled per
 * layer, so a fragment storm reuses them rather than allocating.
 *
 * A particle's spawn velocity becomes the body's launch impulse. Physics
 * supersedes {@link ParticleConfig.isSettlingOnGround}; a particle that
 * collides for real has no use for the cheap version.
 */
export type ParticlePhysics = {
  /** Edge length of the cube body used for collision. */
  bodySize: number;
  friction: number;
  restitution: number;
  gravityMultiplier: number;
};

export interface ParticleConfig {
  blend: ParticleBlendMode;
  /** Defaults to `cube`. */
  shape?: ParticleShape;
  /** Untextured particles are flat-colored by their palette. */
  texture?: ParticleTexture;
  lifetimeSec: ParticleRange;
  /** Cube edge length / quad width in world units at spawn. */
  size: ParticleRange;
  /** Scale multiplier ramp across the particle's life. */
  sizeOverLife: { from: number; to: number };
  /**
   * Opacity ramp across the particle's life. `holdFrac` delays the ramp for
   * that fraction of the life, which is what long-lived ambient particles
   * want: a leaf should be a leaf for most of its fall and then go, not be
   * half-faded the whole way down.
   */
  alphaOverLife: { from: number; to: number; holdFrac?: number };
  /**
   * Optional near-camera fade for soft particles. Measured along the
   * camera's forward axis to the particle centre, in world units. At or
   * inside `start` the particle keeps simulating without drawing. Opacity
   * rises smoothly to its full age-based value at `end`.
   *
   * Use finite 0 <= start < end. Each distinct range has its own layer.
   * Omit for the ordinary unfaded layer. Incompatible with `isCutout`.
   *
   * @example
   * ```ts
   * const mist: ParticleConfig["nearFade"] = { start: 0.5, end: 1.5 };
   * ```
   */
  nearFade?: { start: number; end: number };
  /** Spawn colors (sRGB hex strings); each particle picks one at random. */
  palette: readonly string[];
  /** Optional color ramp target the spawn color lerps toward over life. */
  fadeToColor?: string;
  /** Vertical acceleration: positive lifts (smoke), negative drops (chips). */
  riseAccel: number;
  /** Velocity damping per second (0 = ballistic). */
  dragPerSec: number;
  /** Random acceleration magnitude for wander (smoke curl). */
  turbulence: number;
  /** Tumble speed. */
  spinRadPerSec: number;
  /** Initial angle in the particle plane. Omit for a random orientation;
   * use zero for upright directional sprites such as flame tongues. */
  initialSpinRad?: number;
  /**
   * Hard-edged particles made of opaque texels — a leaf, a chip of stone —
   * as opposed to soft ones like smoke.
   *
   * Cutouts write depth and alpha-test their silhouette, so a near particle
   * hides a far one. Soft particles must not: they would punch holes in
   * each other. Without this every particle in a layer draws in spawn
   * order, and a leaf across the clearing paints over the petal in front of
   * your face.
   */
  isCutout?: boolean;
  /**
   * Sideways oscillation along a random horizontal axis picked at spawn:
   * the pendulum that separates a falling leaf from a dropped pebble.
   */
  sway?: { speed: number; frequencyHz: number };
  /**
   * Land on the first solid block below instead of sinking through the
   * world, and lie there for the rest of the lifetime. Costs one voxel
   * lookup per falling particle per frame, so it is opt-in.
   */
  isSettlingOnGround?: boolean;
  physics?: ParticlePhysics;
  /**
   * Matter, not light: tint each spawn's color by the light where it is
   * released (`computeVoxelLightColor` — sun, block light, and the water
   * column above), so smoke at night is dark and dust in a cave is dim.
   * Sampled once per burst. Flames, sparks and embers are their own light
   * and leave this off.
   */
  isLit?: boolean;
  /**
   * Light at a luminous emitter that the voxel grid cannot see. For
   * lit particles, take the brighter of this and the sampled light per
   * channel, in linear space, before applying the palette and fade.
   * Omit for voxel lighting alone. Does not create a scene light.
   */
  sourceLight?: ColorRepresentation;
  /**
   * Keep this look out of a post-process bloom. Its layer's mesh joins
   * {@link ParticleSystemOptions.bloomExemptLayer} and is flagged
   * `userData.isBloomExempt`, so a selective bloom can mask it out: pixel
   * art that must stay crisp next to a light that is allowed its halo.
   * Part of the layer's identity, like the blend.
   */
  isBloomExempt?: boolean;
  /**
   * Whether these particles shade what is behind them. A shadow map draws
   * each one solid, whatever its texture or fade, so a puff of mist lays a
   * dark square on the wall it drifts past. False keeps the look out of
   * every depth pass of `@voxelize/core`. Default true.
   * Part of the layer's identity, like the blend.
   */
  castsShadow?: boolean;
  /**
   * For a thin look seen against water or glass (mist in front of a
   * waterfall). `@voxelize/core` mixes the see-through layers of a pixel by
   * how solid each is, in no order, so a faint puff in front of water comes
   * out mostly water-coloured, and is cut along a ruled line where the water
   * ends. True lays these particles over what is behind them.
   * Default false. Part of the layer's identity, like the blend.
   */
  isVeil?: boolean;
  /**
   * Three.js camera layer for this pool (integer 0–31, default 0).
   * Applies to both sides of a water split. If bloom exemption also
   * selects a channel, keep that channel out of the viewing camera.
   * Enable the layer on the camera used for shader warmup.
   *
   * @example
   * ```ts
   * const hint = { ...spark, cameraLayer: 7 };
   * camera.layers.enable(7);
   * particles.prewarm(hint);
   * particles.burst(hint, { position, count: 1, speed: { min: 0, max: 0 } });
   * camera.layers.disable(7); // hide even the hints already in flight
   * ```
   */
  cameraLayer?: number;
  /**
   * A layer group of the config's own. Configs share a layer (one draw call,
   * one capacity) only when their groups match too, so a feature that
   * bursts hundreds of particles at once can take its own pool instead of
   * starving every other effect of the same blend and shape.
   */
  layerGroup?: string;
}

export interface SpawnMotion {
  speed: ParticleRange;
  /** Cone axis; omitted = radial sphere burst. */
  direction?: { x: number; y: number; z: number };
  /** Cone half-angle around `direction` (radians). */
  spreadRad?: number;
  /** Spawn position jitter radius. */
  jitterRadius?: number;
  /** Multiplies the config's size range. */
  sizeScale?: number;
  /** Replaces the config palette (e.g. matching a surface, or its light). */
  color?: ColorRepresentation;
  /** Replaces the config's texture region (e.g. matching a block face). */
  textureRegion?: UVRegion;
  /** 0..1: folds radial directions upward so ground bursts plume. */
  upwardBias?: number;
  /**
   * Added to every particle's launch velocity. Scatter and shove are
   * separate knobs: crumbs fall out of a mouth with a small random spread
   * and a firm push downward, which a wider cone cannot express without
   * also making the scatter bigger.
   */
  velocityBias?: { x: number; y: number; z: number };
  /**
   * Where the spawn's choices come from: jitter, direction, speed, lifetime,
   * size, palette pick, spin, sway axis and texture patch. Omitted, they use
   * `Math.random` and every client scatters differently. Pass a seeded
   * source (`seededRandom(hashSeed(...))`) for an effect every client must
   * draw alike. Turbulence is per-frame wander and stays unseeded: configs
   * for shared effects set it to 0.
   */
  random?: () => number;
  /**
   * Seconds the particle has already lived when it appears: it starts that
   * far through its life and along its drift (rise, drag, sway), and one
   * that would have died by then is not spawned. For an emitter that comes
   * into view mid-flow (`AmbientSiteSchedulerOptions.prefillSeconds`), so it
   * shows what it threw before anyone looked. Colliding and settling
   * particles start fresh.
   */
  ageSeconds?: number;
}

export interface BurstOptions extends SpawnMotion {
  position: { x: number; y: number; z: number };
  count: number;
}

export interface EmitterOptions {
  ratePerSecond: number;
  speed: ParticleRange;
  spreadRad?: number;
  jitterRadius?: number;
  sizeScale?: number;
}

export interface FlashOptions {
  color: string;
  intensity: number;
  distance: number;
  durationSec: number;
}

export interface ParticleSystemOptions {
  /** Hard cap per layer; spawns beyond it are dropped, never queued. */
  capacityPerLayer: number;
  /** Pooled point lights for explosion flashes (lights are precious). */
  maxFlashLights: number;
  /**
   * The three.js layer channel every bloom-exempt particle mesh joins (see
   * {@link ParticleConfig.isBloomExempt}). The meshes stay on layer 0 as
   * well, so they still draw in the main pass.
   */
  bloomExemptLayer: number;
  /**
   * The render order of every soft (non-depth-writing) layer. Each soft
   * layer's two meshes also name their medium (`TRANSPARENT_MEDIUM_KEY`),
   * and a host whose transparent sort reads it (`@voxelize/core`'s does)
   * places them by that instead, around its water, keeping this order only
   * to rank them among other effects. A sort that ignores the medium draws
   * transparent objects in render-order order before distance, so at 0 a
   * soft layer draws before any higher-ordered see-through geometry that
   * writes depth (leaf-like cutouts, say), which then paints over particles
   * in front of it; set it just above those. Cutout layers write depth
   * themselves and keep 0.
   */
  softLayerRenderOrder: number;
  /**
   * Milliseconds a frame that colliding particles
   * ({@link ParticleConfig.physics}) may spend in the physics engine, all
   * layers together. Past it the oldest of them end early, so a storm of
   * rubble costs a bounded piece of every frame. Defaults to `1.5`.
   */
  physicsBudgetMs: number;
}
