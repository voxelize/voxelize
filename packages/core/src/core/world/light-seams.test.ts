import { beforeAll, describe, expect, it, vi } from "vitest";

import type { Coords3 } from "../../types";
import { BlockUtils, ChunkUtils, LightColor } from "../../utils";

import { Block, BlockRotation } from "./block";
import {
  DisplayRimBatch,
  displayRelightUpdates,
  displayRimRemovals,
} from "./display-blocks";
import {
  analyzeLightOperations,
  buildLightJobs,
  floodLight,
  groupLightJobs,
  LightJobGroup,
  LightNode,
  LightWorkerResult,
  mergeSingleColorResult,
  packLightSeeds,
  ProcessedUpdate,
  removeLightsBatch,
  VoxelLightVolume,
  VoxelLightVolumeOptions,
} from "./lighting";
import { RawChunk, RawChunkOptions } from "./raw-chunk";
import { Registry } from "./registry";

// Some tests here are long synchronous simulations, seconds of CPU on a busy
// host. Vitest fails a synchronous test that overruns its timeout (vitest 1
// let it pass), so this file gets a budget that fits them.
vi.setConfig({ testTimeout: 60_000 });

/**
 * The client's whole relight path, end to end: an edit is analysed on the
 * main thread, split into light jobs with their bounding boxes, run through
 * the real light worker module on a snapshot of the chunks in each box, and
 * merged back through the box columns — then compared, voxel for voxel,
 * against the same world lit from scratch. A BFS light field is a pure
 * function of blocks and emitters, so any difference is a seam the player
 * would see until a reload.
 */

const AIR = 0;
const STONE = 1;
const TORCH = 2;
const DIM_LAMP = 3;
const SWITCH_LAMP = 4;
const WARM_LAMP = 5;
const AMBER_PANE = 7;
const AZURE_PANE = 8;
const WHITE_LAMP = 9;
/** Ice as the server has it (opaque, as main's), and as a client draws it. */
const SERVER_ICE = 10;
const ICE = 11;
/** The amber pane as the server has it: no filter, plain glass to light. */
const SERVER_AMBER = 12;

const TORCH_LEVEL = 15;
const DIM_LEVEL = 6;

const FLOOR_Y = 4;
const Y = FLOOR_Y + 1;

const CHUNK_OPTIONS: RawChunkOptions = {
  size: 16,
  maxHeight: 16,
  maxLightLevel: 15,
  subChunks: 2,
};

const VOLUME_OPTIONS: VoxelLightVolumeOptions = {
  chunkSize: CHUNK_OPTIONS.size,
  maxHeight: CHUNK_OPTIONS.maxHeight,
  maxLightLevel: CHUNK_OPTIONS.maxLightLevel,
  minChunk: [-3, -2],
  maxChunk: [3, 2],
};

const COLORS: LightColor[] = ["RED", "GREEN", "BLUE"];

const block = (id: number, name: string, props: Partial<Block> = {}): Block =>
  ({
    id,
    name,
    isOpaque: false,
    isTransparent: Array(6).fill(true),
    lightAttenuation: 0,
    isLight: false,
    redLightLevel: 0,
    greenLightLevel: 0,
    blueLightLevel: 0,
    rotatable: false,
    yRotatable: false,
    aabbs: [],
    ...props,
  }) as unknown as Block;

const lamp = (id: number, name: string, r: number, g: number, b: number) =>
  block(id, name, {
    isLight: true,
    redLightLevel: r,
    greenLightLevel: g,
    blueLightLevel: b,
  });

/** Lit at stage 1, dark at stage 0: a lamp its owner switches. */
const switchLamp = () =>
  block(SWITCH_LAMP, "Switch Lamp", {
    dynamicPatterns: [
      {
        parts: [
          {
            rule: {
              type: "simple",
              offset: [0, 0, 0],
              id: null,
              rotation: null,
              stage: 1,
            },
            aabbs: [],
            faces: [],
            isTransparent: Array(6).fill(true),
            redLightLevel: TORCH_LEVEL,
            greenLightLevel: TORCH_LEVEL,
            blueLightLevel: TORCH_LEVEL,
          },
          {
            rule: { type: "none" },
            aabbs: [],
            faces: [],
            isTransparent: Array(6).fill(true),
            redLightLevel: 0,
            greenLightLevel: 0,
            blueLightLevel: 0,
          },
        ],
      },
    ],
  } as unknown as Partial<Block>);

