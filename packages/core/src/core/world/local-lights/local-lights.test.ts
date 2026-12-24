import { Vector3 } from "three/webgpu";
import { describe, expect, it, vi } from "vitest";

import { NY_ROTATION } from "../block";
import {
  BLOCK_LIGHT_TRANSFER,
  blockLightAdapt,
  blockLightCurve,
  blockLightCurveRGB,
  localLightFalloff,
  maskedWindowDistance,
} from "../block-light-transfer";

import { LightClusterGrid } from "./clustering";
import {
  LIGHT_FLAG_MASKED,
  LIGHT_FLAG_SHADOW_REQUEST,
  LIGHT_FLAG_STATIC,
  LightSourceRegistry,
} from "./registry";
import { BlockProfileTable, EmitterBlock, SectionTracker } from "./scan";
import {
  BLOCK_LIGHT_OWNERSHIP_GAIN,
  BLOCK_LIGHT_OWNERSHIP_TAIL,
  blockLightFloodRemainder,
  blockLightOwnershipGain,
  LAMBERT_REACH,
  LAMBERT_WRAP,
  lambertReachGain,
  lambertWrapAt,
} from "./shader";
import {
  BlockLightProfile,
  defaultLocalLightsOptions,
  INVALID_LIGHT_HANDLE,
  LIGHT_QUALITY_TIERS,
  LocalLightDescriptor,
  LocalLightStats,
} from "./types";

import { LocalLights } from "./index";

const CHUNK_SIZE = 16;
const MAX_HEIGHT = 64;
const SUB_CHUNKS = 2;
const MAX_LIGHT_LEVEL = 15;

const pointLight = (
  overrides: Partial<LocalLightDescriptor> = {},
): LocalLightDescriptor => ({
  shape: "point",
  color: [1, 0.8, 0.5],
  intensity: 1,
  range: 10,
  isStatic: false,
  shadowPolicy: "none",
  ...overrides,
});

const makeStats = (): LocalLightStats => ({
  registered: 0,
  candidates: 0,
  clustered: 0,
  cellsOverflowed: 0,
  selectMs: 0,
  packMs: 0,
  scanMs: 0,
  selectMsPeak: 0,
  packMsPeak: 0,
  scanMsPeak: 0,
  sectionsPendingScan: 0,
  selectionChurn: 0,
  fadingSlots: 0,
  fadingLights: 0,
  highResolution: 0,
  gridTextureUploads: 0,
  dataTextureUploads: 0,
  shadowed: 0,
  shadowFacesRendered: 0,
  shadowFacesStatic: 0,
  shadowFacesDynamic: 0,
  shadowScheduleMs: 0,
  shadowScheduleMsPeak: 0,
  shadowInvalidations: 0,
  atlasEvictions: 0,
  atlasOccupancy: 0,
  shadowCacheHitRate: 1,
  ledgerUnitsCsm: 0,
  ledgerUnitsLocal: 0,
  atlasBytes: 0,
});

const makeGrid = (
  registry: LightSourceRegistry,
  overrides: Partial<{
    maxClusteredLights: number;
    maxLightsPerCell: number;
    analyticRadius: number;
    highResolutionLightsPerCell: number;
  }> = {},
) =>
  new LightClusterGrid(registry, {
    gridCellSize: 8,
    gridDims: [24, 12, 24],
    maxClusteredLights: overrides.maxClusteredLights ?? 192,
    maxLightsPerCell: overrides.maxLightsPerCell ?? 8,
    analyticRadius: overrides.analyticRadius ?? 64,
    selectionHysteresis: 1.2,
    maskKnee: 2 / 15,
    fluidSpecularStrength: 1,
    slotFadeMs: 320,
    ...(overrides.highResolutionLightsPerCell !== undefined && {
      highResolutionLightsPerCell: overrides.highResolutionLightsPerCell,
    }),
  });

type GridInternals = {
  gridData: Uint16Array;
  storageIndex(cellX: number, cellY: number, cellZ: number): number;
  gridBaseOf(cell: number): number;
};

/** The lights a world cell's slot list holds, with their weight bytes. */
const cellSlots = (
  grid: LightClusterGrid,
  cellX: number,
  cellY: number,
  cellZ: number,
) => {
  const internals = grid as unknown as GridInternals;
  const base = internals.gridBaseOf(
    internals.storageIndex(cellX, cellY, cellZ),
  );
  const slots: { index: number; weight: number }[] = [];
  for (let s = 0; s < 8; s++) {
    const value = internals.gridData[base + s];
    const row = value & 0xff;
    if (row === 0) break;
    slots.push({ index: grid.packedIndices[row - 1], weight: value >> 8 });
  }
  return slots;
};

/** The registry indices a world cell's slot list holds. */
const cellSlotIndices = (
  grid: LightClusterGrid,
  cellX: number,
  cellY: number,
  cellZ: number,
) => cellSlots(grid, cellX, cellY, cellZ).map((slot) => slot.index);

