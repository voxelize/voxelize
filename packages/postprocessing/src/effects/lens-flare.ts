import {
  type Camera,
  Color,
  HalfFloatType,
  NodeMaterial,
  QuadMesh,
  type Renderer,
  RenderTarget,
  type UniformNode,
  Vector3,
  Vector4,
} from "three/webgpu";
import {
  abs,
  atan,
  clamp,
  cos,
  exp,
  float,
  Fn,
  If,
  length,
  max,
  mix,
  pow,
  smoothstep,
  uniform,
  vec2,
  vec3,
  vec4,
} from "three/tsl";

import { Effect, type EffectInputs } from "../effect";
import {
  depthInput,
  floatUniform,
  textureInput,
  vec2Uniform,
  type FloatNode,
  type Vec2Node,
  type Vec3Node,
  type Vec4Node,
} from "../nodes";

/** Where the light the lens sees stands, as the host knows it each frame. */
export type LensFlareLight = {
  /** Unit vector from the eye toward the light (a direction, not a point). */
  direction: Vector3;
  /** Its colour, linear. */
  color: Color;
  /** 0..1: how much of it reaches the lens as a beam (cloud, night). */
  intensity: number;
};

export type LensFlareOptions = {
  /** Scale on everything the lens adds. */
  intensity: number;
  /** Spikes of the starburst (an aperture's blades, doubled): 4, 6, 8... */
  rays: number;
  /** How far the spikes reach, in frame heights (where they fall to 1/e). */
  rayLength: number;
  /** The spikes' strength. */
  rayStrength: number;
  /** The soft glow around the light, its radius in frame heights. */
  glowRadius: number;
  glowStrength: number;
  /** The ghosts along the line through the frame's centre. */
  ghostStrength: number;
  /** The halo ring's strength. */
  haloStrength: number;
  /** Seconds the light's visibility takes to follow an occluder. */
  smoothing: number;
  /** How far past the frame's edge (in uv) the light still flares, fading. */
  edgeMargin: number;
};

export const DEFAULT_LENS_FLARE: LensFlareOptions = {
  intensity: 1,
  rays: 6,
  rayLength: 0.35,
  rayStrength: 0.55,
  glowRadius: 0.12,
  glowStrength: 0.35,
  // Ghosts and the halo ring stay faint: a lens's own reflections, not
  // the subject of the frame.
  ghostStrength: 0.06,
  haloStrength: 0.03,
  smoothing: 0.12,
  edgeMargin: 0.15,
};

/** Taps of the occlusion test around the light's place in the frame. */
const OCCLUSION_TAPS = 12;
/** Their ring's radius, in frame heights. */
const OCCLUSION_RADIUS = 0.012;
/** Scene depth at or above which a pixel shows the sky. */
const SKY_DEPTH = 0.99999;

/** The ghosts: distance along the axis (1 is the centre's mirror), radius, tint. */
const GHOSTS: readonly { t: number; radius: number; tint: [number, number, number] }[] = [
  { t: 0.45, radius: 0.035, tint: [0.9, 0.75, 0.45] },
  { t: 0.8, radius: 0.06, tint: [0.35, 0.8, 0.45] },
  { t: 1.25, radius: 0.025, tint: [0.75, 0.45, 0.9] },
  { t: 1.55, radius: 0.09, tint: [0.45, 0.55, 0.95] },
  { t: 2.1, radius: 0.05, tint: [0.95, 0.5, 0.35] },
];

const scratch = new Vector4();