const BLOCKS: Block[] = [
  block(AIR, "Air"),
  block(STONE, "Stone", {
    isOpaque: true,
    isTransparent: [false, false, false, false, false, false],
  }),
  lamp(TORCH, "Torch", TORCH_LEVEL, TORCH_LEVEL - 1, TORCH_LEVEL - 4),
  lamp(DIM_LAMP, "Dim Lamp", DIM_LEVEL, DIM_LEVEL, DIM_LEVEL),
  switchLamp(),
  lamp(WARM_LAMP, "Warm Lamp", 12, 7, 2),
  // Stained panes that take levels off red, green and blue (lightFilter),
  // as the server's `lights_tests.rs` declares them.
  block(AMBER_PANE, "Amber Pane", { lightFilter: [0, 2, 8] }),
  block(AZURE_PANE, "Azure Pane", { lightFilter: [8, 3, 0] }),
  lamp(WHITE_LAMP, "White Lamp", 15, 15, 15),
  block(SERVER_ICE, "Server Ice", {
    isOpaque: true,
    isTransparent: [false, false, false, false, false, false],
  }),
  // A client's display override of it: see-through, taking 2 levels off.
  block(ICE, "Ice", { lightAttenuation: 2 }),
  block(SERVER_AMBER, "Server Amber Pane"),
];

const registry = new Registry();
for (const b of BLOCKS) {
  registry.blocksById.set(b.id, b);
  registry.blocksByName.set(b.name, b);
  registry.nameMap.set(b.name, b.id);
  registry.idMap.set(b.id, b.name);
}

type WorkerMessage = { data: Record<string, unknown> };
let runWorker: (message: Record<string, unknown>) => {
  results: LightWorkerResult[];
};

beforeAll(async () => {
  // The worker module installs a global `onmessage` and answers through
  // `postMessage`; drive the real module in-process.
  const scope = globalThis as unknown as {
    onmessage: ((event: WorkerMessage) => void) | null;
    postMessage: (message: unknown) => void;
  };
  let reply: { results: LightWorkerResult[] } | null = null;
  scope.onmessage = null;
  scope.postMessage = (message) => {
    reply = message as { results: LightWorkerResult[] };
  };
  await import("./workers/light-worker");
  const handler = scope.onmessage as unknown as (event: WorkerMessage) => void;
  handler({ data: { type: "init", registryData: registry.serialize() } });
  runWorker = (message) => {
    reply = null;
    handler({ data: message });
    if (!reply) throw new Error("light worker did not answer");
    return reply;
  };
});

/** A walled-off slab of chunks: a stone floor, air above, no sunlight. */
class ClientWorld implements VoxelLightVolume {
  options = VOLUME_OPTIONS;
  chunks = new Map<string, RawChunk>();

  constructor() {
    const { size, maxHeight } = CHUNK_OPTIONS;
    const [minCX, minCZ] = VOLUME_OPTIONS.minChunk;
    const [maxCX, maxCZ] = VOLUME_OPTIONS.maxChunk;
    for (let cx = minCX; cx <= maxCX; cx++) {
      for (let cz = minCZ; cz <= maxCZ; cz++) {
        const chunk = new RawChunk(`${cx}|${cz}`, [cx, cz], CHUNK_OPTIONS);
        chunk.voxels.data = new Uint32Array(size * maxHeight * size);
        chunk.lights.data = new Uint32Array(size * maxHeight * size);
        this.chunks.set(ChunkUtils.getChunkName([cx, cz]), chunk);
        for (let x = 0; x < size; x++) {
          for (let z = 0; z < size; z++) {
            chunk.setVoxel(cx * size + x, FLOOR_Y, cz * size + z, STONE);
          }
        }
      }
    }
  }

  chunkAt(vx: number, vz: number) {
    const coords = ChunkUtils.mapVoxelToChunk([vx, 0, vz], CHUNK_OPTIONS.size);
    return this.chunks.get(ChunkUtils.getChunkName(coords));
  }

  getBlockAt(x: number, y: number, z: number) {
    return registry.blocksById.get(this.getVoxelAt(x, y, z)) ?? null;
  }
  getVoxelAt(x: number, y: number, z: number) {
    return this.chunkAt(x, z)?.getVoxel(x, y, z) ?? AIR;
  }
  getVoxelRotationAt(x: number, y: number, z: number) {
    return this.chunkAt(x, z)?.getVoxelRotation(x, y, z) ?? new BlockRotation();
  }
  getVoxelStageAt(x: number, y: number, z: number) {
    return this.chunkAt(x, z)?.getVoxelStage(x, y, z) ?? 0;
  }
  getSunlightAt(x: number, y: number, z: number) {
    return this.chunkAt(x, z)?.getSunlight(x, y, z) ?? 0;
  }
  setSunlightAt(x: number, y: number, z: number, level: number) {
    this.chunkAt(x, z)?.setSunlight(x, y, z, level);
  }
  getTorchLightAt(x: number, y: number, z: number, color: LightColor) {
    return this.chunkAt(x, z)?.getTorchLight(x, y, z, color) ?? 0;
  }
  setTorchLightAt(
    x: number,
    y: number,
    z: number,
    level: number,
    color: LightColor,
  ) {
    this.chunkAt(x, z)?.setTorchLight(x, y, z, level, color);
  }

