import type { VoxelScanIndex } from "../intercept";

// One lookup and scratch buffer per worker, allocated only on a complete
// column. Limit the extra transfer to an eighth of the input or 32 KiB.
// Denser columns take the complete local scan, never a truncated hint.
const MAX_OFFSETS = 8192;
let byId: Uint8Array | undefined;
let revision: number | undefined;
let scratch: Uint32Array | undefined;

/** Locate candidates in raw word order. Consumers read live rotation, light
 * profiles and collision flags when the chunk is actually applied. */
export function scanVoxelOffsets(
  voxels: Uint32Array,
  index: VoxelScanIndex,
): Uint32Array | undefined {
  if (voxels.length === 0 || voxels.length !== index.volume) return;

  const lookup = (byId ??= new Uint8Array(1 << 16));
  if (revision !== index.revision) {
    lookup.fill(0);
    const ids = index.ids;
    for (let i = 0; i < ids.length; i++) lookup[ids[i]] = 1;
    revision = index.revision;
  }

  const offsets = (scratch ??= new Uint32Array(MAX_OFFSETS));
  const limit = Math.min(MAX_OFFSETS, Math.floor(voxels.length / 8));
  let count = 0;
  for (let i = 0; i < voxels.length; i++) {
    if (!lookup[voxels[i] & 0xffff]) continue;
    if (count === limit) return;
    offsets[count++] = i;
  }
  // Transfer an exact slice and keep the storage for subsequent columns.
  return offsets.slice(0, count);
}