describe("compact light storage", () => {
  it("wraps negative and positive offer bounds on all three odd axes", () => {
    const registry = new LightSourceRegistry(64);
    const lamp = registry.add(pointLight({ range: 2 }), 0, 0, 0);
    const make = (compactGrid: boolean) =>
      new LightClusterGrid(registry, {
        ...defaultLocalLightsOptions,
        compactGrid,
        gridDims: [7, 5, 9],
        gridCellSize: 8,
        slotFadeMs: 0,
      });
    const wide = make(false);
    const compact = make(true);
    // Move the lamp through all eight corners, far beyond one wrap.
    for (let step = 0; step < 16; step++) {
      const base = (step - 8) * 53;
      const x = base + (step & 1 ? -3 : 3);
      const y = base + (step & 2 ? -2 : 2);
      const z = base + (step & 4 ? -4 : 4);
      registry.setPosition(lamp, x * 8 + 4, y * 8 + 4, z * 8 + 4);
      const center = base * 8 + 4;
      for (const grid of [wide, compact]) {
        grid.update(center, center, center, makeStats(), step * 16);
        expect(cellSlotIndices(grid, x, y, z)).toHaveLength(1);
      }
      expect(
        compact["gridData"].every((v, j) => v === wide["gridData"][j]),
      ).toBe(true);
    }
    compact.dispose();
    wide.dispose();
  });

  it("indexes only the current cell when packed rows move or disappear", () => {
    for (const maxLightsPerCell of [3, 8]) {
      const registry = new LightSourceRegistry(64);
      const lamps = Array.from({ length: 24 }, (_, i) =>
        registry.add(
          pointLight({ range: 12, intensity: 1 + (i % 4) }),
          (i % 8) * 3 - 10,
          1,
          Math.floor(i / 8) * 6 - 6,
        ),
      );
      const make = (compactGrid: boolean) =>
        new LightClusterGrid(registry, {
          ...defaultLocalLightsOptions,
          compactGrid,
          gridDims: [6, 4, 6],
          maxLightsPerCell,
          slotFadeMs: 80,
        });
      const wide = make(false);
      const compact = make(true);
      let spill = false;
      for (const now of [0, 120, 136, 160, 224, 320, 336]) {
        if (now === 136) {
          for (let i = 0; i < 12; i++)
            registry.setPosition(lamps[i], 10 - i, 1, 5);
        }
        if (now === 224) {
          for (const lamp of lamps.slice(4, 20)) registry.remove(lamp);
        }
        for (const grid of [wide, compact])
          grid.update(now < 160 ? -1 : 12, 0, 0, makeStats(), now);
        // A slot left over from the previous cell must never dim a lamp
        // that is entirely in this cell's overflow.
        for (const key of ["gridData", "overflowData"] as const)
          expect(wide[key].every((v, i) => compact[key][i] === v)).toBe(true);
        spill ||= compact["overflowData"].some((word) => word > 255);
      }
      expect(spill).toBe(true);
      wide.dispose();
      compact.dispose();
    }
  });

  it("shares one entry fade across cells through row swaps, wrap and slot reuse", () => {
    const registry = new LightSourceRegistry(16);
    const lamp = (x: number, intensity: number) =>
      registry.add(pointLight({ range: 16, intensity }), x, 0, 0);
    const moving = lamp(2, 4);
    const make = (compactGrid: boolean) =>
      new LightClusterGrid(registry, {
        ...defaultLocalLightsOptions,
        compactGrid,
        gridDims: [5, 4, 5],
        maxLightsPerCell: 1,
        slotFadeMs: 320,
      });
    const full = make(false);
    const compact = make(true);
    const reads = vi.spyOn(
      compact as unknown as { presenceByte(index: number): number },
      "presenceByte",
    );
    let spill = false;
    const update = (t: number, x: number) => {
      reads.mockClear();
      for (const grid of [full, compact]) grid.update(x, 0, 0, makeStats(), t);
      expect(reads.mock.calls.length).toBeLessThanOrEqual(
        compact.selectedCount,
      );
      for (const key of ["gridData", "overflowData", "lightData"] as const)
        expect(full[key].every((v, i) => compact[key][i] === v)).toBe(true);
      spill ||= compact["overflowData"].some((v) => v > 255 && v < 0xff00);
    };
    update(0, -2);
    const first = lamp(-3, 2);
    lamp(4, 3);
    update(16, -2);
    update(80, -2);
    registry.setPosition(moving, 14, 1, 1);
    update(96, 9);
    registry.remove(first);
    lamp(-3, 2);
    update(112, 9);
    update(160, -9);
    update(208, -9);
    for (const grid of [full, compact]) grid.resetHysteresis();
    update(240, -9);
    update(560, -9);
    expect(spill).toBe(true);
    reads.mockRestore();
    full.dispose();
    compact.dispose();
  });

  it("gives new overflow sources full brightness when fades are disabled", () => {
    for (const compactGrid of [false, true]) {
      const registry = new LightSourceRegistry(8);
      const grid = new LightClusterGrid(registry, {
        ...defaultLocalLightsOptions,
        compactGrid,
        gridDims: [4, 4, 4],
        maxLightsPerCell: 1,
        slotFadeMs: 0,
      });
      const lamp = () => registry.add(pointLight({ range: 2 }), 4, 4, 4);
      lamp();
      grid.update(4, 4, 4, makeStats(), 0);
      lamp();
      grid.update(4, 4, 4, makeStats(), 16);
      expect(grid["overflowData"].filter(Boolean).map((v) => v >> 8)[0]).toBe(
        255,
      );
      grid.dispose();
    }
  });

  it("clears old spill without searching settled cells below capacity", () => {
    const registry = new LightSourceRegistry(12);
    const lights = Array.from({ length: 5 }, (_, i) =>
      registry.add(
        pointLight({ isStatic: true, range: 2, intensity: 8 - i }),
        4,
        4,
        4,
      ),
    );
    const grid = new LightClusterGrid(registry, {
      ...defaultLocalLightsOptions,
      compactGrid: true,
      gridDims: [8, 6, 8],
      maxLightsPerCell: 3,
    });
    const writes = vi.spyOn(
      grid as unknown as { writeCellOverflow(cell: number): void },
      "writeCellOverflow",
    );
    grid.update(4, 4, 4, makeStats(), 0);
    expect(writes.mock.calls.length).toBe(1);
    expect(grid["overflowData"].filter(Boolean)).toHaveLength(2);
    const version = grid["overflowTexture"].version;
    for (const h of lights.slice(2)) registry.remove(h);
    grid.update(4, 4, 4, makeStats(), 400);
    expect(writes.mock.calls.length).toBe(1);
    expect(grid["overflowTexture"].version).toBe(version + 1);
    expect(grid["overflowData"].some(Boolean)).toBe(false);
    expect(cellSlots(grid, 0, 0, 0)).toHaveLength(2);
    writes.mockRestore();
    grid.dispose();
  });

  it("refreshes only entering offers and independent slot fades between packs", () => {
    const registry = new LightSourceRegistry(48);
    const lamp = (x: number, z: number, intensity = 1) =>
      registry.add(
        pointLight({ isStatic: true, range: 2, intensity }),
        x,
        4,
        z,
      );
    // One steady lamp per cell. A stronger one holds the sole slot at -4.
    for (let z = -20; z <= 20; z += 8)
      for (let x = -20; x <= 20; x += 8) lamp(x, z);
    const stronger = lamp(-4, 4, 5);
    const make = (compactGrid: boolean) =>
      new LightClusterGrid(registry, {
        ...defaultLocalLightsOptions,
        compactGrid,
        gridDims: [8, 6, 8],
        maxLightsPerCell: 1,
        slotFadeMs: 320,
      });
    const reference = make(false);
    const compact = make(true);
    const writes = vi.spyOn(
      compact as unknown as { writeCellOverflow(cell: number): void },
      "writeCellOverflow",
    );
    const tick = (now: number) => {
      writes.mockClear();
      for (const grid of [reference, compact])
        grid.update(0, 4, 0, makeStats(), now);
      for (const table of ["gridData", "overflowData"] as const) {
        const original = reference[table];
        expect(compact[table].every((v, j) => v === original[j])).toBe(true);
      }
      return writes.mock.calls.length;
    };
    tick(0);
    tick(400);
    // The new lamp at +4 fades in entirely in overflow. At -4 an already
    // selected lamp wins a slot and its overflow share fades out instead.
    lamp(4, 4, 0.25);
    registry.remove(stronger);
    expect(tick(416)).toBe(36);
    expect(tick(432)).toBe(2);
    expect(tick(576)).toBe(2);
    expect(tick(728)).toBe(2);
    expect(tick(736)).toBe(1);
    expect(tick(752)).toBe(0);
    writes.mockRestore();
    reference.dispose();
    compact.dispose();
  });

  it("ranks each fading cell's overflow only once per update", () => {
    const registry = new LightSourceRegistry(160);
    const handles = Array.from({ length: 120 }, (_, i) =>
      registry.add(
        pointLight({ range: 10 + (i % 3), isStatic: i >= 6 }),
        (i % 20) * 3 - 29,
        i % 5,
        Math.floor(i / 20),
      ),
    );
    const make = (compactGrid: boolean) =>
      new LightClusterGrid(registry, {
        ...defaultLocalLightsOptions,
        compactGrid,
        gridDims: [8, 6, 8],
        maxLightsPerCell: 2,
        maxClusteredLights: 32,
        fadingRowReserve: 0,
        slotFadeMs: 240,
      });
    const reference = make(false);
    const compact = make(true);
    const count = (grid: LightClusterGrid) =>
      vi.spyOn(
        grid as unknown as { writeCellOverflow(cell: number): void },
        "writeCellOverflow",
      );
    const before = count(reference);
    const after = count(compact);
    let duplicated = 0;
    for (let i = 0; i < 72; i++) {
      before.mockClear();
      after.mockClear();
      if (i === 26) for (const h of handles.slice(6, 32)) registry.remove(h);
      if (i % 7 === 0) registry.setPosition(handles[0], i - 30, 2, 0);
      // Include packs, frames with only fades and an abrupt window shift.
      const x = i < 50 ? Math.floor(i / 4) * 4 - 24 : -25;
      for (const grid of [reference, compact])
        grid.update(x, 2, 0, makeStats(), i * 17);
      const writes = after.mock.calls.map(([cell]) => cell);
      expect(new Set(writes).size).toBe(writes.length);
      duplicated += before.mock.calls.length - writes.length;
      for (const table of ["gridData", "overflowData"] as const) {
        const original = reference[table];
        expect(compact[table].every((v, j) => v === original[j])).toBe(true);
      }
    }
    expect(duplicated).toBeGreaterThan(0);
    before.mockRestore();
    after.mockRestore();
    reference.dispose();
    compact.dispose();
  });

  const patchRows = (
    compactGrid: true | "horizontal",
    compactGridGapRows?: number,
  ) => {
    const registry = new LightSourceRegistry(48);
    const handles = Array.from({ length: 32 }, (_, i) =>
      registry.add(pointLight({ range: 7 }), i - 16, 9, i % 3),
    );
    const grid = new LightClusterGrid(registry, {
      ...defaultLocalLightsOptions,
      compactGridGapRows,
      compactGrid,
      gridDims: [16, 12, 16],
      maxLightsPerCell: 1,
    });
    const tables = [grid["gridTexture"], grid["overflowTexture"]];
    const slots = [grid["gridData"], grid["overflowData"]];
    const images = slots.map((data) => new Uint16Array(data.length));
    const batches = new Map<number, [object, object, object]>();
    let calls = 0,
      bytes = 0,
      fullRows = 0,
      nonzeroLeft = 0,
      lookups = 0,
      reused = 0,
      resident = false;
    const renderer = {
      backend: {
        isWebGPUBackend: true,
        get: (texture: (typeof tables)[number]) => {
          if (!tables.includes(texture)) return {};
          lookups++;
          return {
            texture: {
              format: resident ? "r16uint" : "rgba8unorm",
              index: tables.indexOf(texture),
            },
          };
        },
        device: {
          queue: {
            writeTexture: (
              dst: {
                texture: { index: number };
                origin: { x: number; y: number };
              },
              data: Uint32Array,
              layout: {
                offset: number;
                bytesPerRow: number;
                rowsPerImage: number;
              },
              size: { width: number; height: number },
            ) => {
              const { index } = dst.texture;
              expect(resident).toBe(true);
              const first = batches.get(index);
              if (first) {
                expect(dst).toBe(first[0]);
                expect(layout).toBe(first[1]);
                expect(size).toBe(first[2]);
                reused++;
              } else {
                batches.set(index, [dst, layout, size]);
              }
              const { x, y } = dst.origin;
              const width = tables[index].image.width;
              expect(x + size.width).toBeLessThanOrEqual(width);
              expect(x % 2).toBe(0);
              expect(size.width % 2).toBe(0);
              expect(size.width).toBeGreaterThan(0);
              expect(layout.rowsPerImage).toBe(size.height);
              expect(layout.bytesPerRow).toBe(width * 2);
              expect(layout.offset).toBe(y * layout.bytesPerRow + x * 2);
              expect(size.height).toBeLessThanOrEqual(
                tables[index].image.height / 2,
              );
              for (let row = 0; row < size.height; row++) {
                const source = layout.offset + row * layout.bytesPerRow;
                images[index].set(
                  new Uint16Array(
                    data.buffer,
                    data.byteOffset + source,
                    size.width,
                  ),
                  (y + row) * width + x,
                );
              }
              if (x) nonzeroLeft++;
              bytes += size.width * size.height * 2;
              fullRows += width * size.height * 2;
              calls++;
            },
          },
        },
      },
    } as unknown as import("three/webgpu").Renderer;
    const stats = makeStats();
    for (let t = 0; t <= 80; t++) {
      resident = t > 0;
      if (t === 32)
        for (const handle of handles.slice(0, 15)) registry.remove(handle);
      if (t < 55) {
        registry.setPosition(handles[22], t - 19, 9, -4);
        // A second light in another band leaves clean rows between updates.
        registry.setPosition(handles[24], t - 19, 9, 46);
      }
      const before = calls;
      const versions = tables.map((texture) => texture.version);
      batches.clear();
      lookups = 0;
      grid.update(t, 9, -t / 2, stats, t * 20, renderer);
      if (resident) {
        expect(lookups).toBe(batches.size);
      } else {
        // Wrong GPU format. Queue a complete refresh before any partial write.
        expect(lookups).toBeGreaterThan(0);
        expect(calls).toBe(before);
        expect(tables[0].version).toBeGreaterThan(versions[0]);
      }
      expect(calls - before).toBeLessThanOrEqual(32);
      for (let k = 0; k < 2; k++) {
        if (tables[k].version !== versions[k]) images[k].set(slots[k]);
        expect(images[k].every((v, i) => v === slots[k][i])).toBe(true);
      }
    }
    if (!compactGridGapRows) expect(reused).toBeGreaterThan(0);
    expect(bytes).toBeLessThan(fullRows);
    expect(nonzeroLeft).toBeGreaterThan(0);
    expect(bytes).toBeLessThan((80 * 144 * 1024) / 2);
    grid.dispose();
    return { calls, bytes, fullRows };
  };

  it("patches resident rows in place across scrolling, fading and removals", () => {
    const regular = patchRows(true);
    const horizontal = patchRows("horizontal");
    expect(horizontal.fullRows).toBe(regular.fullRows);
    expect(horizontal.calls).toBeLessThan(regular.calls);
  });

  it("can trade small clean gaps for fewer queue calls without losing fades", () => {
    const separate = patchRows("horizontal");
    const grouped = patchRows("horizontal", 4);
    expect(grouped.calls).toBeLessThan(separate.calls);
    expect(grouped.bytes).toBeGreaterThan(separate.bytes);
    expect(patchRows("horizontal", 4.5)).toEqual(grouped);
    for (const invalid of [-1, NaN, Infinity]) {
      expect(patchRows("horizontal", invalid)).toEqual(separate);
    }
  });

  it("keeps every scheduled and overflow slot in the cell sampled by the shader", () => {
    const registry = new LightSourceRegistry(64);
    const lamps = Array.from({ length: 36 }, (_, i) =>
      registry.add(pointLight({ range: 9 }), i - 17, (i % 3) - 1, (i % 7) - 5),
    );
    const sample = () => ({
      color: [0, 0, 0] as [number, number, number],
      count: 0,
      claim: 0,
      windowFade: 1,
    });
    for (const [w, h, d, band] of [
      [16, 12, 16, 2],
      [24, 12, 7, 4],
      [32, 4, 9, 1],
      [7, 5, 9, 0],
    ]) {
      const make = (compactGrid: true | "horizontal") =>
        new LightClusterGrid(registry, {
          ...defaultLocalLightsOptions,
          compactGrid,
          gridDims: [w, h, d],
          maxLightsPerCell: 1,
          slotFadeMs: 240,
        });
      const base = make(true);
      const alt = make("horizontal");
      expect(alt.bandHeight).toBe(band);
      let overflow = false;
      const slots = new Uint32Array(w * h * d);
      for (let z = 0; z < d; z++)
        for (let y = 0; y < h; y++)
          for (let x = 0; x < w; x++) {
            const cell = (z * h + y) * w + x;
            const slice = band
              ? (Math.floor(y / band) * d + z) * band + (y % band)
              : z * h + y;
            slots[cell] = slice * w + x;
          }
      for (let t = 0; t < 18; t++) {
        const a = t < 9 ? t * 4 - 20 : 56 - t * 5;
        registry.setPosition(lamps[0], a, t - 9, 4);
        for (const g of [base, alt])
          g.update(a, 0, -a / 2, makeStats(), t * 57);
        for (const table of ["gridData", "overflowData"] as const) {
          const original = base[table],
            mapped = alt[table];
          const n = original.length / Math.ceil(slots.length / 32) / 32;
          expect(
            original.every((value, i) =>
              i >= slots.length * n
                ? value === 0 && mapped[i] === 0
                : value === mapped[slots[Math.floor(i / n)] * n + (i % n)],
            ),
          ).toBe(true);
        }
        overflow ||= alt["overflowData"].some((value) => value > 255);
        const left = sample(),
          right = sample();
        base.sampleIrradiance([a, 2, 1], left);
        alt.sampleIrradiance([a, 2, 1], right);
        expect(right).toEqual(left);
      }
      expect(overflow).toBe(true);
      base.dispose();
      alt.dispose();
    }
  });

  it("publishes only the live WebGPU records and neutralizes a retired flame", () => {
    const registry = new LightSourceRegistry(8);
    const handles = [1, 2, 3].map((i) =>
      registry.add(
        pointLight({ flicker: { speed: 3, amplitude: 0.8 } }),
        i,
        1,
        0,
      ),
    );
    const make = (compactGrid: boolean) =>
      new LightClusterGrid(registry, {
        ...defaultLocalLightsOptions,
        compactGrid,
        slotFadeMs: 0,
      });
    const grid = make(true);
    const legacy = make(false);
    const textures = [grid["dataTexture"], grid["flickerTexture"]];
    const input = [grid["lightData"], grid["flickerData"]];
    const gpu = input.map((v) => v.slice());
    const sizes: number[][] = [];
    let format = "rgba32float";
    const renderer = {
      backend: {
        isWebGPUBackend: true,
        get(texture: (typeof textures)[number]) {
          return !textures.includes(texture)
            ? {}
            : { texture: { index: textures.indexOf(texture), format } };
        },
        device: {
          queue: {
            writeTexture(
              destination: {
                texture: { index: number };
                origin: { x: number; y: number };
              },
              data: Float32Array,
              layout: { offset: number; bytesPerRow: number },
              size: { width: number; height: number },
            ) {
              const i = destination.texture.index;
              expect(data).toBe(input[i]);
              expect(destination.origin).toEqual({ x: 0, y: 0 });
              expect(layout.offset).toBe(0);
              expect(layout.bytesPerRow).toBe(16 * size.width);
              expect(size.width).toBe(i === 0 ? 6 : 1);
              const n = size.width * 4 * size.height;
              gpu[i].set(data.subarray(0, n));
              sizes.push([i, size.height]);
            },
          },
        },
      },
    } as unknown as import("three/webgpu").Renderer;
    const versions = () => textures.map((t) => t.version);
    const initial = versions();
    const move = (time: number) => {
      for (const g of [grid, legacy]) {
        g.update(0, 0, 0, makeStats(), time, renderer);
        g.updateFlicker(time, renderer);
      }
      expect(grid["packedCount"]).toBe(legacy["packedCount"]);
      for (let i = 0; i < 2; i++) {
        const n = grid["packedCount"] * (i === 0 ? 24 : 4);
        expect(input[i].subarray(0, n)).toEqual(
          (i === 0 ? legacy["lightData"] : legacy["flickerData"]).subarray(
            0,
            n,
          ),
        );
        if (format === "rgba32float")
          expect(gpu[i].subarray(0, n)).toEqual(input[i].subarray(0, n));
      }
    };
    move(10);
    expect(sizes).toEqual([
      [0, 3],
      [1, 3],
    ]);
    move(30);
    expect(sizes.slice(2)).toEqual([[1, 3]]);
    sizes.length = 0;
    for (const handle of handles) registry.remove(handle);
    registry.add(pointLight(), 1, 1, 0);
    move(50);
    expect(sizes).toEqual([
      [0, 1],
      [1, 3],
    ]);
    expect([...gpu[1].slice(0, 12)]).toEqual([
      1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0,
    ]);
    move(70);
    expect(sizes).toHaveLength(2);
    expect(versions()).toEqual(initial);
    format = "rgba16float";
    registry.add(
      pointLight({ flicker: { speed: 2, amplitude: 0.4 } }),
      2,
      1,
      0,
    );
    move(90);
    expect(sizes).toHaveLength(2);
    expect(versions()).toEqual(initial.map((v) => v + 1));
    grid.dispose();
    legacy.dispose();
  });

  it("updates moving light records without resending identical slots", () => {
    const registry = new LightSourceRegistry(8);
    // The only occupied cell is 31, the high bit of a touched word.
    const lamp = registry.add(
      pointLight({ intensity: 9, range: 1 }),
      -4,
      12,
      4,
    );
    const spill = registry.add(pointLight({ range: 1 }), -4, 12, 4);
    const grid = new LightClusterGrid(registry, {
      ...defaultLocalLightsOptions,
      gridDims: [16, 12, 16],
      maxLightsPerCell: 1,
      compactGrid: true,
    });
    const stats = makeStats();
    const versions = () => [
      grid["gridTexture"].version,
      grid["overflowTexture"].version,
    ];
    const [empty, dry] = versions();
    grid.update(-4, 12, 4, stats, 0);
    expect(versions()).toEqual([empty + 1, dry + 1]);
    expect(stats.gridTextureUploads).toBe(1);
    registry.setPosition(lamp, -4.25, 12, 4);
    grid.update(-4, 12, 4, stats, 16);
    registry.setColor(lamp, [1, 1, 1]);
    grid.update(-4, 12, 4, stats, 32);
    expect(stats.dataTextureUploads).toBe(3);
    expect(stats.gridTextureUploads).toBe(1);
    expect(versions()).toEqual([empty + 1, dry + 1]);
    registry.remove(spill);
    grid.update(-4, 12, 4, stats, 48);
    expect(versions()).toEqual([empty + 1, dry + 2]);
    registry.remove(lamp);
    grid.update(-4, 12, 4, stats, 64);
    expect(versions()).toEqual([empty + 2, dry + 2]);
    expect(stats.gridTextureUploads).toBe(2);
    grid.dispose();
  });

  it("resends both tables after an immediate off and on", () => {
    const registry = new LightSourceRegistry(8);
    registry.add(pointLight(), 0, 0, 0);
    registry.add(pointLight(), 0, 0, 0);
    const caps = {
      maxClusteredLights: 8,
      maxLightsPerCell: 1,
      analyticRadius: 64,
      fluidSpecularStrength: 1,
      blockLightOwnership: 1,
    };
    const grid = new LightClusterGrid(registry, {
      ...defaultLocalLightsOptions,
      ...caps,
      compactGrid: true,
    });
    grid.update(0, 0, 0, makeStats(), 0);
    grid.setTierCaps({ ...caps, maxClusteredLights: 0 });
    const slots = grid["gridTexture"].version;
    const overflow = grid["overflowTexture"].version;
    grid.setTierCaps(caps);
    grid.update(0, 0, 0, makeStats(), 1);
    expect(grid["gridTexture"].version).toBe(slots + 1);
    expect(grid["overflowTexture"].version).toBe(overflow + 1);
    grid.dispose();
  });

  it("preserves every slot across overflow, removals, fades and cell shifts", () => {
    const registry = new LightSourceRegistry(320);
    const lights = Array.from({ length: 255 }, (_, i) =>
      registry.add(pointLight(), i % 16, i % 4, Math.floor(i / 16)),
    );
    const make = (compactGrid?: boolean) =>
      new LightClusterGrid(registry, {
        ...defaultLocalLightsOptions,
        gridDims: [16, 12, 16],
        maxClusteredLights: 255,
        maxLightsPerCell: 3,
        fadingRowReserve: 0,
        compactGrid,
      });
    const wide = make(),
      narrow = make(true);
    const sizes = (grid: LightClusterGrid) =>
      grid["gridData"].byteLength + grid["overflowData"].byteLength;
    expect(sizes(wide)).toBe(288 * 1024);
    expect(sizes(narrow)).toBe(144 * 1024);
    for (const texture of ["gridTexture", "overflowTexture"] as const) {
      expect(wide[texture].internalFormat).toBeNull();
      expect(narrow[texture].internalFormat).toBe("r16uint");
      expect(narrow[texture].type).toBe(wide[texture].type);
    }
    let overflow = false;
    for (const [t, x] of [
      [0, 0],
      [360, 0],
      [410, -9],
      [575, -9],
      [900, 16],
    ]) {
      if (t === 410)
        for (const handle of lights.slice(0, 80)) registry.remove(handle);
      const prior = [
        narrow["gridData"].slice(),
        narrow["overflowData"].slice(),
      ];
      const textures = [narrow["gridTexture"], narrow["overflowTexture"]];
      const versions = textures.map((texture) => texture.version);
      for (const grid of [wide, narrow]) grid.update(x, 2, 1, makeStats(), t);
      const keys = ["gridData", "overflowData"] as const;
      for (const [index, key] of keys.entries()) {
        const original = wide[key],
          compact = narrow[key];
        expect(compact.length).toBe(original.length);
        expect(original.every((slot, i) => slot === compact[i])).toBe(true);
        const changed = compact.some((slot, i) => prior[index][i] !== slot);
        expect(textures[index].version).toBe(versions[index] + Number(changed));
      }
      overflow ||= wide["overflowData"].some((slot) => slot > 255);
    }
    expect(overflow).toBe(true);
    wide.dispose();
    narrow.dispose();
  });
});

