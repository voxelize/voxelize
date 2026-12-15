import { describe, expect, it } from "vitest";

import {
  buildFarMaterialTable,
  FAR_FLUID_LAYER,
  FAR_LAYER_SIZE,
  FAR_MATERIAL_TEXELS,
  FAR_TINTED_LAYER,
  FAR_WALL_LAYER,
  farWallSpan,
  farLayerTexels,
  farMaterialFaces,
  farPaletteTable,
} from "./far-terrain-materials";
import {
  FarFaceLook,
  FarTerrainMaterial,
  FarTerrainTree,
} from "./far-terrain-tiles";

// 1 grass (tinted top and side), 2 dirt, 3 stone, 4 snow, 5 and 6 two
// kinds of leaves (tinted), 7 and 8 the logs they grow on.
const faceLook = (block: number): FarFaceLook => ({
  color: [block / 10, block / 20, block / 40],
  isTinted: block === 1 || block === 5 || block === 6,
});

const meadow: FarTerrainMaterial = {
  top: 1,
  side: 2,
  deep: 3,
  covers: [{ block: 4, share: 0.2 }],
};

const trees: FarTerrainTree[] = [
  { leaves: 5, log: 7 },
  { leaves: 6, log: 8 },
];

const texel = (table: Float32Array, cls: number, slot: number) =>
  Array.from(
    table.subarray(
      (cls * FAR_MATERIAL_TEXELS + slot) * 4,
      (cls * FAR_MATERIAL_TEXELS + slot) * 4 + 4,
    ),
  );

describe("farMaterialFaces", () => {
  it("lists every face the materials and trees paint with, once each", () => {
    expect(farMaterialFaces([meadow, { top: 3, side: 3 }], trees)).toEqual([
      [1, "top", 0],
      [1, "side", 0],
      [2, "side", 0],
      [3, "side", 0],
      [4, "top", 0],
      [3, "top", 0],
      [5, "top", 0],
      [7, "side", 0],
      [6, "top", 0],
      [8, "side", 0],
    ]);
  });

  it("keeps a crown's staged leaves apart from the same block's plain ones", () => {
    const flowering: FarTerrainTree[] = [
      { leaves: 5, log: 7 },
      { leaves: 5, log: 7, leavesStage: 1 },
    ];
    expect(farMaterialFaces([], flowering)).toEqual([
      [5, "top", 0],
      [7, "side", 0],
      [5, "top", 1],
    ]);
    const looks: [number, string, number][] = [];
    const table = buildFarMaterialTable(
      [],
      (block, side, stage) => {
        looks.push([block, side, stage]);
        return faceLook(block + stage);
      },
      flowering,
    );
    expect(looks).toContainEqual([5, "top", 1]);
    const [plain] = texel(table.table, table.treeClass, 0);
    const [staged] = texel(table.table, table.treeClass + 1, 0);
    expect(plain).toBe(0 + FAR_TINTED_LAYER);
    expect(staged).toBe(2 + FAR_TINTED_LAYER);
  });
});

