import {
  type BufferGeometry,
  Group,
  InstancedMesh,
  type Material,
  type Object3D,
  PerspectiveCamera,
} from "three/webgpu";
import { describe, expect, it } from "vitest";

import { PARTICLE_BLOOM_EXEMPT_LAYER, TRANSPARENT_MEDIUM_KEY } from "./layer";
import { ParticleSystem } from "./system";
import type { ParticleConfig, ParticleWorld } from "./types";

/**
 * Just enough world for unlit, physics-free particles: dry everywhere, or
 * under water below `waterBelow`.
 */
function stubWorld(waterBelow = -Infinity) {
  const added: Object3D[] = [];
  const world = {
    isInitialized: true,
    add: (object: Object3D) => added.push(object),
    remove: () => {},
    getBlockAt: () => null,
    isFluidOrWaterloggedAt: (_x: number, y: number) => y < waterBelow,
  } as unknown as ParticleWorld;
  return { world, added };
}

const CUBE: ParticleConfig = {
  blend: "normal",
  shape: "cube",
  lifetimeSec: { min: 1, max: 1 },
  size: { min: 0.1, max: 0.1 },
  sizeOverLife: { from: 1, to: 1 },
  alphaOverLife: { from: 1, to: 0 },
  palette: ["#ffffff"],
  riseAccel: 0,
  dragPerSec: 0,
  turbulence: 0,
  spinRadPerSec: 0,
};

const at = { x: 0, y: 0, z: 0 };
const still = { min: 0, max: 0 };
const camera = { getWorldQuaternion: (q: unknown) => q } as never;

function layerMeshes(system: ParticleSystem) {
  const group = (system as unknown as { group: Object3D }).group;
  return group.children.filter((child) => "isInstancedMesh" in child);
}

describe("near-camera fade", () => {
  const mist: ParticleConfig = {
    ...CUBE,
    shape: "billboard",
    alphaOverLife: { from: 0.8, to: 0.8 },
    nearFade: { start: 0.5, end: 1.5 },
  };

  it("fades by forward depth and restores hidden particles after backing away", () => {
    const { world } = stubWorld();
    const system = new ParticleSystem(world, { maxFlashLights: 0 });
    const head = new Group();
    const lens = new PerspectiveCamera();
    head.add(lens);
    head.position.set(4, 0, 2);
    head.rotation.y = -Math.PI / 2;
    system.prewarm(mist);
    system.update(1, lens);
    for (const [x, z] of [[4.25, 0.5], [5, 2], [6, 2]]) {
      system.burst(mist, { position: { x, y: 0, z }, count: 1, speed: still });
    }
    system.update(0, lens);
    const draw = layerMeshes(system).find(
      (m): m is InstancedMesh => m instanceof InstancedMesh && m.count > 0,
    )!;
    const alpha = draw.geometry.getAttribute("instanceAlpha");
    expect(draw.count).toBe(2);
    expect(alpha.getX(0)).toBeCloseTo(0.4);
    expect(alpha.getX(1)).toBeCloseTo(0.8);
    head.position.x -= 2;
    system.update(0, lens);
    expect(draw.count).toBe(3);
    expect(alpha.getX(0)).toBeCloseTo(0.8);
    system.dispose();
  });

  it("shares identical fades but keeps the unfaded layer and other ranges separate", () => {
    const { world } = stubWorld();
    const system = new ParticleSystem(world, { maxFlashLights: 0 });
    system.prewarm({ ...mist, nearFade: undefined });
    const base = layerMeshes(system).length;
    system.prewarm(mist);
    system.prewarm({ ...mist, nearFade: { start: 0.5, end: 1.5 } });
    expect(layerMeshes(system).length).toBe(base + 2);
    system.prewarm({ ...mist, nearFade: { start: 0.5, end: 2 } });
    expect(layerMeshes(system).length).toBe(base + 4);
    system.dispose();
  });

  it("rejects invalid intervals and depth-writing particles during prewarm", () => {
    const { world } = stubWorld();
    const system = new ParticleSystem(world, { maxFlashLights: 0 });
    for (const [start, end] of [[-1, 1], [1, 1], [1, 0], [0, Infinity], [NaN, 2]]) {
      expect(() => system.prewarm({ ...mist, nearFade: { start, end } })).toThrow(
        /nearFade/,
      );
    }
    expect(() => system.prewarm({ ...mist, isCutout: true })).toThrow(/isCutout/);
    system.dispose();
  });
});

