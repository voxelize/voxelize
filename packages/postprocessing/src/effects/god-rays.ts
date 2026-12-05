import {
  type Camera,
  Color,
  type DepthTexture,
  HalfFloatType,
  NodeMaterial,
  QuadMesh,
  type Renderer,
  RenderTarget,
  Vector3,
  Vector4,
} from "three/webgpu";
import {
  float,
  Fn,
  If,
  length,
  max,
  screenUV,
  smoothstep,
  uniform,
  vec2,
  vec3,
  vec4,
} from "three/tsl";
import type { UniformNode } from "three/webgpu";

import { Effect, type EffectInputs } from "../effect";
import {
  depthInput,
  floatUniform,
  textureInput,
  vec2Uniform,
  type Vec2Node,
  type Vec3Node,
  type Vec4Node,
} from "../nodes";
import type { LensFlareLight } from "./lens-flare";

export type GodRaysOptions = {
  /** Scale on the shafts. */
  intensity: number;
  /** How far toward the light each pixel gathers, as a share of the way. */
  length: number;
  /** Each step's weight against the one before it (light fades along a shaft). */
  decay: number;
  /** Steps of the gather toward the light (fixed when the effect is built). */
  samples: number;
  /** The radius, in frame heights, of open sky around the light that shines. */
  coreRadius: number;
  /** How far past the frame's edge (in uv) the light still casts, fading. */
  edgeMargin: number;
};

export const DEFAULT_GOD_RAYS: GodRaysOptions = {
  intensity: 0.5,
  length: 0.75,
  decay: 0.95,
  samples: 24,
  coreRadius: 0.45,
  edgeMargin: 0.35,
};

/** Where nothing was drawn: the sky's depth. */
const SKY_DEPTH = 0.99999;

const scratch = new Vector4();

/**
 * Shafts of light from the sun through gaps in what stands before it (trees,
 * terrain, clouds): crepuscular rays, gathered in screen space. Two passes at
 * half the frame's size while the light is in view or near it: the open sky
 * around the light, by the scene's depth (sky where nothing was drawn) and
 * the frame's own colour there (a cloud dims it); then, at each pixel, that
 * sky gathered along the line toward the light, fading along it. The
 * composite adds the shafts in the light's colour. With the light behind the
 * camera or well off the frame both passes are skipped and the fragment is a
 * branch on one uniform, so it costs nothing until the sun is near the view.
 *
 * Fed like a lens flare: `world.getCelestialLight(godRays.light)` each frame.
 *
 * @example
 * ```ts
 * const godRays = new GodRaysEffect(camera);
 * composer.addPass(new EffectPass(bloom, godRays, lensFlare, grade));
 *
 * // Each frame, before composer.render():
 * world.getCelestialLight(godRays.light);
 * ```
 */
export class GodRaysEffect extends Effect {
  readonly intensity: ReturnType<typeof floatUniform>;
  readonly length: ReturnType<typeof floatUniform>;
  readonly decay: ReturnType<typeof floatUniform>;
  readonly coreRadius: ReturnType<typeof floatUniform>;
  /** The light, written by the host each frame. */
  readonly light: LensFlareLight = {
    direction: new Vector3(0, 1, 0),
    color: new Color(1, 0.95, 0.85),
    intensity: 0,
  };
  edgeMargin: number;
  /** Off, the effect draws nothing and costs nothing, without a rebuild. */
  enabled = true;

  /** The light's place in the frame (uv, v down) and the frame's aspect. */
  private readonly sunUv = vec2Uniform();
  private readonly aspect = floatUniform(1);
  /** 1 while the light is near enough the frame to cast (a uniform branch). */
  private readonly active = floatUniform(0);
  /** The light's colour times its strength this frame. */
  private readonly tint: UniformNode<"vec3", Vector3>;
  private readonly samples: number;

  private readonly mask: RenderTarget;
  private readonly shafts: RenderTarget;
  private readonly maskQuad: QuadMesh;
  private readonly gatherQuad: QuadMesh;
  private readonly frameInput = textureInput();
  private readonly depthIn = depthInput();
  private readonly maskInput = textureInput();
  private readonly shaftsInput = textureInput();
  /** Whether both passes have drawn once (built their pipelines). */
  private isBuilt = false;

