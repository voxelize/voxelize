import { ChunkProtocol } from "@voxelize/protocol";

import { Coords2 } from "../../types";
import { ChunkUtils } from "../../utils";

import { Chunk } from "./chunk";

export type ChunkStage =
  | {
      stage: "requested";
      /** When the LOAD packet was queued for the next flush. */
      requestedAt: number;
      /** When that packet was handed to the socket, once it has been. */
      sentAt: number | null;
    }
  | {
      stage: "processing";
      source: "update" | "load";
      data: ChunkProtocol;
      requestedAt: number | null;
      sentAt: number | null;
      /** When the first payload's raw bytes reached the client, if known. */
      arrivedAt: number | null;
      /** When the first decoded payload for this chunk reached the main thread. */
      receivedAt: number;
    }
  | {
      stage: "loaded";
      chunk: Chunk;
      requestedAt: number | null;
      sentAt: number | null;
      arrivedAt: number | null;
      receivedAt: number | null;
      loadedAt: number;
    };

type StageType = ChunkStage["stage"];

/**
 * Where a chunk's time went on its way to being renderable, in
 * `performance.now()` milliseconds. Request to sent is this client's own
 * outbound queue (a flush the main thread had to get to); sent to arrive is
 * the server's pipeline plus the wire; arrive to receive is the client's
 * packet queue and worker decode; receive to loaded is its processing queue.
 * A field is null for a stage the chunk never went through here (a chunk
 * pushed by the server unasked has no request time; a payload whose
 * transport did not stamp it has no arrival time).
 */
export interface ChunkLoadTiming {
  requestedAt: number | null;
  sentAt: number | null;
  arrivedAt: number | null;
  receivedAt: number | null;
  loadedAt: number | null;
}

export interface ChunkRoundTrip {
  sentAt: number;
  wireMs: number;
  loadMs: number;
}

/**
 * A chunk's outstanding request, from the first time it was asked for until
 * data for it arrives or it leaves the world. It outlives the `requested`
 * stage: a retry ({@link ChunkPipeline.expireRequest}) and a rejoin
 * ({@link ChunkPipeline.resyncForRejoin}) both drop that stage so the chunk
 * is asked for again, and the stage's own clock restarts with every attempt,
 * so without this a chunk missing for ten minutes looked just asked for.
 * Times are `performance.now()` milliseconds.
 */
export interface ChunkRequestHistory {
  /** When the chunk was first asked for. */
  firstRequestedAt: number;
  /** LOAD requests queued for it so far, the first one included. */
  attempts: number;
  /** When the latest of them reached the socket; null if none ever has. */
  lastSentAt: number | null;
}

export type OverdueChunkRequest = ChunkRequestHistory & { name: string };

type ChunkRequestRecord = ChunkRequestHistory & {
  /** When an overdue report last named this chunk. */
  reportedAt: number | null;
};

const formatSeconds = (ms: number) =>
  ms < 10_000 ? (ms / 1000).toFixed(1) : String(Math.round(ms / 1000));

/**
 * "asked 13x over 64s, last sent 1.2s ago": how long a chunk has been
 * missing and whether its requests left this client at all. A request never
 * sent is this client's outbound queue; one sent and never answered is the
 * server's, or the inbound path's.
 */
export function describeChunkRequestHistory(
  history: ChunkRequestHistory,
  now: number,
): string {
  const asked = `asked ${history.attempts}x over ${formatSeconds(
    now - history.firstRequestedAt,
  )}s`;
  return history.lastSentAt === null
    ? `${asked}, never sent`
    : `${asked}, last sent ${formatSeconds(now - history.lastSentAt)}s ago`;
}

/// Enough round trips to cover a teleport's worth of chunks without
/// remembering a whole session.
const RECENT_ROUND_TRIP_CAPACITY = 64;

type PendingChunkData = { source: "update" | "load"; data: ChunkProtocol };

/**
 * A later payload for a chunk layered over an earlier one not yet applied:
 * the server sends a chunk's meshes and its voxels as separate messages.
 */
const mergeChunkData = (
  earlier: ChunkProtocol,
  later: ChunkProtocol,
): ChunkProtocol => ({
  ...earlier,
  ...later,
  meshes:
    later.meshes && later.meshes.length > 0 ? later.meshes : earlier.meshes,
  voxels: later.voxels ?? earlier.voxels,
  lights: later.lights ?? earlier.lights,
});

export class ChunkPipeline {
  // Optional projections of the loaded stage only. A nested numeric map
  // avoids packed-coordinate limits. The ordered map lets a visibility
  // walk visit live chunks directly, in exactly the stage set's order.
  private readonly loaded?: {
    ordered: Map<string, Chunk>;
    columns: Map<number, Map<number, Chunk>>;
  };

  constructor({
    indexedChunkLookups = false,
  }: { indexedChunkLookups?: boolean } = {}) {
    if (indexedChunkLookups) {
      this.loaded = { ordered: new Map(), columns: new Map() };
    }
  }

