import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { SilentWorker } = vi.hoisted(() => {
  /** Takes every job and never answers: these tests run no worker. */
  class SilentWorker extends EventTarget {
    onmessage: unknown = null;

    postMessage(): void {}

    terminate(): void {}
  }
  return { SilentWorker };
});

vi.mock("./workers/light-worker.ts?worker", () => ({ default: SilentWorker }));
vi.mock("./workers/mesh-worker.ts?worker", () => ({ default: SilentWorker }));
vi.mock("./workers/clouds-worker.ts?worker&inline", () => ({
  default: SilentWorker,
}));
vi.mock("./workers/far-terrain-worker.ts?worker&inline", () => ({
  default: SilentWorker,
}));
vi.mock("../../libs/workers/cull-worker.ts?worker&inline", () => ({
  default: SilentWorker,
}));
vi.mock("../../libs/workers/timeout-worker?worker&inline", () => ({
  default: SilentWorker,
}));
vi.mock("../../libs/workers/interval-worker?worker&inline", () => ({
  default: SilentWorker,
}));

import { BlockUtils } from "../../utils/block-utils";

import { BlockRotation, PY_ROTATION, Y_ROT_SEGMENTS } from "./block";
import { RawChunk } from "./raw-chunk";

import { World } from "./index";

// Blocks whose rotation bits are state (`rotationBitsAreState`) may select
// their dynamic parts with rules naming a rotation. The server
// (`Block::evaluate_rule`) and the mesher (`evaluate_block_rule`) compare
// those rules with the voxel's raw bits 16-23, so the client's collision,
// picking, passability and light rules must read the same bits, while the
// bits are never applied to boxes as a turn.

const DIGEST = "0123456789abcdef0123456789abcdef-1";
const TALL = { chunkSize: 16, maxHeight: 512, subChunks: 16 };

type Box = {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
};

const box = (
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): Box => ({ minX, minY, minZ, maxX, maxY, maxZ });

const cube = () => box(0, 0, 0, 1, 1, 1);

const block = (id: number, name: string, extra: Record<string, unknown>) => ({
  id,
  name,
  faces: [],
  aabbs: [cube()],
  isDynamic: false,
  isFluid: false,
  isSeeThrough: false,
  transparentStandalone: false,
  isOpaque: true,
  isTransparent: [false, false, false, false, false, false],
  ...extra,
});

/** A rule's rotation as the server serializes it: `{ PY: f32 radians }`. */
const served = (segment: number) => ({
  PY: Math.fround((segment * Math.PI * 2) / Y_ROT_SEGMENTS),
});

/** `stage` and/or `rotation` asked of the voxel `offset` away. */
const rule = (
  {
    stage = null,
    segment,
    id = null,
  }: { stage?: number | null; segment?: number; id?: number | null },
  offset = [0, 0, 0],
) => ({
  type: "simple",
  offset,
  id,
  stage,
  rotation: segment === undefined ? null : served(segment),
});

// A mirror of a contoured putting turf: each voxel keeps its four corner
// lifts in its stage and its elevation band in its y-rotation segment, and
// its collider is a grid sampled from the surface at each cell's centre.
const BANDS = [-1, -2, 0, 1];
const RISE = 6 / 16;

const turfHeight = (code: number, x: number, z: number) => {
  const h = (n: number) => (code >> n) & 1;
  const north = (1 - x) * h(0) + x * h(1);
  const south = (1 - x) * h(2) + x * h(3);
  const low = BANDS[code >> 4];
  return 1 + RISE * (low + north * (1 - z) + south * z);
};

const turfBoxes = (code: number): Box[] => {
  const mask = code & 15;
  const grid =
    mask === 0 || mask === 15 ? 1 : [3, 5, 10, 12].includes(mask) ? 2 : 4;
  const step = 1 / grid;
  const boxes: Box[] = [];
  for (let u = 0; u < grid; u++) {
    for (let v = 0; v < grid; v++) {
      const [x, z] = [u * step, v * step];
      const mid = turfHeight(code, x + step / 2, z + step / 2);
      boxes.push(box(x, 0, z, x + step, mid, z + step));
    }
  }
  return boxes;
};

