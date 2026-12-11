import { Vector3 } from "three/webgpu";

import {
  applyHdrSettings,
  createHdrSettings,
  darknessForDaylight,
  easeDarkness,
  exposureLimits,
  type HdrFrame,
  type HdrSettings,
  type HdrSettingsPatch,
  resolveColorGrade,
} from "./hdr";

/** What {@link WorldRendering} reads of its world. */
export type WorldRenderingHost = {
  /** The time of day as a fraction of the day, in [0, 1). */
  dayFraction(): number;
  /**
   * The daylight that reaches a point (0..1): its sky exposure times the
   * sun's strength now; 1 where it is not known (not loaded yet).
   */
  daylightAt(position: Vector3): number;
  /**
   * Whether the world's light keeps its value past white: on while the
   * frame it is drawn into is HDR (see {@link WorldRendering.bindFrame}).
   */
  setHdrLight(isOn: boolean): void;
  /**
   * How emissive faces shine past white: `hdr.emissive.gain` while the
   * frame is HDR, 0 on an 8-bit frame (the texture times its level, as
   * before), and the frame's `filmic` shoulder (knee, desaturation; a
   * desaturation of 0 for any other curve) whose whitening the face's light
   * is set to leave alone ({@link hdrEmissiveLight}). Absent: never
   * touched.
   */
  setEmissive?(gain: number, knee: number, desaturation: number): void;
  /** How far the eye is under water now, 0..1 (absent: never). */
  submersion?(): number;
  /** The sun's strength now, 0..1 (absent: full day). */
  sunStrength?(): number;
};

/** What `resolveHdrFrame` is given each frame. */
export type HdrFrameInput = {
  /** The camera the frame is drawn from (its world position is the eye). */
  camera: { getWorldPosition(target: Vector3): Vector3 };
  /** Seconds since the last frame. */
  delta: number;
};

const eyeScratch = new Vector3();

/**
 * A world's rendering settings beyond its blocks: `world.rendering.hdr`,
 * how the frame is exposed, tone mapped, bloomed and graded. Read every
 * frame by the postprocessing package's `HdrEffects` (through
 * {@link resolveHdrFrame}), so a field changed here shows from the next
 * frame; `hdr.enabled` and `hdr.bloom.levels` shape the frame's buffers and
 * apply when the effects are next built (a new `HdrEffects` and composer).
 *
 * The world's light keeps its value past white only while the frame is HDR:
 * `HdrEffects` says so when it is built ({@link bindFrame}). A host that
 * draws without it keeps the light of before (capped at white), whatever
 * `hdr.enabled` says, so adding the engine's HDR changes nothing until the
 * effects are in the chain.
 *
 * @example
 * ```ts
 * // Tune a world in a line or two:
 * world.rendering.hdr.bloom.enabled = false;
 * world.rendering.hdr.grade.day = { saturation: 1.1, temperature: 0.15 };
 * // A preset (named bundles of the same settings) before the effects are
 * // built; its per-frame settings also apply live:
 * world.rendering.setHdr(VOXELIZE.HDR_QUALITY_PRESETS.medium);
 * // Pin the exposure for a before/after capture:
 * world.rendering.hdr.adaptation.enabled = false;
 * world.rendering.hdr.exposure.compensation = 0;
 * ```
 */
export class WorldRendering {
  /**
   * The frame's HDR settings (`HdrSettings`): edit fields in place, or
   * apply a patch with {@link setHdr}.
   */
  hdr: HdrSettings;

  private darkness: number | null = null;
  private isResetPending = false;
  private appliedHdrLight: boolean | null = null;
  private appliedGain: number | null = null;
  private appliedKnee: number | null = null;
  private appliedWhitening: number | null = null;
  private boundFrame: { isHdr: boolean; owner: object | undefined } | null =
    null;
  private hasWarnedRebuild = false;

  constructor(
    private readonly host: WorldRenderingHost,
    hdr: HdrSettingsPatch = {},
  ) {
    this.hdr = createHdrSettings(hdr);
    this.syncWorld();
  }

  /**
   * Applies a patch over the current settings (a preset, a world's look):
   * what it leaves out keeps its value. Returns the settings.
   */
  setHdr(...patches: HdrSettingsPatch[]): HdrSettings {
    for (const patch of patches) applyHdrSettings(this.hdr, patch);
    this.syncWorld();
    return this.hdr;
  }

