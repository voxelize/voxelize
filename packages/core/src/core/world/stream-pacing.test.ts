import { describe, expect, it } from "vitest";

import {
  STREAM_LONG_FRAME_SHARE,
  STREAM_REFERENCE_FRAME_MS,
  STREAM_SHORT_FRAME_MS,
  StreamPacer,
} from "./stream-pacing";

describe("StreamPacer", () => {
  it("can absorb one hitch without delaying sustained catch-up", () => {
    const p = new StreamPacer();
    p.startFrame(8);
    p.startFrame(41);
    const share = 41 * STREAM_LONG_FRAME_SHARE;
    expect(p.applyBudgetMs(0.9, true)).toBe(0.9 + share);
    expect(p.applyBudgetMs(0.9, true, 80)).toBe(0.9);
    expect(p.canGoPastCap()).toBe(true);
    expect(p.requestLimit(10)).toBeGreaterThan(10);
    p.startFrame(41);
    p.spendPastCap(1);
    expect(p.applyBudgetMs(0.9, true, 80)).toBeCloseTo(0.9 + share - 1);
    expect(p.applyBudgetMs(0.9, false, 80)).toBe(0.9);
    p.startFrame(8);
    p.startFrame(79);
    expect(p.applyBudgetMs(0.9, true, 80)).toBe(0.9);
    p.startFrame(8);
    p.startFrame(80);
    expect(p.applyBudgetMs(0.9, true, 80)).toBe(
      0.9 + 80 * STREAM_LONG_FRAME_SHARE,
    );
  });

  it("keeps every per-frame cap after a short frame", () => {
    const pacer = new StreamPacer();
    for (const frameMs of [8, 16, STREAM_SHORT_FRAME_MS]) {
      pacer.startFrame(frameMs);
      expect(pacer.isLongFrame).toBe(false);
      // Jobs refill as they finish, holes or not, whatever the refills cost.
      for (let i = 0; i < 50; i++) {
        expect(pacer.canRefill(true)).toBe(true);
        expect(pacer.canRefill(false)).toBe(true);
        pacer.spendRefill(5);
      }
      // Processing stops at its count, uploads at their budget.
      expect(pacer.canGoPastCap()).toBe(false);
      expect(pacer.applyBudgetMs(3, true)).toBe(3);
    }
  });

  it("gives a long frame's share to holes only", () => {
    const pacer = new StreamPacer();
    pacer.startFrame(400);
    const share = 400 * STREAM_LONG_FRAME_SHARE;
    expect(pacer.shareMs).toBe(share);
    // Rebuilds of terrain already drawn wait for the next frame, as before.
    expect(pacer.canRefill(false)).toBe(false);
    expect(pacer.applyBudgetMs(3, false)).toBe(3);
    // Holes: uploads may take the whole share on top of their budget.
    expect(pacer.applyBudgetMs(3, true)).toBe(3 + share);
  });

  it("shares one budget between the stages past their caps", () => {
    const pacer = new StreamPacer();
    pacer.startFrame(400);
    const share = 400 * STREAM_LONG_FRAME_SHARE;
    // Chunks processed past the cap spend some of it...
    expect(pacer.canGoPastCap()).toBe(true);
    pacer.spendPastCap(share - 10);
    expect(pacer.canGoPastCap()).toBe(true);
    // ...uploads get what is left on top of their budget...
    expect(pacer.applyBudgetMs(3, true)).toBe(3 + 10);
    // ...and a refill that would not fit waits for the next frame.
    pacer.spendRefill(8);
    expect(pacer.canRefill(true)).toBe(false);
    pacer.spendPastCap(2);
    expect(pacer.canGoPastCap()).toBe(false);
    expect(pacer.applyBudgetMs(3, true)).toBe(3);
    // A new frame, a new share.
    pacer.startFrame(400);
    expect(pacer.canGoPastCap()).toBe(true);
  });

  it("counts nothing past the caps after a short frame", () => {
    const pacer = new StreamPacer();
    pacer.startFrame(16);
    pacer.spendRefill(100);
    pacer.startFrame(400);
    expect(pacer.applyBudgetMs(3, true)).toBe(3 + 400 * STREAM_LONG_FRAME_SHARE);
  });

  it("refills between long frames only while the next refill fits in the share", () => {
    const pacer = new StreamPacer();
    pacer.startFrame(400);
    const share = 400 * STREAM_LONG_FRAME_SHARE;
    let refills = 0;
    while (pacer.canRefill(true) && refills < 1_000) {
      pacer.spendRefill(10);
      refills += 1;
    }
    // The first one is taken on trust (nothing known of its cost); from
    // then on each needs room for one more at the usual cost.
    expect(refills).toBe(share / 10);
    expect(pacer.canRefill(true)).toBe(false);
    // A refill costing more than the share happens once, then never again.
    const pricey = new StreamPacer();
    pricey.startFrame(33);
    expect(pricey.canRefill(true)).toBe(true);
    pricey.spendRefill(10);
    expect(pricey.canRefill(true)).toBe(false);
    pricey.startFrame(33);
    expect(pricey.canRefill(true)).toBe(false);
    // The next frame starts a new share.
    pacer.startFrame(400);
    expect(pacer.canRefill(true)).toBe(true);
  });

  it("asks for missing chunks at a 60 fps client's rate after a long frame", () => {
    const pacer = new StreamPacer();
    pacer.startFrame(16);
    expect(pacer.requestLimit(12)).toBe(12);
    pacer.startFrame(STREAM_REFERENCE_FRAME_MS * 2);
    expect(pacer.requestLimit(12)).toBe(24);
    // The capture box: a frame of 3.5 s asks for what 210 frames would.
    pacer.startFrame(3_500);
    expect(pacer.requestLimit(12)).toBe(2_520);
  });

  it("takes a frame time it cannot read as a short frame", () => {
    const pacer = new StreamPacer();
    for (const frameMs of [Number.NaN, Infinity, -5]) {
      pacer.startFrame(frameMs);
      expect(pacer.isLongFrame).toBe(false);
      expect(pacer.canRefill(true)).toBe(true);
      expect(pacer.applyBudgetMs(3, true)).toBe(3);
    }
  });
});

