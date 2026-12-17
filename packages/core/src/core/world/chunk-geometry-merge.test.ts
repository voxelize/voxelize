import type { GeometryProtocol } from "@voxelize/protocol";
import {
  BufferAttribute,
  BufferGeometry,
  MeshBasicNodeMaterial,
} from "three/webgpu";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { describe, expect, it } from "vitest";

import { biomeTintAttribute } from "./biome-tint";
import {
  BYTE_VECTOR_STRIDE,
  POSITION_STRIDE,
  packQuantizedPositions,
  padByteVectors,
} from "./vertex-layout";
import {
  type ChunkMergeExtras,
  mergeSectionGeometries,
  ownMergeStorage,
  ScratchMergeStorage,
} from "./chunk-geometry-merge";
import { GpuTerrainBucket } from "./gpu-terrain-bucket";
import { computeQuadLightTwist } from "./quad-light";

/** The value, or the test fails here naming what was missing. */
const must = <T>(value: T | null | undefined, what = "value"): T => {
  if (value === null || value === undefined) throw new Error(`no ${what}`);
  return value;
};

const UNITS = 16;
const BIAS = 2;
const CORNERS = new Uint8Array([
  10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120,
]);

/** `quads` quantized quads of `voxel`, half of them tinted (sign bit set). */
const part = (voxel: number, quads: number, seed: number): GeometryProtocol => {
  const positions = new Uint16Array(quads * 12);
  const uvs = new Uint16Array(quads * 8);
  const lights = new Int32Array(quads * 4) as unknown as Uint32Array;
  const normals = new Int8Array(quads * 12);
  const indices = new Uint32Array(quads * 6);
  for (let q = 0; q < quads; q++) {
    for (let v = 0; v < 4; v++) {
      const i = q * 4 + v;
      positions[i * 3] = (BIAS + ((q + seed) % 16) + (v & 1)) * UNITS;
      positions[i * 3 + 1] = (BIAS + 3) * UNITS;
      positions[i * 3 + 2] = (BIAS + ((q * 3 + seed) % 16) + (v >> 1)) * UNITS;
      uvs[i * 2] = (v & 1) * 65535;
      uvs[i * 2 + 1] = (v >> 1) * 65535;
      lights[i] = (q % 2 === 0 ? 0x80000000 : 0) | ((q * 7 + v) & 0xfff);
      normals[i * 3 + 1] = 127;
    }
    const n = q * 4;
    indices.set([n, n + 1, n + 3, n + 3, n + 2, n], q * 6);
  }
  return {
    voxel,
    positions,
    uvs,
    lights,
    normals,
    indices,
    lightTwist: computeQuadLightTwist(lights, indices),
  };
};

/** One part as the world builds it alone (`makeChunkBufferGeometry`). */
const single = (geo: GeometryProtocol, sway: number) => {
  const geometry = new BufferGeometry();
  geometry.setAttribute(
    "position",
    new BufferAttribute(
      packQuantizedPositions(geo.positions, sway),
      POSITION_STRIDE,
    ),
  );
  geometry.setAttribute("uv", new BufferAttribute(geo.uvs, 2, true));
  geometry.setAttribute("light", new BufferAttribute(geo.lights, 1));
  geometry.setAttribute(
    "lightTwist",
    new BufferAttribute(must(geo.lightTwist, "lightTwist"), 4),
  );
  geometry.setAttribute(
    "biomeTint",
    biomeTintAttribute(geo.positions, geo.lights, CORNERS, 16, UNITS, BIAS),
  );
  geometry.setIndex(new BufferAttribute(geo.indices, 1));
  geometry.setAttribute(
    "normal",
    new BufferAttribute(
      padByteVectors(must(geo.normals, "normals") as Int8Array),
      BYTE_VECTOR_STRIDE,
      true,
    ),
  );
  return geometry;
};

const arrays = (geometry: BufferGeometry) => {
  const out: Record<string, number[]> = {};
  for (const [name, attribute] of Object.entries(geometry.attributes)) {
    out[name] = Array.from(attribute.array as ArrayLike<number>);
  }
  out.index = Array.from(
    must(geometry.getIndex(), "index").array as ArrayLike<number>,
  );
  return out;
};

