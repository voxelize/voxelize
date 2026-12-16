import { DataTexture, Vector3 } from "three/webgpu";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ChunkUtils } from "../../utils/chunk-utils";

import { ChunkRenderer } from "./chunk-renderer";
import {
  FAR_TERRAIN_METHOD,
  FarBuiltTile,
  farFaceTakesTint,
  FarTerrain,
  FarTerrainOptions,
  FarTerrainSharedUniforms,
} from "./far-terrain";
import {
  buildFarLandMesh,
  buildFarSkyMesh,
  FAR_QUAD_VERTICES,
  FarMeshInput,
} from "./far-terrain-mesh";
import { FAR_SHADOW_NONE } from "./far-terrain-shadow";
import { FarFaceLook, FarTerrainDescriptor } from "./far-terrain-tiles";
import { FAR_NO_SEA, type FarTerrainUniforms } from "./shading/far-terrain";

vi.mock("./workers/far-terrain-worker.ts?worker&inline", () => ({
  default: class {},
}));

/** The world's own uniform nodes, as the world hands them to the far layer. */
const shared = (): FarTerrainSharedUniforms => {
  const renderer = new ChunkRenderer();
  return {
    ...renderer.uniforms,
    ...renderer.shaderLightingUniforms,
  } as FarTerrainSharedUniforms;
};

// One level of 3-sample tiles: every tile 4 blocks wide at step 2.
const descriptor: FarTerrainDescriptor = {
  baseStep: 2,
  tileSamples: 3,
  levels: 1,
  waterSurface: 86.875,
  materials: [{ top: 1, side: 2 }],
};

const world = {
  renderRadius: 2,
  chunkSize: 16,
  loadedGeneration: 0,
  forEachMeshedChunk: () => {},
  isChunkPending: () => false,
};

const tileReply = (tx = 0, tz = 0, size = 3) => {
  const heights = new Uint8Array(size * size * 2);
  for (let i = 0; i < size * size; i++) heights[i * 2] = 100;
  const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
  return JSON.stringify({
    level: 0,
    tx,
    tz,
    step: 2,
    size,
    heights: b64(heights),
    colors: b64(new Uint8Array(size * size)),
  });
};

const syncBuild = (input: FarMeshInput): Promise<FarBuiltTile | null> =>
  Promise.resolve({
    land: buildFarLandMesh(input),
    sky: buildFarSkyMesh(input),
    buildMs: 0,
  });

const landMeshes = (far: FarTerrain) =>
  far.tileSlots().filter((slot) => slot.name.startsWith("far-terrain-0:"));

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const uniformsOf = (far: FarTerrain) =>
  (far as unknown as { uniforms: FarTerrainUniforms }).uniforms;

const must = <T>(value: T | null | undefined): T => {
  if (value === null || value === undefined)
    throw new Error("expected a value");
  return value;
};

/** Update until `done` holds or the budget of frames runs out. */
const settle = async (far: FarTerrain, done: () => boolean, frames = 12) => {
  for (let i = 0; i < frames && !done(); i++) {
    far.update(new Vector3(2, 120, 2), world);
    await flush();
  }
};

const grass: FarFaceLook = {
  color: [0.05, 0.12, 0.04],
  isTinted: true,
  pixels: new Array(16 * 16 * 4).fill(200),
  size: 16,
};

describe("a far face's tint", () => {
  it("is taken by every face the chunks tint by region", () => {
    // A staged face names the stages that take it; a plain one takes it
    // whole. Both are tinted up close, so both are from far away.
    expect(farFaceTakesTint({ stageTintMask: 0b10 })).toBe(true);
    expect(farFaceTakesTint({ regionalTint: true })).toBe(true);
    expect(farFaceTakesTint({ stageTintMask: 0, regionalTint: true })).toBe(
      true,
    );
  });

  it("is left alone on a face that opts into neither", () => {
    expect(farFaceTakesTint({})).toBe(false);
    expect(farFaceTakesTint({ stageTintMask: 0, regionalTint: false })).toBe(
      false,
    );
  });
});

describe("FarTerrain materials", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps a compiled hard edge in step with the chunks when the band changes", () => {
    for (const hardSeam of [undefined, false, true]) {
      const inputs = { ...shared(), hardSeam };
      const far = new FarTerrain(inputs, {
        distance: 256,
        buildMesh: syncBuild,
      });
      far.configure(descriptor);
      const camera = new Vector3(2, 120, 2);
      far.update(camera, world);
      expect(inputs.farSeam.value).toBe(0);
      far.options.seamBand = 2;
      far.update(camera, world);
      expect(inputs.farSeam.value).toBe(hardSeam ? 0 : 4);
      far.dispose();
    }
  });

  it("uploads one mipmapped array for three block faces and two dense panels", async () => {
    const far = new FarTerrain(shared(), {
      distance: 256,
      buildMesh: syncBuild,
      faceLook: () => grass,
      wallMaps: {
        texelsPerSide: 32,
        panels: 2,
        maps: { 0: new Uint8Array(8192) },
      },
    });
    far.configure(descriptor);
    await far.warmLooks();
    expect(uniformsOf(far).layers.value).toMatchObject({
      image: { width: 32, height: 32, depth: 5 },
      generateMipmaps: true,
    });
    far.dispose();
  });

  it("builds no tile until every face its materials name is readable", async () => {
    let ready = false;
    const far = new FarTerrain(shared(), {
      distance: 256,
      buildMesh: syncBuild,
      faceLook: () => (ready ? grass : null),
    });
    far.configure(descriptor);
    far.onMethodReply(FAR_TERRAIN_METHOD, tileReply());
    await settle(far, () => false, 3);
    expect(landMeshes(far)).toHaveLength(0);
    expect(far.stats.facesPending).toBeGreaterThan(0);

    ready = true;
    await settle(far, () => landMeshes(far).length > 0);
    expect(landMeshes(far)).toHaveLength(1);
    expect(far.stats.facesPending).toBe(0);
    expect(far.stats.tilesBuilt).toBe(1);
  });

  it("paints a face that never becomes readable grey and says which", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const far = new FarTerrain(shared(), {
      distance: 256,
      buildMesh: syncBuild,
      faceLook: () => null,
      faceLookTimeoutMs: 0,
    });
    far.configure(descriptor);
    far.onMethodReply(FAR_TERRAIN_METHOD, tileReply());
    await settle(far, () => landMeshes(far).length > 0);
    expect(landMeshes(far)).toHaveLength(1);
    expect(far.stats.facesMissing).toBeGreaterThan(0);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("block 1's top face never became readable"),
    );
  });

  it("warms every face ahead of time, so no later frame reads one", async () => {
    let reads = 0;
    const far = new FarTerrain(shared(), {
      distance: 256,
      buildMesh: syncBuild,
      faceLook: () => {
        reads += 1;
        return grass;
      },
    });
    far.configure(descriptor);
    await far.warmLooks();
    // Grass top, grass side, the side block's side.
    expect(reads).toBe(3);
    far.onMethodReply(FAR_TERRAIN_METHOD, tileReply());
    await settle(far, () => landMeshes(far).length > 0);
    expect(reads).toBe(3);
  });

  it("falls back to the palette when the server names no materials", async () => {
    const far = new FarTerrain(shared(), {
      distance: 256,
      buildMesh: syncBuild,
      palette: [0.2, 0.3, 0.4],
      faceLook: () => {
        throw new Error("no face is read without materials");
      },
    });
    far.configure({ ...descriptor, materials: undefined });
    far.onMethodReply(FAR_TERRAIN_METHOD, tileReply());
    await settle(far, () => landMeshes(far).length > 0);
    expect(landMeshes(far)).toHaveLength(1);
  });
});

