import { Mesh, Vector3 } from "three/webgpu";
import { describe, expect, it } from "vitest";

import { setCloudGeometry } from "./cloud-geometry";

function patch(quads = 1) {
  const positions = new Float32Array(quads * 12);
  positions.set([0, 0, 0, 2, 0, 0, 0, 0, 2, 2, 0, 2]);
  const normals = new Float32Array(quads * 12);
  const indices = new Float32Array(quads * 6);
  const v = (quads - 1) * 4;
  indices.set([v, v + 1, v + 2, v + 2, v + 1, v + 3], indices.length - 6);
  return { positions, normals, indices };
}

describe("meshed cloud geometry", () => {
  it("keeps worker arrays, releases the old cell and resets culling bounds", () => {
    const mesh = new Mesh();
    const first = patch();
    const values = new Float32Array([0.5, 0.75, 1, 0.25]);
    setCloudGeometry(mesh, { ...first, values });
    const g = mesh.geometry;
    expect(g.attributes.position.array).toBe(first.positions);
    expect(g.attributes.normal.array).toBe(first.normals);
    expect(g.attributes.cloudMass.array).toBe(values);
    g.computeBoundingSphere();
    expect(g.boundingSphere?.center).toEqual(new Vector3(1, 0, 1));
    let released = 0;
    g.addEventListener("dispose", () => {
      expect(g.attributes.position.array).toBe(first.positions);
      released++;
    });
    const next = patch();
    next.positions.fill(9);
    setCloudGeometry(mesh, next);
    expect(released).toBe(1);
    expect(g.boundingSphere).toBeNull();
    expect(g.boundingBox?.min).toEqual(new Vector3(9, 9, 9));
    expect(g.attributes.cloudMass).toBeUndefined();
  });

  it("reserves the 16-bit restart index at the width transition", () => {
    const mesh = new Mesh();
    setCloudGeometry(mesh, patch(16383));
    expect(mesh.geometry.index?.array).toBeInstanceOf(Uint16Array);
    setCloudGeometry(mesh, patch(16384));
    expect(mesh.geometry.index?.array).toBeInstanceOf(Uint32Array);
    expect(mesh.geometry.index?.getX(16384 * 6 - 1)).toBe(65535);
  });
});
