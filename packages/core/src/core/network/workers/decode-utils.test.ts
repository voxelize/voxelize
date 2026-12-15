import { protocol } from "@voxelize/protocol";
import { zlibSync } from "fflate";
import { describe, expect, it } from "vitest";

import {
  coerceMotionBytes,
  decodeMessages,
  decodeMotion,
  finishMotionBatch,
  normalizeEntityMotion,
} from "./decode-utils";

const FLAG_IN_FLUID = 1 << 0;
const FLAG_HAS_DIRECTION = 1 << 1;
const FLAG_HAS_RIGID_BODY = 1 << 2;
const FLAG_HAS_TARGET = 1 << 3;

type MotionFields = {
  position: [number, number, number];
  direction?: [number, number, number];
  rigidBody?: { isInFluid: boolean; fluidRatio: number };
  targetPosition?: [number, number, number];
};

// Mirrors the encoder in server/world/replication/motion.rs so the layout
// contract is pinned from both sides of the wire.
function encodeMotion(fields: MotionFields): Uint8Array {
  let flags = 0;
  if (fields.direction) flags |= FLAG_HAS_DIRECTION;
  if (fields.rigidBody) {
    flags |= FLAG_HAS_RIGID_BODY;
    if (fields.rigidBody.isInFluid) flags |= FLAG_IN_FLUID;
  }
  if (fields.targetPosition) flags |= FLAG_HAS_TARGET;

  const buffer = new ArrayBuffer(33);
  const view = new DataView(buffer);
  view.setUint8(0, 1);
  view.setUint8(1, flags);
  let offset = 2;
  for (const component of fields.position) {
    view.setInt32(offset, Math.round(component * 512), true);
    offset += 4;
  }
  if (fields.direction) {
    for (const component of fields.direction) {
      view.setInt16(offset, Math.round(component * 512), true);
      offset += 2;
    }
  }
  if (fields.rigidBody) {
    view.setUint8(offset, Math.round(fields.rigidBody.fluidRatio * 255));
    offset += 1;
  }
  if (fields.targetPosition) {
    for (const component of fields.targetPosition) {
      view.setInt32(offset, Math.round(component * 512), true);
      offset += 4;
    }
  }
  return new Uint8Array(buffer, 0, offset);
}

describe("decodeMotion", () => {
  it("decodes a full motion payload within quantization error", () => {
    const decoded = decodeMotion(
      encodeMotion({
        position: [123.456, -78.901, 0.001],
        direction: [0.267, -0.535, 0.802],
        rigidBody: { isInFluid: true, fluidRatio: 0.37 },
        targetPosition: [-1000.25, 87.5, 4321],
      }),
    );

    expect(decoded).toBeDefined();
    const motion = decoded!;
    expect(motion.position[0]).toBeCloseTo(123.456, 2);
    expect(motion.position[1]).toBeCloseTo(-78.901, 2);
    expect(motion.direction![2]).toBeCloseTo(0.802, 2);
    expect(motion.rigidBody).toMatchObject({ isInFluid: true });
    expect(motion.rigidBody!.fluidRatio).toBeCloseTo(0.37, 2);
    expect(motion.targetPosition![0]).toBeCloseTo(-1000.25, 2);
  });

  it("decodes a position-only payload without optional fields", () => {
    const decoded = decodeMotion(encodeMotion({ position: [1, 2, 3] }));

    expect(decoded).toBeDefined();
    expect(decoded!.position).toEqual([1, 2, 3]);
    expect(decoded!.direction).toBeUndefined();
    expect(decoded!.rigidBody).toBeUndefined();
    expect(decoded!.targetPosition).toBeUndefined();
  });

  it("rejects unknown versions and truncated payloads", () => {
    const payload = encodeMotion({ position: [1, 2, 3] });

    const wrongVersion = new Uint8Array(payload);
    wrongVersion[0] = 99;
    expect(decodeMotion(wrongVersion)).toBeUndefined();

    expect(decodeMotion(payload.subarray(0, 10))).toBeUndefined();

    const truncatedTarget = encodeMotion({
      position: [1, 2, 3],
      targetPosition: [4, 5, 6],
    }).subarray(0, 20);
    expect(decodeMotion(truncatedTarget)).toBeUndefined();
  });
});

