import {
  BoxGeometry,
  Group,
  Mesh,
  Object3D,
  PerspectiveCamera,
  Scene,
  Vector3,
  Vector4,
  WebGLCoordinateSystem,
  WebGPUCoordinateSystem,
  type WebGPURenderer,
} from "three/webgpu";
import { describe, expect, it, vi } from "vitest";

import { slotStandIn } from "../shading/uniforms";

import { LightClusterGrid } from "./clustering";
import { LightSourceRegistry } from "./registry";
import {
  deriveEmissiveAnchor,
  BlockProfileTable,
  SectionTracker,
} from "./scan";
import {
  linearizeShadowDepth,
  orientPointFaceCamera,
  orientSpotCamera,
  POINT_FACE_GUARD_TAN_HALF,
  projectPointLightFragment,
} from "./shadow-atlas";
import { ShadowFrameLedger } from "./shadow-ledger";
import { FIXTURE_SHADOW_NEAR, LocalShadowScheduler } from "./shadow-scheduler";
import { LocalLightDescriptor, LocalLightStats } from "./types";

import { LocalLights } from "./index";

// Some tests here are long synchronous simulations, seconds of CPU on a busy
// host. Vitest fails a synchronous test that overruns its timeout (vitest 1
// let it pass), so this file gets a budget that fits them.
vi.setConfig({ testTimeout: 60_000 });

/** A face's cell clear draws the clear quad (`ScissoredDepthClear`). */
const isCellClear = (scene: unknown) =>
  (scene as { material?: { name?: string } }).material?.name ===
  "voxelize-scissored-depth-clear";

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

const shadowLight = (
  overrides: Partial<LocalLightDescriptor> = {},
): LocalLightDescriptor => ({
  shape: "point",
  color: [1, 0.8, 0.5],
  intensity: 1,
  range: 12,
  isStatic: true,
  shadowPolicy: "shadowMap",
  ...overrides,
});

const makeScheduler = (
  registry: LightSourceRegistry,
  maxShadowedLights = 2,
  options: { now?: () => number } = {},
) =>
  new LocalShadowScheduler(registry, {
    maxShadowedLights,
    shadowAtlasSize: 2048,
    shadowSlotSize: 256,
    shadowEvictionHysteresis: { ratio: 1.25, frames: 5 },
    shadowFadeMs: 320,
    ...options,
  });

const indexOf = (registry: LightSourceRegistry, handle: number) =>
  registry.resolve(handle);

const selectionOf = (registry: LightSourceRegistry, handles: number[]) => {
  const selected = new Uint32Array(handles.length);
  handles.forEach((handle, n) => {
    selected[n] = registry.resolve(handle);
  });
  return selected;
};

describe("ShadowFrameLedger", () => {
  it("grants CSM everything when local lights are inactive (invariant 6)", () => {
    const ledger = new ShadowFrameLedger();
    // Even a budget far below the CSM costs never denies CSM while no
    // local consumer is active — low/potato tiers keep sun shadows whole.
    for (let frame = 0; frame < 10; frame++) {
      ledger.beginFrame(4);
      ledger.chargeCsmNear(4);
      expect(ledger.requestCsmFar(6)).toBe(true);
    }
    expect(ledger.frameStats.csmFarDenied).toBe(0);
    expect(ledger.frameStats.csmFarForced).toBe(0);
  });

  it("defers a far cascade while dynamic faces reserve, then force-grants", () => {
    const ledger = new ShadowFrameLedger(2);
    const denials: boolean[] = [];
    for (let frame = 0; frame < 4; frame++) {
      ledger.beginFrame(12);
      // A held light reserves 6 face units before CSM renders.
      expect(ledger.reserveDynamic(6)).toBe(6);
      ledger.chargeCsmNear(4);
      // 4 used + 6 far > 12 - 6 reserved: denied twice, forced on the 3rd.
      denials.push(ledger.requestCsmFar(6));
      // Locals consume their reservation regardless.
      expect(ledger.requestLocal("dynamic", 6)).toBe(true);
    }
    expect(denials).toEqual([false, false, true, false]);
  });

  it("gives static faces only unreserved budget and dynamic its reservation", () => {
    const ledger = new ShadowFrameLedger();
    ledger.beginFrame(12);
    expect(ledger.reserveDynamic(4)).toBe(4);
    ledger.chargeCsmNear(4);
    // 4 used, 4 reserved: static may spend the remaining free 4 only.
    expect(ledger.requestLocal("static", 4)).toBe(true);
    expect(ledger.requestLocal("static", 1)).toBe(false);
    // The reservation still honors dynamic faces.
    expect(ledger.requestLocal("dynamic", 4)).toBe(true);
    expect(ledger.requestLocal("dynamic", 1)).toBe(false);
    expect(ledger.frameStats.localDynamicUnits).toBe(4);
    expect(ledger.frameStats.localStaticUnits).toBe(4);
  });
});

describe("shadow face camera math", () => {
  const camera = new PerspectiveCamera();
  const scratch = new Vector4();

  const projectThroughCamera = (point: Vector3) => {
    scratch.set(point.x, point.y, point.z, 1);
    scratch.applyMatrix4(camera.matrixWorldInverse);
    const viewZ = scratch.z;
    scratch.applyMatrix4(camera.projectionMatrix);
    return {
      u: (scratch.x / scratch.w) * 0.5 + 0.5,
      v: (scratch.y / scratch.w) * 0.5 + 0.5,
      // Hardware depth as the camera's convention stores it: WebGL maps
      // clip depth -1..1 to 0..1, WebGPU's clip depth already is it.
      depth01:
        camera.coordinateSystem === WebGPUCoordinateSystem
          ? scratch.z / scratch.w
          : (scratch.z / scratch.w) * 0.5 + 0.5,
      viewZ,
    };
  };

  it("reconstructs every point-light cube face exactly like the camera", () => {
    const light = new Vector3(100.5, 60.7, -40.5);
    const near = 0.25;
    const far = 14;
    // Deterministic pseudo-random sample points around the light.
    let seed = 42;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    let tested = 0;
    for (let n = 0; n < 500; n++) {
      const point = new Vector3(
        light.x + (random() * 2 - 1) * far,
        light.y + (random() * 2 - 1) * far,
        light.z + (random() * 2 - 1) * far,
      );
      const analytic = projectPointLightFragment(
        light.x,
        light.y,
        light.z,
        point.x,
        point.y,
        point.z,
        POINT_FACE_GUARD_TAN_HALF,
      );
      if (!analytic || analytic.w < near * 1.5 || analytic.w > far * 0.98) {
        continue;
      }
      // Skip points hugging a face boundary, where float noise may flip the
      // chosen face (both faces contain them thanks to the guard band).
      if (
        Math.min(analytic.u, 1 - analytic.u) < 0.01 ||
        Math.min(analytic.v, 1 - analytic.v) < 0.01
      ) {
        continue;
      }
      orientPointFaceCamera(camera, {
        light: [light.x, light.y, light.z],
        face: analytic.face,
        tanHalf: POINT_FACE_GUARD_TAN_HALF,
        near,
        far,
      });
      const viaCamera = projectThroughCamera(point);
      expect(viaCamera.u).toBeCloseTo(analytic.u, 4);
      expect(viaCamera.v).toBeCloseTo(analytic.v, 4);
      // The stored hardware depth linearizes back to the axis distance the
      // shader compares against.
      const linear = linearizeShadowDepth(viaCamera.depth01, near, far);
      expect(linear).toBeCloseTo(analytic.w, 3);
      tested++;
    }
    expect(tested).toBeGreaterThan(150);
  });

  it("stores a depth the shader reads back under WebGPU's clip convention", () => {
    const light = new Vector3(4.5, 7.2, 3.5);
    const near = 0.05;
    const far = 13;
    camera.coordinateSystem = WebGPUCoordinateSystem;
    try {
      for (const distance of [0.3, 1, 2.5, 6, 12]) {
        // Straight down the -z face's axis (face 5: forward -z).
        const point = new Vector3(light.x, light.y, light.z - distance);
        const analytic = projectPointLightFragment(
          light.x,
          light.y,
          light.z,
          point.x,
          point.y,
          point.z,
          POINT_FACE_GUARD_TAN_HALF,
        )!;
        orientPointFaceCamera(camera, {
          light: [light.x, light.y, light.z],
          face: analytic.face,
          tanHalf: POINT_FACE_GUARD_TAN_HALF,
          near,
          far,
        });
        const viaCamera = projectThroughCamera(point);
        expect(viaCamera.depth01).toBeGreaterThanOrEqual(0);
        expect(viaCamera.depth01).toBeLessThanOrEqual(1);
        expect(linearizeShadowDepth(viaCamera.depth01, near, far)).toBeCloseTo(
          distance,
          3,
        );
      }
    } finally {
      camera.coordinateSystem = WebGLCoordinateSystem;
    }
  });

  it("reconstructs the spot basis exactly like the camera", () => {
    const light = new Vector3(10, 50, 10);
    const near = 0.25;
    const far = 20;
    const direction = new Vector3(0.3, -0.8, 0.52).normalize();
    const cosOuter = Math.cos((70 * Math.PI) / 360);
    const tanHalf = (Math.sqrt(1 - cosOuter * cosOuter) / cosOuter) * 1.05;

    orientSpotCamera(camera, {
      light: [light.x, light.y, light.z],
      direction: [direction.x, direction.y, direction.z],
      tanHalf,
      near,
      far,
    });

    // Mirror of the GLSL spot reconstruction.
    const upRef =
      Math.abs(direction.y) > 0.99
        ? new Vector3(0, 0, 1)
        : new Vector3(0, 1, 0);
    const right = new Vector3().crossVectors(direction, upRef).normalize();
    const up = new Vector3().crossVectors(right, direction);

    const point = light
      .clone()
      .addScaledVector(direction, 9)
      .addScaledVector(right, 2.5)
      .addScaledVector(up, -1.75);
    const rel = point.clone().sub(light);
    const w = rel.dot(direction);
    const ndcU = rel.dot(right) / (w * tanHalf);
    const ndcV = rel.dot(up) / (w * tanHalf);

    const viaCamera = projectThroughCamera(point);
    expect(viaCamera.u).toBeCloseTo(ndcU * 0.5 + 0.5, 4);
    expect(viaCamera.v).toBeCloseTo(ndcV * 0.5 + 0.5, 4);
    expect(linearizeShadowDepth(viaCamera.depth01, near, far)).toBeCloseTo(
      w,
      3,
    );
  });
});