describe("buildFarMaterialTable", () => {
  const table = buildFarMaterialTable(
    [meadow, { top: 3, side: 3 }],
    faceLook,
    trees,
  );
  const layerOf = (block: number, side: "top" | "side") =>
    farMaterialFaces([meadow, { top: 3, side: 3 }], trees).findIndex(
      ([b, s, stage]) => b === block && s === side && stage === 0,
    );

  it("names the top, its flat covers by cumulative share, and the strata", () => {
    const [top, flat1, flat2, flat3] = texel(table.table, 0, 0);
    expect(top).toBe(0 + FAR_TINTED_LAYER);
    expect(flat1).toBe(4);
    expect([flat2, flat3]).toEqual([-1, -1]);
    const [s1, s2, s3, sideDepth] = texel(table.table, 0, 1);
    for (const share of [s1, s2, s3]) expect(share).toBeCloseTo(0.2, 6);
    expect(sideDepth).toBe(3);
    // Cap: the grass block's own side; then dirt, then stone.
    expect(texel(table.table, 0, 2)).toEqual([1 + FAR_TINTED_LAYER, 2, 3, 3]);
  });

  it("marks a class whose top is a fluid's surface, on its top layer only", () => {
    // 9 water over dirt: a lake standing above the far sea.
    const look = (block: number, side: "top" | "side"): FarFaceLook => ({
      ...faceLook(block),
      isFluid: block === 9 && side === "top",
    });
    const lake = buildFarMaterialTable(
      [meadow, { top: 9, side: 2, deep: 3 }],
      look,
    );
    expect(texel(lake.table, 0, 0)[0]).toBeLessThan(FAR_FLUID_LAYER);
    const [top] = texel(lake.table, 1, 0);
    expect(top).toBeGreaterThanOrEqual(FAR_FLUID_LAYER);
    // Its walls and its bed are plain layers.
    for (const layer of texel(lake.table, 1, 2)) {
      expect(layer).toBeLessThan(FAR_TINTED_LAYER);
    }
  });

  it("gives each tree species a class after the materials': leaves, then bark", () => {
    expect(table.treeClass).toBe(2);
    expect(table.classes).toBe(4);
    for (const [slot, tree] of trees.entries()) {
      const cls = table.treeClass + slot;
      const leaves = layerOf(tree.leaves, "top") + FAR_TINTED_LAYER;
      const bark = layerOf(tree.log, "side");
      const [top, flat1, flat2, flat3] = texel(table.table, cls, 0);
      expect(top).toBe(leaves);
      expect([flat1, flat2, flat3]).toEqual([-1, -1, -1]);
      expect(texel(table.table, cls, 1)).toEqual([0, 0, 0, 0]);
      expect(texel(table.table, cls, 2)).toEqual([bark, bark, bark, leaves]);
    }
  });

  it("packs one layer per face", () => {
    expect(table.layerCount).toBe(10);
    expect(table.layers.length).toBe(10 * FAR_LAYER_SIZE * FAR_LAYER_SIZE * 4);
  });
});

describe("farLayerTexels", () => {
  it("flips the image so its top row is the layer's top, and keeps gaps see-through and darker", () => {
    // A 2x2 face: top row red and see-through, bottom row blue.
    const pixels = [255, 0, 0, 255, 0, 0, 0, 0, 0, 0, 255, 255, 0, 0, 255, 255];
    const out = new Uint8Array(FAR_LAYER_SIZE * FAR_LAYER_SIZE * 4);
    farLayerTexels(
      { color: [0.5, 0.5, 0.5], isTinted: false, pixels, size: 2 },
      out,
      0,
    );
    const at = (x: number, y: number) =>
      Array.from(
        out.subarray(
          (y * FAR_LAYER_SIZE + x) * 4,
          (y * FAR_LAYER_SIZE + x) * 4 + 4,
        ),
      );
    // GL row 0 is the image's bottom row: blue.
    expect(at(0, 0)).toEqual([0, 0, 255, 255]);
    // The image's top-left texel is red, now in the layer's top row.
    expect(at(0, FAR_LAYER_SIZE - 1)).toEqual([255, 0, 0, 255]);
    // Its see-through neighbour is the face's colour, darker, and keeps its
    // transparency for a crown to see into.
    const gap = at(FAR_LAYER_SIZE - 1, FAR_LAYER_SIZE - 1);
    expect(gap[3]).toBe(0);
    expect(gap[0]).toBeLessThan(188);
    expect(gap[0]).toBe(gap[1]);
  });

  it("copies single samples exactly like filtering a repeated image", () => {
    const n = FAR_LAYER_SIZE;
    const bytes = n * n * 4;
    const color = [0.11, 0.76, 0.4] as const;
    // Expand the nearest texel to a 2 by 2 square. The slow linear
    // box filter must give the same answer even at the alpha cutoff.
    for (const size of [1, 3, 7, n - 1, n]) {
      for (const holes of [false, true]) {
        const pixels = new Uint8Array(size * size * 4);
        for (let i = 0; i < size * size; i++) {
          pixels.set(
            [i, 255 - i, (i * 71) % 256, holes ? 127 + (i % 2) : 255],
            i * 4,
          );
        }
        const large = new Uint8Array(bytes * 4);
        for (let i = 0; i < large.length / 4; i++) {
          const x = Math.floor((i % (2 * n)) / 2);
          const y = Math.floor(i / (4 * n));
          const at =
            (Math.floor((x * size) / n) + size * Math.floor((y * size) / n)) *
            4;
          large.set(pixels.subarray(at, at + 4), i * 4);
        }
        const expected = new Uint8Array(bytes * 3).fill(24);
        const actual = expected.slice();
        farLayerTexels(
          { color, isTinted: false, pixels: large, size: n * 2 },
          expected,
          bytes,
        );
        farLayerTexels({ color, isTinted: false, pixels, size }, actual, bytes);
        expect(actual).toEqual(expected);
      }
    }
  });

  it("box-filters a larger face down in linear light", () => {
    const size = FAR_LAYER_SIZE * 2;
    const pixels: number[] = [];
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const white = (x + y) % 2 === 0;
        pixels.push(white ? 255 : 0, white ? 255 : 0, white ? 255 : 0, 255);
      }
    }
    const out = new Uint8Array(FAR_LAYER_SIZE * FAR_LAYER_SIZE * 4);
    farLayerTexels(
      { color: [0.5, 0.5, 0.5], isTinted: false, pixels, size },
      out,
      0,
    );
    // Half white in linear light is sRGB 188, not 128.
    expect(out[0]).toBe(188);
  });
});