describe("coerceMotionBytes", () => {
  it("accepts any ArrayBufferView, ArrayBuffer, or plain byte array", () => {
    const payload = encodeMotion({ position: [1, 2, 3] });

    expect(coerceMotionBytes(payload)).toBe(payload);

    // A different view type over the same bytes, at a nonzero offset.
    const padded = new Uint8Array(payload.length + 4);
    padded.set(payload, 4);
    const view = new DataView(padded.buffer, 4, payload.length);
    expect(Array.from(coerceMotionBytes(view) ?? [])).toEqual(
      Array.from(payload),
    );

    const copy = payload.buffer.slice(
      payload.byteOffset,
      payload.byteOffset + payload.byteLength,
    ) as ArrayBuffer;
    expect(Array.from(coerceMotionBytes(copy) ?? [])).toEqual(
      Array.from(payload),
    );

    expect(Array.from(coerceMotionBytes(Array.from(payload)) ?? [])).toEqual(
      Array.from(payload),
    );
  });

  it("returns null for non-byte-like values", () => {
    expect(coerceMotionBytes(null)).toBeNull();
    expect(coerceMotionBytes(undefined)).toBeNull();
  });
});

describe("normalizeEntityMotion", () => {
  it("decodes motion delivered as a non-Uint8Array view", () => {
    const payload = encodeMotion({ position: [4, 5, 6] });
    const entity: Record<string, unknown> = {
      motion: new DataView(
        payload.buffer,
        payload.byteOffset,
        payload.byteLength,
      ),
    };

    normalizeEntityMotion(entity);

    expect(entity.motion).toMatchObject({ position: [4, 5, 6] });
  });

  it("fails safe on undecodable motion so no update applies a missing position", () => {
    const corrupt = encodeMotion({ position: [1, 2, 3] });
    corrupt[0] = 99;
    const entity: Record<string, unknown> = {
      motion: corrupt,
      metadata: { name: "keeper" },
    };

    normalizeEntityMotion(entity);

    // The motion field is removed outright — the update degrades to its
    // metadata (or a keep-alive), never an apply with a half-decoded or
    // absent position.
    expect("motion" in entity).toBe(false);
    expect(entity.metadata).toEqual({ name: "keeper" });

    const empty: Record<string, unknown> = { motion: new Uint8Array(0) };
    normalizeEntityMotion(empty);
    expect("motion" in empty).toBe(false);

    const absent: Record<string, unknown> = {};
    normalizeEntityMotion(absent);
    expect("motion" in absent).toBe(false);
  });
});

describe("decodeMessages", () => {
  const encoded = (text: string) =>
    protocol.Message.encode(
      protocol.Message.create({ type: protocol.Message.Type.EVENT, text }),
    ).finish();

  /**
   * What the client handed the decoder when the server fragmented an RTC
   * message twice: an inner fragment (flag, total, index) whose payload is
   * the start of an lz4 frame.
   */
  const innerFragment = () => {
    const bytes = new Uint8Array(9 + 8);
    const view = new DataView(bytes.buffer);
    view.setUint8(0, 1);
    view.setUint32(1, 3, true);
    view.setUint32(5, 0, true);
    bytes.set([0x04, 0x22, 0x4d, 0x18, 0x64, 0x40, 0xa7, 0x00], 9);
    return bytes;
  };

  it("decodes each packet on its own, a garbled one coming back null", () => {
    const errors: string[] = [];
    const messages = decodeMessages(
      [encoded("a"), innerFragment(), new Uint8Array(encoded("b")).buffer],
      [],
      (error) => errors.push(String(error)),
    );

    expect(messages.map((message) => message?.text ?? null)).toEqual([
      "a",
      null,
      "b",
    ]);
    expect(errors).toEqual([
      expect.stringContaining("invalid wire type 4 at offset 10"),
    ]);
  });
});

