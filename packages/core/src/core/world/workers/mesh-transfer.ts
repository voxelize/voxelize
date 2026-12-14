import type { Coords3 } from "../../../types";

/** The channels returned by mesh_chunk_packed each own their buffer. */
export type PackedGeometry = {
  voxel: number;
  at?: Coords3;
  faceName?: string;
  positions: Uint16Array | Float32Array;
  uvs: Uint16Array | Float32Array;
  normals: Int8Array | Float32Array;
  indices: Uint16Array | Uint32Array;
  lights: Int32Array;
  lightTwist: Uint8Array;
  bsCenter: [number, number, number];
  bsRadius: number;
};

const channels = [
  "indices",
  "lights",
  "lightTwist",
  "positions",
  "uvs",
  "normals",
] as const;

type Channel = (typeof channels)[number];
const MAX_COPY_BYTES = 32 * 1024;

/** Only combine one geometry at a time. A long-lived material should
 * never pin the buffers of every other surface in its section. */
function compactGeometry(g: PackedGeometry): ArrayBuffer | undefined {
  const quantized = g.positions.constructor === Uint16Array;
  if (
    (!quantized && g.positions.constructor !== Float32Array) ||
    g.uvs.constructor !== (quantized ? Uint16Array : Float32Array) ||
    g.normals.constructor !== (quantized ? Int8Array : Float32Array) ||
    (g.indices.constructor !== Uint16Array &&
      g.indices.constructor !== Uint32Array) ||
    g.lights.constructor !== Int32Array ||
    g.lightTwist.constructor !== Uint8Array
  ) {
    return;
  }

  let size = 0;
  for (const key of channels) {
    size += Math.ceil(g[key].byteLength / 4) * 4;
    if (size > MAX_COPY_BYTES) return;
  }
  if (!size) return;

  const buffer = new ArrayBuffer(size);
  let offset = 0;
  for (const key of channels) {
    offset = moveChannel(g, key, buffer, offset);
  }
  return buffer;
}

function moveChannel<K extends Channel>(
  geometry: PackedGeometry,
  key: K,
  buffer: ArrayBuffer,
  offset: number,
) {
  const src = geometry[key];
  const Type = src.constructor as new (
    buffer: ArrayBuffer,
    byteOffset: number,
    length: number,
  ) => PackedGeometry[K];
  // Same-type set copies the source view's exact bytes, even for NaNs.
  const dest = new Type(buffer, offset, src.length);
  dest.set(src);
  geometry[key] = dest;
  return offset + Math.ceil(src.byteLength / 4) * 4;
}

/** Prepare the worker reply in place. Structured clone restores all
 * typed views on receipt, with no unpacking step in the render loop. */
export function meshTransferBuffers(
  geometries: PackedGeometry[],
  compact = false,
): ArrayBuffer[] {
  const buffers: ArrayBuffer[] = [];
  for (const g of geometries) {
    if (compact) {
      const buffer = compactGeometry(g);
      if (buffer) {
        buffers.push(buffer);
        continue;
      }
    }
    buffers.push(
      g.indices.buffer as ArrayBuffer,
      g.lights.buffer as ArrayBuffer,
      g.lightTwist.buffer as ArrayBuffer,
      g.positions.buffer as ArrayBuffer,
      g.uvs.buffer as ArrayBuffer,
      g.normals.buffer as ArrayBuffer,
    );
  }
  return buffers;
}
