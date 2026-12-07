import {
  DepthTexture,
  PerspectiveCamera,
  type Renderer,
  RenderTarget,
  Vector3,
} from "three/webgpu";
import { describe, expect, it } from "vitest";

import { POST_QUALITY_PRESETS } from "../quality";
import { GodRaysEffect } from "./god-rays";

/** Counts the effect's own draws, by the target each went to. */
function fakeRenderer() {
  const draws: string[] = [];
  let target: RenderTarget | null = null;
  const renderer = {
    setRenderTarget(next: RenderTarget | null) {
      target = next;
    },
    render() {
      draws.push(target?.texture.name ?? "screen");
    },
  };
  return { renderer: renderer as unknown as Renderer, draws };
}

const lookingAt = (target: Vector3) => {
  const camera = new PerspectiveCamera(70, 16 / 9, 0.1, 1000);
  camera.lookAt(target);
  camera.updateMatrixWorld();
  return camera;
};

type Internals = {
  active: { value: number };
  sunUv: { value: { x: number; y: number } };
  mask: RenderTarget;
  shafts: RenderTarget;
};

const frame = new RenderTarget(160, 90);
const depth = new DepthTexture(160, 90);

describe("GodRaysEffect", () => {
  it("gathers the open sky toward a light ahead of the lens, in two half-size passes", () => {
    const camera = lookingAt(new Vector3(0, 0.2, -1));
    const rays = new GodRaysEffect(camera);
    rays.setSize(1600, 900);
    rays.light.direction.set(0, 0.2, -1).normalize();
    rays.light.intensity = 1;
    const { renderer, draws } = fakeRenderer();
    rays.update(renderer, frame, { depth, delta: 1 / 60 });
    const internals = rays as unknown as Internals;
    expect(internals.active.value).toBe(1);
    expect(internals.sunUv.value.x).toBeCloseTo(0.5, 3);
    expect(draws).toEqual(["GodRays.mask", "GodRays.shafts"]);
    expect([internals.mask.width, internals.mask.height]).toEqual([800, 450]);
    expect([internals.shafts.width, internals.shafts.height]).toEqual([800, 450]);
  });

  it("builds both passes in the first frame drawn, then costs nothing while the light is away", () => {
    const camera = lookingAt(new Vector3(0, 0, -1));
    const rays = new GodRaysEffect(camera);
    const { renderer, draws } = fakeRenderer();
    const internals = rays as unknown as Internals;
    rays.light.intensity = 0;
    rays.update(renderer, frame, { depth, delta: 1 / 60 });
    expect(draws).toEqual(["GodRays.mask", "GodRays.shafts"]);
    draws.length = 0;

    rays.light.intensity = 1;
    rays.light.direction.set(0, 0, 1); // behind
    rays.update(renderer, frame, { depth, delta: 1 / 60 });
    rays.light.direction.set(1, 0, -0.2).normalize(); // far off to the side
    rays.update(renderer, frame, { depth, delta: 1 / 60 });
    rays.light.direction.set(0, 0, -1);
    rays.enabled = false; // switched off
    rays.update(renderer, frame, { depth, delta: 1 / 60 });
    rays.enabled = true;
    rays.update(renderer, frame, { depth: null, delta: 1 / 60 }); // no depth
    expect(internals.active.value).toBe(0);
    expect(draws).toEqual([]);
  });

  it("is part of high and ultra only", () => {
    expect(POST_QUALITY_PRESETS.low.godRays).toBe(false);
    expect(POST_QUALITY_PRESETS.medium.godRays).toBe(false);
    expect(POST_QUALITY_PRESETS.high.godRays).toBe(true);
    expect(POST_QUALITY_PRESETS.ultra.godRays).toBe(true);
  });
});
