import { AABB } from "@voxelize/aabb";
import { raycast } from "@voxelize/raycast";
import { Group, PerspectiveCamera, Vector3 } from "three/webgpu";
import { describe, expect, it } from "vitest";

import type { RigidControls } from "../core/controls";
import type { World } from "../core/world";

import { Perspective } from "./perspective";

function fixture() {
  const object = new Group();
  const camera = new PerspectiveCamera();
  object.add(camera);
  object.position.set(0.5, 0.5, 0.5);
  let obstacle: AABB | undefined;
  let count = 0;
  const raycastVoxels: World["raycastVoxels"] = (pos, dir, length, flags) => {
    count++;
    expect(flags).toEqual({ ignoreFluids: false, ignoreSeeThrough: true });
    return raycast(
      (x, y, z) =>
        obstacle &&
        x === obstacle.minX &&
        y === obstacle.minY &&
        z === obstacle.minZ
          ? [obstacle]
          : [],
      pos,
      dir,
      length,
    );
  };
  const view = new Perspective(
    { object, camera } as RigidControls,
    { raycastVoxels } as World,
    { blockMargin: 0.25, ignoreFluids: false, zoomOutDelay: 10 },
  );
  return {
    object,
    camera,
    view,
    count: () => count,
    block: (box?: AABB) => {
      obstacle = box;
    },
  };
}

describe("Perspective.clampToSightline", () => {
  for (const facing of ["second", "third"] as const) {
    it(`tests the new eye after a late lateral step in ${facing} person`, () => {
      const { object, camera, view, block } = fixture();
      const sign = facing === "third" ? 1 : -1;
      const z = sign * 3;
      block(new AABB(2, 0, z, 3, 1, z + 1));
      view.state = facing;
      view.update();
      object.position.x = 2.5;
      expect(camera.position.z).toBe(5 * sign);
      expect(view.clampToSightline()).toBe(true);
      expect(camera.position.z).toBeCloseTo(2.25 * sign);
      // The inverse matrix used for culling must already reflect the move.
      const lens = new Vector3(2.5, 0.5, 0.5 + 2.25 * sign);
      expect(lens.applyMatrix4(camera.matrixWorldInverse).length()).toBeCloseTo(
        0,
      );
      expect(view.clampToSightline()).toBe(false);
      block();
      view.update();
      expect(camera.position.z).toBeCloseTo(2.25 * sign);
    });
  }

  it("includes a lift and preserves the angle on a rotated parent", () => {
    const { object, camera, view, block } = fixture();
    object.rotation.y = Math.PI / 2;
    view.state = "third";
    camera.position.set(0, 3, 4);
    block(new AABB(3, 2, 0, 4, 3, 1));
    expect(view.clampToSightline()).toBe(true);
    expect(camera.position.length()).toBeCloseTo(2.5 / 0.8 - 0.25);
    expect(camera.position.y / camera.position.z).toBeCloseTo(0.75);
  });

  it("skips first person and a collapsed lens, and leaves a clear view alone", () => {
    const { camera, view, count } = fixture();
    expect(view.clampToSightline()).toBe(false);
    expect(count()).toBe(0);
    view.state = "third";
    const before = count();
    expect(view.clampToSightline()).toBe(false);
    expect(camera.position.z).toBe(5);
    camera.position.setScalar(0);
    expect(view.clampToSightline()).toBe(false);
    expect(count()).toBe(before + 1);
  });
});
