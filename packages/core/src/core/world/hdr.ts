import type { RenderQuality } from "./render-effects";

/**
 * HDR, exposure and colour grading: the settings a world's frame is brought
 * to the screen with (`world.rendering.hdr`), their presets and the CPU math
 * behind them. The frame itself is drawn by the postprocessing package's
 * `HdrEffects`, which reads these settings every frame, so a change made here
 * shows from the next frame.
 *
 * The frame, in order (each stage's colour space in brackets):
 *
 * 1. The scene [linear HDR]: opaque, then the blended layers (water, glass);
 *    light keeps its value past 1 (the sun, lamps, lava, glints).
 * 2. Bloom [linear HDR]: the light above `bloom.threshold` (in exposed
 *    units) spread by the lens; the energy it takes from the source.
 * 3. Exposure [linear HDR]: `exposure.compensation` plus what the eye
 *    adaptation meters, as a multiplier.
 * 4. Tone map [linear HDR in, display-linear 0..1 out]: one curve
 *    (`tonemap.operator`).
 * 5. Colour grade [display, sRGB-encoded while graded, handed on linear]:
 *    the world's look for the hour and for the eye's darkness.
 * 6. Output [sRGB]: encoded once by the pass that draws to the screen; the
 *    interface (DOM) is laid over it, never tone mapped or graded.
 *
 * With `enabled: false` (an 8-bit frame) stages 2 to 4 are skipped: the
 * frame is clamped at white as it is drawn, the bloom spreads what reaches
 * near white, and only the grade applies.
 *
 * @example
 * ```ts
 * world.rendering.hdr.bloom.enabled = false;        // no bloom from the next frame
 * world.rendering.hdr.exposure.compensation = 0.5;  // half a stop brighter
 * world.rendering.hdr.grade.day = { saturation: 1.1, temperature: 0.2 };
 * world.rendering.setHdr(VOXELIZE.HDR_QUALITY_PRESETS.medium); // a preset
 * ```
 */

/** An RGB triple (linear multipliers or display offsets, per field). */
export type HdrRgb = [number, number, number];

/**
 * A colour grade: how the frame's displayed colours are pushed into a look.
 * Applied after the tone map, to display values (0..1), sRGB-encoded while
 * graded the way a colourist's tools work; every field's neutral value
 * leaves the frame exactly as it was.
 */
export type ColorGrade = {
  /**
   * Added to the darks, fading to nothing at white (per channel, display
   * units): `[0.02, 0.01, 0]` lifts the shadows warm. Range about
   * -0.1..0.1. Default `[0, 0, 0]`.
   */
  lift: HdrRgb;
  /**
   * The mid tones' power, per channel: above 1 brightens them, below 1
   * darkens them; black and white stay put. Range about 0.5..2. Default
   * `[1, 1, 1]`.
   */
  gamma: HdrRgb;
  /**
   * Multiplies every value (most visible in the highlights), per channel.
   * Range about 0.5..1.5. Default `[1, 1, 1]`.
   */
  gain: HdrRgb;
  /**
   * Shifts every displayed value (the same on all channels). Range about
   * -0.1..0.1. Default 0.
   */
  brightness: number;
  /**
   * The S-curve's slope at `pivot`, less one: 0.2 steepens the mid tones by
   * a fifth, black and white stay where they are (nothing is crushed or
   * clipped). Range about -0.5..1. Default 0.
   */
  contrast: number;
  /** The displayed value the S-curve turns about, 0..1. Default 0.45. */
  pivot: number;
  /**
   * A plain stretch about mid grey after the curve: unlike `contrast` it
   * clips, so a little of it crushes the darks on purpose. Range about
   * -0.5..0.5. Default 0.
   */
  stretch: number;
  /**
   * Saturation about the luminance: 0 grey, 1 unchanged, above 1 richer.
   * Range 0..2. Default 1.
   */
  saturation: number;
  /**
   * Saturation added to muted colours only, fading to none on colours
   * already saturated (a field greener without a flower turning neon).
   * Range about -1..1. Default 0.
   */
  vibrance: number;
  /**
   * White balance along the warm-cool axis: above 0 warmer (more red, less
   * blue), below 0 cooler; luminance is kept. Range -1..1. Default 0.
   */
  temperature: number;
  /**
   * White balance along the green-magenta axis: above 0 more magenta, below
   * 0 greener; luminance is kept. Range -1..1. Default 0.
   */
  tint: number;
  /** How far the darks lose their own hue for `shadowTint`, 0..1. Default 0. */
  shadowAmount: number;
  /** The displayed luminance under which `shadowAmount` fades in, 0..1. Default 0.35. */
  shadowRange: number;
  /**
   * The hue the darks lean to, as a multiplier on their luminance
   * (`[0.8, 0.94, 1.24]`: moonlight blue). Default `[1, 1, 1]`.
   */
  shadowTint: HdrRgb;
};

