import { protocol } from "@voxelize/protocol";
import * as fflate from "fflate";
import * as lz4 from "lz4js";

import type { VoxelScan, VoxelScanIndex } from "../intercept";

import { scanVoxelOffsets } from "./voxel-scan";

const { Message, Entity } = protocol;

const LZ4_FRAME_MAGIC = [0x04, 0x22, 0x4d, 0x18];
const ZLIB_MAGIC_0 = 0x78;
const ZLIB_MAGIC_1 = 0x9c;

function isLz4Frame(buffer: Uint8Array): boolean {
  return (
    buffer.length >= 4 &&
    buffer[0] === LZ4_FRAME_MAGIC[0] &&
    buffer[1] === LZ4_FRAME_MAGIC[1] &&
    buffer[2] === LZ4_FRAME_MAGIC[2] &&
    buffer[3] === LZ4_FRAME_MAGIC[3]
  );
}

function decompressLz4Block(data: Uint8Array): Uint8Array {
  if (data.length < 4) return new Uint8Array(0);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const uncompressedSize = view.getUint32(0, true);
  if (uncompressedSize === 0) return new Uint8Array(0);
  const compressedData = data.subarray(4);
  const result = new Uint8Array(uncompressedSize);
  lz4.decompressBlock(compressedData, result, 0, compressedData.length, 0);
  return result;
}

function decompressToUint32Array(
  data: Uint8Array,
  transferables: ArrayBuffer[],
): Uint32Array {
  if (!data || data.length === 0) return new Uint32Array(0);
  const bytes = decompressLz4Block(data);
  const result = new Uint32Array(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength / 4,
  );
  transferables.push(result.buffer as ArrayBuffer);
  return result;
}

function decompressToInt32Array(
  data: Uint8Array,
  transferables: ArrayBuffer[],
): Int32Array {
  if (!data || data.length === 0) return new Int32Array(0);
  const bytes = decompressLz4Block(data);
  const result = new Int32Array(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength / 4,
  );
  transferables.push(result.buffer as ArrayBuffer);
  return result;
}

function decompressToFloat32Array(
  data: Uint8Array,
  transferables: ArrayBuffer[],
): Float32Array {
  if (!data || data.length === 0) return new Float32Array(0);
  const bytes = decompressLz4Block(data);
  const result = new Float32Array(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength / 4,
  );
  transferables.push(result.buffer as ArrayBuffer);
  return result;
}

export function tryParseJSON(str: string): unknown {
  if (typeof str !== "string" || str.length === 0) return str;
  const firstChar = str.charCodeAt(0);
  if (firstChar !== 123 && firstChar !== 91 && firstChar !== 34) return str;
  try {
    return JSON.parse(str);
  } catch {
    return str;
  }
}

/**
 * A `json` payload at least this long (UTF-16 units) is handed to the main
 * thread still as a string instead of being parsed inside the decode worker.
 *
 * Structured-cloning a parsed object tree costs a serialize pass in the
 * worker plus a deserialize pass on the receiver — for the INIT packet
 * (~7 MB of block definitions) that is 3-4x the cost of one `JSON.parse`,
 * and the receiver-side half lands on the main thread anyway. A string
 * crosses the boundary as a memcpy, so the receiver pays exactly one parse.
 * Small payloads keep parsing in the worker where it is free.
 */
export const RAW_JSON_HANDOFF_MIN_LENGTH = 1 << 20;

/**
 * Parse a `json` field that {@link decodeMessage} deliberately left as a
 * string (see {@link RAW_JSON_HANDOFF_MIN_LENGTH}). Idempotent on already
 * parsed payloads.
 */
export function finishRawJson(message: Record<string, unknown>): void {
  if (typeof message.json === "string") {
    message.json = tryParseJSON(message.json);
  }
}

function deepParseJSON(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const parsed = tryParseJSON(value);
  if (parsed === value) return value;
  return deepParseJSON(parsed);
}