describe("LocalShadowScheduler", () => {
  it("assigns slots to shadow-requesting clustered lights only", () => {
    const registry = new LightSourceRegistry(16);
    const scheduler = makeScheduler(registry);
    const stats = makeStats();

    const shadowed = registry.add(shadowLight(), 4, 60, 4);
    const plain = registry.add(
      shadowLight({ shadowPolicy: "voxelMask" }),
      8,
      60,
      8,
    );

    const selection = selectionOf(registry, [shadowed, plain]);
    scheduler.update(selection, 2, 0, 60, 0, stats);

    expect(stats.shadowed).toBe(1);
    expect(
      scheduler.recordForIndex(indexOf(registry, shadowed)),
    ).not.toBeNull();
    expect(scheduler.recordForIndex(indexOf(registry, plain))).toBeNull();
  });

  it("starts a fixture-shadowed light's faces at the fixture near plane, only while fixture shadows are on", () => {
    const registry = new LightSourceRegistry(16);
    const scheduler = makeScheduler(registry);
    const stats = makeStats();
    const lantern = registry.add(shadowLight({ fixtureShadow: true }), 4, 60, 4);
    const torch = registry.add(shadowLight(), 8, 60, 8);
    const selection = selectionOf(registry, [lantern, torch]);
    scheduler.update(selection, 2, 0, 60, 0, stats);
    const nearOf = (handle: number) =>
      scheduler.recordForIndex(indexOf(registry, handle))?.near;
    // Off (the default): every light starts half a block out.
    expect(nearOf(lantern)).toBe(0.5);
    expect(nearOf(torch)).toBe(0.5);
    scheduler.setFixtureShadows(true);
    expect(nearOf(lantern)).toBe(FIXTURE_SHADOW_NEAR);
    expect(nearOf(torch)).toBe(0.5);
    scheduler.setFixtureShadows(false);
    expect(nearOf(lantern)).toBe(0.5);
  });

  it("releases a slot when its light dies or leaves the clustered set", () => {
    const registry = new LightSourceRegistry(16);
    const scheduler = makeScheduler(registry);
    const stats = makeStats();

    const a = registry.add(shadowLight(), 4, 60, 4);
    scheduler.update(selectionOf(registry, [a]), 1, 0, 60, 0, stats);
    expect(stats.shadowed).toBe(1);

    // Out of the clustered set: released.
    scheduler.update(selectionOf(registry, []), 0, 0, 60, 0, stats);
    expect(stats.shadowed).toBe(0);

    // Back in, then removed from the registry entirely.
    scheduler.update(selectionOf(registry, [a]), 1, 0, 60, 0, stats);
    expect(stats.shadowed).toBe(1);
    const index = indexOf(registry, a);
    registry.remove(a);
    const stale = new Uint32Array([index]);
    scheduler.update(stale, 0, 0, 60, 0, stats);
    expect(stats.shadowed).toBe(0);
  });

  it("evicts only after the challenger sustains its lead (hysteresis)", () => {
    const registry = new LightSourceRegistry(16);
    const scheduler = makeScheduler(registry, 1);
    const stats = makeStats();

    // Holder: modest light near the camera. Challenger: far brighter.
    const holder = registry.add(shadowLight({ intensity: 1 }), 6, 60, 0);
    scheduler.update(selectionOf(registry, [holder]), 1, 0, 60, 0, stats);
    expect(scheduler.recordForIndex(indexOf(registry, holder))).not.toBeNull();

    const challenger = registry.add(shadowLight({ intensity: 10 }), 0, 60, 6);
    const selection = selectionOf(registry, [holder, challenger]);

    // Four frames of sustained challenge: still held (frames = 5).
    for (let n = 0; n < 4; n++) {
      scheduler.update(selection, 2, 0, 60, 0, stats);
      expect(
        scheduler.recordForIndex(indexOf(registry, holder)),
      ).not.toBeNull();
    }
    // Fifth frame: swap. The holder's faces never rendered, so it has no
    // shadow to fade out and hands the slot over within the same update.
    scheduler.update(selection, 2, 0, 60, 0, stats);
    expect(scheduler.recordForIndex(indexOf(registry, holder))).toBeNull();
    expect(
      scheduler.recordForIndex(indexOf(registry, challenger)),
    ).not.toBeNull();
    expect(stats.atlasEvictions).toBe(1);
  });

  it("fades a shadow in once its faces exist and out before handing it over", () => {
    const registry = new LightSourceRegistry(16);
    let clock = 0;
    const scheduler = makeScheduler(registry, 1, { now: () => clock });
    const stats = makeStats();
    const frame = (selection: Uint32Array, count: number) => {
      clock += 16;
      scheduler.update(selection, count, 0, 60, 0, stats);
    };
    const anyScheduler = scheduler as unknown as {
      slots: { staticPending: number; staticMask: number }[];
    };
    const weightOf = (handle: number) =>
      scheduler.recordForIndex(indexOf(registry, handle))?.weight ?? -1;

    const holder = registry.add(shadowLight({ intensity: 1 }), 6, 60, 0);
    const alone = selectionOf(registry, [holder]);
    frame(alone, 1);
    // No faces yet: nothing to show, and the weight waits for them.
    expect(weightOf(holder)).toBe(0);
    frame(alone, 1);
    expect(weightOf(holder)).toBe(0);
    // Faces land: the shadow fades in over shadowFadeMs, never at once.
    anyScheduler.slots[0].staticPending = 0;
    anyScheduler.slots[0].staticMask = 0b111111;
    frame(alone, 1);
    expect(weightOf(holder)).toBeGreaterThan(0);
    expect(weightOf(holder)).toBeLessThan(0.1);
    for (let n = 0; n < 30; n++) frame(alone, 1);
    expect(weightOf(holder)).toBe(1);

    // A much brighter challenger wins after the hysteresis frames, but the
    // holder keeps its slot while its shadow fades out.
    const challenger = registry.add(shadowLight({ intensity: 10 }), 0, 60, 6);
    const both = selectionOf(registry, [holder, challenger]);
    for (let n = 0; n < 5; n++) frame(both, 2);
    const fading = weightOf(holder);
    expect(fading).toBeGreaterThan(0.8);
    expect(fading).toBeLessThan(1);
    expect(stats.atlasEvictions).toBe(0);
    let previous = fading;
    for (let n = 0; n < 40 && weightOf(holder) >= 0; n++) {
      frame(both, 2);
      const weight = weightOf(holder);
      if (weight >= 0) {
        expect(weight).toBeLessThanOrEqual(previous);
        // One frame never removes more than a frame's share of the shadow.
        expect(previous - weight).toBeLessThan(0.06);
        previous = weight;
      }
    }
    // Handed over once gone: the challenger starts from zero.
    expect(scheduler.recordForIndex(indexOf(registry, holder))).toBeNull();
    expect(weightOf(challenger)).toBe(0);
    expect(stats.atlasEvictions).toBe(1);
  });

  it("keeps sampling a light's last map while an invalidated face re-renders", () => {
    // A remesh inside a torch's range re-renders its faces; until each one
    // lands the old map keeps its shadows. Blanking it lit every shadowed
    // corner until the budgeted FIFO caught up: a flash per nearby remesh.
    const registry = new LightSourceRegistry(16);
    const scheduler = makeScheduler(registry, 1);
    const light = registry.add(shadowLight({ range: 10 }), 0, 60, 0);
    scheduler.update(selectionOf(registry, [light]), 1, 0, 60, 0, makeStats());
    const anyScheduler = scheduler as unknown as {
      slots: { staticPending: number; staticMask: number }[];
    };
    anyScheduler.slots[0].staticPending = 0;
    anyScheduler.slots[0].staticMask = 0b111111;
    scheduler.notifyChunkMeshed({
      minX: 0,
      minZ: 0,
      maxX: 16,
      maxZ: 16,
      maxHeight: 256,
    });
    expect(anyScheduler.slots[0].staticPending).toBe(0b111111);
    expect(scheduler.recordForIndex(indexOf(registry, light))?.staticMask).toBe(
      0b111111,
    );
  });

  it("invalidates cached maps only for edits inside a light's range", () => {
    const registry = new LightSourceRegistry(16);
    const scheduler = makeScheduler(registry);
    const stats = makeStats();

    const light = registry.add(shadowLight({ range: 10 }), 0, 60, 0);
    scheduler.update(selectionOf(registry, [light]), 1, 0, 60, 0, stats);

    // Drain the initial static queue by hand so the cache reads as warm.
    const anyScheduler = scheduler as unknown as {
      slots: { staticPending: number; staticMask: number }[];
    };
    anyScheduler.slots[0].staticPending = 0;
    anyScheduler.slots[0].staticMask = 0b111111;

    scheduler.notifyBlockEdit(100, 60, 100); // far outside range
    expect(anyScheduler.slots[0].staticPending).toBe(0);

    scheduler.notifyBlockEdit(4, 62, -3); // inside range
    expect(anyScheduler.slots[0].staticPending).not.toBe(0);
    expect(stats.shadowInvalidations ?? 0).toBe(0); // stats update next frame

    // The region API behaves identically.
    anyScheduler.slots[0].staticPending = 0;
    scheduler.invalidateRegion({ min: [50, 0, 50], max: [60, 100, 60] }); // outside
    expect(anyScheduler.slots[0].staticPending).toBe(0);
    scheduler.invalidateRegion({ min: [-2, 59, -2], max: [2, 61, 2] }); // overlapping
    expect(anyScheduler.slots[0].staticPending).not.toBe(0);
  });

  it("skips faces buried in opaque mounts, keeping the rest", () => {
    const registry = new LightSourceRegistry(16);
    const scheduler = makeScheduler(registry);
    const stats = makeStats();

    // Wall torch: the wall fills the -X neighbor; the floor the -Y one.
    scheduler.getIsOpaqueAt = (vx, vy, vz) =>
      (vx === 3 && vy === 60 && vz === 4) ||
      (vx === 4 && vy === 59 && vz === 4);

    const light = registry.add(shadowLight(), 4.5, 60.6, 4.5);
    scheduler.update(selectionOf(registry, [light]), 1, 0, 60, 0, stats);

    const record = scheduler.recordForIndex(indexOf(registry, light));
    expect(record).not.toBeNull();
    const anyScheduler = scheduler as unknown as {
      slots: { allowedMask: number }[];
    };
    // Faces: 0 +X, 1 -X (wall), 2 +Y, 3 -Y (floor), 4 +Z, 5 -Z.
    expect(anyScheduler.slots[0].allowedMask).toBe(0b110101);
  });

  it("packs shadow texels for holders and falls back to the mask otherwise", () => {
    const registry = new LightSourceRegistry(16);
    const scheduler = makeScheduler(registry, 1);
    const grid = new LightClusterGrid(registry, {
      gridCellSize: 8,
      gridDims: [24, 12, 24],
      maxClusteredLights: 8,
      maxLightsPerCell: 8,
      analyticRadius: 64,
      selectionHysteresis: 1.2,
      maskKnee: 2 / 15,
      fluidSpecularStrength: 1,
    });
    grid.shadowProvider = (index) => scheduler.recordForIndex(index);
    const stats = makeStats();

    // Two shadow-requesting statics; one slot: the closer one wins it, the
    // other falls back to the flood mask.
    const winner = registry.add(shadowLight(), 2, 60, 2);
    const loser = registry.add(shadowLight(), 30, 60, 30);

    grid.update(0, 60, 0, stats);
    scheduler.update(grid.selectedIndices, grid.selectedCount, 0, 60, 0, stats);
    // Simulate rendered faces so the packed record flips to "shadowed".
    const anyScheduler = scheduler as unknown as {
      slots: { staticPending: number; staticMask: number }[];
    };
    anyScheduler.slots[0].staticPending = 0;
    anyScheduler.slots[0].staticMask = 0b111111;
    grid.refreshShadowTexels(stats);

    const data = (grid as unknown as { lightData: Float32Array }).lightData;
    const winnerRank = [
      ...grid.selectedIndices.slice(0, grid.selectedCount),
    ].indexOf(indexOf(registry, winner));
    const loserRank = [
      ...grid.selectedIndices.slice(0, grid.selectedCount),
    ].indexOf(indexOf(registry, loser));
    expect(winnerRank).toBeGreaterThanOrEqual(0);
    expect(loserRank).toBeGreaterThanOrEqual(0);

    const winnerFlags = data[winnerRank * 24 + 7];
    const loserFlags = data[loserRank * 24 + 7];
    expect(winnerFlags & 4).toBe(4); // shadowed
    // The mask bit rides along on a static holder: the diffuse ladder
    // prefers the atlas, but the fluid specular pass occludes by the mask.
    expect(winnerFlags & 1).toBe(1);
    expect(loserFlags & 4).toBe(0);
    expect(loserFlags & 1).toBe(1); // graceful mask fallback
    expect(data[winnerRank * 24 + 16]).toBe(0); // slot id
    expect(data[winnerRank * 24 + 17]).toBe(0b111111); // static mask
    expect(data[loserRank * 24 + 16]).toBe(-1);
  });

  it("packs a dynamic shadow holder without the mask bit", () => {
    // A held light has no flood field of its own; masking its specular by
    // whatever flood happens to be around would kill legitimate glints in
    // unlit rooms, so only its diffuse occlusion (the atlas) applies.
    const registry = new LightSourceRegistry(16);
    const scheduler = makeScheduler(registry, 1);
    const grid = new LightClusterGrid(registry, {
      gridCellSize: 8,
      gridDims: [24, 12, 24],
      maxClusteredLights: 8,
      maxLightsPerCell: 8,
      analyticRadius: 64,
      selectionHysteresis: 1.2,
      maskKnee: 2 / 15,
      fluidSpecularStrength: 1,
    });
    grid.shadowProvider = (index) => scheduler.recordForIndex(index);
    const stats = makeStats();

    const held = registry.add(shadowLight({ isStatic: false }), 2, 60, 2);
    grid.update(0, 60, 0, stats);
    scheduler.update(grid.selectedIndices, grid.selectedCount, 0, 60, 0, stats);
    const anyScheduler = scheduler as unknown as {
      slots: { staticPending: number; staticMask: number }[];
    };
    anyScheduler.slots[0].staticPending = 0;
    anyScheduler.slots[0].staticMask = 0b111111;
    grid.refreshShadowTexels(stats);

    const data = (grid as unknown as { lightData: Float32Array }).lightData;
    const rank = [...grid.selectedIndices.slice(0, grid.selectedCount)].indexOf(
      indexOf(registry, held),
    );
    expect(rank).toBeGreaterThanOrEqual(0);
    const flags = data[rank * 24 + 7];
    expect(flags & 4).toBe(4); // shadowed
    expect(flags & 1).toBe(0); // no flood stand-in for a dynamic holder
  });
});

