import fs from "node:fs";
import path from "node:path";

import Fastify, {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
} from "fastify";
import { z } from "zod";

import { Agent, PageStallError, resolveReadyTimeoutMs } from "./agent";
import {
  type AgentEventMap,
  CAPTURE_CAVEATS_HEADER,
  type CaptureCaveat,
  type CommandDispatch,
  type ConnectionSnapshot,
  type Snapshot,
} from "./bridge";
import { DEFAULT_IDLE_TTL_MS } from "./browser-lifecycle";
import { ensureCaptureDir } from "./capture-dir";
import {
  CaptureViewportError,
  parseCaptureViewportQuery,
} from "./capture-viewport";
import type { ClientUpdateMode } from "./client-updates";
import { composeWorldSwitchUrl } from "./client-url";
import {
  DEFAULT_FILL_LANDING,
  FillLandingError,
  FillPageUnavailableError,
  MAX_FILL_LANDING_VOLUME,
  boxVolume,
  fillLandingTimeoutMs,
  landFill,
  type FillBox,
} from "./fill-landing";
import { computeFramePose } from "./frame-pose";
import { CappedFrameRateError } from "./frame-rate-guard";
import {
  describeDrawInterval,
  idleDrawIntervalFor,
  isDrawCapStillOn,
  resolveIdleDrawAfterMs,
  type DrawThrottleTarget,
} from "./idle-draw";
import { MethodOutcomeError, assertMethodRan } from "./method-outcome";
import { PageUnavailableError } from "./page-availability";
import {
  createAgentPerfTraceId,
  isAgentPerfLogging,
  logAgentPerf,
} from "./perf";
import {
  EMPTY_POSE_INTENT,
  carriedPoseIntent,
  describeJoinChange,
  describePose,
  isMidWorldSwitch,
  isNewJoin,
  isPoseSuperseded,
  mergePoseIntent,
  poseRestoreSkipReason,
  rememberPose,
  resolvePoseRestore,
  type JoinIdentity,
  type PoseIntent,
  type PoseRestoreRecord,
  type RememberedPose,
} from "./pose-memory";
import { replayPose } from "./pose-restore";
import { DEFAULT_ARENA_METHODS } from "./scenario";
import {
  SessionMetaError,
  applySessionMetaPatch,
  normalizeSessionMeta,
  type SessionMeta,
  type SessionOrigin,
} from "./session-meta";
import {
  WATCH_BEAT_TIMEOUT_MS,
  WatchError,
  WatchLedger,
  type SessionWatch,
} from "./session-watch";
import {
  describeLastSeen,
  filterWaitCandidates,
  matchesPredicate,
  resolvePath,
} from "./wait-until";

export type DaemonEvent = {
  id: number;
  name: string;
  payload: unknown;
  at: number;
};

export type DaemonOptions = {
  agent: Agent;
  port: number;
  host?: string;
  /** 0 disables idle expiry; see DEFAULT_IDLE_TTL_MS. */
  idleTtlMs?: number;
  /**
   * Worker-declared claim on this session, in minutes from daemon start.
   * Reported in /status; an expired lease is evidence for the reaper, an
   * active one defers idle retirement and protects against sweeps.
   */
  leaseMinutes?: number;
  /** Worker-declared notes (label, purpose, owner, ...); patchable via /meta. */
  meta?: SessionMeta;
  /** Launch provenance captured by whatever started this daemon; read-only. */
  origin?: SessionOrigin | null;
  /** How long the first page may take to mount; 0 disables. */
  mountTimeoutMs?: number;
  /** Called once when the first page never mounted in time. */
  onMountFailed?: (reason: string) => void;
};

export type DaemonLeaseStatus = {
  leaseMinutes: number;
  startedAt: number;
  expiresAt: number;
  isExpired: boolean;
  remainingMs: number;
};

export type DaemonStatus = {
  pid: number;
  port: number;
  world: string;
  /** In-game display name the agent joined with. */
  name: string;
  browserPid: number | null;
  watchdogPid: number | null;
  startedAt: number;
  lastActivityAt: number;
  idleMs: number;
  idleTtlMs: number;
  inflightCount: number;
  /** Stale = disconnected or mid-rejoin: reads would come from a map the
   * server may no longer agree with. Updated by the connection watcher. */
  isStale: boolean;
  staleForMs: number | null;
  staleReason: string | null;
  connection: ConnectionSnapshot | null;
  droppedCommandCount: number | null;
  stalledPageCalls: string[];
  /** Milliseconds a video take has been open, so a leaked one is visible in
   * the same place every other stuck resource is. */
  recordingForMs: number | null;
  /** True while an idle draw cap is on the page (lifted by any command). */
  isDrawThrottled: boolean;
  /** The cap's ms between drawn frames, or null when drawing every frame. */
  drawIntervalMs: number | null;
  lease: DaemonLeaseStatus | null;
  /** Passive watchers whose heartbeats are keeping the session (POST /watch). */
  watches: SessionWatch[];
  meta: SessionMeta;
  origin: SessionOrigin | null;
  client: DaemonClientStatus;
  pose: DaemonPoseStatus;
};

/** Why a page document loaded: the daemon asked for it, or the page did.
 * `world` is a world switch the daemon made by navigating (`POST /world`). */
export type DocumentCause = "launch" | "reset" | "reload" | "world" | "page";

export type DaemonClientStatus = {
  /** `hold`: dev-server hot updates are held back; `live`: they apply. */
  updates: ClientUpdateMode;
  documentId: number | null;
  documentLoadedAt: number | null;
  title: string | null;
  /** Documents this session has loaded, by cause (launch counts once). */
  documentsByCause: Record<DocumentCause, number>;
  /** Hot updates held back from the loaded document; a reload picks them up. */
  updatesBehind: number;
  lastHeldUpdateAt: number | null;
  lastHeldUpdateTypes: string[];
  devServerRestarts: number;
  isHmrConnected: boolean | null;
};

export type DaemonPoseStatus = {
  isRestoreEnabled: boolean;
  remembered: RememberedPose | null;
  intent: PoseIntent;
  restoreCount: number;
  lastRestore: PoseRestoreRecord | null;
};

/** What `POST /world` answers. */
export type WorldSwitchResult = {
  ok: boolean;
  /** How the switch was made: in place by the page's host, or by navigation. */
  mode: "soft" | "hard";
  world: string;
  from: string;
  /**
   * The world the session is listed under as the call answers (`/meta`'s
   * world): `world` after a switch that landed, and whichever world the
   * page reports after one that did not.
   */
  sessionWorld: string;
  /** From the request to the page standing in the world with chunks in. */
  hopMs: number;
  /** A new page document loaded (always true for a hard switch). */
  documentChanged: boolean;
  joinSerial: number | null;
  joinGeneration: number | null;
  chunksLoaded: number | null;
  /** Why a soft switch was asked for and a hard one made, when it was. */
  note?: string;
  error?: string;
};

export type DaemonMetaResponse = {
  port: number;
  world: string;
  name: string;
  meta: SessionMeta;
  origin: SessionOrigin | null;
};

// Liveness probes must not count as activity, or anything that watches the
// fleet (session list, PM2 health checks, humans curling healthz) would reset
// every idle clock and no session could ever expire. Labeling is bookkeeping
// about the session, not work done through it, so it is passive too: an
// admin page renaming a forgotten session must not immortalize it.
// `/watch` counts only the beats it accepts, never the request itself.
const PASSIVE_ROUTES = new Set(["/healthz", "/status", "/meta", "/watch"]);

const metaPatchSchema = z.object({
  set: z.record(z.string(), z.string()).optional(),
  unset: z.array(z.string()).optional(),
});

// A busy claim (in-flight command) defers idle expiry, but only for so long:
// if the in-flight counter ever leaked, an unbounded claim would immortalize
// the daemon and recreate exactly the orphan problem the TTL exists to kill.
const INFLIGHT_MAX_AGE_MS = 15 * 60_000;

// An idle session draws slowly, in two steps (idle-draw.ts): a few frames a
// second after a short idle, a frame every few seconds after a long one. The
// next command lifts the cap before it runs. `AGENT_IDLE_DRAW_AFTER_MS=0`
// disables both, `AGENT_IDLE_DEEP_AFTER_MS=0` the second (frame-rate
// measurements start with a command, so they are never taken under a cap).
const IDLE_DRAW_CHECK_INTERVAL_MS = 5_000;

const CONNECTION_WATCH_INTERVAL_MS = 2_000;
// The page document and its held hot updates are read on their own timer,
// from launch on: a page that never installs a bridge still reloads.
const PAGE_WATCH_INTERVAL_MS = 2_000;
// A new document seen within this long of a daemon-requested navigation is
// that navigation; anything else the page did on its own.
const EXPECTED_NAVIGATION_WINDOW_MS = 10 * 60_000;
const POSE_CHANGING_ACTIONS = new Set([
  "teleport",
  "face",
  "walk",
  "walk-to",
  "view",
  "follow",
]);
// The pose commands that move the agent: one of these after the pose was
// remembered means a restore must leave the position alone. Turning the head
// is not one; it must not cost the restore its position.
const MOVING_ACTIONS = new Set([
  "teleport",
  "walk",
  "walk-to",
  "view",
  "follow",
]);
// The in-page network layer retries on its own every ~3s; the daemon only
// intervenes after this grace so it never races a reconnect already landing.
const RECOVERY_GRACE_MS = 10_000;
const RECOVERY_BACKOFF_BASE_MS = 5_000;
const RECOVERY_BACKOFF_MAX_MS = 60_000;
// In-page reconnects are attempted this many times before escalating to a
// page reset (which also refreshes an outdated client build).
const IN_PAGE_RECONNECT_ATTEMPTS = 2;
const STALLED_PAGE_RESET_AFTER_MS = 180_000;

const WAIT_DEFAULT_TIMEOUT_MS = 30_000;
const WAIT_MAX_TIMEOUT_MS = 300_000;
const WAIT_DEFAULT_POLL_MS = 250;
/** How often `POST /world` looks for the page standing in the new world. */
const WORLD_ARRIVAL_POLL_MS = 250;
const WORLD_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
const WAIT_MIN_POLL_MS = 50;
const WAIT_DEFAULT_RADIUS = 32;
const WAIT_LAST_SEEN_LIMIT = 5;

const FRAME_SEARCH_RADIUS = 128;
const FRAME_SETTLE_TIMEOUT_MS = 10_000;
// Freeze-during-shot auto-expires server-side so a dying daemon can never
// leave a permanently frozen entity behind.
const FRAME_FREEZE_SECONDS = 30;
const FRAME_OUTPUT_SUBDIR = "agent-frames";
/** Heap snapshots land beside the captures, in their own folder: each is a
 * few hundred megabytes and nobody wants one mixed into a contact sheet. */
const HEAP_SNAPSHOT_SUBDIR = "heap";

// A take is filmed at the size it will be published at, so the default is a
// social-media 1080p rather than the burst's thumbnail viewport. Motion is the
// subject here, and the page keeps painting at its own rate throughout.
const VIDEO_DEFAULT_WIDTH = 1920;
const VIDEO_DEFAULT_HEIGHT = 1080;
// Every take carries its own shutter close, so a caller that dies mid-shot
// cannot leave the page encoding into a growing buffer forever.
const VIDEO_DEFAULT_MAX_DURATION_MS = 60_000;
const VIDEO_MAX_DURATION_MS = 600_000;

const BURST_MAX_FRAMES = 120;
const BURST_MIN_INTERVAL_MS = 50;
const BURST_DEFAULT_INTERVAL_MS = 150;
const BURST_DEFAULT_COUNT = 10;
// Bursts default to a small viewport: many frames in quick succession under
// software WebGL at full size would starve the interval budget.
const BURST_DEFAULT_WIDTH = 800;
const BURST_DEFAULT_HEIGHT = 450;

const MAX_BATCH_ACTIONS = 200;

type FreshnessState = {
  isStale: boolean;
  reason: string | null;
  staleSinceAt: number | null;
  lastConnection: ConnectionSnapshot | null;
  lastCheckedAt: number | null;
};

function isLiveConnection(snapshot: ConnectionSnapshot): boolean {
  return snapshot.isConnected && snapshot.isJoined && !snapshot.isJoinPending;
}

function describeStaleConnection(snapshot: ConnectionSnapshot): string {
  if (!snapshot.isConnected) return "disconnected";
  if (snapshot.isJoinPending) return "rejoining";
  return "not joined";
}

function sanitizeFileLabel(label: string): string {
  return label.replace(/[^a-z0-9_-]/gi, "_");
}

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** A page call that failed because the page could not answer now (stalled,
 * reloading, its bridge not yet back), not because the call was wrong. */
function isPageUnavailable(error: unknown): boolean {
  if (error instanceof PageStallError) return true;
  return /Agent bridge is not installed|Execution context was destroyed|Target closed|Session closed|detached Frame/i.test(
    describeError(error),
  );
}

