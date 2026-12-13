import { NdArray } from "ndarray";

import { Coords3 } from "../types";

import { WorkerPool } from "./worker-pool";
import CullWorker from "./workers/cull-worker.ts?worker&inline";

export type MeshResultType = {
  positions: Float32Array;
  normals: Float32Array;
  indices: Float32Array;
  values?: Float32Array;
};

export type CullOptionsType = {
  min: Coords3;
  max: Coords3;
  realMin: Coords3;
  realMax: Coords3;
  dimensions: Coords3;
  /**
   * Omit vertex weights by default. Use `true` to copy the emitting cell's
   * normalized byte to each vertex. With `"corners"`, all faces meeting
   * at a vertex share the sum of its eight incident bytes divided by
   * `4 * 255`, capped at one. A full, flat boundary has weight one.
   * Samples outside [realMin, realMax) count as zero. Include a one-cell
   * margin in those bounds for seamless weights across adjacent meshes.
   *
   * @example
   * const { values } = await cull(array, { ...bounds, includeValues: "corners" });
   */
  includeValues?: boolean | "corners";
};

let cullPool: WorkerPool | null = null;

function getCullPool() {
  if (!cullPool) {
    cullPool = new WorkerPool(CullWorker, {
      maxWorker: 2,
      name: "cull-worker",
    });
  }

  return cullPool;
}

export async function cull(
  array: NdArray,
  options: CullOptionsType,
): Promise<MeshResultType> {
  const { stride, data } = array;
  const { dimensions, min, max, realMin, realMax } = options;

  return new Promise<MeshResultType>((resolve) => {
    getCullPool().addJob({
      message: {
        data,
        configs: {
          min,
          max,
          dimensions,
          stride,
          realMin,
          realMax,
          includeValues: options.includeValues,
        },
      },
      resolve,
      buffers: [(<Uint8Array>data).buffer.slice(0)],
    });
  });
}
