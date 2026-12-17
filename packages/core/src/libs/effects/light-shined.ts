import {
  Color,
  Material,
  Mesh,
  type NodeMaterial,
  Object3D,
  Vector3,
} from "three/webgpu";

import { World } from "../../core";
import {
  composeEntityLight,
  EntityLightSample,
} from "../../core/world/entity-light";
import { isChunkMaterial } from "../../core/world/shading/chunk-material";
import {
  applyEntityLight,
  entityLightOriginalOf,
  type EntityLightValue,
} from "../../core/world/shading/entity-light";
import {
  analyticFilterTint,
  blockLightCurveRGB,
} from "../../core/world/block-light-transfer";
import { blockLightFloodRemainder } from "../../core/world/local-lights";
import {
  getDownwellingTransmittance,
  WATER_OPTICS,
  WATER_SURFACE_SCATTER_COLOR,
} from "../../core/world/water-optics";
import { ChunkUtils, LightUtils } from "../../utils";
import { NameTag } from "../nametag";

const position = new Vector3();
const tempColor = new Color();
const waterTransmittance = new Color();
const underwaterFill = new Color();
// The analytic lights' hue, written by queryLocalLights and read by
// composeEntityLight through the sample below.
const lightHueScratch: [number, number, number] = [0, 0, 0];
// The flood's colour and the stained glass's share of the analytic light.
const floodCurveScratch: [number, number, number] = [0, 0, 0];
const filterTintScratch: [number, number, number] = [1, 1, 1];
const lightSample: EntityLightSample = {
  sunExposure: 0,
  floodR: 0,
  floodG: 0,
  floodB: 0,
  floodRemainder: 1,
  lightHue: lightHueScratch,
  clusterR: 0,
  clusterG: 0,
  clusterB: 0,
  shadowFactor: 1,
  sunlightIntensity: 1,
  sunColor: new Color(1, 1, 1),
  ambientColor: new Color(1, 1, 1),
  ambientFloor: 0,
  downTransmit: waterTransmittance,
  underwaterFill,
};
const localLightSample = {
  color: [0, 0, 0] as [number, number, number],
  count: 0,
  claim: 0,
  lightHue: lightHueScratch,
  windowFade: 1,
};
const localLightQueryOptions = { floodMask: 1, timeMs: 0 };
const floodRemainderArgs = { scaledClaim: 0, floodLevel: 0, windowFade: 1 };

type IgnoredType = abstract new (...args: never[]) => object;

type MaterialOwner = {
  root: Object3D | null;
  /** The light the material is drawn in, which the root's update eases. */
  lightUniform: EntityLightValue;
  copyOf: Material | null;
};

const isMesh = (object: Object3D): object is Mesh => object instanceof Mesh;

const isWithin = (object: Object3D, ancestor: Object3D) => {
  for (let node: Object3D | null = object; node; node = node.parent) {
    if (node === ancestor) return true;
  }
  return false;
};

/** A light this close to its target (per channel) is put on it. */
const SETTLE_EPSILON = 1 / 1024;

const lightCountOf = (object: Object3D): number => {
  const lights = object.userData.lightUniforms as unknown[] | undefined;
  return lights ? lights.length : 0;
};

/** Whether every light of `object` stands exactly on `color`. */
const areLightsOn = (object: Object3D, color: Color): boolean => {
  const lights = object.userData.lightUniforms as
    | { value: Color }[]
    | undefined;
  if (!lights) return true;
  for (let i = 0; i < lights.length; i++) {
    const value = lights[i].value;
    if (value.r !== color.r || value.g !== color.g || value.b !== color.b) {
      return false;
    }
  }
  return true;
};

/** Puts each light of `object` within a hair of `color` exactly on it. */
const landLights = (object: Object3D, color: Color) => {
  const lights = object.userData.lightUniforms as
    | { value: Color }[]
    | undefined;
  if (!lights) return;
  for (let i = 0; i < lights.length; i++) {
    const value = lights[i].value;
    if (
      Math.abs(value.r - color.r) <= SETTLE_EPSILON &&
      Math.abs(value.g - color.g) <= SETTLE_EPSILON &&
      Math.abs(value.b - color.b) <= SETTLE_EPSILON
    ) {
      value.copy(color);
    }
  }
};

/** Whether `object`'s ancestor chain ends in a Scene, i.e. it can be drawn. */
const isUnderScene = (object: Object3D): boolean => {
  let root = object;
  while (root.parent) root = root.parent;
  return (root as { isScene?: boolean }).isScene === true;
};