describe("transferMotionBatches", () => {
  const { Entity, Message } = protocol;
  const packet = (entities: protocol.IEntity[], tick: number) =>
    Message.encode(
      Message.create({ type: Message.Type.ENTITY, tick, entities }),
    ).finish();
  const walkers = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      operation: Entity.Operation.UPDATE,
      id: String(i),
      type: "walker",
      motion: encodeMotion({ position: [-i, 4, i + 0.5] }),
    }));

  it("restores poses beside metadata, lifecycle and bad records", () => {
    const full = encodeMotion({
      position: [-10, 2, 0.5],
      direction: [0.25, -0.125, 1],
      rigidBody: { isInFluid: true, fluidRatio: 0.7 },
      targetPosition: [11, 2, -30],
    });
    const future = full.slice();
    future[0] = 42;
    const longer = new Uint8Array(full.length + 1);
    longer.set(full);
    const sample = (motion: Uint8Array, id: string) => ({
      operation: Entity.Operation.UPDATE,
      id,
      type: "walker",
      motion,
      metadata: '{"step":3}',
    });
    const mixed = packet(
      [
        sample(full, "full"),
        { operation: Entity.Operation.DELETE, id: "departed" },
        sample(full.subarray(0, 32), "truncated"),
        sample(future, "future"),
        sample(new Uint8Array(0), "empty"),
        sample(longer, "longer"),
        ...walkers(8),
      ],
      31,
    );
    const packets = [
      zlibSync(mixed),
      new Uint8Array([0xff]),
      packet(walkers(8), 32),
    ];
    const reference = decodeMessages(packets, []);
    const transfer: ArrayBuffer[] = [];
    const decoded = decodeMessages(
      packets,
      transfer,
      undefined,
      undefined,
      true,
    );
    expect(transfer).toHaveLength(2);
    const staged = decoded[0]!.entities as Record<string, unknown>[];
    expect(staged[0]).not.toHaveProperty("motion");
    expect(staged[0].metadata).toEqual({ step: 3 });
    expect(decoded[1]).toBeNull();
    const received = structuredClone(decoded, { transfer });
    expect(transfer[0].byteLength).toBe(0);
    for (const slot of received) {
      if (slot) finishMotionBatch(slot);
    }
    expect(received).toEqual(reference);
    const entities = received[0]!.entities as Record<string, unknown>[];
    expect(entities[0].motion).toEqual(decodeMotion(full));
    for (const i of [1, 2, 3, 4]) {
      expect(entities[i]).not.toHaveProperty("motion");
    }
    expect(entities[5].motion).toEqual(decodeMotion(full));
  });

  it("leaves small, metadata-only and default jobs alone", () => {
    const snapshots = walkers(20).map(({ id, type }) => ({
      operation: Entity.Operation.CREATE,
      id,
      type,
      metadata: '{"position":[1,2,3]}',
    }));
    const packets = [packet(snapshots, 1), packet(walkers(7), 2)];
    const transfer: ArrayBuffer[] = [];
    const decoded = decodeMessages(
      packets,
      transfer,
      undefined,
      undefined,
      true,
    );
    expect(decoded).toEqual(decodeMessages(packets, []));
    const [plain] = decodeMessages([packet(walkers(12), 3)], transfer);
    expect(plain).not.toHaveProperty("motionBatch");
    expect(transfer).toHaveLength(0);
  });
});

describe("decodeMessages: voice", () => {
  it("hands a VOICE message's frames on with their bytes and counters", () => {
    const { Message } = protocol;
    const packet = Message.encode(
      Message.create({
        type: Message.Type.VOICE,
        voices: [
          {
            sender: "ann",
            seq: 4_000_000_000,
            data: new Uint8Array([9, 8, 7]),
          },
          { sender: "ann", seq: 1, data: new Uint8Array(0), end: true },
        ],
      }),
    ).finish();

    const [message] = decodeMessages([packet], []);

    expect(message?.type).toBe("VOICE");
    const voices = message?.voices as Array<{
      sender: string;
      seq: number;
      data: Uint8Array;
      end: boolean;
    }>;
    expect(voices).toHaveLength(2);
    expect(voices[0].sender).toBe("ann");
    // Past 2^31: the counter is unsigned on both ends.
    expect(voices[0].seq).toBe(4_000_000_000);
    expect(Array.from(voices[0].data)).toEqual([9, 8, 7]);
    expect(voices[0].end).toBe(false);
    expect(voices[1].end).toBe(true);
    expect(voices[1].data.byteLength).toBe(0);
  });

  it("reads a client's voice state as the JSON of a frameless VOICE message", () => {
    const { Message } = protocol;
    const packet = Message.encode(
      Message.create({
        type: Message.Type.VOICE,
        json: JSON.stringify({ mic: "live", deafened: false, ignored: [] }),
      }),
    ).finish();

    const [message] = decodeMessages([packet], []);

    expect(message?.type).toBe("VOICE");
    expect(message?.json).toEqual({
      mic: "live",
      deafened: false,
      ignored: [],
    });
    expect(message?.voices).toEqual([]);
  });
});
