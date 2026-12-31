import init, { mesh_chunk_packed } from "@voxelize/wasm-mesher";

import { type SerializedChunkPayload } from "../raw-chunk";
import {
  positionUnitsPerBlock,
  type SectionExtentOptions,
} from "../vertex-quantization";

import { loadMeshRegistry } from "./load-mesh-registry";
import { meshTransferBuffers, type PackedGeometry } from "./mesh-transfer";
import { WORKER_READY_MESSAGE_TYPE } from "./worker-ready";

type ChunkData = {
  voxels: Uint32Array | number[];
  lights: Uint32Array | number[];
  shape: [number, number, number];
  min: [number, number, number];
};

/** Where a mesh call's time went inside the mesher, in milliseconds. */
type MeshTimings = { readMs: number; meshMs: number; packMs: number };

let wasmInitialized = false;

const minArray = new Int32Array(3);
const maxArray = new Int32Array(3);
const emptyUint32Array = new Uint32Array(0);

function toUint32View(
  buffer: ArrayBufferLike,
  byteOffset?: number,
  length?: number,
): Uint32Array {
  if (!buffer || buffer.byteLength === 0) {
    return emptyUint32Array;
  }
  if (byteOffset !== undefined && length !== undefined) {
    return new Uint32Array(buffer, byteOffset, length);
  }
  return new Uint32Array(buffer);
}

onmessage = async function (e) {
  const { type } = e.data;

  if (type && type.toLowerCase() === "init") {
    if (!wasmInitialized) {
      await init();
      wasmInitialized = true;
    }

    loadMeshRegistry(e.data.registry);
    // The pool hands this worker no job until it hears this.
    // @ts-expect-error postMessage typing
    postMessage({ type: WORKER_READY_MESSAGE_TYPE }, []);
    return;
  }

  if (!wasmInitialized) {
    console.warn("[mesh-worker] mesh request before init; returning empty");
    // @ts-expect-error postMessage typing
    postMessage({ geometries: [] }, []);
    return;
  }

  const { chunksData, min, max } = e.data;
  const options = e.data.options as SectionExtentOptions;
  // A free-standing voxel box rides as one chunk as wide as itself; its
  // geometry still quantizes on the world's own section scale.
  const chunkSize: number = e.data.meshChunkSize ?? options.chunkSize;
  const positionUnits = positionUnitsPerBlock(options);

  const chunks = chunksData.map(
    (chunkData: SerializedChunkPayload | null): ChunkData | null => {
      if (!chunkData) return null;

      const { x, z, voxels, lights, options } = chunkData;
      const { size, maxHeight } = options;
      const voxelView = toUint32View(
        voxels,
        chunkData.voxelsByteOffset,
        chunkData.voxelsLength,
      );
      const lightView = toUint32View(
        lights,
        chunkData.lightsByteOffset,
        chunkData.lightsLength,
      );

      return {
        voxels: voxelView,
        lights: lightView,
        shape: [size, maxHeight, size] as [number, number, number],
        min: [x * size, 0, z * size] as [number, number, number],
      };
    },
  );

  minArray[0] = min[0];
  minArray[1] = min[1];
  minArray[2] = min[2];
  maxArray[0] = max[0];
  maxArray[1] = max[1];
  maxArray[2] = max[2];

  // The mesher reads the part of each chunk a section's mesh can touch
  // straight out of these arrays, and returns every geometry packed: normals,
  // bounding sphere, light twist and quantization are done in the same call
  // that meshed it, so nothing here walks a vertex.
  let result: {
    geometries: PackedGeometry[];
    connectivity: number;
    timings: MeshTimings;
    /** What the section means to a line of sight; only where the job asked
     * for it (`wantsSight`). */
    solids?: Uint32Array;
    footprint?: Uint32Array;
  };
  try {
    result = mesh_chunk_packed(
      chunks,
      minArray,
      maxArray,
      chunkSize,
      positionUnits,
      e.data.wantsSight === true,
    ) as typeof result;
  } catch (error) {
    // A wasm trap (panic) aborts mid-mutation: thread-local state inside the
    // module (e.g. a borrowed RefCell) stays locked, so every later call on
    // this instance fails too. wasm-bindgen's init() refuses to re-create an
    // instance, so the worker cannot heal itself. Report the poisoning so
    // the pool replaces this worker; the caller re-queues the chunk.
    console.error(
      "[mesh-worker] wasm mesher trapped; requesting replacement",
      error,
    );
    // @ts-expect-error postMessage typing
    postMessage({ geometries: null, isWorkerPoisoned: true }, []);
    return;
  }

  const arrayBuffers = meshTransferBuffers(
    result.geometries,
    e.data.compactMeshTransfers,
  );

  const payload = {
    geometries: result.geometries,
    connectivity: result.connectivity,
    timings: result.timings,
    ...(result.solids && {
      solids: result.solids,
      footprint: result.footprint,
    }),
  };
  for (const words of [result.solids, result.footprint]) {
    if (words?.length) arrayBuffers.push(words.buffer as ArrayBuffer);
  }
  // @ts-expect-error postMessage typing
  postMessage(payload, arrayBuffers);
};
