import { ChunkProtocol } from "@voxelize/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Coords2 } from "../../types";
import { ChunkUtils } from "../../utils";

import { Chunk } from "./chunk";
import {
  ChunkPipeline,
  MESH_OUT_OF_VIEW_WEIGHT,
  MeshPipeline,
  describeChunkRequestHistory,
  meshViewWeight,
  REBUILD_COOLDOWN_MS,
} from "./pipelines";

const options = {
  size: 2,
  maxHeight: 2,
  maxLightLevel: 15,
  subChunks: 1,
};

const makeChunk = (coords: Coords2) =>
  new Chunk(ChunkUtils.getChunkName(coords), coords, options);

const protocolFor = (coords: Coords2): ChunkProtocol => ({
  id: ChunkUtils.getChunkName(coords),
  x: coords[0],
  z: coords[1],
  meshes: [],
  voxels: new Uint32Array(),
  lights: new Uint32Array(),
});

describe.each([false, true])(
  "indexedChunkLookups = %s",
  (indexedChunkLookups) => {
    it("invalidates membership only when a loaded address leaves", () => {
      const pipeline = new ChunkPipeline({ indexedChunkLookups });
      const a: Coords2 = [-2, 1];
      const b: Coords2 = [0, 0];
      pipeline.markLoaded(a, makeChunk(a));
      pipeline.markLoaded(b, makeChunk(b));
      pipeline.markProcessing(a, "load", protocolFor(a));
      pipeline.markLoaded(a, makeChunk(a));
      expect(pipeline.loadedGeneration).toBe(3);
      expect(pipeline.evictionGeneration).toBe(0);
      pipeline.markRequested(b);
      expect(pipeline.evictionGeneration).toBe(1);
      pipeline.resyncForRejoin();
      expect(pipeline.evictionGeneration).toBe(1);
      pipeline.remove("-2|1");
      expect(pipeline.evictionGeneration).toBe(2);
      expect(pipeline.loadedGeneration).toBe(5);
    });

    it("tracks the exact live set through replacement, refresh and rejoin", () => {
      const pipeline = new ChunkPipeline({ indexedChunkLookups });
      const addresses: Coords2[] = [
        [-1, 1],
        [65535, 1],
        [-1, -65535],
        [65535, -65535],
      ];
      const chunks = addresses.map(makeChunk);
      const [a, b, c, d] = addresses;
      const exact = () => {
        const visited: string[] = [];
        pipeline.forEachLoaded((chunk, name) => {
          visited.push(name);
          expect(chunk).toBe(pipeline.getLoadedChunk(name));
        });
        expect(visited).toEqual([...pipeline.getInStage("loaded")]);
        for (const [x, z] of addresses)
          expect(pipeline.getLoadedByCoords(x, z)).toBe(
            pipeline.getLoadedChunk(`${x}|${z}`),
          );
      };
      for (let i = 0; i < addresses.length; i++) {
        pipeline.markLoaded(addresses[i], chunks[i]);
      }
      exact();
      pipeline.markProcessing(a, "load", protocolFor(a));
      pipeline.markRequested(b);
      pipeline.markLoaded(c, makeChunk(c));
      pipeline.remove(ChunkUtils.getChunkName(d));
      exact();
      pipeline.resyncForRejoin();
      exact();
      expect(pipeline.getLoadedByCoords(...a)).toBe(chunks[0]);
      expect(pipeline.getLoadedByCoords(...c)).not.toBe(chunks[2]);
      pipeline.forEachLoaded((_, name) => pipeline.remove(name));
      exact();
      expect(pipeline.loadedCount).toBe(0);
      pipeline.markLoaded(b, chunks[1]);
      exact();
    });
  },
);

describe("ChunkPipeline.resyncForRejoin", () => {
  it("drops requested chunks so they are reissued immediately", () => {
    const pipeline = new ChunkPipeline();
    pipeline.markRequested([0, 0]);
    pipeline.markRequested([1, 0]);

    pipeline.resyncForRejoin();

    expect(pipeline.getStage(ChunkUtils.getChunkName([0, 0]))).toBeNull();
    expect(pipeline.getStage(ChunkUtils.getChunkName([1, 0]))).toBeNull();
    expect(pipeline.requestedCount).toBe(0);
  });

  it("returns processing and loaded chunks for interest re-registration", () => {
    const pipeline = new ChunkPipeline();
    pipeline.markRequested([0, 0]);
    pipeline.markProcessing([1, 0], "load", protocolFor([1, 0]));
    pipeline.markLoaded([2, 0], makeChunk([2, 0]));

    const toRefresh = pipeline.resyncForRejoin();

    expect(toRefresh).toEqual(
      expect.arrayContaining([
        ChunkUtils.getChunkName([1, 0]),
        ChunkUtils.getChunkName([2, 0]),
      ]),
    );
    expect(toRefresh).toHaveLength(2);
  });

  it("keeps local data for processing and loaded chunks", () => {
    const pipeline = new ChunkPipeline();
    const loaded = makeChunk([2, 0]);
    pipeline.markProcessing([1, 0], "load", protocolFor([1, 0]));
    pipeline.markLoaded([2, 0], loaded);

    pipeline.resyncForRejoin();

    expect(
      pipeline.getProcessingData(ChunkUtils.getChunkName([1, 0]))?.data.x,
    ).toBe(1);
    expect(pipeline.getLoadedChunk(ChunkUtils.getChunkName([2, 0]))).toBe(
      loaded,
    );
  });
});