describe("emissive-face anchors", () => {
  it("derives the anchor from the strength-weighted hot faces", () => {
    // A torch: stick faces unlit, tip face at y=0.62 hot.
    const anchor = deriveEmissiveAnchor([
      {
        corners: [
          { pos: [0.4, 0, 0.4] },
          { pos: [0.6, 0, 0.4] },
          { pos: [0.4, 0.62, 0.4] },
          { pos: [0.6, 0.62, 0.4] },
        ],
      },
      {
        corners: [
          { pos: [0.4, 0.62, 0.4] },
          { pos: [0.6, 0.62, 0.4] },
          { pos: [0.4, 0.62, 0.6] },
          { pos: [0.6, 0.62, 0.6] },
        ],
        emissive: 2.5,
      },
    ]);
    expect(anchor).not.toBeNull();
    if (!anchor) throw new Error("expected an emissive anchor");
    expect(anchor[0]).toBeCloseTo(0.5, 5);
    expect(anchor[1]).toBeCloseTo(0.62, 5);
    expect(anchor[2]).toBeCloseTo(0.5, 5);
  });

  it("keeps a fully emissive cube anchored at its center, clamped inside", () => {
    const corners = (y: number) => [
      { pos: [0, y, 0] as [number, number, number] },
      { pos: [1, y, 0] as [number, number, number] },
      { pos: [0, y, 1] as [number, number, number] },
      { pos: [1, y, 1] as [number, number, number] },
    ];
    const anchor = deriveEmissiveAnchor([
      { corners: corners(0), emissive: 2 },
      { corners: corners(1), emissive: 2 },
    ]);
    if (!anchor) throw new Error("expected a cube emissive anchor");
    expect(anchor[1]).toBeCloseTo(0.5, 5);

    const top = deriveEmissiveAnchor([{ corners: corners(1), emissive: 2 }]);
    if (!top) throw new Error("expected a top-face emissive anchor");
    expect(top[1]).toBeCloseTo(0.98, 5); // clamped inside the voxel
  });

  it("returns null when nothing is emissive", () => {
    expect(
      deriveEmissiveAnchor([{ corners: [{ pos: [0.5, 0.5, 0.5] }] }]),
    ).toBeNull();
  });
});

