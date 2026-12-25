import {
  Camera,
  Color,
  Euler,
  Group,
  Matrix4,
  PointLight,
  Quaternion,
  Vector3,
} from "three/webgpu";

import { computeVoxelLightColor } from "./block-light";
import { pickTextureRegion } from "./block-texture";
import { ParticleEmitter } from "./emitter";
import {
  type LayerSpec,
  PARTICLE_BLOOM_EXEMPT_LAYER,
  ParticleLayer,
  relaunchBody,
} from "./layer";
import type {
  BurstOptions,
  EmitterOptions,
  FlashOptions,
  ParticleConfig,
  ParticlePhysics,
  ParticleSystemOptions,
  ParticleWorld,
  SpawnMotion,
} from "./types";

const DEFAULT_OPTIONS: ParticleSystemOptions = {
  capacityPerLayer: 768,
  maxFlashLights: 4,
  bloomExemptLayer: PARTICLE_BLOOM_EXEMPT_LAYER,
  softLayerRenderOrder: 0,
  physicsBudgetMs: 1.5,
};

/** Colliding particles stepped between two looks at the clock. */
const PHYSICS_STEPS_PER_CHECK = 16;
/**
 * The most one such run counts for, in ms. A collection or a timer landing
 * inside a run is not the particles' cost, and counted in full it would end
 * every colliding particle alive on that frame.
 */
const PHYSICS_CHECK_CEILING_MS = 0.5;

const TAU = Math.PI * 2;

/** Clear of the surface it landed on, so a settled quad cannot z-fight it. */
const SETTLE_SURFACE_GAP = 0.02;

/** An invisible, instantly-dead particle: enough to force a shader compile. */
const WARM_CONFIG: ParticleConfig = {
  blend: "normal",
  lifetimeSec: { min: 0.05, max: 0.05 },
  size: { min: 0.01, max: 0.01 },
  sizeOverLife: { from: 1, to: 1 },
  alphaOverLife: { from: 0, to: 0 },
  palette: ["#000000"],
  riseAccel: 0,
  dragPerSec: 0,
  turbulence: 0,
  spinRadPerSec: 0,
};

const WHITE = new Color(0xffffff);

type FlashSlot = {
  light: PointLight;
  age: number;
  durationSec: number;
  peakIntensity: number;
};

// Only opted-in layers use this writer. Fade the centre in view space:
// the sides of a wide billboard approach the lens at the same depth.
// Dropping the draw instead of discarding fragments avoids rasterizing
// a whole screen of invisible texels as the camera crosses a sprite.
class NearFadeLayer extends ParticleLayer {
  constructor(
    capacity: number,
    spec: LayerSpec,
    private readonly view: Matrix4,
    private readonly start: number,
    private readonly end: number,
  ) {
    super(capacity, spec);
  }

  override writeInstance(
    index: number,
    isWet: boolean,
    matrix: Matrix4,
    red: number,
    green: number,
    blue: number,
    alpha: number,
  ) {
    const m = this.view.elements;
    const p = matrix.elements;
    const depth = -(m[2] * p[12] + m[6] * p[13] + m[10] * p[14] + m[14]);
    // Keep the zero-opacity warmup instance so its pipeline compiles
    // even when the parked position lies behind the camera.
    if (alpha > 0 && depth <= this.start) return;
    if (depth > this.start && depth < this.end) {
      const t = (depth - this.start) / (this.end - this.start);
      alpha *= t * t * (3 - 2 * t);
    }
    super.writeInstance(index, isWet, matrix, red, green, blue, alpha);
  }
}

/**
 * Pooled particle renderer: one instanced draw call per look family over
 * preallocated SoA buffers, so smoke columns, block fragments, falling leaves
 * and firework shells from any feature share one allocator and one hard cap.
 * Nothing here allocates per frame or per spawn; a particle storm degrades by
 * dropping new spawns, never by hitching.
 *
 * Consumers describe LOOKS with a {@link ParticleConfig} and MOTION at the
 * call site: `burst` for one-shots, `createEmitter` for a continuous stream
 * following a moving source, `AmbientBlockEmitter` for blocks in the world
 * that emit on their own.
 *
 * Layers compile a shader the first time they draw, so every config a feature
 * will use must be declared to {@link ParticleSystem.prewarm} during the load
 * phase.
 */