export type LightShinedOptions = {
  /**
   * The lerping factor of the brightness of each mesh. Defaults to `0.1`.
   */
  lerpFactor: number;
  /**
   * Cap on the composed light multiplier, applied after tone mapping. The
   * composition already runs through the chunk shader's ACES curve, which
   * tops out near `1.03`, so this only trims that asymptote: the materials
   * under this effect are unlit and untonemapped, and any multiplier past
   * `1` pushes their texture toward white. Defaults to `1`.
   */
  maxBrightness: number;
  /**
   * Frames between fresh light samples for a stationary object. Each sample
   * pays a sun raycast, a water-column walk, and a local-light query, while
   * the sampled color is only ever consumed through the per-frame
   * `lerpFactor` smoothing — a filter whose settling time is already several
   * frames long, so a stationary object cannot display the difference
   * between "sampled every frame" and "sampled every few frames". Objects
   * are phase-staggered so the samples spread across frames instead of
   * bunching. Defaults to `4`.
   */
  sampleIntervalFrames: number;
  /**
   * Movement in blocks past which an object is resampled immediately
   * instead of waiting out its interval: light data is voxel-grained, so a
   * fast mover can cross into differently-lit voxels between scheduled
   * samples. Defaults to `0.5`.
   */
  resampleDistance: number;
  /**
   * Skip a registered object whose ancestors do not end in a `Scene`. The
   * entity manager releases an entity by detaching its root, so an object
   * lit below that root (a character inside its entity) keeps a parent and
   * would otherwise be traversed, resampled and lerped every frame although
   * nothing draws it. Registering and removing in pairs is still the rule;
   * this only bounds the cost of a missed remove. Needs every lit object to
   * live under a real `Scene` (the world, an overlay scene), so it is off
   * by default. Defaults to `false`.
   */
  skipDetached: boolean;
  /**
   * Read sun and RGB from one packed chunk word, then reuse the transfer
   * curve prepared for local lights. Leaves the sample cadence unchanged.
   * Off by default so custom World.getLightValuesAt implementations run.
   */
  packedSamples?: boolean;
  /**
   * Use packed voxel reads on shadow rays. Off by default. Enable when
   * the chunk words supply block identity, without custom getBlockAt or
   * getVoxel lookups. Ray distance, shapes and lighting stay the same.
   */
  packedShadowRays?: boolean;
};

const PACKED_RAY = { packed: true } as const;

const defaultOptions: LightShinedOptions = {
  lerpFactor: 0.1,
  maxBrightness: 1,
  sampleIntervalFrames: 4,
  resampleDistance: 0.5,
  skipDetached: false,
  packedSamples: false,
  packedShadowRays: false,
};

type LightSample = {
  color: Color;
  position: Vector3;
  phase: number;
  /**
   * The {@link LightShined.settleEpoch} at which the root's subtree was last
   * walked and held no lights but the root's own, or -1.
   */
  aloneAt: number;
  /** Passed over while hidden; its lights are put right when it returns. */
  isParked: boolean;
};

/**
 * Mark a material as its own light source, so the voxel-light effects leave
 * it alone. A lamp lens, a screen, or a glowing sign must not be multiplied
 * by the light around it: that would put the emitter out in exactly the dark
 * it was lit for. Honored by {@link LightShined} and by the Arm's
 * held-object lighting and shadow shaders.
 */
export function markSelfIlluminated(material: Material): void {
  material.userData.isSelfIlluminated = true;
}

export function isSelfIlluminated(material: Material): boolean {
  return material.userData.isSelfIlluminated === true;
}

/**
 * A class that allows mesh to dynamically change brightness based on the voxel light level at their position.
 *
 * By default, `VOXELIZE.NameTag` is ignored by this effect.
 *
 * # Example
 * ```ts
 * // Create a light shined effect manager.
 * const lightShined = new VOXELIZE.LightShined();
 *
 * // Add the effect to a mesh.
 * lightShined.add(character);
 *
 * // In the render loop, update the effect.
 * lightShined.update();
 * ```
 *
 * ![Example](/img/docs/light-shined.png)
 *
 * @category Effects
 */
export class LightShined {
  /**
   * Parameters to customize the effect.
   */
  public options: LightShinedOptions;

