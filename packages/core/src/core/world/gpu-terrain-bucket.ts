/**
 * One chunk material bucket drawn from the GPU: every section of the
 * bucket in one vertex buffer, culled and packed by a compute pass for each
 * camera that draws it, and drawn with one indirect call.
 *
 * Region-arena pages (`chunk-region-arenas.ts`) cull their sections on the
 * CPU for every pass and draw each visible one with its own call; with a
 * hundred pages a frame across the main view and the sun's cascades that
 * per-draw work was most of a WebGPU frame's render CPU. Here the CPU only
 * writes a section's own vertices when it lands and dispatches one cull per
 * pass; the GPU tests each section's bounds against the pass's frustum and
 * copies the visible sections' indices into the pass's index buffer, whose
 * length the indirect draw reads.
 *
 * WebGPU without `multi-draw-indirect` draws one index range per call, so
 * the visible sections are packed into one range rather than drawn by
 * per-section indirect calls (one JS call each, the cost this removes).
 * Passes reuse one packed buffer: each cull is submitted before the draw it
 * feeds and after the draw before it.
 *
 * The pack is incremental for a view that keeps its camera: a section that
 * turns visible, or is remeshed while visible, is appended to the list; one
 * that turns hidden or is freed has its copy overwritten with degenerate
 * triangles (a hole). Only another camera's list, a grow, a list too full
 * of holes or too long repacks everything. Walking used to repack every
 * visible index whenever one section streamed in or crossed the frustum:
 * most of the frame's GPU time while moving.
 *
 * The vertex stage finds a vertex's section by its `sectionId` attribute
 * or a quantized position's fourth lane. It reads the origin and reveal
 * from `records` (`GpuTerrainSections`, used by the chunk material).
 */

import {
  abs,
  atomicAdd,
  atomicLoad,
  atomicStore,
  dot,
  float,
  Fn,
  If,
  instanceIndex,
  localId,
  Loop,
  select,
  storage,
  uint,
  uniform,
  uniformArray,
  uvec4,
  vec3,
  workgroupArray,
  workgroupBarrier,
  workgroupId,
} from "three/tsl";
import {
  Box3,
  BufferAttribute,
  BufferGeometry,
  type Camera,
  type ComputeNode,
  type Object3D,
  Frustum,
  IndirectStorageBufferAttribute,
  Matrix4,
  Mesh,
  type Material,
  type Renderer,
  Sphere,
  StorageBufferAttribute,
  Vector3,
  Vector4,
} from "three/webgpu";

import { CompactMergeGeometry, packAndMeasure } from "./chunk-geometry-merge";
import { setSectionBounds } from "./chunk-region-arenas";
import { FreeRanges } from "./free-ranges";
import {
  ADDRESS_MASK,
  QUAD_BIT,
  quadSource,
  THROUGH_03,
  THROUGH_12,
} from "./gpu-terrain-quads";
import { markTerrainRecords } from "./shading/draw-refresh";
import type { Vec4Node } from "./shading/types";
import { isShadowView } from "./shadow-casters";
import { POSITION_STRIDE } from "./vertex-layout";
import { POSITION_BLOCK_BIAS } from "./vertex-quantization";

/** three's `AttributeType.VERTEX`, `.INDEX` and `.STORAGE` (not exported). */
const VERTEX_ATTRIBUTE = 1;
const INDEX_ATTRIBUTE = 2;
const STORAGE_ATTRIBUTE = 3;

/** A WebGPU buffer, as far as a bucket handles one. */
type GpuBuffer = {
  readonly size: number;
  readonly usage: number;
  readonly label: string;
  destroy(): void;
  getMappedRange(): ArrayBuffer;
  unmap(): void;
};

/**
 * What a bucket asks of a WebGPU renderer's backend to make and fill its
 * buffers on the GPU itself: the device, and the backend's record of each
 * attribute (the buffer three draws it from, and the padding three applies
 * to its updates).
 */
type GpuBackend = {
  device: {
    createBuffer(descriptor: {
      label: string;
      size: number;
      usage: number;
      mappedAtCreation?: boolean;
    }): GpuBuffer;
    createCommandEncoder(): {
      copyBufferToBuffer(
        source: GpuBuffer,
        sourceOffset: number,
        target: GpuBuffer,
        targetOffset: number,
        size: number,
      ): void;
      finish(): unknown;
    };
    queue: { submit(commands: unknown[]): void };
  };
  get(attribute: BufferAttribute): {
    buffer?: GpuBuffer;
    _itemSize?: number;
    _paddedItemSize?: number;
  };
};

/** three's own record of which attributes have a GPU buffer, and how new. */
type RendererAttributes = {
  update(attribute: BufferAttribute, type: number): void;
  get?(attribute: BufferAttribute): { version?: number };
};

const attributesOf = (renderer: Renderer) =>
  (renderer as unknown as { _attributes: RendererAttributes })._attributes;

/**
 * The WebGPU backend of `renderer`, or null where there is none to make a
 * buffer on directly (no renderer yet, another backend, a test's stand-in):
 * three then makes each buffer from its array, as it does by default.
 */
function gpuBackendOf(renderer: Renderer | null): GpuBackend | null {
  const backend = (
    renderer as unknown as {
      backend?: Partial<GpuBackend> & { isWebGPUBackend?: boolean };
    } | null
  )?.backend;
  if (
    !backend?.isWebGPUBackend ||
    !backend.device ||
    typeof backend.get !== "function"
  ) {
    return null;
  }
  return backend as GpuBackend;
}

/** `GPUBufferUsage`, by the bits the WebGPU specification gives them. */
const BUFFER_USAGE = {
  COPY_SRC: 0x4,
  COPY_DST: 0x8,
  INDEX: 0x10,
  VERTEX: 0x20,
  STORAGE: 0x80,
} as const;

/** The usage three's backend makes a buffer of `type` with. */
function bufferUsageOf(type: number, attribute: BufferAttribute): number {
  const copies = BUFFER_USAGE.COPY_SRC | BUFFER_USAGE.COPY_DST;
  if (type === INDEX_ATTRIBUTE) {
    const isStorage = (attribute as { isStorageBufferAttribute?: boolean })
      .isStorageBufferAttribute;
    return BUFFER_USAGE.INDEX | copies | (isStorage ? BUFFER_USAGE.STORAGE : 0);
  }
  if (type === STORAGE_ATTRIBUTE) {
    return BUFFER_USAGE.STORAGE | BUFFER_USAGE.VERTEX | copies;
  }
  return BUFFER_USAGE.VERTEX | copies;
}

/** A buffer's size is a multiple of four bytes. */
const alignedBytes = (bytes: number) => Math.ceil(bytes / 4) * 4;

// A page holds the usual frame of terrain edits with room for an
// oversized section. Leave excess edits on three's normal upload path.
const UPLOAD_PAGE_BYTES = 1024 * 1024;

/**
 * On WebGPU each write to a busy vertex channel can block the render
 * thread for several milliseconds. Pack the edited spans of all buckets
 * into one mapped page, then scatter them before the first cull. A
 * single large queue.writeBuffer to the page can still stall for the
 * whole batch. Mapping at creation never waits for an earlier draw.
 */
class TerrainUploads {
  private readonly pending: BufferAttribute[] = [];
  private readonly targets: GpuBuffer[] = [];

  add(attribute: BufferAttribute) {
    if (attribute.updateRanges.length) this.pending.push(attribute);
  }

  flush(renderer: Renderer) {
    const pending = this.pending;
    if (!pending.length) return;
    const gpu = gpuBackendOf(renderer);
    const attributes = attributesOf(renderer);
    if (!gpu || !attributes?.get) {
      pending.length = 0;
      return;
    }
    const { device } = gpu;
    let used = 0;
    let kept = 0;
    for (const attribute of pending) {
      // Creation, byte widening and any padded layout belong to three.
      const { buffer, _paddedItemSize } = gpu.get(attribute);
      const { array, updateRanges } = attribute;
      if (
        !buffer ||
        _paddedItemSize !== undefined ||
        buffer.size !== array.byteLength ||
        !(buffer.usage & BUFFER_USAGE.COPY_DST)
      )
        continue;
      const state = attributes.get(attribute);
      if (state.version === undefined || state.version >= attribute.version)
        continue;
      const stride = array.BYTES_PER_ELEMENT;
      let total = 0;
      for (const { start, count } of updateRanges) {
        if (((start * stride) | (count * stride)) & 3) {
          total = 0;
          break;
        }
        total += count * stride;
      }
      // Avoid the extra submission for tiny edits. Never take half an
      // attribute: a fallback must still see its entire list of ranges.
      if (total < 1024 || used + total > UPLOAD_PAGE_BYTES) continue;
      used += total;
      this.targets[kept] = buffer;
      pending[kept++] = attribute;
    }
    if (used) {
      const page = device.createBuffer({
        label: "terrain uploads",
        size: used,
        usage: BUFFER_USAGE.COPY_SRC,
        mappedAtCreation: true,
      });
      const bytes = new Uint8Array(page.getMappedRange());
      const encoder = device.createCommandEncoder();
      let cursor = 0;
      for (let i = 0; i < kept; i++) {
        const attribute = pending[i];
        const buffer = this.targets[i];
        const { array, updateRanges } = attribute;
        const stride = array.BYTES_PER_ELEMENT;
        for (const { start, count } of updateRanges) {
          const offset = start * stride;
          const length = count * stride;
          bytes.set(
            new Uint8Array(array.buffer, array.byteOffset + offset, length),
            cursor,
          );
          encoder.copyBufferToBuffer(page, cursor, buffer, offset, length);
          cursor += length;
        }
      }
      page.unmap();
      device.queue.submit([encoder.finish()]);
      // A destroyed buffer still serves commands already submitted.
      page.destroy();
      this.targets.length = 0;
      // Only submitted versions are current. A later in-frame edit
      // increments the version again and can upload normally.
      for (let i = 0; i < kept; i++) {
        const attribute = pending[i];
        attributes.get(attribute).version = attribute.version;
        attribute.clearUpdateRanges();
      }
    }
    pending.length = 0;
  }
}

/**
 * The array of an attribute whose data is on the GPU alone (see
 * {@link reserveOnGpu}): empty, and a `Uint32Array` still, which is how the
 * backend tells a list's index format.
 */
const ON_GPU_ALONE = new Uint32Array(0);

/** The attributes a merged section carries, as `mergeSectionGeometries` lays them. */
const SECTION_ATTRIBUTES = [
  "position",
  "uv",
  "light",
  "lightTwist",
  "normal",
  "biomeTint",
] as const;

/** Spare room for growth is reserved in steps of this many vertices. */
const SLOT_STEP = 256;
/** Room a new slot leaves for a remesh to grow into. */
const SLOT_SLACK = 1.1;
/**
 * A section remeshed to fit a slot at most this share of its own gives the
 * rest of its slot back; above it the slot is kept whole, so a section
 * whose size wavers does not hand room back and forth.
 */
const TRIM_BELOW = 0.75;
/** Indices a slot reserves per vertex it reserves (quads: 6 per 4). */
const INDEX_PER_VERTEX = 1.5;
/** Threads per workgroup of the cull. */
const WORKGROUP = 64;
/**
 * How full a bucket gets before its next size is made and compiled ahead
 * (see `GpuTerrainBucket.prepareGrowth`).
 */
const GROW_AHEAD = 0.75;
/**
 * The vertex room a bucket of `vertices` grows to. A grow uploads the whole
 * bucket again, so a bucket that keeps growing as the player travels (an
 * ocean's water) must reach its size in few steps: by halves, water on the
 * island world grew twelve times in a ten-second walk. Past a million
 * vertices, doubling would allocate hundreds of megabytes at a step, so a
 * large bucket grows by half.
 */
const nextVertexCapacity = (vertices: number) =>
  vertices < 1 << 20 ? vertices * 2 : Math.ceil(vertices * 1.5);
/** The render radius a bucket's full starting room is sized for. */
const FULL_START_RADIUS = 8;
/**
 * The vertex room a bucket starts with at `renderRadius`, given the room it
 * takes at a radius of {@link FULL_START_RADIUS} or more: the same share of
 * it as the share of chunks the radius loads. Every page used to start with
 * the full room whatever it would load, which at a radius of 4 was most of a
 * gigabyte of vertex buffers, held twice (the arrays and their GPU copies),
 * for a quarter of the terrain: a phone's tab was killed for it during the
 * load. A page that raises its radius later grows its buckets as any full
 * bucket does.
 */
export function startVertexCapacity(
  fullCapacity: number,
  renderRadius: number,
): number {
  const side = (radius: number) => 2 * radius + 1;
  const radius = Math.max(1, Math.min(renderRadius, FULL_START_RADIUS));
  const share = (side(radius) / side(FULL_START_RADIUS)) ** 2;
  const scaled = Math.max(1 << 17, Math.ceil(fullCapacity * share));
  return Math.min(fullCapacity, scaled);
}
/**
 * A list holding more holes than this share of its length, or longer than
 * this share of its room, is repacked whole (see `buildCull`).
 */
const MAX_HOLE_SHARE = 0.5;
const MAX_FILL_SHARE = 0.6;
/**
 * A view's `slots` entry for a section with no copy in its list. A copy is
 * held under the list's epoch (from 1), which a whole repack advances: every
 * copy made before it stops being held at once.
 */
const NOT_HELD = 0;
/** A view's `state` words. */
const STATE = {
  /** 0 no pack, 1 incremental, 2 whole. */
  mode: 0,
  /** Indices the list holds as holes. */
  holes: 1,
  /** An append ran past the room. */
  overflow: 2,
  /** The list's epoch (see {@link NOT_HELD}). */
  epoch: 3,
  /** Sections the cull listed whose copy must change. */
  work: 4,
  /** Sections the cull found shown. */
  shown: 5,
  /** Indices a padded view would append if packed incrementally. */
  append: 6,
} as const;
const STATE_WORDS = 8;
/**
 * A section's `flags`: (index start, index count, bits, stamp). The bits:
 * shown (the game's visibility: plants past their radius, held chunks) and
 * live (holds a section). The stamp is bumped whenever its indices are
 * rewritten: a view's copy made under an older stamp is stale. One word
 * each, so a cull binds no more storage buffers than every device allows.
 */