  private unindex(name: string) {
    const index = this.loaded;
    if (!index) return;
    index.ordered.delete(name);
    const [cx, cz] = ChunkUtils.parseChunkName(name);
    const row = index.columns.get(cx);
    if (row?.delete(cz) && !row.size) index.columns.delete(cx);
  }
  private states = new Map<string, ChunkStage>();
  private recentRoundTrips: ChunkRoundTrip[] = [];
  private indices: Record<StageType, Set<string>> = {
    requested: new Set(),
    processing: new Set(),
    loaded: new Set(),
  };

  /**
   * Bumps whenever a chunk enters or leaves the loaded stage. A caller that
   * memoizes a loaded-chunk lookup (the world's by-coords getter) compares
   * against it instead of re-resolving the name on every voxel read.
   */
  public loadedGeneration = 0;

  /**
   * Invalidates positive membership checks only. Adding a column or
   * replacing its data cannot make a previously loaded address absent.
   * Caches of actual chunks must still use loadedGeneration.
   * @internal
   */
  public evictionGeneration = 0;

  /**
   * Data that arrived for a chunk that is already loaded (a rejoin refresh,
   * a server re-mesh, the answer to a re-issued request), waiting to be
   * applied to that same chunk. The chunk stays loaded meanwhile, so
   * lookups, culling, the terrain fade and unloading keep reaching it.
   * Sending it back to `processing` dropped the only reference to it: the
   * world built a second chunk for the same coordinates and the first one's
   * meshes stayed in the scene for good, drawn over the new ones, with any
   * section caught mid-fade frozen in its fog colour.
   */
  private reloads = new Map<string, PendingChunkData>();

  /** Outstanding requests; see {@link ChunkRequestHistory}. */
  private requests = new Map<string, ChunkRequestRecord>();

  private setStage(name: string, stage: ChunkStage): void {
    const old = this.states.get(name);
    if (old) {
      this.indices[old.stage].delete(name);
      if (old.stage === "loaded") {
        this.unindex(name);
        if (stage.stage !== "loaded") this.evictionGeneration++;
      }
    }
    this.states.set(name, stage);
    this.indices[stage.stage].add(name);
    if (old?.stage === "loaded" || stage.stage === "loaded") {
      this.loadedGeneration++;
    }
    if (stage.stage !== "requested") {
      this.requests.delete(name);
    }
  }

  private removeStage(name: string): void {
    const old = this.states.get(name);
    if (old) {
      this.indices[old.stage].delete(name);
      this.states.delete(name);
      if (old.stage === "loaded") {
        this.unindex(name);
        this.loadedGeneration++;
        this.evictionGeneration++;
      }
    }
  }

  getStage(name: string): StageType | null {
    return this.states.get(name)?.stage ?? null;
  }

  isInStage(name: string, stage: StageType): boolean {
    return this.indices[stage].has(name);
  }

  getInStage(stage: StageType): Set<string> {
    return this.indices[stage];
  }

  markRequested(coords: Coords2): void {
    const name = ChunkUtils.getChunkName(coords);
    const requestedAt = performance.now();
    this.setStage(name, {
      stage: "requested",
      requestedAt,
      sentAt: null,
    });
    const record = this.requests.get(name);
    if (record) {
      record.attempts += 1;
    } else {
      this.requests.set(name, {
        firstRequestedAt: requestedAt,
        attempts: 1,
        lastSentAt: null,
        reportedAt: null,
      });
    }
  }

  /**
   * Drop a request presumed lost so the chunk is asked for again. Unlike
   * {@link remove}, the chunk's {@link ChunkRequestHistory} stays: the chunk
   * is still missing.
   */
  expireRequest(name: string): void {
    if (this.states.get(name)?.stage === "requested") {
      this.removeStage(name);
    }
  }

  /** How many send stamps were offered, and how many landed on a waiting request. */
  public sentStampAttempts = 0;
  public sentStampHits = 0;

  /** The queued LOAD for this chunk reached the socket at `sentAt`. */
  markSent(coords: Coords2, sentAt: number): void {
    this.sentStampAttempts += 1;
    const name = ChunkUtils.getChunkName(coords);
    const record = this.requests.get(name);
    if (record) {
      record.lastSentAt = sentAt;
    }
    const state = this.states.get(name);
    if (state?.stage === "requested" && state.sentAt === null) {
      state.sentAt = sentAt;
      this.sentStampHits += 1;
    }
  }

  /** How long this chunk has been asked for, if it still is. */
  getRequestHistory(name: string): ChunkRequestHistory | undefined {
    const record = this.requests.get(name);
    if (!record) return undefined;
    const { firstRequestedAt, attempts, lastSentAt } = record;
    return { firstRequestedAt, attempts, lastSentAt };
  }

  /**
   * Requests outstanding for at least `overdueMs`. Each one is returned
   * again only once another `overdueMs` has passed, so a caller asking every
   * frame names a stuck chunk once per interval for as long as it stays
   * stuck.
   */
  takeOverdueRequests(now: number, overdueMs: number): OverdueChunkRequest[] {
    const overdue: OverdueChunkRequest[] = [];
    for (const [name, record] of this.requests) {
      if (now - record.firstRequestedAt < overdueMs) continue;
      if (record.reportedAt !== null && now - record.reportedAt < overdueMs) {
        continue;
      }
      record.reportedAt = now;
      const { firstRequestedAt, attempts, lastSentAt } = record;
      overdue.push({ name, firstRequestedAt, attempts, lastSentAt });
    }
    return overdue;
  }