/**
 * What a camera lens adds around a bright light it looks at: a starburst
 * of spikes (screen-aligned, as an aperture's are), a soft glow, a faint
 * halo, and chromatic ghosts strung along the line from the light through
 * the frame's centre. Everything fades by how much of the light the scene
 * shows: a one-pixel pass a frame tests the scene's depth on a small ring
 * around the light (sky where nothing was drawn) and the frame's colour
 * there (a cloud dims it; a pane of coloured glass, drawn without depth,
 * tints it its hue), eased over `smoothing` seconds so a leaf crossing the
 * sun does not flicker it. With the light behind the camera or well off
 * the frame, that pass is skipped and the effect's whole fragment is a
 * branch on one uniform: it costs nothing until the sun is in view.
 *
 * The host updates {@link light} every frame (the engine's world writes
 * the sun's direction, colour and beam into it: `World.getCelestialLight`).
 *
 * @example
 * ```ts
 * const lensFlare = new LensFlareEffect(camera);
 * composer.addPass(new EffectPass(bloom, lensFlare, grade));
 *
 * // Each frame, before composer.render():
 * world.getCelestialLight(lensFlare.light);
 * ```
 */
export class LensFlareEffect extends Effect {
  readonly intensity: ReturnType<typeof floatUniform>;
  readonly rayStrength: ReturnType<typeof floatUniform>;
  readonly rayLength: ReturnType<typeof floatUniform>;
  readonly glowRadius: ReturnType<typeof floatUniform>;
  readonly glowStrength: ReturnType<typeof floatUniform>;
  readonly ghostStrength: ReturnType<typeof floatUniform>;
  readonly haloStrength: ReturnType<typeof floatUniform>;
  /** The light, written by the host each frame. */
  readonly light: LensFlareLight = {
    direction: new Vector3(0, 1, 0),
    color: new Color(1, 0.95, 0.85),
    intensity: 0,
  };
  smoothing: number;
  edgeMargin: number;
  /**
   * Off, the effect draws nothing and costs nothing (its pass is skipped
   * and its fragment branches past it), without building the chain again.
   */
  enabled = true;

  /** The light's place in the frame (uv, v down) and the frame's aspect. */
  private readonly sunUv = vec2Uniform();
  private readonly aspect = floatUniform(1);
  /** 1 while the light is near enough the frame to flare (a uniform branch). */
  private readonly active = floatUniform(0);
  /** The light's colour times its beam and the edge fade. */
  private readonly tint: UniformNode<"vec3", Vector3>;
  /** The light's colour over its strongest channel (its hue). */
  private readonly lightHue: UniformNode<"vec3", Vector3>;
  private readonly rays: number;

  private readonly visibility: [RenderTarget, RenderTarget];
  private current = 0;
  private readonly occlusion: QuadMesh;
  private readonly occlusionDepth = depthInput();
  private readonly occlusionFrame = textureInput();
  private readonly previousVisibility = textureInput();
  private readonly visibilityInput = textureInput();
  private readonly blend = floatUniform(1);
  private hasDepth = false;
  /** Whether the visibility pass has drawn once (built its pipeline). */
  private isBuilt = false;

