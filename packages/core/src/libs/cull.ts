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
  /** Carry the emitting cell's byte to each vertex as a normalized value. */
  includeValues?: boolean;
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
