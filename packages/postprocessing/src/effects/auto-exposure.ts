import {
  type ComputeNode,
  DataTexture,
  HalfFloatType,
  type Renderer,
  type RenderTarget,
  RGBAFormat,
  StorageTexture,
  type Texture,
} from "three/webgpu";
import {
  abs,
  clamp,
  distance,
  exp,
  exp2,
  float,
  Fn,
  globalId,
  If,
  instancedArray,
  int,
  ivec2,
  localId,
  log2,
  max,
  mix,
  select,
  smoothstep,
  texture,
  textureStore,
  uvec2,
  vec2,
  vec4,
  workgroupArray,
  workgroupBarrier,
} from "three/tsl";

import { Effect, type EffectInputs } from "../effect";
import {
  finiteColor,
  floatUniform,
  luminance,
  textureInput,
  type FloatNode,
  type Vec2Node,
  type Vec4Node,
} from "../nodes";

/** The meter's grid: the frame is read as this many cells, four taps each. */
export const EXPOSURE_METER_CELLS = { x: 64, y: 36 } as const;

/** The darkest and brightest luminance a meter tap counts (scene-linear). */
const METER_FLOOR = 1 / 4096;
const METER_CEILING = 64;

/** Threads of the reducing workgroup (one workgroup sums every cell). */
const REDUCE_THREADS = 256;

/** What one frame of the eye's adaptation runs with (`HdrAdaptationSettings`). */
export type AutoExposureSettings = {
  enabled: boolean;
  /** The metered luminance the eye settles on (scene-linear). */
  target: number;
  /** How fully a change of light is made up, 0..1. */
  strength: number;
  /** Exposure limits, in stops. */
  minExposure: number;
  maxExposure: number;
  /** Time constants toward brighter and darker light, seconds. */
  toBrightSeconds: number;
  toDarkSeconds: number;
  /** Changes within this many stops are left alone. */
  deadband: number;
  /** How much the view's centre outweighs its edges, 0..1. */
  centerWeight: number;
  /**
   * The engine's floor for the eye under water: applied by the world when
   * it resolves a frame (into `minExposure`); not read here.
   */
  submergedMinExposure?: number | null;
  /** The engine's night cap, applied the same way (into `maxExposure`). */
  nightMaxExposure?: number | null;
};

export const DEFAULT_AUTO_EXPOSURE: AutoExposureSettings = {
  enabled: true,
  target: 0.18,
  strength: 0.7,
  minExposure: -2,
  maxExposure: 2.5,
  toBrightSeconds: 0.6,
  toDarkSeconds: 2.5,
  deadband: 0.15,
  centerWeight: 0.5,
};

/**
 * The share of the dead band the eye settles within once a change of light
 * has started it moving (the engine's `ADAPTATION_SETTLE_SHARE`).
 */
const ADAPTATION_SETTLE_SHARE = 0.2;

/**
 * The eye's adaptation, on the GPU: each frame the frame's light is metered
 * (the log-average luminance of a 64x36 grid of cells, four taps each,
 * weighted toward the centre) and the adapted luminance eases toward it,
 * faster toward brighter light than darker: a settled eye ignores changes
 * within the dead band, a larger change starts it moving until it is within
 * a fifth of the band of the metered light; the
 * exposure is the part of the way to `target` that `strength` makes up,
 * within the limits, plus the compensation (`adaptedExposure` and
 * `adaptStep` in the engine are the same arithmetic on the CPU). Two
 * compute dispatches a frame, one workgroup for the sum; nothing is read
 * back, so the frame never waits on it.
 *
 * {@link exposure} is the multiplier as a shader value, for whatever brings
 * the frame's light to the screen (`ToneMapEffect`'s `exposureNode`, the
 * bloom's threshold). Without compute (WebGL 2) or before the first meter
 * lands it is the compensation alone.
 *
 * As an {@link Effect} it draws nothing (its fragment hands the colour on):
 * placed first in an `EffectPass`, its `update` meters that pass's input
 * before the effects after it read the exposure.
 */
