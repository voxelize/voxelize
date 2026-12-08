import {
  acesFilmicToneMapping,
  agxToneMapping,
  clamp,
  float,
  If,
  max,
  min,
  mix,
  neutralToneMapping,
  select,
  uniform,
  vec3,
  vec4,
} from "three/tsl";
import { type UniformNode, Vector3 } from "three/webgpu";

import { Effect, type EffectInputs } from "../effect";
import {
  type FloatNode,
  floatUniform,
  luminance,
  type Vec3Node,
  type Vec4Node,
} from "../nodes";

/**
 * The `filmic` curve on a colour: its brightest channel through a shoulder
 * that is the identity up to `knee` and `knee + (1 - knee) u / (1 + u)`
 * past it (`u` the excess over the span left), continuous in value and
 * slope; the other channels scaled with it, so the hue holds; then toward
 * white by how much light the shoulder held back, times `desaturation`.
 * The engine's `filmicToneMap` is its CPU twin.
 */
export function filmicToneMap(
  light: Vec3Node,
  knee: FloatNode,
  desaturation: FloatNode,
): Vec3Node {
  const peak = max(max(light.x, light.y), light.z);
  const span = knee.oneMinus();
  const over = max(peak.sub(knee), 0).div(span);
  const shown = select(
    peak.greaterThan(knee),
    knee.add(span.mul(over.div(over.add(1)))),
    peak,
  );
  const scaled = light.mul(shown.div(max(peak, 1e-6)));
  const white = float(1).sub(
    float(1).div(max(desaturation, 0).mul(peak.sub(shown)).add(1)),
  );
  return mix(scaled, vec3(shown), white) as unknown as Vec3Node;
}

/**
 * How a {@link ToneMapEffect} brings scene light (linear, any brightness)
 * into what the screen shows (0..1):
 *
 * - `highlights`: unchanged up to `knee`, then a soft shoulder that reaches
 *   white only at infinity. A frame graded for a screen keeps its look; only
 *   what lies past white (the sun, a glint, an emissive core on a half
 *   float frame) rolls off instead of clipping flat.
 * - `agx`: Blender's AgX (three's fit): filmic, desaturating highlights
 *   toward white as film does.
 * - `aces`: the ACES filmic fit: contrasty, saturated.
 * - `neutral`: Khronos PBR Neutral: keeps hues and the mid tones.
 * - `filmic`: unchanged up to `knee`, then a shoulder that reaches white only
 *   at infinity, on each colour's brightest channel so its hue holds (a
 *   sunset disc stays orange, lava red-orange); light far past white runs
 *   toward white by `desaturation`. The engine's HDR default.
 */
export type ToneMapOperator =
  | "highlights"
  | "agx"
  | "aces"
  | "neutral"
  | "filmic";

export type ToneMapOptions = {
  operator: ToneMapOperator;
  /** Exposure in stops (0 leaves the light as it is). */
  exposure: number;
  /** Where the `highlights` shoulder starts (0..1). */
  knee: number;
  /** Saturation after the curve, about the luminance (1 leaves it). */
  saturation: number;
  /** A white balance, as linear gains on the light before the curve. */
  whiteBalance: [number, number, number];
  /**
   * How quickly light far past white runs toward white (`filmic` only):
   * 0 keeps the hue all the way, 0.5 whitens a bright core quickly.
   */
  desaturation: number;
  /**
   * A shader value the light is multiplied by before the curve, besides
   * `exposure`: an eye adaptation's (`AutoExposureEffect.exposure`). Fixed
   * when the effect is built; null for none.
   */
  exposureNode: FloatNode | null;
};

export const DEFAULT_TONE_MAP: ToneMapOptions = {
  operator: "highlights",
  exposure: 0,
  knee: 0.9,
  saturation: 1,
  whiteBalance: [1, 1, 1],
  desaturation: 0.15,
  exposureNode: null,
};

const OPERATORS: readonly ToneMapOperator[] = [
  "highlights",
  "agx",
  "aces",
  "neutral",
  "filmic",
];

