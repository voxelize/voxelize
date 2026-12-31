import * as THREE from "three/webgpu";

import {
  leaveToShadowViews,
  returnToEveryView,
} from "../../core/world/shadow-casters";

import { BoneTextureManager } from "./bone-texture-manager";
import { atlasSurface, EntitySurfaceOptions } from "./entity-surface";
import {
  type InstanceAttribute,
  markInstanceChanged,
  writeInstanceColor,
  writeInstanceMatrix,
} from "./instance-write";
import {
  EntityFaceShades,
  InstancedSkinnedDepthMaterial,
  InstancedSkinnedMaterial,
  InstancedSkinnedMaterialOptions,
} from "./instanced-skinned-material";
import { measureLegLength } from "./leg-length";
import { measureLimbs, measureMeshReach } from "./mesh-reach";
import { measureMeshTop } from "./mesh-top";
import {
  noteLazyBake,
  peekNextRosterEntry,
  WantedVariant,
  warmableRosterCount,
  warmNextRosterEntry,
} from "./pool-warmup";
import { packVertexBuffers } from "./vertex-buffers";

/// Where a pool gets each variant's texture. The default builds it and the
/// pool owns it; a game with a persistent atlas cache (painted once, restored
/// on later visits) plugs that in and keeps ownership.
export interface SkinnedTextureSource {
  acquire(
    family: string,
    variant: string,
    isBaby: boolean,
    build: () => THREE.Texture,
  ): THREE.Texture;
  /// The key `isVariantReady` is asked about during the roster warmup.
  key(family: string, variant: string, isBaby: boolean): string;
  /// True when the pool disposes what `acquire` returned.
  isPoolOwned: boolean;
}

export const ownedTextureSource: SkinnedTextureSource = {
  acquire: (_family, _variant, _isBaby, build) => build(),
  key: (family, variant, isBaby) =>
    isBaby ? `${family}:${variant}:baby` : `${family}:${variant}`,
  isPoolOwned: true,
};

let defaultTextureSource: SkinnedTextureSource = ownedTextureSource;

/// The texture source every pool uses unless its family names one. Set once,
/// before the first pool is built.
export function setDefaultSkinnedTextureSource(
  source: SkinnedTextureSource,
): void {
  defaultTextureSource = source;
}

/**
 * One family of GPU-instanced, bone-skinned entities: its variants, its
 * rig, and how to build each variant's geometry and texture. Adding a
 * variant is a row in `variants`; adding a family is one of these and a
 * {@link SkinnedInstancePool} over it.
 *
 * Geometry is one box per part, every vertex carrying `skinIndex` /
 * `skinWeight` (its bone), `pivotOffset` (the bone's pivot) and `partIndex`
 * (its row in the part atlas); see `buildSkinnedParts` for a builder that
 * writes all of them from a part list.
 */
export interface SkinnedFamilyConfig<
  TVariant extends string = string,
  TTexture extends THREE.Texture = THREE.Texture,
> {
  family: string;
  variants: readonly TVariant[];
  /// Bones per instance, or per variant when variants differ in shape.
  boneCount: number | ((variant: TVariant) => number);
  partCount: number;
  hasBabies: boolean;
  buildGeometry: (variant: TVariant, isBaby: boolean) => THREE.BufferGeometry;
  buildTexture: (variant: TVariant, isBaby: boolean) => TTexture;
  /// Variants outside the warmup roster that the family can still bake on
  /// first sight. Anything else stays unrendered, so a malformed key can
  /// never mint a pool.
  isBakeableVariant?: (variant: string) => boolean;
  /// How the material reads the art; a part atlas when unset.
  surface?: (variant: TVariant, isBaby: boolean) => EntitySurfaceOptions;
  /// Material options past the defaults (opaque, double-sided, shadowed).
  material?: (
    variant: TVariant,
    isBaby: boolean,
  ) => Partial<InstancedSkinnedMaterialOptions>;
  /// Whether the variant's empty texels cast no shadow. Only for surfaces
  /// whose UVs address the texture directly.
  hasAlphaCutShadow?: (variant: TVariant) => boolean;
  /// Gives each variant an `instanceEmissive` attribute, seeded with this
  /// value per slot (see `emissiveFace`); `setEmissive` changes it.
  emissive?: (variant: TVariant, isBaby: boolean) => number;
  /// Family-specific rig facts, merged over the measured ones.
  rigInfo?: (
    variant: TVariant,
    isBaby: boolean,
    measured: SkinnedRigInfo,
  ) => object;
  /// Peak of the red hit flash, mixed in after lighting. Defaults to 0.5.
  hitEffectIntensity?: number;
  faceShades?: EntityFaceShades;
  textureSource?: SkinnedTextureSource;
}