describe("stable compact light rows", () => {
  it("skips both table uploads when camera movement only swaps ranks", () => {
    const registry = new LightSourceRegistry(8);
    for (const x of [-4, 4]) {
      for (const intensity of [1, 0.1]) {
        registry.add(
          pointLight({ isStatic: true, intensity, range: 3 }),
          x,
          4,
          4,
        );
      }
    }
    const run = (stableLightRows?: boolean) => {
      const grid = new LightClusterGrid(registry, {
        ...defaultLocalLightsOptions,
        compactGrid: true,
        stableLightRows,
        gridDims: [8, 6, 8],
        maxLightsPerCell: 1,
      });
      const versions = () => [
        grid["gridTexture"].version,
        grid["overflowTexture"].version,
      ];
      grid.update(-4, 4, 4, makeStats(), 0);
      const warm = versions();
      const first = grid.selectedIndices[0];
      expect(grid["overflowData"].some((word) => word !== 0)).toBe(true);
      for (let t = 1; t <= 10; t++) {
        grid.update(t % 2 ? 4 : -4, 4, 4, makeStats(), t * 16);
        expect(grid.selectedIndices[0] === first).toBe(t % 2 === 0);
      }
      const updates = versions().map((version, i) => version - warm[i]);
      grid.dispose();
      return updates;
    };
    expect(run()).toEqual([10, 10]);
    expect(run(true)).toEqual([0, 0]);
  });

  it("preserves records, overflow ties and weights through fades and reuse", () => {
    const registry = new LightSourceRegistry(32);
    // Symmetric groups tie for more overflow places than a cell can hold.
    const lamps = Array.from({ length: 24 }, (_, i) =>
      registry.add(
        pointLight({
          isStatic: true,
          flicker: i % 3 ? undefined : { speed: 2, amplitude: 0.2 },
        }),
        i % 2 ? 1 : 7,
        4,
        4,
      ),
    );
    const make = (stableLightRows: boolean) =>
      new LightClusterGrid(registry, {
        ...defaultLocalLightsOptions,
        compactGrid: "horizontal",
        gridDims: [16, 6, 8],
        stableLightRows,
        cacheStaticLightCells: true,
        maxLightsPerCell: 2,
        slotFadeMs: 160,
      });
    const ranked = make(false);
    const stable = make(true);
    const step = (x: number, t: number) => {
      for (const grid of [ranked, stable]) {
        grid.update(x, 4, 4, makeStats(), t);
        grid.updateFlicker(t);
      }
      const n = ranked.selectedCount;
      expect(stable.selectedCount).toBe(n);
      expect(stable.packedCount).toBe(ranked.packedCount);
      expect(stable.selectedIndices.slice(0, n)).toEqual(
        ranked.selectedIndices.slice(0, n),
      );
      for (const table of ["gridData", "overflowData"] as const) {
        // Resolve every packed row to a registry index before comparing.
        expect(
          ranked[table].every((word, k) => {
            const other = stable[table][k];
            if (!word || !other) return word === other;
            return (
              word >> 8 === other >> 8 &&
              ranked.packedIndices[(word & 255) - 1] ===
                stable.packedIndices[(other & 255) - 1]
            );
          }),
        ).toBe(true);
      }
      for (let row = 0; row < ranked.packedCount; row++) {
        const mapped = stable["rowOf"][ranked.packedIndices[row]];
        expect(mapped).toBeGreaterThanOrEqual(0);
        expect(mapped < n).toBe(row < n);
        for (const table of ["lightData", "flickerData"] as const) {
          const width = table === "lightData" ? 24 : 4;
          expect(stable[table].slice(mapped * width, (mapped + 1) * width))
            .toEqual(ranked[table].slice(row * width, (row + 1) * width));
        }
      }
    };
    step(-2, 0);
    step(10, 16);
    expect(stable.packedIndices[0]).not.toBe(stable.selectedIndices[0]);
    const cap = (maxClusteredLights: number) => {
      for (const grid of [ranked, stable])
        grid.setTierCaps({
          maxClusteredLights,
          maxLightsPerCell: 2,
          analyticRadius: 64,
          fluidSpecularStrength: 1,
          blockLightOwnership: 1,
        });
    };
    cap(10);
    step(10, 32);
    expect(stable.packedCount).toBeGreaterThan(stable.selectedCount);
    step(-2, 48);
    registry.remove(lamps[1]);
    registry.add(pointLight({ intensity: 9 }), 4, 4, 4);
    step(-2, 64);
    cap(24);
    step(10, 96);
    step(10, 160);
    step(10, 480);
    cap(0);
    cap(24);
    step(-2, 500);
    ranked.dispose();
    stable.dispose();
  });
});

describe("static light cell cache", () => {
  const compare = (
    full: LightClusterGrid,
    cached: LightClusterGrid,
    t: number,
    x = 0,
    y = 0,
    z = 0,
  ) => {
    const a = makeStats();
    const b = makeStats();
    full.update(x, y, z, a, t);
    cached.update(x, y, z, b, t);
    expect(b.cellsOverflowed).toBe(a.cellsOverflowed);
    expect(b.fadingSlots).toBe(a.fadingSlots);
    expect(b.fadingLights).toBe(a.fadingLights);
    expect(b.gridTextureUploads).toBe(a.gridTextureUploads);
    expect(cached["offerCount"]).toBe(full["offerCount"]);
    for (const key of ["offerLight", "offerNext", "offerImportance"] as const)
      expect(
        full[key]
          .subarray(0, full["offerCount"])
          .every((value, i) => cached[key][i] === value),
      ).toBe(true);
    for (const key of ["gridData", "overflowData", "lightData"] as const)
      expect(full[key].every((value, i) => cached[key][i] === value)).toBe(true);
  };

  it("replays clipped cells across signed scrolls, fades, changes and slot reuse", () => {
    for (const compactGrid of [true, "horizontal"] as const) {
      const registry = new LightSourceRegistry(32);
      const lamps = Array.from({ length: 16 }, (_, i) =>
        registry.add(
          pointLight({
            isStatic: true,
            shape: i === 0 ? "spot" : i === 1 ? "capsule" : "point",
            endOffset: [8, 2, -5],
            shadowPolicy: i % 2 ? "none" : "voxelMask",
            range: 10,
          }),
          (i % 4) * 3 - 5.5,
          2,
          Math.floor(i / 4) * 4 - 7,
        ),
      );
      const moving = registry.add(pointLight({ intensity: 0.1 }), 0, 0, 0);
      const make = (cacheStaticLightCells: boolean) =>
        new LightClusterGrid(registry, {
          ...defaultLocalLightsOptions,
          gridDims: compactGrid === true ? [7, 5, 9] : [16, 6, 9],
          compactGrid,
          cacheStaticLightCells,
          maxLightsPerCell: 2,
          slotFadeMs: 160,
        });
      const full = make(false);
      const cached = make(true);
      expect(full["staticCells"]).toBeUndefined();
      const cache = cached["staticCells"]!;
      const lookup = cache.lookup.bind(cache);
      let hits = 0;
      const reads = vi.spyOn(cache, "lookup").mockImplementation((...args) => {
        const entry = lookup(...args);
        if (entry && entry.count > 0) hits++;
        return entry;
      });
      compare(full, cached, 0);
      expect(hits).toBe(0);
      registry.setPosition(moving, 8, 1, -2);
      registry.setDirection(lamps[0], 1, 0, 0);
      registry.setColor(lamps[2], [1, 0.1, 0.6]);
      registry.setIntensity(lamps[2], 20);
      compare(full, cached, 16);
      // All static points and spots hit. The capsule and mover bypass.
      expect(hits).toBe(15);
      // Same clipped bounds, different falloff.
      registry.setRange(lamps[4], 9.875);
      compare(full, cached, 32);
      expect(hits).toBe(29);
      compare(full, cached, 48, -9, -9, 9);
      compare(full, cached, 64, 23, 16, -23);
      registry.remove(lamps[2]);
      registry.add(pointLight({ isStatic: true }), 2.5, -3, -6);
      compare(full, cached, 80);
      compare(full, cached, 96);
      // Oversized footprints must never replay a truncated list.
      registry.setRange(lamps[3], 48);
      compare(full, cached, 112);
      registry.setPosition(moving, -1, 0, 1);
      compare(full, cached, 128);
      registry.setRange(lamps[3], 10);
      compare(full, cached, 144);
      compare(full, cached, 480);
      reads.mockRestore();
      full.dispose();
      cached.dispose();
    }
  });

  it("bounds storage through selection churn and skips wide grids", () => {
    const registry = new LightSourceRegistry(300);
    const lights = Array.from({ length: 300 }, (_, i) =>
      registry.add(
        pointLight({ isStatic: true, range: 3 }),
        (i % 15) - 7,
        0,
        Math.floor(i / 15) - 10,
      ),
    );
    const make = (compactGrid: boolean, cacheStaticLightCells: boolean) =>
      new LightClusterGrid(registry, {
        ...defaultLocalLightsOptions,
        gridDims: [6, 4, 6],
        compactGrid,
        cacheStaticLightCells,
        maxClusteredLights: 255,
        fadingRowReserve: 0,
      });
    const wide = make(false, true);
    expect(wide["staticCells"]).toBeUndefined();
    wide.dispose();
    const full = make(true, false);
    const cached = make(true, true);
    for (let pass = 0; pass < 6; pass++) {
      for (let i = 0; i < lights.length; i++)
        registry.setEnabled(lights[i], (i + pass * 45) % 300 < 255);
      compare(full, cached, pass * 40);
      expect(cached.selectedCount).toBe(255);
    }
    expect(cached["staticCells"]!["entries"]).toHaveLength(255);
    full.dispose();
    cached.dispose();
  });
});

describe("LightSourceRegistry", () => {
  it("issues stable generation-checked handles", () => {
    const registry = new LightSourceRegistry(8);
    const a = registry.add(pointLight(), 0, 0, 0);
    const b = registry.add(pointLight(), 1, 0, 0);
    expect(a).not.toBe(INVALID_LIGHT_HANDLE);
    expect(registry.resolve(a)).toBeGreaterThanOrEqual(0);
    expect(registry.resolve(b)).toBeGreaterThanOrEqual(0);

    expect(registry.remove(a)).toBe(true);
    expect(registry.resolve(a)).toBe(-1);
    expect(registry.remove(a)).toBe(false);
    expect(registry.setIntensity(a, 5)).toBe(false);

    // The slot is reused with a fresh generation: the old handle stays dead.
    const c = registry.add(pointLight(), 2, 0, 0);
    expect(registry.resolve(c)).toBeGreaterThanOrEqual(0);
    expect(registry.resolve(a)).toBe(-1);
  });

  it("never hands out handle zero and survives generation wrap", () => {
    const registry = new LightSourceRegistry(1);
    for (let cycle = 0; cycle < 5000; cycle++) {
      const handle = registry.add(pointLight(), 0, 0, 0);
      expect(handle).not.toBe(INVALID_LIGHT_HANDLE);
      expect(registry.remove(handle)).toBe(true);
    }
  });

  it("exhausts the pool gracefully", () => {
    const registry = new LightSourceRegistry(2);
    registry.add(pointLight(), 0, 0, 0);
    registry.add(pointLight(), 1, 0, 0);
    expect(registry.add(pointLight(), 2, 0, 0)).toBe(INVALID_LIGHT_HANDLE);
  });

  it("rejects setPosition on static lights", () => {
    const registry = new LightSourceRegistry(2);
    const fixed = registry.add(
      pointLight({ isStatic: true, shadowPolicy: "voxelMask" }),
      0,
      0,
      0,
    );
    const held = registry.add(pointLight(), 0, 0, 0);
    expect(registry.setPosition(fixed, 1, 2, 3)).toBe(false);
    expect(registry.setPosition(held, 1, 2, 3)).toBe(true);
  });

  it("counts a change only when a light is set to something new", () => {
    const registry = new LightSourceRegistry(2);
    const lamp = registry.add(
      pointLight({ shape: "spot", direction: [0, -1, 0] }),
      0.1,
      0.2,
      0.3,
    );
    const values = {
      position: () => registry.setPosition(lamp, 0.7, 0.2, -0.3),
      direction: () => registry.setDirection(lamp, 3, 1, 7),
      intensity: () => registry.setIntensity(lamp, 0.37),
      color: () => registry.setColor(lamp, [0.6, 0.7, 0.88]),
      range: () => registry.setRange(lamp, 1.9),
      enabled: () => registry.setEnabled(lamp, false),
    };
    for (const [what, set] of Object.entries(values)) {
      const before = registry.revision;
      expect(set(), what).toBe(true);
      expect(registry.revision, what).toBe(before + 1);
      expect(set(), what).toBe(true);
      expect(registry.revision, `${what}, once more`).toBe(before + 1);
    }
    // One number of the three is enough.
    const before = registry.revision;
    registry.setPosition(lamp, 0.7, 0.2, -0.31);
    registry.setColor(lamp, [0.6, 0.71, 0.88]);
    expect(registry.revision).toBe(before + 2);
  });

  it("flags static + voxelMask sources as masked, dynamic ones never", () => {
    const registry = new LightSourceRegistry(2);
    const masked = registry.add(
      pointLight({ isStatic: true, shadowPolicy: "voxelMask" }),
      0,
      0,
      0,
    );
    const dynamic = registry.add(
      pointLight({ shadowPolicy: "voxelMask" }),
      0,
      0,
      0,
    );
    expect(registry.flags[registry.resolve(masked)] & LIGHT_FLAG_MASKED).toBe(
      LIGHT_FLAG_MASKED,
    );
    expect(registry.flags[registry.resolve(masked)] & LIGHT_FLAG_STATIC).toBe(
      LIGHT_FLAG_STATIC,
    );
    expect(registry.flags[registry.resolve(dynamic)] & LIGHT_FLAG_MASKED).toBe(
      0,
    );
  });
});