describe("FarTerrain detail", () => {
  it("opts in to detail-only geometry through the existing floating batch", async () => {
    const bytes = Uint8Array.from([2, 0, 8, 1, 1, 0, 0, 63]);
    for (const enabled of [false, true]) {
      const inputs: FarMeshInput[] = [];
      const far = new FarTerrain(shared(), {
        distance: 256,
        floatingOnly: true,
        ...(enabled ? { detailVoxels: true } : {}),
        faceLook: () => grass,
        buildMesh: (input) => {
          inputs.push(input);
          return syncBuild(input);
        },
      });
      far.configure(descriptor);
      far.onMethodReply(FAR_TERRAIN_METHOD, {
        ...JSON.parse(tileReply(-1)),
        detailVoxels: btoa(String.fromCharCode(...bytes)),
      });
      await settle(far, () => far.stats.tilesBuilt === 1);
      expect(inputs).toHaveLength(1);
      expect(inputs[0].originX).toBe(-4);
      expect(inputs[0].detailVoxels).toEqual(enabled ? bytes : null);
      const slots = far.tileSlots();
      expect(slots).toHaveLength(enabled ? 1 : 0);
      if (enabled) expect(slots[0].name).toBe("far-terrain-sky-0:-1:0");
      far.dispose();
    }
  });

  it("passes independent canopy and slab material options to the tile builder", async () => {
    for (const options of [{}, { skyCanopy: true }, { skyClasses: true }]) {
      const inputs: FarMeshInput[] = [];
      const far = new FarTerrain(shared(), {
        distance: 256,
        faceLook: () => grass,
        buildMesh: (input) => {
          inputs.push(input);
          return syncBuild(input);
        },
        ...options,
      });
      far.configure(descriptor);
      far.onMethodReply(FAR_TERRAIN_METHOD, tileReply());
      await settle(far, () => inputs.length > 0);
      expect(inputs[0].skyCanopy).toBe(options.skyCanopy ?? false);
      expect(inputs[0].skyClasses).toBe(options.skyClasses ?? false);
    }
  });

  it("draws a tile that lands where nothing is shown", async () => {
    const far = new FarTerrain(shared(), {
      distance: 256,
      buildMesh: syncBuild,
      faceLook: () => grass,
      fadeMs: 100,
    });
    far.configure(descriptor);
    far.onMethodReply(FAR_TERRAIN_METHOD, tileReply());
    await settle(far, () => landMeshes(far).length > 0);
    const [mesh] = landMeshes(far);
    // The frame after it lands, the tile is drawn.
    far.update(new Vector3(2, 120, 2), world);
    expect(far.stats.tilesDrawn).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 150));
    far.update(new Vector3(2, 120, 2), world);
    expect(mesh.visible).toBe(true);
    expect(far.stats.levelCounts).toEqual([1]);
  });

  it("asks only for tiles it does not hold", () => {
    const far = new FarTerrain(shared(), {
      distance: 12,
      buildMesh: syncBuild,
      faceLook: () => grass,
      requestIntervalMs: 0,
      maxTilesPerRequest: 100,
    });
    far.configure(descriptor);
    far.update(new Vector3(2, 120, 2), world);
    const asked = far.takePackets();
    expect(asked).toHaveLength(1);
    const tiles = JSON.parse(
      (asked[0] as { method: { payload: string } }).method.payload,
    ).tiles as number[][];
    expect(tiles.length).toBeGreaterThan(1);
    // Asked again only after the retry window, not every frame.
    far.update(new Vector3(2, 120, 2), world);
    expect(far.takePackets()).toHaveLength(0);
  });

  it("asks no more than the server's budget grants, so none is refused", () => {
    let clock = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const far = new FarTerrain(shared(), {
      distance: 64,
      buildMesh: syncBuild,
      faceLook: () => grass,
      requestIntervalMs: 0,
      maxTilesPerRequest: 100,
      budgetHeadroom: 1,
    });
    far.configure({
      ...descriptor,
      budget: { tilesPerSecond: 10, burst: 5, maxTilesPerRequest: 16 },
    });
    const asked = () =>
      far
        .takePackets()
        .flatMap(
          (packet) =>
            JSON.parse(
              (packet as { method: { payload: string } }).method.payload,
            ).tiles as number[][],
        );
    const at = new Vector3(2, 120, 2);
    // The burst, one tile short of it, nearest first.
    far.update(at, world);
    const first = asked();
    expect(first).toHaveLength(4);
    expect(first[0]).toEqual([0, 0, 0]);
    // Spent: nothing until the bucket refills.
    far.update(at, world);
    expect(asked()).toHaveLength(0);
    // A quarter second at 10 a second: two whole tiles.
    clock += 250;
    far.update(at, world);
    expect(asked()).toHaveLength(2);
    vi.restoreAllMocks();
  });

  it("keeps a tall tile split, and resident as its children's stand-in", async () => {
    // Two levels; the root splits for its relief alone, never for distance.
    const far = new FarTerrain(shared(), {
      distance: 1,
      buildMesh: syncBuild,
      faceLook: () => grass,
      fadeMs: 1,
      evictAfterMs: 0,
      requestIntervalMs: 0,
      retryAfterMs: 60_000,
      maxTilesPerRequest: 100,
      lod: { splitFactor: 0, reliefSplit: 0.1, reliefMinLevel: 0 },
    });
    far.configure({ ...descriptor, levels: 2 });
    const asked = () =>
      far
        .takePackets()
        .flatMap(
          (packet) =>
            JSON.parse(
              (packet as { method: { payload: string } }).method.payload,
            ).tiles as number[][],
        );
    const reply = (level: number, heights: number[]) => {
      const bytes = new Uint8Array(heights.length * 2);
      heights.forEach((height, i) => (bytes[i * 2] = height));
      const b64 = (data: Uint8Array) => btoa(String.fromCharCode(...data));
      far.onMethodReply(
        FAR_TERRAIN_METHOD,
        JSON.stringify({
          level,
          tx: 0,
          tz: 0,
          step: 2 << level,
          size: 3,
          heights: b64(bytes),
          colors: b64(new Uint8Array(heights.length)),
        }),
      );
    };
    const at = new Vector3(2, 120, 2);
    far.update(at, world);
    expect(asked()).toEqual([[1, 0, 0]]);
    reply(1, [100, 104, 100, 100, 100, 100, 100, 100, 100]);
    await settle(far, () => far.stats.tilesBuilt === 1);
    far.update(at, world);
    expect(asked()).toEqual([[0, 0, 0]]);
    reply(0, new Array(9).fill(100));
    await settle(far, () => far.stats.levelCounts[0] === 1);
    // The root is drawn no more, yet stays for when its child goes missing,
    // and is never asked for twice.
    await settle(far, () => false, 6);
    expect(far.stats.tilesResident).toBe(2);
    far.update(at, world);
    expect(asked()).toEqual([]);
    expect(far.stats.levelCounts).toEqual([1, 0]);
  });
});

