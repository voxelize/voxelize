import { Color } from "three";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AtlasTexture } from "./textures";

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

function required<T>(value: T | undefined): T {
  if (!value) throw new Error("Missing material");
  return value;
}

beforeEach(() => {
  vi.stubGlobal(
    "Worker",
    class extends EventTarget {
      postMessage() {}
      terminate() {}
    },
  );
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

describe("texture groups", () => {
  const grouped = (name: string, textureGroup: string) => ({
    ...face(name),
    textureGroup,
  });

  it("walks the registry once and paints the first shared face of every group, including stage and tuft art", async () => {
    const world = new World();
    const base = grouped("py", "base");
    const stage = grouped("stage", "alternate");
    const tuft = grouped("tip", "tip");
    const other = grouped("other", "other");
    await world.preloadRegistry(
      {
        Tile: block(6, "Tile", {
          faces: [base, grouped("px", "base")],
          stageFaces: { mask: 1, faces: [stage] },
          tufts: { jitter: 0, faces: [tuft], stageFaces: [other] },
        }),
      },
      DIGEST,
    );
    const atlas = required(world.getBlockFaceMaterial(6)).map as AtlasTexture;
    const draw = vi.spyOn(atlas, "drawImageToRange");
    const walks = vi.spyOn(world.registry.blocksById, Symbol.iterator);
    const image = { width: 16, height: 16 } as HTMLImageElement;
    vi.spyOn(world.loader, "loadImage").mockResolvedValue(image);
    const first = new Color(0x123456);
    const second = new Color(0x234567);
    const pending = world.applyTextureGroups([
      { groupName: "base", source: "/base.png" },
      { groupName: "alternate", source: first },
      { groupName: "tip", source: first },
      { groupName: "other", source: first },
      { groupName: "alternate", source: second },
    ]);
    expect(draw.mock.calls.map(([, source]) => source)).toEqual([
      first,
      first,
      first,
      second,
    ]);
    expect(await pending).toHaveLength(5);
    expect(draw).toHaveBeenCalledTimes(5);
    [stage, tuft, other, stage, base].forEach(({ range }, i) => {
      expect(draw.mock.calls[i][0]).toBe(range);
    });
    expect(draw.mock.calls[4][1]).toBe(image);
    expect(walks).toHaveBeenCalledTimes(1);
    expect(world.blockTextureGeneration).toBe(5);
  });

  it("paints each own face alongside the atlas and dresses unknown isolated voxels", async () => {
    const world = new World();
    await world.preloadRegistry(
      {
        Tile: block(6, "Tile", {
          faces: [
            { ...grouped("panel", "finish"), isolated: true },
            grouped("py", "finish"),
            { ...grouped("rim", "finish"), independent: true },
          ],
        }),
      },
      DIGEST,
    );
    const atlas = required(world.getBlockFaceMaterial(6)).map as AtlasTexture;
    const draw = vi.spyOn(atlas, "drawImageToRange");
    const panel = required(world.getBlockFaceMaterial(6, "panel"));
    const rim = required(world.getBlockFaceMaterial(6, "rim"));
    const voxel = world["getOrCreateIsolatedBlockMaterial"](
      6,
      [1, 2, 3],
      "panel",
    );
    const image = { width: 16, height: 16 } as HTMLImageElement;
    await world.applyTextureGroup("finish", image);
    expect(draw).toHaveBeenCalledTimes(1);
    for (const material of [panel, rim, voxel]) {
      expect(material.map?.image).toBe(image);
    }
    expect(panel.map).not.toBe(rim.map);
    expect(panel.map).not.toBe(voxel.map);
  });

  it("dresses the face a voxel's name says, not every face whose name holds it", async () => {
    const world = new World();
    const paper = { ...grouped("pz", "paper"), isolated: true };
    await world.preloadRegistry(
      {
        Notice: block(6, "Notice", {
          faces: [
            paper,
            grouped("trim-pz", "wood"),
            grouped("trim-nz", "wood"),
          ],
        }),
      },
      DIGEST,
    );
    const seed = world["getOrCreateIsolatedBlockMaterial"](6, [1, 2, 3], "pz");
    expect(world.getBlockFaceMaterial(6, "pz", [1, 2, 3])).toBe(seed);
    const dress = (name: string) =>
      world.applyBlockTextureAt("Notice", name, new Color("red"), [1, 2, 3]);
    expect(dress("pz")).toBe(seed);
    expect(dress("^pz$")).toBe(seed);

    expect(() => dress("trim")).toThrow(/2 faces.*"trim-pz", "trim-nz"/);
    expect(() => dress("lid")).toThrow(/no face "lid".*"pz", "trim-pz"/);
    expect(() => dress("trim-pz")).toThrow(/not isolated/);
  });

  it("skips absent groups before fetching, and reports failed image loads", async () => {
    const world = new World();
    await world.preloadRegistry(
      {
        Tile: block(6, "Tile", { faces: [grouped("py", "finish")] }),
      },
      DIGEST,
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const load = vi
      .spyOn(world.loader, "loadImage")
      .mockRejectedValue(new Error("offline"));
    await world.applyTextureGroup("absent", "/absent.png");
    expect(warn).toHaveBeenCalledWith(
      'No faces found with texture group "absent"',
    );
    expect(load).not.toHaveBeenCalled();
    await expect(
      world.applyTextureGroups([{ groupName: "finish", source: "/tile.png" }]),
    ).rejects.toThrow("offline");
    expect(world.blockTextureGeneration).toBe(0);
  });
});