describe("particles that cast no shadow", () => {
  it("draw under a root of their own that no depth pass may draw", () => {
    const { world, added } = stubWorld();
    const system = new ParticleSystem(world, { maxFlashLights: 0 });
    system.prewarm(CUBE);
    system.prewarm({ ...CUBE, castsShadow: false });
    // `markNeverCaster` (@voxelize/core) is honoured on the scene's own children.
    const roots = added.filter((root) => root.userData.isNeverCaster === true);
    expect(roots).toHaveLength(1);
    // A soft layer draws through two meshes, one per medium.
    expect(roots[0].children).toHaveLength(2);
    // The warmup's own particles go first.
    system.update(1, camera);
    system.burst({ ...CUBE, castsShadow: false }, { position: at, count: 3, speed: still });
    system.update(0, camera);
    const drawn = (root: Object3D) =>
      root.children.reduce((sum, mesh) => sum + ((mesh as InstancedMesh).count ?? 0), 0);
    expect(drawn(roots[0])).toBe(3);
    for (const root of added) if (root !== roots[0]) expect(drawn(root)).toBe(0);
    system.dispose();
  });

  it("are the exception: a look that says nothing shades the ground as it did", () => {
    const { world, added } = stubWorld();
    const system = new ParticleSystem(world, { maxFlashLights: 0 });
    const before = layerMeshes(system).length;
    system.prewarm({ ...CUBE, layerGroup: "dust" });
    system.prewarm({ ...CUBE, layerGroup: "dust", castsShadow: true });
    expect(layerMeshes(system).length - before).toBe(2);
    expect(added.find((root) => root.userData.isNeverCaster)?.children).toHaveLength(0);
    system.dispose();
  });
});

describe("particles that lie over what is behind them", () => {
  it("say so on both draws of a layer of their own, by the key the blend reads", () => {
    const { world } = stubWorld();
    const system = new ParticleSystem(world, { maxFlashLights: 0 });
    system.prewarm({ ...CUBE, layerGroup: "mist" });
    const before = layerMeshes(system).length;
    system.prewarm({ ...CUBE, layerGroup: "mist", isVeil: true });
    const veils = layerMeshes(system).filter(
      (mesh) => (mesh as InstancedMesh<BufferGeometry, Material>).material.userData.oitVeil,
    );
    expect(veils).toEqual(layerMeshes(system).slice(before));
    expect(veils).toHaveLength(2);
    system.dispose();
  });
});

describe("bloom-exempt particle layers", () => {
  it("join the exempt channel as well as the main one, and say so", () => {
    const { world } = stubWorld();
    const system = new ParticleSystem(world, { maxFlashLights: 0 });
    system.prewarm({ ...CUBE, isBloomExempt: true });
    const exempt = system.getBloomExemptMeshes();
    // A soft layer draws through two meshes, one per medium.
    expect(exempt).toHaveLength(2);
    for (const mesh of exempt) {
      expect(mesh.layers.isEnabled(PARTICLE_BLOOM_EXEMPT_LAYER)).toBe(true);
      expect(mesh.layers.isEnabled(0)).toBe(true);
      expect(mesh.userData.isBloomExempt).toBe(true);
    }
  });

  it("never share a layer with a look bloom may take", () => {
    const { world } = stubWorld();
    const system = new ParticleSystem(world, { maxFlashLights: 0 });
    system.prewarm(CUBE);
    const before = layerMeshes(system).length;
    system.prewarm({ ...CUBE, isBloomExempt: true });
    expect(layerMeshes(system).length - before).toBe(2);
    for (const mesh of layerMeshes(system)) {
      if (mesh.userData.isBloomExempt) continue;
      expect(mesh.layers.isEnabled(PARTICLE_BLOOM_EXEMPT_LAYER)).toBe(false);
    }
  });

  it("use the channel the system was given", () => {
    const { world } = stubWorld();
    const system = new ParticleSystem(world, {
      maxFlashLights: 0,
      bloomExemptLayer: 12,
    });
    system.prewarm({ ...CUBE, isBloomExempt: true });
    const [mesh] = system.getBloomExemptMeshes();
    expect(mesh.layers.isEnabled(12)).toBe(true);
    expect(mesh.layers.isEnabled(PARTICLE_BLOOM_EXEMPT_LAYER)).toBe(false);
  });
});

