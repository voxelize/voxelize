import type { GeometryProtocol } from "@voxelize/protocol";
import { Box3, BufferAttribute, BufferGeometry, Vector3 } from "three/webgpu";

import { writeBiomeTint } from "./biome-tint";
import type { TurnedWaterHere } from "./water-places";
import {
  BYTE_VECTOR_STRIDE,
  POSITION_STRIDE,
  packQuantizedPositions,
} from "./vertex-layout";
import { computeNormalsFromBuffers } from "./chunk-normals";
import { computeQuadLightTwist } from "./quad-light";

// The GPU slot widens xyz by assembling little-endian words. Keep the
// byte-by-byte merge on platforms with a different native word order.
const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

type TypedArray =
  | Float32Array
  | Uint16Array
  | Uint32Array
  | Int32Array
  | Int8Array
  | Uint8Array;

type TypedArrayConstructor<T extends TypedArray> = {
  new (length: number): T;
  readonly BYTES_PER_ELEMENT: number;
};

/** Where a merge writes: arrays of exactly the length asked for. */
export type MergeStorage = <T extends TypedArray>(
  name: string,
  kind: TypedArrayConstructor<T>,
  length: number,
) => T;

/** Fresh arrays, owned by the geometry built on them (a mesh keeps them). */
export const ownMergeStorage: MergeStorage = (_name, kind, length) =>
  new kind(length);

/** A compact bucket consumes this geometry immediately. The next merge
 * overwrites it, just like the scratch arrays backing its attributes. */
export class CompactMergeGeometry extends BufferGeometry {
  readonly packedBox = new Box3();
  readonly halfSize = new Vector3();
  // Only a synchronous arena write may borrow the protocol arrays.
  // The slot can then add both vertex offsets in one pass.
  pendingIndices?: {
    parts: readonly GeometryProtocol[];
    count: number;
    directChannels: boolean;
    /** Every part has a complete signed-byte xyz vector per vertex. */
    directNormals: boolean;
    /** Nonzero when positions and bounds will be written at the slot. */
    deferredVertices: number;
  };

  constructor(readonly indexAtSlot = false) {
    super();
  }

  takeIndex() {
    const index = this.pendingIndices ?? this.getIndex();
    this.pendingIndices = undefined;
    return index;
  }

  // A new bucket reads the layouts before allocating its vertex arrays.
  // Keep only empty descriptors here. The parts themselves can include
  // an entire worker transfer and are released by takeIndex above.
  describeChannels(
    uv: TypedArrayConstructor<Float32Array | Uint16Array>,
    light: TypedArrayConstructor<Uint32Array | Int32Array>,
    quantized: boolean,
  ) {
    const layout = this.getAttribute("uv");
    if (
      layout?.count === 0 &&
      layout.normalized === quantized &&
      layout.array.constructor === uv &&
      this.getAttribute("light").array.constructor === light
    )
      return;
    this.setAttribute("uv", new BufferAttribute(new uv(0), 2, quantized));
    this.setAttribute("light", new BufferAttribute(new light(0), 1));
    this.setAttribute("lightTwist", new BufferAttribute(new Uint8Array(0), 4));
  }
}

/**
 * Scratch arrays reused by every merge, for a geometry that is copied
 * somewhere else at once (a region arena slot) and never kept: each
 * attribute's array grows to the largest merge seen and the merge gets a
 * view of the length it asked for, so merging allocates no buffers.
 */
export class ScratchMergeStorage {
  /**
   * By name and array kind: buckets merge different kinds under one name
   * (float positions for fluids, quantized ones for the rest). Keyed by
   * name alone, each switch of kind grew the array half again over the
   * other kind's length: a few thousand alternations held gigabytes.
   */
  private arrays = new Map<string, Map<unknown, TypedArray>>();
  private geometry?: CompactMergeGeometry;
  private direct?: CompactMergeGeometry;

  get compact() {
    return (this.geometry ??= new CompactMergeGeometry());
  }