const SHOWN_BIT = 1;
const LIVE_BIT = 2;
const DRAWN_BITS = SHOWN_BIT | LIVE_BIT;

/** Bridge up to 32 bytes between edits of CPU-owned section metadata. */
const METADATA_GAP_WORDS = 8;

/**
 * WebGPU submits each update range separately. Fold a batch in place,
 * keeping the final array contents for overlapping edits. Attribute ranges
 * count components, not bytes. A zero gap preserves their exact union.
 */
function mergeRanges(attribute: BufferAttribute, gap = 0) {
  const ranges = attribute.updateRanges;
  if (ranges.length < 2) return;
  ranges.sort((a, b) => a.start - b.start);
  let last = ranges[0];
  let kept = 1;
  for (let i = 1; i < ranges.length; i++) {
    const next = ranges[i];
    if (next.start <= last.start + last.count + gap) {
      last.count = Math.max(last.count, next.start + next.count - last.start);
    } else {
      ranges[kept++] = next;
      last = next;
    }
  }
  ranges.length = kept;
}

const slotSize = (vertices: number) =>
  Math.ceil((vertices * SLOT_SLACK) / SLOT_STEP) * SLOT_STEP;

type Slot = {
  id: number;
  vertexStart: number;
  vertexCount: number;
  /** Vertices reserved, aligned to a whole quad. */
  capacity: number;
  indexStart: number;
  indexCount: number;
  /** Layout in which the section last wrote every index into the CPU array. */
  indexLayout: number;
  /** Leading vertices already marked with this id, even after a shrink. */
  tagged: number;
};

/** Write worker xyz bytes straight to the padded GPU channel. Signed
 * bytes may come from unaligned views. Only the destination is four-wide.
 * Each part contributes at most one span, including any changed padding. */
function putNormals(
  out: Uint32Array,
  at: number,
  xyz: Int8Array,
  patch?: UploadPatch,
) {
  let first = Infinity;
  let end = 0;
  const n = xyz.length;
  let i = 0;
  // Amortize the word view on parts of at least 16 quads. Every
  // three source words hold four normals, split across two boundaries:
  // [xyzX] [YZab] [cABC] -> [xyz0] [XYZ0] [abc0] [ABC0].
  if (n >= 16 * 12 && (xyz.byteOffset & 3) === 0) {
    const words = new Uint32Array(
      xyz.buffer,
      xyz.byteOffset,
      Math.floor(n / 4),
    );
    for (let j = 0; i + 12 <= n; i += 12, j += 3, at += 4) {
      const a = words[j],
        b = words[j + 1],
        c = words[j + 2];
      const x = a & 0xffffff;
      const y = (a >>> 24) | ((b & 65535) << 8);
      const z = (b >>> 16) | ((c & 255) << 16);
      const w = c >>> 8;
      if (patch) {
        const dx = out[at] ^ x;
        const dy = out[at + 1] ^ y;
        const dz = out[at + 2] ^ z;
        const dw = out[at + 3] ^ w;
        if ((dx | dy | dz | dw) === 0) continue;
        if (first === Infinity) first = at + (dx ? 0 : dy ? 1 : dz ? 2 : 3);
        end = at + (dw ? 4 : dz ? 3 : dy ? 2 : 1);
      }
      out[at] = x;
      out[at + 1] = y;
      out[at + 2] = z;
      out[at + 3] = w;
    }
  }
  // Also handles short, unaligned and non-quad inputs.
  for (; i < n; i += 3, at++) {
    const word =
      (xyz[i] & 255) | ((xyz[i + 1] & 255) << 8) | ((xyz[i + 2] & 255) << 16);
    if (patch) {
      if (out[at] === word) continue;
      if (first === Infinity) first = at;
      end = at + 1;
    }
    out[at] = word;
  }
  if (patch && end > first) patch.include(first * 4, end * 4);
  return at;
}

/** Collect the changed span of one channel across all its material parts.
 * Compare whole words so a signed zero or NaN payload survives exactly,
 * and the range handed to WebGPU always starts and ends on a word. */
class UploadPatch {
  first = Infinity;
  end = 0;

  reset() {
    this.first = Infinity;
    this.end = 0;
  }

  include(first: number, end: number) {
    this.first = Math.min(this.first, first);
    this.end = Math.max(this.end, end);
  }

  put(
    target: BufferAttribute["array"],
    start: number,
    source: ArrayLike<number>,
  ) {
    const bytes = target.BYTES_PER_ELEMENT;
    const offset = target.byteOffset + start * bytes;
    let first = start;
    let end = start + source.length;
    if (
      ArrayBuffer.isView(source) &&
      source.constructor === target.constructor &&
      ((offset | source.byteOffset | source.byteLength) & 3) === 0
    ) {
      const n = source.byteLength / 4;
      const src = new Uint32Array(source.buffer, source.byteOffset, n);
      const dst = new Uint32Array(target.buffer, offset, n);
      let lo = 0;
      // The common case is an entirely unchanged channel. Compare one
      // quad of words per branch, then locate the exact first change.
      while (
        lo + 4 <= n &&
        ((dst[lo] ^ src[lo]) |
          (dst[lo + 1] ^ src[lo + 1]) |
          (dst[lo + 2] ^ src[lo + 2]) |
          (dst[lo + 3] ^ src[lo + 3])) ===
          0
      )
        lo += 4;
      while (lo < n && dst[lo] === src[lo]) lo++;
      if (lo === n) return;
      let hi = n;
      while (hi > lo + 1 && dst[hi - 1] === src[hi - 1]) hi--;
      first += (lo * 4) / bytes;
      end = start + (hi * 4) / bytes;
    }
    target.set(source, start);
    this.include(first, end);
  }
}

// An in-place remesh can change every light without changing the list
// the GPU packed. For a partial upload, compare each rebased part at both
// ends and collect one span for the section. Without a patch, a first
// mismatch still switches all remaining parts to a straight copy.
function writeIndices(
  source: ArrayLike<number>,
  count: number,
  indices: Uint32Array,
  start: number,
  base: number,
  changed: boolean,
  patch?: UploadPatch,
) {
  let i = 0;
  let end = count;
  if (!changed || patch) {
    while (i < count && indices[start + i] === source[i] + base) i++;
    if (i === count) return changed;
    if (patch) {
      while (end > i + 1 && indices[start + end - 1] === source[end - 1] + base)
        end--;
      patch.include(start + i, start + end);
    }
  }
  for (; i < end; i++) indices[start + i] = source[i] + base;
  return true;
}

/** What the chunk material reads a GPU-drawn section by. */
export type GpuTerrainSections = {
  /** Per section: (origin x, y, z, reveal), then centre and culling extent. */
  readonly records: { element(index: unknown): Vec4Node };
};

/**
 * A compute kernel sized by its own `dispatchSize`: a thread count, or an
 * indirect buffer (three takes either; its types know the first).
 */
type CullKernel = Omit<ComputeNode, "dispatchSize"> & {
  dispatchSize: number | IndirectStorageBufferAttribute | null;
};

const flagUniform = () => uniform(0, "uint");

/** One view's cull: its packed list and what the cull keeps for it. */
type CullKernels = {
  cull: CullKernel;
  decide: CullKernel;
  pack: CullKernel;
  finish?: CullKernel;
};

type CullView = {
  /** The visible sections' indices, packed; drawn as the index. */
  packed: StorageBufferAttribute;
  /** The indirect draw: the packed length, one instance. */
  readonly args: IndirectStorageBufferAttribute;
  /** Whether each section shows in the view (the cull's answer). */
  readonly visibility: StorageBufferAttribute;
  /**
   * Per section, its copy in the packed list: (start, index count, the
   * section's stamp when copied, 1 when held).
   */
  readonly slots: StorageBufferAttribute;
  /**
   * The sections whose copy must change, then (from the section capacity)
   * the sections shown: both listed by the cull.
   */
  readonly lists: StorageBufferAttribute;
  /** The pack's words ({@link STATE}; atomic). */
  readonly state: StorageBufferAttribute;
  /** The pack's workgroups: one a listed section, or none. */
  readonly packDispatch: IndirectStorageBufferAttribute;
  /** The GPU reads one projection per padding in a batched dispatch.
   * The CPU tests reuse against this bucket's own last dispatched planes. */
  planes: ReturnType<typeof uniformArray> | StorageBufferAttribute;
  sharedPadding?: number;
  readonly packedPlanes: Vector4[];
  /** 1: repack the list whole (another camera's, or new buffers). */
  readonly isRepackForced: ReturnType<typeof flagUniform>;
  kernels: CullKernels | null;
  isPackedIndexed: boolean;
  /** Last view known to fit. The planes stay at the last dispatch. */
  readonly culled: {
    camera: Camera | null;
    viewProjection: Matrix4;
    padding: number;
    version: number;
    layout: number;
    /** A new bound can invalidate a previous turn at the same matrix. */
    recheckCoverage: boolean;
    /** Defined only for a positive bounded scan at the last dispatch. */
    hitPadding?: number;
    coordinateSystem?: Camera["coordinateSystem"];
    reversedDepth?: boolean;
  };
};

/**
 * Makes `attribute`'s GPU buffer now, as `type`, and lets its array go.
 *
 * three sizes a GPU buffer by the array it is made from and copies that
 * array in, then reads it again only to upload a change. A buffer made of
 * zeros that the CPU never writes (a view's packed list: the cull writes
 * it, on the GPU) or does not write yet (the next size's indices, until the
 * grow that takes them) has no use for the array once the buffer exists,
 * and those arrays are as long as the bucket's indices each: on a world
 * loaded to twelve chunks they were half a gigabyte of zeros. The attribute
 * keeps its `count`, which is what the culls and the draw size by.
 *
 * three makes a buffer again from the array when the attribute's own buffer
 * was destroyed (its geometry disposed) and something still draws it. No
 * list here outlives its geometry in use: a grow gives every view a new
 * list before the old geometry goes.
 *
 * On WebGPU the buffer is made here, empty: a new WebGPU buffer reads as
 * zeros, which is all the array holds. three's own way maps the buffer and
 * copies the array in, and for a bucket of twelve million vertices that was
 * 70 MB of zeros a list, three lists a grow: 55 to 85 ms of one frame, in
 * flight, each time a bucket neared its room.
 */
function reserveOnGpu(
  renderer: Renderer,
  attribute: StorageBufferAttribute,
  type: number,
) {
  const gpu = gpuBackendOf(renderer);
  if (gpu) {
    const held = gpu.get(attribute);
    held.buffer ??= gpu.device.createBuffer({
      label: attribute.name,
      size: alignedBytes(attribute.array.byteLength),
      usage: bufferUsageOf(type, attribute),
    });
  }
  // three's record of it: with a buffer already there, nothing is made.
  attributesOf(renderer).update(attribute, type);
  attribute.array = ON_GPU_ALONE;
}

/** An attribute a grow replaces, and the larger one that takes its place. */
type Carried = { from: BufferAttribute; to: BufferAttribute; type: number };

/**
 * Carries each attribute's GPU buffer over to its larger successor, on the
 * GPU: the successor's buffer is made empty (or was, ahead) and the old
 * buffer copied into its start, in one submission.
 *
 * What an old array still held for upload is written first, so the copy
 * carries it; a successor's array therefore owes the GPU nothing, and three
 * is told its buffer is made, so it uploads only the ranges written from
 * here on. The old buffers are destroyed with their geometry right after:
 * a destroyed buffer still serves what was submitted before.
 */
function carryOnGpu(renderer: Renderer, gpu: GpuBackend, carried: Carried[]) {
  if (carried.length === 0) return;
  const attributes = attributesOf(renderer);
  const encoder = gpu.device.createCommandEncoder();
  for (const { from, to, type } of carried) {
    attributes.update(from, type);
    const held = gpu.get(from);
    const source = held.buffer;
    if (!source) throw new Error("Missing GPU buffer during terrain growth");
    const next = gpu.get(to);
    next.buffer ??= gpu.device.createBuffer({
      label: source.label,
      size: alignedBytes((source.size / from.count) * to.count),
      usage: source.usage,
    });
    next._itemSize = held._itemSize;
    next._paddedItemSize = held._paddedItemSize;
    encoder.copyBufferToBuffer(source, 0, next.buffer, 0, source.size);
    attributes.update(to, type);
  }
  gpu.device.queue.submit([encoder.finish()]);
}

/**
 * Makes `packed` an index buffer before anything binds it as storage, so
 * it can be both: a buffer a cull meets first is made storage and vertex
 * only. Only the GPU writes the list, so its array goes with that.
 */
function markIndexed(renderer: Renderer, packed: StorageBufferAttribute) {
  reserveOnGpu(renderer, packed, INDEX_ATTRIBUTE);
}

/**
 * Where a cull stands with the pipelines built for it off the frame; a cull
 * with no entry builds on its first dispatch, as three does by default.
 *
 * `compiling`: three keeps a pipeline it is still building as the kernel's
 * own, so a dispatch before it lands binds no pipeline. The backend throws
 * inside the frame's draw, and a draw abandoned there leaves the renderer's
 * pass state as it was mid-frame: the canvas stays blank from then on. A
 * slow GPU process (a cold shader cache, a second world loading in another
 * frame of the page) is all it takes, so nothing dispatches such a cull.
 *
 * `failed`: its compile threw part way, with pipelines maybe still on their
 * way. It is dropped for one built on first use.
 */
const aheadOf = new WeakMap<CullKernels, "compiling" | "failed">();
/** Culls a frame has dispatched: their pipelines exist. */
const dispatched = new WeakSet<CullKernels>();