  /** Writes the blocks and returns what the main thread hands the analysis. */
  private write(
    edits: { voxel: Coords3; id: number; stage?: number }[],
  ): ProcessedUpdate[] {
    return edits.map(({ voxel, id, stage = 0 }) => {
      const [x, y, z] = voxel;
      const chunk = this.chunkAt(x, z);
      if (!chunk) throw new Error(`edit outside the world at ${voxel}`);
      const oldId = this.getVoxelAt(x, y, z);
      const oldStage = this.getVoxelStageAt(x, y, z);
      const rotation = new BlockRotation();
      chunk.setVoxel(x, y, z, id);
      chunk.setVoxelStage(x, y, z, stage);
      return {
        voxel,
        oldId,
        newId: id,
        oldBlock: registry.blocksById.get(oldId)!,
        newBlock: registry.blocksById.get(id)!,
        oldRotation: rotation,
        newRotation: rotation,
        oldStage,
        stage,
      };
    });
  }

  /** One batch through the light workers, as World.processLightUpdates runs it. */
  edit(edits: { voxel: Coords3; id: number; stage?: number }[]) {
    this.relight(this.write(edits));
  }

  /** Writes a block with no relight: the voxel data a chunk arrives with. */
  place(voxel: Coords3, id: number) {
    const [x, y, z] = voxel;
    this.chunkAt(x, z)!.setVoxel(x, y, z, id);
  }

  /**
   * Turns every `from` voxel into `to` with no relight: a client drawing its
   * own block over the server's (the same voxel, the registry's other
   * definition of it), its light still the server's.
   */
  swap(from: number, to: number): Coords3[] {
    const swapped: Coords3[] = [];
    this.forEachVoxel((x, y, z) => {
      if (this.getVoxelAt(x, y, z) !== from) return;
      this.place([x, y, z], to);
      swapped.push([x, y, z]);
    });
    return swapped;
  }

  /** Analysed updates through the light workers, as World runs a batch. */
  relight(
    updates: ProcessedUpdate[],
    removals: { red: Coords3[]; green: Coords3[]; blue: Coords3[] } = {
      red: [],
      green: [],
      blue: [],
    },
  ) {
    const ops = analyzeLightOperations(this, updates);
    ops.removals.red.push(...removals.red);
    ops.removals.green.push(...removals.green);
    ops.removals.blue.push(...removals.blue);
    if (
      removals.red.length + removals.green.length + removals.blue.length >
      0
    ) {
      ops.hasOperations = true;
    }
    if (!ops.hasOperations) return;

    let jobCount = 0;
    const jobs = buildLightJobs(
      ops,
      0,
      VOLUME_OPTIONS,
      (color) => `${color}-${jobCount++}`,
    );

    // Every group of a batch reads the chunks as they stood when the batch
    // started; results only land once the whole batch is back.
    const groups = groupLightJobs(jobs, VOLUME_OPTIONS);
    const answers = groups.map((group) => runWorker(this.groupMessage(group)));

    groups.forEach((group, groupIndex) => {
      const { results } = answers[groupIndex];
      expect(results.map((result) => result.jobId)).toEqual(
        group.jobs.map((job) => job.jobId),
      );
      group.jobs.forEach((job, index) => {
        const result = results[index];
        expect(result.pendingFloods ?? []).toEqual([]);
        expect(result.pendingRemovals ?? []).toEqual([]);
        // Over the rows the job says it wrote, as World.applyBatchResults
        // merges it: a row left out here would read dark below.
        for (const { coords, lights, minY, maxY } of result.modifiedChunks) {
          const chunk = this.chunks.get(ChunkUtils.getChunkName(coords));
          if (!chunk) continue;
          mergeSingleColorResult(
            chunk as unknown as Parameters<typeof mergeSingleColorResult>[0],
            lights as Uint32Array,
            job.color,
            job.boundingBox,
            minY,
            maxY,
          );
        }
      });
    });

    this.snapshotChunksCopied += groups.reduce(
      (count, group) => count + group.reachableCount,
      0,
    );
    this.boxChunksPerJob += jobs.reduce((count, job) => {
      const [group] = groupLightJobs([job], VOLUME_OPTIONS);
      return (
        count +
        (group.maxChunk[0] - group.minChunk[0] + 1) *
          (group.maxChunk[1] - group.minChunk[1] + 1)
      );
    }, 0);
  }

  /** Chunk copies the edits so far sent to the workers. */
  snapshotChunksCopied = 0;
  /** What they would have sent as one whole box per job. */
  boxChunksPerJob = 0;