  /**
   * Forget the requests of chunks the caller no longer wants, including ones
   * between attempts that hold no stage to be removed by.
   */
  forgetRequestsWhere(isForgotten: (name: string) => boolean): void {
    for (const name of [...this.requests.keys()]) {
      if (isForgotten(name)) this.requests.delete(name);
    }
  }

  /**
   * Whether a request has gone unanswered long enough to be presumed lost.
   * Measured in elapsed time rather than in world updates, so a chunk asks
   * again on schedule however slowly the client happens to be running.
   */
  isRequestStale(name: string, staleAfterMs: number): boolean {
    const state = this.states.get(name);
    if (state?.stage !== "requested") return false;
    return performance.now() - state.requestedAt >= staleAfterMs;
  }

  markProcessing(
    coords: Coords2,
    source: "update" | "load",
    data: ChunkProtocol,
    arrivedAt: number | null = null,
  ): void {
    const name = ChunkUtils.getChunkName(coords);
    const existing = this.states.get(name);

    if (existing?.stage === "loaded") {
      const pending = this.reloads.get(name);
      this.reloads.set(name, {
        source,
        data: pending ? mergeChunkData(pending.data, data) : data,
      });
      return;
    }

    if (existing?.stage === "processing") {
      this.setStage(name, {
        stage: "processing",
        source,
        data: mergeChunkData(existing.data, data),
        requestedAt: existing.requestedAt,
        sentAt: existing.sentAt,
        arrivedAt: existing.arrivedAt,
        receivedAt: existing.receivedAt,
      });
    } else {
      this.setStage(name, {
        stage: "processing",
        source,
        data,
        requestedAt:
          existing?.stage === "requested" ? existing.requestedAt : null,
        sentAt: existing?.stage === "requested" ? existing.sentAt : null,
        arrivedAt,
        receivedAt: performance.now(),
      });
    }
  }

  markLoaded(coords: Coords2, chunk: Chunk): void {
    const name = ChunkUtils.getChunkName(coords);
    this.reloads.delete(name);
    const existing = this.states.get(name);
    const carried =
      existing?.stage === "requested" || existing?.stage === "processing"
        ? existing
        : null;
    const loadedAt = performance.now();
    const arrivedAt =
      existing?.stage === "processing" ? existing.arrivedAt : null;
    const sentAt = carried?.sentAt ?? null;
    if (sentAt !== null && arrivedAt !== null) {
      this.recentRoundTrips.push({
        sentAt,
        wireMs: arrivedAt - sentAt,
        loadMs: loadedAt - arrivedAt,
      });
      if (this.recentRoundTrips.length > RECENT_ROUND_TRIP_CAPACITY) {
        this.recentRoundTrips.shift();
      }
    }
    this.setStage(name, {
      stage: "loaded",
      chunk,
      requestedAt: carried?.requestedAt ?? null,
      sentAt,
      arrivedAt,
      receivedAt: existing?.stage === "processing" ? existing.receivedAt : null,
      loadedAt,
    });
    if (this.loaded) {
      const [cx, cz] = coords;
      let row = this.loaded.columns.get(cx);
      if (!row) this.loaded.columns.set(cx, (row = new Map()));
      row.set(cz, chunk);
      this.loaded.ordered.set(name, chunk);
    }
  }

  /**
   * The last few chunk round trips this client completed: wire is socket send
   * to raw arrival (server + transport + the main thread getting to the
   * socket event), load is arrival to data applied. Lets a slow join window be
   * compared against the same path during play, when the main thread is idle.
   */
  readRecentRoundTrips(): readonly ChunkRoundTrip[] {
    return this.recentRoundTrips;
  }

  getTiming(name: string): ChunkLoadTiming | undefined {
    const state = this.states.get(name);
    if (!state) return undefined;
    switch (state.stage) {
      case "requested":
        return {
          requestedAt: state.requestedAt,
          sentAt: state.sentAt,
          arrivedAt: null,
          receivedAt: null,
          loadedAt: null,
        };
      case "processing":
        return {
          requestedAt: state.requestedAt,
          sentAt: state.sentAt,
          arrivedAt: state.arrivedAt,
          receivedAt: state.receivedAt,
          loadedAt: null,
        };
      case "loaded":
        return {
          requestedAt: state.requestedAt,
          sentAt: state.sentAt,
          arrivedAt: state.arrivedAt,
          receivedAt: state.receivedAt,
          loadedAt: state.loadedAt,
        };
    }
  }

  getLoadedChunk(name: string): Chunk | undefined {
    const state = this.states.get(name);
    return state?.stage === "loaded" ? state.chunk : undefined;
  }

  /** Resolve a loaded chunk by integer column coordinates. */
  getLoadedByCoords(cx: number, cz: number): Chunk | undefined {
    if (this.loaded) return this.loaded.columns.get(cx)?.get(cz);
    return this.getLoadedChunk(`${cx}|${cz}`);
  }

  getProcessingData(
    name: string,
  ): { source: "update" | "load"; data: ChunkProtocol } | undefined {
    const state = this.states.get(name);
    return state?.stage === "processing"
      ? { source: state.source, data: state.data }
      : undefined;
  }