/** Builds `culls`' compute pipelines without dispatching them. */
function compileAhead(renderer: Renderer, culls: CullKernels[]): Promise<void> {
  const kernels: CullKernel[] = [];
  const held: CullKernels[] = [];
  for (const cull of culls) {
    kernels.push(cull.cull, cull.decide, cull.pack);
    if (cull.finish) kernels.push(cull.finish);
    // One a frame already dispatched has its pipelines: it keeps culling.
    if (dispatched.has(cull)) continue;
    aheadOf.set(cull, "compiling");
    held.push(cull);
  }
  const settle = (state?: "failed") => {
    for (const cull of held) {
      if (state) aheadOf.set(cull, state);
      else aheadOf.delete(cull);
    }
  };
  let compile: Promise<void>;
  try {
    compile = (
      renderer as unknown as {
        compileComputeAsync(nodes: unknown[]): Promise<void>;
      }
    ).compileComputeAsync(kernels);
  } catch (error) {
    settle("failed");
    return Promise.reject(error);
  }
  return compile.then(
    () => settle(),
    (error: unknown) => {
      settle("failed");
      throw error;
    },
  );
}

const _frustum = new Frustum();
const _matrix = new Matrix4();
const _sphere = new Sphere();
const GPU_PLANE_EPSILON = 16 * 2 ** -23;

// Allocated only on the first deferred transparent draw. This answers
// hasDrawnSection alone. It says nothing about the GPU's packed list.
class EmptyPrepass {
  readonly viewProjection = new Matrix4();
  camera: Camera | null = null;
  coordinateSystem?: Camera["coordinateSystem"];
  reversedDepth?: boolean;
  version = -1;
  padding = 0;
}

// Fit three outward-rounded half extents in the radius word. Every 24-bit
// integer is exact in f32. One quarter block per unit covers sections up to
// 127 blocks wide. Oversized geometry carries its sphere as a negative
// radius so no axis is ever clamped.
const EXTENT_UNITS = 4;
function packExtents(half: Vector3, x: number, y: number, z: number) {
  // Centre, plane and dot-product rounding can all shrink the visible set,
  // especially for a flat sheet a long way from the world origin.
  const guard =
    GPU_PLANE_EPSILON *
    (1 + Math.abs(x) + Math.abs(y) + Math.abs(z) + half.x + half.y + half.z);
  const dx = Math.ceil((half.x + guard) * EXTENT_UNITS);
  const dy = Math.ceil((half.y + guard) * EXTENT_UNITS);
  const dz = Math.ceil((half.z + guard) * EXTENT_UNITS);
  if (dx > 255 || dy > 255 || dz > 255) return -(half.length() + guard);
  return dx | (dy << 8) | (dz << 16);
}

// The corner farthest into each plane is the centre plus the half extents
// with the signs of the plane normal. Mirror the compute kernel's test.
function intersectsBox(
  x: number,
  y: number,
  z: number,
  word: number,
  margin: number,
) {
  const dx = (word & 255) / EXTENT_UNITS;
  const dy = ((word >>> 8) & 255) / EXTENT_UNITS;
  const dz = (word >>> 16) / EXTENT_UNITS;
  for (let p = 0; p < 6; p++) {
    const { normal: n, constant } = _frustum.planes[p];
    const support =
      Math.abs(n.x) * dx + Math.abs(n.y) * dy + Math.abs(n.z) * dz;
    if (x * n.x + y * n.y + z * n.z + constant < -support - margin) {
      return false;
    }
  }
  return true;
}

/**
 * A world box containing every live section's shader bound. A replacement
 * expands both boxes immediately, even if its id has already been visited.
 * Renew the box a few slots per write so retired sections can only delay
 * reuse, and a long journey never needs a synchronous scan of the bucket.
 */
class TurnBounds {
  private readonly box = new Box3();
  private readonly next = new Box3();
  private cursor = 0;
  private magnitude = 0;

  constructor(private readonly tight: boolean) {}

  private include(box: Box3, records: Float32Array, id: number) {
    const at = id * 8 + 4;
    const x = records[at];
    const y = records[at + 1];
    const z = records[at + 2];
    const word = records[at + 3];
    const packed = this.tight && word >= 0;
    const dx = packed ? (word & 255) / EXTENT_UNITS : Math.abs(word);
    const dy = packed ? ((word >>> 8) & 255) / EXTENT_UNITS : Math.abs(word);
    const dz = packed ? (word >>> 16) / EXTENT_UNITS : Math.abs(word);
    const { min, max } = box;
    min.set(
      Math.min(min.x, x - dx),
      Math.min(min.y, y - dy),
      Math.min(min.z, z - dz),
    );
    max.set(
      Math.max(max.x, x + dx),
      Math.max(max.y, y + dy),
      Math.max(max.z, z + dz),
    );
  }

  write(records: Float32Array, flags: Uint32Array, id: number, count: number) {
    this.include(this.box, records, id);
    this.include(this.next, records, id);
    const end = Math.min(count, this.cursor + 4);
    while (this.cursor < end) {
      const i = this.cursor++;
      if (flags[i * 4 + 2] & LIVE_BIT) this.include(this.next, records, i);
    }
    if (end === count) {
      this.box.copy(this.next);
      this.next.makeEmpty();
      this.cursor = 0;
    }
    const { min, max } = this.box;
    this.magnitude =
      Math.max(-min.x, max.x) +
      Math.max(-min.y, max.y) +
      Math.max(-min.z, max.z);
  }

  /**
   * For every point q in a section, require outer(q) >= inner(q).
   * This also orders their maxima over each box or sphere, the plane
   * test in the kernel. The minimum of the difference over the world
   * box is at the corner opposite the difference of the normals.
   */
  covers(plane: Vector4, normal: Vector3, constant: number) {
    const { min, max } = this.box;
    const x = Math.fround(plane.x) - Math.fround(normal.x);
    const y = Math.fround(plane.y) - Math.fround(normal.y);
    const z = Math.fround(plane.z) - Math.fround(normal.z);
    const outer = Math.fround(plane.w);
    const inner = Math.fround(constant);
    const slack =
      outer -
      inner +
      x * (x < 0 ? max.x : min.x) +
      y * (y < 0 ? max.y : min.y) +
      z * (z < 0 ? max.z : min.z);
    // Compare the actual f32 uniforms. Reserve rounding error on both
    // sides for the centre and support dots and the plane constant,
    // and require room for all intermediate sums in a shader float.
    const scale = 1 + this.magnitude + Math.abs(outer) + Math.abs(inner);
    return (
      Number.isFinite(Math.fround(scale * 4)) &&
      slack > GPU_PLANE_EPSILON * scale
    );
  }
}

function coversView(outer: Vector4[], inner: Frustum, bounds?: TurnBounds) {
  for (let p = 0; p < 6; p++) {
    const { normal, constant } = inner.planes[p];
    const plane = outer[p];
    // Identical uploaded normals give identical dot products anywhere.
    // Without a finite bound even a tiny rotation can uncover a section.
    if (
      Math.fround(plane.x) === Math.fround(normal.x) &&
      Math.fround(plane.y) === Math.fround(normal.y) &&
      Math.fround(plane.z) === Math.fround(normal.z)
    ) {
      if (!(plane.w >= constant)) return false;
    } else if (!bounds?.covers(plane, normal, constant)) {
      return false;
    }
  }
  return true;
}

export type GpuTerrainBucketOptions = {
  /** Vertices the bucket holds before it grows. */
  vertexCapacity: number;
  /** Sections the bucket holds before it grows. */
  sectionCapacity: number;
  /** Fixed-point counts per block of the positions. */
  positionUnits: number;
  /** Run before each pass's cull (the bucket's material following its base). */
  beforeDraw?: () => void;
  /** The world's buckets, culled together (one dispatch a view). */
  culls?: GpuTerrainCulls;
  /** Extra distance in blocks for main views. Zero keeps exact culling. */
  cullPadding?: number;
  /** Independent margin in blocks for shadow views. Defaults to zero. */
  shadowCullPadding?: number;
  /**
   * Reuse a padded view through small turns when the old planes
   * provably cover the new view across all live bounds. Off by default.
   * Each camera needs a positive margin to take part.
   */
  reuseSmallTurns?: boolean;
  /** Keep padded lists through changes outside their planes. Off by default. */
  reuseOffscreenUpdates?: boolean;
  /** Cull a rigid section by its axis-aligned bounds. Off by default. */
  tightBounds?: boolean;
  /**
   * Combine pending writes before culling or growing a bucket. Off by
   * default. A world with a streaming corridor enables it for all buckets.
   *
   * @example
   * new World({ streamCorridor: { minSpeed: 18, halfWidth: 3 } });
   */
  mergeUploadRanges?: boolean;
  /**
   * Pack fresh sections together, coalesce writes and retain unchanged
   * indices on remesh. Views that reserve all appends can also clear
   * their counters in the decision dispatch. Off by default.
   */
  compact?: boolean;
  /** Only for rigid buckets whose fourth position lane is unused. */
  packSectionIds?: boolean;
  /** Allow narrow binding refresh for our section records. Off by default. */
  reuseBindings?: boolean;
  /** Compare in-place vertex and index patches on compact buckets. */
  reuseVertices?: boolean;
  /** Encode the two standard quad folds on upload. Off by default. */
  packQuadIndices?: boolean;
};

function hasSpareLane(geometry: BufferGeometry) {
  const p = geometry.getAttribute("position");
  return (
    p?.itemSize === POSITION_STRIDE &&
    !p.normalized &&
    p.array instanceof Uint16Array
  );
}

/**
 * A bucket's geometry, with bounds that hold everything: it draws whatever
 * its cull packs, anywhere in the world. Without bounds three computes them
 * the first time it sorts the mesh into a list (frustum culling off or
 * not), a pass over every vertex the bucket holds: on a bucket grown to
 * millions of vertices, a 200 ms frame in the shadow cascades.
 */
function unboundedGeometry() {
  const geometry = new BufferGeometry();
  geometry.boundingSphere = new Sphere(new Vector3(), Infinity);
  geometry.boundingBox = new Box3(
    new Vector3(-Infinity, -Infinity, -Infinity),
    new Vector3(Infinity, Infinity, Infinity),
  );
  return geometry;
}

export class GpuTerrainBucket {
  readonly mesh: Mesh;
  readonly sections: GpuTerrainSections;

  private geometry = unboundedGeometry();
  private attributes = new Map<string, BufferAttribute>();
  // A warmup layout can include a tint channel no section ever supplies.
  // Both fresh buffers and the unused tail after a grow start at zero.
  private populatedTint = false;
  private vertexCapacity: number;
  private sectionIds?: BufferAttribute;
  private sourceIndex: StorageBufferAttribute;
  private records: StorageBufferAttribute;
  /** Per section: see {@link SHOWN_BIT}. */
  private flags: StorageBufferAttribute;
  private hasPendingUploads = false;
  private readonly turnBounds?: TurnBounds;

  private readonly slots = new Map<string, Slot>();
  /**
   * The vertices sections have left (`release`): the next section is carved
   * from them, whatever its size, before the bucket's end moves on.
   */
  private readonly free = new FreeRanges();
  /** Record ids sections have left, oldest first from `freeIdHead`. */
  private readonly freeIds: number[] = [];
  private freeIdHead = 0;
  private nextId = 0;
  private vertexEnd = 0;
  private indexEnd = 0;

  private readonly sectionCount = uniform(0, "uint");
  /**
   * The views this bucket is culled for, each with its own packed list: the
   * main one, and (made when one first casts) the shadow views'. Sharing one
   * list, a sun cascade drawn between two frames left the main view to
   * repack every index it shows on each of them.
   */
  private readonly views: { main: CullView; shadow: CullView | null };
  /**
   * Bumped by every change to what a cull reads (a section placed, shown,
   * hidden or freed, the buffers grown); a reveal moves only the shading.
   */
  private version = 0;
  private emptyPrepass?: EmptyPrepass;
  /** Bumped when the buffers are replaced (a grow): every list repacks. */
  private layout = 0;
  private readonly patch = new UploadPatch();
  /** The renderer the culls dispatch on, once one has (for compiles ahead). */
  private renderer: Renderer | null = null;
  /**
   * The next size's index buffers and each view's cull over them, made and
   * compiled once the bucket is {@link GROW_AHEAD} full, for the grow that
   * takes them.
   */
  private nextGrowth: {
    vertexCapacity: number;
    sourceIndex: StorageBufferAttribute;
    views: Map<
      CullView,
      {
        packed: StorageBufferAttribute;
        kernels: CullKernels;
        planes: CullView["planes"];
      }
    >;
  } | null = null;

  constructor(
    material: Material,
    private readonly options: GpuTerrainBucketOptions,
  ) {
    const { vertexCapacity, sectionCapacity } = options;
    if (
      options.reuseSmallTurns &&
      ((options.cullPadding ?? 0) > 0 || (options.shadowCullPadding ?? 0) > 0)
    ) {
      this.turnBounds = new TurnBounds(!!options.tightBounds);
    }
    this.vertexCapacity = vertexCapacity;
    if (!options.packSectionIds || sectionCapacity > 65536)
      this.allocateSectionIds();
    this.sourceIndex = new StorageBufferAttribute(
      new Uint32Array(Math.ceil(vertexCapacity * INDEX_PER_VERTEX)),
      1,
    );
    this.records = new StorageBufferAttribute(
      new Float32Array(sectionCapacity * 8),
      4,
    );
    this.flags = new StorageBufferAttribute(
      new Uint32Array(sectionCapacity * 4),
      4,
    );
    this.views = { main: this.makeView(options.cullPadding), shadow: null };

    this.show(this.views.main);

    this.sections = {
      records: storage(
        this.records,
        "vec4",
        sectionCapacity * 2,
      ).toReadOnly() as unknown as GpuTerrainSections["records"],
    };

    this.mesh = new Mesh(this.geometry, material);
    this.mesh.name = "gpu-terrain";
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.userData.gpuTerrain = this;
    if (options.reuseBindings)
      markTerrainRecords(this.mesh, material, this.records);
    // Drawn as a region arena's page is (one mesh for many sections, its
    // geometry swapped when it grows).
    this.mesh.userData.isChunkRegionArena = true;
    this.mesh.onBeforeRender = (renderer, _scene, camera) =>
      this.cullFor(renderer as unknown as Renderer, camera);
    options.culls?.add(this);
  }