  /**
   * The roots visited by {@link update}. Suspended roots stay registered
   * outside this set until resumed or removed.
   */
  public list: Set<Object3D> = new Set();

  private readonly suspended = new Set<Object3D>();

  /**
   * A list of types that are ignored by this effect.
   */
  public ignored: Set<IgnoredType> = new Set();

  private positionOverrides = new Map<Object3D, Vector3>();

  private samples = new Map<Object3D, LightSample>();

  private frameIndex = 0;

  private nextSamplePhase = 0;

  /**
   * Moves on whenever the shined set or a shined subtree changes, which
   * sends every resting root through one more full update: a root shined
   * inside another has its lights eased by both, so the outer one may not
   * rest on a walk made before the inner one arrived.
   */
  private settleEpoch = 0;

  /** The root being walked, and whether a node below it carries lights. */
  private walkRoot: Object3D | null = null;
  private walkMetNestedLights = false;

  /**
   * The shined root a hooked node sets new materials up for. Weak, so a
   * dropped subtree is not kept alive by the effect.
   */
  private owners = new WeakMap<Object3D, Object3D>();

  /**
   * Every material this effect has set up: the shined root whose light
   * uniform it carries (null once that root is removed, so the entry does
   * not keep it alive and the next root to meet the material adopts it),
   * that uniform, and, for a copy, the material it was copied from.
   */
  private materialOwners = new WeakMap<Material, MaterialOwner>();

  /** The materials set up for each root, released when it is removed. */
  private rootMaterials = new WeakMap<Object3D, Material[]>();

  /**
   * The copies made for each root, by the material copied, so every mesh
   * of one root shares one copy; disposed when the root is removed.
   */
  private ownedCopies = new WeakMap<Object3D, Map<Material, Material>>();

  /**
   * Construct a light shined effect manager.
   *
   * @param world The world that the effect is applied to.
   * @param options Parameters to customize the effect.
   */
  constructor(
    public world: World,
    options: Partial<LightShinedOptions> = {},
  ) {
    this.options = { ...defaultOptions, ...options };

    this.ignore(NameTag);
  }

  /**
   * Add an object to be affected by this effect.
   *
   * @param obj A THREE.JS object to be shined on.
   */
  add = (obj: Object3D) => {
    this.suspended.delete(obj);
    this.list.add(obj);
    this.settleEpoch++;
    this.setupLightMaterials(obj);
  };

  /**
   * Pause updates for an independent root while it is out of use. Keeps
   * its materials, child listeners and position override. On resume the
   * first visible update takes fresh light immediately. This does not set
   * visibility or change the light applied by a separately registered
   * ancestor. Unregistered roots and repeated requests are ignored.
   *
   * @example
   * ```ts
   * lightShined.add(model);
   * lightShined.setSuspended(model, true);  // park with its column
   * lightShined.setSuspended(model, false); // show it again
   * lightShined.remove(model);              // release permanently
   * ```
   */
  setSuspended = (obj: Object3D, suspended: boolean): void => {
    if (suspended) {
      if (!this.list.delete(obj)) return;
      this.suspended.add(obj);
      const sample = this.samples.get(obj);
      if (sample) sample.isParked = true;
    } else if (this.suspended.delete(obj)) {
      this.list.add(obj);
    }
  };

  /**
   * Remove an object from being affected by this effect
   *
   * @param obj The object to be removed from the effect.
   */
  remove = (obj: Object3D) => {
    this.list.delete(obj);
    this.suspended.delete(obj);
    this.settleEpoch++;
    this.samples.delete(obj);
    this.positionOverrides.delete(obj);
    this.unhookSubtree(obj, obj);
    const materials = this.rootMaterials.get(obj);
    if (materials) {
      for (const material of materials) {
        const owner = this.materialOwners.get(material);
        if (owner?.root === obj) owner.root = null;
      }
      this.rootMaterials.delete(obj);
    }
    const copies = this.ownedCopies.get(obj);
    if (copies) {
      // Only the copied material: its map and program stay shared.
      for (const copy of copies.values()) copy.dispose();
      this.ownedCopies.delete(obj);
    }
  };

  /**
   * Let go of every shined object: their subtree listeners, the light
   * uniforms and the copies made for them. Materials it set up that outlive
   * it keep a hook that holds nothing of the effect, and the next effect to
   * meet them lights them again.
   */
  dispose = () => {
    for (const obj of [...this.list, ...this.suspended]) this.remove(obj);
    this.positionOverrides.clear();
  };