  /** Data waiting for chunks that stay loaded; see {@link reloads}. */
  getReloads(): ReadonlyMap<string, PendingChunkData> {
    return this.reloads;
  }

  /** Whether data for this chunk is still waiting to be applied. */
  isAwaitingData(name: string): boolean {
    return this.indices.processing.has(name) || this.reloads.has(name);
  }

  remove(name: string): Chunk | undefined {
    const chunk = this.getLoadedChunk(name);
    this.removeStage(name);
    this.reloads.delete(name);
    this.requests.delete(name);
    return chunk;
  }

  resyncForRejoin(): string[] {
    // Requested chunks have no local data and the new server process holds
    // no interest for them: drop them so they are reissued as fresh requests.
    // Their request histories stay; the chunks are still missing.
    for (const name of [...this.indices.requested]) {
      this.removeStage(name);
    }

    // Processing and loaded chunks keep their local data; the caller
    // re-requests them to re-register server-side interest.
    return [...this.indices.processing, ...this.indices.loaded];
  }

  forEach(stage: StageType, callback: (name: string) => void): void {
    this.indices[stage].forEach(callback);
  }

  forEachLoaded(callback: (chunk: Chunk, name: string) => void): void {
    if (this.loaded) {
      this.loaded.ordered.forEach((chunk, name) => callback(chunk, name));
      return;
    }
    for (const name of this.indices.loaded) {
      const chunk = this.getLoadedChunk(name);
      if (chunk) callback(chunk, name);
    }
  }

  get loadedCount(): number {
    return this.indices.loaded.size;
  }

  get requestedCount(): number {
    return this.indices.requested.size;
  }

  get processingCount(): number {
    return this.indices.processing.size + this.reloads.size;
  }

  get totalCount(): number {
    return this.states.size;
  }
}

interface MeshState {
  /** The section's column and level, read off its key once. */
  cx: number;
  cz: number;
  level: number;
  generation: number;
  inFlightGenerations: Set<number>;
  displayedGeneration: number;
  /**
   * When the last regular rebuild of it started: a job for a section already
   * on screen, off the urgent lane. `-Infinity` for none.
   */
  rebuildStartedAt: number;
  /**
   * When each in-flight generation was dispatched, for the leak watchdog.
   * Single-flight dispatch means a generation that never settles blocks the
   * key forever, and every settle path missing a release becomes a chunk
   * that silently never re-meshes for the rest of the session.
   */
  inFlightStartedAt: Map<number, number>;
}

/** One number per chunk column, for maps keyed by column. */
const columnKey = (cx: number, cz: number) =>
  (cx + 0x8000) * 0x10000 + (cz + 0x8000);

const CHAR_MINUS = 45;
const CHAR_ZERO = 48;
const CHAR_COMMA = 44;
const CHAR_COLON = 58;

/**
 * Which way the camera faces on the ground plane (any length; zero for no
 * way in particular). The remesh order draws what is ahead of it first.
 */
export type MeshView = {
  x: number;
  z: number;
  /** Fast horizontal motion can be independent of the view direction. */
  travel?: { x: number; z: number };
  level?: number;
  /** Permit first meshes under the path to outrun the neighbour wait. */
  allowOpenLead?: boolean;
  /** Optional full-height footprint, offsets on the far side of each seam. */
  footprint?: { x: number; z: number };
  /** Cover another stride on frames spanning an entire column. */
  thirdColumn?: boolean;
  /** A newly known destination with no reliable incoming heading. */
  arrival?: boolean;
};

function inFootprint(dx: number, dz: number, view: MeshView) {
  const edge = view.footprint;
  return (
    edge !== undefined &&
    (dx === 0 || dx === edge.x) &&
    (dz === 0 || dz === edge.z)
  );
}

/**
 * A column might have many vertical sections waiting for their first
 * mesh. At speed, finish the eye and floor sections in a short strip
 * ahead first. Negative ranks put these before even the other levels of
 * the current column. Bound the strip to two (on long strides three) steps ahead, one
 * either side. Zero outside the strip so upload order there stays stable.
 * @internal Shared by dispatch and the optional first-upload queue.
 */
export function firstMeshLeadRank(
  level: number,
  dx: number,
  dz: number,
  view: MeshView,
) {
  const distanceSq = dx * dx + dz * dz;
  // The normal strip starts at -11. Keep the eye and floor immediately
  // under the viewer first, then finish those same columns before moving
  // down the path. A footprint reaches at most one diagonal (d² = 2).
  if (inFootprint(dx, dz, view)) {
    const eye = level === view.level || level + 1 === view.level;
    return distanceSq - (eye ? 17 : 14);
  }
  if (inMeshLead(level, dx, dz, view)) {
    return distanceSq - (view.thirdColumn ? 11 : 6);
  }
  return 0;
}

