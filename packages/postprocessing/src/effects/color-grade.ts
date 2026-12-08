import {
  clamp,
  max,
  min,
  mix,
  pow,
  select,
  smoothstep,
  sRGBTransferEOTF,
  sRGBTransferOETF,
  step,
  texture3D,
  uniform,
  vec3,
  vec4,
} from "three/tsl";
import { type Data3DTexture, type UniformNode, Vector3 } from "three/webgpu";

import { Effect, type EffectInputs } from "../effect";
import { floatUniform, luminance, type Vec3Node, type Vec4Node } from "../nodes";

/** An RGB triple. */
export type GradeRgb = [number, number, number];

/**
 * One grade's values (the engine's `ColorGrade`): every field's neutral
 * value leaves the frame as it was. Ranges and meanings are documented on
 * the engine's type; in short: `lift`/`gamma`/`gain` per channel on the
 * darks, the mid tones and the whole; `brightness` a shift; `contrast` an
 * S-curve about `pivot` that keeps black and white; `stretch` a plain
 * stretch that clips; `saturation` and `vibrance`; `temperature` and
 * `tint` a white balance that keeps luminance; `shadowAmount`,
 * `shadowRange` and `shadowTint` the hue the darks lean to.
 */
export type ColorGradeValues = {
  lift: GradeRgb;
  gamma: GradeRgb;
  gain: GradeRgb;
  brightness: number;
  contrast: number;
  pivot: number;
  stretch: number;
  saturation: number;
  vibrance: number;
  temperature: number;
  tint: number;
  shadowAmount: number;
  shadowRange: number;
  shadowTint: GradeRgb;
};

export const NEUTRAL_GRADE_VALUES: Readonly<ColorGradeValues> = Object.freeze({
  lift: [0, 0, 0],
  gamma: [1, 1, 1],
  gain: [1, 1, 1],
  brightness: 0,
  contrast: 0,
  pivot: 0.45,
  stretch: 0,
  saturation: 1,
  vibrance: 0,
  temperature: 0,
  tint: 0,
  shadowAmount: 0,
  shadowRange: 0.35,
  shadowTint: [1, 1, 1],
}) as Readonly<ColorGradeValues>;

/**
 * White-balance gains for a temperature and a tint (each -1..1), with the
 * luminance kept: warm raises red and lowers blue, a positive tint raises
 * red and blue against green (magenta). CPU-side; the effect takes the gains.
 */
export function whiteBalanceGains(temperature: number, tint: number): GradeRgb {
  const t = Math.min(Math.max(temperature, -1), 1) * 0.3;
  const g = Math.min(Math.max(tint, -1), 1) * 0.2;
  const r = 1 + t + g * 0.5;
  const gr = 1 - g;
  const b = 1 - t + g * 0.5;
  const luma = 0.2126 * r + 0.7152 * gr + 0.0722 * b;
  return [r / luma, gr / luma, b / luma];
}

/**
 * The frame's colour grade, the last of the HDR stages: on display values
 * (after the tone map), graded as displayed (sRGB-encoded, as colourists'
 * tools work) and handed on linear for the pass's own output encoding.
 * In order: the white balance (`temperature`, `tint`), lift/gamma/gain,
 * `brightness`, the darks toward `shadowTint`, `vibrance` and
 * `saturation`, the S-curve (`contrast` about `pivot`), `stretch`, and an
 * optional 3D LUT. A few operations in a pass that already draws (no pass,
 * no texture read but the LUT's).
 *
 * Every value is a uniform: set them each frame (`set`), or let the HDR
 * effects drive them from a world's settings.
 */
export class ColorGradeEffect extends Effect {
  readonly lift: UniformNode<"vec3", Vector3>;
  readonly gamma: UniformNode<"vec3", Vector3>;
  readonly gain: UniformNode<"vec3", Vector3>;
  readonly whiteBalance: UniformNode<"vec3", Vector3>;
  readonly brightness = floatUniform(0);
  readonly contrast = floatUniform(0);
  readonly pivot = floatUniform(0.45);
  readonly stretch = floatUniform(0);
  readonly saturation = floatUniform(1);
  readonly vibrance = floatUniform(0);
  readonly shadowAmount = floatUniform(0);
  readonly shadowRange = floatUniform(0.35);
  readonly shadowTint: UniformNode<"vec3", Vector3>;
  /** The LUT's share, 0..1 (0 when none is set). */
  readonly lutAmount = floatUniform(0);
  private readonly lut: Data3DTexture | null;
  private readonly gate = floatUniform(1);

  /** While false the frame passes through as it came (the LUT too). */
  get isEnabled() {
    return this.gate.value === 1;
  }

  set isEnabled(isEnabled: boolean) {
    this.gate.value = isEnabled ? 1 : 0;
  }

