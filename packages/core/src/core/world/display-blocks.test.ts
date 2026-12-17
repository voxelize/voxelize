import { describe, expect, it } from "vitest";

import type { Coords3 } from "../../types";

import type { Block } from "./block";
import {
  applyDisplayBlockOverrides,
  DisplayRimBatch,
  displayRimRemovals,
  findDisplayVoxels,
} from "./display-blocks";
import { RawChunk } from "./raw-chunk";
import { Registry } from "./registry";

const block = (id: number, name: string, props: Partial<Block> = {}) =>
  ({
    id,
    name,
    isOpaque: true,
    isSeeThrough: false,
    isTransparent: [false, false, false, false, false, false],
    lightAttenuation: 0,
    ...props,
  }) as unknown as Block;

const registryOf = (blocks: Block[]) => {
  const registry = new Registry();
  for (const b of blocks) {
    registry.blocksById.set(b.id, b);
    registry.blocksByName.set(b.name.toLowerCase(), b);
  }
  return registry;
};

describe("display overrides", () => {
  it("change the client's registry over the world's blocks and remember the server's", () => {
    const ice = block(7, "Ice");
    const stone = block(1, "Stone");
    const registry = registryOf([stone, ice]);
    const applied = applyDisplayBlockOverrides(registry, [
      {
        name: "ICE",
        isSeeThrough: true,
        isOpaque: false,
        isTransparent: [true, true, true, true, true, true],
        lightAttenuation: 2,
      },
      { name: "Moon Glass", lightFilter: [1, 2, 3] },
    ]);
    const drawn = registry.blocksById.get(7)!;
    expect(drawn.isOpaque).toBe(false);
    expect(drawn.lightAttenuation).toBe(2);
    expect(registry.blocksByName.get("ice")).toBe(drawn);
    // The server's block is kept as it was (the override wrote a copy).
    expect(applied.serverBlocks.get(7)).toBe(ice);
    expect(ice.isOpaque).toBe(true);
    expect(applied.serverBlocks.has(1)).toBe(false);
    expect(applied.ids[7]).toBe(1);
    expect(applied.ids[1]).toBe(0);
    expect(applied.unknown).toEqual(["Moon Glass"]);
  });

  it("find every changed voxel of a chunk where its voxel data holds it", () => {
    const options = {
      size: 16,
      maxHeight: 32,
      maxLightLevel: 15,
      subChunks: 2,
    };
    const chunk = new RawChunk("c", [-2, 3], options);
    chunk.voxels.data = new Uint32Array(16 * 32 * 16);
    const placed: Coords3[] = [
      [-32, 0, 48],
      [-17, 31, 63],
      [-25, 9, 50],
      [-32, 31, 63],
    ];
    for (const [x, y, z] of placed) chunk.setVoxel(x, y, z, 7);
    // A rotated or staged voxel of the block is still the block.
    chunk.setVoxelStage(-25, 9, 50, 3);
    chunk.setVoxel(-20, 5, 55, 1);
    const ids = new Uint8Array(0x10000);
    ids[7] = 1;
    const found = findDisplayVoxels(
      chunk.voxels.data,
      options.size,
      options.maxHeight,
      chunk.min,
      ids,
    );
    const key = (v: Coords3) => v.join(",");
    expect(found.map(key).sort()).toEqual(placed.map(key).sort());
    for (const [x, y, z] of found) expect(chunk.getVoxel(x, y, z)).toBe(7);

    // A complete sparse hint skips every other word, even in a tall column.
    let reads = 0;
    const words = new Proxy(chunk.voxels.data, {
      get(target, name) {
        if (name !== "length") reads++;
        return Reflect.get(target, name);
      },
    });
    const indexed = (offsets: Uint32Array) =>
      findDisplayVoxels(words, 16, 32, chunk.min, ids, offsets);
    expect(indexed(new Uint32Array())).toEqual([]);
    expect(reads).toBe(0);
    const offsets = Uint32Array.from(
      found,
      ([x, y, z]) => ((x + 32) * 32 + y) * 16 + z - 48,
    );
    expect(indexed(offsets)).toEqual(found);
    expect(reads).toBe(found.length);
  });
});