describe("ChunkPipeline data for a loaded chunk", () => {
  it("keeps the chunk loaded and queues the data for that same chunk", () => {
    const pipeline = new ChunkPipeline();
    const loaded = makeChunk([0, 0]);
    const name = ChunkUtils.getChunkName([0, 0]);
    pipeline.markLoaded([0, 0], loaded);

    pipeline.markProcessing([0, 0], "load", protocolFor([0, 0]));

    expect(pipeline.getStage(name)).toBe("loaded");
    expect(pipeline.getLoadedChunk(name)).toBe(loaded);
    expect(pipeline.getReloads().get(name)?.data.x).toBe(0);
    expect(pipeline.isAwaitingData(name)).toBe(true);
    expect(pipeline.processingCount).toBe(1);

    pipeline.markLoaded([0, 0], loaded);

    expect(pipeline.getReloads().size).toBe(0);
    expect(pipeline.isAwaitingData(name)).toBe(false);
    expect(pipeline.processingCount).toBe(0);
  });

  it("layers the voxel message over the mesh message it follows", () => {
    const pipeline = new ChunkPipeline();
    const name = ChunkUtils.getChunkName([0, 0]);
    pipeline.markLoaded([0, 0], makeChunk([0, 0]));
    const meshes = [{ level: 0, geometries: [] }] as ChunkProtocol["meshes"];
    const voxels = new Uint32Array([7]);

    pipeline.markProcessing([0, 0], "load", {
      ...protocolFor([0, 0]),
      meshes,
      voxels: undefined,
      lights: undefined,
    });
    pipeline.markProcessing([0, 0], "load", {
      ...protocolFor([0, 0]),
      meshes: [],
      voxels,
    });

    const data = pipeline.getReloads().get(name)?.data;
    expect(data?.meshes).toBe(meshes);
    expect(data?.voxels).toBe(voxels);
  });

  it("drops queued data when the chunk is removed", () => {
    const pipeline = new ChunkPipeline();
    const name = ChunkUtils.getChunkName([0, 0]);
    pipeline.markLoaded([0, 0], makeChunk([0, 0]));
    pipeline.markProcessing([0, 0], "load", protocolFor([0, 0]));

    pipeline.remove(name);

    expect(pipeline.getReloads().size).toBe(0);
    expect(pipeline.getStage(name)).toBeNull();
  });

  it("still sends a chunk it has no data for through processing", () => {
    const pipeline = new ChunkPipeline();
    const name = ChunkUtils.getChunkName([1, 0]);
    pipeline.markRequested([1, 0]);

    pipeline.markProcessing([1, 0], "load", protocolFor([1, 0]));

    expect(pipeline.getStage(name)).toBe("processing");
    expect(pipeline.getReloads().size).toBe(0);
    expect(pipeline.isAwaitingData(name)).toBe(true);
  });
});

describe("ChunkPipeline.isRequestStale", () => {
  it("presumes a request lost once its own elapsed time passes the threshold", () => {
    const pipeline = new ChunkPipeline();
    pipeline.markRequested([0, 0]);
    const name = ChunkUtils.getChunkName([0, 0]);

    expect(pipeline.isRequestStale(name, 5000)).toBe(false);
    expect(pipeline.isRequestStale(name, 0)).toBe(true);
  });

  it("has nothing to reissue for a chunk that was never requested", () => {
    const pipeline = new ChunkPipeline();
    pipeline.markLoaded([1, 0], makeChunk([1, 0]));

    expect(pipeline.isRequestStale(ChunkUtils.getChunkName([1, 0]), 0)).toBe(
      false,
    );
    expect(pipeline.isRequestStale(ChunkUtils.getChunkName([9, 9]), 0)).toBe(
      false,
    );
  });

  it("restarts the clock when a chunk is requested again", () => {
    const pipeline = new ChunkPipeline();
    pipeline.markRequested([0, 0]);
    const name = ChunkUtils.getChunkName([0, 0]);
    expect(pipeline.isRequestStale(name, 0)).toBe(true);

    pipeline.remove(name);
    pipeline.markRequested([0, 0]);

    expect(pipeline.isRequestStale(name, 5000)).toBe(false);
  });
});

describe("ChunkPipeline request history", () => {
  let now = 0;
  const at = (ms: number) => {
    now = ms;
  };
  const pipelineAtClock = () => {
    vi.spyOn(performance, "now").mockImplementation(() => now);
    return new ChunkPipeline();
  };
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps a chunk's first request and counts every attempt across retries", () => {
    const pipeline = pipelineAtClock();
    const name = ChunkUtils.getChunkName([0, 0]);
    at(1_000);
    pipeline.markRequested([0, 0]);

    at(6_000);
    pipeline.expireRequest(name);
    expect(pipeline.getStage(name)).toBeNull();
    pipeline.markRequested([0, 0]);
    at(11_000);
    pipeline.expireRequest(name);
    pipeline.markRequested([0, 0]);

    expect(pipeline.getRequestHistory(name)).toEqual({
      firstRequestedAt: 1_000,
      attempts: 3,
      lastSentAt: null,
    });
    expect(pipeline.getTiming(name)?.requestedAt).toBe(11_000);
  });

  it("keeps the history of the requests a rejoin drops", () => {
    const pipeline = pipelineAtClock();
    const name = ChunkUtils.getChunkName([2, 1]);
    at(500);
    pipeline.markRequested([2, 1]);
    pipeline.markSent([2, 1], 520);

    at(9_000);
    pipeline.resyncForRejoin();
    expect(pipeline.getStage(name)).toBeNull();
    pipeline.markRequested([2, 1]);

    expect(pipeline.getRequestHistory(name)).toEqual({
      firstRequestedAt: 500,
      attempts: 2,
      lastSentAt: 520,
    });
  });

  it("records when the latest attempt reached the socket", () => {
    const pipeline = pipelineAtClock();
    const name = ChunkUtils.getChunkName([3, 3]);
    pipeline.markRequested([3, 3]);
    pipeline.markSent([3, 3], 40);
    pipeline.expireRequest(name);
    pipeline.markRequested([3, 3]);
    expect(pipeline.getRequestHistory(name)?.lastSentAt).toBe(40);

    pipeline.markSent([3, 3], 90);
    expect(pipeline.getRequestHistory(name)?.lastSentAt).toBe(90);
  });

  it("forgets the history once data for the chunk arrives", () => {
    const pipeline = pipelineAtClock();
    const name = ChunkUtils.getChunkName([0, 1]);
    pipeline.markRequested([0, 1]);

    pipeline.markProcessing([0, 1], "load", protocolFor([0, 1]));

    expect(pipeline.getRequestHistory(name)).toBeUndefined();
  });

  it("forgets the history of a chunk that is dropped", () => {
    const pipeline = pipelineAtClock();
    const name = ChunkUtils.getChunkName([0, 2]);
    pipeline.markRequested([0, 2]);

    pipeline.remove(name);

    expect(pipeline.getRequestHistory(name)).toBeUndefined();
  });

  it("reports a request unanswered past the threshold once per interval", () => {
    const pipeline = pipelineAtClock();
    const name = ChunkUtils.getChunkName([-10, -5]);
    at(0);
    pipeline.markRequested([-10, -5]);
    pipeline.markSent([-10, -5], 10);

    expect(pipeline.takeOverdueRequests(59_999, 60_000)).toEqual([]);
    expect(pipeline.takeOverdueRequests(60_000, 60_000)).toEqual([
      { name, firstRequestedAt: 0, attempts: 1, lastSentAt: 10 },
    ]);
    expect(pipeline.takeOverdueRequests(60_001, 60_000)).toEqual([]);
    expect(pipeline.takeOverdueRequests(120_000, 60_000)).toHaveLength(1);
  });

  it("forgets requests the caller no longer wants, between attempts too", () => {
    const pipeline = pipelineAtClock();
    const near = ChunkUtils.getChunkName([1, 1]);
    const far = ChunkUtils.getChunkName([40, 40]);
    pipeline.markRequested([1, 1]);
    pipeline.markRequested([40, 40]);
    pipeline.expireRequest(far);

    pipeline.forgetRequestsWhere((name) => name === far);

    expect(pipeline.getRequestHistory(far)).toBeUndefined();
    expect(pipeline.getRequestHistory(near)).toBeDefined();
  });

  it("says how long a chunk has been asked for and whether it ever left", () => {
    expect(
      describeChunkRequestHistory(
        { firstRequestedAt: 0, attempts: 13, lastSentAt: 62_800 },
        64_000,
      ),
    ).toBe("asked 13x over 64s, last sent 1.2s ago");
    expect(
      describeChunkRequestHistory(
        { firstRequestedAt: 1_000, attempts: 2, lastSentAt: null },
        7_500,
      ),
    ).toBe("asked 2x over 6.5s, never sent");
  });
});