describe("farPaletteTable", () => {
  it("paints each class one solid colour and adds a class for floating land", () => {
    const table = farPaletteTable([1, 0, 0, 0, 1, 0], [0, 0, 1], [1, 1, 1]);
    expect(table.classes).toBe(3);
    const [top] = texel(table.table, 2, 0);
    const [, side] = texel(table.table, 2, 2);
    const layerColor = (layer: number) =>
      Array.from(
        table.layers.subarray(
          layer * FAR_LAYER_SIZE * FAR_LAYER_SIZE * 4,
          layer * FAR_LAYER_SIZE * FAR_LAYER_SIZE * 4 + 3,
        ),
      );
    expect(layerColor(top)).toEqual([0, 0, 255]);
    expect(layerColor(side)).toEqual([255, 255, 255]);
    expect(layerColor(texel(table.table, 1, 0)[0])).toEqual([0, 255, 0]);
  });
});

describe("world-scale wall maps", () => {
  it("reuses one top layer across classes independently of wall panels", () => {
    const top = Uint8Array.from({ length: 4096 }, (_, i) => (i >> 4) ^ i);
    const wall = new Uint8Array(8192).fill(130);
    const art = {
      texelsPerSide: 32,
      panels: 2,
      maps: { 1: wall },
      tops: { 0: top, 1: top, 9: new Uint8Array(4096) },
    } as const;
    expect(farWallSpan(art)).toBe(16);
    const materials = [meadow, meadow, meadow];
    const base = buildFarMaterialTable(materials, faceLook, trees, {
      ...art,
      tops: undefined,
    });
    const result = buildFarMaterialTable(materials, faceLook, trees, art);
    expect(result.layerCount).toBe(base.layerCount + 1);
    expect(result.layers.slice(base.layers.length)).toEqual(top);
    const table = base.table.slice();
    for (const at of [0, FAR_MATERIAL_TEXELS * 4]) {
      table[at + 1] = -2 - base.layerCount;
      table.fill(0, at + 4, at + 7);
    }
    expect(result.table).toEqual(table);
  });
  it("supports ground art alone and keeps fluid tops and flat covers intact", () => {
    const pixels = new Uint8Array(1024).fill(90);
    const art = { span: 8, maps: {}, tops: { 0: pixels, 1: pixels } };
    const materials = [meadow, { ...meadow, top: 9 }];
    const look = (block: number) => ({
      ...faceLook(block),
      isFluid: block === 9,
    });
    expect(farWallSpan(art)).toBe(8);
    const base = buildFarMaterialTable(materials, look);
    const result = buildFarMaterialTable(materials, look, [], art);
    expect(result.layerCount).toBe(base.layerCount + 1);
    expect(result.table.slice(12)).toEqual(base.table.slice(12));
    expect(
      buildFarMaterialTable(materials, look, [], {
        ...art,
        tops: { 1: pixels },
      }),
    ).toEqual(base);
    expect(() => farWallSpan({ ...art, tops: { 0: pixels.slice(1) } })).toThrow(
      /1024 RGBA/,
    );
    expect(() => farWallSpan({ ...art, tops: { [-1]: pixels } })).toThrow(
      /0 to 255/,
    );
    expect(() =>
      buildFarMaterialTable([meadow], look, [], {
        ...art,
        panels: 252,
        maps: { 0: new Uint8Array(1024 * 252) },
      }),
    ).toThrow(/256/);
  });
  it("keeps the original graph and class table without artwork", () => {
    expect(farWallSpan()).toBe(0);
    expect(farWallSpan({ maps: {} })).toBe(0);
    const base = buildFarMaterialTable([meadow], faceLook, trees);
    expect(base.layerSize).toBe(16);
    expect(
      buildFarMaterialTable([meadow], faceLook, trees, { maps: {} }),
    ).toEqual(base);
    // A map for a class absent from this descriptor costs no array space.
    expect(
      buildFarMaterialTable([meadow], faceLook, trees, {
        texelsPerSide: 32,
        maps: { 1: new Uint8Array(4096) },
      }),
    ).toEqual(base);
  });
  it("checks dimension, density and the one-byte class range at setup", () => {
    expect(farWallSpan({ maps: { 1: new Uint8Array(1024) } })).toBe(16);
    expect(() => farWallSpan({ maps: { 3: new Uint8Array(1023) } })).toThrow(
      /1024 RGBA/,
    );
    expect(() => farWallSpan({ maps: { 256: new Uint8Array(1024) } })).toThrow(
      /0 to 255/,
    );
    for (const span of [0, NaN, Infinity, -1]) {
      expect(() => farWallSpan({ span, maps: {} })).toThrow(/positive finite/);
    }
    for (const panels of [0, 1.5, NaN, 257]) {
      expect(() => farWallSpan({ panels, maps: {} })).toThrow(/panels/);
    }
    expect(() =>
      farWallSpan({ panels: 3, maps: { 0: new Uint8Array(1024) } }),
    ).toThrow(/3072 RGBA/);
    expect(() =>
      // @ts-expect-error Check malformed options from JavaScript callers.
      farWallSpan({ texelsPerSide: 24, maps: {} }),
    ).toThrow(/texelsPerSide 24 must be 16 or 32/);
    expect(() =>
      farWallSpan({ texelsPerSide: 32, maps: { 0: new Uint8Array(1024) } }),
    ).toThrow(/4096 RGBA/);
  });
  it("keeps the span and face art when packing dense panel sequences", () => {
    const art = {
      texelsPerSide: 32,
      panels: 2,
      maps: {
        0: Uint8Array.from({ length: 8192 }, (_, i) => (i >> 5) ^ i),
        2: new Uint8Array(8192).fill(71),
      },
    } as const;
    expect(farWallSpan(art)).toBe(16);
    expect(farWallSpan({ ...art, span: 24 })).toBe(24);
    const materials = [meadow, meadow, meadow];
    const look = (block: number): FarFaceLook => ({
      ...faceLook(block),
      size: 16,
      pixels: Uint8Array.from(
        { length: 1024 },
        (_, i) => (i * 19 + block) ^ (i >> 3),
      ),
    });
    const base = buildFarMaterialTable(materials, look, trees);
    const result = buildFarMaterialTable(materials, look, trees, art);
    expect(result.layerSize).toBe(32);
    expect(result.layerCount).toBe(base.layerCount + 4);
    const table = base.table.slice();
    table[10] = FAR_WALL_LAYER + base.layerCount;
    table[2 * FAR_MATERIAL_TEXELS * 4 + 10] = table[10] + 2;
    expect(result.table).toEqual(table);
    // Each source texel, including alpha on leaves, fills its own 2×2.
    const source = new Uint32Array(base.layers.buffer);
    const faces = new Uint32Array(result.layers.buffer, 0, source.length * 4);
    expect(
      faces.every((rgba, i) => {
        const x = i % 32;
        const row = Math.floor(i / 32);
        return rgba === source[Math.floor(row / 2) * 16 + Math.floor(x / 2)];
      }),
    ).toBe(true);
    expect(result.layers.slice(faces.byteLength)).toEqual(
      Uint8Array.from([...art.maps[0], ...art.maps[2]]),
    );
  });
  it("appends one vertical sequence per mapped class and preserves the original caps", () => {
    const art = {
      panels: 3,
      maps: {
        0: Uint8Array.from({ length: 3072 }, (_, i) => 1 + (i >> 10)),
        2: new Uint8Array(3072).fill(17),
      },
    };
    expect(farWallSpan(art)).toBe(16);
    const materials = [meadow, meadow, meadow];
    const base = buildFarMaterialTable(materials, faceLook, trees);
    const result = buildFarMaterialTable(materials, faceLook, trees, art);
    expect(result.layerCount).toBe(base.layerCount + 6);
    const table = base.table.slice();
    table[10] = FAR_WALL_LAYER + base.layerCount;
    table[2 * FAR_MATERIAL_TEXELS * 4 + 10] = table[10] + 3;
    expect(result.table).toEqual(table);
    expect(result.layers.slice(base.layers.length)).toEqual(
      Uint8Array.from([...art.maps[0], ...art.maps[2]]),
    );
  });
  it("rejects panel stacks beyond the portable texture layer limit", () => {
    expect(() =>
      buildFarMaterialTable([meadow], faceLook, trees, {
        panels: 256,
        maps: { 0: new Uint8Array(256 * 1024) },
      }),
    ).toThrow(/including block faces/);
  });
  it("paints just one class below its surface without changing the underside, neighbours or trees", () => {
    const art = Uint8Array.from({ length: 1024 }, (_, i) => (i * 19) % 256);
    const pair = [meadow, meadow];
    const base = buildFarMaterialTable(pair, faceLook, trees);
    const painted = buildFarMaterialTable(pair, faceLook, trees, {
      maps: { 1: art, 2: art },
    });
    expect(painted.layerCount).toBe(base.layerCount + 1);
    expect(painted.layers.slice(base.layers.length)).toEqual(art);
    const table = base.table.slice();
    table[FAR_MATERIAL_TEXELS * 4 + 10] = FAR_WALL_LAYER + base.layerCount;
    expect(painted.table).toEqual(table);
  });
});