describe("batching the reach of overlapping display filters", () => {
  it("appends distinct columns in the same order as the scalar flood", () => {
    const options = { size: 8, maxHeight: 35, maxLightLevel: 15, subChunks: 1 };
    const sink = {
      red: [] as Coords3[],
      green: [] as Coords3[],
      blue: [] as Coords3[],
    };
    const classic: (typeof sink)[] = [];
    for (const cx of [-1, 0]) {
      const chunk = new RawChunk("rim", [cx, 0], options);
      const data = new Uint32Array(options.size ** 2 * options.maxHeight);
      for (let i = 0; i < data.length; i++) data[i] = Math.imul(i, 0x9e3779b1);
      chunk.lights.data = data;
      const volume = {
        options: {
          chunkSize: options.size,
          maxHeight: options.maxHeight,
          maxLightLevel: 15,
          minChunk: chunk.coords,
          maxChunk: chunk.coords,
        },
        getTorchLightAt: chunk.getTorchLight.bind(chunk),
      };
      const max: Coords3 = [chunk.min[0] + 7, 34, 7];
      const batch = new DisplayRimBatch(chunk);
      const panes: Coords3[] = [
        [cx * 8 + 4, 32, -1],
        [cx * 8 + 2, 34, 8],
        [cx * 8 - 1, 0, 3],
        [cx * 8 + 4, 32, -1],
      ];
      for (const at of panes) {
        const args = [volume, at, chunk.min, max, 3] as const;
        classic.push(displayRimRemovals(...args));
        expect(displayRimRemovals(...args, batch, sink)).toBe(sink);
      }
    }
    for (const color of ["red", "green", "blue"] as const) {
      const key = (v: Coords3) => v.join(",");
      const expected = classic.flatMap((r) => r[color].map(key));
      expect(sink[color].map(key)).toEqual([...new Set(expected)]);
    }
  });

  it("keeps the first read order and reads each packed light once", () => {
    const options = { size: 8, maxHeight: 69, maxLightLevel: 15, subChunks: 3 };
    const chunk = new RawChunk("rim", [-2, -3], options);
    const data = new Uint32Array(options.size ** 2 * options.maxHeight);
    chunk.lights.data = data;
    for (let i = 0; i < data.length; i++)
      data[i] = i % 5 ? Math.imul(i, 0x9e3779b1) : 0;
    let samples = 0;
    const seen = new Set<string>();
    const volume = {
      options: {
        chunkSize: options.size,
        maxHeight: options.maxHeight,
        maxLightLevel: 15,
        minChunk: chunk.coords,
        maxChunk: chunk.coords,
      },
      getTorchLightAt(...args: Parameters<RawChunk["getTorchLight"]>) {
        samples++;
        seen.add(args.slice(0, 3).join(","));
        return chunk.getTorchLight(...args);
      },
    };
    const panes: Coords3[] = [
      [-17, 32, -23],
      [-8, 33, -22],
      [-11, 0, -16],
      [-11, 68, -25],
      [-17, 50, -25],
      [-17, 32, -23],
      [-14, 16, -17],
      [-8, 48, -19],
      [-18, 66, -16],
      [-32, 15, -24],
    ];
    const read = (at: Coords3, batch?: DisplayRimBatch) =>
      displayRimRemovals(volume, at, chunk.min, [-9, 68, -17], 15, batch);
    const classic = panes.map((at) => read(at));
    const baseline = samples;
    let rawReads = 0;
    const raw = chunk.getRawLight.bind(chunk);
    chunk.getRawLight = (...args) => {
      rawReads++;
      return raw(...args);
    };
    const batch = new DisplayRimBatch(chunk);
    const fast = panes.map((at) => read(at, batch));
    for (const color of ["red", "green", "blue"] as const) {
      const ordered = classic.flatMap((r) => r[color].map((v) => v.join(",")));
      expect(fast.flatMap((r) => r[color].map((v) => v.join(",")))).toEqual([
        ...new Set(ordered),
      ]);
    }
    expect(rawReads).toBe(seen.size);
    expect(rawReads).toBeGreaterThan(0);
    expect(baseline).toBeGreaterThan(rawReads * 6);
    expect(samples).toBe(baseline);
    // An arrival at the same address must observe replacement light.
    data.fill(0);
    expect(read(panes[0], new DisplayRimBatch(chunk))).toEqual({
      red: [],
      green: [],
      blue: [],
    });
  });
});
