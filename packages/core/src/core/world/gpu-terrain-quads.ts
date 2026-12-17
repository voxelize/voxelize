// Source uploads only. The packed draw still consumes six ordinary
// indices per face, including for deformed and sorted material parts.
import type { CompactMergeGeometry } from "./chunk-geometry-merge";

// A storage buffer is at most 4 GiB, so a uint32 word offset never
// needs the high bit. In a section flag, it tags the source format.
// In a source word, it selects the 0–3 diagonal instead of 1–2.
export const QUAD_BIT = 0x80000000;
export const ADDRESS_MASK = QUAD_BIT - 1;

function corners(...offsets: number[]) {
  return offsets.reduce((word, offset, i) => word | (offset << (2 * i)), 0);
}

// Two bits per output index in draw order. These constants are
// embedded in the pack shader, with no extra buffer or uniform.
export const THROUGH_12 = corners(0, 1, 2, 2, 1, 3);
export const THROUGH_03 = corners(0, 1, 3, 3, 2, 0);

// Borrowed until the caller's synchronous slot write. Stage outside
// the slot so even a mismatch on the last face leaves the previous
// raw prefix intact for incremental upload comparison.
let scratch = new Uint32Array(0);

function encode(
  src: ArrayLike<number>,
  count: number,
  base: number,
  first: number,
): boolean {
  if (count % 6) return false;
  for (let i = 0; i < count; i += 6) {
    const n = src[i];
    const fold = src[i + 2] === n + 3;
    const start = n + base;
    if (
      start < 0 ||
      start > ADDRESS_MASK - 3 ||
      !Number.isInteger(start) ||
      src[i + 1] !== n + 1 ||
      src[i + 2] !== n + (fold ? 3 : 2) ||
      src[i + 3] !== src[i + 2] ||
      src[i + 4] !== n + (fold ? 2 : 1) ||
      src[i + 5] !== n + (fold ? 0 : 3)
    )
      return false;
    scratch[first++] = fold ? start + QUAD_BIT : start;
  }
  return true;
}

/** Only the first index.count / 6 words are borrowed. A custom
 * triangle anywhere keeps the entire section on the raw path. */
export function quadSource(
  index: NonNullable<ReturnType<CompactMergeGeometry["takeIndex"]>>,
  base: number,
) {
  const words = index.count / 6;
  if (!Number.isInteger(words)) return;
  if (scratch.length < words)
    scratch = new Uint32Array(Math.max(words, scratch.length * 2, 256));
  if ("parts" in index) {
    let out = 0;
    for (const part of index.parts) {
      const src = part.indices;
      if (!encode(src, src.length, base, out)) return;
      out += src.length / 6;
      base += part.positions.length / 3;
    }
    if (out !== words) return;
  } else if (!encode(index.array, index.count, base, 0)) return;
  return scratch;
}