/** A grade for a time of day: its fields replace the day grade's around `at`. */
export type ColorGradeKey = {
  /**
   * The time of day, as a fraction of the day: `world.time /
   * timePerDay`, in [0, 1). Keys are read in order of `at` and wrap
   * round midnight.
   */
  at: number;
  /** The grade there; fields it leaves out take the day grade's. */
  grade: Partial<ColorGrade>;
};

/** How the frame is graded (`world.rendering.hdr.grade`). */
export type HdrGradeSettings = {
  /** Grade the frame at all. Default true (the neutral grade changes nothing). */
  enabled: boolean;
  /** The grade by day, and whenever no key or darkness applies. Default: neutral. */
  day: Partial<ColorGrade>;
  /**
   * Grades by the time of day, blended smoothly from key to key and round
   * midnight: dawn, noon, golden hour, dusk. Empty: `day` all day. Default
   * `[]`.
   */
  keys: ColorGradeKey[];
  /**
   * The grade where little daylight reaches the eye (night, a cave, a
   * cellar at noon), blended over the hour's grade by the eye's darkness
   * (`darkBelow`, `dayAbove`). Null: the hour's grade everywhere. Default
   * null.
   */
  dark: Partial<ColorGrade> | null;
  /**
   * Daylight at the eye (sky exposure at the camera times the sun's
   * strength, 0..1) under which `dark` applies fully. Default 0.12.
   */
  darkBelow: number;
  /** Daylight at the eye above which the hour's grade applies alone. Default 0.55. */
  dayAbove: number;
  /**
   * Seconds the darkness takes to follow the eye (a time constant: about
   * two thirds of the way in that time), so a door eases the grade over
   * instead of switching it. Default 1.4.
   */
  darkSeconds: number;
};

/**
 * A tone map curve:
 *
 * - `filmic`: identity up to `knee`, then a shoulder that reaches white
 *   only at infinity, applied to each colour's brightest channel so its hue
 *   holds (a sunset disc stays orange, lava stays red-orange); colours far
 *   past white run toward white by `desaturation`. Keeps a frame graded for
 *   a screen as it was below the knee. The default.
 * - `agx`: Blender's AgX (three's fit): filmic, desaturating highlights as
 *   film does; flatter mid tones.
 * - `aces`: the ACES filmic fit: contrasty, saturated, hues skew in the
 *   highlights.
 * - `neutral`: Khronos PBR Neutral: hues and base colours held, a small
 *   offset taken off the darks.
 * - `highlights`: identity up to `knee`, then a shoulder per channel (the
 *   engine's tone map before this one; hues skew toward yellow and white).
 */
export type HdrToneMapOperator =
  | "filmic"
  | "agx"
  | "aces"
  | "neutral"
  | "highlights";

/** How exposed HDR light is brought to the screen (`world.rendering.hdr.tonemap`). */
export type HdrToneMapSettings = {
  /** The curve ({@link HdrToneMapOperator}). Default `filmic`. */
  operator: HdrToneMapOperator;
  /**
   * Where the shoulder starts (display-linear, 0..0.95) for `filmic` and
   * `highlights`: light under it is shown as it is. Default 0.7.
   */
  knee: number;
  /**
   * How quickly light far past white runs toward white (`filmic` only):
   * 0 keeps the hue all the way (a lamp's core stays coloured), 0.5 whitens
   * a bright core quickly. Range 0..1. Default 0.15.
   */
  desaturation: number;
};

/** The exposure the frame is drawn with (`world.rendering.hdr.exposure`). */
export type HdrExposureSettings = {
  /**
   * Exposure compensation in stops (EV), on top of the eye's adaptation (or
   * alone while it is off): +1 doubles the light, -1 halves it. Range about
   * -4..4. Default 0.
   */
  compensation: number;
};