/** @internal Keep admission and worker priority on the same short strip. */
export function inMeshLead(
  section: number,
  dx: number,
  dz: number,
  view: MeshView,
) {
  const distanceSq = dx * dx + dz * dz;
  const { level, travel } = view;
  if (view.arrival && level !== undefined && distanceSq <= 2) {
    return section === level || section === level - 1;
  }
  return (
    travel !== undefined &&
    level !== undefined &&
    (section === level || section === level - 1) &&
    distanceSq <= (view.thirdColumn ? 10 : 5) &&
    dx * travel.x + dz * travel.z >= -0.5 &&
    Math.abs(dx * travel.z - dz * travel.x) <= 1.25
  );
}

/** Columns this near the centre mesh by distance alone, whichever way the camera faces. */
export const MESH_VIEW_NEAR_COLUMNS = 2;

/** The cosine of the half-angle of the cone ahead of the camera that meshes by distance alone (60°). */
export const MESH_VIEW_CONE_COS = 0.5;

/**
 * How much farther a column outside that cone counts, in squared distance:
 * four, so one beside or behind the camera waits for the columns ahead out
 * to twice its distance.
 */
export const MESH_OUT_OF_VIEW_WEIGHT = 4;

/**
 * The weight on a column's squared distance from the centre, `dx`/`dz`
 * chunks away, for a camera facing `view`: 1 ahead of it or near the
 * centre, `MESH_OUT_OF_VIEW_WEIGHT` anywhere else.
 */
export function meshViewWeight(
  dx: number,
  dz: number,
  view: MeshView | undefined,
): number {
  if (!view) return 1;
  const distanceSq = dx * dx + dz * dz;
  if (distanceSq <= MESH_VIEW_NEAR_COLUMNS * MESH_VIEW_NEAR_COLUMNS) return 1;
  const length = Math.hypot(view.x, view.z);
  if (!(length > 0)) return 1;
  // Ahead when cos(angle) = along / distance is at least the cone's.
  const along = (dx * view.x + dz * view.z) / length;
  if (along > 0 && along * along >= MESH_VIEW_CONE_COS ** 2 * distanceSq) {
    return 1;
  }
  return MESH_OUT_OF_VIEW_WEIGHT;
}

/**
 * The squared chunk distance from a `cx,cz:level` mesh key's column to a
 * center, read off the key's characters, weighted for a camera facing
 * `view` ({@link meshViewWeight}). The remesh order sorts every dirty
 * key by it, a thousand and more right after the render radius grows, and
 * parsing a key into strings, an array and an object on every comparison
 * made that sort the frame's largest allocation.
 */
function keyColumnDistanceSq(
  key: string,
  centerX: number,
  centerZ: number,
  view?: MeshView,
) {
  let i = 0;
  let sign = 1;
  if (key.charCodeAt(i) === CHAR_MINUS) {
    sign = -1;
    i++;
  }
  let cx = 0;
  for (; i < key.length; i++) {
    const code = key.charCodeAt(i);
    if (code === CHAR_COMMA) break;
    cx = cx * 10 + (code - CHAR_ZERO);
  }
  cx *= sign;
  i++;
  sign = 1;
  if (key.charCodeAt(i) === CHAR_MINUS) {
    sign = -1;
    i++;
  }
  let cz = 0;
  for (; i < key.length; i++) {
    const code = key.charCodeAt(i);
    if (code === CHAR_COLON) break;
    cz = cz * 10 + (code - CHAR_ZERO);
  }
  cz *= sign;
  const dx = cx - centerX;
  const dz = cz - centerZ;
  return (dx * dx + dz * dz) * meshViewWeight(dx, dz, view);
}

/**
 * Rebuilds of sections already on screen that may be started in a row ahead
 * of a nearer-than-them section with nothing drawn yet.
 */
const REBUILD_QUOTA = 2;

/**
 * The shortest time between two regular rebuilds of one section that is
 * already on screen. A stream of changes the player did not make (a forest
 * burning, water running, a neighbour's light moving) re-dirties its
 * sections every frame, and each rebuild is a worker job plus an upload of
 * the whole section on the main thread: started as fast as the workers
 * freed up, they took every worker and the whole apply budget, and ground
 * with nothing drawn yet waited behind them. A section rebuilt inside this
 * window stays dirty and picks up everything that changed meanwhile in one
 * rebuild when it ends. A section's first mesh and its first rebuild after
 * a quiet spell start at once, and player edits take the urgent lane.
 */
export const REBUILD_COOLDOWN_MS = 200;

export class MeshPipeline {
  // Worker jobs and budgeted uploads can outlive an unload. Never reuse a
  // generation when the same coordinates come back into view. This avoids
  // keeping a counter per unloaded section in an unbounded world.
  private generation = 0;
  private coolingRebuilds = 0;
  private freshCandidates = 0;
  private states = new Map<string, MeshState>();
  // Keep references to the keys that actually entered the pipeline.
  // Evicting a strip can then visit only its levels, including sparse
  // columns and jobs that haven't produced any geometry yet.
  private columns = new Map<string, string[]>();
  private displayedTops?: Map<string, { first: number; end: number }>;
  private dirty = new Set<string>();
  /** Urgent keys, each with when it went urgent. */
  private urgentDirty = new Map<string, number>();

