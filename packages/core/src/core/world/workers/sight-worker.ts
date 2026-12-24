import { SightStore } from "../sight-store";
import { sightCellsLength, SightWalk } from "../sight-walk";

/** A section whose solid blocks changed, or a chunk that left. */
export type SightChange =
  | { cx: number; cz: number; level: number; solids: Uint32Array | null }
  | { cx: number; cz: number; isRemoved: true };

export type SightJob = {
  chunkSize: number;
  maxHeight: number;
  subChunks: number;
  /** Counts the jobs sent to one worker, from 0; the first one brings every
   * section. */
  order: number;
  changes: SightChange[];
  centre: [number, number, number];
  half: number;
  maxVisits: number;
};

export type SightReply = {
  /** This worker did not see the jobs before: send everything again. */
  isBehind?: boolean;
  /** Null where the walk has no answer. */
  cells: Uint32Array | null;
  originX: number;
  originZ: number;
  width: number;
  height: number;
  depth: number;
  ms: number;
};

const NO_ANSWER = {
  cells: null,
  originX: 0,
  originZ: 0,
  width: 0,
  height: 0,
  depth: 0,
};

/** One worker's side: its store and walk, and the jobs it has seen. */
export class SightJobs {
  private store: SightStore | null = null;
  private readonly walk = new SightWalk();
  private seen = 0;

  run(job: SightJob): SightReply {
    const started = performance.now();
    if (job.order === 0) {
      this.store = new SightStore(job.chunkSize, job.maxHeight, job.subChunks);
    } else if (!this.store || job.order !== this.seen) {
      return { ...NO_ANSWER, isBehind: true, ms: 0 };
    }
    this.seen = job.order + 1;
    const store = this.store as SightStore;
    for (const change of job.changes) {
      if ("isRemoved" in change) store.removeChunk(change.cx, change.cz);
      else store.setSection(change.cx, change.cz, change.level, change.solids);
    }
    const grid = store.layOut();
    if (!grid) return { ...NO_ANSWER, ms: performance.now() - started };
    if (job.order === 0 || job.changes.length > 0) this.walk.setGrid(grid);
    const cells = new Uint32Array(sightCellsLength(grid));
    const visits = this.walk.walk(job.centre, job.half, cells, job.maxVisits);
    const { originX, originZ, width, height, depth } = grid;
    return {
      cells: visits < 0 ? null : cells,
      originX,
      originZ,
      width,
      height,
      depth,
      ms: performance.now() - started,
    };
  }
}

// Imported by a test there is no worker scope to answer in.
if (typeof document === "undefined" && typeof postMessage === "function") {
  const jobs = new SightJobs();
  onmessage = (event: MessageEvent<SightJob>) => {
    const reply = jobs.run(event.data);
    // @ts-expect-error postMessage typing
    postMessage(reply, reply.cells ? [reply.cells.buffer] : []);
  };
}