export class AutoExposureEffect extends Effect {
  /** The adaptation's settings; read every frame. */
  readonly settings: AutoExposureSettings = { ...DEFAULT_AUTO_EXPOSURE };
  /** Exposure compensation in stops, on top of the adaptation. */
  compensation = 0;
  /**
   * A fixed step the adaptation takes each frame, in seconds, instead of
   * the frame's own time (null): for captures that step frames by hand, so
   * the eye moves the same at any frame rate (`HdrEffects` steps the
   * grade's darkness by it too).
   */
  stepSeconds: number | null = null;
  /**
   * Called at the start of each frame's update, before the meter runs: a
   * driver's chance to write this frame's settings.
   */
  beforeUpdate:
    | ((
        renderer: Renderer,
        input: RenderTarget,
        context: { delta: number },
      ) => void)
    | null = null;

  /** The exposure multiplier at this pixel's frame (2^stops). */
  readonly exposure: FloatNode;

  private readonly frame = textureInput();
  private readonly cells: StorageTexture;
  private readonly result: StorageTexture;
  private readonly fallback: DataTexture;
  private readonly resultInput: ReturnType<typeof textureInput>;
  /** Adapted log2 luminance, last metered log2 luminance, whether it has one. */
  private readonly state = instancedArray(4, "float");

  private readonly u = {
    target: floatUniform(Math.log2(DEFAULT_AUTO_EXPOSURE.target)),
    strength: floatUniform(DEFAULT_AUTO_EXPOSURE.strength),
    minExposure: floatUniform(DEFAULT_AUTO_EXPOSURE.minExposure),
    maxExposure: floatUniform(DEFAULT_AUTO_EXPOSURE.maxExposure),
    toBright: floatUniform(DEFAULT_AUTO_EXPOSURE.toBrightSeconds),
    toDark: floatUniform(DEFAULT_AUTO_EXPOSURE.toDarkSeconds),
    deadband: floatUniform(DEFAULT_AUTO_EXPOSURE.deadband),
    centerWeight: floatUniform(DEFAULT_AUTO_EXPOSURE.centerWeight),
    compensation: floatUniform(0),
    delta: floatUniform(0),
    reset: floatUniform(1),
    isAdapting: floatUniform(1),
    /** The multiplier while nothing is metered: 2^compensation. */
    fixed: floatUniform(1),
  };

  private kernels: { meter: ComputeNode; reduce: ComputeNode } | null = null;
  private isComputeChecked = false;
  private isResetPending = true;

  constructor(settings: Partial<AutoExposureSettings> = {}) {
    super("auto-exposure", "src");
    Object.assign(this.settings, settings);
    this.cells = new StorageTexture(
      EXPOSURE_METER_CELLS.x,
      EXPOSURE_METER_CELLS.y,
    );
    this.cells.type = HalfFloatType;
    this.cells.generateMipmaps = false;
    this.cells.name = "AutoExposure.cells";
    this.result = new StorageTexture(1, 1);
    this.result.type = HalfFloatType;
    this.result.generateMipmaps = false;
    this.result.name = "AutoExposure.result";
    // Until a meter lands (and on a backend without compute): r = 0, so
    // the shader takes the fixed multiplier.
    this.fallback = new DataTexture(
      new Uint16Array(4),
      1,
      1,
      RGBAFormat,
      HalfFloatType,
    );
    this.fallback.needsUpdate = true;
    this.fallback.name = "AutoExposure.none";
    this.resultInput = textureInput(this.fallback);
    const metered = this.resultInput.sample(vec2(0.5, 0.5)) as unknown as Vec4Node;
    // A texel never written reads 0: the fixed multiplier stands in.
    this.exposure = select(
      metered.r.greaterThan(0),
      metered.r,
      this.u.fixed,
    ) as unknown as FloatNode;
  }

  /** The eye snaps to the next frame's light instead of easing toward it. */
  reset() {
    this.isResetPending = true;
  }

  /** Whether this backend meters (compute); without it the exposure is fixed. */
  get isMetering(): boolean {
    return this.kernels !== null;
  }

  fragment({ color }: EffectInputs): Vec4Node {
    return color;
  }