  /** Mirrors World.executeLightJobGroup's snapshot of a group's chunks. */
  private groupMessage(group: LightJobGroup) {
    const [minCX, minCZ] = group.minChunk;
    const [maxCX, maxCZ] = group.maxChunk;

    const chunksData: (object | null)[] = [];
    let index = 0;
    for (let cx = minCX; cx <= maxCX; cx++) {
      for (let cz = minCZ; cz <= maxCZ; cz++) {
        const chunk = group.reachable[index++]
          ? this.chunks.get(ChunkUtils.getChunkName([cx, cz]))
          : undefined;
        chunksData.push(
          chunk
            ? {
                id: chunk.id,
                x: cx,
                z: cz,
                voxels: new Uint32Array(chunk.voxels.data).buffer,
                lights: new Uint32Array(chunk.lights.data).buffer,
                transferMode: "transfer",
                options: CHUNK_OPTIONS,
              }
            : null,
        );
      }
    }

    return {
      type: "batchOperations",
      jobs: group.jobs.map(({ jobId, color, boundingBox, lightOps }) => ({
        jobId,
        color,
        boundingBox,
        seeds: packLightSeeds(lightOps),
      })),
      chunksData,
      chunkGridDimensions: [maxCX - minCX + 1, maxCZ - minCZ + 1],
      chunkGridOffset: [minCX, minCZ],
      options: { ...VOLUME_OPTIONS, subChunks: CHUNK_OPTIONS.subChunks },
    };
  }

  /**
   * As {@link relitFromScratch}, with the sky's light poured in at the top
   * of every column as well.
   */
  relitWithSkyFromScratch(): ClientWorld {
    const fresh = this.relitFromScratch();
    const top = CHUNK_OPTIONS.maxHeight - 1;
    const seeds: LightNode[] = [];
    fresh.forEachVoxel((x, y, z) => {
      if (y !== top || fresh.getBlockAt(x, y, z)?.isOpaque) return;
      fresh.setSunlightAt(x, y, z, CHUNK_OPTIONS.maxLightLevel);
      seeds.push({ voxel: [x, y, z], level: CHUNK_OPTIONS.maxLightLevel });
    });
    floodLight(fresh, seeds, "SUNLIGHT");
    return fresh;
  }

  /** Every voxel of the world, lit again from nothing but its emitters. */
  relitFromScratch(): ClientWorld {
    const fresh = new ClientWorld();
    for (const [name, chunk] of this.chunks) {
      fresh.chunks.get(name)!.voxels.data.set(chunk.voxels.data);
    }
    for (const color of COLORS) {
      const seeds = fresh.emitters(color);
      for (const { voxel, level } of seeds) {
        fresh.setTorchLightAt(...voxel, level, color);
      }
      floodLight(fresh, seeds, color);
    }
    return fresh;
  }

  emitters(color: LightColor) {
    const seeds: { voxel: Coords3; level: number }[] = [];
    const access = {
      getVoxelAt: (x: number, y: number, z: number) => this.getVoxelAt(x, y, z),
      getVoxelRotationAt: (x: number, y: number, z: number) =>
        this.getVoxelRotationAt(x, y, z),
      getVoxelStageAt: (x: number, y: number, z: number) =>
        this.getVoxelStageAt(x, y, z),
    };
    this.forEachVoxel((x, y, z) => {
      const b = this.getBlockAt(x, y, z);
      if (!b) return;
      const level = BlockUtils.getBlockTorchLightLevelAt(
        b,
        color,
        [x, y, z],
        access,
      );
      if (level > 0) seeds.push({ voxel: [x, y, z], level });
    });
    return seeds;
  }

  forEachVoxel(visit: (x: number, y: number, z: number) => void) {
    const { size, maxHeight } = CHUNK_OPTIONS;
    for (const chunk of this.chunks.values()) {
      const [x0, , z0] = chunk.min;
      for (let x = x0; x < x0 + size; x++) {
        for (let y = 0; y < maxHeight; y++) {
          for (let z = z0; z < z0 + size; z++) visit(x, y, z);
        }
      }
    }
  }
}

/** Every voxel whose light differs from a from-scratch relight. */
const seamsIn = (world: ClientWorld) => {
  const truth = world.relitFromScratch();
  const seams: string[] = [];
  world.forEachVoxel((x, y, z) => {
    for (const color of COLORS) {
      const got = world.getTorchLightAt(x, y, z, color);
      const want = truth.getTorchLightAt(x, y, z, color);
      if (got !== want) seams.push(`${color} (${x},${y},${z}) ${got}≠${want}`);
    }
  });
  return seams;
};

const expectNoSeams = (world: ClientWorld) => {
  const seams = seamsIn(world);
  expect(seams.slice(0, 8), `${seams.length} voxel(s) off`).toEqual([]);
};

