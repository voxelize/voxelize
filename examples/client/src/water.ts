import * as VOXELIZE from "@voxelize/core";
import * as THREE from "three/webgpu";

/**
 * Water 2.0 in the example client: one water model, tuned in a line.
 *
 * - `?water=low|medium|high` picks the water's preset over the graphics
 *   quality's (`low` is the classic water).
 * - Each frame feeds the camera to the water optics (underwater fog, the
 *   waterline split at the surface, the camera's surface height).
 * - A ring ripples the surface where the head goes in or comes out, and
 *   `KeyJ` drops one a few blocks ahead: watch the reflections, the
 *   caustics and (from below) the Snell window bend with it.
 */
export function setupWater(world: VOXELIZE.World, camera: THREE.PerspectiveCamera) {
  const asked = VOXELIZE.parseRenderQuality(
    new URLSearchParams(window.location.search).get("water"),
  );
  if (asked) world.setWater(VOXELIZE.WATER_QUALITY_PRESETS[asked]);

  const eye = new THREE.Vector3();
  const ahead = new THREE.Vector3();
  let wasUnder = false;
  let last = performance.now();

  return {
    /** Call once a frame, after `world.update`. */
    update() {
      const now = performance.now();
      const deltaSeconds = Math.min((now - last) / 1000, 0.1);
      last = now;
      camera.getWorldPosition(eye);
      world.updateWaterOptics(eye, deltaSeconds, camera);
      const isUnder = world.waterOptics.submersion > 0.5;
      if (isUnder !== wasUnder) {
        world.addWaterRipple({
          x: eye.x,
          y: eye.y,
          z: eye.z,
          strength: 0.05,
        });
      }
      wasUnder = isUnder;
    },
    /** A ring three blocks ahead of the camera. */
    splashAhead() {
      camera.getWorldDirection(ahead).setY(0).normalize().multiplyScalar(3);
      world.addWaterRipple({
        x: eye.x + ahead.x,
        z: eye.z + ahead.z,
        strength: 0.06,
      });
    },
  };
}
