import type { Renderer } from "three/webgpu";

/** Settings for {@link coalesceUniformUploads}. */
export type UniformUploadOptions = {
  /**
   * Include up to this many unchanged bytes between consecutive dirty
   * spans in one write. Rounded down to a word, capped at 256 bytes.
   * Defaults to 16. Zero disables merging.
   */
  maxGapBytes?: number;
  /**
   * Skip byte-identical full uploads of shared TSL uniform arrays up to
   * this size. Keeps one CPU copy per live GPU destination. Use only if
   * the renderer owns all writes to these uniform buffers.
   * Rounded down to a word and capped at 4096 bytes. Default 0 (off).
   */
  maxCachedArrayBytes?: number;
};

type Range = { start: number; count: number };
type Binding = {
  isNodeUniformsGroup?: boolean;
  isNodeUniformBuffer?: boolean;
  isUniformBuffer?: boolean;
  isStorageBuffer?: boolean;
  nodeUniform?: { isArrayBufferNode?: boolean };
  groupNode?: { shared?: boolean };
  buffer: Float32Array | Int32Array | Uint32Array;
  updateRanges?: Range[];
};
type Backend = {
  isWebGPUBackend?: boolean;
  get?(binding: Binding): { buffer?: object } | undefined;
  updateBinding(binding: Binding): void;
};

type ArrayImage = {
  source: Binding["buffer"];
  words: Uint32Array;
  copy: Uint32Array;
};

const installed = new WeakMap<Backend, ReturnType<typeof install>>();
const disabled = () => {};

function sameWords({ words, copy }: ArrayImage) {
  for (let i = 0; i < words.length; i++) {
    if (words[i] !== copy[i]) return false;
  }
  return true;
}

function install(backend: Backend) {
  const own = Object.prototype.hasOwnProperty.call(backend, "updateBinding");
  const original = backend.updateBinding;
  const releaseOrder: { words: number; bytes: number }[] = [];
  // Never retain the backend's range objects or the materials they came from.
  const edits: number[] = [];
  let used = 0;
  let words = 0;
  let bytes = 0;
  let arrays: WeakMap<object, ArrayImage> | undefined;

  function selectScope() {
    const active = releaseOrder[releaseOrder.length - 1];
    words = active?.words ?? 0;
    const next = active?.bytes ?? 0;
    if (bytes === next) return;
    bytes = next;
    // A narrower scope can let changes through without recording them.
    arrays = bytes ? new WeakMap() : undefined;
  }

  function uploadArray(binding: Binding, images: WeakMap<object, ArrayImage>) {
    // Multiple render contexts can share the CPU array. Each GPU buffer
    // still needs a first write, including a new one after disposal.
    const target = backend.get?.(binding)?.buffer;
    if (!target || typeof target !== "object")
      return original.call(backend, binding);
    const source = binding.buffer;
    if (
      !binding.isUniformBuffer ||
      binding.isStorageBuffer ||
      !binding.nodeUniform?.isArrayBufferNode ||
      !binding.groupNode?.shared ||
      binding.updateRanges?.length !== 0 ||
      !ArrayBuffer.isView(source) ||
      source.BYTES_PER_ELEMENT !== 4 ||
      !(source.buffer instanceof ArrayBuffer) ||
      !source.byteLength ||
      source.byteLength > bytes
    ) {
      images.delete(target);
      return original.call(backend, binding);
    }

    const prior = images.get(target);
    const reuse =
      prior?.source === source && prior.words.length === source.length;
    if (reuse && sameWords(prior)) return;
    try {
      original.call(backend, binding);
    } catch (error) {
      images.delete(target);
      throw error;
    }
    if (reuse) {
      prior.copy.set(prior.words);
    } else {
      // Compare bits, including signed zero, NaN payloads and padding.
      const words = new Uint32Array(
        source.buffer,
        source.byteOffset,
        source.length,
      );
      images.set(target, { source, words, copy: words.slice() });
    }
  }

  function update(this: Backend, binding: Binding) {
    if (arrays && binding.isNodeUniformBuffer && this === backend)
      return uploadArray(binding, arrays);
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

  return (words: number, bytes: number) => {
    const request = { words, bytes };
    releaseOrder.push(request);
    selectScope();
    return () => {
      const i = releaseOrder.indexOf(request);
      if (i < 0) return;
      releaseOrder.splice(i, 1);
      selectScope();
      if (releaseOrder.length) return;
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
 * fewer queue calls. Optionally compare small uniform arrays before
 * uploading them. No change on other backends or without a call.
 *
 * The most recent active request on a renderer wins. Call the returned
 * function to release it, e.g. when returning a shared renderer.
 *
 * @example
 * const release = coalesceUniformUploads(renderer, { maxCachedArrayBytes: 512 });
 * world.onDispose(release);
 */
export function coalesceUniformUploads(
  renderer: Renderer,
  { maxGapBytes = 16, maxCachedArrayBytes = 0 }: UniformUploadOptions = {},
): () => void {
  const { backend } = renderer as unknown as { backend?: Backend };
  if (!backend?.isWebGPUBackend || typeof backend.updateBinding !== "function")
    return disabled;
  const words = Number.isFinite(maxGapBytes)
    ? Math.max(0, Math.min(64, Math.floor(maxGapBytes / 4)))
    : 0;
  const bytes =
    typeof backend.get === "function" && Number.isFinite(maxCachedArrayBytes)
      ? Math.max(0, Math.min(1024, Math.floor(maxCachedArrayBytes / 4))) * 4
      : 0;
  if (!words && !bytes) return disabled;
  let request = installed.get(backend);
  if (!request) {
    request = install(backend);
    installed.set(backend, request);
  }
  return request(words, bytes);
}