  private allocateSectionIds() {
    this.sectionIds = new BufferAttribute(
      new Uint32Array(this.vertexCapacity),
      1,
    );
    this.geometry.setAttribute("sectionId", this.sectionIds);
  }

  /** Selected at layout time and kept for all grows and render passes. */
  get packsSectionIds() {
    return !this.sectionIds;
  }

  /** Sections and vertices held, for stats. */
  get stats() {
    return {
      sections: this.slots.size,
      vertices: this.vertexEnd,
      vertexCapacity: this.vertexCapacity,
    };
  }

  private queueUpload(
    attribute: BufferAttribute,
    start: number,
    count: number,
  ) {
    attribute.addUpdateRange(start, count);
    attribute.needsUpdate = true;
    this.hasPendingUploads = true;
  }

  private mergePendingUploads(uploads?: TerrainUploads) {
    // Offscreen edits may queue the same writes for many frames before
    // the next compute dispatch consumes the flags and source indices.
    if (
      !this.hasPendingUploads ||
      !(this.options.mergeUploadRanges ||
        this.options.compact ||
        this.options.reuseOffscreenUpdates)
    )
      return;
    this.hasPendingUploads = false;
    // A grow can carry vertices, ids and indices on the GPU alone. Even
    // one unwritten component between ranges may be zero in the new array
    // while holding live geometry on the GPU. Only the two fixed metadata
    // arrays keep every word on the CPU throughout the bucket's lifetime.
    for (const attribute of this.attributes.values()) mergeRanges(attribute);
    if (this.sectionIds) mergeRanges(this.sectionIds);
    mergeRanges(this.sourceIndex);
    mergeRanges(this.records, METADATA_GAP_WORDS);
    mergeRanges(this.flags, METADATA_GAP_WORDS);
    if (uploads && this.options.compact) {
      for (const attribute of this.attributes.values()) uploads.add(attribute);
      if (this.sectionIds) uploads.add(this.sectionIds);
      uploads.add(this.sourceIndex);
    }
  }

  setSectionGeometry(
    key: string,
    geometry: BufferGeometry,
    x: number,
    y: number,
    z: number,
  ) {
    const index =
      geometry instanceof CompactMergeGeometry
        ? geometry.takeIndex()
        : geometry.getIndex();
    const deferred =
      index && "parts" in index && index.deferredVertices ? index : undefined;
    const vertexCount =
      deferred?.deferredVertices ?? geometry.getAttribute("position").count;
    if (vertexCount === 0 || !index || index.count === 0) {
      this.clearSection(key);
      return;
    }
    this.ensureAttributes(geometry);
    if (deferred && this.sectionIds)
      throw new Error(
        "[gpu-terrain] Only defer positions for a packed section bucket.",
      );
    if (!this.sectionIds && !hasSpareLane(geometry))
      throw new Error(
        "[gpu-terrain] A packed bucket needs four unnormalized uint16 position components.",
      );
    let slot = this.slots.get(key);
    const pack = !slot && this.options.compact;
    if (
      slot &&
      (vertexCount > slot.capacity ||
        index.count > slot.capacity * INDEX_PER_VERTEX)
    ) {
      this.release(slot);
      this.slots.delete(key);
      slot = undefined;
    } else if (slot) {
      this.trim(slot, vertexCount, index.count);
    }
    const isFresh = !slot;
    if (!slot) {
      slot = this.allocate(vertexCount, index.count, pack);
      this.slots.set(key, slot);
    }

    // Vertices, each tagged with its section.
    const direct =
      "parts" in index && index.directChannels ? index.parts : undefined;
    // Only the previous live prefix in this layout is known on the CPU.
    // Regrowth in the same slot retains that prefix. Arena growth can
    // carry the old buffers on the GPU alone and invalidates it.
    const previousVertices = slot.vertexCount;
    const compare =
      this.options.compact &&
      this.options.reuseVertices &&
      !isFresh &&
      slot.indexLayout === this.layout;
    slot.vertexCount = vertexCount;
    for (const name of SECTION_ATTRIBUTES) {
      const target = this.attributes.get(name);
      if (!target) continue;
      const source = geometry.getAttribute(name) as BufferAttribute | undefined;
      if (name === "biomeTint" && this.options.compact) {
        if (source) this.populatedTint = true;
        else if (!this.populatedTint) continue;
      }
      const start = slot.vertexStart * target.itemSize;
      const length = vertexCount * target.itemSize;
      const patch = compare ? this.patch : undefined;
      patch?.reset();
      if (patch && previousVertices < vertexCount) {
        // Seed the patch even if stale CPU bytes happen to match. The
        // next write merges any earlier edits with this mandatory tail.
        // A custom three-component channel can end inside a word.
        const retained = previousVertices * target.itemSize;
        const bytes = target.array.BYTES_PER_ELEMENT;
        const pad = ((retained * bytes) & 3) / bytes;
        patch.include(start + retained - pad, start + length);
      }
      if (name === "position" && !this.sectionIds) {
        const out = target.array as Uint16Array;
        if (deferred) {
          const box = (geometry as CompactMergeGeometry).packedBox;
          let at = start;
          for (const part of deferred.parts) {
            const xyz = part.positions as Uint16Array;
            // Each part has its own matching prefix. A change in one
            // material can leave all subsequent materials untouched.
            const first = packAndMeasure(xyz, out, at, slot.id, box, !!patch);
            at += (xyz.length / 3) * POSITION_STRIDE;
            if (patch && first < at) patch.include(first, at);
          }
        } else {
          // An already merged input belongs to the caller. Tag only our copy.
          if (!source) throw new Error("Missing terrain position data");
          const xyz = source.array as Uint16Array;
          let i = 0;
          if (patch) {
            while (
              i < length &&
              out[start + i] === xyz[i] &&
              out[start + i + 1] === xyz[i + 1] &&
              out[start + i + 2] === xyz[i + 2] &&
              out[start + i + 3] === slot.id
            )
              i += POSITION_STRIDE;
            if (i < length) patch.include(start + i, start + length);
          }
          for (; i < length; i += POSITION_STRIDE) {
            out[start + i] = xyz[i];
            out[start + i + 1] = xyz[i + 1];
            out[start + i + 2] = xyz[i + 2];
            out[start + i + 3] = slot.id;
          }
        }
      } else if (name === "normal" && deferred?.directNormals) {
        const out = new Uint32Array(
          target.array.buffer,
          target.array.byteOffset,
          target.array.byteLength / 4,
        );
        let at = start / 4;
        for (const part of deferred.parts) {
          at = putNormals(out, at, part.normals as Int8Array, patch);
        }
      } else if (
        direct &&
        (name === "uv" || name === "light" || name === "lightTwist")
      ) {
        // The worker already produced the slot layout. Copy directly,
        // still queueing one upload per attribute across all its parts.
        let at = start;
        for (const part of direct) {
          const data =
            name === "uv"
              ? part.uvs
              : name === "light"
                ? part.lights
                : part.lightTwist;
          if (!data) throw new Error(`Missing terrain channel ${name}`);
          if (patch) patch.put(target.array, at, data);
          else target.array.set(data, at);
          at += data.length;
        }
      } else if (source) {
        if (patch) patch.put(target.array, start, source.array);
        else target.array.set(source.array as ArrayLike<number>, start);
      } else {
        target.array.fill(0, start, start + length);
        this.queueUpload(target, start, length);
        continue;
      }
      if (!patch) this.queueUpload(target, start, length);
      else if (patch.end > patch.first)
        this.queueUpload(target, patch.first, patch.end - patch.first);
    }
    // An in-place replacement keeps the same id. It can write just
    // the newly used suffix. A relocated section always starts untagged.
    const tagged = this.options.compact ? slot.tagged : 0;
    if (this.sectionIds && vertexCount > tagged) {
      const start = slot.vertexStart + tagged;
      this.sectionIds.array.fill(
        slot.id,
        start,
        slot.vertexStart + vertexCount,
      );
      this.queueUpload(this.sectionIds, start, vertexCount - tagged);
      slot.tagged = vertexCount;
    }

    // A grow may carry the old indices on the GPU alone. Only compare
    // against a CPU range written in full since the most recent grow.
    const indices = this.sourceIndex.array as Uint32Array;
    const flags = this.flags.array as Uint32Array;
    const flagAt = slot.id * 4;
    const quads = this.options.packQuadIndices
      ? quadSource(index, slot.vertexStart)
      : undefined;
    const formatChanged =
      this.options.packQuadIndices && !!quads !== flags[flagAt] >= QUAD_BIT;
    const sourceCount = quads ? index.count / 6 : index.count;
    const countChanged = slot.indexCount !== index.count;
    const indexPatch = compare && !formatChanged ? this.patch : undefined;
    indexPatch?.reset();
    let writeIndex =
      !this.options.compact ||
      !!formatChanged ||
      (countChanged && !indexPatch) ||
      slot.indexLayout !== this.layout;
    if (indexPatch && index.count > slot.indexCount) {
      const previous = quads ? slot.indexCount / 6 : slot.indexCount;
      indexPatch.include(
        slot.indexStart + previous,
        slot.indexStart + sourceCount,
      );
      writeIndex = true;
    }
    if (quads) {
      writeIndex = writeIndices(
        quads,
        sourceCount,
        indices,
        slot.indexStart,
        0,
        writeIndex,
        indexPatch,
      );
    } else if ("parts" in index) {
      let base = slot.vertexStart;
      let out = slot.indexStart;
      for (const part of index.parts) {
        const source = part.indices;
        writeIndex = writeIndices(
          source,
          source.length,
          indices,
          out,
          base,
          writeIndex,
          indexPatch,
        );
        out += source.length;
        base += part.positions.length / 3;
      }
    } else {
      writeIndex = writeIndices(
        index.array,
        index.count,
        indices,
        slot.indexStart,
        slot.vertexStart,
        writeIndex,
        indexPatch,
      );
    }
    if (writeIndex) {
      this.queueUpload(
        this.sourceIndex,
        indexPatch?.first ?? slot.indexStart,
        indexPatch ? indexPatch.end - indexPatch.first : sourceCount,
      );
    }
    // A shorter list can match the old prefix exactly. The cull still
    // needs a fresh stamp to retire the triangles past its new end.
    const indicesChanged = countChanged || writeIndex;
    if (indicesChanged) {
      slot.indexCount = index.count;
      slot.indexLayout = this.layout;
    }

    // The record: origin (as the arenas' section transform), reveal kept,
    // and bounds around the section's vertices.
    // As the arenas' section transform: quantized positions are fixed point
    // from a biased origin, float ones (the sorted transparents: water)
    // blocks from the section's corner.
    const isQuantized =
      geometry.getAttribute("position").array instanceof Uint16Array;
    const units = isQuantized ? this.options.positionUnits : 1;
    const bias = isQuantized ? POSITION_BLOCK_BIAS : 0;
    const records = this.records.array as Float32Array;
    const at = slot.id * 8;
    // Only the immediate compact merge owns bounds valid for this write.
    // A caller may have edited an ordinary geometry since its last use.
    const compact =
      (this.options.compact || deferred) &&
      geometry instanceof CompactMergeGeometry
        ? geometry
        : undefined;
    if (!compact || compact.boundingBox !== compact.packedBox)
      setSectionBounds(geometry);
    const box = geometry.boundingBox;
    if (!box) throw new Error("Missing terrain bounds");
    const half = (compact?.halfSize ?? new Vector3())
      .subVectors(box.max, box.min)
      .multiplyScalar(0.5 / units);
    // Match the precision of the record read by the shader, including
    // rounding the origin before adding the centre's local offset.
    const ox = Math.fround(x - bias);
    const oy = Math.fround(y - bias);
    const oz = Math.fround(z - bias);
    const cx = Math.fround(ox + ((box.min.x + box.max.x) * 0.5) / units);
    const cy = Math.fround(oy + ((box.min.y + box.max.y) * 0.5) / units);
    const cz = Math.fround(oz + ((box.min.z + box.max.z) * 0.5) / units);
    const extent = Math.fround(
      this.options.tightBounds ? packExtents(half, cx, cy, cz) : half.length(),
    );
    const recordChanged =
      !this.options.compact ||
      isFresh ||
      records[at] !== ox ||
      records[at + 1] !== oy ||
      records[at + 2] !== oz ||
      records[at + 4] !== cx ||
      records[at + 5] !== cy ||
      records[at + 6] !== cz ||
      records[at + 7] !== extent;
    if (recordChanged) {
      records[at] = ox;
      records[at + 1] = oy;
      records[at + 2] = oz;
      if (isFresh) records[at + 3] = 1;
      records[at + 4] = cx;
      records[at + 5] = cy;
      records[at + 6] = cz;
      records[at + 7] = extent;
      this.turnBounds?.write(
        records,
        this.flags.array as Uint32Array,
        slot.id,
        this.nextId,
      );
      this.queueUpload(this.records, at, 8);
    }

    // A moved bound needs a fresh visibility test. Only a changed index
    // list needs a new stamp and another copy in the packed buffer.
    if (!indicesChanged) {
      if (recordChanged) this.sectionsChanged();
      return;
    }
    flags[flagAt] = slot.indexStart + (quads ? QUAD_BIT : 0);
    flags[flagAt + 1] = index.count;
    // A remesh in place keeps the section's visibility; a section new to
    // its slot is shown.
    const bits = flags[flagAt + 2];
    flags[flagAt + 2] =
      (bits & LIVE_BIT ? bits & SHOWN_BIT : SHOWN_BIT) | LIVE_BIT;
    flags[flagAt + 3] = (flags[flagAt + 3] + 1) >>> 0;
    this.queueUpload(this.flags, flagAt, 4);
    // A moved section may still have a copy at its previous location.
    // Only a fresh slot or an unchanged bound needs a single plane test.
    this.sectionsChanged(isFresh || !recordChanged ? slot.id : undefined);
  }

