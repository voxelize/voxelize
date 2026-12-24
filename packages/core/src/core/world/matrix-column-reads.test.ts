import assert from "node:assert/strict";
import v8 from "node:v8";

import { Matrix3, Matrix4, Vector3 } from "three/webgpu";
import { describe, it } from "vitest";

import { installMatrixColumnReads } from "./matrix-column-reads";

v8.setFlagsFromString("--allow-natives-syntax");
/** Whether V8 keeps an array's numbers as separate objects. */
const isBoxed = new Function("array", "return %HasObjectElements(array)") as (
  array: unknown,
) => boolean;
v8.setFlagsFromString("--no-allow-natives-syntax");

/** A turned, scaled and moved body, read a column at a time between arrays a
 * worker sent. */
function readBetweenDecodedArrays(): Matrix4 {
  const body = new Matrix4().makeRotationY(0.7).setPosition(0.5, 30.25, 36.5);
  const decoded = structuredClone([0.5, 1.5, 2.5]);
  assert.ok(isBoxed(decoded), "structured clone hands out boxed numbers");
  const column = new Vector3();
  for (let frame = 0; frame < 5000; frame++) {
    column.fromArray(decoded);
    column.fromArray([frame / 2, 1, 2]);
    column.setFromMatrixColumn(body, frame % 3);
  }
  return body;
}

/** How many bodies it took until one ended up boxed; null when none did. V8
 * compiles beside the test, so a busy machine takes more of them. */
function bodiesUntilBoxed(most: number, forMs = Infinity): number | null {
  const end = performance.now() + forMs;
  for (let n = 1; n <= most && performance.now() < end; n++) {
    if (isBoxed(readBetweenDecodedArrays().elements)) return n;
  }
  return null;
}

describe("installMatrixColumnReads", () => {
  it("keeps a matrix unboxed however many decoded arrays three has read", () => {
    const took = bodiesUntilBoxed(Infinity, 4000);
    assert.ok(
      took,
      "three's own column read no longer boxes a matrix: drop the patch",
    );
    installMatrixColumnReads();
    installMatrixColumnReads(); // idempotent
    assert.equal(bodiesUntilBoxed(took * 2 + 50), null);
  });

  it("reads the same columns three does", () => {
    installMatrixColumnReads();
    const matrix = new Matrix4().set(
      ...([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16] as const),
    );
    const read = (index: number) =>
      new Vector3().setFromMatrixColumn(matrix, index).toArray();
    assert.deepEqual(
      [0, 1, 2, 3].map(read),
      [0, 1, 2, 3].map((i) =>
        new Vector3().fromArray(matrix.elements, i * 4).toArray(),
      ),
    );
    const turn = new Matrix3().set(1, 2, 3, 4, 5, 6, 7, 8, 9);
    assert.deepEqual(
      [0, 1, 2].map((i) =>
        new Vector3().setFromMatrix3Column(turn, i).toArray(),
      ),
      [
        [1, 4, 7],
        [2, 5, 8],
        [3, 6, 9],
      ],
    );
    const target = new Vector3();
    assert.equal(target.setFromMatrixColumn(matrix, 0), target);
  });
});
