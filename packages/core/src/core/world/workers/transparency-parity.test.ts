import { readFileSync } from "node:fs";
import path from "node:path";

import init, { mesh_chunk_fast, set_registry } from "@voxelize/wasm-mesher";
import { beforeAll, describe, expect, it } from "vitest";

import type { Block } from "../block";
import { applyBlockOverrides } from "../block-overrides";

// The client's half of the transparent face matrix
// (crates/mesher/src/mesher/transparency_tests.rs is the server's): blocks
// as a client holds them (the INIT's camelCase), handed to the wasm mesher
// through the worker's own registry conversion, meshed two chunks side by
// side, each with the other as its neighbour. Every pair must keep exactly
// the faces the server keeps, inside a chunk and across the border, and a
// world's block overrides must reach the worker's blocks.

const wasmPath = path.resolve(
  __dirname,
  "../../../../../../crates/wasm-mesher/pkg/voxelize_wasm_mesher_bg.wasm",
);

const AIR = 0;
const STONE = 1;
const GLASS = 2;
const RUBY = 3;
const AZURE = 4;
const WATER = 5;
const ICE = 6;
const LEAVES = 7;
const OPAQUE_ICE = 8;

const KINDS: [number, string][] = [
  [STONE, "stone"],
  [GLASS, "glass"],
  [RUBY, "ruby"],
  [AZURE, "azure"],
  [WATER, "water"],
  [ICE, "ice"],
  [LEAVES, "leaves"],
];

const SIZE = 8;

type Corner = [number, number, number];
const face = (name: string, dir: Corner, corners: Corner[]) => ({
  name,
  independent: false,
  isolated: false,
  dir,
  corners: corners.map((pos) => ({ pos, uv: [0, 0] as [number, number] })),
  range: { startU: 0, endU: 1, startV: 0, endV: 1 },
});

const CUBE_FACES = [
  face("px", [1, 0, 0], [[1, 1, 1], [1, 0, 1], [1, 1, 0], [1, 0, 0]]),
  face("nx", [-1, 0, 0], [[0, 1, 0], [0, 0, 0], [0, 1, 1], [0, 0, 1]]),
  face("py", [0, 1, 0], [[0, 1, 1], [1, 1, 1], [0, 1, 0], [1, 1, 0]]),
  face("ny", [0, -1, 0], [[1, 0, 1], [0, 0, 1], [1, 0, 0], [0, 0, 0]]),
  face("pz", [0, 0, 1], [[0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]]),
  face("nz", [0, 0, -1], [[1, 0, 0], [0, 0, 0], [1, 1, 0], [0, 1, 0]]),
];

const block = (id: number, name: string, props: Record<string, unknown> = {}) =>
  ({
    id,
    name,
    rotatable: false,
    yRotatable: false,
    isEmpty: false,
    isFluid: false,
    isOpaque: false,
    isSeeThrough: false,
    isTransparent: [false, false, false, false, false, false],
    transparentStandalone: false,
    faces: CUBE_FACES,
    aabbs: [{ minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 }],
    ...props,
  }) as unknown as Block;

const seeThrough = (id: number, name: string, props: Record<string, unknown> = {}) =>
  block(id, name, {
    isSeeThrough: true,
    isTransparent: [true, true, true, true, true, true],
    ...props,
  });

const BLOCKS: Block[] = [
  block(AIR, "Air", { isEmpty: true, faces: [], aabbs: [] }),
  block(STONE, "Stone", { isOpaque: true }),
  seeThrough(GLASS, "Glass"),
  seeThrough(RUBY, "Ruby Glass"),
  seeThrough(AZURE, "Azure Glass"),
  seeThrough(WATER, "Water", { isFluid: true, isWaterloggingFluid: true }),
  seeThrough(ICE, "Ice", { occludesFluid: true, lightAttenuation: 2 }),
  seeThrough(LEAVES, "Leaves", {
    transparentStandalone: true,
    standaloneFaceDepth: 1,
  }),
  // Opaque in the server's registry; a world's override makes it see-through.
  block(OPAQUE_ICE, "Frozen", { isOpaque: true, occludesFluid: true }),
];

