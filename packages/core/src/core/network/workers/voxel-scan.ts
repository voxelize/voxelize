import type { VoxelScan, VoxelScanIndex } from "../intercept";

// One lookup and reusable scratch buffers per worker, allocated only on a
// complete column. Bound the combined transfer to 1/8 of the input or 32 KiB.
// Denser columns take the complete local scan, never a truncated hint.
const MAX_OFFSETS = 8192;
let byId: Uint8Array | undefined;
let revision: number | undefined;
let scratch: Uint32Array | undefined;
let displayScratch: Uint32Array | undefined;

/** Locate candidates in raw word order. Consumers read live rotation, light
 * profiles and collision flags when the chunk is actually applied. */
export function scanVoxelOffsets(
  voxels: Uint32Array,
  index: VoxelScanIndex,
): VoxelScan | undefined {
  if (voxels.length === 0 || voxels.length !== index.volume) return;

  const lookup = (byId ??= new Uint8Array(1 << 16));
  if (revision !== index.revision) {
    lookup.fill(0);
    const ids = index.ids;
    for (let i = 0; i < ids.length; i++) lookup[ids[i]] = 1;
    const display = index.displayIds;
    if (display) {
      for (let i = 0; i < display.length; i++) lookup[display[i]] |= 2;
    }
    revision = index.revision;
  }

  const offsets = (scratch ??= new Uint32Array(MAX_OFFSETS));
  const display = index.displayIds
    ? (displayScratch ??= new Uint32Array(MAX_OFFSETS))
    : undefined;
  const limit = Math.min(MAX_OFFSETS, Math.floor(voxels.length / 8));
  let count = 0;
  let displayCount = 0;
  for (let i = 0; i < voxels.length; i++) {
    const flags = lookup[voxels[i] & 0xffff];
    if (!flags) continue;
    if (flags & 1) {
      if (count === limit) return;
      offsets[count++] = i;
    }
    // Preserve a complete light/collider hint even if the display list
    // overflows. A block can belong to both sets.
    if (display && (flags & 2)) {
      if (displayCount < limit) display[displayCount] = i;
      displayCount++;
    }
  }
  return {
    revision: index.revision,
    voxels,
    offsets: offsets.slice(0, count),
    displayOffsets:
      display && count + displayCount <= limit
        ? display.slice(0, displayCount)
        : undefined,
  };
}
