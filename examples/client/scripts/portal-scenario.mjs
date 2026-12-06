// Two players and the test portal (examples/server/worlds/portal_test),
// driven headlessly through the example client:
//
//   1. B walks through into portal-far and stands in front of its frame.
//   2. A, in portal-near, sees B through the opening and hears B's voice
//      through it (Chrome's fake microphone plays a tone).
//   3. A's frame rate with the window in view, and turned away from it.
//   4. A walks through and back, timing how long the world crossed into
//      takes to be drawn around them.
//   5. A walks round to the back of the frame, looks through it, and walks
//      through it from behind and back the same way.
//
// A screenshot is saved at each step. Needs the demo running (server on
// 4000, client on 3000) and a local Chrome:
//
//   node examples/client/scripts/portal-scenario.mjs [--url http://localhost:3000]
//     [--out /tmp/portal-scenario] [--headed] [--chrome <path>]

import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import puppeteer from "puppeteer";

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : process.argv[at + 1];
};
const CLIENT_URL = arg("url", "http://localhost:3000");
const OUT_DIR = arg("out", "/tmp/portal-scenario");
const CHROME = arg(
  "chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
);
const IS_HEADED = process.argv.includes("--headed");

// Every repro input. Both frames are centred on (0.5, 66, -7.5), in the
// middle of their obsidian; the near one faces +z (towards spawn), the far
// one -z. A standing eye is at about 65.6.
const EYE_Y = 65.6;
const FRAME_CENTER = [0.5, 66, -7.5];
const NEAR_VIEW = [0.5, EYE_Y, -1]; // A, six and a half blocks in front of the near frame
const NEAR_SIDE_VIEW = [-3.5, EYE_Y, -3]; // A, off to the side: the view through shifts
const NEAR_BACK_VIEW = [0.5, EYE_Y, -12.5]; // A, five blocks behind the near frame
const PAST_THE_SIDE = 5.5; // x of a walk round the frame rather than through it
const FAR_STAND = [0.5, EYE_Y, -12]; // B, four and a half blocks in front of the far frame
const STEP_SETTLE_MS = 700; // for the server to hear where a player stands before they step
const WARMUP_MS = 3000;
const MEASURE_MS = 8000;
const VIEWPORT = { width: 1280, height: 800 };

