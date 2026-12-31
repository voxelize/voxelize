import { expect, it, vi } from "vitest";

import { LightUtils } from "../../../utils/light-utils";
import type { Block } from "../block";
import type { LightWorkerResult } from "../lighting";
import { Registry } from "../registry";

it("lets level-one sky descend the first column of a 49-wide chunk", async () => {
  // floor(49 * (1 / 49)) is 0. A lookup by reciprocal would miss the
  // only loaded chunk, even though its column passed the presence test.
  const size = 49;
  const maxHeight = 4;
  const maxLightLevel = 1;
  const registry = new Registry();
  registry.blocksById.set(0, {
    id: 0,
    name: "Air",
    aabbs: [],
    isTransparent: [true, true, true, true, true, true],
    lightAttenuation: 0,
  } as Block);

  const post = vi.fn((result: LightWorkerResult) => result);
  vi.stubGlobal("postMessage", post);
  vi.stubGlobal("onmessage", null);
  try {
    await import("./light-worker");
    const send = (data: unknown) => {
      const scope = globalThis as unknown as {
        onmessage: ((event: { data: unknown }) => void) | null;
      };
      if (!scope.onmessage) throw new Error("Missing light worker");
      scope.onmessage({ data });
    };
    send({ type: "init", registryData: registry.serializeForLight() });
    send({
      type: "batchOperations",
      jobId: "first-column",
      color: "SUNLIGHT",
      boundingBox: { min: [size, 0, 0], shape: [1, maxHeight, 1] },
      lightOps: {
        removals: [],
        floods: [{ voxel: [size, maxHeight - 1, 0], level: maxLightLevel }],
      },
      chunkGridDimensions: [1, 1],
      chunkGridOffset: [1, 0],
      chunksData: [
        {
          id: "1|0",
          x: 1,
          z: 0,
          voxels: new Uint32Array(size * maxHeight * size).buffer,
          lights: new Uint32Array(size * maxHeight * size).buffer,
          options: { size, maxHeight, maxLightLevel, subChunks: 1 },
        },
      ],
      options: {
        chunkSize: size,
        maxHeight,
        maxLightLevel,
        minChunk: [1, 0],
        maxChunk: [1, 0],
      },
    });
    expect(post).toHaveBeenCalledOnce();
    const result = post.mock.calls[0][0];
    expect(result.pendingFloods).toBeUndefined();
    expect(result.modifiedChunks).toHaveLength(1);
    const { lights } = result.modifiedChunks[0];
    for (let y = 0; y < maxHeight; y++) {
      expect(LightUtils.extractSunlight(lights[y * size])).toBe(maxLightLevel);
    }
    expect(lights.filter(Boolean)).toHaveLength(maxHeight);
  } finally {
    vi.unstubAllGlobals();
  }
});