export class ParticleSystem {
  private readonly group = new Group();
  /** Holds the layers that cast no shadow ({@link ParticleConfig.castsShadow}). */
  private readonly shadowlessGroup = new Group();
  private readonly layers = new Map<string, ParticleLayer>();
  private cullEmptyDraws = false;
  private readonly flashes: FlashSlot[] = [];
  private flashCursor = 0;
  private readonly capacityPerLayer: number;
  private readonly physicsBudgetMs: number;
  /** What colliding particles have spent of this frame's budget, in ms. */
  private physicsSpentMs = 0;
  /** The run of steps being timed: how many so far, and when it began. */
  private physicsRunSteps = 0;
  private physicsRunBeganAt = 0;
  private readonly bloomExemptLayer: number;
  private readonly softLayerRenderOrder: number;

  private readonly scratchColor = new Color();
  private readonly scratchPosition = new Vector3();
  private readonly scratchQuaternion = new Quaternion();
  private readonly scratchSpinQuaternion = new Quaternion();
  private readonly scratchEuler = new Euler();
  private readonly scratchScale = new Vector3();
  private readonly scratchMatrix = new Matrix4();
  private readonly scratchDir = new Vector3();
  private readonly scratchAxisA = new Vector3();
  private readonly scratchAxisB = new Vector3();
  private readonly viewAxis = new Vector3(0, 0, 1);
  private readonly cameraQuaternion = new Quaternion();
  private fadeView?: Matrix4;
  private readonly scratchLight = new Color();

  constructor(
    private readonly world: ParticleWorld,
    options: Partial<ParticleSystemOptions> = {},
  ) {
    const {
      capacityPerLayer,
      maxFlashLights,
      bloomExemptLayer,
      softLayerRenderOrder,
      physicsBudgetMs,
    } = {
      ...DEFAULT_OPTIONS,
      ...options,
    };
    this.capacityPerLayer = capacityPerLayer;
    this.physicsBudgetMs = physicsBudgetMs;
    this.bloomExemptLayer = bloomExemptLayer;
    this.softLayerRenderOrder = softLayerRenderOrder;
    for (let i = 0; i < maxFlashLights; i += 1) {
      const light = new PointLight(WHITE, 0, 0);
      light.visible = false;
      this.group.add(light);
      this.flashes.push({ light, age: 0, durationSec: 0, peakIntensity: 0 });
    }
    this.world.add(this.group);
    // `markNeverCaster` (@voxelize/core), by its key: no depth pass draws it.
    this.shadowlessGroup.userData.isNeverCaster = true;
    this.world.add(this.shadowlessGroup);
    for (const blend of ["additive", "normal"] as const) {
      this.prewarm({ ...WARM_CONFIG, blend });
    }
  }

  /**
   * Builds a config's layer and compiles its shader now. Every feature must
   * do this during the load phase: a layer built on first spawn compiles a
   * shader mid-play, which was measured at a one-off 133ms frame.
   */
  prewarm(config: ParticleConfig): void {
    this.resolveLayer(config, true);
    this.scratchPosition.set(0, -1000, 0);
    this.spawnOne(
      {
        ...WARM_CONFIG,
        blend: config.blend,
        shape: config.shape,
        texture: config.texture,
        physics: config.physics,
        isCutout: config.isCutout,
        isBloomExempt: config.isBloomExempt,
        cameraLayer: config.cameraLayer,
        castsShadow: config.castsShadow,
        isVeil: config.isVeil,
        layerGroup: config.layerGroup,
        nearFade: config.nearFade,
      },
      this.scratchPosition,
      { speed: { min: 0, max: 0 } },
    );
  }

