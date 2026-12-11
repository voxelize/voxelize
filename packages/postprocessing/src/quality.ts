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
  /**
   * A `GodRaysEffect`: shafts of light through gaps before the sun. Two
   * half-size passes while the sun is near the view; free otherwise.
   */
  godRays: boolean;
  /** A `ToneMapEffect` operator, or null for none (an 8-bit frame needs none). */
  toneMap: ToneMapOperator | null;
};

/**
 * The frame's half of a quality setting (the world's half is the engine's
 * `WORLD_QUALITY_PRESETS`). `low` adds nothing: the chain as it was.
 *
 * The lens flare and god rays are this table's. The HDR frame itself (the
 * half-float buffers, the exposure, the tone map, the bloom and the grade)
 * is the engine's `world.rendering.hdr` with its `HDR_QUALITY_PRESETS`,
 * drawn by {@link HdrEffects}; `hdr` and `toneMap` here are for a chain
 * built by hand without it.
 *
 * @example
 * ```ts
 * const post = POST_QUALITY_PRESETS[quality];
 * const composer = new EffectComposer(renderer, post.hdr ? { frameBufferType: HalfFloatType } : {});
 * const bloom = new BloomEffect({ isHdr: post.hdr });
 * const lensFlare = post.lensFlare ? new LensFlareEffect(camera) : null;
 * const toneMap = post.toneMap ? new ToneMapEffect({ operator: post.toneMap }) : null;
 * composer.addPass(
 *   new EffectPass(
 *     bloom,
 *     ...(lensFlare ? [lensFlare] : []),
 *     ...(toneMap ? [toneMap] : []),
 *     grade,
 *   ),
 * );
 * ```
 */
export const POST_QUALITY_PRESETS: Readonly<
  Record<PostQuality, Readonly<PostQualityPreset>>
> = Object.freeze({
  low: Object.freeze({ hdr: false, lensFlare: false, godRays: false, toneMap: null }),
  medium: Object.freeze({ hdr: false, lensFlare: true, godRays: false, toneMap: null }),
  high: Object.freeze({ hdr: true, lensFlare: true, godRays: true, toneMap: "highlights" }),
  ultra: Object.freeze({ hdr: true, lensFlare: true, godRays: true, toneMap: "highlights" }),
});
