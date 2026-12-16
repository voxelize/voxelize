import type { Renderer } from "three/webgpu";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AtlasTexture } from "./textures";

const first = { startU: 0.125, startV: 0.625, endU: 0.375, endV: 0.875 };
const second = { ...first, startU: 0.625, endU: 0.875 };
const image = () =>
  ({ complete: true, naturalWidth: 2, naturalHeight: 2 }) as HTMLImageElement;
const a = image(),
  b = image();
const loop: [number, HTMLImageElement][] = [
  [100, a],
  [100, b],
];

// A two-texel source with a one-texel border. The canvas spy returns
// different top and bottom alpha, so swapping channels cannot pass.
function scene(count = 2) {
  const getImageData = vi.fn(() => {
    const data = new Uint8ClampedArray(4 * 4 * 4);
    for (let y = 0; y < 4; y++)
      for (let x = 0; x < 4; x++)
        data.set([32, 48, 67, 24 + y * 60 + x], (y * 4 + x) * 4);
    return { data };
  });
  const drawImage = vi.fn(),
    putImageData = vi.fn();
  vi.stubGlobal("document", {
    createElement: () => {
      const ctx = new Proxy(
        { drawImage, putImageData, getImageData },
        {
          get: (object, key) => Reflect.get(object, key) ?? (() => {}),
        },
      );
      return { getContext: () => ctx };
    },
  });
  const atlas = new AtlasTexture(count, 2, undefined, "mip-aniso");
  atlas.animationClock = () => 0;
  const writeTexture = vi.fn(),
    copyExternalImageToTexture = vi.fn(),
    generateMipmaps = vi.fn();
  const texture = { format: "rgba8unorm-srgb" };
  const renderer = {
    backend: {
      isWebGPUBackend: true,
      device: { queue: { writeTexture, copyExternalImageToTexture } },
      textureUtils: { generateMipmaps },
      get: () => ({ texture }),
    },
  } as unknown as Renderer;
  drawImage.mockClear();
  return {
    atlas,
    renderer,
    texture,
    getImageData,
    drawImage,
    putImageData,
    writeTexture,
    copyExternalImageToTexture,
    generateMipmaps,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a byte budget for image sequences", () => {
  it("pads once per source, shares across faces and mirrors both tile orientations", () => {
    const {
      atlas,
      getImageData,
      drawImage,
      putImageData,
      writeTexture,
      renderer,
      generateMipmaps,
    } = scene();
    atlas.registerAnimation(first, loop, 0, 256);
    atlas.registerAnimation(second, loop, 0, 256);
    expect(getImageData).toHaveBeenCalledTimes(2);
    expect(drawImage).toHaveBeenCalledTimes(2 * 9);
    expect(putImageData).toHaveBeenCalledTimes(2);
    expect(putImageData.mock.calls[0][0]).toBe(putImageData.mock.calls[1][0]);
    expect(putImageData.mock.calls[0].slice(1)).toEqual([0, 0]);
    expect(atlas.isRangePainted(first)).toBe(true);
    atlas.flushAnimationPatches(renderer);
    expect(writeTexture).toHaveBeenCalledTimes(2);
    expect(generateMipmaps).toHaveBeenCalledTimes(1);
    const [dst, pixels, layout, extent] = writeTexture.mock.calls[0];
    expect(dst.origin).toEqual({ x: 0, y: 4 });
    expect(writeTexture.mock.calls[1][0].origin).toEqual({ x: 4, y: 4 });
    expect(pixels).toBe(writeTexture.mock.calls[1][1]);
    expect(layout.bytesPerRow).toBe(16);
    expect(extent).toEqual({ width: 4, height: 4 });
    expect(Array.from(pixels.slice(0, 4))).toEqual([32, 48, 67, 204]);
    expect(Array.from(pixels.slice(-4))).toEqual([32, 48, 67, 27]);
    atlas.tickAnimations(0.09);
    atlas.flushAnimationPatches(renderer);
    expect(writeTexture).toHaveBeenCalledTimes(2);
    atlas.tickAnimations(0.11);
    atlas.flushAnimationPatches(renderer);
    expect(writeTexture).toHaveBeenCalledTimes(4);
    expect(generateMipmaps).toHaveBeenCalledTimes(2);
    expect(drawImage).toHaveBeenCalledTimes(18);
  });
  it("uses the original path on a miss and the cached image on return", () => {
    const {
      atlas,
      getImageData,
      renderer,
      writeTexture,
      copyExternalImageToTexture,
    } = scene();
    atlas.registerAnimation(first, loop, 0, 128);
    atlas.flushAnimationPatches(renderer);
    atlas.tickAnimations(0.11);
    atlas.flushAnimationPatches(renderer);
    atlas.tickAnimations(0.21);
    atlas.flushAnimationPatches(renderer);
    expect(getImageData).toHaveBeenCalledTimes(1);
    expect(writeTexture).toHaveBeenCalledTimes(2);
    expect(copyExternalImageToTexture).toHaveBeenCalledTimes(1);
  });
  it("leaves uncached, blended and isolated images live", () => {
    const { atlas, renderer, copyExternalImageToTexture, getImageData } =
      scene();
    atlas.registerAnimation(first, loop);
    atlas.registerAnimation(second, loop, 4, 256);
    atlas.flushAnimationPatches(renderer);
    expect(copyExternalImageToTexture).toHaveBeenCalledTimes(2);
    expect(getImageData).not.toHaveBeenCalled();
    const one = scene(1);
    one.atlas.registerAnimation(
      { startU: 0, startV: 0, endU: 1, endV: 1 },
      loop,
      0,
      512,
    );
    expect(one.getImageData).not.toHaveBeenCalled();
  });
  it("falls back to a coherent full upload if the GPU copy is unavailable", () => {
    const { atlas, renderer, texture, putImageData, writeTexture } = scene();
    atlas.registerAnimation(first, loop, 0, 256);
    const before = atlas.version;
    atlas.flushAnimationPatches({} as Renderer);
    expect(atlas.version).toBeGreaterThan(before);
    atlas.tickAnimations(0.12);
    texture.format = "bgra8unorm";
    const version = atlas.version;
    atlas.flushAnimationPatches(renderer);
    expect(atlas.version).toBeGreaterThan(version);
    expect(putImageData).toHaveBeenCalledTimes(2);
    expect(writeTexture).not.toHaveBeenCalled();
  });
});

