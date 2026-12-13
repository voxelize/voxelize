import type { SectionExtentOptions } from "../vertex-quantization";
import type { WorldOptions } from "../world-options";

// postMessage clones the reachable object graph on every dispatch. In
// particular, farTerrainWallMaps are CPU-side artwork for the renderer,
// potentially hundreds of KiB. Send only the current dimensions needed
// by each worker. Re-read on every job since INIT can change that grid.
export function meshJobOptions({
  chunkSize,
  maxHeight,
  subChunks,
}: SectionExtentOptions): SectionExtentOptions {
  return { chunkSize, maxHeight, subChunks };
}

export type LightJobOptions = Pick<
  WorldOptions,
  "chunkSize" | "maxHeight" | "maxLightLevel" | "minChunk" | "maxChunk"
>;

export function lightJobOptions({
  chunkSize,
  maxHeight,
  maxLightLevel,
  minChunk,
  maxChunk,
}: LightJobOptions): LightJobOptions {
  return { chunkSize, maxHeight, maxLightLevel, minChunk, maxChunk };
}
