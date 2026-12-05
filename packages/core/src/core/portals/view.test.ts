import {
  Box3,
  PerspectiveCamera,
  Vector3,
  Vector4,
  WebGLCoordinateSystem,
  WebGPUCoordinateSystem,
  type Renderer,
} from "three/webgpu";
import { describe, expect, it } from "vitest";

import type { Coords3 } from "../../types";

import { transformPointThrough, type Portal } from "./frame";
import { PortalView } from "./view";

const portal: Portal = {
  id: "gate",
  frame: { center: [0, 66, 0], normal: [0, 0, 1], width: 2, height: 3 },
  targetWorld: "there",
  targetFrame: { center: [40, 80, 8], normal: [1, 0, 0], width: 2, height: 3 },
};

const cameraAt = (position: Coords3, lookAt: Coords3) => {
  const camera = new PerspectiveCamera(70, 1, 0.1, 500);
  camera.position.fromArray(position);
  camera.lookAt(new Vector3(...lookAt));
  camera.updateMatrixWorld();
  return camera;
};

/** Where `point` lands in normalized device depth, seen from `camera`. */
const depthOf = (camera: PerspectiveCamera, point: Coords3) => {
  const clip = new Vector4(...point, 1)
    .applyMatrix4(camera.matrixWorldInverse)
    .applyMatrix4(camera.projectionMatrix);
  return clip.z / clip.w;
};

const placed = (
  camera: PerspectiveCamera,
  coordinateSystem:
    | typeof WebGLCoordinateSystem
    | typeof WebGPUCoordinateSystem = WebGLCoordinateSystem,
) => {
  const view = new PortalView(0.5, null);
  view.setPortal(portal);
  view.placeCamera(camera, { coordinateSystem } as unknown as Renderer);
  return view.camera;
};

describe("PortalView camera", () => {
  it("stands where the eye stands to the far frame, looking the way it was carried", () => {
    const far = placed(cameraAt([0.5, 66, 6], [0.5, 66, 0]));
    const expected = transformPointThrough(
      portal.frame,
      portal.targetFrame,
      [0.5, 66, 6],
    );
    expect(far.position.toArray().map((n) => +n.toFixed(5))).toEqual(expected);

    // Looking into the near frame (-z) is looking out of the far one (+x).
    const forward = far.getWorldDirection(new Vector3());
    expect(forward.x).toBeCloseTo(1, 5);
    expect(forward.z).toBeCloseTo(0, 5);
  });

  it("lays its near plane on the far frame, so what stands behind the frame is clipped", () => {
    for (const coordinateSystem of [
      WebGLCoordinateSystem,
      WebGPUCoordinateSystem,
    ]) {
      const far = placed(cameraAt([0, 66, 6], [0, 66, 0]), coordinateSystem);
      const near = coordinateSystem === WebGPUCoordinateSystem ? 0 : -1;

      // On the frame: exactly at the near plane.
      expect(depthOf(far, [40, 80.5, 8.3])).toBeCloseTo(near, 4);
      // Between the far camera and its frame: in front of the near plane, clipped.
      expect(depthOf(far, [38, 80, 8])).toBeLessThan(near);
      // Beyond the frame: drawn.
      expect(depthOf(far, [50, 80, 8])).toBeGreaterThan(near);
      expect(depthOf(far, [50, 80, 8])).toBeLessThan(1);
    }
  });

  it("from behind the frame, sees out of the back of the far one, clipped the other way", () => {
    for (const coordinateSystem of [
      WebGLCoordinateSystem,
      WebGPUCoordinateSystem,
    ]) {
      const far = placed(cameraAt([0, 66, -6], [0, 66, 0]), coordinateSystem);
      const near = coordinateSystem === WebGPUCoordinateSystem ? 0 : -1;

      // The far camera stands in front of the far frame, looking into its back.
      expect(far.position.toArray().map((n) => +n.toFixed(5))).toEqual([
        46, 80, 8,
      ]);
      expect(depthOf(far, [40, 80.5, 8.3])).toBeCloseTo(near, 4);
      expect(depthOf(far, [42, 80, 8])).toBeLessThan(near);
      expect(depthOf(far, [30, 80, 8])).toBeGreaterThan(near);
      expect(depthOf(far, [30, 80, 8])).toBeLessThan(1);
    }
  });

  it("stands the opening on the side of the frame away from the eye", () => {
    const view = new PortalView(0.5, null);
    view.setPortal(portal);
    const openingSeenFrom = (eye: Coords3) => {
      view.placeCamera(cameraAt(eye, [0, 66, 0]), {
        coordinateSystem: WebGLCoordinateSystem,
      } as unknown as Renderer);
      return new Box3().setFromObject(view.opening);
    };
    const fromFront = openingSeenFrom([0, 66, 6]);
    expect(fromFront.min.z).toBeCloseTo(-0.3, 5);
    expect(fromFront.max.z).toBeCloseTo(0, 5);
    const fromBack = openingSeenFrom([0, 66, -6]);
    expect(fromBack.min.z).toBeCloseTo(0, 5);
    expect(fromBack.max.z).toBeCloseTo(0.3, 5);
  });

  it("is seen from either side of the frame with the frame in view", () => {
    const view = new PortalView(0.5, null);
    view.setPortal(portal);
    expect(view.isSeenFrom(cameraAt([0, 66, 6], [0, 66, 0]))).toBe(true);
    expect(view.isSeenFrom(cameraAt([0, 66, -6], [0, 66, 0]))).toBe(true);
    expect(view.isSeenFrom(cameraAt([0, 66, 6], [0, 66, 12]))).toBe(false);
    expect(view.isSeenFrom(cameraAt([0, 66, -6], [0, 66, -12]))).toBe(false);
    view.setPortal(null);
    expect(view.isSeenFrom(cameraAt([0, 66, 6], [0, 66, 0]))).toBe(false);
  });
});
