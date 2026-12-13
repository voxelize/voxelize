import { objectGroup, renderGroup } from "three/tsl";
import { type Renderer, WebGPUBackend, WGSLNodeBuilder } from "three/webgpu";
import { describe, expect, it } from "vitest";

import { uniformArray } from "../core/world/shading/uniforms";

import { coalesceUniformUploads } from "./uniform-uploads";

type Range = { start: number; count: number };
type TestBinding = {
  isNodeUniformsGroup?: boolean;
  isStorageBuffer?: boolean;
  groupNode?: { shared: boolean };
  buffer: Float32Array;
  updateRanges: Range[];
};

// Use the same shared TSL arrays as terrain. Ask Three for an actual
// binding so a change to its shape cannot silently disable the cache.
function arrayBinding(buffer: Float32Array) {
  const node = uniformArray(
    new Array<number>(buffer.length / 4).fill(0),
    "float",
  );
  (node as unknown as { value: Float32Array }).value = buffer;
  const Builder = WGSLNodeBuilder as unknown as new (
    object: null,
    renderer: object,
  ) => {
    shaderStage: string;
    getUniformFromNode(node: object, type: string, stage: string): void;
    getBindGroupArray(group: string, stage: string): TestBinding[];
  };
  const builder = new Builder(null, {
    debug: { diagnostics: { keywords: false } },
  });
  builder.shaderStage = "vertex";
  builder.getUniformFromNode(node, "buffer", "vertex");
  return builder.getBindGroupArray(node.groupNode.name, "vertex")[0];
}

// Exercise Three's actual contiguous-range merging and byte offsets. Only
// the queue is a stand-in. Keep the initial bytes, as a GPU buffer would.
function fixture(arrayElements = 0) {
  const backend = new WebGPUBackend() as unknown as {
    device: unknown;
    get(binding: object): { buffer: unknown };
    updateBinding(binding: object): void;
  };
  const renderer = { backend } as unknown as Renderer;
  // A comparison from the start of the store would miss the last word.
  const buffer = new Float32Array((arrayElements * 4 || 224) + 1).subarray(1);
  const binding: TestBinding = arrayElements
    ? arrayBinding(buffer)
    : { isNodeUniformsGroup: true, buffer, updateRanges: [] };
  const image = new Uint32Array(
    buffer.buffer,
    buffer.byteOffset,
    buffer.length,
  );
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
    expect(backend.get(binding).buffer).toEqual(image);
    expect(binding.updateRanges.map((r) => [r.start, r.count])).toEqual(parts);
    return writes.slice();
  };
  return { backend, renderer, binding, upload, queue, gpu, image };
}

describe("coalesceUniformUploads", () => {
  it("compares shared uniform arrays bit for bit only when requested", () => {
    const { renderer, upload, image, backend, binding } = fixture(16);
    const ordinary = coalesceUniformUploads(renderer);
    expect(upload()).toEqual([[0, 256]]);
    expect(upload()).toEqual([[0, 256]]);
    const enable = coalesceUniformUploads(renderer, {
      maxGapBytes: 0,
      maxCachedArrayBytes: 256,
    });
    image[0] = 0x7fc01234;
    image[63] = 0;
    expect(upload()).toEqual([[0, 256]]);
    expect(upload()).toEqual([]);
    image[63] = 0x80000000;
    expect(upload()).toEqual([[0, 256]]);
    image[0] = 0x7fc01235;
    expect(upload()).toEqual([[0, 256]]);
    expect(upload()).toEqual([]);

    // Re-creating a buffer still needs its first write.
    backend.get(binding).buffer = new Uint32Array(image.length);
    expect(upload()).toEqual([[0, 256]]);
    expect(upload()).toEqual([]);
    enable();
    expect(upload()).toEqual([[0, 256]]);
    ordinary();
  });

  it("invalidates a full write on partial updates and narrower scopes", () => {
    const { renderer, upload, image } = fixture(16);
    const restore = coalesceUniformUploads(renderer, {
      maxCachedArrayBytes: 256,
    });
    const original = image[5];
    expect(upload()).toHaveLength(1);
    expect(upload()).toHaveLength(0);
    expect(upload([5, 1])).toEqual([[20, 4]]);
    image[5] = original;
    expect(upload()).toHaveLength(1);

    const narrow = coalesceUniformUploads(renderer, {
      maxCachedArrayBytes: 255,
    });
    image[5]++;
    expect(upload()).toHaveLength(1);
    expect(upload()).toHaveLength(1);
    narrow();
    image[5] = original;
    expect(upload()).toHaveLength(1);
    expect(upload()).toHaveLength(0);
    restore();
  });

  it("retries failed array writes and leaves unowned buffers alone", () => {
    const { renderer, upload, image, binding, queue } = fixture(16);
    const restore = coalesceUniformUploads(renderer, {
      maxCachedArrayBytes: 256,
    });
    expect(upload()).toHaveLength(1);
    const write = queue.writeBuffer;
    queue.writeBuffer = (...args: Parameters<typeof write>) => {
      write(...args);
      throw new Error("device lost");
    };
    image[6]++;
    expect(() => upload()).toThrow("device lost");
    queue.writeBuffer = write;
    image[6]--;
    expect(upload()).toHaveLength(1);
    expect(upload()).toHaveLength(0);
    binding.groupNode = objectGroup;
    expect(upload()).toHaveLength(1);
    expect(upload()).toHaveLength(1);
    binding.groupNode = renderGroup;
    binding.isStorageBuffer = true;
    expect(upload()).toHaveLength(1);
    expect(upload()).toHaveLength(1);
    binding.isStorageBuffer = false;
    binding.groupNode = undefined;
    expect(upload()).toHaveLength(1);
    expect(upload()).toHaveLength(1);
    restore();
  });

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
    expect(
      Object.prototype.hasOwnProperty.call(a.backend, "updateBinding"),
    ).toBe(false);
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
    expect(Object.prototype.hasOwnProperty.call(backend, "updateBinding")).toBe(
      true,
    );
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
    // No access to the destination buffer means no safe comparison.
    const noTarget = {
      backend: { isWebGPUBackend: true, updateBinding: original },
    };
    const releaseNoTarget = coalesceUniformUploads(
      noTarget as unknown as Renderer,
      { maxGapBytes: 0, maxCachedArrayBytes: 512 },
    );
    expect(noTarget.backend.updateBinding).toBe(original);
    releaseNoTarget();
    const release = coalesceUniformUploads(renderer, { maxGapBytes: 4096 });
    expect(upload([0, 1], [65, 2], [132, 1])).toEqual([
      [0, 268],
      [528, 4],
    ]);
    release();
  });
});
