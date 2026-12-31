import { afterEach, describe, expect, it, vi } from "vitest";

import type { Block } from "./block";
import { encodeMeshRegistry, type MeshRegistry, Registry } from "./registry";

const face = (name: string) => ({
  name,
  independent: false,
  isolated: false,
  textureGroup: "brass",
  dir: [0, 1, 0],
  corners: [{ pos: [0.1, 1, 0], uv: [0, 1] }],
  range: { startU: 0.25, endU: 0.5, startV: 0, endV: 0.125 },
});

const box = { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 0.5, maxZ: 1 };

const part = (extra: object = {}) => ({
  rule: { type: "simple", offset: [0, 0, 0], stage: 3 },
  faces: [face("glow")],
  aabbs: [box],
  isTransparent: [true, true, true, true, true, true],
  worldSpace: false,
  ...extra,
});

/** What the server sends of a block, with what the page adds to it. */
const block = (id: number, name: string, extra: object = {}) =>
  ({
    id,
    name,
    isFluid: false,
    isSeeThrough: false,
    transparentStandalone: false,
    lightAttenuation: 0,
    isTransparent: [false, false, false, false, false, false],
    faces: [face("py")],
    aabbs: [box],
    dynamicPatterns: undefined,
    independentFaces: new Set(["py"]),
    isolatedFaces: new Set<string>(),
    dynamicFn: () => ({}),
    ...extra,
  }) as unknown as Block;

function registryOf(...blocks: Block[]): Registry {
  const registry = new Registry();
  for (const entry of blocks) {
    registry.blocksById.set(entry.id, entry);
    registry.blocksByName.set(entry.name.toLowerCase(), entry);
    registry.nameMap.set(entry.name.toLowerCase(), entry.id);
    registry.idMap.set(entry.id, entry.name);
  }
  return registry;
}

const read = ({ pieces }: MeshRegistry): [number, Record<string, unknown>][] =>
  pieces.flatMap((piece) =>
    JSON.parse(new TextDecoder().decode(Uint8Array.from(piece))),
  );

afterEach(() => vi.unstubAllGlobals());

describe("the registry the mesh workers read", () => {
  it("carries all of every block's data, whatever fields it has", () => {
    const lamp = block(7, "Lamp", {
      dynamicPatterns: [{ parts: [part({ redLightLevel: 12 })] }],
      stageFaces: { mask: 4, faces: [face("lit")] },
      tufts: { faces: [face("leaf")], stageFaces: [], jitter: 0.1, tilt: 0.2 },
      somethingTheMesherLearnsLater: { deep: [1, 2, 3] },
    });
    const [[id, sent]] = read(registryOf(lamp).encodeForMeshing());
    const { independentFaces, isolatedFaces, dynamicFn, ...data } =
      lamp as unknown as Record<string, unknown>;
    expect([independentFaces, isolatedFaces, dynamicFn]).not.toContain(
      undefined,
    );
    expect(id).toBe(7);
    expect(sent).toEqual(JSON.parse(JSON.stringify(data)));
  });

  it("cuts a large registry between blocks, each piece about a megabyte", () => {
    const blocks = Array.from({ length: 40 }, (_, id) =>
      block(id, `Block ${id}`, { note: "x".repeat(100_000) }),
    );
    // One block longer than a piece is a piece of its own, never split.
    blocks.push(block(40, "Large", { note: "y".repeat(3_000_000) }));
    const registry = registryOf(...blocks).encodeForMeshing();
    expect(read(registry).map(([id]) => id)).toEqual(blocks.map((b) => b.id));
    const lengths = registry.pieces.map((piece) => piece.length);
    expect(lengths.length).toBe(4);
    expect(Math.max(...lengths.slice(0, 3))).toBeLessThan(1_200_000);
  });

  it("names the blocks the main thread sorts, a missing attenuation being none", () => {
    const { floatBlocks } = encodeMeshRegistry([
      [1, block(1, "Stone")],
      [2, block(2, "Pane", { isSeeThrough: true })],
      [
        3,
        block(3, "Bare", { isSeeThrough: true, lightAttenuation: undefined }),
      ],
      [4, block(4, "Ice", { isSeeThrough: true, lightAttenuation: 2 })],
      [5, block(5, "Water", { isSeeThrough: true, isFluid: true })],
    ]);
    expect(floatBlocks).toEqual([2, 3, 5]);
  });

  it("lies in memory all workers share where the page may share it", () => {
    const registry = registryOf(block(1, "Stone"));
    expect(registry.encodeForMeshing().pieces[0].buffer).toBeInstanceOf(
      ArrayBuffer,
    );
    vi.stubGlobal("crossOriginIsolated", true);
    const shared = registry.encodeForMeshing();
    expect(shared.pieces[0].buffer).toBeInstanceOf(SharedArrayBuffer);
    expect(read(shared)[0][0]).toBe(1);
  });
});

describe("the registry the light workers read", () => {
  const registry = registryOf(
    block(1, "Stone"),
    block(2, "Fence", { dynamicPatterns: [{ parts: [part(), part()] }] }),
    block(3, "Wire", {
      redLightLevel: 1,
      lightFilter: [0, 6, 6],
      dynamicPatterns: [
        { parts: [part(), part({ redLightLevel: 0 })] },
        { parts: [part({ redLightLevel: null })] },
      ],
    }),
  );
  const light = Registry.deserialize(registry.serializeForLight());

  it("keeps what light asks of a block", () => {
    const wire = light.blocksById.get(3);
    expect(light.blocksByName.get("wire")).toBe(wire);
    expect(wire?.redLightLevel).toBe(1);
    expect(wire?.lightFilter).toEqual([0, 6, 6]);
    expect(wire?.isTransparent).toEqual(
      registry.blocksById.get(3)?.isTransparent,
    );
    expect(wire?.lightAttenuation).toBe(0);
  });

  it("keeps the parts that name a light level, and no others", () => {
    const parts = (id: number) =>
      (light.blocksById.get(id)?.dynamicPatterns ?? []).map((pattern) =>
        pattern.parts.map(({ redLightLevel, rule }) => [redLightLevel, rule]),
      );
    expect(parts(1)).toEqual([]);
    expect(parts(2)).toEqual([]);
    // A level of 0 answers for its colour; a colour left out does not.
    expect(parts(3)).toEqual([[[0, part().rule]]]);
  });

  it("leaves out faces and boxes, which are most of a registry", () => {
    const text = registry.serializeForLight();
    expect(text).not.toContain("brass");
    expect(text).not.toContain("minX");
  });
});

it("reads back a dump of the whole registry", () => {
  const registry = registryOf(block(1, "Stone"), block(2, "Lamp"));
  const copy = Registry.deserialize(registry.serialize());
  expect([...copy.idMap]).toEqual([...registry.idMap]);
  expect(copy.blocksByName.get("lamp")?.faces).toEqual(
    registry.blocksById.get(2)?.faces,
  );
});
