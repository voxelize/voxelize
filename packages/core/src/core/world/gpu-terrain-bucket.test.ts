import {
  Box3,
  BufferAttribute,
  BufferGeometry,
  Frustum,
  Matrix4,
  MeshBasicNodeMaterial,
  Object3D,
  OrthographicCamera,
  PerspectiveCamera,
  Vector3,
  Vector4,
  WebGPUCoordinateSystem,
  WGSLNodeBuilder,
} from "three/webgpu";
import { describe, expect, it, vi } from "vitest";

import {
  mergeSectionGeometries,
  ScratchMergeStorage,
} from "./chunk-geometry-merge";
import {
  GpuTerrainArenas,
  GpuTerrainBucket,
  GpuTerrainCulls,
  startVertexCapacity,
} from "./gpu-terrain-bucket";
import { markShadowView } from "./shadow-casters";
import { POSITION_BLOCK_BIAS } from "./vertex-quantization";

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Missing test fixture");
  return value;
}

const UNITS = 8;

/** A section as `mergeSectionGeometries` lays one: a quad of `vertices / 4`. */
const section = (vertices: number, offset = 0) => {
  const geometry = new BufferGeometry();
  const positions = new Uint16Array(vertices * 4);
  for (let v = 0; v < vertices; v++) {
    positions[v * 4] = (v % 4) * UNITS + offset;
    positions[v * 4 + 1] = Math.floor(v / 4) * UNITS;
    positions[v * 4 + 2] = offset;
  }
  geometry.setAttribute("position", new BufferAttribute(positions, 4));
  geometry.setAttribute(
    "uv",
    new BufferAttribute(new Uint16Array(vertices * 2), 2, true),
  );
  geometry.setAttribute(
    "light",
    new BufferAttribute(new Int32Array(vertices).fill(7), 1),
  );
  geometry.setAttribute(
    "lightTwist",
    new BufferAttribute(new Uint8Array(vertices * 4), 4),
  );
  geometry.setAttribute(
    "normal",
    new BufferAttribute(new Int8Array(vertices * 4), 4, true),
  );
  const indices = new Uint32Array((vertices / 4) * 6);
  for (let q = 0; q < vertices / 4; q++) {
    indices.set(
      [0, 1, 2, 2, 1, 3].map((i) => i + q * 4),
      q * 6,
    );
  }
  geometry.setIndex(new BufferAttribute(indices, 1));
  return geometry;
};

const make = (
  cullPadding?: number,
  tightBounds?: boolean,
  reuseSmallTurns?: boolean,
  reuseOffscreenUpdates?: boolean,
) =>
  new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
    vertexCapacity: 1 << 14,
    sectionCapacity: 64,
    positionUnits: UNITS,
    cullPadding,
    tightBounds,
    reuseSmallTurns,
    reuseOffscreenUpdates,
  });

type Internals = {
  intersectingIndices(firstOnly: boolean, margin?: number): number;
  attributes: Map<string, BufferAttribute>;
  sectionIds: BufferAttribute;
  sourceIndex: BufferAttribute;
  records: BufferAttribute;
  flags: BufferAttribute;
  slots: Map<string, { id: number; vertexStart: number; indexStart: number }>;
};

describe("a bucket's starting room", () => {
  const FULL = 5 * 1024 * 1024;

  it("is the full room at the radius it was sized for and past it", () => {
    expect(startVertexCapacity(FULL, 8)).toBe(FULL);
    expect(startVertexCapacity(FULL, 16)).toBe(FULL);
  });

  it("is the share of it a smaller radius loads", () => {
    // 9 x 9 chunks of 17 x 17.
    expect(startVertexCapacity(FULL, 4)).toBe(Math.ceil((FULL * 81) / 289));
    expect(startVertexCapacity(FULL, 2)).toBeLessThan(
      startVertexCapacity(FULL, 4),
    );
  });

  it("never starts below a small bucket's room, nor above its own", () => {
    expect(startVertexCapacity(FULL, 0)).toBeGreaterThanOrEqual(1 << 17);
    expect(startVertexCapacity(1 << 14, 4)).toBe(1 << 14);
  });
});

describe("packed section ids", () => {
  const makeRigid = (sectionCapacity = 64) =>
    new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
      vertexCapacity: 512,
      sectionCapacity,
      positionUnits: UNITS,
      packSectionIds: true,
    });

  it("accepts the last uint16 id and keeps the input geometry untouched", () => {
    const bucket = makeRigid(65536);
    bucket["nextId"] = 65535;
    const input = section(8);
    bucket.setSectionGeometry("end", input, 0, 0, 0);
    const geometry = bucket.mesh.geometry;
    expect(geometry.hasAttribute("sectionId")).toBe(false);
    expect(bucket.packsSectionIds).toBe(true);
    for (let v = 0; v < 8; v++) {
      expect(geometry.getAttribute("position").getW(v)).toBe(65535);
      expect(input.getAttribute("position").getW(v)).toBe(0);
    }
    bucket.dispose();
  });

  it("keeps separate ids for wide tables and incompatible vertex layouts", () => {
    const wide = makeRigid(65537);
    wide["nextId"] = 65536;
    wide.setSectionGeometry("end", section(8), 0, 0, 0);
    expect(wide.mesh.geometry.getAttribute("sectionId").getX(0)).toBe(65536);
    expect(wide.packsSectionIds).toBe(false);
    wide.dispose();
    for (const position of [
      new BufferAttribute(new Uint16Array(12), 3),
      new BufferAttribute(new Uint16Array(16), 4, true),
      new BufferAttribute(new Float32Array(16), 4),
    ]) {
      const bucket = makeRigid();
      bucket.adoptLayout(section(4).setAttribute("position", position));
      expect(bucket.packsSectionIds).toBe(false);
      expect(bucket.mesh.geometry.hasAttribute("sectionId")).toBe(true);
      bucket.dispose();
    }
  });
});

const quadBucket = (packQuadIndices?: boolean) =>
  new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
    compact: true,
    reuseVertices: true,
    packQuadIndices,
    vertexCapacity: 1024,
    sectionCapacity: 64,
    positionUnits: UNITS,
  });

describe("quad source uploads", () => {
  const tag = 0x80000000;

  it("keeps the raw format by default, even for two standard diagonals", () => {
    const bucket = quadBucket();
    const geometry = section(8);
    required(geometry.getIndex()).array.set([4, 5, 7, 7, 6, 4], 6);
    bucket.setSectionGeometry("a", geometry, 0, 0, 0);
    const { flags, sourceIndex } = bucket as unknown as Internals;
    expect([...flags.array.slice(0, 4)]).toEqual([0, 12, 3, 1]);
    expect(sourceIndex.array.slice(0, 12)).toEqual(
      required(geometry.getIndex()).array,
    );
    bucket.dispose();
  });

  it("uploads one word per quad and patches only a changed fold while hidden", () => {
    const bucket = quadBucket(true);
    bucket.setSectionGeometry("a", section(8), 0, 0, 0);
    const { flags, sourceIndex, slots } = bucket as unknown as Internals;
    const geometry = section(12);
    required(geometry.getIndex()).array.set([4, 5, 7, 7, 6, 4], 6);
    const put = () => bucket.setSectionGeometry("b", geometry, 16, 0, 0);
    sourceIndex.clearUpdateRanges();
    put();
    const { id, vertexStart: v, indexStart: i } = required(slots.get("b"));
    const record = () => [...flags.array.slice(id * 4, id * 4 + 4)];
    const words = () => [...sourceIndex.array.slice(i, i + 3)];
    expect(record()).toEqual([tag + i, 18, 3, 1]);
    expect(words()).toEqual([v, tag + v + 4, v + 8]);
    expect(sourceIndex.updateRanges).toEqual([{ start: i, count: 3 }]);

    bucket.setSectionVisible("b", false);
    sourceIndex.clearUpdateRanges();
    required(geometry.getIndex()).array.set([4, 5, 6, 6, 5, 7], 6);
    put();
    expect(record()).toEqual([tag + i, 18, 2, 2]);
    expect(words()).toEqual([v, v + 4, v + 8]);
    expect(sourceIndex.updateRanges).toEqual([{ start: i + 1, count: 1 }]);

    sourceIndex.clearUpdateRanges();
    geometry.getAttribute("light").array.fill(3);
    put();
    expect(sourceIndex.updateRanges).toHaveLength(0);
    bucket.setSectionVisible("b", true);
    expect(record()).toEqual([tag + i, 18, 3, 2]);
    bucket.dispose();
  });

  it("rebases each part and changes format for a single custom triangle at the same length", () => {
    const bucket = quadBucket(true);
    const scratch = new ScratchMergeStorage();
    const parts = [
      [0, 1, 2, 2, 1, 3],
      [0, 1, 3, 3, 2, 0],
    ].map((indices, voxel) => ({
      voxel: voxel + 1,
      positions: new Uint16Array(12),
      uvs: new Uint16Array(8),
      lights: new Uint32Array(4),
      normals: new Int8Array(12),
      lightTwist: new Uint8Array(16),
      indices: new Uint32Array(indices),
    }));
    const put = (key: string) => {
      const geometry = required(
        mergeSectionGeometries(
          parts,
          {
            chunkSize: 16,
            positionUnits: UNITS,
            positionBias: POSITION_BLOCK_BIAS,
          },
          scratch.take,
          scratch.forGpuSlot,
        ),
      );
      bucket.setSectionGeometry(key, geometry, 0, 0, 0);
      expect(scratch.forGpuSlot.pendingIndices).toBeUndefined();
    };
    put("a");
    put("b");
    const { flags, sourceIndex, slots } = bucket as unknown as Internals;
    const { id, vertexStart: v, indexStart: i } = required(slots.get("b"));
    const record = () => [...flags.array.slice(id * 4, id * 4 + 4)];
    const words = (n: number) => [...sourceIndex.array.slice(i, i + n)];
    expect(v).toBeGreaterThan(0);
    expect(words(2)).toEqual([v, tag + v + 4]);
    expect(record()).toEqual([tag + i, 12, 3, 1]);

    sourceIndex.clearUpdateRanges();
    parts[1].indices[5] = 1;
    put("b");
    expect(record()).toEqual([i, 12, 3, 2]);
    expect(words(12)).toEqual(
      [0, 1, 2, 2, 1, 3, 4, 5, 7, 7, 6, 5].map((n) => n + v),
    );
    expect(sourceIndex.updateRanges).toEqual([{ start: i, count: 12 }]);

    sourceIndex.clearUpdateRanges();
    parts[1].indices[5] = 0;
    put("b");
    expect(words(2)).toEqual([v, tag + v + 4]);
    expect(record()).toEqual([tag + i, 12, 3, 3]);
    expect(sourceIndex.updateRanges).toEqual([{ start: i, count: 2 }]);
    bucket.dispose();
  });

  it("preserves a trailing triangle and restores visibility on slot reuse", () => {
    const bucket = quadBucket(true);
    const mixed = section(8);
    mixed.setIndex([0, 1, 2, 2, 1, 3, 4, 5, 6]);
    bucket.setSectionGeometry("a", mixed, 0, 0, 0);
    const { flags, sourceIndex, slots } = bucket as unknown as Internals;
    expect([...flags.array.slice(0, 4)]).toEqual([0, 9, 3, 1]);
    expect([...sourceIndex.array.slice(0, 9)]).toEqual([
      ...required(mixed.getIndex()).array,
    ]);
    bucket.setSectionVisible("a", false);
    bucket.clearSection("a");
    bucket.setSectionGeometry("b", section(8), 0, 0, 0);
    expect(required(slots.get("b")).id).toBe(0);
    expect([...flags.array.slice(0, 4)]).toEqual([tag, 12, 3, 2]);
    expect([...sourceIndex.array.slice(0, 2)]).toEqual([0, 4]);
    bucket.dispose();
  });
});