  constructor(
    private readonly camera: Camera,
    options: Partial<LensFlareOptions> = {},
  ) {
    super("lens-flare", "add");
    const o = { ...DEFAULT_LENS_FLARE, ...options };
    this.intensity = floatUniform(o.intensity);
    this.rayStrength = floatUniform(o.rayStrength);
    this.rayLength = floatUniform(o.rayLength);
    this.glowRadius = floatUniform(o.glowRadius);
    this.glowStrength = floatUniform(o.glowStrength);
    this.ghostStrength = floatUniform(o.ghostStrength);
    this.haloStrength = floatUniform(o.haloStrength);
    this.smoothing = o.smoothing;
    this.edgeMargin = o.edgeMargin;
    this.rays = Math.max(2, Math.round(o.rays / 2) * 2);
    this.tint = uniform(new Vector3()) as unknown as UniformNode<"vec3", Vector3>;
    this.lightHue = uniform(new Vector3(1, 1, 1)) as unknown as UniformNode<"vec3", Vector3>;

    const target = (name: string) => {
      const t = new RenderTarget(1, 1, {
        type: HalfFloatType,
        depthBuffer: false,
        generateMipmaps: false,
      });
      t.texture.name = name;
      return t;
    };
    this.visibility = [target("LensFlare.visibility0"), target("LensFlare.visibility1")];

    const material = new NodeMaterial();
    material.name = "LensFlare.occlusion";
    material.depthTest = false;
    material.depthWrite = false;
    material.fragmentNode = Fn(() => {
      const open = float(0).toVar("lensOpen");
      for (let i = 0; i < OCCLUSION_TAPS; i++) {
        const angle = (i / OCCLUSION_TAPS) * Math.PI * 2;
        const ring = i % 2 === 0 ? 1 : 0.5;
        const offset = vec2(
          (Math.cos(angle) * OCCLUSION_RADIUS * ring),
          Math.sin(angle) * OCCLUSION_RADIUS * ring,
        ).div(vec2(this.aspect, 1));
        const uv = clamp(this.sunUv.add(offset), vec2(0), vec2(1)) as unknown as Vec2Node;
        const depth = (this.occlusionDepth.sample(uv) as unknown as Vec4Node).r;
        open.addAssign(depth.greaterThanEqual(SKY_DEPTH).select(float(1), float(0)));
      }
      const frame = this.occlusionFrame.sample(
        clamp(this.sunUv, vec2(0), vec2(1)),
      ) as unknown as Vec4Node;
      // What lies in front of the disc, by the frame there: a cloud dims
      // it, and a pane of coloured glass (blended, so the depth still reads
      // sky) passes its own hue. Brightness by the strongest channel, so a
      // saturated pane is not taken for a cloud; hue against the light's
      // own colour, so a setting sun is not tinted twice.
      const peak = max(frame.r, max(frame.g, frame.b));
      const clear = smoothstep(0.35, 0.8, peak);
      const hue = frame.rgb.div(max(peak, float(1e-3)));
      const filter = clamp(hue.div(max(this.lightHue, vec3(0.05))), vec3(0), vec3(1));
      const now = filter.mul(open.div(OCCLUSION_TAPS).mul(clear));
      const previous = (this.previousVisibility.sample(vec2(0.5)) as unknown as Vec4Node).rgb;
      return vec4(mix(previous, now, this.blend), 1);
    })();
    this.occlusion = new QuadMesh(material);
  }

  update(
    renderer: Renderer,
    input: RenderTarget,
    context: { depth: import("three/webgpu").DepthTexture | null; delta: number },
  ) {
    const { direction, color, intensity } = this.light;
    const camera = this.camera;
    camera.updateMatrixWorld();
    // The light at infinity: its direction through the view's rotation.
    scratch
      .set(direction.x, direction.y, direction.z, 0)
      .applyMatrix4(camera.matrixWorldInverse)
      .applyMatrix4(camera.projectionMatrix);
    const isAhead = scratch.w > 1e-4;
    const x = isAhead ? scratch.x / scratch.w : 0;
    const y = isAhead ? scratch.y / scratch.w : 0;
    const u = x * 0.5 + 0.5;
    const v = 0.5 - y * 0.5;
    const margin = this.edgeMargin;
    const outside = Math.max(
      Math.max(-u, u - 1),
      Math.max(-v, v - 1),
      0,
    );
    const edgeFade = margin > 0 ? Math.max(0, 1 - outside / margin) : outside > 0 ? 0 : 1;
    const strength =
      isAhead && this.enabled ? Math.max(0, intensity) * edgeFade : 0;
    this.active.value = strength > 0.001 && context.depth ? 1 : 0;
    this.sunUv.value.set(u, v);
    this.tint.value.set(color.r * strength, color.g * strength, color.b * strength);
    const peak = Math.max(color.r, color.g, color.b, 1e-3);
    this.lightHue.value.set(color.r / peak, color.g / peak, color.b / peak);
    const { width, height } = input;
    this.aspect.value = width / Math.max(height, 1);
    if (this.active.value < 0.5 || !context.depth) {
      // Starts from dark the next time the light comes into view.
      this.hasDepth = false;
      if (!this.isBuilt && context.depth) {
        // Its pipeline, in the first frame drawn (a load warmup's), not the
        // frame the sun first comes into view in play: one 1x1 draw of a
        // dark visibility.
        this.blend.value = 1;
        this.drawVisibility(renderer, input, context.depth);
        this.blend.value = 0;
      }
      return;
    }
    const delta = Math.max(context.delta, 0);
    this.blend.value =
      !this.hasDepth || this.smoothing <= 0
        ? 1
        : 1 - Math.exp(-delta / this.smoothing);
    this.hasDepth = true;
    this.drawVisibility(renderer, input, context.depth);
  }

