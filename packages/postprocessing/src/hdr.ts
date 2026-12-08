import type { Camera, Data3DTexture, Renderer, RenderTarget } from "three/webgpu";
import { HalfFloatType } from "three/webgpu";

import type { Effect } from "./effect";
import {
  AutoExposureEffect,
  type AutoExposureSettings,
} from "./effects/auto-exposure";
import { BloomEffect } from "./effects/bloom";
import {
  ColorGradeEffect,
  type ColorGradeValues,
  NEUTRAL_GRADE_VALUES,
} from "./effects/color-grade";
import { ToneMapEffect, type ToneMapOperator } from "./effects/tone-map";

/**
 * One frame's HDR settings, resolved: the engine's `HdrFrame`
 * (`world.rendering.resolveHdrFrame`), field for field. Documented on the
 * engine's `HdrSettings`.
 */
export type HdrFrameSettings = {
  enabled: boolean;
  exposure: { compensation: number };
  adaptation: AutoExposureSettings;
  tonemap: { operator: ToneMapOperator; knee: number; desaturation: number };
  bloom: {
    enabled: boolean;
    threshold: number;
    knee: number;
    strength: number;
    radius: number;
    levels: number;
  };
  grade: ColorGradeValues & { enabled: boolean };
  /** True for one frame: the eye snaps to the scene instead of easing. */
  resetAdaptation?: boolean;
};

/**
 * Where {@link HdrEffects} reads each frame's settings: a world's
 * `rendering` (the engine's `WorldRendering`), or anything with the same
 * method.
 */
export interface HdrSource {
  resolveHdrFrame(input: { camera: Camera; delta: number }): HdrFrameSettings;
}

export type HdrEffectsOptions = {
  /** Where each frame's settings come from: `world.rendering`. */
  source: HdrSource;
  /** The camera the frame is drawn from (the eye, for the grade's darkness). */
  camera: Camera;
  /** An optional 3D LUT for the grade (sRGB in and out), fixed when built. */
  lut?: Data3DTexture | null;
};

/**
 * HDR, exposure and colour grading as effects of an `EffectPass`, driven
 * every frame by a world's settings (`world.rendering.hdr`). In the order
 * they run (colour space in brackets):
 *
 * 1. {@link meter} [linear HDR]: meters the pass's input and steps the
 *    eye's adaptation (draws nothing; first, so the effects after it read
 *    this frame's exposure).
 * 2. {@link bloom} [linear HDR]: the light above the threshold (in exposed
 *    units) spread by the lens, the energy taken from the source.
 * 3. {@link toneMap} [linear HDR in, display-linear out]: the exposure,
 *    then the curve. Absent on an 8-bit frame (`hdr.enabled` false).
 * 4. {@link grade} [display]: the world's grade for the hour and the eye.
 *
 * The pass that draws to the screen encodes sRGB once, after all of them.
 * Lens effects that add light (a flare, god rays) go between the bloom and
 * the tone map, so they are exposed with the scene; effects on what is
 * shown (a vignette) between the tone map and the grade; the interface is
 * never in the frame.
 *
 * `hdr.enabled` and `hdr.bloom.levels` are read when the effects are built
 * (an 8-bit frame has no tone map, and the bloom's mip chain is made for
 * its levels); everything else is read every frame.
 *
 * @example
 * ```ts
 * const hdr = new HdrEffects({ source: world.rendering, camera });
 * const composer = new EffectComposer(renderer, { frameBufferType: hdr.frameBufferType });
 * composer.addPass(new ScenePass((r, target) => world.renderFrame(r, camera, target)));
 * composer.addPass(new EffectPass(...hdr.effects));
 * // From then on, in a line: world.rendering.hdr.bloom.enabled = false;
 * ```
 */