  private getOrCreate(
    key: string,
    cx: number,
    cz: number,
    level: number,
  ): MeshState {
    let state = this.states.get(key);
    if (!state) {
      const name = `${cx},${cz}`;
      const column = this.columns.get(name);
      if (column) column.push(key);
      else this.columns.set(name, [key]);
      state = {
        cx,
        cz,
        level,
        generation: 0,
        inFlightGenerations: new Set(),
        displayedGeneration: 0,
        rebuildStartedAt: -Infinity,
        inFlightStartedAt: new Map(),
      };
      this.states.set(key, state);
    }
    return state;
  }

  static makeKey(cx: number, cz: number, level: number): string {
    return `${cx},${cz}:${level}`;
  }

  static parseKey(key: string): { cx: number; cz: number; level: number } {
    const [coordsPart, levelStr] = key.split(":");
    const [cx, cz] = coordsPart.split(",").map(Number);
    return { cx, cz, level: parseInt(levelStr) };
  }

  onVoxelChange(
    cx: number,
    cz: number,
    level: number,
    isUrgent = false,
    nowMs: number = performance.now(),
  ): void {
    const key = MeshPipeline.makeKey(cx, cz, level);
    const state = this.getOrCreate(key, cx, cz, level);
    state.generation = ++this.generation;
    this.dirty.add(key);
    if (isUrgent && !this.urgentDirty.has(key)) {
      this.urgentDirty.set(key, nowMs);
    }
  }

  /**
   * How long the urgent key that has waited longest for a dispatch has
   * waited; 0 with none waiting.
   */
  urgentWaitMs(nowMs: number = performance.now()): number {
    let oldest = nowMs;
    for (const [key, since] of this.urgentDirty) {
      if (since < oldest && this.shouldStartJob(key)) oldest = since;
    }
    return nowMs - oldest;
  }

  shouldStartJob(key: string): boolean {
    const state = this.states.get(key);
    if (!state) return false;
    if (state.generation === state.displayedGeneration) return false;
    // Single-flight per key. A sustained update flood bumps the generation
    // every packet; dispatching a fresh job per bump used to pile dozens of
    // serialized 9-chunk payloads for the SAME chunk into the worker queue —
    // an unbounded allocation spiral. The stale completion below re-marks
    // the key dirty, so the newest generation always gets meshed.
    if (state.inFlightGenerations.size > 0) return false;
    return true;
  }

  startJob(key: string, nowMs: number = performance.now()): number {
    const state = this.states.get(key);
    if (!state) return 0;
    state.inFlightGenerations.add(state.generation);
    state.inFlightStartedAt.set(state.generation, nowMs);
    if (state.displayedGeneration > 0 && !this.urgentDirty.has(key)) {
      state.rebuildStartedAt = nowMs;
    }
    this.dirty.delete(key);
    this.urgentDirty.delete(key);
    return state.generation;
  }

  /** @internal A result can outlive its reservation and its original column. */
  isCurrentGeneration(key: string, generation: number): boolean {
    return this.states.get(key)?.generation === generation;
  }

  /** @internal A timed-out border now waits in the upload queue. Give
   * that reservation its own watchdog interval, even after a long pause.
   * Never revive removed columns or a job that was already released. */
  resumeBorderUpload(key: string, generation: number, nowMs: number) {
    const state = this.states.get(key);
    if (state?.inFlightGenerations.has(generation)) {
      state.inFlightStartedAt.set(generation, nowMs);
    }
  }

  onJobComplete(key: string, jobGeneration: number): boolean {
    const state = this.states.get(key);
    if (!state) return false;

    state.inFlightGenerations.delete(jobGeneration);
    state.inFlightStartedAt.delete(jobGeneration);

    if (jobGeneration !== state.generation) {
      // A changed section needs another pass, unless a subsequent visit
      // already owns the key or the server supplied the latest mesh.
      if (this.shouldStartJob(key)) this.dirty.add(key);
      return false;
    }

    state.displayedGeneration = jobGeneration;
    // The newest generation is on screen, so the key has nothing left to
    // mesh. It can still be dirty: the watchdog re-queues a job it expired
    // (one held past its ceiling waiting on a neighbour) and that job may
    // land before the key is dispatched again. Only a dispatch takes a key
    // out of the dirty set, and none would start for a key that is current,
    // so it would hold the dirty count up for the rest of the session.
    this.dirty.delete(key);
    this.urgentDirty.delete(key);
    return true;
  }

  /**
   * Release an in-flight generation that produced no mesh (worker bail-out).
   * Re-queues the key so remesh can retry instead of leaving a permanent
   * ghost mesh when voxel data already changed but geometry never applied.
   */
  failJob(key: string, jobGeneration: number): void {
    const state = this.states.get(key);
    if (!state) return;
    state.inFlightGenerations.delete(jobGeneration);
    state.inFlightStartedAt.delete(jobGeneration);
    if (this.shouldStartJob(key)) this.dirty.add(key);
  }