const MOTION_PROTOCOL_V1 = 1;
const MOTION_POSITION_SCALE = 512;
const MOTION_DIRECTION_SCALE = 512;
const MOTION_FLAG_IN_FLUID = 1 << 0;
const MOTION_FLAG_HAS_DIRECTION = 1 << 1;
const MOTION_FLAG_HAS_RIGID_BODY = 1 << 2;
const MOTION_FLAG_HAS_TARGET = 1 << 3;

type DecodedMotion = {
  position: [number, number, number];
  direction?: [number, number, number];
  rigidBody?: { isInFluid: boolean; fluidRatio: number };
  targetPosition?: [number, number, number];
};

type MotionBytesLike =
  | Uint8Array
  | ArrayBufferView
  | ArrayBuffer
  | number[]
  | null
  | undefined;

/**
 * Coerce whatever byte container the protobuf runtime hands us into a
 * Uint8Array. Depending on the environment (worker realms, Node Buffers,
 * JSON round-trips) the `motion` field may arrive as a different
 * ArrayBufferView, a raw ArrayBuffer, or a plain byte array — an
 * `instanceof Uint8Array` check silently drops all of those, which would
 * leave a compact-protocol client without any position stream.
 */
export function coerceMotionBytes(value: MotionBytesLike): Uint8Array | null {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (Array.isArray(value)) {
    return Uint8Array.from(value);
  }
  return null;
}

/**
 * Normalize an entity's wire `motion` field in place: coerce the byte
 * container, decode it, and FAIL SAFE — when the payload is absent, empty,
 * or undecodable, the field is removed entirely so the update degrades to
 * its metadata (or a keep-alive), never to an apply with a half-decoded or
 * missing position.
 */
export function normalizeEntityMotion(entity: Record<string, unknown>): void {
  const bytes = coerceMotionBytes(entity.motion as MotionBytesLike);
  const decoded = bytes && bytes.length > 0 ? decodeMotion(bytes) : undefined;
  if (decoded) {
    entity.motion = decoded;
  } else {
    delete entity.motion;
  }
}

/**
 * Decode a versioned compact motion payload (kept in byte-for-byte sync with
 * `server/world/replication/motion.rs`). Returns undefined for unknown
 * versions or truncated payloads, in which case the update degrades to a
 * keep-alive instead of corrupting entity state.
 */
export function decodeMotion(payload: Uint8Array): DecodedMotion | undefined {
  if (payload.length < 14) return undefined;
  const view = new DataView(
    payload.buffer,
    payload.byteOffset,
    payload.byteLength,
  );
  return readMotion(view, 0, view.byteLength);
}

function readPosition(
  view: DataView,
  offset: number,
): [number, number, number] {
  return [
    view.getInt32(offset, true) / MOTION_POSITION_SCALE,
    view.getInt32(offset + 4, true) / MOTION_POSITION_SCALE,
    view.getInt32(offset + 8, true) / MOTION_POSITION_SCALE,
  ];
}

/** Stop at this record's end, even when several poses share the view. */
function readMotion(
  view: DataView,
  start: number,
  end: number,
): DecodedMotion | undefined {
  if (end - start < 14 || view.getUint8(start) !== MOTION_PROTOCOL_V1) {
    return undefined;
  }
  const flags = view.getUint8(start + 1);
  const motion: DecodedMotion = { position: readPosition(view, start + 2) };
  let offset = start + 14;

  if (flags & MOTION_FLAG_HAS_DIRECTION) {
    if (offset + 6 > end) return undefined;
    motion.direction = [
      view.getInt16(offset, true) / MOTION_DIRECTION_SCALE,
      view.getInt16(offset + 2, true) / MOTION_DIRECTION_SCALE,
      view.getInt16(offset + 4, true) / MOTION_DIRECTION_SCALE,
    ];
    offset += 6;
  }

  if (flags & MOTION_FLAG_HAS_RIGID_BODY) {
    if (offset + 1 > end) return undefined;
    motion.rigidBody = {
      isInFluid: (flags & MOTION_FLAG_IN_FLUID) !== 0,
      fluidRatio: view.getUint8(offset) / 255,
    };
    offset += 1;
  }

  if (flags & MOTION_FLAG_HAS_TARGET) {
    if (offset + 12 > end) return undefined;
    motion.targetPosition = readPosition(view, offset);
  }

  return motion;
}

