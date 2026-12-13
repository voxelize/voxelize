import { type Renderer, WebGPUBackend } from "three/webgpu";
import { describe, expect, it } from "vitest";

import { coalesceUniformUploads } from "./uniform-uploads";

type Range = { start: number; count: number };

// Exercise Three's actual contiguous-range merging and byte offsets. Only
// the queue is a stand-in. Keep the initial bytes, as a GPU buffer would.
function fixture() {
  const backend = new WebGPUBackend() as unknown as {
    device: unknown;
    get(binding: object): { buffer: unknown };
    updateBinding(binding: object): void;
  };
  const renderer = { backend } as unknown as Renderer;
  const binding = {
    isNodeUniformsGroup: true,
    buffer: new Float32Array(224),
    updateRanges: [] as Range[],
  };
  const image = new Uint32Array(binding.buffer.buffer);
  for (let i = 0; i < image.length; i++) image[i] = Math.imul(i, 0x9745a639);
  const gpu = image.slice();
  backend.get(binding).buffer = gpu;
  const writes: number[][] = [];
  const queue = {
    writeBuffer(
      target: Uint32Array,
      offset: number,
      view: Float32Array,
      start: number,
      count = view.length - start,
    ) {
      const src = new Uint32Array(view.buffer, view.byteOffset, view.length);
      target.set(src.subarray(start, start + count), offset / 4);
      writes.push([offset, count * 4]);
    },
  };
  backend.device = { queue };
  const upload = (...parts: number[][]) => {
    writes.length = 0;
    binding.updateRanges = parts.map(([start, count]) => ({ start, count }));
    for (const [start, count] of parts) {
      for (let i = start; i < start + count; i++) image[i] ^= 0x88ff7e35;
    }
    backend.updateBinding(binding);
    expect(gpu).toEqual(image);
    expect(binding.updateRanges.map((r) => [r.start, r.count])).toEqual(parts);
    return writes.slice();
  };
  return { backend, renderer, binding, upload, queue, gpu, image };
}

describe("coalesceUniformUploads", () => {
  it("includes padding inside the limit, preserving every word of a mixed group", () => {
    const { renderer, upload, binding, image, gpu } = fixture();
    // Three rows of a padded mat3, a vec3, two scalars and a distant
    // mat4. Include an untouched NaN payload and signed zero in gaps.
    gpu[3] = image[3] = 0x7fc01234;
    gpu[7] = image[7] = 0x80000000;
    const layout = [
      [0, 3],
      [4, 3],
      [8, 3],
      [12, 3],
      [15, 1],
      [20, 1],
      [38, 16],
    ];
    const baseline = upload(...layout);
    expect(baseline).toHaveLength(6);
    const restore = coalesceUniformUploads(renderer);
    expect(upload(...layout)).toEqual([
      [0, 84],
      [152, 64],
    ]);
    expect(upload([0, 3], [4, 3], [8, 3])).toEqual([[0, 44]]);
    expect(upload([1, 1])).toEqual([[4, 4]]);
    expect(upload()).toEqual([[0, 896]]);
    binding.isNodeUniformsGroup = false;
    expect(upload(...layout)).toEqual(baseline);
    restore();
  });

  it("keeps each shared renderer independent and releases scopes out of order", () => {
    const a = fixture(),
      b = fixture();
    const protoMethod = a.backend.updateBinding;
    const test = () => a.upload([0, 3], [4, 4], [12, 3]);
    expect(test()).toHaveLength(3);
    const narrow = coalesceUniformUploads(a.renderer, { maxGapBytes: 7 });
    expect(test()).toHaveLength(2);
    expect(b.upload([0, 3], [4, 4])).toHaveLength(2);
    const wide = coalesceUniformUploads(a.renderer);
    expect(test()).toEqual([[0, 60]]);
    narrow();
    narrow();
    expect(test()).toHaveLength(1);
    wide();
    expect(a.backend.updateBinding).toBe(protoMethod);
    expect(Object.prototype.hasOwnProperty.call(a.backend, "updateBinding")).toBe(false);
    expect(test()).toHaveLength(3);
  });

  it("restores cached counts after a failed write and respects an existing hook", () => {
    const { renderer, backend, queue, binding, upload } = fixture();
    const before = backend.updateBinding.bind(backend);
    backend.updateBinding = before;
    const restore = coalesceUniformUploads(renderer);
    const prior = queue.writeBuffer;
    queue.writeBuffer = () => {
      throw new Error("device lost");
    };
    expect(() => upload([0, 1], [3, 1])).toThrow(/device lost/);
    expect(binding.updateRanges[0].count).toBe(1);
    queue.writeBuffer = prior;
    expect(upload([0, 1], [3, 1])).toEqual([[0, 16]]);
    restore();
    expect(backend.updateBinding).toBe(before);
    expect(Object.prototype.hasOwnProperty.call(backend, "updateBinding")).toBe(true);
  });

  it("leaves other backends alone and limits large gaps", () => {
    const { renderer, backend, upload } = fixture();
    const original = backend.updateBinding;
    for (const maxGapBytes of [0, 3.999, -1, Infinity, NaN]) {
      const stop = coalesceUniformUploads(renderer, { maxGapBytes });
      expect(backend.updateBinding).toBe(original);
      stop();
    }
    const fake = { backend: { updateBinding: original } };
    const stop = coalesceUniformUploads(fake as unknown as Renderer);
    expect(fake.backend.updateBinding).toBe(original);
    stop();
    const release = coalesceUniformUploads(renderer, { maxGapBytes: 4096 });
    expect(upload([0, 1], [65, 2], [132, 1])).toEqual([
      [0, 268],
      [528, 4],
    ]);
    release();
  });
});