  /**
   * After shader warmup, skip scene traversal and transparent sorting for
   * empty particle draws. The system then owns the visibility of its draw
   * meshes, including each side of a medium split. Pass false to expose
   * all of them again (the default) before another shader warmup.
   */
  setCullEmptyDraws(enabled: boolean): void {
    if (this.cullEmptyDraws === enabled) return;
    this.cullEmptyDraws = enabled;
    for (const layer of this.layers.values()) {
      for (const mesh of layer.meshes) mesh.visible = !enabled || mesh.count > 0;
    }
  }

  burst(config: ParticleConfig, options: BurstOptions): void {
    // One light sample for the whole burst: it leaves from one point.
    const light = config.isLit ? this.lightAt(options.position, config) : null;
    for (let i = 0; i < options.count; i += 1) {
      this.spawnOne(config, options.position, options, light);
    }
  }

  createEmitter(
    config: ParticleConfig,
    options: EmitterOptions,
  ): ParticleEmitter {
    return new ParticleEmitter(this, config, options);
  }

  /** Brief pooled light pop (explosions); reuses the oldest slot when full. */
  flash(position: Vector3, options: FlashOptions): void {
    const slot = this.flashes[this.flashCursor];
    this.flashCursor = (this.flashCursor + 1) % this.flashes.length;
    slot.light.color.set(options.color);
    slot.light.intensity = options.intensity;
    slot.light.distance = options.distance;
    slot.light.position.copy(position);
    slot.light.visible = true;
    slot.age = 0;
    slot.durationSec = options.durationSec;
    slot.peakIntensity = options.intensity;
  }

  /**
   * `light` is the tint a lit config takes, sampled by the caller for a
   * burst; omitted, a lit config samples its own spawn point.
   */
  spawnOne(
    config: ParticleConfig,
    position: { x: number; y: number; z: number },
    motion: SpawnMotion,
    light: Color | null = config.isLit ? this.lightAt(position, config) : null,
  ): void {
    this.spawn(config, position, motion, light);
  }

  /**
   * `spawnOne` for a particle the caller will move later with
   * {@link placeTracked}: returns its name, or 0 if it was not spawned.
   */
  spawnTracked(
    config: ParticleConfig,
    position: { x: number; y: number; z: number },
    motion: SpawnMotion,
    light: Color | null = config.isLit ? this.lightAt(position) : null,
  ): number {
    return this.spawn(config, position, motion, light, true);
  }