const TURF = 40;
const GATE = 41;
const LAMP = 42;
const EDGE = 43;
const VANE = 44;

const CODES = [...Array(16 * BANDS.length).keys()];

const turfParts = CODES.map((code) => ({
  rule: rule({ stage: code & 15, segment: code >> 4 }),
  faces: [],
  aabbs: turfBoxes(code),
  isTransparent: [true, true, true, true, true, true],
}));

const registry = () => ({
  Air: block(0, "Air", { isEmpty: true, aabbs: [] }),
  Stone: block(1, "Stone", {}),
  Turf: block(TURF, "Turf", {
    isDynamic: true,
    rotationBitsAreState: true,
    isOpaque: false,
    isTransparent: [true, true, true, true, true, true],
    // As the turf declares: every variant's boxes at once.
    aabbs: turfParts.flatMap((part) => part.aabbs),
    dynamicPatterns: [{ parts: turfParts }],
  }),
  // Closed at segment 0, open at segment 3: passability by state bits.
  Gate: block(GATE, "Gate", {
    isDynamic: true,
    rotationBitsAreState: true,
    dynamicPatterns: [
      {
        parts: [
          {
            rule: rule({ segment: 0 }),
            faces: [],
            aabbs: [],
            isPassable: false,
          },
          {
            rule: rule({ segment: 3 }),
            faces: [],
            aabbs: [],
            isPassable: true,
          },
        ],
      },
    ],
  }),
  // Glows red only while its state bits hold segment 5.
  Lamp: block(LAMP, "Lamp", {
    isDynamic: true,
    rotationBitsAreState: true,
    isLight: true,
    dynamicPatterns: [
      {
        parts: [
          {
            rule: rule({ segment: 5 }),
            faces: [],
            aabbs: [],
            redLightLevel: 9,
          },
        ],
      },
    ],
  }),
  // A low lip that rises where its +x neighbour is turf in band 2 (the
  // neighbour's rotation bits are its state too).
  Edge: block(EDGE, "Edge", {
    isDynamic: true,
    aabbs: [box(0, 0, 0, 1, 0.25, 1)],
    dynamicPatterns: [
      {
        parts: [
          {
            rule: rule({ id: TURF, segment: 2 }, [1, 0, 0]),
            faces: [],
            aabbs: [box(0, 0, 0, 1, 0.75, 1)],
          },
        ],
      },
    ],
  }),
  // A real rotatable block whose parts are chosen by its rotation: a box
  // that is then turned with the voxel, as before.
  Vane: block(VANE, "Vane", {
    isDynamic: true,
    rotatable: true,
    yRotatable: true,
    aabbs: [cube()],
    dynamicPatterns: [
      {
        parts: [
          {
            rule: rule({ segment: 0 }),
            faces: [],
            aabbs: [box(0, 0, 0, 0.25, 1, 1)],
          },
          {
            rule: rule({ segment: 4 }),
            faces: [],
            aabbs: [box(0, 0, 0, 0.25, 0.5, 1)],
          },
        ],
      },
    ],
  }),
});

const plain = ({ minX, minY, minZ, maxX, maxY, maxZ }: Box) => ({
  minX,
  minY,
  minZ,
  maxX,
  maxY,
  maxZ,
});

const placed = (boxes: Box[], [x, y, z]: number[]) =>
  boxes.map((b) =>
    box(b.minX + x, b.minY + y, b.minZ + z, b.maxX + x, b.maxY + y, b.maxZ + z),
  );

/** Equal to within float noise, so the turned-box math cannot hide a miss. */
const expectBoxes = (actual: Box[], expected: Box[]) => {
  expect(actual).toHaveLength(expected.length);
  actual.forEach((a, i) => {
    const e = expected[i];
    for (const key of Object.keys(e) as (keyof Box)[]) {
      expect(a[key]).toBeCloseTo(e[key], 6);
    }
  });
};

/** Raw voxel words exactly as the server writes them. */
const word = (id: number, rotation: BlockRotation, stage = 0) =>
  BlockUtils.insertStage(
    BlockUtils.insertRotation(BlockUtils.insertID(0, id), rotation),
    stage,
  );