describe("LightClusterGrid selection", () => {
  it("is deterministic for identical state", () => {
    const build = () => {
      const registry = new LightSourceRegistry(64);
      for (let i = 0; i < 32; i++) {
        registry.add(
          pointLight({ intensity: 1 + (i % 3), range: 8 + (i % 5) }),
          (i % 8) * 6,
          0,
          Math.floor(i / 8) * 6,
        );
      }
      const grid = makeGrid(registry, { maxClusteredLights: 16 });
      const stats = makeStats();
      grid.update(10, 0, 10, stats);
      return [...grid.selectedIndices.slice(0, grid.selectedCount)];
    };
    expect(build()).toEqual(build());
  });

  it("breaks score ties by registration order", () => {
    const registry = new LightSourceRegistry(8);
    // Four identical lights equidistant from the camera; only two slots.
    registry.add(pointLight(), 8, 0, 0);
    registry.add(pointLight(), -8, 0, 0);
    registry.add(pointLight(), 0, 0, 8);
    registry.add(pointLight(), 0, 0, -8);
    const grid = makeGrid(registry, { maxClusteredLights: 2 });
    const stats = makeStats();
    grid.update(0, 0, 0, stats);
    expect(grid.selectedCount).toBe(2);
    expect([...grid.selectedIndices.slice(0, 2)].sort()).toEqual([0, 1]);
  });

  it("keeps an incumbent through hysteresis against an equal challenger", () => {
    const registry = new LightSourceRegistry(8);
    const incumbent = registry.add(pointLight(), 8, 0, 0);
    const grid = makeGrid(registry, { maxClusteredLights: 1 });
    const stats = makeStats();
    grid.update(0, 0, 0, stats);
    expect(grid.selectedCount).toBe(1);

    // A same-strength challenger slightly closer would win a memoryless
    // selection; hysteresis keeps the incumbent.
    registry.add(pointLight(), 7.6, 0, 0);
    grid.update(0, 0, 0, stats);
    expect(grid.selectedCount).toBe(1);
    expect(grid.selectedIndices[0]).toBe(registry.resolve(incumbent));
  });

  it("does not leak hysteresis onto a new light reusing a freed slot", () => {
    const registry = new LightSourceRegistry(2);
    const incumbent = registry.add(pointLight(), 8, 0, 0);
    const grid = makeGrid(registry, { maxClusteredLights: 1 });
    const stats = makeStats();
    grid.update(0, 0, 0, stats);
    expect(grid.selectedIndices[0]).toBe(registry.resolve(incumbent));

    // The incumbent dies; a challenger reuses its slot at a slightly worse
    // spot than a new second light. Without generation-checked hysteresis
    // the reused slot would inherit the dead light's boost and win.
    registry.remove(incumbent);
    const reusedSlot = registry.add(pointLight(), 8, 0, 0);
    const closer = registry.add(pointLight(), 7.6, 0, 0);
    grid.update(0, 0, 0, stats);
    expect(grid.selectedCount).toBe(1);
    expect(grid.selectedIndices[0]).toBe(registry.resolve(closer));
    expect(registry.resolve(reusedSlot)).toBeGreaterThanOrEqual(0);
  });

  it("does nothing when neither the registry nor the camera cell changed", () => {
    const registry = new LightSourceRegistry(8);
    registry.add(pointLight(), 4, 0, 4);
    const grid = makeGrid(registry);
    const stats = makeStats();
    grid.update(0, 0, 0, stats);
    const uploads = stats.gridTextureUploads;

    // Sub-cell camera motion, no registry writes: a no-op frame.
    grid.update(0.5, 0.25, 0.5, stats);
    grid.update(1.5, 0.25, 1.5, stats);
    expect(stats.gridTextureUploads).toBe(uploads);

    registry.setIntensity(registry.add(pointLight(), 2, 0, 2), 2);
    grid.update(1.5, 0.25, 1.5, stats);
    expect(stats.gridTextureUploads).toBe(uploads + 1);
  });

  it("slots the eight strongest lights of a full cell and overflows the rest, deterministically", () => {
    const registry = new LightSourceRegistry(16);
    // Ten lights stacked on the same spot: one cell, eight slots.
    for (let i = 0; i < 10; i++) {
      registry.add(pointLight({ intensity: 10 - i, range: 4 }), 4, 4, 4);
    }
    const grid = makeGrid(registry);
    const stats = makeStats();
    grid.update(0, 0, 0, stats);
    expect(grid.selectedCount).toBe(10);
    expect(stats.cellsOverflowed).toBeGreaterThan(0);

    // The overflow victims must be the two weakest lights: ranks 8 and 9.
    const slots = cellSlotIndices(grid, 0, 0, 0);
    expect(slots).toHaveLength(8);
    expect(slots).not.toContain(8);
    expect(slots).not.toContain(9);
    const sample = {
      color: [0, 0, 0] as [number, number, number],
      count: 0,
      claim: 0,
      windowFade: 1,
    };
    // The CPU sample mirrors the fragment: the eight slots, then the two
    // victims through the cell's overflow.
    const contributors = grid.sampleIrradiance([4, 4, 4], sample);
    expect(contributors).toBe(10);
    expect(sample.claim).toBeGreaterThan(0);
  });

  it("culls candidates outside the grid window's vertical span", () => {
    const registry = new LightSourceRegistry(8);
    // Window is 24x12x24 cells of 8 blocks: ±96 horizontal, ±48 vertical.
    registry.add(pointLight({ range: 4 }), 8, 0, 0);
    const tooHigh = registry.add(pointLight({ range: 4 }), 0, 60, 0);
    const grid = makeGrid(registry, { analyticRadius: 96 });
    const stats = makeStats();
    grid.update(0, 0, 0, stats);
    // The high light could never be binned; selecting it would waste a slot.
    expect(stats.candidates).toBe(1);
    expect(grid.selectedCount).toBe(1);
    expect(grid.selectedIndices[0]).not.toBe(registry.resolve(tooHigh));
  });

  it("skips zero-share lights so inert proxies do not occupy clustered slots", () => {
    const registry = new LightSourceRegistry(8);
    registry.add(
      pointLight({ analyticShare: 0, intensity: 4, range: 20 }),
      0,
      0,
      0,
    );
    const real = registry.add(pointLight({ range: 8 }), 4, 0, 0);
    const grid = makeGrid(registry, { maxClusteredLights: 8 });
    const stats = makeStats();
    grid.update(0, 0, 0, stats);
    expect(stats.candidates).toBe(1);
    expect(grid.selectedCount).toBe(1);
    expect(grid.selectedIndices[0]).toBe(registry.resolve(real));
  });

  it("caps the clustered set at the tier limit", () => {
    const registry = new LightSourceRegistry(64);
    for (let i = 0; i < 40; i++) {
      registry.add(pointLight({ range: 4 }), i * 2, 0, 0);
    }
    const grid = makeGrid(registry, { maxClusteredLights: 8 });
    const stats = makeStats();
    grid.update(0, 0, 0, stats);
    expect(grid.selectedCount).toBe(8);

    grid.setTierCaps({
      maxClusteredLights: 0,
      maxLightsPerCell: 0,
      analyticRadius: 0,
      fluidSpecularStrength: 0,
      blockLightOwnership: 0,
    });
    grid.update(0, 0, 0, stats);
    expect(grid.selectedCount).toBe(0);
    expect(grid.uniforms.clusteredCount.value).toBe(0);
    expect(grid.uniforms.ownership.value).toBe(0);
  });
});

