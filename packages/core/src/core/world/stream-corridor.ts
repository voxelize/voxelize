/** Restrict new requests at speed, without affecting resident chunks. */
export type StreamCorridorOptions = {
  /** Horizontal speed in blocks/second above which to narrow the frontier. */
  minSpeed: number;
  /** Half the swath in chunks. Always include a disc of this radius. */
  halfWidth: number;
  /**
   * Use unspent streaming time after long frames for decoded arrivals
   * and first meshes in the path of travel. These sections may draw
   * before their neighbours arrive and rebuild the seam on arrival.
   * Defaults to false. Preserves the frame budget and edit priority.
   */
  betweenFrames?: boolean;
  /**
   * Upper bound on sustained horizontal speed in blocks/second. Supply
   * this when a traveller can cover an entire column in one slow frame.
   * Keep a third column in reach during such strides, including the
   * inside of a sudden turn. Pauses over two seconds still reset travel.
   * Omit to retain the normal two-column and 900 ms jump cutoffs.
   */
  maxContinuousSpeed?: number;
};

/**
 * Sample actual displacement, independent of where the camera looks. A
 * short baseline smooths interpolation steps. Two thresholds keep a speed
 * close to the cutoff from alternating between a disc and a narrow strip.
 */
export class StreamCorridor {
  private lastX = 0;
  private lastZ = 0;
  private lastAt = -Infinity;
  private lastInterval = 0;
  private longStride = false;
  private readonly heading = { x: 0, z: 0 };
  private moving = false;

  constructor(private readonly options: StreamCorridorOptions) {
    const { minSpeed, halfWidth, maxContinuousSpeed } = options;
    if (!Number.isFinite(minSpeed) || minSpeed <= 0) {
      throw new RangeError(
        "streamCorridor.minSpeed must be positive and finite.",
      );
    }
    if (!Number.isFinite(halfWidth) || halfWidth < 2) {
      throw new RangeError(
        "streamCorridor.halfWidth must be finite and at least two chunks.",
      );
    }
    if (
      maxContinuousSpeed !== undefined &&
      (!Number.isFinite(maxContinuousSpeed) || maxContinuousSpeed < minSpeed)
    ) {
      throw new RangeError(
        "streamCorridor.maxContinuousSpeed must be finite and at least minSpeed.",
      );
    }
  }

  sample(x: number, z: number, nowMs: number, chunkSize: number) {
    const dx = x - this.lastX,
      dz = z - this.lastZ;
    const elapsed = nowMs - this.lastAt;
    // The pose may step just after the preceding update (an external
    // camera or network interpolation). Bound that step by the longer
    // of the two intervals, never carrying time across a pause.
    const ceiling = this.options.maxContinuousSpeed;
    const distanceSq = dx * dx + dz * dz;
    const jump = elapsed > 900 || distanceSq > 4 * chunkSize * chunkSize;
    const continuous =
      jump &&
      ceiling !== undefined &&
      elapsed >= 160 &&
      elapsed <= 2000 &&
      distanceSq <=
        ((ceiling * Math.max(this.lastInterval, elapsed)) / 1000) ** 2;
    if (jump && !continuous) {
      this.moving = false;
    } else {
      if (elapsed < 160) return;
      const distance = Math.hypot(dx, dz);
      const threshold = this.options.minSpeed * (this.moving ? 0.75 : 1);
      this.moving = distance * 1000 >= elapsed * threshold;
      if (this.moving) {
        this.heading.x = dx / distance;
        this.heading.z = dz / distance;
      }
    }
    this.longStride =
      this.moving &&
      ceiling !== undefined &&
      distanceSq >= chunkSize * chunkSize;
    this.lastInterval = elapsed > 0 && elapsed <= 2000 ? elapsed : 0;
    this.lastAt = nowMs;
    this.lastX = x;
    this.lastZ = z;
  }

  /** Unit displacement on the ground plane. Stops and jumps clear it. */
  get direction() {
    return this.moving ? this.heading : undefined;
  }

  get needsThirdColumn() {
    return this.longStride;
  }

  includes(dx: number, dz: number) {
    if (!this.moving) return true;
    const width = this.options.halfWidth;
    // (3,1) is the outer edge of the two lanes straddling a seam on a
    // right-angle turn. Do not widen the whole strip out to the horizon.
    const radiusSq = this.longStride
      ? Math.max(10, width * width)
      : width * width;
    if (dx * dx + dz * dz <= radiusSq) return true;
    const { x, z } = this.heading;
    return x * dx + z * dz > 0 && Math.abs(dx * z - dz * x) <= width;
  }
}