describe("ChunkPipeline.getTiming", () => {
  it("carries the request time through receive and load", () => {
    const pipeline = new ChunkPipeline();
    const name = ChunkUtils.getChunkName([0, 0]);
    pipeline.markRequested([0, 0]);
    const requestedAt = pipeline.getTiming(name)?.requestedAt;
    expect(requestedAt).not.toBeNull();

    pipeline.markProcessing([0, 0], "load", protocolFor([0, 0]));
    const afterReceive = pipeline.getTiming(name);
    expect(afterReceive?.requestedAt).toBe(requestedAt);
    expect(afterReceive?.receivedAt).not.toBeNull();
    expect(afterReceive?.loadedAt).toBeNull();

    pipeline.markLoaded([0, 0], makeChunk([0, 0]));
    const afterLoad = pipeline.getTiming(name);
    expect(afterLoad?.requestedAt).toBe(requestedAt);
    expect(afterLoad?.receivedAt).toBe(afterReceive?.receivedAt);
    expect(afterLoad?.loadedAt).not.toBeNull();
    expect(afterLoad?.loadedAt ?? -Infinity).toBeGreaterThanOrEqual(
      afterLoad?.receivedAt ?? Infinity,
    );
  });

  it("keeps the first receive and arrival times when a second payload merges in", () => {
    const pipeline = new ChunkPipeline();
    const name = ChunkUtils.getChunkName([1, 0]);
    pipeline.markProcessing([1, 0], "load", protocolFor([1, 0]), 41);
    const first = pipeline.getTiming(name)?.receivedAt;

    pipeline.markProcessing([1, 0], "load", protocolFor([1, 0]), 99);

    expect(pipeline.getTiming(name)?.receivedAt).toBe(first);
    expect(pipeline.getTiming(name)?.arrivedAt).toBe(41);
    expect(pipeline.getTiming(name)?.requestedAt).toBeNull();

    pipeline.markLoaded([1, 0], makeChunk([1, 0]));
    expect(pipeline.getTiming(name)?.arrivedAt).toBe(41);
  });

  it("stamps the send once and carries it through to loaded", () => {
    const pipeline = new ChunkPipeline();
    const name = ChunkUtils.getChunkName([3, 0]);
    pipeline.markRequested([3, 0]);
    expect(pipeline.getTiming(name)?.sentAt).toBeNull();

    pipeline.markSent([3, 0], 500);
    pipeline.markSent([3, 0], 900);
    expect(pipeline.getTiming(name)?.sentAt).toBe(500);

    pipeline.markProcessing([3, 0], "load", protocolFor([3, 0]), 700);
    pipeline.markLoaded([3, 0], makeChunk([3, 0]));
    expect(pipeline.getTiming(name)?.sentAt).toBe(500);
    expect(pipeline.getTiming(name)?.arrivedAt).toBe(700);
  });

  it("ignores a send stamp for a chunk that is no longer waiting", () => {
    const pipeline = new ChunkPipeline();
    const name = ChunkUtils.getChunkName([4, 0]);
    pipeline.markProcessing([4, 0], "load", protocolFor([4, 0]));

    pipeline.markSent([4, 0], 123);

    expect(pipeline.getTiming(name)?.sentAt).toBeNull();
  });

  it("has no arrival time for a payload the transport did not stamp", () => {
    const pipeline = new ChunkPipeline();
    const name = ChunkUtils.getChunkName([2, 0]);
    pipeline.markProcessing([2, 0], "load", protocolFor([2, 0]));

    expect(pipeline.getTiming(name)?.arrivedAt).toBeNull();
  });

  it("knows nothing about a chunk it never saw", () => {
    const pipeline = new ChunkPipeline();
    expect(pipeline.getTiming(ChunkUtils.getChunkName([9, 9]))).toBeUndefined();
  });
});

