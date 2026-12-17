import { ChunkProtocol, MessageProtocol } from "@voxelize/protocol";
import { Vector3 } from "three";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChunkSharedPool } from "../../libs/chunk-shared-pool";
import { Coords2 } from "../../types";
import { ChunkUtils } from "../../utils";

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
vi.mock("../../libs/workers/cull-worker.ts?worker&inline", () => ({
  default: SilentWorker,
}));
vi.mock("../../libs/workers/timeout-worker?worker&inline", () => ({
  default: SilentWorker,
}));
vi.mock("../../libs/workers/interval-worker?worker&inline", () => ({
  default: SilentWorker,
}));

import type { Block } from "./block";
import * as display from "./display-blocks";

import { World } from "./index";

/** A world past its handshake (its bounds are the server's), standing in chunk (0, 0). */
const joiningWorld = (betweenFrames?: boolean, indexedChunkLookups = false) => {
  const world = new World({
    indexedChunkLookups,
    ...(betweenFrames === undefined
      ? {}
      : {
          streamCorridor: { minSpeed: 18, halfWidth: 2, betweenFrames },
          clientOnlyMeshing: true,
        }),
    chunkSize: 2,
    maxHeight: 2,
    subChunks: 1,
    minChunk: [-100, -100],
    maxChunk: [100, 100],
  });
  world.isInitialized = true;
  world.renderRadius = 4;
  return world;
};

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Missing test fixture");
  return value;
}

const cells = 2 * 2 * 2;

const chunk = (x: number, z: number): ChunkProtocol => ({
  id: `${x},${z}`,
  x,
  z,
  meshes: [],
  voxels: new Uint32Array(cells).fill(1),
  lights: new Uint32Array(cells).fill(1),
});

const load = (...coords: Coords2[]): MessageProtocol =>
  ({
    type: "LOAD",
    chunks: coords.map(([x, z]) => chunk(x, z)),
  }) as MessageProtocol;

/** The 3x3 a join waits on, as far as the render radius reaches. */
const spawnWindow = (renderRadius = 4): Coords2[] => {
  const coords: Coords2[] = [];
  for (let dx = -1; dx <= 1; dx++) {
    for (let dz = -1; dz <= 1; dz++) {
      if (dx * dx + dz * dz <= renderRadius * renderRadius) {
        coords.push([dx, dz]);
      }
    }
  }
  return coords;
};

beforeEach(() => {
  const context = new Proxy(
    {},
    { get: (_target, key) => (key === "canvas" ? undefined : () => ({})) },
  );
  vi.stubGlobal("document", {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => context,
      style: {},
    }),
  });
  vi.stubGlobal("window", {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    navigator: { hardwareConcurrency: 4 },
    devicePixelRatio: 1,
  });
  // Meshing is scheduled for the next frame; these tests draw none.
  vi.stubGlobal("requestAnimationFrame", () => 0);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a joining world's spawn window", () => {
  it("keeps worker scan offsets tied to one registry and one complete voxel payload", () => {
    const world = joiningWorld();
    expect(world.getVoxelScanIndex()).toBeUndefined();
    world.options.indexedBlockScans = true;
    const blocks = world.registry.blocksById;
    for (const [id, block] of [
      [1, { isEmpty: true, aabbs: [] }],
      [2, { isLight: true, isPassable: true, aabbs: [] }],
      [3, { aabbs: [{ maxX: 3 }] }],
    ] as const) {
      blocks.set(id, { id, ...block } as unknown as Block);
    }
    const index = required(world.getVoxelScanIndex());
    expect(index.volume).toBe(cells);
    expect([...index.ids]).toEqual([2, 3]);
    expect(world.getVoxelScanIndex()).toBe(index);
    const previous = joiningWorld();
    previous.options.indexedBlockScans = true;
    const old = required(previous.getVoxelScanIndex());
    expect(old.revision).not.toBe(index.revision);

    const lights = vi.spyOn(world.localLights, "handleChunkLoaded");
    const wide = vi.spyOn(world["wideBlocks"], "handleChunkLoaded");
    const offsets = new Uint32Array();
    const receive = (
      x: number,
      z: number,
      revision: number,
      replace = false,
      partial = false,
    ) => {
      const message = load([x, z]);
      const data = required(message.chunks)[0];
      if (partial) data.voxels = data.voxels.slice(1);
      const voxels = replace ? data.voxels.slice() : data.voxels;
      Object.assign(data, { voxelScan: { revision, offsets, voxels } });
      world.onMessage(message);
    };
    receive(0, 0, index.revision);
    receive(0, 1, old.revision);
    receive(1, 0, index.revision, true);
    receive(1, 1, index.revision, false, true);
    for (const consumer of [lights, wide]) {
      expect(consumer.mock.calls.map((call) => call[3])).toEqual([
        offsets,
        undefined,
        undefined,
        undefined,
      ]);
    }
  });

  it("drops the display scan if a listener places a block before relighting", () => {
    const world = joiningWorld();
    world.options.indexedBlockScans = true;
    const pane = {
      id: 7,
      aabbs: [],
      isTransparent: Array(6).fill(false),
    } as unknown as Block;
    world.registry.blocksById.set(7, pane);
    const ids = new Uint8Array(65536);
    ids[7] = 1;
    world["displayBlocks"] = {
      ids,
      serverBlocks: new Map([[7, pane]]),
      unknown: [],
    };
    const index = required(world.getVoxelScanIndex());
    expect([...index.ids]).toEqual([7]);
    const message = load([0, 0], [0, 1]);
    for (const data of required(message.chunks)) {
      Object.assign(data, {
        voxelScan: {
          revision: index.revision,
          voxels: data.voxels,
          offsets: new Uint32Array(),
        },
      });
    }
    world.addChunkInitListener([0, 0], (chunk) => {
      expect(chunk.pendingDisplayScan?.offsets.length).toBe(0);
      chunk.setVoxel(1, 1, 1, 7);
      expect(chunk.pendingDisplayScan).toBeUndefined();
    });
    world.onMessage(message);
    expect(world["displayVoxelsByChunk"].get("0|0")).toEqual([[1, 1, 1]]);
    expect(world["displayVoxelsByChunk"].get("0|1")).toEqual([]);
    expect(world.getChunkByCoords(0, 1)?.pendingDisplayScan).toBeUndefined();
  });

  it("applies window chunks as their LOAD lands, without waiting for an update", () => {
    const world = joiningWorld();
    expect(world.wantsMessagesOnArrival()).toBe(true);

    world.onMessage(load([0, 0], [1, 0], [-1, 1], [5, 5]));
    for (const [x, z] of [
      [0, 0],
      [1, 0],
      [-1, 1],
    ] as Coords2[]) {
      expect(world.getChunkByCoords(x, z)?.isReady).toBe(true);
    }
    expect(world.wantsMessagesOnArrival()).toBe(true);

    world.onMessage(
      load(
        ...spawnWindow().filter(
          ([x, z]) => !world.getChunkByCoords(x, z)?.isReady,
        ),
      ),
    );
    for (const [x, z] of spawnWindow()) {
      expect(world.getChunkByCoords(x, z)?.isReady).toBe(true);
    }
    expect(world.wantsMessagesOnArrival()).toBe(false);
  });

  it("waits only on the window chunks this world asks for at its render radius", () => {
    const world = joiningWorld();
    world.renderRadius = 1;
    world.onMessage(load(...spawnWindow(1)));
    expect(world.wantsMessagesOnArrival()).toBe(false);
  });

  it("goes back to the frame budget once the window has loaded", () => {
    const world = joiningWorld();
    world.onMessage(load(...spawnWindow()));
    expect(world.wantsMessagesOnArrival()).toBe(false);

    // Later LOADs wait for the next update, a few a frame, as before.
    world.onMessage(load([2, 0], [2, 1]));
    expect(world.getChunkByCoords(2, 0)).toBeUndefined();
    expect(world.chunkPipeline.processingCount).toBe(2);
  });

  it("does not wait on chunks outside the world", () => {
    const world = new World({
      chunkSize: 2,
      maxHeight: 2,
      subChunks: 1,
      minChunk: [0, 0],
      maxChunk: [4, 4],
    });
    world.isInitialized = true;
    world.renderRadius = 4;
    world.onMessage(load([0, 0], [1, 0]));
    expect(world.wantsMessagesOnArrival()).toBe(true);
    world.onMessage(load([0, 1], [1, 1]));
    expect(world.wantsMessagesOnArrival()).toBe(false);
  });

  it("stops waiting on a window chunk that never comes", () => {
    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const world = joiningWorld();
    world.onMessage(load([0, 0]));
    expect(world.wantsMessagesOnArrival()).toBe(true);
    now += 15_001;
    expect(world.wantsMessagesOnArrival()).toBe(false);
    world.onMessage(load(...spawnWindow()));
    expect(world.wantsMessagesOnArrival()).toBe(false);
  });

  it("waits for nothing before it is initialized", () => {
    const world = new World({ chunkSize: 2, maxHeight: 2, subChunks: 1 });
    expect(world.wantsMessagesOnArrival()).toBe(false);
  });
});

