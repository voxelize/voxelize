import { vec4 } from "three/tsl";
import * as THREE from "three/webgpu";
import {
  Box3,
  Camera,
  DepthTexture,
  Frustum,
  Group,
  Matrix4,
  NodeMaterial,
  Object3D,
  OrthographicCamera,
  type Renderer,
  RenderTarget,
  Scene,
  Sphere,
  Texture,
  UnsignedIntType,
  Vector3,
} from "three/webgpu";

import { renderClearing } from "./clearing-render";
import { boundsIntersectSphere } from "./dynamic-caster-bounds";
import type { GpuTerrainBucket } from "./gpu-terrain-bucket";
import { OuterShadowQueue, type ShadowRefresh } from "./outer-shadows";
import { ScissoredDepthClear } from "./scissored-depth-clear";
import {
  BorrowedCasterScene,
  isMarkedNeverCaster,
  isNonCasterEffect,
  markShadowView,
} from "./shadow-casters";

export interface CSMConfig {
  /**
   * Optionally omit leaf meshes known to be empty in this opaque pass.
   * Call omit synchronously for each leaf. Visibility is restored before
   * any other pass. Forced warmup bypasses this hook.
   */
  forEachEmptyCaster?: (camera: Camera, omit: (leaf: Object3D) => void) => void;
  cascades: number;
  /** Coalesce redraws after the first cascade. Off by default. */
  outerShadowRefresh?: readonly ShadowRefresh[];
  /**
   * Draw each near cascade's transmission and lattice together so terrain
   * can reuse the camera's packed sections. With retainOuterTransmittance,
   * clear the first camera's two cells together. The atlas layout stays fixed.
   * Off by default, which draws all transmission passes before any lattice.
   */
  pairTranslucentPasses?: boolean;
  /** Keep the second camera's static transmission until it draws. Off by default. */
  retainOuterTransmittance?: boolean;
  /** Update camera children during the view test. Defaults to true. */
  updateCameraChildrenOnCull?: boolean;
  shadowMapSize: number;
  /**
   * Map size for cascades past the first. The far cascades cover tens of
   * times the near cascade's area, so their texel density per block is far
   * higher than it needs to be at the near cascade's resolution — and a far
   * cascade re-render's depth-write cost is what turns a shadow refresh
   * into a dropped frame at high display resolutions.
   */
  farShadowMapSize: number;
  /**
   * Shadow strength at or below which cascade re-renders are skipped
   * entirely. During the dusk handoff the light azimuth swings 180 degrees
   * from sun to moon while the same curve fades shadows to invisibility;
   * re-rendering every cascade to track a swing nobody can see is the
   * single most expensive thing the renderer does all day.
   */
  shadowStrengthRenderFloor: number;
  /**
   * Light-direction speed, in radians per second, above which direction
   * changes stop marking cascades dirty. The day-cycle drift turns the
   * light at most 0.005 rad/s on a twenty-minute day; the dusk sun-to-moon
   * handoff swings it twenty times faster, fast enough that shadows
   * re-rendered mid-swing are stale by the time they are sampled. The
   * skipped motion keeps accumulating against the dirty threshold, so the
   * first calm frame after a swing (or a time-command jump) still
   * refreshes every cascade at the settled direction.
   *
   * A speed rather than a per-frame step: the same drift is a bigger step
   * on a longer frame, and a per-frame cap read it as a swing on every page
   * below about 52 fps, so the cascades stopped following the sun there.
   */
  maxLightSwingPerSecond: number;
  /**
   * Player movement (blocks per frame) below which the camera counts as
   * still. Control smoothing approaches its target asymptotically and
   * never lands bit-exactly, so an exact-equality stillness test never
   * fires; this floor sits well above that residue and well below any
   * motion a player could perceive.
   */
  stillCameraPositionEpsilon: number;
  /**
   * Max absolute per-element view-projection delta below which the camera
   * counts as still, catching rotation the positional test cannot see.
   */
  stillCameraMatrixEpsilon: number;
  maxShadowDistance: number;
  shadowBias: number;
  shadowNormalBias: number;
  shadowSlopeBiasScale: number;
  shadowSlopeBiasMin: number;
  shadowTopFaceBiasScale: number;
  shadowSideFaceBiasScale: number;
  isDepthPolygonOffsetEnabled: boolean;
  depthPolygonOffsetFactor: number;
  depthPolygonOffsetUnits: number;
  lightMargin: number;
  shadowCasterDistance: number;
  entityShadowFrameInterval: number;
}

interface Cascade {
  renderTarget: RenderTarget;
  camera: OrthographicCamera;
  matrix: Matrix4;
  split: number;
  /**
   * The grid cell its fit is centred on, seen from the light: whole texels
   * of `texelSize` along the map's own axes and the light's ray. With the
   * light it was fitted to, that is all a fit is made of.
   */
  cell: Vector3;
  texelSize: number;
  light: Vector3;
}

/**
 * How far past its grid cell, in texels, the player may stand before a
 * cascade is fitted anew. Someone standing on the line between two cells is
 * never quite still: a body settles by a thousandth of a block and back, and
 * each time would draw the whole map again.
 */
const FIT_SLACK_TEXELS = 0.25;

/**
 * Blocks from the player within which entities cast dynamic shadows. The
 * cascade entity refresh and the caller's decision of whether any entity is
 * worth a refresh at all must agree on this number, or entities outside it
 * trigger full cascade re-renders for shadows that are then distance-culled
 * before drawing.
 */
export const ENTITY_SHADOW_DISTANCE = 32;

/**
 * How far an entity's body reaches from its origin, in blocks, for a caster
 * much larger than a creature: its `userData.shadowReach`, and 0 for
 * everything else. The entity shadow distance and a cascade's frustum are
 * tested against a sphere of this radius about the origin, where a creature
 * is tested as a point. So a body eighty blocks long casts a moving shadow
 * where its flank passes the player though its origin is far off; left to
 * the scene pass like any far entity, it would lay down the shadow of
 * wherever it was when the cascade was last drawn and leave it there.
 * The caller's check of whether any entity is worth a refresh must add the
 * same reach.
 */
export function shadowReachOf(entity: Object3D): number {
  const reach = entity.userData.shadowReach;
  return typeof reach === "number" && reach > 0 ? reach : 0;
}

/**
 * Margin added when testing a pool's instance-origin bounds against the
 * entity shadow sphere: a creature's silhouette reaches past its origin by
 * up to its body radius, and bounds fold origins only.
 */
const ENTITY_CASTER_BODY_RADIUS = 1.6;

/**
 * Cascades below this index draw the dynamic casters (entities and
 * instanced pools). The far cascade redraws too rarely for a moving caster
 * to leave anything but a stale imprint, so it never draws them.
 */
const NEAR_CASTER_CASCADES = 2;

const defaultConfig: CSMConfig = {
  cascades: 3,
  shadowMapSize: 2048,
  farShadowMapSize: 2048,
  shadowStrengthRenderFloor: 0.15,
  maxLightSwingPerSecond: 0.01,
  stillCameraPositionEpsilon: 0.0005,
  stillCameraMatrixEpsilon: 0.0005,
  maxShadowDistance: 128,
  shadowBias: 0.00018,
  shadowNormalBias: 0.0015,
  shadowSlopeBiasScale: 0.0012,
  shadowSlopeBiasMin: 0.00012,
  shadowTopFaceBiasScale: 1.0,
  shadowSideFaceBiasScale: 1.0,
  isDepthPolygonOffsetEnabled: true,
  depthPolygonOffsetFactor: 1.0,
  depthPolygonOffsetUnits: 4.0,
  lightMargin: 32,
  shadowCasterDistance: 200,
  entityShadowFrameInterval: 3,
};

type VisibilitySnapshot = {
  object: Object3D;
  visible: boolean;
};

/**
 * The slice of the shared shadow ledger CSM consults. Injected rather than
 * imported so the CSM renderer stays constructible without the local-light
 * system (and byte-identical in behavior when no ledger is attached).
 */
export interface CSMShadowLedger {
  chargeCsmNear(units: number): void;
  requestCsmFar(units: number): boolean;
}

/**
 * What draws the sun's translucent caster layer
 * ({@link CSMRenderer.setTranslucentCasters}): for each object the scene
 * would draw from a near cascade, the material it casts its transmittance
 * with (rgb: the light it lets through, written with depth), or null to
 * leave it out. Opaque casters stay in the depth pass.
 */
