import {
  DepthTexture,
  PerspectiveCamera,
  type Renderer,
  RenderTarget,
  Vector3,
} from "three/webgpu";
import { describe, expect, it } from "vitest";

import { LensFlareEffect } from "./lens-flare";
import { ToneMapEffect } from "./tone-map";

/** Counts the effect's own draws (the one-pixel visibility pass). */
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
  blend: { value: number };
};

const frame = new RenderTarget(160, 90);
const depth = new DepthTexture(160, 90);

describe("LensFlareEffect", () => {
  it("flares a light ahead of the lens, at its place in the frame", () => {
    const camera = lookingAt(new Vector3(0, 0.3, -1));
    const flare = new LensFlareEffect(camera);
    flare.light.direction.set(0, 0.3, -1).normalize();
    flare.light.intensity = 1;
    const { renderer, draws } = fakeRenderer();
    flare.update(renderer, frame, { depth, delta: 1 / 60 });
    const internals = flare as unknown as Internals;
    expect(internals.active.value).toBe(1);
    expect(internals.sunUv.value.x).toBeCloseTo(0.5, 3);
    expect(internals.sunUv.value.y).toBeCloseTo(0.5, 3);
    // One one-pixel visibility pass, and nothing else.
    expect(draws).toEqual(["LensFlare.visibility1"]);
    // Its first frame takes the visibility as it is; later ones ease.
    expect(internals.blend.value).toBe(1);
    flare.update(renderer, frame, { depth, delta: 0.05 });
    expect(internals.blend.value).toBeCloseTo(1 - Math.exp(-0.05 / 0.12), 5);
  });

  it("measures what lies before the light against the light's own hue", () => {
    // The visibility pass divides the frame's hue at the light by this, so
    // a setting sun is not tinted twice and a stained pane before it tints
    // the flare by the pane alone.
    const camera = lookingAt(new Vector3(0, 0.3, -1));
    const flare = new LensFlareEffect(camera);
    flare.light.direction.set(0, 0.3, -1).normalize();
    flare.light.intensity = 1;
    flare.light.color.setRGB(1, 0.6, 0.3);
    const { renderer } = fakeRenderer();
    flare.update(renderer, frame, { depth, delta: 1 / 60 });
    const hue = (flare as unknown as { lightHue: { value: Vector3 } }).lightHue.value;
    expect(hue.x).toBeCloseTo(1, 5);
    expect(hue.y).toBeCloseTo(0.6, 5);
    expect(hue.z).toBeCloseTo(0.3, 5);
    // A dimmer light of the same colour has the same hue.
    flare.light.color.setRGB(0.5, 0.3, 0.15);
    flare.update(renderer, frame, { depth, delta: 1 / 60 });
    expect(hue.y).toBeCloseTo(0.6, 5);
  });

  it("builds its pass in the first frame drawn, sun or not", () => {
    const camera = lookingAt(new Vector3(0, 0, -1));
    const flare = new LensFlareEffect(camera);
    const { renderer, draws } = fakeRenderer();
    flare.light.intensity = 0;
    flare.update(renderer, frame, { depth, delta: 1 / 60 });
    expect(draws).toEqual(["LensFlare.visibility1"]);
    flare.update(renderer, frame, { depth, delta: 1 / 60 });
    expect(draws).toHaveLength(1);
  });

  it("costs nothing with the light behind the camera, off the frame, or dark", () => {
    const camera = lookingAt(new Vector3(0, 0, -1));
    const flare = new LensFlareEffect(camera);
    const { renderer, draws } = fakeRenderer();
    const internals = flare as unknown as Internals;
    // Its one build draw, as the first frame drawn.
    flare.update(renderer, frame, { depth, delta: 1 / 60 });
    draws.length = 0;

    flare.light.intensity = 1;
    flare.light.direction.set(0, 0, 1); // behind
    flare.update(renderer, frame, { depth, delta: 1 / 60 });
    expect(internals.active.value).toBe(0);

    flare.light.direction.set(1, 0, -0.2).normalize(); // far off to the side
    flare.update(renderer, frame, { depth, delta: 1 / 60 });
    expect(internals.active.value).toBe(0);

    flare.light.direction.set(0, 0, -1);
    flare.light.intensity = 0; // night, or under cloud
    flare.update(renderer, frame, { depth, delta: 1 / 60 });
    expect(internals.active.value).toBe(0);

    // Switched off: nothing, whatever the light.
    flare.light.intensity = 1;
    flare.enabled = false;
    flare.update(renderer, frame, { depth, delta: 1 / 60 });
    expect(internals.active.value).toBe(0);
    flare.enabled = true;

    // No scene depth to test occlusion against: no flare.
    flare.light.intensity = 1;
    flare.update(renderer, frame, { depth: null, delta: 1 / 60 });
    expect(internals.active.value).toBe(0);

    expect(draws).toEqual([]);
  });
});

describe("ToneMapEffect", () => {
  it("switches its curve per draw, building nothing", () => {
    const toneMap = new ToneMapEffect({ operator: "highlights" });
    const index = (toneMap as unknown as { operatorIndex: { value: number } }).operatorIndex;
    expect(index.value).toBe(0);
    toneMap.setOperator("agx");
    expect(toneMap.operator).toBe("agx");
    expect(index.value).toBe(1);
    toneMap.setOperator("neutral");
    expect(index.value).toBe(3);
  });
});