// A v1 pose occupies at most 33 bytes. Retain its actual length so a
// truncated record never reads padding as a valid position or direction.
const MOTION_SLOT = 1 + 33;
const MIN_BATCH_POSES = 8;

function motionBuffer(entities: Record<string, unknown>[]) {
  // Amortize the transfer across several poses. Legacy snapshots and
  // keep-alives need no extra buffer, even in a large packet.
  if (entities.length < MIN_BATCH_POSES) return null;
  let count = 0;
  for (let i = 0; i < entities.length; i++) {
    const bytes = entities[i].motion;
    if (!(bytes instanceof Uint8Array) || !bytes.length) continue;
    if (bytes.length >= MOTION_SLOT) continue;
    if (++count === MIN_BATCH_POSES) {
      return new Uint8Array(entities.length * MOTION_SLOT);
    }
  }
  return null;
}

/** Restore a worker's packed poses before any interceptor can see them. */
export function finishMotionBatch(message: Record<string, unknown>): void {
  const buffer = message.motionBatch as ArrayBuffer | undefined;
  if (!buffer) return;
  delete message.motionBatch;
  const view = new DataView(buffer);
  const entities = message.entities as Record<string, unknown>[];
  for (let i = 0; i < entities.length; i++) {
    const offset = i * MOTION_SLOT;
    const length = view.getUint8(offset);
    if (!length) continue;
    const motion = readMotion(view, offset + 1, offset + 1 + length);
    if (motion) entities[i].motion = motion;
  }
}

