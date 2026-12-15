import { AABB } from "@voxelize/aabb";
import ndarray from "ndarray";
import { describe, expect, it } from "vitest";

import { BlockUtils } from "../../utils";

import { type Block, BlockRotation, PY_ROTATION } from "./block";
import {
  isWideBlock,
  reachesPastSweep,
  refuseBlockedWideUpdates,
  WideBlocks,
} from "./wide-blocks";

const STONE = 5;
const PANEL = 8;
const SCREEN = 9;
const POST = 11;
const SIZE = 16;
const HEIGHT = 64;

const block = (id: number, aabbs: AABB[], extra: Partial<Block> = {}) =>
  ({
    id,
    aabbs,
    isPassable: false,
    isFluid: false,
    isEmpty: false,
    rotationBitsAreState: false,
    ...extra,
  }) as Block;

/** A wall screen 3.6 wide and 2.1 tall hung on one voxel. */
const screenBox = () => new AABB(-1.3, 0, 0, 2.3, 2.1, 0.18);

const registry = () =>
  new Map<number, Block>([
    [STONE, block(STONE, [new AABB(0, 0, 0, 1, 1, 1)])],
    // Three wide and two tall: one voxel past its own, the sweep's reach.
    [
      PANEL,
      block(PANEL, [new AABB(-1, 0, 0, 2, 2, 0.2)], { yRotatable: true }),
    ],
    [SCREEN, block(SCREEN, [screenBox()], { yRotatable: true })],
    [POST, block(POST, [new AABB(0, 0, 0.75, 0.25, 1, 1)])],
  ]);

function setUp(blocksById: Map<number, Block> = registry()) {
  const solid = new Set<{ aabbs: AABB[] }>();
  const wide = new WideBlocks({
    getBlocksById: () => blocksById,
    getChunkSize: () => SIZE,
    getPhysics: () => ({
      addCollider: (aabbs) => {
        const collider = { aabbs: aabbs.map((aabb) => aabb.clone()) };
        solid.add(collider);
        return collider as never;
      },
      removeCollider: (collider) => {
        solid.delete(collider as never);
      },
    }),
  });
  const boxes = () =>
    [...solid].flatMap(({ aabbs }) =>
      aabbs.map((b) =>
        [b.minX, b.minY, b.minZ, b.maxX, b.maxY, b.maxZ].map(
          (n) => Math.round(n * 100) / 100,
        ),
      ),
    );
  return { wide, solid, boxes };
}

function chunk(
  cx: number,
  cz: number,
  voxels: [number, number, number, number][],
) {
  const data = ndarray(new Uint32Array(SIZE * HEIGHT * SIZE), [
    SIZE,
    HEIGHT,
    SIZE,
  ]);
  for (const [lx, ly, lz, raw] of voxels) data.set(lx, ly, lz, raw);
  return {
    min: [cx * SIZE, 0, cz * SIZE] as [number, number, number],
    voxels: data,
  };
}