const log = (...parts) =>
  console.log(`[scenario ${new Date().toISOString().slice(11, 19)}]`, ...parts);

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: !IS_HEADED,
  args: [
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    "--autoplay-policy=no-user-gesture-required",
    "--enable-unsafe-webgpu",
    `--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
  ],
});

/** A player: a browser context of its own (its own client id), joined to portal-near. */
async function player(name) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  await page.setViewport(VIEWPORT);
  page.on("console", (message) => {
    const text = message.text();
    if (
      message.type() === "error" ||
      message.type() === "warn" ||
      text.includes("[portals]")
    ) {
      log(`${name} ${message.type()}:`, text.slice(0, 300));
    }
  });
  page.on("pageerror", (error) => log(`${name} page error:`, error.message));
  await page.goto(`${CLIENT_URL}/?world=portal-near&automation`, {
    waitUntil: "domcontentloaded",
  });
  await page.waitForFunction(
    () =>
      window.__example__?.world.isInitialized &&
      window.__example__.portals.list.length > 0,
    { timeout: 180_000, polling: 250 },
  );
  const id = await page.evaluate(
    () => window.__example__.network.clientInfo.id,
  );
  log(`${name} joined portal-near as ${id}`);
  return { name, page, id };
}

/** Puts the eye at `at`, looking at `target`. */
const stand = ({ page }, at, target) =>
  page.evaluate(
    (at, target) => {
      const { controls } = window.__example__;
      controls.teleportToExact(...at);
      if (target)
        controls.setDirection(
          target[0] - at[0],
          target[1] - at[1],
          target[2] - at[2],
        );
    },
    at,
    target,
  );

/** Whether the world around the player is drawn, in the world it is in now. */
const waitForWorld = ({ page }, world, timeout = 60_000) =>
  page.waitForFunction(
    (world) => {
      const { network, world: w, controls } = window.__example__;
      const [x, , z] = controls.object.position.toArray();
      const size = w.options.chunkSize;
      return (
        network.world === world &&
        !network.waitingForInit &&
        w.isAreaMeshed(Math.floor(x / size), Math.floor(z / size), 1)
      );
    },
    { timeout, polling: 50 },
    world,
  );

/** Steps the eye from `from` to `to` through a frame; resolves once `world` is drawn around it. */
async function cross(who, from, to, world) {
  await stand(who, from, [
    to[0] + (to[0] - from[0]) * 10,
    to[1],
    to[2] + (to[2] - from[2]) * 10,
  ]);
  await sleep(STEP_SETTLE_MS);
  const seen = await who.page.evaluate(() =>
    window.__example__.portals.farWorld.world.meshedChunks(),
  );
  const startedAt = Date.now();
  await stand(who, to);
  await waitForWorld(who, world);
  const ms = Date.now() - startedAt;
  // The screen is handed back once every chunk seen through the portal is drawn.
  await who.page.waitForFunction(
    (seen) => {
      const { world, controls } = window.__example__;
      const size = world.options.chunkSize;
      const [x, , z] = controls.object.position.toArray();
      const [cx, cz] = [Math.floor(x / size), Math.floor(z / size)];
      return seen.every(
        ([sx, sz]) =>
          (sx - cx) ** 2 + (sz - cz) ** 2 > world.renderRadius ** 2 ||
          world.isChunkMeshed(sx, sz),
      );
    },
    { timeout: 30_000, polling: 50 },
    seen,
  );
  const handedBackMs = Date.now() - startedAt;
  log(
    `${who.name} crossed into ${world}; drawn around them ${ms} ms after the step, ` +
      `all ${seen.length} chunks seen through the portal ${handedBackMs} ms after`,
  );
  return { ms, handedBackMs, chunksSeen: seen.length };
}

async function shot(who, name) {
  const file = path.join(OUT_DIR, `${name}.png`);
  await who.page.screenshot({ path: file });
  log(`screenshot ${file}`);
}

/** rAF frames over a window, after a warmup: what the page actually delivered. */
const measureFrames = ({ page }) =>
  page.evaluate(
    async (warmupMs, durationMs) => {
      const { portals } = window.__example__;
      await new Promise((resolve) => setTimeout(resolve, warmupMs));
      const drawnBefore = portals.stats.framesDrawn;
      const gaps = [];
      let last = performance.now();
      const end = last + durationMs;
      await new Promise((resolve) => {
        const tick = (now) => {
          gaps.push(now - last);
          last = now;
          if (now < end) requestAnimationFrame(tick);
          else resolve();
        };
        requestAnimationFrame(tick);
      });
      gaps.sort((a, b) => a - b);
      const at = (q) =>
        gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * q))];
      return {
        fps: +(gaps.length / (durationMs / 1000)).toFixed(1),
        medianMs: +at(0.5).toFixed(2),
        p95Ms: +at(0.95).toFixed(2),
        windowFrames: portals.stats.framesDrawn - drawnBefore,
        frames: gaps.length,
      };
    },
    WARMUP_MS,
    MEASURE_MS,
  );

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const results = {
  loadAverage: os.loadavg().map((n) => +n.toFixed(2)),
  cpus: os.cpus().length,
};
let failure = null;
try {
  mkdirSync(OUT_DIR, { recursive: true });
  const a = await player("A");
  const b = await player("B");

  // 1. B goes through and stands in the far world, facing the frame.
  results.bCrossMs = await cross(
    b,
    [0.5, EYE_Y, -7.4],
    [0.5, EYE_Y, -8.4],
    "portal-far",
  );
  await stand(b, FAR_STAND, FRAME_CENTER);

  // 2. A sees B through the window, and hears B through it.
  await stand(a, NEAR_VIEW, FRAME_CENTER);
  await a.page.waitForFunction(
    (id) => {
      const { portals } = window.__example__;
      return portals.stats.framesDrawn > 0 && portals.farWorld.positionOf(id);
    },
    { timeout: 60_000, polling: 250 },
    b.id,
  );
  log("A sees B through the portal");
  await sleep(1500);
  await shot(a, "1-near-world-window");

  await b.page.evaluate(async () => {
    const { voice } = window.__example__;
    voice.setActivation("open-mic");
    voice.setThreshold(0);
    await voice.enable();
  });
  await a.page.evaluate(() =>
    window.__example__.voice.enable({ withMicrophone: false }),
  );
  await a.page.waitForFunction(
    (id) => {
      const voices = window.__example__.portals.farWorld?.voices;
      return (
        voices &&
        voices.getStats().framesReceived > 0 &&
        voices.getSpeakers().some((s) => s.id === id)
      );
    },
    { timeout: 30_000, polling: 250 },
    b.id,
  );
  results.heard = await a.page.evaluate(() => {
    const { portals, voice } = window.__example__;
    const through = portals.farWorld.voices;
    return {
      framesThroughPortal: through.getStats().framesReceived,
      speakersThroughPortal: through
        .getSpeakers()
        .map(({ id, distance, falloff }) => ({
          id,
          distance: +distance.toFixed(2),
          falloff: +falloff.toFixed(3),
        })),
      framesInOwnWorld: voice.getStats().framesReceived,
    };
  });
  log("A hears B through the portal:", JSON.stringify(results.heard));

  await stand(a, NEAR_SIDE_VIEW, FRAME_CENTER);
  await sleep(1500);
  await shot(a, "2-near-world-window-from-the-side");
  await stand(a, [-3.5, EYE_Y, -6.5], [1.5, EYE_Y - 0.5, -8.5]);
  await sleep(1500);
  await shot(a, "2b-near-world-frame-edge-up-close");
  await stand(a, [0.5, EYE_Y, -5.5], [0.5, 63.5, -9]);
  await sleep(1500);
  await shot(a, "2c-near-world-threshold-looking-down");

  // 3. Frame rate, the window in view and turned away.
  await stand(a, NEAR_VIEW, FRAME_CENTER);
  results.framesWindowInView = await measureFrames(a);
  await stand(a, NEAR_VIEW, [0.5, EYE_Y, 20]);
  results.framesWindowBehind = await measureFrames(a);
  log(
    "frames:",
    JSON.stringify({
      inView: results.framesWindowInView,
      behind: results.framesWindowBehind,
    }),
  );

  // 4. A goes through and comes back.
  results.aCrossMs = await cross(
    a,
    [0.5, EYE_Y, -7.4],
    [0.5, EYE_Y, -8.4],
    "portal-far",
  );
  await stand(a, [0.5, EYE_Y, -15], [0.5, EYE_Y, -30]);
  await sleep(1500);
  await shot(a, "3-far-world-after-crossing");
  await stand(a, [2.5, EYE_Y, -14], FRAME_CENTER);
  await sleep(2000);
  await shot(a, "4-far-world-looking-back-through");
  results.aCrossBackMs = await cross(
    a,
    [0.5, EYE_Y, -8.0],
    [0.5, EYE_Y, -7.0],
    "portal-near",
  );
  await stand(a, NEAR_VIEW, FRAME_CENTER);
  await sleep(2000);
  await shot(a, "5-near-world-after-coming-back");

  // 5. Round the side of the frame, not through it, to look through its back.
  await stand(a, [PAST_THE_SIDE, EYE_Y, -1]);
  await sleep(200);
  await stand(a, [PAST_THE_SIDE, EYE_Y, -12.5]);
  await sleep(200);
  const drawnBefore = await a.page.evaluate(
    () => window.__example__.portals.stats.framesDrawn,
  );
  await stand(a, NEAR_BACK_VIEW, FRAME_CENTER);
  await a.page.waitForFunction(
    (drawnBefore) =>
      window.__example__.portals.stats.framesDrawn > drawnBefore + 30,
    { timeout: 30_000, polling: 250 },
    drawnBefore,
  );
  log("A sees through the back of the near frame");
  await sleep(1500);
  await shot(a, "6-near-world-window-from-behind");
  await stand(a, [-3.5, EYE_Y, -8.5], [1.5, EYE_Y - 0.5, -6.5]);
  await sleep(1500);
  await shot(a, "6b-near-world-frame-edge-from-behind");

  results.aCrossFromBehindMs = await cross(
    a,
    [0.5, EYE_Y, -8.0],
    [0.5, EYE_Y, -7.0],
    "portal-far",
  );
  // Out of the back of the far frame: the far world's spawn side of it.
  await stand(a, [0.5, EYE_Y, -2], FRAME_CENTER);
  await sleep(2000);
  await shot(a, "7-far-world-behind-the-frame-looking-back-through");
  results.aCrossBackFromBehindMs = await cross(
    a,
    [0.5, EYE_Y, -7.0],
    [0.5, EYE_Y, -8.0],
    "portal-near",
  );
  await stand(a, NEAR_BACK_VIEW, FRAME_CENTER);
  await sleep(2000);
  await shot(a, "8-near-world-behind-the-frame-after-coming-back");

  results.stats = await a.page.evaluate(() => ({
    ...window.__example__.portals.stats,
  }));
} catch (error) {
  failure = error;
} finally {
  results.isHeadless = !IS_HEADED;
  log("results:", JSON.stringify(results, null, 2));
  await browser.close();
}
if (failure) {
  console.error(failure);
  process.exit(1);
}
