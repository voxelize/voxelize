import {
  Color,
  DepthTexture,
  FloatType,
  PerspectiveCamera,
  type Renderer,
  RenderTarget,
} from "three/webgpu";
import { describe, expect, it, vi } from "vitest";

import { Clouds } from "./clouds";
import { VolumetricClouds } from "./volumetric-clouds";

vi.mock("./workers/clouds-worker.ts?worker&inline", () => ({
  default: class {},
}));
vi.mock("./workers/volumetric-clouds-worker.ts?worker&inline", () => ({
  default: class {},
}));
vi.mock("../../libs/worker-pool", () => ({
  WorkerPool: class {
    addJob() {}
    terminate() {}
  },
}));

const sceneTarget = (width: number, height: number) =>
  new RenderTarget(width, height, {
    depthTexture: new DepthTexture(width, height, FloatType),
  });

/** What the march asks of a renderer. Each view is a frame of its own to it.
 * Records the target of every render. */
function fakeRenderer() {
  let bound: RenderTarget | null = null;
  const drawn: (RenderTarget | null)[] = [];
  const renderer = {
    info: { frame: 0 },
    getRenderTarget: () => bound,
    setRenderTarget: (target: RenderTarget | null) => void (bound = target),
    getClearAlpha: () => 1,
    getClearColor: (out: Color) => out.set(0x336699),
    setClearColor: () => {},
    copyTextureToTexture: () => {},
    render: () => void drawn.push(bound),
  };
  return {
    renderer: renderer as unknown as Renderer,
    info: renderer.info,
    drawn,
  };
}

describe("VolumetricClouds with two views in a frame", () => {
  it("marches each of them at half its size, in a target it keeps", () => {
    const deck = new VolumetricClouds({}, new Clouds().shared);
    deck.visible = true;
    const { coarse, coarseReady, coarseSize, frameSize } = deck["uniforms"];
    const { renderer, info, drawn } = fakeRenderer();
    const main = sceneTarget(1280, 720);
    const mirror = sceneTarget(141, 152);
    const camera = new PerspectiveCamera();
    const beyond = new PerspectiveCamera();
    const view = (target: RenderTarget, eye: PerspectiveCamera) => {
      info.frame++;
      renderer.setRenderTarget(target);
      deck.prepare(renderer, eye);
      const march = drawn.at(-1)!;
      expect(renderer.getRenderTarget()).toBe(target);
      expect(coarse.value).toBe(march.texture);
      expect(coarseReady.value).toBe(1);
      expect(coarseSize.value.toArray()).toEqual([march.width, march.height]);
      expect(frameSize.value.toArray()).toEqual([target.width, target.height]);
      return march;
    };

    const inMirror = view(mirror, beyond);
    const inMain = view(main, camera);
    expect([inMirror.width, inMirror.height]).toEqual([71, 76]);
    expect([inMain.width, inMain.height]).toEqual([640, 360]);
    const gone = vi.fn();
    inMirror.addEventListener("dispose", gone);
    for (let frame = 0; frame < 3; frame++) {
      expect(view(mirror, beyond)).toBe(inMirror);
      expect(view(main, camera)).toBe(inMain);
    }
    expect(gone).not.toHaveBeenCalled();
    expect(drawn).toHaveLength(8);

    // The window grows. Until the next march nobody binds the one that went.
    main.setSize(1600, 900);
    expect(coarse.value).not.toBe(inMain.texture);
    expect(coarseReady.value).toBe(0);
    const larger = view(main, camera);
    expect([larger.width, larger.height]).toEqual([800, 450]);
    expect(gone).not.toHaveBeenCalled();
    mirror.dispose();
    expect(gone).toHaveBeenCalledTimes(1);
    expect(coarse.value).toBe(larger.texture);

    const last = vi.fn();
    larger.addEventListener("dispose", last);
    deck.dispose();
    expect(last).toHaveBeenCalledTimes(1);
  });
});