describe("rotation-aware scan anchors", () => {
  const CHUNK_SIZE = 16;
  const MAX_HEIGHT = 64;
  const SUB_CHUNKS = 2;
  const MAX_LIGHT_LEVEL = 15;
  const PX_ROTATION_BITS = 2; // BlockRotation PX axis value

  const makeChunk = () => ({
    min: [0, 0, 0] as [number, number, number],
    voxels: { data: new Uint32Array(CHUNK_SIZE * CHUNK_SIZE * MAX_HEIGHT) },
  });

  const voxelIndex = (lx: number, ly: number, lz: number) =>
    lx * MAX_HEIGHT * CHUNK_SIZE + ly * CHUNK_SIZE + lz;

  const torchBlock = {
    id: 7,
    isLight: true,
    redLightLevel: 14,
    greenLightLevel: 9,
    blueLightLevel: 2,
    faces: [
      {
        corners: [
          { pos: [0.4, 0.62, 0.4] as [number, number, number] },
          { pos: [0.6, 0.62, 0.4] as [number, number, number] },
          { pos: [0.4, 0.62, 0.6] as [number, number, number] },
          { pos: [0.6, 0.62, 0.6] as [number, number, number] },
        ],
        emissive: 2.5,
      },
    ],
  };

  it("anchors an upright torch at its hot tip and a rotated one sideways", () => {
    const registry = new LightSourceRegistry(32);
    const tracker = new SectionTracker(
      registry,
      CHUNK_SIZE,
      MAX_HEIGHT,
      SUB_CHUNKS,
    );
    const table = new BlockProfileTable(
      [torchBlock],
      new Map(),
      MAX_LIGHT_LEVEL,
    );
    const chunk = makeChunk();

    // Upright torch at (2, 10, 3); PX-rotated torch at (5, 10, 3).
    chunk.voxels.data[voxelIndex(2, 10, 3)] = 7;
    chunk.voxels.data[voxelIndex(5, 10, 3)] = 7 | (PX_ROTATION_BITS << 16);

    tracker.rescanSection("0,0,0", chunk, 0, table);
    expect(registry.aliveCount).toBe(2);

    const positions: [number, number, number][] = [];
    for (let n = 0; n < registry.aliveCount; n++) {
      const index = registry.aliveIndices[n];
      positions.push([
        registry.positions[index * 3],
        registry.positions[index * 3 + 1],
        registry.positions[index * 3 + 2],
      ]);
    }
    positions.sort((a, b) => a[0] - b[0]);

    // Upright: anchored at the tip, above center.
    expect(positions[0][0]).toBeCloseTo(2.5, 4);
    expect(positions[0][1]).toBeCloseTo(10.62, 4);
    expect(positions[0][2]).toBeCloseTo(3.5, 4);

    // PX rotation swings the tip toward +X: x offset becomes the old y.
    expect(positions[1][0]).toBeCloseTo(5.62, 4);
    expect(positions[1][1]).toBeCloseTo(10.5, 4);
    expect(positions[1][2]).toBeCloseTo(3.5, 4);
  });

  it("re-anchors when a block is rotated in place (same id)", () => {
    const registry = new LightSourceRegistry(32);
    const tracker = new SectionTracker(
      registry,
      CHUNK_SIZE,
      MAX_HEIGHT,
      SUB_CHUNKS,
    );
    const table = new BlockProfileTable(
      [torchBlock],
      new Map(),
      MAX_LIGHT_LEVEL,
    );
    const chunk = makeChunk();
    chunk.voxels.data[voxelIndex(2, 10, 3)] = 7;
    tracker.rescanSection("0,0,0", chunk, 0, table);
    const before = registry.positions[registry.aliveIndices[0] * 3 + 1];
    expect(before).toBeCloseTo(10.62, 4);

    chunk.voxels.data[voxelIndex(2, 10, 3)] = 7 | (PX_ROTATION_BITS << 16);
    tracker.rescanSection("0,0,0", chunk, 0, table);
    expect(registry.aliveCount).toBe(1);
    const index = registry.aliveIndices[0];
    expect(registry.positions[index * 3]).toBeCloseTo(2.62, 4);
    expect(registry.positions[index * 3 + 1]).toBeCloseTo(10.5, 4);
  });

  it("rescans a rotated-in-place block through the facade's edit path", () => {
    // The world hands the facade raw voxel words. Rotating a torch changes
    // only the rotation bits — same block id — and must still queue the
    // section rescan that re-anchors its light (regression: the old
    // id-equality early-out dropped exactly this edit).
    const lights = new LocalLights(
      {},
      () => ({
        chunkSize: CHUNK_SIZE,
        maxHeight: MAX_HEIGHT,
        subChunks: SUB_CHUNKS,
        maxLightLevel: MAX_LIGHT_LEVEL,
      }),
      () => [torchBlock],
    );
    const chunk = makeChunk();
    chunk.voxels.data[voxelIndex(2, 10, 3)] = 7;
    lights.handleChunkLoaded(0, 0, chunk);
    const camera = new Vector3(2, 10, 3);
    for (let n = 0; n < 4; n++) lights.update(camera);
    expect(lights.registry.aliveCount).toBe(1);
    let index = lights.registry.aliveIndices[0];
    expect(lights.registry.positions[index * 3 + 1]).toBeCloseTo(10.62, 4);

    const oldValue = 7;
    const newValue = 7 | (PX_ROTATION_BITS << 16);
    chunk.voxels.data[voxelIndex(2, 10, 3)] = newValue;
    lights.handleBlockUpdate({ voxel: [2, 10, 3], oldValue, newValue, chunk });
    for (let n = 0; n < 4; n++) lights.update(camera);

    expect(lights.registry.aliveCount).toBe(1);
    index = lights.registry.aliveIndices[0];
    expect(lights.registry.positions[index * 3]).toBeCloseTo(2.62, 4);
    expect(lights.registry.positions[index * 3 + 1]).toBeCloseTo(10.5, 4);
    lights.dispose();
  });
});