describe("wide blocks", () => {
  it("counts a block as wide when its boxes take up another voxel", () => {
    const wideIds = [...registry()]
      .filter(([, each]) => isWideBlock(each))
      .map(([id]) => id);
    expect(wideIds).toEqual([PANEL, SCREEN]);
    expect(isWideBlock(block(11, [screenBox()], { isPassable: true }))).toBe(
      false,
    );
    expect(reachesPastSweep([new AABB(0, 0, 0, 1, 3.2, 1)])).toBe(true);
    expect(reachesPastSweep([new AABB(0, 0, 0, 1, 2, 1)])).toBe(false);
  });

  it("makes the wide blocks of a chunk solid when its data lands", () => {
    const { wide, boxes } = setUp();
    wide.handleChunkLoaded(
      1,
      -1,
      chunk(1, -1, [
        [3, 10, 4, SCREEN],
        [5, 2, 5, STONE],
        // Wide, but within the sweep's reach: it needs no collider.
        [6, 2, 6, PANEL],
      ]),
    );
    expect(wide.count).toBe(1);
    expect(boxes()).toEqual([[17.7, 10, -12, 21.3, 12.1, -11.82]]);
  });

  it("turns the box with the block", () => {
    const { wide, boxes } = setUp();
    const turned = BlockUtils.insertRotation(
      SCREEN,
      BlockRotation.encode(PY_ROTATION, 4),
    );
    wide.handleChunkLoaded(0, 0, chunk(0, 0, [[8, 10, 8, turned]]));
    const [box] = boxes();
    // A quarter turn: long along z, thin along x.
    expect(box[5] - box[2]).toBeCloseTo(3.6);
    expect(box[3] - box[0]).toBeCloseTo(0.18);
  });

  it("reads only indexed words and replaces colliders even for an empty index", () => {
    const { wide, boxes } = setUp();
    const full = setUp();
    const turned = BlockUtils.insertRotation(
      SCREEN,
      BlockRotation.encode(PY_ROTATION, 4),
    );
    const source = chunk(-2, 1, [
      [0, 0, 0, SCREEN],
      [3, 2, 1, STONE], // Another consumer's candidate.
      [15, 63, 15, turned],
    ]);
    full.wide.handleChunkLoaded(-2, 1, source);
    let reads = 0;
    const watched = new Proxy(source.voxels.data, {
      get(target, key) {
        if (key !== "length") reads++;
        return Reflect.get(target, key);
      },
    });
    const offsets = Uint32Array.of(
      0,
      source.voxels.index(3, 2, 1),
      source.voxels.data.length - 1,
    );
    const voxels = { data: watched, stride: source.voxels.stride, offset: 0 };
    wide.handleChunkLoaded(-2, 1, { min: source.min, voxels }, offsets);
    expect(reads).toBe(3);
    expect(boxes()).toEqual(full.boxes());
    expect(wide.count).toBe(2);
    wide.handleChunkLoaded(-2, 1, chunk(-2, 1, []), new Uint32Array());
    expect(wide.count).toBe(0);
  });

  it("follows placing, turning and breaking", () => {
    const { wide, boxes } = setUp();
    wide.handleBlockUpdate(8, 10, 8, 0, STONE);
    expect(wide.count).toBe(0);
    wide.handleBlockUpdate(8, 10, 8, STONE, SCREEN);
    expect(boxes()).toEqual([[6.7, 10, 8, 10.3, 12.1, 8.18]]);

    const turned = BlockUtils.insertRotation(
      SCREEN,
      BlockRotation.encode(PY_ROTATION, 4),
    );
    wide.handleBlockUpdate(8, 10, 8, SCREEN, turned);
    expect(wide.count).toBe(1);
    expect(boxes()[0][3] - boxes()[0][0]).toBeCloseTo(0.18);

    wide.handleBlockUpdate(8, 10, 8, turned, 0);
    expect(wide.count).toBe(0);
    expect(boxes()).toEqual([]);
  });

  it("lets go of a chunk's wide blocks when it leaves, and only its own", () => {
    const { wide } = setUp();
    wide.handleChunkLoaded(0, 0, chunk(0, 0, [[8, 10, 8, SCREEN]]));
    wide.handleChunkLoaded(1, 0, chunk(1, 0, [[2, 10, 8, SCREEN]]));
    wide.handleBlockUpdate(20, 12, 3, 0, SCREEN);
    expect(wide.count).toBe(3);
    wide.handleChunkUnloaded(1, 0);
    expect(wide.count).toBe(1);
    wide.handleChunkUnloaded(0, 0);
    expect(wide.count).toBe(0);
  });

  it("replaces what a chunk held when its data lands again", () => {
    const { wide, boxes } = setUp();
    wide.handleChunkLoaded(0, 0, chunk(0, 0, [[8, 10, 8, SCREEN]]));
    wide.handleChunkLoaded(0, 0, chunk(0, 0, [[4, 20, 4, SCREEN]]));
    expect(boxes()).toEqual([[2.7, 20, 4, 6.3, 22.1, 4.18]]);
  });

  it("scans nothing for a registry with no wide block", () => {
    const blocks = registry();
    blocks.delete(SCREEN);
    blocks.delete(PANEL);
    const { wide } = setUp(blocks);
    const data = chunk(0, 0, [[8, 10, 8, STONE]]);
    let reads = 0;
    const watched = {
      min: data.min,
      voxels: new Proxy(data.voxels, {
        get(target, key) {
          if (key === "data") reads++;
          return Reflect.get(target, key);
        },
      }),
    };
    wide.handleChunkLoaded(0, 0, watched);
    expect(reads).toBe(0);
    expect(wide.count).toBe(0);
  });

  it("scans a full-height chunk in well under a frame", () => {
    const { wide } = setUp();
    const tall = {
      min: [0, 0, 0] as [number, number, number],
      voxels: ndarray(
        new Uint32Array(16 * 512 * 16).fill(STONE),
        [16, 512, 16],
      ),
    };
    tall.voxels.set(8, 100, 8, SCREEN);
    wide.handleChunkLoaded(0, 0, tall);
    const started = performance.now();
    const rounds = 50;
    for (let i = 0; i < rounds; i++) wide.handleChunkLoaded(0, 0, tall);
    const each = (performance.now() - started) / rounds;
    console.log(
      `[wide-blocks] scan of a 16x512x16 chunk: ${each.toFixed(3)} ms`,
    );
    expect(wide.count).toBe(1);
    expect(each).toBeLessThan(2);
  });
});