describe("FarTerrain with deferred idle work", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const create = (options: Partial<FarTerrainOptions> = {}) =>
    new FarTerrain(shared(), {
      deferIdleWork: true,
      distance: 1,
      buildMesh: syncBuild,
      fadeMs: 0,
      requestIntervalMs: 0,
      pendingGuardRadius: 0,
      ...options,
    });

  it("sleeps only after a full scan and preserves budgets, retry order and replans", () => {
    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const far = create({ retryAfterMs: 10, budgetHeadroom: 0 });
    far.configure({
      ...descriptor,
      levels: 2,
      budget: { tilesPerSecond: 1000, burst: 1, maxTilesPerRequest: 2 },
    });
    const ask = (ms: number, x = 2) => {
      now = 1000 + ms;
      far.update(new Vector3(x, 120, 2), world);
      return far
        .takePackets()
        .flatMap(
          (packet) =>
            JSON.parse(
              (packet as { method: { payload: string } }).method.payload,
            ).tiles as number[][],
        );
    };
    expect(ask(0)).toEqual([[1, 0, 0]]);
    expect(ask(0)).toEqual([]);
    expect(ask(1)).toEqual([[0, 0, 0]]);
    expect(ask(2)).toEqual([]);
    const probes = vi.spyOn(far["resident"], "has");
    expect(ask(9)).toEqual([]);
    expect(probes).not.toHaveBeenCalled();
    expect(ask(10)).toEqual([[1, 0, 0]]);
    expect(ask(11)).toEqual([[0, 0, 0]]);
    expect(ask(12)).toEqual([]);
    expect(ask(13, 10)).toEqual([[1, 1, 0]]);
    far.clearTiles();
    expect(ask(14, 10)).toEqual([[1, 1, 0]]);
  });

  it("wakes the build queue on worker release, failure, class changes and arrivals", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // The last queued tile fails, so no outstanding work wakes its retry.
    const build = vi
      .fn(syncBuild)
      .mockImplementationOnce(syncBuild)
      .mockResolvedValueOnce(null);
    const far = create({ maxBuildsInFlight: 1, buildMesh: build });
    far.configure({ ...descriptor, materials: undefined });
    const frame = () => far.update(new Vector3(4, 120, 2), world);
    far.onMethodReply(FAR_TERRAIN_METHOD, tileReply());
    far.onMethodReply(FAR_TERRAIN_METHOD, tileReply(1));
    frame();
    const scans = vi.spyOn(far["resident"], "values");
    frame();
    expect(scans).not.toHaveBeenCalled();
    await flush();
    frame();
    await flush();
    frame();
    await flush();
    expect(build).toHaveBeenCalledTimes(3);
    expect(far.stats.tilesBuilt).toBe(2);
    scans.mockClear();
    frame();
    expect(scans).not.toHaveBeenCalled();
    far.setPalette([1, 0, 0, 0, 1, 0]);
    frame();
    await flush();
    frame();
    await flush();
    expect(far.stats.tilesBuilt).toBe(4);
    far.onMethodReply(FAR_TERRAIN_METHOD, tileReply());
    frame();
    await flush();
    expect(far.stats.tilesBuilt).toBe(5);
  });

  it("probes once on aligned negative tiles and requires both sides of a split column", async () => {
    const far = create();
    const land = async (at: Vector3, tx: number, tz: number, size: number) => {
      far.onMethodReply(FAR_TERRAIN_METHOD, tileReply(tx, tz, size));
      far.update(at, world);
      await flush();
      far.update(at, world);
    };
    far.configure({ ...descriptor, tileSamples: 17 });
    await land(new Vector3(-8, 120, -8), -1, -1, 17);
    const probes = vi.spyOn(far["standIns"], "has");
    expect(far.drawsColumn(-2, -1)).toBe(true);
    expect(probes).toHaveBeenCalledTimes(1);
    expect(far.drawsColumn(-3, -1)).toBe(false);

    // A tile edge at x = 24 bisects the column from 16 to 32.
    const at = new Vector3(24, 120, 8);
    far.configure({ ...descriptor, tileSamples: 13 });
    await land(at, 0, 0, 13);
    expect(far.drawsColumn(1, 0)).toBe(false);
    expect(far.hidesChunk(1, 0, () => true)).toBe(false);
    await land(at, 1, 0, 13);
    expect(far.drawsColumn(1, 0)).toBe(true);
    expect(far.hidesChunk(1, 0, () => true)).toBe(true);
  });

  it("borrows column addresses for one coverage update, including a pending landing", async () => {
    const far = create();
    const at = new Vector3(-8, 120, 8);
    far.configure({ ...descriptor, tileSamples: 9 });
    far.onMethodReply(FAR_TERRAIN_METHOD, tileReply(-1, 0, 9));
    far.update(at, world);
    await flush();
    far.update(at, world);
    const column = { name: "-1|0", coords: [-1, 0] as [number, number] };
    let pending = true;
    const chunks = {
      ...world,
      loadedGeneration: 1,
      forEachMeshedChunk: (
        add: (x: number, z: number, c?: typeof column) => void,
      ) => add(column.coords[0], column.coords[1], column),
      isChunkPending: (x: number, z: number) => pending && x === -1 && z === 0,
    };
    const canHide = () =>
      far.hidesChunk(-1, 0, chunks.isChunkPending, undefined, column.name);
    expect(canHide()).toBe(true);
    far.update(at, chunks);
    expect(far.isHeld(-1, 0)).toBe(true);
    pending = false;
    chunks.loadedGeneration++;
    expect(canHide()).toBe(false);
    far.update(at, chunks);
    expect(far.isSettled("-1|0")).toBe(true);
    const first = far["coverage"].slice();
    column.coords[0] = 1;
    column.name = "1|0";
    expect(far["coverage"]).toEqual(first);
    chunks.loadedGeneration++;
    far.update(at, chunks);
    expect(far.isSettled("-1|0")).toBe(false);
    expect(far.isSettled("1|0")).toBe(true);
    expect(far["coverage"]).not.toEqual(first);
  });

  it("updates coverage between tile scans and rescans on reach changes and replies", async () => {
    vi.spyOn(performance, "now").mockReturnValue(1000);
    const far = create();
    const home = new Vector3(8, 120, 8);
    far.configure({ ...descriptor, tileSamples: 9 });
    const reply = () =>
      far.onMethodReply(FAR_TERRAIN_METHOD, tileReply(0, 0, 9));
    reply();
    far.update(home, world);
    await flush();
    far.update(home, world);
    expect(far.drawsColumn(0, 0)).toBe(true);
    const scans = vi.spyOn(far["drawnIds"], "has");
    // Lower sections arrive after the first one. Near terrain takes over
    // exactly when the last lands, without a change to the far detail plan.
    let pending = true;
    const chunks = {
      ...world,
      loadedGeneration: 1,
      forEachMeshedChunk: (add: (x: number, z: number) => void) => add(0, 0),
      isChunkPending: (x: number, z: number) => pending && x === 0 && z === 0,
    };
    expect(far.hidesChunk(0, 0, () => pending)).toBe(true);
    far.update(home, chunks);
    expect(far.isHeld(0, 0)).toBe(true);
    expect(far.isSettled("0|0")).toBe(false);
    pending = false;
    chunks.loadedGeneration++;
    expect(far.hidesChunk(0, 0, () => pending)).toBe(false);
    far.update(home, chunks);
    expect(far.isHeld(0, 0)).toBe(false);
    expect(far.isSettled("0|0")).toBe(true);
    expect(far.isSettled("0|-1")).toBe(false);
    // A border rebuild stays local even if fresh work is pending.
    expect(far.hidesChunk(0, 0, () => true)).toBe(false);
    const masks = far.stats.maskRebuilds;
    chunks.renderRadius++;
    far.update(home, chunks);
    expect(far.stats.maskRebuilds).toBe(masks + 1);
    expect(scans).not.toHaveBeenCalled();

    far.distance = 2;
    far.update(home, chunks);
    expect(scans).toHaveBeenCalledTimes(1);
    reply();
    far.update(home, chunks);
    expect(far.stats.meshes).toBe(0);
    await flush();
    far.update(home, chunks);
    expect(far.stats.meshes).toBe(1);
    expect(scans).toHaveBeenCalledTimes(3);
    far.dispose();
  });

  it("runs a fade from zero elapsed time and observes the live resident cap", async () => {
    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const far = create({ fadeMs: 100 });
    far.configure(descriptor);
    const home = new Vector3(2, 120, 2);
    const away = new Vector3(82, 120, 2);
    far.onMethodReply(FAR_TERRAIN_METHOD, tileReply());
    far.update(home, world);
    await flush();
    far.update(home, world);
    const slot = must(landMeshes(far)[0]);
    far.update(away, world);
    expect(slot.opacity).toBe(1);
    now += 50;
    far.update(away, world);
    expect(slot.opacity).toBe(0.5);
    now += 50;
    far.update(away, world);
    expect(slot.visible).toBe(false);
    expect(far.stats.tilesResident).toBe(1);
    far.options.maxResidentTiles = 0;
    far.update(away, world);
    expect(far.stats.tilesResident).toBe(0);
    far.dispose();
  });

  it("continues idle eviction and requests the lost tile on return", async () => {
    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const far = create({ evictAfterMs: 50 });
    far.configure(descriptor);
    const home = new Vector3(2, 120, 2);
    const away = new Vector3(82, 120, 2);
    far.onMethodReply(FAR_TERRAIN_METHOD, tileReply());
    far.update(home, world);
    await flush();
    far.update(home, world);
    const scans = vi.spyOn(far["drawnIds"], "has");
    now += 40;
    far.update(home, world);
    expect(scans).not.toHaveBeenCalled();
    far.update(away, world);
    now += 49;
    far.update(away, world);
    expect(scans).toHaveBeenCalledTimes(1);
    expect(far.stats.tilesResident).toBe(1);
    now += 1;
    far.update(away, world);
    expect(far.stats.tilesResident).toBe(0);
    far.takePackets();
    far.update(home, world);
    expect(far.takePackets()).toHaveLength(1);
    far.dispose();
  });
});

