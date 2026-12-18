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
   * Client meshes that became obsolete in transit skip the upload queue
   * and the wait for neighbours to draw, even on short frames.
   * Defaults to false. Preserves the frame budget and edit priority.
   */
  betweenFrames?: boolean;
  /**
   * During sustained travel, let first meshes immediately ahead start
   * while neighbouring packets are still pending, even on short frames.
   * Borders rebuild on arrival. Client meshing only. Uses the existing
   * dispatch and upload limits. Defaults to false.
   */
  openLeadAtSpeed?: boolean;
  /**
   * Give finished first meshes under the camera and along its path the
   * same priority as worker dispatch. Set fullHeightRadius to include
   * whole columns on either side of a crossing. Applies only to client
   * meshing, within the usual time, byte and rebuild limits. Defaults
   * to false (worker completion order).
   */
  prioritizeUploads?: boolean;
  /**
   * After a long frame and a discontinuous move, use the horizontal
   * view to narrow the first batch of new requests. Keeps three columns
   * around the destination clear for a turn. Actual travel takes over
   * once measured. Restoring a stationary view fills the whole disc.
   * Requires betweenFrames and client meshing. Defaults to false.
   */
  aimOnArrival?: boolean;
  /**
   * Half-width in blocks of the square under a fast camera that needs
   * every height ready for the near/far handoff. With client meshing and either
   * openLeadAtSpeed or betweenFrames on long frames, admit first meshes
   * before waiting for neighbouring packets. Edits and rebuilds keep
   * their usual lanes. Capped at half a chunk (at most four columns).
   * Defaults to zero, preserving the eye and floor lead alone.
   */
  fullHeightRadius?: number;
  /**
   * Have RigidControls hint exact camera moves to World.prefetchPosition.
   * With betweenFrames and client-side meshing, a slow frame can then
   * start the destination's immediate columns before the next draw.
   * Defaults to false.
   */
  prefetchExactMoves?: boolean;
  /**
   * Upper bound on sustained horizontal speed in blocks/second. Supply
   * this when a traveller can cover an entire column in one slow frame.
   * Keep a third column in reach during such strides, including the
   * inside of a sudden turn. Pauses over two seconds still reset travel.
   * Omit to retain the normal two-column and 900 ms jump cutoffs.
   */
  maxContinuousSpeed?: number;
  /**
   * Aim new requests along the combined displacement of two consecutive
   * strides of at least one chunk, each within maxContinuousSpeed. Useful
   * when alternating steering corrections make distant requests swing
   * across the path. Right angles and reversals take effect immediately.
   * First meshes still follow the latest step. Defaults to false.
   *
   * @example
   * new World({ streamCorridor: { minSpeed: 18, halfWidth: 3, maxContinuousSpeed: 48, smoothLongStrides: true } });
   */
  smoothLongStrides?: boolean;
  /**
   * How long to keep far terrain over a new column on the leading edge,
   * waiting for the next row's data. Avoids building and uploading the
   * same surfaces again one step later. Only applies with a drawn far
   * tile and at least five inner columns. Capped by the normal
   * neighbour timeout (1 s). Zero (default) disables it.
   */
  edgeWaitMs?: number;
  /**
   * While moving, space out requests for columns already drawn by far
   * terrain beyond four chunks and the inner disc. Each interval admits
   * up to one row (ceil of twice halfWidth) in the usual request order. Nearby
   * ground, uncovered columns, retries, stops and long strides bypass the
   * limit. Use less than a chunk's travel time at top speed. Capped at
   * 200 ms. Zero (default) disables pacing.
   */
  frontierIntervalMs?: number;
  /**
   * Max new covered columns per interval, a positive integer. Defaults
   * to a whole row and cannot exceed it. Shorten frontierIntervalMs
   * proportionally for smaller, more frequent requests. At most one
   * batch can be sent per update, even following a long pause.
   */
  frontierBatchSize?: number;
  /**
   * Keep pacing the distant, already drawn flanks when travel stops,
   * until a request pass fits the entire remaining disc. Does not
   * restrict the initial view, jumps or nearby ground. Requires a
   * positive frontierIntervalMs. Defaults to false.
   */
  paceAfterStop?: boolean;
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
  private rowStarted = -Infinity;
  private rowRemaining = 0;
  private draining = false;
  private readonly heading = { x: 0, z: 0 };
  private readonly frontier = { x: 0, z: 0 };
  private strideX = 0;
  private strideZ = 0;
  private readonly edge = { x: 0, z: 0 };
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
    const interval = options.frontierIntervalMs ?? 0;
    if (!Number.isFinite(interval) || interval < 0) {
      throw new RangeError(
        "streamCorridor.frontierIntervalMs must be nonnegative and finite.",
      );
    }
    const batch = options.frontierBatchSize;
    if (batch !== undefined && (!Number.isSafeInteger(batch) || batch < 1)) {
      throw new RangeError(
        "streamCorridor.frontierBatchSize must be a positive integer.",
      );
    }
    const wait = options.edgeWaitMs ?? 0;
    if (!Number.isFinite(wait) || wait < 0) {
      throw new RangeError(
        "streamCorridor.edgeWaitMs must be nonnegative and finite.",
      );
    }
    const radius = options.fullHeightRadius ?? 0;
    if (!Number.isFinite(radius) || radius < 0) {
      throw new RangeError(
        "streamCorridor.fullHeightRadius must be nonnegative and finite.",
      );
    }
  }

  /**
   * Relative offsets of the other column touched on each axis, or zero
   * when wholly inside. Reuse this result until the next position hint.
   */
  footprint(x: number, z: number, size: number) {
    const radius = Math.min(size / 2, this.options.fullHeightRadius ?? 0);
    if (!radius) return undefined;
    const localX = x - size * Math.floor(x / size);
    const localZ = z - size * Math.floor(z / size);
    this.edge.x = localX < radius ? -1 : localX + radius >= size ? 1 : 0;
    this.edge.z = localZ < radius ? -1 : localZ + radius >= size ? 1 : 0;
    return this.edge;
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
    const plausible =
      ceiling !== undefined &&
      elapsed >= 160 &&
      elapsed <= 2000 &&
      distanceSq <=
        ((ceiling * Math.max(this.lastInterval, elapsed)) / 1000) ** 2;
    const wasMoving = this.moving;
    if (jump && !plausible) {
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
    if (this.longStride && plausible && this.options.smoothLongStrides) {
      this.aimFrontier(dx, dz);
    } else {
      this.strideX = this.strideZ = 0;
      this.frontier.x = this.heading.x;
      this.frontier.z = this.heading.z;
    }
    // A stop opens the whole disc. Keep only the request budget alive,
    // never the old heading or its narrower visibility and meshing rules.
    this.draining =
      !!this.options.paceAfterStop &&
      !!this.options.frontierIntervalMs &&
      !jump &&
      !this.moving &&
      (wasMoving || this.draining);
    if ((!this.moving && !this.draining) || this.longStride)
      this.rowStarted = -Infinity;
    this.lastInterval = elapsed > 0 && elapsed <= 2000 ? elapsed : 0;
    this.lastAt = nowMs;
    this.lastX = x;
    this.lastZ = z;
  }

  private aimFrontier(dx: number, dz: number) {
    // A turn can cross either the last stride or the path it corrected.
    // Only sum raw strides, so an old correction ages out in one step.
    if (
      dx * this.strideX + dz * this.strideZ > 0 &&
      dx * this.frontier.x + dz * this.frontier.z > 0
    ) {
      const x = dx + this.strideX;
      const z = dz + this.strideZ;
      const length = Math.hypot(x, z);
      this.frontier.x = x / length;
      this.frontier.z = z / length;
    } else {
      this.frontier.x = this.heading.x;
      this.frontier.z = this.heading.z;
    }
    this.strideX = dx;
    this.strideZ = dz;
  }

  /** Unit displacement on the ground plane. Stops and jumps clear it. */
  get direction() {
    return this.moving ? this.heading : undefined;
  }

  /** All eligible columns fit this pass. Later idle edits or a radius
   * increase should not be rate limited by a previous trip. */
  finishDrain() {
    if (!this.draining) return;
    this.draining = false;
    this.rowStarted = -Infinity;
  }

  /** Unrestricted radius squared. A change of direction can otherwise
   * request the entire new frontier before the first replies arrive. */
  get immediateRadiusSquared() {
    if (
      (!this.moving && !this.draining) ||
      this.longStride ||
      !this.options.frontierIntervalMs
    )
      return Infinity;
    return Math.max(4, this.options.halfWidth) ** 2;
  }

  /** Spend only on an actual request, after sorting. Unspent rows never
   * accumulate during a quiet straight run before a bend. */
  takeFrontierSlot(nowMs: number) {
    const interval = this.options.frontierIntervalMs;
    if (!interval || (!this.moving && !this.draining) || this.longStride)
      return true;
    if (nowMs - this.rowStarted >= Math.min(interval, 200)) {
      this.rowStarted = nowMs;
      const row = Math.ceil(this.options.halfWidth * 2);
      this.rowRemaining = Math.min(row, this.options.frontierBatchSize ?? row);
    }
    if (!this.rowRemaining) return false;
    this.rowRemaining--;
    return true;
  }

  get needsThirdColumn() {
    return this.longStride;
  }

  /**
   * Within one diagonal neighbour of the frontier. Leave at least
   * five columns of full detail, never wait when crossing a column in
   * one step and never hold the sides or the wake of a turn.
   */
  onLeadingEdge(dx: number, dz: number, radius: number) {
    if (!this.moving || this.longStride || radius < 7) return false;
    const distanceSq = dx * dx + dz * dz;
    return (
      distanceSq <= radius * radius &&
      distanceSq > (radius - Math.SQRT2) ** 2 &&
      this.heading.x * dx + this.heading.z * dz > 0 &&
      Math.abs(dx * this.heading.z - dz * this.heading.x) <=
        this.options.halfWidth
    );
  }

  /** One request pass only. Never infer velocity from a camera turn. */
  arrivalAim(x: number, z: number) {
    if (!this.options.aimOnArrival || this.moving) return;
    const length = Math.hypot(x, z);
    if (length > 0.001 && Number.isFinite(length)) {
      return { x: x / length, z: z / length };
    }
  }

  includes(dx: number, dz: number, aim?: { x: number; z: number }) {
    if (!this.moving && !aim) return true;
    const width = this.options.halfWidth;
    // (3,1) is the outer edge of the two lanes straddling a seam on a
    // right-angle turn. Do not widen the whole strip out to the horizon.
    const radiusSq =
      this.longStride || aim ? Math.max(10, width * width) : width * width;
    if (dx * dx + dz * dz <= radiusSq) return true;
    const { x, z } = aim ?? this.frontier;
    return x * dx + z * dz > 0 && Math.abs(dx * z - dz * x) <= width;
  }
}