export interface TranslucentCasterSource {
  materialFor(
    object: Object3D,
    material: THREE.Material,
  ): THREE.Material | null;
  /**
   * Optionally return the roots visible from this cascade. The result is
   * borrowed until the camera changes or the pass ends. Leave the input
   * intact. Forced renders bypass selection to warm all materials.
   */
  selectSweepRoots?(roots: readonly Object3D[], camera: Camera): Object3D[];
  /** Scope sibling work to the borrowed scene roots. Released with null. */
  setSweepRoots?(roots: readonly Object3D[] | null): void;
  /**
   * The lattice pass (optional): the material each see-through caster
   * writes its face into the layer's lattice half with (which plane, which
   * atlas cell, its mean's luminance; the nearest face to the sun wins on
   * depth), so a receiver can look the face's own texel up where the sun
   * ray through it crosses that face (`sunTransmittance`). Null leaves the
   * object out.
   */
  latticeMaterialFor?(
    object: Object3D,
    material: THREE.Material,
  ): THREE.Material | null;
  /**
   * Called right before the lattice pass draws, with the frame it draws in:
   * the uniforms the lattice casters write with and the receivers read the
   * lattice back with must hold these until the next draw.
   */
  beginLattice?(frame: TranslucentLatticeFrame): void;
}

/**
 * The frame the translucent layer's lattice half is drawn in, per near
 * cascade: where the sun is, and how the layer's uv steps through the
 * world. A plane's place is written relative to `origin` (whole blocks), so
 * half floats hold it exactly.
 */
export type TranslucentLatticeFrame = {
  /** Whole blocks: a face's plane is written relative to it. */
  readonly origin: Vector3;
  /** Per near cascade: unit vector toward the sun the cascade is drawn from. */
  readonly sunward: readonly Vector3[];
  /** Per near cascade: the world step for one unit of the cascade's uv x. */
  readonly axisU: readonly Vector3[];
  /** Per near cascade: the world step for one unit of the cascade's uv y. */
  readonly axisV: readonly Vector3[];
};

/** Whether `source` gives any of `material` a caster, light half or lattice. */
function castsIntoTranslucentLayer(
  source: TranslucentCasterSource,
  object: Object3D,
  material: THREE.Material | THREE.Material[],
): boolean {
  if (Array.isArray(material)) {
    for (let m = 0; m < material.length; m++) {
      if (castsIntoTranslucentLayer(source, object, material[m])) return true;
    }
    return false;
  }
  return (
    source.materialFor(object, material) !== null ||
    (source.latticeMaterialFor?.(object, material) ?? null) !== null
  );
}

export class CSMRenderer {
  private config: CSMConfig;
  private cascades: Cascade[] = [];
  private lightDirection = new Vector3(0, -1, 0.3).normalize();
  private lastLightDirection = new Vector3(0, -1, 0.3).normalize();
  // The direction maps are actually drawn with: the live direction drifts a
  // few hundred-thousandths of a radian every frame, and fitting cascades to
  // it would make every fit unique — no fit could ever be skipped as
  // unchanged. Maps instead hold the last *accepted* direction and step when
  // the accumulated drift crosses the dirty threshold, which is the cadence
  // stationary cameras have always seen.
  private renderLightDirection = new Vector3(0, -1, 0.3).normalize();
  private frustum = new Frustum();
  private depthMaterial: NodeMaterial;
  private lastCameraPosition = new Vector3();
  private lastViewProjection = new Matrix4();
  private isCameraStill = false;
  private currentShadowStrength = 1;
  private lastFrameLightSwing = 0;
  private lastLightSwingPerSecond = 0;
  private lastUpdateAt: number | null = null;
  private lastMainCamera: Camera | null = null;
  private cascadeDirty: boolean[] = [];
  private cascadeNeedsRender: boolean[] = [];
  /**
   * Times each cascade's map has been drawn. A shadow in a map moves only
   * when the map is drawn again, so this over frames is how often shadows
   * update: every frame of a walk for the near cascade, where the walker's
   * own shadow falls (see `getDebugState`).
   */
  private cascadeDrawCounts: number[] = [];
  private cascadeGeometryStale: boolean[] = [];
  private readonly outerShadows?: OuterShadowQueue;
  // Only a completed draw grants one opportunity to hold its map and fit.
  private nearDrawAt = -Infinity;
  private readonly nearEye = new Vector3();
  private tempMatrix = new Matrix4();
  private tempVec3 = new Vector3();

  private skipShadowObjectsCache: Object3D[] = [];

  private ledger: CSMShadowLedger | null = null;
  private ledgerNearUnits = 4;
  private ledgerFarUnits = 6;

  private cascadeFrustum = new Frustum();

  private reachSphere = new Sphere();
  private cascadeMatrix = new Matrix4();
  private hiddenObjects: VisibilitySnapshot[] = [];
  /** The translucent caster layer, per near cascade (`setTranslucentCasters`). */
  private translucentSource: TranslucentCasterSource | null = null;
  /**
   * Both near cascades' layers side by side (rgb light let through, a
   * depth), then, when the source has a lattice pass, both near cascades'
   * lattice halves (`TranslucentCasterSource.latticeMaterialFor`).
   */
  private translucentTarget: RenderTarget | null = null;
  private regionClear?: ScissoredDepthClear;
  /** Set only after a complete atlas draw, cleared on failure or invalidation. */
  private retainedRenderer: Renderer | null = null;
  private translucentLayerSize = 0;
  /** The frame the lattice half was last drawn in (`latticeFrame`). */
  private readonly latticeFrameState = {
    origin: new Vector3(),
    sunward: [new Vector3(0, 1, 0), new Vector3(0, 1, 0)],
    axisU: [new Vector3(), new Vector3()],
    axisV: [new Vector3(), new Vector3()],
  };
  private readonly translucentScratchColor = new THREE.Color();
  /**
   * The roots this frame's translucent passes draw from
   * (`collectTranslucentCasters`); empty between frames.
   */
  private readonly translucentCasters: Object3D[] = [];
  private readonly layerCasters = Array.from(
    { length: NEAR_CASTER_CASCADES },
    () => [] as Object3D[],
  );
  private readonly renderedThisFrame: number[] = [];
  private hiddenEntities: VisibilitySnapshot[] = [];
  private activePoolsScratch: Group[] = [];
  private poolOriginalMaterials = new Map<
    Object3D,
    THREE.Material | THREE.Material[]
  >();

  /**
   * Each near dynamic caster draws exactly once per near cascade, from a
   * borrowed caster list (`renderCascadeCasters`), never once in the
   * whole-scene pass and again through a reparented batch.
   */
  private casterBatch = new BorrowedCasterScene();
  private batchCasters: Object3D[] = [];
  private readonly skippedCasters: Object3D[] = [];
  private readonly omitCaster = (leaf: Object3D) => {
    if (!leaf.visible || leaf.children.length) return;
    this.skippedCasters.push(leaf);
    leaf.visible = false;
  };
  private poolSwapStack: Object3D[] = [];
  private arePoolDepthMaterialsSwapped = false;

  /**
   * Objects no whole-scene depth pass may draw: explicit registrations (the
   * instanced-pool root, whose pools cast only through their own skinned
   * depth materials) plus scene-level see-through effects found by
   * {@link isNonCasterEffect}. Hidden once per shadow frame around every
   * depth consumer, so the sun's maps and the torches' atlas agree.
   */
  private shadowExclusions: Object3D[] = [];

  /** Whether a host's {@link hideNonCasters} is in effect right now. */
  private isHidingNonCasters = false;
  /**
   * Objects that are never casters at all: hidden by
   * {@link hideNonCasters}. See {@link addNeverCaster}.
   */
  private neverCasters: Object3D[] = [];
  private hiddenNonCasters: Object3D[] = [];

  private frustumCenter = new Vector3();
  private frustumUp = new Vector3();
  private lightViewMatrix = new Matrix4();
  private lightViewMatrixInverse = new Matrix4();
  private lightSpaceCenter = new Vector3();
  private readonly lightSpaceOrigin = new Vector3();
  private cornerPool: Vector3[] = Array(8)
    .fill(null)
    .map(() => new Vector3());
  // Scratch camera the candidate fit is computed on. The real cascade camera
  // and matrix are only written once a draw is committed: a matrix that moves
  // a frame ahead of its map flashes the whole cascade band, and a fit that
  // turns out identical should leave no trace at all.
  // A shadow view like the cameras it is copied onto: a copy takes its
  // layers too, and a cascade left without them misses what only the main
  // camera cannot see.
  private fitCamera = markShadowView(
    new OrthographicCamera(-1, 1, 1, -1, 0.1, 1000),
  );
  private fitMatrix = new Matrix4();
  private readonly fitCell = new Vector3();
  private fitTexelSize = 0;