describe("atlas tile readback", () => {
  it("shares a strip for sibling slots only for this pass, and gives each reader its own RGBA pixels", async () => {
    const { atlas, getImageData } = scene();
    vi.useFakeTimers();
    expect(atlas.readRangePixels(first)).toBeNull();
    atlas.drawImageToRange(first, a);
    atlas.drawImageToRange(second, b);
    const clone = atlas.clone();
    const expected = (x: number) =>
      Uint8ClampedArray.from(
        [24, 25, 84, 85].flatMap((a) => [32, 48, 67, a + x]),
      );
    // The fake canvas emits two rows of eight pixels.
    getImageData.mockImplementation(() => ({
      data: Uint8ClampedArray.from(
        [24, 84].flatMap((alpha) =>
          Array.from({ length: 8 }, (_, x) => [32, 48, 67, alpha + x]).flat(),
        ),
      ),
    }));
    const tile = atlas.readRangePixels(first);
    expect(tile).toEqual(expected(1));
    tile?.fill(0);
    expect(clone.readRangePixels(first)).toEqual(expected(1));
    expect(atlas.readRangePixels(second)).toEqual(expected(5));
    expect(getImageData).toHaveBeenCalledTimes(1);
    expect(getImageData).toHaveBeenCalledWith(0, 1, 8, 2);
    clone.drawImageToRange(first, b);
    atlas.readRangePixels(first);
    expect(getImageData).toHaveBeenCalledTimes(2);
    await Promise.resolve();
    atlas.drawImageToRange({ ...second, startV: 0.125, endV: 0.375 }, b);
    atlas.readRangePixels(second);
    expect(getImageData).toHaveBeenCalledTimes(2);
    vi.runOnlyPendingTimers();
    atlas.readRangePixels(second);
    expect(getImageData).toHaveBeenCalledTimes(3);
  });

  it("discards a strip when an animated tile changes", () => {
    const { atlas, getImageData } = scene();
    atlas.registerAnimation(first, loop, 0, 256);
    const clone = atlas.clone();
    clone.readRangePixels(first);
    atlas.tickAnimations(0.11);
    getImageData.mockClear();
    clone.readRangePixels(first);
    expect(getImageData).toHaveBeenCalledTimes(1);
  });
});