  private spawn(
    config: ParticleConfig,
    position: { x: number; y: number; z: number },
    motion: SpawnMotion,
    light: Color | null,
    isTracked = false,
  ): number {
    const layer = this.resolveLayer(config, false);
    if (layer.alive >= layer.capacity) return 0;
    const i = layer.alive;
    layer.alive += 1;

    const random = motion.random ?? Math.random;
    const jitter = motion.jitterRadius ?? 0;
    layer.posX[i] = position.x + (random() - 0.5) * 2 * jitter;
    layer.posY[i] = position.y + (random() - 0.5) * 2 * jitter;
    layer.posZ[i] = position.z + (random() - 0.5) * 2 * jitter;

    const speed = sample(motion.speed, random);
    const dir = this.pickDirection(motion, random);
    const bias = motion.velocityBias;
    layer.velX[i] = dir.x * speed + (bias?.x ?? 0);
    layer.velY[i] = dir.y * speed + (bias?.y ?? 0);
    layer.velZ[i] = dir.z * speed + (bias?.z ?? 0);

    layer.age[i] = 0;
    layer.life[i] = sample(config.lifetimeSec, random);

    const size = sample(config.size, random) * (motion.sizeScale ?? 1);
    layer.sizeStart[i] = size * config.sizeOverLife.from;
    layer.sizeEnd[i] = size * config.sizeOverLife.to;
    layer.alphaStart[i] = config.alphaOverLife.from;
    layer.alphaEnd[i] = config.alphaOverLife.to;
    layer.alphaHold[i] = config.alphaOverLife.holdFrac ?? 0;

    const start = this.scratchColor.set(
      motion.color ??
        config.palette[Math.floor(random() * config.palette.length)],
    );
    if (light) start.multiply(light);
    layer.colStartR[i] = start.r;
    layer.colStartG[i] = start.g;
    layer.colStartB[i] = start.b;
    const end = config.fadeToColor
      ? this.scratchColor.set(config.fadeToColor)
      : start;
    if (light && config.fadeToColor) end.multiply(light);
    layer.colEndR[i] = end.r;
    layer.colEndG[i] = end.g;
    layer.colEndB[i] = end.b;

    layer.riseAccel[i] = config.riseAccel;
    layer.dragPerSec[i] = config.dragPerSec;
    layer.turbulence[i] = config.turbulence;
    layer.spinRate[i] = config.spinRadPerSec;
    layer.spinPhase[i] = config.initialSpinRad ?? random() * TAU;

    const swayAngle = random() * TAU;
    const swaySpeed = config.sway?.speed ?? 0;
    layer.swayVelX[i] = Math.cos(swayAngle) * swaySpeed;
    layer.swayVelZ[i] = Math.sin(swayAngle) * swaySpeed;
    layer.swayFreq[i] = config.sway?.frequencyHz ?? 0;

    layer.isSettling[i] = config.isSettlingOnGround ? 1 : 0;
    layer.isSettled[i] = 0;
    layer.serial[i] = 0;
    layer.forgetMedium(i);

    // Spawned already aged: as far through its life and its drift as it
    // would be had it been thrown `ageSeconds` ago, or not at all.
    const age = motion.ageSeconds ?? 0;
    if (age > 0 && !layer.bodies && !config.isSettlingOnGround) {
      if (age >= layer.life[i]) {
        layer.alive -= 1;
        return 0;
      }
      advanceDrift(layer, i, age);
    }

    if (layer.bodies) {
      relaunchBody(
        layer.bodies[i],
        layer.posX[i],
        layer.posY[i],
        layer.posZ[i],
        layer.velX[i],
        layer.velY[i],
        layer.velZ[i],
      );
    }

    if (config.texture) {
      const region = pickTextureRegion(
        config.texture,
        motion.textureRegion,
        random,
      );
      const uSpan = region.endU - region.startU;
      const vSpan = region.endV - region.startV;
      const patchU = uSpan * config.texture.patchFraction;
      const patchV = vSpan * config.texture.patchFraction;
      layer.writeUvRect(
        i,
        region.startU + random() * (uSpan - patchU),
        region.startV + random() * (vSpan - patchV),
        patchU,
        patchV,
      );
    }

    // Named only for a caller that keeps the name; every other spawn costs
    // nothing extra.
    if (!isTracked) return 0;
    this.lastSerial += 1;
    layer.serial[i] = this.lastSerial;
    return this.lastSerial;
  }

  private lastSerial = 0;

  /**
   * Moves the tracked particle named `serial` so that, once this frame's
   * update has carried it along its own velocity, it stands at
   * (`x`, `y`, `z`): the caller says where it should be drawn, before
   * {@link update}. Only its position changes; nothing is spawned, painted
   * or allocated. False once the particle has died (or was never tracked),
   * which is how its owner learns to let go of it.
   */
  placeTracked(
    serial: number,
    x: number,
    y: number,
    z: number,
    deltaSec: number,
  ): boolean {
    if (serial === 0) return false;
    const dt = Math.min(deltaSec, 0.05);
    for (const layer of this.layers.values()) {
      const serials = layer.serial;
      for (let i = layer.alive - 1; i >= 0; i -= 1) {
        if (serials[i] !== serial) continue;
        if (layer.age[i] + dt >= layer.life[i]) return false;
        if (layer.bodies || layer.isSettled[i]) {
          layer.posX[i] = x;
          layer.posY[i] = y;
          layer.posZ[i] = z;
          return true;
        }
        // Undo the step the update is about to take (`stepLayer`): the
        // rise is added to the velocity, the drag scales it, then the
        // position moves by it.
        const drag = Math.max(0, 1 - layer.dragPerSec[i] * dt);
        layer.posX[i] = x - layer.velX[i] * drag * dt;
        layer.posY[i] =
          y - (layer.velY[i] + layer.riseAccel[i] * dt) * drag * dt;
        layer.posZ[i] = z - layer.velZ[i] * drag * dt;
        return true;
      }
    }
    return false;
  }