describe("placing a wide block", () => {
  type Standing = [number, number, number, number, number?];

  function world(standing: Standing[]) {
    const blocks = registry();
    // The real tracker, told of every block as the world would tell it.
    const { wide: tracked } = setUp(blocks);
    for (const [x, y, z, id, yRotation = 0] of standing) {
      tracked.handleBlockUpdate(
        x,
        y,
        z,
        0,
        BlockUtils.insertRotation(
          id,
          BlockRotation.encode(PY_ROTATION, yRotation),
        ),
      );
    }
    const voxels = new Map<string, { id: number; yRotation: number }>();
    for (const [x, y, z, id, yRotation = 0] of standing) {
      voxels.set(`${x},${y},${z}`, { id, yRotation });
    }
    const boxesOf = (x: number, y: number, z: number) => {
      const voxel = voxels.get(`${x},${y},${z}`);
      if (!voxel) return [];
      return blocks
        .get(voxel.id)!
        .aabbs.map((aabb) =>
          BlockRotation.encode(PY_ROTATION, voxel.yRotation)
            .rotateAABB(aabb)
            .translate([x, y, z]),
        );
    };
    return {
      getBlockById: (id: number) => blocks.get(id),
      getVoxelAt: (x: number, y: number, z: number) =>
        voxels.get(`${x},${y},${z}`)?.id ?? 0,
      getVoxelRotationAt: (x: number, y: number, z: number) =>
        BlockRotation.encode(
          PY_ROTATION,
          voxels.get(`${x},${y},${z}`)?.yRotation ?? 0,
        ),
      getCollisionAABBsAt: boxesOf,
      getWideBlocks: () => tracked.blocks(),
      getWideBlocksCovering: (x: number, y: number, z: number) =>
        tracked.covering(x, y, z),
    };
  }

  const place = (
    vx: number,
    vy: number,
    vz: number,
    type: number,
    yRotation = 0,
  ) => ({ vx, vy, vz, type, rotation: PY_ROTATION, yRotation });

  /** A floor under the screen and a wall behind it: both only touch it. */
  const room = (): Standing[] => {
    const standing: Standing[] = [];
    for (let x = 4; x <= 12; x++) {
      standing.push([x, 9, 8, STONE]);
      for (let y = 10; y <= 13; y++) standing.push([x, y, 7, STONE]);
    }
    return standing;
  };

  it("fits flush against a wall and on a floor", () => {
    const screen = [place(8, 10, 8, SCREEN)];
    expect(refuseBlockedWideUpdates(world(room()), screen)).toEqual(screen);
  });

  it("is refused where its far end would be inside a block", () => {
    const blocked = world([...room(), [10, 11, 8, STONE]]);
    expect(
      refuseBlockedWideUpdates(blocked, [place(8, 10, 8, SCREEN)]),
    ).toEqual([]);
    // The panel, three wide, ends before that voxel.
    const panel = [place(8, 10, 8, PANEL)];
    expect(refuseBlockedWideUpdates(blocked, panel)).toEqual(panel);
  });

  it("is refused when turned into the wall behind it", () => {
    expect(
      refuseBlockedWideUpdates(world(room()), [place(8, 10, 8, SCREEN, 4)]),
    ).toEqual([]);
  });

  it("is refused where another wide block reaches from further off", () => {
    const view = world([[8, 10, 8, SCREEN]]);
    expect(refuseBlockedWideUpdates(view, [place(8, 12, 8, SCREEN)])).toEqual(
      [],
    );
    expect(
      refuseBlockedWideUpdates(view, [place(8, 13, 8, SCREEN)]),
    ).toHaveLength(1);
    expect(refuseBlockedWideUpdates(view, [place(11, 10, 8, SCREEN)])).toEqual(
      [],
    );
    expect(
      refuseBlockedWideUpdates(view, [place(12, 10, 8, SCREEN)]),
    ).toHaveLength(1);
  });

  it("judges a batch as it will stand", () => {
    const view = world([[10, 11, 8, STONE]]);
    const cleared = [place(10, 11, 8, 0), place(8, 10, 8, SCREEN)];
    expect(refuseBlockedWideUpdates(view, cleared)).toEqual(cleared);

    const walled = [
      place(8, 10, 8, SCREEN),
      place(6, 10, 8, STONE),
      place(20, 10, 20, STONE),
    ];
    expect(refuseBlockedWideUpdates(world([]), walled)).toEqual(
      walled.slice(1),
    );

    const pair = [place(8, 10, 8, SCREEN), place(10, 10, 8, SCREEN)];
    expect(refuseBlockedWideUpdates(world([]), pair)).toEqual([pair[0]]);
  });

  it("never refuses breaking, plain blocks, or a wide block left as it is", () => {
    const view = world([
      [8, 10, 8, SCREEN],
      [10, 11, 8, STONE],
    ]);
    // The same batch takes the screen down and builds where it was.
    const writes = [place(8, 10, 8, 0), place(10, 10, 8, STONE)];
    expect(refuseBlockedWideUpdates(view, writes)).toEqual(writes);
    const air = [place(9, 11, 8, 0)];
    expect(refuseBlockedWideUpdates(view, air)).toEqual(air);
    // Already standing in a block (an older build): writing it again as it
    // is passes, turning it is judged.
    const same = [place(8, 10, 8, SCREEN)];
    expect(refuseBlockedWideUpdates(view, same)).toEqual(same);
  });

  it("refuses a block set into a standing wide block", () => {
    const view = world([
      [8, 10, 8, SCREEN],
      [8, 20, 8, PANEL],
    ]);
    // Its far end, its near side and its top edge are all taken.
    for (const [x, y, z] of [
      [10, 10, 8],
      [6, 11, 8],
      [9, 10, 8],
      [8, 12, 8],
      [8, 11, 8],
    ]) {
      expect(refuseBlockedWideUpdates(view, [place(x, y, z, STONE)])).toEqual(
        [],
      );
    }
    // Beside, behind, in front of and over it is free.
    for (const [x, y, z] of [
      [11, 10, 8],
      [8, 10, 7],
      [8, 10, 9],
      [8, 13, 8],
      [5, 10, 8],
    ]) {
      expect(
        refuseBlockedWideUpdates(view, [place(x, y, z, STONE)]),
      ).toHaveLength(1);
    }
    // A wide block the sweep finds by itself holds its space too.
    expect(refuseBlockedWideUpdates(view, [place(9, 21, 8, STONE)])).toEqual(
      [],
    );
    expect(
      refuseBlockedWideUpdates(view, [place(10, 20, 8, STONE)]),
    ).toHaveLength(1);
    // A slim post at the back of its voxel stays clear of the thin screen.
    expect(
      refuseBlockedWideUpdates(view, [place(9, 10, 8, POST)]),
    ).toHaveLength(1);
  });

  it("tracks every wide block but gives a collider only to the far-reaching", () => {
    const { wide } = setUp();
    wide.handleBlockUpdate(8, 10, 8, 0, PANEL);
    expect(wide.count).toBe(0);
    expect([...wide.blocks()]).toHaveLength(1);
    expect(wide.covering(9, 11, 8)).toHaveLength(1);
    expect(wide.covering(8, 10, 8)).toHaveLength(0);
    wide.handleBlockUpdate(8, 10, 8, PANEL, 0);
    expect([...wide.blocks()]).toHaveLength(0);
    expect(wide.covering(9, 11, 8)).toHaveLength(0);
  });
});