/// Bones per instance of `variant`.
export function familyBoneCount<TVariant extends string>(
  config: Pick<SkinnedFamilyConfig<TVariant>, "boneCount">,
  variant: TVariant,
): number {
  return typeof config.boneCount === "function"
    ? config.boneCount(variant)
    : config.boneCount;
}

export interface SkinnedRigInfo {
  type: string;
  boneCount: number;
  /// Hip-to-sole length of the drawn legs, mesh units (leg-length.ts).
  legLength: number | null;
  /// Tallest point of the drawn mesh above the origin, mesh units
  /// (mesh-top.ts).
  meshTop: number | null;
  /// Farthest point of the drawn mesh from the origin, mesh units
  /// (mesh-reach.ts).
  reach: number;
}

/**
 * Whether any of a ball, in world blocks, may be in the picture about to be
 * drawn. See {@link SkinnedInstancePool.cullTo}.
 */
export type InPictureTest = (
  x: number,
  y: number,
  z: number,
  radius: number,
) => boolean;

interface InstanceSlot {
  localIndex: number;
  boneOffset: number;
  hitEffect: number;
  hitEffectDecayStart: number;
}

interface VariantPool {
  key: string;
  variant: string;
  mesh: THREE.InstancedMesh;
  material: InstancedSkinnedMaterial;
  depthMaterial: InstancedSkinnedDepthMaterial;
  boneManager: BoneTextureManager;
  geometry: THREE.BufferGeometry;
  texture: THREE.Texture;
  rigInfo: SkinnedRigInfo;
  limbs: Float32Array;
  slots: Map<number, InstanceSlot>;
  freeIndices: number[];
  instanceBoneOffsetAttr: InstanceAttribute;
  instanceHitEffectAttr: InstanceAttribute;
  instanceLightColorAttr: InstanceAttribute;
  instanceTintAttr: InstanceAttribute;
  instanceEmissiveAttr: InstanceAttribute | null;
  emissiveDefault: number;
  /** Pictures still to draw it in whoever is in them ({@link PICTURES_FIRST}). */
  picturesFirst: number;
}

/**
 * How many pictures draw a variant wherever its bodies are, once it has one:
 * its program and its buffers are then made while nobody looks, and not in
 * the frame somebody turns to it.
 */
const PICTURES_FIRST = 120;

const bodyMatrix = new THREE.Matrix4();
const bodyOrigin = new THREE.Vector3();

const HIT_EFFECT_DURATION_MS = 300;
const DEFAULT_HIT_EFFECT_INTENSITY = 0.5;

/**
 * Renders every live instance of a {@link SkinnedFamilyConfig}: one
 * `InstancedMesh` per variant (and per baby variant), skinned on the GPU from
 * a flat bone texture, lit per instance, flashed red on a hit, and shadowed.
 *
 * Instances are addressed by the global slot `allocate` returns. Per frame:
 * `setInstanceMatrix` (the root transform), `setBoneMatrix` /
 * `setBoneMatrices` (each bone relative to its pivot), and
 * `setInstanceLightColor` (the voxel light at the instance). Once per
 * instance, `setInstanceTint` gives one individual its own colouring over
 * the variant's paint. Writes that do not change anything upload nothing.
 *
 * Implements `WarmablePool`, so an {@link InstancedEntityRoster} bakes every
 * variant before play begins.
 */
