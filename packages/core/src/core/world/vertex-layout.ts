/**
 * WebGPU vertex strides are whole 4-byte words, so an attribute of three
 * one-byte components (a quantized normal, a biome tint) needs a fourth.
 * three pads such an attribute itself, but it re-pads it on every upload
 * with a per-vertex loop that makes a view per vertex: a merged section
 * updated in play allocated ~150 MB/s and stalled frames on the collector.
 * Chunk geometry carries these attributes four-wide from the start (the
 * shaders read three; the fourth is dropped).
 */
export const BYTE_VECTOR_STRIDE = 4;

/** `source`'s three-component vectors, four-wide (the fourth zero). */
export function padByteVectors<T extends Int8Array | Uint8Array>(source: T): T {
  const count = source.length / 3;
  const padded = new (source.constructor as new (length: number) => T)(
    count * BYTE_VECTOR_STRIDE,
  );
  for (let v = 0; v < count; v++) {
    padded[v * 4] = source[v * 3];
    padded[v * 4 + 1] = source[v * 3 + 1];
    padded[v * 4 + 2] = source[v * 3 + 2];
  }
  return padded;
}

/**
 * Quantized positions are 16-bit (vertex-quantization.ts), and WebGPU has no
 * three-wide 16-bit vertex format: three widened every such attribute to 32
 * bits on its first upload, a fresh array per mesh that also replaced the
 * geometry's own, so a chunk's positions took twice the memory and the
 * region arenas adopted the widened type for every page. They are carried
 * four-wide (uint16x4) instead, the fourth lane holding the vertex's sway:
 * its profile (`World.swayProfileTable`, 0 for none) in the low bits and
 * where its wind is sampled in the high ones ({@link swayLane}). A shared
 * cutout needs no attribute of its own for it, and every quantized chunk
 * geometry shares one vertex layout.
 */
export const POSITION_STRIDE = 4;

/** The low bits of the sway lane: the profile's index. */
export const SWAY_PROFILE_BITS = 12;
export const SWAY_PROFILE_MASK = (1 << SWAY_PROFILE_BITS) - 1;
/** Where each axis' anchor code sits in the sway lane. */
export const SWAY_ANCHOR_X_SHIFT = SWAY_PROFILE_BITS;
export const SWAY_ANCHOR_Z_SHIFT = SWAY_PROFILE_BITS + 2;
export const SWAY_ANCHOR_MASK = 0b11;

/**
 * Where a vertex samples the wind along one horizontal axis. The wind is
 * noise read at a point, and read at each vertex's own place it gave the
 * corners of one plant unrelated pushes: a crossed plant's two sheets leant
 * apart, each sheet stretched, and the stem they share drew double. A plant
 * that stands alone in its cell ({@link swaysAsOne}) reads it at the middle
 * of the cell its quad is centred in instead, the one point every vertex of
 * the plant agrees on. A vertex can lie outside that cell (a sheet wider
 * than a block), so the code says which way the cell is from the vertex's
 * own. Zero keeps the vertex's own position: a lane nobody anchored sways
 * as it always did.
 */
export const SWAY_ANCHOR = {
  /** At the vertex itself. */
  vertex: 0,
  /** At the middle of the cell the vertex is in. */
  here: 1,
  /** At the middle of the next cell up the axis. */
  next: 2,
  /** At the middle of the next cell down the axis. */
  previous: 3,
} as const;

function swayAnchorCode(step: number): number {
  if (step > 0) return SWAY_ANCHOR.next;
  if (step < 0) return SWAY_ANCHOR.previous;
  return SWAY_ANCHOR.here;
}

/** A sway lane value: `profile` with an anchor `stepX`, `stepZ` cells off. */
export function swayLane(profile: number, stepX: number, stepZ: number) {
  return (
    profile |
    (swayAnchorCode(stepX) << SWAY_ANCHOR_X_SHIFT) |
    (swayAnchorCode(stepZ) << SWAY_ANCHOR_Z_SHIFT)
  );
}