describe("client relight across job boxes and chunk borders", () => {
  it("breaking one of two torches 17 apart leaves the other's light whole", () => {
    // The in-game repro: torches 17 blocks apart on one floor, the far one
    // broken. Its job box is ±15 around it, so the near torch sits just
    // outside the box that its field gets merged through.
    const world = new ClientWorld();
    world.edit([{ voxel: [-1, Y, 0], id: TORCH }]);
    world.edit([{ voxel: [16, Y, 0], id: TORCH }]);
    expectNoSeams(world);

    world.edit([{ voxel: [16, Y, 0], id: AIR }]);
    expectNoSeams(world);
    // One block past the box edge, the near torch's light still falls off
    // one step at a time instead of stopping dead.
    expect(world.getTorchLightAt(0, Y, 0, "RED")).toBe(TORCH_LEVEL - 1);
    expect(world.getTorchLightAt(1, Y, 0, "RED")).toBe(TORCH_LEVEL - 2);
  });

  it("placing a torch in a lamp's glow does not cut a farther lamp off on the box edge", () => {
    // The glowberry case: a new torch's cell is cleared of the light it held
    // before it is lit, which is a removal of that light's colour. Two warm
    // lamps' fields touch; the second lamp stands outside the torch's box.
    const world = new ClientWorld();
    world.edit([{ voxel: [8, Y, 0], id: WARM_LAMP }]);
    world.edit([{ voxel: [20, Y, 1], id: WARM_LAMP }]);
    expectNoSeams(world);

    world.edit([{ voxel: [0, Y, 0], id: TORCH }]);
    expectNoSeams(world);
  });

  it("a chain of torches loses exactly the broken one's light", () => {
    const world = new ClientWorld();
    for (const x of [-40, -28, -16, -4, 8, 20, 32]) {
      world.edit([{ voxel: [x, Y, 1], id: TORCH }]);
    }
    expectNoSeams(world);
    world.edit([{ voxel: [8, Y, 1], id: AIR }]);
    expectNoSeams(world);
    world.edit([{ voxel: [-28, Y, 1], id: AIR }]);
    expectNoSeams(world);
  });

  it("a dim lamp beside a bright one keeps shining when the bright one goes", () => {
    const world = new ClientWorld();
    world.edit([{ voxel: [15, Y, 15], id: DIM_LAMP }]);
    world.edit([{ voxel: [16, Y, 15], id: TORCH }]);
    expect(world.getTorchLightAt(15, Y, 15, "RED")).toBe(TORCH_LEVEL - 1);

    world.edit([{ voxel: [16, Y, 15], id: AIR }]);
    expect(world.getTorchLightAt(15, Y, 15, "RED")).toBe(DIM_LEVEL);
    expect(world.getTorchLightAt(17, Y, 15, "RED")).toBe(DIM_LEVEL - 2);
    expectNoSeams(world);
  });

  it("a row of switched lamps goes dark together and one at a time", () => {
    const row: Coords3[] = [-2, -1, 0, 1, 2].map((x) => [x, Y, -1]);
    const world = new ClientWorld();
    world.edit(row.map((voxel) => ({ voxel, id: SWITCH_LAMP, stage: 1 })));
    expectNoSeams(world);

    // One at a time: each switched-off lamp's neighbours still shine.
    world.edit([{ voxel: row[2], id: SWITCH_LAMP, stage: 0 }]);
    expectNoSeams(world);
    world.edit([{ voxel: row[0], id: SWITCH_LAMP, stage: 0 }]);
    expectNoSeams(world);

    // Back on, then the whole row off in one packet.
    world.edit(row.map((voxel) => ({ voxel, id: SWITCH_LAMP, stage: 1 })));
    expectNoSeams(world);
    world.edit(row.map((voxel) => ({ voxel, id: SWITCH_LAMP, stage: 0 })));
    expectNoSeams(world);
    expect(world.getTorchLightAt(0, Y, -1, "RED")).toBe(0);
  });

  it("random torch and stone edits across chunk borders never leave a seam", () => {
    // A seeded walk of places and breaks around the chunk corner at the
    // origin: torches, lamps, and stone walls that cut fields apart. Around
    // the origin is deliberate: the worker's caches once keyed chunks and
    // voxels on a lossy hash, and chunk (-1,-1) collided with (1,1).
    let seed = 0x5eed;
    const random = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const pick = <T>(items: T[]) => items[Math.floor(random() * items.length)];

    const world = new ClientWorld();
    const ids = [TORCH, TORCH, WARM_LAMP, DIM_LAMP, STONE, STONE, AIR, AIR];
    for (let step = 0; step < 40; step++) {
      const voxel: Coords3 = [
        Math.floor(random() * 40) - 20,
        Y + Math.floor(random() * 3),
        Math.floor(random() * 24) - 12,
      ];
      const id = pick(ids);
      world.edit([{ voxel, id }]);
      const seams = seamsIn(world);
      expect(
        seams.slice(0, 4),
        `step ${step}: ${id} at ${voxel}, ${seams.length} voxel(s) off`,
      ).toEqual([]);
    }
  });

  it("fires lit and put out all over a forest relight whole from one snapshot per area", () => {
    // What a spreading fire sends: every batch lights some cells and puts
    // others out, scattered across many chunks, and the seeds chain into one
    // box. Each colour used to copy that whole box for itself.
    let seed = 0xf12e;
    const random = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const cell = (): Coords3 => [
      Math.floor(random() * 96) - 44,
      Y + Math.floor(random() * 3),
      Math.floor(random() * 64) - 28,
    ];

    const world = new ClientWorld();
    const burning: Coords3[] = [];
    for (let batch = 0; batch < 8; batch++) {
      const lit = Array.from({ length: 12 }, cell);
      const out = burning.splice(0, Math.min(burning.length, 8));
      world.edit([
        ...out.map((voxel) => ({ voxel, id: AIR })),
        ...lit.map((voxel) => ({ voxel, id: WARM_LAMP })),
      ]);
      burning.push(...lit);
      const seams = seamsIn(world);
      expect(
        seams.slice(0, 4),
        `batch ${batch}: ${seams.length} voxel(s) off`,
      ).toEqual([]);
    }

    // Three colours over the same chunks: one copy where there were three.
    expect(world.boxChunksPerJob).toBeGreaterThan(0);
    expect(world.snapshotChunksCopied * 3).toBeLessThanOrEqual(
      world.boxChunksPerJob,
    );
  });

  it("seeds along a diagonal leave the chunks their light cannot reach out of the snapshot", () => {
    // Lamps 20 apart on a diagonal chain into one box; the corners of that
    // box are further than any light travels from every lamp.
    const world = new ClientWorld();
    const diagonal: Coords3[] = [-2, -1, 0, 1, 2].map((step) => [
      8 + step * 20,
      Y,
      8 + step * 14,
    ]);
    world.edit(diagonal.map((voxel) => ({ voxel, id: TORCH })));
    expectNoSeams(world);
    world.edit(diagonal.map((voxel) => ({ voxel, id: AIR })));
    expectNoSeams(world);

    // Six jobs (three colours, twice) of a 7x5 box each, against the
    // chunks within reach of a lamp, copied once per edit.
    expect(world.boxChunksPerJob).toBe(6 * 35);
    expect(world.snapshotChunksCopied).toBeLessThan(2 * 35);
  });
});

