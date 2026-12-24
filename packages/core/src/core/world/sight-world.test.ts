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
// The real walk, answering a moment later as a worker does.
vi.mock("./workers/sight-worker.ts?worker&inline", async () => {
  const { SightJobs } = await import("./workers/sight-worker");
  return {
    default: class extends EventTarget {
      private readonly jobs = new SightJobs();

      postMessage(job: Parameters<typeof this.jobs.run>[0]) {
        const data = this.jobs.run(structuredClone(job));
        queueMicrotask(() =>
          this.dispatchEvent(new MessageEvent("message", { data })),
        );
      }

      terminate() {}
    },
  };
});

import {
  type BatchedMesh,
  type Camera,
  Group,
  type Mesh,
  OrthographicCamera,
  PerspectiveCamera,
  type Vector2,
} from "three/webgpu";

import type { Coords3 } from "../../types";

import { Chunk } from "./chunk";
import { markShadowView, OUT_OF_SIGHT_LAYER } from "./shadow-casters";
import type { SectionSight } from "./sight-field";
import type { WorldClientOptions } from "./world-options";

import { World } from "./index";

const SHAPE = { chunkSize: 16, maxHeight: 64, subChunks: 2 };
const ROWS = SHAPE.maxHeight / SHAPE.subChunks;

const block = (id: number, name: string, extra: Record<string, unknown>) => ({
  id,
  name,
  faces: [
    {
      name: "py",
      independent: false,
      isolated: false,
      textureGroup: null,
      dir: [0, 1, 0],
      corners: [],
      range: { startU: 0, endU: 1, startV: 0, endV: 1 },
    },
  ],
  aabbs: [{ minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 }],
  isDynamic: false,
  isFluid: false,
  isSeeThrough: false,
  transparentStandalone: false,
  isOpaque: true,
  isTransparent: [false, false, false, false, false, false],
  ...extra,
});

type IsSolid = (x: number, y: number, z: number) => boolean;

/** Two rooms side by side in solid ground. */
const twoRooms: IsSolid = (x, y, z) => {
  const isInside = y >= 8 && y <= 13 && z >= 4 && z <= 11;
  return !(isInside && ((x >= -14 && x <= -2) || (x >= 4 && x <= 14)));
};

/** What the mesher reports of a section: its solid blocks, and shapes in
 * every cell that holds both something solid and something open. */
function sightOf(
  cx: number,
  cz: number,
  level: number,
  isSolid: IsSolid,
): SectionSight {
  const size = SHAPE.chunkSize;
  const solids = new Uint32Array(size * size);
  const across = size / 4 + 2;
  const footprint = new Uint32Array(across * across * 1);
  const open = new Set<string>();
  for (let x = 0; x < size; x++) {
    for (let z = 0; z < size; z++) {
      for (let y = 0; y < ROWS; y++) {
        const cell = [x >> 2, y >> 2, z >> 2] as const;
        if (isSolid(cx * size + x, level * ROWS + y, cz * size + z)) {
          solids[x * size + z] |= 1 << y;
        } else {
          open.add(cell.join());
        }
      }
    }
  }
  for (const cell of open) {
    const [x, y, z] = cell.split(",").map(Number);
    footprint[(x + 1) * across + z + 1] |= 1 << (y + 1);
  }
  return { solids, footprint };
}

let now = 5000;