  /**
   * Update the light shined effect. This fetches the light level at the position of
   * each object and recursively updates the brightness of the object.
   *
   * This should be called in the render loop.
   */
  update = () => {
    this.frameIndex++;
    this.list.forEach((obj) => {
      this.recursiveUpdate(obj);
    });
  };

  setPositionOverride = (obj: Object3D, position: Vector3) => {
    this.positionOverrides.set(obj, position);
  };

  clearPositionOverride = (obj: Object3D) => {
    this.positionOverrides.delete(obj);
  };

  ignore = (...types: IgnoredType[]) => {
    types.forEach((type) => {
      this.ignored.add(type);
    });
  };

  private setupMaterial = (root: Object3D, material: Material) => {
    if (
      !(material as NodeMaterial).isNodeMaterial ||
      isChunkMaterial(material) ||
      this.materialOwners.has(material) ||
      material.userData.heldObjectLighting === true ||
      // A material that builds the voxel light in itself (an instanced
      // drop, an arrow, a natural creature's body) would be lit twice.
      material.userData.lightEffectSetup === true ||
      isSelfIlluminated(material)
    ) {
      return;
    }

    // Composed over the material's own nodes; a material an earlier
    // effect lit (a world since switched away from) is recomposed from the
    // nodes it had before that one.
    const lightUniform: EntityLightValue = { value: new Color(1, 1, 1) };
    this.materialOwners.set(material, { root, lightUniform, copyOf: null });
    this.trackRootMaterial(root, material);
    applyEntityLight(
      material as NodeMaterial,
      lightUniform,
      this.world.lightCones.uniforms,
    );
    if (!root.userData.lightUniforms) {
      root.userData.lightUniforms = [];
    }
    root.userData.lightUniforms.push(lightUniform);
  };

  /**
   * The material `mesh` should draw with under `root`. A material carries
   * one light uniform, so one another shined root already set up (every
   * pot of one plant shares the cached block mesh's materials, for
   * instance) would show that root's light here, or a frozen value once
   * it is gone: this mesh gets a copy set up for `root`, one per root and
   * material however many of the root's meshes share it. A mesh inside the
   * owning root's own subtree keeps sharing, lit as part of it. A material
   * whose root was removed is adopted by the next root that meets it (its
   * uniform joins that root's), so churn does not pile up copies.
   */
  private claimMaterial = (
    root: Object3D,
    mesh: Mesh,
    material: Material,
  ): Material => {
    const owner = this.materialOwners.get(material);
    if (!owner) {
      this.setupMaterial(root, material);
      return material;
    }
    if (owner.root === null) {
      this.adoptMaterial(root, material, owner);
      return material;
    }
    if (owner.root === root || isWithin(mesh, owner.root)) return material;

    let copies = this.ownedCopies.get(root);
    const existing = copies?.get(material);
    if (existing) return existing;
    const copy = material.clone() as NodeMaterial;
    // The copy starts from the material's own nodes, not from the light
    // the original root composed in.
    const original = entityLightOriginalOf(material as NodeMaterial);
    if (original) {
      copy.colorNode = original.colorNode;
      copy.outputNode = original.outputNode;
    }
    this.setupMaterial(root, copy);
    const copyOwner = this.materialOwners.get(copy);
    if (copyOwner) copyOwner.copyOf = material;
    if (!copies) {
      copies = new Map();
      this.ownedCopies.set(root, copies);
    }
    copies.set(material, copy);
    return copy;
  };

  private adoptMaterial = (
    root: Object3D,
    material: Material,
    owner: MaterialOwner,
  ) => {
    owner.root = root;
    if (!root.userData.lightUniforms) root.userData.lightUniforms = [];
    const uniforms = root.userData.lightUniforms as { value: Color }[];
    if (!uniforms.includes(owner.lightUniform))
      uniforms.push(owner.lightUniform);
    this.trackRootMaterial(root, material);
    if (owner.copyOf) {
      let copies = this.ownedCopies.get(root);
      if (!copies) {
        copies = new Map();
        this.ownedCopies.set(root, copies);
      }
      copies.set(owner.copyOf, material);
    }
  };

  private trackRootMaterial = (root: Object3D, material: Material) => {
    const materials = this.rootMaterials.get(root);
    if (materials) materials.push(material);
    else this.rootMaterials.set(root, [material]);
  };