  /** Whether a section draws (plants beyond their radius, held chunks). */
  setSectionVisible(key: string, isVisible: boolean) {
    const slot = this.slots.get(key);
    if (!slot) return;
    const flags = this.flags.array as Uint32Array;
    const bits = flags[slot.id * 4 + 2];
    if (Boolean(bits & SHOWN_BIT) === isVisible) return;
    flags[slot.id * 4 + 2] = isVisible ? bits | SHOWN_BIT : bits & ~SHOWN_BIT;
    this.queueUpload(this.flags, slot.id * 4 + 2, 1);
    this.sectionsChanged(slot.id);
  }

  /** How much of a section shows through its fog tint, 0 to 1. */
  setSectionReveal(key: string, reveal: number) {
    const slot = this.slots.get(key);
    if (!slot) return false;
    const records = this.records.array as Float32Array;
    const value = Math.min(1, Math.max(0.0001, reveal));
    if (records[slot.id * 8 + 3] !== value) {
      records[slot.id * 8 + 3] = value;
      this.queueUpload(this.records, slot.id * 8 + 3, 1);
    }
    return true;
  }

  clearSection(key: string) {
    const slot = this.slots.get(key);
    if (!slot) return;
    this.release(slot);
    this.slots.delete(key);
  }

  hasSection(key: string) {
    return this.slots.has(key);
  }

  dispose() {
    this.isDisposed = true;
    this.options.culls?.delete(this);
    this.geometry.dispose();
    this.slots.clear();
    this.free.clear();
    this.freeIds.length = 0;
    this.freeIdHead = 0;
  }

  private isDisposed = false;

  /**
   * Keeps the bucket out of every pass until its cull kernels compile off
   * the frame, for a bucket made in play (a rare block's, met after the
   * load warmup): three builds a compute pipeline synchronously on its
   * first dispatch, so the first frame that drew it built three. Its
   * sections show a few frames later instead. `draws` compiles any pass
   * the host draws the bucket in that nothing else compiles for it (a
   * torch's shadow cells), before it shows too. A failed compile is logged
   * and the bucket shown anyway, to build on first use as before.
   */
  compileBeforeShowing(
    renderer: Renderer,
    draws?: () => Promise<unknown>,
  ): Promise<void> {
    this.mesh.visible = false;
    const show = () => {
      if (!this.isDisposed) this.mesh.visible = true;
    };
    return this.compileCulls(renderer)
      .then(() => (draws && !this.isDisposed ? draws() : undefined))
      .then(show, (error: unknown) => {
        console.error(
          "GPU terrain: a bucket's culls or draws failed to compile ahead; they build on first use.",
          error,
        );
        show();
      });
  }

  /**
   * Culls and packs the sections for `camera`'s pass, before its draw (the
   * mesh's own `onBeforeRender`, or a stand-in that shares its geometry):
   * with the world's other buckets when it has {@link GpuTerrainCulls}.
   * The geometry then draws that view's packed list.
   */
  cullFor(renderer: Renderer, camera: Camera) {
    const { culls } = this.options;
    if (culls) {
      culls.cullFor(renderer, camera, this);
    } else {
      _matrix.multiplyMatrices(
        camera.projectionMatrix,
        camera.matrixWorldInverse,
      );
      const kernels = this.prepareCull(renderer, camera, _matrix);
      if (kernels) renderer.compute(kernels as unknown as ComputeNode[]);
    }
    this.show(this.viewFor(camera));
  }

  private sameViewSource(culled: CullView["culled"], camera: Camera) {
    return (
      culled.camera === camera &&
      culled.version === this.version &&
      ((!this.turnBounds && !this.options.reuseOffscreenUpdates) ||
        (culled.coordinateSystem === camera.coordinateSystem &&
          culled.reversedDepth ===
            (camera as { reversedDepth?: boolean }).reversedDepth))
    );
  }

  /**
   * Readies this bucket's cull for a view (`viewProjection`, `camera`'s)
   * and returns its kernels, in order; null when the view's packed list
   * already holds that view of these sections (the main camera draws water
   * depth, the scene and the blended phases from one view), or there is
   * nothing to cull. Submit a shared pool's camera before preparing
   * another one, as cullFor does.
   */
  prepareCull(
    renderer: Renderer,
    camera: Camera,
    viewProjection: Matrix4,
    prepassLimit = 0,
    includeOpaque = false,
    reuseSweep = false,
    uploads?: TerrainUploads,
  ): CullKernel[] | null {
    this.options.beforeDraw?.();
    this.renderer = renderer;
    if (this.nextId === 0) return null;
    // Reveal-only writes still reach the draw when the cull is reused.
    this.mergePendingUploads(uploads);
    const view = this.viewFor(camera);
    const padding =
      view === this.views.main
        ? this.options.cullPadding ?? 0
        : this.options.shadowCullPadding ?? 0;
    if (view.sharedPadding !== undefined && view.sharedPadding !== padding) {
      // A mutable margin could otherwise change a sibling's GPU planes
      // after its CPU history was stored. Use a private node from here on
      // so animating the margin also cannot grow the pool without bound.
      view.planes = uniformArray(view.packedPlanes, "vec4");
      view.sharedPadding = undefined;
      view.kernels = null;
      view.culled.camera = null;
    }
    // A cull still compiling ahead is not dispatched (see `aheadOf`): the
    // view keeps the list it has, none yet for a bucket made in a load or in
    // play, and is culled on the first frame after its pipelines land.
    const ahead = view.kernels ? aheadOf.get(view.kernels) : undefined;
    if (ahead === "compiling") return null;
    if (ahead === "failed") view.kernels = null;
    const culled = view.culled;
    const unchanged =
      culled.padding === padding && this.sameViewSource(culled, camera);
    if (
      unchanged &&
      !culled.recheckCoverage &&
      culled.viewProjection.equals(viewProjection)
    )
      return null;
    const reversedDepth = (camera as { reversedDepth?: boolean }).reversedDepth;
    _frustum.setFromProjectionMatrix(
      viewProjection,
      camera.coordinateSystem,
      reversedDepth,
    );
    const planes = view.packedPlanes;
    if (
      padding > 0 &&
      unchanged &&
      coversView(planes, _frustum, this.turnBounds)
    ) {
      // Depth, colour and transparency ask again for this matrix. Remember
      // it without moving the margin from where the GPU actually culled.
      culled.viewProjection.copy(viewProjection);
      culled.recheckCoverage = false;
      return null;
    }
    // If the main pass will omit the draw, omit its compute
    // kernels too. Only the explicit main-view prepass may defer work.
    // Leave the packed view and its version untouched. A real draw
    // (including a stand-in or a changed camera) can still request it.
    const bounded =
      prepassLimit > 0 &&
      this.slots.size <= prepassLimit &&
      view === this.views.main &&
      !Array.isArray(this.mesh.material) &&
      (this.mesh.material.transparent || includeOpaque) &&
      padding >= 0;
    if (bounded && this.intersectingIndices(true, padding) === 0) {
      const empty = (this.emptyPrepass ??= new EmptyPrepass());
      empty.camera = camera;
      empty.viewProjection.copy(viewProjection);
      empty.coordinateSystem = camera.coordinateSystem;
      empty.reversedDepth = reversedDepth;
      empty.version = this.version;
      empty.padding = padding;
      return null;
    }
    // A new packed margin can retain sections outside that test.
    if (this.emptyPrepass && view === this.views.main) {
      this.emptyPrepass.camera = null;
    }
    // Another camera's list, or new buffers: repack whole. The same camera
    // with sections changed or the view moved: the GPU patches the list
    // where a section's copy must change, or does nothing (the camera
    // drifts every frame; repacking millions of unchanged indices each
    // time, or for each section streamed in, was the frame while walking).
    view.isRepackForced.value =
      culled.camera !== camera || culled.layout !== this.layout ? 1 : 0;
    culled.camera = camera;
    culled.padding = padding;
    culled.version = this.version;
    culled.layout = this.layout;
    culled.recheckCoverage = false;
    culled.viewProjection.copy(viewProjection);
    culled.hitPadding = reuseSweep && bounded ? padding : undefined;
    culled.coordinateSystem = camera.coordinateSystem;
    culled.reversedDepth = reversedDepth;
    view.kernels ??= this.buildCull(view);
    this.makePackedIndexed(renderer, view);
    for (let p = 0; p < 6; p++) {
      const { normal, constant } = _frustum.planes[p];
      planes[p].set(normal.x, normal.y, normal.z, constant + padding);
    }
    // All members of this batch see the same camera. Three uploads
    // the latest version at first use, including when the first bucket
    // skips a dispatch because it still has a covering list.
    if (view.planes instanceof StorageBufferAttribute) {
      for (let p = 0; p < 6; p++) planes[p].toArray(view.planes.array, p * 4);
      view.planes.needsUpdate = true;
    }
    this.sectionCount.value = this.nextId;
    // One thread a section slot made so far, none past them.
    const { cull, decide, pack, finish } = view.kernels;
    cull.dispatchSize = this.nextId;
    dispatched.add(view.kernels);
    return finish ? [cull, decide, pack, finish] : [cull, decide, pack];
  }

  /**
   * Compiles the cull kernels of the main view and the shadow views' list
   * without dispatching them, for a load warmup: three builds a compute
   * pipeline synchronously on its first dispatch, in a frame.
   */
  compileCulls(renderer: Renderer): Promise<void> {
    this.renderer = renderer;
    const culls: CullKernels[] = [];
    for (const view of [this.views.main, this.shadowView()]) {
      this.makePackedIndexed(renderer, view);
      culls.push((view.kernels ??= this.buildCull(view)));
    }
    return compileAhead(renderer, culls);
  }

  /**
   * Makes the next size's index buffers and each view's cull over them,
   * and compiles those culls off the frame. A grow rebuilds every view's
   * cull (its packed list and the indices it reads are new buffers), and
   * three builds a compute pipeline synchronously on its first dispatch:
   * a bucket growing in play (an ocean's water as the player travels)
   * built three in a frame each time. The grow takes these instead.
   */
  private prepareGrowth() {
    const { renderer } = this;
    if (this.nextGrowth || !renderer) return;
    if (
      this.vertexEnd < this.vertexCapacity * GROW_AHEAD &&
      this.indexEnd < this.sourceIndex.count * GROW_AHEAD
    ) {
      return;
    }
    const vertexCapacity = nextVertexCapacity(this.vertexCapacity);
    const indexCapacity = Math.ceil(vertexCapacity * INDEX_PER_VERTEX);
    const sourceIndex = new StorageBufferAttribute(
      new Uint32Array(indexCapacity),
      1,
    );
    // On the GPU for the culls compiled below to bind; the grow that takes
    // it makes the array its indices are copied into.
    reserveOnGpu(renderer, sourceIndex, STORAGE_ATTRIBUTE);
    const views = new Map<
      CullView,
      {
        packed: StorageBufferAttribute;
        kernels: CullKernels;
        planes: CullView["planes"];
      }
    >();
    const culls: CullKernels[] = [];
    for (const view of [this.views.main, this.views.shadow]) {
      if (!view) continue;
      const packed = new StorageBufferAttribute(
        new Uint32Array(indexCapacity),
        1,
      );
      markIndexed(renderer, packed);
      const built = this.buildCull(view, sourceIndex, packed);
      views.set(view, { packed, kernels: built, planes: view.planes });
      culls.push(built);
    }
    this.nextGrowth = { vertexCapacity, sourceIndex, views };
    compileAhead(renderer, culls).catch((error: unknown) => {
      console.error(
        `[gpu-terrain] ${this.mesh.name}: the next size's culls failed to compile ahead; they build on first use.`,
        error,
      );
    });
  }

  /**
   * Makes a view's packed list an index buffer before anything binds it as
   * storage, so it can be both: a buffer the cull meets first is made
   * storage and vertex only.
   */
  private makePackedIndexed(renderer: Renderer, view: CullView) {
    if (view.isPackedIndexed) return;
    markIndexed(renderer, view.packed);
    view.isPackedIndexed = true;
  }

  /** The view `camera` draws: the shadow views' list, or the main one. */
  private viewFor(camera: Camera): CullView {
    if (!isShadowView(camera)) return this.views.main;
    return this.shadowView();
  }

  private shadowView() {
    return (this.views.shadow ??= this.makeView(
      this.options.shadowCullPadding,
    ));
  }

  /** The geometry draws `view`'s packed list. */
  private show(view: CullView) {
    if (this.geometry.index !== view.packed)
      this.geometry.setIndex(view.packed);
    if (this.geometry.indirect !== view.args)
      this.geometry.setIndirect(view.args);
  }

  /** A view's own buffers, sized for the bucket's indices and sections. */
  private makeView(padding = 0): CullView {
    const packedPlanes = Array.from({ length: 6 }, () => new Vector4());
    const shared = this.options.culls?.planesFor(padding);
    const args = new IndirectStorageBufferAttribute(new Uint32Array(5), 1);
    args.array.set([0, 1, 0, 0, 0]);
    return {
      packed: new StorageBufferAttribute(
        new Uint32Array(this.sourceIndex.count),
        1,
      ),
      args,
      visibility: new StorageBufferAttribute(
        new Uint32Array(this.flags.count),
        1,
      ),
      slots: new StorageBufferAttribute(
        new Uint32Array(this.flags.count * 4),
        4,
      ),
      lists: new StorageBufferAttribute(
        new Uint32Array(this.flags.count * 2),
        1,
      ),
      state: new StorageBufferAttribute(
        Uint32Array.from({ length: STATE_WORDS }, (_, i) =>
          i === STATE.epoch ? 1 : 0,
        ),
        1,
      ),
      packDispatch: new IndirectStorageBufferAttribute(
        new Uint32Array([0, 1, 1]),
        1,
      ),
      planes: shared ?? uniformArray(packedPlanes, "vec4"),
      sharedPadding: shared ? padding : undefined,
      packedPlanes,
      isRepackForced: flagUniform(),
      kernels: null,
      isPackedIndexed: false,
      culled: {
        camera: null,
        viewProjection: new Matrix4(),
        padding,
        version: -1,
        layout: -1,
        recheckCoverage: false,
      },
    };
  }

