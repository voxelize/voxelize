import { MobileRigidControls, type World } from "@voxelize/core";
import type { PerspectiveCamera } from "three/webgpu";

/** A touch-only alternative to the desktop controls in main.ts. Set the
 * canvas CSS touch-action to none. Run controls.update() each frame and
 * call detach() before replacing the controls. */
export function createTouchLook(
  camera: PerspectiveCamera,
  canvas: HTMLCanvasElement,
  world: World,
) {
  const controls = new MobileRigidControls(camera, canvas, world, {
    followViewChanges: true,
  });
  controls.setDirection(1, -0.25, 0);

  let x = 0;
  let y = 0;
  const down = (event: PointerEvent) => {
    if (!event.isPrimary) return;
    canvas.setPointerCapture(event.pointerId);
    x = event.clientX;
    y = event.clientY;
  };
  const move = (event: PointerEvent) => {
    if (!event.isPrimary || !canvas.hasPointerCapture(event.pointerId)) return;
    controls.setLookDirection(event.clientX - x, event.clientY - y);
    x = event.clientX;
    y = event.clientY;
  };
  canvas.addEventListener("pointerdown", down);
  canvas.addEventListener("pointermove", move);
  return {
    controls,
    detach() {
      canvas.removeEventListener("pointerdown", down);
      canvas.removeEventListener("pointermove", move);
    },
  };
}