/** The server's expectations (transparency_tests.rs `expected`). */
function expected(a: number, b: number): [number, number] {
  const isPane = (id: number) => [GLASS, RUBY, AZURE].includes(id);
  if (a === LEAVES && b === LEAVES) return [2, 2];
  if (a === b) return [0, 0];
  if (a === STONE) return [1, 0];
  if (b === STONE) return [0, 1];
  if (a === WATER && b === ICE) return [0, 1];
  if (a === ICE && b === WATER) return [1, 0];
  if (a === WATER || b === WATER) return [1, 1];
  // The solid's face and the mass's, each facing out of its own block.
  if ((a === LEAVES && b === ICE) || (a === ICE && b === LEAVES)) return [1, 1];
  if (a === LEAVES) return [1, 0];
  if (b === LEAVES) return [0, 1];
  // A see-through solid (ice dims the light) keeps its face against a pane.
  if (a === ICE && isPane(b)) return [1, 0];
  if (b === ICE && isPane(a)) return [0, 1];
  if (isPane(a) && isPane(b)) return a < b ? [1, 0] : [0, 1];
  throw new Error(`no rule for ${a}|${b}`);
}

async function useRegistry(blocks: Block[]) {
  const { convertRegistryToWasm } = await import("./mesh-worker");
  set_registry(
    convertRegistryToWasm({
      blocksById: blocks.map((b) => [b.id, b as never]),
      blocksByName: blocks.map((b) => [b.name.toLowerCase(), b as never]),
    }),
  );
}

function chunk(cx: number, voxels: [Corner, number][]) {
  const data = new Uint32Array(SIZE * SIZE * SIZE);
  const minX = cx * SIZE;
  for (const [[x, y, z], id] of voxels) {
    const lx = x - minX;
    if (lx < 0 || lx >= SIZE) continue;
    data[lx * SIZE * SIZE + y * SIZE + z] = id;
  }
  return {
    voxels: data,
    lights: new Uint32Array(data.length).fill(15 << 12),
    shape: [SIZE, SIZE, SIZE],
    min: [minX, 0, 0],
  };
}

type Geometry = { voxel: number; positions: ArrayLike<number>; indices: ArrayLike<number> };

function meshChunk(center: number, voxels: [Corner, number][]): Geometry[] {
  const chunks: (ReturnType<typeof chunk> | null)[] = Array.from({ length: 9 }, () => null);
  chunks[4] = chunk(center, voxels);
  const dx = 1 - center - center;
  chunks[3 + dx + 1] = chunk(1 - center, voxels);
  const minX = center * SIZE;
  const result = mesh_chunk_fast(
    chunks,
    new Int32Array([minX, 0, 0]),
    new Int32Array([minX + SIZE, SIZE, SIZE]),
    SIZE,
  ) as { geometries: Geometry[] };
  return result.geometries;
}

function quadsAtX(geometries: Geometry[], minX: number, id: number, plane: number) {
  let count = 0;
  for (const geometry of geometries) {
    if (geometry.voxel !== id) continue;
    const indices = Array.from(geometry.indices);
    for (let q = 0; q + 6 <= indices.length; q += 6) {
      const flat = indices
        .slice(q, q + 6)
        .every((index) => Math.abs(geometry.positions[index * 3] + minX - plane) < 0.01);
      if (flat) count++;
    }
  }
  return count;
}

function kept(a: number, b: number, at: number): [number, number] {
  const voxels: [Corner, number][] = [
    [[at, 3, 3], a],
    [[at + 1, 3, 3], b],
  ];
  const counts: [number, number] = [0, 0];
  for (const center of [0, 1]) {
    const geometries = meshChunk(center, voxels);
    counts[0] += quadsAtX(geometries, center * SIZE, a, at + 1);
    counts[1] += quadsAtX(geometries, center * SIZE, b, at + 1);
  }
  return counts;
}