/**
 * A stone wall across the whole world at `x` but for `windows`: light from
 * one side reaches the other only through them (mirrors the server's
 * `wall_with_windows`).
 */
const wallWithWindows = (
  x: number,
  windows: { voxel: Coords3; id: number }[],
) => {
  const edits: { voxel: Coords3; id: number }[] = [];
  const [minCX, minCZ] = VOLUME_OPTIONS.minChunk;
  const [maxCX, maxCZ] = VOLUME_OPTIONS.maxChunk;
  for (let y = Y; y < CHUNK_OPTIONS.maxHeight; y++) {
    for (let z = minCZ * 16; z < (maxCZ + 1) * 16; z++) {
      if (
        windows.some(
          ({ voxel }) => voxel[0] === x && voxel[1] === y && voxel[2] === z,
        )
      ) {
        continue;
      }
      edits.push({ voxel: [x, y, z], id: STONE });
    }
  }
  void minCX;
  void maxCX;
  return [...edits, ...windows];
};

const rgbAt = (world: ClientWorld, voxel: Coords3) =>
  COLORS.map((color) => world.getTorchLightAt(...voxel, color));

describe("coloured light through stained panes (lightFilter)", () => {
  it("a stained pane filters torchlight channel by channel, as the server does", () => {
    const world = new ClientWorld();
    world.edit(wallWithWindows(2, [{ voxel: [2, Y, 0], id: AMBER_PANE }]));
    world.edit([{ voxel: [0, Y, 0], id: WHITE_LAMP }]);
    expect(rgbAt(world, [1, Y, 0])).toEqual([14, 14, 14]);
    expect(rgbAt(world, [2, Y, 0])).toEqual([13, 11, 5]);
    expect(rgbAt(world, [3, Y, 0])).toEqual([12, 10, 4]);
    expectNoSeams(world);
  });

  it("torchlight through amber and azure comes out green in either order", () => {
    const seen: number[][] = [];
    for (const [first, second] of [
      [AMBER_PANE, AZURE_PANE],
      [AZURE_PANE, AMBER_PANE],
    ]) {
      const world = new ClientWorld();
      world.edit(wallWithWindows(2, [{ voxel: [2, Y, 0], id: first }]));
      world.edit(wallWithWindows(3, [{ voxel: [3, Y, 0], id: second }]));
      world.edit([{ voxel: [0, Y, 0], id: WHITE_LAMP }]);
      const [r, g, b] = rgbAt(world, [4, Y, 0]);
      expect(g).toBeGreaterThan(r);
      expect(g).toBeGreaterThan(b);
      expectNoSeams(world);
      seen.push([r, g, b]);
    }
    expect(seen[0]).toEqual(seen[1]);
  });

  it("swapping a pane for another colour relights like a fresh flood", () => {
    const world = new ClientWorld();
    world.edit(wallWithWindows(2, [{ voxel: [2, Y, 0], id: AMBER_PANE }]));
    world.edit([{ voxel: [0, Y, 0], id: WHITE_LAMP }]);
    world.edit([{ voxel: [2, Y, 0], id: AZURE_PANE }]);
    expect(rgbAt(world, [3, Y, 0])).toEqual([4, 9, 12]);
    expectNoSeams(world);
    world.edit([{ voxel: [2, Y, 0], id: AIR }]);
    expect(rgbAt(world, [3, Y, 0])).toEqual([12, 12, 12]);
    expectNoSeams(world);
  });
});