describe("camera layers", () => {
  it("lets a camera hide live effects above and below water independently of the world", () => {
    const { world } = stubWorld(1);
    const system = new ParticleSystem(world, { maxFlashLights: 0 });
    const lens = new PerspectiveCamera();
    system.prewarm(CUBE);
    const n = layerMeshes(system).length;
    system.prewarm({ ...CUBE, cameraLayer: 0 });
    expect(layerMeshes(system)).toHaveLength(n);
    const hint = { ...CUBE, cameraLayer: 7 };
    lens.layers.enable(7);
    system.prewarm(hint);
    const views = layerMeshes(system).slice(n);
    expect(views).toHaveLength(2);
    system.update(1, lens);
    for (const y of [0, 2]) {
      system.burst(hint, { position: { ...at, y }, count: 1, speed: still });
    }
    system.update(0, lens);
    expect(layerMeshes(system)).toHaveLength(n + 2);
    for (const mesh of views) {
      expect((mesh as InstancedMesh).count).toBe(1);
      expect(mesh.layers.test(lens.layers)).toBe(true);
    }
    lens.layers.disable(7);
    for (const mesh of views) expect(mesh.layers.test(lens.layers)).toBe(false);
    expect(layerMeshes(system)[0].layers.test(lens.layers)).toBe(true);
    system.dispose();
  });

  it("keeps the bloom channel on a cutout and rejects aliases outside 0–31", () => {
    const { world } = stubWorld();
    const system = new ParticleSystem(world, { maxFlashLights: 0 });
    system.prewarm({ ...CUBE, cameraLayer: 31, isCutout: true, isBloomExempt: true });
    const [mesh] = system.getBloomExemptMeshes();
    expect(mesh.layers.isEnabled(31)).toBe(true);
    expect(mesh.layers.isEnabled(0)).toBe(false);
    expect(mesh.layers.isEnabled(PARTICLE_BLOOM_EXEMPT_LAYER)).toBe(true);
    for (const cameraLayer of [-1, 32, NaN, 0.5]) {
      expect(() => system.prewarm({ ...CUBE, cameraLayer })).toThrow(/cameraLayer/);
    }
    system.dispose();
  });
});

describe("layer groups", () => {
  it("give a feature its own capacity, so a big burst cannot starve others", () => {
    const { world } = stubWorld();
    const system = new ParticleSystem(world, {
      maxFlashLights: 0,
      capacityPerLayer: 4,
    });
    const grouped = { ...CUBE, layerGroup: "big-burst" };
    system.prewarm(CUBE);
    system.prewarm(grouped);
    // Let the prewarm's throwaway particles expire first.
    system.update(1, camera);
    // The group's burst fills its own layer to the cap ...
    system.burst(grouped, { position: at, count: 10, speed: still });
    // ... and the shared layer still takes every one of its particles.
    system.burst(CUBE, { position: at, count: 3, speed: still });
    system.update(0, camera);
    const counts = layerMeshes(system).map(
      (mesh) => (mesh as unknown as { count: number }).count,
    );
    expect(counts).toContain(4);
    expect(counts).toContain(3);
  });
});

describe("single-pass quads", () => {
  const materialOf = (mesh: Object3D) =>
    (mesh as unknown as { material: { forceSinglePass: boolean } }).material;

  it("draw double-sided quads in one pass, and leave cubes alone", () => {
    const { world } = stubWorld();
    const system = new ParticleSystem(world, { maxFlashLights: 0 });
    system.prewarm({ ...CUBE, shape: "quad" });
    system.prewarm(CUBE);
    // A plane has four corners, a box twenty-four.
    const isQuad = (mesh: Object3D) =>
      (
        mesh as unknown as {
          geometry: { attributes: { position: { count: number } } };
        }
      ).geometry.attributes.position.count === 4;
    const meshes = layerMeshes(system);
    const quad = meshes.find(isQuad);
    const cube = meshes.find((mesh) => !isQuad(mesh));
    expect(quad && materialOf(quad).forceSinglePass).toBe(true);
    expect(cube && materialOf(cube).forceSinglePass).toBe(false);
  });
});

