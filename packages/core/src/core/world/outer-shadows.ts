import { Vector3 } from "three/webgpu";

/** One directional cascade. Either limit makes a pending redraw eligible. */
export interface ShadowRefresh {
  /** Minimum time in milliseconds between ordinary redraws while close to the last fit. */
  intervalMs: number;
  /** Moving this many blocks in any direction ends the wait early. */
  maxTravel: number;
}

/**
 * A one-frame allowance for the nearest map on a busy draw. Use positive
 * limits measured from its last redraw, in milliseconds and blocks.
 * @example
 * const grace: NearShadowGrace = {
 *   intervalMs: 12, maxTravel: 0.4, allowFarOnly: true,
 * };
 * world.renderShadowMaps(renderer, entities, pools, { nearShadowGrace: grace });
 */
export interface NearShadowGrace extends ShadowRefresh {
  /**
   * Also allow the nearest map to wait when `outerShadowRefresh` picks
   * a distant map outside the two cascades that share actor and glass
   * passes. The distant map still needs its usual budget grant.
   * Defaults to false, so only a lone nearest update can wait.
   */
  allowFarOnly?: boolean;
}

/**
 * This queue schedules only the outer maps. For these there is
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