describe("FarTerrain coverage", () => {
  // Two levels of 9-sample tiles: a level-0 tile is one chunk column, and
  // the viewer stands in column (0, 0), the one still on its way.
  const coverage = (options: Partial<FarTerrainOptions>, sync = false) => {
    const uniforms = shared();
    const far = new FarTerrain(uniforms, {
      distance: 1,
      buildMesh: syncBuild,
      faceLook: () => grass,
      fadeMs: 1,
      requestIntervalMs: 0,
      retryAfterMs: 60_000,
      maxTilesPerRequest: 100,
      ...options,
    });
    far.configure({ ...descriptor, tileSamples: 9, levels: 2 });
    let isLanded = false;
    // In the scene with a section or more but still owing the rest.
    let isPartial = false;
    // Whether the column still owes meshes once in the scene: false once
    // it stops owing them with no mesh landing (its grace out).
    let isOwed = true;
    // Whether the world drew chunk (0, 0) on the last frame.
    let isShown = false;
    const chunks = {
      ...world,
      renderRadius: 1,
      loadedGeneration: 0,
      forEachMeshedChunk: (callback: (cx: number, cz: number) => void) => {
        if (isLanded || isPartial) callback(0, 0);
      },
      isChunkPending: (cx: number, cz: number) =>
        !isLanded && isOwed && cx === 0 && cz === 0,
    };
    const at = new Vector3(8, 120, 8);
    const coveredAt = (cx: number, cz: number) => {
      const cover = uniforms.farCover.value;
      const mask = must(uniforms.farCoverMask.value) as DataTexture;
      const data = mask.image.data as Uint8Array;
      return data[(cz - cover.y) * cover.w + (cx - cover.x)];
    };
    const reply = (level: number) => {
      const bytes = new Uint8Array(81 * 2);
      for (let i = 0; i < 81; i++) bytes[i * 2] = 100;
      const b64 = (data: Uint8Array) => btoa(String.fromCharCode(...data));
      far.onMethodReply(
        FAR_TERRAIN_METHOD,
        JSON.stringify({
          level,
          tx: 0,
          tz: 0,
          step: 2 << level,
          size: 9,
          heights: b64(bytes),
          colors: b64(new Uint8Array(81)),
        }),
      );
    };
    const cull = (viewer?: [number, number]) => {
      isShown = false;
      chunks.forEachMeshedChunk((cx, cz) => {
        isShown = !far.hidesChunk(
          cx,
          cz,
          () => chunks.isChunkPending(cx, cz),
          viewer,
        );
      });
    };
    const frame = (viewer?: [number, number]) => {
      if (sync) far.update(at, chunks, () => cull(viewer));
      else {
        cull(viewer);
        far.update(at, chunks);
      }
    };
    const run = async (done: () => boolean) => {
      for (let i = 0; i < 12 && !done(); i++) {
        frame();
        await flush();
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    };
    const land = () => {
      isLanded = true;
      isPartial = false;
      chunks.loadedGeneration += 1;
      frame();
    };
    const landPart = () => {
      isPartial = true;
      chunks.loadedGeneration += 1;
      frame();
    };
    const outlast = () => {
      isOwed = false;
      frame();
    };
    return {
      far,
      at,
      frame,
      coveredAt,
      reply,
      run,
      land,
      landPart,
      outlast,
      isShown: () => isShown,
      update: () => far.update(at, chunks),
    };
  };

  it("lets physics check both sides of a handoff before coverage uploads", async () => {
    const { far, at, reply, run, landPart, update } = coverage({
      pendingGuardRadius: 1,
    });
    at.x = 24;
    reply(1);
    await run(() => far.stats.pendingStoodIn === 1);
    landPart();
    expect(far.isHeld(0, 0, "upcoming")).toBe(true);

    at.x = 8;
    far.hidesChunk(0, 0, () => true, [0, 0]);
    expect(far.isHeld(0, 0)).toBe(true);
    expect(far.isHeld(0, 0, "upcoming")).toBe(false);
    update();
    expect(far.isHeld(0, 0)).toBe(false);

    at.x = 24;
    far.hidesChunk(0, 0, () => true, [1, 0]);
    expect(far.isHeld(0, 0)).toBe(false);
    expect(far.isHeld(0, 0, "upcoming")).toBe(true);
    update();
    expect(far.isHeld(0, 0)).toBe(true);
    far.distance = 0;
    update();
    expect(far.isHeld(0, 0, "upcoming")).toBe(false);
  });

  it("shows a partial column on the very frame the viewer flies into it", async () => {
    const { far, at, reply, run, landPart, frame, isShown, coveredAt } =
      coverage({
        pendingGuardRadius: 1,
      });
    at.x = 24;
    reply(1);
    await run(() => far.stats.pendingStoodIn === 1);
    landPart();
    expect(far.isHeld(0, 0)).toBe(true);
    expect(coveredAt(0, 0)).toBe(0);

    at.x = 8;
    frame([0, 0]);
    expect(coveredAt(0, 0)).toBe(255);
    expect(isShown()).toBe(true);
    expect(far.isHeld(0, 0)).toBe(false);

    at.x = 24;
    frame([1, 0]);
    expect(coveredAt(0, 0)).toBe(0);
    expect(isShown()).toBe(false);
  });

  it("stands in for a chunk on its way with any tile it draws", async () => {
    const { far, coveredAt, reply, run, land } = coverage({
      pendingGuardRadius: 0,
    });

    // Only the coarser tile has landed, drawn in place of the one the
    // plan wants: it keeps the column's terrain rather than a hole of sky.
    reply(1);
    await run(() => far.stats.pendingStoodIn === 1);
    expect(far.stats.levelCounts).toEqual([0, 1]);
    expect(coveredAt(0, 0)).toBe(0);
    expect(far.stats.pendingCovered).toBe(0);
    expect(far.drawsColumn(0, 0)).toBe(true);
    // The coarser tile spans two columns; the third lies past it.
    expect(far.drawsColumn(2, 0)).toBe(false);

    // The tile the plan wants takes over, and keeps standing in.
    reply(0);
    await run(() => far.stats.levelCounts[0] === 1);
    await run(() => far.stats.pendingStoodIn === 1);
    expect(far.stats.levelCounts).toEqual([1, 0]);
    expect(coveredAt(0, 0)).toBe(0);

    // The chunk lands and draws: the far layer leaves it.
    land();
    expect(coveredAt(0, 0)).toBe(255);
    expect(far.stats.pendingStoodIn).toBe(0);

    // A layer switched off draws nothing, whatever it last stood in for.
    far.distance = 0;
    land();
    expect(far.drawsColumn(0, 0)).toBe(false);
  });

  it("keeps the mask upload through a remesh but catches same-count swaps and eviction", () => {
    const uniforms = shared();
    const far = new FarTerrain(uniforms, {
      distance: 1,
      deferIdleWork: true,
      buildMesh: syncBuild,
    });
    far.configure({ ...descriptor, tileSamples: 9 });
    const texture = must(uniforms.farCoverMask.value) as DataTexture;
    const at = new Vector3(8, 80, 8);
    let generation = 0;
    const frame = (xs: number[], pending: number | null = null) => {
      far.update(at, {
        ...world,
        loadedGeneration: ++generation,
        isChunkPending: (x, z) => z === 0 && x === pending,
        forEachMeshedChunk: (visit) => xs.forEach((x) => visit(x, 0)),
      });
      return texture.version;
    };
    const cover = uniforms.farCover.value;
    const pixel = (x: number) =>
      (texture.image.data as Uint8Array)[-cover.y * cover.w + x - cover.x];
    // A partial column is both pending and meshed. It stamps one texel.
    const initial = frame([-1, 0], -1);
    expect(pixel(-1)).toBe(255);
    expect(frame([0, -1])).toBe(initial);
    expect(frame([0, -1, 128])).toBe(initial);
    expect(frame([0, 1])).toBe(initial + 1);
    expect(pixel(-1)).toBe(0);
    expect(pixel(1)).toBe(255);
    expect(frame([1])).toBe(initial + 2);
    expect(pixel(0)).toBe(0);
    // Move the window and the sole column together. The origin changes,
    // the image can stay and the retired column must lose settlement.
    at.x += 16;
    expect(frame([2])).toBe(initial + 2);
    expect(pixel(2)).toBe(255);
    expect(far.isSettled(ChunkUtils.getChunkName([1, 0]))).toBe(false);
    expect(far.isSettled(ChunkUtils.getChunkName([2, 0]))).toBe(true);
    expect(frame([])).toBe(initial + 3);
    expect(pixel(2)).toBe(0);
    far.dispose();
  });

  it("holds a first attachment only behind an unmasked tile", async () => {
    const { far, reply, run, landPart, land, coveredAt } = coverage(
      { pendingGuardRadius: 0, fadeMs: 0 },
      true,
    );
    expect(far.holdFirstMesh(0, 0, "0|0")).toBe(false);
    reply(0);
    await run(() => far.drawsColumn(0, 0));
    expect(coveredAt(0, 0)).toBe(0);
    // Attach after the visibility vote. Neither shader nor camera
    // receives another update until the next frame.
    expect(far.holdFirstMesh(0, 0, "0|0")).toBe(true);
    expect(far.isHeld(0, 0)).toBe(true);
    expect(coveredAt(0, 0)).toBe(0);
    landPart();
    expect(far.isHeld(0, 0)).toBe(true);
    land();
    expect(far.isHeld(0, 0)).toBe(false);
    expect(coveredAt(0, 0)).toBe(255);
    expect(far.holdFirstMesh(0, 0, "0|0")).toBe(false);
  });

  it("can trade a partial chunk for a newly opaque tile in the same draw", async () => {
    const { far, coveredAt, reply, run, land, landPart, isShown } = coverage(
      { pendingGuardRadius: 0, fadeMs: 0 },
      true,
    );
    landPart();
    expect(isShown()).toBe(true);
    // This time the native section arrives first. The instant a stand-in
    // exists, the partial column must stop masking the rest of the tile.
    reply(0);
    await run(() => far.drawsColumn(0, 0));
    expect(far.drawsColumn(0, 0)).toBe(true);
    expect(isShown()).toBe(false);
    expect(far.isHeld(0, 0)).toBe(true);
    expect(coveredAt(0, 0)).toBe(0);
    land();
    expect(isShown()).toBe(true);
    expect(far.isHeld(0, 0)).toBe(false);
    expect(coveredAt(0, 0)).toBe(255);
  });

  it("always runs native culling when the far layer is disabled", () => {
    const { far, isShown, landPart } = coverage({ distance: 0 }, true);
    landPart();
    expect(isShown()).toBe(true);
    expect(far.isHeld(0, 0)).toBe(false);
  });

  it("keeps drawing a chunk's column until every section of it has meshed", async () => {
    const { far, coveredAt, reply, run, land, landPart, isShown } = coverage({
      pendingGuardRadius: 0,
    });
    reply(0);
    await run(() => far.stats.pendingStoodIn === 1);

    // A first section lands: the chunk is held back and the far layer keeps
    // the column, rather than opening it onto the sky section by section.
    // Hidden on the very frame it lands: shown then, it flashed through the
    // stand-in for a frame before the far layer held it.
    landPart();
    expect(isShown()).toBe(false);
    expect(far.isHeld(0, 0)).toBe(true);
    expect(coveredAt(0, 0)).toBe(0);

    // The last section lands: the two change hands in one frame.
    land();
    expect(isShown()).toBe(true);
    expect(far.isHeld(0, 0)).toBe(false);
    expect(coveredAt(0, 0)).toBe(255);
  });

  it("gives a held chunk its column the frame it stops owing meshes, with none landing", async () => {
    const { far, coveredAt, reply, run, landPart, outlast, isShown } = coverage(
      { pendingGuardRadius: 0 },
    );
    reply(0);
    await run(() => far.stats.pendingStoodIn === 1);
    landPart();
    expect(far.isHeld(0, 0)).toBe(true);

    // Its grace runs out with a section still owed: nothing loads or
    // meshes, yet the world shows it, so the mask lets go in the same
    // frame rather than at its next recheck, with both drawing meanwhile.
    outlast();
    expect(isShown()).toBe(true);
    expect(far.isHeld(0, 0)).toBe(false);
    expect(coveredAt(0, 0)).toBe(255);
  });

  it("holds no chunk on a frame the world hides none", async () => {
    const { far, coveredAt, reply, run, landPart, update } = coverage({
      pendingGuardRadius: 0,
    });
    reply(0);
    await run(() => far.stats.pendingStoodIn === 1);
    landPart();
    expect(far.isHeld(0, 0)).toBe(true);

    // A world that culls nothing asks about no chunk and hides none: the
    // far layer stepping aside is what keeps the column from being drawn
    // twice.
    update();
    expect(far.isHeld(0, 0)).toBe(false);
    expect(coveredAt(0, 0)).toBe(255);
  });

  it("shows a tile over nothing whole at once, but dissolves one over a coarser tile", async () => {
    const { far, reply, run } = coverage({
      pendingGuardRadius: 0,
      fadeMs: 60_000,
    });
    // Nothing of the column's ground is on screen: the coarser tile is
    // whole on its first frame, so it stands in at once.
    reply(1);
    await run(() => far.stats.levelCounts[1] === 1);
    expect(far.drawsColumn(0, 0)).toBe(true);
    // The finer tile lands over it and dissolves in over the minute's
    // fade; the coarser one keeps standing in while it dissolves out.
    reply(0);
    await run(() => far.stats.levelCounts[0] === 1);
    await run(() => false);
    expect(far.stats.levelCounts).toEqual([1, 0]);
    expect(far.drawsColumn(0, 0)).toBe(true);
    expect(far.stats.pendingCovered).toBe(0);
  });

  it("can switch detail twice in consecutive frames with no partial stand-in", async () => {
    const { far, reply, run, frame, landPart, land, isShown } = coverage({
      deferIdleWork: true,
      pendingGuardRadius: 0,
      fadeMs: 0,
    });
    reply(1);
    await run(() => far.drawsColumn(0, 0));
    landPart();
    reply(0);
    await run(() => far.stats.levelCounts[0] === 1);
    const lod = far.options.lod;
    for (const fine of [false, true, false]) {
      far.options.lod = fine ? lod : { ...lod, splitFactor: 0 };
      far.distance = fine ? 1 : 2;
      frame();
      expect(far.stats.levelCounts).toEqual(fine ? [1, 0] : [0, 1]);
      expect(far.drawsColumn(0, 0)).toBe(true);
      expect(far.isHeld(0, 0)).toBe(true);
      expect(isShown()).toBe(false);
      const drawn = far.tileSlots().filter((slot) => slot.visible);
      expect(drawn).toHaveLength(1);
      expect(drawn[0].opacity).toBe(1);
    }
    land();
    expect(far.isHeld(0, 0)).toBe(false);
    expect(isShown()).toBe(true);
    far.dispose();
  });

  it("keeps sky over a chunk on its way right by the viewer", async () => {
    const { far, coveredAt, reply, run } = coverage({});
    reply(0);
    await run(() => far.stats.levelCounts[0] === 1);
    await run(() => false);
    // The tile is drawn, but a column inside the guard radius never shows
    // a stand-in: from a canyon floor it would show through the walls.
    expect(far.stats.levelCounts).toEqual([1, 0]);
    expect(coveredAt(0, 0)).toBe(255);
    expect(far.stats.pendingCovered).toBe(1);
    expect(far.stats.pendingStoodIn).toBe(0);
    expect(far.drawsColumn(0, 0)).toBe(false);
  });

  it("keeps a tile it stopped drawing for a minute, under the cap", async () => {
    const far = new FarTerrain(shared(), {
      distance: 1,
      buildMesh: syncBuild,
      faceLook: () => grass,
      fadeMs: 1,
      requestIntervalMs: 0,
      retryAfterMs: 60_000,
    });
    far.configure({ ...descriptor, levels: 1 });
    far.update(new Vector3(2, 120, 2), world);
    far.onMethodReply(FAR_TERRAIN_METHOD, tileReply());
    await settle(far, () => far.stats.levelCounts[0] === 1);
    // Far away, the tile is drawn no more and dissolves out.
    const away = new Vector3(82, 120, 2);
    for (let i = 0; i < 6; i++) {
      far.update(away, world);
      await flush();
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    expect(far.stats.tilesDrawn).toBe(0);
    expect(far.stats.tilesResident).toBe(1);
    // Twenty seconds on it is still there for the way back; past a minute
    // it leaves.
    const left = performance.now();
    const clock = vi.spyOn(performance, "now");
    clock.mockReturnValue(left + 20_000);
    far.update(away, world);
    expect(far.stats.tilesResident).toBe(1);
    clock.mockReturnValue(left + 61_000);
    far.update(away, world);
    expect(far.stats.tilesResident).toBe(0);
    vi.restoreAllMocks();
  });
});

describe("FarTerrain floating land", () => {
  it("submits one pair of horizontal quads per row only when requested", async () => {
    for (const merge of [false, true]) {
      const far = new FarTerrain(shared(), {
        distance: 256,
        buildMesh: syncBuild,
        faceLook: () => grass,
        ...(merge ? { mergeSkyFaces: true } : {}),
      });
      far.configure({ ...descriptor, skyMaterial: 0 });
      far.onMethodReply(FAR_TERRAIN_METHOD, {
        ...JSON.parse(tileReply()),
        sky: btoa("\xc8\x00\xb4\x00".repeat(9)),
      });
      await settle(far, () => far.stats.tilesBuilt === 1);
      const sky = far
        .tileSlots()
        .find((slot) => slot.name.startsWith("far-terrain-sky-"));
      expect(must(sky).vertexCount).toBe((merge ? 4 : 8) * FAR_QUAD_VERTICES);
      far.dispose();
    }
  });
});

describe("FarTerrain water", () => {
  it("keeps each texel's colour, depth and highest crown when a flight recentres the maps", () => {
    const far = new FarTerrain(shared());
    far.configure({ ...descriptor, tileSamples: 9, levels: 4 });
    const move = (v: number) => far["updateDepth"](new Vector3(v, 120, v));
    const bytes = (words: Uint8Array) => btoa(String.fromCharCode(...words));
    const reply = JSON.parse(tileReply(-1, -1, 9));
    move(0);
    far.onMethodReply(FAR_TERRAIN_METHOD, {
      ...reply,
      level: 3,
      step: 16,
      waters: bytes(new Uint8Array(81 * 4).fill(250)),
    });
    // The fine tile spans [-16, 0) on each axis. A texel covers 4x4
    // samples. Its colour comes from the first, depth from the last,
    // and its shadow can come from a crown anywhere in between.
    const heights = new Uint8Array(81 * 2);
    const waters = new Uint8Array(81 * 4);
    for (let i = 0; i < 81; i++) {
      heights[i * 2] = 60 + (i % 9) + 2 * Math.floor(i / 9);
      waters.set([i, 1, 2, 3], i * 4);
    }
    const canopy = new Uint8Array(81 * 4);
    canopy.set([30, 0, 128, 0], 12 * 4);
    far.onMethodReply(FAR_TERRAIN_METHOD, {
      ...reply,
      heights: bytes(heights),
      waters: bytes(waters),
      canopy: bytes(canopy),
    });

    const check = (at: number, peak: number, bed: number, colour: number) => {
      expect(far["heights"][at]).toBe(peak);
      expect(far["depth"][at]).toBe(Math.round(((86.875 - bed) * 255) / 32));
      expect([...far["look"].subarray(at * 4, at * 4 + 4)]).toEqual([
        colour,
        1,
        2,
        3,
      ]);
    };
    const { w: width, z: per } = uniformsOf(far).depthWindow.value;
    const corner = (width / 2 - 2) * (width + 1);
    check(corner, 95, 69, 0);
    check(corner + width + 1, 81, 81, 40);
    expect(far["heights"][corner - 1]).toBe(100);
    const snapshot = [far["heights"], far["depth"], far["look"]].map((a) =>
      a.slice(),
    );
    move((width / 2 - 1) * per); // Only the final texel overlaps.
    check(0, 81, 81, 40);
    expect(far["heights"][1]).toBe(FAR_SHADOW_NONE);
    const version = far["depthTexture"].version;
    move(width * per); // Nothing has arrived here yet.
    expect(far["depthTexture"].version).toBeGreaterThan(version);
    expect(far["heights"].every((value) => value === FAR_SHADOW_NONE)).toBe(
      true,
    );
    expect(far["depth"].every((value) => value === 255)).toBe(true);
    expect(far["look"].every((value) => value === 0)).toBe(true);
    move(0);
    [far["heights"], far["depth"], far["look"]].forEach((a, i) =>
      expect(a.every((value, j) => value === snapshot[i][j])).toBe(true),
    );
    far.dispose();
  });

  it("preserves the earlier tile's colour when a fine partial texel misses the lattice", () => {
    const far = new FarTerrain(shared());
    far.configure({ ...descriptor, levels: 3 });
    far.onMethodReply(FAR_TERRAIN_METHOD, {
      ...JSON.parse(tileReply()),
      level: 2,
      step: 8,
      waters: btoa("\x55".repeat(9 * 4)),
    });
    // A four-block tile starting at (4, 4) has no sample at (0, 0).
    far.onMethodReply(FAR_TERRAIN_METHOD, tileReply(1, 1));
    far["updateDepth"](new Vector3(0, 120, 0));
    const width = uniformsOf(far).depthWindow.value.w;
    const at = (width / 2) * (width + 1);
    expect(far["depthLevel"][at]).toBe(0);
    expect(far["look"][at * 4]).toBe(85);
    far.dispose();
  });

  it("omits the far sea and its bed while floating land and trees cast shadows", async () => {
    const casts: Float32Array[] = [];
    const inputs: FarMeshInput[] = [];
    const far = new FarTerrain(shared(), {
      distance: 256,
      floatingOnly: true,
      castShadow: async ({ heights }) => {
        casts.push(heights);
        return null;
      },
      buildMesh: (input) => {
        inputs.push(input);
        return syncBuild(input);
      },
      faceLook: () => grass,
    });
    far.configure(descriptor);
    const { uniforms } = far as unknown as { uniforms: FarTerrainUniforms };
    const depth = uniforms.depthMap.value as DataTexture;
    const version = depth.version;
    // A forested slab, an exposed slab, and a crown with no slab. Keep
    // each in a separate shadow texel. Ground at 100 is absent throughout.
    for (const [tx, top, crown] of [
      [0, 200, 12],
      [4, 150, 0],
      [8, 0, 12],
    ]) {
      const sky = new Uint8Array(9 * 4);
      const canopy = new Uint8Array(9 * 4);
      if (top) sky.set([top, 0, top - 20, 0]);
      if (crown) canopy.set([crown, 7, 255, 0x80]);
      far.onMethodReply(
        FAR_TERRAIN_METHOD,
        JSON.stringify({
          ...JSON.parse(tileReply(tx)),
          sky: btoa(String.fromCharCode(...sky)),
          canopy: btoa(String.fromCharCode(...canopy)),
        }),
      );
    }
    await settle(far, () => inputs.length > 0 && casts.length > 0);
    expect(inputs[0].floatingOnly).toBe(true);
    expect(inputs[0].skyCanopy).toBe(true);
    expect(inputs[0].skyClasses).toBe(false);
    expect(inputs[0].waterSurface).toBeNull();
    expect(new Set(casts[0])).toEqual(new Set([FAR_SHADOW_NONE, 212, 150]));
    expect(uniforms.seaLevel.value).toBe(FAR_NO_SEA);
    expect(depth.version).toBe(version);
    const visible: string[] = [];
    far.traverseVisible((node) => visible.push(node.name));
    expect(visible).not.toContain("far-terrain-water");
    expect(visible).not.toContain("far-terrain-seabed");
    far.dispose();
  });

  it("retains low land, fog reach and shadow heights without a sea", async () => {
    const inputs: FarMeshInput[] = [];
    let hasHeight = false;
    const far = new FarTerrain(shared(), {
      distance: 256,
      sea: false,
      buildMesh: (input) => {
        inputs.push(input);
        return syncBuild(input);
      },
      castShadow: async ({ heights }) => {
        hasHeight = heights.includes(100);
        return null;
      },
      faceLook: () => grass,
    });
    // The sampler's entire surface would lie below the deep sea floor.
    far.configure({ ...descriptor, waterSurface: 180.625 });
    const u = uniformsOf(far);
    const depth = u.depthMap.value as DataTexture;
    const look = u.lookMap.value as DataTexture;
    const versions = [depth.version, look.version];
    far.onMethodReply(FAR_TERRAIN_METHOD, tileReply());
    await settle(far, () => far.stats.tilesDrawn === 1);
    expect(far.getObjectByName("far-terrain-water")).toBeUndefined();
    expect(far.getObjectByName("far-terrain-seabed")).toBeUndefined();
    expect(u.seaLevel.value).toBe(FAR_NO_SEA);
    expect(u.waterDip.value).toBe(0.375);
    expect(far.reach).toBe(256);
    expect(inputs[0].waterSurface).toBeNull();
    expect(landMeshes(far)).toHaveLength(1);
    expect(hasHeight).toBe(true);
    // A later arrival and a move far enough to recenter both maps.
    far.onMethodReply(FAR_TERRAIN_METHOD, tileReply(1));
    far.update(new Vector3(300, 120, 2), world);
    expect(depth.image.width).toBe(1);
    expect([depth.version, look.version]).toEqual(versions);
    far.dispose();
  });

  it("keeps local water heights and regional colour with the sea off", async () => {
    const inputs: FarMeshInput[] = [];
    const far = new FarTerrain(shared(), {
      distance: 256,
      sea: false,
      buildMesh: (input) => {
        inputs.push(input);
        return syncBuild(input);
      },
      faceLook: () => grass,
    });
    far.configure({ ...descriptor, levels: 2 });
    far.update(new Vector3(2, 120, 2), world);
    const u = uniformsOf(far);
    const depth = u.depthMap.value as DataTexture;
    const before = depth.version;
    // The first tile has no regional colour. A coarser patch covers
    // it and its neighbour. Only the neighbour should take the tint.
    far.onMethodReply(FAR_TERRAIN_METHOD, tileReply());
    for (const tx of [0, 1]) {
      far.onMethodReply(FAR_TERRAIN_METHOD, {
        ...JSON.parse(tileReply(tx)),
        level: 1,
        step: 4,
        water: btoa("\x69\x00".repeat(9)),
        waters: btoa("\x55".repeat(9 * 4)),
      });
    }
    await settle(far, () => far.stats.tilesBuilt === 3);
    const lake = must(inputs.find((input) => input.originX === 8));
    expect(lake.waterTops?.[0]).toBe(105);
    const look = (u.lookMap.value as DataTexture).image.data as Uint8Array;
    const w = u.depthWindow.value;
    const at = (x: number) =>
      4 * (Math.floor(-w.y / w.z) * w.w + Math.floor((x - w.x) / w.z));
    expect(look[at(0)]).toBe(0);
    expect(look[at(8)]).toBe(85);
    expect(depth.version).toBe(before);
    far.clearTiles();
    expect(look[at(8)]).toBe(0);
    far.dispose();
  });

  it("knows how deep the sea is wherever a tile has said", async () => {
    const far = new FarTerrain(shared(), {
      distance: 256,
      buildMesh: syncBuild,
      faceLook: () => grass,
    });
    far.configure({ ...descriptor, levels: 2 });
    far.update(new Vector3(2, 120, 2), world);
    // A sea floor at 60, 27 blocks under the plane at 86.875; and a dry tile.
    const heights = new Uint8Array(9 * 2);
    for (let i = 0; i < 9; i++) heights[i * 2] = 60;
    const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
    far.onMethodReply(
      FAR_TERRAIN_METHOD,
      JSON.stringify({
        level: 0,
        tx: 0,
        tz: 0,
        step: 2,
        size: 3,
        heights: b64(heights),
        colors: b64(new Uint8Array(9)),
      }),
    );
    // Tiles here are 4 blocks wide and a texel 8: the dry one well away.
    far.onMethodReply(FAR_TERRAIN_METHOD, tileReply(10, 0));
    // What the far water reads: the depth map and its window.
    const uniforms = uniformsOf(far);
    expect(far.getObjectByName("far-terrain-water")?.visible).toBe(true);
    expect(far.getObjectByName("far-terrain-seabed")?.visible).toBe(true);
    expect(uniforms.seaLevel.value).toBe(descriptor.waterSurface);
    const window = uniforms.depthWindow.value;
    const map = uniforms.depthMap.value as DataTexture;
    const depth = map.image.data as Uint8Array;
    const at = (x: number, z: number) =>
      depth[
        Math.floor((z - window.y) / window.z) * window.w +
          Math.floor((x - window.x) / window.z)
      ];
    expect(at(1, 1)).toBe(Math.round(((86.875 - 60) / 32) * 255));
    expect(at(41, 1)).toBe(0);
    // A coarser tile over the same ground, arriving later, says less.
    const coarse = new Uint8Array(9 * 2).fill(0);
    for (let i = 0; i < 9; i++) coarse[i * 2] = 100;
    far.onMethodReply(
      FAR_TERRAIN_METHOD,
      JSON.stringify({
        level: 1,
        tx: 0,
        tz: 0,
        step: 4,
        size: 3,
        heights: b64(coarse),
        colors: b64(new Uint8Array(9)),
      }),
    );
    expect(at(1, 1)).toBe(Math.round(((86.875 - 60) / 32) * 255));
  });
});