describe("moving-light shadow scheduling", () => {
  const makeMockRenderer = () => {
    const renders: { scene: unknown }[] = [];
    let target: unknown = null;
    const renderer = {
      autoClear: true,
      getClearDepth: () => 1,
      getRenderTarget: () => target,
      setRenderTarget: (t: unknown) => {
        target = t;
      },
      clear: () => {},
      compileAsync: () => Promise.resolve(),
      render: (scene: unknown) => {
        if (isCellClear(scene)) return;
        renders.push({ scene });
      },
    } as unknown as WebGPURenderer;
    return { renders, renderer };
  };

  it("reserves only the work the frame will render, and keeps an idle held light's caster shadows live", () => {
    const registry = new LightSourceRegistry(16);
    const scheduler = makeScheduler(registry);
    const stats = makeStats();

    const held = registry.add(shadowLight({ isStatic: false }), 4, 60, 4);
    scheduler.update(selectionOf(registry, [held]), 1, 0, 60, 0, stats);

    // Fresh slot: all six world faces pending, so six dynamic units.
    expect(scheduler.estimateDynamicDemand()).toBe(6);

    const entity = new Object3D();
    entity.position.set(9, 60, 4); // squarely in the +X face
    const scene = new Scene();
    const ledger = new ShadowFrameLedger();
    const { renders, renderer } = makeMockRenderer();

    ledger.beginFrame(100);
    scheduler.render(renderer, scene, ledger, [entity], undefined, [], stats);
    // Six world-only refreshes into the static cells plus one entity
    // overlay: the caster is never baked into the cached world depth.
    expect(renders.filter((r) => r.scene === scene).length).toBe(6);
    expect(renders.length - 6).toBe(1);
    expect(stats.shadowFacesDynamic).toBe(7);

    // Idle light, idle caster: the overlay cell already holds this exact
    // arrangement, so nothing reserves and nothing re-renders — the face
    // keeps serving the cached overlay (its mask stays up).
    scheduler.update(selectionOf(registry, [held]), 1, 0, 60, 0, stats);
    expect(scheduler.estimateDynamicDemand([entity])).toBe(0);
    expect(scheduler.estimateDynamicDemand()).toBe(0);

    renders.length = 0;
    ledger.beginFrame(100);
    scheduler.render(renderer, scene, ledger, [entity], undefined, [], stats);
    expect(renders.length).toBe(0);
    const heldIndex = registry.aliveIndices[0];
    expect(scheduler.recordForIndex(heldIndex)?.dynamicMask).toBe(0b1);

    // The caster steps: its arrangement changes, so exactly that face
    // reserves and re-renders; the world cache is untouched.
    entity.position.set(9, 60, 5);
    expect(scheduler.estimateDynamicDemand([entity])).toBe(1);
    renders.length = 0;
    ledger.beginFrame(100);
    scheduler.render(renderer, scene, ledger, [entity], undefined, [], stats);
    expect(renders.filter((r) => r.scene === scene).length).toBe(0);
    expect(renders.length).toBe(1);

    // The caster leaves: the overlay clears and nothing renders at all.
    entity.position.set(200, 60, 200);
    renders.length = 0;
    ledger.beginFrame(100);
    scheduler.render(renderer, scene, ledger, [entity], undefined, [], stats);
    expect(renders.length).toBe(0);
    expect(scheduler.estimateDynamicDemand([entity])).toBe(0);
  });

  it("never defers CSM far cascades for an idle held light", () => {
    const registry = new LightSourceRegistry(16);
    const scheduler = makeScheduler(registry);
    const stats = makeStats();
    const ledger = new ShadowFrameLedger(2);

    const held = registry.add(shadowLight({ isStatic: false }), 4, 60, 4);
    scheduler.update(selectionOf(registry, [held]), 1, 0, 60, 0, stats);
    // Drain the initial refresh so the light reads as idle.
    const anyScheduler = scheduler as unknown as {
      slots: { staticPending: number; staticMask: number }[];
    };
    anyScheduler.slots[0].staticPending = 0;
    anyScheduler.slots[0].staticMask = 0b111111;

    // The old estimate reserved six units for the idle light every frame,
    // squeezing far cascades into their deferral path forever.
    for (let frame = 0; frame < 6; frame++) {
      ledger.beginFrame(12);
      const demand = scheduler.estimateDynamicDemand();
      if (demand > 0) ledger.reserveDynamic(demand);
      ledger.chargeCsmNear(4);
      expect(ledger.requestCsmFar(6)).toBe(true);
    }
    expect(ledger.frameStats.csmFarDenied).toBe(0);
    expect(ledger.frameStats.csmFarForced).toBe(0);
  });

  it("tests spot overlay casters against the cone aim, not the +X cube face", () => {
    const registry = new LightSourceRegistry(16);
    const scheduler = makeScheduler(registry);
    const stats = makeStats();

    // Spot at the origin aiming -Z. Its one face renders along the cone,
    // so the caster test must follow the aim (regression: it used the
    // cube-face +X axis, skipping casters in the beam and opening overlay
    // faces for casters beside the light).
    const spot = registry.add(
      shadowLight({
        shape: "spot",
        direction: [0, 0, -1],
        angleDeg: 60,
        isStatic: false,
      }),
      4,
      60,
      4,
    );
    scheduler.update(selectionOf(registry, [spot]), 1, 0, 60, 0, stats);
    const anyScheduler = scheduler as unknown as {
      slots: { staticPending: number }[];
    };
    anyScheduler.slots[0].staticPending = 0; // idle: only overlay demand left

    const inBeam = new Object3D();
    inBeam.position.set(4, 60, -2);
    const besideLight = new Object3D();
    besideLight.position.set(9, 60, 4);

    expect(scheduler.estimateDynamicDemand([inBeam])).toBe(1);
    expect(scheduler.estimateDynamicDemand([besideLight])).toBe(0);
  });

  it("drops a caster whose body holds the light (standing on a torch)", () => {
    const registry = new LightSourceRegistry(16);
    const scheduler = makeScheduler(registry);
    const stats = makeStats();

    const torch = registry.add(shadowLight({ isStatic: false }), 4, 60, 4);
    scheduler.update(selectionOf(registry, [torch]), 1, 0, 60, 0, stats);
    const anyScheduler = scheduler as unknown as {
      slots: { staticPending: number }[];
    };
    anyScheduler.slots[0].staticPending = 0; // idle: only overlay demand left

    // A player-sized body: origin at the eye, feet 1.6 below.
    const body = () => {
      const root = new Group();
      const torso = new Mesh(new BoxGeometry(0.6, 1.8, 0.4));
      torso.position.y = -0.7;
      root.add(torso);
      return root;
    };

    // Feet on the torch's block: the flame is inside the legs. Seen from
    // there the body fills whole faces, so it casts nothing in this light.
    const standingOn = body();
    standingOn.position.set(4, 61.4, 4);
    standingOn.updateMatrixWorld(true);
    expect(scheduler.estimateDynamicDemand([standingOn])).toBe(0);

    // Two blocks away the same body casts as before.
    const beside = body();
    beside.position.set(6, 61.4, 4);
    beside.updateMatrixWorld(true);
    expect(scheduler.estimateDynamicDemand([beside])).toBeGreaterThan(0);
  });

  it("keeps a held light's holder out of it, and lets a body beside it cast", () => {
    const registry = new LightSourceRegistry(16);
    const scheduler = makeScheduler(registry);
    const stats = makeStats();

    // The torch's flame rides the hand: half a block out front, at the hip.
    const flame = [4.45, 60.6, 4.6] as const;
    const held = registry.add(shadowLight({ isStatic: false }), ...flame);
    scheduler.update(selectionOf(registry, [held]), 1, 0, 60, 0, stats);
    const anyScheduler = scheduler as unknown as {
      slots: { staticPending: number }[];
    };
    anyScheduler.slots[0].staticPending = 0;

    // The holder: a torso, and the torch itself in hand (its stick under
    // the flame), both children of the character like a held object is.
    const holder = new Group();
    const torso = new Mesh(new BoxGeometry(0.6, 1.8, 0.4));
    torso.position.y = -0.7;
    const stick = new Mesh(new BoxGeometry(0.06, 0.4, 0.06));
    stick.position.set(0.45, -0.95, 0.6);
    holder.add(torso, stick);
    holder.position.set(4, 61.4, 4);
    holder.updateMatrixWorld(true);
    expect(scheduler.estimateDynamicDemand([holder])).toBe(0);

    // A bear-sized body a block and a half away blocks the same light.
    const bear = new Group();
    bear.add(new Mesh(new BoxGeometry(1.4, 1.2, 0.9)));
    bear.position.set(6, 60.6, 4.6);
    bear.updateMatrixWorld(true);
    expect(scheduler.estimateDynamicDemand([holder, bear])).toBeGreaterThan(0);
  });

  it("requeues cached spot faces when the cone rotates or widens", () => {
    const registry = new LightSourceRegistry(16);
    const scheduler = makeScheduler(registry);
    const stats = makeStats();

    const spot = registry.add(
      shadowLight({ shape: "spot", direction: [1, 0, 0], angleDeg: 60 }),
      4,
      60,
      4,
    );
    scheduler.update(selectionOf(registry, [spot]), 1, 0, 60, 0, stats);
    const anyScheduler = scheduler as unknown as {
      slots: {
        staticPending: number;
        staticMask: number;
        allowedMask: number;
        tanHalf: number;
      }[];
    };
    expect(anyScheduler.slots[0].allowedMask).toBe(0b1); // spots use one face
    anyScheduler.slots[0].staticPending = 0;
    anyScheduler.slots[0].staticMask = 0b1;

    // An unrelated frame leaves the warm cache alone…
    scheduler.update(selectionOf(registry, [spot]), 1, 0, 60, 0, stats);
    expect(anyScheduler.slots[0].staticPending).toBe(0);

    // …but rotating the cone requeues the face: the cached map still aims
    // the old way and would shadow the wrong geometry.
    registry.setDirection(spot, 0, 0, 1);
    scheduler.update(selectionOf(registry, [spot]), 1, 0, 60, 0, stats);
    expect(anyScheduler.slots[0].staticPending).toBe(0b1);
    expect(
      scheduler.invalidationLog[scheduler.invalidationLog.length - 1]?.cause,
    ).toBe("lightRotated");
  });
});