export class HdrEffects {
  readonly meter: AutoExposureEffect;
  readonly bloom: BloomEffect;
  /** Null on an 8-bit frame: no exposure and no curve. */
  readonly toneMap: ToneMapEffect | null;
  readonly grade: ColorGradeEffect;
  /** Whether these effects were built for an HDR (half-float) frame. */
  readonly isHdr: boolean;
  /** The last frame's resolved settings (null before the first). */
  lastFrame: HdrFrameSettings | null = null;

  private readonly source: HdrSource;
  private readonly camera: Camera;
  private hasWarnedBuffer = false;

  constructor({ source, camera, lut = null }: HdrEffectsOptions) {
    this.source = source;
    this.camera = camera;
    const first = source.resolveHdrFrame({ camera, delta: 0 });
    this.isHdr = first.enabled;
    this.meter = new AutoExposureEffect(first.adaptation);
    this.meter.beforeUpdate = (renderer, input, context) =>
      this.applyFrame(renderer, input, context.delta);
    this.bloom = new BloomEffect(
      this.isHdr
        ? {
            isHdr: true,
            composite: "conserve",
            exposureNode: this.meter.exposure,
            levels: Math.max(1, Math.round(first.bloom.levels)),
          }
        : { levels: Math.max(1, Math.round(first.bloom.levels)) },
    );
    this.toneMap = this.isHdr
      ? new ToneMapEffect({
          operator: first.tonemap.operator,
          exposureNode: this.meter.exposure,
        })
      : null;
    this.grade = new ColorGradeEffect({}, lut);
    this.lastFrame = first;
    this.apply(first);
  }

  /** The frame buffers' type these effects were built for (`EffectComposer`'s option). */
  get frameBufferType() {
    return this.isHdr ? HalfFloatType : undefined;
  }

  /** Every effect in order, for one `EffectPass`: meter, bloom, tone map, grade. */
  get effects(): Effect[] {
    return [
      this.meter,
      this.bloom,
      ...(this.toneMap ? [this.toneMap] : []),
      this.grade,
    ];
  }

  /** The eye snaps to the next frame's light (after a teleport, before a capture). */
  resetAdaptation() {
    this.meter.reset();
  }

  private applyFrame(_renderer: Renderer, input: RenderTarget, delta: number) {
    if (
      this.isHdr &&
      !this.hasWarnedBuffer &&
      input.texture.type !== HalfFloatType
    ) {
      this.hasWarnedBuffer = true;
      console.warn(
        "[HdrEffects] built for an HDR frame but the composer's buffers are 8-bit: light past white clips (EffectComposer's frameBufferType: HalfFloatType)",
      );
    }
    const frame = this.source.resolveHdrFrame({ camera: this.camera, delta });
    this.lastFrame = frame;
    this.apply(frame);
  }

  /** Writes a resolved frame's settings into the effects' uniforms. */
  private apply(frame: HdrFrameSettings) {
    Object.assign(this.meter.settings, frame.adaptation);
    if (!this.isHdr) this.meter.settings.enabled = false;
    this.meter.compensation = this.isHdr ? frame.exposure.compensation : 0;
    if (frame.resetAdaptation) this.meter.reset();

    const bloom = frame.bloom;
    this.bloom.isEnabled = bloom.enabled;
    this.bloom.threshold.value = bloom.threshold;
    this.bloom.smoothing.value = bloom.knee;
    this.bloom.intensity.value = bloom.enabled ? Math.max(bloom.strength, 0) : 0;
    this.bloom.radius.value = Math.min(Math.max(bloom.radius, 0), 1);

    if (this.toneMap) {
      if (this.toneMap.operator !== frame.tonemap.operator) {
        this.toneMap.setOperator(frame.tonemap.operator);
      }
      this.toneMap.knee.value = Math.min(Math.max(frame.tonemap.knee, 0), 0.95);
      this.toneMap.desaturation.value = Math.max(frame.tonemap.desaturation, 0);
    }

    const { enabled, ...grade } = frame.grade;
    this.grade.set(enabled ? grade : NEUTRAL_GRADE_VALUES);
  }

  dispose() {
    for (const effect of this.effects) effect.dispose();
  }
}

