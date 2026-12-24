import { type Matrix3, type Matrix4, Vector3 } from "three/webgpu";

const INSTALLED = Symbol.for("voxelize.matrixColumnReads");

/**
 * Lets a matrix be read a column at a time without slowing every matrix down.
 *
 * V8 stores the sixteen numbers of a `Matrix4` side by side, unboxed, until a
 * function that handles boxed arrays reads them. three's
 * `Vector3.setFromMatrixColumn` sends them through `Vector3.fromArray`, which
 * every other array goes through as well, and arrays from a worker arrive
 * boxed. Once `fromArray` has met one of those, V8 converts each array it
 * reads to the same form for good. `compose`, `copy` and `multiplyMatrices`
 * then pass the form on until nearly every matrix has it: a product takes six
 * times as long, and every write allocates.
 *
 * Read here instead, a matrix meets no array but another matrix's.
 *
 * Patches `Vector3.prototype` once, so three's own callers (`extractBasis`,
 * `setFromMatrixScale`) are covered too.
 */
export function installMatrixColumnReads(): void {
  const proto = Vector3.prototype as Vector3 & { [INSTALLED]?: true };
  if (proto[INSTALLED]) return;
  proto.setFromMatrixColumn = function (
    this: Vector3,
    { elements }: Matrix4,
    index: number,
  ) {
    const at = index * 4;
    return this.set(elements[at], elements[at + 1], elements[at + 2]);
  };
  proto.setFromMatrix3Column = function (
    this: Vector3,
    { elements }: Matrix3,
    index: number,
  ) {
    const at = index * 3;
    return this.set(elements[at], elements[at + 1], elements[at + 2]);
  };
  proto[INSTALLED] = true;
}