/**
 * How emissive faces shine on an HDR frame (`world.rendering.hdr.emissive`).
 * An emissive face renders as its texture times its level (the engine's
 * level table, `EMISSIVE_LEVELS`: 1, 1.75, 2.5, 3.5), levels tuned for an
 * 8-bit frame, where each channel past white clips (an amber lamp reads
 * lemon-bright) and the bloom keys on near-white. On an HDR frame nothing
 * clips and only light past white blooms, so the same face showed as a
 * flat amber-cream block with no glow: boosting it alone only whitens it
 * through the tone map's shoulder.
 */
export type HdrEmissiveSettings = {
  /**
   * On an HDR frame an emissive face shows the colour an 8-bit frame showed
   * (texture times level, each channel capped at white), scaled past white
   * by `1 + (level - 1) * gain`: a light source (a lantern's panel at 1.75,
   * a flame at 2.5) keeps its colour and blooms by day, while a face that
   * reads as lit rather than as a light (level 1) shows exactly as on an
   * 8-bit frame. 0: capped at white, no glow of its own. Range about 0..3.
   * Default 1.5.
   */
  gain: number;
};

/**
 * The eye's adaptation (`world.rendering.hdr.adaptation`): the frame's
 * light is metered every frame (the log-average luminance, weighted to the
 * centre) and the exposure eases toward bringing it to `target`, within
 * `minExposure`..`maxExposure`. Runs on the GPU: nothing is read back.
 */
export type HdrAdaptationSettings = {
  /** Meter and adapt. Off: the exposure is `exposure.compensation` alone. Default true. */
  enabled: boolean;
  /**
   * The metered luminance (scene-linear log-average) the eye settles on:
   * a frame metering this is shown at its compensation, unchanged. Set it
   * to what a typical daylight view of the world meters. Default 0.18.
   */
  target: number;
  /**
   * How fully the eye makes up a change of light, 0..1: 1 would bring every
   * scene to `target` (a cave as bright as noon), 0 adapts nothing; 0.7
   * lifts a scene four stops darker by 2.8 stops, so a cave still reads as
   * darker than the day outside. Default 0.7.
   */
  strength: number;
  /** The least exposure the eye adapts to, in stops (brightest scenes). Default -2. */
  minExposure: number;
  /**
   * The most exposure the eye adapts to, in stops (darkest scenes): keeps
   * night and caves dark enough to read as night and caves. Default 2.5.
   */
  maxExposure: number;
  /**
   * Seconds to adapt to brighter light (out of a cave into daylight): fast,
   * like the eye's light adaptation. A time constant: about two thirds of
   * the way in that time. Default 0.6.
   */
  toBrightSeconds: number;
  /**
   * Seconds to adapt to darker light (into a cave or a dark room): slower,
   * like the eye's dark adaptation. Default 2.5.
   */
  toDarkSeconds: number;
  /**
   * Changes in the metered light smaller than this many stops start
   * nothing, so a small turn of the head does not pump the exposure. A
   * change past it starts the eye moving, and it follows until it is within
   * a fifth of the band (`ADAPTATION_SETTLE_SHARE`) of the metered light,
   * so where it settles does not depend on which side it came from.
   * Default 0.15.
   */
  deadband: number;
  /**
   * How much the centre of the view outweighs its edges in the meter, 0..1
   * (0 an even average). Default 0.5.
   */
  centerWeight: number;
  /**
   * The least exposure while the eye is under water, in stops: daylit
   * shallows stay bright and their sand readable however bright the
   * surface overhead meters (the eye never stops down below this while
   * submerged; it still opens up in deep, dark water). Null: `minExposure`
   * applies under water too. Default 0.
   */
  submergedMinExposure: number | null;
  /**
   * The most exposure at night, in stops: under a dark sky the eye opens
   * only this far, so night stays night (moonlit, readable, never crushed)
   * instead of being lifted to a dim day; by day `maxExposure` applies
   * (a cave still opens up). Blended between them by the sun's strength.
   * Null: `maxExposure` at every hour. Default 0.5.
   */
  nightMaxExposure: number | null;
};

