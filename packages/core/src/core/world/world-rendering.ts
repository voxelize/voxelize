import { Vector3 } from "three/webgpu";

import {
  applyHdrSettings,
  createHdrSettings,
  darknessForDaylight,
  easeDarkness,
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
  /** Whether the world's light keeps its value past white (`hdr.enabled`). */
  setHdrLight(isOn: boolean): void;
  /** How far the eye is under water now, 0..1 (absent: never). */
  submersion?(): number;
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
 * take a new composer.
 *
 * @example
 * ```ts
 * // Tune a world in a line or two:
 * world.rendering.hdr.bloom.enabled = false;
 * world.rendering.hdr.grade.day = { saturation: 1.1, temperature: 0.15 };
 * // A preset (named bundles of the same settings):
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
   * Keeps the world's light in step with `hdr.enabled` (the chunk light's
   * response past white). Called by `resolveHdrFrame` and by the world's
   * frame, so a host without the HDR effects still draws consistently.
   */
  syncWorld() {
    if (this.appliedHdrLight === this.hdr.enabled) return;
    this.appliedHdrLight = this.hdr.enabled;
    this.host.setHdrLight(this.hdr.enabled);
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
    // Under water the eye never stops down past `submergedMinExposure`:
    // daylit shallows stay sunlit with the bright surface overhead.
    const adaptation = { ...hdr.adaptation };
    const floor = adaptation.submergedMinExposure;
    if (floor !== null && (this.host.submersion?.() ?? 0) > 0.5) {
      adaptation.minExposure = Math.min(
        Math.max(adaptation.minExposure, floor),
        adaptation.maxExposure,
      );
    }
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