describe("soft layer render order", () => {
  const depthWrites = (mesh: Object3D) =>
    (mesh as unknown as { material: { depthWrite: boolean } }).material
      .depthWrite;

  it("puts soft layers at the given order and keeps cutouts at 0", () => {
    const { world } = stubWorld();
    const system = new ParticleSystem(world, {
      maxFlashLights: 0,
      softLayerRenderOrder: 100000.5,
    });
    system.prewarm(CUBE);
    system.prewarm({ ...CUBE, isCutout: true });
    const meshes = layerMeshes(system);
    const soft = meshes.filter((mesh) => !depthWrites(mesh));
    const cutout = meshes.filter(depthWrites);
    expect(soft.length).toBeGreaterThan(0);
    expect(cutout.length).toBeGreaterThan(0);
    for (const mesh of soft) expect(mesh.renderOrder).toBe(100000.5);
    for (const mesh of cutout) expect(mesh.renderOrder).toBe(0);
  });

  it("defaults every layer to 0", () => {
    const { world } = stubWorld();
    const system = new ParticleSystem(world, { maxFlashLights: 0 });
    system.prewarm(CUBE);
    system.prewarm({ ...CUBE, isCutout: true });
    for (const mesh of layerMeshes(system)) expect(mesh.renderOrder).toBe(0);
  });
});

describe("soft layers split by medium", () => {
  it("keeps every mesh available for warmup, then wakes only occupied draws on request", () => {
    const { world } = stubWorld(0);
    const system = new ParticleSystem(world, { maxFlashLights: 0 });
    const spray = { ...CUBE, lifetimeSec: { min: 0.04, max: 0.04 } };
    const chip = { ...spray, isCutout: true };
    system.prewarm(spray);
    system.prewarm(chip);
    system.update(0.05, camera);
    const draws = layerMeshes(system);
    const visible = () => draws.filter((m) => m.visible);
    expect(visible().length).toBe(draws.length);
    system.setCullEmptyDraws(true);
    expect(visible()).toHaveLength(0);
    for (const y of [-3, 3, -1]) {
      system.burst(spray, { position: { ...at, y }, count: 1, speed: still });
      system.update(0, camera);
      expect(visible()).toHaveLength(1);
      expect(visible()[0].userData[TRANSPARENT_MEDIUM_KEY]).toBe(
        y < 0 ? "water" : "air",
      );
      system.update(0.05, camera);
      expect(visible()).toHaveLength(0);
    }
    system.burst(chip, { position: at, count: 1, speed: still });
    system.update(0, camera);
    expect(visible()).toHaveLength(1);
    expect(visible()[0].userData[TRANSPARENT_MEDIUM_KEY]).toBeUndefined();
    system.setCullEmptyDraws(false);
    expect(visible().length).toBe(draws.length);
    system.update(0.05, camera);
    expect(visible().length).toBe(draws.length);
    expect(layerMeshes(system)).toHaveLength(draws.length);
    system.dispose();
  });

  const countIn = (system: ParticleSystem, medium: string) =>
    layerMeshes(system)
      .filter((mesh) => mesh.userData[TRANSPARENT_MEDIUM_KEY] === medium)
      .reduce(
        (sum, mesh) => sum + (mesh as unknown as { count: number }).count,
        0,
      );

  it("draw the particles in water through a mesh of their own", () => {
    const { world } = stubWorld(0);
    const system = new ParticleSystem(world, { maxFlashLights: 0 });
    system.prewarm(CUBE);
    system.update(1, camera);
    // Mist over a pool and sparks on its bed, from one layer.
    system.burst(CUBE, {
      position: { x: 0, y: 3, z: 0 },
      count: 2,
      speed: still,
    });
    system.burst(CUBE, {
      position: { x: 0, y: -3, z: 0 },
      count: 3,
      speed: still,
    });
    system.update(0, camera);
    expect(countIn(system, "air")).toBe(2);
    expect(countIn(system, "water")).toBe(3);
  });

  it("keep a cutout layer on one mesh that names no medium", () => {
    const { world } = stubWorld(0);
    const system = new ParticleSystem(world, { maxFlashLights: 0 });
    system.prewarm({ ...CUBE, isCutout: true });
    const cutouts = layerMeshes(system).filter(
      (mesh) =>
        (mesh as unknown as { material: { depthWrite: boolean } }).material
          .depthWrite,
    );
    expect(cutouts).toHaveLength(1);
    expect(cutouts[0].userData[TRANSPARENT_MEDIUM_KEY]).toBeUndefined();
  });
});
