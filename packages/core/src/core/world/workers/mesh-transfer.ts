import type { Coords3 } from "../../../types";
import type { WorldClientOptions } from "../world-options";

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
const PAGE_BYTES = 64 * 1024;

/** Reserve whole words so every channel can start at the next offset. */
function copySize(g: PackedGeometry): number {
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
    return 0;
  }

  let size = 0;
  for (const key of channels) {
    size += Math.ceil(g[key].byteLength / 4) * 4;
    if (size > MAX_COPY_BYTES) return 0;
  }
  return size;
}

function copyGeometry(g: PackedGeometry, buffer: ArrayBuffer, offset: number) {
  for (const key of channels) {
    offset = moveChannel(g, key, buffer, offset);
  }
  return offset;
}

/** The last page often holds only a few quads. Allocate only the bytes
 * in those views and their alignment padding, even on a partial page. */
function finishPage(page: PackedGeometry[], size: number) {
  const buffer = new ArrayBuffer(size);
  let offset = 0;
  for (const g of page) offset = copyGeometry(g, buffer, offset);
  page.length = 0;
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
  compact: WorldClientOptions["compactMeshTransfers"] = false,
): ArrayBuffer[] {
  const buffers: ArrayBuffer[] = [];
  // A page belongs to one reply. Position-keyed geometry can live on
  // its own (animated blocks and isolated faces), so never let such a
  // mesh retain unrelated surfaces after the terrain arena copies them.
  const page: PackedGeometry[] | null = compact === "paged" ? [] : null;
  const copy = compact === true || page !== null;
  let used = 0;
  for (const g of geometries) {
    const size = copy ? copySize(g) : 0;
    if (size) {
      if (page && !g.at?.length) {
        if (used + size > PAGE_BYTES) {
          buffers.push(finishPage(page, used));
          used = 0;
        }
        page.push(g);
        used += size;
      } else {
        const buffer = new ArrayBuffer(size);
        copyGeometry(g, buffer, 0);
        buffers.push(buffer);
      }
      continue;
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
  if (page && used) buffers.push(finishPage(page, used));
  return buffers;
}
