import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import puppeteer, { Browser, Page } from "puppeteer";

import { signInThrough } from "./auth-url";
import type {
  AgentEventMap,
  AgentEventName,
  BlockInfo,
  CameraShot,
  CameraShotStatus,
  CaptureCaveat,
  ChatMsgIn,
  ChunkCoord,
  ChunkSnapshot,
  ChunkState,
  CommandDispatch,
  CommandResult,
  ConnectionSnapshot,
  DrawThrottleStatus,
  EntitySnapshot,
  FaceInput,
  FollowOptions,
  FollowStatus,
  FollowTarget,
  FrameRateMeasurement,
  FrameRateMeasurementOptions,
  MemoryTrend,
  MeshTransferBenchmarkRequest,
  MeshTransferBenchmarkResult,
  MeshTransferStatus,
  PaintSettleReport,
  PeerSnapshot,
  RaycastHit,
  Snapshot,
  Vec3,
  VideoRecordingRequest,
  VideoRecordingResult,
  VideoRecordingStarted,
  VideoRecordingStatus,
  ViewOptions,
  VoxelCensus,
  VoxelCensusBox,
  VoxelContents,
  VoxelContentsBox,
  WalkDirection,
  WalkOptions,
  WalkToOptions,
  BlockAnimationsSnapshot,
  RenderStats,
  TextureCensus,
  TextureFillResult,
  WorldMemoryCounters,
  YawPitch,
} from "./bridge";
import {
  DEFAULT_MOUNT_SELECTOR,
  agentBrowserFlag,
  agentPidFile,
  clearAgentPidFile,
  reapStaleAgentBrowser,
  recordAgentBrowser,
  spawnBrowserWatchdog,
} from "./browser-lifecycle";
import { describeLaunchError, lowPriorityBrowser } from "./browser-priority";
import { agentCacheDir } from "./cache-dir";
import {
  CaptureViewport,
  RequestedCaptureViewport,
  expectedBackingSize,
  resolveCaptureViewport,
} from "./capture-viewport";
import {
  ClientUpdateMode,
  ClientUpdateState,
  clientUpdateGuardSource,
  resolveClientUpdateMode,
  resolveHmrUrlPatterns,
} from "./client-updates";
import { composeClientUrl } from "./client-url";
import { assertUncappedWindow } from "./frame-rate-guard";
import { AgentHealth, AgentWorldHealth, evaluateAgentHealth } from "./health";
import {
  DEFAULT_NAVIGATION_RETRY_MS,
  PageUnavailableError,
  openPage,
  resolveNavigationRetryMs,
  type PageUnavailable,
} from "./page-availability";
import { takePageBootstrap, type PageBootstrap } from "./page-bootstrap";
import {
  createAgentPerfTraceId,
  isAgentPerfLogging,
  logAgentPerf,
  writeClientPerfLine,
} from "./perf";
import type { PoseSample } from "./pose-memory";
import {
  CpuProfile,
  ProfileSummary,
  SamplingHeapProfile,
  summarizeProfile,
} from "./profile-summary";

export type AgentLaunchOptions = {
  url: string;
  world: string;
  name?: string;
  isHeadless?: boolean;
  port?: number;
  agentSecret?: string;
  waitReadyTimeoutMs?: number;
  /**
   * Visited before joining the world so the response can set session
   * cookies (e.g. a dev-login endpoint), letting the agent run as an
   * authenticated user with admin-only commands available. An answer other
   * than 2xx (or 304) rejects the launch with an AuthUrlError, browser
   * closed, instead of joining without the account.
   */
  authUrl?: string;
  /**
   * How long a client page that answers like a server mid-restart (5xx, a
   * refused connection) is retried before the launch gives up; a 404 gives
   * up at once (page-availability.ts). Defaults to AGENT_NAVIGATION_RETRY_MS.
   */
  navigationRetryMs?: number;
};

export type ScreenshotOptions = {
  /**
   * When true, the client hides all HUD overlays (nametags, sprite texts,
   * health bars, block highlight), renders one frame, and returns only the
   * WebGL canvas instead of the full page.
   */
  isPure?: boolean;
  /**
   * When true, composite the first-person arm/held item. `/sc` and pure
   * captures leave it off; pass this (or `?hand=true`) for a viewmodel shot.
   */
  isIncludingArm?: boolean;
  /**
   * Optional capture-only viewport width in CSS pixels. When any of width,
   * height, or deviceScaleFactor is set, the page is temporarily resized for
   * this one capture and restored afterwards. This keeps join/load running at
   * the lightweight default viewport: heavy worlds under software WebGL stall
   * (and can drop the websocket) when the whole session renders at 4K, so
   * high resolution is paid for only during the capture itself.
   */
  width?: number;
  /** Optional capture-only viewport height in CSS pixels. */
  height?: number;
  /**
   * Optional capture-only device scale factor. The canvas backing store ends
   * up at width*deviceScaleFactor x height*deviceScaleFactor, e.g.
   * 2560x1440 at 1.5 yields a 3840x2160 (4K) capture.
   */
  deviceScaleFactor?: number;
};

export type FrameRateReport = FrameRateMeasurement & {
  viewport: CaptureViewport;
};

export type VideoRecordingOptions = VideoRecordingRequest &
  RequestedCaptureViewport;

export type VideoRecordingStartReport = VideoRecordingStarted & {
  viewport: CaptureViewport;
};

/**
 * The V8 heap of every isolate in the page's renderer: the page itself and
 * each worker, summed and per worker pool (workers named `pool-N`).
 */
export type IsolateHeaps = {
  /** The page plus every worker found, read or not. */
  count: number;
  unreadWorkers: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
  pageHeapTotalBytes: number;
  pools: Record<
    string,
    { workers: number; heapUsedBytes: number; heapTotalBytes: number }
  >;
};

type HeapUsage = { usedSize: number; totalSize: number };

export type VideoRecordingFile = VideoRecordingResult & {
  path: string;
  viewport: CaptureViewport;
};

const DEFAULT_DAEMON_PORT = 4099;
const BROWSER_CLOSE_TIMEOUT_MS = 1500;
const ENTITY_ACCESS_TIMEOUT_MS = 5000;
const CAPTURE_RESIZE_PAINT_TIMEOUT_MS = 15_000;
const HEALTH_SNAPSHOT_TIMEOUT_MS = 3_000;
// Quick reads and fire-and-forget actions: generous against normal jank but
// far short of "the harness killed the CLI". Override per daemon with
// AGENT_PAGE_TIMEOUT_MS.
const DEFAULT_PAGE_CALL_TIMEOUT_MS = 10_000;
// Rendering plus PNG encode under software WebGL is the slowest page call
// that is still healthy, so captures get their own ceiling.
const CAPTURE_PAGE_CALL_TIMEOUT_MS = 30_000;
// How long a launch (or reset) waits for the client to finish initializing
// and install `window.__agent__`. The bridge lands only after asset load and
// world init, which on a saturated box (several sessions, a core rebuild)
// takes minutes, not seconds — and a daemon that dies here can report
// nothing at all. `AGENT_READY_TIMEOUT_MS` raises it for that machine.
const DEFAULT_READY_TIMEOUT_MS = 60_000;
// Puppeteer's stock CDP protocol timeout; kept as the floor so nothing gets
// stricter than upstream when the ready wait is left at its default.
const DEFAULT_PROTOCOL_TIMEOUT_MS = 180_000;
// Read a finished take out of the page in slices: the whole clip in one
// evaluate result is a payload with no upper bound, and base64 inflates it by
// a third on the way across.
const VIDEO_CHUNK_BYTES = 4 * 1024 * 1024;
// Headroom added on top of a page-side operation's own bound (walk duration,
// chunk-wait timeout, ...) before the daemon declares the page stalled.
const PAGE_CALL_GRACE_MS = 5_000;
// The in-page chunk wait inside teleport/view uses this fixed bound (see
// bridge teleport); the page timeout must outlast it.
const ENSURE_CHUNKS_PAGE_WAIT_MS = 15_000;
const MESH_BENCHMARK_PAGE_TIMEOUT_MS = 180_000;
const DEFAULT_SETTLE_TIMEOUT_MS = 10_000;
// Suggested client retry delay after a 503 for a stalled page call.
const PAGE_STALL_RETRY_AFTER_MS = 2_000;

/**
 * A page call either exceeded its timeout or was refused because an earlier
 * identical call already timed out and is still pending in the page.
 * Promise.race cannot cancel a puppeteer evaluate, so stacking retries onto a
 * blocked main thread only deepens the wedge; the daemon maps this error to
 * HTTP 503 with `retryAfterMs`.
 */
export class PageStallError extends Error {
  constructor(
    public readonly call: string,
    public readonly retryAfterMs: number,
    message: string,
  ) {
    super(message);
    this.name = "PageStallError";
  }
}

function positiveEnvNumber(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

// The bridge wait grows with machine load. Under a saturated box (several
// agent sessions, a cargo build, the dev client recompiling) the client's
// join legitimately takes minutes, and a fixed 60s made every start under
// load a false "died while starting". An explicit AGENT_READY_TIMEOUT_MS is
// taken literally; the default scales by load-per-core, capped so a runaway
// load average cannot turn the wait into an hour.
export const READY_TIMEOUT_MAX_LOAD_FACTOR = 6;

export function loadFactor(
  loadAverage = os.loadavg()[0],
  cpuCount = os.cpus().length,
): number {
  if (!Number.isFinite(loadAverage) || cpuCount <= 0) return 1;
  return Math.min(
    READY_TIMEOUT_MAX_LOAD_FACTOR,
    Math.max(1, loadAverage / cpuCount),
  );
}

export function resolveReadyTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
  factor = loadFactor(),
): { timeoutMs: number; isScaled: boolean; factor: number } {
  const explicit = Number(env.AGENT_READY_TIMEOUT_MS);
  if (Number.isFinite(explicit) && explicit > 0) {
    return { timeoutMs: explicit, isScaled: false, factor: 1 };
  }
  return {
    timeoutMs: Math.round(DEFAULT_READY_TIMEOUT_MS * factor),
    isScaled: factor > 1,
    factor,
  };
}

// A page error's stack can embed the mesh worker's base64-inlined wasm (a
// multi-megabyte `data:application/wasm;base64,...` frame per line); one
// trap wrote megabytes, and a session that trapped repeatedly grew its log
// past 2 GB. Enough of a line to act on is kept; the rest is counted.
export const MAX_LOG_LINE_CHARS = 4_000;