describe("world-cell caster exclusion (stamped-silhouette regression)", () => {
  // Mock renderer that snapshots the watched objects' visibility at the
  // moment of every render call — the exact instant a caster would rasterize
  // into a cached cell.
  const makeVisibilityRenderer = (watch: Object3D[]) => {
    const renders: {
      scene: unknown;
      visibleAtRender: boolean[];
      parentsAtRender: (Object3D | null)[];
      childrenAtRender: Object3D[];
    }[] = [];
    let target: unknown = null;
    const clears = { whole: 0, cells: 0, rendersWithAutoClear: 0, compiles: 0 };
    const renderer = {
      autoClear: true,
      getClearDepth: () => 1,
      getRenderTarget: () => target,
      setRenderTarget: (t: unknown) => {
        target = t;
      },
      clear: () => {
        clears.whole += 1;
      },
      compileAsync: () => {
        clears.compiles += 1;
        return Promise.resolve();
      },
      render: (scene: Object3D) => {
        if (isCellClear(scene)) {
          clears.cells += 1;
          return;
        }
        if ((renderer as { autoClear: boolean }).autoClear) {
          clears.rendersWithAutoClear += 1;
        }
        renders.push({
          scene,
          visibleAtRender: watch.map((object) => object.visible),
          parentsAtRender: watch.map((object) => object.parent),
          childrenAtRender: [...scene.children],
        });
      },
    } as unknown as WebGPURenderer;
    return { renders, renderer, clears };
  };

  // A WebGPU clear is the pass's load op and covers the whole atlas,
  // whatever the scissor: every face clears its own cell with a quad, and
  // nothing in the shadow frame may clear on its own. The one whole clear
  // is the atlas's first, when it caches nothing and the quad's pipeline is
  // still building (a new depth texture reads 0, shadowing everything).
  it("clears a new atlas whole once, then each face's own cell only", () => {
    const registry = new LightSourceRegistry(16);
    const scheduler = makeScheduler(registry);
    const stats = makeStats();
    const lamp = registry.add(shadowLight(), 4, 60, 4);
    scheduler.update(selectionOf(registry, [lamp]), 1, 0, 60, 0, stats);

    const { renderer, clears } = makeVisibilityRenderer([]);
    const renderFrame = () => {
      const ledger = new ShadowFrameLedger();
      ledger.beginFrame(100);
      scheduler.render(
        renderer,
        new Scene(),
        ledger,
        undefined,
        undefined,
        [],
        stats,
      );
    };
    renderFrame();
    const firstFaces = stats.shadowFacesRendered;
    expect(firstFaces).toBeGreaterThan(0);
    expect(clears.cells).toBe(firstFaces);
    expect(clears.whole).toBe(1);
    expect(clears.compiles).toBe(1);

    scheduler.invalidateAll("blockEdit");
    scheduler.update(selectionOf(registry, [lamp]), 2, 0, 60, 0, stats);
    renderFrame();
    expect(stats.shadowFacesRendered).toBeGreaterThan(0);
    expect(clears.cells).toBe(firstFaces + stats.shadowFacesRendered);
    expect(clears.whole).toBe(1);
    expect(clears.compiles).toBe(1);
    expect(clears.rendersWithAutoClear).toBe(0);
    expect(renderer.autoClear).toBe(true);
  });

  it("builds the cell clear ahead in the atlas's formats, and only once", async () => {
    const registry = new LightSourceRegistry(16);
    const scheduler = makeScheduler(registry);
    const stats = makeStats();
    const { renderer, clears } = makeVisibilityRenderer([]);
    const bound: unknown[] = [];
    const compile = (
      renderer as unknown as { compileAsync: () => Promise<void> }
    ).compileAsync;
    (
      renderer as unknown as { compileAsync: () => Promise<void> }
    ).compileAsync = () => {
      bound.push(renderer.getRenderTarget());
      return compile();
    };

    await scheduler.compilePrograms(renderer);
    expect(clears.compiles).toBe(1);
    const twin = bound[0] as { width: number; depthTexture: { type: number } };
    expect(twin.width).toBe(1);
    expect(twin.depthTexture.type).toBe(
      scheduler.atlas.ensureAllocated().depthTexture!.type,
    );
    // The bound target is put back.
    expect(renderer.getRenderTarget()).toBeNull();

    const lamp = registry.add(shadowLight(), 4, 60, 4);
    scheduler.update(selectionOf(registry, [lamp]), 1, 0, 60, 0, stats);
    const ledger = new ShadowFrameLedger();
    ledger.beginFrame(100);
    scheduler.render(
      renderer,
      new Scene(),
      ledger,
      undefined,
      undefined,
      [],
      stats,
    );
    expect(stats.shadowFacesRendered).toBeGreaterThan(0);
    expect(clears.compiles).toBe(1);
  });

  it("draws the static roots near a light in place, never reparenting them", () => {
    const registry = new LightSourceRegistry(16);
    const scheduler = makeScheduler(registry);
    const stats = makeStats();
    const lamp = registry.add(shadowLight(), 4, 60, 4);
    scheduler.update(selectionOf(registry, [lamp]), 1, 0, 60, 0, stats);

    // A chunk's group and a region arena page: both children of the world.
    const world = new Group();
    const chunkGroup = new Group();
    const arenaPage = new Group();
    world.add(chunkGroup, arenaPage);
    const asked: number[][] = [];
    scheduler.getStaticCasterRoots = (x, y, z, radius, out) => {
      asked.push([x, y, z, radius]);
      out.push(chunkGroup, arenaPage);
    };

    const { renderer, renders } = makeVisibilityRenderer([
      chunkGroup,
      arenaPage,
    ]);
    const ledger = new ShadowFrameLedger();
    ledger.beginFrame(100);
    scheduler.render(
      renderer,
      new Scene(),
      ledger,
      undefined,
      undefined,
      [],
      stats,
    );

    expect(asked.length).toBeGreaterThan(0);
    const worldDraws = renders.filter((r) =>
      r.childrenAtRender.includes(arenaPage),
    );
    expect(worldDraws.length).toBeGreaterThan(0);
    for (const draw of worldDraws) {
      expect(draw.childrenAtRender).toEqual([chunkGroup, arenaPage]);
      expect(draw.parentsAtRender).toEqual([world, world]);
    }
    expect(chunkGroup.parent).toBe(world);
    expect(arenaPage.parent).toBe(world);
    expect(world.children).toEqual([chunkGroup, arenaPage]);
  });

  it("hides scene-child casters and pools during every world-cell render, and restores them", () => {
    const registry = new LightSourceRegistry(16);
    const scheduler = makeScheduler(registry);
    const stats = makeStats();
    const lamp = registry.add(shadowLight(), 4, 60, 4);
    scheduler.update(selectionOf(registry, [lamp]), 1, 0, 60, 0, stats);

    // Production wiring: entity casters and instance pools are CHILDREN of
    // the world scene, so a plain scene render includes them. Baking one
    // into a cached world cell stamps its pose and position into depth that
    // outlives both — the frozen-silhouette bug.
    const scene = new Scene();
    const caster = new Object3D();
    caster.position.set(8, 60, 4); // inside the +X face, well in range
    scene.add(caster);
    const pool = new Group();
    scene.add(pool);

    const { renders, renderer } = makeVisibilityRenderer([caster, pool]);
    const ledger = new ShadowFrameLedger();
    ledger.beginFrame(100);
    scheduler.render(renderer, scene, ledger, [caster], [pool], [], stats);

    const worldPasses = renders.filter((r) => r.scene === scene);
    expect(worldPasses.length).toBe(6); // static FIFO drained all faces
    for (const pass of worldPasses) {
      expect(pass.visibleAtRender).toEqual([false, false]);
    }
    // The overlay still draws the caster, visible, then the pool: two
    // borrowed lists, and neither ever leaves the world scene.
    const overlayPasses = renders.filter((r) => r.scene !== scene);
    expect(overlayPasses.length).toBe(2);
    expect(overlayPasses[0].childrenAtRender).toEqual([caster]);
    expect(overlayPasses[0].visibleAtRender[0]).toBe(true);
    expect(overlayPasses[1].childrenAtRender).toEqual([pool]);
    for (const pass of renders) {
      expect(pass.parentsAtRender).toEqual([scene, scene]);
    }

    // Exact scene state restored afterward.
    expect(caster.visible).toBe(true);
    expect(pool.visible).toBe(true);
    expect(caster.parent).toBe(scene);
    expect(scene.children).toEqual([caster, pool]);
  });

  it("also excludes casters from a moving light's world refreshes", () => {
    const registry = new LightSourceRegistry(16);
    const scheduler = makeScheduler(registry);
    const stats = makeStats();
    const held = registry.add(shadowLight({ isStatic: false }), 4, 60, 4);
    scheduler.update(selectionOf(registry, [held]), 1, 0, 60, 0, stats);

    const scene = new Scene();
    const caster = new Object3D();
    caster.position.set(8, 60, 4);
    scene.add(caster);

    const { renders, renderer } = makeVisibilityRenderer([caster]);
    const ledger = new ShadowFrameLedger();
    ledger.beginFrame(100);
    scheduler.render(renderer, scene, ledger, [caster], undefined, [], stats);

    const worldPasses = renders.filter((r) => r.scene === scene);
    expect(worldPasses.length).toBe(6); // moving-light world refresh
    for (const pass of worldPasses) {
      expect(pass.visibleAtRender).toEqual([false]);
    }
    expect(caster.visible).toBe(true);
  });

  it("keeps a walking caster's overlay live every frame and never re-touches the world cache", () => {
    const registry = new LightSourceRegistry(16);
    const scheduler = makeScheduler(registry);
    const stats = makeStats();
    const lamp = registry.add(shadowLight(), 4, 60, 4);
    scheduler.update(selectionOf(registry, [lamp]), 1, 0, 60, 0, stats);

    const scene = new Scene();
    const caster = new Object3D();
    caster.position.set(8, 60, 4);
    scene.add(caster);
    const { renders, renderer } = makeVisibilityRenderer([caster]);
    const ledger = new ShadowFrameLedger();

    let texelRewrites = 0;
    scheduler.onShadowDataChanged = () => {
      texelRewrites++;
    };

    // Frame 1 drains the world FIFO and opens the overlay face.
    ledger.beginFrame(100);
    scheduler.render(renderer, scene, ledger, [caster], undefined, [], stats);
    const index = indexOf(registry, lamp);
    expect(scheduler.recordForIndex(index)?.dynamicMask).toBe(0b1);

    // Frames 2..4: the caster keeps walking inside the face. Every step
    // re-renders exactly one overlay pass — the shadow tracks the current
    // position — and never touches the cached world cells.
    for (let frame = 0; frame < 3; frame++) {
      caster.position.set(8, 60, 4.4 + frame * 0.4);
      renders.length = 0;
      ledger.beginFrame(100);
      scheduler.render(renderer, scene, ledger, [caster], undefined, [], stats);
      expect(renders.filter((r) => r.scene === scene).length).toBe(0);
      expect(renders.length).toBe(1);
      expect(scheduler.recordForIndex(index)?.dynamicMask).toBe(0b1);
    }

    // A frame where the caster holds still re-renders nothing: the face
    // serves its existing overlay cell and stays sampleable.
    renders.length = 0;
    ledger.beginFrame(100);
    scheduler.render(renderer, scene, ledger, [caster], undefined, [], stats);
    expect(renders.length).toBe(0);
    expect(scheduler.recordForIndex(index)?.dynamicMask).toBe(0b1);

    // The caster leaves: the overlay mask drops the same frame and the
    // texels rewrite, so the shader stops sampling the stale overlay cell.
    const rewritesBeforeLeave = texelRewrites;
    caster.position.set(200, 60, 200);
    renders.length = 0;
    ledger.beginFrame(100);
    scheduler.render(renderer, scene, ledger, [caster], undefined, [], stats);
    expect(renders.length).toBe(0);
    expect(scheduler.recordForIndex(index)?.dynamicMask).toBe(0);
    expect(texelRewrites).toBeGreaterThan(rewritesBeforeLeave);

    // It comes back: the overlay reopens…
    caster.position.set(8, 60, 4);
    ledger.beginFrame(100);
    scheduler.render(renderer, scene, ledger, [caster], undefined, [], stats);
    expect(scheduler.recordForIndex(index)?.dynamicMask).toBe(0b1);

    // …and despawning (an empty caster list) closes it again.
    ledger.beginFrame(100);
    scheduler.render(renderer, scene, ledger, undefined, undefined, [], stats);
    expect(scheduler.recordForIndex(index)?.dynamicMask).toBe(0);
  });

  it("keeps multiple remote avatars out of world cells through translate, turn, pose, and lifecycle churn", () => {
    const registry = new LightSourceRegistry(16);
    const scheduler = makeScheduler(registry);
    const stats = makeStats();
    const lamp = registry.add(shadowLight(), 4, 60, 4);
    scheduler.update(selectionOf(registry, [lamp]), 1, 0, 60, 0, stats);

    // Three peer avatars, scene children like Peers parents them, standing
    // in three different faces of the lamp. Each has an articulated child
    // ("limb") whose rotation animates — the pose lives in the subtree, so
    // hiding the render root is what keeps the pose out of cached depth.
    const scene = new Scene();
    const makeAvatar = (x: number, y: number, z: number) => {
      const avatar = new Object3D();
      avatar.position.set(x, y, z);
      avatar.add(new Object3D()); // limb
      scene.add(avatar);
      return avatar;
    };
    const peerA = makeAvatar(8, 60, 4); // +X face
    const peerB = makeAvatar(0, 60, 4); // -X face
    const peerC = makeAvatar(4, 60, 8); // +Z face

    const { renders, renderer } = makeVisibilityRenderer([peerA, peerB, peerC]);
    const ledger = new ShadowFrameLedger();
    const casters = [peerA, peerB, peerC];

    // Frame 1: the world FIFO drains with every avatar hidden.
    ledger.beginFrame(100);
    scheduler.render(renderer, scene, ledger, casters, undefined, [], stats);
    const worldPasses = renders.filter((r) => r.scene === scene);
    expect(worldPasses.length).toBe(6);
    for (const pass of worldPasses) {
      expect(pass.visibleAtRender).toEqual([false, false, false]);
    }
    const index = indexOf(registry, lamp);
    // +X (bit 0), -X (bit 1), +Z (bit 4) overlay faces opened.
    expect(scheduler.recordForIndex(index)?.dynamicMask).toBe(0b010011);

    // Frames 2..4: translate, turn, and animate the pose. Root translation
    // and rotation change the caster fingerprint, so those two faces
    // re-render; pose-only joint animation deliberately does not (reading
    // subtree pose per face per frame is the cost the fingerprint removes),
    // so that face keeps serving its cached overlay. World cells are never
    // touched.
    for (let frame = 0; frame < 3; frame++) {
      peerA.position.z += 0.3; // translate — re-renders
      peerB.rotation.y += 0.6; // turn — re-renders (root quaternion folds)
      peerC.children[0].rotation.x += 0.8; // joint animation — served cached
      renders.length = 0;
      ledger.beginFrame(100);
      scheduler.render(renderer, scene, ledger, casters, undefined, [], stats);
      expect(renders.filter((r) => r.scene === scene).length).toBe(0);
      expect(renders.length).toBe(2);
      // All three faces stay sampleable, including the pose-only one.
      expect(scheduler.recordForIndex(index)?.dynamicMask).toBe(0b010011);
    }

    // Churn: one peer leaves (splice — the Peers map is rebuilt per frame),
    // its face closes the same frame; the others stay live.
    casters.splice(casters.indexOf(peerB), 1);
    scene.remove(peerB);
    ledger.beginFrame(100);
    scheduler.render(renderer, scene, ledger, casters, undefined, [], stats);
    expect(scheduler.recordForIndex(index)?.dynamicMask).toBe(0b010001);

    // A block edit invalidates the cache while two peers still stand there:
    // the re-rendered world cells must exclude them, exactly like frame 1.
    scheduler.invalidateRegion({
      min: [0, 56, 0],
      max: [8, 64, 8],
    });
    renders.length = 0;
    ledger.beginFrame(100);
    scheduler.render(renderer, scene, ledger, casters, undefined, [], stats);
    const refreshPasses = renders.filter((r) => r.scene === scene);
    expect(refreshPasses.length).toBe(6);
    for (const pass of refreshPasses) {
      expect(pass.visibleAtRender.slice(0, 1)).toEqual([false]);
      expect(pass.visibleAtRender.slice(2)).toEqual([false]);
    }

    // A new peer joins into the freed face: it opens the same frame.
    const peerD = makeAvatar(0, 60, 4);
    casters.push(peerD);
    ledger.beginFrame(100);
    scheduler.render(renderer, scene, ledger, casters, undefined, [], stats);
    expect(scheduler.recordForIndex(index)?.dynamicMask).toBe(0b010011);
    expect(peerA.visible && peerC.visible && peerD.visible).toBe(true);
  });

  it("keeps cached maps when the same tier caps are re-applied", () => {
    const registry = new LightSourceRegistry(16);
    const scheduler = makeScheduler(registry);
    const stats = makeStats();
    const lamp = registry.add(shadowLight(), 4, 60, 4);
    scheduler.update(selectionOf(registry, [lamp]), 1, 0, 60, 0, stats);

    const scene = new Scene();
    const { renderer } = makeVisibilityRenderer([]);
    const ledger = new ShadowFrameLedger();
    ledger.beginFrame(100);
    scheduler.render(renderer, scene, ledger, undefined, undefined, [], stats);
    const index = indexOf(registry, lamp);
    expect(scheduler.recordForIndex(index)?.staticMask).toBe(0b111111);
    const invalidationsBefore = scheduler.invalidationLog.length;

    // Re-applying the exact same caps (settings "apply", same-tier world
    // re-init) is a no-op: cached faces stay sampleable, nothing requeues.
    scheduler.setTierCaps(2, 2048, 256);
    expect(scheduler.recordForIndex(index)?.staticMask).toBe(0b111111);
    expect(scheduler.invalidationLog.length).toBe(invalidationsBefore);

    // An actual change still invalidates through the tierChange cause.
    scheduler.setTierCaps(2, 4096, 512);
    expect(scheduler.recordForIndex(index)?.staticMask).toBe(0);
    expect(
      scheduler.invalidationLog[scheduler.invalidationLog.length - 1]?.cause,
    ).toBe("tierChange");
  });

  it("clears packed claims when only the slot count changes (same atlas)", () => {
    // high↔medium share one atlas geometry and differ only in slot count.
    // The outgoing holders must be invalidated BEFORE the slot array is
    // rebuilt, or the texel rewrite sees only fresh empty slots, skips,
    // and a frame before the next selection pack samples the prior tier's
    // shadow claims against a still-bound atlas.
    const registry = new LightSourceRegistry(16);
    const scheduler = makeScheduler(registry, 3);
    const stats = makeStats();
    const lamp = registry.add(shadowLight(), 4, 60, 4);
    scheduler.update(selectionOf(registry, [lamp]), 1, 0, 60, 0, stats);

    const scene = new Scene();
    const { renderer } = makeVisibilityRenderer([]);
    const ledger = new ShadowFrameLedger();
    ledger.beginFrame(100);
    scheduler.render(renderer, scene, ledger, undefined, undefined, [], stats);
    expect(scheduler.recordForIndex(indexOf(registry, lamp))?.staticMask).toBe(
      0b111111,
    );

    let texelRewrites = 0;
    scheduler.onShadowDataChanged = () => {
      texelRewrites++;
    };
    scheduler.setTierCaps(2, 2048, 256); // fewer slots, identical atlas
    expect(texelRewrites).toBe(1);
    expect(scheduler.recordForIndex(indexOf(registry, lamp))).toBeNull();
  });

  it("keeps the atlas uniform bound across a same-tier re-apply", () => {
    const lights = new LocalLights(
      {},
      () => ({
        chunkSize: 16,
        maxHeight: 256,
        subChunks: 8,
        maxLightLevel: 15,
      }),
      () => [],
    );
    // Allocate the atlas the way the first shadow render would, and bind
    // its depth texture the way renderShadows does each frame.
    const target = lights.shadows.atlas.ensureAllocated();
    expect(target.depthTexture).toBeTruthy();
    const binding = lights.shadingInputs.shadow.atlas;
    binding.value = lights.shadows.atlas.depthTexture;
    const bound = binding.value;
    expect(bound).toBeTruthy();

    // Same tier re-applied: caps are idempotent, cached maps survive, so
    // the live texture must STAY bound — a null here would give any frame
    // rendered before the next renderShadows a null atlas against masks
    // that still claim shadow data.
    lights.setQualityTier(lights.getQualityTier());
    expect(binding.value).toBe(bound);

    // A real atlas change disposes the target; the slot's own depth
    // stand-in (a depth slot keeps its binding type) agrees with the
    // invalidated masks until the next shadow render rebinds.
    lights.setQualityTier("ultra");
    expect(binding.value).toBe(slotStandIn(binding));
    expect((binding.value as { isDepthTexture?: boolean }).isDepthTexture).toBe(true);
    lights.dispose();
  });

  it("clears slot state on light removal so a successor starts clean", () => {
    const registry = new LightSourceRegistry(16);
    const scheduler = makeScheduler(registry);
    const stats = makeStats();
    const lamp = registry.add(shadowLight(), 4, 60, 4);
    scheduler.update(selectionOf(registry, [lamp]), 1, 0, 60, 0, stats);

    const scene = new Scene();
    const caster = new Object3D();
    caster.position.set(8, 60, 4);
    scene.add(caster);
    const { renderer } = makeVisibilityRenderer([caster]);
    const ledger = new ShadowFrameLedger();
    ledger.beginFrame(100);
    scheduler.render(renderer, scene, ledger, [caster], undefined, [], stats);

    const index = indexOf(registry, lamp);
    expect(scheduler.recordForIndex(index)?.staticMask).toBe(0b111111);
    expect(scheduler.recordForIndex(index)?.dynamicMask).toBe(0b1);

    // Remove the light: the slot releases and its texel record vanishes —
    // the packer writes "no shadow" and the shader never samples the slot.
    registry.remove(lamp);
    scheduler.update(new Uint32Array(0), 0, 0, 60, 0, stats);
    expect(scheduler.recordForIndex(index)).toBeNull();
    expect(stats.shadowed).toBe(0);

    // A successor reusing the slot starts with empty masks: no stale
    // depth from the previous occupant is ever sampleable.
    const successor = registry.add(shadowLight(), -6, 60, -6);
    scheduler.update(selectionOf(registry, [successor]), 1, 0, 60, 0, stats);
    const successorIndex = indexOf(registry, successor);
    expect(scheduler.recordForIndex(successorIndex)?.staticMask).toBe(0);
    expect(scheduler.recordForIndex(successorIndex)?.dynamicMask).toBe(0);
  });
});