  update(deltaSec: number, camera: Camera): void {
    const dt = Math.min(deltaSec, 0.05);
    // World space: a player camera is parented under its controls' rig,
    // whose rotation its local quaternion never sees.
    camera.getWorldQuaternion(this.cameraQuaternion);
    this.fadeView?.copy(camera.matrixWorldInverse);
    this.physicsSpentMs = 0;
    for (const layer of this.layers.values()) this.stepLayer(layer, dt);
    this.stepFlashes(dt);
  }

  /**
   * Every layer mesh a selective bloom should leave out, for bloom setups
   * that take objects rather than a layer channel. Layers are built as
   * configs are prewarmed, so read this after the load phase.
   */
  getBloomExemptMeshes(): ParticleLayer["mesh"][] {
    const meshes: ParticleLayer["mesh"][] = [];
    for (const layer of this.layers.values()) {
      if (layer.spec.bloomExemptLayer !== null) meshes.push(...layer.meshes);
    }
    return meshes;
  }

  dispose(): void {
    for (const layer of this.layers.values()) layer.dispose();
    this.layers.clear();
    for (const flash of this.flashes) flash.light.dispose();
    this.world.remove(this.group);
    this.world.remove(this.shadowlessGroup);
  }

  private resolveLayer(
    config: ParticleConfig,
    isPrewarming: boolean,
  ): ParticleLayer {
    const shape = config.shape ?? "cube";
    const isCutout = config.isCutout === true;
    const isBloomExempt = config.isBloomExempt === true;
    const castsShadow = config.castsShadow !== false;
    const isVeil = config.isVeil === true;
    const channel = config.cameraLayer ?? 0;
    const fade = config.nearFade;
    const key = `${channel === 0 ? "" : `camera:${channel}|`}${config.blend}|${shape}|${config.texture?.key ?? ""}|${physicsKey(
      config.physics,
    )}|${isCutout ? "cutout" : "soft"}${fade ? `|fade:${fade.start}:${fade.end}` : ""}${isBloomExempt ? "|no-bloom" : ""}${castsShadow ? "" : "|no-shadow"}${isVeil ? "|veil" : ""}${
      config.layerGroup ? `|group:${config.layerGroup}` : ""
    }`;
    const existing = this.layers.get(key);
    if (existing) return existing;

    if (!Number.isInteger(channel) || channel < 0 || channel > 31) {
      throw new RangeError(
        `[particles] cameraLayer (${channel}) must be an integer from 0 to 31`,
      );
    }

    if (fade) {
      if (isCutout) {
        throw new Error("[particles] nearFade requires isCutout: false");
      }
      if (
        !(fade.start >= 0 && fade.end > fade.start && Number.isFinite(fade.end))
      ) {
        throw new RangeError(
          `[particles] nearFade (${fade.start}, ${fade.end}) needs finite 0 <= start < end`,
        );
      }
    }

    if (!isPrewarming) {
      console.warn(
        `[particles] layer ${key} was built on first spawn: its shader ` +
          "compiles during play. Prewarm the config in the load phase.",
      );
    }
    const spec: LayerSpec = {
      key,
      blend: config.blend,
      shape,
      map: config.texture?.map ?? null,
      physics: config.physics ?? null,
      isCutout,
      bloomExemptLayer: isBloomExempt ? this.bloomExemptLayer : null,
      isVeil,
      renderOrder: isCutout ? 0 : this.softLayerRenderOrder,
    };
    const layer = fade
      ? new NearFadeLayer(
          this.capacityPerLayer,
          spec,
          (this.fadeView ??= new Matrix4()),
          fade.start,
          fade.end,
        )
      : new ParticleLayer(this.capacityPerLayer, spec);
    this.layers.set(key, layer);
    for (const mesh of layer.meshes) {
      if (channel !== 0) {
        mesh.layers.set(channel);
        if (spec.bloomExemptLayer !== null) mesh.layers.enable(spec.bloomExemptLayer);
      }
      (castsShadow ? this.group : this.shadowlessGroup).add(mesh);
    }
    return layer;
  }