  private setupObjectAndChildren = (root: Object3D, object: Object3D) => {
    if (isMesh(object)) {
      if (Array.isArray(object.material)) {
        const materials = object.material;
        for (let i = 0; i < materials.length; i++) {
          materials[i] = this.claimMaterial(root, object, materials[i]);
        }
      } else {
        const claimed = this.claimMaterial(root, object, object.material);
        if (claimed !== object.material) object.material = claimed;
      }
    }
    for (const child of object.children) {
      this.setupObjectAndChildren(root, child);
    }
  };

  private setupLightMaterials = (obj: Object3D) => {
    // Setup initial materials
    this.setupObjectAndChildren(obj, obj);

    if (this.hookSubtree(obj, obj)) {
      obj.userData.justChanged = true;
    }
  };

  /**
   * Listen on every node of a shined subtree for children added later
   * (equipment, hats, bubbles), so their materials are set up before their
   * first draw. One shared listener pair for every node; returns whether
   * the subtree holds a mesh, which is when the first update snaps the
   * light instead of easing into it.
   */
  private hookSubtree = (root: Object3D, object: Object3D): boolean => {
    let hasMesh = false;
    object.traverse((node) => {
      if (isMesh(node)) hasMesh = true;
      // A node another shined root already hooks keeps that owner: its
      // new children's lights ride with the root that registered first.
      if (this.owners.has(node)) return;
      this.owners.set(node, root);
      node.addEventListener("childadded", this.onChildAdded);
      node.addEventListener("childremoved", this.onChildRemoved);
    });
    return hasMesh;
  };

  private unhookSubtree = (root: Object3D, object: Object3D) => {
    object.traverse((node) => {
      if (this.owners.get(node) !== root) return;
      this.owners.delete(node);
      node.removeEventListener("childadded", this.onChildAdded);
      node.removeEventListener("childremoved", this.onChildRemoved);
    });
  };

  private onChildAdded = (event: { child: Object3D; target: Object3D }) => {
    const root = this.owners.get(event.target);
    if (!root) return;
    this.setupObjectAndChildren(root, event.child);
    if (this.hookSubtree(root, event.child)) {
      root.userData.justChanged = true;
      this.settleEpoch++;
    }
  };

  private onChildRemoved = (event: { child: Object3D; target: Object3D }) => {
    const root = this.owners.get(event.target);
    if (!root) return;
    this.unhookSubtree(root, event.child);
  };

  private updateObject = (obj: Object3D, color: Color) => {
    for (const type of this.ignored) {
      if (obj instanceof type) return;
    }

    if (obj.userData.lightUniforms) {
      if (obj !== this.walkRoot && lightCountOf(obj) > 0) {
        this.walkMetNestedLights = true;
      }
      obj.userData.lightUniforms.forEach((uniform: { value: Color }) => {
        if (obj.userData.justChanged) {
          uniform.value.copy(color);
        } else {
          uniform.value.lerp(color, this.options.lerpFactor);
        }
        // Apply the brightness cap
        uniform.value.r = Math.min(uniform.value.r, this.options.maxBrightness);
        uniform.value.g = Math.min(uniform.value.g, this.options.maxBrightness);
        uniform.value.b = Math.min(uniform.value.b, this.options.maxBrightness);
      });
    }
    obj.userData.justChanged = false;
  };

  private recursiveUpdate = (obj: Object3D, color: Color | null = null) => {
    if (!obj.parent) return;
    // Hidden, so nothing draws it: no sample, no easing. Shown again it
    // takes the light of where it stands outright, like a new arrival,
    // rather than easing out of whatever it was hidden in.
    if (!obj.visible) {
      const parked = this.samples.get(obj);
      if (parked) parked.isParked = true;
      return;
    }
    if (this.options.skipDetached && !isUnderScene(obj)) return;

    for (const type of this.ignored) {
      if (obj instanceof type) return;
    }

    let sample: LightSample | null = null;
    if (color === null) {
      const override = this.positionOverrides.get(obj);
      if (override) {
        position.copy(override);
      } else {
        obj.getWorldPosition(position);
      }

      const returning = this.samples.get(obj);
      if (returning?.isParked) {
        returning.isParked = false;
        obj.userData.justChanged = true;
      }
      sample = this.sampleLight(obj, position);
      color = sample.color;
      // At rest: every light already stands on this colour, and easing
      // toward it again would write the same numbers into the subtree.
      if (
        sample.aloneAt === this.settleEpoch &&
        obj.userData.justChanged !== true &&
        areLightsOn(obj, color)
      ) {
        return;
      }
    }

    const target = color;
    this.walkRoot = obj;
    this.walkMetNestedLights = false;
    obj.traverse((child) => {
      this.updateObject(child, target);
    });
    this.walkRoot = null;
    if (!sample) return;
    // A root with lit nodes below it never rests: it eases their lights
    // too, every frame, against whatever those nodes' own roots do.
    if (this.walkMetNestedLights) {
      sample.aloneAt = -1;
      return;
    }
    sample.aloneAt = this.settleEpoch;
    landLights(obj, target);
  };

