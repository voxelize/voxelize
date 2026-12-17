import { describe, expect, it, vi } from "vitest";

import type { Coords3 } from "../../types";

import type { Block } from "./block";
import {
  applyDisplayBlockOverrides,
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
    const drawn = registry.blocksById.get(7);
    if (!drawn) throw new Error("Missing display block");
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
    const sparseOffsets = Uint32Array.from(
      found,
      ([x, y, z]) => ((x + 32) * 32 + y) * 16 + z - 48,
    );
    expect(indexed(sparseOffsets)).toEqual(found);
    expect(reads).toBe(found.length);

    // A worker list can include other colliders or emitters too.
    const offsets = Uint32Array.from(chunk.voxels.data.keys()).filter(
      (i) => chunk.voxels.data[i] !== 0,
    );
    expect(offsets.length).toBe(placed.length + 1);
    expect(
      findDisplayVoxels(
        chunk.voxels.data,
        options.size,
        options.maxHeight,
        chunk.min,
        ids,
        offsets,
      ),
    ).toEqual(found);
  });

  it("reads each covered rim cell once and preserves the per-channel removal order", () => {
    const size = 6;
    const maxHeight = 12;
    const reach = 4;
    const chunk = new RawChunk("c", [-1, 1], {
      size,
      maxHeight,
      maxLightLevel: reach,
      subChunks: 3,
    });
    // All combinations of lit channels, including pure sky and dark cells.
    chunk.lights.data = new Uint32Array(size * maxHeight * size);
    for (let i = 0; i < chunk.lights.data.length; i++) {
      chunk.lights.data[i] =
        (i % 2 ? 0xf000 : 0) |
        (i % 3 ? 0x100 : 0) |
        (i % 5 ? 0x80 : 0) |
        (i % 7 ? 0x3 : 0);
    }
    const sources: Coords3[] = [
      [-7, 0, 5],
      [-7, 1, 6],
      [0, 11, 9],
      [-4, 6, 12],
      [-4, 6, 12],
      [-3, 7, 0],
    ];
    // Reference walk: one world read per colour, then deduplicate lit
    // coordinates within each colour, in first-encounter order.
    const covered = new Set<string>();
    const reference = (color: "RED" | "GREEN" | "BLUE") => {
      const hits = new Map<string, Coords3>();
      for (const [vx, vy, vz] of sources) {
        for (let x = -size; x < 0; x++) {
          for (let z = size; z < 2 * size; z++) {
            if (x !== -size && x !== -1 && z !== size && z !== 2 * size - 1)
              continue;
            for (let y = 0; y < maxHeight; y++) {
              if (
                Math.max(Math.abs(vx - x), Math.abs(vy - y), Math.abs(vz - z)) >
                reach
              )
                continue;
              const key = [x, y, z].join(",");
              covered.add(key);
              if (chunk.getTorchLight(x, y, z, color)) hits.set(key, [x, y, z]);
            }
          }
        }
      }
      return [...hits.values()];
    };
    const expected = {
      red: reference("RED"),
      green: reference("GREEN"),
      blue: reference("BLUE"),
    };
    const reads = vi.spyOn(chunk, "getRawLight");
    expect(displayRimRemovals(chunk, sources)).toEqual(expected);
    expect(reads).toHaveBeenCalledTimes(covered.size);
    // A replacement snapshot must see the current lights even at cells
    // visited and lit on the previous arrival.
    chunk.lights.data.fill(0xf000);
    expect(displayRimRemovals(chunk, sources)).toEqual({
      red: [],
      green: [],
      blue: [],
    });
  });

  it("clears a later arrival's rim only while the neighbour still holds a filter", async () => {
    const { World } = await import("./index");
    const options = { size: 4, maxHeight: 8, maxLightLevel: 3, subChunks: 2 };
    const west = new RawChunk("w", [-1, 0], options);
    const east = new RawChunk("e", [0, 0], options);
    const loaded = new Map([west, east].map((chunk) => [chunk.name, chunk]));
    for (const chunk of loaded.values()) {
      chunk.voxels.data = new Uint32Array(4 * 8 * 4);
      chunk.lights.data = new Uint32Array(4 * 8 * 4);
    }
    west.setVoxel(-1, 6, 2, 7);
    east.setTorchLight(0, 6, 2, 9, "BLUE");
    const registry = registryOf([block(0, "Air"), block(7, "Pane")]);
    const relight = vi.fn();
    const world: InstanceType<typeof World> = Object.create(World.prototype);
    Object.assign(world, {
      isInitialized: true,
      options: { ...options, chunkSize: options.size },
      registry,
      displayBlocks: applyDisplayBlockOverrides(registry, [
        { name: "Pane", lightFilter: [0, 0, 3] },
      ]),
      displayVoxelsByChunk: new Map(),
      getChunkByCoords: (x: number, z: number) => loaded.get(`${x}|${z}`),
      executeLightOperationsSyncAll: relight,
    });
    // No meshes are required. Both chunks still have the server's lights.
    world["relightDisplayBlocks"]([west.coords, east.coords]);
    expect(relight).not.toHaveBeenCalled();
    world["relightDisplayBlocks"]([east.coords, east.coords]);
    expect(relight).toHaveBeenCalledTimes(1);
    expect(relight.mock.calls[0][0].removals.blue).toEqual([[0, 6, 2]]);

    // The neighbour's recorded location can outlive the block after an edit.
    west.setVoxel(-1, 6, 2, 0);
    world["relightDisplayBlocks"]([east.coords]);
    expect(relight).toHaveBeenCalledTimes(1);
  });
});