export function decodeMessage(
  buffer: Uint8Array,
  transferables: ArrayBuffer[],
  voxelScanIndex?: VoxelScanIndex,
  transferMotionBatches = false,
): Record<string, unknown> {
  if (isLz4Frame(buffer)) {
    buffer = lz4.decompress(buffer);
  } else if (buffer[0] === ZLIB_MAGIC_0 && buffer[1] === ZLIB_MAGIC_1) {
    buffer = fflate.unzlibSync(buffer);
  }

  const message = Message.toObject(Message.decode(buffer), {
    defaults: true,
    longs: Number,
  }) as Record<string, unknown>;
  message.type = Message.Type[message.type as number];

  if (
    message.json &&
    (message.json as string).length < RAW_JSON_HANDOFF_MIN_LENGTH
  ) {
    message.json = tryParseJSON(message.json as string);
  }

  const entities = message.entities as
    | Array<Record<string, unknown>>
    | undefined;
  if (entities && entities.length > 0) {
    const batch =
      transferMotionBatches && message.type === "ENTITY"
        ? motionBuffer(entities)
        : null;
    for (let i = 0; i < entities.length; i++) {
      const entity = entities[i];
      if (entity.metadata) {
        const parsed = tryParseJSON(entity.metadata as string) as Record<
          string,
          unknown
        >;
        entity.metadata = parsed;
        if (parsed && typeof parsed === "object" && parsed.json) {
          parsed.json = deepParseJSON(parsed.json);
        }
      }
      const bytes = entity.motion;
      if (batch && bytes instanceof Uint8Array && bytes.length < MOTION_SLOT) {
        const offset = i * MOTION_SLOT;
        batch[offset] = bytes.length;
        batch.set(bytes, offset + 1);
        delete entity.motion;
      } else {
        normalizeEntityMotion(entity);
      }
      entity.operation = Entity.Operation[entity.operation as number];
    }
    if (batch) {
      message.motionBatch = batch.buffer;
      transferables.push(batch.buffer);
    }
  }

  const peers = message.peers as Array<Record<string, unknown>> | undefined;
  if (peers && peers.length > 0) {
    for (let i = 0; i < peers.length; i++) {
      const peer = peers[i];
      if (peer.metadata) {
        peer.metadata = tryParseJSON(peer.metadata as string);
      }
    }
  }

  const events = message.events as Array<Record<string, unknown>> | undefined;
  if (events && events.length > 0) {
    for (let i = 0; i < events.length; i++) {
      const event = events[i];
      if (event.payload) {
        event.payload = deepParseJSON(event.payload);
      }
    }
  }

  const chunks = message.chunks as Array<Record<string, unknown>> | undefined;
  if (chunks && chunks.length > 0) {
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];

      if (chunk.lights) {
        chunk.lights = decompressToUint32Array(
          chunk.lights as Uint8Array,
          transferables,
        );
      }
      if (chunk.voxels) {
        const voxels = decompressToUint32Array(
          chunk.voxels as Uint8Array,
          transferables,
        );
        chunk.voxels = voxels;
        if (voxelScanIndex && message.type === "LOAD") {
          const offsets = scanVoxelOffsets(voxels, voxelScanIndex);
          if (offsets) {
            // Structured clone preserves both references to this single
            // voxel view. It lets a merged payload reject a stale hint.
            chunk.voxelScan = {
              revision: voxelScanIndex.revision,
              offsets,
              voxels,
            } satisfies VoxelScan;
            transferables.push(offsets.buffer as ArrayBuffer);
          }
        }
      }

      const meshes = chunk.meshes as Array<Record<string, unknown>> | undefined;
      if (meshes) {
        for (let j = 0; j < meshes.length; j++) {
          const geometries = meshes[j].geometries as
            | Array<Record<string, unknown>>
            | undefined;
          if (geometries) {
            for (let k = 0; k < geometries.length; k++) {
              const geo = geometries[k];
              if (geo) {
                if (geo.indices) {
                  const decompressedI32 = decompressToInt32Array(
                    geo.indices as Uint8Array,
                    [],
                  );
                  // Dense geometries (e.g. hand-authored canopies) exceed
                  // 65535 vertices per chunk; Uint16 silently wraps those
                  // indices and tears wedge-shaped holes through the mesh.
                  let maxIndex = 0;
                  for (let idx = 0; idx < decompressedI32.length; idx++) {
                    if (decompressedI32[idx] > maxIndex) {
                      maxIndex = decompressedI32[idx];
                    }
                  }
                  const indices =
                    maxIndex > 65535
                      ? new Uint32Array(decompressedI32.length)
                      : new Uint16Array(decompressedI32.length);
                  for (let idx = 0; idx < decompressedI32.length; idx++) {
                    indices[idx] = decompressedI32[idx];
                  }
                  geo.indices = indices;
                  transferables.push(indices.buffer as ArrayBuffer);
                }
                if (geo.lights) {
                  geo.lights = decompressToInt32Array(
                    geo.lights as Uint8Array,
                    transferables,
                  );
                }
                if (geo.positions) {
                  geo.positions = decompressToFloat32Array(
                    geo.positions as Uint8Array,
                    transferables,
                  );
                }
                if (geo.uvs) {
                  geo.uvs = decompressToFloat32Array(
                    geo.uvs as Uint8Array,
                    transferables,
                  );
                }
              }
            }
          }
        }
      }
    }
  }

  return message;
}

/**
 * Decode every packet of a job on its own. A packet that will not decode
 * comes back as `null` in its slot (and goes to `onError`), so the packets
 * beside it still arrive: one garbled packet used to throw the whole job,
 * and once its retries ran out every chunk in that job was lost with it.
 */
export function decodeMessages(
  buffers: Array<ArrayBuffer | Uint8Array>,
  transferables: ArrayBuffer[],
  onError?: (error: unknown, buffer: Uint8Array) => void,
  voxelScanIndex?: VoxelScanIndex,
  transferMotionBatches = false,
): Array<Record<string, unknown> | null> {
  return buffers.map((buffer) => {
    const view = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    try {
      return decodeMessage(
        view,
        transferables,
        voxelScanIndex,
        transferMotionBatches,
      );
    } catch (error) {
      onError?.(error, view);
      return null;
    }
  });
}