  /** The one-pixel visibility pass, into the other of the pair. */
  private drawVisibility(
    renderer: Renderer,
    input: RenderTarget,
    depth: import("three/webgpu").DepthTexture,
  ) {
    const previous = this.visibility[this.current];
    const next = this.visibility[1 - this.current];
    this.occlusionDepth.value = depth;
    this.occlusionFrame.value = input.texture;
    this.previousVisibility.value = previous.texture;
    renderer.setRenderTarget(next);
    this.occlusion.render(renderer);
    this.current = 1 - this.current;
    this.visibilityInput.value = next.texture;
    this.isBuilt = true;
  }

  fragment({ uv }: EffectInputs): Vec4Node {
    return Fn(() => {
      const added = vec3(0).toVar("lensAdded");
      If(this.active.greaterThan(0.5), () => {
        // How much of the light the scene lets through, per channel.
        const seen = (this.visibilityInput.sample(vec2(0.5)).level(float(0)) as unknown as Vec4Node).rgb;
        const toSun = uv.sub(this.sunUv).mul(vec2(this.aspect, 1));
        const r = length(toSun);
        // The glow and the spikes about the light.
        const glow = exp(r.mul(r).div(this.glowRadius.mul(this.glowRadius)).negate()).mul(
          this.glowStrength,
        );
        const angle = atan(toSun.y, toSun.x);
        const spikes = pow(abs(cos(angle.mul(this.rays / 2))), float(160)).add(
          pow(abs(cos(angle.mul(this.rays / 2).add(Math.PI / this.rays))), float(400)).mul(0.35),
        );
        const reach = exp(r.div(this.rayLength).negate());
        const burst = spikes
          .mul(reach)
          .mul(this.rayStrength)
          .div(r.mul(30).add(1));
        // A small hot core where the spikes meet.
        const core = exp(r.mul(r).mul(-4000)).mul(0.8);
        const light = vec3(glow.add(burst).add(core));
        // The ghosts: on the line from the light through the centre.
        const axis = vec2(0.5).sub(this.sunUv);
        const ghosts = vec3(0).toVar("lensGhosts");
        for (const ghost of GHOSTS) {
          const at = this.sunUv.add(axis.mul(ghost.t));
          const d = length(uv.sub(at).mul(vec2(this.aspect, 1)));
          const disc = smoothstep(ghost.radius, ghost.radius * 0.55, d) as unknown as FloatNode;
          ghosts.addAssign(vec3(...ghost.tint).mul(disc));
        }
        // A thin chromatic ring about the centre, its radius by the light's
        // distance from it.
        const fromCentre = length(uv.sub(vec2(0.5)).mul(vec2(this.aspect, 1)));
        const ringRadius = length(axis.mul(vec2(this.aspect, 1))).mul(0.9).add(0.12);
        const ring = (channel: number) =>
          smoothstep(0.03, 0, abs(fromCentre.sub(ringRadius.mul(1 + channel * 0.04)))) as unknown as FloatNode;
        const halo = vec3(ring(0), ring(1), ring(2)).mul(this.haloStrength);
        const lens = light
          .add(ghosts.mul(this.ghostStrength))
          .add(halo)
          .mul(this.tint)
          .mul(seen)
          .mul(this.intensity) as unknown as Vec3Node;
        added.assign(max(lens, vec3(0)));
      });
      return vec4(added, 0);
    })() as unknown as Vec4Node;
  }

  dispose() {
    for (const target of this.visibility) target.dispose();
    (this.occlusion.material as NodeMaterial).dispose();
  }
}
