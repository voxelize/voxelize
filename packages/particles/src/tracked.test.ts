import { type Object3D, PerspectiveCamera } from "three/webgpu";
import { describe, expect, it } from "vitest";

import type { ParticleLayer } from "./layer";
import { ParticleSystem } from "./system";
import type { ParticleConfig, ParticleWorld } from "./types";

function stubWorld() {
  return {
    isInitialized: true,
    add: (_object: Object3D) => {},
    remove: () => {},
    getBlockAt: () => null,
    isFluidOrWaterloggedAt: () => false,
  } as unknown as ParticleWorld;
}

const BUBBLE: ParticleConfig = {
  blend: "normal",
  shape: "billboard",
  palette: ["#ffffff"],
  dragPerSec: 0,
  riseAccel: 0,
  turbulence: 0,
  lifetimeSec: { min: 2.4, max: 2.4 },
  size: { min: 1, max: 1 },
  sizeOverLife: { from: 1, to: 1 },
  alphaOverLife: { from: 1, to: 0 },
};
const RISE = {
  speed: { min: 0.1, max: 0.1 },
  direction: { x: 0, y: 1, z: 0 },
  spreadRad: 0,
};

function layersOf(system: ParticleSystem): ParticleLayer[] {
  return [
    ...(
      system as unknown as { layers: Map<string, ParticleLayer> }
    ).layers.values(),
  ];
}

function find(system: ParticleSystem, serial: number) {
  for (const layer of layersOf(system)) {
    for (let i = 0; i < layer.alive; i += 1) {
      if (layer.serial[i] === serial) {
        return { x: layer.posX[i], y: layer.posY[i], z: layer.posZ[i] };
      }
    }
  }
  return null;
}

describe("a tracked particle", () => {
  it("is drawn where it is placed, after the step, and keeps its name through swap-removes", () => {
    const system = new ParticleSystem(stubWorld());
    const camera = new PerspectiveCamera();
    const brief = system.spawnOne(
      BUBBLE,
      { x: 0, y: 0, z: 0 },
      {
        ...RISE,
        speed: { min: 0, max: 0 },
      },
    );
    expect(brief).toBeUndefined();
    // A short-lived neighbour that dies first, so the tracked one is moved.
    system.spawnOne(
      { ...BUBBLE, lifetimeSec: { min: 0.05, max: 0.05 } },
      { x: 9, y: 9, z: 9 },
      RISE,
    );
    const serial = system.spawnTracked(BUBBLE, { x: 1, y: 2, z: 3 }, RISE);
    expect(serial).toBeGreaterThan(0);

    const dt = 1 / 60;
    for (let frame = 0; frame < 30; frame += 1) {
      const x = 1 + frame * 0.05;
      const y = 2 + frame * 0.01 + frame * dt * 0.1;
      expect(system.placeTracked(serial, x, y, 3, dt)).toBe(true);
      system.update(dt, camera);
      const at = find(system, serial);
      expect(at).not.toBeNull();
      expect(at!.x).toBeCloseTo(x, 5);
      expect(at!.y).toBeCloseTo(y, 5);
      expect(at!.z).toBeCloseTo(3, 5);
    }
  });

  it("says so once it has died, and never moves an untracked particle", () => {
    const system = new ParticleSystem(stubWorld());
    const camera = new PerspectiveCamera();
    const serial = system.spawnTracked(
      { ...BUBBLE, lifetimeSec: { min: 0.1, max: 0.1 } },
      { x: 0, y: 0, z: 0 },
      RISE,
    );
    expect(system.placeTracked(serial, 5, 5, 5, 1 / 60)).toBe(true);
    for (let frame = 0; frame < 10; frame += 1) system.update(1 / 60, camera);
    expect(system.placeTracked(serial, 5, 5, 5, 1 / 60)).toBe(false);
    expect(system.placeTracked(0, 5, 5, 5, 1 / 60)).toBe(false);
  });
});
