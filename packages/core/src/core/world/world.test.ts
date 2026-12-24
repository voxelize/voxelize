import { AABB } from "@voxelize/aabb";
import { EntityProtocol, MessageProtocol } from "@voxelize/protocol";
import {
  Group,
  LineSegments,
  Mesh,
  PerspectiveCamera,
  Points,
  Sprite,
  Vector3,
} from "three";
import {
  afterEach,
  assert,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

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

import { Block, BlockRuleLogic } from "./block";
import { Chunk } from "./chunk";
import { REBUILD_COOLDOWN_MS } from "./pipelines";
import { RawChunk, type SerializedChunkPayload } from "./raw-chunk";
import { SectionVisibilityGraph } from "./section-visibility";

import { BlockEntityUpdateData, World } from "./index";

type WorldInternals = {
  maintainChunks: (center: Coords2) => void;
  updatePhysics: (delta: number) => void;
};

const internals = (world: World) => world as unknown as WorldInternals;

let now = 0;

/** A world past its handshake, without the server data `initialize` needs. */
const joinedWorld = () => {
  const world = new World({});
  world.isInitialized = true;
  world.renderRadius = 6;
  return world;
};

const unloaded = (world: World) =>
  world.packets
    .filter((packet: MessageProtocol) => packet.type === "UNLOAD")
    .flatMap((packet) => (packet.json as { chunks: Coords2[] }).chunks);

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
  now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("World.getBlockAABBTopByIdAt", () => {
  const box = (y: number) => new AABB(0, y - 0.5, 0, 1, y, 1);
  it("follows first nonempty pattern, merged parts, plain data and live neighbours", () => {
    const world = joinedWorld();
    let neighbour = 9;
    let stage = 3;
    world.getVoxelAt = (x, y, z) =>
      x === -3 && y === 7 && z === -6 ? neighbour : 0;
    world.getVoxelStageAt = () => stage;
    const any = { type: "none" };
    const guard = { type: "simple", offset: [0, 0, 0], id: null, stage: 3 };
    const beside = { type: "simple", offset: [-1, 0, 0], id: 9, stage: null };
    const both = {
      type: "combination",
      logic: BlockRuleLogic.And,
      rules: [guard, beside],
    };
    const block = {
      dynamicPatterns: [
        { parts: [{ rule: any, aabbs: [] }] },
        {
          parts: [
            { rule: guard, aabbs: [box(-0.2)] },
            {
              rule: both,
              worldSpace: true,
              aabbs: [{ ...box(1.75) }, box(0.875)],
            },
          ],
        },
        {
          parts: [
            {
              rule: {
                type: "combination",
                logic: BlockRuleLogic.Not,
                rules: [beside],
              },
              aabbs: [box(0)],
            },
          ],
        },
      ],
    } as unknown as Block;
    world.getBlockById = () => block;
    const at = [1, -2, 7, -6] as const;
    const compare = (expected?: number) => {
      const list = world.getBlockAABBsByIdAt(...at);
      expect(
        list.length ? Math.max(...list.map((b) => b.maxY)) : undefined,
      ).toBe(expected);
      expect(world.getBlockAABBTopByIdAt(...at)).toBe(expected);
    };
    compare(1.75);
    const hits = world.getBlockAABBsForDynamicPatterns(
      -2,
      7,
      -6,
      block.dynamicPatterns,
    );
    expect(hits.map((h) => h.worldSpace)).toEqual([false, true, true]);
    expect(hits.every((h) => h.aabb instanceof AABB)).toBe(true);
    neighbour = 0;
    compare(-0.2);
    stage = 4;
    compare(0);
    neighbour = 9;
    compare();
  });

  it("uses branch boxes before patterns and leaves empty blocks empty", () => {
    const world = joinedWorld();
    const block = { aabbs: [box(0.25), box(0.75), box(0.125)] } as Block;
    world.getBlockById = () => block;
    expect(world.getBlockAABBTopByIdAt(1, 0, 0, 0)).toBe(0.75);
    block.aabbs = [];
    expect(world.getBlockAABBTopByIdAt(1, 0, 0, 0)).toBeUndefined();
    Object.assign(block, {
      branchShell: true,
      dynamicPatterns: [{ parts: [] }],
    });
    world.getBranchAABBsAt = () => [box(1.25)];
    expect(world.getBlockAABBTopByIdAt(1, 0, 0, 0)).toBe(1.25);
  });
});

describe("World hidden draw leaves", () => {
  it("catches up on the first visible walk after both local and parent edits", () => {
    for (const deferHiddenLeafMatrices of [undefined, false, true]) {
      const world = new World({ deferHiddenLeafMatrices });
      const leaves = [
        new Mesh(),
        new Sprite(),
        new Points(),
        new LineSegments(),
      ];
      world.add(...leaves);
      for (const leaf of leaves) {
        leaf.visible = false;
        leaf.position.x = 3;
      }
      world.position.x = 12;
      world.updateMatrix();
      world.updateMatrixWorld();
      for (const leaf of leaves) {
        expect(leaf.matrixWorld.elements[12]).toBe(
          deferHiddenLeafMatrices ? 0 : 15,
        );
        leaf.visible = true;
      }
      world.updateMatrixWorld();
      for (const leaf of leaves) expect(leaf.matrixWorld.elements[12]).toBe(15);
      const fixed = leaves[0];
      fixed.matrixAutoUpdate = false;
      fixed.visible = false;
      world.position.x = 21;
      world.updateMatrix();
      world.updateMatrixWorld();
      fixed.visible = true;
      world.updateMatrixWorld();
      expect(fixed.matrixWorld.elements[12]).toBe(24);
    }
  });
  it("leaves cameras, groups, nested props and overrides on their own paths", () => {
    const world = new World({ deferHiddenLeafMatrices: true });
    const prop = new Mesh();
    const parent = new Mesh();
    parent.add(prop);
    const hidden = new Group();
    const nested = new Sprite();
    hidden.add(nested);
    const camera = new PerspectiveCamera();
    const customised = new Mesh();
    const walk = vi.spyOn(customised, "updateMatrixWorld");
    const managed = new Mesh();
    const compose = vi.spyOn(managed, "updateMatrix");
    for (const root of [parent, hidden, camera, customised, managed]) {
      root.visible = false;
      root.position.y = 2;
      world.add(root);
    }
    nested.visible = false;
    world.updateMatrixWorld(true);
    for (const node of [
      parent,
      prop,
      nested,
      hidden,
      camera,
      customised,
      managed,
    ]) {
      expect(node.matrixWorld.elements[13]).toBe(2);
    }
    expect(walk).toHaveBeenCalledOnce();
    expect(compose).toHaveBeenCalledOnce();
  });
});

describe("World culling camera", () => {
  it("skips the plane pass in a shadow-safe disc without a flight corridor", () => {
    const dimensions = { subChunks: 4, maxHeight: 64, chunkSize: 16 };
    const world = new World({
      ...dimensions,
      isCullingChunksByFrustum: true,
      isCullingChunksByOcclusion: true,
      isCullingChunksByFog: false,
      reuseSectionVisibility: true,
      chunkCullShadowSafeDistance: 32,
    });
    const graph = new SectionVisibilityGraph(dimensions);
    world["sectionVisibility"] = graph;
    graph.addChunk(0, 0);
    graph.addChunk(0, 1);
    const camera = new PerspectiveCamera(60, 1, 0.1, 100);
    camera.position.set(8, 8, 8);
    const test = vi.spyOn(graph["frustum"].planes[0], "distanceToPoint");
    world["updateChunkVisibility"](camera);
    expect(graph.columnMask(0, 1, true)).toBe(15);
    expect(test).not.toHaveBeenCalled();
    // A caller outside the safe ring still gets the precise answer.
    expect(graph.columnMask(0, 1, false)).toBe(0);
    expect(test).toHaveBeenCalled();
    camera.rotation.y = Math.PI;
    world["updateChunkVisibility"](camera);
    expect(graph.isSectionVisible(0, 1, 0)).toBe(true);
  });

  it("leaves the camera children to the scene walk only by opt-in", () => {
    for (const option of [undefined, false]) {
      const world = new World({
        updateCameraChildrenOnCull: option,
        isCullingChunksByFrustum: true,
        isCullingChunksByOcclusion: false,
      });
      const camera = new PerspectiveCamera();
      const child = new PerspectiveCamera();
      const walk = vi.spyOn(child, "updateMatrixWorld");
      camera.add(child);
      camera.position.x = 25;
      world["updateChunkVisibility"](camera);
      expect(camera.matrixWorldInverse.elements[12]).toBe(-25);
      expect(walk).toHaveBeenCalledTimes(option === false ? 0 : 1);
    }
  });
});

describe("World distant tile timing", () => {
  it("preserves the default and forwards zero without coercing it", () => {
    expect(new World().farTerrain.options.fadeMs).toBe(450);
    for (const farTerrainFadeMs of [0, 180]) {
      const world = new World({ farTerrainFadeMs });
      expect(world.farTerrain.options.fadeMs).toBe(farTerrainFadeMs);
    }
    for (const farTerrainFadeMs of [-1, Infinity, NaN]) {
      expect(() => new World({ farTerrainFadeMs })).toThrow(/farTerrainFadeMs/);
    }
  });
});

describe("World moon shadows", () => {
  it("can skip caster walks only while both shadow consumers sleep", () => {
    const cycle = (skipIdleShadowSetup?: boolean) => {
      const world = new World({
        timePerDay: 1000,
        moonShadows: false,
        skipIdleShadowSetup,
      });
      const camera = new PerspectiveCamera(70, 1, 0.1, 512);
      const pools = [new Group()];
      const excluded = new Group();
      world.add(excluded);
      const csm = world.csmRenderer;
      assert(csm);
      csm.addShadowExclusion(excluded);
      const hide = vi.spyOn(csm, "hideNonCasters");
      const ledger = vi.spyOn(world.localLights, "beginShadowFrame");
      const local = world.localLights.shadows;
      const render = vi.fn(() => expect(excluded.visible).toBe(false));
      const renderer = {
        setRenderTarget: vi.fn(),
        clear: vi.fn(),
        render,
      } as unknown as Parameters<World["renderShadowMaps"]>[0];
      const draw = (time: number, force = false) => {
        world.time = time;
        world.updateShaderLighting(camera, camera.position);
        csm.markAllCascadesDirty();
        render.mockClear();
        hide.mockClear();
        ledger.mockClear();
        world["poolCasterBoundsScratch"].length = 0;
        const prepare = world.needsShadowCasters(force);
        world.renderShadowMaps(renderer, [], pools, { force });
        expect(ledger).toHaveBeenCalledTimes(1);
        expect(excluded.visible).toBe(true);
        const idle = csm.isShadowSkipped && !force && !local.activeSlotCount;
        const walks = skipIdleShadowSetup && idle ? 0 : 1;
        expect(prepare).toBe(walks === 1);
        expect(hide).toHaveBeenCalledTimes(walks);
        expect(world["poolCasterBoundsScratch"].length).toBe(walks);
        return render.mock.calls.length;
      };
      const day = draw(500);
      const night = draw(900);
      const forced = draw(900, true);
      const back = draw(900);
      const slot = vi.spyOn(local, "activeSlotCount", "get").mockReturnValue(1);
      const depth = vi.spyOn(local, "render").mockImplementation(() => {
        expect(excluded.visible).toBe(false);
      });
      draw(900);
      expect(depth).toHaveBeenCalledTimes(1);
      depth.mockRestore();
      slot.mockRestore();
      const dawn = draw(500);
      expect(day).toBeGreaterThan(0);
      expect(night).toBe(0);
      expect(forced).toBeGreaterThan(0);
      expect(back).toBe(0);
      expect(dawn).toBeGreaterThan(0);
      return [day, night, forced, back, dawn];
    };
    expect(cycle(true)).toEqual(cycle());
  });

  it("sleeps only the night pass and restores the same dawn and daylight", () => {
    const camera = new PerspectiveCamera(70, 1, 0.1, 512);
    const at = new Vector3(12, 64, 7);
    const cycle = (moonShadows?: boolean) => {
      const world = new World({ timePerDay: 1000, moonShadows });
      const lights = world.chunkRenderer.shaderLightingUniforms;
      return [500, 740, 760, 900, 0, 240, 260, 500].map((time) => {
        world.time = time;
        world.updateShaderLighting(camera, at);
        const strength = lights.shadowStrength.value;
        expect(world.csmRenderer?.getDebugState().currentShadowStrength).toBe(
          strength,
        );
        return { strength, direction: lights.sunDirection.value.toArray() };
      });
    };
    const full = cycle();
    expect(cycle(true)).toEqual(full);
    expect(full[0].strength).toBe(1);
    expect(full[3].strength).toBe(0.6);
    expect(cycle(false)).toEqual(
      full.map((sample, i) =>
        i >= 2 && i <= 5 ? { ...sample, strength: 0 } : sample,
      ),
    );
  });

  it("keeps the previous day's stained glass out of night and twilight", () => {
    const world = new World({ timePerDay: 1000, moonShadows: false });
    const camera = new PerspectiveCamera();
    const { translucentShadowStrength: tint } =
      world.chunkRenderer.shaderLightingUniforms;
    const at = (time: number) => {
      world.time = time;
      world.updateShaderLighting(camera, camera.position);
      return tint.value;
    };
    world.setRenderEffects({ translucentShadows: true });
    expect(at(500)).toBe(1);
    expect(at(0)).toBe(0);
    world.setRenderEffects({ glass: true });
    expect(tint.value).toBe(0);
    expect(at(250)).toBe(0);
    expect(at(300)).toBeGreaterThan(0);
    expect(tint.value).toBeLessThan(1);
    expect(at(500)).toBe(1);
    world.setRenderEffects({ translucentShadows: false });
    expect(at(0)).toBe(0);
    expect(at(500)).toBe(0);
  });
});

describe("World light uploads", () => {
  it("uses the drawing renderer even without a GPU terrain warmup", () => {
    for (const compactGrid of [true, false]) {
      const world = new World({ localLights: { compactGrid } });
      const draw = world.onBeforeRender as unknown as (
        renderer: object,
        scene: World,
        camera: PerspectiveCamera,
      ) => void;
      const camera = new PerspectiveCamera();
      for (const size of [320, 720]) {
        const renderer = {
          getDrawingBufferSize: (out: { x: number; y: number }) => {
            out.x = size;
            out.y = size;
          },
        };
        draw(renderer, world, camera);
        expect(world["gpuTerrainRenderer"]).toBeNull();
        expect(world["lightGridRenderer"]).toBe(compactGrid ? renderer : null);
      }
    }
  });
});

describe("World mesh dispatch", () => {
  const column = (world: World, x: number, z: number) => {
    const chunk = new Chunk("column", [x, z], {
      size: 2,
      maxHeight: 8,
      subChunks: 4,
      maxLightLevel: 15,
    });
    // Both channels are slices. A transfer must leave the originals intact.
    const words = new Uint32Array(66).fill(0xffffffff);
    chunk.voxels.data = words.subarray(1, 33);
    chunk.lights.data = words.subarray(33, 65);
    world.chunkPipeline.markLoaded([x, z], chunk);
    return chunk;
  };
  const scene = () => {
    const world = new World({ chunkSize: 2, maxHeight: 8, subChunks: 4 });
    world.isInitialized = true;
    world.registry.blocksById.set(0, { isEmpty: true } as Block);
    return world;
  };

  it("settles empty sections and defers reloads without gathering neighbours", async () => {
    const world = scene();
    const center = column(world, 0, 0);
    const lookup = vi.spyOn(world, "getChunkByCoords");
    const copy = vi.spyOn(center, "serialize");
    center.voxels.data.fill(0);
    expect(await world["dispatchMeshWorker"](0, 0, 0)).toMatchObject({
      geometries: [],
    });
    center.voxels.data[0] = 1;
    world.chunkPipeline.markProcessing([0, 0], "load", {
      id: center.id,
      x: 0,
      z: 0,
      meshes: [],
      voxels: center.voxels.data,
      lights: center.lights.data,
    });
    expect(await world["dispatchMeshWorker"](0, 0, 0)).toBeNull();
    expect(lookup.mock.calls).toEqual([
      [0, 0],
      [0, 0],
    ]);
    expect(copy).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "sends complete columns in worker order with gaps, shared = %s",
    async (shared) => {
      vi.stubGlobal("crossOriginIsolated", shared);
      ChunkSharedPool.resetForTests();
      const world = scene();
      const expected = Array.from({ length: 9 }, (_, i) => {
        if (i === 2) return null;
        const chunk = column(world, -4 + (i % 3), 1 + Math.floor(i / 3));
        if (i === 6) {
          chunk.lights.data = new Uint32Array(0);
          return null;
        }
        chunk.voxels.data[0] = i + 1;
        chunk.lights.data[31] = 0xf000 + i;
        return chunk;
      });
      world["meshWorkerPool"].addJob = ({ message, buffers, resolve }) => {
        const { chunksData } = structuredClone(message, { transfer: buffers });
        expect(buffers).toHaveLength(shared ? 0 : 14);
        expect(chunksData).toHaveLength(expected.length);
        expect(chunksData[0].options).toBe(chunksData[4].options);
        expected.forEach((chunk, i) => {
          const payload: SerializedChunkPayload = chunksData[i];
          if (!chunk) return expect(payload).toBeNull();
          const copy = RawChunk.deserialize(payload);
          expect(copy.coords).toEqual(chunk.coords);
          expect(copy.voxels.data).toEqual(chunk.voxels.data);
          expect(copy.lights.data).toEqual(chunk.lights.data);
        });
        resolve({ geometries: [] });
      };
      try {
        const result = await world["dispatchMeshWorkerMeasured"](-3, 2, 1, {
          isRecordingStats: false,
        });
        expect(result?.inputBytes).toBe(7 * 2 * 32 * 4);
      } finally {
        ChunkSharedPool.resetForTests();
      }
    },
  );
});

describe("World requests during fast travel", () => {
  it("scans blocked sections once and dispatches at the neighbour deadline", () => {
    const world = joinedWorld();
    const retry = vi.fn();
    world["scheduleDirtyChunkProcessing"] = retry;
    const dispatch = vi.fn(() => new Promise<never>(() => {}));
    world["dispatchMeshWorker"] = dispatch;
    const pick = vi.spyOn(world.meshPipeline, "nearestDirtyKeys");
    world.chunkPipeline.markRequested([0, 1]);
    for (let y = 0; y < 3; y++) world.meshPipeline.onVoxelChange(0, 0, y);

    world["processDirtyChunks"]();
    expect(pick).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
    now = 1000;
    world["sweepStuckMeshJobs"]();
    expect(retry).toHaveBeenCalledTimes(1);
    world["processDirtyChunks"]();
    expect(dispatch).toHaveBeenCalledTimes(3);
    expect(world.meshPipeline.dirtyCount).toBe(0);
  });

  it("still requests a later pass when the only rebuild is cooling", () => {
    const world = joinedWorld();
    const pipeline = world.meshPipeline;
    const retry = vi.fn();
    world["scheduleDirtyChunkProcessing"] = retry;
    const pick = vi.spyOn(pipeline, "nearestDirtyKeys");
    pipeline.markFreshFromServer(0, 0, 0);
    pipeline.onVoxelChange(0, 0, 0);
    const key = "0,0:0";
    pipeline.onJobComplete(key, pipeline.startJob(key));
    pipeline.onVoxelChange(0, 0, 0);

    now = REBUILD_COOLDOWN_MS - 1;
    world["processDirtyChunks"]();
    expect(pick).toHaveBeenCalledTimes(1);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(pipeline.dirtyCount).toBe(1);
  });

  it("lets a drawn far tile cover the first outer dispatch for a bounded time", () => {
    for (const edgeWaitMs of [undefined, 700, 2000]) {
      const world = new World({
        streamCorridor: { minSpeed: 20, halfWidth: 2, edgeWaitMs },
        chunkSize: 16,
        maxHeight: 32,
        subChunks: 2,
        minChunk: [-20, -20],
        maxChunk: [20, 20],
      });
      world.isInitialized = true;
      world.renderRadius = 9;
      const travel = world["streamCorridor"];
      assert(travel);
      travel.sample(0, 0, 0, 16);
      travel.sample(7, 0, 200, 16);
      now = 100;
      const column = new Chunk("fringe", [8, 0], {
        size: 16,
        maxHeight: 32,
        subChunks: 2,
        maxLightLevel: 15,
      });
      world.chunkPipeline.markLoaded([8, 0], column);
      const ready = () => world["isSectionMeshable"](8, 0);
      expect(ready()).toBe(true);
      vi.spyOn(world["farTerrain"], "drawsColumn").mockReturnValue(true);
      expect(ready()).toBe(!edgeWaitMs);
      if (!edgeWaitMs) continue;
      world["centerChunk"] = [1, 0];
      expect(ready()).toBe(true);
      world["centerChunk"] = [0, 0];
      travel.sample(0, 0, 400, 16);
      expect(ready()).toBe(true);
      travel.sample(7, 0, 600, 16);
      expect(ready()).toBe(false);
      const retry = vi.fn();
      world["scheduleDirtyChunkProcessing"] = retry;
      world.meshPipeline.onVoxelChange(8, 0, 1);
      now += Math.min(edgeWaitMs, 1000) - 1;
      world["sweepStuckMeshJobs"]();
      expect(retry).not.toHaveBeenCalled();
      now++;
      world["sweepStuckMeshJobs"]();
      expect(retry).toHaveBeenCalledTimes(1);
      expect(ready()).toBe(true);
      world.chunkPipeline.markLoaded([8, 0], column);
      world.meshPipeline.markFreshFromServer(8, 0, 0);
      // A refresh of an already drawn column does not wait.
      expect(ready()).toBe(true);
    }
  });

  it("reschedules the last changed section when a deferred result lets go", () => {
    const world = joinedWorld();
    const retry = vi.fn();
    world["scheduleDirtyChunkProcessing"] = retry;
    const pipeline = world.meshPipeline;
    const key = "0,0:1";
    pipeline.onVoxelChange(0, 0, 1);
    const first = pipeline.startJob(key);
    pipeline.onVoxelChange(0, 0, 1);
    expect(pipeline.shouldStartJob(key)).toBe(false);
    world["applyMeshResult"](0, 0, 1, [], 0, first);
    expect(pipeline.hasDisplayed(key)).toBe(false);
    expect(pipeline.shouldStartJob(key)).toBe(true);
    expect(retry).toHaveBeenCalledTimes(1);
    pipeline.remove(0, 0);
    world["applyMeshResult"](0, 0, 1, [], 0, first);
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("wakes a deferred mesh once if its neighbour never answers", () => {
    for (const requested of [true, false]) {
      const world = joinedWorld();
      const retry = vi.fn();
      world["scheduleDirtyChunkProcessing"] = retry;
      now = 0;
      if (requested) world.chunkPipeline.markRequested([0, 1]);
      else
        world.chunkPipeline.markProcessing([0, 1], "load", {
          x: 0,
          z: 1,
          id: "north",
          meshes: [],
          voxels: new Uint32Array(),
          lights: new Uint32Array(),
        });
      world.meshPipeline.onVoxelChange(0, 0, 1);
      const ready = () => world["isSectionMeshable"](0, 0);
      expect(ready()).toBe(false);
      now = 999;
      world["sweepStuckMeshJobs"]();
      expect(ready()).toBe(false);
      expect(retry).not.toHaveBeenCalled();
      now = 1000;
      world["sweepStuckMeshJobs"]();
      expect(ready()).toBe(true);
      now = 2000;
      world["sweepStuckMeshJobs"]();
      expect(retry).toHaveBeenCalledTimes(1);
    }
  });

  const residentWorld = (
    indexedChunkLookups: boolean,
    radius: number,
    corridor = true,
  ) => {
    const world = new World({
      indexedChunkLookups,
      streamCorridor: corridor ? { minSpeed: 20, halfWidth: 2 } : undefined,
      maxChunkRequestsPerUpdate: 300,
      minChunk: [-20, -20],
      maxChunk: [20, 20],
    });
    world.isInitialized = true;
    world.renderRadius = radius;
    const pipe = world.chunkPipeline;
    const add = (coords: Coords2) =>
      pipe.markLoaded(
        coords,
        new Chunk("block", coords, {
          size: 16,
          maxHeight: 32,
          subChunks: 2,
          maxLightLevel: 15,
        }),
      );
    return { world, pipe, add };
  };

  it("reuses a full stationary disc and still requests a hole after eviction", () => {
    const { world, pipe, add } = residentWorld(true, 1, false);
    const sweep = () => internals(world).maintainChunks([0, 0]);
    const ask = () => world["requestChunks"]([0, 0], new Vector3(1, 0, 0));
    const visits = vi.spyOn(pipe, "forEachLoaded");
    const stages = vi.spyOn(pipe, "getStage");
    add([0, 0]);
    add([1, 0]);
    add([-1, 0]);
    add([0, 1]);
    add([0, -1]);
    sweep();
    ask();
    stages.mockClear();
    sweep();
    ask();
    expect(visits).toHaveBeenCalledTimes(1);
    expect(stages).not.toHaveBeenCalled();
    pipe.remove("-1|0");
    ask();
    expect(pipe.isInStage("-1|0", "requested")).toBe(true);
  });

  it.each([false, true])(
    "slices teleport teardown and rechecks the return trip (corridor %s)",
    (corridor) => {
      const { world, pipe, add } = residentWorld(true, 2, corridor);
      world["isTicking"] = true;
      world.options.maxProcessesPerUpdate = 2;
      world.options.meshApplyBudgetMs = 1;
      world.on("chunk-unloaded", () => {
        now += 0.6;
      });
      for (let x = -2; x <= 2; x++) add([x, 0]);
      const sweep = (x: number) => internals(world).maintainChunks([x, 0]);
      sweep(15);
      expect(unloaded(world)).toEqual([
        [-2, 0],
        [-1, 0],
      ]);
      expect(pipe.loadedCount).toBe(3);
      sweep(15);
      expect(pipe.loadedCount).toBe(1);
      add([15, 0]);
      // Return before the last column is retired. It is still subscribed.
      sweep(0);
      expect(pipe.isInStage("2|0", "loaded")).toBe(true);
      expect(unloaded(world)).toEqual([
        [-2, 0],
        [-1, 0],
        [0, 0],
        [1, 0],
        [15, 0],
      ]);
      sweep(15);
      sweep(15);
      expect(pipe.loadedCount).toBe(0);
      expect(unloaded(world).filter(([x]) => x === 2)).toHaveLength(1);
    },
  );

  it("only skips stable loaded columns, invalidating on movement, eviction, radius and late arrivals", () => {
    const { world, pipe, add } = residentWorld(false, 2);
    const direction = new Vector3(1, 0, 0);
    const ask = (x = 0) => world["requestChunks"]([x, 0], direction);
    const sweep = (x = 0) => internals(world).maintainChunks([x, 0]);
    const visits = vi.spyOn(pipe, "forEachLoaded");
    const stages = vi.spyOn(pipe, "getStage");
    add([0, 0]);
    add([-2, 0]);
    sweep();
    ask();
    expect(stages).toHaveBeenCalledWith("0|0");
    stages.mockClear();
    sweep();
    ask();
    expect(stages).not.toHaveBeenCalledWith("0|0");
    expect(stages).toHaveBeenCalledWith("1|0");
    expect(visits).toHaveBeenCalledTimes(1);

    // The pipeline can forget data between two frames at the same position.
    pipe.remove("0|0");
    ask();
    expect(pipe.isInStage("0|0", "requested")).toBe(true);
    add([0, 0]);
    ask();
    ask(1);
    expect(pipe.isInStage("3|0", "requested")).toBe(true);
    sweep(1);
    expect(unloaded(world)).toContainEqual([-2, 0]);
    // A late arrival still needs immediate eviction.
    add([-5, 0]);
    sweep(1);
    expect(unloaded(world)).toContainEqual([-5, 0]);
    add([3, 0]);
    sweep(1);
    sweep(1);
    world.renderRadius = 1;
    sweep(1);
    expect(unloaded(world)).toContainEqual([3, 0]);
    ask(1);
    now = 7000;
    ask(1);
    expect(pipe.getTiming("1|0")?.requestedAt).toBe(now);
    // Return west. A previously loaded cell is requested anew.
    world.renderRadius = 2;
    ask();
    expect(pipe.isInStage("-2|0", "requested")).toBe(true);
  });

  it("reuses pending addresses but sees requests abandoned between frames", () => {
    const { world, pipe } = residentWorld(true, 2);
    const ask = (x: number, z: number) =>
      world["requestChunks"]([x, z], new Vector3(1, 0, 0));
    ask(0, -1);
    const key = vi.spyOn(ChunkUtils, "getChunkName");
    const stage = vi.spyOn(pipe, "getStage");
    try {
      ask(0, -1);
      expect(stage).toHaveBeenCalledWith("0|-2");
      expect(key).not.toHaveBeenCalled();
      pipe.remove("0|-2");
      ask(0, -1);
      expect(pipe.getStage("0|-2")).toBe("requested");
      stage.mockClear();
      ask(1, 2);
      expect(stage).toHaveBeenCalledWith("1|4");
      expect(stage).not.toHaveBeenCalledWith("0|-2");
      world.renderRadius = 1;
      stage.mockClear();
      ask(1, 2);
      expect(stage).toHaveBeenCalledWith("1|3");
      expect(stage).not.toHaveBeenCalledWith("1|4");
    } finally {
      key.mockRestore();
      stage.mockRestore();
    }
  });

  it("seeds indexed residents once and preserves retries and rejoin", () => {
    const { world, pipe, add } = residentWorld(true, 1);
    const ask = () => world["requestChunks"]([-2, 1], new Vector3(1, 0, 0));
    const numeric = vi.spyOn(pipe, "getLoadedByCoords");
    const stages = vi.spyOn(pipe, "getStage");
    add([-2, 1]);
    ask();
    expect(numeric).toHaveBeenCalledWith(-2, 1);
    expect(stages).not.toHaveBeenCalledWith("-2|1");
    expect(stages).toHaveBeenCalledWith("-1|1");

    // One late arrival need not invalidate loaded neighbours or double
    // the lookups on still-pending addresses.
    numeric.mockClear();
    stages.mockClear();
    add([-3, 1]);
    now = 7000;
    ask();
    expect(numeric).not.toHaveBeenCalled();
    expect(stages).not.toHaveBeenCalledWith("-2|1");
    expect(pipe.getTiming("-1|1")?.requestedAt).toBe(now);
    stages.mockClear();
    ask();
    expect(stages).not.toHaveBeenCalledWith("-3|1");

    world.packets.length = 0;
    world["resyncChunkStagesAfterRejoin"]();
    ask();
    expect(world.packets).toMatchObject([
      {
        type: "LOAD",
        json: {
          chunks: expect.arrayContaining([
            [-2, 1],
            [-3, 1],
          ]),
        },
      },
    ]);
    expect(pipe.getStage("-2|1")).toBe("loaded");
    pipe.remove("-2|1");
    ask();
    expect(pipe.getStage("-2|1")).toBe("requested");
    expect(numeric).toHaveBeenCalledWith(-3, 1);
  });

  it("limits a discontinuous arrival without starving retries, the join, or the next still frame", () => {
    for (const [enabled, joined, x] of [
      [true, true, 0.05],
      [true, false, 1],
      [true, true, 0],
      [false, true, 1],
    ] as const) {
      const world = new World({
        streamCorridor: {
          minSpeed: 17,
          halfWidth: 2.5,
          betweenFrames: true,
          aimOnArrival: enabled,
        },
        maxChunkRequestsPerUpdate: 300,
        minChunk: [-20, -20],
        maxChunk: [20, 20],
      });
      world.isInitialized = true;
      world.renderRadius = 9;
      world["hasSpawnWindow"] = joined;
      world["meshView"].arrival = true;
      const c = world["streamCorridor"];
      assert(c);
      now = 0;
      c.sample(0, 0, now, 16);
      world.chunkPipeline.markRequested([0, 8]);
      c.sample(128, 0, (now += 6000), 16);
      const stage = (dx: number, dz: number) =>
        world.chunkPipeline.getStage(ChunkUtils.getChunkName([dx, dz]));
      const request = () =>
        world["requestChunks"]([0, 0], new Vector3(x, -1, 0));
      request();
      const narrow = enabled && joined && x > 0;
      expect(stage(-8, 0)).toBe(narrow ? null : "requested");
      expect(stage(7, 3)).toBe(narrow ? null : "requested");
      expect(stage(9, 0)).toBe("requested");
      expect(stage(1, -3)).toBe("requested");
      expect(world.chunkPipeline.getTiming("0|8")?.requestedAt).toBe(now);
      expect(c.direction).toBeUndefined();
      world["meshView"].arrival = false;
      request();
      expect(stage(-8, 0)).toBe("requested");
    }
  });

  it("keeps an off-axis retry eligible when nearer columns fill the batch", () => {
    const world = new World({
      streamCorridor: { minSpeed: 18, halfWidth: 2.5, frontierIntervalMs: 80 },
      maxChunkRequestsPerUpdate: 12,
      minChunk: [-20, -20],
      maxChunk: [20, 20],
    });
    world.isInitialized = true;
    world.renderRadius = 9;
    now = 0;
    world.chunkPipeline.markRequested([0, 9]);
    const corridor = world["streamCorridor"]!;
    corridor.sample(0, 0, (now += 6000), 16);
    corridor.sample(6, 0, (now += 160), 16);
    vi.spyOn(world["farTerrain"], "drawsColumn").mockReturnValue(true);
    const request = () => world["requestChunks"]([0, 0], new Vector3(1, 0, 0));
    request();
    expect(world.chunkPipeline.getTiming("0|9")?.requestedAt).toBe(0);
    // Exhaust the immediate disc without releasing another frontier slot.
    for (let i = 0; i < 6; i++) request();
    expect(world.chunkPipeline.getTiming("0|9")?.requestedAt).toBe(now);
    expect(world.chunkPipeline.getStage("0|8")).toBeNull();
  });

  it("paces only new outer columns already drawn across a turn", () => {
    const world = new World({
      streamCorridor: { minSpeed: 18, halfWidth: 2.5, frontierIntervalMs: 80 },
      maxChunkRequestsPerUpdate: 300,
      minChunk: [-20, -20],
      maxChunk: [20, 20],
    });
    world.isInitialized = true;
    world.renderRadius = 9;
    now = 0;
    world.chunkPipeline.markRequested([0, 9]);
    const c = world["streamCorridor"];
    assert(c);
    c.sample(0, 0, (now += 6000), 16);
    c.sample(6, 0, (now += 160), 16);
    c.sample(6, 6, (now += 160), 16);
    const stage = (x: number, z: number) =>
      world.chunkPipeline.getStage(ChunkUtils.getChunkName([x, z]));
    vi.spyOn(world["farTerrain"], "drawsColumn").mockImplementation(
      (x, z) => x !== 1 || z !== 8,
    );
    const request = () => world["requestChunks"]([0, 0], new Vector3(0, 0, 1));
    const outer = () => {
      let n = 0;
      for (let x = -2; x <= 2; x++)
        for (let z = 1; z <= 9; z++)
          if (x * x + z * z > 16 && stage(x, z) === "requested") n++;
      return n;
    };
    request();
    expect(world.chunkPipeline.getTiming("0|9")?.requestedAt).toBe(now);
    expect(stage(0, 4)).toBe("requested");
    expect(stage(1, 8)).toBe("requested");
    expect(stage(0, 8)).toBeNull();
    expect(outer()).toBe(7);
    now += 79;
    request();
    expect(outer()).toBe(7);
    now++;
    request();
    expect(outer()).toBe(12);
    c.sample(6, 6, (now += 80), 16);
    request();
    expect(stage(0, 8)).toBe("requested");
  });

  it("drains covered flanks after braking without delaying retries or open ground", () => {
    const world = new World({
      streamCorridor: {
        minSpeed: 18,
        halfWidth: 2.5,
        frontierIntervalMs: 32,
        frontierBatchSize: 2,
        paceAfterStop: true,
      },
      maxChunkRequestsPerUpdate: 300,
      minChunk: [-20, -20],
      maxChunk: [20, 20],
    });
    world.isInitialized = true;
    world.renderRadius = 9;
    now = 0;
    world.chunkPipeline.markRequested([0, 9]);
    const c = world["streamCorridor"]!;
    c.sample(0, 0, (now += 6000), 16);
    c.sample(6, 0, (now += 160), 16);
    c.sample(6, 0, (now += 607), 16);
    vi.spyOn(world["farTerrain"], "drawsColumn").mockImplementation(
      (x, z) => x !== 1 || z !== 8,
    );
    const stage = (x: number, z: number) =>
      world.chunkPipeline.getStage(ChunkUtils.getChunkName([x, z]));
    const request = () => world["requestChunks"]([0, 0], new Vector3(0, 0, 1));
    const covered = () => {
      let count = 0;
      for (let x = -9; x <= 9; x++)
        for (let z = -9; z <= 9; z++)
          if (x * x + z * z > 16 && stage(x, z) === "requested") count++;
      return count;
    };
    request();
    expect(world.chunkPipeline.getTiming("0|9")?.requestedAt).toBe(now);
    expect(stage(0, -4)).toBe("requested");
    expect(stage(1, 8)).toBe("requested");
    expect(covered()).toBe(4);
    expect(stage(-8, 0)).toBeNull();
    now += 31;
    request();
    expect(covered()).toBe(4);
    now++;
    request();
    expect(covered()).toBe(6);
    for (let pass = 0; pass < 110 && c.immediateRadiusSquared === 16; pass++) {
      now += 32;
      c.sample(6, 0, now, 16);
      request();
    }
    expect(covered()).toBe(204);
    expect(stage(-8, 0)).toBe("requested");
    expect(c.immediateRadiusSquared).toBe(Infinity);
  });

  it("defers new side columns, retries lost ones and fills the disc on stop", () => {
    const world = new World({
      streamCorridor: { minSpeed: 20, halfWidth: 2 },
      maxChunkRequestsPerUpdate: 200,
      minChunk: [-20, -20],
      maxChunk: [20, 20],
    });
    world.isInitialized = true;
    world.renderRadius = 6;
    world.chunkPipeline.markRequested([0, 4]);
    now = 6000;
    const corridor = world["streamCorridor"];
    assert(corridor);
    corridor.sample(0, 0, now, 16);
    corridor.sample(6, 0, (now += 200), 16);
    const request = () => world["requestChunks"]([0, 0], new Vector3(0, 0, -1));
    request();
    const pending = (x: number, z: number) =>
      world.chunkPipeline.getStage(ChunkUtils.getChunkName([x, z]));
    expect(pending(6, 0)).toBe("requested");
    expect(pending(0, -6)).toBeNull();
    expect(pending(0, -2)).toBe("requested");
    expect(world.chunkPipeline.getTiming("0|4")?.requestedAt).toBe(now);
    corridor.sample(6, 0, (now += 200), 16);
    request();
    expect(pending(0, -6)).toBe("requested");
  });
});

describe("client physics clock", () => {
  it("bounds a hitch only on opt-in and carries no surplus into the next frame", () => {
    const world = joinedWorld();
    const iterateBody = vi.fn();
    const body = { getPosition: () => [1, 1, 1] };
    Object.assign(world, {
      physics: { bodies: new Set([body]), iterateBody },
      getChunkByPosition: () => ({ isReady: true }),
    });
    world.options.gravity = [0, -16, 0];
    const { updatePhysics } = internals(world);
    updatePhysics(0.7);
    world.options.maxPhysicsStepSeconds = 0.1;
    updatePhysics(0.7);
    updatePhysics(1 / 120);
    world.options.maxPhysicsStepSeconds = 0;
    updatePhysics(0.7);
    expect(iterateBody.mock.calls.map(([, dt]) => dt)).toEqual([
      0.7,
      0.1,
      1 / 120,
      0.7,
    ]);
  });
});

describe("World requests past the render radius", () => {
  // Render radius 6, so the delete radius is 6.6: (6, 1) lies 6.08 chunks
  // out, between the two.
  const between: Coords2 = [6, 1];

  it("releases a request lost between the render and delete radii", () => {
    const world = joinedWorld();
    world.chunkPipeline.markRequested(between);

    now = 6000;
    internals(world).maintainChunks([0, 0]);

    expect(
      world.chunkPipeline.getStage(ChunkUtils.getChunkName(between)),
    ).toBeNull();
    expect(unloaded(world)).toContainEqual(between);
  });

  it("keeps a request there that may still be answered", () => {
    const world = joinedWorld();
    world.chunkPipeline.markRequested(between);

    now = 1000;
    internals(world).maintainChunks([0, 0]);

    expect(world.chunkPipeline.getStage(ChunkUtils.getChunkName(between))).toBe(
      "requested",
    );
    expect(unloaded(world)).toEqual([]);
  });

  it("leaves a lost request inside the render radius to be asked again", () => {
    const world = joinedWorld();
    world.chunkPipeline.markRequested([2, 1]);

    now = 6000;
    internals(world).maintainChunks([0, 0]);

    expect(world.chunkPipeline.getStage(ChunkUtils.getChunkName([2, 1]))).toBe(
      "requested",
    );
  });
});

describe("World rejoin INIT", () => {
  type Sign = { text: string };

  const handshake = (entities: EntityProtocol<unknown>[]): MessageProtocol =>
    ({
      type: "INIT",
      json: {
        id: "client",
        blocks: {},
        items: [],
        options: { chunkSize: 16, maxHeight: 256, subChunks: 8 },
      },
      entities,
    }) as unknown as MessageProtocol;

  const sign = (
    id: string,
    voxel: [number, number, number],
    text: string,
  ): EntityProtocol<unknown> => ({
    id,
    type: "block::sign",
    operation: "UPDATE",
    metadata: { voxel, json: { text } },
  });

  /** A world that joined once and has since been told of two signs. */
  const worldWithSigns = () => {
    const world = new World<Sign>({});
    world.onMessage(handshake([]));
    world.isInitialized = true;
    world.registry.blocksByName.set("sign", { faces: [] } as unknown as Block);
    world.onMessage({
      type: "ENTITY",
      entities: [
        sign("a", [1, 2, 3], "before the drop"),
        sign("b", [4, 5, 6], "removed while away"),
      ],
    } as unknown as MessageProtocol);
    return world;
  };

  it("applies the block entities it carries and drops the ones it no longer has", () => {
    const world = worldWithSigns();
    const updates: BlockEntityUpdateData<Sign>[] = [];
    world.addBlockEntityUpdateListener((update) => updates.push(update));

    world.onMessage(handshake([sign("a", [1, 2, 3], "changed while away")]));

    expect(world.getBlockEntityDataAt(1, 2, 3)).toEqual({
      text: "changed while away",
    });
    expect(world.getBlockEntityDataAt(4, 5, 6)).toBeNull();
    expect(updates).toContainEqual(
      expect.objectContaining({ operation: "DELETE", voxel: [4, 5, 6] }),
    );
  });

  it("still leaves a first join's block entities to initialize", () => {
    const world = new World<Sign>({});

    world.onMessage(handshake([sign("a", [1, 2, 3], "at the join")]));

    world.isInitialized = true;
    expect(world.getBlockEntityDataAt(1, 2, 3)).toBeNull();
  });
});