  private lightAt(
    position: { x: number; y: number; z: number },
    config: ParticleConfig,
  ): Color {
    const light = computeVoxelLightColor(
      this.world,
      Math.floor(position.x),
      Math.floor(position.y),
      Math.floor(position.z),
      this.scratchLight,
    );
    if (config.sourceLight !== undefined) {
      const source = this.scratchColor.set(config.sourceLight);
      light.r = Math.max(light.r, source.r);
      light.g = Math.max(light.g, source.g);
      light.b = Math.max(light.b, source.b);
    }
    return light;
  }

  private pickDirection(motion: SpawnMotion, random: () => number): Vector3 {
    const out = this.scratchDir;
    if (motion.direction) {
      // Cone around the axis: axis + tangent jitter scaled by the half-angle.
      const spread = Math.tan(motion.spreadRad ?? 0);
      const axis = motion.direction;
      const a = this.scratchAxisA;
      const b = this.scratchAxisB;
      a.set(-axis.y, axis.x, 0);
      if (a.lengthSq() < 1e-6) a.set(0, -axis.z, axis.y);
      a.normalize();
      b.set(axis.x, axis.y, axis.z).cross(a);
      const angle = random() * TAU;
      const radial = random() * spread;
      out
        .set(axis.x, axis.y, axis.z)
        .addScaledVector(a, Math.cos(angle) * radial)
        .addScaledVector(b, Math.sin(angle) * radial);
      return out.normalize();
    }
    const theta = random() * TAU;
    const phi = Math.acos(2 * random() - 1);
    out.set(
      Math.sin(phi) * Math.cos(theta),
      Math.cos(phi),
      Math.sin(phi) * Math.sin(theta),
    );
    if (motion.upwardBias) {
      const bias = motion.upwardBias;
      out.y = out.y * (1 - bias) + (Math.abs(out.y) + 0.35) * bias;
      out.normalize();
    }
    return out;
  }

  /** Charges the run of collision steps just made to the frame's budget. */
  private endPhysicsRun(): void {
    const ceiling =
      (PHYSICS_CHECK_CEILING_MS * this.physicsRunSteps) /
      PHYSICS_STEPS_PER_CHECK;
    this.physicsSpentMs += Math.min(
      performance.now() - this.physicsRunBeganAt,
      ceiling,
    );
    this.physicsRunSteps = 0;
  }

