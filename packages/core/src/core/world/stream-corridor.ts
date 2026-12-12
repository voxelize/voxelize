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
  private readonly heading = { x: 0, z: 0 };
  private moving = false;

  constructor(private readonly options: StreamCorridorOptions) {
    const { minSpeed, halfWidth } = options;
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
  }

  sample(x: number, z: number, nowMs: number, chunkSize: number) {
    const dx = x - this.lastX,
      dz = z - this.lastZ;
    const elapsed = nowMs - this.lastAt;
    // Teleports and the first frame after a pause need a full neighbourhood.
    if (elapsed > 900 || dx * dx + dz * dz > 4 * chunkSize * chunkSize) {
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
    this.lastAt = nowMs;
    this.lastX = x;
    this.lastZ = z;
  }

  /** Unit displacement on the ground plane. Stops and jumps clear it. */
  get direction() {
    return this.moving ? this.heading : undefined;
  }

  includes(dx: number, dz: number) {
    if (!this.moving) return true;
    const width = this.options.halfWidth;
    if (dx * dx + dz * dz <= width * width) return true;
    const { x, z } = this.heading;
    return x * dx + z * dz > 0 && Math.abs(dx * z - dz * x) <= width;
  }
}
