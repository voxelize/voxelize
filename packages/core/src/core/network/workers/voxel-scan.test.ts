import { protocol } from "@voxelize/protocol";
import { describe, expect, it } from "vitest";

import type { VoxelScan } from "../intercept";

import { decodeMessages } from "./decode-utils";
import { scanVoxelOffsets } from "./voxel-scan";

const { Message } = protocol;
const index = { ids: Uint16Array.of(9, 65535), volume: 16, revision: 11 };

// A short LZ4 block made of a single literal run, prefixed with the
// uncompressed length as on the wire.
const chunk = (words: Uint32Array) => {
  const voxels = new Uint8Array(6 + words.byteLength);
  new DataView(voxels.buffer).setUint32(0, words.byteLength, true);
  voxels.set([0xf0, words.byteLength - 15], 4);
  voxels.set(new Uint8Array(words.buffer), 6);
  return { voxels };
};

const packet = (type: protocol.Message.Type) => {
  const words = new Uint32Array(index.volume);
  words[0] = 0x20200009;
  words[15] = 0xef02ffff;
  return Message.encode(
    Message.create({
      type,
      chunks: [
        chunk(words),
        chunk(new Uint32Array(index.volume)),
        chunk(new Uint32Array(8)),
        chunk(new Uint32Array(index.volume).fill(9)),
        {},
      ],
    }),
  ).finish();
};

describe("worker voxel scan", () => {
  it("transfers sparse offsets, including empty results, alongside the original words", () => {
    const transfer: ArrayBuffer[] = [];
    const decoded = decodeMessages(
      [packet(Message.Type.LOAD)],
      transfer,
      undefined,
      index,
    );
    const [message] = structuredClone(decoded, { transfer });
    const [sparse, empty, partial, dense, absent] = message!.chunks as Array<{
      voxels: Uint32Array;
      voxelScan?: VoxelScan;
    }>;
    expect(transfer).toHaveLength(6);
    expect(sparse.voxelScan?.revision).toBe(11);
    expect(sparse.voxelScan?.offsets).toEqual(Uint32Array.of(0, 15));
    expect(sparse.voxelScan?.voxels).toBe(sparse.voxels);
    expect(empty.voxelScan?.offsets).toEqual(new Uint32Array(0));
    for (const column of [partial, dense, absent]) {
      expect(column.voxelScan).toBeUndefined();
    }
  });

  it("leaves updates and default jobs unchanged", () => {
    const [update] = decodeMessages(
      [packet(Message.Type.UPDATE)],
      [],
      undefined,
      index,
    );
    const [load] = decodeMessages([packet(Message.Type.LOAD)], []);
    for (const message of [update, load]) {
      for (const column of message!.chunks as unknown[]) {
        expect(column).not.toHaveProperty("voxelScan");
      }
    }
  });

  it("transfers distinct display offsets in one pass, including empty results", () => {
    const transfer: ArrayBuffer[] = [];
    const decoded = decodeMessages(
      [packet(Message.Type.LOAD)],
      transfer,
      undefined,
      {
        ...index,
        revision: 13,
        ids: Uint16Array.of(9),
        displayIds: Uint16Array.of(65535),
      },
    );
    const [message] = structuredClone(decoded, { transfer });
    const [sparse, empty, partial] = message!.chunks as Array<{
      voxels: Uint32Array;
      voxelScan?: VoxelScan;
    }>;
    expect(transfer).toHaveLength(8);
    expect(sparse.voxelScan?.voxels).toBe(sparse.voxels);
    expect(sparse.voxelScan?.offsets).toEqual(Uint32Array.of(0));
    expect(sparse.voxelScan?.displayOffsets).toEqual(Uint32Array.of(15));
    expect(empty.voxelScan?.displayOffsets).toEqual(new Uint32Array());
    expect(partial.voxelScan).toBeUndefined();
  });

  it("allows overlap and drops a dense display list without losing light offsets", () => {
    const words = new Uint32Array(32);
    const both = {
      ...index,
      volume: words.length,
      displayIds: Uint16Array.of(9, 3),
      revision: 14,
    };
    words[1] = 3;
    words[7] = 9;
    words[28] = 3;
    const sparse = scanVoxelOffsets(words, both);
    expect(sparse?.offsets).toEqual(Uint32Array.of(7));
    expect(sparse?.displayOffsets).toEqual(Uint32Array.of(1, 7, 28));
    words[31] = 3;
    const dense = scanVoxelOffsets(words, both);
    expect(dense?.offsets).toEqual(Uint32Array.of(7));
    expect(dense?.displayOffsets).toBeUndefined();
    const only = { ...both, ids: new Uint16Array(), revision: 15 };
    expect(scanVoxelOffsets(words, only)?.displayOffsets).toEqual(
      Uint32Array.of(1, 7, 28, 31),
    );
  });

  it("drops old IDs on a registry change and keeps offsets wider than 16 bits", () => {
    const words = new Uint32Array(100000);
    words[70000] = 9;
    words[80000] = 3;
    const first = { ...index, volume: words.length };
    const second = { ...first, ids: Uint16Array.of(3), revision: 12 };
    expect(scanVoxelOffsets(words, first)?.offsets).toEqual(Uint32Array.of(70000));
    expect(scanVoxelOffsets(words, second)?.offsets).toEqual(Uint32Array.of(80000));
    words.fill(3, 0, 8192);
    expect(scanVoxelOffsets(words, second)).toBeUndefined();
  });
});