/**
 * A new arrival's sections meshed through the World's dispatch around the
 * pacer: `inFlight` worker jobs at a time, each `jobMs` on its worker and
 * `dispatchMs` of the main thread to start, frames `frameMs` apart, each
 * with a pass that fills the free workers. A job that finishes between
 * frames refills its worker at once only when the policy lets it. The main
 * thread is free between frames here (a frame long because of the GPU, the
 * case where waiting for the next frame left the workers idle) unless the
 * dispatch itself takes it. `frame-paced` is the dispatch before the pacer:
 * a finished job refilled at once only after a short frame.
 */
function meshedBy(
  policy: "frame-paced" | "paced",
  options: {
    sections: number;
    frameMs: number;
    jobMs: number;
    dispatchMs: number;
    inFlight: number;
    untilMs: number;
  },
) {
  const { frameMs, jobMs, dispatchMs, inFlight, untilMs } = options;
  const pacer = new StreamPacer();
  let waiting = options.sections;
  let meshed = 0;
  // Each worker: when its job finishes, or null when idle.
  const workers: (number | null)[] = Array.from({ length: inFlight }, () => null);
  let clock = 0;
  const start = (worker: number) => {
    if (waiting === 0) return;
    waiting -= 1;
    clock += dispatchMs;
    workers[worker] = clock + jobMs;
  };
  let nextFrame = 0;
  while (clock < untilMs) {
    const busy = workers.filter((at): at is number => at !== null);
    const nextDone = busy.length > 0 ? Math.min(...busy) : Infinity;
    if (nextFrame <= nextDone) {
      // A frame: its pass fills every free worker.
      clock = Math.max(clock, nextFrame);
      pacer.startFrame(frameMs);
      workers.forEach((at, worker) => {
        if (at === null) start(worker);
      });
      nextFrame = clock + frameMs;
      continue;
    }
    // A job lands between frames.
    clock = Math.max(clock, nextDone);
    const worker = workers.indexOf(nextDone);
    workers[worker] = null;
    meshed += 1;
    const canRefill =
      policy === "paced"
        ? pacer.canRefill(waiting > 0)
        : frameMs <= STREAM_SHORT_FRAME_MS;
    if (canRefill) {
      const before = clock;
      start(worker);
      pacer.spendRefill(clock - before);
    }
  }
  return meshed;
}

describe("a new arrival's sections, paced by the frame", () => {
  // The capture box's arrival: a mesh job is ~4 ms on a worker and 0.1 ms
  // of the main thread to start (`fill` probe, 10 Dec).
  const arrival = { sections: 2_000, jobMs: 4, dispatchMs: 0.1, inFlight: 2 };

  it("meshes at the workers' pace at 60 fps either way", () => {
    const fast = { ...arrival, frameMs: 16, untilMs: 2_000 };
    expect(meshedBy("paced", fast)).toBe(meshedBy("frame-paced", fast));
    // Two workers at ~4 ms a job: the arrival in about 4 s.
    expect(meshedBy("paced", fast)).toBeGreaterThan(900);
  });

  it("no longer meshes two sections a frame when frames take seconds", () => {
    // The capture box's frames: 3.5 s each (0.29 fps), a minute after arriving.
    const slow = { ...arrival, frameMs: 3_500, untilMs: 60_000 };
    const before = meshedBy("frame-paced", slow);
    // One round of two jobs a frame, 18 frames.
    expect(before).toBeLessThanOrEqual(2 * Math.ceil(60_000 / 3_500));
    // The whole arrival, as a short-framed machine would.
    expect(meshedBy("paced", slow)).toBe(arrival.sections);
  });

  it("keeps a long frame's refills inside its share when dispatching is costly", () => {
    // 30 fps with 10 ms of main thread to start a job: a share of 33 ms is
    // 4 ms, so only the first refill ever goes ahead (its cost unknown).
    const busy = { ...arrival, dispatchMs: 10, jobMs: 20, frameMs: 33, untilMs: 33 * 300 };
    const before = meshedBy("frame-paced", busy);
    const after = meshedBy("paced", busy);
    expect(after).toBeGreaterThanOrEqual(before);
    expect(after).toBeLessThanOrEqual(before + 1);
  });
});
