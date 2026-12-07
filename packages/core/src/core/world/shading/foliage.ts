import { dot, float, max, pow } from "three/tsl";

import type { FloatNode, Vec3Node } from "./types";

/** The constants of the leaf model below. */
export const FOLIAGE = Object.freeze({
  /** Share of the sun a leaf passes straight toward an eye behind it. */
  forward: 0.55,
  /** How tight that forward glow is around the sun (a power on the cosine). */
  forwardPower: 4,
  /** Share a leaf lit from behind passes in every direction (diffuse). */
  diffuse: 0.25,
});

/**
 * The sun a leaf lets through to the eye, as a share of the sun on it: a
 * forward lobe for an eye looking toward the sun through the leaf, and a
 * diffuse share for a face lit from behind. The caller multiplies by the
 * sun's colour, its cascades (so a leaf in shade passes nothing) and the
 * texel's colour (the lighting does), so the light comes through green.
 */
export function foliageTransmission(i: {
  toCamera: Vec3Node;
  sunDirection: Vec3Node;
  normal: Vec3Node;
}): FloatNode {
  const towardSun = max(dot(i.toCamera.negate(), i.sunDirection), 0);
  const litFromBehind = max(dot(i.normal, i.sunDirection).negate(), 0);
  return pow(towardSun, float(FOLIAGE.forwardPower))
    .mul(FOLIAGE.forward)
    .add(litFromBehind.mul(FOLIAGE.diffuse));
}
