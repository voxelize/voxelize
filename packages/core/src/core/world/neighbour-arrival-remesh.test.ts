import { ChunkProtocol, MessageProtocol } from "@voxelize/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Coords2 } from "../../types";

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

import { MeshPipeline } from "./pipelines";

import { World } from "./index";

/** A world past its handshake (its bounds are the server's), standing in chunk (0, 0). */
const joiningWorld = (indexedChunkLookups = false) => {
  const world = new World({
    indexedChunkLookups,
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

/**
 * A section meshed while a neighbouring chunk was missing drew that side
 * against air (the mesher reads a missing neighbour as air, and splits its
 * edges for whatever may come there). When the neighbour lands, every
 * loaded chunk round it is dirtied again, so its shared faces, occlusion and
 * edge vertices are rebuilt against the real voxels; the rebuild swaps in
 * once the neighbour is drawn (BorderSwapHold).
 */
describe("a neighbour's arrival", () => {
  it.each([false, true])(
    "waits for absent columns without losing shared edges (indexed %s)",
    (indexedChunkLookups) => {
      const world = joiningWorld(indexedChunkLookups);
      world.options.deferUnloadedRemesh = true;
      world.onMessage(load(...spawnWindow()));
      const mesh = world.meshPipeline;
      for (const [x, z] of spawnWindow()) mesh.markFreshFromServer(x, z, 0);
      const edit = world as unknown as {
        isTrackingChunks: boolean;
        isActiveBlockUpdateOwnEdit: boolean;
        trackChunkAt(x: number, y: number, z: number): void;
        markChunkForRemesh(coords: Coords2): void;
        processChunks(center: Coords2): void;
      };

      // Top row of (1,1), touching the loaded (1,0) and two absent
      // neighbours. Only the two loaded sections can read this edit.
      edit.isTrackingChunks = edit.isActiveBlockUpdateOwnEdit = true;
      edit.trackChunkAt(3, 1, 2);
      edit.isTrackingChunks = edit.isActiveBlockUpdateOwnEdit = false;
      const expected = ["1,0:0", "1,1:0"];
      expect(mesh.urgentDirtyKeys().sort()).toEqual(expected);
      for (const key of expected) {
        const generation = mesh.startJob(key);
        mesh.failJob(key, generation);
        expect(mesh.shouldStartJob(key)).toBe(true);
        expect(mesh.onJobComplete(key, mesh.startJob(key))).toBe(true);
      }
      edit.markChunkForRemesh([2, 1]);
      edit.markChunkForRemesh([-2, -1]);
      expect(mesh.dirtyCount).toBe(0);
      edit.markChunkForRemesh([-1, -1]);
      expect(mesh.getDirtyKeys()).toEqual(["-1,-1:0"]);
      mesh.markFreshFromServer(-1, -1, 0);

      world.onMessage(load([2, 1]));
      edit.processChunks([0, 0]);
      expect(mesh.getDirtyKeys().sort()).toEqual([...expected, "2,1:0"]);
    },
  );

  it.each([
    [false, true],
    [true, false],
  ])(
    "preserves the original queue for deferred %s and local meshing %s",
    (defer, local) => {
      const world = joiningWorld();
      world.options.deferUnloadedRemesh = defer;
      world.options.clientOnlyMeshing = local;
      const edit = world as unknown as {
        markChunkForRemesh(coords: Coords2): void;
      };
      edit.markChunkForRemesh([2, 0]);
      expect(world.meshPipeline.getDirtyKeys()).toEqual(["2,0:0"]);
    },
  );

  it("re-meshes the sections already drawn beside it, and only those", () => {
    const world = joiningWorld();
    world.onMessage(load(...spawnWindow()));
    expect(world.wantsMessagesOnArrival()).toBe(false);

    // The window as drawn: every section meshed, nothing left to do.
    for (const [x, z] of spawnWindow()) {
      world.meshPipeline.markFreshFromServer(x, z, 0);
    }
    expect(world.meshPipeline.isDirty(MeshPipeline.makeKey(1, 0, 0))).toBe(
      false,
    );

    // Chunk (2, 0) lands: the window's east column borders it.
    world.onMessage(load([2, 0]));
    (
      world as unknown as { processChunks(center: Coords2): void }
    ).processChunks([0, 0]);
    expect(world.getChunkByCoords(2, 0)?.isReady).toBe(true);

    for (const [x, z] of [
      [1, -1],
      [1, 0],
      [1, 1],
      [2, 0],
    ] as Coords2[]) {
      expect(world.meshPipeline.isDirty(MeshPipeline.makeKey(x, z, 0))).toBe(
        true,
      );
    }
    for (const [x, z] of [
      [0, 0],
      [-1, 0],
      [0, 1],
    ] as Coords2[]) {
      expect(world.meshPipeline.isDirty(MeshPipeline.makeKey(x, z, 0))).toBe(
        false,
      );
    }
  });
});
