import type { Renderer } from "three/webgpu";

/** Settings for {@link coalesceUniformUploads}. */
export type UniformUploadOptions = {
  /**
   * Include up to this many unchanged bytes between consecutive dirty
   * spans in one write. Rounded down to a word, capped at 256 bytes.
   * Defaults to 16. Zero leaves the backend alone.
   */
  maxGapBytes?: number;
};

type Range = { start: number; count: number };
type Binding = {
  isNodeUniformsGroup?: boolean;
  buffer: Float32Array;
  updateRanges?: Range[];
};
type Backend = {
  isWebGPUBackend?: boolean;
  updateBinding(binding: Binding): void;
};

const installed = new WeakMap<Backend, ReturnType<typeof install>>();
const disabled = () => {};

function install(backend: Backend) {
  const own = Object.prototype.hasOwnProperty.call(backend, "updateBinding");
  const original = backend.updateBinding;
  const releaseOrder: { words: number }[] = [];
  // Only numbers cross calls. In particular, don't retain uniform
  // buffers, range objects or the materials they came from.
  const edits: number[] = [];
  let used = 0;
  let words = 0;

  function update(this: Backend, binding: Binding) {
    // Three owns the CPU image of node uniforms, including alignment
    // padding and integer bit patterns. Other bindings, especially
    // storage buffers, may have newer data on the device.
    const ranges = binding.isNodeUniformsGroup && binding.updateRanges;
    if (
      !words ||
      used ||
      !ranges ||
      ranges.length < 2 ||
      binding.buffer?.BYTES_PER_ELEMENT !== 4
    )
      return original.call(this, binding);

    // Three already merges adjacent dirty ranges. For the duration of
    // its synchronous upload let the left range include short gaps.
    // The same range records are cached and reused in later updates.
    try {
      for (let i = 0; i + 1 < ranges.length; i++) {
        const range = ranges[i];
        const gap = ranges[i + 1].start - range.start - range.count;
        if (gap <= 0 || gap > words) continue;
        edits[used++] = i;
        edits[used++] = range.count;
        range.count += gap;
      }
      return original.call(this, binding);
    } finally {
      while (used) {
        const count = edits[--used];
        ranges[edits[--used]].count = count;
      }
    }
  }
  backend.updateBinding = update;

  return (limit: number) => {
    const request = { words: limit };
    releaseOrder.push(request);
    words = limit;
    return () => {
      const i = releaseOrder.indexOf(request);
      if (i < 0) return;
      releaseOrder.splice(i, 1);
      words = releaseOrder[releaseOrder.length - 1]?.words ?? 0;
      if (words) return;
      installed.delete(backend);
      if (backend.updateBinding !== update) return;
      if (own) backend.updateBinding = original;
      else Reflect.deleteProperty(backend, "updateBinding");
    };
  };
}

/**
 * Opt a renderer into fewer WebGPU writes for small changes in a group
 * of uniforms. This trades a bounded amount of extra data per gap for
 * fewer queue calls. No change on other backends or without a call.
 *
 * The most recent active request on a renderer wins. Call the returned
 * function to release it, e.g. when returning a shared renderer.
 *
 * @example
 * world.onDispose(coalesceUniformUploads(renderer, { maxGapBytes: 32 }));
 */
export function coalesceUniformUploads(
  renderer: Renderer,
  { maxGapBytes = 16 }: UniformUploadOptions = {},
): () => void {
  const words = Math.min(64, Math.floor(maxGapBytes / 4));
  if (!Number.isFinite(maxGapBytes) || words < 1) return disabled;
  const { backend } = renderer as unknown as { backend?: Backend };
  if (!backend?.isWebGPUBackend || typeof backend.updateBinding !== "function")
    return disabled;
  let request = installed.get(backend);
  if (!request) {
    request = install(backend);
    installed.set(backend, request);
  }
  return request(words);
}