const vec3Schema = z.object({
  x: z.number(),
  y: z.number(),
  z: z.number(),
});

const faceInputSchema = z.union([
  z.object({ target: vec3Schema }),
  z.object({ yaw: z.number(), pitch: z.number() }),
  z.object({ direction: vec3Schema }),
]);

const walkDirectionSchema = z.enum(["forward", "back", "left", "right"]);

const voxelTupleSchema = z.tuple([z.number(), z.number(), z.number()]);

// The host's fill payload, one box: min, max and block are read back; the
// rest (rotation, stage) goes to the host method untouched.
const fillBoxSchema = z
  .object({ min: voxelTupleSchema, max: voxelTupleSchema, block: z.string() })
  .passthrough();

const actSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("chat"), text: z.string() }),
  z.object({
    type: z.literal("teleport"),
    pos: vec3Schema,
    isEnsuringChunks: z.boolean().optional(),
    isSettling: z.boolean().optional(),
  }),
  z.object({ type: z.literal("face"), input: faceInputSchema }),
  z.object({
    type: z.literal("walk"),
    direction: walkDirectionSchema,
    durationMs: z.number().optional(),
    isSprinting: z.boolean().optional(),
    isJumping: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("walk-to"),
    target: vec3Schema,
    tolerance: z.number().optional(),
    timeoutMs: z.number().optional(),
    isSprinting: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("view"),
    from: vec3Schema.optional(),
    face: faceInputSchema.optional(),
    isEnsuringChunks: z.boolean().optional(),
    isSettling: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("follow"),
    target: z.union([
      z.object({ id: z.string() }),
      z.object({ kind: z.string() }),
    ]),
    distance: z.number().optional(),
    heightOffset: z.number().optional(),
    relativeBearing: z.number().optional(),
  }),
  z.object({ type: z.literal("unfollow") }),
  z.object({ type: z.literal("set-flying"), isFlying: z.boolean() }),
  z.object({ type: z.literal("set-render-radius"), radius: z.number() }),
  z.object({
    type: z.literal("set-fog-distance"),
    blocks: z.number().nullable(),
  }),
  z.object({
    type: z.literal("call"),
    method: z.string(),
    payload: z.unknown(),
  }),
  z.object({
    type: z.literal("fill"),
    /** The host's fill method; the scenario SDK's default when absent. */
    method: z.string().optional(),
    /** Optional ordered bulk equivalent taking { fills: [...] }. */
    batchMethod: z.string().min(1).optional(),
    fills: z.array(fillBoxSchema).min(1),
    /** false: send and report the dispatches, read nothing back. */
    isVerifying: z.boolean().optional(),
    timeoutMs: z.number().positive().optional(),
    maxSends: z.number().int().min(1).max(10).optional(),
    confirmedStallMs: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal("read-voxels"),
    /** Boxes to read as they are: what an edit is about to replace. */
    boxes: z
      .array(z.object({ min: voxelTupleSchema, max: voxelTupleSchema }))
      .min(1),
  }),
  z.object({
    type: z.literal("lose-calls"),
    method: z.string(),
    count: z.number().int().min(0).max(100),
  }),
  z.object({
    type: z.literal("break-voxel"),
    pos: vec3Schema,
  }),
  z.object({
    type: z.literal("place-voxel"),
    pos: vec3Schema,
    block: z.union([z.string(), z.number()]),
  }),
  z.object({
    type: z.literal("select-hotbar"),
    slot: z.number().int().min(0).max(8),
  }),
  z.object({
    type: z.literal("interact"),
    button: z.enum(["left", "right"]).optional(),
    holdMs: z.number().min(0).max(15_000).optional(),
    isShift: z.boolean().optional(),
  }),
  z.object({ type: z.literal("wait"), ms: z.number() }),
  z.object({
    type: z.literal("wait-for-chunks"),
    pos: vec3Schema,
    radius: z.number().optional(),
    timeoutMs: z.number().optional(),
  }),
]);

export class AgentDaemon {
  private events: DaemonEvent[] = [];
  private eventCounter = 0;
  private server: FastifyInstance;
  private agent: Agent;
  private readonly port: number;
  private readonly idleTtlMs: number;
  private readonly leaseMinutes: number;
  private meta: SessionMeta;
  private readonly origin: SessionOrigin | null;
  private readonly startedAt = Date.now();
  private lastActivityAt = Date.now();
  private inflightCount = 0;
  private settledRequests = new WeakSet<FastifyRequest>();

  // Session freshness starts stale ("booting") and flips fresh on the first
  // completed join the connection watcher observes.
  private freshness: FreshnessState = {
    isStale: true,
    reason: "booting",
    staleSinceAt: Date.now(),
    lastConnection: null,
    lastCheckedAt: null,
  };
  private connectionWatchTimer: NodeJS.Timeout | null = null;
  private recoveryAttemptCount = 0;
  private lastRecoveryAt = 0;
  private isRecoveryInFlight = false;
  private idleDrawTimer: NodeJS.Timeout | null = null;
  private isDrawThrottled = false;
  private drawIntervalMs: number | null = null;
  // The page join the cap was put on: a reload, page reset or world switch
  // in place starts a frame loop drawing every frame, whatever the daemon
  // last asked of the old one.
  private drawThrottleTarget: DrawThrottleTarget | null = null;
  private drawThrottleChange: Promise<void> | null = null;

  private pageWatchTimer: NodeJS.Timeout | null = null;
  private expectedNavigation: { cause: DocumentCause; at: number } | null =
    null;
  private clientStatus: DaemonClientStatus = {
    updates: "hold",
    documentId: null,
    documentLoadedAt: null,
    title: null,
    documentsByCause: { launch: 0, reset: 0, reload: 0, world: 0, page: 0 },
    updatesBehind: 0,
    lastHeldUpdateAt: null,
    lastHeldUpdateTypes: [],
    devServerRestarts: 0,
    isHmrConnected: null,
  };
  private readonly isPoseRestoreEnabled = resolvePoseRestore();
  private pose: RememberedPose | null = null;
  private poseIntent: PoseIntent = EMPTY_POSE_INTENT;
  private poseRestoreCount = 0;
  private lastPoseRestore: PoseRestoreRecord | null = null;
  private poseSync: Promise<void> | null = null;
  private lastMoveCommandAt = 0;
  private moveCommandsInFlight = 0;
  private isNextRestoreSkipped = false;
  private pageStalledSinceAt: number | null = null;
  private isStallNoted = false;
  private readonly mountTimeoutMs: number;
  private readonly onMountFailed: ((reason: string) => void) | null;
  private hasMounted = false;
  private isMountFailureReported = false;
  private readonly watches = new WatchLedger();
  /** Watchers already told their hold ran out, so the log says it once. */
  private readonly refusedWatchers = new Set<string>();

  constructor(options: DaemonOptions) {
    this.agent = options.agent;
    this.port = options.port;
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.leaseMinutes = options.leaseMinutes ?? 0;
    this.meta = normalizeSessionMeta(options.meta ?? {});
    this.origin = options.origin ?? null;
    this.mountTimeoutMs = options.mountTimeoutMs ?? 0;
    this.onMountFailed = options.onMountFailed ?? null;
    this.server = Fastify({ logger: false });
    this.registerActivityTracking();
    this.registerEventTaps();
    this.registerErrorMapping();
    this.registerRoutes();
    this.clientStatus.updates = this.agent.clientUpdateMode;
    this.startPageWatch();
    // The watcher only makes sense once the bridge exists; a rejected ready
    // promise means the process is exiting anyway.
    void this.agent
      .ready()
      .then(() => {
        this.startConnectionWatch();
        this.startIdleDrawWatch();
      })
      .catch(() => undefined);
  }

  async start(port: number, host = "127.0.0.1"): Promise<void> {
    await this.server.listen({ port, host });
  }

  async stop(): Promise<void> {
    if (this.connectionWatchTimer) {
      clearInterval(this.connectionWatchTimer);
      this.connectionWatchTimer = null;
    }
    if (this.idleDrawTimer) {
      clearInterval(this.idleDrawTimer);
      this.idleDrawTimer = null;
    }
    if (this.pageWatchTimer) {
      clearInterval(this.pageWatchTimer);
      this.pageWatchTimer = null;
    }
    await this.server.close();
  }

  private startIdleDrawWatch(): void {
    if (this.idleDrawTimer || resolveIdleDrawAfterMs() === 0) return;
    this.idleDrawTimer = setInterval(() => {
      void this.idleDrawTick();
    }, IDLE_DRAW_CHECK_INTERVAL_MS);
    this.idleDrawTimer.unref();
  }

  /** The page join a cap put on now would land on. */
  private currentDrawTarget(): DrawThrottleTarget {
    return {
      documentId: this.clientStatus.documentId,
      joinSerial: this.freshness.lastConnection?.joinSerial ?? null,
    };
  }

  private async idleDrawTick(): Promise<void> {
    if (
      this.isDrawThrottled &&
      !isDrawCapStillOn(this.drawThrottleTarget, this.currentDrawTarget())
    ) {
      // The page's loop is drawing every frame again; cap it afresh.
      console.log(
        `[agent-daemon] ${new Date().toISOString()} new page join (document or bridge changed): the idle draw cap is re-applied`,
      );
      this.isDrawThrottled = false;
      this.drawIntervalMs = null;
    }
    const wanted = idleDrawIntervalFor(this.idleMs());
    if (
      wanted === null ||
      (this.drawIntervalMs !== null && wanted <= this.drawIntervalMs) ||
      this.drawThrottleChange ||
      this.freshness.isStale ||
      this.inflightCount > 0 ||
      // A take records whatever the loop draws; capping it mid-clip would
      // turn a 30s shot into a 2fps flipbook.
      this.agent.recordingForMs() !== null
    ) {
      return;
    }
    await this.changeDrawThrottle(wanted);
  }