  /**
   * `lut`: an optional 3D LUT (any size, sRGB in, sRGB out, linear
   * filtering), fixed when the effect is built; `lutAmount` mixes it in.
   */
  constructor(values: Partial<ColorGradeValues> = {}, lut: Data3DTexture | null = null) {
    super("color-grade", "src");
    const vec = (rgb: GradeRgb) =>
      uniform(new Vector3(...rgb)) as unknown as UniformNode<"vec3", Vector3>;
    this.lift = vec([0, 0, 0]);
    this.gamma = vec([1, 1, 1]);
    this.gain = vec([1, 1, 1]);
    this.whiteBalance = vec([1, 1, 1]);
    this.shadowTint = vec([1, 1, 1]);
    this.lut = lut;
    this.set({ ...NEUTRAL_GRADE_VALUES, ...values });
  }

  /** Writes a whole grade (or part of one) into the uniforms. */
  set(values: Partial<ColorGradeValues>) {
    if (values.lift) this.lift.value.set(...values.lift);
    if (values.gamma) {
      this.gamma.value.set(
        Math.max(values.gamma[0], 1e-3),
        Math.max(values.gamma[1], 1e-3),
        Math.max(values.gamma[2], 1e-3),
      );
    }
    if (values.gain) this.gain.value.set(...values.gain);
    if (values.brightness !== undefined) this.brightness.value = values.brightness;
    if (values.contrast !== undefined) this.contrast.value = values.contrast;
    if (values.pivot !== undefined) {
      this.pivot.value = Math.min(Math.max(values.pivot, 0.01), 0.99);
    }
    if (values.stretch !== undefined) this.stretch.value = values.stretch;
    if (values.saturation !== undefined) this.saturation.value = values.saturation;
    if (values.vibrance !== undefined) this.vibrance.value = values.vibrance;
    if (values.shadowAmount !== undefined) this.shadowAmount.value = values.shadowAmount;
    if (values.shadowRange !== undefined) {
      this.shadowRange.value = Math.max(values.shadowRange, 1e-3);
    }
    if (values.shadowTint) this.shadowTint.value.set(...values.shadowTint);
    if (values.temperature !== undefined || values.tint !== undefined) {
      const current = this.whiteBalanceInputs;
      const temperature = values.temperature ?? current.temperature;
      const tint = values.tint ?? current.tint;
      this.whiteBalanceInputs = { temperature, tint };
      this.whiteBalance.value.set(...whiteBalanceGains(temperature, tint));
    }
  }

  private whiteBalanceInputs = { temperature: 0, tint: 0 };

  fragment({ color }: EffectInputs): Vec4Node {
    // White balance in linear light, luminance kept.
    const balanced = max(color.rgb, vec3(0)).mul(this.whiteBalance);
    const displayed = (
      sRGBTransferOETF(balanced) as unknown as Vec3Node
    ).toVar("gradeDisplayed");

    // Lift, gamma, gain: lift raises the darks and fades out at white, gain
    // scales, gamma bends the mid tones (black and white stay put).
    const lifted = displayed.add(this.lift.mul(displayed.oneMinus()));
    displayed.assign(
      pow(max(lifted.mul(this.gain), vec3(0)), vec3(1).div(this.gamma)).add(
        vec3(this.brightness),
      ),
    );

    // The darks: toward their own luminance in the shadow tint.
    const darkLuma = luminance(displayed);
    const shade = smoothstep(0, this.shadowRange, darkLuma)
      .oneMinus()
      .mul(this.shadowAmount);
    displayed.assign(mix(displayed, this.shadowTint.mul(darkLuma), shade));

    // Vibrance (by how muted the colour is), then saturation, about the
    // luminance.
    const peak = max(max(displayed.x, displayed.y), displayed.z);
    const trough = min(min(displayed.x, displayed.y), displayed.z);
    const luma = luminance(displayed);
    const muted = peak.sub(trough).oneMinus();
    displayed.assign(
      vec3(luma).add(
        displayed
          .sub(vec3(luma))
          .mul(this.vibrance.mul(muted).add(1))
          .mul(this.saturation),
      ),
    );

    // The S-curve: a power on each side of the pivot, equal in slope there.
    const x = clamp(displayed, 0, 1);
    const power = vec3(this.contrast.add(1));
    const pivot = vec3(this.pivot);
    const below = pivot.mul(pow(x.div(pivot), power));
    const above = pivot
      .oneMinus()
      .mul(pow(x.oneMinus().div(pivot.oneMinus()), power))
      .oneMinus();
    const curved = mix(below, above, step(pivot, x)).sub(0.5);
    const graded = max(
      select(
        this.stretch.greaterThan(0),
        curved.div(vec3(this.stretch.oneMinus())),
        curved.mul(vec3(this.stretch.add(1))),
      ).add(0.5),
      vec3(0),
    ).toVar("gradeCurved");

    if (this.lut) {
      const size = this.lut.image.width;
      // Texel centres: the cube's corners sit half a texel in.
      const uvw = clamp(graded, 0, 1)
        .mul((size - 1) / size)
        .add(0.5 / size);
      const looked = texture3D(this.lut, uvw).rgb as unknown as Vec3Node;
      graded.assign(mix(graded, looked, this.lutAmount));
    }
    const shown = sRGBTransferEOTF(graded) as unknown as Vec3Node;
    return vec4(mix(color.rgb, shown, this.gate), color.a);
  }
}