describe("holder occlusion composition (top-down leak regression)", () => {
  it("keeps the CPU entity mirror on the same conservative mask for holders", () => {
    const registry = new LightSourceRegistry(8);
    const grid = new LightClusterGrid(registry, {
      maxClusteredLights: 8,
      maxLightsPerCell: 8,
      analyticRadius: 64,
      gridCellSize: 8,
      gridDims: [8, 8, 8] as [number, number, number],
      selectionHysteresis: 1.2,
      maskKnee: 2 / 15,
      fluidSpecularStrength: 1,
    });
    // A ceiling-mounted holder above a "roof": the sample point on top has
    // zero flood (the roof seals it), so the holder must contribute nothing
    // there — mask-occluded — even though its falloff easily reaches.
    registry.add(shadowLight(), 0, 28.5, 0);
    grid.update(0, 30, 0, makeStats());
    const sample = {
      color: [0, 0, 0] as [number, number, number],
      count: 0,
      claim: 0,
      windowFade: 1,
    };
    grid.sampleIrradiance([0, 30.5, 0], sample, { floodMask: 0 });
    expect(sample.color).toEqual([0, 0, 0]);
    // The claim still stands: an owned dark side must not be refilled by
    // the baked flood term.
    expect(sample.claim).toBeGreaterThan(0);
  });
});