  /**
   * Triangles the cull draws for `viewProjection`, counted on the CPU: the
   * GPU's own count stays on the GPU (the indirect draw's arguments), and
   * the renderer's tallies cannot see it. For stats; it walks every section.
   */
  countDrawnTriangles(camera: Camera, viewProjection: Matrix4) {
    return this.drawnIndices(camera, viewProjection, false) / 3;
  }

  /**
   * Whether this pass might draw any sections. A CPU check over the
   * current section records, without reading the GPU's packed list back.
   * A false result lets a pass skip the bucket altogether. With a
   * section limit, conservatively keep larger buckets without a scan.
   */
  hasDrawnSection(camera: Camera, viewProjection: Matrix4, limit = Infinity) {
    if (this.slots.size > limit) return true;
    const empty = this.emptyPrepass;
    if (
      empty?.camera === camera &&
      empty.version === this.version &&
      empty.padding === (this.options.cullPadding ?? 0) &&
      empty.coordinateSystem === camera.coordinateSystem &&
      empty.reversedDepth ===
        (camera as { reversedDepth?: boolean }).reversedDepth &&
      !isShadowView(camera) &&
      empty.viewProjection.equals(viewProjection)
    ) {
      return false;
    }
    // A positive scan keeps the draw, including when a later frame fits
    // inside the same packed margin. Only prepareCull can advance that
    // matrix. Section edits and a fresh dispatch invalidate the answer.
    const packed = this.views.main.culled;
    if (
      packed.hitPadding === (this.options.cullPadding ?? 0) &&
      packed.camera === camera &&
      packed.version === this.version &&
      packed.coordinateSystem === camera.coordinateSystem &&
      packed.reversedDepth ===
        (camera as { reversedDepth?: boolean }).reversedDepth &&
      !isShadowView(camera) &&
      packed.viewProjection.equals(viewProjection)
    )
      return true;
    return this.drawnIndices(camera, viewProjection, true) > 0;
  }

  private drawnIndices(
    camera: Camera,
    viewProjection: Matrix4,
    firstOnly: boolean,
  ) {
    if (!this.slots.size) return 0;
    _frustum.setFromProjectionMatrix(
      viewProjection,
      camera.coordinateSystem,
      (camera as { reversedDepth?: boolean }).reversedDepth,
    );
    // A shadow pass can still skip an entire bucket outside the exact
    // clip volume. Only its triangle tally includes the padded fringe.
    const shadow = isShadowView(camera);
    if (shadow && firstOnly) return this.intersectingIndices(true);
    const padding = shadow
      ? this.options.shadowCullPadding ?? 0
      : this.options.cullPadding ?? 0;
    if (padding > 0) {
      const view = shadow ? this.views.shadow : this.views.main;
      if (!view) return this.intersectingIndices(firstOnly, padding);
      const { culled, packedPlanes: packed } = view;
      const reuse =
        culled.padding === padding &&
        this.sameViewSource(culled, camera) &&
        coversView(packed, _frustum, this.turnBounds);
      for (let p = 0; p < 6; p++) {
        const plane = _frustum.planes[p];
        if (reuse && this.turnBounds) {
          const n = packed[p];
          plane.normal.set(n.x, n.y, n.z);
        }
        plane.constant = reuse ? packed[p].w : plane.constant + padding;
      }
    }
    return this.intersectingIndices(firstOnly);
  }

  // During preparation the camera planes are still unpadded. Expanding
  // each bound instead keeps those planes intact for the compute pass.
  private intersectingIndices(firstOnly: boolean, margin = 0) {
    const records = this.records.array as Float32Array;
    const flags = this.flags.array as Uint32Array;
    let indices = 0;
    for (const slot of this.slots.values()) {
      const at = slot.id * 4;
      if ((flags[at + 2] & DRAWN_BITS) !== DRAWN_BITS) continue;
      const r = slot.id * 8 + 4;
      _sphere.center.set(records[r], records[r + 1], records[r + 2]);
      const bound = records[r + 3];
      const box = this.options.tightBounds && bound >= 0;
      let pad = margin;
      if (firstOnly) {
        // The shader evaluates the six plane distances at f32 precision.
        // Allow for rounded planes and dot products at the sphere's world
        // coordinates. Keep a borderline draw even after a long journey.
        const { x, y, z } = _sphere.center;
        pad +=
          GPU_PLANE_EPSILON *
          (1 +
            Math.abs(x) +
            Math.abs(y) +
            Math.abs(z) +
            (box ? (3 * 255) / EXTENT_UNITS : Math.abs(bound)) +
            margin);
      }
      if (box) {
        const { x, y, z } = _sphere.center;
        if (!intersectsBox(x, y, z, bound, pad)) continue;
      } else {
        _sphere.radius = Math.abs(bound) + pad;
        if (!_frustum.intersectsSphere(_sphere)) continue;
      }
      indices += flags[at + 1];
      if (firstOnly) break;
    }
    return indices;
  }

  /**
   * The cull takes three or four dispatches. Dispatches in one pass see
   * each other's writes in order.
   *
   * `cull`: one thread a section tests its bounds against the view (and
   * whether it is shown and live), records the answer, lists the section
   * when it shows, and lists it as work when its copy in the list must
   * change: it shows without a current copy (none, or one older than its
   * indices by its stamp), or it holds a copy and no longer shows.
   *
   * `decide`: one thread picks the pack. Whole (forced, overflowed, more
   * holes than {@link MAX_HOLE_SHARE} of the list, or the list past
   * {@link MAX_FILL_SHARE} of its room with holes to win back): the list is
   * emptied, its epoch advanced, and the pack runs over the shown sections.
   * Incremental: the pack runs over the work alone. Else no pack.
   *
   * `pack`: one workgroup a listed section. A copy that must go is
   * overwritten with one index repeated (degenerate triangles, a hole); a
   * section that shows without a current copy is appended and the
   * workgroup copies its indices. An append past the room fills what part
   * of it fits with a hole and flags the overflow; the next cull repacks
   * whole. Standing still dispatches nothing; walking, only the sections
   * that changed.
   *
   * `finish`: one thread keeps the drawn length within the list and empties
   * the lists for the next cull. A compact bucket that reserves all its
   * appends can do this bookkeeping in `decide`.
   */
  private buildCull(
    view: CullView,
    sourceIndex = this.sourceIndex,
    packedIndex = view.packed,
  ): CullKernels {
    const capacity = this.flags.count;
    const room = packedIndex.count;
    const records = storage(this.records, "vec4", capacity * 2).toReadOnly();
    const flags = storage(this.flags, "uvec4", capacity).toReadOnly();
    const visibility = storage(view.visibility, "uint", capacity);
    const slots = storage(view.slots, "uvec4", capacity);
    // The work list, then the shown list, in one buffer.
    const lists = storage(view.lists, "uint", capacity * 2);
    const work = { element: (i: unknown) => lists.element(i as never) };
    const shown = {
      element: (i: unknown) =>
        lists.element((i as ReturnType<typeof uint>).add(capacity)),
    };
    const state = storage(view.state, "uint", STATE_WORDS).toAtomic();
    const packDispatch = storage(view.packDispatch, "uint", 3);
    const source = storage(sourceIndex, "uint", sourceIndex.count).toReadOnly();
    const supportsQuads = this.options.packQuadIndices;
    const packed = storage(packedIndex, "uint", room);
    const length = storage(view.args, "uint", 5).toAtomic();
    const planes =
      view.planes instanceof StorageBufferAttribute
        ? storage(view.planes, "vec4", 6).toReadOnly()
        : view.planes;
    const count = this.sectionCount;
    const isForced = view.isRepackForced;
    const tight = this.options.tightBounds;
    const checkRoom =
      tight ||
      supportsQuads ||
      (view === this.views.main
        ? (this.options.cullPadding ?? 0) > 0
        : (this.options.shadowCullPadding ?? 0) > 0);
    // One section appears at most once. Its slice of the source buffer
    // reserves all its indices, so a whole pack fits and the append sum is
    // at most room. Limit the shortcut to sizes where listed + append
    // cannot wrap a u32. checkRoom forces a whole pack before an overflow.
    const finishInDecide =
      this.options.compact && checkRoom && room <= 0x7fffffff;
    const word = (name: keyof typeof STATE) => state.element(STATE[name]);
    const clearCounts = () => {
      atomicStore(word("work"), uint(0));
      atomicStore(word("shown"), uint(0));
      if (checkRoom) atomicStore(word("append"), uint(0));
    };
    const INCREMENTAL = 1;
    const WHOLE = 2;

    const cull = (
      Fn(() => {
        const id = instanceIndex;
        If(id.lessThan(count), () => {
          const flag = flags.element(id);
          const bounds = records.element(id.mul(2).add(1));
          const extents = tight ? uint(abs(bounds.w)).toVar() : null;
          const half = extents
            ? vec3(
                float(extents.bitAnd(255)),
                float(extents.shiftRight(8).bitAnd(255)),
                float(extents.shiftRight(16)),
              )
                .mul(1 / EXTENT_UNITS)
                .toVar()
            : null;
          const isInside = flag.z.equal(DRAWN_BITS).toVar();
          for (let p = 0; p < 6; p++) {
            const plane = planes.element(p) as unknown as Vec4Node;
            const radius = half
              ? select(
                  bounds.w.lessThan(0),
                  bounds.w.negate(),
                  dot(abs(plane.xyz), half),
                )
              : bounds.w;
            If(
              dot(plane.xyz, vec3(bounds.xyz))
                .add(plane.w)
                .lessThan(radius.negate()),
              () => {
                isInside.assign(false);
              },
            );
          }
          visibility.element(id).assign(select(isInside, uint(1), uint(0)));
          If(isInside, () => {
            shown.element(atomicAdd(word("shown"), uint(1))).assign(id);
          });
          const slot = slots.element(id);
          const isHeld = slot.w.equal(atomicLoad(word("epoch")));
          const isCurrent = isHeld.and(slot.z.equal(flag.w));
          // Shows without a current copy, or holds a copy it must not.
          const mustAppend = isInside.and(isCurrent.not());
          if (checkRoom) {
            // A padded view can stay packed for many frames. A tight test
            // can turn a whole row on at a plane. Even with loose bounds,
            // compressed sources need their full decoded length reserved
            // so a fast turn never appends a partial list.
            If(mustAppend, () => {
              atomicAdd(word("append"), flag.y);
            });
          }
          const mustHole = isHeld.and(isInside.not());
          If(mustAppend.or(mustHole), () => {
            work.element(atomicAdd(word("work"), uint(1))).assign(id);
          });
        });
      })() as unknown as { computeKernel(workgroup: number[]): CullKernel }
    ).computeKernel([WORKGROUP]);

    const decide = (
      Fn(() => {
        const listed = atomicLoad(length.element(0));
        const holes = atomicLoad(word("holes"));
        const overflow = atomicLoad(word("overflow")).equal(1);
        const isWhole = isForced
          .equal(1)
          .or(
            checkRoom
              ? overflow.or(
                  listed.add(atomicLoad(word("append"))).greaterThan(room),
                )
              : overflow,
          )
          .or(holes.toFloat().greaterThan(listed.toFloat().mul(MAX_HOLE_SHARE)))
          // Close to the room with holes to win back: compact before an
          // append could overflow.
          .or(
            listed
              .toFloat()
              .greaterThan(room * MAX_FILL_SHARE)
              .and(holes.greaterThan(0)),
          );
        If(isWhole, () => {
          atomicStore(word("mode"), uint(WHOLE));
          atomicAdd(word("epoch"), uint(1));
          atomicStore(word("holes"), uint(0));
          atomicStore(word("overflow"), uint(0));
          atomicStore(length.element(0), uint(0));
          packDispatch.element(0).assign(atomicLoad(word("shown")));
        })
          .ElseIf(atomicLoad(word("work")).greaterThan(0), () => {
            atomicStore(word("mode"), uint(INCREMENTAL));
            packDispatch.element(0).assign(atomicLoad(word("work")));
          })
          .Else(() => {
            atomicStore(word("mode"), uint(0));
            packDispatch.element(0).assign(0);
          });
        // This single invocation has consumed the counts. The following
        // dispatch reads packDispatch, the mode and the list entries.
        // No workgroup in pack reads or writes these three counters.
        if (finishInDecide) clearCounts();
      })() as unknown as { computeKernel(workgroup: number[]): CullKernel }
    ).computeKernel([1]);
    decide.dispatchSize = 1;

    // Lane 0 decides for the section; the workgroup then writes. The
    // shared words: 0 copy (1 yes), 1 copy start, 2 copy length, 3 hole
    // start, 4 hole length, 5 the index a hole repeats, 6 copy source.
    const shared = workgroupArray("uint", 7) as unknown as {
      element(index: unknown): ReturnType<typeof uint>;
    };
    const pack = (
      Fn(() => {
        const lane = localId.x;
        If(lane.equal(0), () => {
          shared.element(uint(0)).assign(0);
          shared.element(uint(4)).assign(0);
          const mode = atomicLoad(word("mode"));
          const isWhole = mode.equal(WHOLE);
          const id = select(
            isWhole,
            shown.element(workgroupId.x),
            work.element(workgroupId.x),
          ).toVar();
          const epoch = atomicLoad(word("epoch"));
          const flag = flags.element(id);
          const slot = slots.element(id);
          const stamp = flag.w;
          const shows = visibility.element(id).equal(1);
          // After a whole repack's new epoch nothing is held.
          const isHeld = slot.w.equal(epoch);
          const isCurrent = isHeld.and(slot.z.equal(stamp));
          // A copy that must go: hidden, freed, or older than the
          // section's indices.
          If(isHeld.and(isCurrent.and(shows).not()), () => {
            shared.element(uint(3)).assign(slot.x);
            shared.element(uint(4)).assign(slot.y);
            shared.element(uint(5)).assign(packed.element(slot.x));
            atomicAdd(word("holes"), slot.y);
          });
          If(shows.and(isCurrent.not()), () => {
            const start = atomicAdd(length.element(0), flag.y);
            If(start.add(flag.y).lessThanEqual(room), () => {
              shared.element(uint(0)).assign(1);
              shared.element(uint(1)).assign(start);
              shared.element(uint(2)).assign(flag.y);
              shared.element(uint(6)).assign(flag.x);
              slots.element(id).assign(uvec4(start, flag.y, stamp, epoch));
            }).Else(() => {
              // Past the room: what fits becomes a hole, and the next
              // cull repacks whole.
              atomicStore(word("overflow"), uint(1));
              If(start.lessThan(room), () => {
                shared.element(uint(3)).assign(start);
                shared.element(uint(4)).assign(uint(room).sub(start));
                // Both formats start with the first rebased vertex.
                // Strip both tags before repeating it across the hole.
                const first = supportsQuads
                  ? source
                      .element(flag.x.bitAnd(ADDRESS_MASK))
                      .bitAnd(ADDRESS_MASK)
                  : source.element(flag.x);
                shared.element(uint(5)).assign(first);
              });
              slots.element(id).assign(uvec4(0, 0, 0, NOT_HELD));
            });
          }).ElseIf(shows.not(), () => {
            slots.element(id).assign(uvec4(0, 0, 0, NOT_HELD));
          });
        });
        workgroupBarrier();
        const holeLength = shared.element(uint(4));
        If(holeLength.greaterThan(0), () => {
          const holeStart = shared.element(uint(3));
          const repeated = shared.element(uint(5));
          Loop(
            {
              start: lane,
              end: holeLength,
              type: "uint",
              condition: "<",
              update: WORKGROUP,
            },
            ({ i }: { i: ReturnType<typeof uint> }) => {
              packed.element(holeStart.add(i)).assign(repeated);
            },
          );
        });
        If(shared.element(uint(0)).equal(1), () => {
          const start = shared.element(uint(1));
          const from = shared.element(uint(6));
          Loop(
            {
              start: lane,
              end: shared.element(uint(2)),
              type: "uint",
              condition: "<",
              update: WORKGROUP,
            },
            ({ i }: { i: ReturnType<typeof uint> }) => {
              const dst = packed.element(start.add(i));
              if (!supportsQuads) {
                dst.assign(source.element(from.add(i)));
                return;
              }
              // All lanes of this workgroup copy the same section.
              // Keep consecutive lanes on consecutive output words.
              If(from.greaterThanEqual(uint(QUAD_BIT)), () => {
                const face = from.bitAnd(ADDRESS_MASK).add(i.div(uint(6)));
                const word = source.element(face).toVar();
                const corners = select(
                  word.greaterThanEqual(uint(QUAD_BIT)),
                  uint(THROUGH_03),
                  uint(THROUGH_12),
                );
                const shift = i.mod(uint(6)).mul(uint(2));
                const offset = corners.shiftRight(shift).bitAnd(3);
                dst.assign(word.bitAnd(ADDRESS_MASK).add(offset));
              }).Else(() => {
                dst.assign(source.element(from.add(i)));
              });
            },
          );
        });
      })() as unknown as { computeKernel(workgroup: number[]): CullKernel }
    ).computeKernel([WORKGROUP]);
    pack.dispatchSize = view.packDispatch;

    if (finishInDecide) return { cull, decide, pack };
    const finish = (
      Fn(() => {
        If(atomicLoad(length.element(0)).greaterThan(room), () => {
          atomicStore(length.element(0), uint(room));
        });
        clearCounts();
      })() as unknown as { computeKernel(workgroup: number[]): CullKernel }
    ).computeKernel([1]);
    finish.dispatchSize = 1;

    return { cull, decide, pack, finish };
  }