/**
 * Tone mapping for a frame drawn in half float (`EffectComposer`'s
 * `frameBufferType: HalfFloatType`): exposure and white balance, a curve
 * ({@link ToneMapOperator}), then saturation. A few operations in the pass
 * that draws to the screen, after the bloom (which reads the light before
 * it is compressed) and before a grade (which works on what is shown). The
 * operator is part of the program; switch it with {@link setOperator},
 * which builds the pass again (once).
 *
 * @example
 * ```ts
 * const composer = new EffectComposer(renderer, { frameBufferType: HalfFloatType });
 * const bloom = new BloomEffect({ isHdr: true }); // a half-float frame's bloom
 * composer.addPass(new EffectPass(bloom, new ToneMapEffect({ operator: "highlights" }), grade));
 * ```
 */
export class ToneMapEffect extends Effect {
  readonly exposure: ReturnType<typeof floatUniform>;
  readonly knee: ReturnType<typeof floatUniform>;
  readonly saturation: ReturnType<typeof floatUniform>;
  readonly whiteBalance: UniformNode<"vec3", Vector3>;
  readonly desaturation: ReturnType<typeof floatUniform>;
  private readonly exposureNode: FloatNode | null;
  private operatorValue: ToneMapOperator;
  /** The operator as a uniform: one program serves all four. */
  private readonly operatorIndex: ReturnType<typeof floatUniform>;

  constructor(options: Partial<ToneMapOptions> = {}) {
    super("tone-map", "src");
    const o = { ...DEFAULT_TONE_MAP, ...options };
    this.exposure = floatUniform(o.exposure);
    this.knee = floatUniform(o.knee);
    this.saturation = floatUniform(o.saturation);
    this.whiteBalance = uniform(
      new Vector3(...o.whiteBalance),
    ) as unknown as UniformNode<"vec3", Vector3>;
    this.desaturation = floatUniform(o.desaturation);
    this.exposureNode = o.exposureNode;
    this.operatorValue = o.operator;
    this.operatorIndex = floatUniform(OPERATORS.indexOf(o.operator));
  }

  get operator(): ToneMapOperator {
    return this.operatorValue;
  }

  /** Switches the curve; read per draw, so it builds nothing. */
  setOperator(operator: ToneMapOperator) {
    this.operatorValue = operator;
    this.operatorIndex.value = OPERATORS.indexOf(operator);
  }

  fragment({ color }: EffectInputs): Vec4Node {
    const exposed = max(color.rgb, vec3(0))
      .mul(this.whiteBalance)
      .mul(float(2).pow(this.exposure));
    const light = (
      this.exposureNode ? exposed.mul(this.exposureNode) : exposed
    ).toVar("toneLight") as unknown as Vec3Node;
    // The shoulder: identity below the knee, then knee + (1 - knee)·(1 - e^-x).
    const knee = clamp(this.knee, 0, 0.99);
    const over = max(light.sub(vec3(knee)), vec3(0));
    const span = knee.oneMinus();
    const shoulder = min(light, vec3(knee)).add(
      vec3(span).mul(vec3(1).sub(over.div(span).negate().exp())),
    );
    // A branch on a uniform: only the chosen curve runs.
    const index = this.operatorIndex;
    const mapped = vec3(shoulder).toVar("toneMapped");
    If(index.greaterThan(0.5).and(index.lessThan(1.5)), () => {
      mapped.assign(agxToneMapping(light, float(1)));
    })
      .ElseIf(index.greaterThan(1.5).and(index.lessThan(2.5)), () => {
        mapped.assign(acesFilmicToneMapping(light, float(1)));
      })
      .ElseIf(index.greaterThan(2.5).and(index.lessThan(3.5)), () => {
        mapped.assign(neutralToneMapping(light, float(1)));
      })
      .ElseIf(index.greaterThan(3.5), () => {
        mapped.assign(filmicToneMap(light, knee, this.desaturation));
      });
    const luma = luminance(mapped);
    const saturated = mix(vec3(luma), mapped, this.saturation);
    return vec4(max(saturated, vec3(0)), color.a);
  }
}
