import type { ToneMapOperator } from "./effects/tone-map";

/** A render quality, the same four names the engine's world presets use. */
export type PostQuality = "low" | "medium" | "high" | "ultra";

/** What a frame's chain adds at a quality. */
export type PostQualityPreset = {
  /**
   * Half-float frame buffers (`EffectComposer`'s `frameBufferType`): light
   * past white survives to the bloom and the tone map instead of clipping.
   * Twice the frame's bandwidth.
   */
  hdr: boolean;
  /** A `LensFlareEffect` on the sun: free while the sun is out of view. */
  lensFlare: boolean;
  /** A `ToneMapEffect` operator, or null for none (an 8-bit frame needs none). */
  toneMap: ToneMapOperator | null;
};

/**
 * The frame's half of a quality setting (the world's half is the engine's
 * `WORLD_QUALITY_PRESETS`). `low` adds nothing: the chain as it was.
 */
export const POST_QUALITY_PRESETS: Readonly<
  Record<PostQuality, Readonly<PostQualityPreset>>
> = Object.freeze({
  low: Object.freeze({ hdr: false, lensFlare: false, toneMap: null }),
  medium: Object.freeze({ hdr: false, lensFlare: true, toneMap: null }),
  high: Object.freeze({ hdr: true, lensFlare: true, toneMap: "highlights" }),
  ultra: Object.freeze({ hdr: true, lensFlare: true, toneMap: "highlights" }),
});