describe("mergeSectionGeometries", () => {
  const parts = [part(5, 7, 1), part(9, 3, 4), part(5, 11, 9)];
  const sways = new Map([
    [5, 2],
    [9, 6],
  ]);
  const extras = {
    biomeCorners: CORNERS,
    chunkSize: 16,
    positionUnits: UNITS,
    positionBias: BIAS,
    swayProfileOf: (voxel: number) => sways.get(voxel) ?? 0,
  };

  it("writes what building each part and merging them gives", () => {
    const expected = must(
      mergeGeometries(
        parts.map((geo) => single(geo, sways.get(geo.voxel) ?? 0)),
        false,
      ),
    );
    const merged = must(mergeSectionGeometries(parts, extras, ownMergeStorage));
    expect(arrays(merged)).toEqual(arrays(expected));
    for (const name of Object.keys(expected.attributes)) {
      expect(merged.getAttribute(name).normalized).toBe(
        expected.getAttribute(name).normalized,
      );
      expect(merged.getAttribute(name).array.constructor).toBe(
        expected.getAttribute(name).array.constructor,
      );
    }
  });

  it("leaves out the tint without corners, and zeroes the sway without profiles", () => {
    const merged = must(
      mergeSectionGeometries(
        parts,
        { ...extras, biomeCorners: undefined, swayProfileOf: undefined },
        ownMergeStorage,
      ),
    );
    expect(merged.getAttribute("biomeTint")).toBeUndefined();
    const position = merged.getAttribute("position");
    expect(position.itemSize).toBe(POSITION_STRIDE);
    for (let v = 0; v < position.count; v++) expect(position.getW(v)).toBe(0);
  });

  it("anchors the sway of the parts that sway as one, as building each alone does", () => {
    const anchored = (voxel: number) => voxel === 5;
    const merged = must(
      mergeSectionGeometries(
        parts,
        { ...extras, isSwayAnchored: anchored },
        ownMergeStorage,
      ),
    );
    const expected = parts.flatMap((geo) =>
      Array.from(
        packQuantizedPositions(
          geo.positions,
          sways.get(geo.voxel) ?? 0,
          undefined,
          anchored(geo.voxel) ? UNITS : 0,
        ),
      ),
    );
    const position = merged.getAttribute("position");
    expect(Array.from(position.array)).toEqual(expected);
    const lanes = new Set<number>();
    for (let v = 0; v < position.count; v++) lanes.add(position.getW(v));
    // Voxel 5's lanes carry an anchor over its profile; the others' do not.
    expect([...lanes].some((lane) => lane > 2 && (lane & 0xfff) === 2)).toBe(
      true,
    );
    expect(lanes.has(6)).toBe(true);
  });

  it("reuses scratch arrays and writes each merge whole", () => {
    const scratch = new ScratchMergeStorage();
    const big = must(mergeSectionGeometries(parts, extras, scratch.take));
    const bigArrays = arrays(big);
    const small = must(
      mergeSectionGeometries([parts[1]], extras, scratch.take),
    );
    expect(small.getAttribute("position").array.buffer).toBe(
      big.getAttribute("position").array.buffer,
    );
    expect(arrays(small)).toEqual(
      arrays(must(mergeSectionGeometries([parts[1]], extras, ownMergeStorage))),
    );
    expect(
      arrays(must(mergeSectionGeometries(parts, extras, scratch.take))),
    ).toEqual(bigArrays);
  });

  it("measures quantized parts and clears old bounds on layout changes", () => {
    const scratch = new ScratchMergeStorage();
    const compare = (input: GeometryProtocol[], options: ChunkMergeExtras) => {
      const expected = must(
        mergeSectionGeometries(input, options, ownMergeStorage),
      );
      const actual = must(
        mergeSectionGeometries(input, options, scratch.take, scratch.compact),
      );
      expect(actual).toBe(scratch.compact);
      expect(arrays(actual)).toEqual(arrays(expected));
      if (actual.boundingBox) {
        expected.computeBoundingBox();
        expect(actual.boundingBox).toEqual(expected.boundingBox);
      }
      return actual.boundingBox;
    };
    const large = part(8, 5, 2);
    large.positions.set([0, 65535, 31, 65535, 0, 65535]);
    expect(compare([...parts, large], extras)).toBe(scratch.compact.packedBox);
    expect(compare([parts[0]], { ...extras, biomeCorners: undefined })).toBe(
      scratch.compact.packedBox,
    );
    expect(
      compare(parts, { ...extras, isSwayAnchored: (id) => id === 9 }),
    ).toBeNull();
    const plain = {
      ...large,
      positions: new Float32Array(large.positions),
      uvs: new Float32Array(large.uvs),
    };
    expect(compare([plain], extras)).toBeNull();
    expect(compare(parts, extras)).toBe(scratch.compact.packedBox);
  });

  it("matches GPU records through reuse, growth and mixed sway", () => {
    const state = (source: GpuTerrainBucket) =>
      [
        source["records"],
        source["flags"],
        source["sourceIndex"],
        must(source["sectionIds"]),
        ...source["attributes"].values(),
      ].map(({ array, updateRanges }) => ({ array, updateRanges }));
    for (const tightBounds of [false, true]) {
      const make = () =>
        new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
          compact: true,
          tightBounds,
          vertexCapacity: 32,
          sectionCapacity: 16,
          positionUnits: UNITS,
        });
      const reference = make();
      const bucket = make();
      const scratch = new ScratchMergeStorage();
      const put = (
        key: string,
        input: GeometryProtocol[],
        opts: ChunkMergeExtras = extras,
      ) => {
        const ordinary = must(
          mergeSectionGeometries(input, opts, ownMergeStorage),
        );
        const merged = must(
          mergeSectionGeometries(input, opts, scratch.take, scratch.forGpuSlot),
        );
        const box = merged.boundingBox;
        reference.setSectionGeometry(key, ordinary, -32512, 32, 89300);
        const expectedBox = must(ordinary.boundingBox).clone();
        expect(merged.getIndex()).toBeNull();
        expect(scratch.forGpuSlot.pendingIndices?.parts).toBe(input);
        bucket.setSectionGeometry(key, merged, -32512, 32, 89300);
        expect(scratch.forGpuSlot.pendingIndices).toBeUndefined();
        // The ordinary scan overwrites the geometry's box with its scratch.
        if (box) expect(merged.boundingBox).toBe(box);
        expect(merged.boundingBox).toEqual(expectedBox);
        expect(state(bucket)).toEqual(state(reference));
      };
      put("a", [parts[1]]);
      put("b", parts);
      put("a", parts, { ...extras, isSwayAnchored: (id) => id === 9 });
      put("b", [parts[0]]);
      put("c", [parts[1], { ...parts[0], lightTwist: undefined }]);
      put("c", [parts[0], parts[1]]);
      reference.dispose();
      bucket.dispose();
    }
  });

  it("writes xyz and ids directly at the final slot through growth and reuse", () => {
    const rigid = { ...extras, swayProfileOf: undefined };
    for (const compact of [false, true]) {
      const make = (packSectionIds: boolean) =>
        new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
          vertexCapacity: 32,
          sectionCapacity: 16,
          positionUnits: UNITS,
          tightBounds: compact,
          compact,
          packSectionIds,
          reuseVertices: packSectionIds,
        });
      const plain = make(false);
      const packed = make(true);
      const scratch = new ScratchMergeStorage();
      const active = new Map<string, number>();
      const put = (
        key: string,
        input: GeometryProtocol[],
        directNormals = true,
      ) => {
        const source = must(
          mergeSectionGeometries(input, rigid, ownMergeStorage),
        );
        plain.setSectionGeometry(key, source, -32512, 32, 89300);
        const mesh = must(
          mergeSectionGeometries(
            input,
            rigid,
            (name, kind, size) => {
              if (name === "position") throw new Error("staged positions");
              if (directNormals && name === "normal")
                throw new Error("staged normals");
              return scratch.take(name, kind, size);
            },
            scratch.forGpuSlot,
            packed.packsSectionIds,
          ),
        );
        expect(scratch.forGpuSlot.pendingIndices?.directNormals).toBe(
          directNormals,
        );
        const layout = mesh.getAttribute("normal");
        expect(layout.itemSize).toBe(BYTE_VECTOR_STRIDE);
        expect(layout.normalized).toBe(true);
        expect(layout.array).toBeInstanceOf(Int8Array);
        expect(layout.count).toBe(
          directNormals ? 0 : source.getAttribute("normal").count,
        );
        packed.setSectionGeometry(key, mesh, -32512, 32, 89300);
        expect(mesh.boundingBox).toEqual(source.boundingBox);
        expect(scratch.forGpuSlot.pendingIndices).toBeUndefined();
        expect(packed.stats).toEqual(plain.stats);
        expect(packed.mesh.geometry.hasAttribute("sectionId")).toBe(false);
        for (const field of ["flags", "records", "sourceIndex"] as const)
          expect(packed[field].array).toEqual(plain[field].array);
        for (const [name, attribute] of packed["attributes"]) {
          if (name !== "position")
            expect(attribute.array).toEqual(
              plain.mesh.geometry.getAttribute(name).array,
            );
        }
        active.set(key, source.getAttribute("position").count);
        const expected = plain.mesh.geometry.getAttribute("position");
        const actual = packed.mesh.geometry.getAttribute("position");
        for (const [name, count] of active) {
          const { vertexStart } = must(plain["slots"].get(name));
          for (let i = vertexStart; i < vertexStart + count; i++) {
            const tag = plain.mesh.geometry.getAttribute("sectionId").getX(i);
            expect([
              actual.getX(i),
              actual.getY(i),
              actual.getZ(i),
              actual.getW(i),
            ]).toEqual([
              expected.getX(i),
              expected.getY(i),
              expected.getZ(i),
              tag,
            ]);
          }
        }
      };
      put("a", [parts[1]]);
      put("b", parts);
      if (compact) {
        for (const a of packed["attributes"].values()) a.clearUpdateRanges();
        put("b", parts);
        for (const a of packed["attributes"].values())
          expect(a.updateRanges).toHaveLength(0);
        // The second material starts after a nonzero slot and a whole
        // first material. Mutate a single word in its light channel.
        const relit = part(9, 3, 4);
        relit.lights[3] ^= 1;
        put("b", [parts[0], relit, parts[2]]);
        expect(packed["attributes"].get("light")!.updateRanges).toEqual([
          { start: (3 + 7) * 4 + 3, count: 1 },
        ]);
        const positions = packed["attributes"].get("position")!;
        expect(positions.updateRanges).toEqual([]);
        const tail = part(5, 11, 10);
        put("b", [parts[0], relit, tail]);
        const { vertexStart } = must(packed["slots"].get("b"));
        const start = (vertexStart + (7 + 3) * 4) * POSITION_STRIDE;
        const count = 11 * 4 * POSITION_STRIDE;
        expect(positions.updateRanges).toEqual([{ start, count }]);

        // Before the draw, move the last vertex of the middle part
        // above the old box. The previous tail write must survive.
        relit.positions[11 * 3 + 1] += 4 * UNITS;
        put("b", [parts[0], relit, tail]);
        put("b", [parts[0], relit, tail]);
        expect(positions.updateRanges).toEqual([
          { start, count },
          { start: start - POSITION_STRIDE, count: POSITION_STRIDE },
        ]);
        packed["mergePendingUploads"]();
        expect(positions.updateRanges).toEqual([
          { start: start - POSITION_STRIDE, count: count + POSITION_STRIDE },
        ]);

        // Two changes in a single remesh bracket an untouched material.
        // A single queue write must span both, including the gap.
        positions.clearUpdateRanges();
        const firstPart = part(5, 7, 1);
        firstPart.positions[27 * 3] += UNITS;
        tail.positions[43 * 3 + 2] += 2 * UNITS;
        put("b", [firstPart, relit, tail]);
        const offset = (vertexStart + 27) * POSITION_STRIDE;
        expect(positions.updateRanges).toEqual([
          { start: offset, count: start + count - offset },
        ]);

        // A relight and the moves above left all normal words untouched.
        // Now edit just one signed xyz triple in a nonzero material.
        const normal = must(packed["attributes"].get("normal"));
        expect(normal.updateRanges).toEqual([]);
        const slice = new Int8Array(must(relit.normals).length + 1).subarray(1);
        slice.set(must(relit.normals));
        slice.set([-128, 0, -1], 3 * 3);
        relit.normals = slice;
        put("b", [firstPart, relit, tail]);
        put("b", [firstPart, relit, tail]);
        const word = (vertexStart + 7 * 4 + 3) * BYTE_VECTOR_STRIDE;
        expect(normal.updateRanges).toEqual([
          { start: word, count: BYTE_VECTOR_STRIDE },
        ]);
        expect(Array.from(normal.array.slice(word, word + 4))).toEqual([
          -128, 0, -1, 0,
        ]);

        // A shorter replacement leaves old bytes beyond its live range.
        // They still match when the tail returns, but need a fresh upload.
        normal.clearUpdateRanges();
        const shorter = part(5, 10, 10);
        put("b", [firstPart, relit, shorter]);
        expect(normal.updateRanges).toEqual([]);
        put("b", [firstPart, relit, tail]);
        expect(normal.updateRanges).toEqual([
          {
            start: (vertexStart + (7 + 3 + 10) * 4) * BYTE_VECTOR_STRIDE,
            count: 4 * BYTE_VECTOR_STRIDE,
          },
        ]);
      }
      // One missing or non-byte source stages the whole channel. Reuse
      // the same scratch descriptor on the way back to worker arrays.
      for (const normals of [
        new Int8Array(0),
        new Int8Array(must(parts[1].normals).length - 3),
        new Float32Array(must(parts[1].normals)),
      ]) {
        put("b", [parts[0], { ...parts[1], normals }, parts[2]], false);
        put("b", parts);
      }
      for (const bucket of [plain, packed]) {
        bucket.setSectionReveal("b", 0.25);
        bucket.setSectionVisible("b", false);
        bucket.clearSection("a");
      }
      active.delete("a");
      put("c", [{ ...parts[1], lightTwist: undefined }]);
      put("b", [parts[0]]);
      const large = part(5, 96, 7);
      // Enough data for the aligned word path. Use different signs in
      // every component, then edit each possible lane in isolation.
      const xyz = must(large.normals);
      for (let i = 0; i < xyz.length; i++) xyz[i] = ((103 * i) & 255) - 128;
      put("c", [large]);
      expect(packed.stats.vertexCapacity).toBeGreaterThan(32);
      if (compact) {
        const normal = must(packed["attributes"].get("normal"));
        const { vertexStart } = must(packed["slots"].get("c"));
        for (let v = 16; v < 20; v++) {
          normal.clearUpdateRanges();
          xyz[3 * v + (v % 3)] ^= 1;
          put("c", [large]);
          expect(normal.updateRanges).toEqual([
            { start: (vertexStart + v) * 4, count: 4 },
          ]);
        }
      }
      plain.dispose();
      packed.dispose();
    }
  });

  it("borrows complete worker channels only during a GPU slot write", () => {
    const scratch = new ScratchMergeStorage();
    const direct = scratch.forGpuSlot;
    const staged: string[] = [];
    const merge = (input: GeometryProtocol[]) => {
      staged.length = 0;
      return must(
        mergeSectionGeometries(
          input,
          extras,
          (name, kind, length) => {
            staged.push(name);
            return scratch.take(name, kind, length);
          },
          direct,
        ),
      );
    };
    const channels = ["uv", "light", "lightTwist"];
    const draw = merge(parts);
    const layout = draw.getAttribute("uv");
    for (const name of channels) {
      expect(staged).not.toContain(name);
      expect(draw.getAttribute(name).count).toBe(0);
    }
    expect(direct.takeIndex()).toMatchObject({ directChannels: true });
    expect(merge([parts[0]]).getAttribute("uv")).toBe(layout);
    direct.takeIndex();

    const source = parts[1];
    const incomplete = { ...source, lightTwist: undefined };
    merge([parts[0], incomplete]);
    for (const name of channels) expect(staged).toContain(name);
    expect(direct.takeIndex()).toMatchObject({ directChannels: false });

    const floating = {
      ...source,
      uvs: new Float32Array(source.uvs),
      positions: new Float32Array(source.positions),
      lights: new Uint32Array(source.lights),
    };
    const float = merge([floating]);
    expect(float.getAttribute("light").array).toBeInstanceOf(Uint32Array);
    expect(float.getAttribute("uv").normalized).toBe(false);
    expect(float.getAttribute("uv").array).toBeInstanceOf(Float32Array);
    direct.takeIndex();
    const quantized = merge(parts);
    expect(quantized.getAttribute("light").array).toBeInstanceOf(Int32Array);
    expect(quantized.getAttribute("uv").normalized).toBe(true);
    expect(quantized.getAttribute("uv").array).toBeInstanceOf(Uint16Array);
    direct.takeIndex();
  });

  it("patches one rebased span across changed parts while dropping the tail", () => {
    const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
      compact: true,
      reuseVertices: true,
      packSectionIds: true,
      vertexCapacity: 128,
      sectionCapacity: 16,
      positionUnits: UNITS,
    });
    const scratch = new ScratchMergeStorage();
    const put = (key: string, input: GeometryProtocol[]) => {
      const mesh = must(
        mergeSectionGeometries(
          input,
          { ...extras, swayProfileOf: undefined },
          scratch.take,
          scratch.forGpuSlot,
          true,
        ),
      );
      bucket.setSectionGeometry(key, mesh, 0, 0, 0);
    };
    put("a", [part(1, 2, 0)]);
    const input = [1, 2, 3, 4, 5].map((id) => part(id, 1, id));
    put("b", input);
    const { vertexStart, indexStart } = must(bucket["slots"].get("b"));
    const indices = bucket["sourceIndex"];
    indices.clearUpdateRanges();
    for (const attr of bucket["attributes"].values()) attr.clearUpdateRanges();

    input.pop();
    for (const p of [input[1], input[2]]) {
      p.indices.set([0, 1, 2, 2, 1, 3]);
      p.lightTwist = computeQuadLightTwist(p.lights, p.indices);
    }
    put("b", input);
    expect(indices.updateRanges).toEqual([
      { start: indexStart + 8, count: 10 },
    ]);
    for (const name of ["position", "normal", "uv", "light"])
      expect(must(bucket["attributes"].get(name)).updateRanges).toEqual([]);
    for (let i = 0; i < input.length; i++) {
      for (let k = 0; k < 6; k++) {
        expect(indices.array[indexStart + i * 6 + k]).toBe(
          vertexStart + i * 4 + input[i].indices[k],
        );
      }
    }
    bucket.dispose();
  });

  it("writes wide and float section indices at a nonzero GPU base", () => {
    for (const floating of [false, true]) {
      const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
        compact: true,
        tightBounds: true,
        vertexCapacity: 102400,
        sectionCapacity: 16,
        positionUnits: UNITS,
      });
      const scratch = new ScratchMergeStorage();
      const fragment = (n: number) => {
        const data = part(9, n, 7);
        if (floating) {
          data.positions = new Float32Array(data.positions);
          data.uvs = new Float32Array(data.uvs);
          data.normals = new Float32Array(must(data.normals));
        }
        return data;
      };
      const put = (key: string, input: GeometryProtocol[]) => {
        const mesh = must(
          mergeSectionGeometries(
            input,
            extras,
            scratch.take,
            scratch.forGpuSlot,
          ),
        );
        bucket.setSectionGeometry(key, mesh, 0, 0, 0);
        const slot = must(bucket["slots"].get(key));
        const source = must(
          mergeSectionGeometries(input, extras, ownMergeStorage),
        );
        const index = must(source.getIndex());
        expect(slot.indexCount).toBe(index.count);
        for (const channel of ["uv", "light", "lightTwist"]) {
          const expected = source.getAttribute(channel);
          const attr = must(bucket["attributes"].get(channel));
          const offset = slot.vertexStart * attr.itemSize;
          expect(attr.normalized).toBe(expected.normalized);
          expect(attr.array.constructor).toBe(expected.array.constructor);
          expect(
            expected.array.every((v, i) => attr.array[offset + i] === v),
          ).toBe(true);
        }
        const actual = bucket["sourceIndex"].array;
        expect(
          index.array.every(
            (v, i) => actual[slot.indexStart + i] === v + slot.vertexStart,
          ),
        ).toBe(true);
        return slot.vertexStart;
      };
      put("first", [fragment(7)]);
      expect(
        put("second", [fragment(1), fragment(16384), fragment(3)]),
      ).toBeGreaterThan(0);
      expect(put("second", [fragment(2), fragment(1)])).toBeGreaterThan(0);
      bucket.dispose();
    }
  });

  it("keeps one scratch array per kind, so alternating kinds cannot grow it", () => {
    const scratch = new ScratchMergeStorage();
    let floats: Float32Array | null = null;
    let shorts: Uint16Array | null = null;
    for (let i = 0; i < 200; i++) {
      floats = scratch.take("position", Float32Array, 1024) as Float32Array;
      shorts = scratch.take("position", Uint16Array, 1024) as Uint16Array;
    }
    // Each the size it was asked for: before, every switch grew the next
    // one half again (1.5^400 of the first).
    expect(floats!.buffer.byteLength).toBe(1024 * 4);
    expect(shorts!.buffer.byteLength).toBe(1024 * 2);
  });

  it("refuses parts whose arrays disagree in type", () => {
    const float = {
      ...parts[0],
      positions: new Float32Array(parts[0].positions),
    };
    expect(
      mergeSectionGeometries([parts[0], float], extras, ownMergeStorage),
    ).toBeNull();
  });
});