/** The lens's bloom (`world.rendering.hdr.bloom`). */
export type HdrBloomSettings = {
  /** Bloom at all; off it costs nothing. Default true. */
  enabled: boolean;
  /**
   * Exposed linear light above which a pixel blooms: 1 is display white, so
   * only what is brighter than white (the sun, emissive cores, glints)
   * spreads. On an 8-bit frame, where nothing passes white, a displayed
   * luminance (0..1), taken as at most 0.9 so what reaches white still
   * blooms. Default 1.
   */
  threshold: number;
  /**
   * The soft ramp over the threshold (in the same units), so bloom fades in
   * instead of switching on. On an 8-bit frame, at most what is left from
   * the threshold up to white. Default 0.5.
   */
  knee: number;
  /**
   * The share of the light above the threshold that the lens spreads,
   * 0..1: the spread light is taken from the source, so the frame's energy
   * is kept and nothing turns milky. On an 8-bit frame, the glow's strength
   * laid over the frame (screen; the Low preset keeps 0.15). Default 0.5:
   * a lantern by day shows the soft halo an 8-bit frame's screened bloom
   * gave it, the sky and lit surfaces none (they are under white).
   */
  strength: number;
  /**
   * How wide the glow reaches, 0..1: each mip level's share of the coarser
   * one. Default 0.5 (the Low preset keeps 0.65): the halo hugs its source.
   */
  radius: number;
  /**
   * Mip levels the blur runs over (each half the size of the one before):
   * fewer is cheaper and tighter. Read when the effects are built. Default 6.
   */
  levels: number;
};

/**
 * Everything about how a world's frame is brought to the screen
 * (`world.rendering.hdr`). Every field has a default (`DEFAULT_HDR_SETTINGS`),
 * so a world that sets nothing gets a well-exposed, tone-mapped frame.
 */
export type HdrSettings = {
  /**
   * Draw the frame in linear HDR: light keeps its value past white all the
   * way to the tone map (the chunk light's response is no longer capped at
   * 1), and the frame's buffers are half float. Off: an 8-bit frame, the
   * light capped at white as it is drawn, no exposure and no tone map, at
   * half the bandwidth; the grade still applies. The composer's buffers are
   * built for it (`EffectComposer`'s `frameBufferType`), so a change takes
   * a new composer, for example after a reload. Default true.
   */
  enabled: boolean;
  exposure: HdrExposureSettings;
  adaptation: HdrAdaptationSettings;
  tonemap: HdrToneMapSettings;
  bloom: HdrBloomSettings;
  grade: HdrGradeSettings;
  emissive: HdrEmissiveSettings;
};

/** Any part of {@link HdrSettings}: a preset, an option, a patch. */
export type HdrSettingsPatch = {
  enabled?: boolean;
  emissive?: Partial<HdrEmissiveSettings>;
  exposure?: Partial<HdrExposureSettings>;
  adaptation?: Partial<HdrAdaptationSettings>;
  tonemap?: Partial<HdrToneMapSettings>;
  bloom?: Partial<HdrBloomSettings>;
  grade?: Partial<HdrGradeSettings>;
};

/**
 * One frame's settings, resolved: what the postprocessing package's
 * `HdrEffects` draws with (`WorldRendering.resolveHdrFrame`). The grade is
 * the one for this hour and this eye; everything else as set.
 */
export type HdrFrame = {
  enabled: boolean;
  exposure: HdrExposureSettings;
  adaptation: HdrAdaptationSettings;
  tonemap: HdrToneMapSettings;
  bloom: HdrBloomSettings;
  grade: ColorGrade & { enabled: boolean };
  /** True for one frame after `resetAdaptation`: the eye snaps to the scene. */
  resetAdaptation: boolean;
};

/** The grade that changes nothing. */
export const NEUTRAL_COLOR_GRADE: Readonly<ColorGrade> = Object.freeze({
  lift: [0, 0, 0],
  gamma: [1, 1, 1],
  gain: [1, 1, 1],
  brightness: 0,
  contrast: 0,
  pivot: 0.45,
  stretch: 0,
  saturation: 1,
  vibrance: 0,
  temperature: 0,
  tint: 0,
  shadowAmount: 0,
  shadowRange: 0.35,
  shadowTint: [1, 1, 1],
}) as Readonly<ColorGrade>;

/** Every HDR setting's default: what a world that sets nothing draws with. */
export const DEFAULT_HDR_SETTINGS: Readonly<HdrSettings> = Object.freeze({
  enabled: true,
  exposure: Object.freeze({ compensation: 0 }),
  emissive: Object.freeze({ gain: 1.5 }),
  adaptation: Object.freeze({
    enabled: true,
    target: 0.18,
    strength: 0.7,
    minExposure: -2,
    maxExposure: 2.5,
    toBrightSeconds: 0.6,
    toDarkSeconds: 2.5,
    deadband: 0.15,
    centerWeight: 0.5,
    submergedMinExposure: 0,
    nightMaxExposure: 0.5,
  }),
  tonemap: Object.freeze({
    operator: "filmic" as HdrToneMapOperator,
    knee: 0.7,
    desaturation: 0.15,
  }),
  bloom: Object.freeze({
    enabled: true,
    threshold: 1,
    knee: 0.5,
    strength: 0.5,
    radius: 0.5,
    levels: 6,
  }),
  grade: Object.freeze({
    enabled: true,
    day: Object.freeze({}),
    keys: Object.freeze([]) as unknown as ColorGradeKey[],
    dark: null,
    darkBelow: 0.12,
    dayAbove: 0.55,
    darkSeconds: 1.4,
  }),
}) as Readonly<HdrSettings>;

