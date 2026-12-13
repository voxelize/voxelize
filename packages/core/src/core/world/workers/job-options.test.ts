import { expect, it } from "vitest";

import { positionUnitsPerBlock } from "../vertex-quantization";
import { lightJobOptions, meshJobOptions } from "./job-options";

it("keeps artwork and renderer callbacks out of worker messages", () => {
  const world = {
    chunkSize: 16,
    maxHeight: 224,
    subChunks: 7,
    maxLightLevel: 15,
    minChunk: [-17, -22] as [number, number],
    maxChunk: [19, 34] as [number, number],
    farTerrainWallMaps: { maps: { 2: new Uint8Array(8192) } },
    draw: () => {},
  };
  const section = structuredClone(meshJobOptions(world));
  expect(section).toEqual({ chunkSize: 16, maxHeight: 224, subChunks: 7 });
  expect(positionUnitsPerBlock(section)).toBe(positionUnitsPerBlock(world));
  const light = structuredClone(lightJobOptions(world));
  expect(light).toEqual({
    chunkSize: 16,
    maxHeight: 224,
    maxLightLevel: 15,
    minChunk: [-17, -22],
    maxChunk: [19, 34],
  });

  // A rejoin can select a different section layout or light range.
  Object.assign(world, { chunkSize: 64, maxHeight: 128, subChunks: 2 });
  expect(meshJobOptions(world)).toEqual({
    chunkSize: 64,
    maxHeight: 128,
    subChunks: 2,
  });
  expect(lightJobOptions(world).chunkSize).toBe(64);
  expect(light.chunkSize).toBe(16);
});