describe("ordered chunk reloads", () => {
  function receiver() {
    const world = joiningWorld();
    world.options.orderedChunkReloads = true;
    world["hasSpawnWindow"] = true;
    world["processDirtyChunks"] = vi.fn();
    for (const id of [1, 2, 3]) {
      world.registry.blocksById.set(id, {
        id,
        name: String(id),
        isOpaque: true,
        isTransparent: Array(6).fill(false),
        isLight: false,
        lightAttenuation: 0,
        aabbs: [],
      } as unknown as Block);
    }
    const drain = () => world["processChunks"]([0, 0]);
    const reload = (id: number) => {
      const message = load([0, 0]);
      required(message.chunks)[0].voxels.fill(id);
      world.onMessage(message);
    };
    const meshOnly = () => {
      const message = load([0, 0]);
      // Missing bytes decode as empty typed arrays.
      required(message.chunks)[0].voxels = new Uint32Array(0);
      required(message.chunks)[0].lights = new Uint32Array(0);
      world.onMessage(message);
    };
    const edit = (...ids: number[]) => {
      world.onMessage({
        type: "UPDATE",
        updates: ids.map((voxel, vx) => ({
          vx,
          vy: 0,
          vz: 0,
          voxel,
          light: 0,
        })),
      } as MessageProtocol);
    };
    const read = () => [world.getVoxelAt(0, 0, 0), world.getVoxelAt(1, 0, 0)];
    return { world, drain, reload, meshOnly, edit, read };
  }

  function displayReceiver() {
    const receiverState = receiver();
    const { world } = receiverState;
    world.options.indexedDisplayScans = true;
    expect(world.getVoxelScanIndex()).toBeUndefined();
    const ids = new Uint8Array(1 << 16);
    ids[3] = 1;
    world["displayBlocks"] = {
      ids,
      serverBlocks: new Map([[3, world.registry.blocksById.get(3)!]]),
      unknown: [],
    };
    const index = world.getVoxelScanIndex()!;
    expect([...index.displayIds!]).toEqual([3]);
    expect([...index.ids]).toEqual([]);
    const scan = vi.spyOn(display, "findDisplayVoxels");
    const found = () => {
      const column = world.getChunkByCoords(0, 0)!;
      expect(column.pendingDisplayOffsets).toBeUndefined();
      return world["displayVoxelsByChunk"].get(column.name);
    };
    return { ...receiverState, index, scan, found };
  }

  it("only applies a display hint to the matching registry and column", () => {
    const { world, drain, index, scan, found } = displayReceiver();
    const lights = vi.spyOn(world.localLights, "handleChunkLoaded");
    const offsets = Uint32Array.of(4);
    for (const mode of ["valid", "old", "replaced", "missing"]) {
      const message = load([0, 0]);
      const data = message.chunks![0];
      data.voxels[4] = 3;
      Object.assign(data, {
        voxelScan: {
          offsets: new Uint32Array(),
          revision: mode === "old" ? index.revision - 1 : index.revision,
          voxels: mode === "replaced" ? data.voxels.slice() : data.voxels,
          displayOffsets: mode === "valid" ? offsets : new Uint32Array(),
        },
      });
      if (mode === "missing") {
        Object.assign(data, { voxelScan: undefined });
      }
      world.onMessage(message);
      drain();
      expect(scan.mock.calls[scan.mock.calls.length - 1][5]).toBe(
        mode === "valid" ? offsets : undefined,
      );
      expect(
        lights.mock.calls[lights.mock.calls.length - 1][3],
      ).toBeUndefined();
      expect(found()).toEqual([[1, 0, 0]]);
    }
    world.options.indexedBlockScans = true;
    expect(world.getVoxelScanIndex()?.revision).not.toBe(index.revision);
  });

  it("rescans after a held write adds a display block before relighting", () => {
    const { world, drain, edit, index, scan, found } = displayReceiver();
    const message = load([0, 0]);
    const data = message.chunks![0];
    Object.assign(data, {
      voxelScan: {
        offsets: new Uint32Array(),
        revision: index.revision,
        voxels: data.voxels,
        displayOffsets: new Uint32Array(),
      },
    });
    world.onMessage(message);
    edit(3);
    drain();
    expect(scan.mock.calls[0][5]).toBeUndefined();
    expect(found()).toEqual([[0, 0, 0]]);
  });

  function sliceWrites(world: World) {
    world.options.maxImmediateServerUpdates = 1;
    world.options.maxUpdatesPerUpdate = 1;
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      frames.push(callback),
    );
    return frames;
  }

  it("replays writes after a replacement, including a return to the old value", () => {
    const { world, drain, reload, edit, read } = receiver();
    reload(1);
    drain();
    const original = world.getChunkByCoords(0, 0);
    reload(2);
    edit(1, 3);
    expect(read()).toEqual([1, 1]);
    drain();
    expect(world.getChunkByCoords(0, 0)).toBe(original);
    expect(read()).toEqual([1, 3]);
    expect(world["heldServerUpdates"].chunkCount).toBe(0);
  });

  it("supersedes earlier held edits only on a newer voxel snapshot", () => {
    const { drain, reload, meshOnly, edit, read } = receiver();
    reload(1);
    edit(3, 3);
    reload(2);
    edit(1);
    meshOnly();
    drain();
    expect(read()).toEqual([1, 2]);
    // A mesh-only refresh of live data should never delay an edit.
    meshOnly();
    edit(3);
    expect(read()).toEqual([3, 2]);
    drain();
    expect(read()).toEqual([3, 2]);
  });

  it("finishes a split write after the mesh worker acquires shared storage", () => {
    const { world, drain, reload, edit, meshOnly, read } = receiver();
    reload(1);
    drain();
    const frames = sliceWrites(world);
    edit(2, 2);
    expect(read()).toEqual([2, 1]);
    vi.stubGlobal("crossOriginIsolated", true);
    const loaded = required(world.getChunkByCoords(0, 0));
    const before = loaded.voxels.data;
    ChunkSharedPool.resetForTests();
    try {
      expect(ChunkSharedPool.getInstance().ensureChunk(loaded)).toBe(true);
      expect(loaded.voxels.data).not.toBe(before);
      meshOnly();
      drain();
      required(frames.shift())(1);
      expect(read()).toEqual([2, 2]);
    } finally {
      ChunkSharedPool.resetForTests();
    }
  });

  it("does not let a frame-sliced server write overtake a later snapshot", () => {
    const { world, drain, reload, edit, read } = receiver();
    reload(1);
    drain();
    const frames = sliceWrites(world);
    edit(2, 2);
    expect(read()).toEqual([2, 1]);
    reload(3);
    edit(1);
    drain();
    expect(read()).toEqual([3, 3]);
    // First the old slice, then the held write against the new data.
    required(frames.shift())(1);
    expect(read()).toEqual([3, 3]);
    required(frames.shift())(2);
    expect(read()).toEqual([1, 3]);
  });

  it("refreshes a neighbouring chunk when the source leaves during a split write", () => {
    const { world, reload, drain } = receiver();
    world.options.maxLightLevel = 3;
    reload(1);
    world.onMessage(load([1, 0]));
    drain();
    const frames = sliceWrites(world);
    world.onMessage({
      type: "UPDATE",
      updates: [0, 2].map((vx) => ({ vx, vy: 0, vz: 0, voxel: 2, light: 0 })),
    } as MessageProtocol);
    world.chunkPipeline.remove("1|0");
    required(frames.shift())(1);
    expect([...world["chunkRefreshQueue"]]).toEqual(["0|0"]);
  });

  it("refreshes a lit edge once when an unloaded neighbour changes", () => {
    const { world, drain, reload } = receiver();
    world.options.maxLightLevel = 3;
    reload(1);
    drain();
    const loaded = required(world.getChunkByCoords(0, 0));
    loaded.lights.data.fill(0xf000);
    const queue = world["chunkRefreshQueue"];
    const outside = (vx: number, light: number) =>
      world.onMessage({
        type: "UPDATE",
        updates: Array.from({ length: 8 }, () => ({
          vx,
          vy: 0,
          vz: 1,
          voxel: 0,
          light,
        })),
      } as MessageProtocol);
    outside(2, 0xf000);
    expect(queue.size).toBe(0);
    loaded.setTorchLight(1, 0, 1, 2, "RED");
    outside(4, 0);
    expect(queue.size).toBe(0);
    outside(2, 0);
    expect([...queue]).toEqual(["0|0"]);
    queue.clear();
    loaded.lights.data.fill(0);
    outside(-1, 0xf00);
    expect([...queue]).toEqual(["0|0"]);
  });

  it.each([false, true])(
    "merges light only into the original voxel data (replaced %s)",
    (replace) => {
      const { world, drain, reload, meshOnly } = receiver();
      reload(1);
      drain();
      world.options.maxLightLevel = 15;
      const pool = world["lightWorkerPool"];
      const submit = vi
        .spyOn(pool, "addJob")
        .mockImplementation(() => undefined);
      world["scheduleLightJobs"]({
        hasOperations: true,
        removals: { sunlight: [], red: [], green: [], blue: [] },
        floods: {
          sunlight: [],
          red: [{ voxel: [0, 0, 0], level: 15 }],
          green: [],
          blue: [],
        },
      });
      const job = submit.mock.calls[0]?.[0];
      if (!job?.resolve) throw new Error("expected a dispatched light job");
      if (replace) reload(2);
      else meshOnly();
      drain();
      job.resolve({
        results: [
          {
            modifiedChunks: [
              {
                coords: [0, 0],
                lights: new Uint32Array(cells).fill(0xf00),
                minY: 0,
                maxY: 1,
              },
            ],
            borderNeighbors: [],
          },
        ],
      });
      expect(world.getTorchLightAt(0, 0, 0, "RED")).toBe(replace ? 0 : 15);
    },
  );

  it.each([false, true])(
    "keeps a reversal behind its queued write (ordered reloads %s)",
    (ordered) => {
      const { world, drain, reload, edit, read } = receiver();
      world.options.orderedChunkReloads = ordered;
      reload(1);
      drain();
      const frames = sliceWrites(world);
      edit(2, 2);
      edit(2, 1);
      expect(read()).toEqual([2, 1]);
      for (let n = 0; n < 4 && frames.length; n++) required(frames.shift())(n);
      expect(read()).toEqual([2, 1]);
      expect(world["queuedBlockUpdates"]).toBe(0);
    },
  );
});