/**
 * What each render quality sets of the HDR settings: named bundles of the
 * public settings, nothing else (the same four names as
 * `WORLD_QUALITY_PRESETS`). Apply one with `world.rendering.setHdr(...)`;
 * whatever a preset leaves out keeps its current value.
 *
 * - `low`: an 8-bit frame (no exposure, no tone map), the bloom of what
 *   reaches white, the grade: the frame as the engine drew it before HDR.
 * - `medium`: the HDR frame with the eye's adaptation, the filmic curve and
 *   a tighter, cheaper bloom (5 levels).
 * - `high` and `ultra`: the HDR frame, the full bloom.
 */
export const HDR_QUALITY_PRESETS: Readonly<
  Record<RenderQuality, Readonly<HdrSettingsPatch>>
> = Object.freeze({
  low: Object.freeze({
    enabled: false,
    adaptation: Object.freeze({ enabled: false }),
    // The 8-bit frame's screened glow as it was.
    bloom: Object.freeze({
      enabled: true,
      levels: 5,
      strength: 0.15,
      radius: 0.65,
    }),
  }),
  medium: Object.freeze({
    enabled: true,
    adaptation: Object.freeze({ enabled: true }),
    bloom: Object.freeze({ enabled: true, levels: 5 }),
  }),
  high: Object.freeze({
    enabled: true,
    adaptation: Object.freeze({ enabled: true }),
    bloom: Object.freeze({ enabled: true, levels: 6 }),
  }),
  ultra: Object.freeze({
    enabled: true,
    adaptation: Object.freeze({ enabled: true }),
    bloom: Object.freeze({ enabled: true, levels: 6 }),
  }),
});

const copyRgb = (rgb: readonly number[]): HdrRgb => [rgb[0], rgb[1], rgb[2]];

/** A fresh, mutable copy of every default, with `patch` applied over it. */
export function createHdrSettings(...patches: HdrSettingsPatch[]): HdrSettings {
  const d = DEFAULT_HDR_SETTINGS;
  const settings: HdrSettings = {
    enabled: d.enabled,
    exposure: { ...d.exposure },
    emissive: { ...d.emissive },
    adaptation: { ...d.adaptation },
    tonemap: { ...d.tonemap },
    bloom: { ...d.bloom },
    grade: {
      ...d.grade,
      day: { ...d.grade.day },
      keys: [],
      dark: null,
    },
  };
  for (const patch of patches) applyHdrSettings(settings, patch);
  return settings;
}

/**
 * Writes `patch` into `settings` in place (the objects a renderer holds
 * stay the same), and returns `settings`. Sections are merged field by
 * field; a grade's `day`, `keys` and `dark` are replaced whole.
 */
export function applyHdrSettings(
  settings: HdrSettings,
  patch: HdrSettingsPatch,
): HdrSettings {
  if (patch.enabled !== undefined) settings.enabled = patch.enabled;
  if (patch.exposure) Object.assign(settings.exposure, patch.exposure);
  if (patch.emissive) Object.assign(settings.emissive, patch.emissive);
  if (patch.adaptation) Object.assign(settings.adaptation, patch.adaptation);
  if (patch.tonemap) Object.assign(settings.tonemap, patch.tonemap);
  if (patch.bloom) Object.assign(settings.bloom, patch.bloom);
  if (patch.grade) {
    const { day, keys, dark, ...rest } = patch.grade;
    Object.assign(settings.grade, rest);
    if (day !== undefined) settings.grade.day = { ...day };
    if (keys !== undefined) {
      settings.grade.keys = keys.map((key) => ({
        at: key.at,
        grade: { ...key.grade },
      }));
    }
    if (dark !== undefined) settings.grade.dark = dark ? { ...dark } : null;
  }
  return settings;
}