describe("block-light ownership", () => {
  const makeSample = () => ({
    color: [0, 0, 0] as [number, number, number],
    count: 0,
    claim: 0,
    windowFade: 1,
  });

  it("claims coverage even where a shadow-mapped light is occluded", () => {
    // A static torch with a shadow map, behind a wall: its visible
    // contribution is gone, but its *claim* must survive — the shader
    // suppresses the baked flood by the claim, so the analytic layer's dark
    // side stays dark instead of being refilled by flood. Covered points
    // never render both models.
    const registry = new LightSourceRegistry(8);
    registry.add(
      pointLight({ isStatic: true, shadowPolicy: "shadowMap" }),
      4,
      4,
      4,
    );
    const grid = makeGrid(registry);
    grid.update(0, 0, 0, makeStats());

    const sample = makeSample();
    grid.sampleIrradiance([5, 4, 4], sample, { floodMask: 0 });
    expect(sample.color[0]).toBe(0); // fully occluded
    expect(sample.claim).toBeGreaterThan(0); // still owns its coverage
  });

  it("widens a light's wrap with distance, and never past the far wrap", () => {
    expect(lambertWrapAt(0)).toBe(LAMBERT_WRAP);
    expect(lambertWrapAt(LAMBERT_REACH.start)).toBe(LAMBERT_WRAP);
    expect(lambertWrapAt(LAMBERT_REACH.end)).toBeCloseTo(
      LAMBERT_REACH.farWrap,
      9,
    );
    expect(lambertWrapAt(1)).toBeCloseTo(LAMBERT_REACH.farWrap, 9);
    let previous = 0;
    for (let n = 0; n <= 1; n += 0.05) {
      const wrap = lambertWrapAt(n);
      expect(wrap).toBeGreaterThanOrEqual(previous);
      previous = wrap;
    }
    // The CPU mirror's gain turns its fixed near wrap into this one.
    const average = 0.5;
    const near = average * (1 - LAMBERT_WRAP) + LAMBERT_WRAP;
    const far = average * (1 - LAMBERT_REACH.farWrap) + LAMBERT_REACH.farWrap;
    expect(lambertReachGain(0, average)).toBe(1);
    expect(near * lambertReachGain(1, average)).toBeCloseTo(far, 9);
  });

  it("owns decisively near a lamp and lets go in its tail", () => {
    // A strong claim keeps the near gain: beside a lamp nothing of its
    // flood stacks on it. A faint one (the last blocks of its reach) takes
    // the tail gain, so the flood's soft tail shows through.
    expect(blockLightOwnershipGain(1)).toBe(BLOCK_LIGHT_OWNERSHIP_GAIN);
    expect(blockLightOwnershipGain(BLOCK_LIGHT_OWNERSHIP_TAIL.to)).toBe(
      BLOCK_LIGHT_OWNERSHIP_GAIN,
    );
    expect(blockLightOwnershipGain(0)).toBe(BLOCK_LIGHT_OWNERSHIP_TAIL.gain);
    expect(blockLightOwnershipGain(BLOCK_LIGHT_OWNERSHIP_TAIL.from)).toBe(
      BLOCK_LIGHT_OWNERSHIP_TAIL.gain,
    );
    let previous = 0;
    for (let claim = 0; claim <= 1; claim += 0.02) {
      // claim x gain never falls as the claim grows: no fold in ownership.
      const owned = claim * blockLightOwnershipGain(claim);
      expect(owned).toBeGreaterThanOrEqual(previous);
      previous = owned;
    }
    // On the lamp, under a maxed flood: fully owned, as before.
    expect(
      blockLightFloodRemainder({
        scaledClaim: 0.7,
        floodLevel: 1,
        windowFade: 1,
      }),
    ).toBe(0);
    // Out in the tail the same flood level keeps most of itself.
    expect(
      blockLightFloodRemainder({
        scaledClaim: 0.01,
        floodLevel: 3 / 15,
        windowFade: 1,
      }),
    ).toBeGreaterThan(0.7);
  });

  it("lets a masked light claim only what its flood mask delivers", () => {
    // A masked light is occluded by the flood mask and by nothing else, and
    // the mask fades with the flood itself: where it fades the light out,
    // the flood is the light that is left, so the claim lets go of it by
    // the same share. Kept whole, the claim held the flood's long tail off
    // the last blocks of a lamp's pool, which ended on an edge.
    const registry = new LightSourceRegistry(8);
    registry.add(
      pointLight({ isStatic: true, shadowPolicy: "voxelMask" }),
      4,
      4,
      4,
    );
    const grid = makeGrid(registry);
    grid.update(0, 0, 0, makeStats());

    const open = makeSample();
    grid.sampleIrradiance([5, 4, 4], open, { floodMask: 1 });
    const half = makeSample();
    grid.sampleIrradiance([5, 4, 4], half, { floodMask: 0.5 });
    const closed = makeSample();
    grid.sampleIrradiance([5, 4, 4], closed, { floodMask: 0 });

    expect(open.claim).toBeGreaterThan(0);
    expect(half.claim).toBeCloseTo(open.claim * 0.5, 9);
    expect(half.color[0]).toBeCloseTo(open.color[0] * 0.5, 9);
    expect(closed.claim).toBe(0);
    expect(closed.color[0]).toBe(0);
  });

  it("keeps the claim steady while flicker modulates the lit color", () => {
    const registry = new LightSourceRegistry(8);
    registry.add(
      pointLight({ flicker: { speed: 3, amplitude: 0.8 } }),
      4,
      4,
      4,
    );
    const grid = makeGrid(registry);
    grid.update(0, 0, 0, makeStats());

    const a = makeSample();
    const b = makeSample();
    grid.sampleIrradiance([5, 4, 4], a, { timeMs: 0 });
    grid.sampleIrradiance([5, 4, 4], b, { timeMs: 137 });
    expect(a.claim).toBeCloseTo(b.claim, 10); // ownership must not pulse
    expect(a.color[0]).not.toBeCloseTo(b.color[0], 10); // brightness does
  });

  it("computes the claim as falloff-shaped unoccluded luminance", () => {
    // Pins the shader-mirrored formula: claim = intensity × share × falloff
    // × luminance(color), with no Lambert, flicker, or occlusion terms.
    const registry = new LightSourceRegistry(8);
    registry.add(pointLight({ intensity: 1, range: 10 }), 4, 4, 4);
    const grid = makeGrid(registry);
    grid.update(0, 0, 0, makeStats());

    const sample = makeSample();
    grid.sampleIrradiance([9, 4, 4], sample); // 5 blocks out
    const luma = 0.2126 * 1 + 0.7152 * 0.8 + 0.0722 * 0.5;
    expect(sample.claim).toBeCloseTo(localLightFalloff(5, 10) * luma, 6);
  });

  it("claims nothing where no selected light reaches", () => {
    const registry = new LightSourceRegistry(8);
    registry.add(pointLight({ range: 6 }), 4, 4, 4);
    const grid = makeGrid(registry);
    grid.update(0, 0, 0, makeStats());

    const sample = makeSample();
    grid.sampleIrradiance([40, 4, 4], sample);
    expect(sample.claim).toBe(0); // flood remainder stays 1: legacy look
    expect(sample.color[0]).toBe(0);
  });

  it("neither tints nor claims outside the grid window, like the shader", () => {
    // The window spans ±96 around the camera cell. A fragment just past it
    // renders from the flood term alone — no cluster color, no claim — and
    // the CPU sample must agree, or entities there would stack analytic
    // tint on top of unsuppressed flood: exactly the double-lighting the
    // ownership blend removes.
    const registry = new LightSourceRegistry(8);
    registry.add(pointLight({ range: 16 }), 90, 4, 4);
    const grid = makeGrid(registry, { analyticRadius: 96 });
    grid.update(0, 0, 0, makeStats());

    const inside = makeSample();
    grid.sampleIrradiance([76, 4, 4], inside);
    expect(inside.color[0]).toBeGreaterThan(0);

    const outside = makeSample();
    grid.sampleIrradiance([98, 4, 4], outside);
    expect(outside.color[0]).toBe(0);
    expect(outside.claim).toBe(0);
  });

  it("fades the analytic tint over the rim and reports the crossfade", () => {
    // Same light, two sample points: deep inside the window nothing fades;
    // in the rim band the analytic contribution scales by the edge fade
    // while the claim stays raw and the fade is reported alongside it, so
    // consumers crossfade to the legacy flood exactly like the shader —
    // full analytic never sits on top of a partially returned flood.
    const registry = new LightSourceRegistry(8);
    registry.add(pointLight({ range: 32, intensity: 1 }), 60, 4, 4);
    const grid = makeGrid(registry, { analyticRadius: 96 });
    grid.update(0, 0, 0, makeStats());

    const deep = makeSample();
    grid.sampleIrradiance([60, 4, 4], deep); // 28 inside the 88 half: fade 1
    const rim = makeSample();
    grid.sampleIrradiance([80, 4, 4], rim); // 8 inside, 16-block band: 0.5

    // The rim point is 20 blocks from the light, the deep one at it.
    const falloff = localLightFalloff(20, 32) / localLightFalloff(0, 32);
    expect(deep.windowFade).toBe(1);
    expect(rim.windowFade).toBeCloseTo(0.5, 6);
    // Color rides the fade, and the wider wrap a light has at a distance;
    // the claim is the raw unfaded coverage.
    const reach = lambertReachGain(20 / 32) / lambertReachGain(0);
    expect(rim.color[0]).toBeCloseTo(deep.color[0] * falloff * reach * 0.5, 6);
    expect(rim.claim).toBeCloseTo(deep.claim * falloff, 6);
  });

  it("keeps the combined block light continuous across the window rim", () => {
    // Walk a sample line from deep coverage, through the fade band, across
    // the hard window boundary, and out: the combined visible block light —
    // analytic contribution plus the flood the remainder lets through —
    // must transition without a seam, most importantly at the boundary
    // itself where the clustered set stops being sampled at all.
    const registry = new LightSourceRegistry(8);
    registry.add(pointLight({ range: 32, intensity: 1 }), 80, 4, 4);
    const grid = makeGrid(registry, { analyticRadius: 96 });
    grid.update(0, 0, 0, makeStats());

    const floodLevel = 0.6; // constant hypothetical flood under the line
    const floodVisible = blockLightCurve(floodLevel);
    const combinedAt = (x: number) => {
      const sample = makeSample();
      grid.sampleIrradiance([x, 4, 4], sample);
      const remainder = blockLightFloodRemainder({
        scaledClaim: sample.claim,
        floodLevel,
        windowFade: sample.windowFade,
      });
      const lum =
        0.2126 * sample.color[0] +
        0.7152 * sample.color[1] +
        0.0722 * sample.color[2];
      return lum + remainder * floodVisible;
    };

    // 4-block steps through the fade band (its outer half, past the
    // kernel's hot core), across the hard boundary (95.9 → 96.1), and out
    // into pure flood.
    const line = [88, 92, 95.9, 96.1, 100];
    const combined = line.map(combinedAt);
    for (let n = 1; n < combined.length; n++) {
      expect(Math.abs(combined[n] - combined[n - 1])).toBeLessThan(0.09);
    }
    // The hard boundary itself: the faded-to-zero inside must equal the
    // flood-only outside to numerical noise.
    expect(Math.abs(combined[2] - combined[3])).toBeLessThan(0.02);
    // And the far side is exactly the legacy flood.
    expect(combined[4]).toBeCloseTo(floodVisible, 6);
  });

  it("clears clustered CPU and GPU state synchronously on zero-cap tiers", () => {
    // High→Off must not leave one frame where the stale clustered set
    // renders on top of the just-restored flood: setTierCaps(0) empties the
    // selection, the count uniform, and the grid texture immediately, and
    // switching back to High resurrects nothing until the next update().
    const lights = new LocalLights(
      {},
      () => ({
        chunkSize: CHUNK_SIZE,
        maxHeight: MAX_HEIGHT,
        subChunks: SUB_CHUNKS,
        maxLightLevel: MAX_LIGHT_LEVEL,
      }),
      () => [],
    );
    const grid = lights.grid;
    const gridData = (grid as unknown as { gridData: Uint8Array }).gridData;
    lights.add(
      {
        shape: "point",
        color: [1, 0.8, 0.5],
        intensity: 1,
        range: 10,
        isStatic: false,
        shadowPolicy: "none",
      },
      new Vector3(4, 4, 4),
    );
    lights.update(new Vector3(0, 4, 0));
    expect(grid.selectedCount).toBeGreaterThan(0);
    expect(grid.uniforms.clusteredCount.value).toBeGreaterThan(0);

    lights.setQualityTier("off");
    expect(grid.selectedCount).toBe(0);
    expect(grid.uniforms.clusteredCount.value).toBe(0);
    expect(gridData.every((v) => v === 0)).toBe(true);
    expect(lights.blockLightOwnership).toBe(0);

    lights.setQualityTier("high");
    expect(grid.selectedCount).toBe(0);
    expect(grid.uniforms.clusteredCount.value).toBe(0);

    lights.update(new Vector3(0, 4, 0));
    expect(grid.selectedCount).toBeGreaterThan(0);
    lights.dispose();
  });

  it("keeps ownership an invariant, not a configurable option", () => {
    // Every tier that renders clustered lights owns visible block lighting
    // exclusively; the zero-cap tiers render the exact legacy frame. No
    // LocalLightsOptions field can re-enable hybrid visible stacking.
    expect("blockLightOwnership" in defaultLocalLightsOptions).toBe(false);
    for (const tier of Object.keys(LIGHT_QUALITY_TIERS) as Array<
      keyof typeof LIGHT_QUALITY_TIERS
    >) {
      const preset = LIGHT_QUALITY_TIERS[tier];
      expect(preset.blockLightOwnership).toBe(
        preset.maxClusteredLights > 0 ? 1 : 0,
      );
    }
  });

  it("claims every light that reaches the point, overflow included", () => {
    // Ten equal-position lights, eight cell slots: the shader lights the
    // fragment from the eight held ranks and the cell's overflow (the
    // dropped two) — the CPU claim must agree or entities darken where
    // blocks do not.
    const registry = new LightSourceRegistry(16);
    for (let i = 0; i < 10; i++) {
      registry.add(pointLight({ intensity: 10 - i, range: 4 }), 4, 4, 4);
    }
    const grid = makeGrid(registry);
    grid.update(0, 0, 0, makeStats());

    const sample = makeSample();
    grid.sampleIrradiance([4, 4, 4], sample);
    const luma = 0.2126 * 1 + 0.7152 * 0.8 + 0.0722 * 0.5;
    // Held ranks are the eight strongest (intensities 10..3, 52); the
    // overflow brings the dropped two (2 and 1), 55 in all.
    expect(sample.claim).toBeCloseTo(55 * luma * localLightFalloff(0, 4), 4);
  });

  it("mirrors the shader's flood-remainder curve on the CPU", () => {
    // No claim: legacy flood untouched.
    expect(
      blockLightFloodRemainder({
        scaledClaim: 0,
        floodLevel: 0.5,
        windowFade: 1,
      }),
    ).toBe(1);
    // Saturated claim, deep inside the window: fully owned.
    expect(
      blockLightFloodRemainder({
        scaledClaim: 10,
        floodLevel: 0.5,
        windowFade: 1,
      }),
    ).toBe(0);
    // ratio = claim × gain(claim) / curve(flood), remainder 1 - ratio.
    const ratio = (0.05 * blockLightOwnershipGain(0.05)) / blockLightCurve(0.5);
    expect(ratio).toBeGreaterThan(0.1);
    expect(ratio).toBeLessThan(0.9);
    expect(
      blockLightFloodRemainder({
        scaledClaim: 0.05,
        floodLevel: 0.5,
        windowFade: 1,
      }),
    ).toBeCloseTo(1 - ratio, 6);
    // Monotone: more claim, less flood.
    expect(
      blockLightFloodRemainder({
        scaledClaim: 0.08,
        floodLevel: 0.5,
        windowFade: 1,
      }),
    ).toBeLessThan(
      blockLightFloodRemainder({
        scaledClaim: 0.03,
        floodLevel: 0.5,
        windowFade: 1,
      }),
    );
    // The rim crossfade: at the window edge the flood is fully back no
    // matter the claim; halfway through the band, halfway back.
    expect(
      blockLightFloodRemainder({
        scaledClaim: 10,
        floodLevel: 0.5,
        windowFade: 0,
      }),
    ).toBe(1);
    expect(
      blockLightFloodRemainder({
        scaledClaim: 10,
        floodLevel: 0.5,
        windowFade: 0.5,
      }),
    ).toBeCloseTo(0.5, 6);
  });

  it("drives the ownership uniform from the quality tier, live", () => {
    const lights = new LocalLights(
      {},
      () => ({
        chunkSize: CHUNK_SIZE,
        maxHeight: MAX_HEIGHT,
        subChunks: SUB_CHUNKS,
        maxLightLevel: MAX_LIGHT_LEVEL,
      }),
      () => [],
    );
    // Default tier is high: analytic owns covered block lighting.
    expect(lights.getQualityTier()).toBe("high");
    expect(lights.blockLightOwnership).toBe(1);

    // Off restores the legacy flood appearance: ownership 0 and zero
    // clustered lights, so the shader's early-outs render the exact
    // pre-local-lights frame.
    lights.setQualityTier("off");
    expect(lights.blockLightOwnership).toBe(0);
    expect(LIGHT_QUALITY_TIERS.off.maxClusteredLights).toBe(0);
    expect(LIGHT_QUALITY_TIERS.off.maxShadowedLights).toBe(0);

    lights.setQualityTier("high");
    expect(lights.blockLightOwnership).toBe(1);
    lights.dispose();
  });
});

const makeChunk = (minX: number, minZ: number) => ({
  min: [minX, 0, minZ] as [number, number, number],
  voxels: { data: new Uint32Array(CHUNK_SIZE * MAX_HEIGHT * CHUNK_SIZE) },
});

const setVoxel = (
  chunk: ReturnType<typeof makeChunk>,
  lx: number,
  ly: number,
  lz: number,
  id: number,
) => {
  chunk.voxels.data[lx * MAX_HEIGHT * CHUNK_SIZE + ly * CHUNK_SIZE + lz] = id;
};

const TORCH: EmitterBlock = {
  id: 7,
  isLight: true,
  redLightLevel: 14,
  greenLightLevel: 9,
  blueLightLevel: 2,
};
const LAVA: EmitterBlock = {
  id: 9,
  isLight: true,
  redLightLevel: 15,
  greenLightLevel: 8,
  blueLightLevel: 0,
};
const STONE: EmitterBlock = {
  id: 1,
  isLight: false,
  redLightLevel: 0,
  greenLightLevel: 0,
  blueLightLevel: 0,
};

const makeTable = (profiles: [number, BlockLightProfile][] = []) =>
  new BlockProfileTable(
    [STONE, TORCH, LAVA],
    new Map(profiles),
    MAX_LIGHT_LEVEL,
  );

describe("tight analytic kernel", () => {
  /** The step-7 kernel it replaced: a core of 0.3 x range, gain 2. */
  const wideFalloff = (dist: number, range: number) => {
    const n2 = (dist / range) ** 2;
    const window = (1 - n2 * n2) * (1 - n2 * n2);
    const core = 0.3 * range;
    return (2 * window) / (1 + (dist * dist) / (core * core));
  };

  it("falls off across a small room instead of lighting it evenly", () => {
    // A warm fixed light of range 14: the floor beside it against a far
    // corner of a small room.
    const near = localLightFalloff(1, 14);
    const far = localLightFalloff(6, 14);
    const wideNear = wideFalloff(1, 14);
    const wideFar = wideFalloff(6, 14);
    expect(near / far).toBeGreaterThan(1.5 * (wideNear / wideFar));
    // Darker across the room, with no hot disc beside the source.
    expect(far).toBeLessThan(wideFar);
    expect(near).toBeLessThan(wideNear * 1.05);
  });
});

describe("lamplight white balance", () => {
  it("leaves daylight alone and turns a flame's orange toward warm", () => {
    const out: [number, number, number] = [0, 0, 0];
    expect(blockLightAdapt(1, 0.485, 0, 0, out)).toEqual([1, 0.485, 0]);
    const [r, g, b] = blockLightAdapt(1, 0.485, 0, 1, out);
    // A light touch: warm amber, not grey (0.485 -> about 0.52).
    expect(g / r).toBeGreaterThan(0.5);
    expect(g / r).toBeLessThan(0.56);
    expect(b / r).toBeGreaterThan(0.05);
    // Luminance is kept: only the colour moves.
    expect(0.2126 * r + 0.7152 * g + 0.0722 * b).toBeCloseTo(
      0.2126 + 0.7152 * 0.485,
      5,
    );
  });
});

describe("masked window distance", () => {
  it("reaches the flood's L1 diamond, not the Euclidean sphere", () => {
    // (6, 6, 0): 8.49 blocks away but 12 flood steps — the flood's edge
    // for a 12-level light, so the window must already be zero there.
    const dist = Math.hypot(6, 6);
    expect(maskedWindowDistance(dist, 6, -6, 0)).toBeCloseTo(12);
    expect(localLightFalloff(maskedWindowDistance(dist, 6, 6, 0), 12)).toBe(0);
    // Along an axis the two distances agree and nothing changes.
    expect(maskedWindowDistance(5, 0, 5, 0)).toBe(5);
  });
});