describe("MeshPipeline displayed columns", () => {
  it("checks new levels below the detail floor and drops proof on eviction", () => {
    const jobs = new MeshPipeline();
    const column = makeChunk([-3, 8]);
    const covers = (from: number, end = 4) =>
      jobs.hasDisplayedColumn(column, from, end);
    for (const i of [2, 3]) jobs.markFreshFromServer(-3, 8, i);
    expect(covers(1)).toBe(false);
    expect(covers(2)).toBe(true);
    const scan = vi.spyOn(jobs, "hasDisplayed");
    jobs.onVoxelChange(-3, 8, 2);
    jobs.startJob("-3,8:2");
    expect(covers(2)).toBe(true);
    expect(covers(3)).toBe(true);
    expect(scan).not.toHaveBeenCalled();
    jobs.markFreshFromServer(-3, 8, 0);
    expect(covers(0)).toBe(false);
    jobs.markFreshFromServer(-3, 8, 1);
    expect(covers(0)).toBe(true);
    expect(covers(0, 5)).toBe(false);
    jobs.remove(-3, 8);
    expect(covers(2)).toBe(false);
    jobs.markFreshFromServer(-3, 8, 2);
    expect(covers(2)).toBe(false);
  });
});

describe("MeshPipeline voxel-change remesh", () => {
  it("marks dirty immediately so remesh can run before light workers finish", () => {
    const pipeline = new MeshPipeline();

    pipeline.onVoxelChange(3, 4, 2, true);

    expect(pipeline.getDirtyKeys()).toEqual(["3,4:2"]);
    expect(pipeline.isUrgent("3,4:2")).toBe(true);
    expect(pipeline.hasDirtyChunks()).toBe(true);

    const generation = pipeline.startJob("3,4:2");
    expect(generation).toBe(1);
    expect(pipeline.getDirtyKeys()).toEqual([]);

    // A concurrent light-driven remesh request must stay pending until the
    // in-flight mesh job completes, then remesh again.
    pipeline.onVoxelChange(3, 4, 2);
    expect(pipeline.needsRemesh("3,4:2")).toBe(true);
  });

  it("keeps needsRemesh true when voxels change while a mesh job is in flight", () => {
    const pipeline = new MeshPipeline();
    pipeline.onVoxelChange(1, 1, 0);
    const generation = pipeline.startJob("1,1:0");

    pipeline.onVoxelChange(1, 1, 0);
    expect(pipeline.needsRemesh("1,1:0")).toBe(true);
    expect(pipeline.onJobComplete("1,1:0", generation)).toBe(false);
    expect(pipeline.getDirtyKeys()).toEqual(["1,1:0"]);
  });

  it("evicts sparse levels in all lanes without touching similar coordinates", () => {
    const pipeline = new MeshPipeline();
    for (const z of [-2, -21]) {
      pipeline.markFreshFromServer(-12, z, 5);
      for (let step = 0; step < 5; step++)
        pipeline.onVoxelChange(-12, z, 7, true);
      pipeline.onVoxelChange(-12, z, 2);
      pipeline.startJob(`-12,${z}:2`);
    }
    for (let i = 0; i < 2; i++) pipeline.remove(-12, -2);
    expect(pipeline.hasDisplayed("-12,-2:5")).toBe(false);
    expect(pipeline.hasDisplayed("-12,-21:5")).toBe(true);
    expect(pipeline.getDirtyKeys()).toEqual(["-12,-21:7"]);
    expect(pipeline.inFlightJobCount()).toBe(1);
    expect(pipeline.isUrgent("-12,-2:7")).toBe(false);
    expect(pipeline.isUrgent("-12,-21:7")).toBe(true);
    pipeline.remove(-12, -21);
    expect(pipeline.dirtyCount).toBe(0);
    expect(pipeline.hasAnyInFlightJobs()).toBe(false);
    expect(pipeline["columns"].size).toBe(0);
  });

  it("rejects a former visit's mesh even after flying back to the same key", () => {
    for (const updates of [1, 3]) {
      const pipeline = new MeshPipeline();
      const key = "1,-2:0";
      for (let i = 0; i < updates; i++) pipeline.onVoxelChange(1, -2, 0);
      const old = pipeline.startJob(key);
      pipeline.remove(1, -2);
      pipeline.onVoxelChange(1, -2, 0);
      const current = pipeline.startJob(key);
      expect(pipeline.onJobComplete(key, old)).toBe(false);
      expect(pipeline.hasDisplayed(key)).toBe(false);
      expect(pipeline.hasInFlightJob(key)).toBe(true);
      expect(pipeline.onJobComplete(key, current)).toBe(true);
      pipeline.failJob(key, old);
      expect(pipeline.onJobComplete(key, old)).toBe(false);
      expect(pipeline.dirtyCount).toBe(0);
    }
  });

  it("keeps a server mesh when an older local job arrives", () => {
    const pipeline = new MeshPipeline();
    const key = "0,0:0";
    pipeline.markFreshFromServer(0, 0, 0);
    expect(pipeline.hasDisplayed(key)).toBe(true);
    pipeline.onVoxelChange(0, 0, 0);
    const old = pipeline.startJob(key);
    pipeline.markFreshFromServer(0, 0, 0);
    expect(pipeline.onJobComplete(key, old)).toBe(false);
    expect(pipeline.dirtyCount).toBe(0);
  });

  it("knows whether a section has ever shown a mesh", () => {
    const pipeline = new MeshPipeline();
    expect(pipeline.hasDisplayed("0,0:0")).toBe(false);
    pipeline.onVoxelChange(0, 0, 0);
    const generation = pipeline.startJob("0,0:0");
    expect(pipeline.hasDisplayed("0,0:0")).toBe(false);
    expect(pipeline.onJobComplete("0,0:0", generation)).toBe(true);
    // Still true while a newer mesh is pending: the old one is on screen.
    pipeline.onVoxelChange(0, 0, 0);
    expect(pipeline.hasDisplayed("0,0:0")).toBe(true);
  });

  it("failJob requeues remesh after a null mesh-worker result", () => {
    const pipeline = new MeshPipeline();
    pipeline.onVoxelChange(2, 2, 0, true);
    const generation = pipeline.startJob("2,2:0");
    expect(pipeline.getDirtyKeys()).toEqual([]);
    expect(pipeline.shouldStartJob("2,2:0")).toBe(false);

    pipeline.failJob("2,2:0", generation);

    expect(pipeline.getDirtyKeys()).toEqual(["2,2:0"]);
    expect(pipeline.shouldStartJob("2,2:0")).toBe(true);
    expect(pipeline.needsRemesh("2,2:0")).toBe(true);
  });

  it("expires a stuck in-flight job and requeues its key", () => {
    // The long-session hole shape: a dispatched job that never settles
    // (worker died, queue shed without release, a path missing failJob)
    // blocks single-flight dispatch for its chunk level forever. The
    // watchdog must declare it leaked, release it, and re-queue the key.
    const pipeline = new MeshPipeline();
    pipeline.onVoxelChange(7, 7, 1);
    pipeline.startJob("7,7:1", 1_000);

    // Within the ceiling: nothing expires, single-flight still holds.
    expect(pipeline.expireStuckJobs(20_000, 30_000)).toEqual([]);
    expect(pipeline.shouldStartJob("7,7:1")).toBe(false);

    // Past the ceiling: the leak is released and the key is dirty again.
    expect(pipeline.expireStuckJobs(31_001, 30_000)).toEqual(["7,7:1"]);
    expect(pipeline.shouldStartJob("7,7:1")).toBe(true);
    expect(pipeline.needsRemesh("7,7:1")).toBe(true);

    // A late completion from the expired job cannot regress the display:
    // its generation was already released, and the fresh dispatch owns it.
    const freshGeneration = pipeline.startJob("7,7:1", 31_002);
    expect(pipeline.onJobComplete("7,7:1", freshGeneration)).toBe(true);
  });

  it("an expired job that lands before its key is dispatched again leaves the key clean", () => {
    // A job held past the watchdog's ceiling (a border swap waiting on a
    // neighbour) is expired and its key re-queued; when the job then lands,
    // its generation is the newest and goes on screen. The key must leave
    // the dirty set: no dispatch would start for it, so it would hold the
    // dirty count up and keep the page from ever reading as drained.
    const pipeline = new MeshPipeline();
    pipeline.onVoxelChange(5, 6, 3);
    const generation = pipeline.startJob("5,6:3", 0);
    expect(pipeline.expireStuckJobs(31_000, 30_000)).toEqual(["5,6:3"]);
    expect(pipeline.dirtyCount).toBe(1);

    expect(pipeline.onJobComplete("5,6:3", generation)).toBe(true);

    expect(pipeline.dirtyCount).toBe(0);
    expect(pipeline.isDirty("5,6:3")).toBe(false);
    expect(pipeline.isUrgent("5,6:3")).toBe(false);
    expect(pipeline.getDirtyKeys()).toEqual([]);
    expect(pipeline.hasDirtyChunks()).toBe(false);
    expect(pipeline.needsRemesh("5,6:3")).toBe(false);
  });

  it("an expired job whose key moved on while it was out keeps the key dirty", () => {
    const pipeline = new MeshPipeline();
    pipeline.onVoxelChange(5, 6, 3);
    const generation = pipeline.startJob("5,6:3", 0);
    expect(pipeline.expireStuckJobs(31_000, 30_000)).toEqual(["5,6:3"]);
    pipeline.onVoxelChange(5, 6, 3);

    expect(pipeline.onJobComplete("5,6:3", generation)).toBe(false);

    expect(pipeline.dirtyCount).toBe(1);
    expect(pipeline.getDirtyKeys()).toEqual(["5,6:3"]);
    expect(pipeline.needsRemesh("5,6:3")).toBe(true);
    expect(pipeline.shouldStartJob("5,6:3")).toBe(true);
  });

  it("a healthy in-flight job is never expired", () => {
    const pipeline = new MeshPipeline();
    pipeline.onVoxelChange(4, 4, 0);
    const generation = pipeline.startJob("4,4:0", 0);

    expect(pipeline.expireStuckJobs(29_999, 30_000)).toEqual([]);
    expect(pipeline.onJobComplete("4,4:0", generation)).toBe(true);
    expect(pipeline.expireStuckJobs(120_000, 30_000)).toEqual([]);
  });

  it("orders regular dirty keys nearest-first around the given center", () => {
    const pipeline = new MeshPipeline();
    pipeline.onVoxelChange(10, 10, 0);
    pipeline.onVoxelChange(2, 2, 0);
    pipeline.onVoxelChange(5, 5, 0);

    expect(pipeline.getDirtyKeys([1, 1])).toEqual([
      "2,2:0",
      "5,5:0",
      "10,10:0",
    ]);
    expect(pipeline.getDirtyKeys([9, 9])).toEqual([
      "10,10:0",
      "5,5:0",
      "2,2:0",
    ]);
  });

  it("picks the nearest dirty keys without sorting them all", () => {
    const pipeline = new MeshPipeline();
    const columns: [number, number][] = [];
    for (let cx = -6; cx <= 6; cx++) {
      for (let cz = -6; cz <= 6; cz++) columns.push([cx, cz]);
    }
    // A shuffled insertion order, so the pass cannot lean on it.
    for (let i = columns.length - 1; i > 0; i--) {
      const j = (i * 7919) % (i + 1);
      [columns[i], columns[j]] = [columns[j], columns[i]];
    }
    for (const [cx, cz] of columns) pipeline.onVoxelChange(cx, cz, 1);
    pipeline.onVoxelChange(40, 40, 0, true);
    const inFlight = MeshPipeline.makeKey(0, 0, 1);
    pipeline.startJob(inFlight);
    pipeline.onVoxelChange(0, 0, 1);

    for (const center of [
      [0, 0],
      [5, -3],
      [-20, 7],
    ] as [number, number][]) {
      const full = pipeline.getDirtyKeys(center);
      const nearest = pipeline.nearestDirtyKeys(center, 12);
      // The urgent lane leads, whole; then the regular lane's nearest 12,
      // exactly the full sort's first 12 (an in-flight key in neither).
      expect(nearest).toEqual(full.slice(0, 13));
      expect(nearest[0]).toBe("40,40:0");
      expect(nearest).not.toContain(inFlight);
    }
    expect(pipeline.nearestDirtyKeys([0, 0], 1000)).toEqual(
      pipeline.getDirtyKeys([0, 0]),
    );
  });

  it("dispatches sections with nothing drawn ahead of nearer rebuilds, two at most", () => {
    const pipeline = new MeshPipeline();
    const shown = (cx: number) => {
      pipeline.onVoxelChange(cx, 0, 0);
      const key = MeshPipeline.makeKey(cx, 0, 0);
      pipeline.onJobComplete(key, pipeline.startJob(key));
      pipeline.onVoxelChange(cx, 0, 0);
    };
    // Rebuilds at 1..4 columns from the centre, fresh sections at 5 and 6.
    for (const cx of [1, 2, 3, 4]) shown(cx);
    pipeline.onVoxelChange(5, 0, 0);
    pipeline.onVoxelChange(6, 0, 0);

    expect(pipeline.nearestDirtyKeys([0, 0], 10)).toEqual([
      "1,0:0",
      "2,0:0",
      "5,0:0",
      "3,0:0",
      "4,0:0",
      "6,0:0",
    ]);
    // A rebuild farther than every fresh section waits for them all.
    expect(pipeline.nearestDirtyKeys([7, 0], 10)).toEqual([
      "6,0:0",
      "5,0:0",
      "4,0:0",
      "3,0:0",
      "2,0:0",
      "1,0:0",
    ]);
  });

  it("meshes what the camera faces first, past the ring round it", () => {
    const pipeline = new MeshPipeline();
    // Facing +z from the centre column: a far wall straight ahead (0,6), a
    // column beside the camera (4,0) and one behind it (0,-4), and the ring
    // round the centre (1,-1) and (0,2).
    for (const [cx, cz] of [
      [0, 6],
      [4, 0],
      [0, -4],
      [1, -1],
      [0, 2],
    ] as [number, number][]) {
      pipeline.onVoxelChange(cx, cz, 0);
    }
    const view = { x: 0, z: 1 };
    expect(pipeline.nearestDirtyKeys([0, 0], 10, undefined, 0, view)).toEqual([
      // The ring meshes by distance alone, behind the camera or not.
      "1,-1:0",
      "0,2:0",
      // The wall ahead (36) before the columns beside and behind it
      // (16 x 4 = 64 each), though they are nearer.
      "0,6:0",
      "4,0:0",
      "0,-4:0",
    ]);
    // Without a view, nearest first as before.
    expect(pipeline.nearestDirtyKeys([0, 0], 10, undefined, 0)).toEqual([
      "1,-1:0",
      "0,2:0",
      "4,0:0",
      "0,-4:0",
      "0,6:0",
    ]);
    // A camera with no facing (straight up or down) changes nothing.
    expect(
      pipeline.nearestDirtyKeys([0, 0], 10, undefined, 0, { x: 0, z: 0 }),
    ).toEqual(pipeline.nearestDirtyKeys([0, 0], 10, undefined, 0));
  });

  it("opens only first meshes in the travel strip while neighbours are pending", () => {
    const pipeline = new MeshPipeline();
    const view = { x: 0, z: 0, level: 2, travel: { x: 0, z: -1 } };
    pipeline.markFreshFromServer(1, -1, 2);
    for (const z of [-2, -1, 1]) {
      for (const level of [0, 1, 2, 3]) pipeline.onVoxelChange(1, z, level);
    }
    const blocked = () => false;
    const centre: Coords2 = [0, 0];
    expect(pipeline.nearestDirtyKeys(centre, 12, blocked, 1, view)).toEqual([]);
    const open = { ...view, allowOpenLead: true };
    // The rebuild, levels above and below and the column behind stay held.
    expect(pipeline.nearestDirtyKeys(centre, 12, blocked, 1, open)).toEqual([
      "1,-1:1",
      "1,-2:1",
      "1,-2:2",
    ]);
    expect(
      pipeline.nearestDirtyKeys(centre, 12, blocked, 1, {
        ...open,
        travel: undefined,
      }),
    ).toEqual([]);
    expect(
      pipeline.nearestDirtyKeys(centre, 12, () => true, 1, open),
    ).toHaveLength(12);
  });

  it("finishes just the touched stacks when the next row of data is late", () => {
    const p = new MeshPipeline();
    const center: Coords2 = [0, 2];
    // Four columns under a viewer just over both seams. Every height
    // except the eye and floor would normally wait for neighbours.
    for (let x = -1; x <= 1; x++)
      for (let z = 1; z <= 5; z++)
        for (let level = 0; level < 7; level++) p.onVoxelChange(x, z, level);
    p.markFreshFromServer(-1, 2, 4);
    p.onVoxelChange(-1, 2, 4);
    p.onVoxelChange(9, 9, 1, true);
    const moving = {
      x: 0,
      z: 1,
      level: 2,
      travel: { x: 0, z: 1 },
      thirdColumn: true,
      allowOpenLead: true,
      footprint: { x: -1, z: -1 },
    };
    for (const view of [
      moving,
      { ...moving, travel: undefined, arrival: true },
    ]) {
      const keys = p.nearestDirtyKeys(center, 64, () => false, 10, view);
      expect(keys.shift()).toBe("9,9:1");
      const touched = keys.splice(0, 27);
      expect(touched.slice(0, 8).every((k) => /:[12]$/.test(k))).toBe(true);
      for (const x of [-1, 0])
        for (const z of [1, 2])
          for (let h = 0; h < 7; h++)
            expect(touched.includes(MeshPipeline.makeKey(x, z, h))).toBe(
              x !== -1 || z !== 2 || h !== 4,
            );
      expect(keys.length).toBeGreaterThan(0);
      expect(keys.every((k) => /:[12]$/.test(k))).toBe(true);
    }
  });

  it("extends the first two levels on a long stride without opening other edges", () => {
    const pipeline = new MeshPipeline();
    for (const x of [-3, 2, 3, 4]) {
      for (const level of [0, 1, 2]) pipeline.onVoxelChange(x, 1, level);
    }
    pipeline.onVoxelChange(0, 0, 3);
    const view = {
      x: -1,
      z: 0,
      level: 2,
      travel: { x: 1, z: 0 },
      allowOpenLead: true,
      thirdColumn: true,
    };
    const first = ["2,1:1", "2,1:2", "3,1:1", "3,1:2"];
    expect(pipeline.nearestDirtyKeys([0, 0], 16, () => false, 1, view)).toEqual(
      first,
    );
    expect(pipeline.nearestDirtyKeys([0, 0], 5, undefined, 0, view)).toEqual([
      ...first,
      "0,0:3",
    ]);
    view.thirdColumn = false;
    expect(pipeline.nearestDirtyKeys([0, 0], 16, () => false, 1, view)).toEqual(
      first.slice(0, 2),
    );
  });

  it("turns a short eye and floor lead with travel, even when looking sideways", () => {
    const pipeline = new MeshPipeline();
    const center: Coords2 = [-7, 12];
    for (let x = -3; x <= 3; x++)
      for (let z = -3; z <= 3; z++)
        for (let level = 0; level < 7; level++)
          pipeline.onVoxelChange(center[0] + x, center[1] + z, level);
    pipeline.onVoxelChange(9, 9, 5, true);

    const pick = (travel?: { x: number; z: number }) =>
      pipeline.nearestDirtyKeys(center, 19, undefined, 0, {
        x: 0,
        z: 1,
        level: 2,
        travel,
      });
    // A 7x7x7 queue. Neither a change of direction nor an edit can
    // leave the previous heading at the front of the next selection.
    for (const [x, z] of [
      [1, 0],
      [0, -1],
      [-1, 0],
      [0, 1],
    ]) {
      const keys = pick({ x, z });
      expect(keys.shift()).toBe("9,9:5");
      const strip = [];
      for (let along = 0; along <= 2; along++)
        for (let side = -1; side <= 1; side++)
          for (const level of [1, 2])
            strip.push(
              MeshPipeline.makeKey(
                center[0] + x * along + z * side,
                center[1] + z * along - x * side,
                level,
              ),
            );
      // Other heights still follow this short strip, including unseen ones.
      expect(keys.pop()).toBe("-7,12:0");
      expect(keys.sort()).toEqual(strip.sort());
    }
    // Restore the ordinary order at rest, without losing any work.
    expect(pick()).toEqual(
      pipeline.nearestDirtyKeys(center, 19, undefined, 0, { x: 0, z: 1 }),
    );
    expect(pick()[1]).toBe("-7,12:0");
    expect(pipeline.dirtyCount).toBe(344);
  });

  it("keeps the travel strip ahead of rebuilds and respects neighbouring data", () => {
    const p = new MeshPipeline();
    p.onVoxelChange(0, 0, 3);
    p.onJobComplete("0,0:3", p.startJob("0,0:3"));
    p.onVoxelChange(0, 0, 3);
    for (let x = 1; x <= 3; x++) p.onVoxelChange(x, 0, 0);
    const view = { x: -1, z: 0, travel: { x: 1, z: 0 }, level: 0 };
    expect(p.nearestDirtyKeys([0, 0], 3, (x) => x !== 1, 100, view)).toEqual([
      "2,0:0",
      "0,0:3",
      "3,0:0",
    ]);
  });

  it("weighs a column by the camera's cone: ahead within 60 degrees, the rest as twice as far", () => {
    const ahead = { x: 1, z: 0 };
    expect(meshViewWeight(5, 0, ahead)).toBe(1);
    // 45 degrees off: inside the cone.
    expect(meshViewWeight(4, 4, ahead)).toBe(1);
    // Just past 60 degrees, beside, behind: outside it.
    expect(meshViewWeight(2, 4, ahead)).toBe(MESH_OUT_OF_VIEW_WEIGHT);
    expect(meshViewWeight(0, 5, ahead)).toBe(MESH_OUT_OF_VIEW_WEIGHT);
    expect(meshViewWeight(-5, 0, ahead)).toBe(MESH_OUT_OF_VIEW_WEIGHT);
    // The ring round the centre is never weighed.
    expect(meshViewWeight(-2, 0, ahead)).toBe(1);
    expect(meshViewWeight(-1, -1, ahead)).toBe(1);
    // The facing's length does not matter; no facing weighs nothing.
    expect(meshViewWeight(-5, 0, { x: 0.01, z: 0 })).toBe(MESH_OUT_OF_VIEW_WEIGHT);
    expect(meshViewWeight(-5, 0, { x: 0, z: 0 })).toBe(1);
    expect(meshViewWeight(-5, 0, undefined)).toBe(1);
  });

  it("starts a quiet section's rebuild at once and holds the next one for the cooldown", () => {
    const pipeline = new MeshPipeline();
    const key = MeshPipeline.makeKey(1, 0, 0);
    const pick = (nowMs: number) =>
      pipeline.nearestDirtyKeys([0, 0], 10, undefined, nowMs);

    // First mesh, then a change: the rebuild has nothing to wait for.
    pipeline.onVoxelChange(1, 0, 0);
    pipeline.onJobComplete(key, pipeline.startJob(key, 1_000));
    pipeline.onVoxelChange(1, 0, 0);
    expect(pick(1_010)).toEqual([key]);
    expect(pipeline.hasCoolingRebuilds).toBe(false);
    pipeline.onJobComplete(key, pipeline.startJob(key, 1_010));

    // A stream of changes (a fire spreading through it): the section stays
    // dirty, and ground with nothing drawn yet is not held with it.
    pipeline.onVoxelChange(1, 0, 0);
    pipeline.onVoxelChange(9, 0, 0);
    expect(pick(1_050)).toEqual(["9,0:0"]);
    expect(pipeline.hasCoolingRebuilds).toBe(true);
    pipeline.onVoxelChange(1, 0, 0);
    expect(pick(1_010 + REBUILD_COOLDOWN_MS - 1)).toEqual(["9,0:0"]);

    // The cooldown over, one rebuild carries every change made meanwhile.
    expect(pick(1_010 + REBUILD_COOLDOWN_MS)).toEqual([key, "9,0:0"]);
    expect(pipeline.hasCoolingRebuilds).toBe(false);
  });

  it("never holds a player's own edit for the cooldown, nor counts it toward one", () => {
    const pipeline = new MeshPipeline();
    const key = MeshPipeline.makeKey(1, 0, 0);
    pipeline.onVoxelChange(1, 0, 0);
    pipeline.onJobComplete(key, pipeline.startJob(key, 1_000));
    pipeline.onVoxelChange(1, 0, 0);
    pipeline.onJobComplete(key, pipeline.startJob(key, 1_010));

    pipeline.onVoxelChange(1, 0, 0, true, 1_020);
    expect(pipeline.nearestDirtyKeys([0, 0], 10, undefined, 1_020)).toEqual([
      key,
    ]);
    pipeline.onJobComplete(key, pipeline.startJob(key, 1_020));

    // The light that edit let in lands a moment later, off the urgent lane:
    // it waits out the rebuild at 1010, not the urgent job at 1020.
    pipeline.onVoxelChange(1, 0, 0);
    expect(
      pipeline.nearestDirtyKeys(
        [0, 0],
        10,
        undefined,
        1_010 + REBUILD_COOLDOWN_MS,
      ),
    ).toEqual([key]);
  });

  it("reads negative and multi-digit columns off the key for that order", () => {
    const pipeline = new MeshPipeline();
    const columns: [number, number][] = [
      [-12, 3],
      [7, -140],
      [-1, -1],
      [0, 0],
      [33, 21],
      [-250, 18],
    ];
    for (const [cx, cz] of columns) pipeline.onVoxelChange(cx, cz, 3);

    const center: [number, number] = [-3, 2];
    const byParsedDistance = columns
      .map(([cx, cz]) => MeshPipeline.makeKey(cx, cz, 3))
      .sort((a, b) => {
        const pa = MeshPipeline.parseKey(a);
        const pb = MeshPipeline.parseKey(b);
        return (
          (pa.cx - center[0]) ** 2 +
          (pa.cz - center[1]) ** 2 -
          ((pb.cx - center[0]) ** 2 + (pb.cz - center[1]) ** 2)
        );
      });
    expect(pipeline.getDirtyKeys(center)).toEqual(byParsedDistance);
  });

  it("keeps the urgent lane in insertion order ahead of sorted regular keys", () => {
    const pipeline = new MeshPipeline();
    pipeline.onVoxelChange(50, 50, 0, true);
    pipeline.onVoxelChange(1, 1, 0);

    expect(pipeline.getDirtyKeys([0, 0])).toEqual(["50,50:0", "1,1:0"]);
  });
});

