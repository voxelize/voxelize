import { Vector3 } from "three/webgpu";

/** One outer cascade. Either limit makes a pending redraw eligible. */
export interface ShadowRefresh {
  /** Minimum time in milliseconds between ordinary redraws while close to the last fit. */
  intervalMs: number;
  /** Moving this many blocks in any direction ends the wait early. */
  maxTravel: number;
}

/**
 * The near map always draws at its normal rate. For the rest there is
 * one grant per frame. Pick the oldest eligible map, even when every
 * fit changes on every frame. Waiting does not commit a new camera,
 * touch an atlas or acknowledge a pending redraw.
 */
export class OuterShadowQueue {
  private readonly maps: {
    anchor: Vector3;
    at: number;
    urgent: boolean;
    interval: number;
    travelSq: number;
  }[];

  constructor(count: number, limits: readonly ShadowRefresh[]) {
    this.maps = Array.from({ length: count - 1 }, (_, i) => {
      const rule = limits[i];
      const enabled =
        rule &&
        Number.isFinite(rule.intervalMs) &&
        rule.intervalMs > 0 &&
        Number.isFinite(rule.maxTravel) &&
        rule.maxTravel > 0;
      return {
        anchor: new Vector3(),
        at: -Infinity,
        urgent: true,
        interval: enabled ? rule.intervalMs : 0,
        travelSq: enabled ? rule.maxTravel ** 2 : 0,
      };
    });
  }

  invalidate() {
    for (const map of this.maps) map.urgent = true;
  }

  next(
    pending: readonly boolean[],
    eye: Vector3,
    now: number,
    force: boolean,
    slackMs = 0,
  ) {
    // Extend eligibility only for this call. A busy frame never changes
    // the anchor, and even continuous pressure can add at most one interval.
    const slack = Number.isFinite(slackMs) && slackMs > 0 ? slackMs : 0;
    let pick = -1,
      oldest = Infinity;
    for (let i = 1; i < pending.length; i++) {
      if (!pending[i]) continue;
      const map = this.maps[i - 1];
      if (map.at >= oldest) continue;
      if (
        !force &&
        !map.urgent &&
        now - map.at < map.interval + Math.min(slack, map.interval) &&
        eye.distanceToSquared(map.anchor) < map.travelSq
      )
        continue;
      oldest = map.at;
      pick = i;
    }
    return pick;
  }

  drew(index: number, eye: Vector3, now: number) {
    const map = this.maps[index - 1];
    map.anchor.copy(eye);
    map.at = now;
    map.urgent = false;
  }
}
