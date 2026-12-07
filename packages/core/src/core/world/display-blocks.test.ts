import { describe, expect, it } from "vitest";

import type { Coords3 } from "../../types";

import type { Block } from "./block";
import {
  applyDisplayBlockOverrides,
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
  });
});