describe("travel work charged between frames", () => {
  function flight(betweenFrames = true) {
    const world = joiningWorld(betweenFrames);
    world["hasSpawnWindow"] = true;
    world["meshView"].travel = { x: 1, z: 0 };
    world["meshView"].level = 2;
    world["streamPacer"].startFrame(300);
    world["processDirtyChunks"] = vi.fn();
    return world;
  }

  function dispatch(
    w: World,
    x: number,
    z: number,
    level: number,
    outputBytes = 0,
  ) {
    const key = `${x},${z}:${level}`;
    w.meshPipeline.onVoxelChange(x, z, level);
    const generation = w.meshPipeline.startJob(key);
    return () =>
      w["settleMeshJob"](key, x, z, level, generation, false, {
        geometries: [],
        connectivity: 0,
        outputBytes,
      });
  }

  it("signals sustained travel to background work until a stop or jump", () => {
    expect(joiningWorld().isStreamingAhead).toBe(false);
    const world = joiningWorld(false);
    const travel = required(world["streamCorridor"]);
    travel.sample(0, 0, 0, 2);
    expect(world.isStreamingAhead).toBe(false);
    travel.sample(4, 0, 200, 2);
    expect(world.isStreamingAhead).toBe(true);
    // 15 blocks/s falls inside the hysteresis band below the 18 cutoff.
    travel.sample(7, 0, 400, 2);
    expect(world.isStreamingAhead).toBe(true);
    travel.sample(7, 0, 600, 2);
    expect(world.isStreamingAhead).toBe(false);
    travel.sample(7, 4, 800, 2);
    expect(world.isStreamingAhead).toBe(true);
    travel.sample(7, 60, 1000, 2);
    expect(world.isStreamingAhead).toBe(false);
  });

  it("hands only new arrivals to workers while charged time remains", () => {
    const world = flight();
    world.onMessage(load([1, 0], [2, 1]));
    expect(world.getChunkByCoords(1, 0)?.isReady).toBe(true);
    expect(world.getChunkByCoords(2, 1)?.isReady).toBe(true);
    expect(world["processDirtyChunks"]).toHaveBeenCalledTimes(1);
    world.onMessage(load([1, 0]));
    expect(world.chunkPipeline.getReloads().size).toBe(1);
    world["streamPacer"].spendPastCap(38);
    world.onMessage(load([3, 0]));
    expect(world.getChunkByCoords(3, 0)).toBeUndefined();
    expect(world.chunkPipeline.getInStage("processing").size).toBe(1);
  });

  it("keeps the regular tick on fast frames, at rest and without opt-in", () => {
    const stopped = flight();
    stopped["meshView"].travel = undefined;
    const fast = flight();
    fast["streamPacer"].startFrame(8);
    for (const world of [stopped, fast, flight(false)]) {
      world.onMessage(load([1, 0]));
      expect(world.chunkPipeline.processingCount).toBe(1);
      expect(world["processDirtyChunks"]).not.toHaveBeenCalled();
    }
  });

  it("wakes a short-frame turn before a missing neighbour replies", () => {
    const w = flight(false);
    Object.assign(w.options, { chunkSize: 16, subChunks: 8, maxHeight: 128 });
    Object.assign(required(w.options.streamCorridor), {
      openLeadAtSpeed: true,
      fullHeightRadius: 2,
    });
    w["scheduleDirtyChunkProcessing"] = vi.fn();
    const focus = (t: number, x: number, z: number) => {
      w["streamPacer"].startFrame(8);
      w["updateStreamFocus"](new Vector3(x, 35, z), [0, 0], t);
    };
    for (let i = 0; i <= 20; i++) focus(i * 8, 4 + i / 5, 10);
    const view = w["meshView"];
    expect(view.travel).toEqual({ x: 1, z: 0 });
    w.chunkPipeline.markRequested([1, 2]);
    w.chunkPipeline.markRequested([-1, 2]);
    const meshes = w.meshPipeline;
    meshes.markFreshFromServer(0, 1, 5);
    for (let i = 0; i < 8; i++) meshes.onVoxelChange(0, 1, i);
    for (const i of [1, 2, 4]) meshes.onVoxelChange(0, 2, i);
    meshes.onVoxelChange(-2, 2, 2);
    const pick = () =>
      meshes.nearestDirtyKeys(
        [0, 0],
        24,
        w["isSectionMeshable"],
        performance.now(),
        view,
      );
    expect(pick().sort()).toEqual(["0,1:1", "0,1:2"]);
    expect(w["nextNeighbourRetryMs"]).toBeGreaterThan(0);
    w["meshCandidates"].push("0,1:2");
    for (let i = 1; i < 20; i++) focus(160 + i * 8, 8, 10 + i / 5);
    expect(w["meshCandidates"]).toEqual(["0,1:2"]);
    focus(320, 8, 14);
    expect(view.travel).toEqual({ x: 0, z: 1 });
    expect(w["meshCandidates"]).toEqual([]);
    expect(w["nextNeighbourRetryMs"]).toBe(0);
    w["sweepStuckMeshJobs"]();
    expect(w["scheduleDirtyChunkProcessing"]).toHaveBeenCalledTimes(1);
    // Only first meshes. The displayed roof, outside column and upper
    // storey two columns away keep waiting for the same packets.
    expect(pick().sort()).toEqual([
      "0,1:0",
      "0,1:1",
      "0,1:2",
      "0,1:3",
      "0,1:4",
      "0,1:6",
      "0,1:7",
      "0,2:1",
      "0,2:2",
    ]);
    expect(w["streamPacer"].shareMs).toBe(0);
    expect(w["processDirtyChunks"]).not.toHaveBeenCalled();
    expect(w.packets).toHaveLength(0);
    focus(480, 8, 14);
    expect(view.allowOpenLead).toBe(false);
    expect(pick()).toEqual([]);
  });

  it("keeps the short-frame neighbour wait by default and on server meshes", () => {
    for (const enabled of [true, false]) {
      const w = flight();
      if (enabled) {
        required(w.options.streamCorridor).openLeadAtSpeed = true;
        w.options.clientOnlyMeshing = false;
      }
      w["streamPacer"].startFrame(8);
      w["updateStreamFocus"](new Vector3(), [0, 0], 0);
      w["updateStreamFocus"](new Vector3(4, 0, 0), [0, 0], 200);
      expect(w.isStreamingAhead).toBe(true);
      expect(w["meshView"].allowOpenLead).toBe(false);
    }
  });

  it("prepares one exact crossing without changing draw or physics state", () => {
    const world = flight();
    world["isTicking"] = true;
    world["meshView"].travel = undefined;
    world.chunkPipeline.markRequested([-6, 2]);
    world.prefetchPosition(new Vector3(-10.5, 1, 6.5));
    expect(world["centerChunk"]).toEqual([0, 0]);
    expect(world["streamDestination"]).toEqual([-6, 3]);
    expect(world.packets).toHaveLength(1);
    expect(world.packets[0].json).toMatchObject({ center: [-6, 3] });
    const { chunks } = world.packets[0].json as { chunks: Coords2[] };
    expect(chunks).toHaveLength(8);
    expect(chunks[0]).toEqual([-6, 3]);
    expect(chunks).not.toContainEqual([-6, 2]);
    world.prefetchPosition(new Vector3(24, 1, 18));
    expect(world.packets).toHaveLength(1);
    world.onMessage(load([-6, 3]));
    expect(world.getChunkByCoords(-6, 3)?.isReady).toBe(true);
    expect(world["processDirtyChunks"]).toHaveBeenCalledTimes(1);
  });

  it("releases abandoned interest even when a preview only reached decode", () => {
    const world = flight();
    world["isTicking"] = true;
    world.prefetchPosition(new Vector3(80, 1, 42));
    world["streamPacer"].spendPastCap(38);
    const name = ChunkUtils.getChunkName([40, 21]);
    world["chunkInitializeListeners"].set(name, [vi.fn()]);
    // The second arrival was never requested.
    world.onMessage(load([40, 21], [70, 70]));
    expect(world.chunkPipeline.getStage(name)).toBe("processing");
    world["maintainChunks"]([0, 0]);
    const unload = world.packets.find((p) => p.type === "UNLOAD");
    expect(unload).toBeDefined();
    const { chunks } = required(unload).json as { chunks: Coords2[] };
    expect(chunks).toHaveLength(9);
    expect(chunks).toContainEqual([40, 21]);
    expect(chunks).not.toContainEqual([70, 70]);
    expect(world.chunkPipeline.getStage(name)).toBeNull();
    expect(world["chunkInitializeListeners"].has(name)).toBe(false);
  });

  it("only advances the destination's first meshes and respects world edges", () => {
    const world = flight();
    world["isTicking"] = true;
    world["applyMeshResult"] = vi.fn();
    const result = {
      cx: 99,
      cz: 99,
      level: 0,
      generation: 1,
      connectivity: 0,
      geometries: [],
    };
    const distant = { ...result, cx: 98 };
    world["pendingFreshMeshResults"].push(distant, result);
    world["pendingMeshResults"].push(result);
    world.prefetchPosition(new Vector3(200, 1, 200));
    expect(world.chunkPipeline.requestedCount).toBe(4);
    expect(world["pendingFreshMeshResults"]).toEqual([distant]);
    expect(world["pendingMeshResults"]).toEqual([result]);
    expect(world["applyMeshResult"]).toHaveBeenCalledTimes(1);
  });

  it("paces the backlog after a single hitch and still lands the crossing", () => {
    const world = flight();
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    world["isTicking"] = true;
    world.options.meshApplyBudgetMs = 0.9;
    world.options.meshApplyCatchUpMs = 80;
    world["streamPacer"].startFrame(8);
    world["streamPacer"].startFrame(41);
    world["scheduleMeshResultDrain"] = vi.fn();
    world["applyMeshResult"] = vi.fn(() => {
      now += 0.5;
    });
    for (let z = 4; z < 10; z++) dispatch(world, 0, z, 2)();
    dispatch(world, 1, 0, 2)();
    expect(world["applyMeshResult"]).toHaveBeenCalledTimes(1);
    expect(world["pendingFreshMeshResults"]).toHaveLength(6);
    world["drainPendingMeshResults"]();
    expect(world["pendingFreshMeshResults"]).toHaveLength(4);
    world["streamPacer"].startFrame(41);
    world["drainPendingMeshResults"]();
    expect(world["applyMeshResult"]).toHaveBeenCalledTimes(7);
    expect(world["pendingFreshMeshResults"]).toHaveLength(0);
  });

  it("paces accepted geometry even when attachment takes no measurable time", () => {
    const world = flight();
    vi.spyOn(performance, "now").mockReturnValue(0);
    world["isTicking"] = true;
    world.options.meshApplyBudgetBytes = 500;
    world.options.meshApplyCatchUpMs = 80;
    world["streamPacer"].startFrame(8);
    world["streamPacer"].startFrame(41);
    world["scheduleMeshResultDrain"] = vi.fn();
    world.meshApplyStats.bytes = 8000;
    const accepted = [10, 0, 240, 260, 900, 800, 600, 400];
    world["applyMeshResult"] = vi.fn(() => {
      world.meshApplyStats.bytes += required(accepted.shift());
    });
    for (let z = 4; z < 11; z++) dispatch(world, 0, z, 2)();
    dispatch(world, 1, 0, 2)(); // Immediate crossing, outside the drain.
    expect(world.meshApplyStats.bytes).toBe(8010);
    world["drainPendingMeshResults"]();
    expect(world.meshApplyStats.bytes).toBe(8510);
    expect(world["pendingFreshMeshResults"]).toHaveLength(4);
    // An oversized first result still lands.
    world["drainPendingMeshResults"]();
    expect(world.meshApplyStats.bytes).toBe(9410);
    expect(world["pendingFreshMeshResults"]).toHaveLength(3);
    // A second 41 ms frame allows 1,230 bytes. The first 800 fit
    // and the next 600 cross the threshold. Keep the rest queued.
    world["streamPacer"].startFrame(41);
    world["drainPendingMeshResults"]();
    expect(world.meshApplyStats.bytes).toBe(10810);
    expect(world["pendingFreshMeshResults"]).toHaveLength(1);
    world["streamPacer"].startFrame(8);
    world["drainPendingMeshResults"]();
    expect(world.meshApplyStats.bytes).toBe(11210);
    expect(world["pendingFreshMeshResults"]).toHaveLength(0);
  });

  it("ranks a turn only when a regular worker can take the new footprint", () => {
    vi.spyOn(performance, "now").mockReturnValue(20);
    const w = joiningWorld(true);
    w["streamPacer"].startFrame(8);
    w.options.meshJobsInFlight = 1;
    w.options.maxMeshesPerUpdate = 1;
    const regular = { options: { maxWorker: 1 }, workingCount: 1, queue: [] };
    Object.assign(w, {
      meshWorkerPool: regular,
      urgentMeshWorkerPool: { ...regular, workingCount: 0 },
    });
    w["isSectionMeshable"] = () => true;
    w["scheduleDirtyChunkProcessing"] = vi.fn();
    const send = vi.fn(() => new Promise<null>(() => {}));
    w["dispatchMeshWorker"] = send;
    const pick = vi.spyOn(w.meshPipeline, "nearestDirtyKeys");
    w.meshPipeline.onVoxelChange(1, 0, 2);
    w.meshPipeline.onVoxelChange(0, 1, 2);
    w["meshView"].level = 2;
    w["meshView"].travel = { x: 1, z: 0 };
    w["processDirtyChunks"]();
    expect(pick).not.toHaveBeenCalled();
    expect(w["scheduleDirtyChunkProcessing"]).toHaveBeenCalledTimes(1);
    regular.workingCount = 0;
    w["meshDispatchesInWindow"] = 1;
    w["processDirtyChunks"]();
    expect(pick).not.toHaveBeenCalled();
    expect(w["scheduleDirtyChunkProcessing"]).toHaveBeenCalledTimes(2);
    w["meshDispatchWindowAt"] = -Infinity;
    w["meshView"].travel = { x: 0, z: 1 };
    w["meshView"].footprint = { x: 0, z: 1 };
    w["refillMeshWorkers"]();
    expect(pick).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(0, 1, 2, false);
  });

  it("retries a picked section when a box took the last worker", () => {
    const now = vi.spyOn(performance, "now");
    for (const lane of ["cached", "long", "urgent"]) {
      now.mockReturnValue(20);
      const w = joiningWorld(true);
      const urgent = lane === "urgent";
      w["streamPacer"].startFrame(lane === "long" ? 41 : 8);
      w.options.meshJobsInFlight = 1;
      const free = { options: { maxWorker: 1 }, workingCount: 0, queue: [] };
      const busy = { ...free, workingCount: 1 };
      Object.assign(w, {
        meshWorkerPool: urgent ? free : busy,
        urgentMeshWorkerPool: urgent ? busy : free,
      });
      w["isSectionMeshable"] = () => true;
      w["isLightWorkPending"] = () => false;
      const send = vi.fn(() => new Promise<null>(() => {}));
      w["dispatchMeshWorker"] = send;
      w.meshPipeline.onVoxelChange(1, 0, 0, urgent);
      if (lane === "cached") {
        w["meshCandidates"] = ["1,0:0"];
        w["meshCandidatesAt"] = 20;
      }
      const frames: FrameRequestCallback[] = [];
      vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) =>
        frames.push(f),
      );
      w["processDirtyChunks"]();
      w["processDirtyChunks"]();
      expect(send).not.toHaveBeenCalled();
      expect(frames).toHaveLength(1);

      // No arrival, movement, edit or worker callback wakes this section.
      busy.workingCount = 0;
      now.mockReturnValue(28);
      required(frames.shift())(28);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith(1, 0, 0, urgent);
    }
  });

  it("retires saturated retries, uploads and late replies on disposal", () => {
    const w = joiningWorld(true);
    w["isTicking"] = true;
    w["streamPacer"].startFrame(8);
    w.options.meshJobsInFlight = 1;
    w["isSectionMeshable"] = () => true;
    const send = vi.fn(() => new Promise<null>(() => {}));
    w["dispatchMeshWorker"] = send;
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) =>
      frames.push(f),
    );
    // Occupy the single slot until terminate() drops its waiting job.
    w["meshWorkerPool"].addJob({ message: {}, resolve: () => {} });
    w.meshPipeline.onVoxelChange(1, 0, 0);
    w["processDirtyChunks"]();
    expect(frames).toHaveLength(1);
    dispatch(w, 0, 1, 0, 220)();
    w.meshPipeline.markFreshFromServer(0, 2, 0);
    dispatch(w, 0, 2, 0, 320)();
    const reply = dispatch(w, 0, 3, 0, 420);
    expect(w["pendingFreshMeshResults"]).toHaveLength(1);
    expect(w["pendingMeshResults"]).toHaveLength(1);

    w.dispose();
    for (const frame of frames.splice(0)) frame(32);
    reply();
    expect(send).not.toHaveBeenCalled();
    expect(w.meshApplyStats.bytes).toBe(0);
    expect(w["pendingFreshMeshResults"]).toHaveLength(0);
    expect(w["pendingMeshResults"]).toHaveLength(0);
    expect(frames).toHaveLength(0);
  });

  it("charges released borders at their decoded size and drops stale holds immediately", () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    for (const mode of ["off", "on", "stale", "waited"]) {
      const w = flight();
      w["isTicking"] = true;
      w["streamPacer"].startFrame(8);
      w.options.meshApplyBudgetBytes = 500;
      w.options.borderSwapHoldMs = 100;
      w.options.preflightMeshUploads = mode !== "off";
      w["scheduleMeshResultDrain"] = vi.fn();
      w["scheduleDirtyChunkProcessing"] = vi.fn();
      w["buildChunkMeshTimed"] = vi.fn();
      w["estimateGeometryProtocolBytes"] = vi.fn(() => 0);
      w["hasUndrawnNeighbor"] = () => true;
      w.meshPipeline.markFreshFromServer(0, 5, 2);
      if (mode === "waited") {
        dispatch(w, 0, 3, 2, 200)();
        w["hasUndrawnNeighbor"] = (_x, z) => z === 5;
      }
      dispatch(w, 0, 5, 2, 320)();
      w["drainPendingMeshResults"]();
      if (mode === "waited") {
        expect(w["pendingMeshResults"][0].waitedForBytes).toBe(true);
        w["drainPendingMeshResults"]();
      }
      const before = mode === "waited" ? 200 : 0;
      expect(w.meshApplyStats.bytes).toBe(before);
      expect(w["pendingMeshResults"]).toHaveLength(0);
      w["hasUndrawnNeighbor"] = () => false;
      if (mode === "stale") w.meshPipeline.onVoxelChange(0, 5, 2);
      w["releaseBorderSwaps"](0, 6);
      expect(w["pendingMeshResults"][0].outputBytes).toBe(320);
      dispatch(w, 0, 4, 2, 200)();
      w["drainPendingMeshResults"]();
      expect(w.meshApplyStats.bytes - before).toBe(
        mode === "off" || mode === "waited" ? 520 : 200,
      );
      expect(w["pendingMeshResults"]).toHaveLength(mode === "on" ? 1 : 0);
      w["drainPendingMeshResults"]();
      expect(w.meshApplyStats.bytes - before).toBe(
        mode === "stale" ? 200 : 520,
      );
      expect(w.meshPipeline.shouldStartJob("0,5:2")).toBe(mode === "stale");
      expect(w["estimateGeometryProtocolBytes"]).not.toHaveBeenCalled();
    }
  });

  it("paces expired borders without renewing their hold on a missing column", () => {
    const now = vi.spyOn(performance, "now");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const enabled of [true, false]) {
      now.mockReturnValue(0);
      const w = flight();
      w["isTicking"] = true;
      w["streamPacer"].startFrame(8);
      w.options.meshApplyBudgetBytes = 512 * 1024;
      w.options.borderSwapHoldMs = 100;
      w.options.preflightMeshUploads = enabled;
      w["scheduleMeshResultDrain"] = vi.fn();
      w["scheduleDirtyChunkProcessing"] = vi.fn();
      w["buildChunkMeshTimed"] = vi.fn();
      w["hasUndrawnNeighbor"] = () => true;
      const bytes = 300 * 1024;
      for (const z of [3, 4, 5]) {
        w.meshPipeline.markFreshFromServer(0, z, 2);
        dispatch(w, 0, z, 2, bytes)();
      }
      w["drainPendingMeshResults"]();
      expect(w["borderSwapHold"].size).toBe(3);
      w.meshPipeline.onVoxelChange(0, 4, 2);
      // A suspended tab also crosses the job watchdog's deadline.
      now.mockReturnValue(32_000);
      w["sweepStuckMeshJobs"]();
      expect(w.meshPipeline.shouldStartJob("0,4:2")).toBe(!enabled);
      expect(w.meshApplyStats.bytes).toBe(enabled ? 0 : bytes * 2);
      w["drainPendingMeshResults"]();
      expect(w.meshApplyStats.bytes).toBe(enabled ? bytes : bytes * 2);
      w["drainPendingMeshResults"]();
      expect(w.meshApplyStats.bytes).toBe(bytes * 2);
      expect(w.meshPipeline.shouldStartJob("0,4:2")).toBe(true);
      expect(w["pendingMeshResults"]).toHaveLength(0);
      expect(w["borderSwapHold"].size).toBe(0);
    }
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("keeps one budgeted border deadline across successive neighbours", () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const w = flight();
    w["isTicking"] = true;
    w["streamPacer"].startFrame(8);
    w.options.meshApplyBudgetBytes = 500;
    w.options.preflightMeshUploads = true;
    w.options.borderSwapHoldMs = 20_000;
    w["scheduleMeshResultDrain"] = vi.fn();
    w["scheduleDirtyChunkProcessing"] = vi.fn();
    w["buildChunkMeshTimed"] = vi.fn();
    w["hasUndrawnNeighbor"] = () => true;
    w.meshPipeline.markFreshFromServer(0, 5, 2);
    dispatch(w, 0, 5, 2, 320)();
    w["drainPendingMeshResults"]();

    // One neighbour draws, but another is still missing. Restarting the
    // clock here would let the 30 s watchdog reclaim a live reservation.
    now.mockReturnValue(15_000);
    w["releaseBorderSwaps"](0, 6);
    w["drainPendingMeshResults"]();
    expect(w["borderSwapHold"].size).toBe(1);
    now.mockReturnValue(31_000);
    w["sweepStuckMeshJobs"]();
    expect(w["borderSwapHold"].size).toBe(0);
    expect(w["pendingMeshResults"]).toHaveLength(1);
    expect(w.meshPipeline.shouldStartJob("0,5:2")).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(w.meshApplyStats.bytes).toBe(0);
    w["drainPendingMeshResults"]();
    expect(w.meshApplyStats.bytes).toBe(320);
    expect(w.meshPipeline.dirtyCount).toBe(0);
  });

  function uploadFlight() {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const world = flight();
    world["isTicking"] = true;
    world["streamPacer"].startFrame(8);
    world.options.meshApplyBudgetBytes = 500;
    world["scheduleMeshResultDrain"] = vi.fn();
    const sizes = new Map<number, number>();
    const seen: number[] = [];
    world["applyMeshResult"] = vi.fn((_x: number, z: number) => {
      seen.push(z);
      world.meshApplyStats.bytes += required(sizes.get(z));
    });
    const enqueue = (z: number, bytes: number) => {
      sizes.set(z, bytes);
      dispatch(world, 0, z, 2, bytes)();
    };
    return { world, seen, enqueue };
  }

  it("checks the next decoded size on request and admits oversized first uploads", () => {
    for (const enabled of [false, true]) {
      const { world, seen, enqueue } = uploadFlight();
      if (enabled) world.options.preflightMeshUploads = true;
      enqueue(4, 200);
      enqueue(5, 320);
      enqueue(6, 180);
      enqueue(7, 0);
      enqueue(8, 900);
      world["drainPendingMeshResults"]();
      expect(seen).toEqual(enabled ? [4] : [4, 5]);
      expect(world["freshAppliesInARow"]).toBe(seen.length);
      world["drainPendingMeshResults"]();
      expect(seen).toEqual(enabled ? [4, 5, 6] : [4, 5, 6, 7, 8]);
      // An empty result consumes no bytes, so the next one still lands.
      world["drainPendingMeshResults"]();
      expect(seen).toEqual([4, 5, 6, 7, 8]);
      expect(world.meshApplyStats.bytes).toBe(1600);
    }
  });

  it("keeps the travel lead immediate and never holds a displaced upload twice", () => {
    const { world, seen, enqueue } = uploadFlight();
    world.options.preflightMeshUploads = true;
    required(world.options.streamCorridor).prioritizeUploads = true;
    enqueue(4, 300);
    enqueue(5, 350);
    world["drainPendingMeshResults"]();
    expect(seen).toEqual([4]);
    // A nearer reply now outranks the waiting section.
    enqueue(0, 300);
    world["drainPendingMeshResults"]();
    expect(seen).toEqual([4, 0, 5]);
    enqueue(-1, 300);
    enqueue(1, 300);
    world["drainPendingMeshResults"]();
    expect(seen).toEqual([4, 0, 5, -1, 1]);
  });

  it("can finish the moving footprint before distant uploads without starving rebuilds", () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    for (const prioritizeUploads of [undefined, true]) {
      const world = flight();
      world["isTicking"] = true;
      world["streamPacer"].startFrame(8);
      world.options.meshApplyBudgetBytes = 500;
      if (prioritizeUploads) {
        required(world.options.streamCorridor).prioritizeUploads = true;
      }
      world["scheduleMeshResultDrain"] = vi.fn();
      const seen: number[][] = [];
      world["applyMeshResult"] = vi.fn(
        (x: number, z: number, level: number) => {
          seen.push([x, z, level]);
          world.meshApplyStats.bytes += 500;
        },
      );
      const distant = [
        [7, 5, 1],
        [5, 5, 2],
      ];
      const lead = [2, 0, 1];
      const roof = [1, -1, 6];
      const floor = [1, -1, 1];
      const center = [0, 0, 2];
      const finished = [...distant, lead, roof, floor, center];
      for (const [x, z, level] of finished) dispatch(world, x, z, level)();
      world["pendingMeshResults"].push({
        cx: -3,
        cz: 0,
        level: 1,
        geometries: [],
        connectivity: 0,
        generation: 2,
      });
      // The corner came into view after the workers replied.
      world["meshView"].footprint = { x: 1, z: -1 };
      expect(seen).toHaveLength(0);
      for (let i = 1; i <= 7; ++i) {
        world["drainPendingMeshResults"]();
        expect(seen).toHaveLength(i);
      }
      const order = prioritizeUploads
        ? [center, floor, roof, lead, ...distant]
        : finished;
      order.splice(3, 0, [-3, 0, 1]);
      expect(seen).toEqual(order);
    }
  });

  it("leaves the ordinary time budget alone without a positive byte cap", () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    for (const limit of [undefined, 0, -1]) {
      const world = flight();
      world["isTicking"] = true;
      if (limit !== undefined) world.options.meshApplyBudgetBytes = limit;
      world["streamPacer"].startFrame(8);
      world["scheduleMeshResultDrain"] = vi.fn();
      world["applyMeshResult"] = vi.fn(() => {
        world.meshApplyStats.bytes += 16_000_000;
      });
      for (let z = 4; z < 10; z++) dispatch(world, 0, z, 2)();
      world["drainPendingMeshResults"]();
      expect(world.meshApplyStats.bytes).toBe(96_000_000);
      expect(world["pendingFreshMeshResults"]).toHaveLength(0);
    }
  });

  it("lands completed upper floors in the immediate crossing without broadening worker admission", () => {
    const world = flight();
    world["isTicking"] = true;
    world["meshView"].allowOpenLead = true;
    world["applyMeshResult"] = vi.fn();
    const settle = (x: number, z: number) => dispatch(world, x, z, 5)();
    settle(0, 1);
    settle(1, -1);
    settle(2, 0);
    expect(world["applyMeshResult"]).toHaveBeenCalledTimes(2);
    expect(world["pendingFreshMeshResults"]).toHaveLength(1);
    world["applyReadyLead"]([1, 0]);
    expect(world["applyMeshResult"]).toHaveBeenCalledTimes(3);
    world["streamPacer"].spendPastCap(38);
    settle(-1, 0);
    world["applyReadyLead"]([0, 0]);
    expect(world["pendingFreshMeshResults"]).toHaveLength(1);
  });

  it("retargets all levels on an exact seam crossing, then restores the normal wait", () => {
    const w = flight();
    required(w.options.streamCorridor).fullHeightRadius = 0.5;
    w["isTicking"] = true;
    w["meshCandidates"].push("0,0:0");
    w.prefetchPosition(new Vector3(-2.25, 1, 4.25));
    const view = w["meshView"];
    expect(view.footprint).toEqual({ x: 1, z: -1 });
    expect(w["meshCandidates"]).toEqual([]);
    w["meshCandidates"].push("-1,1:3");
    view.arrival = false;
    w["setMeshFocus"](new Vector3(3, 1, 7));
    expect(view.footprint).toBeUndefined();
    expect(w["meshCandidates"]).toEqual([]);
    view.travel = { x: 0, z: 1 };
    w["setMeshFocus"](new Vector3(3, 1, 7));
    expect(view.footprint).toEqual({ x: 0, z: 0 });
    view.allowOpenLead = false;
    w["setMeshFocus"](new Vector3(3, 1, 7));
    expect(view.footprint).toBeUndefined();
  });

  it("admits a roof at the edge before the centre crosses and keeps the crossing batch", () => {
    const w = flight();
    required(w.options.streamCorridor).fullHeightRadius = 0.5;
    w["isTicking"] = true;
    const view = w["meshView"];
    view.allowOpenLead = true;
    w["setMeshFocus"](new Vector3(0.75, 1, 1));
    w.chunkPipeline.markRequested([2, 0]);
    w.meshPipeline.onVoxelChange(1, 0, 3);
    const pick = () =>
      w.meshPipeline.nearestDirtyKeys(
        [0, 0],
        1,
        w["isSectionMeshable"],
        performance.now(),
        view,
      );
    expect(pick()).toEqual([]);
    w.prefetchPosition(new Vector3(1.75, 1, 1));
    expect(pick()).toEqual(["1,0:3"]);
    expect(w["processDirtyChunks"]).toHaveBeenCalledTimes(1);
    expect(view.travel).toEqual({ x: 1, z: 0 });
    expect(w["streamDestination"]).toBeUndefined();
    expect(w.packets).toHaveLength(0);

    w.prefetchPosition(new Vector3(2.25, 1, 1));
    expect(w["streamDestination"]).toEqual([1, 0]);
    expect(view.footprint).toEqual({ x: -1, z: 0 });
    expect(w.packets).toHaveLength(1);
    expect(w.packets[0].json).toMatchObject({ center: [1, 0] });
    expect(w["centerChunk"]).toEqual([0, 0]);
  });

  it("follows a retreat and reversal in one tick without repeating the worker pass", () => {
    const w = flight();
    required(w.options.streamCorridor).fullHeightRadius = 0.5;
    w["isTicking"] = true;
    const view = w["meshView"];
    view.allowOpenLead = true;
    w["setMeshFocus"](new Vector3(1, 1, 1));
    const edge = view.footprint;
    w.meshPipeline.onVoxelChange(1, 0, 3);
    w.prefetchPosition(new Vector3(1.75, 1, 1));
    w["meshCandidates"].push("1,0:3");
    w.prefetchPosition(new Vector3(1.8, 1, 1));
    expect(w["meshCandidates"]).toEqual(["1,0:3"]);
    w.prefetchPosition(new Vector3(1, 1, 1));
    expect(w["meshCandidates"]).toEqual([]);
    expect(view.footprint).toEqual({ x: 0, z: 0 });
    w.prefetchPosition(new Vector3(0.25, 1, 0.25));
    expect(view.footprint).toBe(edge);
    expect(view.footprint).toEqual({ x: -1, z: -1 });
    expect(w["processDirtyChunks"]).toHaveBeenCalledTimes(1);
    expect(w.packets).toHaveLength(0);
    w["setMeshFocus"](new Vector3(1, 1, 1.75));
    expect(view.footprint).toEqual({ x: 0, z: 1 });
  });

  it("reserves no extra time for a footprint change", () => {
    const w = flight();
    required(w.options.streamCorridor).fullHeightRadius = 0.5;
    w["isTicking"] = true;
    w["meshView"].allowOpenLead = true;
    w["setMeshFocus"](new Vector3(1, 1, 1));
    w.meshPipeline.onVoxelChange(1, 0, 3);
    w["streamPacer"].spendPastCap(38);
    w.prefetchPosition(new Vector3(1.75, 1, 1));
    w["meshCandidates"].push("1,0:3");
    w.prefetchPosition(new Vector3(1, 1, 1));
    expect(w["meshCandidates"]).toEqual([]);
    expect(w["processDirtyChunks"]).not.toHaveBeenCalled();
    expect(w.packets).toHaveLength(0);
  });

  it("revisits numeric column lookups after removal and arrival", () => {
    const world = joiningWorld(true, true);
    expect(world.getChunkByCoords(1, 0)).toBeUndefined();
    world.onMessage(load([1, 0]));
    const first = world.getChunkByCoords(1, 0);
    expect(first).toBeTruthy();
    world.meshPipeline.markFreshFromServer(1, 0, 0);
    expect(world["isFarColumnPending"](1, 0)).toBe(false);
    expect(world.chunkPipeline.remove("1|0")).toBe(first);
    expect(world.getChunkByCoords(1, 0)).toBeUndefined();
    expect(world["isFarColumnPending"](1, 0)).toBe(true);
    world.onMessage(load([1, 0]));
    const replacement = world.getChunkByCoords(1, 0);
    expect(replacement).toBeTruthy();
    expect(replacement).not.toBe(first);
    expect(replacement).toBe(world.getChunkByName("1|0"));
  });

  it("keeps the covering tile through a first upload after a long pause", () => {
    const world = flight();
    world.onMessage(load([1, 0]));
    const timing = required(world.chunkPipeline.getTiming("1|0"));
    vi.spyOn(world.chunkPipeline, "getTiming").mockReturnValue({
      ...timing,
      loadedAt: performance.now() - 9000,
    });
    const jobs = world.meshPipeline;
    jobs.onVoxelChange(1, 0, 0);
    const generation = jobs.startJob("1,0:0");
    const pending = () => world["isFarColumnPending"](1, 0);
    expect(pending()).toBe(false);
    world.options.farTerrainSyncVisibility = true;
    expect(pending()).toBe(true);
    required(world.options.streamCorridor).betweenFrames = false;
    expect(pending()).toBe(false);
    required(world.options.streamCorridor).betweenFrames = true;
    expect(jobs.onJobComplete("1,0:0", generation)).toBe(true);
    expect(pending()).toBe(false);
    jobs.onVoxelChange(1, 0, 0);
    expect(pending()).toBe(false);
    jobs.remove(1, 0);
    expect(pending()).toBe(true);
  });

  it("keeps a complete column local while a border rebuild waits", () => {
    const world = flight();
    world.onMessage(load([1, 0]));
    const jobs = world.meshPipeline;
    jobs.onVoxelChange(1, 0, 0);
    expect(world["isFarColumnPending"](1, 0)).toBe(true);
    jobs.markFreshFromServer(1, 0, 0);
    jobs.onVoxelChange(1, 0, 0);
    expect(world["isFarColumnPending"](1, 0)).toBe(false);
    jobs.startJob("1,0:0");
    expect(world["isFarColumnPending"](1, 0)).toBe(false);
    expect(world["isFarColumnPending"](1, 1)).toBe(true);
    required(world.options.streamCorridor).betweenFrames = false;
    expect(world["isFarColumnPending"](1, 0)).toBe(true);
  });

  it("ignores previews during join, after short frames and past the cap", () => {
    const joining = flight();
    joining["isTicking"] = true;
    joining["hasSpawnWindow"] = false;
    joining.prefetchPosition(new Vector3(20, 1, 5));
    expect(joining.packets).toHaveLength(0);
    const fast = flight();
    fast["streamPacer"].startFrame(8);
    const spent = flight();
    spent["streamPacer"].spendPastCap(38);
    for (const world of [flight(false), fast, spent, flight()]) {
      world.prefetchPosition(new Vector3(-5, 1, 6));
      world["isTicking"] = true;
      world.prefetchPosition(new Vector3(0, 1, 1));
      world.prefetchPosition(new Vector3(-250, 1, 6));
      if (
        world === fast ||
        world === spent ||
        !world.options.streamCorridor?.betweenFrames
      )
        world.prefetchPosition(new Vector3(-5, 1, 6));
      expect(world.packets).toHaveLength(0);
      expect(world["streamDestination"]).toBeUndefined();
    }
  });

  it("skips obsolete uploads and gives an edit the first refill without looping on regular changes", () => {
    for (const edited of [false, true]) {
      const w = flight();
      w["isTicking"] = true;
      w["streamPacer"].startFrame(8);
      const key = "3,0:0";
      const finish = dispatch(w, 3, 0, 0);
      w.meshPipeline.onVoxelChange(3, 0, 0, edited);
      const picks: string[][] = [];
      w["processDirtyChunks"] = () => {
        picks.push(w.meshPipeline.getDirtyKeys());
      };
      w["scheduleDirtyChunkProcessing"] = vi.fn();
      w["scheduleMeshResultDrain"] = vi.fn();
      finish();
      expect(picks).toEqual(edited ? [[key]] : [[]]);
      expect(w["scheduleDirtyChunkProcessing"]).toHaveBeenCalledTimes(1);
      expect(w["scheduleMeshResultDrain"]).not.toHaveBeenCalled();
      expect(w["pendingFreshMeshResults"]).toHaveLength(0);
      expect(w.meshPipeline.shouldStartJob(key)).toBe(true);
      expect(w.meshPipeline.isUrgent(key)).toBe(edited);
      expect(w.meshPipeline.hasDisplayed(key)).toBe(false);
    }
  });

  it("keeps the original queue without between-frame client meshing", () => {
    for (const w of [flight(false), flight()]) {
      if (required(w.options.streamCorridor).betweenFrames) {
        w.options.clientOnlyMeshing = false;
      }
      w["isTicking"] = true;
      const finish = dispatch(w, 3, 0, 0);
      w.meshPipeline.onVoxelChange(3, 0, 0);
      finish();
      expect(w["pendingFreshMeshResults"]).toHaveLength(1);
      expect(w.meshPipeline.shouldStartJob("3,0:0")).toBe(false);
    }
  });

  it("holds the current border but releases a queued rebuild overtaken by an edit", () => {
    for (const edited of [false, true]) {
      const w = flight();
      w["isTicking"] = true;
      w["hasUndrawnNeighbor"] = () => true;
      w["buildChunkMesh"] = vi.fn();
      w.meshPipeline.markFreshFromServer(0, 0, 0);
      dispatch(w, 0, 0, 0)();
      expect(w["pendingMeshResults"]).toHaveLength(1);
      if (edited) w.meshPipeline.onVoxelChange(0, 0, 0, true);
      w["drainPendingMeshResults"]();
      expect(w["borderSwapHold"].size).toBe(edited ? 0 : 1);
      expect(w["buildChunkMesh"]).not.toHaveBeenCalled();
      expect(w.meshPipeline.hasDisplayed("0,0:0")).toBe(true);
      expect(w.meshPipeline.urgentDirtyKeys()).toEqual(edited ? ["0,0:0"] : []);
    }
  });

  it("leaves a new visit's reservation intact when an old worker answers", () => {
    const w = flight();
    w["isTicking"] = true;
    const old = dispatch(w, 3, 0, 0);
    w.meshPipeline.remove(3, 0);
    const current = dispatch(w, 3, 0, 0);
    old();
    expect(w.meshPipeline.hasInFlightJob("3,0:0")).toBe(true);
    expect(w["pendingFreshMeshResults"]).toHaveLength(0);
    current();
    expect(w["pendingFreshMeshResults"]).toHaveLength(1);
  });

  it("applies only the first eye and floor meshes under the path before the draw", () => {
    const world = flight();
    world["isTicking"] = true;
    world["applyMeshResult"] = vi.fn();
    const settle = (cx: number, cz: number, level: number) =>
      dispatch(world, cx, cz, level)();
    settle(2, -1, 1);
    settle(1, 0, 2);
    settle(1, 0, 0);
    settle(0, -2, 2);
    settle(-1, 0, 2);
    world.meshPipeline.markFreshFromServer(0, 0, 2);
    settle(0, 0, 2);
    world["streamPacer"].spendPastCap(40);
    settle(2, 0, 1);
    expect(world["applyMeshResult"]).toHaveBeenCalledTimes(2);
    expect(world["pendingFreshMeshResults"]).toHaveLength(4);
    expect(world["pendingMeshResults"]).toHaveLength(1);
  });
});