  update(
    renderer: Renderer,
    input: RenderTarget,
    context: { delta: number },
  ) {
    this.beforeUpdate?.(renderer, input, context);
    const s = this.settings;
    const u = this.u;
    u.fixed.value = 2 ** this.compensation;
    u.compensation.value = this.compensation;
    u.target.value = Math.log2(Math.max(s.target, 1e-6));
    u.strength.value = Math.min(Math.max(s.strength, 0), 1);
    u.minExposure.value = s.minExposure;
    u.maxExposure.value = Math.max(s.maxExposure, s.minExposure);
    u.toBright.value = Math.max(s.toBrightSeconds, 0);
    u.toDark.value = Math.max(s.toDarkSeconds, 0);
    u.deadband.value = Math.max(s.deadband, 0);
    u.centerWeight.value = Math.min(Math.max(s.centerWeight, 0), 1);
    u.isAdapting.value = s.enabled ? 1 : 0;
    u.delta.value = Math.max(this.stepSeconds ?? context.delta ?? 0, 0);
    u.reset.value = this.isResetPending || !s.enabled ? 1 : 0;

    const kernels = this.kernelsFor(renderer);
    if (!kernels) {
      this.resultInput.value = this.fallback;
      return;
    }
    this.frame.value = input.texture;
    // The meter only while adapting; the reduce always (it writes the
    // fixed exposure when not adapting).
    renderer.compute(s.enabled ? [kernels.meter, kernels.reduce] : [kernels.reduce]);
    this.isResetPending = false;
    this.resultInput.value = this.result;
  }

  /** The meter and the reduce, made on the first WebGPU update (null without compute). */
  private kernelsFor(renderer: Renderer) {
    if (this.isComputeChecked) return this.kernels;
    this.isComputeChecked = true;
    const backend = (renderer as unknown as { backend?: { isWebGPUBackend?: boolean } })
      .backend;
    if (!backend?.isWebGPUBackend) return null;
    this.kernels = { meter: this.meterKernel(), reduce: this.reduceKernel() };
    return this.kernels;
  }

  /** Each cell: the log2 luminance of four taps at its quarter points, and its weight. */
  private meterKernel(): ComputeNode {
    const { x: cx, y: cy } = EXPOSURE_METER_CELLS;
    const frame = this.frame;
    const u = this.u;
    const cells = this.cells;
    const kernel = (
      Fn(() => {
        const x = globalId.x;
        const y = globalId.y;
        If(x.lessThan(cx).and(y.lessThan(cy)), () => {
          const cell = vec2(float(x), float(y));
          const tap = (ox: number, oy: number) => {
            const uv = cell.add(vec2(ox, oy)).div(vec2(cx, cy)) as unknown as Vec2Node;
            const rgb = finiteColor(
              (frame.sample(uv).level(int(0)) as unknown as Vec4Node).rgb,
              METER_CEILING,
            );
            return log2(clamp(luminance(rgb), METER_FLOOR, METER_CEILING));
          };
          const logL = tap(0.25, 0.25)
            .add(tap(0.75, 0.25))
            .add(tap(0.25, 0.75))
            .add(tap(0.75, 0.75))
            .mul(0.25);
          // Toward the centre: full weight inside a third of the way out,
          // falling to 1 - centerWeight at the corners.
          const centre = cell.add(0.5).div(vec2(cx, cy));
          const off = distance(centre, vec2(0.5, 0.5)).div(0.7071);
          const weight = mix(
            float(1),
            float(1).sub(smoothstep(0.33, 1, off)),
            u.centerWeight,
          ).add(1e-3);
          textureStore(cells, uvec2(x, y), vec4(logL.mul(weight), weight, 0, 1));
        });
      })() as unknown as { computeKernel(workgroup: number[]): ComputeNode }
    ).computeKernel([8, 8, 1]);
    kernel.name = "AutoExposure.meter";
    (kernel as unknown as { dispatchSize: number[] }).dispatchSize = [
      Math.ceil(cx / 8),
      Math.ceil(cy / 8),
      1,
    ];
    return kernel;
  }