describe("BlockProfileTable", () => {
  it("derives a default profile from flood levels", () => {
    const table = makeTable();
    expect(table.isLightById[TORCH.id]).toBe(1);
    expect(table.isLightById[STONE.id]).toBe(0);
    const profile = table.profileFor(TORCH.id);
    if (!profile) throw new Error("expected a torch profile");
    expect(profile.descriptor.isStatic).toBe(true);
    expect(profile.descriptor.shadowPolicy).toBe("voxelMask");
    expect(profile.descriptor.range).toBe(14);
    expect(profile.descriptor.intensity).toBeCloseTo(14 / 15);
    const color = profile.descriptor.color;
    if (!color) throw new Error("expected a derived color");
    expect(color[0]).toBeCloseTo(1);
    // The flood's own hue (see hueLevels), so the core's hue matches
    // the flood's: green sits five levels under red.
    expect(color[1]).toBeCloseTo(1 - 5 / BLOCK_LIGHT_TRANSFER.hueLevels);
  });

  it("gives the flood a light's hue from its level gaps, brightness from its peak", () => {
    const out: [number, number, number] = [0, 0, 0];
    // A red-heavy 12/7/2 colour at its source: amber, not salmon.
    blockLightCurveRGB(12 / 15, 7 / 15, 2 / 15, out);
    expect(out[0]).toBeCloseTo(blockLightCurve(12 / 15), 5);
    expect(out[1] / out[0]).toBeCloseTo(7 / 12, 3);
    expect(out[2] / out[0]).toBeCloseTo(2 / 12, 3);
    // A dead channel stays dead.
    blockLightCurveRGB(5 / 15, 0, 0, out);
    expect(out[1]).toBe(0);
  });

  it("lets a declared profile override the defaults", () => {
    const table = makeTable([
      [TORCH.id, { colorTemperatureK: 1900, intensity: 1.2, range: 12 }],
    ]);
    const profile = table.profileFor(TORCH.id);
    if (!profile) throw new Error("expected a torch profile");
    expect(profile.descriptor.intensity).toBe(1.2);
    expect(profile.descriptor.range).toBe(12);
    expect(profile.descriptor.color).toBeUndefined();
    expect(profile.descriptor.colorTemperatureK).toBe(1900);
  });
});

describe("SectionTracker", () => {
  it("registers scanned emitters and keeps handles stable across rescans", () => {
    const registry = new LightSourceRegistry(64);
    const tracker = new SectionTracker(
      registry,
      CHUNK_SIZE,
      MAX_HEIGHT,
      SUB_CHUNKS,
    );
    const table = makeTable();
    const chunk = makeChunk(0, 0);
    setVoxel(chunk, 3, 5, 3, TORCH.id);
    setVoxel(chunk, 10, 20, 10, TORCH.id);

    const key = tracker.sectionKey(0, 0, 0);
    tracker.rescanSection(key, chunk, 0, table);
    expect(registry.aliveCount).toBe(2);

    const handlesBefore = [...registry.aliveIndices.slice(0, 2)];
    // An unrelated edit in the same section: rescan must not churn handles.
    setVoxel(chunk, 8, 8, 8, STONE.id);
    tracker.rescanSection(key, chunk, 0, table);
    expect(registry.aliveCount).toBe(2);
    expect([...registry.aliveIndices.slice(0, 2)]).toEqual(handlesBefore);

    // Breaking one torch releases exactly that one.
    setVoxel(chunk, 3, 5, 3, 0);
    tracker.rescanSection(key, chunk, 0, table);
    expect(registry.aliveCount).toBe(1);

    tracker.releaseSection(key);
    expect(registry.aliveCount).toBe(0);
  });

  it("places emitters at the profile offset in world space", () => {
    const registry = new LightSourceRegistry(8);
    const tracker = new SectionTracker(
      registry,
      CHUNK_SIZE,
      MAX_HEIGHT,
      SUB_CHUNKS,
    );
    const table = makeTable([[TORCH.id, { offset: [0.5, 0.7, 0.5] }]]);
    const chunk = makeChunk(32, -16);
    setVoxel(chunk, 4, 33, 6, TORCH.id);

    tracker.rescanSection(tracker.sectionKey(2, -1, 1), chunk, 1, table);
    expect(registry.aliveCount).toBe(1);
    const slot = registry.aliveIndices[0];
    expect(registry.positions[slot * 3]).toBeCloseTo(32 + 4 + 0.5);
    expect(registry.positions[slot * 3 + 1]).toBeCloseTo(33 + 0.7);
    expect(registry.positions[slot * 3 + 2]).toBeCloseTo(-16 + 6 + 0.5);
  });

  it("aggregates dense fields into few proxies, deterministically", () => {
    const build = (indexed = false) => {
      const registry = new LightSourceRegistry(256);
      const tracker = new SectionTracker(
        registry,
        CHUNK_SIZE,
        MAX_HEIGHT,
        SUB_CHUNKS,
      );
      const table = makeTable([
        [LAVA.id, { aggregateThreshold: 6, maxProxiesPerSection: 4 }],
      ]);
      const chunk = makeChunk(0, 0);
      const offsets: number[] = [];
      // A 10x10 lava patch: 100 emitters, far past the threshold.
      for (let lx = 2; lx < 12; lx++) {
        for (let lz = 2; lz < 12; lz++) {
          setVoxel(chunk, lx, 10, lz, LAVA.id);
          offsets.push((lx * MAX_HEIGHT + 10) * CHUNK_SIZE + lz);
        }
      }
      tracker.rescanSection(
        tracker.sectionKey(0, 0, 0),
        chunk,
        0,
        table,
        indexed ? offsets : undefined,
      );
      const records: number[] = [];
      for (let k = 0; k < registry.aliveCount; k++) {
        const i = registry.aliveIndices[k];
        records.push(
          registry.positions[i * 3],
          registry.positions[i * 3 + 1],
          registry.positions[i * 3 + 2],
          registry.ranges[i],
          registry.intensities[i],
        );
      }
      return records;
    };

    const first = build();
    expect(first.length / 5).toBeLessThanOrEqual(4);
    expect(first.length / 5).toBeGreaterThan(0);
    expect(build()).toEqual(first);
    expect(build(true)).toEqual(first);
  });

  it("keeps sparse aggregatable blocks individual", () => {
    const registry = new LightSourceRegistry(16);
    const tracker = new SectionTracker(
      registry,
      CHUNK_SIZE,
      MAX_HEIGHT,
      SUB_CHUNKS,
    );
    const table = makeTable([
      [LAVA.id, { aggregateThreshold: 6, maxProxiesPerSection: 4 }],
    ]);
    const chunk = makeChunk(0, 0);
    setVoxel(chunk, 1, 1, 1, LAVA.id);
    setVoxel(chunk, 14, 1, 14, LAVA.id);
    tracker.rescanSection(tracker.sectionKey(0, 0, 0), chunk, 0, table);
    expect(registry.aliveCount).toBe(2);
  });

  it("refreshes registered descriptors when the profile table changes", () => {
    const registry = new LightSourceRegistry(16);
    const tracker = new SectionTracker(
      registry,
      CHUNK_SIZE,
      MAX_HEIGHT,
      SUB_CHUNKS,
    );
    const chunk = makeChunk(0, 0);
    setVoxel(chunk, 3, 5, 3, TORCH.id);
    const key = tracker.sectionKey(0, 0, 0);

    const derivedTable = makeTable();
    tracker.rescanSection(key, chunk, 0, derivedTable);
    expect(registry.aliveCount).toBe(1);
    const before = registry.aliveIndices[0];
    expect(registry.intensities[before]).toBeCloseTo(14 / 15);
    expect(registry.flags[before] & LIGHT_FLAG_SHADOW_REQUEST).toBe(0);

    // Same table build: the unchanged voxel keeps its handle (and with it
    // its selection hysteresis).
    tracker.rescanSection(key, chunk, 0, derivedTable);
    expect(registry.aliveCount).toBe(1);
    expect(registry.aliveIndices[0]).toBe(before);

    // A newer table build — a late setBlockProfile — must refresh the
    // descriptor even though the voxel signature never changed: what is
    // registered is a copy made from the old table.
    tracker.rescanSection(
      key,
      chunk,
      0,
      makeTable([[TORCH.id, { intensity: 1.2, shadowPolicy: "shadowMap" }]]),
    );
    expect(registry.aliveCount).toBe(1);
    const after = registry.aliveIndices[0];
    expect(registry.intensities[after]).toBeCloseTo(1.2);
    expect(registry.flags[after] & LIGHT_FLAG_SHADOW_REQUEST).toBe(
      LIGHT_FLAG_SHADOW_REQUEST,
    );
  });
});

describe("setBlockProfile timing", () => {
  it("refreshes live emitters when a profile is declared after their scan", () => {
    // The first-world-entry race: chunks stream in and scan while the game
    // is still booting, and the game's profile install lands afterwards.
    // The contract ("affects every present and future emitter") must hold
    // regardless — no near-white, shadowless torches until re-placed.
    const NAMED_TORCH: EmitterBlock & { name: string } = {
      ...TORCH,
      name: "Torch",
    };
    const lights = new LocalLights(
      {},
      () => ({
        chunkSize: CHUNK_SIZE,
        maxHeight: MAX_HEIGHT,
        subChunks: SUB_CHUNKS,
        maxLightLevel: MAX_LIGHT_LEVEL,
      }),
      () => [NAMED_TORCH],
    );
    const chunk = makeChunk(0, 0);
    setVoxel(chunk, 3, 5, 3, TORCH.id);
    // The world adapter provides loaded-chunk lookup; late declarations
    // resolve chunks through it exactly like the live client.
    lights.getLoadedChunk = () => chunk;

    lights.handleChunkLoaded(0, 0, chunk);
    const camera = new Vector3(3, 5, 3);
    for (let n = 0; n < 4; n++) lights.update(camera);

    expect(lights.registry.aliveCount).toBe(1);
    const before = lights.registry.aliveIndices[0];
    expect(lights.registry.intensities[before]).toBeCloseTo(14 / 15);
    expect(lights.registry.flags[before] & LIGHT_FLAG_SHADOW_REQUEST).toBe(0);

    lights.setBlockProfile("Torch", {
      intensity: 1.2,
      shadowPolicy: "shadowMap",
    });
    for (let n = 0; n < 4; n++) lights.update(camera);

    expect(lights.registry.aliveCount).toBe(1);
    const after = lights.registry.aliveIndices[0];
    expect(lights.registry.intensities[after]).toBeCloseTo(1.2);
    expect(lights.registry.flags[after] & LIGHT_FLAG_SHADOW_REQUEST).toBe(
      LIGHT_FLAG_SHADOW_REQUEST,
    );
    lights.dispose();
  });
});

describe("skipZeroShareBlocks", () => {
  const camera = new Vector3(3, 5, 3);
  const fixture = (skipZeroShareBlocks?: boolean) => {
    const lights = new LocalLights(
      { skipZeroShareBlocks, sectionRescanWindowMs: 0 },
      () => ({
        chunkSize: CHUNK_SIZE,
        maxHeight: MAX_HEIGHT,
        subChunks: SUB_CHUNKS,
        maxLightLevel: MAX_LIGHT_LEVEL,
      }),
      () => [TORCH, { ...LAVA, name: "Field" }],
    );
    const chunk = makeChunk(0, 0);
    lights.getLoadedChunk = () => chunk;
    lights.setBlockProfile("Field", {
      analyticShare: 0,
      maxProxiesPerSection: 1,
    });
    lights.handleChunkLoaded(0, 0, chunk);
    return { lights, chunk };
  };

  it("omits inert singles and proxies while keeping the nearby lamp's output", () => {
    const sample = (skip?: boolean) => {
      const { lights, chunk } = fixture(skip);
      for (let x = 0; x < 12; x++) setVoxel(chunk, x, 6, 3, LAVA.id);
      setVoxel(chunk, 1, 33, 3, LAVA.id);
      setVoxel(chunk, 3, 5, 3, TORCH.id);
      lights.grid.resetHysteresis();
      lights.update(camera);
      expect(lights.stats.registered).toBe(skip ? 1 : 3);
      const out = {
        color: [0, 0, 0] as [number, number, number],
        count: 0,
        claim: 0,
        windowFade: 0,
      };
      lights.queryLocalLights(camera, out);
      expect(out.count).toBe(1);
      expect(out.claim).toBeGreaterThan(0);
      // The option affects block scans only.
      const handle = lights.add(pointLight({ analyticShare: 0 }), camera);
      expect(lights.remove(handle)).toBe(true);
      lights.dispose();
      return out;
    };
    expect(sample(true)).toEqual(sample());
  });

  it("remembers skipped edits for future profiles and forgets unloaded sections", () => {
    const { lights, chunk } = fixture(true);
    lights.update(camera);
    const revision = lights.registry.revision;
    const notify = vi.spyOn(lights.shadows, "notifyBlockEdit");
    const edit = (oldValue: number, newValue: number) => {
      setVoxel(chunk, 3, 5, 3, newValue);
      lights.handleBlockUpdate({ voxel: [3, 5, 3], oldValue, newValue, chunk });
      lights.update(camera);
    };
    edit(0, LAVA.id);
    expect(notify).toHaveBeenCalledWith(3, 5, 3);
    expect(lights.registry.revision).toBe(revision);
    lights.clearBlockProfile("Field");
    lights.update(camera);
    expect(lights.stats.registered).toBe(1);
    lights.setBlockProfile("Field", { analyticShare: 0 });
    lights.update(camera);
    expect(lights.stats.registered).toBe(0);
    edit(LAVA.id, TORCH.id);
    expect(lights.stats.registered).toBe(1);
    edit(TORCH.id, LAVA.id);
    expect(lights.stats.registered).toBe(0);
    lights.handleChunkUnloaded(0, 0);
    const lookup = vi.fn(() => null);
    lights.getLoadedChunk = lookup;
    lights.clearBlockProfile("Field");
    expect(lookup).not.toHaveBeenCalled();
    notify.mockRestore();
    lights.dispose();
  });
});