describe("top-down hub camera sweep (exact-coordinate regression)", () => {
  it("keeps clustered state finite, bounded, and reference-valid across pitch, altitude, aspect, and tier sweeps", () => {
    // The reported camera: (-0.654, 44.744, 1.867), direction ~(0, -1, 0)
    // (pitch -88.2°), over a dense lit hub ~16 blocks below. Clustering
    // consumes only the camera POSITION by construction — pitch, aspect,
    // and FOV cannot reach it — so the sweep drives the position across
    // the altitudes those views imply and asserts the packed state stays
    // valid: no NaN texels, counts within caps, and every grid slot
    // reference resolving to a live packed record.
    const registry = new LightSourceRegistry(64);
    const grid = new LightClusterGrid(registry, {
      maxClusteredLights: 16,
      maxLightsPerCell: 8,
      analyticRadius: 64,
      gridCellSize: 8,
      gridDims: [24, 12, 24] as [number, number, number],
      selectionHysteresis: 1.2,
      maskKnee: 2 / 15,
      fluidSpecularStrength: 1,
    });
    // Hub emitters around y≈29 like the report: mounted colored lamps.
    for (let i = 0; i < 12; i++) {
      registry.add(
        shadowLight({
          color: i % 2 ? [1, 0, 1] : [0, 1, 1],
          range: 14,
        }),
        (i % 4) * 6 - 9,
        28.5 + (i % 3),
        Math.floor(i / 4) * 6 - 6,
      );
    }

    const stats = makeStats();
    const raw = grid as unknown as {
      gridData: Uint16Array;
      lightData: Float32Array;
    };
    const sample = {
      color: [0, 0, 0] as [number, number, number],
      count: 0,
      claim: 0,
      windowFade: 1,
    };

    // Altitudes from the exact report through extreme overhead views; the
    // lateral offsets stand in for aspect/FOV framing differences, which
    // move only where the camera POSITION ends up.
    for (const y of [44.744, 60, 120, 300]) {
      for (const [dx, dz] of [
        [0, 0],
        [-0.654, 1.867],
        [30, -30],
      ]) {
        for (const caps of [16, 8, 0]) {
          grid.setTierCaps({
            maxClusteredLights: caps,
            maxLightsPerCell: 8,
            analyticRadius: 64,
            fluidSpecularStrength: 1,
            blockLightOwnership: caps > 0 ? 1 : 0,
          });
          grid.update(dx, y, dz, stats);

          expect(grid.selectedCount).toBeLessThanOrEqual(caps);
          for (let n = 0; n < raw.lightData.length; n++) {
            if (!Number.isFinite(raw.lightData[n])) {
              throw new Error(`non-finite packed texel at ${n}`);
            }
          }
          for (let n = 0; n < raw.gridData.length; n++) {
            // Every nonzero slot's low byte is a 1-based reference into the
            // packed records; a reference past the live count would read
            // garbage rows in the shader — colored patches from nowhere.
            expect(raw.gridData[n] & 0xff).toBeLessThanOrEqual(
              grid.packedCount,
            );
          }

          // Roof-plane probe: with the flood sealed (mask 0), no mounted
          // holder may tint the plane above the hub, at any altitude.
          grid.sampleIrradiance([0, 30.5, 0], sample, { floodMask: 0 });
          expect(sample.color[0]).toBe(0);
          expect(sample.color[1]).toBe(0);
          expect(sample.color[2]).toBe(0);
          expect(Number.isFinite(sample.claim)).toBe(true);
        }
      }
    }
  });
});