  /**
   * The leak watchdog: release any in-flight generation older than
   * `maxAgeMs` and re-queue its key. Single-flight dispatch turns one
   * unsettled job into a chunk level that never re-meshes again for the
   * whole session, and every historical instance of that (a shed queue, a
   * dispatch path missing its release, a worker that died) has looked like
   * this exact symptom: a walkable chunk that stopped rendering hours into
   * a long session and stayed gone until reload. Expiry converts whichever
   * such path still exists — or gets written next — from a permanent hole
   * into a logged self-heal. Returns the expired keys for the caller to
   * report.
   */
  expireStuckJobs(nowMs: number, maxAgeMs: number): string[] {
    const expired: string[] = [];
    for (const [key, state] of this.states) {
      if (state.inFlightGenerations.size === 0) continue;
      for (const generation of [...state.inFlightGenerations]) {
        const startedAt = state.inFlightStartedAt.get(generation);
        // A missing timestamp is itself a leak (added before the watchdog
        // existed, or through a path that bypassed startJob): expire it.
        if (startedAt !== undefined && nowMs - startedAt < maxAgeMs) {
          continue;
        }
        state.inFlightGenerations.delete(generation);
        state.inFlightStartedAt.delete(generation);
        this.dirty.add(key);
        expired.push(key);
      }
    }
    return expired;
  }

  /** Whether some mesh of this section, current or not, has been applied. */
  hasDisplayed(key: string): boolean {
    return (this.states.get(key)?.displayedGeneration ?? 0) > 0;
  }

  /**
   * Has every section in [first, end) had at least one result applied?
   * A dirty border still has its previous mesh. Only remove() can undo
   * that first result, so repeated coverage checks can skip a proven
   * range. Never cache a negative answer or a ready chunk by itself.
   */
  hasDisplayedColumn(chunk: Chunk, first: number, end: number): boolean {
    if (first >= end) return true;
    const tops = (this.displayedTops ??= new Map());
    const prior = tops.get(chunk.name);
    const until = prior?.end === end ? prior.first : end;
    if (first >= until) return true;
    for (let level = first; level < until; level++) {
      const key =
        chunk.sectionKeys?.[level] ??
        MeshPipeline.makeKey(chunk.coords[0], chunk.coords[1], level);
      if (!this.hasDisplayed(key)) return false;
    }
    tops.set(chunk.name, { first, end });
    return true;
  }

  needsRemesh(key: string): boolean {
    const state = this.states.get(key);
    if (!state) return false;
    return state.generation > state.displayedGeneration;
  }

  markFreshFromServer(cx: number, cz: number, level: number): void {
    const key = MeshPipeline.makeKey(cx, cz, level);
    const state = this.getOrCreate(key, cx, cz, level);
    state.generation = ++this.generation;
    state.displayedGeneration = state.generation;
    state.inFlightGenerations.clear();
    state.inFlightStartedAt.clear();
    this.dirty.delete(key);
    this.urgentDirty.delete(key);
  }

  /**
   * Dirty keys ready for dispatch: the urgent lane first in insertion order
   * (player edits stay latency-ordered), then regular keys nearest-first
   * around `center` so remesh work reaches the camera before the horizon.
   * Without a center the regular lane keeps insertion order.
   */
  getDirtyKeys(center?: Coords2): string[] {
    const urgentKeys = [...this.urgentDirty.keys()].filter((key) =>
      this.shouldStartJob(key),
    );
    const regularKeys = [...this.dirty].filter(
      (key) => !this.urgentDirty.has(key) && this.shouldStartJob(key),
    );
    if (center) {
      const [centerX, centerZ] = center;
      const distances = this.dirtyKeyDistances;
      for (const key of regularKeys) {
        distances.set(key, keyColumnDistanceSq(key, centerX, centerZ));
      }
      regularKeys.sort(
        (a, b) => (distances.get(a) as number) - (distances.get(b) as number),
      );
      distances.clear();
    }
    return [...urgentKeys, ...regularKeys];
  }

  /** Each dirty key's distance for one {@link getDirtyKeys} sort. */
  private dirtyKeyDistances = new Map<string, number>();

  /** Urgent keys a dispatch can start now, in the order they went dirty. */
  urgentDirtyKeys(): string[] {
    return [...this.urgentDirty.keys()].filter((key) =>
      this.shouldStartJob(key),
    );
  }