describe("optional layer sharing", () => {
  const layerBytes = FAR_LAYER_SIZE * FAR_LAYER_SIZE * 4;

  it("fits more than 256 faces in two layers without dropping a class", () => {
    const materials = Array.from({ length: 160 }, (_, top) => ({
      top,
      side: top,
    }));
    const look = (_: number, side: "top" | "side"): FarFaceLook => ({
      color: side === "top" ? [0, 1, 0] : [1, 0, 0],
      isTinted: false,
    });
    const separate = buildFarMaterialTable(materials, look);
    expect(separate.layerCount).toBe(320);
    expect(texel(separate.table, 159, 2)).toEqual([319, 319, 319, 319]);

    const shared = buildFarMaterialTable(materials, look, [], undefined, true);
    expect(shared.classes).toBe(materials.length);
    expect(shared.layerCount).toBe(2);
    expect(shared.layers).toHaveLength(2 * layerBytes);
    expect(shared.layers).toEqual(separate.layers.slice(0, 2 * layerBytes));
    for (const cls of materials.keys()) {
      expect(texel(shared.table, cls, 0)).toEqual([0, -1, -1, -1]);
      expect(texel(shared.table, cls, 2)).toEqual([1, 1, 1, 1]);
    }
  });

  it("compares the final RGBA bytes, including the last texel's alpha", () => {
    const opaque = new Uint8Array(layerBytes);
    for (let i = 3; i < layerBytes; i += 4) opaque[i] = 255;
    const gap = opaque.slice();
    // Image rows are flipped. With a black fill only the last byte changes.
    gap[FAR_LAYER_SIZE * 4 - 1] = 0;
    const mark = opaque.slice();
    mark[FAR_LAYER_SIZE * 4 - 2] = 1;
    const images = [opaque, gap, mark];
    const shared = buildFarMaterialTable(
      images.map((_, top) => ({ top, side: top })),
      (block, side) => ({
        color: [0, 0, 0],
        isTinted: false,
        size: FAR_LAYER_SIZE,
        pixels: side === "side" ? undefined : images[block],
      }),
      [],
      undefined,
      true,
    );
    expect(shared.layerCount).toBe(3);
    expect(shared.layers.slice(0, layerBytes)).toEqual(opaque);
    const expected = opaque.slice();
    expected[layerBytes - 1] = 0;
    expect(shared.layers.slice(layerBytes, 2 * layerBytes)).toEqual(expected);
    expect(shared.layers.slice(-4)).toEqual(new Uint8Array([0, 0, 1, 255]));
    expect(texel(shared.table, 1, 0)[0]).toBe(1);
    expect(texel(shared.table, 2, 0)[0]).toBe(2);
    expect(texel(shared.table, 1, 2)).toEqual([0, 0, 0, 0]);
  });

  it("keeps tint, fluid, cover shares and staged tree faces independent", () => {
    const shared = buildFarMaterialTable(
      [{ top: 1, side: 2, sideDepth: 5, covers: [{ block: 3, share: 0.25 }] }],
      (block, side, stage) => ({
        color: stage ? [0, 1, 0] : [0, 0, 1],
        isTinted: block === 2 || (block === 3 && !stage),
        isFluid: block === 1 && side === "top",
      }),
      [
        { leaves: 3, log: 1 },
        { leaves: 3, log: 1, leavesStage: 1 },
      ],
      undefined,
      true,
    );
    expect(shared.layerCount).toBe(2);
    expect(shared.classes).toBe(3);
    expect(shared.treeClass).toBe(1);
    const tint = FAR_TINTED_LAYER;
    expect(texel(shared.table, 0, 0)).toEqual([FAR_FLUID_LAYER, tint, -1, -1]);
    expect(texel(shared.table, 0, 1)).toEqual([0.25, 0.25, 0.25, 5]);
    expect(texel(shared.table, 0, 2)).toEqual([0, tint, tint, tint]);
    for (const [cls, leaves] of [
      [1, tint],
      [2, 1],
    ]) {
      expect(texel(shared.table, cls, 0)).toEqual([leaves, -1, -1, -1]);
      expect(texel(shared.table, cls, 2)).toEqual([0, 0, 0, leaves]);
    }
  });

  it("shares repeated palette colours with both floating land faces on request", () => {
    const palette = [1, 0, 0, 0, 1, 0, 1, 0, 0];
    const top = [0, 1, 0] as const;
    const side = [1, 0, 0] as const;
    expect(farPaletteTable(palette, top, side).layerCount).toBe(9);
    const shared = farPaletteTable(palette, top, side, true);
    expect(shared.classes).toBe(4);
    expect(shared.layerCount).toBe(2);
    expect(texel(shared.table, 2, 0)[0]).toBe(0);
    expect(texel(shared.table, 3, 0)[0]).toBe(1);
    expect(texel(shared.table, 3, 2)).toEqual([1, 0, 0, 0]);
  });

  it("appends wall panels after the shared face layers", () => {
    const look = (): FarFaceLook => ({ color: [0, 1, 0], isTinted: false });
    const area = 32 * 32 * 4;
    const art = Uint8Array.from({ length: 2 * area }, (_, i) => i % 251);
    const shared = buildFarMaterialTable(
      [
        { top: 0, side: 1 },
        { top: 2, side: 3 },
      ],
      look,
      [],
      { texelsPerSide: 32, panels: 2, maps: { 1: art } },
      true,
    );
    expect(shared.layerSize).toBe(32);
    expect(shared.layerCount).toBe(3);
    expect(shared.layers).toHaveLength(3 * area);
    expect(shared.layers.slice(area)).toEqual(art);
    expect(texel(shared.table, 0, 2)).toEqual([0, 0, 0, 0]);
    expect(texel(shared.table, 1, 2)).toEqual([0, 0, FAR_WALL_LAYER + 1, 0]);
  });

  it("places ground images after the shared face layers", () => {
    const look = (): FarFaceLook => ({ color: [0, 0, 1], isTinted: false });
    const image = Uint8Array.from({ length: FAR_LAYER_SIZE ** 2 * 4 }, (_, i) =>
      i % 7,
    );
    const shared = buildFarMaterialTable(
      [
        { top: 0, side: 1 },
        { top: 2, side: 3 },
      ],
      look,
      [],
      { maps: {}, tops: { 0: image } },
      true,
    );
    expect(shared.layerCount).toBe(2);
    expect(shared.layers.slice(FAR_LAYER_SIZE ** 2 * 4)).toEqual(image);
    expect(texel(shared.table, 0, 0)).toEqual([0, -3, -1, -1]);
    expect(texel(shared.table, 1, 0)).toEqual([0, -1, -1, -1]);
  });
});