  /** Consumable once, by a GPU bucket in the same call stack. */
  get forGpuSlot() {
    return (this.direct ??= new CompactMergeGeometry(true));
  }

  readonly take: MergeStorage = (name, kind, length) => {
    let byKind = this.arrays.get(name);
    if (!byKind) {
      byKind = new Map();
      this.arrays.set(name, byKind);
    }
    let array = byKind.get(kind);
    if (!array || array.length < length) {
      const capacity = Math.max(length, Math.ceil((array?.length ?? 0) * 1.5));
      array = new kind(capacity);
      byKind.set(kind, array);
    }
    return (array as InstanceType<typeof kind>).subarray(0, length) as never;
  };
}

/** What the merged geometry carries beyond the protocol's own arrays. */
export type ChunkMergeExtras = {
  /** A chunk's biome colour corners: present, every vertex gets `biomeTint`. */
  biomeCorners?: Uint8Array;
  /** Its water look corners: a fluid vertex's `biomeTint` is read from them. */
  waterCorners?: Uint8Array;
  /** Places whose water has a look of its own, for a bucket of fluid in one
   * of them: present, every vertex gets `biomeTint`. */
  waterPlaces?: TurnedWaterHere;
  chunkSize: number;
  /** Position units per block and bias of quantized positions. */
  positionUnits: number;
  positionBias: number;
  /** Sway profile per voxel id, for buckets whose material sways. */
  swayProfileOf?: (voxel: number) => number;
  /** Whether a voxel id's quads carry a sway anchor (vertex-layout.ts). */
  isSwayAnchored?: (voxel: number) => boolean;
};

