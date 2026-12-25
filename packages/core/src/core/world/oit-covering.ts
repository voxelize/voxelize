/**
 * A blended fragment that covers what lies behind it completely but should
 * weigh little against the other layers in its pixel writes its alpha as
 * `OIT_COVERING_ALPHA + weight` (`weight` in 0..1): a glass pane that
 * refracts the scene already holds the scene behind it, so it hides it, yet
 * a frame line or a tinted pane behind it should keep its colour in the mix.
 * The order-independent encoder reads such a fragment's coverage as 1 and
 * its weight from what lies above `OIT_COVERING_ALPHA`; an alpha below it is
 * read as always (clamped to 0..1), so a material whose alpha drifts a
 * little past 1 keeps its old weight. Written only while the accumulation's
 * phase is above {@link OIT_PHASE_IDLE}, since any other render would blend
 * the alpha as it is. (No imports: the chunk shading and the accumulation
 * both read it.)
 */
export const OIT_COVERING_ALPHA = 2;

/**
 * The most a covering fragment may weigh (what it writes past
 * `OIT_COVERING_ALPHA`). A pane weighs at most 1; a solid of glass that
 * hides what lies behind it weighs up to this, so a pane behind an opaque
 * pillar keeps no colour in the pillar's pixels (the weighted mix knows no
 * order: weighed like a pane, the pillar let a third of the glass behind it
 * show through).
 */
export const OIT_COVERING_WEIGHT_MAX = 64;

/** The alpha a covering fragment of weight `weight` (0..1) writes. */
export function coveringAlpha(weight: number): number {
  return OIT_COVERING_ALPHA + Math.min(Math.max(weight, 0), 1);
}

/**
 * The accumulation's phase outside its passes: below every phase a pass
 * draws in, so `phase > OIT_PHASE_IDLE + 0.5` tells a fragment it is
 * accumulating. (`order-independent-transparency.ts` re-exports it.)
 */
export const OIT_PHASE_IDLE = -1;

/**
 * A material's own margin (blocks) for which side of the water its
 * fragments draw on, in place of the pass's (the separator's bias), read
 * when its program builds; `material.userData[SEPARATOR_BIAS_KEY]`. A solid
 * of glass sets it below zero: water's faces against it are culled, so no
 * face of it is ever flush with a water face, and its face at the
 * waterline, under the surface by less than the pass's margin, must draw
 * with what lies behind the water, where the water's refraction reads it.
 */
export const SEPARATOR_BIAS_KEY = "oitSeparatorBias";

/** The separator margin a material's program builds with, or null. */
export function separatorBiasOf(
  material: { userData?: Record<string, unknown> } | null | undefined,
): number | null {
  const bias = material?.userData?.[SEPARATOR_BIAS_KEY];
  return typeof bias === "number" ? bias : null;
}

/**
 * A thin layer that lies over whatever is right behind it: mist in front of a
 * fall, spray over a pool. `material.userData[OIT_VEIL_KEY] = true`, read when
 * its program builds. The weighted mix knows no order, so a layer weighed by
 * its alpha is averaged with the denser one behind it: a puff in front of
 * water came out mostly water, and stopped along a ruled line where the water
 * did, since rock behind it showed it whole. A veil weighs {@link veilWeight}
 * instead, about as much as drawing it last would leave. What lies behind
 * water is composited before it (the separator), so a veil there still does.
 */
export const OIT_VEIL_KEY = "oitVeil";

/** Whether a material's program builds as a veil's. */
export function isVeil(
  material: { userData?: Record<string, unknown> } | null | undefined,
): boolean {
  return material?.userData?.[OIT_VEIL_KEY] === true;
}

/**
 * What a veil weighs for each unit of its alpha, where any other layer weighs
 * its alpha: over a solid layer, exactly the share of it a veil drawn last
 * would hide.
 */
export function veilWeight(alpha: number): number {
  return 1 / Math.max(1 - alpha, 1 / OIT_COVERING_WEIGHT_MAX);
}