  /**
   * The keys to dispatch next: the urgent lane whole, then at most `limit`
   * regular keys, nearest first but sections with nothing on screen ahead
   * of rebuilds of ones already drawn (`REBUILD_QUOTA`). Found in one pass
   * instead of a sort: a
   * flight keeps thousands of sections dirty, and sorting them all for
   * every dispatch cost more than the dispatches did. A regular key
   * `isReady` turns down is left out (and stays dirty) for this pass, and so
   * is a rebuild started under `REBUILD_COOLDOWN_MS` ago
   * (`hasCoolingRebuilds` then says a later pass has work). With a `view`,
   * "nearest" weighs columns outside the camera's cone as farther
   * ({@link meshViewWeight}). What the camera faces is drawn first.
   *
   * `allowOpenLead` permits first meshes under the path to start before
   * adjacent columns arrive. Only enable this with a neighbour readiness
   * predicate, never when the callback checks the source column itself.
   */
  nearestDirtyKeys(
    center: Coords2,
    limit: number,
    isReady?: (cx: number, cz: number) => boolean,
    nowMs: number = performance.now(),
    view?: MeshView,
  ): string[] {
    const urgentKeys = this.urgentDirtyKeys();
    const [centerX, centerZ] = center;
    // Two lanes, each the nearest `limit`: sections with nothing on screen
    // yet, and sections being rebuilt (a neighbour landed, the light moved).
    const fresh: string[] = [];
    const freshDistances: number[] = [];
    const rebuilt: string[] = [];
    const rebuiltDistances: number[] = [];
    const readyColumns = new Map<number, boolean>();
    this.coolingRebuilds = 0;
    for (const key of this.dirty) {
      if (this.urgentDirty.has(key)) continue;
      const state = this.states.get(key);
      if (!state) continue;
      const isFresh = state.displayedGeneration === 0;
      if (
        !isFresh &&
        nowMs - (state.rebuildStartedAt ?? -Infinity) < REBUILD_COOLDOWN_MS
      ) {
        if (this.shouldStartJob(key)) this.coolingRebuilds += 1;
        continue;
      }
      const keys = isFresh ? fresh : rebuilt;
      const distances = isFresh ? freshDistances : rebuiltDistances;
      const dx = state.cx - centerX;
      const dz = state.cz - centerZ;
      const lead =
        isFresh && (view?.travel || view?.arrival)
          ? firstMeshLeadRank(state.level, dx, dz, view)
          : 0;
      const distance = lead || (dx * dx + dz * dz) * meshViewWeight(dx, dz, view);
      if (keys.length >= limit && distance >= distances[limit - 1]) continue;
      if (!this.shouldStartJob(key)) continue;
      if (isReady) {
        // Asked once per column: its sections share the answer.
        const { cx, cz } = state;
        const column = columnKey(cx, cz);
        let isColumnReady = readyColumns.get(column);
        if (isColumnReady === undefined) {
          isColumnReady = isReady(cx, cz);
          readyColumns.set(column, isColumnReady);
        }
        if (
          !isColumnReady &&
          !(
            isFresh &&
            view?.allowOpenLead &&
            (inFootprint(dx, dz, view) || inMeshLead(state.level, dx, dz, view))
          )
        )
          continue;
      }
      // Insertion keeps the kept keys sorted; equal distances keep the
      // dirty set's insertion order, as the full sort does.
      let at = keys.length;
      while (at > 0 && distances[at - 1] > distance) at -= 1;
      keys.splice(at, 0, key);
      distances.splice(at, 0, distance);
      if (keys.length > limit) {
        keys.pop();
        distances.pop();
      }
    }
    this.freshCandidates = fresh.length;
    // Fresh sections first: terrain nobody can see yet beats a better
    // version of terrain already drawn. A rebuild goes first only when it
    // is nearer, and at most REBUILD_QUOTA in a row, so a stream of them
    // near the camera cannot starve the frontier.
    const ordered: string[] = [];
    let quota = REBUILD_QUOTA;
    let f = 0;
    let r = 0;
    while (ordered.length < limit && (f < fresh.length || r < rebuilt.length)) {
      const takeRebuild =
        r < rebuilt.length &&
        (f >= fresh.length ||
          (quota > 0 && rebuiltDistances[r] < freshDistances[f]));
      if (takeRebuild) {
        ordered.push(rebuilt[r++]);
        quota -= 1;
      } else {
        ordered.push(fresh[f++]);
        quota = REBUILD_QUOTA;
      }
    }
    return [...urgentKeys, ...ordered];
  }

  /**
   * Whether the last `nearestDirtyKeys` pass left out a rebuild only
   * because it was started too recently: nothing else will announce the
   * end of its wait, so the caller looks again next frame.
   */
  get hasCoolingRebuilds(): boolean {
    return this.coolingRebuilds > 0;
  }

  /**
   * Whether the last `nearestDirtyKeys` pass found sections with nothing on
   * screen yet that could start: holes in the terrain a refill would fill.
   */
  get hasFreshCandidates(): boolean {
    return this.freshCandidates > 0;
  }

  hasDirtyChunks(): boolean {
    for (const key of this.urgentDirty.keys()) {
      if (this.shouldStartJob(key)) return true;
    }
    for (const key of this.dirty) {
      if (this.shouldStartJob(key)) return true;
    }
    return false;
  }

  remove(cx: number, cz: number): void {
    const name = `${cx},${cz}`;
    const column = this.columns.get(name);
    if (!column) return;
    this.columns.delete(name);
    this.displayedTops?.delete(ChunkUtils.getChunkName([cx, cz]));
    for (const key of column) {
      this.states.delete(key);
      this.dirty.delete(key);
      this.urgentDirty.delete(key);
    }
  }

  hasInFlightJob(key: string): boolean {
    const state = this.states.get(key);
    return (state?.inFlightGenerations.size ?? 0) > 0;
  }

  /** Whether a mesh job for this section is waiting to be dispatched. */
  isDirty(key: string): boolean {
    return this.dirty.has(key);
  }

  inFlightJobCount(): number {
    let count = 0;
    for (const state of this.states.values()) {
      count += state.inFlightGenerations.size;
    }
    return count;
  }

  get dirtyCount(): number {
    return this.dirty.size;
  }

  hasAnyInFlightJobs(): boolean {
    for (const state of this.states.values()) {
      if (state.inFlightGenerations.size > 0) return true;
    }
    return false;
  }

  isUrgent(key: string): boolean {
    return this.urgentDirty.has(key);
  }
}