  /**
   * The eye snaps to the scene on the next frame instead of easing: after a
   * teleport, a world change, or before a capture.
   */
  resetAdaptation() {
    this.isResetPending = true;
    this.darkness = null;
  }

  /** The eye's darkness now (0 daylight .. 1 dark), as the grade blends it. */
  get eyeDarkness(): number {
    return this.darkness ?? 0;
  }

  /**
   * Whether the world's light keeps its value past white now (the chunks',
   * entities' and lit objects' response): true while an HDR frame is bound.
   * Lighting a host computes itself (instanced creatures, say) follows it.
   */
  get isHdrLight(): boolean {
    return this.boundFrame?.isHdr === true;
  }

  /**
   * Says what kind of frame the world is drawn into. `HdrEffects` calls it
   * when it is built (true for its half-float frame with a tone map, false
   * for an 8-bit one) and with null when it is disposed; a host with an HDR
   * chain of its own calls it with true. Null (nothing bound, the start):
   * the world's light is the 8-bit light of before. `owner` keeps one
   * chain's dispose from unbinding the chain that replaced it.
   */
  bindFrame(isHdr: boolean | null, owner?: object) {
    if (isHdr === null) {
      if (!this.boundFrame || this.boundFrame.owner === owner) {
        this.boundFrame = null;
      }
    } else {
      this.boundFrame = { isHdr, owner };
      this.hasWarnedRebuild = false;
    }
    this.syncWorld();
  }

  /**
   * Keeps the world's light in step with the bound frame (the chunk light's
   * response past white, the emissive faces' levels). Called by
   * `resolveHdrFrame` and by the world's frame, so a host without the HDR
   * effects still draws consistently.
   */
  syncWorld() {
    const isOn = this.isHdrLight;
    if (
      this.boundFrame &&
      this.hdr.enabled !== this.boundFrame.isHdr &&
      !this.hasWarnedRebuild
    ) {
      this.hasWarnedRebuild = true;
      console.warn(
        `[WorldRendering] hdr.enabled is ${this.hdr.enabled} but the frame's effects were built ${this.boundFrame.isHdr ? "HDR" : "8-bit"}: it applies when they are built again (a new HdrEffects and composer)`,
      );
    }
    if (this.host.setEmissive) {
      const gain = isOn ? Math.max(this.hdr.emissive.gain, 0) : 0;
      const { operator, knee, desaturation } = this.hdr.tonemap;
      const whitening = isOn && operator === "filmic" ? desaturation : 0;
      if (
        gain !== this.appliedGain ||
        knee !== this.appliedKnee ||
        whitening !== this.appliedWhitening
      ) {
        this.appliedGain = gain;
        this.appliedKnee = knee;
        this.appliedWhitening = whitening;
        this.host.setEmissive(gain, knee, whitening);
      }
    }
    if (this.appliedHdrLight === isOn) return;
    this.appliedHdrLight = isOn;
    this.host.setHdrLight(isOn);
  }

  /**
   * This frame's settings with the grade resolved for the hour and the
   * eye's darkness (the eye's daylight eased over `grade.darkSeconds`).
   * Called once a frame by `HdrEffects`; the object returned is fresh.
   */
  resolveHdrFrame({ camera, delta }: HdrFrameInput): HdrFrame {
    this.syncWorld();
    const { hdr } = this;
    const grade = hdr.grade;
    let darkness = 0;
    if (grade.dark) {
      const daylight = this.host.daylightAt(camera.getWorldPosition(eyeScratch));
      darkness = easeDarkness(
        this.darkness,
        darknessForDaylight(grade, daylight),
        delta,
        grade.darkSeconds,
      );
      this.darkness = darkness;
    }
    const resolved = resolveColorGrade(
      grade,
      this.host.dayFraction(),
      darkness,
    );
    const resetAdaptation = this.isResetPending;
    this.isResetPending = false;
    // The limits for this frame: night opens the eye less than a cave by
    // day; under water it never stops down past the shallows' floor.
    const adaptation = {
      ...hdr.adaptation,
      ...exposureLimits(
        hdr.adaptation,
        this.host.sunStrength?.() ?? 1,
        this.host.submersion?.() ?? 0,
      ),
    };
    return {
      enabled: hdr.enabled,
      exposure: { ...hdr.exposure },
      adaptation,
      tonemap: { ...hdr.tonemap },
      bloom: { ...hdr.bloom },
      grade: { ...resolved, enabled: grade.enabled },
      resetAdaptation,
    };
  }
}