/**
 * The light an emissive face renders (`texture * level`, linear) on an HDR
 * frame: each channel capped at white, as an 8-bit frame showed it, then
 * scaled past white by `1 + (level - 1) * gain` (`gain` never below 0), so
 * the face keeps that colour and blooms; a level-1 face shows as on an
 * 8-bit frame. With the frame's `filmic` shoulder (`knee`, `desaturation`)
 * the light is also set so the shoulder's whitening, meant for the sun and
 * glints far past white, leaves it at its own hue and saturation (as the
 * 8-bit frame showed it): `(light - w * peak) / (1 - w)`, `w` the whitening
 * at its peak, each channel never below 0. The eye is taken as settled
 * near no exposure (by day); in the dark it opens and the face whitens a
 * little. The chunk shader's emissive path is its GPU twin.
 */
export function hdrEmissiveLight(
  light: readonly [number, number, number],
  level: number,
  gain: number,
  shoulder: { knee: number; desaturation: number } | null = null,
): HdrRgb {
  const boost = 1 + Math.max(level - 1, 0) * Math.max(gain, 0);
  const lit: HdrRgb = [
    Math.min(Math.max(light[0], 0), 1) * boost,
    Math.min(Math.max(light[1], 0), 1) * boost,
    Math.min(Math.max(light[2], 0), 1) * boost,
  ];
  if (!shoulder || !(shoulder.desaturation > 0)) return lit;
  const peak = Math.max(lit[0], lit[1], lit[2]);
  const shown = filmicShoulder(peak, shoulder.knee);
  const white = 1 - 1 / (shoulder.desaturation * (peak - shown) + 1);
  if (!(white > 0)) return lit;
  const undo = (v: number) => Math.max(v - white * peak, 0) / (1 - white);
  return [undo(lit[0]), undo(lit[1]), undo(lit[2])];
}

