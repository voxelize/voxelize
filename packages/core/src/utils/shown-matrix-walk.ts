import { Object3D } from "three/webgpu";

const plainMatrixWalk = Object3D.prototype.updateMatrixWorld;
const compose = Object3D.prototype.updateMatrix;

interface DrawLeaf extends Object3D {
  isMesh?: boolean;
  isSprite?: boolean;
  isLine?: boolean;
  isPoints?: boolean;
}

// The root of a world can hold invisible audio, cameras, simulation
// anchors and custom matrix hooks. Only ordinary drawing leaves can
// safely be parked under the narrower contract.
function ordinaryDrawLeaf(child: DrawLeaf): boolean {
  return (
    child.children.length === 0 &&
    child.updateMatrixWorld === plainMatrixWalk &&
    child.updateMatrix === compose &&
    (child.isMesh === true ||
      child.isSprite === true ||
      child.isLine === true ||
      child.isPoints === true)
  );
}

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
 * Use `"drawLeaves"` on a mixed scene to skip only hidden meshes,
 * sprites, lines and points directly under this node with no children
 * and plain matrix methods. Other branches retain their usual walks.
 *
 * A descendant whose class has a walk of its own (a skinned mesh, a settled
 * group) keeps it, and that walk covers its subtree its own way.
 */
export function updateShownMatrixWorld(
  node: Object3D,
  force = false,
  scope: "subtrees" | "drawLeaves" = "subtrees",
): void {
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
    if (!child.visible && (scope === "subtrees" || ordinaryDrawLeaf(child))) {
      if (force && !child.matrixWorldNeedsUpdate) {
        child.matrixWorldNeedsUpdate = true;
      }
      continue;
    }
    if (scope === "subtrees" && child.updateMatrixWorld === plainMatrixWalk) {
      updateShownMatrixWorld(child, force);
    } else {
      child.updateMatrixWorld(force);
    }
  }
}
