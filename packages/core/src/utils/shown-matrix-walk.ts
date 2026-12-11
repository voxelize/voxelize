import { Object3D } from "three/webgpu";

const plainMatrixWalk = Object3D.prototype.updateMatrixWorld;

/**
 * three's world-matrix walk of `node` and what is below it, passing over
 * whatever is hidden. three walks hidden objects like any other, so a
 * container that parks things by hiding them (meshes waiting for their
 * first instance, the furniture of a chunk that has unloaded) pays for all
 * of them every frame, for as long as the page lives.
 *
 * A hidden object's `matrixWorld` is left as it was. It is brought up to
 * date by the first walk after it is shown, which in a frame loop is the
 * walk of that same frame: an object skipped while its parent's matrix was
 * recomputed is flagged, and recomputes with everything below it.
 *
 * Give it to a container as its own walk:
 *
 * ```ts
 * class Furniture extends Group {
 *   override updateMatrixWorld(force?: boolean) {
 *     updateShownMatrixWorld(this, force);
 *   }
 * }
 * ```
 *
 * A descendant whose class has a walk of its own (a skinned mesh, a settled
 * group) keeps it, and that walk covers its subtree its own way.
 */
export function updateShownMatrixWorld(node: Object3D, force = false): void {
  if (node.matrixAutoUpdate) node.updateMatrix();
  if (node.matrixWorldNeedsUpdate || force) {
    if (node.matrixWorldAutoUpdate === true) {
      if (node.parent === null) node.matrixWorld.copy(node.matrix);
      else {
        node.matrixWorld.multiplyMatrices(node.parent.matrixWorld, node.matrix);
      }
    }
    node.matrixWorldNeedsUpdate = false;
    force = true;
  }
  const children = node.children;
  for (let i = 0, l = children.length; i < l; i++) {
    const child = children[i];
    if (!child.visible) {
      if (force && !child.matrixWorldNeedsUpdate) {
        child.matrixWorldNeedsUpdate = true;
      }
      continue;
    }
    if (child.updateMatrixWorld === plainMatrixWalk) {
      updateShownMatrixWorld(child, force);
    } else {
      child.updateMatrixWorld(force);
    }
  }
}