describe("MeshPipeline.urgentWaitMs", () => {
  it("is how long the urgent key that has waited longest has waited", () => {
    const pipeline = new MeshPipeline();
    expect(pipeline.urgentWaitMs(1000)).toBe(0);

    pipeline.onVoxelChange(0, 0, 0, true, 1000);
    pipeline.onVoxelChange(1, 0, 0, true, 1010);
    expect(pipeline.urgentWaitMs(1016)).toBe(16);

    // The same key going urgent again (its light landing, a second edit)
    // does not restart its wait.
    pipeline.onVoxelChange(0, 0, 0, true, 1012);
    pipeline.onVoxelChange(0, 0, 0, false, 1014);
    expect(pipeline.urgentWaitMs(1016)).toBe(16);
  });

  it("stops counting a key once its job has started", () => {
    const pipeline = new MeshPipeline();
    pipeline.onVoxelChange(0, 0, 0, true, 1000);
    pipeline.onVoxelChange(1, 0, 0, true, 1010);

    const key = MeshPipeline.makeKey(0, 0, 0);
    const generation = pipeline.startJob(key, 1020);
    expect(pipeline.urgentWaitMs(1030)).toBe(20);

    // An edit while that job runs is urgent again but cannot start yet, so
    // it holds nothing back; it counts from when it can.
    pipeline.onVoxelChange(0, 0, 0, true, 1025);
    expect(pipeline.urgentWaitMs(1030)).toBe(20);
    pipeline.onJobComplete(key, generation);
    expect(pipeline.urgentWaitMs(1030)).toBe(20);

    pipeline.startJob(MeshPipeline.makeKey(1, 0, 0), 1030);
    expect(pipeline.urgentWaitMs(1040)).toBe(15);
  });
});

describe("ChunkPipeline.loadedGeneration", () => {
  it("bumps only when a chunk enters or leaves the loaded stage", () => {
    const pipeline = new ChunkPipeline();
    const start = pipeline.loadedGeneration;

    pipeline.markRequested([0, 0]);
    pipeline.markProcessing([0, 0], "load", protocolFor([0, 0]), null);
    expect(pipeline.loadedGeneration).toBe(start);

    pipeline.markLoaded([0, 0], makeChunk([0, 0]));
    expect(pipeline.loadedGeneration).toBe(start + 1);

    pipeline.markRequested([1, 0]);
    expect(pipeline.loadedGeneration).toBe(start + 1);

    pipeline.remove(ChunkUtils.getChunkName([0, 0]));
    expect(pipeline.loadedGeneration).toBe(start + 2);

    pipeline.remove(ChunkUtils.getChunkName([1, 0]));
    expect(pipeline.loadedGeneration).toBe(start + 2);
  });
});
