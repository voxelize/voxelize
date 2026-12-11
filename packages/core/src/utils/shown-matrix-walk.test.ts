import { Group, Object3D, Scene } from "three/webgpu";
import { describe, expect, it } from "vitest";

import { updateShownMatrixWorld } from "./shown-matrix-walk";

class Shelf extends Group {
  override updateMatrixWorld(force?: boolean) {
    updateShownMatrixWorld(this, force);
  }
}

const x = (object: Object3D) => object.matrixWorld.elements[12];

describe("updateShownMatrixWorld", () => {
  it("walks what is shown exactly as three does", () => {
    const scene = new Scene();
    const shelf = new Shelf();
    shelf.position.set(10, 0, 0);
    const jar = new Object3D();
    jar.position.set(1, 0, 0);
    const lid = new Object3D();
    lid.position.set(0.5, 0, 0);
    jar.add(lid);
    shelf.add(jar);
    scene.add(shelf);

    scene.updateMatrixWorld();
    expect(x(shelf)).toBe(10);
    expect(x(jar)).toBe(11);
    expect(x(lid)).toBe(11.5);

    jar.position.set(2, 0, 0);
    scene.updateMatrixWorld();
    expect(x(lid)).toBe(12.5);
  });

  it("leaves a hidden subtree alone and catches it up when shown", () => {
    const scene = new Scene();
    const shelf = new Shelf();
    const jar = new Object3D();
    const lid = new Object3D();
    jar.add(lid);
    shelf.add(jar);
    scene.add(shelf);
    scene.updateMatrixWorld();

    jar.visible = false;
    jar.position.set(4, 0, 0);
    lid.position.set(1, 0, 0);
    scene.updateMatrixWorld();
    expect(x(jar)).toBe(0);
    expect(x(lid)).toBe(0);

    jar.visible = true;
    scene.updateMatrixWorld();
    expect(x(jar)).toBe(4);
    expect(x(lid)).toBe(5);
  });

  it("catches up a still part whose holder moved while it was hidden", () => {
    const scene = new Scene();
    scene.matrixAutoUpdate = false;
    const shelf = new Shelf();
    const jar = new Object3D();
    jar.matrixAutoUpdate = false;
    shelf.add(jar);
    scene.add(shelf);
    scene.updateMatrixWorld();

    jar.visible = false;
    shelf.position.set(3, 0, 0);
    scene.updateMatrixWorld();
    expect(x(jar)).toBe(0);

    // The holder stops being recomputed; the part must not stay behind.
    shelf.matrixAutoUpdate = false;
    jar.visible = true;
    scene.updateMatrixWorld();
    expect(x(jar)).toBe(3);
  });

  it("lets a part with a walk of its own run it", () => {
    class Settled extends Group {
      walks = 0;
      override updateMatrixWorld(force?: boolean) {
        this.walks += 1;
        super.updateMatrixWorld(force);
      }
    }
    const scene = new Scene();
    const shelf = new Shelf();
    const part = new Settled();
    const leaf = new Object3D();
    leaf.position.set(2, 0, 0);
    part.add(leaf);
    shelf.add(part);
    scene.add(shelf);

    scene.updateMatrixWorld();
    expect(part.walks).toBe(1);
    expect(x(leaf)).toBe(2);

    part.visible = false;
    scene.updateMatrixWorld();
    expect(part.walks).toBe(1);
  });
});