  constructor(config: Partial<CSMConfig> = {}) {
    this.config = { ...defaultConfig, ...config };
    if (config.outerShadowRefresh?.length) {
      this.outerShadows = new OuterShadowQueue(
        this.config.cascades,
        config.outerShadowRefresh,
      );
    }

    this.depthMaterial = makeCasterDepthMaterial(this.config);
    this.initCascades();
  }

  private initCascades() {
    const { cascades, shadowMapSize, farShadowMapSize, maxShadowDistance } =
      this.config;

    const lambda = 2.0;
    const splits: number[] = [];

    for (let i = 0; i <= cascades; i++) {
      const p = i / cascades;
      const log = Math.pow(p, lambda);
      splits.push(log * maxShadowDistance);
    }

    for (let i = 0; i < cascades; i++) {
      const size = i === 0 ? shadowMapSize : farShadowMapSize;

      const renderTarget = new RenderTarget(size, size, {
        depthTexture: new DepthTexture(size, size),
      });
      renderTarget.depthTexture.type = UnsignedIntType;

      const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 1000);
      markShadowView(camera);

      this.cascades.push({
        renderTarget,
        camera,
        matrix: new Matrix4(),
        split: splits[i + 1],
        cell: new Vector3(),
        texelSize: 0,
        light: new Vector3(),
      });

      this.cascadeDirty.push(true);
      this.cascadeNeedsRender.push(true);
      this.cascadeDrawCounts.push(0);
      this.cascadeGeometryStale.push(true);
    }
  }

  setLightDirection(direction: Vector3) {
    this.lightDirection.copy(direction).normalize();
    this.renderLightDirection.copy(this.lightDirection);
    this.markAllCascadesDirty();
  }

  /// Every cascade re-renders on its next shadow pass.
  markAllCascadesDirty() {
    this.nearDrawAt = -Infinity;
    this.retainedRenderer = null;
    this.outerShadows?.invalidate();
    for (let i = 0; i < this.cascadeDirty.length; i++) {
      this.cascadeDirty[i] = true;
      this.cascadeNeedsRender[i] = true;
    }
  }

  /**
   * Makes the next shadow pass draw whatever the light is doing. Faded
   * shadows (the dusk dip, the sun-to-moon handoff) and a fast-swinging light
   * skip every cascade draw, which is right in play and wrong in a warmup:
   * frames drawn to link programs ahead of play then link no depth program,
   * and every one of them builds together when the shadows come back. The
   * cascades are refitted to the light as it stands, since the accepted
   * direction stops following it through the skip.
   */
  forceRender() {
    this.isRenderForced = true;
    if (this.renderLightDirection.distanceTo(this.lightDirection) > 0.01) {
      this.lastLightDirection.copy(this.lightDirection);
      this.renderLightDirection.copy(this.lightDirection);
      this.markAllCascadesForRender();
    }
  }

  private isRenderForced = false;

  /**
   * Whether the pending directional pass will skip drawing at its
   * current strength. Reflects forceRender until render consumes it.
   * Hosts must still run render to advance the shadow state.
   */
  get isShadowSkipped() {
    return (
      !this.isRenderForced &&
      this.currentShadowStrength <= this.config.shadowStrengthRenderFloor
    );
  }

  /** Terrain arrivals can share a redraw. Explicit invalidations never wait on a timer. */
  markAllCascadesForRender(reason: "immediate" | "terrain" = "immediate") {
    if (reason === "immediate") {
      this.nearDrawAt = -Infinity;
      this.retainedRenderer = null;
      this.outerShadows?.invalidate();
    }
    for (let i = 0; i < this.cascadeNeedsRender.length; i++) {
      this.cascadeNeedsRender[i] = true;
    }
  }

  /**
   * Share the per-frame shadow budget with the local light atlas. The near
   * cascade is priority 1 and only *records* its spend; far cascades ask for
   * a grant where the hard-coded one-far-per-frame rule used to be the only
   * throttle. With no ledger attached (or no local lights active — the
   * ledger grants unconditionally then), behavior is exactly today's.
   */
  attachShadowLedger(
    ledger: CSMShadowLedger | null,
    nearUnits = 4,
    farUnits = 6,
  ) {
    this.ledger = ledger;
    this.ledgerNearUnits = nearUnits;
    this.ledgerFarUnits = farUnits;
  }

  /**
   * The `skipShadow`-flagged objects every depth consumer must hide. The
   * local shadow atlas hides the same list, so casters can never disagree
   * between the sun's maps and a torch's.
   */
  get skipShadowObjects(): readonly Object3D[] {
    return this.skipShadowObjectsCache;
  }

  rebuildSkipShadowCache(scene: Scene) {
    this.skipShadowObjectsCache = [];
    scene.traverse((object) => {
      if (
        "material" in object &&
        (object as { material: { userData?: { skipShadow?: boolean } } })
          .material?.userData?.skipShadow === true
      ) {
        this.skipShadowObjectsCache.push(object);
      }
    });
  }

  /**
   * @param deltaSeconds Time since the previous update. Measured between
   * calls when omitted; a caller stepping a simulated clock passes its own.
   */
  update(
    mainCamera: Camera,
    sunDirection: Vector3,
    playerPosition?: Vector3,
    shadowStrength = 1,
    deltaSeconds?: number,
  ) {
    const now = performance.now();
    const elapsedSeconds =
      deltaSeconds ??
      (this.lastUpdateAt === null ? 0 : (now - this.lastUpdateAt) / 1000);
    this.lastUpdateAt = now;

    const frameLightSwing = this.tempVec3
      .copy(sunDirection)
      .normalize()
      .sub(this.lightDirection)
      .length();
    this.lastFrameLightSwing = frameLightSwing;
    this.lastLightSwingPerSecond =
      elapsedSeconds > 0
        ? frameLightSwing / elapsedSeconds
        : frameLightSwing > 0
          ? Infinity
          : 0;
    const isLightSwinging =
      frameLightSwing > this.config.maxLightSwingPerSecond * elapsedSeconds;

    this.lightDirection.copy(sunDirection).normalize();
    this.currentShadowStrength = shadowStrength;

    const effectivePosition = playerPosition || mainCamera.position;

    // Faded shadows (the dusk dip) and a fast-swinging light (the dusk
    // sun-to-moon handoff, or a time-command jump) both make re-rendering
    // worthless: the result is invisible or stale on arrival.
    // lastLightDirection deliberately keeps accumulating through the skip,
    // so the first calm frame afterwards crosses the dirty threshold and
    // refreshes every cascade at the settled direction.
    const isShadowFaded =
      shadowStrength <= this.config.shadowStrengthRenderFloor;

    const lightDirChange = this.tempVec3
      .copy(this.lightDirection)
      .sub(this.lastLightDirection)
      .length();

    if (lightDirChange > 0.01 && !isShadowFaded && !isLightSwinging) {
      this.markAllCascadesDirty();
      this.lastLightDirection.copy(this.lightDirection);
      this.renderLightDirection.copy(this.lightDirection);
    }

    const cameraMovement = this.tempVec3
      .copy(effectivePosition)
      .sub(this.lastCameraPosition)
      .length();

    this.lastCameraPosition.copy(effectivePosition);

    if (this.config.updateCameraChildrenOnCull === false)
      mainCamera.updateWorldMatrix(true, false);
    else mainCamera.updateMatrixWorld();
    this.tempMatrix
      .copy(mainCamera.projectionMatrix)
      .multiply(mainCamera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.tempMatrix);

    // Epsilon comparison on the view-projection: control smoothing keeps
    // nudging the camera by asymptotic residue long after input stops, so
    // exact equality never fires. The matrix delta catches rotation, which
    // the positional cameraMovement metric cannot see.
    const viewProjection = this.tempMatrix.elements;
    const lastViewProjection = this.lastViewProjection.elements;
    let isViewProjectionUnchanged = true;
    for (let i = 0; i < 16; i++) {
      if (
        Math.abs(viewProjection[i] - lastViewProjection[i]) >
        this.config.stillCameraMatrixEpsilon
      ) {
        isViewProjectionUnchanged = false;
        break;
      }
    }
    this.lastViewProjection.copy(this.tempMatrix);
    this.isCameraStill =
      isViewProjectionUnchanged &&
      cameraMovement < this.config.stillCameraPositionEpsilon;

    // Only the flags are decided here; render() decides the draws. A dirty
    // cascade (light step) must redraw whatever else happens. Camera motion
    // only makes a cascade's *fit* suspect — the fit is player-anchored and
    // texel-snapped, so rotation and sub-texel movement land on a bitwise
    // identical matrix, and render() skips the redraw after checking rather
    // than paying for a full caster pass on every mouse twitch.
    this.lastMainCamera = mainCamera;
    for (let i = 0; i < this.cascades.length; i++) {
      if (this.cascadeDirty[i]) {
        this.cascadeDirty[i] = false;
        this.cascadeNeedsRender[i] = true;
      }
      if (!this.isCameraStill) {
        this.cascadeGeometryStale[i] = true;
      }
    }
  }

  /**
   * Computes the cascade's candidate fit on the scratch camera and reports
   * whether it differs from the one the map was last drawn with. Nothing on
   * the cascade is touched: the caller applies the fit only together with
   * the draw it belongs to.
   *
   * The fit reads only the player position, the accepted light direction,
   * and per-cascade constants, and the light-space centre snaps to the
   * texel grid on every axis, so rotation and sub-texel movement leave the
   * cell it is centred on, and with it the whole fit, as it was. Cells are
   * what is compared: two matrices made from positions a hair apart differ
   * in their last bits though the fit is the same.
   */
  private fitCascade(index: number, playerPosition: Vector3): boolean {
    const cascade = this.cascades[index];
    const { lightMargin } = this.config;

    this.frustumCenter.set(0, 0, 0);

    const far = cascade.split;
    const yScale = 0.3 + 0.7 * (index / (this.cascades.length - 1));

    let cornerIdx = 0;
    for (let x = -1; x <= 1; x += 2) {
      for (let y = -1; y <= 1; y += 2) {
        for (let z = -1; z <= 1; z += 2) {
          const corner = this.cornerPool[cornerIdx++];
          corner.copy(playerPosition);
          corner.x += x * far;
          corner.y += y * far * yScale;
          corner.z += z * far;
          this.frustumCenter.add(corner);
        }
      }
    }

    this.frustumCenter.divideScalar(8);

    let radius = 0;
    for (let i = 0; i < 8; i++) {
      radius = Math.max(
        radius,
        this.cornerPool[i].distanceTo(this.frustumCenter),
      );
    }
    radius = Math.ceil(radius * 16) / 16;

    this.frustumUp.set(0, 1, 0);
    if (Math.abs(this.renderLightDirection.dot(this.frustumUp)) > 0.999) {
      this.frustumUp.set(0, 0, 1);
    }

    const shadowMapSize = cascade.renderTarget.width;
    // The grid the fit snaps to: the depth map's texel, or, for a near
    // cascade while the translucent layer is drawn, the layer's coarser
    // texel (a whole number of the depth map's). A fit moved by a camera
    // step then moves both maps by whole texels of their own, so a redraw
    // re-rasterises the same samples in both: snapped to the depth texel
    // alone, the half-resolution layer's grid moved by half a texel and
    // re-sampled every pane edge in it as the player walked.
    const texelSize =
      ((2 * radius) / shadowMapSize) * this.snapTexelsOf(index, shadowMapSize);

    // `Matrix4.lookAt` builds the light-to-world rotation (its columns are the
    // light's basis in world space). The snap has to happen in light space,
    // where x and y are the shadow map's texel axes, so invert it to the
    // world-to-light view matrix first. Snapping with the lookAt matrix
    // itself snaps along a mix of the basis vectors, which leaves the grid
    // off the texels and shimmers shadow edges as the camera moves.
    this.lightViewMatrix
      .lookAt(this.renderLightDirection, this.lightSpaceOrigin, this.frustumUp)
      .invert();
    this.lightSpaceCenter
      .copy(this.frustumCenter)
      .applyMatrix4(this.lightViewMatrix);
    const isSameGrid =
      cascade.texelSize === texelSize &&
      cascade.light.equals(this.renderLightDirection);
    let isSameCell = isSameGrid;
    for (let axis = 0; axis < 3; axis++) {
      const at = this.lightSpaceCenter.getComponent(axis) / texelSize;
      const held = cascade.cell.getComponent(axis);
      const isHeld =
        isSameGrid &&
        at > held - FIT_SLACK_TEXELS &&
        at < held + 1 + FIT_SLACK_TEXELS;
      const cell = isHeld ? held : Math.floor(at);
      if (cell !== held) isSameCell = false;
      this.fitCell.setComponent(axis, cell);
      this.lightSpaceCenter.setComponent(axis, cell * texelSize);
    }
    this.fitTexelSize = texelSize;
    this.lightViewMatrixInverse.copy(this.lightViewMatrix).invert();
    this.frustumCenter
      .copy(this.lightSpaceCenter)
      .applyMatrix4(this.lightViewMatrixInverse);

    // The caster reach belongs on the sun's side of the cascade: everything
    // that shades a receiver lies up the light ray from it. With the camera
    // only radius + margin up-sun (52 blocks for the near cascade), the
    // ground over a deep shaft fell behind the near plane, drew into no
    // map, and the shaft's sunlit floor and walls lit up near the player.
    // The receiver side needs only the cascade's own radius plus margin.
    // The total depth range is unchanged, so the depth biases keep their
    // calibration.
    const offset = radius + lightMargin;
    const casterDepth = Math.max(offset, this.config.shadowCasterDistance);

    const camera = this.fitCamera;
    camera.position
      .copy(this.frustumCenter)
      .addScaledVector(this.renderLightDirection, casterDepth);
    camera.up.copy(this.frustumUp);
    camera.lookAt(this.frustumCenter);
    camera.updateMatrixWorld();

    camera.left = -radius;
    camera.right = radius;
    camera.top = radius;
    camera.bottom = -radius;
    camera.near = 0.1;
    camera.far = offset + casterDepth;
    camera.updateProjectionMatrix();

    this.fitMatrix.copy(camera.projectionMatrix);
    this.fitMatrix.multiply(camera.matrixWorldInverse);

    return !isSameCell;
  }

  /**
   * How many of a cascade's depth texels its fit snaps by: 1, or the
   * translucent layer's texel in depth texels for a near cascade while the
   * layer is drawn (see `fitCascade`).
   */
  private snapTexelsOf(index: number, shadowMapSize: number): number {
    if (index >= NEAR_CASTER_CASCADES || !this.translucentTarget) return 1;
    const size = this.translucentLayerSize;
    return size > 0 && shadowMapSize > size
      ? Math.max(1, Math.round(shadowMapSize / size))
      : 1;
  }

  private applyCascadeFit(index: number) {
    const cascade = this.cascades[index];
    cascade.camera.copy(this.fitCamera);
    cascade.matrix.copy(this.fitMatrix);
    cascade.cell.copy(this.fitCell);
    cascade.texelSize = this.fitTexelSize;
    cascade.light.copy(this.renderLightDirection);
  }

  addSkipShadowObject(object: Object3D) {
    if (
      "material" in object &&
      (object as { material: { userData?: { skipShadow?: boolean } } }).material
        ?.userData?.skipShadow === true
    ) {
      this.skipShadowObjectsCache.push(object);
    }
  }

  removeSkipShadowObject(object: Object3D) {
    const idx = this.skipShadowObjectsCache.indexOf(object);
    if (idx !== -1) {
      this.skipShadowObjectsCache.splice(idx, 1);
    }
  }

  /**
   * Keep `object` (and its subtree) out of every whole-scene depth pass.
   * Unlike {@link addSkipShadowObject} this needs no material flag, so a
   * group can be excluded — the instanced-pool root is registered here
   * because its pools cast only through dedicated passes that render each
   * pool as its own root.
   */
  addShadowExclusion(object: Object3D) {
    if (!this.shadowExclusions.includes(object)) {
      this.shadowExclusions.push(object);
    }
  }

  removeShadowExclusion(object: Object3D) {
    const idx = this.shadowExclusions.indexOf(object);
    if (idx !== -1) {
      this.shadowExclusions.splice(idx, 1);
    }
  }

  /**
   * Keep `object` (and its subtree) out of every depth pass, always: a
   * stand-in that only ever draws where real geometry does not, such as the
   * far-terrain layer. Its own shader discards it under the loaded chunks,
   * but a depth pass draws it with the shared depth material and no such
   * test, so it would shade the real ground below it. `castShadow` alone
   * does not keep it out: the cascades render the whole scene. Holds
   * whether or not the host brackets its passes in {@link hideNonCasters}.
   */
  addNeverCaster(object: Object3D) {
    if (!this.neverCasters.includes(object)) {
      this.neverCasters.push(object);
    }
  }

  removeNeverCaster(object: Object3D) {
    const idx = this.neverCasters.indexOf(object);
    if (idx !== -1) {
      this.neverCasters.splice(idx, 1);
    }
  }

  /**
   * Hide everything no depth pass may draw, for one shadow frame: the
   * never-casters (registered, or direct children of `scene` that
   * {@link isMarkedNeverCaster} marks), the registered exclusions and every
   * direct child of `scene` that
   * {@link isNonCasterEffect} identifies. Call once before the frame's
   * first depth pass (cascades and local lights alike) and pair with
   * {@link restoreNonCasters}.
   */
  hideNonCasters(scene: Scene) {
    const hidden = this.hiddenNonCasters;
    if (hidden.length > 0) this.restoreNonCasters();
    this.isHidingNonCasters = true;
    for (const object of this.neverCasters) {
      if (object.visible) {
        hidden.push(object);
        object.visible = false;
      }
    }
    const sceneChildren = scene.children;
    for (let i = 0; i < sceneChildren.length; i++) {
      const child = sceneChildren[i];
      if (child.visible && isMarkedNeverCaster(child)) {
        hidden.push(child);
        child.visible = false;
      }
    }
    for (const object of this.shadowExclusions) {
      if (object.visible) {
        hidden.push(object);
        object.visible = false;
      }
    }
    const children = scene.children;
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (child.visible && isNonCasterEffect(child)) {
        hidden.push(child);
        child.visible = false;
      }
    }
  }

  restoreNonCasters() {
    const hidden = this.hiddenNonCasters;
    for (let i = 0; i < hidden.length; i++) hidden[i].visible = true;
    hidden.length = 0;
    this.isHidingNonCasters = false;
  }

  /**
   * Draw pending cascades. `outerShadowSlackMs` gives each scheduled outer
   * map up to one extra interval on this call. Defaults to zero.
   * An optional nearShadowGrace can defer a lone near update once.
   * Its age and travel limits count from the last actual draw.
   */
  render(
    renderer: Renderer,
    scene: Scene,
    entities?: Object3D[],
    maxEntityShadowDistance = ENTITY_SHADOW_DISTANCE,
    instancePools?: Group[],
    poolBounds?: readonly (Box3 | null)[],
    outerShadowSlackMs = 0,
    nearShadowGrace?: ShadowRefresh,
  ) {
    // A fit's matrix is what receivers sample the map with, so the scratch
    // camera projects as the renderer draws the cascades. three sets a
    // camera's clip convention on its first draw, and the scratch camera is
    // never drawn: left at WebGL's (-1..1 depth), every receiver's depth sat
    // nearer the sun than the map's (0..1) and nothing on the ground was
    // ever shadowed. Fits made in the other convention are redone.
    const system = renderer.coordinateSystem;
    if (system !== undefined && this.fitCamera.coordinateSystem !== system) {
      this.fitCamera.coordinateSystem = system;
      this.fitCamera.updateProjectionMatrix();
      for (const cascade of this.cascades) {
        cascade.camera.coordinateSystem = system;
        cascade.camera.updateProjectionMatrix();
      }
      this.markAllCascadesDirty();
    }

    // Invisible shadows are not worth a depth pass; marked flags stay put
    // and drain when the strength comes back (unless `forceRender`).
    const forced = this.isRenderForced;
    const isSkipped = this.isShadowSkipped;
    this.isRenderForced = false;
    if (isSkipped) {
      return;
    }

    // Entity shadows are distance-culled per entity; pools were not, so a
    // roster of dozens of pool groups rendered into both near cascades even
    // when every creature stood beyond the entity shadow distance. Bounds
    // (folded from live instance positions) restore the same rule per pool.
    const activePools = this.activePoolsScratch;
    activePools.length = 0;
    if (instancePools && instancePools.length > 0) {
      for (let p = 0; p < instancePools.length; p++) {
        const bounds = poolBounds?.[p];
        if (
          bounds &&
          !boundsIntersectSphere(
            bounds,
            this.lastCameraPosition.x,
            this.lastCameraPosition.y,
            this.lastCameraPosition.z,
            maxEntityShadowDistance,
            ENTITY_CASTER_BODY_RADIUS,
          )
        ) {
          continue;
        }
        activePools.push(instancePools[p]);
      }
    }

    // Resolve suspect fits before any scene bookkeeping: rotation and
    // sub-texel movement land on the exact matrix each map was already drawn
    // with, and if nothing owes a draw the preamble (hiding skip-shadow
    // casters, traversing entities) is not worth paying either.
    for (let i = 0; i < this.cascades.length; i++) {
      if (!this.cascadeGeometryStale[i]) {
        continue;
      }
      this.cascadeGeometryStale[i] = false;
      if (this.cascadeNeedsRender[i] || !this.lastMainCamera) {
        continue;
      }
      if (this.fitCascade(i, this.lastCameraPosition)) {
        this.cascadeNeedsRender[i] = true;
      }
    }

    const outer = this.outerShadows;
    const now = this.lastUpdateAt ?? 0;
    const next = outer?.next(
      this.cascadeNeedsRender,
      this.lastCameraPosition,
      now,
      forced,
      outerShadowSlackMs,
    );
    const anyNeedsRender =
      next === undefined
        ? this.cascadeNeedsRender.some((v) => v)
        : this.cascadeNeedsRender[0] || next > 0;
    if (!anyNeedsRender) {
      return;
    }

    // The host can spend time uploading terrain between update and render.
    // Keep the outer schedule on its update clock, but measure near-map
    // age at the point where we would reuse it.
    const nearAge = nearShadowGrace
      ? performance.now() - this.nearDrawAt
      : Infinity;
    // Coalesce only a standalone near pass. When an outer map is
    // granted, share its caster walk and translucent atlas as usual.
    // Leave every pending flag set and keep sampling the previous fit.
    if (
      nearShadowGrace &&
      !forced &&
      (next === undefined
        ? !this.cascadeNeedsRender.includes(true, 1)
        : next < 0) &&
      nearAge >= 0 &&
      Number.isFinite(nearShadowGrace.intervalMs) &&
      nearAge < nearShadowGrace.intervalMs &&
      Number.isFinite(nearShadowGrace.maxTravel) &&
      nearShadowGrace.maxTravel > 0 &&
      this.lastCameraPosition.distanceToSquared(this.nearEye) <
        nearShadowGrace.maxTravel ** 2
    ) {
      this.nearDrawAt = -Infinity;
      return;
    }

    const originalOverrideMaterial = scene.overrideMaterial;
    this.renderedThisFrame.length = 0;

    const hiddenObjects = this.hiddenObjects;
    hiddenObjects.length = 0;
    for (const object of this.skipShadowObjectsCache) {
      if (object.visible) {
        hiddenObjects.push({ object, visible: true });
        object.visible = false;
      }
    }
    // A host that draws the cascades without bracketing them in
    // hideNonCasters still keeps every never-caster out.
    if (!this.isHidingNonCasters) {
      for (const object of this.neverCasters) {
        if (object.visible) {
          hiddenObjects.push({ object, visible: true });
          object.visible = false;
        }
      }
      const sceneChildren = scene.children;
      for (let i = 0; i < sceneChildren.length; i++) {
        const child = sceneChildren[i];
        if (child.visible && isMarkedNeverCaster(child)) {
          hiddenObjects.push({ object: child, visible: true });
          child.visible = false;
        }
      }
    }

    if (entities) {
      for (const entity of entities) {
        entity.traverse((child) => {
          if (
            child !== entity &&
            child.visible &&
            "material" in child &&
            (child as { material: { userData?: { skipShadow?: boolean } } })
              .material?.userData?.skipShadow === true
          ) {
            hiddenObjects.push({ object: child, visible: true });
            child.visible = false;
          }
        });
      }
    }

    const poolOriginalMaterials = this.poolOriginalMaterials;
    poolOriginalMaterials.clear();
    this.arePoolDepthMaterialsSwapped = false;

    scene.overrideMaterial = this.depthMaterial;

    // At most one far cascade per frame: a sun step or a chunk remesh marks
    // all cascades at once, and redrawing every caster into two big shadow
    // maps in a single frame is exactly the double-length frame players feel
    // as a hitch. A deferred cascade keeps its needsRender flag and lands on
    // the next frame instead.
    let hasRenderedFarCascade = false;

    for (let i = 0; i < this.cascades.length; i++) {
      if (!this.cascadeNeedsRender[i]) {
        continue;
      }

      if (
        i > 0 &&
        (hasRenderedFarCascade || (next !== undefined && i !== next))
      ) {
        continue;
      }

      // The ledger can defer a far cascade a frame when local shadow faces
      // reserved the budget; needsRender stays set so it lands on the next.
      // Near cascades never ask — they are the ledger's priority 1.
      if (
        i > 0 &&
        this.ledger &&
        !this.ledger.requestCsmFar(this.ledgerFarUnits)
      ) {
        continue;
      }
      if (i === 0) {
        this.ledger?.chargeCsmNear(this.ledgerNearUnits);
      }

      const cascade = this.cascades[i];

      // The fit lands here, atomically with the map it describes — a matrix
      // that moves a frame ahead of its map flashes the whole cascade band.
      // Recomputed rather than cached from the resolve pass above: the fit
      // scratch holds one cascade at a time, and the computation is a few
      // dozen vector operations against a full caster draw.
      if (this.lastMainCamera) {
        this.fitCascade(i, this.lastCameraPosition);
        this.applyCascadeFit(i);
      }

      this.cascadeMatrix
        .copy(cascade.camera.projectionMatrix)
        .multiply(cascade.camera.matrixWorldInverse);
      this.cascadeFrustum.setFromProjectionMatrix(this.cascadeMatrix);

      renderer.setRenderTarget(cascade.renderTarget);

      this.renderCascadeCasters(
        renderer,
        scene,
        cascade.camera,
        i < NEAR_CASTER_CASCADES,
        entities,
        maxEntityShadowDistance,
        instancePools,
        activePools,
        forced,
      );
      this.cascadeNeedsRender[i] = false;
      this.cascadeDrawCounts[i] += 1;
      this.renderedThisFrame.push(i);
      if (i > 0) {
        outer?.drew(i, this.lastCameraPosition, now);
        hasRenderedFarCascade = true;
      } else {
        // Grace can first be requested on the next call.
        this.nearDrawAt = performance.now();
        this.nearEye.copy(this.lastCameraPosition);
      }
    }

    const isRestoringOverride = this.arePoolDepthMaterialsSwapped;
    for (const [mesh, originalMaterial] of poolOriginalMaterials) {
      const depthMesh = mesh as THREE.Mesh;
      if (isRestoringOverride) {
        (depthMesh.material as THREE.Material).allowOverride = true;
      }
      depthMesh.material = originalMaterial;
    }
    poolOriginalMaterials.clear();
    this.arePoolDepthMaterialsSwapped = false;

    for (const { object, visible } of hiddenObjects) {
      object.visible = visible;
    }

    scene.overrideMaterial = originalOverrideMaterial;
    if (
      this.translucentSource &&
      this.renderedThisFrame.some((index) => index < NEAR_CASTER_CASCADES)
    ) {
      this.renderTranslucentCasters(renderer, scene, forced);
    }
    renderer.setRenderTarget(null);
  }

  /**
   * Casts the sun through see-through blocks: per near cascade, a layer
   * holding, where a see-through caster stands, the light it lets through
   * (rgb) and its depth (a), both near cascades side by side in one
   * half-float texture (one binding for the chunk shading, which is close to
   * WebGPU's sixteen sampled textures per stage). `source` picks each
   * caster's material. Both halves redraw together unless the host opts
   * into retaining the second camera's layer. Receivers
   * read it with `sunTransmittance`. `null` frees it.
   */
  setTranslucentCasters(source: TranslucentCasterSource | null) {
    this.retainedRenderer = null;
    const hasLattice = !!source?.latticeMaterialFor;
    if (
      this.translucentTarget &&
      (!source || hasLattice !== this.translucentHasLattice)
    ) {
      this.translucentTarget.dispose();
      this.translucentTarget = null;
      this.regionClear?.dispose();
      this.regionClear = undefined;
    }
    this.translucentSource = source;
    if (source && !this.translucentTarget) {
      // Half the near depth map's texels: a pane's tint has soft edges
      // anyway, and the layer costs a quarter of the fill. The lattice half
      // needs no more: a receiver finds the face's own texel by the plane,
      // at the texture's resolution, whatever the layer's.
      const size = Math.max(256, Math.floor(this.config.shadowMapSize / 2));
      const layers = Math.min(NEAR_CASTER_CASCADES, this.cascades.length);
      const regions = layers * (hasLattice ? 2 : 1);
      if (this.config.retainOuterTransmittance) {
        this.regionClear = new ScissoredDepthClear(
          "white",
          regions === 4 && this.config.pairTranslucentPasses
            ? "alternating-quarters"
            : "viewport",
        );
      }
      const target = new RenderTarget(size * regions, size, {
        type: THREE.HalfFloatType,
        depthBuffer: true,
        generateMipmaps: false,
      });
      target.texture.name = "csm-translucent";
      this.translucentTarget = target;
      this.translucentLayerSize = size;
      this.translucentHasLattice = hasLattice;
    }
    this.markAllCascadesDirty();
  }

  private translucentHasLattice = false;

  /**
   * The translucent layer (see {@link setTranslucentCasters}): `layers`
   * regions side by side, region `i` in `[i / layers, (i + 1) / layers)` of
   * u: the near cascades' light (rgb) and depth (a) first, then, when
   * `hasLattice`, each near cascade's lattice half in the same order
   * (region `layers / 2 + i` for cascade `i`). Null while there is none.
   */
  getTranslucentMap(): {
    atlas: Texture;
    layers: number;
    hasLattice: boolean;
  } | null {
    const target = this.translucentTarget;
    if (!target || this.translucentLayerSize === 0) return null;
    return {
      atlas: target.texture,
      layers: Math.round(target.width / this.translucentLayerSize),
      hasLattice: this.translucentHasLattice,
    };
  }

  /** The frame the lattice half was last drawn in (`TranslucentLatticeFrame`). */
  get latticeFrame(): TranslucentLatticeFrame {
    return this.latticeFrameState;
  }

  /**
   * Fills the lattice frame from the near cascades as they were fitted for
   * this draw: each camera's basis (it looks from the sun down its -z), its
   * span, and the player's whole-block position at the last full draw.
   * Both lattice writers and receivers must agree on that origin.
   */
  private updateLatticeFrame(layers: number, keepOrigin: boolean) {
    const frame = this.latticeFrameState;
    if (!keepOrigin) {
      frame.origin.set(
        Math.floor(this.lastCameraPosition.x),
        Math.floor(this.lastCameraPosition.y),
        Math.floor(this.lastCameraPosition.z),
      );
    }
    for (let index = 0; index < layers; index++) {
      const camera = this.cascades[index].camera;
      const basis = camera.matrixWorld.elements;
      const width = camera.right - camera.left;
      const height = camera.top - camera.bottom;
      // uv x runs with the camera's right, uv y against its up
      // (`ndcToTargetUv`: v runs down from the top row).
      frame.axisU[index]
        .set(basis[0], basis[1], basis[2])
        .normalize()
        .multiplyScalar(width);
      frame.axisV[index]
        .set(basis[4], basis[5], basis[6])
        .normalize()
        .multiplyScalar(-height);
      frame.sunward[index].set(basis[8], basis[9], basis[10]).normalize();
    }
  }

  /**
   * Every visible object under `children` the source gives a caster
   * material, into `out`. A caster's own subtree is left to the pass, which
   * walks down from each caster as it would from the scene, so nothing is
   * listed (and drawn) twice.
   */
  private collectTranslucentCasters(
    children: readonly Object3D[],
    source: TranslucentCasterSource,
    out: Object3D[],
  ) {
    for (let c = 0; c < children.length; c++) {
      const object = children[c];
      if (!object.visible) continue;
      const material = (object as THREE.Mesh).material as
        | THREE.Material
        | THREE.Material[]
        | undefined;
      if (material && castsIntoTranslucentLayer(source, object, material)) {
        out.push(object);
        continue;
      }
      if (object.children.length > 0) {
        this.collectTranslucentCasters(object.children, source, out);
      }
    }
  }

  private renderTranslucentCasters(
    renderer: Renderer,
    scene: Scene,
    forced: boolean,
  ) {
    const target = this.translucentTarget;
    const source = this.translucentSource;
    if (!target || !source) return;
    const size = this.translucentLayerSize;
    const regions = Math.round(target.width / size);
    const latticeMaterialFor = this.translucentHasLattice
      ? source.latticeMaterialFor
      : undefined;
    const layers = latticeMaterialFor ? regions / 2 : regions;
    // The passes walk the casters alone. Each is a whole render of the
    // scene, and there are up to four on every frame a near cascade
    // redraws: walking every object of the world for each, to turn all but
    // a few see-through meshes away, was half of what the layer cost.
    const casters = this.translucentCasters;
    casters.length = 0;
    this.collectTranslucentCasters(scene.children, source, casters);
    // With nothing see-through in the scene, the first pass's clear is the
    // whole layer: all light through, no face in the lattice half.
    // The lattice stores planes relative to one whole-block origin. Keep
    // it pinned for short moves when refreshing only the first camera.
    // Bound drift even for custom outer refresh policies, so half-float
    // faces in the nearest layer stay close to the player's coordinates.
    const origin = this.latticeFrameState.origin;
    const eye = this.lastCameraPosition;
    const clear = this.regionClear;
    const reuse =
      !!clear &&
      layers === 2 &&
      !forced &&
      casters.length > 0 &&
      this.retainedRenderer === renderer &&
      this.renderedThisFrame.includes(0) &&
      !this.renderedThisFrame.includes(1) &&
      (!latticeMaterialFor ||
        (Math.abs(origin.x - Math.floor(eye.x)) <= 2 &&
          Math.abs(origin.y - Math.floor(eye.y)) <= 2 &&
          Math.abs(origin.z - Math.floor(eye.z)) <= 2));
    const passes =
      casters.length === 0 ? 1 : reuse ? regions / layers : regions;
    const paired =
      !!latticeMaterialFor && (reuse || this.config.pairTranslucentPasses);
    const lightPassesBeforeLattice = paired ? 1 : Math.min(layers, passes);
    const sceneChildren = scene.children;
    renderer.setRenderTarget(target);
    const clearColor = renderer.getClearColor(this.translucentScratchColor);
    const clearAlpha = renderer.getClearAlpha();
    const previous = renderer.getRenderObjectFunction();
    // Nothing in the way: all light through, at the far end of the depth.
    // (The lattice half reads the same clear as "no face": its plane code
    // is 0 there.)
    renderer.setClearColor(0xffffff, 1);
    let lattice = false;
    // Only see-through casters draw, each with its transmittance material.
    renderer.setRenderObjectFunction(
      (
        object,
        drawScene,
        drawCamera,
        geometry,
        material,
        group,
        lightsNode,
        clippingContext,
        passId,
      ) => {
        const caster =
          lattice && latticeMaterialFor
            ? latticeMaterialFor.call(source, object, material)
            : source.materialFor(object, material);
        if (!caster) return;
        renderer.renderObject(
          object,
          drawScene,
          drawCamera,
          geometry,
          caster,
          group,
          lightsNode,
          clippingContext,
          passId,
        );
      },
    );
    try {
      const warm = forced || this.retainedRenderer !== renderer;
      this.retainedRenderer = null;
      const drawCaster = renderer.getRenderObjectFunction();
      const select = forced ? undefined : source.selectSweepRoots;
      if (!select) source.setSweepRoots?.(casters);
      let selected = -1;
      // Cameras whose own caster list is filled (bit per cascade).
      let listed = 0;
      // The terrain has one packed shadow list. Switching cameras between
      // a light draw and its lattice would force it to pack the list again.
      // A full refresh clears every region in the first pass. On a
      // partial refresh clear only the cells belonging to camera zero.
      const together = clear?.footprint === "alternating-quarters";
      for (let pass = 0; pass < passes; pass++) {
        lattice = paired ? pass % 2 === 1 : pass >= layers;
        // Without pairing, start the lattice with the last light camera
        // while its packed terrain is still current.
        const index = paired
          ? Math.floor(pass / 2)
          : lattice
            ? regions - 1 - pass
            : pass;
        const { camera, matrix } = this.cascades[index];
        if (select) {
          if (selected !== index) {
            scene.children = select.call(source, casters, camera);
            source.setSweepRoots?.(scene.children);
            selected = index;
          }
        } else if (forced) {
          scene.children = casters;
        } else {
          // A GPU bucket stays in the scene even after its last section
          // unloads. Check sparse buckets once per fitted camera and share
          // the answer between the two halves. Keep unrelated descendants.
          const list = this.layerCasters[index];
          if (!(listed & (1 << index))) {
            listed |= 1 << index;
            for (const object of casters) {
              const gpu: GpuTerrainBucket | undefined =
                object.userData.gpuTerrain;
              if (
                gpu?.hasDrawnSection &&
                object.children.every(
                  (child) =>
                    child.userData.gpuTerrain === gpu &&
                    child.children.length === 0,
                ) &&
                !gpu.hasDrawnSection(camera, matrix, 128)
              )
                continue;
              list.push(object);
            }
          }
          scene.children = list;
        }
        // Even an empty first cascade owns the atlas clear. Another
        // cascade can see surfaces that lie outside the first one.
        const region = lattice ? layers + index : index;
        target.viewport.set(region * size, 0, size, size);
        if (clear && (pass === 0 ? reuse || warm : reuse && !together)) {
          // Link the clear pipeline on the first full refresh and while
          // warming up. The caster material hook must never see the quad.
          renderer.setRenderObjectFunction(previous);
          if (together) target.viewport.set(0, 0, target.width, target.height);
          clear.clear(renderer);
          if (together) target.viewport.set(region * size, 0, size, size);
          renderer.setRenderObjectFunction(drawCaster);
        }
        // The first pass clears the entire atlas, even if no caster
        // remains; a later empty region keeps its clear and draws nothing.
        if (pass === 0 || scene.children.length > 0) {
          renderClearing(
            renderer,
            scene,
            camera,
            pass === 0 && !reuse ? { color: true, depth: true } : {},
          );
        }
        // Refresh the shared frame once, even for an empty layer.
        if (latticeMaterialFor && pass + 1 === lightPassesBeforeLattice) {
          this.updateLatticeFrame(layers, reuse);
          source.beginLattice?.(this.latticeFrameState);
        }
      }
      if (clear) this.retainedRenderer = renderer;
    } finally {
      scene.children = sceneChildren;
      for (const list of this.layerCasters) list.length = 0;
      casters.length = 0;
      target.viewport.set(0, 0, target.width, target.height);
      renderer.setRenderObjectFunction(previous);
      renderer.setClearColor(clearColor, clearAlpha);
      source.setSweepRoots?.(null);
    }
  }

  /**
   * One cascade's depth under the single caster pass. The whole-scene pass
   * draws the static world only: every instanced pool is hidden (the
   * generic depth material would draw its creatures in their bind pose),
   * and so is every entity this cascade draws itself. A near cascade then
   * draws its casters once, from a borrowed list — the pools with a live
   * instance in reach through their own skinned depth materials, and the
   * near entities through the shared depth material. The far cascade hides
   * every dynamic caster, as it always has.
   *
   * Entities beyond the entity shadow distance stay in the near cascades'
   * scene pass exactly as before, so nothing but the duplicate draw and the
   * bind-pose pool silhouettes changes.
   */
  private renderCascadeCasters(
    renderer: Renderer,
    scene: Scene,
    camera: OrthographicCamera,
    isNearCascade: boolean,
    entities: Object3D[] | undefined,
    maxEntityShadowDistance: number,
    instancePools: Group[] | undefined,
    activePools: Group[],
    forced: boolean,
  ) {
    const hidden = this.hiddenEntities;
    hidden.length = 0;
    const casters = this.batchCasters;
    casters.length = 0;

    if (isNearCascade) {
      for (let p = 0; p < activePools.length; p++) {
        if (activePools[p].visible) casters.push(activePools[p]);
      }
    }

    if (entities) {
      const maxDistSq = maxEntityShadowDistance * maxEntityShadowDistance;
      for (let e = 0; e < entities.length; e++) {
        const entity = entities[e];
        if (!entity.visible) continue;
        if (isNearCascade && entity.userData.castsShadow !== false) {
          const reach = shadowReachOf(entity);
          const isNear =
            reach > 0
              ? entity.position.distanceToSquared(this.lastCameraPosition) <
                  (maxEntityShadowDistance + reach) ** 2 &&
                this.cascadeFrustum.intersectsSphere(
                  this.reachSphere.set(entity.position, reach),
                )
              : entity.position.distanceToSquared(this.lastCameraPosition) <
                  maxDistSq &&
                this.cascadeFrustum.containsPoint(entity.position);
          // Out of reach: left to the scene pass, as it always was.
          if (!isNear) continue;
          casters.push(entity);
        }
        hidden.push({ object: entity, visible: true });
        entity.visible = false;
      }
    }

    if (instancePools) {
      for (let p = 0; p < instancePools.length; p++) {
        const pool = instancePools[p];
        if (pool.visible) {
          hidden.push({ object: pool, visible: true });
          pool.visible = false;
        }
      }
    }

    // The cascade starts empty: cleared by this pass's own load ops, not a
    // pass of its own before it.
    try {
      if (!forced) this.config.forEachEmptyCaster?.(camera, this.omitCaster);
      renderClearing(renderer, scene, camera, {
        color: true,
        depth: true,
        stencil: true,
      });
    } finally {
      for (const leaf of this.skippedCasters) leaf.visible = true;
      this.skippedCasters.length = 0;
      for (let h = 0; h < hidden.length; h++) {
        hidden[h].object.visible = hidden[h].visible;
      }
      hidden.length = 0;
    }

    if (casters.length === 0) return;
    if (!this.arePoolDepthMaterialsSwapped && activePools.length > 0) {
      this.swapPoolDepthMaterials(activePools);
    }
    this.casterBatch.render(renderer, camera, casters, this.depthMaterial);
    casters.length = 0;
  }

  /**
   * Put every visible pool mesh on its skinned depth material for the rest
   * of this render call, marked so the batch's override material cannot
   * replace it. Restored (material and override flag) at the end of
   * `render`.
   */
  private swapPoolDepthMaterials(pools: readonly Group[]) {
    this.arePoolDepthMaterialsSwapped = true;
    const swaps = this.poolOriginalMaterials;
    const stack = this.poolSwapStack;
    stack.length = 0;
    for (let p = 0; p < pools.length; p++) stack.push(pools[p]);
    while (stack.length > 0) {
      const node = stack.pop() as Object3D;
      if (!node.visible) continue;
      const mesh = node as THREE.Mesh;
      if (mesh.isMesh && mesh.customDepthMaterial && !swaps.has(mesh)) {
        swaps.set(mesh, mesh.material);
        mesh.customDepthMaterial.allowOverride = false;
        mesh.material = mesh.customDepthMaterial;
      }
      const children = node.children;
      for (let c = 0; c < children.length; c++) stack.push(children[c]);
    }
  }

  private entityShadowFrameCounter = 0;
  private shouldRenderEntityShadows = false;

  markCascadesForEntityRender() {
    if (this.isShadowSkipped) {
      this.shouldRenderEntityShadows = false;
      return;
    }
    this.entityShadowFrameCounter++;
    const frameInterval = Math.max(1, this.config.entityShadowFrameInterval);
    this.shouldRenderEntityShadows =
      this.entityShadowFrameCounter % frameInterval === 0;
    if (!this.shouldRenderEntityShadows) {
      return;
    }
    this.cascadeNeedsRender[0] = true;
    // A moving caster can lie beyond the first split. Keep the second
    // map eligible on the same beat even when the camera is still.
    if (this.outerShadows && this.cascades.length > 1)
      this.cascadeNeedsRender[1] = true;
  }

  getUniforms(): {
    uShadowMaps: Texture[];
    uShadowMatrices: Matrix4[];
    uCascadeSplits: number[];
    uShadowBias: number;
    uShadowNormalBias: number;
    uShadowSlopeBiasScale: number;
    uShadowSlopeBiasMin: number;
    uShadowTopFaceBiasScale: number;
    uShadowSideFaceBiasScale: number;
    uNumCascades: number;
  } {
    return {
      uShadowMaps: this.cascades.map((c) => c.renderTarget.depthTexture),
      uShadowMatrices: this.cascades.map((c) => c.matrix),
      uCascadeSplits: this.cascades.map((c) => c.split),
      uShadowBias: this.config.shadowBias,
      uShadowNormalBias: this.config.shadowNormalBias,
      uShadowSlopeBiasScale: this.config.shadowSlopeBiasScale,
      uShadowSlopeBiasMin: this.config.shadowSlopeBiasMin,
      uShadowTopFaceBiasScale: this.config.shadowTopFaceBiasScale,
      uShadowSideFaceBiasScale: this.config.shadowSideFaceBiasScale,
      uNumCascades: this.cascades.length,
    };
  }

  getShadowMap(index: number): Texture | null {
    return this.cascades[index]?.renderTarget.depthTexture ?? null;
  }

  getCascadeMatrix(index: number): Matrix4 | null {
    return this.cascades[index]?.matrix ?? null;
  }

  getCascadeSplit(index: number): number {
    return this.cascades[index]?.split ?? 0;
  }

  get numCascades(): number {
    return this.cascades.length;
  }

  /**
   * The depth material every cascade draws its casters with. A load-time
   * shader warmup compiles it against each kind of caster (plain, instanced,
   * batched) so no depth program is built on a frame the player sees.
   */
  /**
   * The clip-space convention the cascade cameras project with (three sets
   * it to the renderer's on first draw), for depth spans measured in the
   * stored map.
   */
  get cascadeCoordinateSystem() {
    return this.cascades[0]?.camera.coordinateSystem;
  }

  get casterDepthMaterial(): NodeMaterial {
    return this.depthMaterial;
  }

  /**
   * What a cascade draws its casters with, beyond the target: an
   * orthographic camera (a pipeline is keyed by the camera's kind), the
   * world scene for the static pass, and `casterScene` for the casters a
   * near cascade draws from its borrowed list.
   */
  get casterView(): { camera: OrthographicCamera; casterScene: Scene } | null {
    const camera = this.cascades[0]?.camera;
    return camera ? { camera, casterScene: this.casterBatch.scene } : null;
  }

  /** A cascade's target: what a caster's depth pipeline is built for. */
  get casterTarget(): RenderTarget | null {
    return this.cascades[0]?.renderTarget ?? null;
  }

  getDebugState(): {
    isCameraStill: boolean;
    cascadeDirty: boolean[];
    cascadeNeedsRender: boolean[];
    cascadeDrawCounts: number[];
    currentShadowStrength: number;
    lastFrameLightSwing: number;
    lastLightSwingPerSecond: number;
    lightLagRadians: number;
  } {
    return {
      isCameraStill: this.isCameraStill,
      cascadeDirty: [...this.cascadeDirty],
      cascadeNeedsRender: [...this.cascadeNeedsRender],
      cascadeDrawCounts: [...this.cascadeDrawCounts],
      currentShadowStrength: this.currentShadowStrength,
      lastFrameLightSwing: this.lastFrameLightSwing,
      lastLightSwingPerSecond: this.lastLightSwingPerSecond,
      lightLagRadians: this.lightLagRadians,
    };
  }

  /**
   * The angle between the live light and the direction the cascades were
   * last fitted to: how far drawn shadows lag the sun.
   */
  get lightLagRadians(): number {
    return this.renderLightDirection.angleTo(this.lightDirection);
  }

  get shadowBias(): number {
    return this.config.shadowBias;
  }

  dispose() {
    for (const cascade of this.cascades) {
      cascade.renderTarget.dispose();
      cascade.renderTarget.depthTexture?.dispose();
    }
    this.translucentTarget?.dispose();
    this.translucentTarget = null;
    this.regionClear?.dispose();
    this.retainedRenderer = null;
    this.depthMaterial.dispose();
    this.cascades = [];
  }
}

/**
 * What every static caster draws into a cascade with: depth alone (the
 * chunk shading reads the cascade's depth texture), no colour written,
 * lifted off the receiver by the configured polygon offset.
 */
function makeCasterDepthMaterial(config: CSMConfig): NodeMaterial {
  const material = new NodeMaterial();
  material.name = "voxelize-csm-depth";
  material.fragmentNode = vec4(0);
  material.colorWrite = false;
  material.fog = false;
  material.polygonOffset = config.isDepthPolygonOffsetEnabled;
  material.polygonOffsetFactor = config.depthPolygonOffsetFactor;
  material.polygonOffsetUnits = config.depthPolygonOffsetUnits;
  return material;
}