  /**
   * Serialized so a lift racing a cap cannot leave the page throttled while
   * a command runs. Failures are logged and leave the flag honest: a page
   * that never took the cap is not marked as throttled.
   */
  private changeDrawThrottle(intervalMs: number | null): Promise<void> {
    if (this.drawThrottleChange) return this.drawThrottleChange;
    const change = (async () => {
      try {
        const status = await this.agent.setDrawThrottle(intervalMs);
        if (!status.isSupported) {
          // No point re-trying every tick against a client that lacks it.
          if (this.idleDrawTimer) {
            clearInterval(this.idleDrawTimer);
            this.idleDrawTimer = null;
          }
          return;
        }
        this.isDrawThrottled = status.intervalMs !== null;
        this.drawIntervalMs = status.intervalMs;
        this.drawThrottleTarget = this.currentDrawTarget();
        console.log(
          this.isDrawThrottled
            ? `[agent-daemon] idle for ${Math.round(this.idleMs() / 1000)}s: drawing every ${status.intervalMs}ms (${describeDrawInterval(status.intervalMs)}) until the next command`
            : "[agent-daemon] command received: drawing every frame again",
        );
        this.appendEvent("draw-throttle", { intervalMs: status.intervalMs });
      } catch (error) {
        console.warn(
          `[agent-daemon] draw throttle change failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      } finally {
        this.drawThrottleChange = null;
      }
    })();
    this.drawThrottleChange = change;
    return change;
  }

  /** Lift the idle draw cap before a command touches the page. */
  private async wakeForCommand(): Promise<void> {
    if (this.drawThrottleChange) await this.drawThrottleChange;
    if (!this.isDrawThrottled) return;
    await this.changeDrawThrottle(null);
  }

  /**
   * A frame-rate window must run uncapped from its first warmup frame to its
   * last. The activity hook lifts a cap the daemon recorded, but a lift that
   * failed leaves the page capped, and a cap call that timed out on this side
   * can still land on the page later, unrecorded. So the page itself is
   * asked, whatever cap it reports is lifted, and a page that keeps one is
   * refused. Nothing re-caps it mid-window: `idleDrawTick` stands down while
   * any command is in flight.
   */
  private async liftDrawCapForMeasurement(): Promise<void> {
    if (this.drawThrottleChange) await this.drawThrottleChange;
    const status = await this.agent.drawThrottleStatus();
    if (!status.isSupported || status.intervalMs === null) return;
    const wasRecorded = this.isDrawThrottled;
    const lifted = await this.agent.setDrawThrottle(null);
    if (lifted.intervalMs !== null) {
      throw new Error(
        `the page kept a ${lifted.intervalMs}ms draw cap after being asked to lift it`,
      );
    }
    this.isDrawThrottled = false;
    this.drawIntervalMs = null;
    this.drawThrottleTarget = this.currentDrawTarget();
    console.log(
      `[agent-daemon] frame-rate: lifted a ${status.intervalMs}ms draw cap the page ${
        wasRecorded
          ? "kept after an earlier lift"
          : "held without the daemon's record"
      } before measuring`,
    );
    this.appendEvent("draw-throttle", { intervalMs: null });
  }

  noteActivity(): void {
    this.lastActivityAt = Date.now();
  }

  idleMs(): number {
    return Date.now() - this.lastActivityAt;
  }

  isBusy(): boolean {
    return this.inflightCount > 0 && this.idleMs() < INFLIGHT_MAX_AGE_MS;
  }

  isLeaseActive(): boolean {
    const lease = this.leaseStatus();
    return lease !== null && !lease.isExpired;
  }

  leaseStatus(): DaemonLeaseStatus | null {
    if (this.leaseMinutes <= 0) return null;
    const expiresAt = this.startedAt + this.leaseMinutes * 60_000;
    return {
      leaseMinutes: this.leaseMinutes,
      startedAt: this.startedAt,
      expiresAt,
      isExpired: Date.now() >= expiresAt,
      remainingMs: Math.max(0, expiresAt - Date.now()),
    };
  }

  sessionMeta(): SessionMeta {
    return { ...this.meta };
  }

  patchSessionMeta(patch: {
    set?: Record<string, string>;
    unset?: string[];
  }): SessionMeta {
    this.meta = applySessionMetaPatch(this.meta, patch);
    return this.sessionMeta();
  }

  metaResponse(): DaemonMetaResponse {
    return {
      port: this.port,
      world: this.agent.worldName,
      name: this.agent.name,
      meta: this.sessionMeta(),
      origin: this.origin,
    };
  }

  status(): DaemonStatus {
    return {
      pid: process.pid,
      port: this.port,
      world: this.agent.worldName,
      name: this.agent.name,
      browserPid: this.agent.browserPid() ?? null,
      watchdogPid: this.agent.watchdogPid() ?? null,
      startedAt: this.startedAt,
      lastActivityAt: this.lastActivityAt,
      idleMs: this.idleMs(),
      idleTtlMs: this.idleTtlMs,
      inflightCount: this.inflightCount,
      isStale: this.freshness.isStale,
      staleForMs:
        this.freshness.isStale && this.freshness.staleSinceAt !== null
          ? Date.now() - this.freshness.staleSinceAt
          : null,
      staleReason: this.freshness.isStale ? this.freshness.reason : null,
      connection: this.freshness.lastConnection,
      droppedCommandCount:
        this.freshness.lastConnection?.droppedCommandCount ?? null,
      stalledPageCalls: this.agent.stalledPageCallLabels(),
      recordingForMs: this.agent.recordingForMs(),
      isDrawThrottled: this.isDrawThrottled,
      drawIntervalMs: this.drawIntervalMs,
      lease: this.leaseStatus(),
      watches: this.watches.live(),
      meta: this.sessionMeta(),
      origin: this.origin,
      client: {
        ...this.clientStatus,
        documentsByCause: { ...this.clientStatus.documentsByCause },
      },
      pose: this.poseStatus(),
    };
  }

  private poseStatus(): DaemonPoseStatus {
    return {
      isRestoreEnabled: this.isPoseRestoreEnabled,
      remembered: this.pose,
      intent: this.poseIntent,
      restoreCount: this.poseRestoreCount,
      lastRestore: this.lastPoseRestore,
    };
  }

  private startPageWatch(): void {
    if (this.pageWatchTimer) return;
    void this.pageWatchTick();
    this.pageWatchTimer = setInterval(() => {
      void this.pageWatchTick();
    }, PAGE_WATCH_INTERVAL_MS);
    this.pageWatchTimer.unref();
  }

  /**
   * Every page reset or reload the daemon itself asks for goes through here.
   * Recovery holds off while it runs, and the new page gets the full grace
   * to join before recovery may touch it.
   */
  private async resetPage(cause: "reset" | "reload"): Promise<void> {
    this.expectedNavigation = { cause, at: Date.now() };
    const wasRecoveryInFlight = this.isRecoveryInFlight;
    this.isRecoveryInFlight = true;
    try {
      await this.agent.reset();
    } finally {
      if (!wasRecoveryInFlight) this.isRecoveryInFlight = false;
      this.pageStalledSinceAt = null;
      if (this.freshness.isStale) this.freshness.staleSinceAt = Date.now();
    }
  }

  /** A first page that never mounts ends the session instead of holding it. */
  private checkMountDeadline(isMounted: boolean): void {
    if (this.hasMounted || this.isMountFailureReported) return;
    if (isMounted) {
      this.hasMounted = true;
      return;
    }
    const waitedMs = Date.now() - this.startedAt;
    if (this.mountTimeoutMs <= 0 || waitedMs < this.mountTimeoutMs) return;
    this.isMountFailureReported = true;
    const reason = `page never mounted: no client after ${Math.round(waitedMs / 1000)}s (limit ${Math.round(this.mountTimeoutMs / 1000)}s)`;
    console.error(
      `[agent-daemon] ${new Date().toISOString()} ${reason}; ending the session so it stops holding a browser`,
    );
    this.appendEvent("mount-failed", { waitedMs });
    this.onMountFailed?.(reason);
  }

  /** Logs every watch that stopped holding the session, and why. */
  private sweepWatches(): void {
    for (const { watch, reason } of this.watches.sweep()) {
      this.refusedWatchers.delete(watch.watcher);
      console.log(
        `[agent-daemon] ${new Date().toISOString()} watch '${watch.watcher}' ended: ${reason}; after ${watch.beats} beat(s) since ${new Date(watch.startedAt).toISOString()}, the idle clock runs from the last activity again (idle ${Math.round(this.idleMs() / 1000)}s)`,
      );
      this.appendEvent("watch-ended", { watcher: watch.watcher, reason });
    }
  }

  private async pageWatchTick(): Promise<void> {
    this.sweepWatches();
    let page: Awaited<ReturnType<Agent["pageDocument"]>>;
    try {
      page = await this.agent.pageDocument();
    } catch {
      // Mid-navigation or wedged: the connection watcher owns that story,
      // but a page that never answers still counts against its mount time.
      this.checkMountDeadline(false);
      return;
    }
    this.checkMountDeadline(page.isMounted);
    const status = this.clientStatus;
    status.title = page.title;
    if (page.documentId !== status.documentId) {
      const isFirst = status.documentId === null;
      const expected = this.expectedNavigation;
      const cause: DocumentCause = isFirst
        ? "launch"
        : expected && Date.now() - expected.at < EXPECTED_NAVIGATION_WINDOW_MS
          ? expected.cause
          : "page";
      if (!isFirst) this.expectedNavigation = null;
      const heldBefore = status.updatesBehind;
      status.documentId = page.documentId;
      status.documentLoadedAt = Date.now();
      status.documentsByCause[cause] += 1;
      status.updatesBehind = 0;
      status.lastHeldUpdateAt = null;
      status.lastHeldUpdateTypes = [];
      status.devServerRestarts = 0;
      if (!isFirst) {
        const loads = Object.values(status.documentsByCause).reduce(
          (sum, count) => sum + count,
          0,
        );
        const message =
          cause === "page"
            ? "the page reloaded itself (not requested by the daemon)"
            : `page ${cause} loaded a new document`;
        console.log(
          `[agent-daemon] ${new Date().toISOString()} ${message}; now running current client code` +
            `${heldBefore > 0 ? ` (${heldBefore} held update(s) picked up)` : ""}; ${loads} document(s) since launch, ${status.documentsByCause.page} self-initiated`,
        );
        this.appendEvent("page-document", {
          cause,
          documents: loads,
          pickedUpUpdates: heldBefore,
        });
      }
    }
    const held = page.clientUpdates;
    status.isHmrConnected = held ? held.isConnected : null;
    if (held && held.updates > status.updatesBehind) {
      console.log(
        `[agent-daemon] ${new Date().toISOString()} held client update #${held.updates} (${held.lastUpdateTypes.join(", ") || "update"}): ` +
          "this page keeps the client code it loaded; `reload` picks it up",
      );
      this.appendEvent("client-update-held", {
        updatesBehind: held.updates,
        types: held.lastUpdateTypes,
      });
    }
    if (held && held.serverRestarts > status.devServerRestarts) {
      console.log(
        `[agent-daemon] ${new Date().toISOString()} dev server restarted under this page; the page keeps its code (held, not reloaded)`,
      );
    }
    if (held) {
      status.updatesBehind = held.updates;
      status.lastHeldUpdateAt = held.lastUpdateAt;
      status.lastHeldUpdateTypes = held.lastUpdateTypes;
      status.devServerRestarts = held.serverRestarts;
    }
  }

  private currentJoin(snapshot: ConnectionSnapshot | null): JoinIdentity {
    return {
      documentId: this.clientStatus.documentId,
      joinSerial: snapshot?.joinSerial ?? null,
      joinGeneration: snapshot?.joinGeneration ?? null,
      world: snapshot?.world ?? null,
    };
  }

  /**
   * Remember the live pose; on the first fresh tick of a new join, put the
   * remembered one back first. Serialized: the timer, /healthz and /reload
   * all reach it.
   */
  private syncPose(snapshot: ConnectionSnapshot): Promise<void> {
    if (this.poseSync) return this.poseSync;
    this.poseSync = (async () => {
      let sample;
      try {
        sample = await this.agent.poseSample();
      } catch {
        return;
      }
      const join: JoinIdentity = {
        documentId: sample.documentId,
        joinSerial: sample.joinSerial ?? snapshot.joinSerial ?? null,
        joinGeneration:
          sample.joinGeneration ?? snapshot.joinGeneration ?? null,
        world: sample.world ?? snapshot.world ?? null,
      };
      this.agent.observeWorld(join.world);
      // The old world's bridge answering after the address moved on: its
      // pose is the old world's, so it is not taken for the new one.
      if (this.pose && isMidWorldSwitch(this.pose, join)) return;
      if (this.pose && isNewJoin(this.pose, join)) {
        const detectedAt = Date.now();
        const previous = this.pose;
        const skipReason = poseRestoreSkipReason(previous, join);
        if (skipReason !== null) {
          console.log(
            `[agent-daemon] ${new Date().toISOString()} rejoined (${describeJoinChange(previous.join, join)}): ${skipReason}`,
          );
          this.isNextRestoreSkipped = false;
          // Nor its fly and view radius: a later rejoin in the new world
          // would replay them there.
          this.poseIntent = carriedPoseIntent(
            this.poseIntent,
            previous.join,
            join,
          );
          this.appendEvent("pose-restore-skipped", {
            reason: skipReason,
            from: previous.join,
            to: join,
          });
        } else if (!this.isPoseRestoreEnabled || this.isNextRestoreSkipped) {
          console.log(
            `[agent-daemon] ${new Date().toISOString()} rejoined; not restoring the pose (${
              this.isNextRestoreSkipped
                ? "reload asked not to"
                : "AGENT_RESTORE_POSE=0"
            })`,
          );
          this.isNextRestoreSkipped = false;
        } else {
          await this.restorePose(previous, join, detectedAt);
        }
        try {
          sample = await this.agent.poseSample();
        } catch {
          return;
        }
      }
      this.pose = rememberPose(
        sample,
        { ...join, documentId: sample.documentId },
        this.poseIntent,
        Date.now(),
      );
    })().finally(() => {
      this.poseSync = null;
    });
    return this.poseSync;
  }

  private async restorePose(
    pose: RememberedPose,
    to: JoinIdentity,
    detectedAt: number,
  ): Promise<void> {
    const record: PoseRestoreRecord = {
      at: detectedAt,
      pose,
      from: pose.join,
      to,
      error: null,
    };
    const report = await replayPose(
      pose,
      {
        // A page busy finishing its join may not answer yet: not finished.
        isJoinFinished: () =>
          this.agent
            .snapshot()
            .then((snapshot) => snapshot.isReady === true)
            .catch(() => false),
        setFlying: (isFlying) => this.agent.setFlying(isFlying),
        teleport: (position) => this.agent.teleport(position),
        face: (facing) => this.agent.face({ ...facing }),
        setRenderRadius: (radius) => this.agent.setRenderRadius(radius),
        isMoveOverridden: () =>
          isPoseSuperseded(
            pose,
            this.lastMoveCommandAt,
            this.moveCommandsInFlight,
          ),
        isRadiusOverridden: () =>
          this.poseIntent.renderRadius !== pose.renderRadius,
        isSameJoin: async () => {
          const connection = this.freshness.lastConnection;
          if (this.freshness.isStale || connection === null) return false;
          if (
            (connection.joinGeneration ?? null) !== to.joinGeneration ||
            (connection.joinSerial ?? null) !== to.joinSerial
          ) {
            return false;
          }
          const sample = await this.agent.poseSample().catch(() => null);
          return sample === null || sample.documentId === to.documentId;
        },
      },
      {
        retryMs: resolveReadyTimeoutMs().timeoutMs,
        log: (line) =>
          console.log(
            `[agent-daemon] ${new Date().toISOString()} pose restore: ${line}`,
          ),
      },
    );
    record.error = report.error;
    this.lastPoseRestore = record;
    if (record.error === null) this.poseRestoreCount += 1;
    const age = Math.round((detectedAt - pose.sampledAt) / 1000);
    const waits = [
      report.joinWaitMs > 0
        ? `waited ${Math.round(report.joinWaitMs / 100) / 10}s for the join to finish`
        : null,
      report.renderRadiusAttempts > 1
        ? `render radius took ${report.renderRadiusAttempts} tries`
        : null,
    ].filter((wait) => wait !== null);
    console.log(
      `[agent-daemon] ${new Date().toISOString()} ${
        record.error === null ? "restored pose" : "pose restore incomplete"
      } after rejoin (${describeJoinChange(pose.join, to)}): ${describePose(pose)}, remembered ${age}s before${
        waits.length > 0 ? ` (${waits.join("; ")})` : ""
      }${record.error ? ` — ${record.error}` : ""}`,
    );
    this.appendEvent("pose-restored", {
      isRestored: record.error === null,
      error: record.error,
      position: pose.position,
      facing: pose.facing,
      isFlying: pose.isFlying,
      renderRadius: pose.renderRadius,
    });
  }

  /**
   * Move this tab to another world and wait until it stands there. Recovery
   * holds off throughout: the page goes away on purpose, and a reset in the
   * middle would reload the world being left.
   */
  private async switchWorld(
    world: string,
    requested: "soft" | "hard",
  ): Promise<WorldSwitchResult> {
    const startedAt = Date.now();
    await this.pageWatchTick();
    const from = {
      world: this.agent.worldName,
      url: this.agent.pageUrl(),
      documentId: this.clientStatus.documentId,
      joinSerial: this.freshness.lastConnection?.joinSerial ?? null,
    };
    let mode: "soft" | "hard" = "hard";
    let note: string | undefined;
    const result = (
      fields: Partial<WorldSwitchResult> & { ok: boolean },
    ): WorldSwitchResult => ({
      mode,
      world,
      from: from.world,
      sessionWorld: this.agent.worldName,
      hopMs: Date.now() - startedAt,
      documentChanged: this.clientStatus.documentId !== from.documentId,
      joinSerial: null,
      joinGeneration: null,
      chunksLoaded: null,
      ...(note !== undefined ? { note } : {}),
      ...fields,
    });
    console.log(
      `[agent-daemon] ${new Date().toISOString()} world switch ${from.world} -> ${world} requested (${requested})`,
    );
    const wasRecoveryInFlight = this.isRecoveryInFlight;
    this.isRecoveryInFlight = true;
    try {
      if (requested === "soft") {
        try {
          if (await this.agent.switchWorldInPage(world)) {
            mode = "soft";
          } else {
            note =
              "the page did not switch in place (it has no in-page world switch, or it declined or failed: see the page log); opened the world's page instead";
          }
        } catch (error) {
          note = `the in-page world switch failed (${
            error instanceof Error ? error.message : String(error)
          }); opened the world's page instead`;
        }
      }
      if (mode === "hard") {
        this.expectedNavigation = { cause: "world", at: Date.now() };
        try {
          await this.agent.navigateTo(composeWorldSwitchUrl(from.url, world));
        } catch (error) {
          // The world's page cannot load (the client answered an error, or
          // nothing loaded within the retry budget): stand back in the world
          // being left rather than on an error page. A load still going on
          // timeouts alone does not throw here (navigateTo waits for it).
          if (
            !(error instanceof PageUnavailableError) ||
            !from.url.startsWith("http")
          ) {
            throw error;
          }
          this.expectedNavigation = { cause: "world", at: Date.now() };
          const isBack = await this.agent.navigateTo(from.url).then(
            () => true,
            () => false,
          );
          return result({
            ok: false,
            error: `${error.message}; ${
              isBack
                ? `went back to ${from.world}`
                : `could not go back to ${from.world} either`
            }`,
          });
        }
      }
      const deadline = Date.now() + resolveReadyTimeoutMs().timeoutMs;
      let last: Snapshot | null = null;
      while (Date.now() < deadline) {
        await this.pageWatchTick();
        await this.watchConnectionTick();
        last = await this.agent.snapshot().catch(() => null);
        const isNewJoin =
          this.clientStatus.documentId !== from.documentId ||
          (last?.joinSerial ?? null) !== from.joinSerial;
        if (
          last !== null &&
          isNewJoin &&
          last.world === world &&
          last.isReady === true &&
          last.chunks.loaded > 0
        ) {
          this.agent.observeWorld(last.world);
          const arrived = result({
            ok: true,
            joinSerial: last.joinSerial ?? null,
            joinGeneration:
              this.freshness.lastConnection?.joinGeneration ?? null,
            chunksLoaded: last.chunks.loaded,
          });
          // The new join is taken in (the old world's fly and view radius
          // dropped) before the switch answers, so a command sent right
          // after it is remembered as the new world's.
          if (this.poseSync) await this.poseSync;
          const connection = this.freshness.lastConnection;
          if (!this.freshness.isStale && connection) {
            await this.syncPose(connection);
          }
          console.log(
            `[agent-daemon] ${new Date().toISOString()} world switch ${from.world} -> ${world} (${mode}${
              arrived.documentChanged ? ", new page document" : ", same page"
            }): standing there after ${(arrived.hopMs / 1000).toFixed(2)}s with ${last.chunks.loaded} chunk(s)${
              note ? `; ${note}` : ""
            }`,
          );
          this.appendEvent("world-switch", arrived);
          return arrived;
        }
        await new Promise((resolve) =>
          setTimeout(resolve, WORLD_ARRIVAL_POLL_MS),
        );
      }
      return result({
        ok: false,
        chunksLoaded: last?.chunks.loaded ?? null,
        error: `the page did not stand in ${world} within ${Math.round(
          (Date.now() - startedAt) / 1000,
        )}s (last: ${
          last
            ? `world=${last.world} ready=${last.isReady} chunks=${last.chunks.loaded} bridge=${last.joinSerial ?? "?"}`
            : "no bridge answered"
        })`,
      });
    } catch (error) {
      return result({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (!wasRecoveryInFlight) this.isRecoveryInFlight = false;
      this.pageStalledSinceAt = null;
      if (this.freshness.isStale) this.freshness.staleSinceAt = Date.now();
    }
  }

  /** A command that moves the agent: remember where it ended up at once. */
  private async notePoseCommand(): Promise<void> {
    const snapshot = this.freshness.lastConnection;
    if (!snapshot || !this.pose) return;
    try {
      const sample = await this.agent.poseSample();
      // A page mid-rejoin still knows where its own body is, and that is the
      // pose the rejoin must put back; only a new document has lost it.
      if (
        this.freshness.isStale &&
        sample.documentId !== this.pose.join.documentId
      ) {
        return;
      }
      this.pose = rememberPose(
        sample,
        this.pose.join.documentId === sample.documentId
          ? this.pose.join
          : this.currentJoin(snapshot),
        this.poseIntent,
        Date.now(),
      );
    } catch {
      // the next watch tick samples it
    }
  }

  private startConnectionWatch(): void {
    if (this.connectionWatchTimer) return;
    // First tick immediately: /status must report the just-joined session
    // fresh as soon as ready resolves, not one interval later.
    void this.watchConnectionTick();
    this.connectionWatchTimer = setInterval(() => {
      void this.watchConnectionTick();
    }, CONNECTION_WATCH_INTERVAL_MS);
    this.connectionWatchTimer.unref();
  }

  private async watchConnectionTick(): Promise<void> {
    let snapshot: ConnectionSnapshot | null = null;
    let failureMessage: string | null = null;
    try {
      snapshot = await this.agent.connection();
      this.pageStalledSinceAt = null;
    } catch (error) {
      failureMessage = error instanceof Error ? error.message : String(error);
      if (error instanceof PageStallError) {
        this.pageStalledSinceAt ??= Date.now();
      } else {
        this.pageStalledSinceAt = null;
      }
    }
    this.updateFreshness(snapshot, failureMessage);
    if (snapshot) this.agent.observeWorld(snapshot.world);
    if (this.freshness.isStale) {
      await this.maybeRecoverConnection(snapshot);
    } else if (snapshot) {
      await this.syncPose(snapshot);
    }
  }

  private updateFreshness(
    snapshot: ConnectionSnapshot | null,
    failureMessage: string | null,
  ): void {
    const wasStale = this.freshness.isStale;
    const isFresh = snapshot !== null && isLiveConnection(snapshot);
    const reason = isFresh
      ? null
      : snapshot === null
        ? `bridge unreachable: ${failureMessage ?? "unknown"}`
        : describeStaleConnection(snapshot);

    if (isFresh && wasStale) {
      const staleForMs =
        this.freshness.staleSinceAt !== null
          ? Date.now() - this.freshness.staleSinceAt
          : 0;
      console.log(
        `[agent-daemon] world fresh again after ${Math.round(
          staleForMs / 1000,
        )}s ` +
          `(join generation ${snapshot?.joinGeneration}, ${this.recoveryAttemptCount} recovery attempt(s))`,
      );
      this.appendEvent("connection-fresh", {
        staleForMs,
        joinGeneration: snapshot?.joinGeneration,
        recoveryAttemptCount: this.recoveryAttemptCount,
      });
      this.recoveryAttemptCount = 0;
      this.lastRecoveryAt = 0;
    } else if (!isFresh && !wasStale) {
      console.warn(`[agent-daemon] world went stale: ${reason}`);
      this.appendEvent("connection-stale", { reason });
    }

    this.freshness = {
      isStale: !isFresh,
      reason,
      staleSinceAt: isFresh ? null : this.freshness.staleSinceAt ?? Date.now(),
      lastConnection: snapshot ?? this.freshness.lastConnection,
      lastCheckedAt: Date.now(),
    };
  }

  private async maybeRecoverConnection(
    snapshot: ConnectionSnapshot | null,
  ): Promise<void> {
    if (this.isRecoveryInFlight) return;
    const staleSinceAt = this.freshness.staleSinceAt;
    if (staleSinceAt === null) return;
    const staleForMs = Date.now() - staleSinceAt;
    if (staleForMs < RECOVERY_GRACE_MS) return;
    const backoffMs = Math.min(
      RECOVERY_BACKOFF_MAX_MS,
      RECOVERY_BACKOFF_BASE_MS * 2 ** this.recoveryAttemptCount,
    );
    if (
      this.lastRecoveryAt !== 0 &&
      Date.now() - this.lastRecoveryAt < backoffMs
    ) {
      return;
    }

    // A page whose calls time out is busy (a bulk remesh on a loaded box),
    // not gone: resetting it throws away its join and makes the next one
    // just as slow. Only a stall that outlasts this is treated as wedged.
    if (
      snapshot === null &&
      this.pageStalledSinceAt !== null &&
      Date.now() - this.pageStalledSinceAt < STALLED_PAGE_RESET_AFTER_MS
    ) {
      if (!this.isStallNoted) {
        console.log(
          `[agent-daemon] ${new Date().toISOString()} page is busy (its calls time out); waiting up to ${Math.round(
            STALLED_PAGE_RESET_AFTER_MS / 1000,
          )}s before treating it as wedged`,
        );
        this.isStallNoted = true;
      }
      return;
    }
    this.isStallNoted = false;
    this.isRecoveryInFlight = true;
    this.recoveryAttemptCount += 1;
    this.lastRecoveryAt = Date.now();
    const attempt = this.recoveryAttemptCount;
    // Escalate to a page reset when the bridge cannot be reached, the client
    // build was terminally rejected (only a reload gets a new build), or
    // in-page reconnects have had their chances. Never a new browser: the
    // page is reused, per the session lifecycle rule.
    const isResetting =
      snapshot === null ||
      snapshot.isClientOutdated ||
      attempt > IN_PAGE_RECONNECT_ATTEMPTS;
    const strategy = isResetting ? "page reset" : "in-page reconnect";
    console.log(
      `[agent-daemon] recovery attempt ${attempt} (${strategy}): stale ${Math.round(
        staleForMs / 1000,
      )}s, ` + `reason: ${this.freshness.reason}`,
    );
    this.appendEvent("reconnect-attempt", {
      attempt,
      strategy,
      staleForMs,
      reason: this.freshness.reason,
    });
    try {
      if (isResetting) {
        await this.resetPage("reset");
        console.log(
          `[agent-daemon] recovery attempt ${attempt}: page reset completed, awaiting rejoin`,
        );
      } else {
        const isTriggered = await this.agent.reconnectInPage();
        console.log(
          `[agent-daemon] recovery attempt ${attempt}: in-page reconnect ${
            isTriggered ? "triggered" : "reported nothing to do"
          }`,
        );
      }
    } catch (error) {
      console.error(
        `[agent-daemon] recovery attempt ${attempt} (${strategy}) failed:`,
        error instanceof Error ? error.message : error,
      );
    } finally {
      this.isRecoveryInFlight = false;
    }
  }

  /**
   * Live staleness gate for read routes: reads answered from a
   * disconnected or rejoining client describe a world that may no longer
   * exist. Checked against the page directly (not the watcher cache) so a
   * read racing a disconnect cannot slip through; `allowStale=true` opts
   * out explicitly.
   */
  private async assertReadableWorld(
    query: { allowStale?: string },
    reply: FastifyReply,
  ): Promise<boolean> {
    if (query.allowStale === "true" || query.allowStale === "1") {
      return true;
    }
    let reason: string;
    try {
      const snapshot = await this.agent.connection();
      this.freshness.lastConnection = snapshot;
      if (isLiveConnection(snapshot)) {
        return true;
      }
      reason = describeStaleConnection(snapshot);
    } catch (error) {
      // A wedged page is a stall (503, retry the same world); a page that is
      // mid-reload or lost its bridge is a world we cannot vouch for (409).
      if (error instanceof PageStallError) {
        throw error;
      }
      reason = `bridge unreachable (${
        error instanceof Error ? error.message : String(error)
      })`;
    }
    reply.code(409);
    void reply.send({
      ok: false,
      error:
        `world stale: ${reason} — reads would come from a map the server ` +
        `may no longer agree with; pass allowStale=true to read anyway`,
      isStale: true,
      staleForMs:
        this.freshness.staleSinceAt !== null
          ? Date.now() - this.freshness.staleSinceAt
          : null,
      retryAfterMs: CONNECTION_WATCH_INTERVAL_MS,
    });
    return false;
  }

  private registerErrorMapping(): void {
    this.server.setErrorHandler((error, _req, reply) => {
      if (error instanceof PageStallError) {
        void reply.code(503).send({
          ok: false,
          error: error.message,
          call: error.call,
          retryAfterMs: error.retryAfterMs,
        });
        return;
      }
      if (error instanceof CaptureViewportError) {
        void reply.code(400).send({ ok: false, error: error.message });
        return;
      }
      if (error instanceof MethodOutcomeError) {
        void reply.code(422).send({
          ok: false,
          error: error.message,
          method: error.method,
          outcome: error.outcome,
        });
        return;
      }
      if (error instanceof z.ZodError) {
        void reply.code(400).send({ ok: false, error: error.flatten() });
        return;
      }
      void reply.code(500).send({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private isActivityRequest(req: FastifyRequest): boolean {
    const pathname = req.url.split("?")[0];
    return !PASSIVE_ROUTES.has(pathname);
  }

  private settleRequest(req: FastifyRequest): void {
    if (!this.isActivityRequest(req) || this.settledRequests.has(req)) {
      return;
    }
    this.settledRequests.add(req);
    this.inflightCount = Math.max(0, this.inflightCount - 1);
    this.noteActivity();
  }

  private registerActivityTracking(): void {
    this.server.addHook("onRequest", (req, _reply, done) => {
      if (this.isActivityRequest(req)) {
        this.inflightCount += 1;
        this.noteActivity();
        // A command against a throttled page waits for the cap to lift and
        // one frame to draw, so what it reads or captures is current.
        if (this.isDrawThrottled || this.drawThrottleChange) {
          void this.wakeForCommand().finally(() => done());
          return;
        }
      }
      done();
    });
    this.server.addHook("onResponse", (req, _reply, done) => {
      this.settleRequest(req);
      done();
    });
    this.server.addHook("onRequestAbort", (req, done) => {
      this.settleRequest(req);
      done();
    });
  }

  private registerEventTaps(): void {
    const events: (keyof AgentEventMap)[] = [
      "chat",
      "chunk-loaded",
      "chunk-unloaded",
      "entity-spawned",
      "entity-despawned",
      "test-result",
      "test-start",
      "tick",
    ];
    for (const name of events) {
      this.agent.on(name, (payload: unknown) =>
        this.appendEvent(name, payload),
      );
    }
  }

  private appendEvent(name: string, payload: unknown): void {
    this.eventCounter += 1;
    this.events.push({
      id: this.eventCounter,
      name,
      payload,
      at: Date.now(),
    });
    if (this.events.length > 5000) {
      this.events.splice(0, this.events.length - 5000);
    }
  }

  private registerRoutes(): void {
    // Liveness must reflect the real browser/page/bridge chain: a killed
    // browser under a still-listening daemon previously kept returning
    // {ok:true} forever, so PM2 never restarted the wrapper even though the
    // agent was disconnected from the world.
    this.server.get("/healthz", async (_req, reply) => {
      const health = await this.agent.health();
      // A ready world observed while the freshness cache still says stale
      // means the cache is lagging the page (boot or a fast rejoin); sync it
      // now so /status never contradicts a healthz a caller just saw.
      if (health.world.isReady === true && this.freshness.isStale) {
        await this.watchConnectionTick();
      }
      if (!health.isHealthy) {
        reply.code(503);
      }
      return { ok: health.isHealthy, ...health };
    });

    // Lifecycle facts only, never the page: this must answer even when the
    // browser is wedged or dead, so reap/session-list can read the fleet.
    this.server.get("/status", async () => this.status());

    // Who this session is for and what it is doing, editable by anyone who
    // can reach the daemon (the CLI, a scenario, the local admin page). Like
    // /status it never touches the page, so a wedged browser still answers.
    this.server.get("/meta", async () => this.metaResponse());
    this.server.patch("/meta", async (req, reply) => {
      const parsed = metaPatchSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        reply.code(400);
        return {
          error: "meta patch must be { set?: {key: value}, unset?: [key] }",
          issues: parsed.error.issues,
        };
      }
      try {
        this.patchSessionMeta(parsed.data);
      } catch (error) {
        if (error instanceof SessionMetaError) {
          reply.code(400);
          return { error: error.message };
        }
        throw error;
      }
      return this.metaResponse();
    });

    // A passive watcher's heartbeat (session-watch.ts): an accepted beat is
    // activity, for the hold the watcher declared on its first one. Never
    // touches the page, so a watcher can keep beating while the page works.
    this.server.post("/watch", async (req, reply) => {
      let beat;
      try {
        beat = WatchLedger.parse(req.body);
      } catch (error) {
        if (!(error instanceof WatchError)) throw error;
        reply.code(400);
        return { ok: false, error: error.message };
      }
      const result = this.watches.beat(beat);
      if (!result.isAccepted) {
        if (!this.refusedWatchers.has(beat.watcher)) {
          this.refusedWatchers.add(beat.watcher);
          console.log(
            `[agent-daemon] ${new Date().toISOString()} refused a beat from watch '${beat.watcher}': ${result.reason}`,
          );
        }
        reply.code(409);
        return { ok: false, error: result.reason, watch: result.watch };
      }
      this.noteActivity();
      if (result.isNew) {
        this.refusedWatchers.delete(beat.watcher);
        const { watch } = result;
        console.log(
          `[agent-daemon] ${new Date().toISOString()} watch '${watch.watcher}'${
            watch.pid ? ` (pid ${watch.pid})` : ""
          } holds this session until ${new Date(watch.holdUntil).toISOString()} while it beats at least every ${Math.round(WATCH_BEAT_TIMEOUT_MS / 1000)}s${
            watch.purpose ? `: ${watch.purpose}` : ""
          }`,
        );
        this.appendEvent("watch-started", {
          watcher: watch.watcher,
          holdUntil: watch.holdUntil,
        });
      }
      return {
        ok: true,
        watch: result.watch,
        beatTimeoutMs: WATCH_BEAT_TIMEOUT_MS,
      };
    });

    this.server.delete<{ Querystring: { watcher?: string } }>(
      "/watch",
      async (req, reply) => {
        const watcher = req.query.watcher ?? "";
        const watch = this.watches.end(watcher);
        if (watch === null) {
          reply.code(404);
          return {
            ok: false,
            error: `no watch named '${watcher}' holds this session`,
          };
        }
        this.refusedWatchers.delete(watcher);
        console.log(
          `[agent-daemon] ${new Date().toISOString()} watch '${watch.watcher}' ended by its watcher after ${watch.beats} beat(s); the idle clock runs from the last activity again`,
        );
        this.appendEvent("watch-ended", {
          watcher: watch.watcher,
          reason: "ended by its watcher",
        });
        return { ok: true, watch };
      },
    );

    this.server.get<{ Querystring: { allowStale?: string } }>(
      "/me",
      async (req, reply) => {
        if (!(await this.assertReadableWorld(req.query, reply))) return reply;
        const [position, facing] = await Promise.all([
          this.agent.position(),
          this.agent.facing(),
        ]);
        return { position, facing };
      },
    );

    this.server.get<{ Querystring: { allowStale?: string } }>(
      "/snapshot",
      async (req, reply) => {
        if (!(await this.assertReadableWorld(req.query, reply))) return reply;
        return this.agent.snapshot();
      },
    );

    // Optional width/height (CSS px) and scale (device scale factor) resize
    // the page for this one capture only and restore it afterwards. Example:
    // /screenshot?pure=true&width=2560&height=1440&scale=1.5 renders a
    // 3840x2160 (4K) backing canvas without the session ever loading at 4K.
    this.registerScreenshotRoute("/screenshot", false);
    // The in-game "/sc" command over HTTP: always the bare WebGL canvas with
    // HUD overlays hidden, so in-world captures never include page UI (pause
    // menu, badges, chat). Same width/height/scale options as /screenshot.
    this.registerScreenshotRoute("/sc", true);

    // What would make a capture taken now mislead (a tipped camera, a screen
    // covering the world), so a script can check before it shoots.
    this.server.get("/caveats", async () => ({
      caveats: await this.readCaptureCaveats(),
    }));

    // Same optional width/height/scale override as /screenshot: the page is
    // resized for the measurement only, so FPS can be sampled at a real
    // display resolution (e.g. ?width=1512&height=982&scale=2 for a Retina
    // laptop) without the session running at it permanently.
    this.server.get<{
      Querystring: {
        durationMs?: string;
        warmupMs?: string;
        width?: string;
        height?: string;
        scale?: string;
      };
    }>("/frame-rate", async (req, reply) => {
      try {
        const requested = parseCaptureViewportQuery(req.query);
        try {
          await this.liftDrawCapForMeasurement();
        } catch (error) {
          reply.code(503);
          return {
            ok: false,
            error:
              "frame-rate refused: could not confirm the page draws every frame " +
              `(${error instanceof Error ? error.message : String(error)}); a capped ` +
              "page reports its loop's cadence, not frames drawn",
          };
        }
        return await this.agent.measureFrameRate({
          durationMs:
            req.query.durationMs !== undefined
              ? Number(req.query.durationMs)
              : undefined,
          warmupMs:
            req.query.warmupMs !== undefined
              ? Number(req.query.warmupMs)
              : undefined,
          ...requested,
        });
      } catch (e) {
        if (e instanceof CaptureViewportError) {
          reply.code(400);
          return { ok: false, error: e.message };
        }
        if (e instanceof CappedFrameRateError) {
          reply.code(503);
          return { ok: false, error: e.message, drawThrottle: e.record };
        }
        throw e;
      }
    });

    this.server.get<{
      Querystring: { x: string; y: string; z: string; allowStale?: string };
    }>("/block", async (req, reply) => {
      if (!(await this.assertReadableWorld(req.query, reply))) return reply;
      const { x, y, z } = req.query;
      const pos = { x: Number(x), y: Number(y), z: Number(z) };
      return { block: await this.agent.blockAt(pos), pos };
    });

    this.server.get<{
      Querystring: { x: string; y: string; z: string; allowStale?: string };
    }>("/light", async (req, reply) => {
      if (!(await this.assertReadableWorld(req.query, reply))) return reply;
      const { x, y, z } = req.query;
      const pos = { x: Number(x), y: Number(y), z: Number(z) };
      return { light: await this.agent.lightAt(pos), pos };
    });

    this.server.get("/chunks", async () => {
      const [loaded, pending] = await Promise.all([
        this.agent.loadedChunks(),
        this.agent.pendingChunks(),
      ]);
      return { loaded, pending };
    });

    this.server.get<{ Querystring: { radius?: string; allowStale?: string } }>(
      "/entities",
      async (req, reply) => {
        if (!(await this.assertReadableWorld(req.query, reply))) return reply;
        const radius = req.query.radius ? Number(req.query.radius) : 16;
        const isLogging = isAgentPerfLogging();
        const traceId = isLogging ? createAgentPerfTraceId() : "";
        if (isLogging) {
          logAgentPerf("entity_http_request", this.agent.worldName, {
            traceId,
            radius,
          });
        }
        try {
          const entities = await this.agent.entitiesNear(radius, traceId);
          if (isLogging) {
            logAgentPerf("entity_http_result", this.agent.worldName, {
              traceId,
              itemCount: entities.length,
              byteSize: JSON.stringify(entities).length,
            });
          }
          return { entities, radius };
        } catch (error) {
          if (isLogging) {
            logAgentPerf("entity_http_error", this.agent.worldName, {
              traceId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          throw error;
        }
      },
    );

    this.server.get("/players", async () => ({
      players: await this.agent.peers(),
    }));

    this.server.get<{ Querystring: { sinceId?: string; sinceMs?: string } }>(
      "/events",
      async (req) => {
        const sinceId = req.query.sinceId ? Number(req.query.sinceId) : 0;
        const sinceMs = req.query.sinceMs ? Number(req.query.sinceMs) : 0;
        const filtered = this.events.filter(
          (e) => e.id > sinceId && e.at >= sinceMs,
        );
        const lastEvent = this.events[this.events.length - 1];
        const lastId = lastEvent ? lastEvent.id : 0;
        return { events: filtered, lastId };
      },
    );

    this.server.post("/act", async (req, reply) => {
      const parsed = actSchema.safeParse(req.body);
      if (!parsed.success) {
        reply.code(400);
        return { ok: false, error: parsed.error.flatten() };
      }
      const body = parsed.data;
      try {
        const result = await this.executeAction(body);
        return { ok: true, result };
      } catch (e) {
        if (e instanceof PageStallError) {
          reply.code(503);
          return {
            ok: false,
            error: e.message,
            call: e.call,
            retryAfterMs: e.retryAfterMs,
          };
        }
        if (e instanceof MethodOutcomeError) {
          reply.code(422);
          return {
            ok: false,
            error: e.message,
            method: e.method,
            outcome: e.outcome,
          };
        }
        if (e instanceof FillLandingError) {
          reply.code(422);
          return { ok: false, error: e.message, report: e.report };
        }
        const message = e instanceof Error ? e.message : String(e);
        reply.code(500);
        return { ok: false, error: message };
      }
    });

    this.registerBatchRoute();
    this.registerWaitRoute();
    this.registerFrameRoute();
    this.registerBurstRoute();
    this.registerVideoRoutes();
    this.registerCameraRoutes();
    this.registerReconnectRoute();

    this.server.get("/memory", async () => this.agent.memoryStatus());

    // Main-thread time per function per frame (and, with alloc=1, the
    // garbage each function minted) over a sampling window. The measurement
    // behind any "this costs X ms a frame" claim; `watch` is a regex over
    // the function labels so a gate can name the functions it is about.
    this.server.get<{
      Querystring: {
        durationMs?: string;
        alloc?: string;
        watch?: string;
        top?: string;
      };
    }>("/profile", async (req, reply) => {
      const durationMs =
        req.query.durationMs !== undefined
          ? Number(req.query.durationMs)
          : undefined;
      if (durationMs !== undefined && !(durationMs > 0)) {
        reply.code(400);
        return { ok: false, error: "durationMs must be a positive number" };
      }
      const top =
        req.query.top !== undefined ? Number(req.query.top) : undefined;
      try {
        if (req.query.watch) new RegExp(req.query.watch, "i");
      } catch (error) {
        reply.code(400);
        return {
          ok: false,
          error: `watch is not a valid regex: ${
            error instanceof Error ? error.message : String(error)
          }`,
        };
      }
      return this.agent.profile({
        durationMs,
        isSamplingAllocations:
          req.query.alloc === "1" || req.query.alloc === "true",
        watch: req.query.watch ?? null,
        top,
      });
    });

    // A V8 heap snapshot written under the capture dir (heap/), for the
    // leak hunt the memory trend starts: two of these a few minutes apart,
    // diffed by class, name what accumulates; the retaining path names who
    // holds it. Several hundred megabytes and a 10-20 s main-thread hold,
    // so it is a command, never a poll.
    this.server.get<{ Querystring: { label?: string } }>(
      "/heap-snapshot",
      async (req, reply) => {
        const label = sanitizeFileLabel(req.query.label ?? "heap");
        const dir = ensureCaptureDir([HEAP_SNAPSHOT_SUBDIR]);
        const filePath = path.join(
          dir,
          `agent-${Date.now()}_${label}.heapsnapshot`,
        );
        try {
          return await this.agent.heapSnapshot(filePath);
        } catch (error) {
          reply.code(500);
          return {
            error: `heap snapshot failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          };
        }
      },
    );

    this.server.get("/render-stats", async () => this.agent.renderStats());

    this.server.get<{ Querystring: { allowStale?: string } }>(
      "/block-animations",
      async (req, reply) => {
        if (!(await this.assertReadableWorld(req.query, reply))) return reply;
        return this.agent.blockAnimations();
      },
    );

    this.server.get("/textures", async () => this.agent.textureCensus());

    this.server.post<{ Body: { color?: string } }>(
      "/textures/fill",
      async (req) =>
        this.agent.fillUnpaintedSurfaces(
          req.body?.color ? { color: req.body.color } : undefined,
        ),
    );

    this.server.get("/mesh-transfer/status", async () =>
      this.agent.meshTransferStatus(),
    );

    this.server.post<{ Body: { mode?: "auto" | "transfer" | "shared" } }>(
      "/mesh-transfer/configure",
      async (req) => {
        const mode = req.body?.mode ?? "auto";
        return this.agent.meshTransferConfigure(mode);
      },
    );

    this.server.get<{
      Querystring: {
        cx?: string;
        cz?: string;
        level?: string;
        warmup?: string;
        iterations?: string;
      };
    }>("/mesh-transfer/benchmark", async (req) => {
      const { cx, cz, level, warmup, iterations } = req.query;
      return this.agent.meshTransferBenchmark({
        cx: cx !== undefined ? Number(cx) : undefined,
        cz: cz !== undefined ? Number(cz) : undefined,
        level: level !== undefined ? Number(level) : undefined,
        warmupIterations: warmup !== undefined ? Number(warmup) : undefined,
        measuredIterations:
          iterations !== undefined ? Number(iterations) : undefined,
      });
    });

    this.server.post("/reset", async () => {
      await this.resetPage("reset");
      return { ok: true };
    });

    // Fresh client code on request: the page reloads (picking up every held
    // hot update), rejoins, and is put back where it stood unless asked not
    // to. Answers once the world is fresh and the pose is back, or when the
    // bridge wait runs out.
    const reloadBodySchema = z
      .object({ isRestoringPose: z.boolean().optional() })
      .nullish();
    this.server.post("/reload", async (req, reply) => {
      const parsed = reloadBodySchema.safeParse(req.body ?? null);
      if (!parsed.success) {
        reply.code(400);
        return { ok: false, error: parsed.error.flatten() };
      }
      const isRestoringPose = parsed.data?.isRestoringPose !== false;
      const pickedUp = this.clientStatus.updatesBehind;
      const before = this.clientStatus.documentId;
      console.log(
        `[agent-daemon] ${new Date().toISOString()} reload requested: picking up ${pickedUp} held client update(s)${
          isRestoringPose ? "" : "; the pose will not be restored"
        }`,
      );
      if (!isRestoringPose) this.isNextRestoreSkipped = true;
      // A page that never installed a bridge gets a plain reload: waiting
      // for a bridge would hang, and its connection is not ours to recover.
      const isBridgeSession = this.connectionWatchTimer !== null;
      if (isBridgeSession) {
        await this.resetPage("reload");
      } else {
        this.expectedNavigation = { cause: "reload", at: Date.now() };
        await this.agent.reloadDocument();
      }
      const deadline = Date.now() + resolveReadyTimeoutMs().timeoutMs;
      let isFresh = false;
      while (Date.now() < deadline) {
        await this.pageWatchTick();
        if (isBridgeSession) await this.watchConnectionTick();
        const isNewDocument = this.clientStatus.documentId !== before;
        if (isNewDocument && (!isBridgeSession || !this.freshness.isStale)) {
          if (this.poseSync) await this.poseSync;
          isFresh = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      return {
        ok: isFresh,
        pickedUpUpdates: pickedUp,
        isFresh,
        client: this.status().client,
        pose: this.poseStatus(),
        ...(isFresh
          ? {}
          : {
              error:
                "reloaded, but the world did not rejoin before the bridge wait ran out",
            }),
      };
    });

    // Another world in this tab: in place when the page's host can switch
    // worlds itself (`AgentBridge.switchWorld`, mode `soft`, the default),
    // otherwise (or with mode `hard`) by opening that world's page. Answers
    // once the page stands in the world, its join finished and chunks in.
    const worldBodySchema = z.object({
      world: z.string().regex(WORLD_NAME_PATTERN),
      mode: z.enum(["soft", "hard"]).optional(),
    });
    this.server.post("/world", async (req, reply) => {
      const parsed = worldBodySchema.safeParse(req.body ?? null);
      if (!parsed.success) {
        reply.code(400);
        return { ok: false, error: parsed.error.flatten() };
      }
      // Like /reload, a switch that did not land answers 200 with ok false
      // and says why: the session is still there, in whichever world.
      return this.switchWorld(parsed.data.world, parsed.data.mode ?? "soft");
    });

    const freezeBodySchema = z.object({
      entityId: z.string(),
      durationSecs: z.number().optional(),
    });

    const thawBodySchema = z.object({
      entityId: z.string().optional(),
      all: z.boolean().optional(),
    });

    this.server.post("/freeze", async (req, reply) => {
      const body = freezeBodySchema.parse(req.body);
      await this.callMethod("freeze-entity", {
        entityId: body.entityId,
        durationSecs: body.durationSecs,
      });
      const entity = await this.waitForFrozenMetadata(body.entityId, true);
      if (!entity) {
        reply.code(502);
        return {
          ok: false,
          error: `entity ${body.entityId} metadata.frozen did not flip true`,
        };
      }
      return { ok: true, entity };
    });

    this.server.post("/thaw", async (req, reply) => {
      const body = thawBodySchema.parse(req.body);
      if (body.all) {
        const before = await this.agent.entitiesNear(128);
        const frozenBefore = before.filter(
          (e) => this.metadataFrozenFlag(e.metadata) === true,
        );
        await this.callMethod("thaw-all", {});
        const after = await this.agent.entitiesNear(128);
        const thawed = frozenBefore.map((prev) => {
          const now = after.find((e) => e.id === prev.id) ?? prev;
          return { ...now, metadata: { ...now.metadata, frozen: false } };
        });
        const stillFrozen = after.filter(
          (e) => this.metadataFrozenFlag(e.metadata) === true,
        );
        if (stillFrozen.length > 0) {
          reply.code(502);
          return {
            ok: false,
            error: `${stillFrozen.length} entities still report metadata.frozen after thaw-all`,
            thawed,
          };
        }
        return { ok: true, thawed };
      }

      const entityId = body.entityId;
      if (!entityId) {
        reply.code(400);
        return { ok: false, error: "entityId or all:true required" };
      }
      await this.callMethod("thaw-entity", { entityId });
      const entity = await this.waitForFrozenMetadata(entityId, false);
      if (!entity) {
        reply.code(502);
        const entities = await this.agent.entitiesNear(128);
        const hit = entities.find((e) => e.id === entityId);
        if (!hit) {
          return {
            ok: false,
            error: `entity ${entityId} not found near agent (despawned or out of radius)`,
          };
        }
        return {
          ok: false,
          error: `entity ${entityId} metadata.frozen did not flip false (still ${String(
            hit.metadata?.frozen,
          )})`,
        };
      }
      return { ok: true, entity };
    });
  }

  private metadataFrozenFlag(
    metadata: Record<string, unknown> | undefined,
  ): boolean | undefined {
    const value = metadata?.frozen;
    if (value === true) {
      return true;
    }
    if (value === false) {
      return false;
    }
    return undefined;
  }

  private async waitForFrozenMetadata(
    entityId: string,
    expectFrozen: boolean,
    timeoutMs = 8000,
  ): Promise<import("./bridge").EntitySnapshot | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const entities = await this.agent.entitiesNear(128);
      const hit = entities.find((e) => e.id === entityId);
      if (!hit) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        continue;
      }
      const flag = this.metadataFrozenFlag(hit.metadata);
      if (expectFrozen) {
        if (flag === true) {
          return hit;
        }
      } else if (flag === false) {
        return hit;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return null;
  }

  private registerBatchRoute(): void {
    const batchBodySchema = z.object({
      actions: z.array(actSchema).min(1).max(MAX_BATCH_ACTIONS),
      isStoppingOnError: z.boolean().optional(),
    });

    this.server.post("/batch", async (req, reply) => {
      const parsed = batchBodySchema.safeParse(req.body);
      if (!parsed.success) {
        reply.code(400);
        return { ok: false, error: parsed.error.flatten() };
      }
      const { actions, isStoppingOnError } = parsed.data;
      const results: Array<
        | { ok: true; result: unknown }
        | {
            ok: false;
            error: string;
            retryAfterMs?: number;
            outcome?: MethodOutcomeError["outcome"];
          }
      > = [];
      for (const action of actions) {
        try {
          results.push({ ok: true, result: await this.executeAction(action) });
        } catch (e) {
          results.push({
            ok: false,
            error: e instanceof Error ? e.message : String(e),
            ...(e instanceof PageStallError
              ? { retryAfterMs: e.retryAfterMs }
              : {}),
            ...(e instanceof MethodOutcomeError ? { outcome: e.outcome } : {}),
          });
          if (isStoppingOnError) break;
        }
      }
      const isAllOk = results.every((entry) => entry.ok);
      return {
        ok: isAllOk,
        executedCount: results.length,
        requestedCount: actions.length,
        results,
      };
    });
  }

  private registerWaitRoute(): void {
    const waitOpSchema = z.enum(["eq", "ne", "gt", "lt", "contains"]);
    const waitValueSchema = z.union([
      z.string(),
      z.number(),
      z.boolean(),
      z.null(),
    ]);
    const waitBodySchema = z
      .object({
        until: z
          .object({
            kind: z.string().optional(),
            entityId: z.string().optional(),
            radius: z.number().positive().optional(),
            path: z.string().min(1),
            op: waitOpSchema,
            value: waitValueSchema,
          })
          .optional(),
        block: z
          .object({
            x: z.number(),
            y: z.number(),
            z: z.number(),
            predicate: z.object({
              path: z.string().min(1).default("name"),
              op: waitOpSchema.default("eq"),
              value: waitValueSchema,
            }),
          })
          .optional(),
        timeoutMs: z.number().positive().max(WAIT_MAX_TIMEOUT_MS).optional(),
        pollMs: z.number().positive().optional(),
      })
      .refine(
        (body) => (body.until !== undefined) !== (body.block !== undefined),
        {
          message: "provide exactly one of `until` (entity) or `block`",
        },
      );

    this.server.post("/wait", async (req, reply) => {
      const parsed = waitBodySchema.safeParse(req.body);
      if (!parsed.success) {
        reply.code(400);
        return { ok: false, error: parsed.error.flatten() };
      }
      const body = parsed.data;
      const timeoutMs = body.timeoutMs ?? WAIT_DEFAULT_TIMEOUT_MS;
      const pollMs = Math.max(
        WAIT_MIN_POLL_MS,
        body.pollMs ?? WAIT_DEFAULT_POLL_MS,
      );
      const startedAt = Date.now();
      let pollCount = 0;
      // Polls are skipped (not matched) while the world is stale: a
      // predicate satisfied by a ghost map would be a false positive.
      let staleSkipCount = 0;
      let lastSeen: unknown = null;
      let lastError: string | null = null;

      while (Date.now() - startedAt < timeoutMs) {
        pollCount += 1;
        try {
          const connection = await this.agent.connection();
          if (!isLiveConnection(connection)) {
            staleSkipCount += 1;
            lastError = `world stale: ${describeStaleConnection(connection)}`;
          } else if (body.until !== undefined) {
            const until = body.until;
            const radius = until.radius ?? WAIT_DEFAULT_RADIUS;
            const entities = await this.agent.entitiesNear(radius);
            const candidates = filterWaitCandidates(entities, until);
            lastSeen = describeLastSeen(
              candidates,
              until.path,
              WAIT_LAST_SEEN_LIMIT,
            );
            const predicate = {
              path: until.path,
              op: until.op,
              value: until.value,
            };
            const hit = candidates.find((entity) =>
              matchesPredicate(resolvePath(entity, until.path), predicate),
            );
            if (hit) {
              return {
                ok: true,
                elapsedMs: Date.now() - startedAt,
                pollCount,
                staleSkipCount,
                matched: {
                  id: hit.id,
                  kind: hit.kind,
                  position: hit.position,
                  distance: hit.distance,
                },
                value: resolvePath(hit, until.path),
              };
            }
            lastError = null;
          } else if (body.block !== undefined) {
            const blockSpec = body.block;
            const block = await this.agent.blockAt({
              x: blockSpec.x,
              y: blockSpec.y,
              z: blockSpec.z,
            });
            lastSeen = block;
            const resolved = resolvePath(block, blockSpec.predicate.path);
            if (matchesPredicate(resolved, blockSpec.predicate)) {
              return {
                ok: true,
                elapsedMs: Date.now() - startedAt,
                pollCount,
                staleSkipCount,
                matched: {
                  block,
                  pos: [blockSpec.x, blockSpec.y, blockSpec.z],
                },
                value: resolved,
              };
            }
            lastError = null;
          }
        } catch (e) {
          // A stalled page mid-wait is not fatal to the wait itself: keep
          // polling until the deadline and report the last failure.
          lastError = e instanceof Error ? e.message : String(e);
        }
        await new Promise((resolve) => setTimeout(resolve, pollMs));
      }

      reply.code(408);
      return {
        ok: false,
        error: `wait timed out after ${timeoutMs}ms`,
        elapsedMs: Date.now() - startedAt,
        pollCount,
        staleSkipCount,
        lastSeen,
        lastError,
      };
    });
  }

  private registerFrameRoute(): void {
    const frameBodySchema = z
      .object({
        entityId: z.string().optional(),
        kind: z.string().optional(),
        preset: z
          .enum(["portrait", "side", "three-quarter", "top"])
          .default("side"),
        distanceMultiplier: z.number().positive().optional(),
        distance: z.number().positive().optional(),
        azimuthDeg: z.number().optional(),
        isFreezing: z.boolean().optional(),
        label: z.string().optional(),
        width: z.number().optional(),
        height: z.number().optional(),
        scale: z.number().optional(),
        settleTimeoutMs: z.number().positive().optional(),
        allowStale: z.boolean().optional(),
      })
      .refine(
        (body) => body.entityId !== undefined || body.kind !== undefined,
        {
          message: "provide entityId or kind",
        },
      );

    this.server.post("/frame", async (req, reply) => {
      const parsed = frameBodySchema.safeParse(req.body);
      if (!parsed.success) {
        reply.code(400);
        return { ok: false, error: parsed.error.flatten() };
      }
      const body = parsed.data;
      const guardQuery = { allowStale: body.allowStale ? "true" : undefined };
      if (!(await this.assertReadableWorld(guardQuery, reply))) return reply;

      const entities = await this.agent.entitiesNear(FRAME_SEARCH_RADIUS);
      const target = body.entityId
        ? entities.find((entity) => entity.id === body.entityId)
        : entities.find((entity) =>
            entity.kind
              .toLowerCase()
              .includes((body.kind as string).toLowerCase()),
          );
      if (!target) {
        reply.code(404);
        return {
          ok: false,
          error: body.entityId
            ? `no entity with id ${body.entityId} within ${FRAME_SEARCH_RADIUS} blocks`
            : `no entity matching kind ~= "${body.kind}" within ${FRAME_SEARCH_RADIUS} blocks ` +
              `(have: ${
                [...new Set(entities.map((entity) => entity.kind))].join(
                  ", ",
                ) || "none"
              })`,
        };
      }

      const isFreezing = body.isFreezing === true;
      if (isFreezing) {
        await this.callMethod("freeze-entity", {
          entityId: target.id,
          durationSecs: FRAME_FREEZE_SECONDS,
        });
        await this.waitForFrozenMetadata(target.id, true);
      }
      try {
        const pose = computeFramePose({
          position: target.position,
          metadata: target.metadata,
          preset: body.preset,
          distanceMultiplier: body.distanceMultiplier,
          distance: body.distance,
          azimuthDeg: body.azimuthDeg,
        });
        await this.agent.view({
          from: pose.from,
          face: { target: pose.lookAt },
          isEnsuringChunks: true,
        });
        const settle = await this.agent.settle(
          body.settleTimeoutMs ?? FRAME_SETTLE_TIMEOUT_MS,
        );
        const buffer = await this.agent.screenshot({
          isPure: true,
          width: body.width,
          height: body.height,
          deviceScaleFactor: body.scale,
        });
        const outputDir = ensureCaptureDir([FRAME_OUTPUT_SUBDIR]);
        const label = sanitizeFileLabel(
          body.label ?? `${target.kind}-${body.preset}`,
        );
        const filePath = path.join(outputDir, `${Date.now()}_${label}.png`);
        fs.writeFileSync(filePath, buffer);
        return {
          ok: true,
          path: filePath,
          entity: {
            id: target.id,
            kind: target.kind,
            position: target.position,
            distance: target.distance,
          },
          pose,
          settle,
          isFrozenDuringShot: isFreezing,
        };
      } finally {
        if (isFreezing) {
          try {
            await this.callMethod("thaw-entity", { entityId: target.id });
          } catch (e) {
            // The freeze self-expires server-side; a failed thaw only delays
            // the entity, but say so instead of hiding it.
            console.error(
              `[agent-daemon] /frame failed to thaw ${target.id}; freeze expires in <=${FRAME_FREEZE_SECONDS}s:`,
              e instanceof Error ? e.message : e,
            );
          }
        }
      }
    });
  }

  private registerBurstRoute(): void {
    const burstBodySchema = z.object({
      label: z.string().optional(),
      count: z
        .number()
        .int()
        .min(1)
        .max(BURST_MAX_FRAMES)
        .default(BURST_DEFAULT_COUNT),
      intervalMs: z
        .number()
        .min(BURST_MIN_INTERVAL_MS)
        .default(BURST_DEFAULT_INTERVAL_MS),
      width: z.number().optional(),
      height: z.number().optional(),
      scale: z.number().optional(),
      allowStale: z.boolean().optional(),
    });

    this.server.post("/sc-burst", async (req, reply) => {
      const parsed = burstBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        reply.code(400);
        return { ok: false, error: parsed.error.flatten() };
      }
      const body = parsed.data;
      const guardQuery = { allowStale: body.allowStale ? "true" : undefined };
      if (!(await this.assertReadableWorld(guardQuery, reply))) return reply;

      const burst = await this.agent.captureBurst({
        count: body.count,
        intervalMs: body.intervalMs,
        width: body.width ?? BURST_DEFAULT_WIDTH,
        height: body.height ?? BURST_DEFAULT_HEIGHT,
        deviceScaleFactor: body.scale,
      });
      const label = sanitizeFileLabel(body.label ?? "burst");
      const dir = path.join(
        ensureCaptureDir(),
        `agent-burst-${label}-${Date.now()}`,
      );
      fs.mkdirSync(dir, { recursive: true });
      const digits = String(burst.frames.length - 1).length;
      const frames = burst.frames.map((frame, index) => {
        const filePath = path.join(
          dir,
          `frame-${String(index).padStart(digits, "0")}.png`,
        );
        fs.writeFileSync(filePath, frame);
        return filePath;
      });
      return {
        ok: true,
        dir,
        frames,
        count: frames.length,
        intervalMs: body.intervalMs,
        capturedAtMs: burst.capturedAtMs,
        overrunFrameCount: burst.overrunFrameCount,
      };
    });
  }

  private registerVideoRoutes(): void {
    const startBodySchema = z.object({
      fps: z.number().min(1).max(120).optional(),
      bitsPerSecond: z.number().int().min(100_000).optional(),
      maxDurationMs: z
        .number()
        .int()
        .min(200)
        .max(VIDEO_MAX_DURATION_MS)
        .default(VIDEO_DEFAULT_MAX_DURATION_MS),
      isPure: z.boolean().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      scale: z.number().optional(),
      allowStale: z.boolean().optional(),
    });

    this.server.post("/video/start", async (req, reply) => {
      const parsed = startBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        reply.code(400);
        return { ok: false, error: parsed.error.flatten() };
      }
      const body = parsed.data;
      const guardQuery = { allowStale: body.allowStale ? "true" : undefined };
      if (!(await this.assertReadableWorld(guardQuery, reply))) return reply;

      try {
        const started = await this.agent.startVideoRecording({
          fps: body.fps,
          bitsPerSecond: body.bitsPerSecond,
          maxDurationMs: body.maxDurationMs,
          isPure: body.isPure,
          width: body.width ?? VIDEO_DEFAULT_WIDTH,
          height: body.height ?? VIDEO_DEFAULT_HEIGHT,
          deviceScaleFactor: body.scale,
        });
        return { ok: true, ...started };
      } catch (e) {
        if (e instanceof CaptureViewportError) {
          reply.code(400);
          return { ok: false, error: e.message };
        }
        // A take already running is a conflict the caller can act on, not a
        // daemon fault: say so with the running take's age.
        reply.code(409);
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    });

    this.server.post<{ Body: { label?: string } }>(
      "/video/stop",
      async (req, reply) => {
        const label = sanitizeFileLabel(req.body?.label ?? "clip");
        try {
          const recording = await this.agent.stopVideoRecording(
            ensureCaptureDir(),
            `agent-video-${label}-${Date.now()}`,
          );
          return { ok: true, ...recording };
        } catch (e) {
          if (this.agent.recordingForMs() === null) {
            reply.code(409);
            return {
              ok: false,
              error: e instanceof Error ? e.message : String(e),
            };
          }
          throw e;
        }
      },
    );

    this.server.get("/video/status", async () => this.agent.videoStatus());
  }

  private registerCameraRoutes(): void {
    const subjectAim = {
      offset: vec3Schema.optional(),
      aimY: z.number().optional(),
    };
    const aimSchema = z.union([
      z.object({ point: vec3Schema }),
      z.object({ entityId: z.string(), ...subjectAim }),
      z.object({ kind: z.string(), ...subjectAim }),
    ]);
    const shotSchema = z.object({
      keyframes: z
        .array(
          z.object({
            atMs: z.number().min(0),
            position: vec3Schema,
            aim: aimSchema,
            fov: z.number().min(30).max(150).optional(),
          }),
        )
        .min(2),
      easing: z.enum(["linear", "in", "out", "inOut", "sine"]).optional(),
      isLinear: z.boolean().optional(),
    });

    this.server.post("/camera/shot", async (req, reply) => {
      const parsed = shotSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        reply.code(400);
        return { ok: false, error: parsed.error.flatten() };
      }
      if (!(await this.assertReadableWorld({}, reply))) return reply;

      try {
        return { ok: true, ...(await this.agent.startCameraShot(parsed.data)) };
      } catch (e) {
        // A malformed shot (keyframes out of order, first not at zero) is the
        // caller's mistake, not a page fault: say which, with the reason.
        reply.code(400);
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    });

    this.server.post("/camera/stop", async () => ({
      ok: true,
      ...(await this.agent.stopCameraShot()),
    }));

    this.server.get("/camera/status", async () =>
      this.agent.cameraShotStatus(),
    );
  }

  private registerReconnectRoute(): void {
    const reconnectBodySchema = z
      .object({
        isResetting: z.boolean().optional(),
      })
      .nullish();

    this.server.post("/reconnect", async (req, reply) => {
      const parsed = reconnectBodySchema.safeParse(req.body ?? null);
      if (!parsed.success) {
        reply.code(400);
        return { ok: false, error: parsed.error.flatten() };
      }
      if (parsed.data?.isResetting) {
        console.log("[agent-daemon] manual /reconnect with reset requested");
        await this.resetPage("reset");
        return { ok: true, action: "reset" };
      }
      let connection: ConnectionSnapshot | null = null;
      try {
        connection = await this.agent.connection();
      } catch (e) {
        console.log(
          "[agent-daemon] manual /reconnect: bridge unreachable, resetting page:",
          e instanceof Error ? e.message : e,
        );
        await this.resetPage("reset");
        return { ok: true, action: "reset", reason: "bridge unreachable" };
      }
      if (isLiveConnection(connection)) {
        return { ok: true, action: "none", connection };
      }
      if (connection.isClientOutdated) {
        console.log(
          "[agent-daemon] manual /reconnect: client build outdated, resetting page",
        );
        await this.resetPage("reset");
        return { ok: true, action: "reset", reason: "client outdated" };
      }
      const isTriggered = await this.agent.reconnectInPage();
      console.log(
        `[agent-daemon] manual /reconnect: in-page reconnect ${
          isTriggered ? "triggered" : "reported nothing to do"
        }`,
      );
      return {
        ok: true,
        action: isTriggered ? "reconnect-requested" : "none",
        connection,
      };
    });
  }

  /** The page's capture caveats; a failed read is a caveat of its own, never
   * a clean bill. */
  private async readCaptureCaveats(): Promise<CaptureCaveat[]> {
    try {
      return await this.agent.captureCaveats();
    } catch (error) {
      return [
        {
          code: "unread",
          message: `could not read what this frame shows: ${error instanceof Error ? error.message : String(error)}`,
        },
      ];
    }
  }

  private registerScreenshotRoute(
    routePath: string,
    isAlwaysPure: boolean,
  ): void {
    this.server.get<{
      Querystring: {
        pure?: string;
        hand?: string;
        width?: string;
        height?: string;
        scale?: string;
        allowStale?: string;
      };
    }>(routePath, async (req, reply) => {
      if (!(await this.assertReadableWorld(req.query, reply))) return reply;
      const isPure =
        isAlwaysPure || req.query.pure === "true" || req.query.pure === "1";
      const isIncludingArm =
        req.query.hand === "true" || req.query.hand === "1";
      try {
        const requested = parseCaptureViewportQuery(req.query);
        const caveats = await this.readCaptureCaveats();
        const buffer = await this.agent.screenshot({
          isPure,
          isIncludingArm,
          ...requested,
        });
        if (caveats.length > 0) {
          console.warn(
            `[agent-daemon] ${routePath} captured a frame that misleads: ${caveats.map((c) => c.message).join("; ")}`,
          );
        }
        reply.header(
          CAPTURE_CAVEATS_HEADER,
          JSON.stringify(caveats).replace(/[^\x20-\x7e]/g, "?"),
        );
        reply.header("content-type", "image/png");
        return buffer;
      } catch (e) {
        if (e instanceof CaptureViewportError) {
          reply.code(400);
          return { ok: false, error: e.message };
        }
        throw e;
      }
    });
  }

  /**
   * One server method, failed out loud when the server answers that it did
   * nothing: no handler in this world, or turned down. The thrown
   * `MethodOutcomeError` reaches the caller as a 422.
   */
  private async callMethod(method: string, payload: unknown): Promise<unknown> {
    const result = await this.agent.call(method, payload);
    try {
      assertMethodRan(method, result);
    } catch (error) {
      console.log(
        `[agent-daemon] ${new Date().toISOString()} ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
    return result;
  }

  /**
   * The host's fill method, read back until every voxel holds its block.
   * A sent call is not a landed one: the core drops a page that stops
   * draining its socket, and calls it had not read yet go with it, while
   * the page reports them sent. Lost sends go out again; what never lands
   * fails the act and is named in the report and the log.
   */
  private async fill(
    action: Extract<z.infer<typeof actSchema>, { type: "fill" }>,
  ): Promise<unknown> {
    const method = action.method ?? DEFAULT_ARENA_METHODS.fill;
    const boxes = action.fills as FillBox[];
    const dispatch = async (
      name: string,
      payload: unknown,
    ): Promise<CommandDispatch> => {
      try {
        return (await this.callMethod(name, payload)) as CommandDispatch;
      } catch (error) {
        if (isPageUnavailable(error)) {
          throw new FillPageUnavailableError(describeError(error));
        }
        throw error;
      }
    };
    const send = (box: FillBox) => dispatch(method, box);
    const { batchMethod } = action;
    const sendBatch =
      batchMethod && boxes.length > 1
        ? (fills: FillBox[]) => dispatch(batchMethod, { fills })
        : undefined;
    if (action.isVerifying === false) {
      const sends: CommandDispatch[] = [];
      if (sendBatch) sends.push(await sendBatch(boxes));
      else for (const box of boxes) sends.push(await send(box));
      return { isVerified: false, sends };
    }
    const volume = boxes.reduce((sum, box) => sum + boxVolume(box), 0);
    if (volume > MAX_FILL_LANDING_VOLUME) {
      throw new Error(
        `a fill of ${volume} voxels is past the ${MAX_FILL_LANDING_VOLUME} this daemon reads back; ` +
          `split it, or send it unverified`,
      );
    }
    const report = await landFill(
      boxes,
      {
        send,
        sendBatch,
        census: async (censusBoxes) => {
          try {
            return await this.agent.voxelCensus(censusBoxes);
          } catch (error) {
            if (isPageUnavailable(error)) {
              throw new FillPageUnavailableError(describeError(error));
            }
            throw error;
          }
        },
        connection: () => this.freshness.lastConnection,
        now: () => Date.now(),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      },
      {
        ...DEFAULT_FILL_LANDING,
        timeoutMs: action.timeoutMs ?? fillLandingTimeoutMs(volume),
        maxSends: action.maxSends ?? DEFAULT_FILL_LANDING.maxSends,
        confirmedStallMs: action.confirmedStallMs,
      },
    );
    const resent = report.boxes.some((box) => box.sends.length > 1);
    if (report.status !== "landed" || resent) {
      console.log(
        `[agent-daemon] ${new Date().toISOString()} ${method} ${report.status}: ${report.message}${
          report.status === "landed"
            ? ` (sends: ${report.boxes
                .flatMap((box) => box.sends.map((s) => s.reason))
                .join(", ")})`
            : ""
        }`,
      );
    }
    if (report.status === "missing") throw new FillLandingError(report);
    return report;
  }

  private async executeAction(
    action: z.infer<typeof actSchema>,
  ): Promise<unknown> {
    // Counted from the start: a rejoin noticed while this command is still
    // running must not put an older position back over it.
    const isMoveCommand = MOVING_ACTIONS.has(action.type);
    if (isMoveCommand) {
      this.lastMoveCommandAt = Date.now();
      this.moveCommandsInFlight += 1;
    }
    let result: unknown;
    try {
      result = await this.runAction(action);
    } finally {
      if (isMoveCommand) this.moveCommandsInFlight -= 1;
    }
    // Flying and the view radius cannot be read back from the page, so the
    // commands that set them are what a restore replays.
    if (action.type === "set-flying" || action.type === "set-render-radius") {
      this.poseIntent = mergePoseIntent(
        this.poseIntent,
        action.type === "set-flying"
          ? { isFlying: action.isFlying }
          : { renderRadius: (result as { renderRadius: number }).renderRadius },
      );
      if (this.pose) this.pose = { ...this.pose, ...this.poseIntent };
    } else if (POSE_CHANGING_ACTIONS.has(action.type)) {
      await this.notePoseCommand();
    }
    return result;
  }

  private async runAction(action: z.infer<typeof actSchema>): Promise<unknown> {
    switch (action.type) {
      case "chat":
        return this.agent.chat(action.text);
      case "teleport": {
        await this.agent.teleport(action.pos, {
          isEnsuringChunks: action.isEnsuringChunks,
        });
        if (action.isSettling) {
          return { teleported: true, settle: await this.agent.settle() };
        }
        return { teleported: true };
      }
      case "face":
        await this.agent.face(action.input);
        return { faced: true };
      case "walk":
        await this.agent.walk(action.direction, {
          durationMs: action.durationMs,
          isSprinting: action.isSprinting,
          isJumping: action.isJumping,
        });
        return { walked: true };
      case "walk-to":
        await this.agent.walkTo(action.target, {
          tolerance: action.tolerance,
          timeoutMs: action.timeoutMs,
          isSprinting: action.isSprinting,
        });
        return { arrived: true };
      case "view": {
        await this.agent.view({
          from: action.from,
          face: action.face,
          isEnsuringChunks: action.isEnsuringChunks,
        });
        if (action.isSettling) {
          return { viewed: true, settle: await this.agent.settle() };
        }
        return { viewed: true };
      }
      case "follow":
        return this.agent.follow(action.target, {
          distance: action.distance,
          heightOffset: action.heightOffset,
          relativeBearing: action.relativeBearing,
        });
      case "unfollow":
        await this.agent.unfollow();
        return { unfollowed: true };
      case "set-flying":
        await this.agent.setFlying(action.isFlying);
        return { flying: action.isFlying };
      case "set-render-radius":
        return {
          renderRadius: await this.agent.setRenderRadius(action.radius),
        };
      case "set-fog-distance":
        return {
          fogDistance: await this.agent.setFogDistance(action.blocks),
        };
      case "call":
        return this.callMethod(action.method, action.payload);
      case "fill":
        return this.fill(action);
      case "read-voxels":
        return { boxes: await this.agent.voxelContents(action.boxes) };
      case "lose-calls": {
        const remaining = await this.agent.loseCalls(
          action.method,
          action.count,
        );
        console.log(
          `[agent-daemon] ${new Date().toISOString()} ${
            remaining > 0
              ? `the page will swallow the next ${remaining} ${action.method} call(s) on purpose, as a dropped socket does`
              : `the page swallows no ${action.method} calls any more`
          }`,
        );
        return { method: action.method, remaining };
      }
      case "break-voxel":
        return this.agent.breakVoxel(action.pos);
      case "place-voxel":
        return this.agent.placeVoxel(action.pos, action.block);
      case "select-hotbar":
        await this.agent.selectHotbar(action.slot);
        return { selectedSlot: action.slot };
      case "interact":
        return this.agent.interact(
          action.button ?? "right",
          action.holdMs,
          action.isShift,
        );
      case "wait":
        await new Promise((r) => setTimeout(r, action.ms));
        return { waited: action.ms };
      case "wait-for-chunks":
        await this.agent.waitForChunks(
          action.pos,
          action.radius ?? 2,
          action.timeoutMs ?? 10_000,
        );
        return { loaded: true };
    }
  }
}
