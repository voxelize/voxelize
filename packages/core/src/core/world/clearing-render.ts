import type { Camera, Object3D, Renderer, RenderTarget } from "three/webgpu";

/** Which attachments a {@link renderClearing} pass clears as it starts. */
export type PassClears = {
  color?: boolean;
  depth?: boolean;
  stencil?: boolean;
};

/**
 * Renders `scene` into the bound target with the clear folded into the
 * pass's load ops, the way `autoClear` does.
 *
 * On WebGPU, `renderer.clear()` is a render pass of its own and a queue
 * submission of its own (three submits every pass). Called right before a
 * render into the same target it was a second pass and a second submission
 * for the same result; the GPU process pays per submission, and a frame
 * made a few of these. Cleared values are the renderer's clear colour,
 * depth and stencil, as `clear()` used; a scene with a background would
 * draw it, so this is for scenes without one.
 */
export function renderClearing(
  renderer: Renderer,
  scene: Object3D,
  camera: Camera,
  clears: PassClears,
) {
  const { autoClear, autoClearColor, autoClearDepth, autoClearStencil } =
    renderer;
  renderer.autoClear = true;
  renderer.autoClearColor = clears.color === true;
  renderer.autoClearDepth = clears.depth === true;
  renderer.autoClearStencil = clears.stencil === true;
  try {
    renderer.render(scene, camera);
  } finally {
    renderer.autoClear = autoClear;
    renderer.autoClearColor = autoClearColor;
    renderer.autoClearDepth = autoClearDepth;
    renderer.autoClearStencil = autoClearStencil;
  }
}

const depthKept = new WeakSet<RenderTarget>();

/**
 * Call before every render into a target whose depth texture is another
 * target's (`borrower.depthTexture = scene.depthTexture`), so the first one
 * leaves that depth as it is.
 *
 * three clears a render target's depth the first time it renders into it
 * with the depth auto-clear off, so a new target starts from far depth. A
 * borrowed depth is not new: the scene has drawn into it, and that clear
 * wiped it, so for one frame everything drawn after (the blended layers:
 * water, glass) covered whatever stood in front of it. A layer sized to the
 * canvas is made anew at every size, so that was every frame of a window
 * being dragged. A manual clear counts as the first time whatever it
 * clears, so a new borrower gets one here, of its colour alone.
 */
export function keepBorrowedDepth(renderer: Renderer, borrower: RenderTarget) {
  if (depthKept.has(borrower)) return;
  depthKept.add(borrower);
  // A resize or a dispose frees the target on the GPU, and three forgets
  // it was ever drawn into.
  borrower.addEventListener("dispose", () => depthKept.delete(borrower));
  const bound = renderer.getRenderTarget();
  renderer.setRenderTarget(borrower);
  renderer.clear(true, false, false);
  renderer.setRenderTarget(bound);
}
