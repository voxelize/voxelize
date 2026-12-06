import { clamp, cos, length, mix, sin, vec2, vec3, vec4 } from "three/tsl";
import {
  Color,
  type ColorRepresentation,
  type TextureNode,
} from "three/webgpu";

import type { Vec2Node, Vec4Node } from "../../core/world/shading/types";
import { ownUniform } from "../../core/world/shading/uniforms";
import { frameNow } from "../frame-clock";

export type PortalCrossingEffectOptions = {
  /** The tint washed over the frame, strongest at its edges. */
  color: ColorRepresentation;
  /** How long one crossing's daze lasts. */
  durationMs: number;
  /** How far the frame sways at its strongest, in uv. */
  sway: number;
  /** How much of the frame the tint covers at its strongest, 0 to 1. */
  tint: number;
};

const DEFAULT_OPTIONS: PortalCrossingEffectOptions = {
  color: "#8a3cff",
  durationMs: 1500,
  sway: 0.012,
  tint: 0.4,
};

/** The share of the daze it takes to reach full strength; the rest eases it off. */
const RISE = 0.12;

/**
 * A short daze after walking through a portal: the frame sways, its colours
 * split a little and a tint washes in from the edges, then all of it eases
 * off. Call {@link play} on each crossing and {@link update} once a frame.
 *
 * A screen effect like {@link BlockOverlayEffect}, but it reads the frame
 * where the sway moves each pixel from, so it takes the pass's input rather
 * than the colour so far: give it an effect pass of its own, before the
 * others, and run that pass only while {@link isActive}.
 *
 * # Example
 * ```ts
 * const daze = new VOXELIZE.PortalCrossingEffect();
 * portals.onCross = () => daze.play();
 *
 * class Daze extends Effect {
 *   constructor() { super("portal-crossing", "src"); }
 *   fragment({ input, uv }) { return daze.apply(input, uv); }
 * }
 * const dazePass = new EffectPass(new Daze());
 * composer.addPass(dazePass);
 *
 * // each frame
 * daze.update();
 * dazePass.enabled = daze.isActive;
 * ```
 *
 * @category Effects
 */
export class PortalCrossingEffect {
  readonly options: PortalCrossingEffectOptions;

  readonly uniforms = {
    /** 0 at rest, 1 at the daze's height. */
    strength: ownUniform(0),
    /** Seconds since the daze began. */
    seconds: ownUniform(0),
    color: ownUniform(new Color()),
  };

  private startedAt: number | null = null;

  constructor(options: Partial<PortalCrossingEffectOptions> = {}) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
    this.uniforms.color.value.set(this.options.color);
  }

  /** Whether a daze is playing: the frame needs drawing through {@link apply}. */
  get isActive() {
    return this.startedAt !== null;
  }

  /** Starts the daze, or starts it over. */
  play() {
    this.startedAt = frameNow();
    this.update();
  }

  /** Once a frame: steps the daze by the frame's time. */
  update() {
    const { strength, seconds } = this.uniforms;
    if (this.startedAt === null) return;
    const elapsed = frameNow() - this.startedAt;
    const progress = elapsed / this.options.durationMs;
    if (progress >= 1) {
      this.startedAt = null;
      strength.value = 0;
      return;
    }
    strength.value =
      progress < RISE ? progress / RISE : ((1 - progress) / (1 - RISE)) ** 2;
    seconds.value = elapsed / 1000;
  }

  /** The frame at `uv`, dazed. `input` is the frame as drawn so far. */
  apply(input: TextureNode, uv: Vec2Node): Vec4Node {
    const { strength, seconds, color } = this.uniforms;
    const fromCenter = uv.sub(0.5);
    const edge = clamp(length(fromCenter).mul(2), 0, 1);

    const sway = strength.mul(this.options.sway);
    const wave = vec2(
      sin(uv.y.mul(9).add(seconds.mul(5))),
      cos(uv.x.mul(7).add(seconds.mul(4))),
    ).mul(sway);
    const turn = strength
      .mul(sin(seconds.mul(2.5)))
      .mul(edge)
      .mul(0.06);
    const at = vec2(
      fromCenter.x.mul(cos(turn)).sub(fromCenter.y.mul(sin(turn))),
      fromCenter.x.mul(sin(turn)).add(fromCenter.y.mul(cos(turn))),
    )
      .add(0.5)
      .add(wave);
    const split = vec2(sway.mul(0.4), 0);

    const frame = input.sample(at) as unknown as Vec4Node;
    const red = (input.sample(at.add(split)) as unknown as Vec4Node).r;
    const blue = (input.sample(at.sub(split)) as unknown as Vec4Node).b;
    const amount = strength.mul(this.options.tint).mul(mix(0.5, 1, edge));
    return vec4(mix(vec3(red, frame.g, blue), color, amount), frame.a);
  }
}
