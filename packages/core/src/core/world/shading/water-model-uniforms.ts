import { Color, Vector2, Vector3, Vector4 } from "three/webgpu";

import { CLASSIC_ABYSS_TINT } from "../water-optics";

import { WaterRipples } from "../water-waves";

import { worldUniform } from "./uniforms";

/**
 * Water 2.0's world inputs (`World.setWater`, `water-settings.ts`), beside
 * the chunk uniforms they extend: what each view of the shared water model
 * branches on. Every switch is a uniform, so changing a setting rebuilds no
 * program.
 */
export function createWaterModelUniforms() {
  return {
    /**
     * The interactive ripples in the wave field (`World.addWaterRipple`):
     * their packed sources and how many are live. An empty buffer costs a
     * loop of none.
     */
    ...WaterRipples.createNodes(16),
    /**
     * Caustics from the wave field's curvature: x on (0/1), y their
     * strength. Off, submerged faces wear the classic caustic net.
     */
    waterCaustics: worldUniform(new Vector2(1, 1)),
    /** 1: the surface mirrors the scene drawn before it (screen-space reflections). */
    waterScreenReflections: worldUniform(1),
    /** 1: the underside mirrors the underwater scene outside the Snell window. */
    waterUndersideMirror: worldUniform(1),
    /** Falling water as a moving aerated sheet: x on (0/1), y its whitewater scale. */
    waterFalls: worldUniform(new Vector2(1, 1)),
    /** Foam: x its opacity (0 off), y the contact band's width in blocks. */
    waterFoam: worldUniform(new Vector2(0, 0.3)),
    /**
     * The water surface at the camera, for the view split at the waterline:
     * x its height there (swell and ripples included), y and z its slope
     * along x and z, w the lens depth (blocks in front of the eye the split
     * is taken at).
     */
    cameraWaterline: worldUniform(new Vector4(0, 0, 0, 0.3)),
    /**
     * x: 1 while the split is live (the eye within reach of the surface,
     * the setting on), y the meniscus line's strength, z the eye's own
     * submersion the split falls back to.
     */
    waterlineState: worldUniform(new Vector3(0, 0.6, 0)),
    /**
     * The in-scatter looking straight down from under the surface, against
     * the ambient (`underwaterAbyssTint`): the abyss is the colour deep water
     * shows from above. Classic (grey, 1 - tilt) while the underside mirror
     * is off.
     */
    underwaterAbyssTint: worldUniform(
      new Color(CLASSIC_ABYSS_TINT, CLASSIC_ABYSS_TINT, CLASSIC_ABYSS_TINT),
    ),
    /** Vertical field of view (radians) over the frame's height in pixels: one pixel's angle. */
    waterPixelAngle: worldUniform(0.0016),
  };
}

export type WaterModelUniforms = ReturnType<typeof createWaterModelUniforms>;