  /** Whether the bucket's attributes are laid out (by a section or {@link adoptLayout}). */
  get hasLayout() {
    return this.attributes.size > 0;
  }

  /**
   * Lays the bucket's attributes out as `geometry`'s (a section, another
   * bucket's geometry, or a chunk stand-in), before any section of its own:
   * a bucket with no sections then draws with the pipelines its sections
   * will, so a load warmup can build them (the attributes' formats are a
   * pipeline's vertex layout). Every section the merge makes shares one
   * layout for quantized blocks; a fluid's float positions are another.
   */
  adoptLayout(geometry: BufferGeometry) {
    this.ensureAttributes(geometry);
  }

  /** The bucket's own attributes, shaped as the first section's. */
  private ensureAttributes(geometry: BufferGeometry) {
    if (this.attributes.size > 0) return;
    if (!this.sectionIds && !hasSpareLane(geometry)) this.allocateSectionIds();
    const capacity = this.vertexCapacity;
    for (const name of SECTION_ATTRIBUTES) {
      const source = geometry.getAttribute(name) as BufferAttribute | undefined;
      if (!source) continue;
      const ArrayType = (
        source.array as unknown as {
          constructor: new (n: number) => ArrayLike<number>;
        }
      ).constructor;
      const attribute = new BufferAttribute(
        new ArrayType(capacity * source.itemSize) as never,
        source.itemSize,
        source.normalized,
      );
      this.attributes.set(name, attribute);
      this.geometry.setAttribute(name, attribute);
    }
  }

  /**
   * Gives back the end of a slot whose section came back much smaller, the
   * section staying where it is. A chunk is often meshed first at the edge
   * of what is loaded, with faces its neighbours later cover: slots kept at
   * that first size held half as much again as their sections used.
   */
  private trim(slot: Slot, vertexCount: number, indexCount: number) {
    const fitted = slotSize(
      Math.max(vertexCount, Math.ceil(indexCount / INDEX_PER_VERTEX)),
    );
    if (fitted > slot.capacity * TRIM_BELOW) return;
    const freed = slot.capacity - fitted;
    slot.capacity = fitted;
    slot.tagged = Math.min(slot.tagged, fitted);
    this.free.give(slot.vertexStart + fitted, freed);
    this.pullEndBack();
  }

  /**
   * Room freed at the end is not held as free: the end comes back over it,
   * so a bucket whose sections leave stops asking for a larger size.
   */
  private pullEndBack() {
    const tail = this.free.takeEndingAt(this.vertexEnd);
    if (tail < 0) return;
    this.vertexEnd = tail;
    this.indexEnd = tail * INDEX_PER_VERTEX;
  }

  private allocate(
    vertexCount: number,
    indexCount: number,
    pack = false,
  ): Slot {
    const needed = Math.max(
      vertexCount,
      Math.ceil(indexCount / INDEX_PER_VERTEX),
    );
    // Leave no gap between new meshes. Four vertices keep every
    // attribute and the 6:4 index offset aligned. A mesh that outgrows
    // its first allocation gets the usual headroom for future edits.
    const capacity = pack ? Math.ceil(needed / 4) * 4 : slotSize(needed);
    const id = this.takeId();
    // From what sections have left, where any of it is large enough: the
    // end moves on (and the buffers grow) only when nothing freed holds it.
    let vertexStart = this.free.take(capacity);
    if (vertexStart < 0) {
      const indexRoom = capacity * INDEX_PER_VERTEX;
      if (
        this.vertexEnd + capacity > this.vertexCapacity ||
        this.indexEnd + indexRoom > this.sourceIndex.count
      ) {
        this.grow(this.vertexEnd + capacity);
      }
      vertexStart = this.vertexEnd;
      this.vertexEnd += capacity;
      this.indexEnd += indexRoom;
      this.prepareGrowth();
    }
    // A slot's indices sit as far along their buffer as its vertices along
    // theirs: both ends advance together, a slot at a time.
    return {
      id,
      vertexStart,
      capacity,
      vertexCount: 0,
      indexStart: vertexStart * INDEX_PER_VERTEX,
      indexCount: 0,
      indexLayout: -1,
      tagged: 0,
    };
  }

  /**
   * A record id for a new slot: the one freed longest ago, else the next
   * never used. The culls run a thread for every id made so far, so a freed
   * id goes round again before a new one is made.
   */
  private takeId(): number {
    if (this.freeIdHead < this.freeIds.length) {
      const id = this.freeIds[this.freeIdHead++];
      if (
        this.freeIdHead >= 1024 &&
        this.freeIdHead * 2 >= this.freeIds.length
      ) {
        this.freeIds.splice(0, this.freeIdHead);
        this.freeIdHead = 0;
      }
      return id;
    }
    if (this.nextId < this.flags.count) return this.nextId++;
    throw new Error(
      `[gpu-terrain] ${this.mesh.name}: ${this.flags.count} sections live at once`,
    );
  }

  /**
   * Room for `vertices` and more: the buffers half as large again, on a new
   * geometry (the old one's GPU buffers freed with it).
   *
   * What the bucket holds is carried across on the GPU where it can be
   * (`carryOnGpu`): each new buffer is made empty and the old one copied
   * into it there. The arrays are then only where a section's data waits
   * for its upload, so a new array starts empty too. Without that (no
   * renderer yet, or no buffer made for an attribute) the array is copied
   * and three uploads it whole when it next draws.
   *
   * Copying on the main thread was the frame in flight: a bucket of eight
   * million vertices grew in 15 ms of copies, then 35 to 45 ms of upload on
   * the frame after, each time a traveller's bucket filled.
   */
  private grow(vertices: number) {
    // carryOnGpu uploads edits to the old buffers before copying them.
    this.mergePendingUploads();
    // The size made ahead, when it holds what is asked for.
    const prepared =
      this.nextGrowth && this.nextGrowth.vertexCapacity >= vertices
        ? this.nextGrowth
        : null;
    this.nextGrowth = null;
    const vertexCapacity =
      prepared?.vertexCapacity ??
      Math.max(vertices, nextVertexCapacity(this.vertexCapacity));
    const indexCapacity = Math.ceil(vertexCapacity * INDEX_PER_VERTEX);
    const gpu = gpuBackendOf(this.renderer);
    const carried: Carried[] = [];
    const resized = <T extends BufferAttribute>(
      attribute: T,
      count: number,
      type: number,
      make: (array: ArrayLike<number> & { constructor: unknown }) => T,
    ) => {
      const Kind = attribute.array.constructor as new (n: number) => Uint8Array;
      const array = new Kind(count * attribute.itemSize);
      const next = make(array);
      if (gpu?.get(attribute).buffer) {
        carried.push({ from: attribute, to: next, type });
      } else {
        array.set(attribute.array as Uint8Array);
      }
      return next;
    };
    const geometry = unboundedGeometry();
    for (const [name, attribute] of this.attributes) {
      const next = resized(
        attribute,
        vertexCapacity,
        VERTEX_ATTRIBUTE,
        (array) =>
          new BufferAttribute(
            array as Uint8Array,
            attribute.itemSize,
            attribute.normalized,
          ),
      );
      this.attributes.set(name, next);
      geometry.setAttribute(name, next);
    }
    if (this.sectionIds) {
      this.sectionIds = resized(
        this.sectionIds,
        vertexCapacity,
        VERTEX_ATTRIBUTE,
        (array) => new BufferAttribute(array as Uint32Array, 1),
      );
      geometry.setAttribute("sectionId", this.sectionIds);
    }
    this.vertexCapacity = vertexCapacity;
    if (prepared) {
      const held = this.sourceIndex.array as Uint32Array;
      // Made ahead on the GPU alone (`reserveOnGpu`): its array starts here.
      const indices = new Uint32Array(prepared.sourceIndex.count);
      prepared.sourceIndex.array = indices;
      prepared.sourceIndex.clearUpdateRanges();
      if (gpu?.get(this.sourceIndex).buffer) {
        carried.push({
          from: this.sourceIndex,
          to: prepared.sourceIndex,
          type: STORAGE_ATTRIBUTE,
        });
      } else {
        // The size made ahead already has its GPU buffer (`prepareGrowth`
        // makes it), so an upload is no longer whole by default: three
        // writes only the update ranges when there are any, and the section
        // that set off this grow adds one before the frame uploads. Without
        // a range over the copy, every section held before the grow read
        // zeros on the GPU and drew as degenerate triangles (water vanished
        // as an ocean's bucket grew).
        indices.set(held);
        this.queueUpload(prepared.sourceIndex, 0, held.length);
      }
      this.sourceIndex = prepared.sourceIndex;
    } else {
      this.sourceIndex = resized(
        this.sourceIndex,
        indexCapacity,
        STORAGE_ATTRIBUTE,
        (array) => new StorageBufferAttribute(array as Uint32Array, 1),
      );
    }
    if (gpu && this.renderer) carryOnGpu(this.renderer, gpu, carried);
    // Each view packs into a list as long as the indices, read by a cull
    // over the new buffers: the one compiled ahead, else built anew (and
    // its packed list made an index again).
    for (const view of [this.views.main, this.views.shadow]) {
      if (!view) continue;
      const ready = prepared?.views.get(view);
      if (ready) {
        view.packed = ready.packed;
        // Its cull with it, unless the grow came before its pipelines (a
        // bucket filling faster than the GPU process compiles, as in a
        // load): the sections on screen must be culled this frame, so the
        // view builds a cull over the same buffers on first use, as a grow
        // with nothing made ahead does.
        view.kernels =
          ready.planes !== view.planes || aheadOf.has(ready.kernels)
            ? null
            : ready.kernels;
        view.isPackedIndexed = true;
        continue;
      }
      view.packed = new StorageBufferAttribute(
        new Uint32Array(indexCapacity),
        1,
      );
      view.kernels = null;
      view.isPackedIndexed = false;
    }
    const old = this.geometry;
    this.geometry = geometry;
    this.mesh.geometry = geometry;
    this.show(this.views.main);
    old.dispose();
    this.sectionsChanged();
    this.layout += 1;
    console.info(
      `[gpu-terrain] ${this.mesh.name}: grew to ${vertexCapacity} vertices`,
    );
  }

