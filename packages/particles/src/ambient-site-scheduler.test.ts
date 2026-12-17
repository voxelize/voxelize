import { Vector3 } from "three/webgpu";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AmbientBlockEmitter,
  beatScheduleForProbeRate,
  setAmbientParticleDensity,
} from "./ambient-block-emitter";
import {
  type AmbientBeatContext,
  AmbientSiteScheduler,
  type AmbientSiteSchedulerOptions,
  planSiteBeats,
  setAmbientSweepMode,
} from "./ambient-site-scheduler";
import type { ParticleBlock, ParticleWorld } from "./types";

const EMITTER_ID = 7;
const COVER_ID = 3;

const block = (id: number, name: string): ParticleBlock => ({
  id,
  name,
  isEmpty: false,
  isPassable: false,
  isFluid: false,
  faces: [],
});

type FakeWorld = ParticleWorld & {
  voxels: Map<string, number>;
  set(x: number, y: number, z: number, id: number): void;
  clockValue: number;
};

/** A world of loose voxels, a shared clock the test sets, and block updates. */
function fakeWorld(): FakeWorld {
  const voxels = new Map<string, number>();
  const listeners = new Set<
    (args: { voxel: [number, number, number] }) => void
  >();
  const world: FakeWorld = {
    voxels,
    clockValue: 0,
    get sharedClock() {
      return world.clockValue;
    },
    set(x, y, z, id) {
      if (id === 0) voxels.delete(`${x},${y},${z}`);
      else voxels.set(`${x},${y},${z}`, id);
      for (const listener of listeners) listener({ voxel: [x, y, z] });
    },
    addBlockUpdateListener(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    isInitialized: true,
    add: () => undefined,
    remove: () => undefined,
    getVoxelAt: (x, y, z) => voxels.get(`${x},${y},${z}`) ?? 0,
    getBlockAt: () => null,
    getBlockFaceMaterial: () => undefined,
    getLightValuesAt: () => null,
    measureWaterColumnAt: () => null,
    registry: {
      blocksById: new Map([
        [EMITTER_ID, block(EMITTER_ID, "Emitter")],
        [COVER_ID, block(COVER_ID, "Cover")],
      ]),
    },
    chunkRenderer: {
      uniforms: {
        sunlightIntensity: { value: 1 },
        minLightLevel: { value: 0 },
        baseAmbient: { value: 0 },
      },
    },
    options: { maxLightLevel: 15 },
    physics: {} as ParticleWorld["physics"],
  };
  return world;
}

/** The same scattered handful of emitting blocks, built into a world. */
function populate(world: FakeWorld): [number, number, number][] {
  const sites: [number, number, number][] = [];
  for (let i = 0; i < 14; i += 1) {
    const site: [number, number, number] = [
      ((i * 37) % 17) - 8,
      60 + ((i * 11) % 5),
      ((i * 53) % 15) - 7,
    ];
    world.set(site[0], site[1], site[2], EMITTER_ID);
    sites.push(site);
  }
  return sites;
}

type Emission = { key: string; clock: number; draws: number[] };

function makeScheduler(
  world: FakeWorld,
  log: Emission[],
  overrides: Partial<AmbientSiteSchedulerOptions<string>> = {},
): AmbientSiteScheduler<string> {
  const scheduler = new AmbientSiteScheduler<string>(world, {
    label: "test sites",
    resolveSource: (b) => (b.id === EMITTER_ID ? "emitter" : null),
    emit: (context: AmbientBeatContext<string>) => {
      log.push({
        key: `${context.vx},${context.vy},${context.vz}#${context.beat}`,
        clock: world.clockValue - context.ageSeconds,
        draws: [context.random(), context.random(), context.random()],
      });
    },
    beatSeconds: 0.5,
    emitChance: 0.4,
    radiusXZ: 12,
    radiusY: 8,
    maxEmittingSites: 64,
    maxSites: 256,
    sweepSeconds: 1,
    maxSweepPerFrame: 100000,
    maxCatchUpBeats: 3,
    ...overrides,
  });
  scheduler.prepare();
  return scheduler;
}

/** Runs one client from `start` to `end` on the shared clock with its own frame steps. */
function run(
  scheduler: AmbientSiteScheduler<string>,
  world: FakeWorld,
  center: Vector3,
  start: number,
  end: number,
  step: (frame: number) => number,
): void {
  let t = start;
  let frame = 0;
  while (t < end) {
    const dt = step(frame);
    frame += 1;
    t = Math.min(end, t + dt);
    world.clockValue = t;
    scheduler.update(center, dt);
  }
}

const settled = (log: Emission[], after: number) =>
  log
    .filter((e) => e.clock >= after)
    .sort((a, b) => a.key.localeCompare(b.key));

afterEach(() => setAmbientParticleDensity(1));

describe("ambient chunk sweeps", () => {
  function chunkWorld() {
    const base = fakeWorld();
    const size = 16;
    const counts = { lookups: 0, worldReads: 0, chunkReads: 0 };
    const world = Object.assign(base, {
      options: { ...base.options, chunkSize: size },
      counts,
      unloaded: false,
      getChunkByCoords(cx: number, cz: number) {
        counts.lookups++;
        if (this.unloaded) return undefined;
        const data = base.voxels;
        return {
          getVoxel(x: number, y: number, z: number) {
            if (Math.floor(x / size) !== cx || Math.floor(z / size) !== cz) {
              throw new Error("read outside the current chunk");
            }
            counts.chunkReads++;
            return data.size ? data.get(`${x},${y},${z}`) ?? 0 : 0;
          },
        };
      },
      getVoxelAt(x: number, y: number, z: number) {
        counts.worldReads++;
        return this.unloaded ? 0 : base.voxels.get(`${x},${y},${z}`) ?? 0;
      },
    });
    return world;
  }

  it("resolves six chunk runs per row across negative coordinates, independently per world", () => {
    const center = new Vector3(0.5, 62, 0.5);
    const volume = 81 * 81 * 49;
    const options = { radiusXZ: 40, radiusY: 24, maxSweepPerFrame: volume };
    const a = chunkWorld();
    const b = chunkWorld();
    const first = makeScheduler(a, [], options);
    setAmbientSweepMode(a, "chunks");
    const other = makeScheduler(b, [], options);
    first.update(center, 1);
    other.update(center, 1);
    expect(first.stats.swept).toBe(volume);
    expect(a.counts).toEqual({
      lookups: 6 * 81 * 49,
      worldReads: 0,
      chunkReads: volume,
    });
    expect(b.counts).toEqual({ lookups: 0, worldReads: volume, chunkReads: 0 });
    setAmbientSweepMode(a, "voxels");
    first.update(center, 1);
    expect(a.counts.worldReads).toBe(volume);
    expect(a.counts.chunkReads).toBe(volume);
  });

  it("spreads one paused sweep without holding edits or reading the old neighbourhood", () => {
    const world = chunkWorld();
    const center = new Vector3(0, 62, 0);
    let wall = 0;
    const scheduler = makeScheduler(world, [], {
      radiusXZ: 2,
      radiusY: 0,
      maxSweepPerFrame: 5,
      now: () => wall,
    });
    setAmbientSweepMode(world, "packed", { paceResume: true });
    scheduler.update(center, 0);
    // A whole box of 25. Initial row at x=0, remainder after moving.
    world.voxels.set("32,62,2", EMITTER_ID);
    world.voxels.set("0,62,2", EMITTER_ID);
    wall += 2;
    scheduler.update(center, 0.1);
    expect(scheduler.stats.swept).toBe(5);
    world.set(0, 62, 0, EMITTER_ID);
    expect(scheduler.siteAt(0, 62, 0)).toBeDefined();
    world.set(0, 62, 0, 0);
    expect(scheduler.siteAt(0, 62, 0)).toBeUndefined();
    center.x = 32;
    for (let i = 2; i <= 5; i++) {
      wall += 0.005;
      scheduler.update(center, 0.005);
      expect(scheduler.stats.swept).toBe(i * 5);
    }
    expect(scheduler.siteAt(0, 62, 2)).toBeUndefined();
    expect(scheduler.siteAt(32, 62, 2)).toBeDefined();
    wall += 0.005;
    scheduler.update(center, 0.005);
    expect(scheduler.stats.swept).toBe(25);
  });

  it("keeps full sweeps on sustained slow hosts and forgets remaining work on reset", () => {
    const world = chunkWorld();
    let wall = 0;
    const scheduler = makeScheduler(world, [], {
      radiusXZ: 2,
      radiusY: 0,
      maxSweepPerFrame: 5,
      now: () => wall,
    });
    const step = (duration: number) => {
      const before = scheduler.stats.swept;
      wall += duration;
      scheduler.update(new Vector3(0, 62, 0), Math.min(0.1, duration));
      return scheduler.stats.swept - before;
    };
    setAmbientSweepMode(world, "chunks", { paceResume: true });
    expect(step(0)).toBe(0);
    expect(step(2)).toBe(5);
    expect(step(2)).toBe(25);
    expect(step(0)).toBe(0);
    expect(step(2)).toBe(5);
    setAmbientSweepMode(world, "chunks");
    expect(step(0)).toBe(0);
    expect(step(2)).toBe(25);
  });

  it("keeps the exact sweep order and beat sequence with partial rows and moving centres", () => {
    const a = chunkWorld();
    const b = chunkWorld();
    populate(a);
    populate(b);
    const logA: Emission[] = [];
    const logB: Emission[] = [];
    const options = {
      maxSweepPerFrame: 97,
      maxSites: 5,
      prefillSeconds: 1,
      emitChance: 1,
      now: () => 0,
    };
    setAmbientSweepMode(a, "chunks");
    const first = makeScheduler(a, logA, options);
    const other = makeScheduler(b, logB, options);
    const center = new Vector3(0.5, 62, 0.5);
    for (let i = 0; i < 340; i++) {
      if (i === 135) center.x = -4.5;
      a.clockValue = b.clockValue = i / 60;
      first.update(center, 1 / 60);
      other.update(center, 1 / 60);
      expect(first.stats).toEqual(other.stats);
    }
    expect(logA.length).toBeGreaterThan(0);
    expect(logA).toEqual(logB);
    expect(first.sites).toEqual(other.sites);
  });

  it("walks offset packed arrays at the same beat through edits, unloads and partial rows", () => {
    const a = chunkWorld();
    const b = chunkWorld();
    const sites = populate(a);
    populate(b);
    const columns = new Map<string, Uint32Array>();
    const packed = Object.assign(a, {
      getChunkByCoords(cx: number, cz: number) {
        if (a.unloaded) return undefined;
        const key = `${cx},${cz}`;
        // Padded, non-contiguous x runs. Only five y levels are
        // backed by voxels. Both ends of the sweep extend past them.
        let voxels = columns.get(key);
        if (!voxels) {
          voxels = new Uint32Array(7 + 16 * 85);
          for (const [x, y, z] of sites) {
            if (Math.floor(x / 16) !== cx || Math.floor(z / 16) !== cz)
              continue;
            const id = a.voxels.get(`${x},${y},${z}`) ?? 0;
            voxels[7 + (x & 15) * 85 + (y - 60) * 17 + (z & 15)] =
              0xfa100000 | id;
          }
          columns.set(key, voxels);
        }
        return {
          min: [cx * 16, 60, cz * 16],
          voxels: {
            data: voxels,
            offset: 7,
            stride: [85, 17, 1],
            shape: [16, 5, 16],
          },
          getVoxel(): number {
            throw new Error("expected packed read");
          },
        };
      },
    });
    const logA: Emission[] = [],
      logB: Emission[] = [];
    const options = {
      maxSweepPerFrame: 137,
      prefillSeconds: 1,
      emitChance: 1,
      now: () => 0,
    };
    setAmbientSweepMode(packed, "packed");
    const first = makeScheduler(packed, logA, options);
    const other = makeScheduler(b, logB, options);
    const center = new Vector3(0.5, 62, 0.5);
    for (let i = 0; i < 360; i++) {
      if (i === 95) {
        a.set(...sites[0], 0);
        b.set(...sites[0], 0);
        columns.clear();
      }
      if (i === 135) center.x = -4.5;
      a.unloaded = b.unloaded = i >= 165 && i < 261;
      a.clockValue = b.clockValue = i / 60;
      first.update(center, 1 / 60);
      other.update(center, 1 / 60);
      expect(first.stats).toEqual(other.stats);
    }
    expect(logA.length).toBeGreaterThan(0);
    expect(logA).toEqual(logB);
    expect(first.sites).toEqual(other.sites);
  });

  function shallowWorld(data = new Uint32Array(16 * 2 * 16)) {
    const world = chunkWorld();
    data[0] = EMITTER_ID;
    world.set(0, 60, 0, EMITTER_ID);
    const chunk = {
      min: [0, 60, 0],
      voxels: { data, offset: 0, stride: [32, 16, 1], shape: [16, 2, 16] },
      getVoxel(x: number, y: number, z: number) {
        return world.getVoxelAt(x, y | 0, z);
      },
    };
    world.getChunkByCoords = () => (world.unloaded ? undefined : chunk);
    return world;
  }

  it("skips untracked voxel rows without hiding a site that shares a row bit", () => {
    const world = fakeWorld();
    const scheduler = makeScheduler(world, [], { radiusXZ: 16, radiusY: 0 });
    const center = new Vector3(0, 60, 15);
    const reads = vi.spyOn(scheduler["byKey"], "get");
    scheduler.update(center, 1);
    expect(reads).not.toHaveBeenCalled();

    // Two rows 32 apart share a bit. Remove one via a block edit and
    // replace the other silently before the next range check.
    world.set(0, 60, -1, EMITTER_ID);
    world.set(0, 60, 31, EMITTER_ID);
    expect(scheduler.sites).toHaveLength(2);
    world.set(0, 60, -1, 0);
    world.voxels.set("0,60,31", COVER_ID);
    scheduler.update(center, 1);
    expect(scheduler.sites).toHaveLength(0);
  });

  it("filters single-id packed rows without probing the map and still retires replaced sites", () => {
    const data = new Uint32Array(16 * 2 * 16).fill(0x71200000 | COVER_ID);
    const world = shallowWorld(data);
    setAmbientSweepMode(world, "packed");
    const scheduler = makeScheduler(world, [], { radiusXZ: 1, radiusY: 0 });
    const probes = vi.spyOn(scheduler["sources"], "has");
    const center = new Vector3(1.5, 60, 1.5);
    scheduler.update(center, 1);
    expect(scheduler.siteAt(0, 60, 0)).toBeDefined();
    // Replace the row without a block event. The next source has state
    // bits set and falls on a previously untracked row.
    data[0] = COVER_ID;
    data[32 + 2] = 0xf0010000 | EMITTER_ID;
    scheduler.update(center, 1);
    expect(scheduler.siteAt(0, 60, 0)).toBeUndefined();
    expect(scheduler.siteAt(1, 60, 2)).toBeDefined();
    expect(scheduler.sites).toHaveLength(1);
    expect(probes).not.toHaveBeenCalled();
  });

  it("keeps all matching ids when several sources share a packed row", () => {
    const data = new Uint32Array(16 * 2 * 16);
    const world = shallowWorld(data);
    data[32] = 0x18000000 | COVER_ID;
    setAmbientSweepMode(world, "packed");
    const scheduler = makeScheduler(world, [], {
      radiusXZ: 1,
      radiusY: 0,
      resolveSource: (b) => b.name,
    });
    scheduler.update(new Vector3(1.5, 60, 1.5), 1);
    expect(scheduler.siteAt(0, 60, 0)?.source).toBe("Emitter");
    expect(scheduler.siteAt(1, 60, 0)?.source).toBe("Cover");
    expect(scheduler.sites).toHaveLength(2);
  });

  it.each([true, false])(
    "retires only tracked rows outside packed storage (unloaded: %s)",
    (unloaded) => {
      const world = shallowWorld();
      setAmbientSweepMode(world, "packed");
      const scheduler = makeScheduler(world, [], { radiusXZ: 1, radiusY: 1 });
      // A former site disappeared on a silent chunk replacement or unload.
      world.set(2, 66, 1, EMITTER_ID);
      expect(scheduler.sites).toHaveLength(1);
      world.voxels.delete("2,66,1");
      world.unloaded = unloaded;
      const reads = vi.spyOn(scheduler["byKey"], "get");
      scheduler.update(new Vector3(1.5, 65, 1.5), 1);
      expect(scheduler.stats.swept).toBe(27);
      expect(reads).toHaveBeenCalledTimes(3);
      expect(scheduler.sites).toHaveLength(0);
    },
  );

  it("matches chunk coordinate conversion at fractional heights", () => {
    const sites = (mode: "chunks" | "packed") => {
      const world = shallowWorld();
      setAmbientSweepMode(world, mode);
      const scheduler = makeScheduler(world, [], { radiusXZ: 0, radiusY: 0.5 });
      scheduler.update(new Vector3(0.5, 61, 0.5), 1);
      return scheduler.sites;
    };
    const expected = sites("chunks");
    expect(expected).toHaveLength(1);
    expect(sites("packed")).toEqual(expected);
  });

  it("sees adjacent edits immediately and drops unloaded or silently replaced sites", () => {
    const world = chunkWorld();
    const center = new Vector3(-0.5, 62, -0.5);
    setAmbientSweepMode(world, "chunks");
    const scheduler = makeScheduler(world, [], {
      isSite: ({ vx, vy, vz }) => world.getVoxelAt(vx + 1, vy, vz) === 0,
    });
    world.set(-1, 62, -1, EMITTER_ID);
    const tracked = () => scheduler.siteAt(-1, 62, -1);
    expect(tracked()).toBeDefined();
    world.set(0, 62, -1, COVER_ID);
    expect(tracked()).toBeUndefined();
    world.set(0, 62, -1, 0);
    expect(tracked()).toBeDefined();
    world.unloaded = true;
    scheduler.update(center, 1);
    expect(tracked()).toBeUndefined();
    world.unloaded = false;
    scheduler.update(center, 1);
    expect(tracked()).toBeDefined();
    world.voxels = new Map();
    scheduler.update(center, 1);
    expect(tracked()).toBeUndefined();
  });
});

describe("ambient site beats", () => {
  it("emits the same things at the same beats on two clients that joined apart", () => {
    const worldA = fakeWorld();
    const worldB = fakeWorld();
    populate(worldA);
    populate(worldB);
    const logA: Emission[] = [];
    const logB: Emission[] = [];
    const a = makeScheduler(worldA, logA);
    const b = makeScheduler(worldB, logB);
    // A arrives early on a steady 60fps; B arrives 7.3s later on a ragged
    // frame rate, standing three blocks away.
    run(a, worldA, new Vector3(0.5, 62, 0.5), 1000, 1040, () => 1 / 60);
    run(
      b,
      worldB,
      new Vector3(3.5, 62, -1.5),
      1007.3,
      1040,
      (frame) => [1 / 23, 1 / 71, 1 / 40, 0.09][frame % 4],
    );
    // Once B has swept its box (1s) and had a beat to start on.
    const fromA = settled(logA, 1010);
    const fromB = settled(logB, 1010);
    expect(fromA.length).toBeGreaterThan(100);
    expect(fromB.map((e) => e.key)).toEqual(fromA.map((e) => e.key));
    expect(fromB.map((e) => e.draws)).toEqual(fromA.map((e) => e.draws));
  });

  it("never replays a stall past its catch-up bound", () => {
    const site = { seed: 12345, phase: 0.2, lastBeat: Number.NaN };
    const out: number[] = [];
    planSiteBeats(site, 100, 0.5, 1, 3, out);
    expect(out).toEqual([]);
    expect(site.lastBeat).toBe(200);
    planSiteBeats(site, 110, 0.5, 1, 3, out);
    expect(out).toEqual([218, 219, 220]);
    out.length = 0;
    // A clock set back waits for its beat rather than replaying.
    planSiteBeats(site, 90, 0.5, 1, 3, out);
    expect(out).toEqual([]);
  });

  it("starts a placed block on its next beat and stops a broken one at once", () => {
    const world = fakeWorld();
    const log: Emission[] = [];
    const scheduler = makeScheduler(world, log, { emitChance: 1 });
    const center = new Vector3(0.5, 62, 0.5);
    run(scheduler, world, center, 50, 52, () => 1 / 60);
    expect(log).toEqual([]);

    world.set(2, 62, 2, EMITTER_ID);
    expect(scheduler.siteAt(2, 62, 2)).toBeDefined();
    run(scheduler, world, center, 52, 54, () => 1 / 60);
    expect(log.length).toBeGreaterThanOrEqual(3);

    world.set(2, 62, 2, 0);
    expect(scheduler.siteAt(2, 62, 2)).toBeUndefined();
    const before = log.length;
    run(scheduler, world, center, 54, 56, () => 1 / 60);
    expect(log.length).toBe(before);
  });

  it("rechecks a site when the block beside it changes", () => {
    const world = fakeWorld();
    const log: Emission[] = [];
    // A site only while the block under it is open.
    const scheduler = makeScheduler(world, log, {
      isSite: ({ vx, vy, vz }) => world.getVoxelAt(vx, vy - 1, vz) === 0,
    });
    world.set(1, 63, 1, EMITTER_ID);
    expect(scheduler.siteAt(1, 63, 1)).toBeDefined();
    world.set(1, 62, 1, COVER_ID);
    expect(scheduler.siteAt(1, 63, 1)).toBeUndefined();
    world.set(1, 62, 1, 0);
    expect(scheduler.siteAt(1, 63, 1)).toBeDefined();
  });

  it("caps emitters by a rank both clients share", () => {
    const worldA = fakeWorld();
    const worldB = fakeWorld();
    populate(worldA);
    populate(worldB);
    const logA: Emission[] = [];
    const logB: Emission[] = [];
    const a = makeScheduler(worldA, logA, {
      maxEmittingSites: 4,
      emitChance: 1,
    });
    const b = makeScheduler(worldB, logB, {
      maxEmittingSites: 4,
      emitChance: 1,
    });
    run(a, worldA, new Vector3(0.5, 62, 0.5), 10, 20, () => 1 / 60);
    run(b, worldB, new Vector3(-2.5, 61, 1.5), 12, 20, () => 1 / 30);
    const sitesOf = (log: Emission[]) =>
      [...new Set(settled(log, 14).map((e) => e.key.split("#")[0]))].sort();
    expect(sitesOf(logA)).toHaveLength(4);
    expect(sitesOf(logB)).toEqual(sitesOf(logA));
  });

  it("thins with the ambient density, and stops at zero", () => {
    const world = fakeWorld();
    populate(world);
    const log: Emission[] = [];
    const scheduler = makeScheduler(world, log);
    setAmbientParticleDensity(0);
    run(scheduler, world, new Vector3(0.5, 62, 0.5), 0, 10, () => 1 / 60);
    expect(log).toEqual([]);
  });

  it("finds every site within the sweep time of real time, however slowly frames come", () => {
    // A host that clamps its step to 0.1 s and draws a frame every 5 s (a
    // busy or software-rendered client): paced by the step alone, a 100-voxel
    // ceiling covered this box in minutes of real time.
    const world = fakeWorld();
    const sites = populate(world);
    let wall = 0;
    const scheduler = makeScheduler(world, [], {
      maxSweepPerFrame: 100,
      now: () => wall,
    });
    const center = new Vector3(0.5, 62, 0.5);
    for (let frame = 0; frame < 3; frame += 1) {
      wall += 5;
      world.clockValue += 5;
      scheduler.update(center, 0.1);
    }
    for (const [x, y, z] of sites)
      expect(scheduler.siteAt(x, y, z)).toBeDefined();
  });

  it("emits a slow frame's share of the beats due, the density its step shows", () => {
    // A host stepping 0.1 s a frame while 5 s pass: its particles live a
    // tenth of a second's worth a frame, so each site emits about
    // 0.1 / beatSeconds beats a frame, not the catch-up ceiling every time.
    const world = fakeWorld();
    const sites = populate(world);
    const log: Emission[] = [];
    let wall = 0;
    const scheduler = makeScheduler(world, log, {
      emitChance: 1,
      beatSeconds: 0.5,
      maxCatchUpBeats: 3,
      now: () => wall,
    });
    const center = new Vector3(0.5, 62, 0.5);
    const frames = 60;
    for (let frame = 0; frame < frames; frame += 1) {
      wall += 5;
      world.clockValue += 5;
      scheduler.update(center, 0.1);
    }
    const perSiteFrame = log.length / (sites.length * frames);
    expect(perSiteFrame).toBeGreaterThan(0.1);
    expect(perSiteFrame).toBeLessThan(0.35);
  });

  it("plays a site's last seconds of beats when it comes into reach, each as old as it is, the ones a client there all along played", () => {
    const worldA = fakeWorld();
    const worldB = fakeWorld();
    populate(worldA);
    populate(worldB);
    const logA: Emission[] = [];
    const a = makeScheduler(worldA, logA);
    type Played = Emission & { isPrefill: boolean; age: number };
    const logB: Played[] = [];
    const b = makeScheduler(worldB, [], {
      prefillSeconds: 2,
      emit: (context) => {
        logB.push({
          key: `${context.vx},${context.vy},${context.vz}#${context.beat}`,
          clock: worldB.clockValue - context.ageSeconds,
          draws: [context.random(), context.random(), context.random()],
          isPrefill: context.isPrefill,
          age: context.ageSeconds,
        });
      },
    });
    const center = new Vector3(0.5, 62, 0.5);
    run(a, worldA, center, 1000, 1040, () => 1 / 60);
    // B arrives at 1030 and finds every site within its first second.
    run(b, worldB, center, 1030, 1032, () => 1 / 60);
    const prefill = logB.filter((e) => e.isPrefill);
    const sites = new Set(prefill.map((e) => e.key.split("#")[0]));
    expect(sites.size).toBeGreaterThan(5);
    // Each one is a beat A played, with the same scatter, and as old as
    // the beat: none older than the prefill.
    const played = new Map(logA.map((e) => [e.key, e.draws]));
    for (const e of prefill) {
      expect(played.get(e.key)).toEqual(e.draws);
      expect(e.age).toBeGreaterThanOrEqual(0);
      expect(e.age).toBeLessThanOrEqual(2 + 0.5);
    }
    // After that, B plays each beat once, as A did.
    const later = logB.filter((e) => !e.isPrefill);
    expect(later.length).toBeGreaterThan(0);
    for (const e of later) expect(played.get(e.key)).toEqual(e.draws);
    const keys = logB.map((e) => e.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("starts a found site on its next beat without a prefill", () => {
    const world = fakeWorld();
    populate(world);
    const log: (Emission & { isPrefill: boolean })[] = [];
    const scheduler = makeScheduler(world, [], {
      emit: (context) =>
        log.push({
          key: `${context.vx},${context.vy},${context.vz}#${context.beat}`,
          clock: world.clockValue - context.ageSeconds,
          draws: [],
          isPrefill: context.isPrefill,
        }),
    });
    run(scheduler, world, new Vector3(0.5, 62, 0.5), 1030, 1032, () => 1 / 60);
    expect(log.length).toBeGreaterThan(0);
    expect(log.every((e) => !e.isPrefill)).toBe(true);
    expect(log.every((e) => e.clock > 1030 - 1e-9)).toBe(true);
  });

  it("keeps a smooth frame's sweep under its ceiling", () => {
    const world = fakeWorld();
    populate(world);
    let wall = 0;
    const scheduler = makeScheduler(world, [], {
      maxSweepPerFrame: 100,
      now: () => wall,
    });
    const center = new Vector3(0.5, 62, 0.5);
    for (let frame = 0; frame < 30; frame += 1) {
      wall += 1 / 60;
      world.clockValue += 1 / 60;
      const before = scheduler.stats.swept;
      scheduler.update(center, 1 / 60);
      expect(scheduler.stats.swept - before).toBeLessThanOrEqual(100);
    }
  });

  it("finds every site in its box within the sweep time, without random probes", () => {
    const world = fakeWorld();
    const sites = populate(world);
    const scheduler = makeScheduler(world, [], { maxSweepPerFrame: 1000 });
    run(scheduler, world, new Vector3(0.5, 62, 0.5), 0, 1.05, () => 1 / 60);
    for (const [x, y, z] of sites)
      expect(scheduler.siteAt(x, y, z)).toBeDefined();
  });
});

describe("ambient block emitter", () => {
  it("keeps the rate its probe budget was tuned to", () => {
    // 2000 probes/s over a 28x20x28 box at 0.2: one leaf every ~39s.
    const leaves = beatScheduleForProbeRate({
      probesPerSecond: 2000,
      probeRadiusXZ: 14,
      probeRadiusY: 10,
      emitChance: 0.2,
    });
    expect(leaves.emitChance / leaves.beatSeconds).toBeCloseTo(
      (2000 / 15680) * 0.2,
      6,
    );
    // A fast emitter gets short beats rather than a certain chance.
    const torch = beatScheduleForProbeRate({
      probesPerSecond: 5760,
      probeRadiusXZ: 10,
      probeRadiusY: 6,
      emitChance: 1,
    });
    expect(torch.emitChance).toBeLessThanOrEqual(0.5);
    expect(torch.emitChance / torch.beatSeconds).toBeCloseTo(5760 / 4800, 6);
  });

  it("emits on shared beats through the probe-shaped options", () => {
    const worldA = fakeWorld();
    const worldB = fakeWorld();
    populate(worldA);
    populate(worldB);
    const keys = (world: FakeWorld, log: string[]) =>
      new AmbientBlockEmitter<string>(world, {
        label: "legacy",
        resolveSource: (b) => (b.id === EMITTER_ID ? "emitter" : null),
        probesPerSecond: 6000,
        probeRadiusXZ: 12,
        probeRadiusY: 8,
        maxProbesPerFrame: 100,
        emitChance: 0.5,
        emit: ({ vx, vy, vz, beat, random }) =>
          log.push(`${vx},${vy},${vz}#${beat}:${random().toFixed(6)}`),
      });
    const logA: string[] = [];
    const logB: string[] = [];
    const a = keys(worldA, logA);
    const b = keys(worldB, logB);
    a.prepare();
    b.prepare();
    const center = new Vector3(0.5, 62, 0.5);
    for (let t = 0; t < 30; t += 1 / 60) {
      worldA.clockValue = 500 + t;
      a.update(center, 1 / 60);
    }
    for (let t = 0; t < 30; t += 1 / 45) {
      worldB.clockValue = 500 + t;
      b.update(center, 1 / 45);
    }
    const late = (log: string[]) =>
      log.slice(Math.floor(log.length / 2)).sort();
    expect(logA.length).toBeGreaterThan(20);
    const shared = new Set(logA);
    expect(late(logB).every((entry) => shared.has(entry))).toBe(true);
  });
});
