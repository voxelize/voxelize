import { describe, expect, it } from "vitest";

import { meshTransferBuffers, type PackedGeometry } from "./mesh-transfer";

const keys = [
  "indices",
  "lights",
  "lightTwist",
  "positions",
  "uvs",
  "normals",
] as const;

function piece(floats = false): PackedGeometry {
  const positions = floats
    ? new Float32Array([1, -0, 3])
    : new Uint16Array([555, 1, 0, 65535, 555]).subarray(1, 4);
  // A noncanonical NaN makes a float conversion visible.
  if (floats) new Uint32Array(positions.buffer)[2] = 0x7fc00042;
  return {
    voxel: floats ? 2 : 1,
    at: [2, 4, 1],
    faceName: "top",
    positions,
    uvs: floats ? new Float32Array([0.5, 1]) : new Uint16Array([0, 65535]),
    normals: floats
      ? new Float32Array([0, -1, 0])
      : new Int8Array([0, -127, 0]),
    indices: floats
      ? new Uint32Array([0, 65536, 2])
      : new Uint16Array([0, 1, 2]),
    lights: new Int32Array([-123456]),
    lightTwist: new Uint8Array([0, 1, 128, 255]),
    bsCenter: [1, 2, 3],
    bsRadius: 5,
  };
}

function bytes(view: ArrayBufferView) {
  return [...new Uint8Array(view.buffer, view.byteOffset, view.byteLength)];
}

describe("chunk mesh worker replies", () => {
  it("keeps the original six buffers by default", () => {
    const g = piece();
    const original = keys.map((key) => g[key].buffer);
    const buffers = meshTransferBuffers([g]);
    expect(buffers).toHaveLength(6);
    buffers.forEach((buffer, i) => expect(buffer).toBe(original[i]));
    expect(meshTransferBuffers([], true)).toEqual([]);
  });

  it("transfers each small surface independently without changing a byte", () => {
    const expected = [piece(), piece(true)];
    const geometries = [piece(), piece(true)];
    const transfer = meshTransferBuffers(geometries, true);
    expect(transfer).toHaveLength(2);
    const reply = structuredClone({ geometries }, { transfer });
    expect(transfer.every((b) => b.byteLength === 0)).toBe(true);
    const [a, b] = reply.geometries;
    expect(a.positions.buffer).not.toBe(b.positions.buffer);
    reply.geometries.forEach((g, i) => {
      expect(g).toEqual(expected[i]);
      let next = 0;
      for (const key of keys) {
        const view = g[key];
        expect(view.buffer).toBe(g.positions.buffer);
        expect(view.byteOffset % 4).toBe(0);
        expect(view.byteOffset).toBeGreaterThanOrEqual(next);
        expect(view.constructor.name).toBe(expected[i][key].constructor.name);
        expect(bytes(view)).toEqual(bytes(expected[i][key]));
        next = view.byteOffset + view.byteLength;
      }
    });
  });

  it("leaves unknown layouts and oversized channels alone in a mixed reply", () => {
    const large = piece();
    large.positions = new Uint16Array(16384);
    const mixed = piece();
    mixed.normals = new Float32Array(3);
    const original = [large, mixed].map((g) => keys.map((k) => g[k]));
    const buffers = meshTransferBuffers([large, piece(), mixed], true);
    expect(buffers).toHaveLength(13);
    [large, mixed].forEach((g, i) => {
      keys.forEach((k, j) => {
        expect(g[k]).toBe(original[i][j]);
        expect(buffers[i * 7 + j]).toBe(g[k].buffer);
      });
    });
  });

  it("accounts for padding at the 32 KiB limit and allows empty views", () => {
    const exact = piece();
    exact.normals = new Int8Array(0);
    // Index 8, light 4, twist 4 and UV 4 leave 32,748 bytes.
    exact.positions = new Uint16Array(16374);
    const over = piece();
    over.normals = new Int8Array(0);
    over.positions = new Uint16Array(16375);
    const buffers = meshTransferBuffers([exact, over], true);
    expect(buffers).toHaveLength(7);
    expect(buffers[0].byteLength).toBe(32768);
    expect(exact.normals.byteOffset).toBe(32768);
    expect(over.positions.byteOffset).toBe(0);
  });
});