/**
 * Where a vertex at `position` (in blocks, along the axis whose code sits
 * at `shift`) samples the wind, by its sway `lane`. The chunk vertex shader
 * does the same on the GPU (`swayAxis` in shading/chunk-vertex.ts); change
 * neither alone.
 */
export function swaySampleCoordinate(
  position: number,
  lane: number,
  shift: number,
): number {
  const code = (lane >> shift) & SWAY_ANCHOR_MASK;
  if (code === SWAY_ANCHOR.vertex) return position;
  const step =
    code === SWAY_ANCHOR.next ? 1 : code === SWAY_ANCHOR.previous ? -1 : 0;
  return Math.floor(position) + step + 0.5;
}

/**
 * `source`'s three-wide positions, four-wide with the sway lane fourth:
 * `swayProfile`, and with `anchorUnits` (the position units per block of a
 * block that {@link swaysAsOne}) each quad's anchor, the cell its four
 * corners are centred in. Quads are four vertices in a row, as the mesher
 * lays every face; geometry that is not whole quads is left unanchored.
 */
export function packQuantizedPositions<T extends Uint16Array>(
  source: ArrayLike<number>,
  swayProfile = 0,
  out: T = new Uint16Array((source.length / 3) * POSITION_STRIDE) as T,
  anchorUnits = 0,
): T {
  const count = source.length / 3;
  if (anchorUnits > 0 && count % 4 === 0) {
    const quadUnits = anchorUnits * 4;
    for (let s = 0, o = 0; s < source.length; s += 12) {
      const cellX = Math.floor(
        (source[s] + source[s + 3] + source[s + 6] + source[s + 9]) / quadUnits,
      );
      const cellZ = Math.floor(
        (source[s + 2] + source[s + 5] + source[s + 8] + source[s + 11]) /
          quadUnits,
      );
      for (let c = s; c < s + 12; c += 3, o += POSITION_STRIDE) {
        out[o] = source[c];
        out[o + 1] = source[c + 1];
        out[o + 2] = source[c + 2];
        out[o + 3] = swayLane(
          swayProfile,
          cellX - Math.floor(source[c] / anchorUnits),
          cellZ - Math.floor(source[c + 2] / anchorUnits),
        );
      }
    }
    return out;
  }
  for (let v = 0, s = 0, o = 0; v < count; v++, s += 3, o += POSITION_STRIDE) {
    out[o] = source[s];
    out[o + 1] = source[s + 1];
    out[o + 2] = source[s + 2];
    out[o + 3] = swayProfile;
  }
  return out;
}

const SIDE_PLANE_EPSILON = 1e-4;

/**
 * Whether a block sways as one thing: every vertex of it in a cell moved by
 * the same wind ({@link SWAY_ANCHOR}). True of anything that stands alone in
 * its cell (a crossed plant, a crop, a stem with its sprays). False of a
 * block with a face on one of its cell's four side planes: it tiles with
 * its neighbours (a canopy of leaf cubes), and the seam between two of them
 * holds only while a corner they share is moved by its own position.
 */
export function swaysAsOne(
  faces: readonly { corners: readonly { pos: readonly number[] }[] }[],
): boolean {
  if (faces.length === 0) return false;
  for (const { corners } of faces) {
    if (corners.length === 0) continue;
    for (const axis of [0, 2]) {
      for (const plane of [0, 1]) {
        if (
          corners.every(
            ({ pos }) => Math.abs(pos[axis] - plane) < SIDE_PLANE_EPSILON,
          )
        ) {
          return false;
        }
      }
    }
  }
  return true;
}

/**
 * How far below its cell's floor a block is rooted, in blocks: the floor of
 * its hitbox when that is sunk, else zero. A plant growing on a block lower
 * than its cell (a sunk garden bed) carries its geometry down to that
 * block's top, so a sway measured from the cell floor finds its root and its
 * tip on the same fraction of a cell and slides the whole plant. Mirrors
 * `stack_root_y` in the mesher's faces.rs, which steps a stack's vertices
 * from the same height; change neither side alone.
 */
export function swayRootY(aabbs: readonly { minY: number }[]): number {
  let root = 0;
  for (const aabb of aabbs) root = Math.min(root, aabb.minY);
  return root;
}