async function roomyWorld(options: Partial<WorldClientOptions> = {}) {
  const world = new World({
    regionArenas: null,
    isCullingChunksBySight: true,
    ...options,
  });
  world.onMessage({
    type: "INIT",
    json: {
      blocks: {
        Air: block(0, "Air", { isEmpty: true, aabbs: [], faces: [] }),
        Stone: block(1, "Stone", {}),
        Gate: block(2, "Gate", { isAnimated: true, isOpaque: false }),
      },
      items: [],
      options: SHAPE,
      stats: { time: 0 },
      registryDigest: "0123456789abcdef0123456789abcdef-1",
    },
  } as never);
  await world.initialize();
  for (let cx = -1; cx <= 1; cx++) {
    for (let cz = -1; cz <= 1; cz++) {
      const chunk = new Chunk(`${cx},${cz}`, [cx, cz], {
        size: SHAPE.chunkSize,
        maxHeight: SHAPE.maxHeight,
        maxLightLevel: 15,
        subChunks: SHAPE.subChunks,
      });
      world.chunkPipeline.markLoaded([cx, cz], chunk);
      for (let level = 0; level < SHAPE.subChunks; level++) {
        mesh(world, cx, cz, level, twoRooms);
      }
    }
  }
  const camera = new PerspectiveCamera(75, 16 / 9, 0.1, 500);
  camera.position.set(-8.3, 9.3, 7.3);
  /** What the renderer does before it draws the world. */
  const draw = (view: Camera = camera) => {
    view.updateMatrixWorld();
    const renderer = { getDrawingBufferSize: (size: Vector2) => size };
    world.onBeforeRender(
      ...([renderer, world, view, null] as unknown as Parameters<
        World["onBeforeRender"]
      >),
    );
  };
  /** Frames, until the walk has answered for where the camera stands. */
  const frames = async (count = 3) => {
    for (let n = 0; n < count; n++) {
      now += 600;
      draw();
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };
  return { world, camera, frames, draw };
}

const quad = (voxel: number) => ({
  voxel,
  positions: new Float32Array([0, 1, 0, 1, 1, 0, 1, 1, 1, 0, 1, 1]),
  uvs: new Float32Array(8),
  lights: new Uint32Array(4),
  indices: new Uint32Array([0, 2, 1, 2, 0, 3]),
});

function mesh(
  world: World,
  cx: number,
  cz: number,
  level: number,
  isSolid: IsSolid,
) {
  world["applyMeshResult"](cx, cz, level, [quad(1)], 0, undefined, {
    sight: sightOf(cx, cz, level, isSolid),
  });
}

const meshOf = (world: World, cx: number, cz: number, level: number): Mesh => {
  const [first] = world.getChunkByCoords(cx, cz)?.meshes.get(level) ?? [];
  if (!first) throw new Error(`no mesh at ${cx},${cz} level ${level}`);
  return first;
};

beforeEach(() => {
  now = 5000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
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

describe("isCullingChunksBySight", () => {
  it("draws the room the camera is in and leaves the next one to shadows", async () => {
    const { world, camera, frames, draw } = await roomyWorld();
    const shadows = markShadowView(new PerspectiveCamera());
    const own = () => meshOf(world, -1, 0, 0);
    const next = () => meshOf(world, 0, 0, 0);
    // Everything, until it knows better: the walls have to settle first.
    draw();
    expect(next().layers.test(camera.layers)).toBe(true);
    await frames(5);
    expect(world.sightStats).toMatchObject({ hasAnswer: true });
    expect(own().layers.test(camera.layers)).toBe(true);
    expect(next().layers.test(camera.layers)).toBe(false);
    expect(next().layers.test(shadows.layers)).toBe(true);
    expect(own().layers.test(shadows.layers)).toBe(true);
    // A camera that is told to sees it too.
    const elsewhere = new PerspectiveCamera();
    expect(next().layers.test(elsewhere.layers)).toBe(false);
    elsewhere.layers.enable(OUT_OF_SIGHT_LAYER);
    expect(next().layers.test(elsewhere.layers)).toBe(true);
    // Whichever way it looks.
    camera.rotation.y = 2;
    await frames(1);
    expect(next().layers.test(camera.layers)).toBe(false);
    // The same question for whatever else stands there.
    expect(world.isBoxInSight([7, 9, 7], [8, 10, 8])).toBe(false);
    expect(world.isBoxInSight([-6, 9, 7], [-5, 10, 8])).toBe(true);
    // A shadow view, or another that sees all, asks nothing of its own.
    const { asked } = world.sightStats ?? { asked: -1 };
    draw(shadows);
    draw(elsewhere);
    expect(world.sightStats).toMatchObject({ asked, hasAnswer: true });
    expect(next().layers.test(camera.layers)).toBe(false);
  });

  it("goes by the camera that draws, wherever the host has moved it", async () => {
    const { world, camera, frames, draw } = await roomyWorld();
    await frames(5);
    // A lens on the other room, for one shot: no answer from there yet.
    camera.position.set(9.5, 9.5, 7.5);
    draw();
    expect(meshOf(world, 0, 0, 0).layers.test(camera.layers)).toBe(true);
    expect(meshOf(world, -1, 0, 0).layers.test(camera.layers)).toBe(true);
    await frames(3);
    expect(meshOf(world, 0, 0, 0).layers.test(camera.layers)).toBe(true);
    expect(meshOf(world, -1, 0, 0).layers.test(camera.layers)).toBe(false);
    // Back again: known, so the same frame has it right.
    camera.position.set(-8.3, 9.3, 7.3);
    draw();
    expect(meshOf(world, 0, 0, 0).layers.test(camera.layers)).toBe(false);
    expect(meshOf(world, -1, 0, 0).layers.test(camera.layers)).toBe(true);
  });

  it("puts a section meshed again out of sight before it is drawn", async () => {
    const { world, camera, frames, draw } = await roomyWorld();
    await frames(5);
    const before = meshOf(world, 0, 0, 0);
    mesh(world, 0, 0, 0, twoRooms);
    const after = meshOf(world, 0, 0, 0);
    expect(after).not.toBe(before);
    draw();
    expect(after.layers.test(camera.layers)).toBe(false);
  });

  it("keeps drawing a block that moves: its section reports where it rests", async () => {
    const { world, camera, frames } = await roomyWorld();
    const sight = sightOf(0, 0, 0, twoRooms);
    const parts = [1, 2].map((voxel) => ({
      ...quad(voxel),
      ...(voxel === 2 && { at: [7, 8, 7] as [number, number, number] }),
    }));
    world["applyMeshResult"](0, 0, 0, parts, 0, undefined, { sight });
    await frames(5);
    const [stone, gate] = world.getChunkByCoords(0, 0)?.meshes.get(0) ?? [];
    expect(stone.layers.test(camera.layers)).toBe(false);
    expect(gate.layers.test(camera.layers)).toBe(true);
  });

  it("shows the next room in the frame a door opens to it", async () => {
    const { world, camera, frames, draw } = await roomyWorld();
    await frames(5);
    const isDoor: IsSolid = (x, y, z) =>
      twoRooms(x, y, z) && !(x >= -1 && x <= 3 && y <= 10 && y >= 8 && z === 7);
    mesh(world, -1, 0, 0, isDoor);
    mesh(world, 0, 0, 0, isDoor);
    draw();
    expect(meshOf(world, 0, 0, 0).layers.test(camera.layers)).toBe(true);
    await frames(3);
    expect(world.sightStats).toMatchObject({ hasAnswer: true });
    // In sight now, through the door; what is under both rooms is not.
    expect(meshOf(world, 0, 0, 0).layers.test(camera.layers)).toBe(true);
    expect(world.isBoxInSight([10, 9, 7], [11, 10, 8])).toBe(true);
    expect(world.isBoxInSight([10, 2, 7], [11, 3, 8])).toBe(false);
  });

  it("takes a game's own object out while its box is behind a wall", async () => {
    const { world, camera, frames, draw } = await roomyWorld();
    await frames(5);
    const npc = new Group();
    const body = new Group();
    const label = new Group();
    label.layers.set(11);
    npc.add(body, label);
    world.add(npc);
    const isDrawn = () =>
      [npc, body].map((part) => part.layers.test(camera.layers));
    // Next door, then beside the camera, then next door again.
    expect(world.cullBySight(npc, [7, 8, 7], [8, 10, 8])).toBe(false);
    expect(isDrawn()).toEqual([false, false]);
    expect(body.layers.isEnabled(OUT_OF_SIGHT_LAYER)).toBe(true);
    expect(world.cullBySight(npc, [-7, 8, 7], [-6, 10, 8])).toBe(true);
    expect(isDrawn()).toEqual([true, true]);
    // The box is taken as it is now, whatever the game does with it later.
    const min: Coords3 = [7, 8, 7];
    const max: Coords3 = [8, 10, 8];
    world.cullBySight(npc, min, max);
    min.fill(400);
    max.fill(400);
    draw();
    expect(isDrawn()).toEqual([false, false]);
    // The camera cuts to that room: there in the same frame, before the
    // game has asked again.
    camera.position.set(9.5, 9.5, 7.5);
    draw();
    expect(isDrawn()).toEqual([true, true]);
    // A label over the scene kept its own layer through all of it.
    expect(label.layers.mask).toBe(1 << 11);
    camera.position.set(-8.3, 9.3, 7.3);
    draw();
    world.cullBySight(npc, [7, 8, 7], [8, 10, 8]);
    // Without the option everything is in sight again.
    world.options.isCullingChunksBySight = false;
    draw();
    expect(isDrawn()).toEqual([true, true]);
    expect(world.cullBySight(npc, [7, 8, 7], [8, 10, 8])).toBe(true);
    expect(isDrawn()).toEqual([true, true]);
  });

  it("says when a picture is about to be drawn, and not of a shadow map", async () => {
    const { world, camera, draw } = await roomyWorld({
      isCullingChunksBySight: false,
    });
    const seen: Camera[] = [];
    const stop = world.addViewListener((view) => seen.push(view));
    const elsewhere = new PerspectiveCamera();
    elsewhere.layers.enable(OUT_OF_SIGHT_LAYER);
    draw();
    draw(markShadowView(new PerspectiveCamera()));
    draw(elsewhere);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(camera);
    stop();
    draw();
    expect(seen).toHaveLength(1);
  });

  it("can be flipped while the world runs", async () => {
    const { world, camera, frames } = await roomyWorld();
    await frames(5);
    const next = meshOf(world, 0, 0, 0);
    expect(next.layers.test(camera.layers)).toBe(false);
    world.options.isCullingChunksBySight = false;
    await frames(1);
    expect(next.layers.test(camera.layers)).toBe(true);
    expect(world.isBoxInSight([7, 9, 7], [8, 10, 8])).toBe(true);
    world.options.isCullingChunksBySight = true;
    await frames(1);
    expect(next.layers.test(camera.layers)).toBe(false);
  });

  it("does the same for sections batched in pages", async () => {
    const { world, camera, frames, draw } = await roomyWorld({
      regionArenas: {
        culling: "cpu",
        regionSizeInChunks: 32,
        pageVertexCapacity: 1 << 12,
        slotSlack: 1.1,
        indexPerVertexRatio: 1.5,
      },
    });
    const arenas = world["arenaSets"].get("shared-opaque");
    const pages = world.children.filter((c) => c.userData.isChunkRegionArena);
    expect(pages).toHaveLength(1);
    expect(arenas?.stats.sections).toBe(18);
    const page = pages[0] as BatchedMesh;
    /** The sections the page draws for a view of the whole world. */
    const drawn = (layers = camera.layers) => {
      const view = new OrthographicCamera(-99, 99, 99, -99, -99, 99);
      view.layers.mask = layers.mask;
      view.updateMatrixWorld(true);
      const state = page as unknown as {
        _multiDrawCount: number;
        _indirectTexture: { image: { data: Uint32Array } };
        _updateDrawParameters(...args: unknown[]): void;
      };
      state._updateDrawParameters(view, page.geometry, page.material, "merged");
      const slots = (arenas as unknown as { sections: typeof slotMap })
        .sections;
      const ids = state._indirectTexture.image.data;
      const shown = new Set(ids.slice(0, state._multiDrawCount));
      return [...slots].flatMap(([key, { instanceId }]) =>
        shown.has(instanceId) ? [key] : [],
      );
    };
    const slotMap = new Map<string, { instanceId: number }>();
    draw();
    expect(drawn()).toHaveLength(18);
    await frames(5);
    expect(drawn()).toContain("-1,0,0");
    expect(drawn()).not.toContain("0,0,0");
    expect(drawn(markShadowView(new PerspectiveCamera()).layers)).toHaveLength(
      18,
    );
    // Meshed again, in its own slot: right by the time it is drawn.
    mesh(world, 0, 0, 0, twoRooms);
    draw();
    expect(drawn()).not.toContain("0,0,0");
    // And a door shows it in the frame it opens.
    const isDoor: IsSolid = (x, y, z) =>
      twoRooms(x, y, z) && !(x >= -1 && x <= 3 && y <= 10 && y >= 8 && z === 7);
    mesh(world, -1, 0, 0, isDoor);
    mesh(world, 0, 0, 0, isDoor);
    draw();
    expect(drawn()).toContain("0,0,0");
    await frames(3);
    expect(world.sightStats).toMatchObject({ hasAnswer: true });
    expect(drawn()).toContain("0,0,0");
  });

  it("asks the mesher only while it is on", async () => {
    for (const isCullingChunksBySight of [true, false]) {
      const { world, frames } = await roomyWorld({ isCullingChunksBySight });
      const chunk = world.getChunkByCoords(0, 0);
      if (!chunk) throw new Error("no chunk");
      chunk.voxels.data = new Uint32Array(16 * 16 * SHAPE.maxHeight);
      chunk.lights.data = new Uint32Array(16 * 16 * SHAPE.maxHeight);
      // An all-air section never reaches a worker, and says it is open.
      const air = await world["dispatchMeshWorker"](0, 0, 1);
      expect(air?.geometries).toEqual([]);
      expect(air?.sight).toEqual(
        isCullingChunksBySight
          ? { solids: new Uint32Array(0), footprint: new Uint32Array(0) }
          : undefined,
      );
      chunk.setRawValue(5, 5, 5, 1);
      const addJob = vi.spyOn(world["meshWorkerPool"], "addJob");
      void world["dispatchMeshWorker"](0, 0, 0);
      expect(addJob).toHaveBeenCalledTimes(1);
      const { message } = addJob.mock.calls[0][0];
      expect(message.wantsSight).toBe(
        isCullingChunksBySight ? true : undefined,
      );
      await frames(2);
      expect(world.sightStats === null).toBe(!isCullingChunksBySight);
    }
  });

  it("stays off, and says why, where the grid does not fit", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const world = new World({ isCullingChunksBySight: true });
    world.onMessage({
      type: "INIT",
      json: {
        blocks: { Air: block(0, "Air", { isEmpty: true, faces: [] }) },
        items: [],
        options: { chunkSize: 10, maxHeight: 60, subChunks: 2 },
        stats: { time: 0 },
        registryDigest: "0123456789abcdef0123456789abcdef-1",
      },
    } as never);
    await world.initialize();
    expect(world.sightStats).toBeNull();
    expect(warn.mock.calls.flat().join("\n")).toContain(
      "isCullingChunksBySight stays off",
    );
  });
});