  /** The cached target color for an object, refreshed on its stagger phase,
   * on real movement, or on a material swap — never merely because another
   * frame elapsed. The per-frame smoothing in updateObject is what consumers
   * see; it keeps running against the cached target every frame. */
  private sampleLight = (
    obj: Object3D,
    worldPosition: Vector3,
  ): LightSample => {
    let sample = this.samples.get(obj);

    if (!sample) {
      sample = {
        color: new Color(),
        position: new Vector3(),
        phase: this.nextSamplePhase++,
        aloneAt: -1,
        isParked: false,
      };
      this.samples.set(obj, sample);
      sample.color.copy(this.computeShaderBasedLight(worldPosition));
      sample.position.copy(worldPosition);
      return sample;
    }

    const interval = Math.max(1, this.options.sampleIntervalFrames);
    const isDue = (this.frameIndex + sample.phase) % interval === 0;
    const hasMoved =
      sample.position.distanceToSquared(worldPosition) >
      this.options.resampleDistance * this.options.resampleDistance;

    if (isDue || hasMoved || obj.userData.justChanged === true) {
      sample.color.copy(this.computeShaderBasedLight(worldPosition));
      sample.position.copy(worldPosition);
    }

    return sample;
  };

  /**
   * The light an object standing at `position` is shaded with, composed
   * the way the chunk shader lights the block there (capped at
   * `maxBrightness`). The returned colour is reused: copy it to keep it.
   * Instanced entities light their instances from this.
   */
  lightAt = (position: Vector3): Color => {
    return this.computeShaderBasedLight(position);
  };