describe("indexed column scans", () => {
  const camera = new Vector3(2, 31, 2);
  const fixture = () => {
    const other = { ...STONE };
    const lights = new LocalLights(
      {
        maxSectionScansPerFrame: 1,
        sectionRescanWindowMs: 0,
        skipZeroShareBlocks: true,
      },
      () => ({
        chunkSize: CHUNK_SIZE,
        maxHeight: MAX_HEIGHT,
        subChunks: SUB_CHUNKS,
        maxLightLevel: MAX_LIGHT_LEVEL,
      }),
      () => [TORCH, LAVA, other],
    );
    const chunk = makeChunk(0, 0);
    lights.getLoadedChunk = () => chunk;
    return { lights, chunk, other };
  };
  const index = (x: number, y: number, z: number) =>
    (x * MAX_HEIGHT + y) * CHUNK_SIZE + z;

  it("partitions candidates once and clears old lights on an empty reload", () => {
    const { lights, chunk } = fixture();
    lights.setBlockProfile(TORCH.id, { offset: [0.5, 0.75, 0.5] });
    const offsets = Uint32Array.of(
      index(0, 0, 0),
      index(0, 32, 1),
      index(8, 31, 6),
      index(15, 63, 15),
    );
    for (const offset of offsets) chunk.voxels.data[offset] = TORCH.id;
    chunk.voxels.data[0] = STONE.id;
    chunk.voxels.data[offsets[3]] |= NY_ROTATION << 16;
    const reads: number[] = [];
    const data = new Proxy(chunk.voxels.data, {
      get(target, key) {
        reads.push(Number(key));
        return Reflect.get(target, key);
      },
    });
    const column = { min: chunk.min, voxels: { data } };
    lights.handleChunkLoaded(0, 0, column, offsets);
    lights.update(camera);
    expect(reads).toEqual([offsets[0], offsets[2]]);
    expect(lights.stats.sectionsPendingScan).toBe(1);
    lights.update(camera);
    expect(reads).toEqual([offsets[0], offsets[2], offsets[1], offsets[3]]);
    const { aliveCount, aliveIndices, positions } = lights.registry;
    expect(aliveCount).toBe(3);
    expect(
      [...aliveIndices.slice(0, aliveCount)].map((i) => [
        ...positions.slice(i * 3, i * 3 + 3),
      ]),
    ).toEqual([
      [8.5, 31.75, 6.5],
      [0.5, 32.75, 1.5],
      [15.5, 63.25, 15.5],
    ]);
    chunk.voxels.data.fill(0);
    lights.handleChunkLoaded(0, 0, column, new Uint32Array());
    lights.update(camera);
    lights.update(camera);
    expect(reads).toHaveLength(4);
    expect(lights.registry.aliveCount).toBe(0);
    lights.dispose();
  });

  it("replaces a pending empty index on an edit, including skipped emitters", () => {
    const { lights, chunk } = fixture();
    lights.setBlockProfile(LAVA.id, { analyticShare: 0 });
    setVoxel(chunk, 1, 8, 3, LAVA.id);
    lights.handleChunkLoaded(0, 0, chunk, Uint32Array.of(index(1, 8, 3)));
    lights.update(camera);
    expect(lights.registry.aliveCount).toBe(0);
    setVoxel(chunk, 5, 44, 2, LAVA.id);
    lights.handleBlockUpdate({
      voxel: [5, 44, 2],
      oldValue: 0,
      newValue: LAVA.id,
      chunk,
    });
    lights.update(camera);
    expect(lights.registry.aliveCount).toBe(0);
    lights.clearBlockProfile(LAVA.id);
    lights.update(camera);
    lights.update(camera);
    expect(lights.registry.aliveCount).toBe(2);
    lights.dispose();
  });

  it("drops pending indices when the registry changes before the first scan", () => {
    const { lights, chunk, other } = fixture();
    setVoxel(chunk, 2, 9, 7, other.id);
    lights.handleChunkLoaded(0, 0, chunk, new Uint32Array());
    other.isLight = true;
    other.redLightLevel = 8;
    lights.rebuildProfiles();
    lights.update(camera);
    expect(lights.registry.aliveCount).toBe(1);
    lights.handleChunkUnloaded(0, 0);
    lights.update(camera);
    expect(lights.registry.aliveCount).toBe(0);
    expect(lights.stats.sectionsPendingScan).toBe(0);
    lights.dispose();
  });
});

describe("section rescans under churn", () => {
  it("scans a quiet section's edit the frame it lands and holds a churning one to its window", () => {
    // A fire spreading through a section changes its emitters every frame,
    // and one scan reads the whole section.
    let now = 1_000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const lights = new LocalLights(
      { sectionRescanWindowMs: 250, sectionRescansPerWindow: 2 },
      () => ({
        chunkSize: CHUNK_SIZE,
        maxHeight: MAX_HEIGHT,
        subChunks: SUB_CHUNKS,
        maxLightLevel: MAX_LIGHT_LEVEL,
      }),
      () => [TORCH],
    );
    const chunk = makeChunk(0, 0);
    lights.getLoadedChunk = () => chunk;
    const camera = new Vector3(3, 5, 3);
    const place = (x: number) => {
      setVoxel(chunk, x, 5, 3, TORCH.id);
      lights.handleBlockUpdate({
        voxel: [x, 5, 3],
        oldValue: 0,
        newValue: TORCH.id,
        chunk,
      });
      lights.update(camera);
    };

    lights.handleChunkLoaded(0, 0, chunk);
    lights.update(camera);
    expect(lights.registry.aliveCount).toBe(0);

    now += 16;
    place(3);
    expect(lights.registry.aliveCount).toBe(1);

    // A third change inside the window waits, still pending.
    now += 16;
    place(5);
    expect(lights.registry.aliveCount).toBe(1);
    now += 16;
    place(7);
    expect(lights.registry.aliveCount).toBe(1);

    // The window closes: one scan brings in everything that changed.
    now += 250;
    lights.update(camera);
    expect(lights.registry.aliveCount).toBe(3);

    lights.dispose();
    clock.mockRestore();
  });
});

describe("block-light transfer (new model)", () => {
  const makeSample = () => ({
    color: [0, 0, 0] as [number, number, number],
    count: 0,
    claim: 0,
    windowFade: 1,
  });

  it("keeps the rim seamless and hands back exactly the flood outside", () => {
    const registry = new LightSourceRegistry(8);
    registry.add(pointLight({ range: 32, intensity: 1 }), 80, 4, 4);
    const grid = makeGrid(registry, { analyticRadius: 96 });
    grid.update(0, 0, 0, makeStats());
    const floodLevel = 0.6;
    const floodVisible = blockLightCurve(floodLevel);
    const combinedAt = (x: number) => {
      const sample = makeSample();
      grid.sampleIrradiance([x, 4, 4], sample);
      const remainder = blockLightFloodRemainder({
        scaledClaim: sample.claim,
        floodLevel,
        windowFade: sample.windowFade,
      });
      const lum =
        0.2126 * sample.color[0] +
        0.7152 * sample.color[1] +
        0.0722 * sample.color[2];
      return lum + remainder * floodVisible;
    };
    // The hard window boundary, and the pure-flood far side.
    expect(Math.abs(combinedAt(95.9) - combinedAt(96.1))).toBeLessThan(0.02);
    expect(combinedAt(100)).toBeCloseTo(floodVisible, 6);
    // And the analytic light never rises moving away from its source.
    const line = [80, 84, 88, 92, 95.9];
    const combined = line.map(combinedAt);
    for (let n = 1; n < combined.length; n++)
      expect(combined[n]).toBeLessThanOrEqual(combined[n - 1] + 1e-9);
  });

  it("decays geometrically per flood level, so a coloured light keeps its hue", () => {
    // Glowberry R12 G7 B2: the G/R ratio stays put while both channels live.
    const ratioAt = (d: number) =>
      blockLightCurve((7 - d) / 15) / blockLightCurve((12 - d) / 15);
    // Modelled in the plan: G/R .35, .31, .25 at d = 0, 2, 4 (legacy .59,
    // .37, .14) — the hue walk is roughly halved.
    expect(ratioAt(2) / ratioAt(0)).toBeGreaterThan(0.85);
    expect(ratioAt(4) / ratioAt(0)).toBeGreaterThan(0.65);
    // The legacy smoothstep flood walked the hue more than 1.6 times as far.
    const smooth = (l: number) => l * l * (3 - 2 * l);
    const legacyWalk =
      smooth(3 / 15) / smooth(8 / 15) / (smooth(7 / 15) / smooth(12 / 15));
    expect(ratioAt(4) / ratioAt(0)).toBeGreaterThan(legacyWalk * 1.6);
    // Even steps: no plateau then cliff. Each pair of levels keeps a
    // similar share (0.64 at the top, 0.54 where the tail comes off).
    const levels = [15, 13, 11, 9, 7, 5].map((l) => blockLightCurve(l / 15));
    for (let n = 1; n < levels.length; n++) {
      expect(levels[n] / levels[n - 1]).toBeGreaterThan(0.5);
      expect(levels[n] / levels[n - 1]).toBeLessThan(0.7);
    }
    expect(blockLightCurve(0)).toBe(0);
    expect(blockLightCurve(1)).toBeCloseTo(1, 9);
  });

  it("gives the analytic kernel a hot core and the same zero at range", () => {
    expect(localLightFalloff(0, 12)).toBeGreaterThan(1.5);
    expect(localLightFalloff(12, 12)).toBe(0);
    let previous = Infinity;
    for (let d = 0; d < 12; d += 0.5) {
      const f = localLightFalloff(d, 12);
      expect(f).toBeLessThanOrEqual(previous);
      previous = f;
    }
  });
});

describe("temporal stability (lights never pop as the camera moves)", () => {
  const FRAME_MS = 16;

  // Six equal lamps around one 8-block cell, more than its four slots: the
  // corner of a lantern-lit room.
  const crowdCell = (registry: LightSourceRegistry) => {
    const spots: [number, number, number][] = [
      [1, 4, 1],
      [7, 4, 1],
      [1, 4, 7],
      [7, 4, 7],
      [4, 4, -5],
      [4, 4, 13],
    ];
    return spots.map(([x, y, z]) =>
      registry.add(pointLight({ range: 12, isStatic: true }), x, y, z),
    );
  };

  const walk = (
    grid: LightClusterGrid,
    fromX: number,
    toX: number,
    onFrame: (frame: number) => void,
  ) => {
    const stats = makeStats();
    let now = 0;
    const steps = Math.abs(toX - fromX) * 4;
    for (let n = 0; n <= steps; n++) {
      now += FRAME_MS;
      const x = fromX + ((toX - fromX) * n) / steps;
      grid.update(x, 4, 4, stats, now);
      onFrame(n);
    }
  };

  const fullWeightSet = (grid: LightClusterGrid) =>
    cellSlots(grid, 0, 0, 0)
      .filter((slot) => slot.weight === 255)
      .map((slot) => slot.index)
      .sort((a, b) => a - b)
      .join(",");

  it("keeps a crowded cell's lights while the camera walks past", () => {
    const registry = new LightSourceRegistry(16);
    crowdCell(registry);
    const grid = makeGrid(registry, { maxLightsPerCell: 4 });
    const seen = new Set<string>();
    walk(grid, -40, 40, () => seen.add(fullWeightSet(grid)));
    expect(seen.size).toBe(1);
    expect([...seen][0].split(",")).toHaveLength(4);
  });

  it("fades a light out of the selection instead of dropping it", () => {
    const registry = new LightSourceRegistry(8);
    const near = registry.add(
      pointLight({ range: 12, isStatic: true }),
      4,
      4,
      4,
    );
    registry.add(pointLight({ range: 12, isStatic: true }), 60, 4, 4);
    const nearIndex = registry.resolve(near);
    const weightOfNear = (grid: LightClusterGrid) =>
      cellSlots(grid, 0, 0, 0).find((slot) => slot.index === nearIndex)
        ?.weight ?? 0;

    const stable = makeGrid(registry, { maxClusteredLights: 1 });
    let previous = -1;
    let largestStep = 0;
    let sawPartial = false;
    walk(stable, -10, 90, () => {
      const weight = weightOfNear(stable);
      if (previous >= 0) {
        largestStep = Math.max(largestStep, Math.abs(weight - previous));
      }
      if (weight > 0 && weight < 255) sawPartial = true;
      previous = weight;
    });
    expect(sawPartial).toBe(true);
    // A 320 ms fade at 16 ms frames, smoothstepped: well under a fifth of
    // the range in any one frame — never 255 to 0.
    expect(largestStep).toBeLessThan(40);
  });

  it("crossfades the lights a cell sheds when the resolution gate engages", () => {
    const registry = new LightSourceRegistry(16);
    crowdCell(registry);
    const grid = makeGrid(registry, {
      maxLightsPerCell: 4,
      highResolutionLightsPerCell: 2,
    });
    const stats = makeStats();
    let now = 0;
    const frame = () => grid.update(4, 4, 4, stats, (now += FRAME_MS));
    frame();
    expect(cellSlots(grid, 0, 0, 0)).toHaveLength(4);

    const sample = {
      color: [0, 0, 0] as [number, number, number],
      count: 0,
      claim: 0,
      windowFade: 1,
    };
    const claimAt = () => {
      grid.sampleIrradiance([4, 4, 4], sample);
      return sample.claim;
    };
    let previousClaim = claimAt();
    const fullClaim = previousClaim;

    // A Retina buffer, well past the gate's hysteresis band.
    grid.setRenderPixels(5_000_000);
    frame();
    const shedding = cellSlots(grid, 0, 0, 0);
    expect(shedding.filter((slot) => slot.weight === 255)).toHaveLength(2);
    expect(shedding.filter((slot) => slot.weight < 255)).toHaveLength(2);
    let largestClaimStep = 0;
    for (let n = 0; n < 40; n++) {
      frame();
      const claim = claimAt();
      largestClaimStep = Math.max(
        largestClaimStep,
        Math.abs(claim - previousClaim),
      );
      previousClaim = claim;
    }
    expect(cellSlots(grid, 0, 0, 0)).toHaveLength(2);
    expect(largestClaimStep).toBeLessThan(fullClaim * 0.15);

    // Hovering just under the threshold does not flip it back.
    grid.setRenderPixels(2_000_000);
    frame();
    expect(grid.isHighResolutionGate).toBe(true);
    grid.setRenderPixels(1_000_000);
    frame();
    expect(grid.isHighResolutionGate).toBe(false);
  });

  it("carries a moving light into new cells without fading it in", () => {
    // A held torch walks with its holder: the cells it reaches must light
    // at once, or its leading edge would lag a fade behind it.
    const registry = new LightSourceRegistry(8);
    const held = registry.add(pointLight({ range: 6 }), 4, 4, 4);
    const heldIndex = registry.resolve(held);
    const grid = makeGrid(registry);
    const stats = makeStats();
    let now = 0;
    grid.update(0, 4, 0, stats, (now += FRAME_MS));
    for (let x = 4; x <= 40; x += 1) {
      registry.setPosition(held, x, 4, 4);
      grid.update(0, 4, 0, stats, (now += FRAME_MS));
      const cellX = Math.floor(x / 8);
      const slot = cellSlots(grid, cellX, 0, 0).find(
        (entry) => entry.index === heldIndex,
      );
      expect(slot?.weight).toBe(255);
    }
  });

  it("never steps the window rim when the window scrolls a cell", () => {
    const registry = new LightSourceRegistry(8);
    registry.add(pointLight({ range: 32 }), 80, 4, 4);
    const sample = {
      color: [0, 0, 0] as [number, number, number],
      count: 0,
      claim: 0,
      windowFade: 1,
    };
    const grid = makeGrid(registry, { analyticRadius: 96 });
    const stats = makeStats();
    let previous = -1;
    let largest = 0;
    // A quarter block per frame, across the camera-cell boundary at x=8,
    // sampling a point in the rim band.
    for (let x = 4; x <= 12; x += 0.25) {
      grid.update(x, 4, 4, stats);
      grid.sampleIrradiance([88, 4, 4], sample);
      if (previous >= 0) {
        largest = Math.max(largest, Math.abs(sample.windowFade - previous));
      }
      previous = sample.windowFade;
    }
    // The rim moves with the camera, not with the window's cells: a quarter
    // block of travel moves it at most a quarter block of the 16-block band.
    expect(largest).toBeLessThanOrEqual(0.25 / 16 + 1e-9);
  });
});