describe("main-thread removeLightsBatch", () => {
  it("reseeds a dim lamp the removal front zeroed", () => {
    const world = new ClientWorld();
    world.edit([{ voxel: [3, Y, 3], id: DIM_LAMP }]);
    world.edit([{ voxel: [4, Y, 3], id: TORCH }]);

    world.chunkAt(4, 3)!.setVoxel(4, Y, 3, AIR);
    for (const color of COLORS) {
      removeLightsBatch(world, [[4, Y, 3]], color);
    }
    expect(world.getTorchLightAt(3, Y, 3, "RED")).toBe(DIM_LEVEL);
    expectNoSeams(world);
  });

  it("stops at light that belongs to another torch", () => {
    const world = new ClientWorld();
    world.edit([{ voxel: [-1, Y, 0], id: TORCH }]);
    world.edit([{ voxel: [16, Y, 0], id: TORCH }]);

    world.chunkAt(16, 0)!.setVoxel(16, Y, 0, AIR);
    for (const color of COLORS) {
      removeLightsBatch(world, [[16, Y, 0]], color);
    }
    expectNoSeams(world);
  });
});

/**
 * Display overrides (`World.setDisplayBlockOverrides`): the client draws its
 * own block over the server's, and a chunk arrives with the server's light,
 * so each such voxel is relit on arrival as if it had just turned from the
 * server's block into the drawn one. Afterwards the client's light must be
 * the drawn world's, as if lit from scratch with the drawn blocks.
 */