  /**
   * Keep the packed indices only if this section had no copy and needs
   * none in the dispatched view. A slot freed while visible makes that
   * view stale, so reusing its id cannot restore an obsolete index list.
   * The CPU's own prepass answers and the sibling sweep always expire.
   */
  private keepOutside(view: CullView, id: number) {
    const { culled, packedPlanes } = view;
    if (culled.version !== this.version || !(culled.padding > 0)) return;
    const records = this.records.array as Float32Array;
    const r = id * 8 + 4;
    const x = records[r];
    const y = records[r + 1];
    const z = records[r + 2];
    const word = records[r + 3];
    const box = this.options.tightBounds && word >= 0;
    // These are the bucket's last dispatched planes including padding.
    // A neighbour may since have changed the shared GPU plane buffer.
    for (let p = 0; p < 6; p++) {
      const plane = packedPlanes[p];
      const nx = Math.fround(plane.x);
      const ny = Math.fround(plane.y);
      const nz = Math.fround(plane.z);
      const w = Math.fround(plane.w);
      const support = box
        ? (Math.abs(nx) * (word & 255) +
            Math.abs(ny) * ((word >>> 8) & 255) +
            Math.abs(nz) * (word >>> 16)) / EXTENT_UNITS
        : Math.abs(word);
      const a = x * nx;
      const b = y * ny;
      const c = z * nz;
      // Require strict separation even with rounding of both shader
      // dots and the distance sum. Leave room for intermediate values.
      const scale =
        1 + Math.abs(a) + Math.abs(b) + Math.abs(c) + Math.abs(w) + support;
      if (
        Number.isFinite(Math.fround(scale * 4)) &&
        a + b + c + w + support < -GPU_PLANE_EPSILON * scale
      ) {
        culled.version = this.version + 1;
        // The last requested matrix may have borrowed the list through
        // a turn. Recheck coverage with the expanded bounds before use.
        culled.recheckCoverage = true;
        culled.hitPadding = undefined;
        return;
      }
    }
  }

  private sectionsChanged(id?: number) {
    if (id !== undefined && this.options.reuseOffscreenUpdates) {
      this.keepOutside(this.views.main, id);
      if (this.views.shadow) this.keepOutside(this.views.shadow, id);
    }
    this.version += 1;
    this.options.culls?.invalidateSweep();
  }

  /** Hides a slot and keeps its room (and id) for the next section of its size. */
  private release(slot: Slot) {
    const flags = this.flags.array as Uint32Array;
    flags[slot.id * 4 + 2] &= ~LIVE_BIT;
    this.queueUpload(this.flags, slot.id * 4 + 2, 1);
    this.sectionsChanged(slot.id);
    this.freeIds.push(slot.id);
    this.free.give(slot.vertexStart, slot.capacity);
    this.pullEndBack();
  }
}

/**
 * A world's GPU buckets, culled together: when one is about to draw for a
 * view, every bucket that does not already hold that view is culled in one
 * compute submission. One submission a bucket was ~20 a frame (each its own
 * command encoder and queue submit, ~10 µs of main thread apiece), several
 * of them the same view again. A bucket the pass does not draw is culled
 * too; on the GPU that is a few idle workgroups, and its own pass with that
 * view later finds it done.
 */
export class GpuTerrainCulls {
  private readonly buckets = new Set<GpuTerrainBucket>();
  private readonly uploads = new TerrainUploads();
  private borrowed?: GpuTerrainBucket[];
  private shadowRoots?: Object3D[];
  private usingRoots = false;

  // The sweep is only a hint about siblings. A requester always runs
  // prepareCull for itself, including material changes, queued reveals,
  // compilation completing between passes and draws by hidden stand-ins.
  private readonly sweep?: Matrix4;
  private lastRenderer?: Renderer;
  private lastCamera?: Camera;

  private readonly frustums?: Map<number, StorageBufferAttribute>;

  constructor(options: { reuseSweep?: boolean } = {}) {
    if (options.reuseSweep) {
      this.sweep = new Matrix4();
      this.frustums = new Map();
    }
  }

  /** @internal Store six planes in the existing compute bind group.
   * Share the main and shadow margins. Extra margins keep their private
   * uniforms, bounding the pool when buckets are replaced over time. */
  planesFor(padding: number) {
    if (!this.frustums) return;
    let planes = this.frustums.get(padding);
    if (!planes && this.frustums.size < 2) {
      planes = new StorageBufferAttribute(new Float32Array(24), 4);
      this.frustums.set(padding, planes);
    }
    return planes;
  }

  /** The next draw must prepare every visible bucket together again. */
  invalidateSweep() {
    this.lastCamera = undefined;
    this.lastRenderer = undefined;
  }

  /**
   * Report only owned leaves with no drawable section for this cascade.
   * Making a leaf invisible for the depth pass also avoids sibling cull
   * dispatches. A stand-in that borrows its geometry can still request
   * its own list. No main-camera visibility or packed list is changed.
   */
  forEachEmptyCaster(
    camera: Camera,
    limit: number,
    omit: (leaf: Object3D) => void,
  ) {
    if (!(limit >= 1 && Number.isFinite(limit))) return;
    _matrix.multiplyMatrices(
      camera.projectionMatrix,
      camera.matrixWorldInverse,
    );
    for (const bucket of this.buckets) {
      const leaf = bucket.mesh;
      if (
        leaf.visible &&
        !leaf.children.length &&
        leaf.userData.gpuTerrain === bucket &&
        !bucket.hasDrawnSection(camera, _matrix, limit)
      ) {
        omit(leaf);
      }
    }
  }

  /**
   * Select roots for a shadow pass with a bounded section prepass.
   * A leaf mesh can only speak for its own geometry. Always retain
   * parents, stand-ins and meshes outside this group. The returned
   * array is reused on the next selection or released by setSweepRoots(null).
   */
  selectShadowRoots(
    roots: readonly Object3D[],
    camera: Camera,
    limit: number,
  ): Object3D[] {
    const selected = (this.shadowRoots ??= []);
    selected.length = 0;
    const check = Number.isFinite(limit) && limit >= 1;
    if (check) {
      _matrix.multiplyMatrices(
        camera.projectionMatrix,
        camera.matrixWorldInverse,
      );
    }
    for (const root of roots) {
      const bucket = root.userData.gpuTerrain as GpuTerrainBucket | undefined;
      if (
        check &&
        bucket &&
        root.children.length === 0 &&
        bucket.mesh === root &&
        this.buckets.has(bucket) &&
        !bucket.hasDrawnSection(camera, _matrix, limit)
      ) {
        continue;
      }
      selected.push(root);
    }
    return selected;
  }

  /**
   * Scope the next sibling sweeps to a pass that borrows only these
   * scene roots. Descendants and stand-ins still prepare themselves on
   * request. Call with null in the pass's finally block to release them.
   */
  setSweepRoots(roots: readonly Object3D[] | null) {
    this.invalidateSweep();
    this.usingRoots = roots !== null;
    const selected = (this.borrowed ??= []);
    selected.length = 0;
    if (!roots) {
      if (this.shadowRoots) this.shadowRoots.length = 0;
      return;
    }
    for (const root of roots) {
      const bucket = root.userData.gpuTerrain as GpuTerrainBucket | undefined;
      if (bucket && this.buckets.has(bucket)) selected.push(bucket);
    }
  }

  /** The buckets culled together. */
  get members(): ReadonlySet<GpuTerrainBucket> {
    return this.buckets;
  }
  private readonly kernels: CullKernel[] = [];

  private readonly casterBuckets: GpuTerrainBucket[] = [];

  /**
   * Prepare a shadow view before its render pass opens. The depth pass
   * hides the buckets it excludes. A coloured shadow pass instead borrows
   * a list of roots while the other buckets remain visible in the world.
   * Packing those as well would evict their depth lists for another view.
   * A nested caster or stand-in can always request its own list at draw.
   */
  cullShadowCasters(
    renderer: Renderer,
    camera: Camera,
    roots?: readonly Object3D[],
  ) {
    if (!this.sweep || !this.buckets.size) return;
    if (!roots) {
      this.cullFor(renderer, camera);
      return;
    }
    const buckets = this.casterBuckets;
    for (const root of roots) {
      const bucket = root.userData.gpuTerrain as GpuTerrainBucket | undefined;
      if (bucket && this.buckets.has(bucket)) buckets.push(bucket);
    }
    try {
      this.cullFor(renderer, camera, undefined, 0, false, buckets);
    } finally {
      buckets.length = 0;
    }
  }

  add(bucket: GpuTerrainBucket) {
    this.buckets.add(bucket);
    this.invalidateSweep();
  }

  delete(bucket: GpuTerrainBucket) {
    this.buckets.delete(bucket);
    if (this.usingRoots && this.borrowed) {
      const index = this.borrowed.indexOf(bucket);
      if (index >= 0) this.borrowed.splice(index, 1);
    }
    this.invalidateSweep();
  }

  /** Triangles every bucket draws for `camera` (stats; see the bucket's). */
  countDrawnTriangles(camera: Camera) {
    _matrix.multiplyMatrices(
      camera.projectionMatrix,
      camera.matrixWorldInverse,
    );
    let triangles = 0;
    for (const bucket of this.buckets) {
      triangles += bucket.countDrawnTriangles(camera, _matrix);
    }
    return triangles;
  }

  /**
   * Culls every drawn bucket for `camera`'s view (and `requester`, drawn or
   * not: a stand-in may draw a hidden bucket's geometry). A bucket a pass
   * hides (fluids and glass from the shadow passes) is culled when it
   * draws, so it never makes a shadow list.
   */
  cullFor(
    renderer: Renderer,
    camera: Camera,
    requester?: GpuTerrainBucket,
    prepassLimit = 0,
    includeOpaque = false,
    shadowBuckets?: readonly GpuTerrainBucket[],
  ) {
    _matrix.multiplyMatrices(
      camera.projectionMatrix,
      camera.matrixWorldInverse,
    );
    // An explicit pre-pass always walks the set. Within the pass, avoid
    // doing the same walk once per depth, colour and blended draw.
    if (
      requester &&
      this.lastCamera === camera &&
      this.lastRenderer === renderer &&
      this.sweep?.equals(_matrix) &&
      this.buckets.has(requester)
    ) {
      const own = requester.prepareCull(
        renderer,
        camera,
        _matrix,
        0,
        false,
        false,
        this.uploads,
      );
      this.uploads.flush(renderer);
      if (own) renderer.compute(own as unknown as ComputeNode[]);
      return;
    }
    if (this.sweep) {
      this.lastCamera = camera;
      this.lastRenderer = renderer;
      this.sweep.copy(_matrix);
    }
    const kernels = this.kernels;
    kernels.length = 0;
    const selected =
      shadowBuckets ?? (this.usingRoots ? this.borrowed : undefined);
    for (const bucket of selected ?? this.buckets) {
      if (bucket !== requester && !bucket.mesh.visible) continue;
      const prepared = bucket.prepareCull(
        renderer,
        camera,
        _matrix,
        requester ? 0 : prepassLimit,
        includeOpaque,
        this.sweep !== undefined,
        this.uploads,
      );
      if (prepared) kernels.push(...prepared);
    }
    // A borrowed mesh can draw a hidden bucket's geometry. In that
    // case the requester isn't a root and still needs its own cull.
    if (
      selected &&
      requester &&
      this.buckets.has(requester) &&
      !selected.includes(requester)
    ) {
      const own = requester.prepareCull(
        renderer,
        camera,
        _matrix,
        0,
        false,
        false,
        this.uploads,
      );
      if (own) kernels.push(...own);
    }
    this.uploads.flush(renderer);
    if (kernels.length > 0)
      renderer.compute(kernels as unknown as ComputeNode[]);
    kernels.length = 0;
  }
}

/**
 * A bucket's sections by chunk and level, with the surface the world feeds
 * its region arenas through, so a bucket can be drawn either way.
 */
export class GpuTerrainArenas {
  private readonly levelsOf = new Map<string, Set<number>>();

  constructor(
    readonly bucket: GpuTerrainBucket,
    private readonly onMesh?: (mesh: Mesh, isAdded: boolean) => void,
    parent?: { add(mesh: Mesh): unknown },
  ) {
    parent?.add(bucket.mesh);
    onMesh?.(bucket.mesh, true);
  }

  setSectionGeometry(
    cx: number,
    cz: number,
    level: number,
    geometry: BufferGeometry,
    x: number,
    y: number,
    z: number,
  ) {
    this.bucket.setSectionGeometry(`${cx},${cz},${level}`, geometry, x, y, z);
    const chunk = `${cx},${cz}`;
    let levels = this.levelsOf.get(chunk);
    if (!levels) {
      levels = new Set();
      this.levelsOf.set(chunk, levels);
    }
    levels.add(level);
  }

  setSectionVisible(cx: number, cz: number, level: number, isVisible: boolean) {
    this.bucket.setSectionVisible(`${cx},${cz},${level}`, isVisible);
  }

  setSectionReveal(
    cx: number,
    cz: number,
    level: number,
    reveal: number,
    key = `${cx},${cz},${level}`,
  ) {
    return this.bucket.setSectionReveal(key, reveal);
  }

  clearSection(cx: number, cz: number, level: number) {
    this.bucket.clearSection(`${cx},${cz},${level}`);
    this.levelsOf.get(`${cx},${cz}`)?.delete(level);
  }

  clearChunk(cx: number, cz: number) {
    const chunk = `${cx},${cz}`;
    for (const level of this.levelsOf.get(chunk) ?? []) {
      this.bucket.clearSection(`${chunk},${level}`);
    }
    this.levelsOf.delete(chunk);
  }

  /** @internal Visit occupied sections when their material grouping changes. */
  forEachSection(visit: (cx: number, cz: number, level: number) => void) {
    for (const [chunk, levels] of this.levelsOf) {
      if (levels.size === 0) continue;
      const [cx, cz] = chunk.split(",").map(Number);
      for (const level of levels) visit(cx, cz, level);
    }
  }

  /** The bucket's one mesh: every pass culls it on the GPU for itself. */
  collectPagesIn(
    _minCx: number,
    _maxCx: number,
    _minCz: number,
    _maxCz: number,
    out: { push(mesh: Mesh): unknown },
  ) {
    out.push(this.bucket.mesh);
  }

  get stats() {
    return { regions: 1, pages: 1, sections: this.bucket.stats.sections };
  }

  dispose() {
    this.onMesh?.(this.bucket.mesh, false);
    this.bucket.mesh.removeFromParent();
    this.bucket.dispose();
  }
}