  constructor(
    private readonly camera: Camera,
    options: Partial<GodRaysOptions> = {},
  ) {
    super("god-rays", "add");
    const o = { ...DEFAULT_GOD_RAYS, ...options };
    this.intensity = floatUniform(o.intensity);
    this.length = floatUniform(o.length);
    this.decay = floatUniform(o.decay);
    this.coreRadius = floatUniform(o.coreRadius);
    this.edgeMargin = o.edgeMargin;
    this.samples = Math.max(4, Math.round(o.samples));
    this.tint = uniform(new Vector3()) as unknown as UniformNode<"vec3", Vector3>;

    const target = (name: string) => {
      const t = new RenderTarget(1, 1, {
        type: HalfFloatType,
        depthBuffer: false,
        generateMipmaps: false,
      });
      t.texture.name = name;
      return t;
    };
    this.mask = target("GodRays.mask");
    this.shafts = target("GodRays.shafts");

    const pass = (name: string, fragment: () => Vec4Node) => {
      const material = new NodeMaterial();
      material.name = name;
      material.depthTest = false;
      material.depthWrite = false;
      material.fragmentNode = Fn(fragment)();
      return new QuadMesh(material);
    };

    // The open sky around the light, in the frame's own colour there.
    this.maskQuad = pass("GodRays.mask", () => {
      const p = screenUV as unknown as Vec2Node;
      const depth = (this.depthIn.sample(p).level(float(0)) as unknown as Vec4Node).r;
      const frame = (this.frameInput.sample(p).level(float(0)) as unknown as Vec4Node).rgb;
      const fromLight = length(p.sub(this.sunUv).mul(vec2(this.aspect, 1)));
      const near = smoothstep(this.coreRadius, float(0), fromLight);
      const peak = max(frame.r, max(frame.g, frame.b));
      const shine = frame.mul(near).mul(smoothstep(0.25, 1, peak));
      return vec4(depth.greaterThanEqual(SKY_DEPTH).select(shine, vec3(0)), 1);
    });

    // That sky, gathered along the line toward the light, fading as it goes.
    this.gatherQuad = pass("GodRays.gather", () => {
      const p = screenUV as unknown as Vec2Node;
      const step = this.sunUv.sub(p).mul(this.length).div(this.samples);
      const sum = vec3(0).toVar("godRaysSum");
      const weight = float(1).toVar("godRaysWeight");
      const at = vec2(p).toVar("godRaysAt");
      for (let i = 0; i < this.samples; i++) {
        sum.addAssign(
          (this.maskInput.sample(at).level(float(0)) as unknown as Vec4Node).rgb.mul(weight),
        );
        weight.mulAssign(this.decay);
        at.addAssign(step);
      }
      return vec4(sum.div(this.samples), 1);
    });
  }

  update(
    renderer: Renderer,
    input: RenderTarget,
    context: { depth: DepthTexture | null; delta: number },
  ) {
    const { direction, color, intensity } = this.light;
    const camera = this.camera;
    camera.updateMatrixWorld();
    scratch
      .set(direction.x, direction.y, direction.z, 0)
      .applyMatrix4(camera.matrixWorldInverse)
      .applyMatrix4(camera.projectionMatrix);
    const isAhead = scratch.w > 1e-4;
    const u = isAhead ? (scratch.x / scratch.w) * 0.5 + 0.5 : 0.5;
    const v = isAhead ? 0.5 - (scratch.y / scratch.w) * 0.5 : 0.5;
    const outside = Math.max(Math.max(-u, u - 1), Math.max(-v, v - 1), 0);
    const margin = this.edgeMargin;
    const edgeFade = margin > 0 ? Math.max(0, 1 - outside / margin) : outside > 0 ? 0 : 1;
    const strength = isAhead && this.enabled ? Math.max(0, intensity) * edgeFade : 0;
    this.active.value = strength > 0.001 && context.depth ? 1 : 0;
    this.sunUv.value.set(u, v);
    this.tint.value.set(color.r * strength, color.g * strength, color.b * strength);
    this.aspect.value = input.width / Math.max(input.height, 1);
    if (!context.depth) return;
    if (this.active.value < 0.5) {
      // Both pipelines, in the first frame drawn (a load warmup's), not
      // the frame the sun first comes near the view in play.
      if (!this.isBuilt) this.draw(renderer, input, context.depth);
      return;
    }
    this.draw(renderer, input, context.depth);
  }

  /** The mask, then the gather, at half the frame's size. */
  private draw(renderer: Renderer, input: RenderTarget, depth: DepthTexture) {
    this.frameInput.value = input.texture;
    this.depthIn.value = depth;
    renderer.setRenderTarget(this.mask);
    this.maskQuad.render(renderer);
    this.maskInput.value = this.mask.texture;
    renderer.setRenderTarget(this.shafts);
    this.gatherQuad.render(renderer);
    this.shaftsInput.value = this.shafts.texture;
    this.isBuilt = true;
  }

  fragment({ uv }: EffectInputs): Vec4Node {
    return Fn(() => {
      const added = vec3(0).toVar("godRaysAdded");
      If(this.active.greaterThan(0.5), () => {
        const shafts = (this.shaftsInput.sample(uv).level(float(0)) as unknown as Vec4Node).rgb;
        added.assign(
          max(shafts.mul(this.tint).mul(this.intensity), vec3(0)) as unknown as Vec3Node,
        );
      });
      return vec4(added, 0);
    })() as unknown as Vec4Node;
  }

  setSize(width: number, height: number) {
    const w = Math.max(1, Math.floor(width / 2));
    const h = Math.max(1, Math.floor(height / 2));
    this.mask.setSize(w, h);
    this.shafts.setSize(w, h);
  }

  dispose() {
    this.mask.dispose();
    this.shafts.dispose();
    (this.maskQuad.material as NodeMaterial).dispose();
    (this.gatherQuad.material as NodeMaterial).dispose();
  }
}