describe("display overrides relight what arrived lit the server's way", () => {
  /** Every voxel whose sunlight or torchlight differs from `truth`. */
  const lightOff = (world: ClientWorld, truth: ClientWorld) => {
    const off: string[] = [];
    world.forEachVoxel((x, y, z) => {
      const sun = [world.getSunlightAt(x, y, z), truth.getSunlightAt(x, y, z)];
      if (sun[0] !== sun[1])
        off.push(`SUN (${x},${y},${z}) ${sun[0]}≠${sun[1]}`);
      for (const color of COLORS) {
        const got = world.getTorchLightAt(x, y, z, color);
        const want = truth.getTorchLightAt(x, y, z, color);
        if (got !== want) off.push(`${color} (${x},${y},${z}) ${got}≠${want}`);
      }
    });
    return off;
  };

  it("lets the sky through a roof of ice the server keeps opaque, as the drawn ice lit from scratch", () => {
    // A roof of ice 13 blocks across, its underside 4 over the floor, over
    // two chunk borders.
    const built = new ClientWorld();
    const roofY = FLOOR_Y + 5;
    for (let x = -6; x <= 6; x++) {
      for (let z = -6; z <= 6; z++) built.place([x, roofY, z], SERVER_ICE);
    }
    // The chunk as it arrives: the server's light, its ice opaque.
    const world = built.relitWithSkyFromScratch();
    const under: Coords3 = [0, roofY - 1, 0];
    const serverLevel = world.getSunlightAt(...under);
    expect(world.getSunlightAt(0, roofY, 0)).toBe(0);

    const drawn = world.swap(SERVER_ICE, ICE);
    const serverIce = registry.blocksById.get(SERVER_ICE)!;
    world.relight(
      displayRelightUpdates(world, drawn, new Map([[ICE, serverIce]])),
    );

    const off = lightOff(world, world.relitWithSkyFromScratch());
    expect(off.slice(0, 8), `${off.length} voxel(s) off`).toEqual([]);
    // The sky comes through the ice now, into it and under it, where the
    // server's opaque roof let in only what came round its edges.
    expect(world.getSunlightAt(0, roofY, 0)).toBeGreaterThan(0);
    expect(world.getSunlightAt(...under)).toBeGreaterThan(serverLevel);
  });

  it("takes a stained pane's filter off the torchlight the server let through unfiltered", () => {
    // A stone wall across x = 0 with one window, a white lamp behind it.
    const built = new ClientWorld();
    for (let y = FLOOR_Y + 1; y < CHUNK_OPTIONS.maxHeight; y++) {
      for (let z = -20; z <= 20; z++) built.place([0, y, z], STONE);
    }
    built.place([0, Y, 0], SERVER_AMBER);
    built.place([-3, Y, 0], WHITE_LAMP);
    const world = built.relitFromScratch();
    const beyond: Coords3 = [2, Y, 0];
    const serverBlue = world.getTorchLightAt(...beyond, "BLUE");
    const serverRed = world.getTorchLightAt(...beyond, "RED");

    const drawn = world.swap(SERVER_AMBER, AMBER_PANE);
    const serverPane = registry.blocksById.get(SERVER_AMBER)!;
    world.relight(
      displayRelightUpdates(world, drawn, new Map([[AMBER_PANE, serverPane]])),
    );

    const off = lightOff(world, world.relitFromScratch());
    expect(off.slice(0, 8), `${off.length} voxel(s) off`).toEqual([]);
    // Amber takes 8 levels of blue off and none of red.
    expect(world.getTorchLightAt(...beyond, "BLUE")).toBe(serverBlue - 8);
    expect(world.getTorchLightAt(...beyond, "RED")).toBe(serverRed);
  });

  it("relit twice (a neighbour arriving later) lands on the same light", () => {
    const built = new ClientWorld();
    for (let x = 14; x <= 18; x++) {
      for (let z = -2; z <= 2; z++)
        built.place([x, FLOOR_Y + 5, z], SERVER_ICE);
    }
    built.place([16, Y, 0], TORCH);
    const world = built.relitWithSkyFromScratch();
    const drawn = world.swap(SERVER_ICE, ICE);
    const serverIce = new Map([[ICE, registry.blocksById.get(SERVER_ICE)!]]);
    world.relight(displayRelightUpdates(world, drawn, serverIce));
    world.relight(displayRelightUpdates(world, drawn, serverIce));
    const off = lightOff(world, world.relitWithSkyFromScratch());
    expect(off.slice(0, 8), `${off.length} voxel(s) off`).toEqual([]);
  });

  it("clears the server's brighter light from a neighbour that arrives after a pane was relit", () => {
    // The pane at x = 15 (chunk 0), its light running east into chunk 1.
    const built = new ClientWorld();
    for (let y = FLOOR_Y + 1; y < CHUNK_OPTIONS.maxHeight; y++) {
      for (let z = -20; z <= 20; z++) built.place([15, y, z], STONE);
    }
    built.place([15, Y, 0], SERVER_AMBER);
    built.place([12, Y, 0], WHITE_LAMP);
    const world = built.relitFromScratch();
    const east = world.chunkAt(16, 0)!;
    // What chunk 1 arrives with: the server's light, through plain glass.
    const serverLight = new Uint32Array(east.lights.data);

    const drawn = world.swap(SERVER_AMBER, AMBER_PANE);
    const serverPane = new Map([
      [AMBER_PANE, registry.blocksById.get(SERVER_AMBER)!],
    ]);
    world.relight(displayRelightUpdates(world, drawn, serverPane));
    const truth = world.relitFromScratch();
    expect(lightOff(world, truth)).toEqual([]);

    // Chunk 1 leaves and comes back with the server's light: brighter blue
    // beyond the pane than the drawn pane passes.
    east.lights.data.set(serverLight);
    const beyond: Coords3 = [17, Y, 0];
    expect(world.getTorchLightAt(...beyond, "BLUE")).toBeGreaterThan(
      truth.getTorchLightAt(...beyond, "BLUE"),
    );
    const rim = (batch?: DisplayRimBatch) =>
      displayRimRemovals(
        world,
        [15, Y, 0],
        // Chunk 1's first and last voxels, as World.relightDisplayBlocks
        // passes an arrived chunk's.
        [16, 0, 0],
        [31, CHUNK_OPTIONS.maxHeight - 1, 15],
        CHUNK_OPTIONS.maxLightLevel,
        batch,
      );

    // The pane relit again alone cannot take it: a removal from the pane
    // stops at light brighter than its own.
    const stale = world.relitFromScratch();
    stale.chunks.forEach((chunk, name) =>
      chunk.lights.data.set(world.chunks.get(name)!.lights.data),
    );
    stale.relight(displayRelightUpdates(stale, drawn, serverPane));
    expect(lightOff(stale, truth).length).toBeGreaterThan(0);

    // With the arrived chunk's rim cleared first, the light is the drawn
    // world's again.
    const cleared = rim(new DisplayRimBatch(east));
    expect(cleared).toEqual(rim());
    world.relight(displayRelightUpdates(world, drawn, serverPane), cleared);
    const off = lightOff(world, truth);
    expect(off.slice(0, 8), `${off.length} voxel(s) off`).toEqual([]);
  });
});