// The common quantized part has a constant fourth lane. Measure the
// section while widening its positions, with no per-part subarray and
// no later scan over the four-wide result. Anchored plants still use
// the quad-aware packer and take their bounds from the finished mesh.
// Return the first component written, or the end of this part if equal.
export function packAndMeasure(
  source: Uint16Array,
  out: Uint16Array,
  offset: number,
  lane: number,
  box: Box3,
  compare = false,
): number {
  let minX = box.min.x;
  let minY = box.min.y;
  let minZ = box.min.z;
  let maxX = box.max.x;
  let maxY = box.max.y;
  let maxZ = box.max.z;
  const stride = POSITION_STRIDE;
  let first = offset;
  for (let i = 0; i < source.length; i += 3, offset += stride) {
    const x = source[i];
    const y = source[i + 1];
    const z = source[i + 2];
    // Keep the matching prefix on the GPU. Still measure every vertex
    // for this frame's cull, even if only another material changed.
    if (
      compare &&
      out[offset] === x &&
      out[offset + 1] === y &&
      out[offset + 2] === z &&
      out[offset + 3] === lane
    ) {
      first = offset + stride;
    } else {
      compare = false;
      out[offset] = x;
      out[offset + 1] = y;
      out[offset + 2] = z;
      out[offset + 3] = lane;
    }
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  box.min.set(minX, minY, minZ);
  box.max.set(maxX, maxY, maxZ);
  return first;
}

/**
 * One section's geometries of one material bucket as a single indexed
 * geometry, the layout `makeChunkBufferGeometry` gives one of them:
 * position, uv, light, lightTwist, normal, biomeTint when the chunk has
 * colour corners (a quantized position carries its sway lane fourth: the
 * profile when the bucket sways, the anchor of a block that sways as one),
 * and an index offset
 * per part. Every array is sized once from the parts and written in place,
 * where a general merge collects plain arrays and copies them again.
 * Returns null for parts whose arrays disagree in type (one quantized, one
 * not), which no one geometry can hold.
 */
export function mergeSectionGeometries(
  parts: readonly GeometryProtocol[],
  extras: ChunkMergeExtras,
  storage: MergeStorage,
  compact?: CompactMergeGeometry,
  packSectionIds = false,
): BufferGeometry | null {
  if (parts.length === 0) return null;
  const first = parts[0];
  const positionKind = first.positions.constructor as TypedArrayConstructor<
    Float32Array | Uint16Array
  >;
  const uvKind = first.uvs.constructor as TypedArrayConstructor<
    Float32Array | Uint16Array
  >;
  const lightKind = first.lights.constructor as TypedArrayConstructor<
    Uint32Array | Int32Array
  >;
  const isQuantized = first.positions instanceof Uint16Array;
  const normalKind: TypedArrayConstructor<Float32Array | Int8Array> =
    isQuantized ? Int8Array : Float32Array;

  let vertexCount = 0;
  let indexCount = 0;
  let directChannels = compact?.indexAtSlot === true;
  const defer = packSectionIds && directChannels && isQuantized;
  let directNormals = defer && littleEndian;
  for (const part of parts) {
    if (
      part.positions.constructor !== positionKind ||
      part.uvs.constructor !== uvKind ||
      part.lights.constructor !== lightKind
    ) {
      return null;
    }
    const count = part.positions.length / 3;
    // Only complete worker outputs can move unaltered to the slot.
    // A missing twist, for example, needs the ordinary per-quad pass.
    if (
      directChannels &&
      (part.uvs.length !== count * 2 ||
        part.lights.length !== count ||
        part.lightTwist?.length !== count * 4)
    )
      directChannels = false;
    if (
      directNormals &&
      (!(part.normals instanceof Int8Array) ||
        part.normals.length !== part.positions.length ||
        !Number.isInteger(count))
    )
      directNormals = false;
    vertexCount += count;
    indexCount += part.indices.length;
  }

  // A rigid bucket knows its id only after allocating the final slot.
  // Leave its positions in the worker arrays until then, so one pass
  // widens xyz, tags each vertex and measures the section.
  const positionStride = isQuantized ? POSITION_STRIDE : 3;
  const positions = defer
    ? null
    : storage("position", positionKind, vertexCount * positionStride);
  const uvs = directChannels ? null : storage("uv", uvKind, vertexCount * 2);
  const lights = directChannels
    ? null
    : storage("light", lightKind, vertexCount);
  const twists = directChannels
    ? null
    : storage("lightTwist", Uint8Array, vertexCount * 4);
  // Quantized normals and tints are bytes, carried four-wide (vertex-layout).
  const normalStride = isQuantized ? BYTE_VECTOR_STRIDE : 3;
  const normals = directNormals
    ? null
    : storage("normal", normalKind, vertexCount * normalStride);
  const tints =
    extras.biomeCorners || extras.waterPlaces
      ? storage("biomeTint", Uint8Array, vertexCount * BYTE_VECTOR_STRIDE)
      : null;
  const indices = compact?.indexAtSlot
    ? null
    : vertexCount > 65535
      ? storage("index32", Uint32Array, indexCount)
      : storage("index16", Uint16Array, indexCount);

  let vertex = 0;
  let index = 0;
  let box = isQuantized ? compact?.packedBox.makeEmpty() : undefined;
  for (const part of parts) {
    const count = part.positions.length / 3;
    if (positions && isQuantized) {
      const profile = extras.swayProfileOf?.(part.voxel) ?? 0;
      const anchor = extras.isSwayAnchored?.(part.voxel)
        ? extras.positionUnits
        : 0;
      const start = vertex * POSITION_STRIDE;
      if (box && !anchor) {
        packAndMeasure(
          part.positions as Uint16Array,
          positions as Uint16Array,
          start,
          profile,
          box,
        );
      } else {
        // Even one anchored part invalidates the partial box.
        box = undefined;
        packQuantizedPositions(
          part.positions,
          profile,
          (positions as Uint16Array).subarray(
            start,
            start + count * POSITION_STRIDE,
          ),
          anchor,
        );
      }
    } else if (positions) {
      positions.set(part.positions, vertex * 3);
    }
    if (uvs && lights && twists) {
      uvs.set(part.uvs, vertex * 2);
      lights.set(part.lights, vertex);
      twists.set(
        part.lightTwist ?? computeQuadLightTwist(part.lights, part.indices),
        vertex * 4,
      );
    }
    if (normals) {
      const source3 =
        part.normals && part.normals.length > 0
          ? part.normals
          : computeNormalsFromBuffers(part.positions, part.indices);
      const isFlat = !(part.normals && part.normals.length > 0);
      if (isQuantized && isFlat) {
        for (let v = 0; v < count; v++) {
          for (let c = 0; c < 3; c++) {
            normals[(vertex + v) * normalStride + c] = Math.round(
              source3[v * 3 + c] * 127,
            );
          }
        }
      } else if (normalStride === 3) {
        // Three-wide in, three-wide out: one copy.
        normals.set(source3.subarray(0, count * 3), vertex * 3);
      } else {
        // Widen byte normals for a mesh or a bucket without a packed slot.
        let out = vertex * normalStride;
        for (let i = 0, end = count * 3; i < end; i += 3, out += normalStride) {
          normals[out] = source3[i];
          normals[out + 1] = source3[i + 1];
          normals[out + 2] = source3[i + 2];
        }
      }
    }
    if (tints) {
      writeBiomeTint(
        tints,
        vertex * BYTE_VECTOR_STRIDE,
        part.positions,
        part.lights,
        extras.biomeCorners,
        extras.chunkSize,
        isQuantized ? extras.positionUnits : 1,
        isQuantized ? extras.positionBias : 0,
        extras.waterCorners,
        extras.waterPlaces,
      );
    }
    if (indices) {
      const source = part.indices;
      if (vertex === 0) {
        // The first part's indices are already the merged ones.
        indices.set(source, index);
      } else {
        for (let i = 0; i < source.length; i++) {
          indices[index + i] = source[i] + vertex;
        }
      }
      index += source.length;
    }
    vertex += count;
  }

  const geometry = compact ?? new BufferGeometry();
  if (compact) {
    compact.boundingBox = box ?? null;
    compact.boundingSphere = null;
    if (!tints) compact.deleteAttribute("biomeTint");
  }
  if (positions) {
    geometry.setAttribute(
      "position",
      new BufferAttribute(positions, positionStride),
    );
  } else if (geometry.getAttribute("position")?.count !== 0) {
    // As for the direct UV channel, keep just the attribute descriptor.
    geometry.setAttribute(
      "position",
      new BufferAttribute(new Uint16Array(0), POSITION_STRIDE),
    );
  }
  if (uvs && lights && twists) {
    geometry.setAttribute("uv", new BufferAttribute(uvs, 2, isQuantized));
    geometry.setAttribute("light", new BufferAttribute(lights, 1));
    geometry.setAttribute("lightTwist", new BufferAttribute(twists, 4));
  } else {
    compact?.describeChannels(uvKind, lightKind, isQuantized);
  }
  if (normals) {
    geometry.setAttribute(
      "normal",
      new BufferAttribute(normals, normalStride, isQuantized),
    );
  } else if (
    geometry.getAttribute("normal")?.count !== 0 ||
    geometry.getAttribute("normal").itemSize !== BYTE_VECTOR_STRIDE
  ) {
    geometry.setAttribute(
      "normal",
      new BufferAttribute(new Int8Array(0), BYTE_VECTOR_STRIDE, true),
    );
  }
  if (tints) {
    geometry.setAttribute(
      "biomeTint",
      new BufferAttribute(tints, BYTE_VECTOR_STRIDE, true),
    );
  }
  if (indices) geometry.setIndex(new BufferAttribute(indices, 1));
  else if (compact)
    compact.pendingIndices = {
      parts,
      count: indexCount,
      directChannels,
      directNormals,
      deferredVertices: defer ? vertexCount : 0,
    };
  return geometry;
}