export class SkinnedInstancePool<
  TVariant extends string = string,
  TInfo extends SkinnedRigInfo = SkinnedRigInfo,
> extends THREE.Group {
  readonly config: SkinnedFamilyConfig<TVariant, THREE.Texture>;

  private variantPools: Map<string, VariantPool> = new Map();
  private scheduled?: Set<VariantPool>;

  /**
   * Skip empty variants between their last bone upload and the next
   * allocation. Off by default. Baking and final slot resets still get
   * their normal upload, including when the page returns from hiding.
   * A slot with a hidden instance remains active.
   */
  get sleepEmptyVariants(): boolean {
    return this.scheduled !== undefined;
  }

  set sleepEmptyVariants(enabled: boolean) {
    if (enabled === this.sleepEmptyVariants) return;
    this.scheduled = enabled ? new Set(this.variantPools.values()) : undefined;
  }

  private ownsVisibility = false;

  /**
   * Update visibility on bake, allocate and free, including the whole group
   * when the last slot leaves. Off by default. This lets a roster skip
   * traversing warmed meshes every frame. Keep unrelated children outside
   * this pool and let it own the visible flags. Disabling restores the
   * default visible group and meshes until the next roster update.
   */
  get managesInstanceVisibility(): boolean {
    return this.ownsVisibility;
  }

  set managesInstanceVisibility(enabled: boolean) {
    if (enabled === this.ownsVisibility) return;
    this.ownsVisibility = enabled;
    this.visible = !enabled || this.globalSlotToVariant.size > 0;
    for (const { mesh } of this.variantPools.values()) {
      mesh.visible = !enabled || mesh.count > 0;
    }
  }

  private globalSlotToVariant: Map<
    number,
    { key: string; localIndex: number }
  > = new Map();
  private nextGlobalSlot = 0;
  private maxInstancesPerVariant: number;
  private variants: Set<string>;
  private textureSource: SkinnedTextureSource;
  private hitEffectIntensity: number;
  private hasHitEffects = false;
  private warnedFullKeys = new Set<string>();

  private zeroMatrix = new THREE.Matrix4().makeScale(0, 0, 0);

  constructor(
    config: SkinnedFamilyConfig<TVariant>,
    maxInstancesPerVariant = 100,
  ) {
    super();
    this.config = config;
    this.name = config.family;
    this.variants = new Set(config.variants);
    this.maxInstancesPerVariant = maxInstancesPerVariant;
    this.textureSource = config.textureSource ?? defaultTextureSource;
    this.hitEffectIntensity =
      config.hitEffectIntensity ?? DEFAULT_HIT_EFFECT_INTENSITY;
  }

  private poolKey(variant: string, isBaby: boolean): string {
    return isBaby ? `${variant}:baby` : variant;
  }

  /// A family without babies serves its adult pool to baby callers, so the
  /// baby flag is resolved against the config before it reaches a key.
  private getOrCreateVariantPool(
    variant: string,
    isBaby: boolean,
  ): VariantPool | undefined {
    const resolvedBaby = isBaby && this.config.hasBabies;
    const existing = this.variantPools.get(this.poolKey(variant, resolvedBaby));
    if (existing) return existing;
    if (
      !this.variants.has(variant) &&
      !this.config.isBakeableVariant?.(variant)
    ) {
      return undefined;
    }
    noteLazyBake(this.config.family, variant);
    return this.initializeVariantPool(variant as TVariant, resolvedBaby);
  }

  warmNextVariant(isWanted?: WantedVariant): boolean {
    return warmNextRosterEntry(
      this.config.variants,
      this.config.hasBabies,
      (variant, isBaby) => this.isSettled(variant, isBaby, isWanted),
      (variant, isBaby) => this.initializeVariantPool(variant, isBaby),
    );
  }

  peekNextVariantKey(isWanted?: WantedVariant): string | null {
    const next = peekNextRosterEntry(
      this.config.variants,
      this.config.hasBabies,
      (variant, isBaby) => this.isSettled(variant, isBaby, isWanted),
    );
    return (
      next && this.textureSource.key(this.config.family, next.type, next.baby)
    );
  }

  warmableVariantCount(isWanted?: WantedVariant): number {
    const { family, variants, hasBabies } = this.config;
    return warmableRosterCount(
      variants,
      hasBabies,
      isWanted && ((variant, isBaby) => isWanted(family, variant, isBaby)),
    );
  }

  /// Whether the warmup has nothing to do for this variant: baked already,
  /// or not one the world wants.
  private isSettled(
    variant: TVariant,
    isBaby: boolean,
    isWanted: WantedVariant | undefined,
  ): boolean {
    return (
      this.variantPools.has(this.poolKey(variant, isBaby)) ||
      isWanted?.(this.config.family, variant, isBaby) === false
    );
  }

  private initializeVariantPool(
    variant: TVariant,
    isBaby: boolean,
  ): VariantPool {
    const config = this.config;
    const max = this.maxInstancesPerVariant;
    const boneCount = familyBoneCount(config, variant);
    const key = this.poolKey(variant, isBaby);

    const geometry = config.buildGeometry(variant, isBaby);
    const measured: SkinnedRigInfo = {
      type: variant,
      boneCount,
      legLength: measureLegLength(geometry),
      meshTop: measureMeshTop(geometry),
      reach: measureMeshReach(geometry),
    };
    const rigInfo = config.rigInfo
      ? { ...measured, ...config.rigInfo(variant, isBaby, measured) }
      : measured;
    const limbs = measureLimbs(geometry, boneCount);
    const texture = this.textureSource.acquire(
      config.family,
      variant,
      isBaby,
      () => config.buildTexture(variant, isBaby),
    );

    const boneManager = new BoneTextureManager(max, boneCount);

    const material = new InstancedSkinnedMaterial(
      boneManager.getTexture(),
      boneManager.getWidth(),
      boneManager.getHeight(),
      boneCount,
      {
        map: texture,
        transparent: false,
        opacity: 1.0,
        side: THREE.DoubleSide,
        depthWrite: true,
        ...(config.surface?.(variant, isBaby) ??
          atlasSurface(config.partCount)),
        receiveShadows: true,
        ...(config.faceShades ? { faceShades: config.faceShades } : {}),
        ...config.material?.(variant, isBaby),
      },
    );

    const mesh = new THREE.InstancedMesh(geometry, material, max);
    mesh.name = `${config.family}:${key}`;
    mesh.frustumCulled = false;
    mesh.count = 0;
    if (this.ownsVisibility) mesh.visible = false;

    const depthMaterial = new InstancedSkinnedDepthMaterial(
      boneManager.getTexture(),
      boneManager.getWidth(),
      boneManager.getHeight(),
      config.hasAlphaCutShadow?.(variant) ? texture : undefined,
    );
    mesh.customDepthMaterial = depthMaterial;
    mesh.castShadow = true;

    for (let i = 0; i < max; i++) {
      mesh.setMatrixAt(i, this.zeroMatrix);
    }
    mesh.instanceMatrix.needsUpdate = true;

    const boneOffsets = new Float32Array(max);
    const hitEffects = new Float32Array(max);
    const lightColors = new Float32Array(max * 3);
    const tints = new Float32Array(max * 3).fill(1);

    for (let i = 0; i < max; i++) {
      boneOffsets[i] = i * boneCount;
      lightColors[i * 3] = 1;
      lightColors[i * 3 + 1] = 1;
      lightColors[i * 3 + 2] = 1;
    }

    const instanceBoneOffsetAttr = new THREE.InstancedBufferAttribute(
      boneOffsets,
      1,
    );
    const instanceHitEffectAttr = new THREE.InstancedBufferAttribute(
      hitEffects,
      1,
    );
    const instanceLightColorAttr = new THREE.InstancedBufferAttribute(
      lightColors,
      3,
    );
    const instanceTintAttr = new THREE.InstancedBufferAttribute(tints, 3);

    geometry.setAttribute("instanceBoneOffset", instanceBoneOffsetAttr);
    geometry.setAttribute("instanceHitEffect", instanceHitEffectAttr);
    geometry.setAttribute("instanceLightColor", instanceLightColorAttr);
    geometry.setAttribute("instanceTint", instanceTintAttr);

    const emissiveDefault = config.emissive?.(variant, isBaby) ?? 0;
    let instanceEmissiveAttr: THREE.InstancedBufferAttribute | null = null;
    if (config.emissive) {
      instanceEmissiveAttr = new THREE.InstancedBufferAttribute(
        new Float32Array(max).fill(emissiveDefault),
        1,
      );
      geometry.setAttribute("instanceEmissive", instanceEmissiveAttr);
    }

    // One buffer per rate, the per-vertex attributes in one and the
    // per-instance ones in another: separately they would pass WebGPU's
    // eight vertex buffers a pipeline may bind.
    const packed = packVertexBuffers(geometry);
    const attributeOf = (name: string) =>
      (packed.get(name) ?? geometry.getAttribute(name)) as InstanceAttribute;

    const freeIndices: number[] = [];
    for (let i = max - 1; i >= 0; i--) {
      freeIndices.push(i);
    }

    const pool: VariantPool = {
      key,
      variant,
      mesh,
      material,
      depthMaterial,
      boneManager,
      geometry,
      texture,
      rigInfo,
      limbs,
      slots: new Map(),
      freeIndices,
      instanceBoneOffsetAttr: attributeOf("instanceBoneOffset"),
      instanceHitEffectAttr: attributeOf("instanceHitEffect"),
      instanceLightColorAttr: attributeOf("instanceLightColor"),
      instanceTintAttr: attributeOf("instanceTint"),
      instanceEmissiveAttr: instanceEmissiveAttr
        ? attributeOf("instanceEmissive")
        : null,
      emissiveDefault,
      picturesFirst: PICTURES_FIRST,
    };

    this.variantPools.set(key, pool);
    this.scheduled?.add(pool);
    this.add(mesh);

    return pool;
  }

  /// A slot for one instance of `variant`, or -1 when the variant is unknown
  /// or its pool is full.
  allocate(variant: TVariant, isBaby = false): number {
    const pool = this.getOrCreateVariantPool(variant, isBaby);
    if (!pool) return -1;
    const localIndex = pool.freeIndices.pop();
    if (localIndex === undefined) {
      this.warnFull(pool.key);
      return -1;
    }

    const boneOffset = pool.boneManager.allocate();

    if (boneOffset === -1) {
      pool.freeIndices.push(localIndex);
      this.warnFull(pool.key);
      return -1;
    }

    const slot: InstanceSlot = {
      localIndex,
      boneOffset,
      hitEffect: 0,
      hitEffectDecayStart: 0,
    };

    pool.slots.set(localIndex, slot);
    if (pool.slots.size === 1) {
      this.scheduled?.add(pool);
      if (this.ownsVisibility) {
        pool.mesh.visible = true;
        this.visible = true;
      }
    }

    pool.instanceBoneOffsetAttr.setX(
      localIndex,
      boneOffset * pool.rigInfo.boneCount,
    );
    markInstanceChanged(pool.instanceBoneOffsetAttr, localIndex);

    pool.mesh.count = Math.max(pool.mesh.count, localIndex + 1);

    const globalSlot = this.nextGlobalSlot++;
    this.globalSlotToVariant.set(globalSlot, { key: pool.key, localIndex });

    return globalSlot;
  }

  free(globalSlot: number): void {
    const mapping = this.globalSlotToVariant.get(globalSlot);
    if (!mapping) return;

    const { key, localIndex } = mapping;
    const pool = this.variantPools.get(key);
    if (!pool) return;

    const slot = pool.slots.get(localIndex);
    if (!slot) return;

    pool.boneManager.free(slot.boneOffset);
    pool.slots.delete(localIndex);
    pool.freeIndices.push(localIndex);

    writeInstanceMatrix(pool.mesh, localIndex, this.zeroMatrix);

    pool.instanceHitEffectAttr.setX(localIndex, 0);
    markInstanceChanged(pool.instanceHitEffectAttr, localIndex);

    // The next body in this slot is someone else, in the variant's own paint.
    writeInstanceColor(pool.instanceTintAttr, localIndex, 1, 1, 1);

    if (pool.instanceEmissiveAttr) {
      pool.instanceEmissiveAttr.setX(localIndex, pool.emissiveDefault);
      markInstanceChanged(pool.instanceEmissiveAttr, localIndex);
    }

    this.updateMeshCount(pool);
    this.globalSlotToVariant.delete(globalSlot);
    if (this.ownsVisibility && pool.slots.size === 0) {
      pool.mesh.visible = false;
      this.visible = this.globalSlotToVariant.size > 0;
    }
  }

  private warnFull(key: string): void {
    if (this.warnedFullKeys.has(key)) return;
    this.warnedFullKeys.add(key);
    console.warn(
      `SkinnedInstancePool(${this.config.family}): no free slots for ${key}`,
    );
  }

  private updateMeshCount(pool: VariantPool): void {
    let maxUsedIndex = -1;
    for (const [index] of pool.slots) {
      if (index > maxUsedIndex) maxUsedIndex = index;
    }
    pool.mesh.count = maxUsedIndex + 1;
  }

  private resolve(
    globalSlot: number,
  ): { pool: VariantPool; slot: InstanceSlot } | null {
    const mapping = this.globalSlotToVariant.get(globalSlot);
    if (!mapping) return null;
    const pool = this.variantPools.get(mapping.key);
    if (!pool) return null;
    const slot = pool.slots.get(mapping.localIndex);
    if (!slot) return null;
    return { pool, slot };
  }

  /// The body `globalSlot` draws: its variant's bind-pose bounds in model
  /// space and the root transform last written by `setInstanceMatrix`
  /// (position, heading, scale). For effects that wrap a body without knowing
  /// its family, such as flames on a burning creature. False when the slot
  /// is not allocated.
  getInstanceFrame(
    globalSlot: number,
    matrix: THREE.Matrix4,
    bounds: THREE.Box3,
  ): boolean {
    const resolved = this.resolve(globalSlot);
    if (!resolved) return false;
    const geometry = resolved.pool.mesh.geometry;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    if (!geometry.boundingBox || geometry.boundingBox.isEmpty()) return false;
    bounds.copy(geometry.boundingBox);
    resolved.pool.mesh.getMatrixAt(resolved.slot.localIndex, matrix);
    return true;
  }

  /// How far the body `globalSlot` draws reaches from its root, in blocks:
  /// its variant's rest-pose reach at the scale of the root transform last
  /// written by `setInstanceMatrix`. A sphere of this radius about the root
  /// holds the body however it is turned, which is the bound the off-screen
  /// test wants (`Entity.offscreenRadius`). 0 when the slot is not
  /// allocated, or is hidden.
  getInstanceReach(globalSlot: number): number {
    const resolved = this.resolve(globalSlot);
    if (!resolved) return 0;
    const elements = resolved.pool.mesh.instanceMatrix.array;
    const offset = resolved.slot.localIndex * 16;
    let scaleSq = 0;
    for (let column = 0; column < 3; column++) {
      const x = elements[offset + column * 4];
      const y = elements[offset + column * 4 + 1];
      const z = elements[offset + column * 4 + 2];
      scaleSq = Math.max(scaleSq, x * x + y * y + z * z);
    }
    return resolved.pool.rigInfo.reach * Math.sqrt(scaleSq);
  }

  setInstanceMatrix(globalSlot: number, matrix: THREE.Matrix4): void {
    const resolved = this.resolve(globalSlot);
    if (!resolved) return;
    writeInstanceMatrix(resolved.pool.mesh, resolved.slot.localIndex, matrix);
  }

  setBoneMatrix(
    globalSlot: number,
    boneIndex: number,
    matrix: THREE.Matrix4,
  ): void {
    const resolved = this.resolve(globalSlot);
    if (!resolved) return;
    resolved.pool.boneManager.setBoneMatrix(
      resolved.slot.boneOffset,
      boneIndex,
      matrix,
    );
  }

  /// Every bone of one instance in a single slot lookup.
  setBoneMatrices(globalSlot: number, matrices: THREE.Matrix4[]): void {
    const resolved = this.resolve(globalSlot);
    if (!resolved) return;
    const { pool, slot } = resolved;
    for (let bone = 0; bone < matrices.length; bone++) {
      pool.boneManager.setBoneMatrix(slot.boneOffset, bone, matrices[bone]);
    }
  }

  /// The same from one flat array, sixteen numbers a bone in the order of
  /// `Matrix4.elements`: for a body of many joints, which can work its pose
  /// out in plain numbers and skip a `Matrix4` and a write per joint.
  setBones(globalSlot: number, bones: Float32Array): void {
    const resolved = this.resolve(globalSlot);
    if (!resolved) return;
    resolved.pool.boneManager.setBones(resolved.slot.boneOffset, bones);
  }

  markHit(globalSlot: number): void {
    const resolved = this.resolve(globalSlot);
    if (!resolved) return;
    resolved.slot.hitEffect = this.hitEffectIntensity;
    resolved.slot.hitEffectDecayStart = performance.now();
    this.hasHitEffects = true;
  }

  setInstanceLightColor(
    globalSlot: number,
    r: number,
    g: number,
    b: number,
  ): void {
    const resolved = this.resolve(globalSlot);
    if (!resolved) return;
    writeInstanceColor(
      resolved.pool.instanceLightColorAttr,
      resolved.slot.localIndex,
      r,
      g,
      b,
    );
  }

  /// One individual's colouring: multiplies the variant's paint on this
  /// instance only, so a herd baked from one atlas can hold darker, paler or
  /// warmer animals at no extra texture or draw call. (1, 1, 1), the default
  /// and what `free` restores, draws the paint as baked. The material spares
  /// the near-white texels (enamel, claws, a glint in the eye), the way a
  /// coat's pigment leaves them. Set it when the slot is taken; it costs
  /// nothing per frame after.
  setInstanceTint(globalSlot: number, r: number, g: number, b: number): void {
    const resolved = this.resolve(globalSlot);
    if (!resolved) return;
    writeInstanceColor(
      resolved.pool.instanceTintAttr,
      resolved.slot.localIndex,
      r,
      g,
      b,
    );
  }

  /// Lights the family's emissive face on one instance (config `emissive`).
  setEmissive(globalSlot: number, value: number): void {
    const resolved = this.resolve(globalSlot);
    const attr = resolved?.pool.instanceEmissiveAttr;
    if (!resolved || !attr) return;
    const index = resolved.slot.localIndex;
    if (attr.getX(index) === value) return;
    attr.setX(index, value);
    markInstanceChanged(attr, index);
  }

  update(_deltaTime: number, renderer: THREE.Renderer): void {
    const scheduled = this.scheduled;
    if (scheduled?.size === 0) return;
    if (this.hasHitEffects) this.updateHitEffects(scheduled);
    for (const pool of scheduled ?? this.variantPools.values()) {
      pool.boneManager.upload(renderer);
      // A hidden tab keeps its dirty rows. Flush the reset before retiring
      // this variant, even if its last occupant left while hidden.
      if (
        scheduled &&
        pool.slots.size === 0 &&
        (typeof document === "undefined" || !document.hidden)
      ) {
        scheduled.delete(pool);
      }
    }
  }

  /**
   * Leaves the variants nobody of whom is in the picture about to be drawn
   * to the shadow views. One draw holds every living body of a variant, so
   * without this a herd behind the camera costs what one in front of it
   * does. Call it for every picture, or through
   * {@link InstancedEntityRoster.cullTo}; a variant draws in its first
   * couple of seconds either way, so that its program is built.
   */
  cullTo(isInPicture: InPictureTest): void {
    for (const pool of this.variantPools.values()) {
      if (pool.slots.size === 0) continue;
      if (pool.picturesFirst > 0) pool.picturesFirst--;
      else if (this.isAnyInPicture(pool, isInPicture))
        returnToEveryView(pool.mesh);
      else leaveToShadowViews(pool.mesh);
    }
  }

  private isAnyInPicture(
    { boneManager, limbs, mesh, slots }: VariantPool,
    isInPicture: InPictureTest,
  ): boolean {
    for (const { boneOffset, localIndex } of slots.values()) {
      mesh.getMatrixAt(localIndex, bodyMatrix);
      bodyMatrix.premultiply(mesh.matrixWorld);
      const scale = bodyMatrix.getMaxScaleOnAxis();
      // Hidden.
      if (scale === 0) continue;
      const { x, y, z } = bodyOrigin.setFromMatrixPosition(bodyMatrix);
      const reach = boneManager.poseReach(boneOffset, limbs) * scale;
      if (isInPicture(x, y, z, reach)) return true;
    }
    return false;
  }

  // Walking the slots of every warmed variant created a map iterator per
  // variant and an entry pair per body, even in frames without a single hit.
  private updateHitEffects(scheduled?: Set<VariantPool>): void {
    const now = performance.now();
    this.hasHitEffects = false;

    for (const pool of scheduled ?? this.variantPools.values()) {
      for (const slot of pool.slots.values()) {
        if (slot.hitEffect > 0) {
          const elapsed = now - slot.hitEffectDecayStart;
          if (elapsed >= HIT_EFFECT_DURATION_MS) {
            slot.hitEffect = 0;
          } else {
            slot.hitEffect =
              this.hitEffectIntensity * (1 - elapsed / HIT_EFFECT_DURATION_MS);
            this.hasHitEffects = true;
          }
          pool.instanceHitEffectAttr.setX(slot.localIndex, slot.hitEffect);
          markInstanceChanged(pool.instanceHitEffectAttr, slot.localIndex);
        }
      }
    }
  }

  /// What the family's `rigInfo` adds, over the measured facts.
  getRigInfo(variant: TVariant, isBaby = false): TInfo | undefined {
    return this.getOrCreateVariantPool(variant, isBaby)?.rigInfo as
      | TInfo
      | undefined;
  }

  /// The variant a live slot was allocated as (its pool key: `variant`, or
  /// `variant:baby`).
  getInstanceType(globalSlot: number): string | undefined {
    return this.globalSlotToVariant.get(globalSlot)?.key;
  }

  getActiveCount(): number {
    let count = 0;
    for (const pool of this.variantPools.values()) {
      count += pool.slots.size;
    }
    return count;
  }

  /// The baked variant pools' meshes, keyed like `getInstanceType`.
  listVariantMeshes(): Map<string, THREE.InstancedMesh> {
    const meshes = new Map<string, THREE.InstancedMesh>();
    for (const pool of this.variantPools.values()) {
      meshes.set(pool.key, pool.mesh);
    }
    return meshes;
  }

  dispose(): void {
    for (const pool of this.variantPools.values()) {
      pool.geometry.dispose();
      pool.material.dispose();
      pool.depthMaterial.dispose();
      pool.boneManager.dispose();
      if (this.textureSource.isPoolOwned) pool.texture.dispose();
    }
    this.variantPools.clear();
    this.scheduled?.clear();
    this.globalSlotToVariant.clear();
    this.hasHitEffects = false;
  }
}