/** `partial` over `base`: a whole grade. */
export function completeColorGrade(
  partial: Partial<ColorGrade>,
  base: Readonly<ColorGrade> = NEUTRAL_COLOR_GRADE,
): ColorGrade {
  return {
    lift: copyRgb(partial.lift ?? base.lift),
    gamma: copyRgb(partial.gamma ?? base.gamma),
    gain: copyRgb(partial.gain ?? base.gain),
    brightness: partial.brightness ?? base.brightness,
    contrast: partial.contrast ?? base.contrast,
    pivot: partial.pivot ?? base.pivot,
    stretch: partial.stretch ?? base.stretch,
    saturation: partial.saturation ?? base.saturation,
    vibrance: partial.vibrance ?? base.vibrance,
    temperature: partial.temperature ?? base.temperature,
    tint: partial.tint ?? base.tint,
    shadowAmount: partial.shadowAmount ?? base.shadowAmount,
    shadowRange: partial.shadowRange ?? base.shadowRange,
    shadowTint: copyRgb(partial.shadowTint ?? base.shadowTint),
  };
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const lerpRgb = (a: HdrRgb, b: HdrRgb, t: number): HdrRgb => [
  lerp(a[0], b[0], t),
  lerp(a[1], b[1], t),
  lerp(a[2], b[2], t),
];

/** Two whole grades blended field by field: `t` 0 is `a`, 1 is `b`. */
export function mixColorGrades(
  a: Readonly<ColorGrade>,
  b: Readonly<ColorGrade>,
  t: number,
): ColorGrade {
  return {
    lift: lerpRgb(a.lift, b.lift, t),
    gamma: lerpRgb(a.gamma, b.gamma, t),
    gain: lerpRgb(a.gain, b.gain, t),
    brightness: lerp(a.brightness, b.brightness, t),
    contrast: lerp(a.contrast, b.contrast, t),
    pivot: lerp(a.pivot, b.pivot, t),
    stretch: lerp(a.stretch, b.stretch, t),
    saturation: lerp(a.saturation, b.saturation, t),
    vibrance: lerp(a.vibrance, b.vibrance, t),
    temperature: lerp(a.temperature, b.temperature, t),
    tint: lerp(a.tint, b.tint, t),
    shadowAmount: lerp(a.shadowAmount, b.shadowAmount, t),
    shadowRange: lerp(a.shadowRange, b.shadowRange, t),
    shadowTint: lerpRgb(a.shadowTint, b.shadowTint, t),
  };
}

/** Hermite smoothstep; equal edges are a step at the edge (never 0 / 0). */
const smoothstep = (edge0: number, edge1: number, x: number) => {
  if (edge1 === edge0) return x < edge0 ? 0 : 1;
  const t = Math.min(Math.max((x - edge0) / (edge1 - edge0), 0), 1);
  return t * t * (3 - 2 * t);
};

/** `x` wrapped into [0, 1). */
const wrapDay = (x: number) => ((x % 1) + 1) % 1;

/**
 * The grade for `dayFraction` (0..1, `time / timePerDay`): the day grade
 * with the keys around the hour blended over it (smoothly, wrapping round
 * midnight). No keys: the day grade.
 */
export function gradeForTime(
  grade: Pick<HdrGradeSettings, "day" | "keys">,
  dayFraction: number,
): ColorGrade {
  const day = completeColorGrade(grade.day);
  const keys = [...grade.keys]
    .filter((key) => Number.isFinite(key.at))
    .sort((a, b) => wrapDay(a.at) - wrapDay(b.at));
  if (keys.length === 0) return day;
  const whole = keys.map((key) => completeColorGrade(key.grade, day));
  if (keys.length === 1) return whole[0];
  const t = wrapDay(dayFraction);
  // The key at or before the hour (wrapping) and the one after it.
  let after = keys.findIndex((key) => wrapDay(key.at) > t);
  if (after < 0) after = 0;
  const before = (after - 1 + keys.length) % keys.length;
  const from = wrapDay(keys[before].at);
  let span = wrapDay(keys[after].at) - from;
  if (span <= 0) span += 1;
  let into = t - from;
  if (into < 0) into += 1;
  const blend = smoothstep(0, 1, Math.min(Math.max(into / span, 0), 1));
  return mixColorGrades(whole[before], whole[after], blend);
}

/**
 * The eye's darkness for the daylight that reaches it (0..1): 0 at or
 * above `dayAbove`, 1 at or below `darkBelow`.
 */
export function darknessForDaylight(
  grade: Pick<HdrGradeSettings, "darkBelow" | "dayAbove">,
  daylight: number,
): number {
  return (
    1 -
    smoothstep(
      grade.darkBelow,
      grade.dayAbove,
      Math.min(Math.max(daylight, 0), 1),
    )
  );
}

/**
 * The grade for the hour and the eye: {@link gradeForTime}, with `dark`
 * blended over it by `darkness` (0..1).
 */
export function resolveColorGrade(
  grade: Pick<HdrGradeSettings, "day" | "keys" | "dark">,
  dayFraction: number,
  darkness: number,
): ColorGrade {
  const hour = gradeForTime(grade, dayFraction);
  if (!grade.dark || !(darkness > 0)) return hour;
  return mixColorGrades(
    hour,
    completeColorGrade(grade.dark, hour),
    Math.min(darkness, 1),
  );
}

/**
 * The darkness after `delta` seconds of following `target` with a time
 * constant of `seconds` (null `current`: no history, so it starts there).
 */
export function easeDarkness(
  current: number | null,
  target: number,
  delta: number,
  seconds: number,
): number {
  if (current === null || !(seconds > 0)) return target;
  return (
    current +
    (target - current) * (1 - Math.exp(-Math.max(delta, 0) / seconds))
  );
}

/**
 * The exposure (stops) the eye wants for a metered log2 luminance: the
 * part of the way to `target` its `strength` makes up, within its limits,
 * plus the compensation. The GPU meter runs the same arithmetic
 * (`AutoExposure` in the postprocessing package).
 */
export function adaptedExposure(
  meteredLog2: number,
  adaptation: Pick<
    HdrAdaptationSettings,
    "target" | "strength" | "minExposure" | "maxExposure"
  >,
  compensation = 0,
): number {
  const wanted =
    (Math.log2(Math.max(adaptation.target, 1e-6)) - meteredLog2) *
    Math.min(Math.max(adaptation.strength, 0), 1);
  return (
    Math.min(Math.max(wanted, adaptation.minExposure), adaptation.maxExposure) +
    compensation
  );
}

/**
 * The exposure limits for a frame: `maxExposure` by day, `nightMaxExposure`
 * under a dark sky (blended by the sun's strength 0..1 from 0.15 to 0.6),
 * and the floor `submergedMinExposure` under water (submersion past a half).
 */
export function exposureLimits(
  adaptation: Pick<
    HdrAdaptationSettings,
    "minExposure" | "maxExposure" | "submergedMinExposure" | "nightMaxExposure"
  >,
  sunStrength: number,
  submersion: number,
): { minExposure: number; maxExposure: number } {
  let { minExposure, maxExposure } = adaptation;
  if (adaptation.nightMaxExposure !== null) {
    const day = smoothstep(0.15, 0.6, Math.min(Math.max(sunStrength, 0), 1));
    maxExposure = lerp(
      Math.min(adaptation.nightMaxExposure, adaptation.maxExposure),
      adaptation.maxExposure,
      day,
    );
  }
  if (adaptation.submergedMinExposure !== null && submersion > 0.5) {
    minExposure = Math.max(minExposure, adaptation.submergedMinExposure);
  }
  return { minExposure: Math.min(minExposure, maxExposure), maxExposure };
}

/**
 * The share of `deadband` the eye settles within once a change of light has
 * started it moving (a fifth: 0.03 stop at the default band).
 */
export const ADAPTATION_SETTLE_SHARE = 0.2;

/** The eye's adaptation between frames: `adaptStep`'s input and output. */
export type AdaptationState = {
  /** The adapted luminance, log2. */
  adapted: number;
  /**
   * Whether the eye is following a change of light: set when the metered
   * light leaves the dead band, cleared once it is within
   * `ADAPTATION_SETTLE_SHARE` of the band of the metered light.
   */
  isMoving: boolean;
};

/**
 * One step of the eye's adaptation (the GPU meter's CPU twin): the state
 * after `delta` seconds of following `metered`. Brighter light is followed
 * with `toBrightSeconds`, darker with `toDarkSeconds`. A settled eye ignores
 * differences within `deadband` stops, so a small turn of the head does not
 * pump the exposure; a larger change starts it moving, and it follows the
 * metered light itself until within a fifth of the band, never past it.
 */
export function adaptStep(
  state: AdaptationState,
  metered: number,
  delta: number,
  adaptation: Pick<
    HdrAdaptationSettings,
    "toBrightSeconds" | "toDarkSeconds" | "deadband"
  >,
): AdaptationState {
  const band = Math.max(adaptation.deadband, 0);
  let { adapted, isMoving } = state;
  const difference = metered - adapted;
  if (!isMoving && Math.abs(difference) > band) isMoving = true;
  if (!isMoving) return { adapted, isMoving };
  const seconds =
    difference > 0 ? adaptation.toBrightSeconds : adaptation.toDarkSeconds;
  adapted =
    seconds > 0
      ? adapted + difference * (1 - Math.exp(-Math.max(delta, 0) / seconds))
      : metered;
  if (Math.abs(metered - adapted) <= band * ADAPTATION_SETTLE_SHARE) {
    isMoving = false;
  }
  return { adapted, isMoving };
}

/**
 * The `filmic` curve on one value (the tone map's CPU twin, for tests and
 * tools): identity up to `knee`, then `knee + (1 - knee) u / (1 + u)` with
 * `u = (x - knee) / (1 - knee)`: continuous in value and slope at the knee,
 * rising toward 1 and reaching it only at infinity.
 */
export function filmicShoulder(x: number, knee: number): number {
  const k = Math.min(Math.max(knee, 0), 0.95);
  if (!(x > k)) return Math.max(x, 0);
  const span = 1 - k;
  const u = (x - k) / span;
  return k + (span * u) / (1 + u);
}

/** The `filmic` shoulder's inverse below 1 (what light shows as `y`). */
export function filmicShoulderInverse(y: number, knee: number): number {
  const k = Math.min(Math.max(knee, 0), 0.95);
  if (!(y > k)) return Math.max(y, 0);
  if (y >= 1) return Infinity;
  const span = 1 - k;
  const v = (y - k) / span;
  return k + (span * v) / (1 - v);
}

/**
 * The `filmic` tone map on a colour (CPU twin of the shader): the
 * brightest channel through {@link filmicShoulder}, the others scaled with
 * it (hue held), then toward white by how far the light was past what is
 * shown, times `desaturation`.
 */
export function filmicToneMap(
  rgb: readonly [number, number, number],
  knee: number,
  desaturation: number,
): HdrRgb {
  const r = Math.max(rgb[0], 0);
  const g = Math.max(rgb[1], 0);
  const b = Math.max(rgb[2], 0);
  const peak = Math.max(r, g, b);
  if (!(peak > 0)) return [0, 0, 0];
  const shown = filmicShoulder(peak, knee);
  const scale = shown / peak;
  const white = 1 - 1 / (Math.max(desaturation, 0) * (peak - shown) + 1);
  return [
    lerp(r * scale, shown, white),
    lerp(g * scale, shown, white),
    lerp(b * scale, shown, white),
  ];
}