describe("cell texels as the window scrolls", () => {
  it("leaves no texel behind that a later pass would hand to another light", () => {
    // Walking the window across a lit field: every nonzero slot, steady or
    // fading out, must be one this layer wrote for a cell the light really
    // reaches.
    const registry = new LightSourceRegistry(64);
    for (let i = 0; i < 24; i++) {
      registry.add(
        pointLight({ range: 10 + (i % 4) * 4, isStatic: true }),
        (i % 6) * 9 - 20,
        4,
        Math.floor(i / 6) * 9 - 10,
      );
    }
    const grid = makeGrid(registry, { maxLightsPerCell: 4 });
    const stats = makeStats();
    const internals = grid as unknown as {
      gridData: Uint16Array;
    } & GridInternals;
    const assertEveryTexelReaches = () => {
      const { positions, ranges } = registry;
      const origin = grid.uniforms.gridOrigin.value;
      const originCell = [origin.x / 8, origin.y / 8, origin.z / 8];
      for (let rx = 0; rx < 24; rx++) {
        for (let ry = 0; ry < 12; ry++) {
          for (let rz = 0; rz < 24; rz++) {
            const cx = originCell[0] + rx;
            const cy = originCell[1] + ry;
            const cz = originCell[2] + rz;
            for (const slot of cellSlots(grid, cx, cy, cz)) {
              const i = slot.index;
              const dx = Math.max(
                cx * 8 - positions[i * 3],
                0,
                positions[i * 3] - cx * 8 - 8,
              );
              const dy = Math.max(
                cy * 8 - positions[i * 3 + 1],
                0,
                positions[i * 3 + 1] - cy * 8 - 8,
              );
              const dz = Math.max(
                cz * 8 - positions[i * 3 + 2],
                0,
                positions[i * 3 + 2] - cz * 8 - 8,
              );
              expect(Math.hypot(dx, dy, dz)).toBeLessThan(ranges[i] + 1e-6);
            }
          }
        }
      }
      expect(internals.gridData.length).toBeGreaterThan(0);
    };
    let now = 0;
    const walk = (fromX: number, toX: number) => {
      for (let x = fromX; x <= toX; x += 2) {
        grid.update(x, 4, 0, stats, (now += 16));
      }
    };
    walk(-60, 0);
    assertEveryTexelReaches();
    walk(0, 60);
    assertEveryTexelReaches();
    walk(60, 120);
    assertEveryTexelReaches();
  });
});

describe("toroidal cell storage", () => {
  it("finds the packed slots from the shader's integer lookup, anywhere", () => {
    // localLightCell: in-window cell + the origin's storage offset, wrapped
    // once. It must land on the storage cell the packer wrote for the same
    // world cell, at negative coordinates and after the window scrolls.
    const registry = new LightSourceRegistry(8);
    const spots: Vec3Tuple[] = [
      [-205.5, -3.5, -77.25],
      [-199.5, 12.25, -90.5],
      [-212.75, 4.5, -70.5],
    ];
    for (const [x, y, z] of spots) {
      registry.add(pointLight({ range: 6, isStatic: true }), x, y, z);
    }
    const grid = makeGrid(registry);
    const stats = makeStats();
    const sample = {
      color: [0, 0, 0] as [number, number, number],
      count: 0,
      claim: 0,
      windowFade: 1,
    };
    for (const camera of [
      [-190, 2, -60],
      [-205, 4, -80],
      [-230, -10, -95],
    ] as Vec3Tuple[]) {
      grid.update(camera[0], camera[1], camera[2], stats);
      for (const [x, y, z] of spots) {
        grid.sampleIrradiance([x + 0.5, y, z], sample);
        expect(sample.count).toBeGreaterThan(0);
        expect(sample.claim).toBeGreaterThan(0);
      }
    }
  });
});

type Vec3Tuple = [number, number, number];

describe("SectionTracker proxy identity", () => {
  it("keeps a rescanned proxy's handle when nothing about it changed", () => {
    const registry = new LightSourceRegistry(64);
    const tracker = new SectionTracker(registry, CHUNK_SIZE, MAX_HEIGHT, 2);
    const table = makeTable();
    const chunk = makeChunk(0, 0);
    // A dense lava field in one corner: aggregated into proxies.
    for (let x = 0; x < 6; x++) {
      for (let z = 0; z < 6; z++) setVoxel(chunk, x, 2, z, LAVA.id);
    }
    const key = tracker.sectionKey(0, 0, 0);
    tracker.rescanSection(key, chunk, 0, table);
    const handles = () =>
      [...registry.aliveIndices.slice(0, registry.aliveCount)]
        .map((i) => registry.handleAt(i))
        .sort((a, b) => a - b);
    const before = handles();
    expect(before.length).toBeGreaterThan(0);

    // Re-arrived, unchanged: every proxy is the same light.
    tracker.rescanSection(key, chunk, 0, table);
    expect(handles()).toEqual(before);

    // An edit far from the field leaves its proxies alone too.
    setVoxel(chunk, 12, 2, 12, STONE.id);
    tracker.rescanSection(key, chunk, 0, table);
    expect(handles()).toEqual(before);
  });
});

describe("a dynamic light keeps a slot past the cell cap", () => {
  // A held torch is a dynamic light with no flood behind it: a cell whose
  // capped list leaves it out gets none of its light at all, a hard line on
  // the 8-block cell border. On a Retina buffer the high tier keeps two
  // lights a cell, so two placed torches were enough.
  const FRAME_MS = 16;
  const HELD: [number, number, number] = [4.3, 4.5, 4.3];
  // Placed torches shine red and the held one blue, so the held torch's
  // own light reads straight off the blue channel.
  const placedTorch = () =>
    pointLight({ isStatic: true, intensity: 1.1, range: 13, color: [1, 0, 0] });
  const heldTorch = () =>
    pointLight({ intensity: 1, range: 12, color: [0, 0, 1] });

  const settle = (placed: [number, number, number][], withHeld: boolean) => {
    const registry = new LightSourceRegistry(16);
    for (const [x, y, z] of placed) registry.add(placedTorch(), x, y, z);
    const held = withHeld ? registry.add(heldTorch(), ...HELD) : null;
    const grid = makeGrid(registry, {
      maxLightsPerCell: 4,
      highResolutionLightsPerCell: 2,
    });
    grid.setRenderPixels(5_000_000);
    const stats = makeStats();
    let now = 0;
    for (let n = 0; n < 40; n++) {
      grid.update(HELD[0], HELD[1] + 1, HELD[2], stats, (now += FRAME_MS));
    }
    return { grid, heldIndex: held === null ? -1 : registry.resolve(held) };
  };

  /** The held torch's own light on the floor at x. */
  const heldLightAlong = (placed: [number, number, number][]) => {
    const { grid } = settle(placed, true);
    return (x: number) => {
      const sample = {
        color: [0, 0, 0] as [number, number, number],
        count: 0,
        claim: 0,
        windowFade: 1,
      };
      grid.sampleIrradiance([x, 4.01, 4.5], sample);
      return sample.color[2];
    };
  };

  /** Its light along the floor must not care who else lights the cells. */
  const expectUncrowded = (placed: [number, number, number][]) => {
    const held = heldLightAlong(placed);
    const alone = heldLightAlong([]);
    for (const x of [2.5, 4.5, 7.5, 8.5, 9.5, 12.5]) {
      expect(alone(x)).toBeGreaterThan(0);
      expect(held(x), `held light at x=${x}`).toBeCloseTo(alone(x), 4);
    }
  };

  it("crosses into a cell two placed torches fill", () => {
    expectUncrowded([
      [12.5, 5.7, 2.5],
      [13.5, 5.7, 6.5],
    ]);
  });

  it("lights its own cell when placed torches share it", () => {
    // Inside one cell every light's falloff is 1, so a placed torch (1.1)
    // outranked the held one (1.0) however far away it stood.
    expectUncrowded([
      [1.5, 5.7, 1.5],
      [6.5, 5.7, 6.5],
    ]);
  });

  it("takes an extra slot instead of evicting a placed light", () => {
    const placed: [number, number, number][] = [
      [12.5, 5.7, 2.5],
      [13.5, 5.7, 6.5],
    ];
    const { grid, heldIndex } = settle(placed, true);
    const slots = cellSlots(grid, 1, 0, 0);
    expect(slots).toHaveLength(3);
    expect(slots.every((slot) => slot.weight === 255)).toBe(true);
    expect(slots.map((slot) => slot.index)).toContain(heldIndex);

    // Static lights alone still keep the cap.
    const alone = settle(placed.concat([[10.5, 5.7, 1.5]]), false).grid;
    expect(
      cellSlots(alone, 1, 0, 0).filter((slot) => slot.weight === 255),
    ).toHaveLength(2);
  });
});

describe("high-resolution buffers", () => {
  it("keep the tier's lights per cell by default, so no lamp is shed at a cell edge", () => {
    // Three lamps sharing cells, as on a lit floor: at the old high-res cap
    // of 2 one of them dropped back to its flood in some cells and drew a
    // straight line along the cell edge on every Retina screen.
    const registry = new LightSourceRegistry(16);
    for (const [x, z] of [
      [186.5, 2.5],
      [188.5, 8.5],
      [190.5, 2.5],
    ]) {
      registry.add(pointLight({ range: 12, isStatic: true }), x, 64.5, z);
    }
    const grid = makeGrid(registry, { maxLightsPerCell: 4 });
    grid.setRenderPixels(5_000_000);
    grid.update(188, 70, 5, makeStats(), 0);
    expect(grid.isHighResolutionGate).toBe(true);
    for (const [cellX, cellZ] of [
      [23, 0],
      [24, 0],
      [23, 1],
      [24, 1],
    ]) {
      expect(cellSlots(grid, cellX, 8, cellZ)).toHaveLength(3);
    }
  });
});

describe("a cell's overflow lights what its slots cannot", () => {
  const FRAME_MS = 16;
  const sampleAt = (
    grid: LightClusterGrid,
    x: number,
    y: number,
    z: number,
  ) => {
    const sample = {
      color: [0, 0, 0] as [number, number, number],
      count: 0,
      claim: 0,
      windowFade: 1,
    };
    grid.sampleIrradiance([x, y, z], sample);
    return sample;
  };
  const luma = ([r, g, b]: [number, number, number]) =>
    0.2126 * r + 0.7152 * g + 0.0722 * b;

  it("lights both sides of a cell edge alike when a cell has to drop a lamp", () => {
    // The floor from the 16 Oct report: three lamps, two slots a cell. The
    // cell past x=192 slots lamps 1 and 2 and dropped lamp 0, which then
    // fell back to its flood: a straight line along x=192.
    const registry = new LightSourceRegistry(8);
    for (const [x, z] of [
      [186.5, 2.5],
      [188.5, 8.5],
      [190.5, 2.5],
    ]) {
      registry.add(pointLight({ range: 12, isStatic: true }), x, 64.5, z);
    }
    const grid = makeGrid(registry, { maxLightsPerCell: 2 });
    grid.update(188, 70, 5, makeStats(), 0);
    expect(cellSlotIndices(grid, 24, 8, 0)).toHaveLength(2);
    for (const z of [1.5, 4.5, 7.5]) {
      const west = sampleAt(grid, 191.999, 64.01, z);
      const east = sampleAt(grid, 192.001, 64.01, z);
      expect(luma(east.color)).toBeCloseTo(luma(west.color), 2);
      expect(east.claim).toBeCloseTo(west.claim, 2);
    }
  });

  it("fades a newly placed light in where it overflows instead of popping", () => {
    const registry = new LightSourceRegistry(8);
    registry.add(
      pointLight({ range: 12, isStatic: true, intensity: 3 }),
      4,
      4,
      4,
    );
    registry.add(
      pointLight({ range: 12, isStatic: true, intensity: 3 }),
      5,
      4,
      4,
    );
    const grid = makeGrid(registry, { maxLightsPerCell: 2 });
    let now = 0;
    const stats = makeStats();
    grid.update(4, 4, 4, stats, now);
    for (let n = 0; n < 40; n++) grid.update(4, 4, 4, stats, (now += FRAME_MS));
    const before = luma(sampleAt(grid, 6, 4, 4).color);

    // Weaker than both, so the cell's two slots stay theirs: the new lamp
    // only ever lights this cell through the overflow.
    registry.add(
      pointLight({ range: 12, isStatic: true, intensity: 1 }),
      6,
      4,
      6,
    );
    grid.update(4, 4, 4, stats, (now += FRAME_MS));
    const added = luma(sampleAt(grid, 6, 4, 4).color) - before;
    let previous = added;
    for (let n = 0; n < 40; n++) {
      grid.update(4, 4, 4, stats, (now += FRAME_MS));
      const current = luma(sampleAt(grid, 6, 4, 4).color) - before;
      expect(current).toBeGreaterThanOrEqual(previous - 1e-9);
      previous = current;
    }
    expect(added).toBeLessThan(0.2 * previous);
    expect(previous).toBeGreaterThan(0);
  });

  it("hands a light from its slot to the overflow without a dip", () => {
    const registry = new LightSourceRegistry(8);
    registry.add(
      pointLight({ range: 12, isStatic: true, intensity: 2 }),
      4,
      4,
      4,
    );
    const grid = makeGrid(registry, { maxLightsPerCell: 1 });
    let now = 0;
    const stats = makeStats();
    grid.update(4, 4, 4, stats, now);
    for (let n = 0; n < 40; n++) grid.update(4, 4, 4, stats, (now += FRAME_MS));
    const alone = luma(sampleAt(grid, 6, 4, 4).color);

    // A brighter lamp on the same spot takes the cell's one slot; the first
    // lamp's slot fades out while the overflow takes it up.
    registry.add(
      pointLight({ range: 12, isStatic: true, intensity: 4 }),
      4,
      4,
      4,
    );
    for (let n = 0; n < 40; n++) {
      grid.update(4, 4, 4, stats, (now += FRAME_MS));
      expect(luma(sampleAt(grid, 6, 4, 4).color)).toBeGreaterThanOrEqual(
        alone - 1e-6,
      );
    }
    expect(luma(sampleAt(grid, 6, 4, 4).color)).toBeCloseTo(3 * alone, 4);
  });
});
