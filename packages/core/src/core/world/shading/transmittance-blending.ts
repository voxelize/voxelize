import {
  CustomBlending,
  DoubleSide,
  MinEquation,
  AddEquation,
  OneFactor,
  SrcColorFactor,
  ZeroFactor,
  type Material,
} from "three/webgpu";

/**
 * How a see-through caster draws into a transmittance layer (the sun's
 * translucent shadow map): it multiplies the light already let through by
 * its own, per channel, and keeps the nearest caster's depth. Light through
 * a yellow pane and then a blue one comes out green (yellow x blue), in
 * whatever order they draw; a frame line greys it, a solid texel stops it.
 *
 * - colour: `dst * src` (src factor zero, dst factor src colour);
 * - alpha (the caster's depth): `min(src, dst)`, the nearest caster, which
 *   a receiver compares its own depth against;
 * - no depth test or write among the casters themselves (every one of them
 *   filters), both faces drawn: a ray crosses a block's two faces, so each
 *   face passes the square root of its texel's transmittance
 *   (`faceTransmittance`) and the block filters exactly once.
 *
 * The layer clears to (1, 1, 1, 1): all light through, at the far end.
 *
 * `isDepthTested`: for a layer drawn on the scene's own depth (the camera's
 * glass layer), so a pane behind a wall filters nothing. `keepsAlpha`: the
 * camera's glass layer, whose alpha is the volumes' (`GLASS_LAYER_ALPHA_BASE`
 * plus their thickness): the panes leave it as it is.
 */
export function applyTransmittanceBlending(
  material: Material,
  {
    isDepthTested = false,
    keepsAlpha = false,
  }: { isDepthTested?: boolean; keepsAlpha?: boolean } = {},
) {
  material.transparent = false;
  material.depthWrite = false;
  material.depthTest = isDepthTested;
  material.colorWrite = true;
  material.side = DoubleSide;
  material.blending = CustomBlending;
  material.blendEquation = AddEquation;
  material.blendSrc = ZeroFactor;
  material.blendDst = SrcColorFactor;
  if (keepsAlpha) {
    material.blendEquationAlpha = AddEquation;
    material.blendSrcAlpha = ZeroFactor;
    material.blendDstAlpha = OneFactor;
  } else {
    material.blendEquationAlpha = MinEquation;
    material.blendSrcAlpha = OneFactor;
    material.blendDstAlpha = OneFactor;
  }
  return material;
}

/**
 * The alpha the camera's glass layer clears to, under the volumes' thickness
 * sums (a volume reads its path as the alpha less this). It clears to opaque
 * white: cleared to alpha 0 (the sums' own zero), a renderer with an alpha
 * canvas premultiplied the clear colour by it, and the layer's colour
 * cleared black, so every pane over a pixel no other pane covered let
 * nothing through (clear glass drew dark, clear ice navy).
 */
export const GLASS_LAYER_ALPHA_BASE = 1;

/** A transmittance a face passes, so a block's two faces pass `block`. */
export function faceTransmittance(block: number) {
  return Math.sqrt(Math.min(Math.max(block, 0), 1));
}

/**
 * How a glass volume's thickness fork (`ChunkMaterial` with `thickness`)
 * draws into the camera's glass layer, after the panes' transmittance:
 *
 * - colour kept as it is (src factor zero, dst factor one);
 * - alpha added (a front face's way to the scene, a back face's way back,
 *   negated), so per pixel the layer holds the view's path through the
 *   solids;
 * - tested against the scene's depth (a face behind a wall adds nothing),
 *   never written; both faces drawn.
 *
 * The layer clears its alpha to `GLASS_LAYER_ALPHA_BASE` for it, and the
 * panes' transmittance leaves the alpha as it is (`keepsAlpha`).
 */
export function applyThicknessBlending(material: Material) {
  material.transparent = false;
  material.depthWrite = false;
  material.depthTest = true;
  material.colorWrite = true;
  material.side = DoubleSide;
  material.blending = CustomBlending;
  material.blendEquation = AddEquation;
  material.blendSrc = ZeroFactor;
  material.blendDst = OneFactor;
  material.blendEquationAlpha = AddEquation;
  material.blendSrcAlpha = OneFactor;
  material.blendDstAlpha = OneFactor;
  return material;
}
