/**
 * Water 2.0's settings: one typed object for every water effect, each a
 * view of the same water model (the shared wave field in `water-waves.ts`,
 * the optics in `water-optics.ts`). A world works with none of it set: it
 * starts with its render effects' water, the classic water of the `low`
 * quality (a world at its defaults turns nothing new on); a quality preset
 * or one line switches the model on, and one line tunes an effect:
 *
 * @example
 * ```ts
 * const world = new VOXELIZE.World({
 *   renderEffects: VOXELIZE.WORLD_QUALITY_PRESETS.medium, // the whole model
 * });
 * world.setWater(VOXELIZE.DEFAULT_WATER_SETTINGS); // or the water alone
 * world.setWater({ caustics: { strength: 1.5 } });
 * world.setWater(VOXELIZE.WATER_QUALITY_PRESETS.low); // the classic water
 * world.addWaterRipple({ x: 10.5, z: -3.5, strength: 0.06 });
 * ```
 *
 * Nothing here changes gameplay: these are looks, drawn on the client.
 */

/** The shared wave field: what every view of the surface reads. */
export type WaterWaveSettings = {
  /**
   * Scales the height of every wave layer, and with it the surface's slopes
   * (so its reflections, refraction and Snell window) and the caustics it
   * focuses. 0 is a mirror-flat surface, 1 the default sea, 2 a choppy one.
   * Range 0..3, default 1.
   */
  amplitude: number;
  /** Scales how fast the waves drift. Range 0..4, default 1. */
  speed: number;
};

/** Interactive ripples: rings that splashes, swimmers, falls and drops feed into the wave field. */
export type WaterRippleSettings = {
  /**
   * Rings added with `World.addWaterRipple` bend the surface, so the
   * reflections, the refraction, the caustics and the Snell window all
   * react to a splash. Off, `addWaterRipple` is ignored. Default true.
   */
  enabled: boolean;
  /**
   * Scales every ring's height. Range 0..3, default 1.
   */
  strength: number;
};

/** Light the waves focus onto whatever lies under the water. */
export type WaterCausticSettings = {
  /**
   * Caustics on the bed, submerged blocks and creatures, computed from the
   * shared wave field's curvature (each ripple a lens), the same pattern
   * seen from above the water and from below it. Off, the classic caustic
   * net is drawn instead. Default true.
   */
  enabled: boolean;
  /**
   * How much of the focusing reaches the image: 0 none, 1 soft rippling
   * cells of gathered sunlight on a shallow sunlit bed, in the brightness
   * range the classic caustic net had, fading slowly with depth. Range
   * 0..2, default 1.
   */
  strength: number;
};

/** What the surface mirrors. */
export type WaterReflectionSettings = {
  /**
   * Screen-space reflections of the scene (the bank, trees, the far shore)
   * on the surface by Fresnel, falling back to the sky where the frame has
   * nothing to mirror. Needs the refraction capture. Default true.
   */
  screenSpace: boolean;
  /**
   * From under the water, total internal reflection outside the Snell
   * window mirrors the underwater scene (the bed, creatures) the way a real
   * surface does; off, it shows the water's in-scatter and the dry world
   * leaking through. Default true.
   */
  underside: boolean;
};

/** The camera at the surface: half in, half out. */
export type WaterlineSettings = {
  /**
   * Splits the view where the camera's lens meets the water: below the
   * line the underwater look (fog, colour, the surface from below), above
   * it the air, with a thin meniscus line between, following the waves.
   * Off, the whole view switches at once as the eye crosses the surface.
   * Default true.
   */
  enabled: boolean;
  /**
   * How far in front of the eye (blocks) the lens is taken, at a 100 degree
   * view (`waterlineLensDepthAt` keeps its reach at any other): the
   * waterline can be in the frame while the eye is within 1.56 times this
   * of the surface, looking down at it. Keep that short of how far a body's
   * eye stands over a block of water it wades in, or the line sits in the
   * frame of anyone walking a shallow pond (0.3 reached 0.47, past a short
   * character's 0.41). Range 0.02..1, default 0.2.
   */
  lensDepth: number;
  /** Strength of the meniscus line. Range 0..1, default 0.6. */
  meniscus: number;
};

/** Falling water and rapids. */
export type WaterFallsSettings = {
  /**
   * Falling water (a waterfall, the front of a step, a stream pouring over a
   * ledge) and water flowing toward a drop are drawn as one moving, aerated
   * sheet of the same water, see-through where it is thin and more churned
   * the further it has fallen. Texel-stepped water draws it in overlapping
   * flat-toned ribbons, with froth on the pool round its foot; smooth water in
   * streaks of the shared wave field. Off, the falling body is the water's
   * plain tinted colour. Default true.
   */
  enabled: boolean;
  /**
   * Scales how churned it is: the brighter ribbons of stepped water and (up
   * to 1) how solid it is and the froth where it lands, the whitewater of
   * smooth water. Range 0..2, default 1.
   */
  foam: number;
};

/** White water. */
export type WaterFoamSettings = {
  /**
   * Foam where water meets anything (a shore, a rock, a creature standing
   * in it) and where rings churn it (a fall's foot, a splash), lit like the
   * surface. Texel-stepped water draws the churned part in whole texels, in
   * the tones of the froth at a fall's foot. Default false (on in the `high`
   * preset).
   */
  enabled: boolean;
  /** Width of the contact band, blocks of water depth. Range 0..1, default 0.12. */
  contactWidth: number;
  /** Opacity of the foam at its densest. Range 0..1, default 0.85. */
  strength: number;
};