describe("GpuTerrainBucket", () => {
  it("writes a section's vertices, ids, rebased indices and record", () => {
    const bucket = make();
    const state = bucket as unknown as Internals;
    bucket.setSectionGeometry("a", section(8), 0, 0, 0);
    bucket.setSectionGeometry("b", section(8), 16, 32, 48);
    const b = required(state.slots.get("b"));
    expect(b.vertexStart).toBeGreaterThan(0);
    // Vertices land in the slot, tagged with its section.
    expect(required(state.attributes.get("light")).array[b.vertexStart]).toBe(
      7,
    );
    expect(state.sectionIds.array[b.vertexStart]).toBe(b.id);
    expect(state.sectionIds.array[b.vertexStart + 7]).toBe(b.id);
    // Indices point into the bucket's vertices.
    expect(state.sourceIndex.array[b.indexStart]).toBe(b.vertexStart);
    expect(state.sourceIndex.array[b.indexStart + 5]).toBe(b.vertexStart + 3);
    // Origin as the arenas' section transform, drawn as itself, a sphere
    // around the section.
    const record = Array.from(
      state.records.array.slice(b.id * 8, b.id * 8 + 8),
    );
    expect(record.slice(0, 4)).toEqual([
      16 - POSITION_BLOCK_BIAS,
      32 - POSITION_BLOCK_BIAS,
      48 - POSITION_BLOCK_BIAS,
      1,
    ]);
    expect(record[7]).toBeGreaterThan(0);
    // Its indices, shown and live (bits 1 | 2), first stamped.
    expect(Array.from(state.flags.array.slice(b.id * 4, b.id * 4 + 4))).toEqual(
      [b.indexStart, 12, 3, 1],
    );
  });

  it("places a float-position section (water) at its corner, unscaled", () => {
    const bucket = make();
    const state = bucket as unknown as Internals;
    const water = new BufferGeometry();
    water.setAttribute(
      "position",
      new BufferAttribute(
        new Float32Array([0, 0, 0, 16, 1, 16, 16, 1, 0, 0, 1, 16]),
        3,
      ),
    );
    water.setAttribute("light", new BufferAttribute(new Int32Array(4), 1));
    water.setIndex(new BufferAttribute(new Uint32Array([0, 1, 2, 2, 1, 3]), 1));
    bucket.setSectionGeometry("w", water, 32, 64, 96);
    const w = required(state.slots.get("w"));
    const record = Array.from(
      state.records.array.slice(w.id * 8, w.id * 8 + 8),
    );
    expect(record.slice(0, 3)).toEqual([32, 64, 96]);
    // The sphere in blocks: centred on the section's middle, not shrunk by
    // the quantized units.
    expect(record[4]).toBeCloseTo(40);
    expect(record[6]).toBeCloseTo(104);
    expect(record[7]).toBeGreaterThan(10);
  });

  it("keeps a section's reveal and visibility through a remesh in place", () => {
    const bucket = make();
    const state = bucket as unknown as Internals;
    bucket.setSectionGeometry("a", section(8), 0, 0, 0);
    bucket.setSectionReveal("a", 0.25);
    bucket.setSectionVisible("a", false);
    bucket.setSectionGeometry("a", section(8, 1), 0, 0, 0);
    const a = required(state.slots.get("a"));
    expect(state.records.array[a.id * 8 + 3]).toBe(0.25);
    // Live, not shown.
    expect(state.flags.array[a.id * 4 + 2]).toBe(2);
  });

  it("gives a cleared slot to the next section of its size, drawn afresh", () => {
    const bucket = make();
    const state = bucket as unknown as Internals;
    bucket.setSectionGeometry("a", section(8), 0, 0, 0);
    const a = required(state.slots.get("a"));
    bucket.setSectionReveal("a", 0.5);
    bucket.clearSection("a");
    expect(state.flags.array[a.id * 4 + 2] & 2).toBe(0);
    bucket.setSectionGeometry("b", section(8), 0, 0, 0);
    const b = required(state.slots.get("b"));
    expect(b.id).toBe(a.id);
    expect(b.vertexStart).toBe(a.vertexStart);
    expect(state.records.array[b.id * 8 + 3]).toBe(1);
    expect(state.flags.array[b.id * 4 + 2]).toBe(3);
  });

  it("grows past its room, keeping every section it held", () => {
    const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
      vertexCapacity: 1024,
      sectionCapacity: 64,
      positionUnits: UNITS,
    });
    const state = bucket as unknown as Internals;
    const before = bucket.mesh.geometry;
    for (let i = 0; i < 6; i++) {
      bucket.setSectionGeometry(`s${i}`, section(256), i * 16, 0, 0);
    }
    expect(bucket.mesh.geometry).not.toBe(before);
    expect(bucket.stats.vertexCapacity).toBeGreaterThan(1024);
    // Bounds come with the geometry, so three never scans its vertices for
    // them (a 200 ms frame on a bucket of millions).
    expect(bucket.mesh.geometry.boundingSphere?.radius).toBe(Infinity);
    expect(bucket.mesh.geometry.boundingBox?.max.x).toBe(Infinity);
    for (let i = 0; i < 6; i++) {
      const slot = required(state.slots.get(`s${i}`));
      expect(state.sectionIds.array[slot.vertexStart]).toBe(slot.id);
      expect(
        required(state.attributes.get("light")).array[slot.vertexStart],
      ).toBe(7);
      expect(state.sourceIndex.array[slot.indexStart]).toBe(slot.vertexStart);
    }
  });

  it("gives a section the room sections of other sizes left, before its end moves on", () => {
    const bucket = make();
    const state = bucket as unknown as Internals;
    // Four small sections side by side (a slot of 256 each), one that stays.
    for (let i = 0; i < 4; i++) {
      bucket.setSectionGeometry(`small${i}`, section(200), i * 16, 0, 0);
    }
    bucket.setSectionGeometry("keeper", section(200), 80, 0, 0);
    const end = bucket.stats.vertices;
    expect(end).toBe(5 * 256);
    for (let i = 0; i < 4; i++) bucket.clearSection(`small${i}`);

    // No slot of its size (1024) was ever freed: the four hold it together.
    bucket.setSectionGeometry("large", section(900), 0, 16, 0);
    expect(bucket.stats.vertices).toBe(end);
    const large = required(state.slots.get("large"));
    expect(large.vertexStart).toBe(0);
    expect(large.indexStart).toBe(0);
    expect(state.sectionIds.array[0]).toBe(large.id);
    expect(state.sectionIds.array[899]).toBe(large.id);
    expect(state.sourceIndex.array[large.indexStart + 6]).toBe(4);
    // What stayed is as it was.
    const keeper = required(state.slots.get("keeper"));
    expect(keeper.id).not.toBe(large.id);
    expect(state.sectionIds.array[keeper.vertexStart]).toBe(keeper.id);
    expect(state.sourceIndex.array[keeper.indexStart]).toBe(keeper.vertexStart);
  });

  it("carves a small section out of a larger one's room, its indices as far along as its vertices", () => {
    const bucket = make();
    const state = bucket as unknown as Internals;
    bucket.setSectionGeometry("large", section(900), 0, 0, 0);
    bucket.setSectionGeometry("keeper", section(200), 16, 0, 0);
    const end = bucket.stats.vertices;
    bucket.clearSection("large");

    bucket.setSectionGeometry("a", section(200), 0, 16, 0);
    bucket.setSectionGeometry("b", section(460), 0, 32, 0);
    expect(bucket.stats.vertices).toBe(end);
    const a = required(state.slots.get("a"));
    const b = required(state.slots.get("b"));
    expect([a.vertexStart, b.vertexStart]).toEqual([0, 256]);
    for (const slot of [a, b]) {
      expect(slot.indexStart).toBe(slot.vertexStart * 1.5);
      expect(state.sectionIds.array[slot.vertexStart]).toBe(slot.id);
      expect(state.sourceIndex.array[slot.indexStart]).toBe(slot.vertexStart);
      const flagAt = slot.id * 4;
      expect(state.flags.array[flagAt]).toBe(slot.indexStart);
    }
    expect(a.id).not.toBe(b.id);
  });

  it("pulls its end back over the room sections at its end leave", () => {
    const bucket = make();
    const state = bucket as unknown as Internals;
    for (const key of ["a", "b", "c"]) {
      bucket.setSectionGeometry(key, section(200), 0, 0, 0);
    }
    expect(bucket.stats.vertices).toBe(768);
    bucket.clearSection("c");
    expect(bucket.stats.vertices).toBe(512);
    // Freed in the middle: the end stays, the room waits for a section.
    bucket.clearSection("a");
    expect(bucket.stats.vertices).toBe(512);
    bucket.clearSection("b");
    expect(bucket.stats.vertices).toBe(0);
    bucket.setSectionGeometry("d", section(460), 0, 0, 0);
    expect(required(state.slots.get("d")).vertexStart).toBe(0);
    expect(bucket.stats.vertices).toBe(512);
  });

  it("gives back the end of a slot whose section came back much smaller, the section staying put", () => {
    const bucket = make();
    const state = bucket as unknown as Internals;
    bucket.setSectionGeometry("edge", section(900), 0, 0, 0);
    bucket.setSectionGeometry("keeper", section(200), 16, 0, 0);
    const before = { ...required(state.slots.get("edge")) };
    expect(bucket.stats.vertices).toBe(1024 + 256);

    // A little smaller: the slot is kept whole.
    bucket.setSectionGeometry("edge", section(800), 0, 0, 0);
    bucket.setSectionGeometry("probe", section(200), 32, 0, 0);
    expect(required(state.slots.get("probe")).vertexStart).toBe(1024 + 256);
    bucket.clearSection("probe");

    // Less than half: it keeps a slot of 512 where it was, same id.
    bucket.setSectionGeometry("edge", section(400), 0, 0, 0);
    const edge = required(state.slots.get("edge"));
    expect(edge.id).toBe(before.id);
    expect(edge.vertexStart).toBe(before.vertexStart);
    expect(edge.indexStart).toBe(before.indexStart);
    expect(state.sourceIndex.array[edge.indexStart + 6]).toBe(4);
    // What it gave back holds the next sections, before the end moves on.
    bucket.setSectionGeometry("a", section(200), 32, 0, 0);
    bucket.setSectionGeometry("b", section(200), 48, 0, 0);
    expect(required(state.slots.get("a")).vertexStart).toBe(512);
    expect(required(state.slots.get("b")).vertexStart).toBe(768);
    expect(bucket.stats.vertices).toBe(1024 + 256);
    // And it moves when it outgrows what it kept.
    bucket.setSectionGeometry("edge", section(900), 0, 0, 0);
    expect(required(state.slots.get("edge")).vertexStart).toBe(1024 + 256);
  });

  it("pulls its end back when the section at its end shrinks", () => {
    const bucket = make();
    bucket.setSectionGeometry("a", section(200), 0, 0, 0);
    bucket.setSectionGeometry("last", section(900), 16, 0, 0);
    expect(bucket.stats.vertices).toBe(256 + 1024);
    bucket.setSectionGeometry("last", section(200), 16, 0, 0);
    expect(bucket.stats.vertices).toBe(256 + 256);
  });

  it("leaves a warmup tint untouched until real tint data arrives, then clears it on reuse", () => {
    const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
      vertexCapacity: 768,
      sectionCapacity: 64,
      positionUnits: UNITS,
      compact: true,
    });
    const tinted = section(8);
    tinted.setAttribute(
      "biomeTint",
      new BufferAttribute(new Uint8Array(32).fill(127), 4, true),
    );
    bucket.adoptLayout(tinted);
    const state = bucket as unknown as Internals;
    const tint = required(state.attributes.get("biomeTint"));
    bucket.setSectionGeometry("a", section(8), 0, 0, 0);
    expect(tint.updateRanges).toHaveLength(0);
    bucket.setSectionGeometry("a", tinted, 0, 0, 0);
    expect(tint.updateRanges).toHaveLength(1);
    expect(tint.array[31]).toBe(127);
    bucket.clearSection("a");
    bucket.setSectionGeometry("b", section(8), 0, 0, 0);
    expect(tint.updateRanges).toHaveLength(2);
    expect(tint.array[31]).toBe(0);
  });

  it("keeps compact slot tags and rebased indices through growth, edits and recycling", () => {
    const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
      vertexCapacity: 32,
      sectionCapacity: 64,
      positionUnits: UNITS,
      compact: true,
    });
    const state = bucket as unknown as Internals;
    const counts = new Map<string, number>();
    const put = (key: string, n: number) => {
      bucket.setSectionGeometry(key, section(n), 0, 0, 0);
      counts.set(key, n);
      for (const [name, size] of counts) {
        const { id, vertexStart, indexStart } = required(state.slots.get(name));
        expect(vertexStart % 4).toBe(0);
        expect(indexStart).toBe(vertexStart * 1.5);
        expect(
          state.sectionIds.array
            .slice(vertexStart, vertexStart + size)
            .every((tag) => tag === id),
        ).toBe(true);
        expect(state.sourceIndex.array[indexStart + size * 1.5 - 1]).toBe(
          vertexStart + size - 1,
        );
      }
    };
    put("a", 12);
    put("b", 20);
    expect(bucket.stats.vertices).toBe(32);
    put("c", 16);
    put("b", 24); // growth moves it to a roomier slot
    const start = required(state.slots.get("b")).vertexStart;
    put("d", 20);
    expect(required(state.slots.get("d")).vertexStart).toBe(12);
    put("b", 36);
    expect(required(state.slots.get("b")).vertexStart).toBe(start);
    put("a", 1276);
    put("a", 180);
    put("e", 920);
    put("a", 228);
    put("a", 1060);
    expect(bucket.stats.vertexCapacity).toBeGreaterThan(32);
  });

  it("holds its size over a journey whose sections change size", () => {
    const bucket = make();
    const capacity = bucket.stats.vertexCapacity;
    const live: string[] = [];
    let next = 0;
    // A window of sixteen sections, the oldest leaving as a new one comes:
    // small ones, then twice their size, then small again.
    const travel = (vertices: number, steps: number) => {
      for (let step = 0; step < steps; step++) {
        if (live.length === 16) bucket.clearSection(required(live.shift()));
        const key = `s${next++}`;
        bucket.setSectionGeometry(key, section(vertices), next * 16, 0, 0);
        live.push(key);
      }
    };
    travel(200, 16);
    expect(bucket.stats.vertices).toBe(16 * 256);
    travel(460, 64);
    // Sixteen slots of 512, and no more than the room they need.
    expect(bucket.stats.vertices).toBeLessThanOrEqual(16 * 512 + 512);
    travel(200, 64);
    expect(bucket.stats.vertices).toBeLessThanOrEqual(16 * 256 + 512);
    travel(460, 64);
    travel(200, 64);
    expect(bucket.stats.vertices).toBeLessThanOrEqual(16 * 256 + 512);
    expect(bucket.stats.vertexCapacity).toBe(capacity);
    expect(bucket.stats.sections).toBe(16);
  });

  it("grows into a size made and compiled ahead, keeping its sections", async () => {
    const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
      vertexCapacity: 1024,
      sectionCapacity: 64,
      positionUnits: UNITS,
    });
    const compiled: unknown[][] = [];
    const renderer = {
      compileComputeAsync: async (kernels: unknown[]) => {
        compiled.push(kernels);
      },
      _attributes: { update: () => {} },
    } as never;
    await bucket.compileCulls(renderer);
    const state = bucket as unknown as Internals & {
      views: { main: { kernels: unknown; packed: unknown } };
      nextGrowth: {
        views: Map<unknown, { kernels: unknown; packed: unknown }>;
      } | null;
    };
    // A 128-vertex section takes a 256-vertex slot. Three quarters full:
    // the next size is made and its culls compiled.
    for (let i = 0; i < 3; i++) {
      bucket.setSectionGeometry(`s${i}`, section(128), i * 16, 0, 0);
    }
    expect(state.nextGrowth).not.toBeNull();
    expect(compiled).toHaveLength(2);
    const ahead = required(
      required(state.nextGrowth).views.get(state.views.main),
    );
    // Its pipelines land.
    await new Promise((resolve) => setTimeout(resolve));
    // The grow takes it: no cull is built on the frame that dispatches it.
    bucket.setSectionGeometry("s3", section(128), 48, 0, 0);
    bucket.setSectionGeometry("s4", section(128), 64, 0, 0);
    expect(bucket.stats.vertexCapacity).toBe(2048);
    expect(state.views.main.kernels).toBe(ahead.kernels);
    expect(state.views.main.packed).toBe(ahead.packed);
    for (let i = 0; i < 5; i++) {
      const slot = required(state.slots.get(`s${i}`));
      expect(state.sourceIndex.array[slot.indexStart]).toBe(slot.vertexStart);
    }
    // The ahead buffer is already on the GPU, so three uploads only its
    // update ranges: they must cover every section held before the grow,
    // not just the one written after it.
    const ranges = (
      state.sourceIndex as BufferAttribute & {
        updateRanges: { start: number; count: number }[];
      }
    ).updateRanges;
    const covered = (index: number) =>
      ranges.some((r) => index >= r.start && index < r.start + r.count);
    for (let i = 0; i < 5; i++) {
      const slot = required(state.slots.get(`s${i}`));
      expect(covered(slot.indexStart)).toBe(true);
    }
  });

  it("holds no array for a buffer only the GPU fills, made at its full length", async () => {
    const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
      vertexCapacity: 1024,
      sectionCapacity: 64,
      positionUnits: UNITS,
    });
    // What three makes each GPU buffer from: its type, and the array's
    // length at that moment (the buffer's size).
    const made = new Map<unknown, { type: number; length: number }>();
    const renderer = {
      compileComputeAsync: async () => {},
      _attributes: {
        update: (attribute: BufferAttribute, type: number) => {
          if (made.has(attribute)) return;
          made.set(attribute, { type, length: attribute.array.length });
        },
      },
    } as never;
    type View = { packed: BufferAttribute };
    const state = bucket as unknown as Internals & {
      views: { main: View; shadow: View };
      nextGrowth: {
        sourceIndex: BufferAttribute;
        views: Map<View, View>;
      } | null;
    };
    const INDEX = 2;
    const STORAGE = 3;
    const onGpuAlone = (
      attribute: BufferAttribute,
      type: number,
      count: number,
    ) => {
      expect(made.get(attribute)).toEqual({ type, length: count });
      expect(attribute.count).toBe(count);
      expect(attribute.array).toHaveLength(0);
      // The backend reads a list's index format off its array's type.
      expect(attribute.array).toBeInstanceOf(Uint32Array);
    };

    await bucket.compileCulls(renderer);
    onGpuAlone(state.views.main.packed, INDEX, 1536);
    onGpuAlone(state.views.shadow.packed, INDEX, 1536);

    // Three quarters full: the next size is made ahead, on the GPU alone.
    for (let i = 0; i < 3; i++) {
      bucket.setSectionGeometry(`s${i}`, section(128), i * 16, 0, 0);
    }
    const ahead = required(state.nextGrowth);
    onGpuAlone(ahead.sourceIndex, STORAGE, 3072);
    onGpuAlone(required(ahead.views.get(state.views.main)).packed, INDEX, 3072);
    onGpuAlone(
      required(ahead.views.get(state.views.shadow)).packed,
      INDEX,
      3072,
    );

    // The grow takes them: the indices get their array, the lists none.
    await new Promise((resolve) => setTimeout(resolve));
    bucket.setSectionGeometry("s3", section(128), 48, 0, 0);
    bucket.setSectionGeometry("s4", section(128), 64, 0, 0);
    expect(state.sourceIndex).toBe(ahead.sourceIndex);
    expect(state.sourceIndex.array).toHaveLength(3072);
    for (let i = 0; i < 5; i++) {
      const slot = required(state.slots.get(`s${i}`));
      expect(state.sourceIndex.array[slot.indexStart]).toBe(slot.vertexStart);
    }
    onGpuAlone(state.views.main.packed, INDEX, 3072);
    onGpuAlone(state.views.shadow.packed, INDEX, 3072);
  });

  it("lays out a bucket with no sections as another's, for its pipelines", () => {
    const source = make();
    source.setSectionGeometry("a", section(8), 0, 0, 0);
    const empty = make();
    expect(empty.hasLayout).toBe(false);
    empty.adoptLayout(source.mesh.geometry);
    expect(empty.hasLayout).toBe(true);
    const from = source.mesh.geometry.attributes;
    const to = empty.mesh.geometry.attributes;
    for (const name of Object.keys(from)) {
      expect(to[name].array.constructor).toBe(from[name].array.constructor);
      expect(to[name].itemSize).toBe(from[name].itemSize);
      expect(to[name].normalized).toBe(from[name].normalized);
    }
    // Its own first section then fits the layout it already has.
    empty.setSectionGeometry("b", section(8), 0, 0, 0);
    expect(empty.mesh.geometry.attributes.light.array[0]).toBe(7);
  });

  it("stamps a section each time its indices are written", () => {
    const bucket = make();
    const stamp = () => (bucket as unknown as Internals).flags.array[3];
    bucket.setSectionGeometry("a", section(8), 0, 0, 0);
    expect(stamp()).toBe(1);
    // A remesh in place: the views' copies of it are stale.
    bucket.setSectionGeometry("a", section(8), 0, 0, 0);
    expect(stamp()).toBe(2);
    // A reveal or a visibility change moves no indices.
    bucket.setSectionReveal("a", 0.5);
    bucket.setSectionVisible("a", false);
    expect(stamp()).toBe(2);
  });

  it("takes a freed slot's id when the records are full", () => {
    const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
      vertexCapacity: 1 << 14,
      sectionCapacity: 2,
      positionUnits: UNITS,
    });
    const state = bucket as unknown as Internals;
    bucket.setSectionGeometry("a", section(8), 0, 0, 0);
    bucket.setSectionGeometry("b", section(8), 0, 0, 0);
    const a = required(state.slots.get("a"));
    bucket.clearSection("a");
    // Too large for a's freed slot: a new range under a's id.
    bucket.setSectionGeometry("c", section(1024), 0, 0, 0);
    const c = required(state.slots.get("c"));
    expect(c.id).toBe(a.id);
    expect(c.vertexStart).not.toBe(a.vertexStart);
  });

  it("clears a chunk's every level through the arenas surface", () => {
    const arenas = new GpuTerrainArenas(make());
    arenas.setSectionGeometry(1, 2, 0, section(8), 0, 0, 0);
    arenas.setSectionGeometry(1, 2, 3, section(8), 0, 0, 0);
    arenas.setSectionGeometry(4, 2, 0, section(8), 0, 0, 0);
    arenas.clearChunk(1, 2);
    expect(arenas.bucket.hasSection("1,2,0")).toBe(false);
    expect(arenas.bucket.hasSection("1,2,3")).toBe(false);
    expect(arenas.bucket.hasSection("4,2,0")).toBe(true);
    expect(arenas.stats.sections).toBe(1);
  });
  describe("on the GPU", () => {
    type Buffer = { label: string; size: number; usage: number };
    type Ranged = BufferAttribute & {
      updateRanges: { start: number; count: number }[];
    };
    describe("compact upload page", () => {
      const fixture = () => {
        const uploads = new GpuTerrainCulls()["uploads"];
        const storage = new Map<
          BufferAttribute,
          {
            version: number;
            buffer: { data: Uint8Array; size: number; usage: number };
            _paddedItemSize?: number;
          }
        >();
        const create = (bytes: number) => {
          // An offset view catches copies made from the backing store's start.
          const array = new Uint16Array(new ArrayBuffer(bytes + 8), 8);
          const attribute = new BufferAttribute(array, 2);
          const data = new Uint8Array(bytes).fill(0xff);
          storage.set(attribute, {
            version: 0,
            buffer: { data, size: bytes, usage: 8 },
          });
          attribute.needsUpdate = true;
          return attribute;
        };
        const get = (attribute: BufferAttribute) => {
          const state = storage.get(attribute);
          if (!state) throw new Error("Unknown test attribute");
          return state;
        };
        const destroy = vi.fn();
        type Page = { data: Uint8Array };
        const createBuffer = vi.fn(({ size }: { size: number }) => {
          const data = new Uint8Array(size);
          return {
            data,
            destroy,
            unmap: vi.fn(),
            getMappedRange: () => data.buffer,
          };
        });
        const submit = vi.fn((commands: Array<Array<() => void>>) =>
          commands.flat().forEach((copy) => copy()),
        );
        const renderer = {
          backend: {
            isWebGPUBackend: true,
            get,
            device: {
              createBuffer,
              createCommandEncoder: () => {
                const copies: Array<() => void> = [];
                return {
                  copyBufferToBuffer: (
                    page: Page,
                    from: number,
                    to: Page,
                    dest: number,
                    size: number,
                  ) =>
                    copies.push(() =>
                      to.data.set(page.data.subarray(from, from + size), dest),
                    ),
                  finish: () => copies,
                };
              },
              queue: { submit },
            },
          },
          _attributes: { get },
        } as never;
        return {
          uploads,
          renderer,
          create,
          get,
          createBuffer,
          submit,
          destroy,
        };
      };

      it("scatters exactly the changed bytes in one submission and keeps GPU-only gaps intact", () => {
        const {
          uploads,
          renderer,
          create,
          get,
          createBuffer,
          submit,
          destroy,
        } = fixture();
        const a = create(4096);
        const b = create(2048);
        a.array.fill(0x2424);
        a.addUpdateRange(2, 256);
        a.addUpdateRange(1024, 256);
        b.array.fill(0x6767);
        b.addUpdateRange(0, 1024);
        uploads.add(a);
        uploads.add(b);
        uploads.flush(renderer);
        expect(createBuffer).toHaveBeenCalledWith({
          label: "terrain uploads",
          size: 3072,
          usage: 4,
          mappedAtCreation: true,
        });
        expect(createBuffer.mock.results[0].value.unmap).toHaveBeenCalledOnce();
        expect(submit).toHaveBeenCalledTimes(1);
        const expected = new Uint8Array(4096).fill(255);
        expected.fill(0x24, 4, 516);
        expected.fill(0x24, 2048, 2560);
        expect(get(a).buffer.data).toEqual(expected);
        expect(get(b).buffer.data).toEqual(new Uint8Array(2048).fill(0x67));
        expect(get(a).version).toBe(a.version);
        expect(b.updateRanges).toHaveLength(0);
        // The next edit can be in another pass of this same frame.
        a.array.fill(0x3535);
        a.addUpdateRange(512, 512);
        a.needsUpdate = true;
        uploads.add(a);
        uploads.flush(renderer);
        expect(get(a).buffer.data).toEqual(expected.fill(0x35, 1024, 2048));
        expect(get(a).version).toBe(a.version);
        expect(createBuffer).toHaveBeenCalledTimes(2);
        expect(destroy).toHaveBeenCalledTimes(2);
      });

      it("leaves three all ranges for overflow, padding, unaligned and small edits", () => {
        const { uploads, renderer, create, get, submit } = fixture();
        const full = create(1024 * 1024);
        full.addUpdateRange(0, full.array.length);
        const overflow = create(4096);
        overflow.addUpdateRange(0, 512);
        overflow.addUpdateRange(600, 512);
        uploads.add(full);
        uploads.add(overflow);
        uploads.flush(renderer);
        expect(full.updateRanges).toHaveLength(0);
        expect(overflow.updateRanges).toHaveLength(2);
        expect(get(overflow).version).toBe(0);
        const padded = create(4096);
        get(padded)._paddedItemSize = 4;
        padded.addUpdateRange(0, 1024);
        const odd = create(4096);
        odd.addUpdateRange(1, 1024);
        const small = create(4096);
        small.addUpdateRange(0, 8);
        for (const attribute of [padded, odd, small]) uploads.add(attribute);
        uploads.flush(renderer);
        expect(submit).toHaveBeenCalledOnce();
        for (const attribute of [padded, odd, small]) {
          expect(get(attribute).version).toBe(0);
          expect(attribute.updateRanges).toHaveLength(1);
        }
      });
    });

    /**
     * A stand-in for three on WebGPU: buffers as plain records, three's
     * make-or-upload rule for an attribute, and every device call in order.
     */
    const gpu = () => {
      const records = new WeakMap<object, { buffer?: Buffer }>();
      const versions = new WeakMap<object, number>();
      /** Buffers three made its own way: mapped, the whole array copied in. */
      const copiedIn = new Set<Buffer>();
      const events: (
        | { kind: "upload"; attribute: Ranged; ranges: Ranged["updateRanges"] }
        | { kind: "copy"; source: Buffer; target: Buffer; size: number }
      )[] = [];
      const backend = {
        isWebGPUBackend: true,
        device: {
          createBuffer: (descriptor: Buffer): Buffer => ({ ...descriptor }),
          createCommandEncoder: () => {
            const queued: (typeof events)[number][] = [];
            return {
              copyBufferToBuffer: (
                source: Buffer,
                _from: number,
                target: Buffer,
                _to: number,
                size: number,
              ) => queued.push({ kind: "copy", source, target, size }),
              finish: () => queued,
            };
          },
          queue: {
            submit: (commands: (typeof events)[]) =>
              events.push(...commands.flat()),
          },
        },
        get: (attribute: object) => {
          let record = records.get(attribute);
          if (!record) records.set(attribute, (record = {}));
          return record;
        },
      };
      const update = (attribute: Ranged) => {
        const record = backend.get(attribute);
        if (!versions.has(attribute)) {
          if (!record.buffer) {
            record.buffer = {
              label: attribute.name,
              size: attribute.array.byteLength,
              usage: 0,
            };
            copiedIn.add(record.buffer);
          }
        } else if (required(versions.get(attribute)) < attribute.version) {
          events.push({
            kind: "upload",
            attribute,
            ranges: attribute.updateRanges.map((range) => ({ ...range })),
          });
          attribute.clearUpdateRanges();
        }
        versions.set(attribute, attribute.version);
      };
      const renderer = {
        backend,
        compileComputeAsync: async () => {},
        _attributes: { update },
      } as never;
      return { renderer, backend, events, copiedIn, update };
    };

    type State = Internals & {
      views: { main: { packed: BufferAttribute } };
      nextGrowth: { sourceIndex: BufferAttribute } | null;
    };

    const small = (mergeUploadRanges?: boolean) =>
      new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
        vertexCapacity: 1024,
        sectionCapacity: 64,
        positionUnits: UNITS,
        mergeUploadRanges,
      });

    /** What a frame that draws the bucket does to its buffers. */
    const draw = (
      bucket: GpuTerrainBucket,
      update: (attribute: Ranged) => void,
    ) => {
      const state = bucket as unknown as State;
      for (const attribute of Object.values(bucket.mesh.geometry.attributes)) {
        update(attribute as Ranged);
      }
      update(state.sourceIndex as Ranged);
    };

    it("reduces upload ranges for an identical sequence of arrivals, remeshes and fades", () => {
      // Three's WebGPU backend submits one write per aligned range. Count
      // those ranges and their bytes, independent of timing or a real GPU.
      const measure = (
        mergeUploadRanges?: boolean,
        compact = false,
        packSectionIds = false,
        reuseVertices = false,
      ) => {
        const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
          vertexCapacity: 8192,
          sectionCapacity: 64,
          positionUnits: UNITS,
          compact,
          packSectionIds,
          reuseVertices,
          mergeUploadRanges,
        });
        const state = bucket as unknown as State;
        const { renderer, events, update } = gpu();
        const camera = new PerspectiveCamera();
        const matrix = new Matrix4();
        const frame = () => {
          bucket.prepareCull(renderer, camera, matrix);
          draw(bucket, update);
          update(state.records);
          update(state.flags);
          let writes = 0;
          let bytes = 0;
          for (const event of events) {
            if (event.kind !== "upload") continue;
            for (const range of event.ranges) {
              writes += 1;
              bytes += range.count * event.attribute.array.BYTES_PER_ELEMENT;
            }
          }
          events.length = 0;
          return { writes, bytes };
        };
        const mesh = section(64);
        bucket.adoptLayout(mesh);
        frame(); // Initialize empty GPU buffers before counting writes.
        const put = (i: number) =>
          bucket.setSectionGeometry(String(i), mesh, i * 16, 0, 0);
        for (let i = 0; i < 16; i++) put(i);
        const arrivals = frame();
        for (let i = 0; i < 16; i++) put(i);
        for (let i = 15; i >= 0; i--) put(i);
        const remeshes = frame();
        for (let i = 15; i >= 0; i--) {
          bucket.setSectionVisible(String(i), false);
          bucket.setSectionReveal(String(i), 0.5);
        }
        return [arrivals, remeshes, frame()];
      };
      expect(measure()).toEqual([
        { writes: 144, bytes: 35584 },
        { writes: 288, bytes: 71168 },
        { writes: 32, bytes: 128 },
      ]);
      expect(measure(true)).toEqual([
        { writes: 114, bytes: 35584 },
        { writes: 114, bytes: 35584 },
        { writes: 2, bytes: 728 },
      ]);
      expect(measure(false, true)).toEqual([
        { writes: 9, bytes: 35584 },
        { writes: 5, bytes: 24576 },
        { writes: 2, bytes: 728 },
      ]);
      expect(measure(false, true, true)).toEqual([
        { writes: 8, bytes: 31488 },
        { writes: 5, bytes: 24576 },
        { writes: 2, bytes: 728 },
      ]);
      expect(measure(false, true, true, true)).toEqual([
        { writes: 8, bytes: 31488 },
        { writes: 0, bytes: 0 },
        { writes: 2, bytes: 728 },
      ]);
    });

    it("patches only changed words and preserves earlier pending writes", () => {
      for (const packSectionIds of [false, true]) {
        const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
          compact: true,
          reuseVertices: true,
          packSectionIds,
          vertexCapacity: 1024,
          sectionCapacity: 64,
          positionUnits: UNITS,
        });
        const mesh = section(16);
        const put = () => bucket.setSectionGeometry("b", mesh, 16, 0, 0);
        bucket.setSectionGeometry("a", section(8), 0, 0, 0);
        put();
        const { attributes } = bucket as unknown as State;
        const ranges = (key: string) =>
          required(attributes.get(key)).updateRanges;
        for (const attr of attributes.values()) attr.clearUpdateRanges();
        mesh.getAttribute("light").array[2] = 42;
        mesh.getAttribute("lightTwist").array[13] = 11;
        put();
        put();
        expect(ranges("light")).toEqual([{ start: 10, count: 1 }]);
        expect(ranges("lightTwist")).toEqual([{ start: 44, count: 4 }]);
        expect(ranges("normal")).toEqual([]);
        expect(ranges("position")).toEqual([]);
        mesh.getAttribute("uv").array[1] = 1;
        mesh.getAttribute("uv").array[8] = 1;
        put();
        expect(ranges("uv")).toEqual([{ start: 16, count: 10 }]);
        expect(ranges("light")).toHaveLength(1);
        mesh.getAttribute("position").array[6]++;
        put();
        put();
        // The first packed vertex matches, including the nonzero id.
        // Untagged attributes still narrow to the exact changed word.
        expect(ranges("position")).toEqual([
          packSectionIds ? { start: 36, count: 60 } : { start: 38, count: 2 },
        ]);
        expect(required(attributes.get("position")).array[38]).toBe(1);
        bucket.clearSection("b");
        for (const attr of attributes.values()) attr.clearUpdateRanges();
        put();
        expect(ranges("normal")).toHaveLength(1);
        expect(ranges("light")).toHaveLength(1);
        expect(ranges("position")[0].count).toBe(16 * 4);
        bucket.dispose();
      }
    });

    it("shortens a visible list without rewriting its prefix and initializes a regrown tail", () => {
      for (const [packSectionIds, packQuadIndices] of [
        [false, false],
        [true, false],
        [false, true],
        [true, true],
      ]) {
        const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
          compact: true,
          reuseVertices: true,
          packSectionIds,
          packQuadIndices,
          vertexCapacity: 1024,
          sectionCapacity: 64,
          positionUnits: UNITS,
        });
        const { renderer } = gpu();
        const camera = new PerspectiveCamera();
        const matrix = new Matrix4();
        const cull = () => bucket.prepareCull(renderer, camera, matrix);
        const state = bucket as unknown as State;
        const put = (n: number) =>
          bucket.setSectionGeometry("b", section(n), 16, 0, 0);
        bucket.setSectionGeometry("a", section(8), 0, 0, 0);
        put(512);
        expect(cull()).not.toBeNull();
        const { vertexStart, indexStart, id } = required(state.slots.get("b"));
        const { sourceIndex, attributes, flags } = state;
        for (const a of [sourceIndex, flags, ...attributes.values()])
          a.clearUpdateRanges();

        // Return the second half of the slot to the allocator. The new
        // end must retire the missing triangles in every packed view.
        put(80);
        expect(bucket.stats.vertices).toBe(vertexStart + 256);
        expect(flags.array[id * 4 + 1]).toBe(120);
        expect(flags.array[id * 4 + 3]).toBe(2);
        expect(flags.updateRanges).toHaveLength(1);
        expect(cull()).not.toBeNull();
        put(80);
        expect(cull()).toBeNull();
        for (const a of [sourceIndex, ...attributes.values()])
          expect(a.updateRanges).toEqual([]);

        // Old bytes still match by coincidence beyond the live prefix.
        // A longer list must initialize those words again.
        put(128);
        const divisor = packQuadIndices ? 6 : 1;
        expect(sourceIndex.updateRanges).toEqual([
          { start: indexStart + 120 / divisor, count: 72 / divisor },
        ]);
        for (const a of attributes.values()) {
          expect(a.updateRanges).toEqual([
            { start: (vertexStart + 80) * a.itemSize, count: 48 * a.itemSize },
          ]);
        }
        expect(flags.array[id * 4 + 1]).toBe(192);
        expect(flags.array[id * 4 + 3]).toBe(3);

        put(80);
        for (const a of [sourceIndex, flags, ...attributes.values()])
          a.clearUpdateRanges();
        const edited = section(128);
        edited.getAttribute("light").array[11] = 31;
        required(edited.getIndex()).array.set([4, 5, 7, 7, 6, 4], 6);
        bucket.setSectionGeometry("b", edited, 16, 0, 0);
        const light = required(attributes.get("light"));
        expect(light.array[vertexStart + 11]).toBe(31);
        expect(light.updateRanges).toEqual([
          { start: vertexStart + 11, count: 117 },
        ]);
        const first = packQuadIndices ? 1 : 8;
        expect(sourceIndex.updateRanges).toEqual([
          { start: indexStart + first, count: 192 / divisor - first },
        ]);
        bucket.dispose();
      }
    });

    it("starts a regrown channel on the containing word after a triangle", () => {
      const bucket = quadBucket(true);
      const { attributes, sourceIndex } = bucket as unknown as State;
      const put = (n: number) => {
        const mesh = new BufferGeometry();
        mesh.setAttribute(
          "normal",
          new BufferAttribute(new Int8Array(n * 3), 3, true),
        );
        mesh.setAttribute(
          "position",
          new BufferAttribute(new Uint16Array(n * 4), 4),
        );
        mesh.setIndex(n === 3 ? [0, 1, 2] : [0, 1, 2, 2, 1, 3]);
        bucket.setSectionGeometry("b", mesh, 0, 0, 0);
      };
      put(3);
      const normals = required(attributes.get("normal"));
      normals.clearUpdateRanges();
      sourceIndex.clearUpdateRanges();
      put(4);
      expect(normals.updateRanges).toEqual([{ start: 8, count: 4 }]);
      // Switching from ordinary indices to a quad replaces the whole word.
      expect(sourceIndex.updateRanges).toEqual([{ start: 0, count: 1 }]);
      bucket.dispose();
    });

    it("keeps pending winding edits through a shorter replacement", () => {
      const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
        compact: true,
        reuseVertices: true,
        vertexCapacity: 1024,
        sectionCapacity: 64,
        positionUnits: UNITS,
      });
      const state = bucket as unknown as State;
      const put = (mesh: BufferGeometry) =>
        bucket.setSectionGeometry("b", mesh, 16, 0, 0);
      bucket.setSectionGeometry("a", section(8), 0, 0, 0);
      put(section(16));
      const { vertexStart, indexStart, id } = required(state.slots.get("b"));
      const { sourceIndex, flags } = state;
      sourceIndex.clearUpdateRanges();
      const first = section(16);
      required(first.getIndex()).array.set([1, 0], 0);
      put(first);
      const smaller = section(8);
      required(smaller.getIndex()).array.set([1, 0], 0);
      required(smaller.getIndex()).array.set([7, 5], 10);
      put(smaller);
      put(smaller);
      bucket.prepareCull(
        gpu().renderer,
        new PerspectiveCamera(),
        new Matrix4(),
      );
      expect(sourceIndex.updateRanges).toEqual([
        { start: indexStart, count: 2 },
        { start: indexStart + 10, count: 2 },
      ]);
      for (let i = 0; i < 12; i++) {
        expect(sourceIndex.array[indexStart + i]).toBe(
          vertexStart + required(smaller.getIndex()).array[i],
        );
      }
      expect(flags.array[id * 4 + 3]).toBe(3);
      bucket.dispose();
    });

    it("compares float words including signed zero and NaN payloads", () => {
      const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
        compact: true,
        reuseVertices: true,
        vertexCapacity: 1024,
        sectionCapacity: 64,
        positionUnits: UNITS,
      });
      const mesh = section(8);
      const values = new Float32Array(16);
      const words = new Uint32Array(values.buffer);
      words[8] = 0x7fc00007;
      mesh.setAttribute("uv", new BufferAttribute(values, 2));
      const put = () => bucket.setSectionGeometry("a", mesh, 0, 0, 0);
      put();
      const uv = required((bucket as unknown as State).attributes.get("uv"));
      uv.clearUpdateRanges();
      put();
      expect(uv.updateRanges).toEqual([]);
      values[4] = -0;
      words[8]++;
      put();
      expect(uv.updateRanges).toEqual([{ start: 4, count: 5 }]);
      expect(new Uint32Array(uv.array.buffer, uv.array.byteOffset, 16)).toEqual(
        words,
      );
      bucket.dispose();
    });

    it("keeps a compact list through relighting, retests moved bounds and replaces changed winding", () => {
      for (const tightBounds of [false, true]) {
        const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
          compact: true,
          tightBounds,
          vertexCapacity: 1024,
          sectionCapacity: 64,
          positionUnits: UNITS,
        });
        const state = bucket as unknown as State;
        const { renderer } = gpu();
        const camera = new PerspectiveCamera();
        const matrix = new Matrix4();
        const cull = () => bucket.prepareCull(renderer, camera, matrix);
        const dispatches = tightBounds ? 3 : 4;
        const put = (mesh: BufferGeometry) =>
          bucket.setSectionGeometry("b", mesh, 1234.1, 2.2, -3.3);
        bucket.setSectionGeometry("a", section(8), 0, 0, 0);
        put(section(8));
        bucket.setSectionReveal("b", 0.25);
        bucket.setSectionVisible("b", false);
        expect(cull()).toHaveLength(dispatches);
        const { vertexStart, indexStart, id } = required(state.slots.get("b"));
        const stamp = () => state.flags.array[id * 4 + 3];
        const indices = state.sourceIndex;
        const light = required(state.attributes.get("light"));
        for (const attr of [indices, state.records, state.flags, light])
          attr.clearUpdateRanges();

        const relit = section(8);
        relit.getAttribute("light").array.fill(9);
        put(relit);
        expect(cull()).toBeNull();
        expect(light.array[vertexStart]).toBe(9);
        expect(light.updateRanges).toHaveLength(1);
        expect(indices.updateRanges).toHaveLength(0);
        expect(state.records.updateRanges).toHaveLength(0);
        expect(state.flags.updateRanges).toHaveLength(0);
        expect(state.records.array[id * 8 + 3]).toBe(0.25);
        expect(state.flags.array[id * 4 + 2]).toBe(2);

        bucket.setSectionVisible("b", true);
        expect(cull()).toHaveLength(dispatches);
        state.flags.clearUpdateRanges();
        put(relit);
        expect(cull()).toBeNull();
        const moved = section(8, 1);
        put(moved);
        expect(cull()).toHaveLength(dispatches);
        expect(state.records.updateRanges).toHaveLength(1);
        expect(indices.updateRanges).toHaveLength(0);
        expect(state.flags.updateRanges).toHaveLength(0);
        expect(stamp()).toBe(1);

        state.records.clearUpdateRanges();
        required(moved.getIndex()).array.set([7, 5], 10);
        put(moved);
        expect(cull()).toHaveLength(dispatches);
        expect(state.records.updateRanges).toHaveLength(0);
        expect(state.flags.updateRanges).toHaveLength(1);
        expect(indices.updateRanges).toEqual([
          { start: indexStart, count: 12 },
        ]);
        expect(indices.array[indexStart + 10]).toBe(vertexStart + 7);
        expect(indices.array[indexStart + 11]).toBe(vertexStart + 5);
        expect(stamp()).toBe(2);
      }
    });

    it("rewrites even a zero-valued quad after a GPU-only grow", async () => {
      const bucket = quadBucket(true);
      const { renderer, update } = gpu();
      await bucket.compileCulls(renderer);
      const state = bucket as unknown as State;
      const first = section(512);
      required(first.getIndex()).array.set([0, 1, 3, 3, 2, 0]);
      bucket.setSectionGeometry("a", first, 0, 0, 0);
      draw(bucket, update);
      expect(state.sourceIndex.array[0]).toBe(0x80000000);
      bucket.setSectionGeometry("b", section(768), 16, 0, 0);
      draw(bucket, update);
      const indices = state.sourceIndex;
      // The GPU still holds the other diagonal. A zero on the CPU
      // only becomes reliable once we submit the new prefix.
      expect(indices.array[0]).toBe(0);
      indices.clearUpdateRanges();
      bucket.setSectionGeometry("a", section(4), 0, 0, 0);
      expect(indices.updateRanges).toEqual([{ start: 0, count: 1 }]);
      expect(state.flags.array[3]).toBe(2);
      indices.clearUpdateRanges();
      bucket.setSectionGeometry("a", section(4), 0, 0, 0);
      expect(indices.updateRanges).toHaveLength(0);
      expect(state.flags.array[3]).toBe(2);
      bucket.dispose();
    });

    it("never compares a compact replacement to zeroes left by a GPU-only grow", async () => {
      const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
        compact: true,
        vertexCapacity: 1024,
        sectionCapacity: 64,
        positionUnits: UNITS,
      });
      const { renderer, update } = gpu();
      await bucket.compileCulls(renderer);
      const state = bucket as unknown as State;
      const first = section(512);
      bucket.setSectionGeometry("a", first, 0, 0, 0);
      draw(bucket, update);
      bucket.setSectionGeometry("b", section(768), 16, 0, 0);
      draw(bucket, update);
      const indices = state.sourceIndex;
      expect(indices.array[1]).toBe(0);
      indices.clearUpdateRanges();
      // The old GPU list still contains nonzero triangles. The new
      // degenerate list agrees with the CPU array by coincidence.
      required(first.getIndex()).array.fill(0);
      bucket.setSectionGeometry("a", first, 0, 0, 0);
      expect(indices.updateRanges).toEqual([{ start: 0, count: 768 }]);
      expect(state.flags.array[3]).toBe(2);
      indices.clearUpdateRanges();
      bucket.setSectionGeometry("a", first, 0, 0, 0);
      expect(indices.updateRanges).toHaveLength(0);
      expect(state.flags.array[3]).toBe(2);
    });

    it("initializes a shorter prefix after a GPU-only grow", async () => {
      const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
        compact: true,
        reuseVertices: true,
        vertexCapacity: 1024,
        sectionCapacity: 64,
        positionUnits: UNITS,
      });
      const { renderer, update } = gpu();
      await bucket.compileCulls(renderer);
      bucket.setSectionGeometry("a", section(512), 0, 0, 0);
      draw(bucket, update);
      bucket.setSectionGeometry("b", section(768), 16, 0, 0);
      draw(bucket, update);
      const { sourceIndex, attributes } = bucket as unknown as State;
      const light = required(attributes.get("light"));
      expect(sourceIndex.array[1]).toBe(0);
      expect(light.array[0]).toBe(0);
      sourceIndex.clearUpdateRanges();
      light.clearUpdateRanges();
      const smaller = section(128);
      required(smaller.getIndex()).array.fill(0);
      smaller.getAttribute("light").array.fill(0);
      bucket.setSectionGeometry("a", smaller, 0, 0, 0);
      expect(sourceIndex.updateRanges).toEqual([{ start: 0, count: 192 }]);
      expect(light.updateRanges).toEqual([{ start: 0, count: 128 }]);
      bucket.dispose();
    });

    it("merges nearby reveal edits on a reused cull and leaves distant ranges apart", () => {
      const bucket = small(true);
      const { renderer } = gpu();
      const state = bucket as unknown as State;
      const camera = new PerspectiveCamera();
      const matrix = new Matrix4();
      for (let i = 0; i < 4; i++) {
        bucket.setSectionGeometry(String(i), section(8), i * 16, 0, 0);
      }
      bucket.prepareCull(renderer, camera, matrix);
      state.records.clearUpdateRanges();
      for (const id of ["3", "1", "0"]) bucket.setSectionReveal(id, 0.5);
      expect(bucket.prepareCull(renderer, camera, matrix)).toBeNull();
      expect(state.records.updateRanges).toEqual([
        { start: 3, count: 9 },
        { start: 27, count: 1 },
      ]);
      expect(state.records.array[2 * 8 + 3]).toBe(1);
    });

    it("joins a prepared index buffer's CPU copy to the section that triggered growth", async () => {
      const bucket = small(true);
      const { renderer } = gpu();
      await bucket.compileCulls(renderer);
      // No draw yet. The old index data must upload from the array.
      for (let i = 0; i < 5; i++) {
        bucket.setSectionGeometry(String(i), section(128), i * 16, 0, 0);
      }
      bucket.prepareCull(renderer, new PerspectiveCamera(), new Matrix4());
      const state = bucket as unknown as State;
      const last = required(state.slots.get("4"));
      expect(state.sourceIndex.updateRanges).toEqual([
        { start: 0, count: last.indexStart + 192 },
      ]);
      for (const slot of state.slots.values()) {
        expect(state.sourceIndex.array[slot.indexStart + 1]).toBe(
          slot.vertexStart + 1,
        );
      }
    });

    it("folds pending writes before GPU growth and never uploads gaps over copied sections", async () => {
      const bucket = small(true);
      const { renderer, events, update } = gpu();
      await bucket.compileCulls(renderer);
      const mesh = section(128);
      bucket.adoptLayout(mesh);
      draw(bucket, update);
      const put = (i: number) =>
        bucket.setSectionGeometry(String(i), mesh, i * 16, 0, 0);
      for (let i = 0; i < 4; i++) put(i);
      for (let i = 3; i >= 0; i--) put(i);
      events.length = 0;
      put(4);
      // Five vertex attributes, the ids and the indices land first.
      expect(events.findIndex((event) => event.kind === "copy")).toBe(7);
      for (const event of events) {
        if (event.kind === "upload") expect(event.ranges).toHaveLength(4);
      }
      put(1);
      bucket.setSectionGeometry("1", section(8), 16, 0, 0);
      bucket.prepareCull(renderer, new PerspectiveCamera(), new Matrix4());
      const state = bucket as unknown as State;
      const light = required(state.attributes.get("light"));
      const held = required(state.slots.get("2"));
      // The array has zeroes where the GPU still has live geometry.
      expect(light.array[held.vertexStart]).toBe(0);
      expect(state.sectionIds.array[held.vertexStart]).toBe(0);
      expect(state.sourceIndex.array[held.indexStart]).toBe(0);
      for (const attribute of [light, state.sectionIds]) {
        expect(attribute.updateRanges).toEqual([
          { start: 256, count: 128 },
          { start: 1024, count: 128 },
        ]);
      }
      expect(state.sourceIndex.updateRanges).toEqual([
        { start: 384, count: 192 },
        { start: 1536, count: 192 },
      ]);
    });

    it("carries packed ids with positions across GPU growth and retags edits", async () => {
      const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
        vertexCapacity: 1024,
        sectionCapacity: 64,
        positionUnits: UNITS,
        packSectionIds: true,
        compact: true,
      });
      const { renderer, events, backend, update } = gpu();
      await bucket.compileCulls(renderer);
      const put = (i: number) =>
        bucket.setSectionGeometry(String(i), section(256), i * 16, 0, 0);
      for (let i = 0; i < 4; i++) put(i);
      draw(bucket, update);
      const old = bucket.mesh.geometry.getAttribute("position");
      expect(old.getW(512)).toBe(2);
      events.length = 0;
      put(4);
      const grown = bucket.mesh.geometry.getAttribute("position");
      expect(bucket.mesh.geometry.hasAttribute("sectionId")).toBe(false);
      const copies = events.filter((event) => event.kind === "copy");
      expect(copies).toHaveLength(6);
      expect(copies.some((e) => e.target === backend.get(grown).buffer)).toBe(
        true,
      );
      // The device owns the previous positions. Do not cover that interval
      // when updating the new end and the second section.
      expect(grown.getW(512)).toBe(0);
      put(1);
      bucket.prepareCull(renderer, new PerspectiveCamera(), new Matrix4());
      expect(grown.getW(256)).toBe(1);
      expect(grown.getW(1024)).toBe(4);
      expect((grown as BufferAttribute).updateRanges).toEqual([
        { start: 1024, count: 1024 },
        { start: 4096, count: 1024 },
      ]);
      bucket.dispose();
    });

    it("makes a list only the GPU fills as an empty buffer, copying nothing in", async () => {
      const bucket = small();
      const { renderer, backend, copiedIn } = gpu();
      await bucket.compileCulls(renderer);
      const packed = (bucket as unknown as State).views.main.packed;
      const buffer = required(backend.get(packed).buffer);
      // Its full length, as an index a cull can also write (index, storage,
      // copy source and target).
      expect(buffer.size).toBe(1536 * 4);
      expect(buffer.usage).toBe(0x10 | 0x80 | 0x4 | 0x8);
      expect(copiedIn.has(buffer)).toBe(false);
      expect(packed.array).toHaveLength(0);
    });

    it("carries what it holds to the larger buffers there, uploading only what is new", async () => {
      const bucket = small();
      const state = bucket as unknown as State;
      const { renderer, backend, events, copiedIn, update } = gpu();
      await bucket.compileCulls(renderer);
      // Three quarters full: the next size's indices are made ahead, empty.
      for (let i = 0; i < 3; i++) {
        bucket.setSectionGeometry(`s${i}`, section(128), i * 16, 0, 0);
      }
      const ahead = required(state.nextGrowth).sourceIndex;
      expect(copiedIn.has(required(backend.get(ahead).buffer))).toBe(false);
      draw(bucket, update);
      await new Promise((resolve) => setTimeout(resolve));
      const light = required(state.attributes.get("light"));
      const heldBytes = required(backend.get(light).buffer).size;
      // The last section the old buffers fit, still waiting for its upload
      // when the next one grows the bucket.
      bucket.setSectionGeometry("s3", section(128), 48, 0, 0);
      events.length = 0;
      bucket.setSectionGeometry("s4", section(128), 64, 0, 0);
      expect(bucket.stats.vertexCapacity).toBe(2048);

      // What waited goes up before anything is copied.
      const firstCopy = events.findIndex((event) => event.kind === "copy");
      const waiting = events
        .slice(0, firstCopy)
        .filter((event) => event.kind === "upload");
      expect(waiting.some((event) => event.attribute === light)).toBe(true);
      expect(events.slice(firstCopy).every((e) => e.kind === "copy")).toBe(
        true,
      );

      // Every vertex attribute, the section ids and the indices: the whole
      // old buffer into the start of one twice its size (the indices' was
      // made ahead).
      const copies = events.filter((event) => event.kind === "copy");
      expect(copies).toHaveLength(7);
      const grown = required(state.attributes.get("light"));
      const lightCopy = required(
        copies.find((copy) => copy.target === backend.get(grown).buffer),
      );
      expect(lightCopy.size).toBe(heldBytes);
      expect(lightCopy.target.size).toBe(heldBytes * 2);
      expect(copiedIn.has(lightCopy.target)).toBe(false);
      expect(state.sourceIndex).toBe(ahead);
      expect(
        copies.some((copy) => copy.target === backend.get(ahead).buffer),
      ).toBe(true);

      // The arrays hold only what is still to upload: the section written
      // after the grow, and nothing of the sections the copy carried.
      const s0 = required(state.slots.get("s0"));
      const s4 = required(state.slots.get("s4"));
      expect(grown.array[s0.vertexStart]).toBe(0);
      expect(grown.array[s4.vertexStart]).toBe(7);
      expect(state.sourceIndex.array[s0.indexStart + 1]).toBe(0);
      expect(state.sourceIndex.array[s4.indexStart]).toBe(s4.vertexStart);
      for (const attribute of [grown, state.sourceIndex] as Ranged[]) {
        const start = attribute === grown ? s4.vertexStart : s4.indexStart;
        expect(attribute.updateRanges).toHaveLength(1);
        expect(attribute.updateRanges[0].start).toBe(start);
      }

      // The frame after uploads those ranges and makes no buffer from an
      // array.
      events.length = 0;
      draw(bucket, update);
      expect(
        events.every((event) => event.kind === "upload" && event.ranges.length),
      ).toBe(true);
      expect(copiedIn.has(required(backend.get(grown).buffer))).toBe(false);
    });

    it("copies the array where an attribute has no buffer to carry", async () => {
      const bucket = small();
      const state = bucket as unknown as State;
      const { renderer, backend, events } = gpu();
      await bucket.compileCulls(renderer);
      // No frame has drawn the bucket: nothing it holds is on the GPU yet.
      for (let i = 0; i < 6; i++) {
        bucket.setSectionGeometry(`s${i}`, section(128), i * 16, 0, 0);
      }
      expect(bucket.stats.vertexCapacity).toBe(2048);
      const light = required(state.attributes.get("light"));
      expect(backend.get(light).buffer).toBeUndefined();
      expect(
        events.some(
          (event) =>
            event.kind === "copy" && event.target === backend.get(light).buffer,
        ),
      ).toBe(false);
      for (let i = 0; i < 6; i++) {
        const slot = required(state.slots.get(`s${i}`));
        expect(light.array[slot.vertexStart]).toBe(7);
        expect(state.sectionIds.array[slot.vertexStart]).toBe(slot.id);
        expect(state.sourceIndex.array[slot.indexStart]).toBe(slot.vertexStart);
      }
    });
  });

  describe("culls", () => {
    /** A renderer that records each compute submission's kernels. */
    const recorder = () => {
      const submissions: unknown[][] = [];
      const renderer = {
        compute: (kernels: unknown) =>
          submissions.push(Array.isArray(kernels) ? [...kernels] : [kernels]),
        compileComputeAsync: async () => {},
        _attributes: { update: () => {} },
      };
      return { renderer: renderer as never, submissions };
    };
    const viewOf = (camera: PerspectiveCamera | OrthographicCamera) =>
      new Matrix4().multiplyMatrices(
        camera.projectionMatrix,
        camera.matrixWorldInverse,
      );

    it("keeps only the central wall in a narrow shadow view", () => {
      const camera = markShadowView(
        new OrthographicCamera(-1, 1, 1, -1, 0.1, 100),
      );
      const bias = POSITION_BLOCK_BIAS;
      // A 32-block height dominates a sphere. Every wall's radius
      // reaches this view, although only one touches its frustum.
      for (const tight of [false, true]) {
        const bucket = make(2, tight);
        const wall = section(4);
        const position = wall.getAttribute("position");
        position.setXYZ(0, 0, 0, 0);
        position.setXYZ(1, 0, 0, 8 * UNITS);
        position.setXYZ(2, 0, 32 * UNITS, 0);
        position.setXYZ(3, 0, 32 * UNITS, 8 * UNITS);
        for (let x = -16; x <= 16; x += 2)
          bucket.setSectionGeometry(
            String(x),
            wall,
            bias + x,
            bias - 16,
            bias - 16,
          );
        expect(bucket.countDrawnTriangles(camera, viewOf(camera))).toBe(
          tight ? 2 : 34,
        );
        bucket.setSectionVisible("0", false);
        expect(bucket.hasDrawnSection(camera, viewOf(camera))).toBe(!tight);
        bucket.dispose();
      }
    });

    it("retains a box through camera drift and a sphere through an oversized remesh", () => {
      const bucket = make(0.5, true);
      const bias = POSITION_BLOCK_BIAS;
      const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
      const { renderer, submissions } = recorder();
      bucket.setSectionGeometry("pane", section(4), bias + 1.5, bias, bias - 4);
      bucket.cullFor(renderer, camera);
      camera.position.x = 0.5;
      camera.updateMatrixWorld();
      bucket.cullFor(renderer, camera);
      expect(submissions).toHaveLength(1);
      expect(bucket.countDrawnTriangles(camera, viewOf(camera))).toBe(2);
      // At 160 blocks wide the centre is 80 blocks from the edge.
      // Saturating a byte would remove this face from the cull.
      const long = section(4);
      long.getAttribute("position").setX(3, 160 * UNITS);
      bucket.setSectionGeometry("pane", long, bias, bias, bias - 4);
      const { records } = bucket as unknown as Internals;
      expect(records.array[7]).toBeLessThan(-80);
      expect(bucket.countDrawnTriangles(camera, viewOf(camera))).toBe(2);
      bucket.setSectionGeometry("pane", section(4), bias + 3, bias, bias - 4);
      expect(records.array[7]).toBeGreaterThan(0);
      expect(bucket.hasDrawnSection(camera, viewOf(camera))).toBe(false);
    });

    it("covers every exact box through oblique turns on distant grid seams", () => {
      const camera = new PerspectiveCamera(56, 1.6, 0.05, 100);
      const bias = POSITION_BLOCK_BIAS;
      const bucket = make(0, true);
      const shape = section(4);
      const corners = shape.getAttribute("position");
      const frustum = new Frustum();
      const box = new Box3();
      let kept = 0;
      let removed = 0;
      for (let i = 0; i < 512; i++) {
        camera.position.set(i % 2 ? 434511.4 : -375349.8, 64, -487120.25);
        camera.rotation.set(Math.sin(i) * 0.45, i * 0.37, 0.21);
        camera.updateMatrixWorld();
        const projection = viewOf(camera);
        frustum.setFromProjectionMatrix(projection, camera.coordinateSystem);
        box.min
          .copy(camera.position)
          .add(new Vector3(55 * Math.cos(i), (i % 57) - 29, 40 * Math.sin(i)))
          .floor();
        const size = new Vector3((i % 128) / UNITS, 32, (i % 33) / UNITS);
        box.max.addVectors(box.min, size);
        corners.setXYZ(0, 0, 0, 0);
        corners.setXYZ(1, size.x * UNITS, 0, 0);
        corners.setXYZ(2, 0, size.y * UNITS, size.z * UNITS);
        corners.setXYZ(3, size.x * UNITS, size.y * UNITS, size.z * UNITS);
        bucket.setSectionGeometry(
          "wall",
          shape,
          box.min.x + bias,
          box.min.y + bias,
          box.min.z + bias,
        );
        const shown = bucket.countDrawnTriangles(camera, projection);
        if (frustum.intersectsBox(box)) {
          expect(shown).toBe(2);
          kept++;
        } else if (!shown) removed++;
      }
      expect(kept).toBeGreaterThan(32);
      expect(removed).toBeGreaterThan(32);
    });

    // A recorder alone doesn't evaluate the TSL expressions inside Fn.
    const emitKernel = (kernel: unknown) => {
      const Builder = WGSLNodeBuilder as unknown as new (
        object: null,
        renderer: object,
      ) => { compute: unknown; build(): { computeShader: string } };
      const builder = new Builder(null, {
        contextNode: { isContextNode: true, getFlowContextData: () => ({}) },
        debug: { diagnostics: { keywords: false } },
        backend: { capabilities: { getUniformBufferLimit: () => 65536 } },
        hasFeature: () => false,
      });
      builder.compute = kernel;
      return builder.build().computeShader;
    };

    it("embeds both draw orders in the pack kernel only when enabled", () => {
      const emit = (enabled: boolean) => {
        const bucket = quadBucket(enabled);
        const camera = new PerspectiveCamera();
        bucket.setSectionGeometry("face", section(4), 0, 0, 0);
        const { renderer } = recorder();
        const kernels = required(
          bucket.prepareCull(renderer, camera, viewOf(camera)),
        );
        const code = emitKernel(kernels[2]);
        bucket.dispose();
        return code;
      };
      expect(emit(false)).not.toContain("2147483647");
      const code = emit(true);
      expect(code).toContain("2147483647");
      for (const order of [
        [0, 1, 2, 2, 1, 3],
        [0, 1, 3, 3, 2, 0],
      ]) {
        const packed = order.reduceRight((n, corner) => n * 4 + corner, 0);
        expect(code).toContain(String(packed));
      }
    });

    it("decodes the extent bytes in the generated compute shader only when enabled", () => {
      const emit = (tight: boolean) => {
        const bucket = make(0, tight);
        const camera = new PerspectiveCamera();
        bucket.setSectionGeometry("face", section(4), 0, 0, 0);
        const { renderer } = recorder();
        return emitKernel(
          required(bucket.prepareCull(renderer, camera, viewOf(camera)))[0],
        );
      };
      expect(emit(false)).not.toContain(">>");
      const code = emit(true);
      expect(code).toContain(">>");
      expect(code).toContain("255");
      expect(code).toContain("0.25");
      expect(code.match(/\bdot\(/g)).toHaveLength(12);
    });

    it("resets counters after deciding the reserved pack without touching them in its workgroups", () => {
      const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
        vertexCapacity: 256,
        sectionCapacity: 64,
        positionUnits: UNITS,
        compact: true,
        cullPadding: 1,
      });
      bucket.setSectionGeometry("a", section(16), 0, 0, 0);
      const { renderer } = recorder();
      const camera = new PerspectiveCamera();
      const shaders = required(
        bucket.prepareCull(renderer, camera, viewOf(camera)),
      ).map(emitKernel);
      expect(shaders).toHaveLength(3);
      const [cull, decide, pack] = shaders;
      // STATE[4..6] are work, shown and append. Only the cull and the
      // one-thread decision may access these atomic counters.
      for (const index of [4, 5, 6]) {
        const counter = String.raw`\([^;\n]*\[\s*${index}u?\s*\]`;
        expect(cull).toMatch(new RegExp(`atomicAdd${counter}`));
        expect(decide).toMatch(new RegExp(`atomicLoad${counter}`));
        const reset = decide.search(new RegExp(`atomicStore${counter}`));
        expect(reset).toBeGreaterThan(decide.lastIndexOf("atomicLoad("));
        expect(pack).not.toMatch(new RegExp(`atomic\\w+${counter}`));
      }
    });

    it("only drops the last dispatch for compact views with reserved appends, including after growth", async () => {
      for (const [
        compact,
        tightBounds,
        cullPadding,
        main,
        shadow,
        packQuadIndices,
      ] of [
        [false, true, 1, 4, 4],
        [true, false, 0, 4, 4],
        [true, false, 1, 3, 4],
        [true, true, 0, 3, 3],
        [true, false, 0, 3, 3, true],
      ] as const) {
        const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
          vertexCapacity: 1024,
          sectionCapacity: 64,
          positionUnits: UNITS,
          compact,
          tightBounds,
          cullPadding,
          packQuadIndices,
        });
        const compiled: unknown[][] = [];
        const renderer = {
          compileComputeAsync: async (kernels: unknown[]) => {
            compiled.push(kernels);
          },
          _attributes: { update: () => {} },
        } as never;
        await bucket.compileCulls(renderer);
        const eye = new PerspectiveCamera();
        const sun = markShadowView(new OrthographicCamera());
        for (const key of ["a", "b"]) {
          bucket.setSectionGeometry(key, section(768), 0, 0, 0);
          await Promise.resolve();
          expect(bucket.prepareCull(renderer, eye, viewOf(eye))).toHaveLength(
            main,
          );
          expect(bucket.prepareCull(renderer, sun, viewOf(sun))).toHaveLength(
            shadow,
          );
        }
        expect(bucket.stats.vertexCapacity).toBeGreaterThan(1024);
        expect(compiled.length).toBeGreaterThan(1);
        for (const kernels of compiled) {
          expect(kernels).toHaveLength(main + shadow);
          expect(kernels).not.toContain(undefined);
        }
      }
    });

    it("stays out of the passes until its kernels compile ahead", async () => {
      const bucket = make();
      let finish = () => {};
      const compiled: unknown[][] = [];
      const renderer = {
        compileComputeAsync: (kernels: unknown[]) => {
          compiled.push(kernels);
          return new Promise<void>((resolve) => (finish = resolve));
        },
        _attributes: { update: () => {} },
      } as never;
      const showing = bucket.compileBeforeShowing(renderer);
      expect(bucket.mesh.visible).toBe(false);
      // The main view's and the shadow views' cull, decide, pack and finish.
      expect(compiled[0]).toHaveLength(8);
      finish();
      await showing;
      expect(bucket.mesh.visible).toBe(true);
    });

    /**
     * Three's own contract, kept by a stand-in: a kernel whose pipeline
     * `compileComputeAsync` is still building has none to bind, and the
     * backend throws on its dispatch (inside a frame's draw, which the
     * renderer does not recover from).
     */
    const compilingRenderer = () => {
      const building = new Set<unknown>();
      const landings: (() => void)[] = [];
      const submissions: unknown[][] = [];
      const renderer = {
        compute: (kernels: unknown) => {
          const list = Array.isArray(kernels) ? [...kernels] : [kernels];
          for (const kernel of list) {
            if (building.has(kernel)) {
              throw new TypeError("setPipeline: not a GPUComputePipeline");
            }
          }
          submissions.push(list);
        },
        compileComputeAsync: (kernels: unknown[]) => {
          for (const kernel of kernels) building.add(kernel);
          return new Promise<void>((resolve) => {
            landings.push(() => {
              for (const kernel of kernels) building.delete(kernel);
              resolve();
            });
          });
        },
        _attributes: { update: () => {} },
      };
      /** Every compile asked for so far lands. */
      const land = async () => {
        for (const landing of landings.splice(0)) landing();
        await new Promise((resolve) => setTimeout(resolve));
      };
      return { renderer: renderer as never, submissions, land };
    };

    it("dispatches no cull whose pipelines are still compiling ahead", async () => {
      const culls = new GpuTerrainCulls();
      const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
        vertexCapacity: 1 << 12,
        sectionCapacity: 8,
        positionUnits: UNITS,
        culls,
      });
      const { renderer, submissions, land } = compilingRenderer();
      const camera = new PerspectiveCamera();
      camera.updateMatrixWorld();
      // A load: the bucket's culls compile while its first sections land
      // and frames draw it under the overlay.
      const compiling = bucket.compileCulls(renderer);
      bucket.setSectionGeometry("a", section(8), 0, 0, 0);
      bucket.cullFor(renderer, camera);
      // A stand-in asks for a hidden bucket's cull the same way.
      bucket.mesh.visible = false;
      bucket.cullFor(renderer, camera);
      bucket.mesh.visible = true;
      expect(submissions).toHaveLength(0);
      await land();
      await compiling;
      // The first frame after they land culls the view it skipped.
      bucket.cullFor(renderer, camera);
      expect(submissions).toHaveLength(1);
      expect(submissions[0]).toHaveLength(4);
    });

    it("keeps culling a view a frame built while it compiles ahead again", async () => {
      const bucket = make();
      bucket.setSectionGeometry("a", section(8), 0, 0, 0);
      const { renderer, submissions, land } = compilingRenderer();
      const camera = new PerspectiveCamera();
      camera.updateMatrixWorld();
      // Built by its first dispatch: its pipelines exist.
      bucket.cullFor(renderer, camera);
      expect(submissions).toHaveLength(1);
      const compiling = bucket.compileCulls(renderer);
      // A real renderer finds the main view's pipelines made; only the
      // stand-in's bookkeeping says otherwise, so settle it for that view.
      bucket.setSectionVisible("a", false);
      expect(
        bucket.prepareCull(renderer, camera, viewOf(camera)),
      ).not.toBeNull();
      await land();
      await compiling;
    });

    it("builds a grown view's cull afresh when the grow outruns its compile", async () => {
      const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
        vertexCapacity: 1024,
        sectionCapacity: 64,
        positionUnits: UNITS,
      });
      const { renderer, submissions, land } = compilingRenderer();
      const camera = new PerspectiveCamera();
      camera.updateMatrixWorld();
      const state = bucket as unknown as {
        views: { main: { kernels: unknown; packed: unknown } };
        nextGrowth: {
          views: Map<unknown, { kernels: unknown; packed: unknown }>;
        } | null;
      };
      bucket.setSectionGeometry("s0", section(128), 0, 0, 0);
      bucket.cullFor(renderer, camera);
      // Three quarters full: the next size is made, its culls compiling.
      bucket.setSectionGeometry("s1", section(128), 16, 0, 0);
      bucket.setSectionGeometry("s2", section(128), 32, 0, 0);
      const ahead = state.nextGrowth?.views.get(state.views.main);
      expect(ahead).toBeDefined();
      // Chunks keep streaming in: the bucket fills before they land.
      bucket.setSectionGeometry("s3", section(128), 48, 0, 0);
      bucket.setSectionGeometry("s4", section(128), 64, 0, 0);
      expect(bucket.stats.vertexCapacity).toBe(2048);
      // The buffers made ahead are taken; the cull still compiling is not.
      expect(state.views.main.packed).toBe(ahead?.packed);
      bucket.cullFor(renderer, camera);
      expect(state.views.main.kernels).not.toBe(ahead?.kernels);
      expect(submissions).toHaveLength(2);
      expect(submissions[1]).toHaveLength(4);
      await land();
    });

    it("drops a cull whose compile ahead failed for one built on first use", async () => {
      const bucket = make();
      bucket.setSectionGeometry("a", section(8), 0, 0, 0);
      const submissions: unknown[][] = [];
      const renderer = {
        compute: (kernels: unknown[]) => submissions.push([...kernels]),
        compileComputeAsync: () => Promise.reject(new Error("no device")),
        _attributes: { update: () => {} },
      } as never;
      const state = bucket as unknown as {
        views: { main: { kernels: unknown } };
      };
      await expect(bucket.compileCulls(renderer)).rejects.toThrow("no device");
      const failed = state.views.main.kernels;
      const camera = new PerspectiveCamera();
      camera.updateMatrixWorld();
      bucket.cullFor(renderer, camera);
      expect(state.views.main.kernels).not.toBe(failed);
      expect(submissions).toHaveLength(1);
    });

    it("also waits for the host's own draws before it shows", async () => {
      const bucket = make();
      const renderer = {
        compileComputeAsync: async () => {},
        _attributes: { update: () => {} },
      } as never;
      let finishDraws = () => {};
      let drawsAsked = 0;
      const showing = bucket.compileBeforeShowing(renderer, () => {
        drawsAsked += 1;
        return new Promise<void>((resolve) => (finishDraws = resolve));
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(drawsAsked).toBe(1);
      expect(bucket.mesh.visible).toBe(false);
      finishDraws();
      await showing;
      expect(bucket.mesh.visible).toBe(true);
    });

    it("culls a view once, again when the view or the sections change", () => {
      const bucket = make();
      bucket.setSectionGeometry("a", section(8), 0, 0, 0);
      const { renderer } = recorder();
      const camera = new PerspectiveCamera();
      camera.updateMatrixWorld();
      expect(
        bucket.prepareCull(renderer, camera, viewOf(camera)),
      ).not.toBeNull();
      // The same view: the packed list already holds it.
      expect(bucket.prepareCull(renderer, camera, viewOf(camera))).toBeNull();
      // A section hidden: the list changes.
      bucket.setSectionVisible("a", false);
      expect(
        bucket.prepareCull(renderer, camera, viewOf(camera)),
      ).not.toBeNull();
      // The camera turned.
      camera.rotation.y = 0.5;
      camera.updateMatrixWorld();
      expect(
        bucket.prepareCull(renderer, camera, viewOf(camera)),
      ).not.toBeNull();
      // A reveal shades, it does not change the list.
      bucket.setSectionReveal("a", 0.5);
      expect(bucket.prepareCull(renderer, camera, viewOf(camera))).toBeNull();
    });

    it("keeps exact camera culls by default and at zero padding", () => {
      for (const bucket of [make(), make(0)]) {
        bucket.setSectionGeometry("a", section(8), 0, 0, 0);
        const { renderer, submissions } = recorder();
        const camera = new PerspectiveCamera();
        camera.updateMatrixWorld();
        bucket.cullFor(renderer, camera);
        camera.position.x -= 0.001;
        camera.updateMatrixWorld();
        bucket.cullFor(renderer, camera);
        expect(submissions).toHaveLength(2);
      }
    });

    it("opts into skipping changes beyond the original padded planes", () => {
      const bias = POSITION_BLOCK_BIAS;
      for (const tight of [false, true]) {
        for (const [padding, reuse, expected] of [
          [1, undefined, 3],
          [0, true, 3],
          [1, true, 1],
        ] as const) {
          const bucket = make(padding, tight, false, reuse);
          const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 100);
          const { renderer, submissions } = recorder();
          const put = (key: string, x: number) =>
            bucket.setSectionGeometry(key, section(4), bias + x, bias, bias - 8);
          put("near", 0);
          bucket.cullFor(renderer, camera);
          put("far", 12);
          bucket.setSectionVisible("far", false);
          bucket.cullFor(renderer, camera);
          bucket.setSectionVisible("far", true);
          bucket.clearSection("far");
          put("next", -15);
          bucket.cullFor(renderer, camera);
          expect(submissions).toHaveLength(expected);
          // The previous draw's near slot cannot survive id reuse.
          bucket.clearSection("near");
          put("away", 18);
          bucket.cullFor(renderer, camera);
          expect(submissions).toHaveLength(expected + 1);
          expect(bucket.hasDrawnSection(camera, viewOf(camera))).toBe(false);
          // A narrow miss of the exact frustum still hits the margin.
          put("edge", 1.875);
          bucket.cullFor(renderer, camera);
          expect(submissions).toHaveLength(expected + 2);
          // Moving the bound outside must retire its old copy too.
          put("edge", 30);
          bucket.cullFor(renderer, camera);
          expect(submissions).toHaveLength(expected + 3);
          bucket.dispose();
        }
      }
    });

    it("rechecks a borrowed turn when a distant section extends the bounds", () => {
      const bucket = make(1, true, true, true);
      const { renderer, submissions } = recorder();
      const bias = POSITION_BLOCK_BIAS;
      const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 512);
      bucket.setSectionGeometry("near", section(4), bias - 1.5, bias, bias - 8);
      bucket.cullFor(renderer, camera);
      camera.rotation.y = 0.01;
      camera.updateMatrixWorld();
      bucket.cullFor(renderer, camera);
      expect(submissions).toHaveLength(1);
      // At depth 500 the centre of the new view is near x = -5. The
      // new surface misses the original padded frustum completely.
      bucket.setSectionGeometry("far", section(4), bias - 6.5, bias, bias - 500);
      expect(bucket.countDrawnTriangles(camera, viewOf(camera))).toBe(4);
      bucket.cullFor(renderer, camera);
      expect(submissions).toHaveLength(2);
      bucket.dispose();
    });

    it("checks each list's own planes and expires a deferred empty pass", () => {
      const culls = new GpuTerrainCulls({ reuseSweep: true });
      const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
        vertexCapacity: 2048,
        sectionCapacity: 16,
        positionUnits: UNITS,
        culls,
        cullPadding: 1,
        shadowCullPadding: 1,
        reuseOffscreenUpdates: true,
      });
      const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 100);
      const sun = markShadowView(camera.clone());
      sun.position.x = 20;
      sun.updateMatrixWorld();
      const { renderer, submissions } = recorder();
      const bias = POSITION_BLOCK_BIAS;
      const put = (x: number) =>
        bucket.setSectionGeometry(String(x), section(4), bias + x, bias, bias - 8);
      put(0);
      const pass = () => culls.cullFor(renderer, camera, undefined, 16, true);
      pass();
      bucket.cullFor(renderer, sun);
      expect(submissions).toHaveLength(2);
      // The pooled plane buffer now holds the shadow view.
      put(-1);
      pass();
      expect(submissions).toHaveLength(3);
      bucket.cullFor(renderer, sun);
      expect(submissions).toHaveLength(3);
      put(20);
      pass();
      expect(submissions).toHaveLength(3);
      bucket.cullFor(renderer, sun);
      expect(submissions).toHaveLength(4);
      camera.position.x = 40;
      camera.updateMatrixWorld();
      pass();
      expect(bucket.hasDrawnSection(camera, viewOf(camera))).toBe(false);
      expect(submissions).toHaveLength(4);
      put(40);
      expect(bucket.hasDrawnSection(camera, viewOf(camera))).toBe(true);
      pass();
      expect(submissions).toHaveLength(5);
      bucket.dispose();
    });

    it("coalesces repeated offscreen writes until the next compute dispatch", () => {
      const bucket = make(1, true, false, true);
      const { renderer, submissions } = recorder();
      const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 100);
      const bias = POSITION_BLOCK_BIAS;
      const wall = section(4);
      bucket.setSectionGeometry("near", wall, bias, bias, bias - 8);
      bucket.cullFor(renderer, camera);
      const { flags, sourceIndex } = bucket as unknown as Internals;
      flags.clearUpdateRanges();
      sourceIndex.clearUpdateRanges();
      for (let i = 0; i < 8; i++) {
        bucket.clearSection("far");
        bucket.setSectionGeometry("far", wall, bias + 12, bias, bias - 8);
        bucket.cullFor(renderer, camera);
      }
      expect(submissions).toHaveLength(1);
      expect(flags.updateRanges).toHaveLength(1);
      expect(sourceIndex.updateRanges).toHaveLength(1);
      bucket.dispose();
    });

    it("reculls uncertain distances, oversized bounds and resized buffers", () => {
      const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
        vertexCapacity: 16,
        sectionCapacity: 16,
        positionUnits: UNITS,
        cullPadding: 1,
        compact: true,
        tightBounds: true,
        reuseOffscreenUpdates: true,
      });
      const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 100);
      const { renderer, submissions } = recorder();
      const bias = POSITION_BLOCK_BIAS;
      camera.position.x = 1024;
      camera.updateMatrixWorld();
      const put = (x: number, geometry = section(4)) =>
        bucket.setSectionGeometry(String(x), geometry, bias + x, bias, bias - 8);
      put(1024);
      bucket.cullFor(renderer, camera);
      // The packed half width is 1.75. The separation from x = 1026
      // is smaller than a safe rounding allowance at this coordinate.
      put(1026.251);
      bucket.cullFor(renderer, camera);
      expect(submissions).toHaveLength(2);
      const long = section(4);
      long.getAttribute("position").setX(3, 160 * UNITS);
      put(865, long);
      bucket.cullFor(renderer, camera);
      expect(submissions).toHaveLength(3);
      put(2048, section(8));
      expect(bucket.stats.vertexCapacity).toBeGreaterThan(16);
      bucket.cullFor(renderer, camera);
      expect(submissions).toHaveLength(4);
      bucket.dispose();
    });

    it("only borrows a margin for turns in an opted-in, padded main view", () => {
      for (const [padding, reuse, expected] of [
        [1.5, undefined, 2],
        [1.5, false, 2],
        [0, true, 2],
        [1.5, true, 1],
      ] as const) {
        const bucket = make(padding, true, reuse);
        const { renderer, submissions } = recorder();
        const camera = new PerspectiveCamera(70, 1.5, 0.1, 100);
        const sun = markShadowView(new OrthographicCamera());
        bucket.setSectionGeometry("a", section(4), 0, 0, -16);
        bucket.cullFor(renderer, camera);
        camera.rotation.y = 0.001;
        camera.updateMatrixWorld();
        bucket.cullFor(renderer, camera);
        expect(submissions).toHaveLength(expected);
        bucket.cullFor(renderer, sun);
        sun.rotation.y = 0.001;
        sun.updateMatrixWorld();
        bucket.cullFor(renderer, sun);
        bucket.cullFor(renderer, camera.clone());
        expect(submissions).toHaveLength(expected + 3);
        bucket.dispose();
      }
    });

    it("tests the packed normals for a depth draw throughout a turn", () => {
      for (const tight of [false, true]) {
        const bucket = make(0.5, tight, true);
        const bias = POSITION_BLOCK_BIAS;
        // Just inside x = 2.5 at the original orientation. A fresh
        // padded test with the rotated normals would remove this section.
        bucket.setSectionGeometry(
          "a",
          section(4),
          bias + 2.42,
          bias,
          bias - 100,
        );
        const { renderer, submissions } = recorder();
        const camera = new OrthographicCamera(-2, 2, 2, -2, 0.1, 128);
        const turn = (yaw: number, drawn: boolean, count: number) => {
          camera.rotation.y = yaw;
          camera.updateMatrixWorld();
          const view = viewOf(camera);
          expect(bucket.hasDrawnSection(camera, view)).toBe(drawn);
          bucket.cullFor(renderer, camera);
          expect(submissions).toHaveLength(count);
          expect(bucket.hasDrawnSection(camera, view)).toBe(drawn);
          expect(bucket.countDrawnTriangles(camera, view)).toBe(drawn ? 2 : 0);
        };
        turn(0, true, 1);
        turn(0.002, true, 1);
        turn(0.004, true, 1);
        // The margin stays at the original orientation until exhausted.
        turn(0.006, false, 2);
        turn(0.002, false, 2);
        turn(0, true, 3);
        bucket.dispose();
      }
    });

    it("revisits deferred passes and discards hits after a clip or visibility change", () => {
      const culls = new GpuTerrainCulls({ reuseSweep: true });
      const { renderer, submissions } = recorder();
      const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
        positionUnits: UNITS,
        vertexCapacity: 256,
        sectionCapacity: 16,
        tightBounds: true,
        cullPadding: 0.25,
        reuseSmallTurns: true,
        culls,
      });
      const bias = POSITION_BLOCK_BIAS;
      bucket.setSectionGeometry("a", section(4), bias - 4.7, bias, bias - 120);
      // Depth 120 stays past z=0 when the clip convention changes.
      const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 200);
      const frame = (yaw: number, shown: boolean, count: number) => {
        camera.rotation.y = yaw;
        camera.updateMatrixWorld();
        culls.cullFor(renderer, camera, undefined, 16, true);
        expect(bucket.hasDrawnSection(camera, viewOf(camera), 16)).toBe(shown);
        if (shown) bucket.cullFor(renderer, camera);
        expect(submissions).toHaveLength(count);
      };
      frame(0, false, 0);
      frame(0.004, true, 1);
      frame(0.003, true, 1);
      frame(0, false, 1);
      frame(0.003, true, 1);
      // Same matrix, different near-plane interpretation.
      camera.coordinateSystem = WebGPUCoordinateSystem;
      frame(0.003, true, 2);
      bucket.setSectionVisible("a", false);
      frame(0.003, false, 2);
      bucket.setSectionVisible("a", true);
      frame(0.003, true, 3);
      bucket.dispose();
    });

    it("sees a replaced section beyond the old bounds after growth and id reuse", () => {
      const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
        positionUnits: UNITS,
        vertexCapacity: 32,
        sectionCapacity: 16,
        tightBounds: true,
        compact: true,
        cullPadding: 1,
        reuseSmallTurns: true,
      });
      const bias = POSITION_BLOCK_BIAS;
      const near = section(4);
      const fill = (id: number, z: number) =>
        bucket.setSectionGeometry(String(id), near, bias - 1.5, bias, bias + z);
      for (let i = 0; i < 12; i++) fill(i, -8);
      expect(bucket.stats.vertexCapacity).toBeGreaterThan(32);
      const { renderer, submissions } = recorder();
      const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 512);
      const draw = (yaw: number) => {
        camera.rotation.y = yaw;
        camera.updateMatrixWorld();
        bucket.cullFor(renderer, camera);
        return bucket.countDrawnTriangles(camera, viewOf(camera));
      };
      expect(draw(0)).toBe(24);
      expect(draw(0.01)).toBe(24);
      expect(submissions).toHaveLength(1);
      bucket.clearSection("0");
      fill(6, -7);
      // A reused low id may already have passed the renewal cursor.
      // This 160-block section uses the sphere fallback. Only its right
      // edge enters the new view after a small turn.
      const long = section(4);
      long.getAttribute("position").setX(3, 160 * UNITS);
      bucket.setSectionGeometry("edge", long, bias - 164, bias, bias - 320);
      for (let i = 1; i < 12; i++) fill(i, -9);
      expect(draw(0)).toBe(22);
      expect(draw(0.01)).toBe(24);
      expect(submissions).toHaveLength(3);
      bucket.setSectionVisible("edge", false);
      expect(draw(0.01)).toBe(22);
      bucket.setSectionVisible("edge", true);
      expect(draw(0.01)).toBe(24);
      expect(submissions).toHaveLength(5);
      bucket.clearSection("edge");
      // Renew the envelope without a scan on the next draw.
      for (let i = 1; i < 12; i++) fill(i, -10);
      expect(draw(0)).toBe(22);
      expect(draw(0.01)).toBe(22);
      expect(submissions).toHaveLength(6);
      bucket.dispose();
    });

    it("keeps every f32 plane hit through combined translation, yaw, tilt and zoom", () => {
      // Independent reference for the shader, rounding each operation.
      // Compare the recorded dispatch planes with a fresh unpadded cull.
      const f = Math.fround;
      const dot = (a: number, b: number, c: number) => f(f(f(a) + f(b)) + f(c));
      const hits = (
        planes: Vector4[],
        records: Float32Array,
        id: number,
        tight: boolean,
      ) => {
        const at = id * 8 + 4;
        const word = records[at + 3];
        for (const plane of planes) {
          const x = f(plane.x);
          const y = f(plane.y);
          const z = f(plane.z);
          const d = dot(
            records[at] * x,
            records[at + 1] * y,
            records[at + 2] * z,
          );
          const radius =
            tight && word >= 0
              ? dot(
                  (Math.abs(x) * (word & 255)) / 4,
                  (Math.abs(y) * ((word >>> 8) & 255)) / 4,
                  (Math.abs(z) * (word >>> 16)) / 4,
                )
              : Math.abs(word);
          if (f(d + f(plane.w)) < -radius) return false;
        }
        return true;
      };

      for (const tight of [false, true]) {
        for (const origin of [0, -49000, 2 ** 21]) {
          const camera = new PerspectiveCamera(60, 1.5, 0.1, 250);
          camera.coordinateSystem = WebGPUCoordinateSystem;
          const { renderer, submissions } = recorder();
          const bucket = make(1.5, tight, true);
          const state = bucket as unknown as Internals & {
            views: { main: { planes: { array: Vector4[] } } };
          };
          const records = state.records.array as Float32Array;
          const packed = state.views.main.planes.array;
          const bias = POSITION_BLOCK_BIAS;
          // Place 64 sections along both edges of the camera's view.
          const wall = section(16);
          for (let i = 0; i < 64; i++) {
            const distance = 12 + i * 3;
            const x = (i % 2 ? -1 : 1) * distance * 0.866 + ((i % 17) - 8) * 3;
            bucket.setSectionGeometry(
              String(i),
              wall,
              origin + bias + x,
              64 + bias,
              -origin + bias - distance,
            );
          }
          const requested = new Frustum();
          const fresh = requested.planes.map(() => new Vector4());
          let kept = 0;
          const missing: number[][] = [];
          for (let i = 0; i < 64; i++) {
            camera.position.set(origin + i * 0.04, 64, -origin + i * 0.1);
            camera.rotation.set(0.0002 * i, i * 0.001 - 0.032, 0.02);
            camera.fov = 60 + i * 0.01;
            camera.updateProjectionMatrix();
            camera.updateMatrixWorld();
            bucket.cullFor(renderer, camera);
            requested.setFromProjectionMatrix(
              viewOf(camera),
              camera.coordinateSystem,
            );
            requested.planes.forEach(({ normal, constant }, p) => {
              fresh[p].set(normal.x, normal.y, normal.z, constant);
            });
            for (let id = 0; id < 64; id++) {
              if (!hits(fresh, records, id, tight)) continue;
              kept++;
              if (!hits(packed, records, id, tight)) missing.push([i, id]);
            }
          }
          expect(missing).toEqual([]);
          expect(kept).toBeGreaterThan(512);
          expect(kept).toBeLessThan(4096);
          // At 2^21 the worst-case roundoff consumes the whole margin.
          if (origin === 2 ** 21) expect(submissions).toHaveLength(64);
          else expect(submissions.length).toBeLessThan(32);
          bucket.dispose();
        }
      }
    });

    it("keeps a margin at the original planes through small moves in both directions", () => {
      const bucket = make(0.125);
      const bias = POSITION_BLOCK_BIAS;
      // Each sphere starts just outside the right plane. Only the first
      // falls within the original margin. It enters view on step four.
      for (const x of [1.11, 1.18]) {
        bucket.setSectionGeometry(
          String(x),
          section(4),
          bias + x,
          bias,
          bias - 4,
        );
      }
      const { renderer, submissions } = recorder();
      const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
      const move = (x: number) => {
        camera.position.x = x;
        camera.updateMatrixWorld();
        bucket.cullFor(renderer, camera);
        return bucket.countDrawnTriangles(camera, viewOf(camera));
      };
      for (const x of [0, -0.11, 0.04, 0.08, 0.12]) {
        expect(move(x)).toBe(2);
      }
      expect(submissions).toHaveLength(1);
      // Cumulative drift crossed the right edge. The second sphere now
      // joins the draw, before any of its vertices can enter the view.
      expect(move(0.16)).toBe(4);
      expect(move(0.2)).toBe(4);
      expect(submissions).toHaveLength(2);
      expect(move(-0.12)).toBe(0);
      expect(submissions).toHaveLength(3);
    });

    it("keeps the depth pass while a section stays inside a reused margin", () => {
      const bucket = make(0.125);
      const bias = POSITION_BLOCK_BIAS;
      bucket.setSectionGeometry("w", section(4), bias + 1.11, bias, bias - 4);
      const { renderer, submissions } = recorder();
      const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
      const move = (x: number) => {
        camera.position.x = x;
        camera.updateMatrixWorld();
        bucket.cullFor(renderer, camera);
        return bucket.hasDrawnSection(camera, viewOf(camera));
      };
      expect(move(0)).toBe(true);
      expect(move(-0.11)).toBe(true);
      expect(submissions).toHaveLength(1);
      expect(move(-0.2)).toBe(false);
      expect(submissions).toHaveLength(2);
    });

    it("retains a section touching the GPU plane after f32 rounding", () => {
      const bucket = make();
      const bias = POSITION_BLOCK_BIAS;
      bucket.setSectionGeometry("w", section(4), bias + 1025, bias, bias - 4);
      const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
      camera.position.x = 1024 - 0.00001;
      camera.updateMatrixWorld();
      expect(Math.fround(camera.position.x + 1)).toBe(1025);
      expect(bucket.countDrawnTriangles(camera, viewOf(camera))).toBe(0);
      expect(bucket.hasDrawnSection(camera, viewOf(camera))).toBe(true);
      camera.position.x -= 1;
      camera.updateMatrixWorld();
      expect(bucket.hasDrawnSection(camera, viewOf(camera))).toBe(false);
    });

    it("retains a large offscreen bucket without testing a partial list", () => {
      const bucket = make();
      const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
      const bias = POSITION_BLOCK_BIAS;
      bucket.setSectionGeometry("left", section(4), bias - 30, bias, bias - 4);
      bucket.setSectionGeometry("right", section(4), bias + 30, bias, bias - 4);
      expect(bucket.hasDrawnSection(camera, viewOf(camera), 1)).toBe(true);
      expect(bucket.hasDrawnSection(camera, viewOf(camera), 2)).toBe(false);
      bucket.clearSection("left");
      expect(bucket.hasDrawnSection(camera, viewOf(camera), 1)).toBe(false);
      camera.position.x = 30;
      camera.updateMatrixWorld();
      expect(bucket.hasDrawnSection(camera, viewOf(camera), 1)).toBe(true);
    });

    it("rechecks turns, projection changes and edits even within a padded view", () => {
      const bucket = make(0.125);
      bucket.setSectionGeometry("a", section(8), 0, 0, 0);
      const { renderer, submissions } = recorder();
      const camera = new PerspectiveCamera(70, 1.5, 0.1, 100);
      const draw = () => {
        camera.updateMatrixWorld();
        bucket.cullFor(renderer, camera);
        return submissions.length;
      };
      camera.position.set(-400000, 32, -300000);
      camera.rotation.y = 0.45;
      expect(draw()).toBe(1);
      camera.position.y += 0.01;
      expect(draw()).toBe(1);
      // The interpolated camera is settling in JS doubles. The uniforms
      // still carry identical f32 normals at this orientation.
      camera.rotation.y += 1e-12;
      expect(draw()).toBe(1);
      camera.rotation.y += 0.00001;
      expect(draw()).toBe(2);
      camera.fov += 1;
      camera.updateProjectionMatrix();
      expect(draw()).toBe(3);
      bucket.setSectionVisible("a", false);
      expect(draw()).toBe(4);
      bucket.setSectionVisible("a", true);
      expect(draw()).toBe(5);
      bucket.setSectionGeometry("a", section(12), 0, 0, 0);
      expect(draw()).toBe(6);
      bucket.setSectionReveal("a", 0.4);
      expect(draw()).toBe(6);
      bucket.clearSection("a");
      expect(draw()).toBe(7);
    });

    it("keeps shadows exact and never borrows another camera's margin", () => {
      const bucket = make(0.125);
      bucket.setSectionGeometry("a", section(8), 0, 0, 0);
      const { renderer, submissions } = recorder();
      const main = new PerspectiveCamera();
      const sun = markShadowView(new OrthographicCamera());
      bucket.cullFor(renderer, main);
      bucket.cullFor(renderer, sun);
      sun.position.y = 0.01;
      sun.updateMatrixWorld();
      bucket.cullFor(renderer, sun);
      expect(submissions).toHaveLength(3);
      main.position.y = 0.01;
      main.updateMatrixWorld();
      bucket.cullFor(renderer, main);
      expect(submissions).toHaveLength(3);
      bucket.cullFor(renderer, main.clone());
      expect(submissions).toHaveLength(4);
    });

    it("holds the shadow's original padded edges while the main view stays exact", () => {
      const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
        vertexCapacity: 32,
        sectionCapacity: 8,
        positionUnits: UNITS,
        shadowCullPadding: 0.125,
      });
      const { renderer, submissions } = recorder();
      const main = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
      const sun = markShadowView(main.clone());
      const bias = POSITION_BLOCK_BIAS;
      for (const x of [1.11, 1.18])
        bucket.setSectionGeometry(
          String(x),
          section(4),
          bias + x,
          bias,
          bias - 4,
        );
      const draw = (
        camera: OrthographicCamera,
        x: number,
        triangles: number,
      ) => {
        camera.position.x = x;
        camera.updateMatrixWorld();
        bucket.cullFor(renderer, camera);
        const view = viewOf(camera);
        expect(bucket.countDrawnTriangles(camera, view)).toBe(triangles);
        // Skip whole shadow draws if every triangle is in the clipped fringe.
        expect(bucket.hasDrawnSection(camera, view)).toBe(x >= 0.11);
      };
      draw(sun, 0, 2);
      draw(main, 0, 0);
      draw(main, 0.12, 2);
      // A freshly padded view would keep neither section on the left
      // drift and both on the right. The actual list still has one.
      draw(sun, -0.11, 2);
      draw(sun, 0.08, 2);
      draw(sun, 0.12, 2);
      expect(submissions).toHaveLength(3);
      draw(sun, 0.16, 4);
      draw(main, 0.12, 2);
      expect(submissions).toHaveLength(4);
      bucket.dispose();
    });

    it("rechecks a padded shadow list on a cascade switch or remesh", () => {
      const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
        vertexCapacity: 32,
        sectionCapacity: 8,
        positionUnits: UNITS,
        tightBounds: true,
        shadowCullPadding: 0.5,
      });
      const { renderer, submissions } = recorder();
      const near = markShadowView(
        new OrthographicCamera(-1, 1, 1, -1, 0.1, 10),
      );
      const far = markShadowView(near.clone());
      const bias = POSITION_BLOCK_BIAS;
      const put = (x: number) =>
        bucket.setSectionGeometry("wall", section(4), bias + x, bias, bias - 4);
      put(1.35);
      bucket.cullFor(renderer, near);
      bucket.cullFor(renderer, far);
      bucket.cullFor(renderer, far);
      expect(submissions).toHaveLength(2);
      expect(bucket.countDrawnTriangles(far, viewOf(far))).toBe(2);
      put(2);
      bucket.cullFor(renderer, far);
      expect(submissions).toHaveLength(3);
      expect(bucket.countDrawnTriangles(far, viewOf(far))).toBe(0);
      bucket.dispose();
    });

    it("repacks whole only for another camera's list or new buffers", () => {
      const bucket = make();
      const forced = () =>
        (
          bucket as unknown as {
            views: { main: { isRepackForced: { value: number } } };
          }
        ).views.main.isRepackForced.value;
      bucket.setSectionGeometry("a", section(8), 0, 0, 0);
      const { renderer } = recorder();
      const camera = new PerspectiveCamera();
      const other = new PerspectiveCamera();
      camera.updateMatrixWorld();
      other.updateMatrixWorld();
      bucket.prepareCull(renderer, camera, viewOf(camera));
      expect(forced()).toBe(1);
      // The same view drifted: the GPU packs only if a section's answer moved.
      camera.position.x = 0.001;
      camera.updateMatrixWorld();
      bucket.prepareCull(renderer, camera, viewOf(camera));
      expect(forced()).toBe(0);
      // Another view's list: whatever it finds is packed.
      bucket.prepareCull(renderer, other, viewOf(other));
      expect(forced()).toBe(1);
      camera.position.x = 0.002;
      camera.updateMatrixWorld();
      bucket.prepareCull(renderer, camera, viewOf(camera));
      expect(forced()).toBe(1);
      // Sections changed under the same view: culled again, and the GPU
      // patches the list where a copy must change (an append, a hole).
      bucket.setSectionGeometry("b", section(8), 16, 0, 0);
      expect(
        bucket.prepareCull(renderer, camera, viewOf(camera)),
      ).not.toBeNull();
      expect(forced()).toBe(0);
      // New buffers (a grow): the list is repacked whole.
      for (let i = 0; i < 40; i++) {
        bucket.setSectionGeometry(`g${i}`, section(256), i * 16, 0, 16);
      }
      bucket.prepareCull(renderer, camera, viewOf(camera));
      expect(forced()).toBe(1);
    });

    it("keeps the main view's list through a shadow view's cull", () => {
      const bucket = make();
      bucket.setSectionGeometry("a", section(8), 0, 0, 0);
      const { renderer } = recorder();
      const camera = new PerspectiveCamera();
      const sun = markShadowView(
        new OrthographicCamera(-50, 50, 50, -50, 1, 200),
      );
      camera.updateMatrixWorld();
      sun.position.set(0, 100, 0);
      sun.lookAt(0, 0, 0);
      sun.updateMatrixWorld();
      const geometry = bucket.mesh.geometry;
      bucket.cullFor(renderer, camera);
      const mainList = geometry.index;
      bucket.cullFor(renderer, sun);
      // The cascade draws a list of its own.
      expect(geometry.index).not.toBe(mainList);
      bucket.cullFor(renderer, camera);
      expect(geometry.index).toBe(mainList);
      // And the main view's list still holds the main view: nothing to cull.
      expect(bucket.prepareCull(renderer, camera, viewOf(camera))).toBeNull();
    });

    it("shares frustum uploads only across matching margins without sharing history", () => {
      const { renderer, submissions } = recorder();
      const camera = new PerspectiveCamera(65, 1, 0.1, 100);
      const culls = new GpuTerrainCulls({ reuseSweep: true });
      type History = {
        packedPlanes: Vector4[];
        planes: { array: Float32Array | Vector4[] };
      };
      const packed = (planes: Vector4[]) =>
        new Float32Array(planes.flatMap((p) => p.toArray()));
      const uploaded = ({ planes }: History) =>
        planes.array instanceof Float32Array
          ? planes.array
          : packed(planes.array);
      function add(owner: GpuTerrainCulls, cullPadding = 2) {
        const options = {
          vertexCapacity: 512,
          sectionCapacity: 4,
          positionUnits: UNITS,
          culls: owner,
          cullPadding,
        };
        const bucket = new GpuTerrainBucket(
          new MeshBasicNodeMaterial(),
          options,
        );
        bucket.setSectionGeometry("s", section(4), 0, 0, -5);
        const { views } = bucket as unknown as {
          views: { main: History; shadow: History };
        };
        return { bucket, views, main: views.main, options };
      }
      const a = add(culls);
      const b = add(culls);
      const exact = add(culls, 0);
      const other = add(new GpuTerrainCulls({ reuseSweep: true }));
      const legacy = new GpuTerrainCulls();
      expect(add(legacy).main.planes).not.toBe(add(legacy).main.planes);
      expect(a.main.planes).toBe(b.main.planes);
      expect(a.main.planes.array).toBeInstanceOf(Float32Array);
      expect(a.main.planes).not.toBe(exact.main.planes);
      expect(a.main.planes).not.toBe(other.main.planes);
      expect(a.main.packedPlanes).not.toBe(b.main.packedPlanes);

      culls.cullFor(renderer, camera);
      const start = b.main.packedPlanes.map((p) => p.clone());
      expect(uploaded(a.main)).toEqual(packed(start));
      expect(uploaded(a.main)[3] - uploaded(exact.main)[3]).toBeCloseTo(2);
      // B remains inside its last packed margin while A gets new data.
      camera.position.x = 0.25;
      camera.updateMatrixWorld();
      a.bucket.setSectionGeometry("s", section(4), 1, 0, -5);
      culls.cullFor(renderer, camera);
      expect(uploaded(a.main)).toEqual(packed(a.main.packedPlanes));
      expect(uploaded(a.main)).not.toEqual(packed(start));
      expect(b.main.packedPlanes).toEqual(start);
      expect(submissions.map((s) => s.length)).toEqual([12, 8]);

      const shadow = markShadowView(
        new OrthographicCamera(-1, 1, 1, -1, 0.1, 10),
      );
      const exactMain = exact.main.packedPlanes.map((p) => p.clone());
      culls.cullFor(renderer, shadow);
      expect(a.views.shadow.planes).toBe(exact.main.planes);
      expect(uploaded(a.views.shadow)).not.toEqual(packed(exactMain));
      expect(exact.main.packedPlanes).toEqual(exactMain);
      expect(b.main.packedPlanes).toEqual(start);
      camera.rotation.y = Math.PI / 2;
      camera.updateMatrixWorld();
      culls.cullFor(renderer, camera);
      expect(uploaded(a.main)).toEqual(packed(b.main.packedPlanes));
      expect(uploaded(a.main)).not.toEqual(packed(start));
      expect(uploaded(exact.main)).toEqual(packed(exact.main.packedPlanes));

      // A live margin change keeps the larger margin out of B, even
      // with both dispatches queued for the exact same matrix.
      a.options.cullPadding = 5;
      b.bucket.setSectionGeometry("s", section(4), 2, 0, -5);
      culls.cullFor(renderer, camera);
      expect(a.main.planes).not.toBe(b.main.planes);
      expect(uploaded(a.main)[3] - uploaded(b.main)[3]).toBeCloseTo(3);
      const own = a.main.planes;
      a.options.cullPadding = 2;
      a.bucket.setSectionGeometry("s", section(4), 0, 0, -5);
      culls.cullFor(renderer, camera);
      expect(a.main.planes).toBe(own);
      expect(uploaded(a.main)).toEqual(uploaded(b.main));
    });

    it("limits same-view preparation to the requesting bucket only by opt-in", () => {
      function frame(reuseSweep?: boolean) {
        const culls = new GpuTerrainCulls({ reuseSweep });
        const { renderer, submissions } = recorder();
        let checks = 0;
        const buckets = Array.from({ length: 15 }, () => {
          const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
            vertexCapacity: 512,
            sectionCapacity: 4,
            positionUnits: UNITS,
            beforeDraw: () => checks++,
            culls,
          });
          bucket.setSectionGeometry("s", section(4), 0, 0, -5);
          return bucket;
        });
        const camera = new PerspectiveCamera();
        culls.cullFor(renderer, camera);
        for (let i = 0; i < 25; i++) {
          buckets[i % buckets.length].cullFor(renderer, camera);
        }
        expect(submissions.map((s) => s.length)).toEqual([60]);
        return checks;
      }
      expect(frame()).toBe(390);
      expect(frame(true)).toBe(40);
    });

    it("packs only the shadow pass's roots together and still serves a nested draw", () => {
      const { renderer, submissions } = recorder();
      const culls = new GpuTerrainCulls({ reuseSweep: true });
      const make = () => {
        const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
          vertexCapacity: 512,
          sectionCapacity: 4,
          positionUnits: UNITS,
          culls,
        });
        bucket.setSectionGeometry("s", section(4), 0, 0, -5);
        return bucket;
      };
      const first = make();
      const second = make();
      const nested = make();
      const solid = make();
      const near = markShadowView(new OrthographicCamera());
      const outer = markShadowView(new OrthographicCamera());
      const roots = [first.mesh, second.mesh];
      culls.cullShadowCasters(renderer, near, roots);
      first.cullFor(renderer, near);
      second.cullFor(renderer, near);
      expect(submissions.map((s) => s.length)).toEqual([8]);
      nested.cullFor(renderer, near);
      expect(submissions.map((s) => s.length)).toEqual([8, 4]);
      culls.cullShadowCasters(renderer, outer, roots);
      culls.cullShadowCasters(renderer, outer, roots);
      expect(submissions.map((s) => s.length)).toEqual([8, 4, 8]);
      // A live mesh replacement and a full-scene pass must both get through.
      first.setSectionGeometry("s", section(8), 0, 0, -5);
      culls.cullShadowCasters(renderer, outer, roots);
      first.cullFor(renderer, outer);
      culls.cullShadowCasters(renderer, near);
      solid.cullFor(renderer, near);
      expect(submissions.map((s) => s.length)).toEqual([8, 4, 8, 4, 12]);
    });

    it("filters only bounded shadow leaves owned by the sweep", () => {
      const culls = new GpuTerrainCulls();
      const camera = markShadowView(
        new OrthographicCamera(-1, 1, 1, -1, 0.1, 10),
      );
      const bias = POSITION_BLOCK_BIAS;
      const member = () => {
        const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
          vertexCapacity: 512,
          sectionCapacity: 4,
          positionUnits: UNITS,
          culls,
        });
        bucket.setSectionGeometry("a", section(4), bias + 8, bias, bias - 4);
        return bucket;
      };
      const leaf = member(),
        large = member(),
        parent = member(),
        retired = member();
      large.setSectionGeometry("b", section(4), bias + 8, bias, bias - 6);
      parent.mesh.add(new Object3D());
      culls.delete(retired);
      const alias = new Object3D();
      alias.userData.gpuTerrain = leaf;
      const roots = [
        new Object3D(),
        leaf.mesh,
        alias,
        parent.mesh,
        large.mesh,
        retired.mesh,
      ];
      const select = (limit: number) =>
        culls.selectShadowRoots(roots, camera, limit);
      const all = roots.map((r) => r.id);
      for (const limit of [0, -1, NaN, Infinity]) {
        expect(select(limit).map((r) => r.id)).toEqual(all);
      }
      const empty = (limit: number) => {
        const ids: number[] = [];
        culls.forEachEmptyCaster(camera, limit, (root) => ids.push(root.id));
        return ids;
      };
      for (const limit of [0, -1, NaN, Infinity])
        expect(empty(limit)).toEqual([]);
      expect(empty(1)).toEqual([leaf.mesh.id]);
      expect(empty(2)).toEqual([leaf.mesh.id, large.mesh.id]);
      leaf.mesh.visible = false;
      expect(empty(1)).toEqual([]);
      leaf.mesh.visible = true;
      const subset = select(1);
      expect(subset.map((r) => r.id)).toEqual(
        all.filter((id) => id !== leaf.mesh.id),
      );
      expect(roots.map((r) => r.id)).toEqual(all);

      // Same camera object, new view. A visibility change must also take
      // effect without waiting for a new frame or a different camera.
      camera.position.x = 8;
      camera.updateMatrixWorld();
      expect(empty(1)).toEqual([]);
      expect(select(1)).toBe(subset);
      expect(subset.map((r) => r.id)).toEqual(all);
      leaf.setSectionVisible("a", false);
      expect(empty(1)).toEqual([leaf.mesh.id]);
      expect(select(1)).not.toContain(leaf.mesh);
      culls.setSweepRoots(null);
      expect(subset).toHaveLength(0);
      for (const bucket of [leaf, large, parent, retired]) bucket.dispose();
    });

    it("limits sibling sweeps to borrowed roots without losing a hidden requester", () => {
      for (const reuseSweep of [true, false]) {
        const culls = new GpuTerrainCulls({ reuseSweep });
        const { renderer, submissions } = recorder();
        const member = () => {
          const b = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
            vertexCapacity: 512,
            sectionCapacity: 4,
            positionUnits: UNITS,
            culls,
          });
          b.setSectionGeometry("s", section(4), 0, 0, -5);
          return b;
        };
        const first = member();
        const other = member();
        const hidden = member();
        hidden.mesh.visible = false;
        const camera = new PerspectiveCamera();
        culls.setSweepRoots([first.mesh]);
        // The hidden stand-in is first. Only its own bucket and the other
        // root in this pass should be packed, even though all are in view.
        hidden.cullFor(renderer, camera);
        first.cullFor(renderer, camera);
        expect(submissions.map((s) => s.length)).toEqual([8]);
        culls.setSweepRoots(null);
        // Same camera. A new sweep must include the other visible bucket.
        first.cullFor(renderer, camera);
        expect(submissions.map((s) => s.length)).toEqual([8, 4]);
        other.cullFor(renderer, camera);
        expect(submissions).toHaveLength(2);
        // A stale stand-in cannot revive a retired bucket.
        culls.setSweepRoots([hidden.mesh]);
        culls.delete(hidden);
        culls.cullFor(renderer, new PerspectiveCamera(), hidden);
        expect(submissions).toHaveLength(2);
        culls.setSweepRoots(null);
      }
    });

    it("defers packing empty transparent groups only on a bounded prepass", () => {
      const bias = POSITION_BLOCK_BIAS;
      for (const reuseSweep of [true, false]) {
        const culls = new GpuTerrainCulls({ reuseSweep });
        const { renderer, submissions } = recorder();
        const member = (transparent: boolean, x: number) => {
          const m = new MeshBasicNodeMaterial();
          m.transparent = transparent;
          const b = new GpuTerrainBucket(m, {
            vertexCapacity: 1024,
            sectionCapacity: 4,
            positionUnits: UNITS,
            cullPadding: 0.25,
            culls,
          });
          b.setSectionGeometry("a", section(4), bias + x, bias, bias - 4);
          return b;
        };
        const pane = member(true, 4);
        member(false, 4);
        member(true, 1.2); // Near enough to land inside the padded list.
        member(true, 4).setSectionGeometry(
          "b",
          section(4),
          bias + 5,
          bias,
          bias - 4,
        );
        const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
        const prepare = () => culls.cullFor(renderer, camera, undefined, 1);
        prepare();
        // Opaque, within the margin, over the CPU limit.
        expect(submissions.map((s) => s.length)).toEqual([12]);
        expect(pane.hasDrawnSection(camera, viewOf(camera))).toBe(false);
        // A stand-in may still explicitly request that same empty group.
        pane.cullFor(renderer, camera);
        expect(submissions[1]).toHaveLength(4);
        pane.setSectionGeometry("a", section(4), bias, bias, bias - 4);
        prepare();
        expect(submissions[2]).toHaveLength(4);
        expect(pane.hasDrawnSection(camera, viewOf(camera))).toBe(true);
        pane.setSectionVisible("a", false);
        prepare();
        expect(submissions).toHaveLength(3);
        // A normal sweep must clear the old list, even for the same view.
        culls.cullFor(renderer, camera);
        expect(submissions[3]).toHaveLength(4);
        const shadow = markShadowView(new OrthographicCamera());
        culls.cullFor(renderer, shadow, undefined, 1);
        expect(submissions[4]).toHaveLength(16);
      }
    });

    it("defers an opted-in solid bucket until a visible view or live edit", () => {
      const culls = new GpuTerrainCulls({ reuseSweep: true });
      const { renderer, submissions } = recorder();
      const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
        vertexCapacity: 1024,
        sectionCapacity: 4,
        positionUnits: UNITS,
        cullPadding: 0.25,
        culls,
      });
      const bias = POSITION_BLOCK_BIAS;
      bucket.setSectionGeometry("a", section(4), bias + 4, bias, bias - 4);
      const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
      const prepare = () => culls.cullFor(renderer, camera, undefined, 1, true);
      prepare();
      expect(submissions).toHaveLength(0);
      expect(bucket.hasDrawnSection(camera, viewOf(camera))).toBe(false);
      // Shadow views still prepare the solid bucket, as does a stand-in.
      const shadow = markShadowView(new OrthographicCamera());
      culls.cullFor(renderer, shadow, undefined, 1, true);
      expect(submissions).toHaveLength(1);
      bucket.cullFor(renderer, camera);
      expect(submissions).toHaveLength(2);
      // Moving the camera before the draw must not reuse the negative.
      camera.position.x = 4;
      camera.updateMatrixWorld();
      expect(bucket.hasDrawnSection(camera, viewOf(camera))).toBe(true);
      prepare();
      expect(submissions).toHaveLength(3);
      camera.position.x = 0;
      camera.updateMatrixWorld();
      prepare();
      expect(submissions).toHaveLength(3);
      bucket.setSectionGeometry("a", section(4), bias, bias, bias - 4);
      expect(bucket.hasDrawnSection(camera, viewOf(camera))).toBe(true);
      prepare();
      expect(submissions).toHaveLength(4);
    });

    it("reuses a positive bounded scan across a packed margin only by opt-in", () => {
      const scans = (reuseSweep?: boolean) => {
        const culls = new GpuTerrainCulls({ reuseSweep });
        const { renderer, submissions } = recorder();
        const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
          vertexCapacity: 128 * 256,
          sectionCapacity: 128,
          positionUnits: UNITS,
          cullPadding: 1.5,
          tightBounds: true,
          culls,
        });
        // The last section alone intersects. Each scan visits all 128.
        const bias = POSITION_BLOCK_BIAS;
        const quad = section(4);
        for (let i = 0; i < 128; i++) {
          const x = i === 127 ? 0 : 8;
          bucket.setSectionGeometry(String(i), quad, bias + x, bias, bias - 4);
        }
        const scan = vi.spyOn(
          bucket as unknown as Internals,
          "intersectingIndices",
        );
        const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
        for (let i = 0; i < 9; i++) {
          camera.position.x = i / 8;
          camera.updateMatrixWorld();
          culls.cullFor(renderer, camera, undefined, 128, true);
          expect(bucket.hasDrawnSection(camera, viewOf(camera), 128)).toBe(
            true,
          );
          bucket.cullFor(renderer, camera);
        }
        expect(submissions).toHaveLength(1);
        return scan.mock.calls.length;
      };
      expect(scans()).toBe(10);
      expect(scans(true)).toBe(1);
    });

    it("retires a positive scan on a changed view, section or unbounded dispatch", () => {
      const culls = new GpuTerrainCulls({ reuseSweep: true });
      const { renderer } = recorder();
      const material = new MeshBasicNodeMaterial();
      material.transparent = true;
      const options = {
        vertexCapacity: 512,
        sectionCapacity: 4,
        positionUnits: UNITS,
        cullPadding: 0.25,
        culls,
      };
      const bucket = new GpuTerrainBucket(material, options);
      const bias = POSITION_BLOCK_BIAS;
      bucket.setSectionGeometry("a", section(4), bias, bias, bias - 4);
      const scan = vi.spyOn(
        bucket as unknown as Internals,
        "intersectingIndices",
      );
      const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
      const view = viewOf(camera);
      culls.cullFor(renderer, camera, undefined, 1);
      expect(bucket.hasDrawnSection(camera, view)).toBe(true);
      expect(scan).toHaveBeenCalledTimes(1);

      // The matrix alone does not identify the view.
      expect(bucket.hasDrawnSection(camera.clone(), view)).toBe(true);
      options.cullPadding = 0.5;
      expect(bucket.hasDrawnSection(camera, view)).toBe(true);
      options.cullPadding = 0.25;
      const system = camera.coordinateSystem;
      camera.coordinateSystem = WebGPUCoordinateSystem;
      bucket.hasDrawnSection(camera, view);
      camera.coordinateSystem = system;
      expect(scan).toHaveBeenCalledTimes(4);

      camera.position.x = -8;
      camera.updateMatrixWorld();
      expect(bucket.hasDrawnSection(camera, viewOf(camera))).toBe(false);
      culls.cullFor(renderer, camera);
      expect(bucket.hasDrawnSection(camera, viewOf(camera))).toBe(false);
      camera.position.x = 0;
      camera.updateMatrixWorld();
      culls.cullFor(renderer, camera, undefined, 1);
      bucket.setSectionVisible("a", false);
      expect(bucket.hasDrawnSection(camera, view)).toBe(false);
    });

    it("shares a negative scan only with the matching transparent view", () => {
      const bias = POSITION_BLOCK_BIAS;
      const material = new MeshBasicNodeMaterial();
      material.transparent = true;
      const options = {
        vertexCapacity: 1024,
        sectionCapacity: 4,
        positionUnits: UNITS,
        cullPadding: 0.25,
      };
      const bucket = new GpuTerrainBucket(material, options);
      const scan = vi.spyOn(
        bucket as unknown as Internals,
        "intersectingIndices",
      );
      const { renderer, submissions } = recorder();
      const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
      const view = viewOf(camera);
      const defer = () => {
        expect(bucket.prepareCull(renderer, camera, view, 1)).toBeNull();
      };
      const place = (x: number) =>
        bucket.setSectionGeometry("a", section(4), bias + x, bias, bias - 4);
      place(1.4);
      defer();
      expect(bucket.hasDrawnSection(camera, view.clone(), 1)).toBe(false);
      expect(bucket.hasDrawnSection(camera, view, 0)).toBe(true);
      expect(scan).toHaveBeenCalledTimes(1);
      expect(bucket.countDrawnTriangles(camera, view)).toBe(0);
      expect(bucket.hasDrawnSection(camera.clone(), view)).toBe(false);
      options.cullPadding = 0.5;
      expect(bucket.hasDrawnSection(camera, view)).toBe(true);
      options.cullPadding = 0.25;
      expect(scan).toHaveBeenCalledTimes(4);

      // A caller reuses its scratch matrix, then a stand-in packs a
      // shifted list whose margin still covers the original view.
      camera.position.x = 0.2;
      camera.updateMatrixWorld();
      view.copy(viewOf(camera));
      expect(bucket.hasDrawnSection(camera, view)).toBe(true);
      bucket.cullFor(renderer, camera);
      expect(submissions[0]).toHaveLength(4);
      camera.position.x = 0;
      camera.updateMatrixWorld();
      view.copy(viewOf(camera));
      expect(bucket.hasDrawnSection(camera, view)).toBe(true);

      place(4);
      defer();
      place(0);
      expect(bucket.hasDrawnSection(camera, view)).toBe(true);
      bucket.setSectionVisible("a", false);
      defer();
      bucket.setSectionVisible("a", true);
      expect(bucket.hasDrawnSection(camera, view)).toBe(true);

      place(4);
      defer();
      scan.mockClear();
      const system = camera.coordinateSystem;
      camera.coordinateSystem = WebGPUCoordinateSystem;
      expect(bucket.hasDrawnSection(camera, view)).toBe(false);
      camera.coordinateSystem = system;
      Object.defineProperty(camera, "reversedDepth", {
        value: true,
        configurable: true,
      });
      expect(bucket.hasDrawnSection(camera, view)).toBe(false);
      Reflect.deleteProperty(camera, "reversedDepth");
      expect(bucket.hasDrawnSection(markShadowView(camera), view)).toBe(false);
      expect(scan).toHaveBeenCalledTimes(3);
    });

    it("refreshes siblings on edits, view changes and an explicit frame", () => {
      const culls = new GpuTerrainCulls({ reuseSweep: true });
      const { renderer, submissions } = recorder();
      const calls: string[] = [];
      const member = (name: string) => {
        const b = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
          vertexCapacity: 512,
          sectionCapacity: 4,
          positionUnits: UNITS,
          mergeUploadRanges: true,
          beforeDraw: () => calls.push(name),
          culls,
        });
        b.setSectionGeometry("s", section(4), 0, 0, -5);
        return b;
      };
      const a = member("a");
      const b = member("b");
      const camera = new PerspectiveCamera();
      const draw = (expected: string, n: number) => {
        a.cullFor(renderer, camera);
        expect(calls.splice(0).join("")).toBe(expected);
        expect(submissions.length).toBe(n);
      };
      draw("ab", 1);
      draw("a", 1);
      b.setSectionVisible("s", false);
      draw("ab", 2);
      expect(submissions[1]).toHaveLength(4);
      b.setSectionGeometry("s", section(8), 1, 0, -5);
      draw("ab", 3);
      camera.position.x = 2;
      camera.updateMatrixWorld();
      draw("ab", 4);
      const main = a.mesh.geometry.index;
      const sun = markShadowView(new OrthographicCamera());
      b.mesh.visible = false;
      a.cullFor(renderer, sun);
      expect(a.mesh.geometry.index).not.toBe(main);
      expect(calls.splice(0)).toEqual(["a"]);
      // The hidden bucket can be drawn by a stand-in in the same view.
      b.cullFor(renderer, sun);
      expect(calls.splice(0)).toEqual(["b"]);
      b.mesh.visible = true;
      draw("ab", 6);
      expect(a.mesh.geometry.index).toBe(main);
      const records = (a as unknown as Internals).records;
      records.clearUpdateRanges();
      a.setSectionReveal("s", 0.75);
      draw("a", 6);
      expect(records.updateRanges.length).toBeGreaterThan(0);
      culls.cullFor(renderer, camera);
      expect(calls.splice(0)).toEqual(["a", "b"]);
      const c = member("c");
      draw("abc", 7);
      c.dispose();
      draw("ab", 7);
      b.clearSection("s");
      draw("ab", 8);
    });

    it("culls a world's buckets in one submission a view", () => {
      const culls = new GpuTerrainCulls();
      const options = {
        vertexCapacity: 1 << 12,
        sectionCapacity: 8,
        positionUnits: UNITS,
        culls,
      };
      const a = new GpuTerrainBucket(new MeshBasicNodeMaterial(), options);
      const b = new GpuTerrainBucket(new MeshBasicNodeMaterial(), options);
      new GpuTerrainBucket(new MeshBasicNodeMaterial(), options); // empty
      a.setSectionGeometry("a", section(8), 0, 0, 0);
      b.setSectionGeometry("b", section(8), 0, 0, 0);
      const { renderer, submissions } = recorder();
      const camera = new PerspectiveCamera();
      camera.updateMatrixWorld();
      a.cullFor(renderer, camera);
      // b's draw in the same view finds its cull done.
      b.cullFor(renderer, camera);
      expect(submissions.length).toBe(1);
      // Each bucket's cull, decide, pack and finish.
      expect(submissions[0].length).toBe(8);
      // Only the bucket that changed is culled again.
      b.setSectionVisible("b", false);
      a.cullFor(renderer, camera);
      expect(submissions.length).toBe(2);
      expect(submissions[1].length).toBe(4);
      b.dispose();
      b.setSectionVisible("b", true);
      a.cullFor(renderer, camera);
      expect(submissions.length).toBe(2);
    });
  });
});