  private stepLayer(layer: ParticleLayer, dt: number): void {
    const bodies = layer.bodies;
    for (let i = layer.alive - 1; i >= 0; i -= 1) {
      layer.age[i] += dt;
      if (layer.age[i] >= layer.life[i]) {
        layer.removeAt(i);
        continue;
      }
      if (layer.isSettled[i]) continue;

      if (bodies) {
        // A colliding particle is a body in the physics engine, swept
        // through the world every frame, and a storm of them (the chips of
        // a crater, a forest coming down) can cost more than everything
        // else the frame draws. They share a budget: the newest are stepped
        // first, and once it is spent the ones left, the oldest, end here.
        // A blast keeps as much rubble in the air as the frame can afford.
        if (this.physicsSpentMs >= this.physicsBudgetMs) {
          layer.removeAt(i);
          continue;
        }
        if (this.physicsRunSteps === 0) {
          this.physicsRunBeganAt = performance.now();
        }
        // The engine owns motion for these: gravity, drag and collision are
        // its job, and layering the drift model on top would fight it.
        const body = bodies[i];
        this.world.physics.iterateBody(body, dt, false);
        this.physicsRunSteps += 1;
        if (this.physicsRunSteps >= PHYSICS_STEPS_PER_CHECK) {
          this.endPhysicsRun();
        }
        const [px, py, pz] = body.getPosition();
        layer.posX[i] = px;
        layer.posY[i] = py;
        layer.posZ[i] = pz;
        continue;
      }

      layer.velY[i] += layer.riseAccel[i] * dt;
      const drag = Math.max(0, 1 - layer.dragPerSec[i] * dt);
      layer.velX[i] *= drag;
      layer.velY[i] *= drag;
      layer.velZ[i] *= drag;
      const turb = layer.turbulence[i];
      if (turb > 0) {
        layer.velX[i] += (Math.random() - 0.5) * turb * dt;
        layer.velY[i] += (Math.random() - 0.5) * turb * dt;
        layer.velZ[i] += (Math.random() - 0.5) * turb * dt;
      }
      layer.posX[i] += layer.velX[i] * dt;
      layer.posY[i] += layer.velY[i] * dt;
      layer.posZ[i] += layer.velZ[i] * dt;

      const swayFreq = layer.swayFreq[i];
      if (swayFreq > 0) {
        const phase = Math.sin(
          layer.age[i] * swayFreq * TAU + layer.spinPhase[i],
        );
        layer.posX[i] += layer.swayVelX[i] * phase * dt;
        layer.posZ[i] += layer.swayVelZ[i] * phase * dt;
      }

      if (layer.isSettling[i] && layer.velY[i] < 0 && !this.settle(layer, i)) {
        layer.removeAt(i);
      }
    }

    // Only the steps are timed: what follows is every layer's cost.
    if (this.physicsRunSteps > 0) this.endPhysicsRun();

    // Write render state after removals, packing each medium's particles
    // into its own mesh.
    layer.beginWrite();
    const isSplitByMedium = layer.wetMesh !== null;
    const isBillboard = layer.spec.shape === "billboard";
    for (let i = 0; i < layer.alive; i += 1) {
      const t = layer.age[i] / layer.life[i];
      const size =
        layer.sizeStart[i] + (layer.sizeEnd[i] - layer.sizeStart[i]) * t;
      const spin = layer.spinPhase[i] + layer.age[i] * layer.spinRate[i];

      this.scratchPosition.set(layer.posX[i], layer.posY[i], layer.posZ[i]);
      if (isBillboard) {
        // Face the camera, then spin in the plane of the screen.
        this.scratchSpinQuaternion.setFromAxisAngle(this.viewAxis, spin);
        this.scratchQuaternion
          .copy(this.cameraQuaternion)
          .multiply(this.scratchSpinQuaternion);
      } else if (layer.isSettled[i]) {
        // Spun about its own normal first, then tipped flat, so a landed
        // quad lies on the surface at a random angle instead of standing
        // up in it.
        this.scratchEuler.set(-Math.PI / 2, 0, layer.spinPhase[i]);
        this.scratchQuaternion.setFromEuler(this.scratchEuler);
      } else {
        this.scratchEuler.set(spin, 0, spin * 0.83);
        this.scratchQuaternion.setFromEuler(this.scratchEuler);
      }
      this.scratchScale.setScalar(Math.max(size, 1e-4));
      this.scratchMatrix.compose(
        this.scratchPosition,
        this.scratchQuaternion,
        this.scratchScale,
      );
      const hold = layer.alphaHold[i];
      const alphaT = hold > 0 ? Math.max(0, (t - hold) / (1 - hold)) : t;
      layer.writeInstance(
        i,
        isSplitByMedium && this.isInWater(layer, i),
        this.scratchMatrix,
        layer.colStartR[i] + (layer.colEndR[i] - layer.colStartR[i]) * t,
        layer.colStartG[i] + (layer.colEndG[i] - layer.colStartG[i]) * t,
        layer.colStartB[i] + (layer.colEndB[i] - layer.colStartB[i]) * t,
        layer.alphaStart[i] +
          (layer.alphaEnd[i] - layer.alphaStart[i]) * alphaT,
      );
    }
    layer.markDirty(this.cullEmptyDraws);
  }