/** Every water effect's settings. */
export type WaterSettings = {
  waves: WaterWaveSettings;
  ripples: WaterRippleSettings;
  caustics: WaterCausticSettings;
  reflections: WaterReflectionSettings;
  waterline: WaterlineSettings;
  foam: WaterFoamSettings;
  falls: WaterFallsSettings;
};

/** Any part of {@link WaterSettings}: what `World.setWater` and the `water` option take. */
export type WaterSettingsInput = {
  [K in keyof WaterSettings]?: Partial<WaterSettings[K]>;
};

/**
 * The water model's own defaults (the `medium` preset): every effect that
 * costs no extra pass (caustics, ripples, the underside mirror, the
 * waterline, the falling sheet); foam is left to the `high` preset. A world
 * starts with the classic water (`low`, like every new effect) until a
 * quality preset or `setWater` turns these on.
 */
export const DEFAULT_WATER_SETTINGS: Readonly<WaterSettings> = Object.freeze({
  waves: Object.freeze({ amplitude: 1, speed: 1 }),
  ripples: Object.freeze({ enabled: true, strength: 1 }),
  caustics: Object.freeze({ enabled: true, strength: 1 }),
  reflections: Object.freeze({ screenSpace: true, underside: true }),
  waterline: Object.freeze({ enabled: true, lensDepth: 0.2, meniscus: 0.6 }),
  foam: Object.freeze({ enabled: false, contactWidth: 0.12, strength: 0.85 }),
  falls: Object.freeze({ enabled: true, foam: 1 }),
});

/**
 * The water at each render quality, the water half of
 * `WORLD_QUALITY_PRESETS`. `low` is the classic water (the waves only: no
 * ripples, the classic caustic net, no underside mirror, the view
 * switching at the waterline, no foam), `medium` the default, `high` and
 * `ultra` add foam.
 */
export const WATER_QUALITY_PRESETS = Object.freeze({
  low: Object.freeze({
    waves: Object.freeze({ amplitude: 1, speed: 1 }),
    ripples: Object.freeze({ enabled: false, strength: 1 }),
    caustics: Object.freeze({ enabled: false, strength: 1 }),
    reflections: Object.freeze({ screenSpace: true, underside: false }),
    waterline: Object.freeze({ enabled: false, lensDepth: 0.2, meniscus: 0.6 }),
    foam: Object.freeze({ enabled: false, contactWidth: 0.12, strength: 0.85 }),
    // The sheet costs a few hashes on falling faces only (two tile reads on
    // smooth water), and without it a fall is the flat tinted slab: on at
    // every quality.
    falls: Object.freeze({ enabled: true, foam: 1 }),
  }),
  medium: DEFAULT_WATER_SETTINGS,
  high: Object.freeze({
    ...DEFAULT_WATER_SETTINGS,
    foam: Object.freeze({ ...DEFAULT_WATER_SETTINGS.foam, enabled: true }),
  }),
  ultra: Object.freeze({
    ...DEFAULT_WATER_SETTINGS,
    foam: Object.freeze({ ...DEFAULT_WATER_SETTINGS.foam, enabled: true }),
  }),
}) as Readonly<Record<"low" | "medium" | "high" | "ultra", Readonly<WaterSettings>>>;

const clampTo = (value: unknown, min: number, max: number, fallback: number) =>
  typeof value === "number" && Number.isFinite(value)
    ? Math.min(Math.max(value, min), max)
    : fallback;

const flag = (value: unknown, fallback: boolean) =>
  typeof value === "boolean" ? value : fallback;

/**
 * `input` laid over `base`, section by section, every number clamped to its
 * documented range (a value out of range or not a number keeps the base's).
 * Pure.
 */
export function resolveWaterSettings(
  base: Readonly<WaterSettings>,
  input: WaterSettingsInput | null | undefined,
): WaterSettings {
  const i = input ?? {};
  const waves = { ...base.waves, ...i.waves };
  const ripples = { ...base.ripples, ...i.ripples };
  const caustics = { ...base.caustics, ...i.caustics };
  const reflections = { ...base.reflections, ...i.reflections };
  const waterline = { ...base.waterline, ...i.waterline };
  const foam = { ...base.foam, ...i.foam };
  const falls = { ...base.falls, ...i.falls };
  return {
    waves: {
      amplitude: clampTo(waves.amplitude, 0, 3, base.waves.amplitude),
      speed: clampTo(waves.speed, 0, 4, base.waves.speed),
    },
    ripples: {
      enabled: flag(ripples.enabled, base.ripples.enabled),
      strength: clampTo(ripples.strength, 0, 3, base.ripples.strength),
    },
    caustics: {
      enabled: flag(caustics.enabled, base.caustics.enabled),
      strength: clampTo(caustics.strength, 0, 2, base.caustics.strength),
    },
    reflections: {
      screenSpace: flag(reflections.screenSpace, base.reflections.screenSpace),
      underside: flag(reflections.underside, base.reflections.underside),
    },
    waterline: {
      enabled: flag(waterline.enabled, base.waterline.enabled),
      lensDepth: clampTo(waterline.lensDepth, 0.02, 1, base.waterline.lensDepth),
      meniscus: clampTo(waterline.meniscus, 0, 1, base.waterline.meniscus),
    },
    foam: {
      enabled: flag(foam.enabled, base.foam.enabled),
      contactWidth: clampTo(foam.contactWidth, 0, 1, base.foam.contactWidth),
      strength: clampTo(foam.strength, 0, 1, base.foam.strength),
    },
    falls: {
      enabled: flag(falls.enabled, base.falls.enabled),
      foam: clampTo(falls.foam, 0, 2, base.falls.foam),
    },
  };
}