  /**
   * Gather the chunk shader's inputs at a point — flood light, sun
   * exposure and shadow, the water column, the analytic lights in the cell
   * and their flood-ownership claim — and compose them exactly the way the
   * fragment program does (`composeEntityLight`), so the object and the
   * block it stands on agree on brightness under any sky.
   */
  private computeShaderBasedLight(pos: Vector3): Color {
    const { sunlightIntensity, minLightLevel, baseAmbient } =
      this.world.chunkRenderer.uniforms;
    const { sunColor, ambientColor } =
      this.world.chunkRenderer.shaderLightingUniforms;
    const maxLightLevel = this.world.options.maxLightLevel;

    const packed = this.options.packedSamples;
    if (packed) {
      const x = Math.floor(pos.x);
      const y = Math.floor(pos.y);
      const z = Math.floor(pos.z);
      const chunk = this.world.getChunkByPosition(x, y, z);
      const raw = chunk?.getRawLight(x, y, z) ?? 0;
      // getRawLight reads zero beyond the data. getSunlight treats the
      // sky above a loaded column as open, and a missing column as dark.
      lightSample.sunExposure =
        (chunk && y >= chunk.options.maxHeight
          ? chunk.options.maxLightLevel
          : LightUtils.extractSunlight(raw)) / maxLightLevel;
      lightSample.floodR = LightUtils.extractRedLight(raw) / maxLightLevel;
      lightSample.floodG = LightUtils.extractGreenLight(raw) / maxLightLevel;
      lightSample.floodB = LightUtils.extractBlueLight(raw) / maxLightLevel;
    } else {
      const voxel = ChunkUtils.mapWorldToVoxel(pos.toArray());
      const lightValues = this.world.getLightValuesAt(...voxel);

      lightSample.sunExposure = lightValues
        ? lightValues.sunlight / maxLightLevel
        : 0;
      lightSample.floodR = lightValues ? lightValues.red / maxLightLevel : 0;
      lightSample.floodG = lightValues ? lightValues.green / maxLightLevel : 0;
      lightSample.floodB = lightValues ? lightValues.blue / maxLightLevel : 0;
    }
    lightSample.shadowFactor = this.computeShadowFactor(pos);
    lightSample.sunlightIntensity = sunlightIntensity.value;
    lightSample.sunColor.copy(sunColor.value);
    lightSample.ambientColor.copy(ambientColor.value);
    lightSample.ambientFloor = Math.max(
      minLightLevel.value + baseAmbient.value,
      0,
    );

    // The water column above the point attenuates every sun-path term and
    // adds the surface's scattered fill, as `downTransmit` and
    // `underwaterFill` do for a submerged fragment.
    const column = this.world.measureWaterColumnAt(pos.x, pos.y, pos.z);
    getDownwellingTransmittance(column?.depth ?? 0, waterTransmittance);
    const fillStrength = column
      ? WATER_OPTICS.scatterFillSunStrength * sunlightIntensity.value +
        WATER_OPTICS.scatterFillBase
      : 0;
    underwaterFill
      .copy(WATER_SURFACE_SCATTER_COLOR)
      .multiplyScalar(fillStrength)
      .multiply(waterTransmittance);

    // Clustered local lights (held torches, projectiles, analytic block
    // emitters) shine on entities the same way they shine on the world —
    // including the flood-mask occlusion term, so a character behind a wall
    // stops picking up the tint of the torch the wall blocks.
    const floodLevel = Math.max(
      lightSample.floodR,
      lightSample.floodG,
      lightSample.floodB,
    );
    const knee = this.world.localLights.options.maskKnee;
    const t = Math.min(Math.max(floodLevel / Math.max(knee, 1e-4), 0), 1);
    localLightSample.color[0] = 0;
    localLightSample.color[1] = 0;
    localLightSample.color[2] = 0;
    localLightSample.claim = 0;
    localLightSample.windowFade = 1;
    localLightQueryOptions.floodMask = t * t * (3 - 2 * t);
    localLightQueryOptions.timeMs = performance.now();
    this.world.localLights.queryLocalLights(
      pos,
      localLightSample,
      localLightQueryOptions,
    );
    // What stained glass took from the flood on its way here, the lamp's
    // analytic light loses too (`analyticFilterTint`), as on the chunks.
    blockLightCurveRGB(
      lightSample.floodR,
      lightSample.floodG,
      lightSample.floodB,
      floodCurveScratch,
      localLightSample.lightHue,
    );
    analyticFilterTint(
      floodCurveScratch,
      localLightSample.lightHue,
      filterTintScratch,
    );
    lightSample.clusterR = localLightSample.color[0] * filterTintScratch[0];
    lightSample.clusterG = localLightSample.color[1] * filterTintScratch[1];
    lightSample.clusterB = localLightSample.color[2] * filterTintScratch[2];

    // Ownership blend, mirroring the chunk shader: where selected analytic
    // lights claim this entity, the baked flood tint yields in proportion
    // so the entity is never lit by both models; beyond their reach (or
    // with local lights off) the legacy flood tint stands untouched. The
    // remainder helper uses the shader's smoothstep denominator on the raw
    // flood level, so the entity and the block it stands on agree on how
    // much flood survives.
    floodRemainderArgs.scaledClaim =
      localLightSample.claim * this.world.localLights.blockLightOwnership;
    floodRemainderArgs.floodLevel = floodLevel;
    floodRemainderArgs.windowFade = localLightSample.windowFade;
    lightSample.floodRemainder = blockLightFloodRemainder(floodRemainderArgs);

    composeEntityLight(
      lightSample,
      tempColor,
      packed ? floodCurveScratch : undefined,
    );
    return tempColor.setRGB(
      Math.min(tempColor.r, this.options.maxBrightness),
      Math.min(tempColor.g, this.options.maxBrightness),
      Math.min(tempColor.b, this.options.maxBrightness),
    );
  }

  private computeShadowFactor(pos: Vector3): number {
    if (!this.world.csmRenderer) return 1.0;

    const { sunDirection, shadowStrength } =
      this.world.chunkRenderer.shaderLightingUniforms;

    if (shadowStrength.value < 0.01) return 1.0;

    const dir: [number, number, number] = [
      sunDirection.value.x,
      sunDirection.value.y,
      sunDirection.value.z,
    ];
    const maxDist = 64;

    const hit = this.world.raycastVoxels(
      pos.toArray() as [number, number, number],
      dir,
      maxDist,
      this.options.packedShadowRays ? PACKED_RAY : undefined,
    );

    if (hit) {
      return 1.0 - shadowStrength.value;
    }

    return 1.0;
  }
}