  /**
   * Whether particle `i` stands in water, read again only when it crosses
   * into another voxel.
   */
  private isInWater(layer: ParticleLayer, i: number): boolean {
    const vx = Math.floor(layer.posX[i]);
    const vy = Math.floor(layer.posY[i]);
    const vz = Math.floor(layer.posZ[i]);
    const voxel = layer.mediumVoxel;
    const at = i * 3;
    if (voxel[at] !== vx || voxel[at + 1] !== vy || voxel[at + 2] !== vz) {
      voxel[at] = vx;
      voxel[at + 1] = vy;
      voxel[at + 2] = vz;
      const isWater = this.world.isFluidOrWaterloggedAt
        ? this.world.isFluidOrWaterloggedAt(vx, vy, vz)
        : this.world.getBlockAt(vx, vy, vz)?.isFluid ?? false;
      layer.isWet[i] = isWater ? 1 : 0;
    }
    return layer.isWet[i] === 1;
  }

  /**
   * Reports whether the particle survives: it lands on the block it just
   * entered, keeps falling through empty space, or is absorbed by a fluid.
   */
  private settle(layer: ParticleLayer, i: number): boolean {
    const vy = Math.floor(layer.posY[i]);
    const block = this.world.getBlockAt(
      Math.floor(layer.posX[i]),
      vy,
      Math.floor(layer.posZ[i]),
    );
    if (!block) return true;
    if (block.isFluid) return false;
    if (block.isPassable || block.isEmpty) return true;
    layer.posY[i] = vy + 1 + SETTLE_SURFACE_GAP;
    layer.velX[i] = 0;
    layer.velY[i] = 0;
    layer.velZ[i] = 0;
    layer.isSettled[i] = 1;
    return true;
  }

  private stepFlashes(dt: number): void {
    for (const flash of this.flashes) {
      if (!flash.light.visible) continue;
      flash.age += dt;
      const t = flash.age / flash.durationSec;
      if (t >= 1) {
        flash.light.visible = false;
        flash.light.intensity = 0;
        continue;
      }
      flash.light.intensity = flash.peakIntensity * (1 - t) * (1 - t);
    }
  }
}

function physicsKey(physics: ParticlePhysics | undefined): string {
  if (!physics) return "";
  return `${physics.bodySize}:${physics.friction}:${physics.restitution}:${physics.gravityMultiplier}`;
}

function sample(
  range: { min: number; max: number },
  random: () => number,
): number {
  return range.min + random() * (range.max - range.min);
}

/** The longest step an aged spawn's drift is advanced in. */
const DRIFT_STEP_SECONDS = 1 / 20;

/**
 * Moves particle `i` along its drift for `seconds` and sets its age, as
 * `stepLayer` would have frame by frame (rise, drag, sway; turbulence is
 * per-frame wander and averages out).
 */
export function advanceDrift(
  layer: Pick<
    ParticleLayer,
    | "posX"
    | "posY"
    | "posZ"
    | "velX"
    | "velY"
    | "velZ"
    | "riseAccel"
    | "dragPerSec"
    | "swayFreq"
    | "swayVelX"
    | "swayVelZ"
    | "spinPhase"
    | "age"
  >,
  i: number,
  seconds: number,
): void {
  const steps = Math.min(
    120,
    Math.max(1, Math.ceil(seconds / DRIFT_STEP_SECONDS)),
  );
  const dt = seconds / steps;
  let age = layer.age[i];
  for (let s = 0; s < steps; s += 1) {
    age += dt;
    layer.velY[i] += layer.riseAccel[i] * dt;
    const drag = Math.max(0, 1 - layer.dragPerSec[i] * dt);
    layer.velX[i] *= drag;
    layer.velY[i] *= drag;
    layer.velZ[i] *= drag;
    layer.posX[i] += layer.velX[i] * dt;
    layer.posY[i] += layer.velY[i] * dt;
    layer.posZ[i] += layer.velZ[i] * dt;
    const swayFreq = layer.swayFreq[i];
    if (swayFreq > 0) {
      const phase = Math.sin(age * swayFreq * TAU + layer.spinPhase[i]);
      layer.posX[i] += layer.swayVelX[i] * phase * dt;
      layer.posZ[i] += layer.swayVelZ[i] * phase * dt;
    }
  }
  layer.age[i] = age;
}