export function truncateLogText(
  text: string,
  maxChars = MAX_LOG_LINE_CHARS,
): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)} …[truncated ${text.length - maxChars} chars]`;
}

/**
 * Extra Chromium switches from `AGENT_CHROME_ARGS`, whitespace-separated.
 * The measurement escape hatch: `--disable-gpu-vsync --disable-frame-rate-limit`
 * uncaps the frame rate so `fps` reports the frame the GPU actually takes
 * instead of the display's refresh. Only well-formed switches pass, so a
 * typo here can never keep the browser from launching. V8's own flags go in
 * `AGENT_JS_FLAGS` (`--trace-gc-nvp --trace-gc-verbose`): `--js-flags` is one
 * switch with a space-separated value, which the split cannot carry.
 */
function extraChromeArgs(): string[] {
  const raw = process.env.AGENT_CHROME_ARGS ?? "";
  const args = raw
    .split(/\s+/)
    .filter((arg) => /^--[a-z0-9][a-z0-9-]*(=[^\s]*)?$/i.test(arg));
  const dropped = raw.split(/\s+/).filter((a) => a !== "" && !args.includes(a));
  if (dropped.length > 0) {
    console.warn(
      `[voxelize-agent] ignoring malformed AGENT_CHROME_ARGS entries: ${dropped.join(" ")}`,
    );
  }
  const jsFlags = process.env.AGENT_JS_FLAGS?.trim();
  if (jsFlags) {
    args.push(`--js-flags=${jsFlags}`);
  }
  if (args.length > 0) {
    console.log(`[voxelize-agent] extra chrome args: ${args.join(" ")}`);
  }
  return args;
}

/**
 * Where a port's browser profile lives, or null for a throwaway temp
 * profile. `AGENT_PROFILE_DIR` names the parent directory (default
 * `profiles` under {@link agentCacheDir}); `AGENT_EPHEMERAL_PROFILE=1` opts
 * back into a fresh profile per launch (cold-cache measurements, e.g.
 * join-timing from scratch).
 */
export function agentProfileDir(
  port: number,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (
    env.AGENT_EPHEMERAL_PROFILE === "1" ||
    env.AGENT_EPHEMERAL_PROFILE === "true"
  ) {
    return null;
  }
  const base =
    env.AGENT_PROFILE_DIR && env.AGENT_PROFILE_DIR.trim() !== ""
      ? env.AGENT_PROFILE_DIR
      : path.join(agentCacheDir(env), "profiles");
  return path.join(base, `port-${port}`);
}

/** `video/mp4;codecs=avc1.42E01E` -> `mp4`. */
function containerExtension(mimeType: string): string {
  const subtype = mimeType.split(";")[0]?.split("/")[1];
  if (subtype === undefined || subtype === "") {
    throw new Error(`cannot name a file for mime type "${mimeType}"`);
  }
  return subtype;
}

/**
 * A give-up on navigation timeouts alone: nothing answered with a status
 * and nothing refused the load, so the browser is still loading the page.
 */
function isStillLoading(report: PageUnavailable): boolean {
  return (
    report.isTransient &&
    report.status === null &&
    /timeout/i.test(report.error ?? "")
  );
}

export class Agent {
  private browser: Browser;
  private page: Page;
  private targetUrl = "";
  /** The launch's page-load retry budget, kept for later navigations. */
  private navigationRetryMs = DEFAULT_NAVIGATION_RETRY_MS;
  /** Read once: a session holds or follows hot updates for its whole life. */
  readonly clientUpdateMode: ClientUpdateMode = resolveClientUpdateMode();
  /**
   * Extra page console prefixes worth keeping in the session log
   * (AGENT_PAGE_LOG_PREFIXES, comma-separated), on top of the agent's own
   * and error/warning output.
   */
  private readonly pageLogPrefixes: string[] = (
    process.env.AGENT_PAGE_LOG_PREFIXES ?? ""
  )
    .split(",")
    .map((prefix) => prefix.trim())
    .filter((prefix) => prefix.length > 0);
  private readonly pidFile: string;
  private eventListeners: Map<AgentEventName, Set<(data: unknown) => void>> =
    new Map();
  private chatLog: ChatMsgIn[] = [];
  private isClosing = false;
  private isBridgeReady = false;
  private watchdogPidValue: number | undefined;
  private bridgeError: string | null = null;
  private unexpectedDisconnectReason: string | null = null;
  private disconnectListeners = new Set<(reason: string) => void>();
  /**
   * Labels of page calls that exceeded their timeout and whose evaluate is
   * still pending in the page, keyed to the start time of the stalled call.
   * New calls with the same label are refused until the stalled one settles.
   */
  private stalledPageCalls = new Map<string, number>();
  /**
   * A take in flight, holding the viewport to put back when it ends. Kept on
   * the daemon rather than only in the page so a second start is refused with
   * the first one's age instead of quietly replacing it.
   */
  private activeRecording: {
    startedAt: number;
    previousViewport: CaptureViewport | null;
  } | null = null;
  private readonly defaultPageTimeoutMs = positiveEnvNumber(
    "AGENT_PAGE_TIMEOUT_MS",
    DEFAULT_PAGE_CALL_TIMEOUT_MS,
  );
  public readyPromise: Promise<void>;

  /** The world the page is on now; see `worldName`. */
  private currentWorld: string;

  private constructor(
    browser: Browser,
    page: Page,
    readyPromise: Promise<void>,
    pidFile: string,
    worldName: string,
    /** In-game display name (`agentName` query param the client joined with). */
    public readonly name: string,
    private readonly pageBootstrap?: PageBootstrap,
  ) {
    this.browser = browser;
    this.page = page;
    this.readyPromise = readyPromise;
    this.pidFile = pidFile;
    this.currentWorld = worldName;
  }

  /**
   * The world the page is on now: the one it launched in until the page
   * reports another (`observeWorld`, fed by the daemon's connection watch),
   * so a session moved to another world says so everywhere it is listed.
   */
  get worldName(): string {
    return this.currentWorld;
  }

  /**
   * The page says which world it is on. A change also moves the URL a page
   * reset reopens to the page's own, so a reset after a world switch
   * reloads the world the agent is in, not the one it launched in. Returns
   * whether the world changed.
   */
  observeWorld(world: string | null | undefined): boolean {
    if (!world || world === this.currentWorld) return false;
    const from = this.currentWorld;
    this.currentWorld = world;
    const url = this.page.url();
    if (/^https?:/.test(url)) this.targetUrl = url;
    console.log(
      `[voxelize-agent] world ${from} -> ${world}; a page reset now reopens ${this.targetUrl}`,
    );
    return true;
  }

  /** The address the page is showing. */
  pageUrl(): string {
    return this.page.url();
  }

  static async launch(options: AgentLaunchOptions): Promise<Agent> {
    const pageBootstrap = takePageBootstrap(options.url);
    const readyTimeout = resolveReadyTimeoutMs();
    const {
      url,
      world,
      name = "agent",
      isHeadless = true,
      waitReadyTimeoutMs = readyTimeout.timeoutMs,
      port = DEFAULT_DAEMON_PORT,
      authUrl,
      navigationRetryMs = resolveNavigationRetryMs(process.env),
    } = options;
    if (options.waitReadyTimeoutMs === undefined && readyTimeout.isScaled) {
      console.log(
        `[voxelize-agent] bridge wait ${Math.round(waitReadyTimeoutMs / 1000)}s: default scaled x${readyTimeout.factor.toFixed(1)} for load ${os.loadavg()[0].toFixed(0)} on ${os.cpus().length} cores`,
      );
    }

    const pidFile = agentPidFile(port);
    reapStaleAgentBrowser(pidFile, port);

    const launchOptions = {
      headless: isHeadless,
      // Fatal renderer aborts (V8 OOM, mojo errors, sandbox CHECKs) only
      // surface on Chromium's stderr; dumpio pipes it into the daemon log so
      // a dead tab always leaves its reason behind.
      // Chromium can echo a page error before our log redaction runs.
      dumpio: !pageBootstrap,
      // A CDP call against a page whose main thread is starved for minutes
      // (the same saturated-box case AGENT_READY_TIMEOUT_MS exists for)
      // otherwise fails on puppeteer's own 180s protocol ceiling before the
      // bridge wait gets to run its course.
      protocolTimeout: Math.max(
        DEFAULT_PROTOCOL_TIMEOUT_MS,
        waitReadyTimeoutMs + DEFAULT_PAGE_CALL_TIMEOUT_MS,
      ),
      args: [
        // The agent's own mark: the watchdog and every reaper know this
        // browser by it, whichever Chrome runs (browser-lifecycle.ts).
        agentBrowserFlag(port),
        // macOS sandboxes without setup; Linux hosts here (root, containers,
        // cloud VMs) have no usable sandbox and Chrome refuses to start there.
        ...(process.platform === "linux"
          ? ["--no-sandbox", "--disable-setuid-sandbox"]
          : []),
        "--disable-dev-shm-usage",
        // The game draws with WebGPU; WebGL 2 is the renderer's fallback
        // where no adapter comes up (a GPU-less cloud VM).
        "--enable-unsafe-webgpu",
        ...(process.platform === "linux"
          ? ["--enable-features=Vulkan", "--use-angle=vulkan"]
          : []),
        "--enable-webgl",
        "--ignore-gpu-blocklist",
        // ERROR and FATAL only. Chromium's INFO level mirrors every console
        // message to stderr, duplicating what attachPageLogging already
        // records through CDP, plus per-packet socket chatter; one session
        // log reached 3.2 GB that way.
        "--enable-logging=stderr",
        "--log-level=2",
        // A headless session has no listener: its game audio only kept the
        // host's audio mixer busy (about one core with a few sessions up).
        // In-page WebAudio still runs; AGENT_AUDIO=1 plays it out.
        ...(process.env.AGENT_AUDIO === "1" ? [] : ["--mute-audio"]),
        ...extraChromeArgs(),
      ],
      defaultViewport: {
        width: positiveEnvNumber("AGENT_VIEWPORT_WIDTH", 1280),
        height: positiveEnvNumber("AGENT_VIEWPORT_HEIGHT", 720),
        deviceScaleFactor: positiveEnvNumber("AGENT_VIEWPORT_SCALE", 1),
      },
    };

    // The browser runs below the server and the player's browser. Like the
    // profile below, it is a nicety: a wrapped launch that fails falls back
    // to a plain one rather than costing the session.
    const priority = lowPriorityBrowser(await puppeteer.executablePath());
    console.log(
      `[voxelize-agent] browser priority: ${priority?.tier ?? "default"}`,
    );
    const launch = async (
      options: typeof launchOptions & { userDataDir?: string },
    ) => {
      if (!priority) return puppeteer.launch(options);
      try {
        return await puppeteer.launch({
          ...options,
          executablePath: priority.executablePath,
        });
      } catch (error) {
        console.error(
          `[voxelize-agent] low-priority browser launch failed (${describeLaunchError(
            error,
          )}); launching at default priority`,
        );
        return puppeteer.launch(options);
      }
    };

    // The profile persists per port so the client's IndexedDB creature
    // texture store (and its HTTP cache) survive from one session to the
    // next: a fresh temp profile made every join re-bake the whole roster.
    // A profile that will not open is wiped and retried once — a warm cache
    // is a nicety, a session that cannot start is a defect.
    const profileDir = agentProfileDir(port);
    let browser: Browser;
    if (profileDir === null) {
      browser = await launch(launchOptions);
    } else {
      fs.mkdirSync(profileDir, { recursive: true });
      try {
        browser = await launch({
          ...launchOptions,
          userDataDir: profileDir,
        });
      } catch (error) {
        console.error(
          `[voxelize-agent] chromium refused the persistent profile at ${profileDir} (${
            error instanceof Error
              ? error.message.split("\n")[0]
              : String(error)
          }); wiping it and retrying with a fresh one`,
        );
        fs.rmSync(profileDir, { recursive: true, force: true });
        fs.mkdirSync(profileDir, { recursive: true });
        browser = await launch({
          ...launchOptions,
          userDataDir: profileDir,
        });
      }
    }
    recordAgentBrowser(pidFile, browser.process()?.pid);
    // Guards the SIGKILL/crash path: signal handlers and exit hooks below
    // cover clean shutdowns, but only this outlives the daemon process itself.
    const watchdogPid = spawnBrowserWatchdog({
      daemonPid: process.pid,
      browserPid: browser.process()?.pid,
      port,
    });

    const page = await browser.newPage();

    // Agent browsers run in ephemeral profiles, but a stale Chrome process can
    // still race a new daemon and reuse the same generated client ID. Seed a
    // deterministic per-daemon identity before any app script executes so two
    // agent ports can join the same world safely (monitor + marketing camera).
    await page.evaluateOnNewDocument((agentPort) => {
      localStorage.setItem("VOXELIZE-playerId", `agent-${agentPort}`);
    }, port);

    const agent = new Agent(
      browser,
      page,
      Promise.resolve(),
      pidFile,
      world,
      name,
      pageBootstrap,
    );
    agent.watchdogPidValue = watchdogPid;
    browser.on("disconnected", () => agent.handleBrowserDisconnected());
    agent.attachPageLogging(page);
    await agent.installClientUpdateGuard(page);
    await agent.installChatCapture();

    // Registered on every navigation (dev-server reloads included), so the
    // control surface survives hot reloads without a daemon restart.
    await page.evaluateOnNewDocument(() => {
      window.__agentRequired__ = () => {
        const bridge = window.__agent__;
        if (!bridge) throw new Error("Agent bridge is not installed");
        return bridge;
      };
    });

    try {
      if (authUrl) {
        const status = await signInThrough(page, authUrl);
        console.log(
          `[voxelize-agent] visited auth url: ${authUrl} (answered ${status})`,
        );
      }
      await pageBootstrap?.install(page);
    } catch (error) {
      // Nothing else would close this browser: the daemon registers its
      // exit hooks only once launch returns.
      await agent.close();
      throw error;
    }

    // Visual tests of held items opt into rendering the first-person arm,
    // which agent screenshots otherwise omit (see client agent mode).
    const targetUrl = composeClientUrl(url, world, {
      agentName: name,
      isCapture: process.env.AGENT_CAPTURE_MODE === "true",
      isArmVisible: process.env.AGENT_ARM_VISIBLE === "true",
    });
    agent.targetUrl = targetUrl;
    agent.navigationRetryMs = navigationRetryMs;

    await agent.openClientPage(targetUrl, navigationRetryMs);

    const ready = Agent.waitForBridge(page, waitReadyTimeoutMs);

    agent.trackReadyPromise(ready);
    return agent;
  }

  /**
   * Open the client page under page-availability's rule. One that cannot
   * load closes this browser before the error reaches the daemon: nothing
   * else would (the daemon registers its exit hooks only once launch
   * returns), and a session that can never mount must not hold one.
   */
  private async openClientPage(url: string, retryMs: number): Promise<void> {
    try {
      await this.loadPage(url, retryMs);
    } catch (error) {
      if (error instanceof PageUnavailableError) {
        const pid = this.browserPid();
        await this.close();
        console.log(
          `[voxelize-agent] closed browser pid=${pid ?? "?"}: its page cannot load, so the session ends instead of waiting for a bridge`,
        );
      }
      throw error;
    }
  }

  /**
   * Navigate this tab to `url` under page-availability's rule: a load that
   * may pass on its own (a navigation timeout while a dev server compiles
   * the route, a 5xx, a refused connection) is tried again within
   * `retryMs`; one that cannot throws PageUnavailableError.
   */
  private async loadPage(url: string, retryMs: number): Promise<void> {
    await openPage(
      async () => {
        const response = await this.page.goto(url, {
          waitUntil: "domcontentloaded",
        });
        return response === null
          ? null
          : { status: response.status(), statusText: response.statusText() };
      },
      { url, retryMs },
    );
  }

  private trackReadyPromise(ready: Promise<void>): void {
    this.readyPromise = ready;
    this.isBridgeReady = false;
    this.bridgeError = null;
    ready.then(
      () => {
        if (this.readyPromise === ready) this.isBridgeReady = true;
      },
      (error: Error) => {
        if (this.readyPromise === ready) this.bridgeError = error.message;
      },
    );
  }

  private handleBrowserDisconnected(): void {
    // Expected during close()/killBrowserSync(); anything else means the
    // browser process died or the DevTools connection dropped underneath a
    // still-running daemon, which supervisors must be able to observe.
    if (this.isClosing) return;
    const reason =
      "browser disconnected unexpectedly (process died or connection lost)";
    this.unexpectedDisconnectReason = reason;
    console.error(`[voxelize-agent] ${reason}`);
    for (const cb of this.disconnectListeners) {
      try {
        cb(reason);
      } catch (e) {
        console.error("[voxelize-agent] disconnect listener error:", e);
      }
    }
  }

  onUnexpectedDisconnect(cb: (reason: string) => void): () => void {
    this.disconnectListeners.add(cb);
    return () => {
      this.disconnectListeners.delete(cb);
    };
  }

  private static async waitForBridge(
    page: Page,
    waitReadyTimeoutMs: number,
  ): Promise<void> {
    try {
      await page.waitForFunction(() => Boolean(window.__agent__), {
        timeout: waitReadyTimeoutMs,
      });
      await page.evaluate(() => {
        window.__agentRequired__ = () => {
          const agent = window.__agent__;
          if (!agent) throw new Error("Agent bridge is not installed");
          return agent;
        };
        return window
          .__agentRequired__()
          .ready.then(() => undefined)
          .catch((e: unknown) => {
            throw e instanceof Error ? e : new Error(String(e));
          });
      });
    } catch (error) {
      const snapshot = await page.evaluate(() => ({
        url: window.location.href,
        hasAgent: Boolean(window.__agent__),
        canvasCount: document.querySelectorAll("canvas").length,
        crossOriginIsolated:
          typeof crossOriginIsolated !== "undefined" && crossOriginIsolated,
      }));

      const hint =
        snapshot.url.includes("127.0.0.1") && !snapshot.hasAgent
          ? " In dev, use --url http://localhost:3000 (127.0.0.1 is blocked by CORS unless the server was restarted with 127.0.0.1 origins)."
          : "";

      throw new Error(
        `Timed out after ${waitReadyTimeoutMs}ms waiting for window.__agent__ ` +
          `(hasAgent=${snapshot.hasAgent}, canvasCount=${snapshot.canvasCount}, ` +
          `url=${snapshot.url}).${hint}`,
        { cause: error },
      );
    }
  }

  async ready(): Promise<void> {
    return this.readyPromise;
  }

  /** Labels of page calls that timed out and have not settled yet. */
  stalledPageCallLabels(): string[] {
    return [...this.stalledPageCalls.keys()];
  }

  /** How long a take has been open, or null when the shutter is closed. */
  recordingForMs(): number | null {
    return this.activeRecording === null
      ? null
      : Date.now() - this.activeRecording.startedAt;
  }

  /**
   * Run one page call under a deadline. Every route that touches the page
   * goes through here so a stalled page main thread (bulk remesh under
   * software WebGL) turns into a named, typed error instead of an await that
   * never returns. A losing evaluate keeps running in the page — nothing can
   * cancel it — so while it is pending, further calls with the same label
   * fail fast instead of piling more work onto the blocked thread.
   */
  private async withPageTimeout<T>(
    label: string,
    timeoutMs: number,
    task: () => Promise<T>,
  ): Promise<T> {
    const stalledSince = this.stalledPageCalls.get(label);
    if (stalledSince !== undefined) {
      throw new PageStallError(
        label,
        PAGE_STALL_RETRY_AFTER_MS,
        `page call "${label}" started ${
          Date.now() - stalledSince
        }ms ago, timed out, and still has not settled; ` +
          `refusing to stack another onto a blocked page. Retry in ~${PAGE_STALL_RETRY_AFTER_MS}ms, ` +
          `or POST /reset to reload the page.`,
      );
    }

    const startedAt = Date.now();
    const taskPromise = task();
    void taskPromise
      .catch(() => undefined)
      .finally(() => {
        if (this.stalledPageCalls.get(label) === startedAt) {
          this.stalledPageCalls.delete(label);
        }
      });

    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        taskPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            this.stalledPageCalls.set(label, startedAt);
            reject(
              new PageStallError(
                label,
                PAGE_STALL_RETRY_AFTER_MS,
                `page call "${label}" timed out after ${timeoutMs}ms; the page main thread is likely stalled ` +
                  `(bulk remesh under software WebGL is the usual cause). The call may still finish in the page; ` +
                  `further "${label}" calls are refused until it settles.`,
              ),
            );
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Reload the page and wait for the bridge to reinstall. Recovers from
   * dropped websockets (server rebuilds) and wedged pages without cycling
   * the daemon process or its port. If the renderer itself died (detached
   * main frame), a brand-new page is opened at the same URL instead.
   */
  async reset(
    waitReadyTimeoutMs = resolveReadyTimeoutMs().timeoutMs,
  ): Promise<void> {
    try {
      await this.page.reload({ waitUntil: "domcontentloaded" });
    } catch (error) {
      console.error(
        "[voxelize-agent] reload failed, replacing page:",
        error instanceof Error ? error.message : error,
      );
      const stale = this.page;
      const page = await this.browser.newPage();
      await this.pageBootstrap?.install(page);
      this.attachPageLogging(page);
      await this.installClientUpdateGuard(page);
      this.page = page;
      await this.installChatCapture();
      await page.evaluateOnNewDocument(() => {
        window.__agentRequired__ = () => {
          const bridge = window.__agent__;
          if (!bridge) throw new Error("Agent bridge is not installed");
          return bridge;
        };
      });
      await page.goto(this.targetUrl, { waitUntil: "domcontentloaded" });
      try {
        await stale.close();
      } catch {
        // renderer already gone
      }
    }
    const ready = Agent.waitForBridge(this.page, waitReadyTimeoutMs);
    this.trackReadyPromise(ready);
    await ready;
  }

  /**
   * Hold dev-server hot updates back from this page (client-updates.ts).
   * A nicety like the priority wrapper: if it cannot be installed the page
   * follows the dev server as it always did, and the log says so.
   */
  private async installClientUpdateGuard(page: Page): Promise<void> {
    if (this.clientUpdateMode === "live") {
      console.log(
        "[voxelize-agent] client updates: live (dev-server hot updates apply to this page)",
      );
      return;
    }
    const patterns = resolveHmrUrlPatterns();
    try {
      await page.evaluateOnNewDocument(clientUpdateGuardSource(patterns));
      console.log(
        `[voxelize-agent] client updates: hold (hot updates on ${patterns.join(", ")} are held; the page keeps the code it loaded until a reload)`,
      );
    } catch (error) {
      console.error(
        `[voxelize-agent] could not install the client-update guard (${
          error instanceof Error ? error.message : String(error)
        }); this page will follow dev-server hot updates`,
      );
    }
  }

  /** The loaded document and the hot updates held back from it; no bridge needed. */
  async pageDocument(): Promise<{
    documentId: number;
    url: string;
    title: string;
    clientUpdates: ClientUpdateState | null;
    /** The client rendered its mount element or installed the bridge. */
    isMounted: boolean;
  }> {
    const mountSelector =
      process.env.AGENT_MOUNT_SELECTOR || DEFAULT_MOUNT_SELECTOR;
    return this.withPageTimeout("pageDocument", this.defaultPageTimeoutMs, () =>
      this.page.evaluate(
        (selector) => ({
          documentId: performance.timeOrigin,
          url: window.location.href,
          title: document.title,
          clientUpdates: window.__agentClientUpdates__ ?? null,
          isMounted:
            Boolean(window.__agent__) ||
            document.querySelector(selector) !== null,
        }),
        mountSelector,
      ),
    );
  }

  /**
   * Position, facing, and the join they were read from (document, bridge,
   * world), in one call.
   */
  async poseSample(): Promise<PoseSample> {
    return this.withPageTimeout("poseSample", this.defaultPageTimeoutMs, () =>
      this.page.evaluate(() => {
        const bridge = window.__agentRequired__();
        const facing = bridge.facing();
        const connection = bridge.connection();
        return {
          position: bridge.position(),
          facing: { yaw: facing.yaw, pitch: facing.pitch },
          documentId: performance.timeOrigin,
          joinSerial: connection.joinSerial ?? null,
          joinGeneration: connection.joinGeneration ?? null,
          // A host whose connection does not name its world still names it
          // in the snapshot (the costlier read, so only then).
          world: connection.world ?? bridge.snapshot().world ?? null,
        };
      }),
    );
  }

  /**
   * Open another page in this tab (a world switch by navigation) and wait
   * for its bridge. The load is retried the way the launch's is (the same
   * budget); a page the client answers with an error status, or that cannot
   * load at all, throws PageUnavailableError without waiting out the bridge
   * timeout. Unlike the launch's, a page that cannot load leaves the browser
   * up: the session is still standing in some world.
   */
  async navigateTo(
    url: string,
    waitReadyTimeoutMs = resolveReadyTimeoutMs().timeoutMs,
  ): Promise<void> {
    try {
      await this.loadPage(url, this.navigationRetryMs);
    } catch (error) {
      // Out of retries on navigation timeouts alone (a dev server still
      // compiling the route): the last load is still going, so its bridge
      // is waited for like any other instead of failing a page that lands.
      if (
        !(error instanceof PageUnavailableError) ||
        !isStillLoading(error.report)
      ) {
        throw error;
      }
      console.log(
        `[voxelize-agent] ${error.message}; the last load is still going, so its bridge is waited for anyway`,
      );
    }
    this.targetUrl = url;
    const ready = Agent.waitForBridge(this.page, waitReadyTimeoutMs);
    this.trackReadyPromise(ready);
    await ready;
  }

  /**
   * Ask the page's host to switch worlds in place (`AgentBridge.switchWorld`),
   * awaiting its answer. False when the bridge has no in-page switch, or the
   * host declined or could not (a host may log why to the page console).
   */
  async switchWorldInPage(world: string): Promise<boolean> {
    return this.withPageTimeout("switchWorld", this.defaultPageTimeoutMs, () =>
      this.page.evaluate(async (name) => {
        const bridge = window.__agent__;
        if (!bridge || typeof bridge.switchWorld !== "function") return false;
        return Boolean(await bridge.switchWorld(name));
      }, world),
    );
  }

  /** Reload without waiting for the bridge, for pages that may never install one. */
  async reloadDocument(): Promise<void> {
    await this.page.reload({ waitUntil: "domcontentloaded" });
    this.trackReadyPromise(
      Agent.waitForBridge(this.page, resolveReadyTimeoutMs().timeoutMs),
    );
  }

  private attachPageLogging(page: Page): void {
    const redact = (text: string) => this.pageBootstrap?.redact(text) ?? text;
    page.on("console", (msg) => {
      const type = msg.type();
      let text = redact(msg.text());
      if (text.startsWith("[PERF] ")) {
        writeClientPerfLine(text);
        console.log(text);
        return;
      }
      if (type === "error" || type === "warn") {
        // console.error args arrive as JSHandles whose text collapses to
        // "JSHandle@error"; the remote object description carries the real
        // message and stack, which is what makes page failures actionable.
        if (text.includes("JSHandle@")) {
          const descriptions = msg
            .args()
            .map((arg) => arg.remoteObject().description ?? "")
            .filter((description) => description.length > 0);
          if (descriptions.length > 0) {
            text = redact(descriptions.join(" "));
          }
        }
        console.error(`[agent-page] ${type}:`, truncateLogText(text));
        return;
      }
      if (
        text.startsWith("[agent") ||
        text.startsWith("[NETWORK]") ||
        text.includes("GAMETEST") ||
        this.pageLogPrefixes.some((prefix) => text.startsWith(prefix))
      ) {
        console.log(`[agent-page]`, truncateLogText(text));
      }
    });
    page.on("pageerror", (err) => {
      console.error(
        "[agent-page-error]",
        truncateLogText(
          redact(err instanceof Error ? err.message : String(err)),
        ),
      );
    });
  }

  async close(): Promise<void> {
    this.isClosing = true;
    const proc = this.browser.process();
    try {
      await Promise.race([
        this.browser.close(),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("browser close timed out")),
            BROWSER_CLOSE_TIMEOUT_MS,
          ),
        ),
      ]);
    } catch {
      try {
        proc?.kill("SIGKILL");
      } catch {
        // already gone
      }
    } finally {
      clearAgentPidFile(this.pidFile);
    }
  }

  browserPid(): number | undefined {
    return this.browser.process()?.pid ?? undefined;
  }

  watchdogPid(): number | undefined {
    return this.watchdogPidValue;
  }

  killBrowserSync(): void {
    this.isClosing = true;
    try {
      this.browser.process()?.kill("SIGKILL");
    } catch {
      // already gone
    }
    clearAgentPidFile(this.pidFile);
  }

  async chat(text: string): Promise<CommandResult> {
    return this.withPageTimeout("chat", this.defaultPageTimeoutMs, () =>
      this.page.evaluate((t) => window.__agentRequired__().chat(t), text),
    );
  }

  async teleport(
    pos: Vec3,
    opts?: { isEnsuringChunks?: boolean },
  ): Promise<void> {
    const timeoutMs = opts?.isEnsuringChunks
      ? ENSURE_CHUNKS_PAGE_WAIT_MS + PAGE_CALL_GRACE_MS
      : this.defaultPageTimeoutMs;
    await this.withPageTimeout("teleport", timeoutMs, () =>
      this.page.evaluate(
        (p, o) => window.__agentRequired__().teleport(p, o),
        pos,
        opts ?? {},
      ),
    );
  }

  async face(input: FaceInput): Promise<void> {
    await this.withPageTimeout("face", this.defaultPageTimeoutMs, () =>
      this.page.evaluate((i) => window.__agentRequired__().face(i), input),
    );
  }

  async walk(direction: WalkDirection, opts?: WalkOptions): Promise<void> {
    // The page-side walk holds keys for its whole duration by design; only
    // time beyond that duration indicates a stall.
    const timeoutMs = (opts?.durationMs ?? 1000) + PAGE_CALL_GRACE_MS;
    await this.withPageTimeout("walk", timeoutMs, () =>
      this.page.evaluate(
        (d, o) => window.__agentRequired__().walk(d, o),
        direction,
        opts ?? {},
      ),
    );
  }

  async walkTo(target: Vec3, opts?: WalkToOptions): Promise<void> {
    const timeoutMs = (opts?.timeoutMs ?? 10_000) + PAGE_CALL_GRACE_MS;
    await this.withPageTimeout("walkTo", timeoutMs, () =>
      this.page.evaluate(
        (t, o) => window.__agentRequired__().walkTo(t, o),
        target,
        opts ?? {},
      ),
    );
  }

  async view(opts: ViewOptions): Promise<void> {
    const timeoutMs = opts.isEnsuringChunks
      ? ENSURE_CHUNKS_PAGE_WAIT_MS + PAGE_CALL_GRACE_MS
      : this.defaultPageTimeoutMs;
    await this.withPageTimeout("view", timeoutMs, () =>
      this.page.evaluate((o) => window.__agentRequired__().view(o), opts),
    );
  }

  async follow(
    target: FollowTarget,
    opts?: FollowOptions,
  ): Promise<FollowStatus> {
    return this.withPageTimeout("follow", this.defaultPageTimeoutMs, () =>
      this.page.evaluate(
        (t, o) => window.__agentRequired__().follow(t, o),
        target,
        opts ?? {},
      ),
    );
  }

  async unfollow(): Promise<void> {
    await this.withPageTimeout("unfollow", this.defaultPageTimeoutMs, () =>
      this.page.evaluate(() => window.__agentRequired__().unfollow()),
    );
  }

  async following(): Promise<FollowStatus | null> {
    return this.withPageTimeout("following", this.defaultPageTimeoutMs, () =>
      this.page.evaluate(() => window.__agentRequired__().following()),
    );
  }

  async setFlying(isFlying: boolean): Promise<void> {
    await this.withPageTimeout("setFlying", this.defaultPageTimeoutMs, () =>
      this.page.evaluate(
        (f) => window.__agentRequired__().setFlying(f),
        isFlying,
      ),
    );
  }

  async setRenderRadius(radius: number): Promise<number> {
    return this.withPageTimeout(
      "setRenderRadius",
      this.defaultPageTimeoutMs,
      () =>
        this.page.evaluate(
          (r) => window.__agentRequired__().setRenderRadius(r),
          radius,
        ),
    );
  }

  async setFogDistance(blocks: number | null): Promise<number | null> {
    return this.withPageTimeout(
      "setFogDistance",
      this.defaultPageTimeoutMs,
      () =>
        this.page.evaluate(
          (b) => window.__agentRequired__().setFogDistance(b),
          blocks,
        ),
    );
  }

  async call(method: string, payload: unknown): Promise<unknown> {
    return this.withPageTimeout("call", this.defaultPageTimeoutMs, () =>
      this.page.evaluate(
        (m, p) => window.__agentRequired__().call(m, p),
        method,
        payload,
      ),
    );
  }

  async breakVoxel(pos: Vec3): Promise<
    {
      beforeId: number;
      afterId: number;
    } & CommandDispatch
  > {
    return this.withPageTimeout("breakVoxel", this.defaultPageTimeoutMs, () =>
      this.page.evaluate((p) => window.__agentRequired__().breakVoxel(p), pos),
    );
  }

  async placeVoxel(
    pos: Vec3,
    block: string | number,
  ): Promise<{ beforeId: number; afterId: number; blockId: number }> {
    return this.withPageTimeout("placeVoxel", this.defaultPageTimeoutMs, () =>
      this.page.evaluate(
        (p, b) => window.__agentRequired__().placeVoxel(p, b),
        pos,
        block,
      ),
    );
  }

  async selectHotbar(slot: number): Promise<void> {
    if (!Number.isInteger(slot) || slot < 0 || slot > 8) {
      throw new Error("selectHotbar slot must be an integer from 0 to 8");
    }
    await this.withPageTimeout("selectHotbar", this.defaultPageTimeoutMs, () =>
      this.page.evaluate(
        (index) => window.__agentRequired__().selectHotbar(index),
        slot,
      ),
    );
  }

  async interact(
    button: "left" | "right" = "right",
    holdMs = 0,
    isShift = false,
  ): Promise<{
    button: "left" | "right";
    target: Vec3 | null;
    block: string | null;
  }> {
    if (!Number.isFinite(holdMs) || holdMs < 0 || holdMs > 15_000) {
      throw new Error("interact holdMs must be between 0 and 15000");
    }
    return this.withPageTimeout(
      "interact",
      Math.max(this.defaultPageTimeoutMs, holdMs + PAGE_CALL_GRACE_MS),
      () =>
        this.page.evaluate(
          (b, ms, shift) => window.__agentRequired__().interact(b, ms, shift),
          button,
          holdMs,
          isShift,
        ),
    );
  }

  async lightAt(pos: Vec3): Promise<{
    sunlight: number;
    red: number;
    green: number;
    blue: number;
    voxelId: number;
    worldTime: number;
    sunlightIntensity: number;
    clusteredLights: number;
  }> {
    return this.withPageTimeout("lightAt", this.defaultPageTimeoutMs, () =>
      this.page.evaluate((p) => window.__agentRequired__().lightAt(p), pos),
    );
  }

  async connection(): Promise<ConnectionSnapshot> {
    return this.withPageTimeout("connection", this.defaultPageTimeoutMs, () =>
      this.page.evaluate(() => window.__agentRequired__().connection()),
    );
  }

  /**
   * Ask the in-page network layer to reconnect immediately. Returns false
   * when there is nothing to do (already connected, or the client build was
   * terminally rejected — that case needs a page reset instead).
   */
  async reconnectInPage(): Promise<boolean> {
    return this.withPageTimeout("reconnectNow", this.defaultPageTimeoutMs, () =>
      this.page.evaluate(() => window.__agentRequired__().reconnectNow()),
    );
  }

  /**
   * Wait until the world is paint-ready: pipeline queues drained plus two
   * quiet frames. A timeout reports `isSettled: false` rather than throwing,
   * because a slightly-unsettled capture beats no capture.
   */
  async settle(
    timeoutMs = DEFAULT_SETTLE_TIMEOUT_MS,
  ): Promise<PaintSettleReport> {
    return this.withPageTimeout(
      "waitForPaint",
      timeoutMs + PAGE_CALL_GRACE_MS,
      () =>
        this.page.evaluate(
          (t) =>
            window.__agentRequired__().chunks.waitForPaint({ timeoutMs: t }),
          timeoutMs,
        ),
    );
  }

  async meshTransferStatus(): Promise<MeshTransferStatus> {
    return this.withPageTimeout(
      "meshTransferStatus",
      this.defaultPageTimeoutMs,
      () =>
        this.page.evaluate(() =>
          window.__agentRequired__().meshTransferStatus(),
        ),
    );
  }

  async meshTransferConfigure(
    mode: "auto" | "transfer" | "shared",
  ): Promise<MeshTransferStatus> {
    return this.withPageTimeout(
      "meshTransferConfigure",
      this.defaultPageTimeoutMs,
      () =>
        this.page.evaluate(
          (m) => window.__agentRequired__().meshTransferConfigure(m),
          mode,
        ),
    );
  }

  async meshTransferBenchmark(
    opts: MeshTransferBenchmarkRequest = {},
  ): Promise<MeshTransferBenchmarkResult> {
    return this.withPageTimeout(
      "meshTransferBenchmark",
      MESH_BENCHMARK_PAGE_TIMEOUT_MS,
      () =>
        this.page.evaluate(
          (o) => window.__agentRequired__().meshTransferBenchmark(o),
          opts,
        ),
    );
  }

  /**
   * JS heap size (CDP metrics) plus the world's pipeline queue counters.
   * The memory dashboard for update-flood OOM hunts: sample it while mass
   * terrain edits stream in and watch which stage balloons.
   */
  async memoryStatus(): Promise<{
    heapUsedBytes: number;
    heapTotalBytes: number;
    counters: WorldMemoryCounters;
    /** The debug bar's sampler: heap floor and leak trend. Null where the
     * client has no debug UI or the browser exposes no heap counters. */
    trend: MemoryTrend | null;
    /** Every isolate's V8 heap: the page's and each worker's. */
    isolates: IsolateHeaps;
  }> {
    const metrics = await this.withPageTimeout(
      "pageMetrics",
      this.defaultPageTimeoutMs,
      () => this.page.metrics(),
    );
    const counters = await this.withPageTimeout(
      "memoryCounters",
      this.defaultPageTimeoutMs,
      () =>
        this.page.evaluate(() => window.__agentRequired__().memoryCounters()),
    );
    // Older bridges predate the method; a missing trend is reported as null,
    // never as a failed read of the counters that are there.
    const trend = await this.withPageTimeout(
      "memoryTrend",
      this.defaultPageTimeoutMs,
      () =>
        this.page.evaluate(() => {
          const bridge = window.__agentRequired__();
          return typeof bridge.memoryTrend === "function"
            ? bridge.memoryTrend()
            : null;
        }),
    );
    return {
      heapUsedBytes: metrics.JSHeapUsedSize ?? 0,
      heapTotalBytes: metrics.JSHeapTotalSize ?? 0,
      counters,
      trend,
      isolates: await this.withPageTimeout(
        "isolateHeaps",
        this.defaultPageTimeoutMs,
        () => this.isolateHeaps(),
      ),
    };
  }

  /**
   * The V8 heap of the page and of every worker it runs, read over each
   * one's own DevTools session. Every isolate in a renderer allocates from
   * one shared pointer-compression cage, so the renderer dies when their sum
   * reaches it, while the page alone reads small and `performance.memory`
   * sees no worker at all. A worker that cannot be read is counted as
   * unread, never as an empty heap.
   */
  async isolateHeaps(): Promise<IsolateHeaps> {
    const client = await this.page.createCDPSession();
    try {
      const page = (await client.send("Runtime.getHeapUsage")) as HeapUsage;
      const pools: IsolateHeaps["pools"] = {};
      let workerTotalBytes = 0;
      let workerUsedBytes = 0;
      let unreadWorkers = 0;
      const workers = this.page.workers();
      await Promise.all(
        workers.map(async (worker) => {
          try {
            const [usage, named] = await Promise.all([
              worker.client.send("Runtime.getHeapUsage") as Promise<HeapUsage>,
              worker.client.send("Runtime.evaluate", {
                expression: "self.name",
                returnByValue: true,
              }) as Promise<{ result: { value?: unknown } }>,
            ]);
            const name =
              typeof named.result.value === "string" && named.result.value
                ? named.result.value.replace(/-\d+$/, "")
                : "(unnamed)";
            const pool = (pools[name] ??= {
              workers: 0,
              heapUsedBytes: 0,
              heapTotalBytes: 0,
            });
            pool.workers += 1;
            pool.heapUsedBytes += usage.usedSize;
            pool.heapTotalBytes += usage.totalSize;
            workerUsedBytes += usage.usedSize;
            workerTotalBytes += usage.totalSize;
          } catch {
            unreadWorkers += 1;
          }
        }),
      );
      return {
        count: 1 + workers.length,
        unreadWorkers,
        heapUsedBytes: page.usedSize + workerUsedBytes,
        heapTotalBytes: page.totalSize + workerTotalBytes,
        pageHeapTotalBytes: page.totalSize,
        pools,
      };
    } finally {
      await client.detach().catch(() => {});
    }
  }

  /**
   * Renderer and scene-graph load for the current frame. Read it alongside
   * {@link measureFrameRate}: the FPS says a frame is slow, this says whether
   * the renderer is drawing too much or the scene graph is simply too wide.
   */
  async renderStats(): Promise<RenderStats> {
    return this.page.evaluate(() => window.__agentRequired__().renderStats());
  }

  /**
   * Cap (or lift) how often the page draws. Resolves after the next drawn
   * frame, so a capture that follows a lift never sees a stale frame. A
   * client without the bridge method reports `isSupported: false` and is
   * left alone.
   */
  async setDrawThrottle(
    intervalMs: number | null,
  ): Promise<DrawThrottleStatus> {
    return this.withPageTimeout(
      "setDrawThrottle",
      this.defaultPageTimeoutMs,
      () =>
        this.page.evaluate((ms) => {
          const bridge = window.__agentRequired__();
          if (typeof bridge.setDrawThrottle !== "function") {
            return { intervalMs: null, isSupported: false };
          }
          return bridge.setDrawThrottle(ms);
        }, intervalMs),
    );
  }

  /**
   * Every animated voxel the world tracks and the pose it shows right now.
   * The check behind "did the door swing or cut": a voxel that changed
   * state reports `isMoving` until its swing has run its course.
   */
  async blockAnimations(): Promise<BlockAnimationsSnapshot> {
    return this.withPageTimeout(
      "blockAnimations",
      this.defaultPageTimeoutMs,
      () =>
        this.page.evaluate(() => window.__agentRequired__().blockAnimations()),
    );
  }

  /**
   * Every block surface's dress, with the ones not in their own art listed
   * worst first. A census with no `unknown` entries after a load is the
   * "no magenta checker anywhere" assertion.
   */
  async textureCensus(): Promise<TextureCensus> {
    return this.withPageTimeout(
      "textureCensus",
      this.defaultPageTimeoutMs,
      () =>
        this.page.evaluate(() => window.__agentRequired__().textureCensus()),
    );
  }

  /**
   * Dress every surface still on the checker in its default or the world's
   * fallback colour; see the bridge's `fillUnpaintedSurfaces`.
   */
  async fillUnpaintedSurfaces(options?: {
    color?: string;
  }): Promise<TextureFillResult> {
    return this.withPageTimeout(
      "fillUnpaintedSurfaces",
      this.defaultPageTimeoutMs,
      () =>
        this.page.evaluate(
          (opts) => window.__agentRequired__().fillUnpaintedSurfaces(opts),
          options ?? {},
        ),
    );
  }

  async position(): Promise<Vec3> {
    return this.withPageTimeout("position", this.defaultPageTimeoutMs, () =>
      this.page.evaluate(() => window.__agentRequired__().position()),
    );
  }

  async facing(): Promise<YawPitch> {
    return this.withPageTimeout("facing", this.defaultPageTimeoutMs, () =>
      this.page.evaluate(() => window.__agentRequired__().facing()),
    );
  }

  /** What makes a frame captured now mislead (`AgentBridge.captureCaveats`). */
  async captureCaveats(): Promise<CaptureCaveat[]> {
    return this.withPageTimeout(
      "captureCaveats",
      this.defaultPageTimeoutMs,
      () =>
        this.page.evaluate(
          () => window.__agentRequired__().captureCaveats?.() ?? [],
        ),
    );
  }

  async raycast(): Promise<RaycastHit | null> {
    return this.withPageTimeout("raycast", this.defaultPageTimeoutMs, () =>
      this.page.evaluate(() => window.__agentRequired__().raycast()),
    );
  }

  async blockAt(pos: Vec3): Promise<BlockInfo | null> {
    return this.withPageTimeout("blockAt", this.defaultPageTimeoutMs, () =>
      this.page.evaluate((p) => window.__agentRequired__().blockAt(p), pos),
    );
  }

  async loseCalls(method: string, count: number): Promise<number> {
    return this.withPageTimeout("loseCalls", this.defaultPageTimeoutMs, () =>
      this.page.evaluate(
        (m, c) => {
          const bridge = window.__agentRequired__();
          if (!bridge.loseCalls) {
            throw new Error("this page's agent bridge has no loseCalls");
          }
          return bridge.loseCalls(m, c);
        },
        method,
        count,
      ),
    );
  }

  async voxelCensus(boxes: VoxelCensusBox[]): Promise<VoxelCensus[]> {
    return this.withPageTimeout("voxelCensus", this.defaultPageTimeoutMs, () =>
      this.page.evaluate((b) => {
        const bridge = window.__agentRequired__();
        if (!bridge.voxelCensus) {
          throw new Error(
            "this page's agent bridge has no voxelCensus, so a fill cannot be read back; send it unverified",
          );
        }
        return bridge.voxelCensus(b);
      }, boxes),
    );
  }

  /** What each box holds now, as the page sees it. */
  async voxelContents(boxes: VoxelContentsBox[]): Promise<VoxelContents[]> {
    return this.withPageTimeout(
      "voxelContents",
      this.defaultPageTimeoutMs,
      () =>
        this.page.evaluate((b) => {
          const bridge = window.__agentRequired__();
          if (!bridge.voxelContents) {
            throw new Error(
              "this page's agent bridge has no voxelContents, so what a fill replaces cannot be recorded; reload the page onto current client code",
            );
          }
          return bridge.voxelContents(b);
        }, boxes),
    );
  }

  async entitiesNear(
    radius: number,
    requestedTraceId?: string,
  ): Promise<EntitySnapshot[]> {
    const isLogging = isAgentPerfLogging();
    const traceId =
      requestedTraceId ?? (isLogging ? createAgentPerfTraceId() : "");
    if (isLogging) {
      logAgentPerf("entity_bridge_request", this.worldName, {
        traceId,
        radius,
      });
    }

    try {
      const entities = await this.withPageTimeout(
        "entitiesNear",
        ENTITY_ACCESS_TIMEOUT_MS,
        () =>
          this.page.evaluate(
            (r, t) => window.__agentRequired__().entitiesNear(r, t),
            radius,
            traceId,
          ),
      );
      if (isLogging) {
        logAgentPerf("entity_bridge_result", this.worldName, {
          traceId,
          itemCount: entities.length,
          byteSize: JSON.stringify(entities).length,
        });
      }
      return entities;
    } catch (error) {
      if (isLogging) {
        logAgentPerf("entity_bridge_error", this.worldName, {
          traceId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      throw error;
    }
  }

  async peers(): Promise<PeerSnapshot[]> {
    return this.withPageTimeout("peers", this.defaultPageTimeoutMs, () =>
      this.page.evaluate(() => window.__agentRequired__().peers()),
    );
  }

  async snapshot(): Promise<Snapshot> {
    return this.withPageTimeout("snapshot", this.defaultPageTimeoutMs, () =>
      this.page.evaluate(() => window.__agentRequired__().snapshot()),
    );
  }

  async health(): Promise<AgentHealth> {
    const proc = this.browser.process();
    const isBrowserProcessAlive =
      proc === null ? null : proc.exitCode === null && proc.signalCode === null;
    const isBrowserConnected = this.browser.connected;
    const isPageOpen = !this.page.isClosed();

    // Only query the page when the whole transport chain is alive; evaluating
    // against a dead browser would hang or throw instead of reporting.
    let world: AgentWorldHealth = {
      name: this.worldName,
      isReady: null,
      error: null,
    };
    if (
      isBrowserConnected &&
      isPageOpen &&
      this.isBridgeReady &&
      isBrowserProcessAlive !== false
    ) {
      try {
        const snapshot = await this.withPageTimeout(
          "snapshot",
          HEALTH_SNAPSHOT_TIMEOUT_MS,
          () => this.page.evaluate(() => window.__agentRequired__().snapshot()),
        );
        world = {
          name: snapshot.world || this.worldName,
          isReady: snapshot.isReady,
          error: null,
        };
      } catch (error) {
        world = {
          name: this.worldName,
          isReady: null,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }

    return evaluateAgentHealth({
      isBrowserConnected,
      isBrowserProcessAlive,
      browserPid: proc?.pid ?? null,
      isPageOpen,
      isBridgeReady: this.isBridgeReady,
      bridgeError: this.bridgeError,
      unexpectedDisconnectReason: this.unexpectedDisconnectReason,
      world,
    });
  }

  async chunkState(target: Vec3 | ChunkCoord): Promise<ChunkState> {
    return this.withPageTimeout("chunkState", this.defaultPageTimeoutMs, () =>
      this.page.evaluate(
        (t) => window.__agentRequired__().chunks.state(t),
        target as Vec3 | ChunkCoord,
      ),
    );
  }

  async waitForChunks(
    pos: Vec3,
    radius = 2,
    timeoutMs = 10_000,
  ): Promise<void> {
    await this.withPageTimeout(
      "waitForChunks",
      timeoutMs + PAGE_CALL_GRACE_MS,
      () =>
        this.page.evaluate(
          (p, r, t) => window.__agentRequired__().chunks.waitFor(p, r, t),
          pos,
          radius,
          timeoutMs,
        ),
    );
  }

  async loadedChunks(): Promise<ChunkCoord[]> {
    return this.withPageTimeout("loadedChunks", this.defaultPageTimeoutMs, () =>
      this.page.evaluate(() => window.__agentRequired__().chunks.loaded()),
    );
  }

  async pendingChunks(): Promise<ChunkCoord[]> {
    return this.withPageTimeout(
      "pendingChunks",
      this.defaultPageTimeoutMs,
      () =>
        this.page.evaluate(() => window.__agentRequired__().chunks.pending()),
    );
  }

  async chunkList(): Promise<ChunkSnapshot[]> {
    return this.withPageTimeout("chunkList", this.defaultPageTimeoutMs, () =>
      this.page.evaluate(() => window.__agentRequired__().chunks.list()),
    );
  }

  async screenshot(opts: ScreenshotOptions = {}): Promise<Buffer> {
    const currentViewport = this.currentViewport();
    // Throws CaptureViewportError for out-of-range requests; the daemon maps
    // that to an HTTP 400 before the page is touched at all.
    const captureViewport = resolveCaptureViewport(opts, currentViewport);
    if (!captureViewport) {
      return this.captureBuffer(
        opts.isPure === true,
        opts.isIncludingArm === true,
      );
    }

    // Resize only for the duration of this capture. Joining/loading at 4K
    // under software WebGL makes every frame so expensive that heavy worlds
    // (dense builds, large render radii) starve the network/chunk pipeline
    // and the agent stalls or disconnects. Loading at the lightweight default
    // viewport and
    // paying for high resolution only inside this window avoids that.
    await this.setViewportAndAwaitPaint(captureViewport);
    try {
      return await this.captureBuffer(
        opts.isPure === true,
        opts.isIncludingArm === true,
      );
    } finally {
      // Restore even when the capture throws, and wait for the restoration
      // paint too, so the session never keeps running at capture resolution.
      await this.setViewportAndAwaitPaint(currentViewport);
    }
  }

  /**
   * Capture a series of pure frames on a fixed cadence with a single
   * viewport resize for the whole run. Frames are scheduled on an absolute
   * timeline (start + i * intervalMs); when a capture overruns its slot the
   * next one fires immediately and the overrun is reported instead of
   * silently stretching the burst.
   */
  async captureBurst(opts: {
    count: number;
    intervalMs: number;
    width?: number;
    height?: number;
    deviceScaleFactor?: number;
  }): Promise<{
    frames: Buffer[];
    capturedAtMs: number[];
    overrunFrameCount: number;
  }> {
    const currentViewport = this.currentViewport();
    const captureViewport = resolveCaptureViewport(opts, currentViewport);

    const runBurst = async () => {
      const frames: Buffer[] = [];
      const capturedAtMs: number[] = [];
      let overrunFrameCount = 0;
      const startedAt = Date.now();
      for (let index = 0; index < opts.count; index++) {
        const scheduledAt = startedAt + index * opts.intervalMs;
        const waitMs = scheduledAt - Date.now();
        if (waitMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, waitMs));
        } else if (index > 0) {
          overrunFrameCount += 1;
        }
        frames.push(await this.captureBuffer(true));
        capturedAtMs.push(Date.now() - startedAt);
      }
      return { frames, capturedAtMs, overrunFrameCount };
    };

    if (!captureViewport) {
      return runBurst();
    }
    await this.setViewportAndAwaitPaint(captureViewport);
    try {
      return await runBurst();
    } finally {
      await this.setViewportAndAwaitPaint(currentViewport);
    }
  }

  /**
   * Open the shutter and leave it open. Unlike a burst, the page keeps
   * painting at its own rate and encodes as it goes, so the take carries real
   * motion instead of a series of stalls; the caller is free to move the
   * camera, wait on a behaviour, or do nothing at all until it stops.
   *
   * The viewport is locked for the whole take because a canvas that resizes
   * mid-recording produces a clip no player can decode.
   */
  async startVideoRecording(
    opts: VideoRecordingOptions = {},
  ): Promise<VideoRecordingStartReport> {
    if (this.activeRecording !== null) {
      throw new Error(
        `a recording has been running for ${
          Date.now() - this.activeRecording.startedAt
        }ms; stop it before starting another`,
      );
    }
    const currentViewport = this.currentViewport();
    const captureViewport = resolveCaptureViewport(opts, currentViewport);
    if (captureViewport) {
      await this.setViewportAndAwaitPaint(captureViewport);
    }

    try {
      const started = await this.withPageTimeout(
        "startVideo",
        CAPTURE_PAGE_CALL_TIMEOUT_MS,
        () =>
          this.page.evaluate(
            (request) => window.__agentRequired__().startVideo(request),
            {
              fps: opts.fps,
              bitsPerSecond: opts.bitsPerSecond,
              maxDurationMs: opts.maxDurationMs,
              isPure: opts.isPure,
            } satisfies VideoRecordingRequest,
          ),
      );
      this.activeRecording = {
        startedAt: Date.now(),
        previousViewport: captureViewport ? currentViewport : null,
      };
      return { ...started, viewport: captureViewport ?? currentViewport };
    } catch (error) {
      if (captureViewport) {
        await this.setViewportAndAwaitPaint(currentViewport);
      }
      throw error;
    }
  }

  /**
   * Close the shutter and stream the encoded take into `dir`. The container
   * extension comes from what the page actually recorded, never from a guess:
   * an `.mp4` holding WebM bytes plays for nobody and blames the wrong thing.
   * The viewport is restored whatever happens, because a failed stop that left
   * the session at recording resolution would silently change every later
   * capture.
   */
  async stopVideoRecording(
    dir: string,
    basename: string,
  ): Promise<VideoRecordingFile> {
    const active = this.activeRecording;
    if (active === null) {
      throw new Error("no recording is running");
    }
    const viewport = this.currentViewport();
    this.activeRecording = null;

    try {
      const result = await this.withPageTimeout(
        "stopVideo",
        CAPTURE_PAGE_CALL_TIMEOUT_MS,
        () => this.page.evaluate(() => window.__agentRequired__().stopVideo()),
      );

      const filePath = path.join(
        dir,
        `${basename}.${containerExtension(result.mimeType)}`,
      );
      const handle = fs.openSync(filePath, "w");
      try {
        for (
          let offset = 0;
          offset < result.byteLength;
          offset += VIDEO_CHUNK_BYTES
        ) {
          const base64 = await this.withPageTimeout(
            "readVideoChunk",
            CAPTURE_PAGE_CALL_TIMEOUT_MS,
            () =>
              this.page.evaluate(
                (from, length) =>
                  window.__agentRequired__().readVideoChunk(from, length),
                offset,
                VIDEO_CHUNK_BYTES,
              ),
          );
          fs.writeSync(handle, Buffer.from(base64, "base64"));
        }
      } finally {
        fs.closeSync(handle);
      }

      const writtenBytes = fs.statSync(filePath).size;
      if (writtenBytes !== result.byteLength) {
        throw new Error(
          `recording truncated: page reported ${result.byteLength} bytes, wrote ${writtenBytes} to ${filePath}`,
        );
      }
      return { ...result, path: filePath, viewport };
    } finally {
      if (active.previousViewport !== null) {
        await this.setViewportAndAwaitPaint(active.previousViewport);
      }
    }
  }

  async videoStatus(): Promise<VideoRecordingStatus> {
    return this.withPageTimeout("videoStatus", this.defaultPageTimeoutMs, () =>
      this.page.evaluate(() => window.__agentRequired__().videoStatus()),
    );
  }

  /**
   * Arm a keyframed camera move and return immediately — the move itself runs
   * per rendered frame in the page, which is the only place it can run without
   * judder. Poll `cameraShotStatus` for the end.
   */
  async startCameraShot(shot: CameraShot): Promise<CameraShotStatus> {
    return this.withPageTimeout(
      "startCameraShot",
      this.defaultPageTimeoutMs,
      () =>
        this.page.evaluate(
          (spec) => window.__agentRequired__().startCameraShot(spec),
          shot,
        ),
    );
  }

  async stopCameraShot(): Promise<CameraShotStatus> {
    return this.withPageTimeout(
      "stopCameraShot",
      this.defaultPageTimeoutMs,
      () =>
        this.page.evaluate(() => window.__agentRequired__().stopCameraShot()),
    );
  }

  async cameraShotStatus(): Promise<CameraShotStatus> {
    return this.withPageTimeout(
      "cameraShotStatus",
      this.defaultPageTimeoutMs,
      () =>
        this.page.evaluate(() => window.__agentRequired__().cameraShotStatus()),
    );
  }

  private currentViewport(): CaptureViewport {
    const current = this.page.viewport();
    return {
      width: current?.width ?? 1280,
      height: current?.height ?? 720,
      deviceScaleFactor: current?.deviceScaleFactor || 1,
    };
  }

  private async captureBuffer(
    isPure: boolean,
    isIncludingArm = false,
  ): Promise<Buffer> {
    if (isPure) {
      const dataUrl = await this.withPageTimeout(
        "captureFrame",
        CAPTURE_PAGE_CALL_TIMEOUT_MS,
        () =>
          this.page.evaluate(
            (o) => window.__agentRequired__().captureFrame(o),
            {
              isPure: true,
              isIncludingArm,
            },
          ),
      );
      if (!dataUrl) {
        throw new Error(
          "pure screenshot failed: captureFrame returned null (renderer not ready)",
        );
      }
      const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
      return Buffer.from(base64, "base64");
    }
    const result = await this.withPageTimeout(
      "pageScreenshot",
      CAPTURE_PAGE_CALL_TIMEOUT_MS,
      () =>
        this.page.screenshot({
          type: "png",
          fullPage: false,
        }),
    );
    return Buffer.from(result);
  }

  private async setViewportAndAwaitPaint(
    viewport: CaptureViewport,
  ): Promise<void> {
    await this.page.setViewport(viewport);

    // Wait until the app has reacted to the resize and the WebGL canvas
    // backing store reaches the expected size. A 1px tolerance absorbs
    // floor/round differences between renderers. Timing out is downgraded to
    // a warning: a renderer that clamps its pixel ratio would otherwise make
    // captures fail forever, and a slightly-off frame beats no frame.
    const expected = expectedBackingSize(viewport);
    try {
      await this.page.waitForFunction(
        (w, h) => {
          const canvases = Array.from(document.querySelectorAll("canvas"));
          return canvases.some(
            (canvas) =>
              Math.abs(canvas.width - w) <= 1 &&
              Math.abs(canvas.height - h) <= 1,
          );
        },
        { timeout: CAPTURE_RESIZE_PAINT_TIMEOUT_MS, polling: "raf" },
        expected.width,
        expected.height,
      );
    } catch {
      console.warn(
        `[voxelize-agent] canvas did not reach ${expected.width}x${expected.height} ` +
          `within ${CAPTURE_RESIZE_PAINT_TIMEOUT_MS}ms after viewport resize; capturing anyway`,
      );
    }

    // Double requestAnimationFrame guarantees at least one full frame has
    // been rendered and presented at the new backing size before capture.
    await this.withPageTimeout(
      "resizePaint",
      CAPTURE_RESIZE_PAINT_TIMEOUT_MS + PAGE_CALL_GRACE_MS,
      () =>
        this.page.evaluate(
          () =>
            new Promise<void>((resolve) => {
              requestAnimationFrame(() =>
                requestAnimationFrame(() => resolve()),
              );
            }),
        ),
    );
  }

  /**
   * A V8 heap snapshot of the page, streamed straight to `filePath` (a few
   * hundred megabytes for a loaded world; never buffered in the daemon).
   * A full collection runs first so the file holds the live set, not the
   * garbage a collection would have taken. The page's main thread is held
   * for the duration -- ten to twenty seconds on a busy world -- so this is
   * a deliberate act, never something a poll does.
   *
   * The analysis lives outside the daemon (`pnpm heap census|diff|retainers`
   * in the host repo): a census of object counts per class, a diff of two
   * censuses to see what accumulates between them, and the retaining path
   * from the GC root to any instance of a class.
   */
  async heapSnapshot(filePath: string): Promise<{
    path: string;
    bytes: number;
    durationMs: number;
    heapUsedBytes: number;
    heapTotalBytes: number;
  }> {
    const startedAt = performance.now();
    const client = await this.page.createCDPSession();
    const fd = fs.openSync(filePath, "w");
    let bytes = 0;
    const onChunk = (event: { chunk: string }) => {
      bytes += fs.writeSync(fd, event.chunk);
    };
    try {
      await client.send("HeapProfiler.enable");
      await client.send("HeapProfiler.collectGarbage");
      const usage = await client.send("Runtime.getHeapUsage");
      client.on("HeapProfiler.addHeapSnapshotChunk", onChunk);
      // The protocol ceiling, not the page-call one: the page is expected
      // to be unresponsive while V8 walks its heap.
      await client.send("HeapProfiler.takeHeapSnapshot", {
        reportProgress: false,
        captureNumericValue: false,
      });
      return {
        path: filePath,
        bytes,
        durationMs: Math.round(performance.now() - startedAt),
        heapUsedBytes: usage.usedSize,
        heapTotalBytes: usage.totalSize,
      };
    } finally {
      client.off("HeapProfiler.addHeapSnapshotChunk", onChunk);
      fs.closeSync(fd);
      await client.detach().catch(() => {});
    }
  }

  /**
   * Sample the page's main thread for a window and attribute it per function
   * and per rendered frame: V8's CPU profiler at a 200us interval, plus an
   * optional sampling heap profiler that keeps the objects the collector
   * already reclaimed, so allocation churn is measured and not just what
   * happened to be alive at the end. The page keeps running; the profiler
   * costs a few percent while it samples.
   *
   * This is what turns "it feels slower under water" into a number with a
   * function name on it. `watch` is a case-insensitive pattern over the
   * `functionName file:line` labels, so a perf gate can ask for exactly the
   * functions it is about.
   */
  async profile(opts: {
    durationMs?: number;
    isSamplingAllocations?: boolean;
    watch?: string | null;
    top?: number;
  }): Promise<ProfileSummary> {
    const durationMs = opts.durationMs ?? 10_000;
    const watch =
      opts.watch && opts.watch.trim() !== ""
        ? new RegExp(opts.watch, "i")
        : null;
    const client = await this.page.createCDPSession();
    const counterKey = "__voxelizeAgentProfileFrames";
    try {
      await client.send("Profiler.enable");
      await client.send("Profiler.setSamplingInterval", { interval: 200 });
      if (opts.isSamplingAllocations) {
        await client.send("HeapProfiler.enable");
        await client.send("HeapProfiler.startSampling", {
          samplingInterval: 4096,
          includeObjectsCollectedByMajorGC: true,
          includeObjectsCollectedByMinorGC: true,
        });
      }
      // Frames are counted by the page itself: per-frame cost only means
      // something against the frames the page actually ran.
      await this.page.evaluate((key) => {
        const w = window as unknown as Record<string, unknown>;
        const state = { frames: 0, handle: 0 };
        const tick = (): void => {
          state.frames += 1;
          state.handle = requestAnimationFrame(tick);
        };
        state.handle = requestAnimationFrame(tick);
        w[key] = state;
      }, counterKey);
      await client.send("Profiler.start");
      const startedAt = performance.now();
      await new Promise((resolve) => setTimeout(resolve, durationMs));
      const { profile } = await client.send("Profiler.stop");
      const wallMs = performance.now() - startedAt;
      const frames = await this.page.evaluate((key) => {
        const w = window as unknown as Record<string, unknown>;
        const state = w[key] as { frames: number; handle: number } | undefined;
        if (!state) return 0;
        cancelAnimationFrame(state.handle);
        delete w[key];
        return state.frames;
      }, counterKey);
      let heap: SamplingHeapProfile | null = null;
      if (opts.isSamplingAllocations) {
        heap = (await client.send("HeapProfiler.stopSampling"))
          .profile as SamplingHeapProfile;
      }
      return summarizeProfile(profile as CpuProfile, heap, {
        durationMs: Math.round(wallMs),
        frames,
        top: opts.top,
        watch,
      });
    } finally {
      await client.send("Profiler.disable").catch(() => {});
      if (opts.isSamplingAllocations) {
        await client.send("HeapProfiler.disable").catch(() => {});
      }
      await client.detach().catch(() => {});
    }
  }

  async measureFrameRate(
    opts: FrameRateMeasurementOptions & RequestedCaptureViewport = {},
  ): Promise<FrameRateReport> {
    const currentViewport = this.currentViewport();
    // Like screenshot(): an optional viewport override applies only for the
    // duration of the measurement, so FPS can be sampled at a real display
    // resolution without the whole session paying for it.
    const measureViewport = resolveCaptureViewport(opts, currentViewport);
    if (!measureViewport) {
      const measurement = await this.measureFrameRateInPage(opts);
      return { ...measurement, viewport: currentViewport };
    }

    await this.setViewportAndAwaitPaint(measureViewport);
    try {
      const measurement = await this.measureFrameRateInPage(opts);
      return { ...measurement, viewport: measureViewport };
    } finally {
      await this.setViewportAndAwaitPaint(currentViewport);
    }
  }

  private async measureFrameRateInPage(
    opts: FrameRateMeasurementOptions,
  ): Promise<FrameRateMeasurement> {
    const durationMs = opts.durationMs ?? 10_000;
    const warmupMs = opts.warmupMs ?? 1_000;

    const measurement = await this.withPageTimeout(
      "measureFrameRate",
      durationMs + warmupMs + PAGE_CALL_GRACE_MS,
      () => this.evaluateFrameRateMeasurement(durationMs, warmupMs),
    );
    assertUncappedWindow(measurement.drawThrottle, measurement.frameCount);
    return measurement;
  }

  /** The page's own report of its draw cap, not the daemon's bookkeeping. */
  async drawThrottleStatus(): Promise<DrawThrottleStatus> {
    return this.withPageTimeout("drawThrottle", this.defaultPageTimeoutMs, () =>
      this.page.evaluate(() => {
        const bridge = window.__agent__;
        if (typeof bridge?.drawThrottle !== "function") {
          return { intervalMs: null, isSupported: false };
        }
        return bridge.drawThrottle();
      }),
    );
  }

  private evaluateFrameRateMeasurement(
    durationMs: number,
    warmupMs: number,
  ): Promise<FrameRateMeasurement> {
    return this.page.evaluate(
      ({ durationMs: measuredDurationMs, warmupMs: measuredWarmupMs }) =>
        new Promise<FrameRateMeasurement>((resolve) => {
          const frameTimes: number[] = [];
          let warmupStartedAt = 0;
          let measurementStartedAt = 0;
          let lastFrameAt = 0;

          // Every frame of the window, warmup included, asks the page for
          // its cap: one capped frame anywhere refuses the measurement.
          const bridge = window.__agent__;
          const readCap = () =>
            typeof bridge?.drawThrottle === "function"
              ? bridge.drawThrottle()
              : null;
          const firstCap = readCap();
          const draws: FrameRateMeasurement["drawThrottle"] = {
            isReported: firstCap !== null && firstCap.isSupported,
            intervalAtStartMs: firstCap?.intervalMs ?? null,
            intervalAtEndMs: null,
            cappedFrames: 0,
            maxIntervalMs: null,
            drawnFrames: null,
          };
          let drawnAtStart: number | null = null;
          const observeCap = () => {
            const cap = readCap();
            if (cap?.intervalMs != null) {
              draws.cappedFrames += 1;
              draws.maxIntervalMs = Math.max(
                draws.maxIntervalMs ?? 0,
                cap.intervalMs,
              );
            }
            return cap;
          };
          observeCap();

          const percentile = (sorted: number[], value: number): number => {
            if (sorted.length === 0) return 0;
            const index = Math.min(
              sorted.length - 1,
              Math.max(0, Math.floor((sorted.length - 1) * value)),
            );
            return sorted[index] ?? 0;
          };

          const tick = (now: number): void => {
            const cap = observeCap();
            if (warmupStartedAt === 0) {
              warmupStartedAt = now;
              requestAnimationFrame(tick);
              return;
            }

            if (now - warmupStartedAt < measuredWarmupMs) {
              requestAnimationFrame(tick);
              return;
            }

            if (measurementStartedAt === 0) {
              measurementStartedAt = now;
              lastFrameAt = now;
              drawnAtStart = cap?.drawnFrames ?? null;
              requestAnimationFrame(tick);
              return;
            }

            frameTimes.push(now - lastFrameAt);
            lastFrameAt = now;

            if (now - measurementStartedAt < measuredDurationMs) {
              requestAnimationFrame(tick);
              return;
            }

            draws.intervalAtEndMs = cap?.intervalMs ?? null;
            if (drawnAtStart !== null && cap?.drawnFrames != null) {
              draws.drawnFrames = cap.drawnFrames - drawnAtStart;
            }

            const elapsedMs = lastFrameAt - measurementStartedAt;
            const frameCount = frameTimes.length;
            const totalFrameMs = frameTimes.reduce((sum, ms) => sum + ms, 0);
            const avgFrameMs = frameCount > 0 ? totalFrameMs / frameCount : 0;
            const sorted = [...frameTimes].sort((a, b) => a - b);
            const p50FrameMs = percentile(sorted, 0.5);
            const p95FrameMs = percentile(sorted, 0.95);
            const p99FrameMs = percentile(sorted, 0.99);
            const maxFrameMs = sorted[sorted.length - 1] ?? 0;
            const worstCount = Math.max(1, Math.floor(sorted.length / 100));
            const worst = sorted.slice(sorted.length - worstCount);
            const worstMeanMs =
              worst.reduce((sum, ms) => sum + ms, 0) / worst.length;

            resolve({
              durationMs: measuredDurationMs,
              warmupMs: measuredWarmupMs,
              elapsedMs,
              frameCount,
              avgFps: elapsedMs > 0 ? (frameCount * 1000) / elapsedMs : 0,
              p50Fps: p50FrameMs > 0 ? 1000 / p50FrameMs : 0,
              lowFps: p95FrameMs > 0 ? 1000 / p95FrameMs : 0,
              onePercentLowFps: worstMeanMs > 0 ? 1000 / worstMeanMs : 0,
              avgFrameMs,
              p50FrameMs,
              p95FrameMs,
              p99FrameMs,
              maxFrameMs,
              drawThrottle: draws,
            });
          };

          requestAnimationFrame(tick);
        }),
      { durationMs, warmupMs },
    );
  }

  on<E extends AgentEventName>(
    event: E,
    cb: (data: AgentEventMap[E]) => void,
  ): () => void {
    let listeners = this.eventListeners.get(event);
    if (!listeners) {
      listeners = new Set();
      this.eventListeners.set(event, listeners);
    }
    listeners.add(cb as (data: unknown) => void);
    return () => {
      listeners?.delete(cb as (data: unknown) => void);
    };
  }

  chatHistory(sinceMs?: number): ChatMsgIn[] {
    if (sinceMs === undefined) {
      return [...this.chatLog];
    }
    return this.chatLog.filter((m) => m.receivedAt >= sinceMs);
  }

  private async installChatCapture(): Promise<void> {
    await this.page.exposeFunction("__agentPushChat__", (msg: ChatMsgIn) => {
      this.chatLog.push(msg);
      if (this.chatLog.length > 2000) {
        this.chatLog.splice(0, this.chatLog.length - 2000);
      }
      this.dispatch("chat", msg);
      this.maybeEmitGametestFromChat(msg);
    });

    await this.page.exposeFunction(
      "__agentPushEvent__",
      (name: string, payload: unknown) => {
        this.dispatch(name as AgentEventName, payload);
      },
    );

    // Subscribes to every bridge the page installs, not just its first: a
    // host that switches worlds in place installs a new bridge in the same
    // document. The last one is held weakly, so a bridge the host took down
    // is never kept alive (with its whole world) by this watcher.
    await this.page.evaluateOnNewDocument(() => {
      type EventBridge = {
        on: (ev: string, cb: (d: unknown) => void) => void;
      };
      const w = window as unknown as {
        __agent__?: EventBridge;
        __agentPushChat__?: (m: unknown) => void;
        __agentPushEvent__?: (name: string, payload: unknown) => void;
      };
      const forwardedEvents = [
        "chunk-loaded",
        "chunk-unloaded",
        "entity-spawned",
        "entity-despawned",
        "test-result",
        "test-start",
        "tick",
      ];
      const subscribe = (bridge: EventBridge) => {
        const pushChat = w.__agentPushChat__;
        if (pushChat) {
          bridge.on("chat", (msg) => pushChat(msg));
        }
        const pushEvent = w.__agentPushEvent__;
        if (pushEvent) {
          for (const name of forwardedEvents) {
            bridge.on(name, (data) => pushEvent(name, data));
          }
        }
      };
      let subscribed: WeakRef<EventBridge> | null = null;
      const check = () => {
        const bridge = w.__agent__;
        if (bridge && bridge !== subscribed?.deref()) {
          subscribed = new WeakRef(bridge);
          subscribe(bridge);
        }
        setTimeout(check, bridge ? 250 : 50);
      };
      check();
    });
  }

  private dispatch(event: AgentEventName, data: unknown): void {
    const listeners = this.eventListeners.get(event);
    if (!listeners) return;
    for (const cb of listeners) {
      try {
        cb(data);
      } catch (e) {
        console.error(`[agent] listener error for ${event}:`, e);
      }
    }
  }

  private maybeEmitGametestFromChat(msg: ChatMsgIn): void {
    const passRegex = /GAMETEST PASS (\S+) (\d+)ms/;
    const failRegex = /GAMETEST FAIL (\S+) (\d+)ms(?::\s*(.*))?/;
    const startRegex =
      /GAMETEST START (\S+) @ arena (\d+) \((-?\d+), (-?\d+), (-?\d+)\)/;

    const stripColors = (s: string) => s.replace(/\$#[0-9A-Fa-f]{6}\$/g, "");
    const body = stripColors(msg.body);

    const passMatch = body.match(passRegex);
    if (passMatch) {
      this.dispatch("test-result", {
        name: passMatch[1],
        status: "pass",
        elapsedMs: Number(passMatch[2]),
      });
      return;
    }

    const failMatch = body.match(failRegex);
    if (failMatch) {
      this.dispatch("test-result", {
        name: failMatch[1],
        status: "fail",
        elapsedMs: Number(failMatch[2]),
        error: failMatch[3],
      });
      return;
    }

    const startMatch = body.match(startRegex);
    if (startMatch) {
      this.dispatch("test-start", {
        name: startMatch[1],
        arenaIndex: Number(startMatch[2]),
        origin: {
          x: Number(startMatch[3]),
          y: Number(startMatch[4]),
          z: Number(startMatch[5]),
        },
      });
    }
  }
}
