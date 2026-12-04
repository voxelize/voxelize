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
  uniform,
  vec3,
  vec4,
} from "three/tsl";
import { type UniformNode, Vector3 } from "three/webgpu";

import { Effect, type EffectInputs } from "../effect";
import { floatUniform, luminance, type Vec3Node, type Vec4Node } from "../nodes";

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
 */
export type ToneMapOperator = "highlights" | "agx" | "aces" | "neutral";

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
};

export const DEFAULT_TONE_MAP: ToneMapOptions = {
  operator: "highlights",
  exposure: 0,
  knee: 0.9,
  saturation: 1,
  whiteBalance: [1, 1, 1],
};

const OPERATORS: readonly ToneMapOperator[] = ["highlights", "agx", "aces", "neutral"];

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
    const light = max(color.rgb, vec3(0))
      .mul(this.whiteBalance)
      .mul(float(2).pow(this.exposure))
      .toVar("toneLight") as unknown as Vec3Node;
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
      .ElseIf(index.greaterThan(2.5), () => {
        mapped.assign(neutralToneMapping(light, float(1)));
      });
    const luma = luminance(mapped);
    const saturated = mix(vec3(luma), mapped, this.saturation);
    return vec4(max(saturated, vec3(0)), color.a);
  }
}