  /**
   * One workgroup: every thread sums its share of the cells, the sums are
   * added up in workgroup memory, and the first thread steps the adapted
   * luminance and writes the exposure.
   */
  private reduceKernel(): ComputeNode {
    const { x: cx, y: cy } = EXPOSURE_METER_CELLS;
    const count = cx * cy;
    const cellsNode = texture(this.cells as Texture);
    const u = this.u;
    const state = this.state;
    const result = this.result;
    // `element` is on the node at run time; three's types leave it out.
    const sums = workgroupArray("vec2", REDUCE_THREADS) as unknown as {
      element(index: unknown): Vec2Node;
    };
    const kernel = (
      Fn(() => {
        const i = int(localId.x).toVar("meterThread");
        const acc = vec2(0, 0).toVar("meterSum");
        If(u.isAdapting.greaterThan(0.5), () => {
          for (let k = 0; k < Math.ceil(count / REDUCE_THREADS); k++) {
            const j = i.add(int(k * REDUCE_THREADS));
            If(j.lessThan(int(count)), () => {
              const texel = cellsNode.load(
                ivec2(j.mod(int(cx)), j.div(int(cx))),
              ) as unknown as Vec4Node;
              acc.addAssign(texel.xy);
            });
          }
        });
        sums.element(i).assign(acc);
        workgroupBarrier();
        for (let span = REDUCE_THREADS / 2; span >= 1; span /= 2) {
          If(i.lessThan(int(span)), () => {
            sums
              .element(i)
              .assign(sums.element(i).add(sums.element(i.add(int(span)))));
          });
          workgroupBarrier();
        }
        If(i.equal(int(0)), () => {
          const total = sums.element(int(0));
          const metered = total.x.div(max(total.y, 1e-6)).toVar("metered");
          const adapted = state.element(int(0)).toVar("adapted");
          const isFresh = state.element(int(2)).lessThan(0.5).or(u.reset.greaterThan(0.5));
          // 1 while the eye follows a change of light (state[3]).
          const moving = state.element(int(3)).toVar("adaptMoving");
          If(isFresh, () => {
            adapted.assign(metered);
            moving.assign(0);
          }).Else(() => {
            // The dead band: a settled eye ignores changes within it (no
            // pumping); a change past it starts the eye moving, and it
            // follows the metered light until within a fifth of the band,
            // wherever it came from (the engine's `adaptStep`).
            const difference = metered.sub(adapted).toVar("adaptDifference");
            If(abs(difference).greaterThan(u.deadband), () => {
              moving.assign(1);
            });
            If(moving.greaterThan(0.5), () => {
              const seconds = select(difference.greaterThan(0), u.toBright, u.toDark);
              const rate = select(
                seconds.greaterThan(0),
                float(1).sub(exp(u.delta.negate().div(max(seconds, 1e-6)))),
                float(1),
              );
              adapted.addAssign(difference.mul(rate));
              If(
                abs(metered.sub(adapted)).lessThanEqual(
                  u.deadband.mul(ADAPTATION_SETTLE_SHARE),
                ),
                () => {
                  moving.assign(0);
                },
              );
            });
          });
          state.element(int(0)).assign(adapted);
          state.element(int(1)).assign(metered);
          state.element(int(2)).assign(u.isAdapting);
          state.element(int(3)).assign(moving);
          const wanted = u.target.sub(adapted).mul(u.strength);
          const stops = select(
            u.isAdapting.greaterThan(0.5),
            clamp(wanted, u.minExposure, u.maxExposure),
            float(0),
          ).add(u.compensation);
          textureStore(
            result,
            uvec2(0, 0),
            vec4(exp2(stops), stops, metered, adapted),
          );
        });
      })() as unknown as { computeKernel(workgroup: number[]): ComputeNode }
    ).computeKernel([REDUCE_THREADS, 1, 1]);
    kernel.name = "AutoExposure.reduce";
    (kernel as unknown as { dispatchSize: number[] }).dispatchSize = [1, 1, 1];
    return kernel;
  }

  /**
   * The exposure state as last written (stops, metered and adapted log2
   * luminance), read back: for tools and tests, never in a frame.
   */
  async read(renderer: Renderer): Promise<{
    adaptedLog2: number;
    meteredLog2: number;
  } | null> {
    if (!this.kernels) return null;
    const buffer = await (
      renderer as unknown as {
        getArrayBufferAsync(attribute: unknown): Promise<ArrayBuffer>;
      }
    ).getArrayBufferAsync(this.state.value);
    const values = new Float32Array(buffer);
    return { adaptedLog2: values[0], meteredLog2: values[1] };
  }

  dispose() {
    this.cells.dispose();
    this.result.dispose();
    this.fallback.dispose();
    this.kernels?.meter.dispose();
    this.kernels?.reduce.dispose();
  }
}