const turfWord = (code: number) =>
  word(TURF, BlockRotation.encode(PY_ROTATION, code >> 4), code & 15);

/** A world with the registry loaded and one real chunk at (0, 0). */
const worldWithChunk = async () => {
  const world = new World({});
  await world.preloadRegistry(registry(), DIGEST, TALL);
  world.isInitialized = true;
  const chunk = new RawChunk("0|0", [0, 0], {
    size: TALL.chunkSize,
    maxHeight: TALL.maxHeight,
    subChunks: TALL.subChunks,
    maxLightLevel: 15,
  });
  const size = TALL.chunkSize * TALL.maxHeight * TALL.chunkSize;
  chunk.voxels.data = new Uint32Array(size);
  chunk.lights.data = new Uint32Array(size);
  vi.spyOn(world, "getChunkByPosition").mockImplementation((x, y, z) =>
    x >= 0 && x < 16 && z >= 0 && z < 16 && y >= 0 && y < TALL.maxHeight
      ? (chunk as never)
      : undefined,
  );
  return { world, chunk };
};

beforeEach(() => {
  const makeCanvas = () => {
    const canvas: Record<string, unknown> = { width: 0, height: 0, style: {} };
    const context = new Proxy({} as Record<string | symbol, unknown>, {
      get: (target, key) =>
        key === "canvas"
          ? canvas
          : key in target
            ? target[key]
            : () => ({ data: new Uint8ClampedArray(4) }),
    });
    canvas.getContext = () => context;
    return canvas;
  };
  vi.stubGlobal("document", { createElement: makeCanvas });
  vi.stubGlobal("window", {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    navigator: { hardwareConcurrency: 4 },
    devicePixelRatio: 1,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("rules on blocks whose rotation bits are state", () => {
  it("collide every turf band and corner mask as the matching part declares", async () => {
    const { world, chunk } = await worldWithChunk();
    const at = [3, 20, 5];
    for (const code of CODES) {
      chunk.setRawValue(at[0], at[1], at[2], turfWord(code));
      const expected = turfBoxes(code);
      const inWorld = placed(expected, at);
      const top = Math.max(...expected.map((b) => b.maxY));

      // The rotation-for-display accessor still reads these voxels unturned.
      const shown = world.getVoxelRotationAt(at[0], at[1], at[2]);
      expect(BlockRotation.decode(shown)).toEqual([PY_ROTATION, 0]);
      expect(
        BlockRotation.decode(world.getVoxelRuleRotationAt(at[0], at[1], at[2])),
      ).toEqual([PY_ROTATION, code >> 4]);

      expectBoxes(world.getCollisionAABBsAt(at[0], at[1], at[2]), inWorld);
      expectBoxes(
        world.collisionBoxesForSweep(at[0], at[1], at[2]).map(plain),
        inWorld,
      );
      expectBoxes(world.getBlockAABBsAt(at[0], at[1], at[2]), expected);
      expect(
        world.getBlockAABBTopByIdAt(TURF, at[0], at[1], at[2]),
      ).toBeCloseTo(top, 6);
    }
  });

  it("stands a raised band above the flat floor instead of on every variant at once", async () => {
    const { world, chunk } = await worldWithChunk();
    // Band index 3 (+1 rise) with all four corners lifted: the top sits at
    // 1 + 2 * 6/16 above the voxel's floor.
    const code = (3 << 4) | 15;
    chunk.setRawValue(1, 10, 1, turfWord(code));
    const boxes = world.getCollisionAABBsAt(1, 10, 1);
    expect(boxes).toHaveLength(1);
    // Read as unturned, the bits named band index 0 (-1 rise) with the same
    // corners instead: a top at 1.0, and the player sank 0.75 into the hill.
    expect(boxes[0].maxY).toBeCloseTo(10 + 1 + 2 * RISE, 6);
  });

  it("reads passability from the state bits", async () => {
    const { world, chunk } = await worldWithChunk();
    chunk.setRawValue(
      2,
      2,
      2,
      word(GATE, BlockRotation.encode(PY_ROTATION, 0)),
    );
    expect(world.getCollisionAABBsAt(2, 2, 2)).toHaveLength(1);
    chunk.setRawValue(
      2,
      2,
      2,
      word(GATE, BlockRotation.encode(PY_ROTATION, 3)),
    );
    expect(world.getCollisionAABBsAt(2, 2, 2)).toHaveLength(0);
    expect(world.collisionBoxesForSweep(2, 2, 2)).toHaveLength(0);
  });

  it("reads light-level rules from the state bits on the main thread", async () => {
    const { world, chunk } = await worldWithChunk();
    const lamp = world.getBlockById(LAMP);
    chunk.setRawValue(
      4,
      4,
      4,
      word(LAMP, BlockRotation.encode(PY_ROTATION, 5)),
    );
    expect(
      BlockUtils.getBlockTorchLightLevelAt(lamp, "RED", [4, 4, 4], world),
    ).toBe(9);
    chunk.setRawValue(
      4,
      4,
      4,
      word(LAMP, BlockRotation.encode(PY_ROTATION, 4)),
    );
    expect(
      BlockUtils.getBlockTorchLightLevelAt(lamp, "RED", [4, 4, 4], world),
    ).toBe(0);
  });

  it("reads a neighbour's state bits through an offset rule", async () => {
    const { world, chunk } = await worldWithChunk();
    chunk.setRawValue(5, 3, 5, word(EDGE, new BlockRotation()));
    chunk.setRawValue(6, 3, 5, turfWord((2 << 4) | 0));
    expect(world.getCollisionAABBsAt(5, 3, 5)[0].maxY).toBeCloseTo(3.75, 6);
    chunk.setRawValue(6, 3, 5, turfWord((1 << 4) | 0));
    expect(world.getCollisionAABBsAt(5, 3, 5)[0].maxY).toBeCloseTo(3.25, 6);
  });

  it("leaves a rotatable block choosing by its rotation and turning with it", async () => {
    const { world, chunk } = await worldWithChunk();
    chunk.setRawValue(
      7,
      1,
      7,
      word(VANE, BlockRotation.encode(PY_ROTATION, 0)),
    );
    expectBoxes(world.getCollisionAABBsAt(7, 1, 7), [box(7, 1, 7, 7.25, 2, 8)]);

    // Segment 4 picks the short part and turns it a quarter around y.
    const rotation = BlockRotation.encode(PY_ROTATION, 4);
    chunk.setRawValue(7, 1, 7, word(VANE, rotation));
    const turned = rotation.rotateAABB(
      world.getBlockById(VANE).dynamicPatterns![0].parts[1].aabbs[0] as never,
    );
    expectBoxes(
      world.getCollisionAABBsAt(7, 1, 7),
      placed([turned], [7, 1, 7]),
    );
    expect(turned.maxY).toBe(0.5);
    expect(turned.maxX - turned.minX).toBeCloseTo(1, 6);

    // An unnamed segment matches no part: the static cube, turned.
    chunk.setRawValue(
      7,
      1,
      7,
      word(VANE, BlockRotation.encode(PY_ROTATION, 8)),
    );
    expectBoxes(world.getCollisionAABBsAt(7, 1, 7), [box(7, 1, 7, 8, 2, 8)]);
  });
});

describe("BlockUtils.evaluateBlockRule", () => {
  const lookups = (shown: number, raw: number) => ({
    getVoxelAt: () => 1,
    getVoxelStageAt: () => 0,
    getVoxelRotationAt: () => BlockRotation.encode(PY_ROTATION, shown),
    getVoxelRuleRotationAt: () => BlockRotation.encode(PY_ROTATION, raw),
  });
  const named = rule({ segment: 2 }) as never;

  it("compares a rule's rotation with the rule rotation when given", () => {
    expect(BlockUtils.evaluateBlockRule(named, [0, 0, 0], lookups(0, 2))).toBe(
      true,
    );
    expect(BlockUtils.evaluateBlockRule(named, [0, 0, 0], lookups(2, 0))).toBe(
      false,
    );
  });

  it("falls back to the voxel rotation without one", () => {
    const { getVoxelRuleRotationAt: _, ...rest } = lookups(2, 0);
    expect(BlockUtils.evaluateBlockRule(named, [0, 0, 0], rest)).toBe(true);
  });
});