/** Membership depends on position and pipeline state, independently of
 * whether the request shape is a full disc or a moving corridor. */
export class ResidentChunks {
  private readonly surveyed = new ResidentWindow();
  private readonly requested = new ResidentWindow();
  private readonly resident = {
    offsets: new Uint8Array(0),
    names: [] as (string | undefined)[],
    reset: false,
  };

  /** Only the loaded stage is stable between changes of loadedGeneration.
   * Request timeouts, pending loads and abandoned jobs still run each frame. */
  needsResidentSweep(x: number, z: number, radius: number, generation: number) {
    return this.surveyed.changed(x, z, radius, generation);
  }

  /**
   * One byte per offset in the render square. Mark only loaded entries,
   * never pending or filtered candidates. A turn can change the latter
   * without crossing a boundary. The generation must change on eviction.
   * The result is reused. On reset the caller can seed it from an index.
   */
  residentOffsets(x: number, z: number, radius: number, generation: number) {
    if (radius > 256 || !Number.isInteger(radius) || radius < 0) return;
    const resident = this.resident;
    resident.reset = this.requested.changed(x, z, radius, generation);
    if (resident.reset) {
      // Pending addresses can reuse their spelling, never their stage.
      resident.names.length = 0;
      const count = (radius * 2 + 1) ** 2;
      if (count > resident.offsets.length)
        resident.offsets = new Uint8Array(count);
      else resident.offsets.fill(0, 0, count);
    }
    return resident;
  }
}

/** Keep eviction and request windows independent. Either stage can run
 * more than once before a frame is presented, with different radii. */
class ResidentWindow {
  private x = 0;
  private z = 0;
  private radius = 0;
  private generation = -1;

  changed(x: number, z: number, radius: number, generation: number) {
    if (
      this.generation === generation &&
      this.x === x &&
      this.z === z &&
      this.radius === radius
    )
      return false;
    this.x = x;
    this.z = z;
    this.radius = radius;
    this.generation = generation;
    return true;
  }
}
