import {
  BufferAttribute,
  Mesh,
  Uint16BufferAttribute,
  Uint32BufferAttribute,
} from "three/webgpu";

import type { MeshResultType } from "../../libs/cull";

/** Adopt the worker's transferred arrays. Each face has four unshared
 * vertices so the largest index is always the last vertex. Keep 65535
 * free for primitive restart, as in BufferGeometry.setIndex(number[]). */
export function setCloudGeometry(
  mesh: Mesh,
  { positions, normals, indices, values }: MeshResultType,
) {
  const geometry = mesh.geometry;
  // The renderer releases the attributes still on the geometry at
  // disposal. Drop those buffers before replacing them on a grid shift.
  if (geometry.index) {
    geometry.dispose();
    geometry.boundingSphere = null;
  }
  geometry.setAttribute("position", new BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new BufferAttribute(normals, 3));
  if (values) {
    geometry.setAttribute("cloudMass", new BufferAttribute(values, 1));
  } else {
    geometry.deleteAttribute("cloudMass");
  }
  const Index =
    positions.length / 3 > 65535
      ? Uint32BufferAttribute
      : Uint16BufferAttribute;
  geometry.setIndex(new Index(indices, 1));
  geometry.computeBoundingBox();
}