describe("transparent neighbours mesh the same on the client as on the server", () => {
  beforeAll(async () => {
    // The worker module assigns the worker global `onmessage` on load.
    (globalThis as { onmessage?: unknown }).onmessage = null;
    await init({ module_or_path: readFileSync(wasmPath) });
  });

  it("keeps exactly the server's faces for every pair, inside a chunk and across a border", async () => {
    await useRegistry(BLOCKS);
    const failures: string[] = [];
    for (const [a, aName] of KINDS) {
      for (const [b, bName] of KINDS) {
        const want = expected(a, b);
        for (const [at, where] of [
          [3, "inside a chunk"],
          [SIZE - 1, "across a chunk border"],
        ] as const) {
          const got = kept(a, b, at);
          if (got[0] !== want[0] || got[1] !== want[1]) {
            failures.push(`${aName}|${bName} ${where}: ${got}, want ${want}`);
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("hands the mesher a block's smooth light (a world's override), never dropping it", async () => {
    const { convertRegistryToWasm } = await import("./mesh-worker");
    const smooth = { ...BLOCKS[WATER], smoothLight: true } as unknown as Block;
    const converted = convertRegistryToWasm({
      blocksById: [
        [WATER, smooth as never],
        [ICE, BLOCKS[ICE] as never],
      ],
      blocksByName: [],
    });
    const byId = new Map(converted.blocksById);
    expect(byId.get(WATER)?.smoothLight).toBe(true);
    // Absent on the INIT's block: flat, as the server's default.
    expect(byId.get(ICE)?.smoothLight).toBe(false);
  });

  it("hands the mesher a block's light attenuation (a display override), never dropping it", async () => {
    const { convertRegistryToWasm } = await import("./mesh-worker");
    const converted = convertRegistryToWasm({
      blocksById: [
        [ICE, BLOCKS[ICE] as never],
        [GLASS, BLOCKS[GLASS] as never],
      ],
      blocksByName: [],
    });
    const byId = new Map(converted.blocksById);
    expect(byId.get(ICE)?.lightAttenuation).toBe(2);
    // Absent on the INIT's block: none, as the server's default.
    expect(byId.get(GLASS)?.lightAttenuation).toBe(0);
  });

  it("meshes a world's overridden block as the server's world does", async () => {
    // As the server's registry has it: opaque, so water against it is sealed
    // and it hides the glass face pressed to it.
    await useRegistry(BLOCKS);
    expect(kept(OPAQUE_ICE, GLASS, 3)).toEqual([1, 0]);
    // The world's override, applied the way World.initialize applies it.
    const registry = {
      blocksByName: new Map(BLOCKS.map((b) => [b.name.toLowerCase(), b])),
      blocksById: new Map(BLOCKS.map((b) => [b.id, b])),
    };
    applyBlockOverrides(registry, [
      {
        name: "Frozen",
        isSeeThrough: true,
        isOpaque: false,
        isTransparent: [true, true, true, true, true, true],
      },
    ]);
    await useRegistry([...registry.blocksById.values()]);
    // Now see-through and sealing water, but not dimming the light: a pane,
    // so one face against the glass (the lower id's: the glass), its own
    // toward water.
    expect(kept(OPAQUE_ICE, GLASS, 3)).toEqual([0, 1]);
    expect(kept(OPAQUE_ICE, WATER, SIZE - 1)).toEqual([1, 0]);
    expect(kept(WATER, OPAQUE_ICE, SIZE - 1)).toEqual([0, 1]);
  });

  it("meshes a block a display override makes a see-through solid with its face against glass", async () => {
    // A consumer's ice as its display override draws it (see-through,
    // dimming the light by 2): roofed with glass, seen from above, the
    // ice's top face is all of it a volume draws. Given way to the glass's
    // lower id, the ice drew nothing seen from above.
    const registry = {
      blocksByName: new Map(BLOCKS.map((b) => [b.name.toLowerCase(), b])),
      blocksById: new Map(BLOCKS.map((b) => [b.id, b])),
    };
    applyBlockOverrides(registry, [
      {
        name: "Frozen",
        isSeeThrough: true,
        isOpaque: false,
        isTransparent: [true, true, true, true, true, true],
        lightAttenuation: 2,
      },
    ]);
    await useRegistry([...registry.blocksById.values()]);
    expect(kept(OPAQUE_ICE, GLASS, 3)).toEqual([1, 0]);
    expect(kept(GLASS, OPAQUE_ICE, SIZE - 1)).toEqual([0, 1]);
    expect(kept(OPAQUE_ICE, WATER, SIZE - 1)).toEqual([1, 0]);
  });
});
