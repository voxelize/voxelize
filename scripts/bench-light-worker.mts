/**
 * Replay the worker's real packed jobs against deterministic snapshots.
 * From the engine root, run with the same Node version on both sides.
 *
 *   pnpm bench:light-worker --tree /path/to/before --save /tmp/before.json
 *   pnpm bench:light-worker --compare /tmp/before.json
 *
 * --tree accepts a checkout or a copy of packages/core/src. For a copied
 * source tree without dependencies, prefix the command with NODE_PATH="$PWD/node_modules".
 * --rounds sets the sample count after warmup. Timing covers just the worker,
 * excluding snapshot creation, postMessage transfer and hashing.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import type { Block } from "../packages/core/src/core/world/block";
import { packLightSeeds } from "../packages/core/src/core/world/light-seeds";
import type { LightWorkerResult } from "../packages/core/src/core/world/lighting";
import { Registry } from "../packages/core/src/core/world/registry";
import type { Coords3 } from "../packages/core/src/types";

const { values } = parseArgs({
  options: {
    tree: { type: "string" },
    rounds: { type: "string", default: "9" },
    save: { type: "string" },
    compare: { type: "string" },
  },
});
const rounds = Number(values.rounds);
if (!Number.isSafeInteger(rounds) || rounds < 1)
  throw new Error("--rounds must be a positive integer");
const tree = path.resolve(
  values.tree ?? fileURLToPath(new URL("../", import.meta.url)),
);
const src = existsSync(path.join(tree, "packages/core/src"))
  ? path.join(tree, "packages/core/src")
  : tree;
type Reply = { results: LightWorkerResult[] };
let reply: Reply | undefined;
const scope = globalThis as unknown as {
  onmessage: ((e: { data: unknown }) => void) | null;
  postMessage: (data: Reply) => void;
};
scope.onmessage = null;
scope.postMessage = (data) => {
  reply = data;
};
await import(
  pathToFileURL(path.join(src, "core/world/workers/light-worker.ts")).href
);
const send = scope.onmessage as unknown as (e: { data: unknown }) => void;

const registry = new Registry();
function register(id: number, props: Partial<Block> = {}) {
  registry.blocksById.set(id, {
    id,
    name: `Block ${id}`,
    aabbs: [],
    isTransparent: Array(6).fill(true),
    lightAttenuation: 0,
    ...props,
  } as Block);
}
register(0);
register(1, {
  isOpaque: true,
  isTransparent: [false, false, false, false, false, false],
});
register(2, {
  isLight: true,
  redLightLevel: 15,
  greenLightLevel: 14,
  blueLightLevel: 11,
});
register(3, { lightAttenuation: 2, lightFilter: [0, 2, 7] });
register(4, {
  rotatable: true,
  isTransparent: [false, true, false, true, true, true],
});
send({ data: { type: "init", registryData: registry.serialize() } });

const size = 16,
  maxHeight = 40,
  maxLightLevel = 15;
type Scene = "single" | "cluster" | "screens" | "sky";
function snapshot(scene: Scene) {
  const sky = scene === "sky";
  const span = sky || scene === "single" ? 2 : 4;
  const offset = -span / 2;
  const lamps: Coords3[] = [];
  const chunksData = Array.from({ length: span * span }, (_, i) => {
    const x = offset + Math.floor(i / span),
      z = offset + (i % span);
    const voxels = new Uint32Array(size * maxHeight * size);
    for (let lx = 0; lx < size; lx++)
      for (let lz = 0; lz < size; lz++) {
        const vx = x * size + lx,
          vz = z * size + lz;
        const put = (y: number, id: number) => {
          voxels[(lx * maxHeight + y) * size + lz] = id;
        };
        put(2, 1);
        if (sky) {
          if ((vx + vz) % 4 !== 0) put(19, 1);
          lamps.push([vx, maxHeight - 1, vz]);
          continue;
        }
        if (scene === "screens" && vx % 7 === 0) {
          for (let y = 3; y < 18; y++) put(y, (y + vz) % 3 ? 3 : 4 | (2 << 16));
        }
        const step = scene === "single" ? size * span : 11;
        if (vx % step === 0 && vz % step === 0) {
          const y = 5 + (Math.abs(vx + vz) % 6);
          lamps.push([vx, y, vz]);
          put(y, 2);
        }
      }
    return {
      id: `${x}|${z}`,
      x,
      z,
      voxels: voxels.buffer,
      lights: new ArrayBuffer(voxels.byteLength),
      transferMode: "transfer",
      options: { size, maxHeight, maxLightLevel, subChunks: 4 },
    };
  });
  const colors = sky ? ["SUNLIGHT"] : ["RED", "GREEN", "BLUE"];
  const bound = offset * size;
  const jobs = colors.map((color, i) => ({
    jobId: color,
    color,
    boundingBox: {
      min: [bound, 0, bound],
      shape: [span * size, maxHeight, span * size],
    },
    seeds: packLightSeeds({
      removals: [],
      floods: lamps.map((voxel) => ({ voxel, level: [15, 14, 11][i] })),
    }),
  }));
  const flood = {
    type: "batchOperations",
    jobs,
    chunksData,
    chunkGridDimensions: [span, span],
    chunkGridOffset: [offset, offset],
    options: {
      chunkSize: size,
      maxHeight,
      maxLightLevel,
      minChunk: [offset, offset],
      maxChunk: [offset + span - 1, offset + span - 1],
    },
  };
  // The worker writes into transferred buffers in place. Capture a settled
  // field once so every repetition of a removal starts equally lit.
  const remove = structuredClone(flood);
  run(remove);
  if (
    !remove.chunksData.some(({ lights }) =>
      new Uint32Array(lights).some(Boolean),
    )
  )
    throw new Error(`No initial light for ${scene} removal`);
  for (const [x, y, z] of lamps) {
    const cx = Math.floor(x / size),
      cz = Math.floor(z / size);
    const chunk = remove.chunksData[(cx - offset) * span + cz - offset];
    new Uint32Array(chunk.voxels)[
      ((x - cx * size) * maxHeight + y) * size + z - cz * size
    ] = sky ? 1 : 0;
  }
  for (const job of remove.jobs)
    job.seeds = packLightSeeds({ removals: lamps, floods: [] });
  return { flood, remove };
}

function run(data: unknown) {
  reply = undefined;
  const start = performance.now();
  send({ data });
  const ms = performance.now() - start;
  const answer = reply as Reply | undefined;
  if (!answer?.results.length) throw new Error("No light worker results");
  const hash = createHash("sha256");
  for (const result of answer.results) {
    if (!result.modifiedChunks.length)
      throw new Error(`Worker job ${result.jobId} changed no chunks`);
    hash.update(
      JSON.stringify([
        result.jobId,
        result.pendingFloods ?? [],
        result.pendingRemovals ?? [],
      ]),
    );
    const chunks = [...result.modifiedChunks].sort(
      (a, b) => a.coords[0] - b.coords[0] || a.coords[1] - b.coords[1],
    );
    for (const { coords, minY, maxY, lights } of chunks) {
      hash.update(JSON.stringify([coords, minY, maxY, lights.byteLength]));
      hash.update(lights);
    }
  }
  return { ms, hash: hash.digest("hex") };
}

type Result = { medianMs: number; rounds: number; hash: string };
const results: Record<string, Result> = {};
const saved: Record<string, Result> | undefined = values.compare
  ? JSON.parse(readFileSync(values.compare, "utf8"))
  : undefined;
for (const scene of ["single", "cluster", "screens", "sky"] as const) {
  for (const [phase, data] of Object.entries(snapshot(scene))) {
    const key = `${scene}-${phase}`;
    const { hash } = run(structuredClone(data));
    const times: number[] = [];
    for (let i = -4; i < rounds; i++) {
      const result = run(structuredClone(data));
      if (hash !== result.hash)
        throw new Error(`Unstable worker output for ${key}`);
      if (i >= 0) times.push(result.ms);
    }
    times.sort((a, b) => a - b);
    const medianMs = times[Math.floor(rounds / 2)];
    results[key] = { medianMs, rounds, hash };
    const prior = saved?.[key];
    if (saved && prior?.hash !== hash) process.exitCode = 1;
    console.log(
      key.padEnd(18),
      medianMs.toFixed(2).padStart(9),
      "ms",
      saved
        ? prior?.hash === hash
          ? `${(prior.medianMs / medianMs).toFixed(2)}x same bytes`
          : "CHANGED OR MISSING"
        : hash.slice(0, 16),
    );
  }
}
if (values.save)
  writeFileSync(values.save, `${JSON.stringify(results, null, 2)}\n`);
