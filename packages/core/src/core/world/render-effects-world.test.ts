import { AABB } from "@voxelize/aabb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { SilentWorker } = vi.hoisted(() => {
  /** Takes every job and never answers: these tests run no worker. */
  class SilentWorker extends EventTarget {
    static posted: unknown[] = [];

    onmessage: unknown = null;

    postMessage(message: unknown): void {
      SilentWorker.posted.push(message);
    }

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

import {
  BackSide,
  Color,
  CustomBlending,
  DoubleSide,
  FrontSide,
  type Material,
} from "three";

import { BlockUtils } from "../../utils/block-utils";

import { BlockRotation, PY_ROTATION } from "./block";
import { Chunk } from "./chunk";
import {
  isChunkMaterial,
  setFluidMaterialSides,
  SHARED_BLENDED_MATERIAL_KEY,
  SHARED_CUTOUT_CUBE_MATERIAL_KEY,
  SHARED_CUTOUT_PLANT_MATERIAL_KEY,
  SHARED_OPAQUE_MATERIAL_KEY,
  SHARED_STANDALONE_MATERIAL_KEY,
  SHARED_TUFTS_MATERIAL_KEY,
} from "./chunk-materials";
import { ChunkRegionArenas } from "./chunk-region-arenas";
import { GpuTerrainArenas, GpuTerrainBucket } from "./gpu-terrain-bucket";
import { MeshPipeline } from "./pipelines";
import type { ChunkMaterial } from "./shading/chunk-material";
import { separatorBiasOf } from "./oit-covering";
import { defaultOrderIndependentTransparencyOptions } from "./order-independent-transparency";
import type { MeshRegistry } from "./registry";
import { WORLD_QUALITY_PRESETS } from "./render-effects";
import {
  canCutSolidTexels,
  texelPlanOf,
  type TexelClasses,
} from "./see-through-texels";
import type { AtlasTexture } from "./textures";
import type {
  ChunkRegionArenasOptions,
  WorldClientOptions,
} from "./world-options";

import { World } from "./index";

const DIGEST = "0123456789abcdef0123456789abcdef-1";

const face = (name: string) => ({
  name,
  independent: false,
  isolated: false,
  textureGroup: null,
  dir: [0, 1, 0],
  corners: [],
  range: { startU: 0, endU: 1, startV: 0, endV: 1 },
});

const block = (id: number, name: string, extra: Record<string, unknown>) => ({
  id,
  name,
  faces: [face("py")],
  aabbs: [{ minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 }],
  isDynamic: false,
  isFluid: false,
  isSeeThrough: false,
  transparentStandalone: false,
  isOpaque: true,
  isTransparent: [false, false, false, false, false, false],
  ...extra,
});

/** A registry as the network hands it over: stone, glass, leaves, ice. */
const registry = () => ({
  Air: block(0, "Air", { isEmpty: true, aabbs: [], faces: [] }),
  Stone: block(1, "Stone", {}),
  Glass: block(2, "Glass", {
    isSeeThrough: true,
    isOpaque: false,
    isTransparent: [true, true, true, true, true, true],
  }),
  Leaves: block(3, "Leaves", {
    isSeeThrough: true,
    isOpaque: false,
    isTransparent: [true, true, true, true, true, true],
    transparentStandalone: true,
    standaloneFaceDepth: 1,
    lightAttenuation: 1,
  }),
  Ice: block(4, "Ice", { occludesFluid: true }),
  // A world's see-through ice: it dims the light through it, as water does.
  "Frost Ice": block(5, "Frost Ice", {
    isSeeThrough: true,
    isOpaque: false,
    isTransparent: [true, true, true, true, true, true],
    lightAttenuation: 2,
    occludesFluid: true,
  }),
});

const TALL = { chunkSize: 16, maxHeight: 512, subChunks: 16 };
const SHORT = { chunkSize: 16, maxHeight: 256, subChunks: 4 };

/** The INIT the world sees, minus everything these tests do not read. */
const init = (
  blocks: Record<string, unknown>,
  options: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) => ({
  type: "INIT" as const,
  json: {
    blocks,
    items: [],
    options,
    stats: { time: 0 },
    registryDigest: DIGEST,
    ...extra,
  },
});

const chunkMaterials = (world: World) =>
  [...world.chunkRenderer.materials.values()].filter(isChunkMaterial);

beforeEach(() => {
  SilentWorker.posted = [];
  // A canvas whose 2D context answers every call; the atlas only needs its
  // own canvas back and pixels to read.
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

describe("every new effect off: nothing new is built or drawn", () => {
  it("a world left at its defaults builds no glass, foliage or caster program and turns no layer on", async () => {
    const world = new World({});
    world.onMessage(init(registry(), TALL) as never);
    await world.initialize();

    expect(world.renderEffects).toEqual(WORLD_QUALITY_PRESETS.low);
    const materials = chunkMaterials(world);
    expect(materials.length).toBeGreaterThan(0);
    for (const material of materials) {
      expect(material.isGlass).toBe(false);
      expect(material.isFoliage).toBe(false);
      // The program key names no new variant: the same programs as before.
      expect(material.isSmoothWater).toBe(false);
      expect(material.variantKey).not.toMatch(
        /glass|foliage|transmit|smoothWater/,
      );
    }
    // The glass panes and the translucent sun layer read as off.
    expect(world.chunkRenderer.uniforms.glassPanes.value).toBe(0);
    expect(
      world.chunkRenderer.shaderLightingUniforms.translucentShadowStrength
        .value,
    ).toBe(0);
    // No world overrides: the registry is the server's.
    expect(world.appliedBlockOverrides).toEqual([]);
    expect(world.getBlockByName("ice")?.isOpaque).toBe(true);
  });

  it("translucent foliage, switched on, builds its program on the cutouts only, and off again", async () => {
    const world = new World({ renderEffects: { foliage: true } });
    world.onMessage(init(registry(), TALL) as never);
    await world.initialize();
    const foliage = chunkMaterials(world).filter((m) => m.isFoliage);
    expect(foliage.length).toBeGreaterThan(0);
    expect(foliage.every((m) => m.kind === "cutout")).toBe(true);
    world.setRenderEffects({ foliage: false });
    expect(chunkMaterials(world).some((m) => m.isFoliage)).toBe(false);
  });
});

describe("gpuTerrainCullPadding", () => {
  it("rejects distances that could hide sections or defeat culling", () => {
    for (const gpuTerrainCullPadding of [-0.01, Infinity, NaN]) {
      expect(() => new World({ gpuTerrainCullPadding })).toThrow(
        /gpuTerrainCullPadding/,
      );
      expect(
        () => new World({ gpuTerrainShadowCullPadding: gpuTerrainCullPadding }),
      ).toThrow(/gpuTerrainShadowCullPadding/);
    }
  });
});

describe("packGpuSectionIds", () => {
  it("packs rigid uint16 draws only and keeps warmup layouts on arrival", async () => {
    const shape = { isSeeThrough: true, isOpaque: false, lightAttenuation: 0 };
    const blocks = {
      ...registry(),
      Grid: block(6, "Grid", { ...shape, transparentStandalone: true }),
      Haze: block(7, "Haze", shape),
      Pool: block(8, "Pool", { ...shape, isFluid: true }),
    };
    for (const packGpuSectionIds of [undefined, true]) {
      const world = new World({
        packGpuSectionIds,
        gpuStandaloneCutouts: ["Grid"],
        gpuBlendedBlocks: ["Haze"],
        orderIndependentTransparency:
          defaultOrderIndependentTransparencyOptions,
      });
      world.onMessage(init(blocks, SHORT) as never);
      await world.initialize();
      for (const name of [
        SHARED_OPAQUE_MATERIAL_KEY,
        SHARED_STANDALONE_MATERIAL_KEY,
        SHARED_BLENDED_MATERIAL_KEY,
        SHARED_CUTOUT_CUBE_MATERIAL_KEY,
        SHARED_CUTOUT_PLANT_MATERIAL_KEY,
        SHARED_TUFTS_MATERIAL_KEY,
        "1",
        "8",
      ]) {
        const arenas = world["makeGpuTerrain"](name, 1024);
        const packed =
          !!packGpuSectionIds &&
          (name === SHARED_OPAQUE_MATERIAL_KEY ||
            name === SHARED_STANDALONE_MATERIAL_KEY);
        const { bucket } = arenas;
        expect(bucket.packsSectionIds).toBe(packed);
        expect(bucket.mesh.geometry.hasAttribute("sectionId")).toBe(!packed);
        if (name === SHARED_OPAQUE_MATERIAL_KEY) {
          world["arenaSets"].set(name, arenas);
          const { quad } = stoneSection(world);
          for (const level of [0, 1]) {
            world["buildChunkMesh"](0, 0, { level, geometries: [quad] });
          }
          const { vertexStart } = bucket["slots"].get("0,0,1")!;
          const pos = bucket.mesh.geometry.getAttribute("position");
          expect(pos.getW(vertexStart)).toBe(packed ? 1 : 0);
          expect(bucket.mesh.geometry.hasAttribute("sectionId")).toBe(!packed);
          world["arenaSets"].delete(name);
        }
        arenas.dispose();
      }
    }
  });
});

describe("a fluid drawn from the GPU", () => {
  it("turns with the camera and keeps its program", async () => {
    const shape = { isSeeThrough: true, isOpaque: false, lightAttenuation: 0 };
    const world = new World();
    world.onMessage(
      init(
        { ...registry(), Pool: block(8, "Pool", { ...shape, isFluid: true }) },
        SHORT,
      ) as never,
    );
    await world.initialize();
    const { bucket } = world["makeGpuTerrain"]("8", 64);
    const material = bucket.mesh.material as ChunkMaterial;
    const key = material.customProgramCacheKey();
    const base = world.chunkRenderer.materials.get("8")!;
    for (const isUnder of [true, false]) {
      setFluidMaterialSides([base], isUnder, () => true);
      bucket["options"].beforeDraw!();
      expect(material.side).toBe(isUnder ? BackSide : FrontSide);
      expect(bucket.mesh.material).toBe(material);
      expect(material.customProgramCacheKey()).toBe(key);
    }
  });
});

describe("tightGpuTerrainBounds", () => {
  it("opts in rigid atlas groups and preserves fluid, wind and per-block bounds", async () => {
    const shape = { isSeeThrough: true, isOpaque: false, lightAttenuation: 0 };
    const blocks = {
      ...registry(),
      Grid: block(6, "Grid", { ...shape, transparentStandalone: true }),
      Haze: block(7, "Haze", shape),
      Pool: block(8, "Pool", { ...shape, isFluid: true }),
    };
    for (const tightGpuTerrainBounds of [undefined, true]) {
      const world = new World({
        tightGpuTerrainBounds,
        gpuStandaloneCutouts: ["Grid"],
        gpuBlendedBlocks: ["Haze"],
        orderIndependentTransparency:
          defaultOrderIndependentTransparencyOptions,
      });
      world.onMessage(init(blocks, SHORT) as never);
      await world.initialize();
      const tight = (name: string) => {
        const arenas = world["makeGpuTerrain"](name, 64);
        const enabled = arenas.bucket["options"].tightBounds;
        arenas.dispose();
        return enabled;
      };
      for (const name of [
        SHARED_OPAQUE_MATERIAL_KEY,
        SHARED_STANDALONE_MATERIAL_KEY,
        SHARED_BLENDED_MATERIAL_KEY,
      ]) {
        expect(tight(name)).toBe(!!tightGpuTerrainBounds);
      }
      world.customizeMaterial("Stone", null, {
        hooks: { key: "moving", displace: ({ restWorld }) => restWorld },
      });
      for (const name of [
        SHARED_CUTOUT_CUBE_MATERIAL_KEY,
        SHARED_CUTOUT_PLANT_MATERIAL_KEY,
        SHARED_TUFTS_MATERIAL_KEY,
        "1",
        "8",
      ]) {
        expect(tight(name)).toBe(false);
      }
    }
  });
});

function stoneSection(world: World) {
  const chunk = new Chunk("test", [0, 0], {
    size: SHORT.chunkSize,
    maxHeight: SHORT.maxHeight,
    maxLightLevel: 15,
    subChunks: SHORT.subChunks,
  });
  world.chunkPipeline.markLoaded([0, 0], chunk);
  const quad = {
    voxel: 1,
    positions: new Float32Array([0, 1, 0, 1, 1, 0, 1, 1, 1, 0, 1, 1]),
    uvs: new Float32Array(8),
    lights: new Uint32Array(4),
    indices: new Uint32Array([0, 2, 1, 2, 0, 3]),
  };
  return { chunk, quad };
}

describe("a chunk that lands before its isolated faces are painted", () => {
  /** A notice whose paper is painted voxel by voxel, in a frame of trim. */
  const load = async (faces: Record<string, unknown>[]) => {
    const world = new World({ mergeChunkGeometries: true });
    const notice = block(6, "Notice", { faces });
    world.onMessage(init({ ...registry(), Notice: notice }, SHORT) as never);
    await world.initialize();
    const { chunk, quad } = stoneSection(world);
    const land = () =>
      world["buildChunkMesh"](0, 0, {
        level: 0,
        geometries: [
          { ...quad, voxel: 6, faceName: "pz", at: [4, 1, 4] },
          { ...quad, voxel: 6 },
        ],
      });
    const drawn = () =>
      (chunk.meshes.get(0) ?? []).filter(
        (mesh) =>
          mesh.material === world.getBlockFaceMaterial(6, "pz", [4, 1, 4]),
      );
    return { land, drawn, world };
  };
  const paper = { ...face("pz"), isolated: true };

  it("draws them all the same, and the paint meets the material they wear", async () => {
    const faces = [paper, face("trim-pz"), face("trim-nz")];
    const { land, drawn, world } = await load(faces);
    land();
    expect(drawn()).toHaveLength(1);
    const worn = drawn()[0].material;
    expect(
      world.applyBlockTextureAt("Notice", "pz", new Color("red"), [4, 1, 4]),
    ).toBe(worn);
    land();
    expect(drawn()).toHaveLength(1);
  });

  it("says so when a face cannot be told from another", async () => {
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    const { land, drawn } = await load([paper, { ...paper }]);
    land();
    expect(drawn()).toHaveLength(0);
    expect(String(report.mock.calls[0]?.[0])).toMatch(/2 faces of block/);
  });
});

describe("packed voxel rays", () => {
  it("reads one word per ordinary cell, including the first rotation lookup", async () => {
    const world = new World({});
    world.onMessage(init(registry(), SHORT) as never);
    await world.initialize();
    const { chunk } = stoneSection(world);
    chunk.voxels.data = new Uint32Array(16 * 16 * SHORT.maxHeight);
    const read = vi.spyOn(chunk, "getRawValue");
    const custom = vi.spyOn(world, "getBlockAt");
    const cast = (packed: boolean) =>
      world.raycastVoxels([4.5, 1.5, 4.5], [0, 1, 0], 64, { packed });
    expect(cast(true)).toBeNull();
    expect(read).toHaveBeenCalledTimes(65);
    expect(custom).not.toHaveBeenCalled();
    chunk.setRawValue(
      4,
      41,
      4,
      BlockUtils.insertRotation(1, BlockRotation.encode(PY_ROTATION, 4)),
    );
    read.mockClear();
    const first = cast(true);
    expect(read).toHaveBeenCalledTimes(41);
    expect(first?.voxel).toEqual([4, 41, 4]);
    expect(cast(false)).toEqual(first);
    expect(custom).toHaveBeenCalledTimes(41);
    chunk.setRawValue(4, 41, 4, 0);
    expect(cast(true)).toBeNull();
  });

  it("respects overrides in empty voxels, block filters and missing columns", async () => {
    const world = new World({});
    world.onMessage(init(registry(), SHORT) as never);
    await world.initialize();
    const { chunk } = stoneSection(world);
    chunk.voxels.data = new Uint32Array(16 * 16 * SHORT.maxHeight);
    chunk.setRawValue(2, 5, 3, 2);
    chunk.setRawValue(8, 5, 3, 1);
    const cast = (
      packed: boolean,
      ignoreSeeThrough = false,
      ignoreList: number[] = [],
    ) =>
      world.raycastVoxels([-3.5, 5.5, 3.5], [1, 0, 0], 32, {
        packed,
        ignoreSeeThrough,
        ignoreList,
      });
    expect(cast(true)?.voxel).toEqual([2, 5, 3]);
    expect(cast(true, true)?.voxel).toEqual([8, 5, 3]);
    expect(cast(true, false, [1, 2])).toBeNull();
    world.setAABBOverride([1, 5, 3], [new AABB(1.75, 5, 3, 2, 6, 4)]);
    expect(cast(true)?.point).toEqual([1.75, 5.5, 3.5]);
    expect(cast(true)).toEqual(cast(false));
    world.removeAABBOverride([1, 5, 3]);
    expect(cast(true, true)).toEqual(cast(false, true));
    expect(cast(true, false, [2])).toEqual(cast(false, false, [2]));

    // A dynamic block with no static boxes still has to run its callback.
    const pane = world.getBlockById(2);
    pane.isDynamic = true;
    pane.aabbs = [];
    let closed = true;
    world.customizeBlockDynamic(2, () => ({
      aabbs: closed ? [new AABB(0.5, 0, 0, 1, 1, 1)] : [],
      faces: pane.faces,
      isTransparent: pane.isTransparent,
    }));
    expect(cast(true)?.point).toEqual([2.5, 5.5, 3.5]);
    expect(cast(true)).toEqual(cast(false));
    closed = false;
    expect(cast(true)?.voxel).toEqual([8, 5, 3]);
    expect(cast(true)).toEqual(cast(false));
  });
});

describe("reuseSectionVisibility", () => {
  it("protects an extra draw between the first upload and the next camera vote", async () => {
    for (const enabled of [false, true]) {
      const world = new World({
        regionArenas: null,
        reuseSectionVisibility: true,
        farTerrainSyncVisibility: enabled,
      });
      world.onMessage(init(registry(), SHORT) as never);
      await world.initialize();
      const { chunk, quad } = stoneSection(world);
      const hold = vi
        .spyOn(world.farTerrain, "holdFirstMesh")
        .mockReturnValue(true);
      world["prepareMeshLandings"](true);
      world["applySectionVisibility"](chunk, 15);
      for (const level of [1, 2]) {
        world["buildChunkMesh"](0, 0, { level, geometries: [quad] });
        expect(chunk.group.visible).toBe(!enabled);
        expect(chunk.meshes.get(level)![0].visible).toBe(!enabled);
      }
      expect(hold).toHaveBeenCalledTimes(enabled ? 1 : 0);
      world["prepareMeshLandings"](false);
      expect(chunk.group.visible).toBe(true);
      expect(chunk.meshes.get(1)![0].visible).toBe(true);
    }
  });

  it("holds fresh arena slots with the group and releases them together", async () => {
    const world = new World({
      gpuOpaqueBlocks: ["Stone"],
      reuseSectionVisibility: true,
      farTerrainSyncVisibility: true,
    });
    world.onMessage(init(registry(), SHORT) as never);
    await world.initialize();
    world.customizeMaterial("Stone", null, { hooks: { key: "test" } });
    const { chunk, quad } = stoneSection(world);
    vi.spyOn(world.farTerrain, "holdFirstMesh").mockReturnValue(true);
    world["prepareMeshLandings"](true);
    world["buildChunkMesh"](0, 0, { level: 0, geometries: [quad] });
    expect(chunk.sectionVisibleMask).toBe(0);
    const arenas = world["arenaSets"].get("1");
    if (!(arenas instanceof GpuTerrainArenas)) throw new Error("no GPU draw");
    const shown = vi.spyOn(arenas, "setSectionVisible");
    world["buildChunkMesh"](0, 0, { level: 1, geometries: [quad] });
    expect(shown.mock.calls).toEqual([[0, 0, 1, false]]);
    shown.mockClear();
    world["applySectionVisibility"](chunk, 3);
    expect(shown.mock.calls).toEqual([
      [0, 0, 0, true],
      [0, 0, 1, true],
    ]);
  });

  it("keeps replacement meshes hidden until the covering tile leaves", async () => {
    for (const enabled of [false, true]) {
      const world = new World({
        regionArenas: null,
        reuseSectionVisibility: enabled,
      });
      world.onMessage(init(registry(), SHORT) as never);
      await world.initialize();
      const { chunk, quad } = stoneSection(world);
      const replace = () =>
        world["buildChunkMesh"](0, 0, { level: 1, geometries: [quad] });
      replace();
      world["applySectionVisibility"](chunk, 0);
      chunk.plantsShown = chunk.tuftsShown = false;
      replace();
      const mesh = chunk.meshes.get(1)![0];
      expect(mesh.visible).toBe(!enabled);
      expect(chunk.sectionVisibleMask).toBe(enabled ? 0 : null);
      expect(chunk.plantsShown).toBe(enabled ? false : null);
      expect(chunk.tuftsShown).toBe(enabled ? false : null);
      world["applySectionVisibility"](chunk, 0);
      expect(mesh.visible).toBe(false);
      world["applySectionVisibility"](chunk, 2);
      expect(mesh.visible).toBe(true);
    }
  });

  it("installs the last mask on a fresh GPU slot and updates only the changed level", async () => {
    const world = new World({
      gpuOpaqueBlocks: ["Stone"],
      reuseSectionVisibility: true,
    });
    world.onMessage(init(registry(), SHORT) as never);
    await world.initialize();
    world.customizeMaterial("Stone", null, { hooks: { key: "test" } });
    const { chunk, quad } = stoneSection(world);
    const add = (level: number) =>
      world["buildChunkMesh"](0, 0, { level, geometries: [quad] });
    add(0);
    world["applySectionVisibility"](chunk, 1);
    const arenas = world["arenaSets"].get("1");
    if (!(arenas instanceof GpuTerrainArenas)) throw new Error("no GPU draw");
    const shown = vi.spyOn(arenas, "setSectionVisible");
    add(1);
    expect(shown.mock.calls).toEqual([[0, 0, 1, false]]);
    shown.mockClear();
    world["applySectionVisibility"](chunk, 3);
    expect(shown.mock.calls).toEqual([[0, 0, 1, true]]);
    shown.mockClear();
    world["buildChunkMesh"](0, 0, { level: 0, geometries: [] });
    world["applySectionVisibility"](chunk, 2);
    add(0);
    expect(shown.mock.calls).toEqual([[0, 0, 0, false]]);
  });
});

describe("compactGpuTerrain", () => {
  it("only requests vertex comparisons when enabled", async () => {
    for (const reuseGpuTerrainVertices of [undefined, true]) {
      const world = new World({
        compactGpuTerrain: true,
        reuseGpuTerrainVertices,
      });
      world.onMessage(init(registry(), SHORT) as never);
      await world.initialize();
      const { bucket } = world["makeGpuTerrain"](
        SHARED_OPAQUE_MATERIAL_KEY,
        1024,
      );
      expect(!!bucket["options"].reuseVertices).toBe(!!reuseGpuTerrainVertices);
    }
  });

  it("touches only the section's own draws through edits, fading and eviction", async () => {
    const world = new World({
      compactGpuTerrain: true,
      gpuOpaqueBlocks: ["Stone", "Ice"],
      reuseSectionVisibility: true,
    });
    world.onMessage(init(registry(), SHORT) as never);
    await world.initialize();
    for (const name of ["Stone", "Ice"]) {
      world.customizeMaterial(name, null, { hooks: { key: "test" } });
    }
    const { chunk, quad } = stoneSection(world);
    const replace = (level: number, ...ids: number[]) =>
      world["buildChunkMesh"](0, 0, {
        level,
        geometries: ids.map((voxel) => ({ ...quad, voxel })),
      });
    replace(0, 1);
    world["applySectionVisibility"](chunk, 1);
    const stone = world["arenaSets"].get("1");
    if (!(stone instanceof GpuTerrainArenas)) throw new Error("no stone draw");
    const clear = vi.spyOn(stone, "clearSection");
    const shown = vi.spyOn(stone, "setSectionVisible");
    const fade = vi.spyOn(stone, "setSectionReveal");

    replace(1, 4);
    const ice = world["arenaSets"].get("4");
    if (!(ice instanceof GpuTerrainArenas)) throw new Error("no ice draw");
    const iceShown = vi.spyOn(ice, "setSectionVisible");
    world["applySectionVisibility"](chunk, 3);
    world["applySectionVisibility"](chunk, 1);
    expect(iceShown.mock.calls).toEqual([
      [0, 0, 1, true],
      [0, 0, 1, false],
    ]);
    expect(world.setSectionReveal(0, 0, 1, 0.5)).toBe(true);
    expect(clear).not.toHaveBeenCalled();
    expect(shown).not.toHaveBeenCalled();
    expect(fade).not.toHaveBeenCalled();

    // The new slot inherits the last mask and pending reveal. The old
    // slot survives until the remesh that actually removes its faces.
    replace(1, 4, 1);
    expect(shown.mock.calls).toEqual([[0, 0, 1, false]]);
    expect(fade.mock.calls).toEqual([[0, 0, 1, 0.5, "0,0,1"]]);
    expect(ice.stats.sections).toBe(1);
    replace(1, 1);
    expect(ice.stats.sections).toBe(0);
    expect(stone.stats.sections).toBe(2);
    expect(clear).not.toHaveBeenCalled();
    replace(1);
    expect(clear.mock.calls).toEqual([[0, 0, 1]]);
    expect(stone.stats.sections).toBe(1);
    expect(world.setSectionReveal(0, 0, 1, 0.75)).toBe(false);
    expect(fade.mock.calls).toHaveLength(2);

    world["maintainChunks"]([100, 100]);
    expect(stone.stats.sections).toBe(0);
    expect(world["sectionArenas"]?.has(chunk)).toBe(false);
    fade.mockClear();
    const fresh = stoneSection(world).chunk;
    replace(1, 1);
    expect(fresh.meshes.has(1)).toBe(true);
    expect(fade).not.toHaveBeenCalled();
    expect(stone.stats.sections).toBe(1);
  });
});

describe("prepareSharedGpuTerrain", () => {
  it("warms exact section bindings without a redundant example of their state", async () => {
    const makeWorld = async () => {
      const blocks = {
        ...registry(),
        Amber: block(6, "Amber", {}),
        Slate: block(7, "Slate", {}),
      };
      const world = new World({ gpuOpaqueBlocks: ["Stone", "Amber", "Slate"] });
      world.onMessage(init(blocks, SHORT) as never);
      await world.initialize();
      for (const name of ["Stone", "Amber", "Slate"]) {
        world.customizeMaterial(name, null, { hooks: { key: "ore" } });
      }
      // Skip the world-sized buffers. Keep the actual per-block draws.
      world["batchedArenaBuckets"] = () => [];
      return world;
    };
    const compile = vi
      .spyOn(GpuTerrainBucket.prototype, "compileCulls")
      .mockResolvedValue(undefined);
    try {
      const plain = await makeWorld();
      await plain.prepareSharedGpuTerrain({} as never);
      expect(plain["arenaSets"].has("1")).toBe(true);
      expect(plain["arenaSets"].has("6")).toBe(false);
      const world = await makeWorld();
      const blocks = ["AMBER", "Slate", "amber", "unknown", "Ice"];
      await world.prepareSharedGpuTerrain({} as never, blocks);
      const arenas = world["arenaSets"];
      expect(arenas.has("1")).toBe(false);
      expect(arenas.has("4")).toBe(false);
      for (const id of ["6", "7"]) {
        const arena = arenas.get(id);
        if (!(arena instanceof GpuTerrainArenas))
          throw new Error("no GPU draw");
        expect(arena.bucket.mesh.geometry.hasAttribute("sectionId")).toBe(true);
      }
      const initial = arenas.get("6");
      await world.prepareSharedGpuTerrain({} as never, blocks);
      expect(arenas.get("6")).toBe(initial);

      // The initial mesh can win the race against warmup. The name still
      // requests its kernels, even when the draw already has its buffers.
      const early = await makeWorld();
      const resident = early["ensureRegionArenas"]("6");
      if (!(resident instanceof GpuTerrainArenas))
        throw new Error("no GPU draw");
      const warm = vi.fn(async () => {});
      resident.bucket.compileCulls = warm;
      await early.prepareSharedGpuTerrain({} as never, blocks);
      expect(early["arenaSets"].get("6")).toBe(resident);
      expect(warm.mock.calls).toHaveLength(1);
    } finally {
      compile.mockRestore();
    }
  });
});

describe("regionArenas.culling", () => {
  const regionArenas: ChunkRegionArenasOptions = {
    culling: "cpu",
    regionSizeInChunks: 32,
    pageVertexCapacity: 1 << 12,
    firstPageVertexCapacity: 1 << 8,
    slotSlack: 1.1,
    indexPerVertexRatio: 1.5,
  };

  const load = async (options: Partial<WorldClientOptions>) => {
    const world = new World({ regionArenas, ...options });
    const blocks = {
      ...registry(),
      Slate: block(6, "Slate", {}),
      Grid: block(7, "Grid", {
        isOpaque: false,
        isSeeThrough: true,
        transparentStandalone: true,
        lightAttenuation: 0,
      }),
      Fern: block(8, "Fern", {
        isOpaque: false,
        isSeeThrough: true,
        transparentStandalone: true,
        isPlant: true,
        aabbs: [],
      }),
    };
    world.onMessage(init(blocks, SHORT) as never);
    await world.initialize();
    world.customizeMaterial("Slate", null, { hooks: { key: "test" } });
    const { chunk, quad } = stoneSection(world);
    world["buildChunkMesh"](0, 0, {
      level: 0,
      geometries: [1, 2, 6, 7, 8].map((voxel) => ({ ...quad, voxel })),
    });
    const own = (chunk.meshes.get(0) ?? []).map((m) => m.userData.voxel);
    return { world, own: own.sort() };
  };

  it("on the CPU batches the shared buckets in plain pages", async () => {
    const { world, own } = await load({});
    expect([...world["arenaSets"].keys()]).toEqual([
      SHARED_OPAQUE_MATERIAL_KEY,
      SHARED_CUTOUT_PLANT_MATERIAL_KEY,
    ]);
    for (const arenas of world["arenaSets"].values()) {
      expect(arenas).toBeInstanceOf(ChunkRegionArenas);
      expect(arenas.stats).toEqual({ regions: 1, pages: 1, sections: 1 });
    }
    // The blocks with a material of their own: glass, slate and the grid.
    expect(own).toEqual([2, 6, 7]);
  });

  it("on the CPU leaves the compute passes nothing, whatever else asks for them", async () => {
    const { world, own } = await load({
      gpuOpaqueBlocks: ["Slate"],
      gpuStandaloneCutouts: ["Grid"],
      gpuBlendedBlocks: ["Glass"],
      orderIndependentTransparency: defaultOrderIndependentTransparencyOptions,
    });
    expect(own).toEqual([2, 6, 7]);
    // A load warmup finds nothing to build either.
    await world.prepareSharedGpuTerrain({} as never, ["Slate"]);
    for (const arenas of world["arenaSets"].values()) {
      expect(arenas).toBeInstanceOf(ChunkRegionArenas);
    }
    expect([...world["gpuTerrainCulls"].members]).toEqual([]);
  });

  it("picks on the GPU unless it is asked not to", async () => {
    for (const culling of [undefined, "gpu"] as const) {
      const world = new World({ regionArenas: { ...regionArenas, culling } });
      world.onMessage(init(registry(), SHORT) as never);
      await world.initialize();
      const { quad } = stoneSection(world);
      world["buildChunkMesh"](0, 0, { level: 0, geometries: [quad] });
      const arenas = world["arenaSets"].get(SHARED_OPAQUE_MATERIAL_KEY);
      expect(arenas).toBeInstanceOf(GpuTerrainArenas);
    }
  });

  // The buckets, not the ids of the blocks that share one's material.
  const bucketsOf = (world: World, materials: Iterable<unknown>) =>
    [...materials]
      .map((material) => {
        const keys = [...world.chunkRenderer.materials]
          .filter(([, candidate]) => candidate === material)
          .map(([key]) => key);
        return keys.find((key) => key.startsWith("shared")) ?? keys[0];
      })
      .sort();

  it("names the plain pages for a warmup: a voxel box's alone where the GPU picks", async () => {
    const named = async (options: Partial<WorldClientOptions>) => {
      const { world } = await load(options);
      return bucketsOf(world, world.regionArenaMaterials);
    };
    expect(await named({})).toEqual(
      [
        SHARED_OPAQUE_MATERIAL_KEY,
        SHARED_CUTOUT_CUBE_MATERIAL_KEY,
        SHARED_CUTOUT_PLANT_MATERIAL_KEY,
        SHARED_TUFTS_MATERIAL_KEY,
      ].sort(),
    );
    for (const culling of [undefined, "gpu"] as const) {
      expect(
        await named({ regionArenas: { ...regionArenas, culling } }),
      ).toEqual([SHARED_OPAQUE_MATERIAL_KEY]);
    }
    expect(await named({ regionArenas: null })).toEqual([]);
  });

  it("names the materials sections draw as meshes, as the sections draw them", async () => {
    const held = [1, 2, 6, 7, 8];
    const gpu = {
      regionArenas: { ...regionArenas, culling: "gpu" as const },
      orderIndependentTransparency: defaultOrderIndependentTransparencyOptions,
    };
    for (const options of [
      {},
      { regionArenas: null },
      { regionArenas: gpu.regionArenas },
      gpu,
      { ...gpu, gpuOpaqueBlocks: ["Slate"], gpuStandaloneCutouts: ["Grid"] },
    ]) {
      const { world, own } = await load(options);
      const drawn = own.map((voxel) => world.getBlockFaceMaterial(voxel));
      const named = world.sectionMeshMaterials(new Set(held));
      expect(bucketsOf(world, named)).toEqual(bucketsOf(world, drawn));
      // Asked for every block, it leaves none of these out.
      const all = world.sectionMeshMaterials();
      for (const material of named) expect(all.has(material)).toBe(true);
    }
  });

  it("names a mesh for faces with a texture to themselves and blocks that move", async () => {
    const world = new World({
      regionArenas: { ...regionArenas, culling: "gpu" },
    });
    const screen = [
      face("py"),
      { ...face("px"), independent: true },
      { ...face("pz"), isolated: true },
    ];
    const blocks = {
      ...registry(),
      Screen: block(6, "Screen", {
        faces: screen,
        independentFaces: new Set(["px"]),
        isolatedFaces: new Set(["pz"]),
      }),
      Door: block(7, "Door", { isAnimated: true }),
    };
    world.onMessage(init(blocks, SHORT) as never);
    await world.initialize();
    const named = (...ids: number[]) =>
      bucketsOf(world, world.sectionMeshMaterials(new Set(ids)));
    expect(named(1)).toEqual([]);
    expect(named(6)).toEqual(["6-px", "6-pz"]);
    expect(named(1, 7)).toEqual([SHARED_OPAQUE_MATERIAL_KEY]);
  });
});

describe("gpuOpaqueBlocks", () => {
  it("keeps custom solids per section by default and when arenas are off", async () => {
    for (const world of [
      new World(),
      new World({ gpuOpaqueBlocks: ["Stone"], regionArenas: null }),
    ]) {
      world.onMessage(init(registry(), SHORT) as never);
      await world.initialize();
      world.customizeMaterial("Stone", null, { hooks: { key: "test" } });
      expect(world["isBlockGpuBucket"]("1", 1)).toBe(false);
    }
  });

  it("batches only the named static block-wide shader", async () => {
    const world = new World({ gpuOpaqueBlocks: ["STONE", "Moving"] });
    const blocks = {
      ...registry(),
      Moving: block(6, "Moving", { isAnimated: true }),
    };
    world.onMessage(init(blocks, SHORT) as never);
    await world.initialize();
    // The warmup may examine the per-id alias before customization.
    expect(world["isBlockGpuBucket"]("1", 1)).toBe(false);
    for (const name of ["Stone", "Ice", "Moving"]) {
      world.customizeMaterial(name, null, { hooks: { key: "test" } });
    }
    expect(world["isBlockGpuBucket"]("1", 1)).toBe(true);
    expect(world["isBlockGpuBucket"]("4", 4)).toBe(false);
    expect(world["isBlockGpuBucket"]("6", 6)).toBe(false);
    expect(world["isBlockGpuBucket"]("1-py", 1)).toBe(false);
    world.customizeMaterial("Stone", null, {
      hooks: { key: "moving", displace: ({ restWorld }) => restWorld },
    });
    expect(world["isBlockGpuBucket"]("1", 1)).toBe(false);
  });

  it("replaces named pattern sections with block data and excludes moving surfaces", async () => {
    const solid = registry().Stone;
    const stages = {
      isEntity: true,
      isDynamic: true,
      dynamicPatterns: [
        {
          parts: [0, 1].map((stage) => ({
            rule: { type: "simple", offset: [0, 0, 0], stage },
            faces: solid.faces,
            aabbs: solid.aabbs,
            isTransparent: solid.isTransparent,
          })),
        },
      ],
    };
    const blocks = {
      ...registry(),
      Stone: block(1, "Stone", stages),
      Other: block(6, "Other", stages),
      Shell: block(7, "Shell", { ...stages, branchShell: true }),
      Moving: block(8, "Moving", { ...stages, isAnimated: true }),
      Custom: block(9, "Custom", { ...stages, dynamicPatterns: [] }),
    };
    const world = new World({
      gpuOpaqueBlocks: ["Stone", "Shell", "Moving", "Custom"],
    });
    world.onMessage(init(blocks, SHORT) as never);
    await world.initialize();
    for (const { name, id } of Object.values(blocks)) {
      if (id !== 1 && id < 6) continue;
      world.customizeMaterial(name, null, { hooks: { key: "test" } });
      expect(world["isBlockGpuBucket"](String(id), id)).toBe(id === 1);
    }
    const { chunk, quad } = stoneSection(world);
    for (const u of [0, 0.5, 0]) {
      const geometry = { ...quad, uvs: new Float32Array(8).fill(u) };
      world["buildChunkMesh"](0, 0, { level: 0, geometries: [geometry] });
      expect(chunk.meshes.get(0)).toEqual([]);
      expect(world["arenaSets"].get("1")?.stats.sections).toBe(1);
    }
    world["buildChunkMesh"](0, 0, { level: 0, geometries: [] });
    expect(world["arenaSets"].get("1")?.stats.sections ?? 0).toBe(0);
  });

  it("keeps the shader and caster on one draw as edits replace its sections", async () => {
    const world = new World({
      gpuOpaqueBlocks: ["Stone"],
      gpuTerrainCullPadding: 0.125,
      gpuTerrainShadowCullPadding: 0.25,
    });
    world.onMessage(init(registry(), SHORT) as never);
    await world.initialize();
    const base = world.customizeMaterial("Stone", null, {
      hooks: { key: "unlit", lit: ({ albedo }) => albedo },
    });
    const { chunk, quad } = stoneSection(world);
    for (const level of [0, 1]) {
      world["buildChunkMesh"](0, 0, { level, geometries: [quad] });
      expect(chunk.meshes.get(level)).toEqual([]);
    }
    const arenas = world["arenaSets"].get("1");
    if (!(arenas instanceof GpuTerrainArenas)) throw new Error("no GPU draw");
    expect(arenas.bucket["options"].cullPadding).toBe(0.125);
    expect(arenas.bucket["options"].shadowCullPadding).toBe(0.25);
    const fork = arenas.bucket.mesh.material as ChunkMaterial;
    expect(fork).not.toBe(base);
    expect(fork.chunkOptions.hooks).toBe(base.chunkOptions.hooks);
    expect(fork.drawsGpuSections).toBe(true);
    expect(fork.userData.skipShadow).toBe(false);
    expect(fork.depthWrite && fork.colorWrite).toBe(true);
    expect(arenas.stats).toMatchObject({ pages: 1, sections: 2 });
    world["buildChunkMesh"](0, 0, { level: 0, geometries: [quad] });
    expect(arenas.stats.sections).toBe(2);
    world["buildChunkMesh"](0, 0, { level: 0, geometries: [] });
    expect(arenas.stats.sections).toBe(1);
    expect(world.setSectionReveal(0, 0, 0, 0.5)).toBe(false);
    expect(world.setSectionReveal(0, 0, 1, 0.5)).toBe(true);
  });
});

describe("gpuStandaloneCutouts", () => {
  const standard = {
    orderIndependentTransparency: defaultOrderIndependentTransparencyOptions,
  };
  const shape = (id: number, name: string, extra = {}) =>
    block(id, name, {
      isOpaque: false,
      isSeeThrough: true,
      transparentStandalone: true,
      lightAttenuation: 0,
      ...extra,
    });
  const shapes = () => ({
    ...registry(),
    Grid: shape(6, "Grid"),
    Vine: shape(7, "Vine"),
    Panel: shape(8, "Panel", { castsShadow: true }),
    Fan: shape(9, "Fan", { isAnimated: true }),
    Display: shape(10, "Display", {
      faces: [{ ...face("py"), independent: true }],
    }),
    Tripod: shape(11, "Tripod", { isEntity: true }),
    Foliage: shape(12, "Foliage", { isPlant: true }),
    Mask: shape(13, "Mask"),
  });
  const group = SHARED_STANDALONE_MATERIAL_KEY;
  const enabled = {
    ...standard,
    gpuStandaloneCutouts: [
      "GRID",
      "Vine",
      "Panel",
      "Fan",
      "Display",
      "Tripod",
      "Foliage",
    ],
  };

  it("leaves defaults, sorted blending and individual meshes alone", async () => {
    for (const world of [
      new World(standard),
      new World({ ...enabled, orderIndependentTransparency: null }),
      new World({ ...enabled, regionArenas: null }),
    ]) {
      world.onMessage(init(shapes(), SHORT) as never);
      await world.initialize();
      expect(world.chunkRenderer.materials.has(group)).toBe(false);
      expect(world["getChunkMaterialBucket"](6)).toBe("6");
    }
  });

  it("excludes moving, independent, plant, shadow, unlisted and custom materials", async () => {
    const world = new World(enabled);
    world.onMessage(init(shapes(), SHORT) as never);
    await world.initialize();
    expect(world["getChunkMaterialBucket"](6)).toBe(group);
    for (let i = 8; i <= 13; i++)
      expect(world["getChunkMaterialBucket"](i)).not.toBe(group);
    expect(() => world.customizeMaterial("Grid", "py", {})).toThrow(/shared/);
    world.customizeMaterial("Grid", null, { hooks: { key: "test" } });
    expect(world["getChunkMaterialBucket"](6)).toBe("6");
    expect(world["getChunkMaterialBucket"](7)).toBe(group);
    expect(world["blocksInBucket"](group).map((b) => b.id)).toEqual([7]);
  });

  it("draws two shapes in one GPU slot and preserves both sides and the non-caster", async () => {
    const world = new World(enabled);
    world.onMessage(init(shapes(), SHORT) as never);
    await world.initialize();
    const { chunk, quad } = stoneSection(world);
    const replace = (...ids: number[]) =>
      world["buildChunkMesh"](0, 0, {
        level: 0,
        geometries: ids.map((voxel) => ({ ...quad, voxel })),
      });
    replace(6, 7);
    const arena = world["arenaSets"].get(group);
    if (!(arena instanceof GpuTerrainArenas)) throw new Error("no GPU bucket");
    expect(chunk.meshes.get(0)).toEqual([]);
    expect(arena.stats).toMatchObject({ pages: 1, sections: 1 });
    const mat = arena.bucket.mesh.material as ChunkMaterial;
    expect(mat.kind).toBe("seeThrough");
    expect(mat.side).toBe(DoubleSide);
    expect(mat.depthWrite).toBe(true);
    expect(mat.userData.skipShadow).toBe(true);
    expect(world["blocksInBucket"](group).map((b) => b.id)).toEqual([6, 7]);
    expect(world["arenaSets"].has("6")).toBe(false);
    expect(world["arenaSets"].has("7")).toBe(false);
    replace(7);
    expect(arena.stats.sections).toBe(1);
    replace();
    expect(arena.stats.sections).toBe(0);
  });
});

describe("gpuBlendedBlocks", () => {
  const group = SHARED_BLENDED_MATERIAL_KEY;
  const standard = {
    orderIndependentTransparency: defaultOrderIndependentTransparencyOptions,
  };
  const enabled = { ...standard, gpuBlendedBlocks: ["HAZE", "Mist"] };
  const pane = (id: number, name: string, extra = {}) =>
    block(id, name, { isOpaque: false, isSeeThrough: true, ...extra });
  const blocks = () => ({
    ...registry(),
    Haze: pane(6, "Haze"),
    Mist: pane(7, "Mist"),
  });
  const load = async (world: World) => {
    world.onMessage(init(blocks(), SHORT) as never);
    await world.initialize();
  };
  const section = (world: World) => {
    const { quad } = stoneSection(world);
    return (level: number, ...ids: number[]) =>
      world["buildChunkMesh"](0, 0, {
        level,
        geometries: ids.map((voxel) => ({
          ...quad,
          voxel,
          uvs: new Float32Array(8).fill(voxel / 8),
        })),
      });
  };

  it("leaves defaults, sorted transparency, meshes and coloured shadows alone", async () => {
    for (const world of [
      new World(standard),
      new World({ ...enabled, orderIndependentTransparency: null }),
      new World({ ...enabled, regionArenas: null }),
      new World({ ...enabled, clientOnlyMeshing: false }),
      new World({ ...enabled, renderEffects: { translucentShadows: true } }),
    ]) {
      await load(world);
      expect(world.chunkRenderer.materials.has(group)).toBe(false);
      expect(world["getChunkMaterialBucket"](6)).toBe("6");
    }
  });

  it("keeps own textures, framed panes, motion, glass and shader overrides out", async () => {
    const registry = {
      ...blocks(),
      Frame: pane(8, "Frame", { connected: {} }),
      Shade: pane(9, "Shade", { castsShadow: true }),
      Display: pane(10, "Display", {
        faces: [{ ...face("py"), independent: true }],
      }),
      Poster: pane(11, "Poster", {
        faces: [{ ...face("py"), isolated: true }],
      }),
      Fan: pane(12, "Fan", { isAnimated: true }),
      Door: pane(13, "Door", { isDynamic: true }),
      Leaf: pane(14, "Leaf", { isPlant: true }),
      Stand: pane(15, "Stand", { transparentStandalone: true }),
      Sign: pane(16, "Sign", { isEntity: true }),
      Pattern: pane(17, "Pattern", { dynamicPatterns: [{ parts: [] }] }),
    };
    const world = new World({
      ...standard,
      gpuBlendedBlocks: Object.keys(registry),
    });
    world.setBlockGlass("Glass", {});
    world.onMessage(init(registry, SHORT) as never);
    await world.initialize();
    const members = () => world["blocksInBucket"](group).map((b) => b.id);
    expect(members()).toEqual([6, 7]);
    expect(() => world.customizeMaterial("Mist", "py", {})).toThrow(/shared/);
    world.customizeMaterial("Mist", null, { hooks: { key: "test" } });
    expect(world["getChunkMaterialBucket"](7)).toBe("7");
    expect(members()).toEqual([6]);
  });

  it("packs both atlas ranges in one float slot across edits", async () => {
    const world = new World(enabled);
    await load(world);
    const mat = world.chunkRenderer.materials.get(group)!;
    expect(mat.map).toBe(world.chunkRenderer.materials.get("6")!.map);
    expect(mat.side).toBe(DoubleSide);
    expect(mat.depthWrite).toBe(false);
    expect(mat.userData.skipShadow).toBe(true);
    const replace = section(world);
    replace(0, 6, 7);
    const arena = world["arenaSets"].get(group);
    if (!(arena instanceof GpuTerrainArenas)) throw new Error("no GPU bucket");
    const slot = () => arena.bucket["slots"].get("0,0,0");
    const geometry = arena.bucket.mesh.geometry;
    const uv = geometry.getAttribute("uv");
    expect(geometry.getAttribute("position").itemSize).toBe(3);
    expect(geometry.getAttribute("position").array).toBeInstanceOf(
      Float32Array,
    );
    expect(uv.array).toBeInstanceOf(Float32Array);
    expect(uv.normalized).toBe(false);
    expect(slot()?.indexCount).toBe(12);
    expect(uv.getX(slot()!.vertexStart)).toBe(6 / 8);
    expect(uv.getX(slot()!.vertexStart + 4)).toBe(7 / 8);
    expect(world["arenaSets"].has("6")).toBe(false);
    expect(world["arenaSets"].has("7")).toBe(false);
    replace(0, 7);
    expect(slot()?.indexCount).toBe(6);
    expect(uv.getX(slot()!.vertexStart)).toBe(7 / 8);
    replace(0);
    expect(slot()).toBeUndefined();
  });

  it("keeps both texel layers visible through a live material change", async () => {
    const world = new World(enabled);
    await load(world);
    const atlas = world.getBlockFaceMaterial(6)!.map as AtlasTexture;
    const haze = world.getBlockById(6).faces[0].range;
    vi.spyOn(atlas, "rangeTexelClasses").mockImplementation((range) => ({
      solid: range !== haze,
      translucent: range === haze,
    }));
    world["noteBlockTextureWritten"]();
    const replace = section(world);
    replace(0, 6, 7);
    const arena = world["arenaSets"].get(group);
    if (!(arena instanceof GpuTerrainArenas)) throw new Error("no GPU bucket");
    const mesh = arena.bucket.mesh;
    expect(mesh.userData.texelPlan).toBe("split");
    const layer = world["seeThroughTexels"]!.layerOf(mesh)!;
    expect(layer.geometry).toBe(mesh.geometry);
    world["scheduleDirtyChunkProcessing"] = vi.fn();
    world.customizeMaterial("Haze", null, { hooks: { key: "test" } });
    world["planSeeThroughTexels"](mesh);
    expect(mesh.userData.texelPlan).toBe("split");
    expect(layer.visible).toBe(true);
    replace(0, 6, 7);
    expect(world.regionArenaStats.buckets["6"].sections).toBe(1);
    expect(world.regionArenaStats.buckets[group].sections).toBe(1);
  });

  it("retires live members without clearing faces or superseding edits", async () => {
    const world = new World(enabled);
    await load(world);
    const replace = section(world);
    const queue = world.meshPipeline;
    const schedule = vi.fn();
    world["scheduleDirtyChunkProcessing"] = schedule;
    for (let level = 0; level < 4; level++) {
      replace(level, ...(level === 3 ? [2] : [6, 7]));
      queue.markFreshFromServer(0, 0, level);
    }
    const key = (level: number) => MeshPipeline.makeKey(0, 0, level);
    queue.onVoxelChange(0, 0, 1, true);
    queue.onVoxelChange(0, 0, 2, true);
    const running = queue.startJob(key(2));
    const compile = vi.fn(async () => {});
    world["gpuTerrainRenderer"] = {
      compileComputeAsync: compile,
      _attributes: { update: () => {} },
    } as never;
    // Warmup has cached the individual bucket as disabled.
    expect(world["isBlockGpuBucket"]("6", 6)).toBe(false);
    world.setBlockGlass(6, {});
    expect(world["isBlockGpuBucket"]("6", 6)).toBe(true);
    expect(world["getChunkMaterialBucket"](7)).toBe(group);
    expect(queue.getDirtyKeys()).toEqual([key(1), key(0)]);
    expect(queue.isUrgent(key(1))).toBe(true);
    expect(queue.isCurrentGeneration(key(2), running)).toBe(true);
    expect(schedule).toHaveBeenCalledTimes(1);
    const stats = () => world.regionArenaStats.buckets;
    expect(stats()[group].sections).toBe(3);
    replace(0, 6, 7);
    expect(stats()["6"].sections).toBe(1);
    expect(stats()[group].sections).toBe(3);
    queue.markFreshFromServer(0, 0, 0);
    world.setRenderEffects({ translucentShadows: true });
    expect(queue.getDirtyKeys()).toEqual([key(1), key(0)]);
    expect(world["getChunkMaterialBucket"](7)).toBe("7");
    expect(queue.isCurrentGeneration(key(2), running)).toBe(true);
    const arena = world["arenaSets"].get(group);
    if (!(arena instanceof GpuTerrainArenas)) throw new Error("no GPU bucket");
    const old = arena.bucket.mesh;
    const caster = world["translucentCasters"];
    const material = old.material as ChunkMaterial;
    expect(caster.materialFor(old, material)).toBeNull();
    expect(caster.latticeMaterialFor!(old, material)).toBeNull();
    for (let level = 0; level < 3; level++) replace(level, 6, 7);
    expect(stats()[group].sections).toBe(0);
    expect(stats()["6"].sections).toBe(3);
    expect(stats()["7"].sections).toBe(3);
    // A late change swaps visible slots. An async cull compile here would
    // leave those slots hidden during the handoff.
    expect(compile).not.toHaveBeenCalled();
    expect(world.getBlockFaceMaterial(6)!.meanTransmittance).not.toBe(
      world.getBlockFaceMaterial(7)!.meanTransmittance,
    );
  });
});

describe("gpuWindowedFluids", () => {
  const blocks = () => ({
    ...registry(),
    Pool: block(6, "Pool", {
      isFluid: true,
      isSeeThrough: true,
      isOpaque: false,
      isTransparent: [true, true, true, true, true, true],
    }),
  });
  const surface = (pane: boolean) => ({
    voxel: 6,
    positions: new Float32Array([0, 1, 0, 1, 1, 0, 1, 1, 1, 0, 1, 1]),
    uvs: new Float32Array(8),
    lights: new Uint32Array(4).fill((1 << 18) | (pane ? 1 << 19 : 0)),
    indices: new Uint32Array([0, 2, 1, 2, 0, 3]),
  });

  it("keeps windows on individual meshes by default and with sorted water", async () => {
    const ordinary = new World({
      orderIndependentTransparency: defaultOrderIndependentTransparencyOptions,
    });
    const sorted = new World({ gpuWindowedFluids: true });
    for (const world of [ordinary, sorted]) {
      world.onMessage(init(blocks(), SHORT) as never);
      await world.initialize();
      expect(world["arenaBucketOf"](surface(true), [])).toBeNull();
    }
    expect(ordinary["arenaBucketOf"](surface(false), [])).toBe("6");
    expect(sorted["arenaBucketOf"](surface(false), [])).toBeNull();
  });

  it("moves edited sections between separate GPU draws with the same fluid shader", async () => {
    const world = new World({
      orderIndependentTransparency: defaultOrderIndependentTransparencyOptions,
      gpuWindowedFluids: true,
      gpuBlendedBlocks: ["Glass", "Pool"],
    });
    world.onMessage(init(blocks(), SHORT) as never);
    await world.initialize();
    const chunk = new Chunk("pool", [0, 0], {
      size: SHORT.chunkSize,
      maxHeight: SHORT.maxHeight,
      maxLightLevel: 15,
      subChunks: SHORT.subChunks,
    });
    world.chunkPipeline.markLoaded([0, 0], chunk);
    const apply = (level: number, pane: boolean) => {
      const geometries = [surface(pane)];
      if (pane) geometries.push({ ...surface(true), voxel: 2 });
      world["buildChunkMesh"](0, 0, { level, geometries });
    };
    apply(0, false);
    apply(1, true);
    const open = world["arenaSets"].get("6");
    const windows = world["arenaSets"].get("windowed:6");
    if (
      !(open instanceof GpuTerrainArenas && windows instanceof GpuTerrainArenas)
    )
      throw new Error("missing GPU fluid draw");
    const material = windows.bucket.mesh.material as ChunkMaterial;
    const source = open.bucket.mesh.material as ChunkMaterial;
    expect(material.kind).toBe("fluid");
    expect(material.variantKey).toBe(source.variantKey);
    expect(material.map).toBe(source.map);
    expect(material.drawsGpuSections).toBe(true);
    expect(world["waterDepth"]["windowBuckets"].has(windows.bucket.mesh)).toBe(
      true,
    );
    expect(chunk.meshes.get(1)).toEqual([]);
    const panes = world["arenaSets"].get(SHARED_BLENDED_MATERIAL_KEY)!;
    expect(panes.stats.sections).toBe(1);
    expect(windows.stats.sections).toBe(1);
    expect(open.stats.sections).toBe(1);
    apply(1, false);
    expect(panes.stats.sections).toBe(0);
    expect(windows.stats.sections).toBe(0);
    expect(open.stats.sections).toBe(2);
    apply(0, true);
    apply(1, true);
    expect(open.stats.sections).toBe(0);
    expect(windows.stats.sections).toBe(2);
    expect(panes.stats.sections).toBe(2);
    windows.clearChunk(0, 0);
    expect(windows.stats.sections).toBe(0);
    windows.dispose();
    expect(world["waterDepth"]["windowBuckets"].size).toBe(0);
  });
});

describe("the sun's coloured light through see-through blocks", () => {
  it("casts each see-through face's mean transmittance, not its texels, and shares the mean with the block's material", async () => {
    const world = new World({ renderEffects: { translucentShadows: true } });
    world.onMessage(init(registry(), TALL) as never);
    await world.initialize();
    const glass = world.chunkRenderer.materials.get(
      `${world.getBlockByName("Glass")!.id}`,
    );
    expect(isChunkMaterial(glass)).toBe(true);
    const caster = (
      world as unknown as {
        translucentCasters: { materialFor(o: unknown, m: unknown): unknown };
      }
    ).translucentCasters.materialFor({}, glass) as ChunkMaterial;
    // A stained pane's lattice, cast texel by texel into the half-size
    // layer, aliased into a mottled patch that crawled as the sun moved.
    expect(caster.chunkOptions.castsMean).toBe(true);
    expect(caster.chunkOptions.transmittance).toBe(true);
    expect(caster.variantKey).toMatch(/\|transmit\|mean/);
    // The world writes the mean into the block's material; the caster
    // reads that same vector.
    expect(caster.meanTransmittance).toBe(
      (glass as ChunkMaterial).meanTransmittance,
    );
  });

  it("writes each see-through face into the lattice half from a fork of its own, opaque on the layer's depth, and leaves a split's translucent child out of both halves", async () => {
    const world = new World({ renderEffects: { translucentShadows: true } });
    world.onMessage(init(registry(), TALL) as never);
    await world.initialize();
    const glass = world.chunkRenderer.materials.get(
      `${world.getBlockByName("Glass")!.id}`,
    ) as ChunkMaterial;
    const source = (
      world as unknown as {
        translucentCasters: {
          materialFor(o: unknown, m: unknown): unknown;
          latticeMaterialFor(o: unknown, m: unknown): unknown;
        };
      }
    ).translucentCasters;
    const lattice = source.latticeMaterialFor({}, glass) as ChunkMaterial;
    expect(lattice.chunkOptions.castsLattice).toBe(true);
    expect(lattice.chunkOptions.castsMean).toBe(false);
    expect(lattice.variantKey).toMatch(/\|transmit\|lattice/);
    // The nearest face to the sun holds each texel: tested and written on
    // the layer's depth, drawn as it is (no blend), both sides.
    expect(lattice.depthTest).toBe(true);
    expect(lattice.depthWrite).toBe(true);
    expect(lattice.transparent).toBe(false);
    expect(lattice.side).toBe(DoubleSide);
    // The same fork every redraw, sharing the block's mean and atlas flag.
    expect(source.latticeMaterialFor({}, glass)).toBe(lattice);
    expect(lattice.meanTransmittance).toBe(glass.meanTransmittance);
    expect(lattice.latticeAtlas).toBe(glass.latticeAtlas);
    // A see-through split draws a face's translucent texels from a child
    // of the same buffers: the face casters draw the whole face from the
    // mesh itself, so the child would cast it twice.
    const child = { userData: { isSeeThroughLayer: true } };
    expect(source.materialFor(child, glass)).toBeNull();
    expect(source.latticeMaterialFor(child, glass)).toBeNull();
    // Nothing but see-through blocks casts into it.
    const stone = world.chunkRenderer.materials.get(
      `${world.getBlockByName("Stone")!.id}`,
    );
    expect(source.latticeMaterialFor({}, stone)).toBeNull();
  });
});

describe("the mean texels of see-through faces", () => {
  it("reads a face left unpainted again at its slot's first paint, not in every frame", async () => {
    const world = new World({ renderEffects: { translucentShadows: true } });
    world.onMessage(init(registry(), TALL) as never);
    await world.initialize();
    // What `renderFrame` asks before it draws, and what it runs on a yes.
    const frames = world as unknown as {
      areMeanTexelsStale(): boolean;
      refreshMeanTexels(): void;
    };
    const atlas = world.chunkRenderer.materials.get(SHARED_OPAQUE_MATERIAL_KEY)!
      .map as AtlasTexture;
    const glass = world.getBlockByName("Glass")!.faces[0];
    expect(atlas.isRangePainted(glass.range)).toBe(false);
    const read = vi.spyOn(atlas, "readRangePixels");

    // The first frame reads every see-through face, and finds no art yet.
    expect(frames.areMeanTexelsStale()).toBe(true);
    frames.refreshMeanTexels();
    expect(read).toHaveBeenCalled();
    expect(read.mock.results.every((result) => result.value === null)).toBe(
      true,
    );
    // The frames after it read nothing: a slot that stays unpainted (art
    // that never loaded, a block this client has no art for) had every
    // see-through block's texels read back from the atlas in every frame,
    // which was half of each frame once two forests' worth were missing.
    for (let frame = 0; frame < 3; frame++) {
      expect(frames.areMeanTexelsStale()).toBe(false);
    }

    // A slot's first paint with no texture write announced (an animation's
    // keyframe paints its slot so): read again, once.
    atlas.drawImageToRange(glass.range, new Color("#88aaff"));
    expect(frames.areMeanTexelsStale()).toBe(true);
    frames.refreshMeanTexels();
    expect(frames.areMeanTexelsStale()).toBe(false);
  });
});

describe("a world's block overrides from its INIT", () => {
  it("applies the server's list to the world's registry before its materials are made", async () => {
    const world = new World({});
    const overrides = [
      {
        name: "Ice",
        isSeeThrough: true,
        isOpaque: false,
        isTransparent: [true, true, true, true, true, true],
        lightAttenuation: 1,
      },
      { name: "Glass", lightFilter: [0, 6, 6] },
    ];
    world.onMessage(
      init(registry(), TALL, { blockOverrides: overrides }) as never,
    );
    await world.initialize();
    const ice = world.getBlockByName("ice");
    expect(ice?.isSeeThrough).toBe(true);
    expect(ice?.isOpaque).toBe(false);
    expect(ice?.lightAttenuation).toBe(1);
    expect(world.getBlockByName("glass")?.lightFilter).toEqual([0, 6, 6]);
    expect(world.appliedBlockOverrides).toHaveLength(2);
    // Its material is a see-through one, made after the override.
    const material = world.chunkRenderer.materials.get(`${ice?.id}`);
    expect(isChunkMaterial(material) && material.kind).toBe("seeThrough");
    // The workers were handed the overridden blocks.
    const sent = SilentWorker.posted.filter(
      (message) => (message as { type?: string }).type === "init",
    ) as { registryData?: string; registry?: MeshRegistry }[];
    const toLight = sent.flatMap((message) => message.registryData ?? []);
    const toMesh = sent.flatMap((message) => message.registry ?? []);
    expect(toLight.length).toBeGreaterThan(0);
    for (const list of toLight) expect(list).toContain('"lightFilter":[0,6,6]');
    expect(toMesh.length).toBeGreaterThan(0);
    for (const { pieces } of toMesh) {
      const text = pieces.map((piece) => new TextDecoder().decode(piece));
      expect(text.join("")).toContain('"lightFilter":[0,6,6]');
    }
  });

  it("refuses a preloaded registry loaded without the INIT's overrides", async () => {
    const world = new World({});
    await world.preloadRegistry(registry(), DIGEST, TALL);
    const changes: unknown[] = [];
    world.on("world-definition-changed", (change) => changes.push(change));
    world.onMessage(
      init(registry(), TALL, {
        blockOverrides: [{ name: "Ice", isSeeThrough: true }],
      }) as never,
    );
    await expect(world.initialize()).rejects.toThrow(/block overrides/);
    expect(changes).toHaveLength(1);
  });

  it("keeps a preloaded registry declared with the same overrides", async () => {
    const world = new World({});
    const overrides = [{ name: "Ice", isSeeThrough: true, isOpaque: false }];
    world.setBlockOverrides(overrides);
    await world.preloadRegistry(registry(), DIGEST, TALL);
    world.onMessage(
      init(registry(), TALL, { blockOverrides: overrides }) as never,
    );
    await world.initialize();
    expect(world.getBlockByName("ice")?.isSeeThrough).toBe(true);
    expect(() => world.setBlockOverrides([])).toThrow();
  });
});

describe("glass panes on: a glass bucket draws split", () => {
  /** The plan a block's own see-through bucket draws with. */
  const planOf = (world: World, name: string) => {
    const internals = world as unknown as {
      seeThroughTexelClassesOf(
        bucket: string,
        material: Material,
      ): TexelClasses;
    };
    const block = world.getBlockByName(name);
    if (!block) throw new Error(`no ${name}`);
    const bucket = `${block.id}`;
    const base = world.chunkRenderer.materials.get(bucket);
    if (!base) throw new Error(`no material for ${name}`);
    const classes = internals.seeThroughTexelClassesOf(bucket, base);
    return texelPlanOf(base, classes, canCutSolidTexels(base));
  };

  it("splits a smooth pane's bucket, whose translucent half casts the sun's coloured light", async () => {
    const world = new World({
      orderIndependentTransparency: defaultOrderIndependentTransparencyOptions,
      renderEffects: { glass: true },
    });
    // Smooth: the pane draws its texture's mean texel, which no solid cut
    // keeps; drawn as-is instead, its coloured light went missing in play.
    world.setBlockGlass("Glass", { smooth: 1 });
    world.onMessage(init(registry(), TALL) as never);
    await world.initialize();
    expect(planOf(world, "Glass")).toBe("split");

    // Panes off: the block draws as it always did (no glass texel classes).
    world.setRenderEffects({ glass: false });
    expect(planOf(world, "Glass")).not.toBe("split");
  });

  it("draws the glass depth pass only while glass panes draw", async () => {
    const world = new World({
      orderIndependentTransparency: defaultOrderIndependentTransparencyOptions,
    });
    world.onMessage(init(registry(), TALL) as never);
    await world.initialize();
    const { glassDepth } = world.chunkRenderer.uniforms;
    expect(glassDepth.value).toBe(0);
    // Asked for without the panes: nothing to deepen.
    world.setRenderEffects({ glassDepth: true });
    expect(glassDepth.value).toBe(0);
    world.setRenderEffects({ glass: true });
    expect(glassDepth.value).toBe(1);
    world.setRenderEffects({ glassDepth: false });
    expect(glassDepth.value).toBe(0);
  });

  it("says so when a block declared glass draws with the shared cutouts", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const world = new World({
      orderIndependentTransparency: defaultOrderIndependentTransparencyOptions,
      renderEffects: { glass: true },
    });
    // Leaves stand alone (the faces between them meshed): they draw with
    // the shared cutouts, never with their own material, so no glass
    // reaches them.
    world.setBlockGlass("Leaves", {});
    world.setBlockGlass("Glass", {});
    world.onMessage(init(registry(), TALL) as never);
    await world.initialize();
    const said = warn.mock.calls.map((call) => String(call[0]));
    expect(said.some((line) => /"Leaves".*shared cutouts/.test(line))).toBe(
      true,
    );
    expect(said.some((line) => line.includes('"Glass"'))).toBe(false);
    const leaves = world.getBlockByName("Leaves");
    const own = leaves && world.chunkRenderer.materials.get(`${leaves.id}`);
    if (own && isChunkMaterial(own)) expect(own.isGlass).toBe(false);
  });

  it("draws a see-through block that dims the light as glass, with its own material, as a pane", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const world = new World({
      orderIndependentTransparency: defaultOrderIndependentTransparencyOptions,
      renderEffects: { glass: true },
    });
    world.setBlockGlass("Frost Ice", { ior: 1.31 });
    world.onMessage(init(registry(), TALL) as never);
    await world.initialize();
    const said = warn.mock.calls.map((call) => String(call[0]));
    expect(said.some((line) => line.includes('"Frost Ice"'))).toBe(false);
    const ice = world.getBlockByName("Frost Ice")!;
    // Its own bucket, not the shared cutouts'.
    expect(world.hasCustomBlockMaterial(ice.id)).toBe(true);
    const own = world.chunkRenderer.materials.get(`${ice.id}`);
    expect(own && isChunkMaterial(own) && own.isGlass).toBe(true);
    if (!own || !isChunkMaterial(own)) return;
    // A pane: no depth written, no solid shadow (the translucent layer
    // casts its light); its dimming stays the light's.
    expect(own.depthWrite).toBe(false);
    expect(own.userData.skipShadow).toBe(true);
    expect(ice.lightAttenuation).toBe(2);
    // Undeclared, it draws as it was made again.
    world.setBlockGlass("Frost Ice", null);
    expect(world.hasCustomBlockMaterial(ice.id)).toBe(false);
    expect(own.depthWrite).toBe(true);
    expect(own.userData.skipShadow).toBe(false);
  });

  it("draws a volume's front faces only, and hands its faces to the volume pass", async () => {
    const world = new World({
      orderIndependentTransparency: defaultOrderIndependentTransparencyOptions,
      renderEffects: { glass: true },
    });
    world.setBlockGlass("Frost Ice", { volume: 0.9, veins: 0.5, glow: 0.3 });
    world.setBlockGlass("Glass", {});
    world.onMessage(init(registry(), TALL) as never);
    await world.initialize();
    const materialOf = (name: string) => {
      const block = world.getBlockByName(name)!;
      const material = world.chunkRenderer.materials.get(`${block.id}`);
      if (!material || !isChunkMaterial(material)) throw new Error(name);
      return material;
    };
    const ice = materialOf("Frost Ice");
    const glass = materialOf("Glass");
    expect(ice.side).toBe(FrontSide);
    expect(ice.glassOpticsB.z).toBeCloseTo(0.9);
    expect(ice.glassOpticsB.w).toBeCloseTo(0.5);
    expect(ice.glassOpticsC.x).toBeCloseTo(0.3);
    expect(glass.glassOpticsB.z).toBe(0);
    // Its face at the waterline draws with what lies behind the water (the
    // water's refraction reads it there): a margin below zero; a pane keeps
    // the pass's own, so a tank's wall stays in front of its water.
    expect(separatorBiasOf(ice)).toBeLessThan(0);
    expect(separatorBiasOf(glass)).toBeNull();
    const thicknessOf = (material: Material) =>
      (
        world as unknown as {
          glassVolumeThicknessForkOf(material: Material): Material | null;
        }
      ).glassVolumeThicknessForkOf(material);
    const thickness = thicknessOf(ice);
    // Both faces, adding into the glass layer's alpha, tested against the
    // scene's depth and never writing it.
    expect(thickness?.side).toBe(DoubleSide);
    expect(thickness?.depthWrite).toBe(false);
    expect(thickness?.depthTest).toBe(true);
    expect(thickness?.blending).toBe(CustomBlending);
    expect(thicknessOf(ice)).toBe(thickness);
    if (thickness && isChunkMaterial(thickness)) {
      expect(thickness.chunkOptions.thickness).toBe(true);
      expect(thickness.isGlass).toBe(false);
    }
    // A pane is no volume; with glass off, nothing is.
    expect(thicknessOf(glass)).toBeNull();
    world.setRenderEffects({ glass: false });
    expect(thicknessOf(ice)).toBeNull();
  });
});
