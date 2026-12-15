/**
 * How much of a long frame the terrain streaming may take while terrain is
 * missing.
 *
 * Each stage between a chunk asked for and its sections on screen is paced
 * by frames: a frame asks for `maxChunkRequestsPerUpdate` missing chunks,
 * processes `maxProcessesPerUpdate` arrived ones, uploads finished meshes
 * for `meshApplyBudgetMs`, and a finished mesh job starts the next one at
 * once only after a frame of at most `STREAM_SHORT_FRAME_MS` (otherwise the
 * next frame's pass refills the workers, `meshJobsInFlight` of them). Sized
 * for 60 fps that is more than the server and the workers can feed; at a
 * frame every few seconds (a weak GPU, a software-rendered page) it was a
 * dozen requests, four chunks and two sections a frame, and a new arrival's
 * far terrain showed sky for minutes while the mesh workers sat idle.
 *
 * After a frame longer than `STREAM_SHORT_FRAME_MS`, missing chunks are
 * asked for at the rate a 60 fps client asks (`requestLimit`). While the
 * terrain has holes (arrived chunks not yet processed, sections with nothing
 * on screen), the later stages share `STREAM_LONG_FRAME_SHARE` of the last
 * frame on top of their counts: processing goes on past its cap, finished
 * jobs refill their workers between frames while one more refill still
 * fits, and uploads go on past their budget, until the work past the old
 * caps has taken that share. A frame that is long because of the main
 * thread grows by at most that share while the holes last; one long for
 * any other reason (the GPU) pays nothing. Rebuilds of terrain already on
 * screen keep the frame's pace, and short frames are paced exactly as
 * before.
 */

/** Frames up to this long refill the mesh workers as jobs finish, and keep every per-frame cap. */
export const STREAM_SHORT_FRAME_MS = 25;

/** The share of a longer frame the streaming past its per-frame caps may take while terrain is missing. */
export const STREAM_LONG_FRAME_SHARE = 0.125;

/** The frame length the per-frame caps were sized for (60 fps). */
export const STREAM_REFERENCE_FRAME_MS = 1000 / 60;

/** How much each refill moves the running mean of their cost. */
const REFILL_COST_WEIGHT = 0.25;

export class StreamPacer {
  private frameMs = 0;
  private wasLongFrame = false;
  /** Main-thread time past the per-frame caps since this frame began. */
  private extraSpentMs = 0;
  /** What a refill has taken lately (a running mean), to tell whether the next one fits. */
  private refillCostMs = 0;
  private hasRefillCost = false;

  /** A frame begins; `lastFrameMs` is how long the one before it took. */
  startFrame(lastFrameMs: number) {
    this.wasLongFrame = this.isLongFrame;
    this.frameMs = Number.isFinite(lastFrameMs) ? Math.max(lastFrameMs, 0) : 0;
    this.extraSpentMs = 0;
  }

  /** Whether the last frame was long enough for the shares to apply. */
  get isLongFrame(): boolean {
    return this.frameMs > STREAM_SHORT_FRAME_MS;
  }

  /** The share of the last frame the streaming may take past its caps, in ms: 0 after a short frame. */
  get shareMs(): number {
    return this.isLongFrame ? this.frameMs * STREAM_LONG_FRAME_SHARE : 0;
  }

  /**
   * Whether a mesh job that just finished may start the next ones now: at
   * once after a short frame; after a long one only to fill holes
   * (`isFillingHoles`), while one more refill at its usual cost still fits
   * in the share.
   */
  canRefill(isFillingHoles: boolean): boolean {
    if (!this.isLongFrame) return true;
    if (!isFillingHoles) return false;
    return this.extraSpentMs + this.refillCostMs <= this.shareMs;
  }

  /** Main-thread time a refill took (past the caps after a long frame). */
  spendRefill(ms: number) {
    if (!(ms >= 0) || !Number.isFinite(ms)) return;
    if (this.isLongFrame) this.extraSpentMs += ms;
    this.refillCostMs = this.hasRefillCost
      ? this.refillCostMs + (ms - this.refillCostMs) * REFILL_COST_WEIGHT
      : ms;
    this.hasRefillCost = true;
  }

  /**
   * How many missing chunks this frame may ask the server for: `cap`, or
   * after a long frame as many as frames of `STREAM_REFERENCE_FRAME_MS`
   * would have asked for meanwhile, so the server hears the same rate from
   * a slow client as from a fast one.
   */
  requestLimit(cap: number): number {
    if (!this.isLongFrame) return cap;
    return Math.ceil(cap * (this.frameMs / STREAM_REFERENCE_FRAME_MS));
  }

  /** Whether the streaming may go on past a per-frame cap: after a long frame, while its share lasts. */
  canGoPastCap(): boolean {
    return this.extraSpentMs < this.shareMs;
  }

  /** Main-thread time a stage took past its per-frame cap. */
  spendPastCap(ms: number) {
    if (ms > 0 && Number.isFinite(ms)) this.extraSpentMs += ms;
  }

  /**
   * The time this frame's mesh uploads may take: `configuredMs`, and while
   * sections with nothing on screen wait to upload after a long frame, what
   * is left of the share on top (spend it with {@link spendPastCap}).
   */
  applyBudgetMs(
    configuredMs: number,
    isFillingHoles: boolean,
    catchUpMs = 0,
  ): number {
    if (!isFillingHoles) return configuredMs;
    // One unrelated hitch need not cause a second one. Never restrict a
    // sustained low frame rate, when large batches keep the terrain ahead.
    if (!this.wasLongFrame && this.frameMs < catchUpMs) return configuredMs;
    return configuredMs + Math.max(this.shareMs - this.extraSpentMs, 0);
  }
}
