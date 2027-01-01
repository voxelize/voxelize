import { EventEmitter } from "events";

import { AABB } from "@voxelize/aabb";
import { Engine as PhysicsEngine } from "@voxelize/physics-engine";
import {
  ChunkProtocol,
  EntityOperation,
  EntityProtocol,
  GeometryProtocol,
  MeshProtocol,
  MessageProtocol,
  protocol,
  UpdateProtocol,
} from "@voxelize/protocol";
import { raycast } from "@voxelize/raycast";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import {
  Box3,
  BatchedMesh,
  BufferAttribute,
  BufferGeometry,
  Camera,
  Timer,
  Color,
  DoubleSide,
  Float32BufferAttribute,
  type FramebufferTexture,
  FrontSide,
  Frustum,
  Group,
  Material,
  Matrix4,
  Mesh,
  MeshBasicNodeMaterial,
  MeshStandardNodeMaterial,
  NoBlending,
  Object3D,
  type PerspectiveCamera,
  Scene,
  Sphere,
  Texture,
  MathUtils as ThreeMathUtils,
  Vector2,
  Vector4,
  WebGLCoordinateSystem,
  Vector3,
  type Renderer,
  type RenderTarget,
} from "three/webgpu";

import {
  TRANSPARENT_SORT,
  transparentChunkRenderOrder,
  type TransparentMedium,
} from "../../common";
import { NetIntercept, VoxelScan, VoxelScanIndex } from "../../core/network";
import {
  prepareTransparentMesh,
  sortTransparentMesh,
} from "../../core/transparent-sorter";
import { WorkerPool } from "../../libs";
import {
  frameNow,
  framePaceMs,
  frameRoomMs,
  frameStep,
} from "../../libs/frame-clock";
import { createBudgetedDrain } from "../../libs/instancing/frame-budget";
import {
  getMeshTransferStatus,
  MeshTransferBenchmarkOptions,
  runMeshTransferBenchmark,
} from "../../libs/mesh-transfer-benchmark";
import { setWorkerInterval } from "../../libs/setWorkerInterval";
import { VoxelHistory } from "../../libs/voxel-history";
import {
  MeshTransferBenchmarkResult,
  WorkerTransfer,
  WorkerTransferMode,
} from "../../libs/worker-transfer";
import { Coords2, Coords3 } from "../../types";
import {
  BlockUtils,
  callbackRenderer,
  ChunkUtils,
  LightColor,
  LightUtils,
  ThreeUtils,
  findSimilar,
  formatSuggestion,
  updateShownMatrixWorld,
} from "../../utils";

/** Flat normals from `positions`, three-wide (a quantized geometry's
 * position attribute is four-wide: vertex-layout.ts). */
function computeFlatNormals(
  geometry: BufferGeometry,
  positions: ArrayLike<number>,
) {
  const idx = geometry.getIndex();
  if (!idx || idx.count < 3) return;
  geometry.setAttribute(
    "normal",
    new BufferAttribute(computeNormalsFromBuffers(positions, idx.array), 3),
  );
}

import {
  biomeTintAttribute,
  biomeTintAttributeAt,
  waterLookInChunk,
} from "./biome-tint";
import {
  Block,
  type BlockConditionalPart,
  BlockDynamicPattern,
  BlockRotation,
  BlockUpdate,
  BlockUpdateWithSource,
  everyFaceOf,
  PY_ROTATION,
  TUFTS_FACE_NAME,
} from "./block";
import { BlockAnimations } from "./block-animations";
import { BlockEntityLedger } from "./block-entity-ledger";
import {
  applyBlockOverrides,
  BLOCK_OVERRIDES_INIT_KEY,
  type BlockOverride,
  blockOverridesKey,
  readBlockOverrides,
} from "./block-overrides";
import { BorderSwapHold } from "./border-swap-hold";
import { branchAABBsAt, branchHoldsWater } from "./branch";
import { Chunk, releaseChunkMesh } from "./chunk";
import {
  mergeSectionGeometries,
  ownMergeStorage,
  ScratchMergeStorage,
} from "./chunk-geometry-merge";
import { ChunkIdReplacementReport } from "./chunk-id-replacements";
import {
  ChunkMaterial,
  SEE_THROUGH_ALPHA_TEST,
  SHARED_BLENDED_MATERIAL_KEY,
  SHARED_CUTOUT_CUBE_MATERIAL_KEY,
  SHARED_CUTOUT_PLANT_MATERIAL_KEY,
  SHARED_OPAQUE_MATERIAL_KEY,
  SHARED_STANDALONE_MATERIAL_KEY,
  SHARED_TUFTS_MATERIAL_KEY,
  blockCastsShadow,
  forkChunkMaterial,
  forkVoxelBoxMaterial,
  isOwnTextureFace,
  loadChunkMaterials,
  makeChunkMaterialKey,
  makeChunkMaterial,
  makeOwnFaceTexture,
  setFluidMaterialSides,
  setOwnFaceTexture,
  sharedCutoutMaterialKeyFor,
  sharedFaceCustomizationError,
} from "./chunk-materials";
import { computeNormalsFromBuffers } from "./chunk-normals";
import { ChunkRegionArenas } from "./chunk-region-arenas";
import { ChunkRenderer, makeSceneColorTexture } from "./chunk-renderer";
import {
  ChunkRequestCandidate,
  compareChunkRequestPriority,
} from "./chunk-requests";
import { makeChunkStandInGeometry } from "./chunk-stand-in";
import { Clouds } from "./clouds";
import { slabSweepBox } from "./collision-slab";
import { expandCoupledUpdates as expandCoupledBatch } from "./coupled-blocks";
import { CSMRenderer, ENTITY_SHADOW_DISTANCE } from "./csm-renderer";
import type { TranslucentCasterSource } from "./csm-renderer";
import { worldDefinitionSignature } from "./definition-signature";
import {
  applyDisplayBlockOverrides,
  dimsTorchlight,
  type DisplayBlocks,
  displayRelightUpdates,
  displayRimRemovals,
  findDisplayVoxels,
} from "./display-blocks";
import { displayCopyMaterialOptions } from "./display-copy-material";
import { computePoolCasterBounds } from "./dynamic-caster-bounds";
import {
  shadowDepthPerBlock,
  sharedEntityShadowUniforms,
  updateEntityShadowUniforms,
} from "./entity-shadow-uniforms";
import { FarTerrain, FAR_TERRAIN_METHOD, readFarFaceLook } from "./far-terrain";
import {
  CHUNK_PENDING_GRACE_MS,
  FarFaceLook,
  FarFaceSide,
  isChunkColumnPending,
} from "./far-terrain-tiles";
import { computeFogRange, type WorldFogRange } from "./fog-range";
import { forwardDraws } from "./forward-draws";
import {
  GpuTerrainArenas,
  GpuTerrainBucket,
  GpuTerrainCulls,
  startVertexCapacity,
} from "./gpu-terrain-bucket";
import { HeldServerUpdates } from "./held-server-updates";
import { ItemDef, ItemRegistry } from "./items";
import { auditLightCones, LightCones } from "./light-cones";
import { accumulateLightSeeds, prepareLightFlood } from "./light-seeds";
import {
  LightBatch,
  LightJob,
  LightJobGroup,
  LightNode,
  LightOperations,
  LightWorkerResult,
  ProcessedUpdate,
  analyzeLightOperations,
  buildLightJobs,
  countLightSeeds,
  floodLight,
  foldLightJobsBack,
  groupLightJobs,
  mergeSingleColorResult,
  packLightSeeds,
  queueLightSpillRefresh,
  removeLight,
  unpackLightSeeds,
  removeLightsBatch,
} from "./lighting";
import { Loader } from "./loader";
import { LocalLights } from "./local-lights";
import { installMaterialRenderHooks } from "./material-render-hooks";
import { installMatrixColumnReads } from "./matrix-column-reads";
import { MemoryPressureMonitor, MemoryPressureStatus } from "./memory-pressure";
import { applyMeshReveal } from "./mesh-reveal";
import { SEPARATOR_BIAS_KEY } from "./oit-covering";
import {
  defaultOrderIndependentTransparencyOptions,
  OrderIndependentTransparency,
} from "./order-independent-transparency";
import type { ShadowRefresh } from "./outer-shadows";
import { PerTarget } from "./per-target";
import {
  ChunkPipeline,
  MeshPipeline,
  type MeshView,
  firstMeshLeadRank,
  inMeshLead,
  describeChunkRequestHistory,
} from "./pipelines";
import { computeQuadLightTwist } from "./quad-light";
import { type MeshRegistry, Registry } from "./registry";
import {
  applyFoliageVariant,
  applySmoothWaterVariant,
  DEFAULT_WORLD_RENDER_EFFECTS,
  type WorldRenderEffects,
} from "./render-effects";
import { SceneDepthCopy } from "./scene-depth-copy";
import {
  CONNECTIVITY_FULL,
  isEyeInOpaqueVoxel,
  nearPlaneBox,
  nearPlaneReach,
  SectionVisibilityGraph,
} from "./section-visibility";
import {
  canCutSolidTexels,
  mergeTexelClasses,
  SeeThroughTexelSplit,
  type TexelClasses,
  texelPlanOf,
  textureTexelClasses,
} from "./see-through-texels";
import { ShaderClock, windAt } from "./shader-clock";
import { OPEN_SIGHT, type SectionSight, SightField } from "./sight-field";
import { SIGHT_CELL } from "./sight-walk";
import { WATER_DEPTH_BIAS_BLOCKS } from "./shaders";
import {
  type ChunkMaterialOptions,
  type ChunkShadingInputs,
  isChunkMaterial,
} from "./shading/chunk-material";
import {
  type ArrayUniform,
  arrayUniform,
  type ChunkUniforms,
} from "./shading/chunk-uniforms";
import { CrownShaking } from "./shading/crown-shaking";
import {
  DEFAULT_GLASS_OPTICS,
  GLASS,
  type GlassOptics,
  isVolumeGlass,
  meanGlassTexel,
  meanGlassTransmittance,
} from "./shading/glass";
import { PlantParting } from "./shading/plant-parting";
import { type SkyFogInputs, worldFogNode } from "./shading/sky-fog";
import {
  applyThicknessBlending,
  applyTransmittanceBlending,
} from "./shading/transmittance-blending";
import { slotStandIn } from "./shading/uniforms";
import {
  isShadowView,
  leaveToShadowViews,
  OUT_OF_SIGHT_LAYER,
  returnToEveryView,
} from "./shadow-casters";
import { singlePassWhenOneFacing } from "./single-pass-sides";
import { getSunDiscDirection, getVisibleDiscDirection, Sky } from "./sky";
import { ResidentChunks, StreamCorridor } from "./stream-corridor";
import { StreamPacer } from "./stream-pacing";
import { applySurfaceCoatFace } from "./surface-weather";
import {
  emptyTally,
  IsolatedFaceLedger,
  sortUnpainted,
  type SurfaceState,
  tallyState,
  type TextureCensus,
  type TextureFillResult,
  type UnpaintedSurface,
} from "./texture-census";
import { AtlasTexture } from "./textures";
import { UV } from "./uv";
import {
  BYTE_VECTOR_STRIDE,
  POSITION_STRIDE,
  packQuantizedPositions,
  padByteVectors,
  SWAY_PROFILE_MASK,
  swayRootY,
  swaysAsOne,
} from "./vertex-layout";
import {
  POSITION_BLOCK_BIAS,
  isMainThreadSortedBlock,
  positionUnitsPerBlock,
  quantizeNormals,
  quantizePositions,
  quantizeUvs,
} from "./vertex-quantization";
import {
  VolumetricClouds,
  type VolumetricCloudsOptions,
} from "./volumetric-clouds";
import {
  createVoxelBoxBand,
  fillVoxelBoxBand,
  maxVoxelBoxSide,
  splitVoxelBoxGeometry,
  voxelBoxBandRows,
  type VoxelBoxBand,
  type VoxelBoxInput,
  type VoxelBoxMesh,
  VoxelBoxTexelFrame,
  VoxelBoxWork,
} from "./voxel-box";
import { stateBitsOf, withStateBits } from "./voxel-state";
import { lightsHoldPaneFaces, WaterDepthPass } from "./water-depth";
import {
  WATER_OPTICS,
  WaterOptics,
  CLASSIC_ABYSS_TINT,
  underwaterAbyssTint,
  type WaterLook,
  type WaterlineEye,
  type WaterlineLensView,
  waterlineLensDepthAt,
  waterlineLensSpan,
  findWaterBodySurface,
  measureWaterColumn,
  type WaterColumnSample,
} from "./water-optics";
import {
  type TurnedWater,
  turnedWaterAt,
  turnedWaterIn,
  turnWater,
} from "./water-places";
import {
  DEFAULT_WATER_SETTINGS,
  resolveWaterSettings,
  type WaterSettings,
  type WaterSettingsInput,
} from "./water-settings";
import {
  getWaterWaveField,
  WATER_WAVE_UNIFORMS,
  type WaterRippleInput,
  WaterRipples,
} from "./water-waves";
import {
  isWideBlock,
  refuseBlockedWideUpdates,
  WideBlocks,
} from "./wide-blocks";
import { lightJobOptions, meshJobOptions } from "./workers/job-options";
import LightWorker from "./workers/light-worker.ts?worker";
import MeshWorker from "./workers/mesh-worker.ts?worker";
import SightWorker from "./workers/sight-worker.ts?worker&inline";
import { WORKER_READY_MESSAGE_TYPE } from "./workers/worker-ready";
import {
  advanceWorldClock,
  clockStepSince,
  elapsedSeconds,
  isClockDriftBeyond,
} from "./world-clock";
import { WorldOptions, defaultWorldClientOptions } from "./world-options";
export type { StreamCorridorOptions } from "./stream-corridor";

export * from "./biome-tint";
export * from "./block";
export * from "./block-animations";
export * from "./block-overrides";
export * from "./branch";
export * from "./chunk";
export * from "./chunk-materials";
export * from "./chunk-stand-in";
export * from "./chunk-normals";
export * from "./chunk-region-arenas";
export * from "./chunk-renderer";
export * from "./chunk-requests";
export * from "./clouds";
export * from "./volumetric-clouds";
export * from "./coupled-blocks";
export * from "./crusted-fluid-shader";
export * from "./csm-renderer";
export type { ShadowRefresh } from "./outer-shadows";
export * from "./entity-light";
export * from "./far-terrain";
export * from "./far-terrain-tiles";
export * from "./entity-shadow-uniforms";
export * from "./vertex-layout";
export * from "./items";
export * from "./light-cones";
export * from "./lighting";
export * from "./local-lights";
export * from "./loader";
export * from "./memory-pressure";
export * from "./order-independent-transparency";
export * from "./pipelines";
export * from "./render-effects";
export * from "./lone-cube-light";
export * from "./quad-light";
export * from "./registry";
export * from "./section-visibility";
export * from "./see-through-texels";
export * from "./shader-clock";
export { OUT_OF_SIGHT_LAYER } from "./shadow-casters";
export * from "./shaders";
export * from "./sky";
export * from "./shading";
export * from "./surface-weather";
export * from "./texture-census";
export * from "./textures";
export * from "./uv";
export * from "./vertex-quantization";
export * from "./voxel-box";
export * from "./voxel-native-shading";
export * from "./water-optics";
export type { WaterPlace } from "./water-places";
export * from "./water-settings";
export * from "./water-waves";
export * from "./fluid-waves";
export * from "./block-light-transfer";
export * from "./world-clock";
export * from "./world-options";

const warnedUnknownBlockIds = new Set<number>();
const scratchSize = new Vector2();
const warnedUnloadedUpdateChunks = new Set<string>();

/** Overdue chunk requests one report names before summing up the rest. */
const MAX_OVERDUE_CHUNKS_NAMED = 8;
/** A voxel with nothing to collide with: one list for every such answer. */
const NO_COLLISION_BOXES: AABB[] = [];

/**
 * The chunk material buckets drawn from region arenas, one multi-draw per
 * region instead of one draw per section: opaque terrain, the closed cutout
 * cubes (leaves) and the plants. All three write depth, so no draw order
 * matters inside a batch, and a batch draws them as their meshes did:
 * casters cast through the same depth material, plants stay out of the
 * shadow passes, and plants beyond the plant radius hide per section.
 */
const ARENA_BUCKETS: readonly string[] = [
  SHARED_OPAQUE_MATERIAL_KEY,
  SHARED_CUTOUT_CUBE_MATERIAL_KEY,
  SHARED_CUTOUT_PLANT_MATERIAL_KEY,
  SHARED_TUFTS_MATERIAL_KEY,
];

/**
 * The arena buckets drawn from the GPU (`gpu-terrain-bucket.ts`) unless
 * `regionArenas.culling` is `"cpu"`: the ones that write depth without
 * blending, so a section's draw order is free.
 */
const GPU_TERRAIN_BUCKETS: ReadonlySet<string> = new Set([
  SHARED_OPAQUE_MATERIAL_KEY,
  SHARED_CUTOUT_CUBE_MATERIAL_KEY,
  SHARED_CUTOUT_PLANT_MATERIAL_KEY,
  SHARED_TUFTS_MATERIAL_KEY,
]);

class SectionArenas extends Map<string, ChunkRegionArenas | GpuTerrainArenas> {
  // Shared by the slots that fade together, including through a remesh.
  revealKey?: string;
}

type GroupedFace = { blockId: number; face: Block["faces"][0] };
type TextureGroupFaces = { shared?: GroupedFace; own: GroupedFace[] };

/**
 * Vertices a GPU terrain bucket starts with: about what a large world holds at a
 * render radius of 8 chunks, with room for remeshes (a bucket grows past it, at
 * the cost of one full upload). A block's own bucket starts small.
 */
/** A bucket made in the load for its draw state (`prepareGpuTerrainStates`); it grows with its block. */
const GPU_TERRAIN_STAND_IN_CAPACITY = 1 << 14;

const GPU_TERRAIN_CAPACITY: Readonly<Record<string, number>> = {
  [SHARED_OPAQUE_MATERIAL_KEY]: 5 * 1024 * 1024,
  [SHARED_CUTOUT_CUBE_MATERIAL_KEY]: 6 * 1024 * 1024,
  [SHARED_TUFTS_MATERIAL_KEY]: 2 * 1024 * 1024,
  [SHARED_CUTOUT_PLANT_MATERIAL_KEY]: 512 * 1024,
};

/** Region arenas' regions, pages and sections, in all and per bucket. */
export type RegionArenaStats = {
  regions: number;
  pages: number;
  sections: number;
  buckets: Record<string, { regions: number; pages: number; sections: number }>;
};

/** Dirty sections picked, nearest first, for one mesh dispatch window. */
const MESH_CANDIDATES = 64;
/**
 * Applies of sections with nothing on screen yet that may run in a row
 * while a rebuild of one already drawn waits.
 */
const FRESH_APPLIES_PER_REBUILD = 3;

type PendingMeshResult = {
  cx: number;
  cz: number;
  level: number;
  geometries: GeometryProtocol[];
  connectivity: number;
  generation: number;
  outputBytes?: number;
  waitedForBytes?: boolean;
  /** Start of the first border wait, carried through budgeted releases. */
  heldAt?: number;
  /** An expired border reservation cannot wait on that neighbour again. */
  borderExpired?: boolean;
  sight?: SectionSight;
};
/** How long a new wall hides nothing yet: until its mesh is sure to draw. */
const SIGHT_SETTLE_MS = 1000;
/** A mesh dispatch window (`maxMeshesPerUpdate` sections), about a frame. */
const MESH_DISPATCH_WINDOW_MS = 16;
/** Request the centre and its shared edges before the corners. */
const DESTINATION_OFFSETS: Coords2[] = [
  [0, 0],
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
  [-1, -1],
  [-1, 1],
  [1, -1],
  [1, 1],
];
/**
 * How long a player's own edit holds its remesh for the light it just
 * changed (see `World.processDirtyChunks`). The light of one edit is back in
 * a few milliseconds; past two frames the mesh goes without it.
 */
const URGENT_MESH_LIGHT_WAIT_MS = 32;
/** How long a section waits for a neighbouring chunk already on its way. */
const MESH_NEIGHBOUR_WAIT_MS = 1_000;
/**
 * How long an initialized world handles packets on arrival while it waits on
 * its spawn window (see `World.wantsMessagesOnArrival`).
 */
const SPAWN_WINDOW_WAIT_MS = 15_000;
/**
 * Chunks around the player that make up a joining world's spawn window: the
 * 3x3 the join waits on. (Taking the ring its meshes wait on as well moved
 * that work into the frames that paint the sky, which then gated the reveal
 * later, not sooner.)
 */
const SPAWN_WINDOW_RADIUS = 1;

/** Main-thread time a frame gives every voxel box being built, together: a
 * felled giant baking several boxes at once still costs one budget. */
const VOXEL_BOX_FRAME_BUDGET_MS = 2;
/** The most triangles one unit of a box's build takes on. */
const VOXEL_BOX_UNIT_TRIANGLES = 1_024;
/** The most cells one unit of a band's layout takes on. */
const VOXEL_BOX_UNIT_CELLS = 4_096;
/** A pause between two units of box work longer than this is a new frame's
 * slice. */
const VOXEL_BOX_SLICE_GAP_MS = 1;

export type TextureInfo = {
  blockId: number;
  blockName: string;
  faceName: string;
  type: "shared" | "independent" | "isolated";
  canvas: HTMLCanvasElement | null;
  range: UV | null;
  materialKey: string;
};

export type ChunkMeshEventData = {
  chunk: Chunk;
  coords: Coords2;
  level: number;
  meshes: Mesh[];
};

export type ChunkEventData = {
  chunk: Chunk;
  coords: Coords2;
  allMeshes: Map<number, Mesh[]>;
};

export type ChunkUpdateReason = "voxel" | "light";

export type ChunkMeshUpdateEventData = ChunkMeshEventData & {
  reason: ChunkUpdateReason;
};

export type ChunkUpdateEventData = ChunkEventData & {
  reason: ChunkUpdateReason;
};

export type ChunkDataEventData = {
  chunk: Chunk;
  coords: Coords2;
};

export type WorldChunkEvents = {
  "world-definition-changed": (data: {
    previous: string;
    next: string;
  }) => void;
  "chunk-data-loaded": (data: ChunkDataEventData) => void;
  "chunk-mesh-loaded": (data: ChunkMeshEventData) => void;
  "chunk-mesh-unloaded": (data: ChunkMeshEventData) => void;
  "chunk-mesh-updated": (data: ChunkMeshUpdateEventData) => void;
  "chunk-loaded": (data: ChunkEventData) => void;
  "chunk-unloaded": (data: ChunkEventData) => void;
  "chunk-updated": (data: ChunkUpdateEventData) => void;
};

export type { WorldFogRange };

/** The rotation of a voxel that is not turned. Shared: never change it. */
const UNTURNED = Object.freeze(new BlockRotation()) as BlockRotation;

/**
 * The rotation a voxel's word holds for the block it is: none where the
 * block keeps state in those bits, and the shared unturned one where the
 * bits are zero, which is nearly every voxel of a mass edit.
 */
function rotationInWord(block: Block, raw: number): BlockRotation {
  if (block.rotationBitsAreState || ((raw >>> 16) & 0xff) === 0) {
    return UNTURNED;
  }
  return BlockUtils.extractRotation(raw);
}

/** Only inbound updates carry an identity for the data they follow. */
type PendingBlockUpdate = BlockUpdateWithSource & { snapshot?: object };

/** The frame as it was when the water began to draw into it. */
type RefractionCapture = {
  texture: FramebufferTexture;
  /** The format of the target it was copied from. */
  sourceKey: string;
  /** The frame it was last copied in. */
  frame: number;
};

export type BlockUpdateListener = (args: {
  oldValue: number;
  newValue: number;
  voxel: Coords3;
  source: "client" | "server";
}) => void;

/** See {@link World.addViewListener}. */
export type ViewListener = (camera: Camera) => void;

export type BlockEntityUpdateData<T> = {
  id: string;
  voxel: Coords3;
  etype: string;
  operation: EntityOperation;
  oldValue: T | null;
  newValue: T | null;
};

export type BlockEntityUpdateListener<T> = (
  args: BlockEntityUpdateData<T>,
) => void;

/**
 * A snapshot of every queue and in-flight set in the voxel update ->
 * relight -> remesh pipeline. See {@link World.getMemoryCounters}.
 */
export type WorldMemoryCounters = {
  blockUpdatesQueue: number;
  blockUpdatesToEmit: number;
  lightJobQueue: number;
  activeLightBatchPendingJobs: number;
  activeLightBatchUndispatchedJobs: number;
  voxelHistoryVoxels: number;
  memoryPressure: MemoryPressureStatus;
  meshQueue: number;
  meshWorking: number;
  meshQueuedBytes: number;
  urgentMeshQueue: number;
  urgentMeshWorking: number;
  urgentMeshQueuedBytes: number;
  lightQueue: number;
  lightWorking: number;
  lightQueuedBytes: number;
  meshDirtyKeys: number;
  meshInFlightJobs: number;
  loadedChunks: number;
  lightJobHighWaterChunks: number;
  /**
   * Cumulative since world init, so a caller can difference two reads to
   * charge a burst of activity (a water spread, a bulk fill) with exactly
   * the voxel writes and light work it caused.
   */
  blockUpdatesApplied: number;
  /** Removal + flood seeds handed to the light engine, all colors. */
  lightSeedsAnalyzed: number;
  lightJobsScheduled: number;
};

/**
 * Cumulative cost of turning finished mesh results into live scene geometry
 * (`buildChunkMesh`), the main-thread half of every remesh. `bytes` counts the
 * geometry attribute payload applied, which is what the GPU upload scales
 * with. Cumulative since world init so a caller can difference two reads.
 */
export type MeshApplyStats = {
  count: number;
  totalMs: number;
  maxMs: number;
  bytes: number;
};

// A decode worker can outlive a World and a registry can be preloaded.
// Allocate a distinct revision even if two worlds use the same dimensions.
let nextScanRevision = 1;

/**
 * A Voxelize world handles the chunk loading and rendering, as well as any 3D objects.
 * **This class extends the [ThreeJS `Scene` class](https://threejs.org/docs/#api/en/scenes/Scene).**
 * This means that you can add any ThreeJS objects to the world, and they will be rendered. The world
 * also implements {@link NetIntercept}, which means it intercepts chunk-related packets from the server
 * and constructs chunk meshes from them.
 *
 * There are a couple components that are by default created by the world that holds data:
 * - {@link World.registry}: A block registry that handles block textures and block instances.
 * - {@link World.chunks}: A chunk manager that stores all the chunks in the world.
 * - {@link World.physics}: A physics engine that handles voxel AABB physics simulation of client-side physics.
 * - {@link World.loader}: An asset loader that handles loading textures and other assets.
 * - {@link World.sky}: A sky that can render the sky and the sun.
 * - {@link World.clouds}: A clouds that renders the cubical clouds.
 *
 * One thing to keep in mind that there are no specific setters like `setVoxelByVoxel` or `setVoxelRotationByVoxel`.
 * This is because, instead, you should use `updateVoxel` and `updateVoxels` to update voxels.
 *
 * # Example
 * ```ts
 * const world = new VOXELIZE.World();
 *
 * // Update the voxel at `(0, 0, 0)` to a voxel type `12` in the world across the network.
 * world.updateVoxel(0, 0, 0, 12)
 *
 * // Register the interceptor with the network.
 * network.register(world);
 *
 * // Register an image to block sides.
 * world.applyBlockTexture("Test", VOXELIZE.ALL_FACES, "https://example.com/test.png");
 *
 * // Update the world every frame.
 * world.update(controls.position);
 * ```
 *
 * ![World](/img/docs/world.png)
 *
 * @category Core
 * @noInheritDoc
 */
export class World<T = any> extends Scene implements NetIntercept {
  /**
   * The options to create the world.
   */
  public options: WorldOptions;

  override updateMatrixWorld(force?: boolean): void {
    if (this.options?.deferHiddenLeafMatrices) {
      updateShownMatrixWorld(this, force, "drawLeaves");
    } else {
      super.updateMatrixWorld(force);
    }
  }

  /**
   * The block registry that holds all block data, such as texture and block properties.
   */
  public registry: Registry;

  /**
   * The item registry that holds all item definitions and provides utility methods for item operations.
   */
  public items: ItemRegistry;

  /**
   * An asset loader to load in things like textures, images, GIFs and audio buffers.
   */
  public loader: Loader;

  /**
   * Pipeline for chunk lifecycle state machine (request -> processing -> loaded).
   */
  public chunkPipeline: ChunkPipeline;

  /**
   * Pipeline for mesh generation with ordering guarantees.
   */
  public meshPipeline: MeshPipeline;

  /**
   * Configure and inspect mesh worker buffer transfer (transfer vs SharedArrayBuffer).
   */
  public readonly meshTransfer = {
    configure: (config: { mode?: WorkerTransferMode }) =>
      WorkerTransfer.configure(config),
    getMode: () => WorkerTransfer.getMode(),
    getStrategy: () => WorkerTransfer.getStrategy(),
    setStrategy: (strategy: "transfer" | "shared") =>
      WorkerTransfer.setStrategy(strategy),
    isSharedArrayBufferAvailable: () =>
      WorkerTransfer.isSharedArrayBufferAvailable(),
    getStatus: () => getMeshTransferStatus(),
    getStats: () => WorkerTransfer.getStats(),
    resetStats: () => WorkerTransfer.resetStats(),
    benchmark: (options: MeshTransferBenchmarkOptions) =>
      this.benchmarkMeshTransfer(options),
  };

  /**
   * Live sizes of every queue and in-flight set in the voxel update ->
   * relight -> remesh pipeline, plus the bytes of serialized chunk payloads
   * parked in worker queues. This is the memory-pressure dashboard for
   * debugging update-flood OOMs (mass terrain edits): sample it while
   * carving and watch which stage balloons.
   */
  getMemoryCounters(): WorldMemoryCounters {
    return {
      blockUpdatesQueue: this.queuedBlockUpdates,
      blockUpdatesToEmit: this.blockUpdatesToEmit.length,
      lightJobQueue: this.lightJobQueue.length,
      activeLightBatchPendingJobs: this.activeLightBatch
        ? this.activeLightBatch.totalJobs - this.activeLightBatch.completedJobs
        : 0,
      activeLightBatchUndispatchedJobs:
        this.activeLightBatch?.pendingDispatch.reduce(
          (count, group) => count + group.jobs.length,
          0,
        ) ?? 0,
      voxelHistoryVoxels: this.oldBlocks.size,
      memoryPressure: this.memoryPressureMonitor.getStatus(),
      meshQueue: this.meshWorkerPool.queue.length,
      meshWorking: this.meshWorkerPool.workingCount,
      meshQueuedBytes: this.meshWorkerPool.queuedBytes,
      urgentMeshQueue: this.urgentMeshWorkerPool.queue.length,
      urgentMeshWorking: this.urgentMeshWorkerPool.workingCount,
      urgentMeshQueuedBytes: this.urgentMeshWorkerPool.queuedBytes,
      lightQueue: this.lightWorkerPool.queue.length,
      lightWorking: this.lightWorkerPool.workingCount,
      lightQueuedBytes: this.lightWorkerPool.queuedBytes,
      meshDirtyKeys: this.meshPipeline.dirtyCount,
      meshInFlightJobs: this.meshPipeline.inFlightJobCount(),
      loadedChunks: this.chunkPipeline.loadedCount,
      lightJobHighWaterChunks: this.lightJobHighWaterChunks,
      blockUpdatesApplied: this.blockUpdatesApplied,
      lightSeedsAnalyzed: this.lightSeedsAnalyzed,
      lightJobsScheduled: this.lightJobIdCounter,
    };
  }

  /**
   * Chunk rendering state (materials, uniforms).
   */
  public chunkRenderer: ChunkRenderer;

  /**
   * Whom rooted plants make way for ({@link setBlockSway}): the host writes
   * the feet near the camera here every frame, and the plants lean away from
   * them. Nobody until it does.
   */
  public parting: PlantParting;

  /**
   * The crowns somebody or a gust shakes ({@link setBlockSway}): the host
   * writes them here every frame, and the canopy of each leans as one while
   * its loose sprays tremble. None until it does.
   */
  public shaking: CrownShaking;

  /**
   * Running cost of applying mesh results on the main thread; see
   * {@link MeshApplyStats}.
   */
  public meshApplyStats: MeshApplyStats = {
    count: 0,
    totalMs: 0,
    maxMs: 0,
    bytes: 0,
  };

  /**
   * Region buffer arenas, one set per bucket in `ARENA_BUCKETS`, each a
   * `BatchedMesh` per region; a set exists once its first section lands,
   * and none do when {@link WorldClientOptions.regionArenas} disables
   * batching.
   */
  /** Every GPU bucket's cull, one dispatch a view (`GpuTerrainCulls`). */
  private readonly gpuTerrainCulls: GpuTerrainCulls;
  /** Set once the host compiles the torch-shadow programs (see
   *  `compileLocalShadowPrograms`). */
  private localShadowProgramRenderer: Renderer | null = null;
  /** Set by {@link prepareSharedGpuTerrain}: buckets made after it compile ahead. */
  private gpuTerrainRenderer: Renderer | null = null;
  /** The last draw owns the compact light textures, with or without GPU terrain. */
  private lightGridRenderer: Renderer | null = null;

  private readonly arenaSets: SectionArenas = new Map();
  /**
   * Compact terrain tracks the few buckets a section actually uses. A
   * material stays in arenaSets after leaving the view, so probing every
   * bucket on each edit, reveal and visibility change grows with travel.
   * A reload keeps its Chunk and its slots. Eviction clears both.
   */
  private readonly sectionArenas?: WeakMap<Chunk, SectionArenas[]>;

  /** Whether tufts draw at all ({@link setTuftsShown}). */
  private tuftsShown = true;

  /**
   * The region arenas' live regions, their pages (one draw each) and the
   * sections slotted into them, in all and per batched bucket.
   */
  get regionArenaStats(): RegionArenaStats {
    const stats: RegionArenaStats = {
      regions: 0,
      pages: 0,
      sections: 0,
      buckets: {},
    };
    for (const [bucket, arenas] of this.arenaSets) {
      const { regions, pages, sections } = arenas.stats;
      stats.regions += regions;
      stats.pages += pages;
      stats.sections += sections;
      stats.buckets[bucket] = { regions, pages, sections };
    }
    return stats;
  }

  /**
   * Triangles of terrain the GPU-driven buckets draw for `camera`, counted
   * on the CPU. The renderer's own tallies (`info.render.triangles`) miss
   * them: those draws are indirect, their counts made on the GPU. A stats
   * call: it tests every section's bounds, so keep it off the frame loop.
   */
  countGpuTerrainTriangles(camera: Camera): number {
    return this.gpuTerrainCulls.countDrawnTriangles(camera);
  }

  /**
   * Whether every chunk within `radius` chunks of (`cx`, `cz`) is loaded
   * and every one of its sections has had a mesh applied (an empty one
   * counts once its empty mesh landed). What a game waits on before it
   * shows the world, so the land around the camera does not build itself
   * in view: chunk data arrives well before the meshes made from it.
   */
  isAreaMeshed(cx: number, cz: number, radius: number): boolean {
    const { subChunks } = this.options;
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dz = -radius; dz <= radius; dz++) {
        const chunk = this.getChunkByCoords(cx + dx, cz + dz);
        if (!chunk?.isReady) return false;
        for (let level = 0; level < subChunks; level++) {
          const key = MeshPipeline.makeKey(cx + dx, cz + dz, level);
          if (!this.meshPipeline.hasDisplayed(key)) return false;
        }
      }
    }
    return true;
  }

  /** Whether compute passes pick the batched sections, not the CPU. */
  private get drawsGpuTerrain() {
    const { regionArenas } = this.options;
    return regionArenas !== null && regionArenas.culling !== "cpu";
  }

  /**
   * The materials drawn from plain pages (`BatchedMesh`): what a load
   * warmup compiles in that shape. Every arena bucket where the CPU picks
   * the sections; where the GPU does, only the opaque one, for the solid
   * blocks of a voxel box ({@link meshVoxelBox}). Its sections draw as
   * {@link prepareSharedGpuTerrain} compiles them.
   */
  get regionArenaMaterials(): ChunkMaterial[] {
    if (!this.options.regionArenas) return [];
    const materials: ChunkMaterial[] = [];
    for (const bucket of ARENA_BUCKETS) {
      const isPaged =
        !this.drawsGpuTerrain ||
        !GPU_TERRAIN_BUCKETS.has(bucket) ||
        bucket === SHARED_OPAQUE_MATERIAL_KEY;
      const material = this.chunkRenderer.materials.get(bucket);
      if (material && isPaged) materials.push(material);
    }
    return materials;
  }

  /**
   * The chunk materials that sections holding `blocks` (every registered
   * block by default) draw as meshes of their own: the faces with a texture
   * to themselves, the blocks that animate, and those no arena or GPU
   * bucket takes. The rest of the terrain never draws in that shape, so a
   * load warmup of a world without voxel boxes ({@link meshVoxelBox} makes
   * a mesh of any block) need not compile it.
   *
   * @example
   * const meshed = world.sectionMeshMaterials(new Set(idsOfThisMap));
   * const forks = world.adoptOrderIndependentMaterials(meshed);
   */
  sectionMeshMaterials(blocks?: ReadonlySet<number>): Set<ChunkMaterial> {
    const meshed = new Set<ChunkMaterial>();
    const isHeld = (id: number) => !blocks || blocks.has(id);
    for (const [key, material] of this.chunkRenderer.materials) {
      const face = /^(\d+)-/.exec(key);
      const isMeshed = face
        ? isHeld(Number(face[1]))
        : this.blocksInBucket(key).some(
            (block) => isHeld(block.id) && this.isBlockMeshed(block, key),
          );
      if (isMeshed) meshed.add(material);
    }
    return meshed;
  }

  /** Whether sections draw `block`'s faces in `bucket` as a mesh. */
  private isBlockMeshed(block: Block, bucket: string) {
    const isBatched =
      this.options.regionArenas !== null &&
      this.batchedArenaBuckets().includes(bucket);
    if (bucket === SHARED_TUFTS_MATERIAL_KEY) return !isBatched;
    // A material only a voxel box draws the block with.
    if (bucket !== makeChunkMaterialKey(this, block.id)) return false;
    if (block.isAnimated) return true;
    if (isBatched) return false;
    if (!this.drawsGpuTerrain || !this.isBlockGpuBucket(bucket, block.id)) {
      return true;
    }
    return block.isFluid && !this.options.gpuWindowedFluids;
  }

  /**
   * Completed regular mesh results waiting to apply under
   * {@link WorldClientOptions.meshApplyBudgetMs}. Urgent results and results
   * arriving before the first {@link update} tick bypass this queue.
   */
  private pendingMeshResults: PendingMeshResult[] = [];

  /**
   * The same, for sections with nothing on screen yet. They apply ahead of
   * rebuilds (`FRESH_APPLIES_PER_REBUILD`): one apply uploads a whole
   * section, a frame's budget fits one or two, and while a stream of
   * changes kept rebuilding the sections it touched (a forest burning),
   * ground the player had just come to waited its turn behind every one of
   * them: 21 s to draw what took under a second with nothing burning.
   */
  private pendingFreshMeshResults: PendingMeshResult[] = [];
  private freshAppliesInARow = 0;

  /** The render loop has driven at least one {@link update} tick. */
  private isTicking = false;

  /** The nearest dirty sections, picked for this dispatch window. */
  private meshCandidates: string[] = [];
  private meshCandidatesAt = -Infinity;

  /** When this dispatch window began and how many sections it started. */
  private meshDispatchWindowAt = -Infinity;
  private meshDispatchesInWindow = 0;

  /** How long the last frame took, from one {@link update} to the next. */
  private lastFrameMs = 0;

  /** How much of a long frame the streaming may take while terrain is missing (`stream-pacing.ts`). */
  private streamPacer = new StreamPacer();
  private readonly streamCorridor?: StreamCorridor;
  private readonly residentChunks?: ResidentChunks;
  /** Temporary dispatch origin only. The last draw still owns centerChunk. */
  private streamDestination?: Coords2;
  /** One extra worker pass for a footprint growing inside the current column. */
  private advancedFootprint = false;
  private edgeWaiting = false;

  /** Which way the camera faced at the last {@link update}: its sections mesh first. */
  private meshView: MeshView = { x: 0, z: 0 };

  /**
   * The voxel physics engine using `@voxelize/physics-engine`.
   */
  public physics: PhysicsEngine;

  /**
   * The sky that renders the sky and the sun.
   */
  public sky: Sky;

  /**
   * The clouds that renders the cubical clouds.
   */
  public clouds: Clouds;

  /**
   * The volumetric cloud deck, when the host asked for one
   * ({@link World.setVolumetricClouds}).
   */
  public volumetricClouds: VolumetricClouds | null = null;

  /** Whether the host wants the meshed deck drawn at all. */
  private isClassicCloudsEnabled = true;

  /**
   * Coarse terrain past the loaded chunks, drawn from server-sampled tiles
   * when the world serves them (`farTerrain` in the INIT options) and
   * `farTerrainDistance` is above 0. See {@link FarTerrain}.
   */
  public farTerrain: FarTerrain;

  /** Bumped when a chunk's meshes land or leave, for the far layer's mask. */
  private meshGeneration = 0;
  private syncLandings = false;

  /**
   * The camera-driven underwater optics state, updated via
   * {@link World.updateWaterOptics}.
   */
  public waterOptics = new WaterOptics();

  /**
   * Which fluid blocks count as water for the camera's underwater optics.
   * `null` (the default) treats every fluid as water. A game with other
   * fluids (lava) returns false for them, so a camera inside one does not
   * get water fog, sky fade and the backside water surface.
   */
  public waterOpticsFluidFilter: ((block: Block) => boolean) | null = null;

  /** See {@link World.getChunkByCoords}. */
  private loadedChunkMemo: {
    cx: number;
    cz: number;
    generation: number;
    chunk: Chunk | undefined;
  } = { cx: NaN, cz: NaN, generation: -1, chunk: undefined };
  private fluidMaterialsRenderBackSide = false;
  /** The fluid materials' sides as last set: 0 front, 1 back, 2 both (split view). */
  private fluidMaterialSidesKey = 0;

  /**
   * The last open surface found over a roofed camera column (see
   * {@link World.measureCameraWaterColumn}), kept while the camera stays
   * in that column and for a second at most, so an edit to the water is
   * picked up without walking it every frame.
   */
  private waterBodySurfaceMemo = {
    vx: NaN,
    vy: NaN,
    vz: NaN,
    atMs: -Infinity,
    surfaceY: 0,
  };

  /**
   * Whether the cloud layer is hidden because the camera is under water:
   * the sky dome then shows the sky refracted into the Snell window, where
   * unrefracted clouds would hang at the wrong place.
   */
  private cloudsHiddenUnderwater = false;

  /**
   * Shared dynamic spot-cone lighting (flashlights, vehicle headlights).
   * The game rebuilds the cone list every frame; chunk materials bind these
   * uniforms at creation.
   */
  public lightCones = new LightCones();

  // One immutable choice for both halves, even across world reloads.
  private readonly hardSeam: boolean;
  private shadingInputsCache: ChunkShadingInputs | null = null;
  private static nextShadingId = 1;

  /**
   * What every chunk material of this world reads alike: its uniforms, the
   * sun's cascades, the cones, the clustered lights and the sway table, as
   * TSL nodes. Made once, after the renderers they come from.
   */
  get shadingInputs(): ChunkShadingInputs {
    this.shadingInputsCache ??= {
      id: World.nextShadingId++,
      hardSeam: this.hardSeam,
      chunk: this.chunkRenderer.uniforms,
      lighting: this.chunkRenderer.shaderLightingUniforms,
      cones: this.lightCones.uniforms,
      local: this.localLights.shadingInputs,
      swayTable: this.swayProfileTable,
      blended: this.orderIndependent
        ? {
            phase: this.orderIndependent.uniforms.phase,
            separatorDepth: this.orderIndependent.uniforms.separatorDepth,
            separatorBias: this.orderIndependent.uniforms.separatorBias,
          }
        : null,
      singlePassSeeThrough: this.options.singlePassSeeThrough,
    };
    return this.shadingInputsCache;
  }

  /**
   * Every drawn mesh in the world whose material neither takes the light
   * cones nor is exempt from them: what a flashlight would leave dark.
   * Empty when every lighting path is covered; the in-world gate for it.
   */
  auditLightCones = () => auditLightCones(this);

  /**
   * Local light emitters: block-anchored sources scanned out of chunks plus
   * game-registered dynamic sources, clustered into the chunk shaders. The
   * game declares semantic block profiles and dynamic lights; the engine
   * owns scanning, selection, culling, and GPU representation.
   */
  public localLights: LocalLights;

  /**
   * Blocks whose boxes reach further from their voxel than a body's sweep
   * looks, kept solid for the bodies this client simulates.
   */
  private wideBlocks: WideBlocks;

  private voxelScanIndex?: VoxelScanIndex;
  private indexesBlockScans = false;

  /** @internal A read-only snapshot for the network's decode workers. */
  getVoxelScanIndex(): VoxelScanIndex | undefined {
    if (!this.isInitialized) return;
    const blocks = !!this.options.indexedBlockScans;
    const display = this.options.indexedDisplayScans
      ? this.displayBlocks
      : null;
    if (!blocks && !display) return;
    const { chunkSize, maxHeight } = this.options;
    const volume = chunkSize * chunkSize * maxHeight;
    if (
      this.voxelScanIndex?.volume !== volume ||
      this.indexesBlockScans !== blocks ||
      !!this.voxelScanIndex.displayIds !== !!display
    ) {
      const ids: number[] = [];
      if (blocks) {
        for (const [id, block] of this.registry.blocksById) {
          if (
            id > 0 &&
            id <= 0xffff &&
            (block.isLight || isWideBlock(block) || this.displayBlocks?.ids[id])
          ) {
            ids.push(id);
          }
        }
      }
      this.indexesBlockScans = blocks;
      this.voxelScanIndex = {
        ids: new Uint16Array(ids),
        displayIds: display
          ? Uint16Array.from(display.serverBlocks.keys())
          : undefined,
        revision: nextScanRevision++,
        volume,
      };
    }
    return this.voxelScanIndex;
  }

  /**
   * How animated blocks (`Block.isAnimated`: doors, and whatever else moves
   * between its states) swing from one state's geometry into the next. The
   * game registers a {@link BlockAnimation} per block name; the engine
   * tracks each such voxel's mesh across remeshes and drives the motion.
   */
  public blockAnimations: BlockAnimations;

  /**
   * The CSM (Cascaded Shadow Map) renderer for shader-based lighting.
   */
  public csmRenderer: CSMRenderer | null = null;

  private aabbOverrides = new Map<string, AABB[]>();
  /**
   * For override cells that belong to a bigger block (a wall panel's upper
   * row), the voxel of the block that owns them. The raycast keeps hitting
   * the cell; interaction targets resolve to the owner.
   */
  private aabbOverrideOwners = new Map<string, Coords3>();
  private readonly refractionCaptures = new PerTarget<RefractionCapture>(
    ({ texture }) => {
      const { sceneColor } = this.chunkRenderer.uniforms;
      if (sceneColor.value === texture) {
        sceneColor.value = slotStandIn(sceneColor);
      }
      texture.dispose();
    },
  );
  private waterDepth!: WaterDepthPass;
  private sceneDepthCopy!: SceneDepthCopy;

  /**
   * The blended layers' accumulation, when
   * {@link WorldClientOptions.orderIndependentTransparency} is set; `null`
   * draws the sorted pipeline.
   */
  public orderIndependent: OrderIndependentTransparency | null = null;
  private seeThroughTexels: SeeThroughTexelSplit | null = null;
  /** Every see-through mesh split by its texels, re-planned on repaint. */
  private readonly seeThroughMeshes = new Set<Mesh>();
  /** The material each of those meshes was built with. */
  private readonly seeThroughBases = new WeakMap<Mesh, Material>();
  private seeThroughPlanGeneration = -1;
  private readonly bucketTexelClasses = new Map<
    string,
    { generation: number; classes: TexelClasses }
  >();
  /** The blocks drawn by each chunk material bucket; rebuilt on demand. */
  private bucketBlocks: Map<string, Block[]> | null = null;
  /** Blocks declared glass, by name or id (`setBlockGlass`). */
  private readonly glassDeclarations = new Map<string | number, GlassOptics>();

  /**
   * This world's changes to the server's blocks ({@link setBlockOverrides}):
   * declared by a host that preloads the registry, or taken from the INIT.
   */
  private blockOverrides: BlockOverride[] = [];
  /** `options.waterPlaces`, ready for the vertices. */
  private turnedWater: TurnedWater[] = [];

  /** The overrides the loaded registry carries, by content; null before load. */
  private appliedBlockOverridesKey: string | null = null;

  /**
   * Changes the client draws over the server's blocks, applied after the
   * world's own ({@link setDisplayBlockOverrides}).
   */
  private displayBlockOverrides: BlockOverride[] = [];
  /** What the loaded registry's display overrides changed; null with none. */
  private displayBlocks: DisplayBlocks | null = null;
  /** By chunk name: the voxels holding a block a display override changed. */
  private readonly displayVoxelsByChunk = new Map<string, Coords3[]>();
  // Glass receivers share the same cascades as opaque geometry.
  private translucentShadowWeight = 1;

  /** The optional effects on now (`setRenderEffects`). */
  private renderEffectsState: WorldRenderEffects = {
    ...DEFAULT_WORLD_RENDER_EFFECTS,
  };
  /** The water surface at the camera last measured (`cameraWaterSurface`). */
  private cameraWaterSurfaceY: number | null = null;

  /** The camera's frame for the waterline's lens, reused every frame. */
  private readonly waterlineLensAxes = {
    forward: new Vector3(0, 0, -1),
    up: new Vector3(0, 1, 0),
    right: new Vector3(1, 0, 0),
    tanHalfFovY: 1,
    aspect: 1,
  };
  /** The interactive ripples' ring buffer, writing the chunk uniforms' nodes. */
  private waterRipplesState: WaterRipples | null = null;
  private get waterRipples(): WaterRipples {
    const u = this.chunkRenderer.uniforms;
    this.waterRipplesState ??= new WaterRipples(16, {
      sourcesNode: u.waterRippleSources,
      countNode: u.waterRippleCount,
    });
    return this.waterRipplesState;
  }
  /**
   * Water 2.0's settings in force (`setWater`): the default render effects'
   * water (the classic water, `low`: a world at its defaults turns nothing
   * new on) until the host picks a quality or tunes a section.
   */
  private waterSettingsState: WaterSettings = resolveWaterSettings(
    DEFAULT_WATER_SETTINGS,
    DEFAULT_WORLD_RENDER_EFFECTS.water ?? null,
  );
  /** Each see-through material's translucent-caster fork, made on first cast. */
  private readonly transmittanceForks = new WeakMap<Material, Material>();
  /** Each see-through material's lattice caster (`latticeForkOf`). */
  private readonly latticeForks = new WeakMap<Material, Material>();
  /** Each glass material's fork for the camera's glass layer. */
  private readonly glassLayerForks = new WeakMap<Material, Material>();
  /** Each volume glass material's thickness fork (`volumeThicknessOf`). */
  private readonly glassVolumeThicknessForks = new WeakMap<
    Material,
    Material
  >();
  /**
   * See-through blocks declared glass that dim the light through them
   * (`lightAttenuation` above 0, not standalone): they keep their own
   * material (`hasCustomBlockMaterial`), not the shared cutouts, so their
   * glass draws.
   */
  private readonly glassOwnMaterialIds = new Set<number>();
  private readonly translucentCasters: TranslucentCasterSource = {
    // The face casters draw every texel of a face (`castsMean`,
    // `castsLattice`), so a see-through split's translucent child, which
    // draws the same faces from the same buffers, would cast them twice.
    // The blended group has no single transmission. When shadows turn
    // on, its occupied sections switch to per-block casters as they land.
    materialFor: (object, material) =>
      object.userData?.isSeeThroughLayer ||
      object.userData?.materialBucket === SHARED_BLENDED_MATERIAL_KEY
        ? null
        : this.transmittanceForkOf(material),
    latticeMaterialFor: (object, material) =>
      object.userData?.isSeeThroughLayer ||
      object.userData?.materialBucket === SHARED_BLENDED_MATERIAL_KEY
        ? null
        : this.latticeForkOf(material),
    beginLattice: (frame) => {
      const lighting = this.chunkRenderer.shaderLightingUniforms;
      lighting.translucentLatticeOrigin.value.copy(frame.origin);
      lighting.translucentLatticeSunward0.value.copy(frame.sunward[0]);
      lighting.translucentLatticeAxisU0.value.copy(frame.axisU[0]);
      lighting.translucentLatticeAxisV0.value.copy(frame.axisV[0]);
      if (frame.sunward.length > 1) {
        lighting.translucentLatticeSunward1.value.copy(frame.sunward[1]);
        lighting.translucentLatticeAxisU1.value.copy(frame.axisU[1]);
        lighting.translucentLatticeAxisV1.value.copy(frame.axisV[1]);
      }
    },
  };
  private orderIndependentSort: {
    camera: Camera;
    sort: ReturnType<typeof TRANSPARENT_SORT>;
  } | null = null;
  private animatedAtlasTextures = new Set<AtlasTexture>();

  setAABBOverride = (voxel: Coords3, aabbs: AABB[], owner?: Coords3) => {
    const key = ChunkUtils.getVoxelName(voxel);
    this.aabbOverrides.set(key, aabbs);
    if (owner) {
      this.aabbOverrideOwners.set(key, [owner[0], owner[1], owner[2]]);
    } else {
      this.aabbOverrideOwners.delete(key);
    }
  };

  removeAABBOverride = (voxel: Coords3) => {
    const key = ChunkUtils.getVoxelName(voxel);
    this.aabbOverrides.delete(key);
    this.aabbOverrideOwners.delete(key);
  };

  getAABBOverride = (voxel: Coords3): AABB[] | undefined => {
    return this.aabbOverrides.get(ChunkUtils.getVoxelName(voxel));
  };

  /** The block voxel an override cell answers for, when it has one. */
  getAABBOverrideOwner = (voxel: Coords3): Coords3 | undefined => {
    return this.aabbOverrideOwners.get(ChunkUtils.getVoxelName(voxel));
  };

  /**
   * The frame's depth for the water's depth haze and the tank windows
   * (`SceneDepthCopy`). Call with the scene's target bound, before the water
   * draws.
   */
  /**
   * The copy of the scene's depth made as the blended layers opened, for
   * the cloud deck's march: the same depth it would copy again for itself.
   */
  private lendSceneDepthToClouds(renderer: Renderer) {
    const { sceneDepth, sceneDepthReady } = this.chunkRenderer.uniforms;
    if (sceneDepthReady.value < 0.5) return;
    this.volumetricClouds?.borrowDepth(renderer, sceneDepth.value);
  }

  private captureSceneDepth(renderer: Renderer, target: RenderTarget | null) {
    this.sceneDepthCopy.capture(renderer, target);
  }

  /**
   * The frame drawn so far, for the water to refract (and, from below, its
   * Snell window): copied mid-pass the first time a fluid draws in a frame.
   * Skipped with refraction off, and past the pixel budget, where the
   * mid-pass copy's store and reload alone break the frame.
   */
  private captureWaterRefraction(renderer: Renderer) {
    const target = renderer.getRenderTarget();
    this.captureSceneDepth(renderer, target);
    const {
      sceneColor,
      sceneTextureSize,
      waterRefractionReady,
      waterRefractionStrength,
    } = this.chunkRenderer.uniforms;

    // Zero strength is a real kill switch: mark the capture stale so the
    // shader's refraction branch turns off, and skip the copy entirely.
    if (waterRefractionStrength.value <= 0) {
      waterRefractionReady.value = 0;
      return;
    }
    const size = target
      ? scratchSize.set(target.width, target.height)
      : renderer.getDrawingBufferSize(scratchSize);
    const width = Math.max(1, Math.floor(size.x));
    const height = Math.max(1, Math.floor(size.y));
    sceneTextureSize.value.set(width, height);

    if (width * height > WATER_OPTICS.refractionMaxDrawingBufferPixels) {
      waterRefractionReady.value = 0;
      return;
    }

    // three fixes a framebuffer texture's format when it first creates it:
    // from the bound target on a copy, from the canvas on a draw that
    // samples it. A capture bound before its first copy (a compile right
    // after a resize) took the canvas format, and every copy from an sRGB
    // scene target then failed ("formats do not match"). So the water binds
    // a capture only once a copy has made it, and a new source format makes
    // a new capture.
    const source = target?.texture;
    const sourceKey = source
      ? `${source.format}|${source.type}|${source.colorSpace}`
      : "frame";
    let capture = this.refractionCaptures.get(target);
    if (
      capture?.texture.image.width !== width ||
      capture.texture.image.height !== height ||
      capture.sourceKey !== sourceKey
    ) {
      const texture = makeSceneColorTexture(width, height);
      capture = this.refractionCaptures.set(target, {
        texture,
        sourceKey,
        frame: -1,
      });
    }

    const frame = renderer.info.frame;
    if (capture.frame !== frame) {
      renderer.copyFramebufferToTexture(capture.texture);
      capture.frame = frame;
    }
    sceneColor.value = capture.texture;
    waterRefractionReady.value = 1;
  }

  private configureTransparentChunkMesh(
    mesh: Mesh,
    voxel: number,
    material: ChunkMaterial,
  ) {
    const block = this.getBlockByIdSafe(voxel);
    const isFluid = block?.isFluid ?? false;
    if (this.orderIndependent) {
      this.configureOrderIndependentMesh(mesh, material, isFluid);
      return;
    }
    const sortData = !material.depthWrite ? prepareTransparentMesh(mesh) : null;
    // Coplanar sections (flat water surfaces, single glass walls) can never
    // self-overlap, so they skip the sort.
    const sortableData =
      sortData && sortData.classification !== "single-plane" ? sortData : null;

    mesh.renderOrder = transparentChunkRenderOrder(
      isFluid,
      material.depthWrite,
    );

    if (sortableData) {
      mesh.userData.transparentSortData = sortableData;
    }

    // A voxel box (a felled tree) is drawn away from the chunks it was cut
    // from, so it neither takes the water's depth nor adds to it.
    const isChunkMesh = !mesh.userData.isVoxelBox;
    const lifted =
      isChunkMesh && !isFluid && !material.depthWrite
        ? this.waterDepth.addPane(mesh)
        : null;
    if (isChunkMesh && isFluid) {
      this.waterDepth.addWater(mesh);
    }

    if (sortableData || isFluid || lifted) {
      mesh.onBeforeRender = (renderer, _scene, camera) => {
        if (sortableData) {
          sortTransparentMesh(mesh, sortableData, camera);
        }

        if (lifted) {
          this.waterDepth.prepareDraw(
            callbackRenderer(renderer),
            camera,
            mesh,
            lifted,
          );
        }

        if (isFluid) {
          this.captureWaterRefraction(callbackRenderer(renderer));
        }
      };
    }

    this.csmRenderer?.addSkipShadowObject(mesh);
  }

  /**
   * A see-through chunk mesh when blended layers accumulate: no sort and no
   * water side. A fluid refracts the scene target itself (the accumulation
   * hands it over as it opens), copying the frame only on a render that
   * could not accumulate; anything else draws its solid texels with depth
   * and its translucent ones blended, by what its textures hold.
   */
  private configureOrderIndependentMesh(
    mesh: Mesh,
    material: ChunkMaterial,
    isFluid: boolean,
  ) {
    mesh.renderOrder = transparentChunkRenderOrder(
      isFluid,
      material.depthWrite,
    );
    if (isFluid) {
      if (!mesh.userData.isVoxelBox) this.waterDepth.addWater(mesh);
      mesh.onBeforeRender = (renderer) => {
        if (!this.orderIndependent?.isOpen) {
          this.captureWaterRefraction(callbackRenderer(renderer));
        }
      };
    } else {
      this.seeThroughBases.set(mesh, material);
      this.seeThroughMeshes.add(mesh);
      // A region arena swaps (and disposes) its geometry as it grows, so
      // it leaves the set when the arena drops it instead.
      if (!mesh.userData.isChunkRegionArena) {
        mesh.geometry.addEventListener("dispose", () => {
          this.seeThroughMeshes.delete(mesh);
        });
      }
      this.planSeeThroughTexels(mesh);
    }
    this.csmRenderer?.addSkipShadowObject(mesh);
  }

  /** Points a see-through mesh at the draws its textures call for. */
  private planSeeThroughTexels(mesh: Mesh) {
    const split = this.seeThroughTexels;
    const base = this.seeThroughBases.get(mesh);
    if (!split || !base) return;
    const classes = this.seeThroughTexelClassesOf(
      mesh.userData.materialBucket as string | undefined,
      base,
    );
    let plan = texelPlanOf(base, classes, canCutSolidTexels(base));
    // A region arena cannot give the second draw a split needs (its
    // sections stop joining it, see batchedArenaBuckets); those already in
    // it draw every texel with their material until they remesh. A GPU
    // bucket can: its layer draws the bucket's own packed list.
    if (plan === "split" && (mesh as BatchedMesh).isBatchedMesh) {
      plan = "as-is";
    }
    if (plan === mesh.userData.texelPlan) return;
    const layer = split.apply(mesh, base, plan);
    const reveal = (mesh.userData.chunkReveal as { reveal: number } | undefined)
      ?.reveal;
    if (layer && reveal !== undefined) applyMeshReveal(layer, reveal);
  }

  /**
   * What the textures a see-through material draws hold: an atlas bucket's
   * slots for every block in it (shared buckets hold many), or a face's or
   * voxel's own texture. Cached per bucket until a texture is written.
   */
  private seeThroughTexelClassesOf(
    bucket: string | undefined,
    material: Material,
  ): TexelClasses {
    const cuts = {
      hole: Math.max(material.alphaTest, 1 / 255),
      solid: this.seeThroughTexels?.cuts.solid ?? 1,
    };
    const map = (material as ChunkMaterial).map ?? null;
    const atlas = this.chunkRenderer.materials.get(SHARED_OPAQUE_MATERIAL_KEY)
      ?.map as AtlasTexture | undefined;
    if (!bucket || !atlas || map !== atlas) {
      return textureTexelClasses(map, cuts);
    }
    const cached = this.bucketTexelClasses.get(bucket);
    if (cached?.generation === this.blockTextureGeneration) {
      return cached.classes;
    }
    const classes: TexelClasses = { solid: false, translucent: false };
    // A live material override can leave old faces in the blended draw
    // until their replacement arrives. Keep the original atlas coverage
    // so a newly all-solid group cannot depth-write those blended faces.
    const sharedBlend = bucket === SHARED_BLENDED_MATERIAL_KEY;
    const members = sharedBlend
      ? this.blendedAtlasBlocks
      : this.blocksInBucket(bucket);
    for (const block of members) {
      // A glass block's clear texels draw as panes in the blended layer,
      // while the effect is on (off, the block draws as it always did).
      if (
        !sharedBlend &&
        this.orderIndependent &&
        this.renderEffectsState.glass &&
        this.glassOpticsOf(block)
      ) {
        classes.translucent = true;
        // A glass bucket always splits (solid texels with the depth
        // writers, translucent ones blended), whatever its texture holds:
        // drawn as-is (one blended draw), in play its panes went missing
        // from the sun's translucent layer, so smooth stained glass threw
        // no coloured light; the split's translucent half casts. The solid
        // half of a smooth pane draws nothing (its mean texel never
        // reaches the solid cut), nor does that of a texture with no
        // solid texel.
        classes.solid = true;
      }
      for (const face of everyFaceOf(block)) {
        if (isOwnTextureFace(face)) continue;
        mergeTexelClasses(classes, atlas.rangeTexelClasses(face.range, cuts));
      }
    }
    this.bucketTexelClasses.set(bucket, {
      generation: this.blockTextureGeneration,
      classes,
    });
    return classes;
  }

  private blocksInBucket(bucket: string): Block[] {
    if (!this.bucketBlocks) {
      const buckets = new Map<string, Block[]>();
      for (const block of this.registry.blocksById.values()) {
        // A tufted block also draws in the tufts' bucket.
        const keys = [makeChunkMaterialKey(this, block.id)];
        if (block.tufts) keys.push(SHARED_TUFTS_MATERIAL_KEY);
        // Movable voxel boxes keep each blended material of their own.
        if (keys[0] === SHARED_BLENDED_MATERIAL_KEY)
          keys.push(String(block.id));
        for (const key of keys) {
          const blocks = buckets.get(key);
          if (blocks) blocks.push(block);
          else buckets.set(key, [block]);
        }
      }
      this.bucketBlocks = buckets;
    }
    return this.bucketBlocks.get(bucket) ?? [];
  }

  /**
   * Builds the local-light shadow frame's pipelines during a load warmup:
   * the atlas cell clear, and the depth draws of the world's static casters
   * around `casters.around` and of `casters.entities`, so the first torch to
   * cast a shadow builds nothing in its frame. Once asked, the world also
   * compiles the torch draw of each GPU terrain bucket made afterwards (a
   * rare block's, met later) before that bucket shows.
   */
  compileLocalShadowPrograms(
    renderer: Renderer,
    casters: Parameters<LocalLights["compileShadowPrograms"]>[1] = {},
  ) {
    this.localShadowProgramRenderer = renderer;
    // Every shared GPU terrain bucket draws in a torch's cells wherever the
    // torch is, whether or not its sections near the player have landed.
    const always = [...this.gpuTerrainCulls.members].map((b) => b.mesh);
    return this.localLights.compileShadowPrograms(renderer, {
      ...casters,
      always: [...(casters?.always ?? []), ...always],
    });
  }

  /**
   * Makes the shared GPU terrain buckets (the opaque blocks, the cutouts,
   * the plants and the tufts) and compiles their cull kernels, for a load
   * warmup that then compiles their draws with the scene. Each is sized for
   * a whole world's sections; made when its first section lands, the
   * buffers were allocated and uploaded in one frame, often after the
   * world showed (a world whose first window holds no leaves).
   *
   * @param blocks Registered names of individual GPU draws to include
   * before the scene compile. The default warms one example per state.
   * A named bucket brings its own section bindings even when another
   * block has the same base program. Prefer a short list of measured
   * first-use stalls. Unknown and unbatched blocks are ignored.
   */
  prepareSharedGpuTerrain(
    renderer: Renderer,
    blocks: readonly string[] = [],
  ): Promise<unknown> {
    if (!this.drawsGpuTerrain) return Promise.resolve();
    const compiles: Promise<void>[] = [];
    for (const bucket of this.batchedArenaBuckets()) {
      if (!GPU_TERRAIN_BUCKETS.has(bucket)) continue;
      if (!this.chunkRenderer.materials.has(bucket)) continue;
      const arenas = this.ensureRegionArenas(bucket);
      if (arenas instanceof GpuTerrainArenas) {
        compiles.push(arenas.bucket.compileCulls(renderer));
      }
    }
    // Named groups use the same texel split as a single block. Warm
    // their real draws before any of the sparse sections arrive.
    for (const bucket of [
      SHARED_STANDALONE_MATERIAL_KEY,
      SHARED_BLENDED_MATERIAL_KEY,
    ]) {
      if (!this.chunkRenderer.materials.has(bucket)) continue;
      if (bucket === SHARED_BLENDED_MATERIAL_KEY && !this.hasBlendedBlocks)
        continue;
      const arenas = this.ensureRegionArenas(bucket);
      if (arenas instanceof GpuTerrainArenas) {
        compiles.push(arenas.bucket.compileCulls(renderer));
      }
    }
    compiles.push(...this.prepareGpuTerrainStates(renderer, blocks));
    // Every bucket made from here on (a block's own, at its first section)
    // compiles its kernels before it draws.
    this.gpuTerrainRenderer = renderer;
    return Promise.all(compiles);
  }

  /**
   * Makes, for the load warmup to compile with the scene, one block bucket
   * of every draw state no bucket draws yet. A see-through block's own
   * bucket draws a fork of its material, and the first bucket of a state
   * (its program and render state) built that state's pipelines in the
   * frame it first drew: a first stained glass or a first glowing plant
   * met in play. Later buckets of the state can still need their own
   * node graph to address their section records. There are a few
   * such states among a world's hundreds of blocks; each stand-in is the
   * real bucket of its block, made small, laid out as its sections will
   * be: quantized like the shared opaque bucket's, or with the float
   * positions of the blocks the sorter rewrites (fluids, glass that writes
   * no depth), as the material says (`userData.isQuantized`).
   */
  private prepareGpuTerrainStates(
    renderer: Renderer,
    blocks: readonly string[],
  ): Promise<void>[] {
    // Quantized: the shared opaque bucket's own layout once its land has
    // meshed, else the chunk stand-in's (with the climate tint), which a
    // load that reaches here before any land meshed still has. Float: the
    // stand-in's.
    const shared = this.arenaSets.get(SHARED_OPAQUE_MATERIAL_KEY);
    const isSharedLaidOut =
      shared instanceof GpuTerrainArenas && shared.bucket.hasLayout;
    const quantized = isSharedLaidOut
      ? shared.bucket.mesh.geometry
      : makeChunkStandInGeometry({ isQuantized: true });
    const float = makeChunkStandInGeometry({ isQuantized: false });
    const stateOf = (material: ChunkMaterial, block: Block) =>
      [
        material.customProgramCacheKey(),
        material.transparent,
        material.side,
        material.blending,
        material.depthWrite,
        material.depthTest,
        material.alphaTest > 0,
        block.isPlant,
        block.isFluid,
      ].join("/");
    // A section can arrive before warmup creates its stand-in. Include
    // those real bindings too, once per requested block even for aliases.
    const namedBuckets = new Set<string>();
    for (const name of blocks) {
      const id = this.registry.nameMap.get(name.toLowerCase());
      if (id !== undefined) namedBuckets.add(String(id));
    }
    const drawn = new Set<string>();
    const compiles: Promise<void>[] = [];
    for (const [bucket, arenas] of this.arenaSets) {
      const source = this.windowedFluidBuckets.get(bucket) ?? bucket;
      const material = this.chunkRenderer.materials.get(source);
      const block = this.getBlockByIdSafe(Number(source));
      if (arenas instanceof GpuTerrainArenas && material && block) {
        drawn.add(stateOf(material, block));
        if (source !== bucket || namedBuckets.has(bucket))
          compiles.push(arenas.bucket.compileCulls(renderer));
      }
    }
    const prepare = (
      bucket: string,
      material: ChunkMaterial,
      named: boolean,
    ) => {
      if (this.arenaSets.has(bucket)) return;
      const voxel = Number(bucket);
      const block = Number.isInteger(voxel)
        ? this.getBlockByIdSafe(voxel)
        : null;
      if (!block || !this.isBlockGpuBucket(bucket, voxel)) return;
      const state = stateOf(material, block);
      if (!named && drawn.has(state)) return;
      drawn.add(state);
      // Small, unless it is a fluid's: water spans oceans.
      const arenas = this.makeGpuTerrain(
        bucket,
        block.isFluid ? undefined : GPU_TERRAIN_STAND_IN_CAPACITY,
        false,
      );
      arenas.bucket.adoptLayout(
        material.userData.isQuantized === true ? quantized : float,
      );
      this.arenaSets.set(bucket, arenas);
      compiles.push(arenas.bucket.compileCulls(renderer));
    };
    // Named draws also serve as the representatives for their state.
    // Never allocate an extra example just because it registered first.
    const materials = this.chunkRenderer.materials;
    for (const bucket of namedBuckets) {
      const material = materials.get(bucket);
      if (material) prepare(bucket, material, true);
    }
    for (const [bucket, material] of materials) {
      prepare(bucket, material, false);
    }
    if (!isSharedLaidOut) quantized.dispose();
    float.dispose();
    return compiles;
  }

  /**
   * Links the water depth pass's programs for every fluid chunk material,
   * so a fluid whose water first loads in play does not link them in a
   * frame (see `WaterDepthPass.compileFor`). Call it in the load, once the
   * chunk materials are made.
   */
  compileWaterDepthPrograms(renderer: Renderer, camera: Camera) {
    const fluids: ChunkMaterial[] = [];
    for (const material of this.chunkRenderer.materials.values()) {
      if (material.userData.isFluid === true) fluids.push(material);
    }
    return this.waterDepth.compileFor(
      renderer,
      camera,
      fluids,
      this.options.gpuWindowedFluids === true,
    );
  }

  /**
   * Draws this world from `camera` into `target` (null: the canvas), once a
   * frame, and once more for each further view of it (a mirror, a screen)
   * before the main one: every target keeps layers of its own. Drawing
   * order-independently, it first draws the depth of the
   * water in view (the surface the blended layers are split at, see
   * `OrderIndependentSeparator`), re-plans the see-through meshes when a
   * block texture was written since (a texture can gain or lose its
   * translucent texels), then draws the scene in the accumulation's passes
   * (`OrderIndependentTransparency.render`); `target` must then hold a
   * float depth texture. Sorted, it draws the depth of the water near the
   * panes in view (`WaterDepthPass`) and then the scene.
   */
  renderFrame(renderer: Renderer, camera: Camera, target: RenderTarget | null) {
    // The mean texels smooth surfaces draw, once per texture write.
    if (this.areMeanTexelsStale()) this.refreshMeanTexels();
    // The GPU terrain's culls for this view, before any pass opens. A cull
    // asked for by the first bucket to draw runs in the middle of that
    // pass: the renderer ends it, computes, and opens it again, and a pass
    // the size of the frame was stored and loaded back for nothing.
    this.gpuTerrainCulls.cullFor(
      renderer,
      camera,
      undefined,
      this.orderIndependent?.terrainCullLimit(renderer, camera, target),
      this.orderIndependent?.cullOpaqueGpuTerrain,
    );
    if (!this.orderIndependent) {
      this.waterDepth.render(renderer, camera);
      renderer.setRenderTarget(target);
      renderer.render(this, camera);
      return;
    }
    if (this.seeThroughPlanGeneration !== this.blockTextureGeneration) {
      this.seeThroughPlanGeneration = this.blockTextureGeneration;
      for (const mesh of this.seeThroughMeshes) this.planSeeThroughTexels(mesh);
    }
    // The bands only exist in a sort that asks this world for them; a host
    // sort without it would leave the cutouts among the blended layers.
    if (this.orderIndependentSort?.camera !== camera) {
      this.orderIndependentSort = {
        camera,
        sort: TRANSPARENT_SORT(camera, this),
      };
    }
    renderer.setTransparentSort(this.orderIndependentSort.sort);
    this.waterDepth.render(renderer, camera, "all");
    if (!target) {
      renderer.setRenderTarget(null);
      renderer.render(this, camera);
      return;
    }
    this.orderIndependent.render(renderer, this, camera, target);
  }

  /**
   * The passes this world's frame draws in for a scene drawn into `target`
   * (`renderFrame`): the scene pass, the blended accumulation (null when
   * the world draws its layers sorted) and a shadow cascade, each as the
   * target bound and the outputs laid over it (a cascade also with the
   * camera and scenes it draws in). A pipeline is built for the pass it
   * draws in. Pass the renderer and camera to let a warmup identify
   * blended chunk meshes that need only the accumulation's color pipeline.
   * Without a known view, warm both color passes.
   *
   * @example
   * const passes = world.compilePasses(target, renderer, camera);
   * const warmMain = !passes.blended?.coversBlendedChunks || !passes.isBlended(chunkMaterial);
   */
  compilePasses(
    target: RenderTarget | null,
    renderer?: Renderer,
    camera?: Camera,
  ) {
    const oit = this.orderIndependent;
    return {
      main: { target, mrt: null },
      blended:
        oit && target ? oit.accumulationPass(target, renderer, camera) : null,
      shadow: {
        target: this.csmRenderer?.casterTarget ?? null,
        mrt: null,
        view: this.csmRenderer?.casterView ?? null,
      },
      isBlended: (material: Material) =>
        !!oit &&
        material.transparent &&
        !material.depthWrite &&
        oit.adopt(material),
    };
  }

  /**
   * Adopts every material in `materials` that can accumulate, and makes the
   * texel forks of the see-through chunk materials among them, so a warmup
   * compiles the programs play draws with (a material adopted after it
   * compiled compiles again). Returns the forks: no scene holds them until
   * a mesh's textures call for one, so a warmup has to draw them itself.
   */
  adoptOrderIndependentMaterials(materials: Iterable<Material>): Material[] {
    const oit = this.orderIndependent;
    const split = this.seeThroughTexels;
    if (!oit || !split) return [];
    const chunkMaterials = new Set<Material>(
      this.chunkRenderer.materials.values(),
    );
    const forks: Material[] = [];
    for (const material of materials) {
      oit.adoptBeforeCompile(material);
      const isSeeThroughChunk =
        chunkMaterials.has(material) &&
        material.transparent &&
        material.userData.isFluid !== true;
      if (!isSeeThroughChunk) continue;
      const { solid, translucent } = split.forksOf(material);
      oit.adoptBeforeCompile(translucent);
      forks.push(solid, translucent);
    }
    return forks;
  }

  /** See {@link TransparentMediumSource.orderIndependentBandOf}. */
  orderIndependentBandOf(object: Object3D, material: Material | undefined) {
    return this.orderIndependent?.bandOf(object, material);
  }

  /**
   * Declares this world's block overrides ({@link BlockOverride}) before the
   * registry loads. The server sends a world's overrides in its INIT and a
   * world that loads its registry from the INIT takes them from there, so
   * only a host that preloads the registry ({@link preloadRegistry}) for a
   * world with overrides declares them, the same list the server's world
   * declares: a preloaded registry whose overrides differ from the INIT's
   * cannot be used (the world emits `world-definition-changed` and throws,
   * as for another registry).
   *
   * @example
   * ```ts
   * world.setBlockOverrides([
   *   { name: "Ice", isSeeThrough: true, isOpaque: false, isTransparent: [true, true, true, true, true, true] },
   * ]);
   * await world.preloadRegistry(blocks, digest);
   * ```
   */
  setBlockOverrides(overrides: readonly BlockOverride[]) {
    if (this.isRegistryLoaded || this.registryPreload) {
      throw new Error(
        "Block overrides must be declared before the block registry loads.",
      );
    }
    this.blockOverrides = [...overrides];
  }

  /** The block overrides the loaded registry carries. */
  get appliedBlockOverrides(): readonly BlockOverride[] {
    return this.appliedBlockOverridesKey === null ? [] : this.blockOverrides;
  }

  /**
   * Declares changes the client draws over the server's blocks, before the
   * registry loads: a look (ice you can see into, stained glass that colours
   * the torchlight through it) that must not change what the server stores
   * or lights for gameplay. Unlike {@link setBlockOverrides}, the server never
   * applies them. The client's registry takes them after the world's own, so
   * its materials and its mesh and light workers draw and light the changed
   * blocks; a chunk arrives lit the server's way, so its changed blocks (and
   * those of the loaded chunks round it, within the light's reach) are relit
   * on arrival as if each had just turned from the server's block into the
   * drawn one, and from then on the client's relight of every edit, its own
   * and the server's alike, keeps that light. Needs the client to mesh every
   * chunk (`clientOnlyMeshing`): a world drawn from the server's meshes draws
   * the server's blocks.
   *
   * @example
   * ```ts
   * world.setDisplayBlockOverrides([
   *   { name: "Ice", isSeeThrough: true, isOpaque: false, lightAttenuation: 2 },
   * ]);
   * ```
   */
  setDisplayBlockOverrides(overrides: readonly BlockOverride[]) {
    if (this.isRegistryLoaded || this.registryPreload) {
      throw new Error(
        "Display block overrides must be declared before the block registry loads.",
      );
    }
    this.displayBlockOverrides = [...overrides];
  }

  /** The display overrides the loaded registry carries. */
  get appliedDisplayBlockOverrides(): readonly BlockOverride[] {
    return this.displayBlocks === null ? [] : this.displayBlockOverrides;
  }

  /**
   * Draws a see-through block as glass: while the blended layers accumulate
   * ({@link WorldClientOptions.orderIndependentTransparency}), each face seen
   * from the front refracts the scene behind it as a slab of the glass would,
   * mirrors the sky by Fresnel, catches the sun, and filters what lies
   * behind it by the hue of its coloured texels (`glassPane`). Its clear
   * texels draw as panes too, where they were holes. `optics` scales the
   * defaults (`DEFAULT_GLASS_OPTICS`); `null` turns the block back into an
   * ordinary see-through block. Declared by name before the registry
   * loads, it resolves as the block materials are made, so the warmup
   * compiles the glass program; declared later, the block's materials are
   * rebuilt then. Without the accumulation (the sorted pipeline) nothing
   * changes. A block that is not see-through is left alone, and said so.
   * The panes draw while `renderEffects.glass` is on ({@link setRenderEffects});
   * that flag is experimental and in no quality preset.
   *
   * @example
   * ```ts
   * const world = new VOXELIZE.World({
   *   orderIndependentTransparency: VOXELIZE.defaultOrderIndependentTransparencyOptions,
   *   renderEffects: { glass: true }, // experimental: in no preset
   * });
   * world.setBlockGlass("Glass", {});
   * world.setBlockGlass("Stained Pane", { tint: 1, refraction: 0.8 });
   * ```
   */
  setBlockGlass(block: string | number, optics: Partial<GlassOptics> | null) {
    if (optics) {
      this.glassDeclarations.set(block, {
        ...DEFAULT_GLASS_OPTICS,
        ...optics,
      });
    } else {
      this.glassDeclarations.delete(block);
    }
    if (this.isRegistryLoaded) this.applyGlassDeclarations();
  }

  /**
   * The bright light in the sky as a camera lens sees it (a lens flare's
   * input): the disc the sky draws (the sun by day, the moon by night, as
   * `celestialDirection`), its colour, and how much of it reaches the eye as
   * a beam: the direct share the weather lets through, squared daylight (so
   * the moon barely flares), faded out as the disc sinks below the horizon.
   * Writes into `into` and returns it.
   *
   * @example
   * ```ts
   * const lensFlare = new LensFlareEffect(camera); // @voxelize/postprocessing
   * // Each frame, before the composer renders:
   * world.getCelestialLight(lensFlare.light);
   * ```
   */
  getCelestialLight<
    T extends { direction: Vector3; color: Color; intensity: number },
  >(into: T): T {
    const lighting = this.chunkRenderer.shaderLightingUniforms;
    const direction = lighting.celestialDirection.value as Vector3;
    into.direction.copy(direction);
    into.color.copy(lighting.sunColor.value as Color);
    const daylight = Math.min(Math.max(lighting.sunlightIntensity.value, 0), 1);
    const horizon = ThreeMathUtils.smoothstep(direction.y, -0.02, 0.08);
    into.intensity =
      Math.min(Math.max(lighting.directSunlight.value, 0), 1) *
      daylight *
      daylight *
      horizon;
    return into;
  }

  /** The optional rendering effects on now (see {@link setRenderEffects}). */
  get renderEffects(): Readonly<WorldRenderEffects> {
    return this.renderEffectsState;
  }

  /**
   * Switches the world's optional rendering effects (`WorldRenderEffects`;
   * `WORLD_QUALITY_PRESETS` groups them by quality). Takes effect from the
   * next frame. Each is a uniform the chunk shading branches on, so no
   * chunk program is rebuilt; what a switch can build is what then draws in
   * a new way, once: the glass blocks' blended pane layer when `glass` turns
   * on, and the see-through materials' caster forks (and the layer's maps,
   * made or freed here) when `translucentShadows` first does. Apply a new
   * quality at a pause, such as a settings screen, not mid-play.
   *
   * @example
   * ```ts
   * world.setRenderEffects(VOXELIZE.WORLD_QUALITY_PRESETS.high);
   * world.setRenderEffects({ translucentShadows: false });
   * ```
   */
  setRenderEffects(effects: Partial<WorldRenderEffects>) {
    const wasGlass = this.renderEffectsState.glass;
    this.renderEffectsState = { ...this.renderEffectsState, ...effects };
    // A preset's water half (`WATER_QUALITY_PRESETS`), laid over the water.
    if (effects.water) this.setWater(effects.water);
    const { glass, translucentShadows } = this.renderEffectsState;
    if (translucentShadows) this.releaseBlendedBlocks();
    // Smooth water is a program of its own on the fluid materials, built
    // when first switched on, never while off.
    applySmoothWaterVariant(
      this.chunkRenderer.materials.values() as Iterable<{
        isSmoothWater?: boolean;
        kind?: string;
        setVariant?: (options: { smoothWater: boolean }) => void;
      }>,
      this.renderEffectsState.smoothWater === true,
    );
    this.meanTexelGeneration = -1;
    // Translucent leaves are a program of their own on the shared cutout
    // materials: built when first switched on, never while off.
    applyFoliageVariant(
      this.chunkRenderer.materials.values() as Iterable<{
        isFoliage?: boolean;
        kind?: string;
        setVariant?: (options: { foliage: boolean }) => void;
      }>,
      this.renderEffectsState.foliage === true,
    );
    if (glass !== wasGlass && this.glassDeclarations.size > 0) {
      // A glass bucket draws a blended layer only while panes are on.
      this.bucketTexelClasses.clear();
      this.seeThroughPlanGeneration = -1;
    }
    this.chunkRenderer.uniforms.glassPanes.value = glass ? 1 : 0;
    this.chunkRenderer.uniforms.glassDepth.value =
      glass && this.renderEffectsState.glassDepth === true ? 1 : 0;
    this.localLights.shadows.setFixtureShadows(
      this.renderEffectsState.fixtureShadows === true,
    );
    this.chunkRenderer.shaderLightingUniforms.translucentShadowStrength.value =
      translucentShadows && this.csmRenderer ? this.translucentShadowWeight : 0;
    this.csmRenderer?.setTranslucentCasters(
      translucentShadows ? this.translucentCasters : null,
    );
  }

  /**
   * Water 2.0's settings in force: one water model whose effects (the shared
   * wave field, interactive ripples, caustics, reflections, the waterline,
   * foam) are each a view of the same surface. See {@link setWater}.
   */
  get water(): Readonly<WaterSettings> {
    return this.waterSettingsState;
  }

  /**
   * Switches or tunes the water's effects, section by section: what is
   * left out keeps its value, numbers are clamped to their documented
   * ranges (`water-settings.ts`). Every switch is a uniform the water
   * shading branches on, so nothing is rebuilt; it takes effect from the
   * next frame. Looks only: the server's water and gameplay never change.
   *
   * @example
   * ```ts
   * world.setWater({ foam: { enabled: true } });
   * world.setWater({ waves: { amplitude: 1.6 }, caustics: { strength: 1.4 } });
   * world.setWater(VOXELIZE.WATER_QUALITY_PRESETS.low); // the classic water
   * ```
   */
  setWater(input: WaterSettingsInput) {
    const next = resolveWaterSettings(this.waterSettingsState, input);
    this.waterSettingsState = next;
    this.renderEffectsState = { ...this.renderEffectsState, water: next };
    const u = this.chunkRenderer.uniforms;
    WATER_WAVE_UNIFORMS.amplitude.value = next.waves.amplitude;
    WATER_WAVE_UNIFORMS.speed.value = next.waves.speed;
    u.waterCaustics.value.set(
      next.caustics.enabled ? 1 : 0,
      next.caustics.strength,
    );
    u.waterScreenReflections.value = next.reflections.screenSpace ? 1 : 0;
    u.waterUndersideMirror.value = next.reflections.underside ? 1 : 0;
    // The abyss a diver looks down into is the colour deep water shows from
    // above while the underside is the model's; the classic tilt otherwise.
    if (next.reflections.underside) {
      const abyss = underwaterAbyssTint();
      u.underwaterAbyssTint.value.setRGB(abyss.red, abyss.green, abyss.blue);
    } else {
      u.underwaterAbyssTint.value.setRGB(
        CLASSIC_ABYSS_TINT,
        CLASSIC_ABYSS_TINT,
        CLASSIC_ABYSS_TINT,
      );
    }
    u.waterFoam.value.set(
      next.foam.enabled ? next.foam.strength : 0,
      next.foam.contactWidth,
    );
    u.waterFalls.value.set(next.falls.enabled ? 1 : 0, next.falls.foam);
    u.cameraWaterline.value.w = next.waterline.lensDepth;
    u.waterlineState.value.y = next.waterline.meniscus;
    if (!next.waterline.enabled) u.waterlineState.value.x = 0;
    if (!next.ripples.enabled) this.waterRipples.clear();
  }

  /**
   * Adds a ring of waves to the shared wave field where something met the
   * water (a body falling in, a swimmer's stroke, a waterfall's foot, a
   * dropped block): the surface's reflections, refraction, caustics and
   * Snell window all bend with it. With the height of that water (`y`) the
   * ring stays on it; without, it runs over every surface in the column. A
   * fixed number of rings live at once (the oldest gives way). Client-side
   * looks only; ignored while `water.ripples.enabled` is off.
   *
   * @example
   * ```ts
   * world.addWaterRipple({ x: body.x, y: surfaceY, z: body.z, strength: 0.06 });
   * ```
   */
  addWaterRipple(input: WaterRippleInput) {
    const settings = this.waterSettingsState.ripples;
    if (!settings.enabled || !(input.strength > 0)) return;
    const u = this.chunkRenderer.uniforms;
    this.waterRipples.add(
      { ...input, strength: input.strength * settings.strength },
      u.time.value,
    );
  }

  /**
   * The height of the water surface at the camera as drawn (its rest height
   * lifted by the swell and the ripples), measured in `updateWaterOptics`
   * while the eye is within a block or two of a surface; null otherwise.
   * What a camera floating at the surface follows.
   */
  get cameraWaterSurface(): number | null {
    return this.cameraWaterSurfaceY;
  }

  /**
   * How far (blocks) the water surface at world `x`/`z` is lifted off its
   * rest height right now by the shared wave field's swell and the live
   * ripples: what a floating thing, a camera bobbing at the surface or a
   * waterline should follow to agree with the drawn water. `y` is about how
   * high that surface is (a block either way), so rings on water above or
   * below it are left out.
   */
  getWaterSurfaceLift(x: number, z: number, y?: number): number {
    const u = this.chunkRenderer.uniforms;
    const t = u.time.value;
    return (
      getWaterWaveField().heightAt(x, z, t) +
      this.waterRipples.heightAt(x, z, t, y)
    );
  }

  /**
   * What a see-through chunk material casts into the sun's translucent
   * layer with: a fork of it that writes the light its texels let through
   * (`ChunkMaterialOptions.transmittance`). Null for everything else.
   */
  private transmittanceForkOf(material: Material): Material | null {
    if (!isChunkMaterial(material) || material.kind !== "seeThrough") {
      return null;
    }
    let fork = this.transmittanceForks.get(material) as
      | ChunkMaterial
      | undefined;
    if (!fork) {
      fork = material.fork();
      // Each face casts its texture's mean transmittance over the whole
      // face, not its texels (`castsMean`): a stained pane's lattice cast
      // texel by texel aliased in the half-resolution layer and crawled as
      // the sun moved. Its texels come back by the lattice half
      // (`latticeForkOf`), looked up per receiver at the texture's own
      // resolution.
      fork.setVariant({ transmittance: true, glass: false, castsMean: true });
      fork.name = `${material.name || "see-through"} (transmittance)`;
      // Stacked casters multiply (a yellow pane behind a blue one lets
      // green through); the layer keeps the nearest caster's depth.
      applyTransmittanceBlending(fork);
      this.transmittanceForks.set(material, fork);
    }
    return fork;
  }

  /**
   * What a see-through chunk material writes into the sun's layer's lattice
   * half with (`ChunkMaterialOptions.castsLattice`): its face's plane, atlas
   * cell and mean, opaque writes on the layer's depth, so the face nearest
   * the sun holds each texel. Null for everything else.
   */
  private latticeForkOf(material: Material): Material | null {
    if (!isChunkMaterial(material) || material.kind !== "seeThrough") {
      return null;
    }
    let fork = this.latticeForks.get(material) as ChunkMaterial | undefined;
    if (!fork) {
      fork = material.fork();
      fork.setVariant({
        transmittance: true,
        glass: false,
        castsMean: false,
        castsLattice: true,
      });
      fork.name = `${material.name || "see-through"} (lattice)`;
      fork.transparent = false;
      fork.blending = NoBlending;
      fork.depthTest = true;
      fork.depthWrite = true;
      fork.colorWrite = true;
      fork.side = DoubleSide;
      this.latticeForks.set(material, fork);
    }
    return fork;
  }

  /**
   * A volume glass material's thickness fork (`GlassOptics.volume`): each
   * face's signed view depth added into the glass layer's alpha, for the
   * order-independent transparency's volume pass. Null for anything else,
   * and while glass is off.
   */
  private glassVolumeThicknessForkOf(material: Material): Material | null {
    if (!this.renderEffectsState.glass) return null;
    if (!isChunkMaterial(material) || !material.isGlass) return null;
    if (material.glassOpticsB.z <= 0) return null;
    let fork = this.glassVolumeThicknessForks.get(material) as
      | ChunkMaterial
      | undefined;
    if (!fork) {
      fork = material.fork();
      fork.setVariant({ thickness: true, glass: false });
      fork.name = `${material.name || "glass"} (volume thickness)`;
      applyThicknessBlending(fork);
      this.glassVolumeThicknessForks.set(material, fork);
    }
    return fork;
  }

  /**
   * What a pane draws into the accumulation's glass layer with (the camera's
   * counterpart of {@link transmittanceForkOf}): a fork of a glass block's
   * blended material that multiplies what its texels let through into the
   * pixel, on the scene's depth. Null for anything but glass drawn as panes.
   */
  private glassLayerForkOf(material: Material): Material | null {
    if (!this.renderEffectsState.glass) return null;
    if (!isChunkMaterial(material) || !material.isGlass) return null;
    // A solid's own faces take no share of the layer: its path through it
    // sets what it lets through. A pane's per-face product over a column of
    // clear ice (its front and back faces at its art's opacity) dimmed the
    // sky behind it to a dark navy.
    if (material.glassOpticsB.z > 0) return null;
    let fork = this.glassLayerForks.get(material) as ChunkMaterial | undefined;
    if (!fork) {
      fork = material.fork();
      fork.setVariant({ transmittance: true, glass: false });
      fork.name = `${material.name || "glass"} (glass layer)`;
      applyTransmittanceBlending(fork, {
        isDepthTested: true,
        keepsAlpha: true,
      });
      this.glassLayerForks.set(material, fork);
    }
    return fork;
  }

  /** The texture generation the smooth surfaces' mean texels were read at. */
  private meanTexelGeneration = -1;

  /**
   * Set while a face the mean texels read was still unpainted: the atlas,
   * and how many of its slots were painted at that read. The read is taken
   * again when that count moves (a slot's first paint; an animation's
   * keyframe paints one without a texture write), and never frame after
   * frame: a slot that stays unpainted (art that failed to load, a block the
   * server knows and this client has no art for) would otherwise have every
   * see-through block's texels read back from the atlas in every frame.
   */
  private meanTexelsAwaitingPaint: {
    atlas: AtlasTexture;
    painted: number;
  } | null = null;

  /** Whether the mean texels are due a read (see {@link refreshMeanTexels}). */
  private areMeanTexelsStale(): boolean {
    if (this.meanTexelGeneration !== this.blockTextureGeneration) return true;
    const awaiting = this.meanTexelsAwaitingPaint;
    return (
      awaiting !== null && awaiting.atlas.paintedRangeCount !== awaiting.painted
    );
  }

  /**
   * Writes the mean texel (`ChunkMaterial.meanTexel`) of every surface that
   * draws one: a smooth glass pane (`GlassOptics.smooth`, while `glass` is
   * on) and the water (while `smoothWater` is on), read from their atlas
   * slots once per texture write. Nothing is read while neither is on.
   */
  private refreshMeanTexels() {
    this.meanTexelGeneration = this.blockTextureGeneration;
    this.meanTexelsAwaitingPaint = null;
    const { glass, smoothWater, translucentShadows } = this.renderEffectsState;
    if (!glass && !smoothWater && !translucentShadows) return;
    const atlas = this.chunkRenderer.materials.get(SHARED_OPAQUE_MATERIAL_KEY)
      ?.map as AtlasTexture | undefined;
    if (!atlas) return;
    const solid = this.seeThroughTexels?.cuts.solid ?? GLASS.solidAlpha;
    // Which materials draw from this atlas: the sun's lattice names its
    // cells (a caster's) and reads them back (a receiver's).
    if (translucentShadows) {
      for (const material of this.chunkRenderer.materials.values()) {
        if (!isChunkMaterial(material)) continue;
        material.latticeAtlas.value = material.map === atlas ? 1 : 0;
      }
    }
    for (const block of this.registry.blocksById.values()) {
      const optics = glass ? this.glassOpticsOf(block) : null;
      const isSmoothGlass = !!optics && optics.smooth > 0.5;
      const isSmoothWater = smoothWater && block.isFluid;
      // The sun's translucent caster draws every see-through face's mean
      // (`castsMean`), so each see-through block needs it while it is on.
      const isCaster =
        !!translucentShadows && block.isSeeThrough && !block.isFluid;
      if (!isSmoothGlass && !isSmoothWater && !isCaster) continue;
      const material = this.chunkRenderer.materials.get(`${block.id}`);
      if (!isChunkMaterial(material)) continue;
      const hole = Math.max(material.alphaTest, 1 / 255);
      // A connected block (joined glass) draws its faces as their frame
      // alone, in thin quads: it casts as it did, its holes left out of its
      // mean and out of the layer, and stays out of the lattice lookup (a
      // frame line a texel wide is too thin for the lattice half to hold
      // whole; looked up there, a joined wall's outline cast in dashes).
      const isFramed =
        (block as { connected?: unknown }).connected !== undefined &&
        (block as { connected?: unknown }).connected !== null;
      const sum = [0, 0, 0, 0];
      const through = [0, 0, 0];
      let faces = 0;
      let castFaces = 0;
      let isUnpainted = false;
      for (const face of everyFaceOf(block)) {
        if (isOwnTextureFace(face)) continue;
        const pixels = atlas.readRangePixels(face.range);
        if (!pixels) {
          isUnpainted = true;
          continue;
        }
        if (isSmoothGlass || isSmoothWater) {
          const mean = meanGlassTexel(pixels, hole, solid);
          if (mean) {
            for (let c = 0; c < 4; c++) sum[c] += mean[c];
            faces++;
          }
        }
        if (isCaster) {
          const mean = meanGlassTransmittance(pixels, hole, !isFramed);
          if (mean) {
            for (let c = 0; c < 3; c++) through[c] += mean[c];
            castFaces++;
          }
        }
      }
      // Unpainted yet: the slot's first paint reads it again, not the next
      // frame. (A block whose faces all own their textures has no atlas
      // texels to read: it keeps its defaults.)
      if (isUnpainted) {
        this.meanTexelsAwaitingPaint = {
          atlas,
          painted: atlas.paintedRangeCount,
        };
      }
      if (faces > 0) {
        material.meanTexel.set(
          sum[0] / faces,
          sum[1] / faces,
          sum[2] / faces,
          sum[3] / faces,
        );
      }
      if (castFaces > 0) {
        material.meanTransmittance.set(
          through[0] / castFaces,
          through[1] / castFaces,
          through[2] / castFaces,
          isFramed ? 0 : 1,
        );
      }
    }
  }

  /** The optics a block draws with, when it was declared glass. */
  glassOpticsOf(block: Block): GlassOptics | null {
    return (
      this.glassDeclarations.get(block.id) ??
      this.glassDeclarations.get(block.name) ??
      null
    );
  }

  /**
   * Points every see-through block material at its glass declaration (or
   * away from one). A material whose program changes rebuilds on its next
   * draw; before the warmup, that is its first.
   */
  private applyGlassDeclarations() {
    // Smooth water is a program of its own on the fluid materials, built
    // when first switched on, never while off.
    applySmoothWaterVariant(
      this.chunkRenderer.materials.values() as Iterable<{
        isSmoothWater?: boolean;
        kind?: string;
        setVariant?: (options: { smoothWater: boolean }) => void;
      }>,
      this.renderEffectsState.smoothWater === true,
    );
    this.meanTexelGeneration = -1;
    // The cutouts' foliage program follows `renderEffects.foliage` from the
    // moment the materials exist.
    applyFoliageVariant(
      this.chunkRenderer.materials.values() as Iterable<{
        isFoliage?: boolean;
        kind?: string;
        setVariant?: (options: { foliage: boolean }) => void;
      }>,
      this.renderEffectsState.foliage === true,
    );
    if (!this.orderIndependent) return;
    const materials = this.chunkRenderer.materials;
    for (const block of this.registry.blocksById.values()) {
      const optics = this.glassOpticsOf(block);
      if (optics) this.releaseBlendedBlocks(block.id);
      const material = materials.get(`${block.id}`);
      if (!isChunkMaterial(material)) continue;
      if (optics && (!block.isSeeThrough || material.kind !== "seeThrough")) {
        console.warn(
          `[glass] "${block.name}" is not drawn as a see-through block; it stays as it is`,
        );
        continue;
      }
      // A see-through block that dims the light through it draws, declared
      // glass, with its own material: a pane (no depth written, light
      // through it cast by the sun's translucent layer, not as a solid
      // shadow). Its dimming stays what the light floods with. One that
      // stands alone (as leaves do) draws with the shared cutouts: declared
      // glass, it would silently draw as before, so it is said.
      const dimsAsPane =
        !!optics &&
        block.isSeeThrough &&
        !block.isFluid &&
        !block.transparentStandalone &&
        block.lightAttenuation > 0;
      if (dimsAsPane) this.glassOwnMaterialIds.add(block.id);
      else this.glassOwnMaterialIds.delete(block.id);
      if (
        optics &&
        !this.hasCustomBlockMaterial(block.id) &&
        sharedCutoutMaterialKeyFor(block) !== null
      ) {
        console.warn(
          `[glass] "${block.name}" draws with the shared cutouts (transparentStandalone), not as glass; it stays as it is`,
        );
        continue;
      }
      const isGlass = optics !== null;
      if (optics) material.setGlassOptics(optics);
      applyPaneDrawing(material, {
        dimsAsPane,
        isVolume: isVolumeGlass(optics),
      });
      if (material.isGlass !== isGlass) {
        material.setVariant({ glass: isGlass });
        // A glass bucket always draws a blended layer (its clear texels).
        this.bucketTexelClasses.delete(`${block.id}`);
        this.seeThroughPlanGeneration = -1;
      }
    }
  }

  /**
   * As the accumulation opens: the water refracts the scene target's colour
   * directly, so nothing is copied. It reads the target while the blended
   * layers draw into the accumulation, never while it is bound.
   */
  private pointWaterRefractionAt(target: RenderTarget) {
    const {
      sceneColor,
      sceneTextureSize,
      waterRefractionReady,
      waterRefractionStrength,
    } = this.chunkRenderer.uniforms;
    if (waterRefractionStrength.value <= 0) {
      waterRefractionReady.value = 0;
      return;
    }
    sceneColor.value = target.texture;
    sceneTextureSize.value.set(target.width, target.height);
    waterRefractionReady.value = 1;
  }

  /**
   * Whether the camera is under water, by the same smoothed submersion the
   * water shaders read: which side of the water a see-through layer in the
   * camera's medium draws on (`TRANSPARENT_SORT`).
   */
  isCameraSubmerged() {
    return this.chunkRenderer.uniforms.cameraSubmersion.value >= 0.5;
  }

  /** The medium at a world position, for `TRANSPARENT_SORT`. */
  transparentMediumAt(x: number, y: number, z: number): TransparentMedium {
    if (!this.isInitialized) return "air";
    return this.isFluidOrWaterloggedAt(
      Math.floor(x),
      Math.floor(y),
      Math.floor(z),
    )
      ? "water"
      : "air";
  }

  /**
   * Whether or not this world is connected to the server and initialized with data from the server.
   */
  public isInitialized = false;

  /**
   * Whether the block registry, its chunk materials and the worker
   * registries are in place: from {@link initialize}, or earlier from
   * {@link preloadRegistry}. Texture and material work (the `apply*` and
   * `customize*` calls) needs only this, not the server's INIT.
   */
  public isRegistryLoaded = false;

  /** What {@link preloadRegistry} loaded ahead of the INIT: the digest the
   * server names the registry by, the blocks object itself, and the section
   * extent the chunk materials were quantized for. */
  private preloadedRegistry: {
    digest: string;
    blocks: Record<string, unknown>;
    positionUnits: number;
  } | null = null;

  private definitionSignature: string | null = null;

  /**
   * The network packets to be sent to the server.
   * @hidden
   */
  public packets: MessageProtocol[] = [];

  /**
   * Internal event emitter for chunk lifecycle events.
   * @hidden
   */
  private chunkEvents = new EventEmitter();

  /**
   * The voxel cache that stores previous values.
   */
  private oldBlocks: VoxelHistory;

  /**
   * Cache for block meshes created by makeBlockMesh with cached option. Each
   * entry copies the face materials' maps as they stood when it was built, so
   * {@link noteBlockTextureWritten} drops the lot whenever a block texture is
   * written rather than letting a stale snapshot keep being served.
   */
  private blockMeshCache = new Map<string, Group>();

  /**
   * How many times a block texture has been written, bumped by every texture
   * API. Every atlas slot starts life as the magenta-and-black unknown
   * checker, and painting is spread over the load (image loads resolve
   * whenever they resolve), so anything that samples the atlas into its own
   * table has to be able to tell that its table predates the paint. Compare
   * this against the value read when the table was built; unequal means
   * rebuild.
   */
  public blockTextureGeneration = 0;

  /**
   * The internal clock.
   */
  private timer = new Timer();

  /**
   * When the world clock last took the server's time, in `performance.now()`
   * seconds, so the next frame advances it only by what came after
   * (`clockStepSince`). `-Infinity` once a frame has used it.
   */
  private clockSyncedAt = -Infinity;

  /**
   * A map of initialize listeners on chunks.
   */
  private chunkInitializeListeners = new Map<
    string,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    ((chunk: Chunk) => void)[]
  >();

  /**
   * The client's only copy of the world's block entities; see
   * {@link BlockEntityLedger} for why it is never pruned and why an update
   * for a chunk without data waits rather than expiring.
   */
  private blockEntities = new BlockEntityLedger<T>();
  private blockEntityUpdateListeners = new Set<BlockEntityUpdateListener<T>>();

  /**
   * Every per-voxel isolated-face material and what it wears, behind
   * {@link textureCensus} and {@link fillUnpaintedSurfaces}.
   */
  private isolatedFaces = new IsolatedFaceLedger<ChunkMaterial>();
  /** Own-texture face defaults painted by a fallback fill, not their art. */
  private fallbackOwnFaceKeys = new Set<string>();

  private blockUpdateListeners = new Set<BlockUpdateListener>();
  private readonly viewListeners = new Set<ViewListener>();

  /**
   * The JSON data received from the world. Call `initialize` to initialize.
   */
  private initialData: any = null;
  private initialEntities: any = null;

  // Chunks with local data (processing or loaded) whose server-side interest
  // must be re-established after a rejoin, drained through the paced
  // chunk-request flow.
  private chunkRefreshQueue = new Set<string>();
  // A continuously changing lamp beyond view needs at most one refresh
  // per second per edge chunk. Keep the last request queued until due.
  private nextEdgeRefresh = new WeakMap<Chunk, number>();
  private refreshingSnapshots = new WeakSet<object>();

  /** When overdue chunk requests were last looked for; see `reportOverdueChunkRequests`. */
  private overdueRequestsCheckedAt = Number.NEGATIVE_INFINITY;

  // Loaded chunks answered under a new server id (a restarted server's
  // refresh), logged as one count per burst.
  private chunkIdReplacements = new ChunkIdReplacementReport();

  public extraInitData: Record<string, unknown> = {};

  /**
   * The internal time in seconds.
   */
  private _time = 0;

  /**
   * Days the world clock has completed, from the server's stats. Absent
   * from servers that predate it, which count as day zero.
   */
  private _day = 0;

  /**
   * The internal render radius in chunks.
   */
  private _renderRadius = 0;

  /**
   * The internal delete radius in chunks.
   */
  private _deleteRadius = 0;

  /**
   * The chunk the player was in as of the last update, used to decide which
   * chunks are far enough away to skip their below-cutoff levels.
   */
  private centerChunk: Coords2 = [0, 0];

  /**
   * The altitude the player was at as of the last update. Culling depends on
   * it because the cut is only hidden while the deck lies between the eye and
   * it, which stops being true from underneath.
   */
  private centerY = 0;

  /**
   * Whether the cull is currently in effect. Held as state rather than derived
   * per call so it can lag the altitude that drives it; see
   * {@link updateDistantCullState}.
   */
  private distantCullHidden = false;

  /**
   * World Y each loaded chunk's meshes currently start at. A chunk first seen
   * from a distance sits at the cull altitude until the player comes close
   * enough to refine it down to `0`. Tracked here rather than read back off
   * `Chunk.meshes` because a level that meshes to nothing leaves no entry
   * there, and re-queueing those forever would be an invisible treadmill.
   */
  private chunkDetailFloor = new Map<string, number>();

  /**
   * The subset of {@link chunkDetailFloor} still holding terrain back, with the
   * coordinates needed to find it again. Kept apart so the refinement pass can
   * walk the chunks that actually owe geometry instead of sweeping the whole
   * loaded disc every frame looking for them.
   */
  private culledChunks = new Map<string, Coords2>();

  /** Scratch state for the per-chunk frustum cull; see {@link updateChunkVisibility}. */
  private chunkCullFrustum = new Frustum();
  private chunkCullMatrix = new Matrix4();
  private chunkCullBox = new Box3();
  private chunkCullCameraPosition = new Vector3();

  /**
   * Section traversal graph behind
   * {@link WorldClientOptions.isCullingChunksByOcclusion}; see
   * {@link SectionVisibilityGraph}.
   */
  private sectionVisibility: SectionVisibilityGraph | null = null;

  /**
   * What can be seen from the block the camera is in; null unless
   * {@link WorldClientOptions.isCullingChunksBySight} was on at the start.
   * Its worker starts with the first question.
   */
  private sightField: SightField | null = null;
  private sightWorkerPool: WorkerPool | null = null;
  /** The answer the loaded chunks show, or null when a mesh has landed. */
  private sightRevision: number | null = null;
  /** The host's own objects that {@link cullBySight} has taken out, and the
   * box each is looked for in. */
  private readonly outOfSight = new Map<
    Object3D,
    { min: Coords3; max: Coords3 }
  >();

  /**
   * Fixed-point position scale for quantized chunk geometry, derived from
   * the server's section extent once options merge. Every consumer — mesh
   * placement, arena instance matrices, material defines — must agree with
   * the mesh workers, which derive the same value from the options object
   * each mesh request carries.
   */
  private chunkPositionUnits = 1;

  /**
   * Blocks whose materials were rewritten through
   * {@link customizeMaterial}. A customized block cannot share a bucket
   * material (its shading is its own), so the bucket resolution in
   * {@link makeChunkMaterialKey} sends it back to its per-id material.
   */
  private customMaterialBlockIds = new Set<number>();

  /** Names from gpuOpaqueBlocks, resolved once when the registry lands. */
  private readonly gpuOpaqueBlockIds = new Set<number>();
  private readonly standaloneCutoutIds = new Set<number>();
  private readonly blendedBlockIds = new Set<number>();
  private readonly blendedAtlasBlocks: Block[] = [];

  /** The registry has at least one eligible standalone cutout. */
  get hasStandaloneCutouts() {
    return this.standaloneCutoutIds.size !== 0;
  }

  /** Whether this shape uses the shared standalone atlas material. */
  sharesStandaloneCutout(block: Block): boolean {
    return (
      this.standaloneCutoutIds.has(block.id) &&
      !this.hasCustomBlockMaterial(block.id) &&
      !this.glassOpticsOf(block)
    );
  }

  /** @internal The registry has an eligible blended atlas group. */
  get hasBlendedBlocks() {
    return this.blendedBlockIds.size !== 0;
  }

  /** @internal Whether this block still draws with the blended atlas group. */
  sharesBlendedBlock(block: Block): boolean {
    return this.blendedBlockIds.has(block.id);
  }

  private captureBlendedAtlasMembers() {
    this.blendedAtlasBlocks.length = 0;
    for (const id of this.blendedBlockIds)
      this.blendedAtlasBlocks.push(this.getBlockById(id));
  }

  /**
   * A per-block shader, glass or transmitted sunlight needs the original
   * material back. A queued mesh already takes the new grouping on apply.
   * Leave those jobs (especially urgent edits) and their generations alone.
   */
  private releaseBlendedBlocks(id?: number) {
    if (!this.hasBlendedBlocks) return;
    if (id === undefined) this.blendedBlockIds.clear();
    else if (!this.blendedBlockIds.delete(id)) return;
    this.blockGpuBuckets.clear();
    this.bucketBlocks = null;
    this.bucketTexelClasses.clear();
    this.seeThroughPlanGeneration = -1;
    const arena = this.arenaSets.get(SHARED_BLENDED_MATERIAL_KEY);
    if (!(arena instanceof GpuTerrainArenas) || !arena.stats.sections) {
      // Setup-time exclusions cannot leave a split draw behind.
      this.captureBlendedAtlasMembers();
      return;
    }
    let added = false;
    arena.forEachSection((cx, cz, level) => {
      const key = MeshPipeline.makeKey(cx, cz, level);
      if (
        this.meshPipeline.isDirty(key) ||
        this.meshPipeline.hasInFlightJob(key)
      )
        return;
      this.meshPipeline.onVoxelChange(cx, cz, level);
      added = true;
    });
    if (added) this.scheduleDirtyChunkProcessing();
  }

  /**
   * The vec4-pair table the shared cutout buckets sway by (params: speed,
   * amplitude, scale, yScale; flags: rooted, cross shading, root height in
   * the cell), indexed by
   * each vertex's sway profile (its quantized position's fourth lane,
   * vertex-layout.ts). Slot 0 stays zeroed as the "no
   * sway" profile.
   */
  readonly swayProfileTable: ArrayUniform<Vector4, "vec4">;

  private swayProfileCount = 1;
  private swayProfileIndexBySignature = new Map<string, number>();
  private swayProfileIndexByVoxel = new Map<number, number>();
  /** `swaysAsOne` of each block asked so far, by voxel id. */
  private swaysAsOneByVoxel = new Map<number, boolean>();

  private meshWorkerPool!: WorkerPool;
  private urgentMeshWorkerPool!: WorkerPool;

  private lightWorkerPool!: WorkerPool;

  private textureLoaderLastMap: Record<string, Date> = {};

  private isTrackingChunks = false;
  /** Whether the update being written is one this client made itself. */
  private isActiveBlockUpdateOwnEdit = false;

  private blockUpdatesQueue: PendingBlockUpdate[] = [];
  /**
   * Where the queue's unapplied updates begin. A slice moves this on instead
   * of cutting the applied ones off the array's front, which shifted the
   * whole backlog (hundreds of thousands of entries under a mass edit) twice
   * every frame; the applied front is dropped once it is most of the array.
   */
  private blockUpdatesQueueHead = 0;

  private get queuedBlockUpdates(): number {
    return this.blockUpdatesQueue.length - this.blockUpdatesQueueHead;
  }
  private blockUpdatesToEmit: BlockUpdate[] = [];
  /** Replayed through the normal ingest path when each chunk's data lands. */
  private heldServerUpdates = new HeldServerUpdates();

  private borderSwapHold = new BorderSwapHold<GeometryProtocol[]>();

  /** Most chunks any one light snapshot has copied this session. */
  private lightJobHighWaterChunks = 0;
  /** Bytes of chunk copies the light workers hold right now. */
  private lightSnapshotBytesInFlight = 0;
  private stopStatsSync: (() => void) | null = null;
  private isDisposed = false;
  /** Callbacks that end with this world; see {@link onDispose}. */
  private disposeCallbacks: (() => void)[] = [];

  private lightJobQueue: LightJob[] = [];
  private lightJobIdCounter = 0;
  private lightBatchIdCounter = 0;
  /**
   * Cap on how many times one light job's leftover nodes (see
   * `LightWorkerResult.pendingFloods` / `pendingRemovals`) get resubmitted
   * as a follow-up job on the same bounding box. A healthy region converges
   * in one or two follow-ups; this only guards against a genuinely
   * pathological one looping forever.
   */
  private static readonly LIGHT_JOB_MAX_CONTINUATIONS = 8;
  private blockUpdatesApplied = 0;
  private lightSeedsAnalyzed = 0;

  private static readonly warmColor = new Color(1.0, 0.95, 0.9);
  private static readonly coolColor = new Color(0.9, 0.95, 1.0);
  private static readonly nightColor = new Color(0.15, 0.18, 0.25);

  private static readonly dayAmbient = new Color(0.42, 0.42, 0.43);
  private static readonly nightAmbient = new Color(0.12, 0.15, 0.22);
  private lightJobsCompleteResolvers: (() => void)[] = [];
  private activeLightBatch: LightBatch | null = null;
  private memoryPressureMonitor: MemoryPressureMonitor;

  private accumulatedLightOps: LightOperations | null = null;
  /**
   * The clock chunk shaders animate on (waves, sway, flicker, animated
   * atlas frames): the shared clock, slewed and wrapped for the GPU, so
   * every player sees the same wave at the same moment.
   */
  readonly shaderClock = new ShaderClock();

  /**
   * Create a new Voxelize world.
   *
   * @param options The options to create the world.
   */
  constructor(options: Partial<WorldOptions> = {}) {
    super();

    this.gpuTerrainCulls = new GpuTerrainCulls({
      reuseSweep: options.reuseGpuTerrainSweep,
    });
    const sectionLimit = options.translucentShadowSectionLimit ?? 0;
    if (sectionLimit >= 1 && Number.isFinite(sectionLimit)) {
      this.translucentCasters.selectSweepRoots = (roots, camera) =>
        this.gpuTerrainCulls.selectShadowRoots(roots, camera, sectionLimit);
    }
    if (
      options.pairTranslucentPasses ||
      this.translucentCasters.selectSweepRoots
    ) {
      this.translucentCasters.setSweepRoots = (roots) =>
        this.gpuTerrainCulls.setSweepRoots(roots);
    }
    if (options.compactGpuTerrain && options.regionArenas !== null) {
      this.sectionArenas = new WeakMap();
    }
    if (options.streamCorridor) {
      this.streamCorridor = new StreamCorridor(options.streamCorridor);
    }
    if (options.streamCorridor || options.indexedChunkLookups) {
      this.residentChunks = new ResidentChunks();
    }

    const fade = options.farTerrainFadeMs;
    if (fade !== undefined && (!Number.isFinite(fade) || fade < 0)) {
      throw new RangeError(
        `farTerrainFadeMs must be a finite, nonnegative duration in milliseconds, got ${fade}.`,
      );
    }
    const bytes = options.blockAnimationCacheBytes ?? 0;
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new RangeError(
        "blockAnimationCacheBytes must be a nonnegative integer.",
      );
    }
    for (const name of [
      "gpuTerrainCullPadding",
      "gpuTerrainShadowCullPadding",
    ] as const) {
      const padding = options[name] ?? 0;
      if (!Number.isFinite(padding) || padding < 0) {
        throw new RangeError(
          `${name} must be a finite, nonnegative distance in blocks, got ${padding}.`,
        );
      }
    }

    // Material hooks (lazy face animation, display copies following their
    // face material) only fire under WebGPU once this is installed.
    installMaterialRenderHooks();
    // The controls read their body's matrix a column at a time every frame.
    installMatrixColumnReads();

    // The world scene sits at the origin and never moves, and leaving its
    // matrix on auto is not free: `Object3D.updateMatrix` unconditionally
    // raises `matrixWorldNeedsUpdate`, so the root re-dirtied itself every
    // frame and forced a world-matrix recompute down every branch beneath it.
    // Static chunk meshes were paying for a transform they do not have,
    // thousands of times a frame. Anything that does move the root has to call
    // `updateMatrix()` itself, which is the trade this line makes.
    this.matrixAutoUpdate = false;

    // @ts-ignore
    const { statsSyncInterval } = (this.options = {
      ...defaultWorldClientOptions,
      ...options,
    });
    this.turnedWater = turnWater(this.options.waterPlaces ?? []);

    this.hardSeam =
      !!this.options.fixedFarTerrainSeam &&
      this.options.farTerrainSeamBand === 0;

    const maxMeshWorkers = Math.max(
      1,
      Math.min(navigator.hardwareConcurrency ?? 4, this.options.maxMeshWorkers),
    );
    const { maxQueuedWorkerJobs } = this.options;

    this.swayProfileTable = arrayUniform(
      Array.from(
        { length: this.options.swayProfileCapacity * 2 },
        () => new Vector4(),
      ),
      "vec4",
    );

    this.oldBlocks = new VoxelHistory(
      this.options.maxVoxelHistoryVoxels,
      this.options.maxVoxelHistoryPerVoxel,
    );

    this.meshWorkerPool = new WorkerPool(MeshWorker, {
      maxWorker: maxMeshWorkers,
      name: "mesh-worker",
      maxQueuedJobs: maxQueuedWorkerJobs,
      readyMessageType: WORKER_READY_MESSAGE_TYPE,
    });

    this.urgentMeshWorkerPool = new WorkerPool(MeshWorker, {
      maxWorker: Math.max(
        1,
        Math.min(this.options.maxUrgentMeshWorkers, maxMeshWorkers),
      ),
      name: "mesh-worker-urgent",
      maxQueuedJobs: maxQueuedWorkerJobs,
      readyMessageType: WORKER_READY_MESSAGE_TYPE,
    });

    this.lightWorkerPool = new WorkerPool(LightWorker, {
      maxWorker: this.options.maxLightWorkers,
      name: "light-worker",
      maxQueuedJobs: maxQueuedWorkerJobs,
    });

    this.memoryPressureMonitor = new MemoryPressureMonitor(
      this.options.memoryPressure,
    );
    this.memoryPressureMonitor.start((verdict, status) =>
      this.onMemoryPressureVerdict(verdict, status),
    );

    this.setupComponents();
    this.setupUniforms();

    // Fires at the start of every scene render (shadow cascades included),
    // which is the earliest point with a renderer in hand: animated atlas
    // frames queued since the last flush upload as small sub-rectangle
    // patches before any material binds the texture. The drawing buffer's
    // size (independent of whichever target this render draws into) sizes
    // the local lights' per-cell budget for the frames that follow.
    const drawingBuffer = new Vector2();
    const worldRoots = this.children;
    this.onBeforeRender = (renderer, _scene, camera) => {
      this.animatedAtlasTextures.forEach((texture) =>
        texture.flushAnimationPatches(callbackRenderer(renderer)),
      );
      const active = callbackRenderer(renderer);
      // The cascade uses the world for both its full depth pass and the
      // smaller caster lists. Batch each list before three opens the pass.
      if (isShadowView(camera)) {
        this.gpuTerrainCulls.cullShadowCasters(
          active,
          camera,
          this.children === worldRoots ? undefined : this.children,
        );
      }
      if (this.options.localLights?.compactGrid)
        this.lightGridRenderer = active;
      active.getDrawingBufferSize(drawingBuffer);
      this.localLights.setRenderPixels(drawingBuffer.x * drawingBuffer.y);
      // Shadow views, and a host's own view from somewhere else, draw it all.
      if (camera.layers.isEnabled(OUT_OF_SIGHT_LAYER)) return;
      this.lookFrom(camera);
      for (const listener of this.viewListeners) listener(camera);
    };

    this.stopStatsSync = setWorkerInterval(() => {
      this.packets.push({
        type: "METHOD",
        method: {
          name: "vox-builtin:get-stats",
          payload: {},
        },
      });
    }, statsSyncInterval);
  }

  /**
   * Whether {@link dispose} has run. A disposed world is a corpse: its
   * workers are gone and its chunks released, and anything still holding it
   * is holding the whole scene graph in memory for nothing.
   */
  get disposed(): boolean {
    return this.isDisposed;
  }

  /**
   * Tie a resource to this world's lifetime: `callback` runs once when the
   * world is disposed (at once, if it already has been). For timers, DOM
   * listeners and other things that close over the world from outside the
   * scene graph -- a texture repainted on an interval, a subscription -- and
   * would otherwise outlive it. A page that mounts a second world (a
   * hot-reload remount) keeps every such closure of the first alive, and the
   * world behind it, until the tab is reloaded.
   *
   * @returns A function that unregisters the callback.
   */
  onDispose = (callback: () => void): (() => void) => {
    if (this.isDisposed) {
      callback();
      return () => {};
    }
    this.disposeCallbacks.push(callback);
    return () => {
      const index = this.disposeCallbacks.indexOf(callback);
      if (index !== -1) this.disposeCallbacks.splice(index, 1);
    };
  };

  dispose = () => {
    if (this.isDisposed) return;
    this.isDisposed = true;
    if (this.dispatchWindowTimer !== null) {
      clearTimeout(this.dispatchWindowTimer);
      this.dispatchWindowTimer = null;
    }

    // First, before the workers and chunks go: a callback may want to read
    // the world it is letting go of.
    const callbacks = this.disposeCallbacks.splice(0);
    for (const callback of callbacks) {
      try {
        callback();
      } catch (error) {
        console.error("[world] dispose callback threw:", error);
      }
    }

    this.meshWorkerPool.terminate();
    this.urgentMeshWorkerPool.terminate();
    this.lightWorkerPool.terminate();
    this.sightWorkerPool?.terminate();
    this.memoryPressureMonitor.stop();
    this.clouds.dispose();
    this.volumetricClouds?.dispose();
    this.csmRenderer?.dispose();
    this.localLights.dispose();
    this.wideBlocks.dispose();
    // The passes and targets this world made for itself. Each one's
    // textures and buffers stay on the GPU until disposed, whatever the
    // renderer does later: three's renderer.dispose frees no texture.
    this.farTerrain.dispose();
    this.orderIndependent?.dispose();
    this.sceneDepthCopy.dispose();
    this.waterDepth.dispose();
    this.refractionCaptures.dispose();
    // This world's copy of the wave tile (`createWaterWaveTexture`; the
    // bake's bytes stay with the page for the next world).
    this.chunkRenderer.uniforms.waterNormalMap.value?.dispose();
    this.sky.dispose();

    this.stopStatsSync?.();
    this.stopStatsSync = null;

    this.lightJobQueue = [];
    this.activeLightBatch = null;
    this.oldBlocks.clear();
    this.lightJobsCompleteResolvers.splice(0).forEach((resolve) => resolve());

    this.chunkPipeline.forEachLoaded((chunk) => {
      this.sectionArenas?.delete(chunk);
      chunk.dispose();
    });
    for (const arenas of this.arenaSets.values()) arenas.dispose();
    this.arenaSets.clear();
    this.sectionReveals.clear();
    this.sectionVisibility?.clear();
    this.sightField?.clear();
    this.outOfSight.clear();
    this.borderSwapHold.clear();
    this.pendingMeshResults.length = 0;
    this.pendingFreshMeshResults.length = 0;
    // The unknown-texture checker is one page-wide texture every untextured
    // surface shares (`AtlasTexture.makeUnknownTexture`): the next world
    // would only re-upload it.
    const sharedUnknown = AtlasTexture["sharedUnknownTexture"];
    this.chunkRenderer.materials.forEach((material) => {
      if (material.map && material.map !== sharedUnknown) {
        material.map.dispose();
      }
      material.dispose();
    });
    this.chunkRenderer.materials.clear();
    this.animatedAtlasTextures.clear();
    this.blockEntities.clear();
    this.blockAnimations.clear();
    this.isolatedFaces.clear();
    this.fallbackOwnFaceKeys.clear();
    this.loader.dispose();
    // Drop the scene graph. Nothing renders a disposed world, and something
    // usually still points at it for a while -- a stale closure, a dev-mode
    // fiber -- so what it keeps reachable should be an empty scene, not
    // every entity group, pool and effect that was ever added to it.
    this.clear();
  };

  /**
   * The renderer's heap is shared with every web worker, and a worker that
   * runs out of V8 heap takes the whole tab down with it. When the watchdog
   * says the heap is close to its limit, drop every piece of pipeline state
   * that can be rebuilt or is pure cache: queued worker payloads (the largest
   * single allocations in the client) and the voxel history cache. Mesh work
   * comes back on its own through dirty chunks.
   *
   * Light work is deferred, never dropped. Every pending light job describes
   * voxel changes that are already applied and already meshed with their old
   * light — a pit cut into stone is black until its flood lands — and nothing
   * else ever comes back for them: a shed used to null the accumulated ops
   * and the pending jobs, and the pit stayed black until a reload while the
   * log counted zero dropped. The seeds are coordinate lists and cost nothing
   * to keep; the serialized chunk copies are what the shed is for, so those
   * are dropped and the seeds folded back for the next flush to rebuild.
   */
  private onMemoryPressureVerdict(
    verdict: "shed" | "relieved",
    status: MemoryPressureStatus,
  ) {
    const heapMb = Math.round(status.heapUsedBytes / 1024 / 1024);
    const limitMb = Math.round(status.heapLimitBytes / 1024 / 1024);

    if (verdict === "relieved") {
      console.warn(
        `[world] page memory pressure relieved at ${heapMb}MB (heap + external) / ${limitMb}MB`,
      );
      // Light work the sheds deferred gets its turn now, even if no edit or
      // batch completion comes along to flush it.
      this.flushAccumulatedLightOps();
      return;
    }

    const droppedMeshJobs = this.meshWorkerPool.drainQueue();

    const queuedPayloads = this.lightWorkerPool.queue.flatMap((job) => {
      const message = job.message as {
        type?: string;
        jobs?: { color: LightColor; seeds: Int32Array }[];
      };
      if (message.type !== "batchOperations") return [];
      // Still waiting for a worker, so its seeds have not been handed over.
      return (message.jobs ?? []).map(({ color, seeds }) => ({
        color,
        lightOps: unpackLightSeeds(seeds),
      }));
    });
    const pendingJobs = this.lightJobQueue;
    const deferredJobs = [...pendingJobs, ...queuedPayloads];

    const seedsBefore = this.accumulatedLightOps
      ? countLightSeeds(this.accumulatedLightOps)
      : 0;
    this.accumulatedLightOps = foldLightJobsBack(
      this.accumulatedLightOps,
      deferredJobs,
    );
    const deferredSeeds =
      (this.accumulatedLightOps
        ? countLightSeeds(this.accumulatedLightOps)
        : 0) - seedsBefore;

    this.lightJobQueue = [];
    const freedLightPayloads = this.lightWorkerPool.drainQueue();
    const droppedVoxelHistory = this.oldBlocks.size;
    this.oldBlocks.clear();

    // Workers are left as they are. Replacing idle ones handed their heaps
    // back, but a replacement is a new isolate that needs memory from the
    // same nearly full cage (it was the isolate that died, on a page at 106%),
    // and a mesh worker's init is async, so a job landing right behind it
    // meshed nothing.
    console.warn(
      `[world] page memory pressure at ${heapMb}MB (heap + external) / ${limitMb}MB ` +
        `(${(status.heapRatio * 100).toFixed(1)}%, shed #${
          status.shedCount
        }); ` +
        `dropped ${droppedMeshJobs} queued mesh jobs and ${droppedVoxelHistory} ` +
        `voxel history entries; deferred ${deferredJobs.length} light jobs ` +
        `(${deferredSeeds} seeds kept, ${freedLightPayloads} serialized payloads freed) ` +
        `to replay on the next flush`,
    );

    // Deferred light work is not a running job, so a waiter has nothing to
    // wait on when no batch is running; without this it would hang until the
    // next voxel edit.
    this.settleLightJobWaitersIfIdle();
  }

  private settleLightJobWaitersIfIdle() {
    if (this.lightJobQueue.length > 0 || this.activeLightBatch !== null) {
      return;
    }
    this.lightJobsCompleteResolvers.splice(0).forEach((resolve) => resolve());
  }

  private async dispatchMeshWorker(
    cx: number,
    cz: number,
    level: number,
    isPriority = false,
  ): Promise<{
    geometries: GeometryProtocol[];
    connectivity: number;
    outputBytes: number;
    sight?: SectionSight;
  } | null> {
    return this.dispatchMeshWorkerMeasured(cx, cz, level, {
      isRecordingStats: true,
      isPriority,
    });
  }

  private async dispatchMeshWorkerMeasured(
    cx: number,
    cz: number,
    level: number,
    options: { isRecordingStats: boolean; isPriority?: boolean },
  ): Promise<{
    geometries: GeometryProtocol[];
    connectivity: number;
    serializeMs: number;
    workerMs: number;
    inputBytes: number;
    outputBytes: number;
    sight?: SectionSight;
  } | null> {
    const serializeStart = performance.now();
    const centerChunk = this.getChunkByCoords(cx, cz);
    if (!centerChunk) {
      return null;
    }

    const { min, max, name } = centerChunk;
    const heightPerSubChunk = Math.floor(
      this.options.maxHeight / this.options.subChunks,
    );
    // Raised to the chunk's cull line while it is distant, so the level the
    // line runs through meshes only its upper part and the ones entirely under
    // it produce nothing at all.
    const floorY = this.chunkDetailFloor.get(name);
    const subChunkMin = [
      min[0],
      Math.max(heightPerSubChunk * level, floorY ?? 0),
      min[2],
    ];
    const subChunkMax = [max[0], heightPerSubChunk * (level + 1), max[2]];
    // The part under a cull line says nothing about itself: not known.
    const wantsSight =
      this.sightField !== null && subChunkMin[1] === heightPerSubChunk * level;

    if (
      subChunkMin[1] >= subChunkMax[1] ||
      (centerChunk.isReady &&
        this.registry.blocksById.get(0)?.isEmpty === true &&
        centerChunk.isAirRange(
          subChunkMin[1],
          subChunkMax[1],
          this.options.batchAirChecks,
        ))
    ) {
      // The WASM mesher returns exactly this for an all-air section. Avoid
      // serializing/copying nine full-height columns just to discover it.
      // Still apply the empty result through the ordinary generation path:
      // removing the last block must clear its old mesh and open visibility.
      return {
        geometries: [],
        connectivity: CONNECTIVITY_FULL,
        serializeMs: performance.now() - serializeStart,
        workerMs: 0,
        inputBytes: 0,
        outputBytes: 0,
        ...(wantsSight && { sight: OPEN_SIGHT }),
      };
    }

    // A reload can already be waiting when an edit queues a remesh. Check
    // before looking up the other eight columns or copying their buffers.
    if (this.chunkPipeline.isAwaitingData(name)) return null;

    const strategy = WorkerTransfer.getStrategy();
    const chunksData: unknown[] = [];
    const arrayBuffers: ArrayBuffer[] = [];
    const grid = centerChunk.options;
    let inputBytes = 0;

    // The worker reads the stencil x-fast, with the center at index 4.
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const chunk =
          dx === 0 && dz === 0
            ? centerChunk
            : this.getChunkByCoords(cx + dx, cz + dz);
        if (!chunk?.isReady) {
          chunksData.push(null);
          continue;
        }
        const [chunkData, chunkArrayBuffers] = chunk.serialize();
        // postMessage clones a shared object only once. Keep a column's
        // own dimensions if it arrived under a different configuration.
        const shape = chunkData.options;
        if (
          shape.size === grid.size &&
          shape.maxHeight === grid.maxHeight &&
          shape.subChunks === grid.subChunks &&
          shape.maxLightLevel === grid.maxLightLevel
        ) {
          chunkData.options = grid;
        }
        chunksData.push(chunkData);
        if (chunkArrayBuffers.length) arrayBuffers.push(...chunkArrayBuffers);
        inputBytes +=
          chunk.voxels.data.byteLength + chunk.lights.data.byteLength;
      }
    }

    const serializeMs = performance.now() - serializeStart;

    const data = {
      chunksData,
      options: meshJobOptions(this.options),
      ...(this.options.compactMeshTransfers && {
        compactMeshTransfers: this.options.compactMeshTransfers,
      }),
      ...(wantsSight && { wantsSight }),
      min: subChunkMin,
      max: subChunkMax,
    };

    const workerStart = performance.now();
    const meshWorkerPool = options.isPriority
      ? this.urgentMeshWorkerPool
      : this.meshWorkerPool;
    const workerResult = await new Promise<{
      geometries: GeometryProtocol[] | null;
      connectivity?: number;
      solids?: Uint32Array;
      footprint?: Uint32Array;
    } | null>((resolve) => {
      meshWorkerPool.addJob({
        message: data,
        buffers: arrayBuffers,
        timeoutMs: this.options.meshJobTimeoutMs,
        resolve,
      });
    });
    // A crashed or poisoned worker resolves without geometries; surface it
    // as a failed job so the pipeline retries on a healthy worker instead
    // of leaving the chunk permanently invisible.
    if (!workerResult || !workerResult.geometries) {
      return null;
    }
    const { geometries, solids, footprint } = workerResult;
    const workerMs = performance.now() - workerStart;
    const outputBytes = this.estimateGeometryProtocolBytes(geometries);

    if (options.isRecordingStats) {
      WorkerTransfer.recordSample({
        strategy,
        serializeMs,
        workerMs,
        totalMs: serializeMs + workerMs,
        inputBytes,
        outputBytes,
        at: Date.now(),
      });
    }

    if (this.chunkPipeline.isAwaitingData(name)) {
      return null;
    }

    return {
      geometries,
      connectivity: workerResult.connectivity ?? CONNECTIVITY_FULL,
      serializeMs,
      workerMs,
      inputBytes,
      outputBytes,
      ...(solids && footprint && { sight: { solids, footprint } }),
    };
  }

  private estimateGeometryProtocolBytes(
    geometries: GeometryProtocol[],
  ): number {
    let bytes = 0;
    for (const geometry of geometries) {
      const record = geometry as GeometryProtocol & {
        positions?: ArrayBufferView;
        indices?: ArrayBufferView;
        uvs?: ArrayBufferView;
        lights?: ArrayBufferView;
        normals?: ArrayBufferView;
        lightTwist?: ArrayBufferView;
      };
      for (const key of [
        "positions",
        "indices",
        "uvs",
        "lights",
        "normals",
        "lightTwist",
      ] as const) {
        const view = record[key];
        if (view?.buffer) {
          bytes += view.byteLength;
        }
      }
    }
    return bytes;
  }

  async benchmarkMeshTransfer(
    options: MeshTransferBenchmarkOptions,
  ): Promise<MeshTransferBenchmarkResult> {
    return runMeshTransferBenchmark(
      (cx, cz, level) =>
        this.dispatchMeshWorkerMeasured(cx, cz, level, {
          isRecordingStats: false,
        }),
      (cx, cz) => this.getChunkByCoords(cx, cz),
      options,
    );
  }

  /**
   * Meshes a box of voxels on its own, through the mesh workers and onto the
   * chunk materials, as it would mesh standing in the world: the same
   * geometry, light, regional tint and shader programs. Past the box's edges
   * everything reads as air, so cut ends show their end grain. Lights and
   * tints come from the world where the box stands (`origin`); a cell with no
   * loaded chunk reads as open sky.
   *
   * The meshes stay out of the sun's shadow passes: those are cached, and
   * would keep a moving box's shadow where they last drew it.
   */
  private voxelBoxWorkQueue: VoxelBoxWork | null = null;

  /** The voxel-box work every box shares, a budgeted slice per frame. */
  private get voxelBoxWork(): VoxelBoxWork {
    this.voxelBoxWorkQueue ??= new VoxelBoxWork({
      createDrain: (work) =>
        createBudgetedDrain(VOXEL_BOX_FRAME_BUDGET_MS, work),
      now: () => performance.now(),
      sliceGapMs: VOXEL_BOX_SLICE_GAP_MS,
    });
    return this.voxelBoxWorkQueue;
  }

  async meshVoxelBox(box: VoxelBoxInput): Promise<VoxelBoxMesh> {
    const startedAt = performance.now();
    const [sx, sy, sz] = box.size;
    if (box.voxels.length !== sx * sy * sz) {
      throw new Error(
        `meshVoxelBox: ${box.voxels.length} voxels for a ${sx}x${sy}x${sz} box`,
      );
    }
    const side = Math.max(sx, sz) + 2;
    const maxSide = maxVoxelBoxSide({
      positionUnits: this.chunkPositionUnits,
      positionBias: POSITION_BLOCK_BIAS,
    });
    if (side > maxSide) {
      throw new Error(
        `meshVoxelBox: a box ${side} blocks wide is past the ${maxSide} this world's vertices can hold`,
      );
    }

    const { maxHeight, subChunks, maxLightLevel } = this.options;
    const sectionHeight = Math.floor(maxHeight / subChunks);
    const bandHeight = Math.min(box.bandHeight ?? sectionHeight, sectionHeight);
    const [ox, oy, oz] = box.origin;
    const openSky = LightUtils.insertSunlight(0, maxLightLevel);
    const lightAt = (x: number, y: number, z: number) => {
      const wx = ox + x;
      const wy = oy + y;
      const wz = oz + z;
      if (wy < 0 || wy >= maxHeight) return openSky;
      const chunk = this.getChunkByPosition(wx, wy, wz);
      if (!chunk || !chunk.isReady) return openSky;
      return chunk.getRawLight(wx, wy, wz);
    };
    const pool = box.isUrgent ? this.urgentMeshWorkerPool : this.meshWorkerPool;

    const meshBand = (band: VoxelBoxBand) =>
      new Promise<GeometryProtocol[] | null>((resolve) => {
        const chunkData = {
          x: 0,
          z: 0,
          voxels: band.voxels.slice().buffer,
          lights: band.lights.slice().buffer,
          options: { size: band.side, maxHeight: band.height },
        };
        pool.addJob({
          message: {
            chunksData: [
              null,
              null,
              null,
              null,
              chunkData,
              null,
              null,
              null,
              null,
            ],
            options: meshJobOptions(this.options),
            min: [0, 1, 0],
            max: [band.side, band.height - 1, band.side],
            meshChunkSize: band.side,
          },
          buffers: [chunkData.voxels, chunkData.lights],
          timeoutMs: this.options.meshJobTimeoutMs,
          resolve: (
            result: { geometries?: GeometryProtocol[] | null } | null,
          ) => resolve(result?.geometries ?? null),
        });
      });

    const bands = voxelBoxBandRows({ rows: sy, bandHeight }).map(
      ({ firstRow, rows }) =>
        createVoxelBoxBand({ size: box.size, firstRow, rows }),
    );
    const fillUnits: (() => void)[] = [];
    for (const band of bands) {
      const columns = Math.max(
        1,
        Math.floor(VOXEL_BOX_UNIT_CELLS / (band.height * band.side)),
      );
      for (let fromColumn = 0; fromColumn < band.side; fromColumn += columns) {
        fillUnits.push(() =>
          fillVoxelBoxBand({
            band,
            size: box.size,
            voxels: box.voxels,
            lightAt,
            fromColumn,
            toColumn: fromColumn + columns,
          }),
        );
      }
    }
    const fill = await this.voxelBoxWork.run(fillUnits);

    const results = await Promise.all(
      bands.map(async (band) => {
        // A worker that died or trapped mid-job resolves empty; one retry
        // on a fresh worker, then the box fails loudly.
        const geometries = (await meshBand(band)) ?? (await meshBand(band));
        if (!geometries) {
          throw new Error(
            `meshVoxelBox: the mesh workers could not mesh rows ${band.firstRow}-${band.firstRow + band.rows - 1} of the box at ${box.origin.join(",")}`,
          );
        }
        return { band, geometries };
      }),
    );

    // The build runs as bounded units under the shared frame budget: every
    // piece of a mesher geometry is built on its own, a merge takes a bounded
    // run of a bucket's pieces, and the opaque wood fills its batch a piece
    // at a time.
    const group = new Group();
    group.name = "voxel-box";
    // The box draws on forks of its own: they carry the frame its greedy
    // faces read their texels through, so its textures ride it wherever the
    // caller moves or turns it.
    const texelFrame = new VoxelBoxTexelFrame(box.origin, group);
    const forks = new Map<ChunkMaterial, ChunkMaterial>();
    const ownMaterial = (material: ChunkMaterial) => {
      let fork = forks.get(material);
      if (!fork) {
        fork = forkVoxelBoxMaterial(material, texelFrame);
        forks.set(material, fork);
      }
      return fork;
    };
    const geometriesToDispose: BufferGeometry[] = [];
    // A box relit as it moves keeps meshes of its own: the opaque batch
    // holds its pieces where their light cannot be rewritten.
    const isArenaBucketed = this.options.regionArenas !== null && !box.isRelit;
    const opaqueMaterial = this.chunkRenderer.materials.get(
      SHARED_OPAQUE_MATERIAL_KEY,
    );
    type Piece = {
      protocol: GeometryProtocol;
      geometry: BufferGeometry | null;
    };
    const units: (() => void)[] = [];
    const opaquePieces: { piece: Piece; offset: Coords3 }[] = [];
    let opaqueVertices = 0;
    let opaqueIndices = 0;
    let triangles = 0;

    for (const { band, geometries } of results) {
      const offset: Coords3 = [-1, band.firstRow, -1];
      const tintOrigin: [number, number, number] = [
        ox + offset[0],
        oy + offset[1],
        oz + offset[2],
      ];
      const buckets = new Map<
        string,
        { material: ChunkMaterial; pieces: Piece[] }
      >();
      for (const geo of geometries) {
        const at = geo.at && geo.at.length ? geo.at : undefined;
        // A movable box outlives a terrain remesh. Keep its per-block
        // transmission when translucent shadows are enabled later.
        const terrain = this.getChunkMaterialBucket(
          geo.voxel,
          geo.faceName,
          at,
        );
        const blended = terrain === SHARED_BLENDED_MATERIAL_KEY;
        const key = blended ? String(geo.voxel) : terrain;
        // An isolated face draws a texture of its own for one voxel (a
        // display): it has no shared material for a box to borrow.
        const material = blended
          ? this.chunkRenderer.materials.get(key)
          : this.getBlockFaceMaterial(geo.voxel, geo.faceName, at);
        if (!material) continue;
        const bucket = buckets.get(key) ?? {
          material: ownMaterial(material),
          pieces: [],
        };
        for (const protocol of splitVoxelBoxGeometry({
          geometry: geo,
          maxTriangles: VOXEL_BOX_UNIT_TRIANGLES,
        })) {
          const piece: Piece = { protocol, geometry: null };
          bucket.pieces.push(piece);
          units.push(() => {
            piece.geometry = this.makeVoxelBoxGeometry(protocol, tintOrigin);
            triangles += (piece.geometry.getIndex()?.count ?? 0) / 3;
          });
        }
        buckets.set(key, bucket);
      }

      for (const [key, bucket] of buckets) {
        // The opaque wood rides one batch on the box's fork of the region
        // arenas' own material, so it draws with the shader program the
        // arenas compiled.
        if (
          isArenaBucketed &&
          key === SHARED_OPAQUE_MATERIAL_KEY &&
          opaqueMaterial
        ) {
          for (const piece of bucket.pieces) {
            opaquePieces.push({ piece, offset });
            opaqueVertices += piece.protocol.positions.length / 3;
            opaqueIndices += piece.protocol.indices.length;
          }
          continue;
        }
        let run: Piece[] = [];
        let runTriangles = 0;
        const flush = (pieces: Piece[]) =>
          units.push(() =>
            this.addVoxelBoxMesh({
              group,
              pieces: pieces.map((piece) => piece.geometry),
              key,
              material: bucket.material,
              voxels: new Set(pieces.map((piece) => piece.protocol.voxel)),
              offset,
              geometriesToDispose,
              rowsLabel: `rows ${band.firstRow}+`,
            }),
          );
        for (const piece of bucket.pieces) {
          const pieceTriangles = piece.protocol.indices.length / 3;
          if (
            run.length > 0 &&
            runTriangles + pieceTriangles > VOXEL_BOX_UNIT_TRIANGLES
          ) {
            flush(run);
            run = [];
            runTriangles = 0;
          }
          run.push(piece);
          runTriangles += pieceTriangles;
        }
        if (run.length > 0) flush(run);
      }
    }

    const batch: { mesh: BatchedMesh | null } = { mesh: null };
    if (opaquePieces.length > 0 && opaqueMaterial) {
      units.push(() => {
        const mesh = new BatchedMesh(
          opaquePieces.length,
          opaqueVertices,
          opaqueIndices,
          ownMaterial(opaqueMaterial),
        );
        mesh.frustumCulled = false;
        mesh.perObjectFrustumCulled = true;
        mesh.userData.isVoxelBox = true;
        group.add(mesh);
        batch.mesh = mesh;
      });
      const white = new Color(1, 1, 1);
      for (const { piece, offset } of opaquePieces) {
        units.push(() => {
          const geometry = piece.geometry;
          piece.geometry = null;
          if (!geometry || !batch.mesh) return;
          const instance = batch.mesh.addInstance(
            batch.mesh.addGeometry(geometry),
          );
          batch.mesh.setMatrixAt(
            instance,
            this.voxelBoxMatrix(geometry, offset),
          );
          batch.mesh.setColorAt(instance, white);
          geometry.dispose();
        });
      }
    }
    units.push(() => this.csmRenderer?.addShadowExclusion(group));

    const dispose = () => {
      this.csmRenderer?.removeShadowExclusion(group);
      group.removeFromParent();
      for (const geometry of geometriesToDispose) geometry.dispose();
      for (const child of group.children) {
        this.csmRenderer?.removeSkipShadowObject(child);
      }
      batch.mesh?.dispose();
      group.clear();
      for (const fork of forks.values()) fork.dispose();
    };

    let build: { mainThreadMs: number; maxSliceMs: number };
    try {
      build = await this.voxelBoxWork.run(units);
    } catch (error) {
      dispose();
      throw error;
    }

    return {
      group,
      triangles,
      bands: results.length,
      totalMs: performance.now() - startedAt,
      mainThreadMs: fill.mainThreadMs + build.mainThreadMs,
      maxSliceMs: Math.max(fill.maxSliceMs, build.maxSliceMs),
      dispose,
    };
  }

  /** Where a box's geometry sits in its group: quantized positions carry
   * their scale and bias. */
  private voxelBoxMatrix(geometry: BufferGeometry, offset: Coords3): Matrix4 {
    const matrix = new Matrix4();
    if (geometry.getAttribute("position").array instanceof Uint16Array) {
      return matrix
        .makeScale(
          1 / this.chunkPositionUnits,
          1 / this.chunkPositionUnits,
          1 / this.chunkPositionUnits,
        )
        .setPosition(
          offset[0] - POSITION_BLOCK_BIAS,
          offset[1] - POSITION_BLOCK_BIAS,
          offset[2] - POSITION_BLOCK_BIAS,
        );
    }
    return matrix.makeTranslation(offset[0], offset[1], offset[2]);
  }

  /** One run of a bucket's built pieces, merged into a mesh of the box. */
  private addVoxelBoxMesh({
    group,
    pieces,
    key,
    material,
    voxels,
    offset,
    geometriesToDispose,
    rowsLabel,
  }: {
    group: Group;
    pieces: (BufferGeometry | null)[];
    key: string;
    material: ChunkMaterial;
    voxels: Set<number>;
    offset: Coords3;
    geometriesToDispose: BufferGeometry[];
    rowsLabel: string;
  }): void {
    const parts = pieces.filter(
      (part): part is BufferGeometry => part !== null,
    );
    if (parts.length === 0) return;
    const merged =
      parts.length === 1 ? parts[0] : mergeGeometries(parts, false);
    if (parts.length > 1) {
      for (const part of parts) part.dispose();
    }
    if (!merged) {
      console.error(
        `meshVoxelBox: the ${key} geometries of ${rowsLabel} failed to merge and were dropped`,
      );
      return;
    }
    merged.computeBoundingSphere();
    geometriesToDispose.push(merged);
    const mesh = new Mesh(merged, material);
    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(this.voxelBoxMatrix(merged, offset));
    const voxel = voxels.size === 1 ? [...voxels][0] : undefined;
    mesh.userData = {
      isVoxelBox: true,
      materialBucket: key,
      voxel,
      isPlant: voxel !== undefined && this.isPlantVoxel(voxel),
      isTufts: key === SHARED_TUFTS_MATERIAL_KEY,
    };
    if (material.transparent) {
      this.configureTransparentChunkMesh(
        mesh,
        voxel ?? [...voxels][0],
        material,
      );
    }
    group.add(mesh);
  }

  /** A box's geometry, like a chunk's, tinted by where the box stands. */
  private makeVoxelBoxGeometry(
    geo: GeometryProtocol,
    tintOrigin: [number, number, number],
  ): BufferGeometry {
    const canonical = this.canonicalizeChunkGeometry(
      geo as MeshProtocol["geometries"][number],
    );
    const isQuantized = canonical.positions instanceof Uint16Array;
    const geometry = new BufferGeometry();
    geometry.setAttribute(
      "position",
      this.chunkPositionAttribute(canonical.positions, canonical.voxel),
    );
    geometry.setAttribute(
      "uv",
      new BufferAttribute(canonical.uvs, 2, isQuantized),
    );
    geometry.setAttribute("light", new BufferAttribute(canonical.lights, 1));
    geometry.setAttribute(
      "lightTwist",
      new BufferAttribute(
        canonical.lightTwist ??
          computeQuadLightTwist(canonical.lights, canonical.indices),
        4,
      ),
    );
    geometry.setAttribute(
      "biomeTint",
      biomeTintAttributeAt({
        positions: canonical.positions,
        lights: canonical.lights,
        origin: tintOrigin,
        positionUnits: isQuantized ? this.chunkPositionUnits : 1,
        positionBias: isQuantized ? POSITION_BLOCK_BIAS : 0,
        chunkSize: this.options.chunkSize,
        cornersAt: (cx, cz) => this.getChunkByCoords(cx, cz)?.biomeTints,
        waterCornersAt: (cx, cz) => this.getChunkByCoords(cx, cz)?.waterTints,
      }),
    );
    geometry.setIndex(new BufferAttribute(canonical.indices, 1));
    if (canonical.normals && canonical.normals.length > 0) {
      // Byte normals four-wide, as a chunk's (vertex-layout).
      geometry.setAttribute(
        "normal",
        isQuantized
          ? new BufferAttribute(
              padByteVectors(canonical.normals as Int8Array),
              BYTE_VECTOR_STRIDE,
              true,
            )
          : new BufferAttribute(canonical.normals, 3),
      );
    } else {
      computeFlatNormals(geometry, canonical.positions);
    }
    return geometry;
  }

  private obsoleteStreamMesh(key: string, generation: number) {
    return (
      this.options.streamCorridor?.betweenFrames &&
      this.options.clientOnlyMeshing &&
      !this.meshPipeline.isCurrentGeneration(key, generation)
    );
  }

  private applyMeshResult(
    cx: number,
    cz: number,
    level: number,
    geometries: GeometryProtocol[],
    connectivity: number,
    generation?: number,
    upload?: Pick<
      PendingMeshResult,
      "outputBytes" | "waitedForBytes" | "heldAt" | "sight"
    >,
    canHold = true,
  ) {
    // A direct meshChunkLocally call may finish across a world switch.
    if (this.isDisposed) return;
    const key = MeshPipeline.makeKey(cx, cz, level);
    // The section keeps its old mesh (and its job stays in flight, so it is
    // not dispatched again) until no neighbour it was meshed against is
    // missing its geometry; see BorderSwapHold.
    if (
      canHold &&
      generation !== undefined &&
      this.options.borderSwapHoldMs > 0 &&
      this.meshPipeline.hasDisplayed(key) &&
      // A valid result can go stale in the upload queue. Let completion
      // release its reservation now, even if a neighbour is still missing.
      !this.obsoleteStreamMesh(key, generation) &&
      this.hasUndrawnNeighbor(cx, cz)
    ) {
      this.borderSwapHold.hold({
        cx,
        cz,
        level,
        geometries,
        connectivity,
        generation,
        // Several neighbours can finish in different frames. Renewing the
        // hold on each release can outlive the original job's watchdog.
        heldAt: this.budgetBorderUploads()
          ? upload?.heldAt ?? performance.now()
          : performance.now(),
        outputBytes: upload?.outputBytes,
        waitedForBytes: upload?.waitedForBytes,
        sight: upload?.sight,
      });
      return;
    }
    const wasDrawn = this.isChunkDrawn(cx, cz);
    const accepted =
      generation === undefined ||
      this.meshPipeline.onJobComplete(key, generation);
    if (generation !== undefined && !accepted) {
      // A queued upload or held border may have outlived the last dirty
      // pass. Only now can that pass reserve the replacement job.
      if (this.meshPipeline.shouldStartJob(key)) {
        this.scheduleDirtyChunkProcessing();
      }
      return;
    }

    const mesh: MeshProtocol = {
      level,
      geometries,
      connectivity,
    };

    this.buildChunkMesh(cx, cz, mesh, upload?.outputBytes, upload?.sight);

    if (!wasDrawn && this.isChunkDrawn(cx, cz)) {
      this.releaseBorderSwaps(cx, cz);
    }

    const chunk = this.getChunkByCoords(cx, cz);
    if (chunk) {
      const meshes = chunk.meshes.get(level) || [];
      this.emitChunkEvent("chunk-mesh-updated", {
        chunk,
        coords: [cx, cz],
        level,
        meshes,
        reason: "voxel",
      });

      this.emitChunkEvent("chunk-updated", {
        chunk,
        coords: [cx, cz],
        allMeshes: chunk.meshes,
        reason: "voxel",
      });
    }
  }

  async meshChunkLocally(
    cx: number,
    cz: number,
    level: number,
    generation?: number,
    isPriority = false,
  ) {
    const result = await this.dispatchMeshWorker(cx, cz, level, isPriority);
    if (!result) {
      // A bailed worker (missing neighbors, mid-load chunk, shed queue) must
      // release the generation it reserved, or single-flight dispatch will
      // refuse every future mesh of this level and the chunk stays invisible
      // for the rest of the session.
      if (generation !== undefined) {
        this.meshPipeline.failJob(
          MeshPipeline.makeKey(cx, cz, level),
          generation,
        );
      }
      return;
    }
    this.applyMeshResult(
      cx,
      cz,
      level,
      result.geometries,
      result.connectivity,
      generation,
      result,
    );
  }

  /**
   * Apply a texture to a face or faces of a block. This will automatically load the image from the source
   * and draw it onto the block's texture atlas.
   *
   * An isolated face, whose pixels belong to a voxel, takes this as its
   * default — what the face looks like where there is no voxel to ask, which
   * is every display mesh: a held block, a drop, an inventory thumbnail.
   * {@link applyBlockTextureAt} still overrides it per voxel.
   *
   * @deprecated When applying the same texture to multiple faces, use texture groups instead
   * for better atlas efficiency. Define texture_group on the server-side block faces and use
   * {@link applyTextureGroup} or {@link applyTextureGroups} on the client.
   *
   * @param idOrName The ID or name of the block.
   * @param faceNames The face names to apply the texture to.
   * @param source The source of the texture.
   */
  applyBlockTexture(
    idOrName: number | string,
    faceNames: string | string[],
    source: string | Color | HTMLImageElement | Texture,
  ) {
    this.checkIsRegistryLoaded("apply block texture");

    const block = this.getBlockOf(idOrName);

    const blockFaces = this.getBlockFacesByFaceNames(block.id, faceNames, true);
    if (!blockFaces || blockFaces.length === 0) {
      return;
    }

    const now = new Date();
    blockFaces.forEach((face) => {
      const id = `${face.name}::${block.id}`;
      this.textureLoaderLastMap[id] = now;
    });

    // If it is a string, load the image.
    if (typeof source === "string") {
      this.loader.loadImage(source).then((data) => {
        const filteredFaces = blockFaces.filter((face) => {
          const id = `${face.name}::${block.id}`;
          return this.textureLoaderLastMap[id] === now;
        });
        this.applyBlockTexture(
          idOrName,
          filteredFaces.map((f) => f.name),
          data,
        );
      });
      return;
    }

    const data = source;

    blockFaces.forEach((face) => {
      const mat = this.getBlockFaceMaterial(block.id, face.name);

      if (isOwnTextureFace(face)) {
        setOwnFaceTexture(mat, makeOwnFaceTexture(data));
        this.fallbackOwnFaceKeys.delete(
          makeChunkMaterialKey(this, block.id, face.name),
        );
        if (face.isolated) {
          this.dressUnknownIsolatedFaces(block.id, face.name, data);
        }
        return;
      }

      // Otherwise, we need to draw the image onto the texture atlas.
      const atlas = mat.map as AtlasTexture;
      atlas.drawImageToRange(face.range, data);

      // Update the texture with the new image
      mat.map.needsUpdate = true;
    });

    this.noteBlockTextureWritten();
  }

  /**
   * A texture of a surface's own that shows `source`'s picture. A source
   * texture is never handed over as-is: whoever paints over the result
   * disposes what it replaces, and that must never reach a texture that
   * another material — a face default, the shared unknown — still wears.
   */
  private mintFaceTextureFrom(source: Color | HTMLImageElement | Texture) {
    if (ThreeUtils.isTexture(source)) {
      return source.image
        ? makeOwnFaceTexture(source.image as HTMLImageElement)
        : source;
    }
    return makeOwnFaceTexture(source);
  }

  /**
   * The face's default just landed: every voxel of this face still on the
   * unknown checker (its chunk meshed before the registry's textures did)
   * puts the default on now, instead of waiting for a paint that may be a
   * long way off or never coming.
   */
  private dressUnknownIsolatedFaces(
    blockId: number,
    faceName: string,
    source: Color | HTMLImageElement | Texture,
  ) {
    for (const { entry } of this.isolatedFaces.entriesForFace(
      blockId,
      faceName,
      "unknown",
    )) {
      setOwnFaceTexture(entry.material, this.mintFaceTextureFrom(source));
      entry.state = "default";
    }
  }

  getIsolatedBlockMaterialAt(
    voxel: Coords3,
    faceName: string,
    defaultDimension?: number,
  ) {
    const block = this.getBlockAt(...voxel);
    return this.getOrCreateIsolatedBlockMaterial(
      block.id,
      voxel,
      faceName,
      defaultDimension,
    );
  }

  /**
   * The material a voxel's isolated face wears before its own content is
   * painted onto it — the moment between the chunk meshing and the block
   * entity's paint, or for good if that paint never comes.
   *
   * It starts as the face's default (the block's own art: a panel's blank
   * paper, a screen's dark glass), so an unpainted face reads as an empty
   * one. Only when the default itself has not been painted yet — chunk
   * meshing can run while the registry is still setting up — does it fall
   * back to the magenta-and-black unknown checker.
   */
  private getOrCreateIsolatedBlockMaterial(
    blockId: number,
    position: Coords3,
    faceName: string,
    defaultDimension?: number,
  ) {
    const unknown = AtlasTexture.makeUnknownTexture(
      defaultDimension ?? this.options.textureUnitDimension,
    );
    const defaultMap = this.getBlockFaceMaterial(blockId, faceName)?.map;
    // A texture of its own, sharing only the default's image: the painter
    // that replaces it disposes what it replaces, and that must never be
    // the default itself.
    const hasDefault =
      !!defaultMap && defaultMap !== unknown && !!defaultMap.image;
    const seed = hasDefault ? this.mintFaceTextureFrom(defaultMap) : unknown;
    return this.paintIsolatedFace(
      blockId,
      faceName,
      seed,
      position,
      hasDefault ? "default" : "unknown",
    );
  }

  applyBlockTextureAt(
    idOrName: number | string,
    faceName: string,
    source: string | Color | HTMLImageElement | Texture,
    voxel: Coords3,
  ) {
    return this.paintIsolatedFace(idOrName, faceName, source, voxel, "painted");
  }

  /**
   * The one face `faceName` stands for. A face called exactly that comes
   * first: every name also reads as a pattern, and `pz` alone would find a
   * `trim-pz` on the same block as well.
   */
  private findIsolatedFace(block: Block, faceName: string) {
    const all = this.getAllBlockFaces(block);
    const exact = all.filter((face) => face.name === faceName);
    const found =
      exact.length > 0
        ? exact
        : this.getBlockFacesByFaceNames(block.id, faceName);
    if (found.length === 1) return found[0];

    const names = found.length > 0 ? found : all;
    const list = formatSuggestion(
      [],
      names.map((face) => face.name),
    );
    throw new Error(
      found.length === 0
        ? `Block "${block.name}" has no face "${faceName}".${list}`
        : `"${faceName}" stands for ${found.length} faces of block "${block.name}", and an isolated texture goes on one: give the full name of a face no other shares.${list}`,
    );
  }

  /**
   * The one place a voxel's isolated-face material is made or repainted,
   * so the ledger behind the texture census always knows what it wears.
   */
  private paintIsolatedFace(
    idOrName: number | string,
    faceName: string,
    source: string | Color | HTMLImageElement | Texture,
    voxel: Coords3,
    state: SurfaceState,
  ) {
    const block = this.getBlockOf(idOrName);
    const face = this.findIsolatedFace(block, faceName);
    if (!face.isolated) {
      throw new Error(
        `Cannot apply isolated texture to face "${face.name}" on block "${block.name}" because it is not isolated.`,
      );
    }

    const mat = this.getBlockFaceMaterial(block.id, face.name, voxel);
    let isolatedMat = mat;
    if (!isolatedMat) {
      isolatedMat = makeChunkMaterial(this);
      if (!isMainThreadSortedBlock(block)) {
        isolatedMat.positionUnits = this.chunkPositionUnits;
        isolatedMat.userData.isQuantized = true;
      }
    }

    if (typeof source === "string") {
      this.loader.loadImage(source).then((image) => {
        setOwnFaceTexture(isolatedMat, makeOwnFaceTexture(image));
      });
    } else {
      setOwnFaceTexture(isolatedMat, makeOwnFaceTexture(source));
    }

    isolatedMat.side = block.isSeeThrough ? DoubleSide : FrontSide;
    isolatedMat.transparent = block.isSeeThrough;

    const key = makeChunkMaterialKey(this, block.id, face.name, voxel);
    if (!mat) {
      this.chunkRenderer.materials.set(key, isolatedMat);
    }
    this.isolatedFaces.note(
      key,
      {
        blockId: block.id,
        faceName: face.name,
        voxel: [voxel[0], voxel[1], voxel[2]],
        material: isolatedMat,
      },
      state,
      performance.now(),
    );

    return isolatedMat;
  }

  /**
   * What every block surface is wearing right now: atlas slots, own-texture
   * face defaults, and every voxel's isolated face, with the ones not yet
   * in their own art listed worst first. The harness asserts on this after
   * a load; a human would otherwise be hunting the scene for magenta.
   */
  textureCensus(): TextureCensus {
    const unknown = AtlasTexture.makeUnknownTexture(
      this.options.textureUnitDimension,
    );
    const atlasSlots = emptyTally();
    const ownFaces = emptyTally();
    const isolatedFaces = emptyTally();
    const unpainted: UnpaintedSurface[] = [];
    const seenAtlasRanges = new Set<string>();

    for (const block of this.registry.blocksById.values()) {
      // An empty block (air, a chest drawn by its own model) is never
      // meshed, so its slots are never sampled and cannot show anything.
      if (block.isEmpty) continue;
      for (const face of everyFaceOf(block)) {
        const surface = {
          blockId: block.id,
          blockName: block.name,
          faceName: face.name,
          textureGroup: face.textureGroup ?? null,
        };

        if (isOwnTextureFace(face)) {
          const mat = this.getBlockFaceMaterial(block.id, face.name);
          const state: SurfaceState = !mat?.map
            ? "unknown"
            : mat.map === unknown
              ? "unknown"
              : this.fallbackOwnFaceKeys.has(
                    makeChunkMaterialKey(this, block.id, face.name),
                  )
                ? "fallback"
                : "painted";
          tallyState(ownFaces, state);
          if (state !== "painted") {
            unpainted.push({ kind: "own-face", state, ...surface });
          }
          continue;
        }

        const mat = this.getBlockFaceMaterial(block.id);
        const atlas = mat?.map instanceof AtlasTexture ? mat.map : null;
        if (!atlas) continue;
        // Faces sharing a group share one slot; count the slot once.
        const rangeKey = `${face.range.startU}|${face.range.startV}`;
        const isFirstSight = !seenAtlasRanges.has(rangeKey);
        seenAtlasRanges.add(rangeKey);
        const state: SurfaceState = !atlas.isRangePainted(face.range)
          ? "unknown"
          : atlas.isRangeFallback(face.range)
            ? "fallback"
            : "painted";
        if (isFirstSight) tallyState(atlasSlots, state);
        if (state !== "painted") {
          unpainted.push({ kind: "atlas-slot", state, ...surface });
        }
      }
    }

    const now = performance.now();
    for (const { entry } of this.isolatedFaces.entries()) {
      tallyState(isolatedFaces, entry.state);
      if (entry.state === "painted") continue;
      const block = this.getBlockByIdSafe(entry.blockId);
      const face = block?.faces.find((f) => f.name === entry.faceName);
      unpainted.push({
        kind: "isolated-face",
        state: entry.state,
        blockId: entry.blockId,
        blockName: block?.name ?? `#${entry.blockId}`,
        faceName: entry.faceName,
        textureGroup: face?.textureGroup ?? null,
        voxel: entry.voxel,
        ageMs: Math.round(now - entry.createdAt),
      });
    }

    return {
      atlasSlots,
      ownFaces,
      isolatedFaces,
      unpainted: sortUnpainted(unpainted),
    };
  }

  /**
   * Dress every surface still on the unknown checker: an isolated face in
   * its default if that has landed, everything else in
   * `options.unpaintedFallbackColor`. The census keeps reporting them as
   * `fallback`, so a stage made presentable this way does not pass for a
   * finished one.
   */
  fillUnpaintedSurfaces(options: { color?: string } = {}): TextureFillResult {
    const colorHex = options.color ?? this.options.unpaintedFallbackColor;
    const color = new Color(colorHex);
    const unknown = AtlasTexture.makeUnknownTexture(
      this.options.textureUnitDimension,
    );
    const filled = { atlasSlots: 0, ownFaces: 0, isolatedFaces: 0 };
    const filledRanges = new Set<string>();

    for (const block of this.registry.blocksById.values()) {
      if (block.isEmpty) continue;
      for (const face of everyFaceOf(block)) {
        if (isOwnTextureFace(face)) {
          const mat = this.getBlockFaceMaterial(block.id, face.name);
          if (!mat || (mat.map && mat.map !== unknown)) continue;
          setOwnFaceTexture(mat, makeOwnFaceTexture(color));
          this.fallbackOwnFaceKeys.add(
            makeChunkMaterialKey(this, block.id, face.name),
          );
          filled.ownFaces += 1;
          continue;
        }
        const mat = this.getBlockFaceMaterial(block.id);
        const atlas = mat?.map instanceof AtlasTexture ? mat.map : null;
        if (!atlas || atlas.isRangePainted(face.range)) continue;
        const rangeKey = `${face.range.startU}|${face.range.startV}`;
        if (filledRanges.has(rangeKey)) continue;
        filledRanges.add(rangeKey);
        atlas.fillRangeAsFallback(face.range, color);
        filled.atlasSlots += 1;
      }
    }

    for (const { entry } of this.isolatedFaces.entries()) {
      if (entry.state !== "unknown") continue;
      const defaultMap = this.getBlockFaceMaterial(
        entry.blockId,
        entry.faceName,
      )?.map;
      const hasDefault =
        !!defaultMap && defaultMap !== unknown && !!defaultMap.image;
      setOwnFaceTexture(
        entry.material,
        hasDefault
          ? this.mintFaceTextureFrom(defaultMap)
          : makeOwnFaceTexture(color),
      );
      entry.state = hasDefault ? "default" : "fallback";
      filled.isolatedFaces += 1;
    }

    if (filled.atlasSlots + filled.ownFaces + filled.isolatedFaces > 0) {
      this.noteBlockTextureWritten();
    }

    return { color: colorHex, filled };
  }

  /**
   * Apply multiple block textures at once. See {@link applyBlockTexture} for more information.
   *
   * @deprecated When applying the same texture to multiple faces, use texture groups instead
   * for better atlas efficiency. Define texture_group on the server-side block faces and use
   * {@link applyTextureGroup} or {@link applyTextureGroups} on the client.
   *
   * @param data The data to apply the block textures.
   * @returns A promise that resolves when all the textures are applied.
   */
  async applyBlockTextures(
    data: {
      idOrName: number | string;
      faceNames: string | string[];
      source: string | Color;
    }[],
  ) {
    return Promise.all(
      data.map(({ idOrName, faceNames, source }) =>
        this.applyBlockTexture(idOrName, faceNames, source),
      ),
    );
  }

  async applyTextureGroup(
    groupName: string,
    source: string | Color | HTMLImageElement | Texture,
  ) {
    await this.applyTextureGroups([{ groupName, source }]);
  }

  async applyTextureGroups(
    data: {
      groupName: string;
      source: string | Color | HTMLImageElement | Texture;
    }[],
  ) {
    if (data.length === 0) return [];
    this.checkIsRegistryLoaded("apply texture group");

    // One registry walk for the whole batch, including sources that still
    // need to load. Only the first shared face names the atlas draw. Keep
    // every own-texture face, including each isolated face's default.
    const groups = new Map<string, TextureGroupFaces>();
    for (const { groupName } of data) groups.set(groupName, { own: [] });
    for (const [blockId, block] of this.registry.blocksById) {
      for (const face of everyFaceOf(block)) {
        if (face.textureGroup == null) continue;
        const group = groups.get(face.textureGroup);
        if (!group) continue;
        if (isOwnTextureFace(face)) group.own.push({ blockId, face });
        else group.shared ??= { blockId, face };
      }
    }

    // Paint in request order, including repeated groups. A URL waits only
    // for its own image, so direct sources are still applied synchronously.
    return Promise.all(
      data.map(({ groupName, source }) =>
        this.paintTextureGroup(groupName, source, groups.get(groupName)),
      ),
    );
  }

  private async paintTextureGroup(
    groupName: string,
    source: string | Color | HTMLImageElement | Texture,
    group: TextureGroupFaces | undefined,
  ) {
    if (!group || (!group.shared && group.own.length === 0)) {
      console.warn(`No faces found with texture group "${groupName}"`);
      return;
    }

    if (typeof source === "string") {
      source = await this.loader.loadImage(source);
    }

    const { shared: sharedEntry, own } = group;
    if (sharedEntry) {
      const mat = this.getBlockFaceMaterial(
        sharedEntry.blockId,
        sharedEntry.face.name,
      );

      if (mat) {
        const atlas = mat.map as AtlasTexture;
        atlas.drawImageToRange(sharedEntry.face.range, source);
        mat.map.needsUpdate = true;
      } else {
        console.warn(
          `No material found for texture group "${groupName}" (block ${sharedEntry.blockId}, face ${sharedEntry.face.name})`,
        );
      }
    }

    for (const { blockId, face } of own) {
      const ownMat = this.getBlockFaceMaterial(blockId, face.name);
      if (!ownMat) {
        console.warn(
          `No material found for texture group "${groupName}" (block ${blockId}, face ${face.name})`,
        );
        continue;
      }
      setOwnFaceTexture(ownMat, makeOwnFaceTexture(source));
      this.fallbackOwnFaceKeys.delete(
        makeChunkMaterialKey(this, blockId, face.name),
      );
      if (face.isolated) {
        this.dressUnknownIsolatedFaces(blockId, face.name, source);
      }
    }

    this.noteBlockTextureWritten();
  }

  /**
   * Apply a set of keyframes to a block. This will load the keyframes from the sources and start the animation
   * to play the keyframes on the block's texture atlas.
   *
   * @param idOrName The ID or name of the block.
   * @param faceNames The face name or names to apply the texture to.
   * @param keyframes The keyframes to apply to the texture.
   * @param fadeFrames The number of frames to fade between each keyframe.
   */
  async applyBlockFrames(
    idOrName: number | string,
    faceNames: string | string[],
    keyframes: [number, string | Color | HTMLImageElement][],
    fadeFrames = 0,
  ) {
    this.checkIsRegistryLoaded("apply block animation");

    const block = this.getBlockOf(idOrName);

    const realKeyframes = [];

    // Convert string sources to images.
    for (const [duration, source] of keyframes) {
      if (typeof source === "string") {
        realKeyframes.push([duration, await this.loader.loadImage(source)]);
        continue;
      }

      realKeyframes.push([duration, source]);
    }

    const blockFaces = this.getBlockFacesByFaceNames(block.id, faceNames);
    if (!blockFaces) {
      throw new Error(
        `Face(s) "${faceNames}" does not exist on block "${block.name}"`,
      );
    }

    blockFaces.forEach((face) => {
      const mat = this.getBlockFaceMaterial(block.id, face.name);

      // If the block's material is not set up to an atlas texture, we need to set it up.
      if (!(mat.map instanceof AtlasTexture)) {
        const image = mat.map.image as HTMLCanvasElement | HTMLImageElement;

        if (image && image.width) {
          const atlas = new AtlasTexture(1, image.width);
          atlas.drawImageToRange(face.range, image);

          mat.map.dispose();
          mat.map = atlas;
        } else {
          throw new Error(
            `Cannot animate face "${face.name}" on block "${block.name}" because it does not have a texture.`,
          );
        }
      }

      // Register the animation. Its frames follow the shared shader clock,
      // so every client shows the same frame at the same moment.
      const atlas = mat.map as AtlasTexture;
      atlas.animationClock = () => this.shaderClock.seconds;
      atlas.registerAnimation(
        face.range,
        realKeyframes,
        fadeFrames,
        this.options.blockAnimationCacheBytes,
      );
      this.animatedAtlasTextures.add(atlas);
    });

    this.noteBlockTextureWritten();
  }

  /**
   * Apply a GIF animation to a block. This will load the GIF from the source and start the animation
   * using {@link applyBlockFrames} internally.
   *
   * @param idOrName The ID or name of the block.
   * @param faceNames The face name or names to apply the texture to.
   * @param source The source of the GIF. Note that this must be a GIF file ending with `.gif`.
   * @param interval The interval between each frame of the GIF in milliseconds. Defaults to `66.666667ms`.
   */
  async applyBlockGif(
    idOrName: string,
    faceNames: string[] | string,
    source: string,
    interval = 66.666667,
  ) {
    this.checkIsRegistryLoaded("apply GIF animation");

    if (!source.endsWith(".gif")) {
      console.warn(
        "There's a chance that this file isn't a GIF as it doesn't end with .gif",
      );
    }

    // Load the keyframes from this GIF.
    const images = await this.loader.loadGifImages(source);

    const keyframes = images.map(
      (image) => [interval, image] as [number, HTMLImageElement],
    );

    await this.applyBlockFrames(idOrName, faceNames, keyframes);
  }

  /**
   * Apply a resolution to a block. This will set the resolution of the block's texture atlas.
   * Keep in mind that this face or faces must be independent.
   *
   * @param idOrName The ID or name of the block.
   * @param faceNames The face name or names to apply the resolution to.
   * @param resolution The resolution to apply to the block, in pixels.
   */
  async setResolutionOf(
    idOrName: number | string,
    faceNames: string | string[],
    resolution:
      | number
      | {
          x: number;
          y: number;
        },
  ) {
    this.checkIsRegistryLoaded("apply resolution");

    const block = this.getBlockOf(idOrName);

    faceNames = Array.isArray(faceNames) ? faceNames : [faceNames];

    const blockFaces = this.getBlockFacesByFaceNames(block.id, faceNames);
    if (!blockFaces) {
      throw new Error(
        `Face(s) "${faceNames.join(", ")}" does not exist on block "${
          block.name
        }"`,
      );
    }

    for (const face of blockFaces) {
      if (!face.independent) {
        throw new Error(
          `Cannot apply resolution to face "${face.name}" on block "${block.name}" because it is not independent.`,
        );
      }

      const mat = this.getBlockFaceMaterial(block.id, face.name);
      const canvas = (mat.map.image ?? mat.map.source.data) as
        | HTMLCanvasElement
        | HTMLImageElement;

      // Wait for the image to load.
      if (canvas instanceof HTMLImageElement) {
        await new Promise<void>((resolve) => {
          if (canvas.complete) {
            resolve();
            return;
          }

          canvas.onload = () => {
            resolve();
          };
        });
      }

      if (!canvas) {
        throw new Error(
          `Cannot apply resolution to face "${face.name}" on block "${block.name}" because it does not have or has not loaded a texture.`,
        );
      }

      const { width, height } = canvas;

      const newCanvas = document.createElement("canvas");

      const newXResolution =
        typeof resolution === "number" ? resolution : resolution.x;
      const newYResolution =
        typeof resolution === "number" ? resolution : resolution.y;

      newCanvas.width = newXResolution;
      newCanvas.height = newYResolution;

      const newCtx = newCanvas.getContext("2d");
      newCtx.drawImage(
        canvas,
        0,
        0,
        width,
        height,
        0,
        0,
        newXResolution,
        newYResolution,
      );

      // Update the texture with the new image
      mat.map.image = newCanvas;
      mat.map.needsUpdate = true;
      mat.needsUpdate = true;
    }
  }

  getBlockFacesByFaceNames(
    id: number,
    faceNames: string | string[] | RegExp,
    warnUnknown = false,
  ) {
    const block = this.getBlockOf(id);
    const allFaces = this.getAllBlockFaces(block);

    // Check for '*' wildcard to return all faces
    if (faceNames === "*") {
      return allFaces;
    }

    const allAvailableFaceNames = allFaces.map((f) => f.name);
    const uniqueFaceNames = [...new Set(allAvailableFaceNames)];

    const faceNameArray = Array.isArray(faceNames) ? faceNames : [faceNames];

    if (warnUnknown) {
      for (const fn of faceNameArray) {
        if (fn instanceof RegExp) continue;
        const regex = new RegExp(fn);
        const hasMatch = uniqueFaceNames.some((name) => regex.test(name));
        if (!hasMatch) {
          const suggestions = findSimilar(fn, uniqueFaceNames);
          const suggestionText = formatSuggestion(suggestions, uniqueFaceNames);
          console.warn(
            `[Voxelize] Face "${fn}" not found on block "${block.name}".${suggestionText}`,
          );
        }
      }
    }

    return allFaces.filter((face) => {
      if (typeof faceNames === "string" || faceNames instanceof RegExp) {
        return new RegExp(faceNames).test(face.name);
      } else if (Array.isArray(faceNames)) {
        return faceNames.some((fn) => new RegExp(fn).test(face.name));
      }
      return false;
    });
  }

  private getAllBlockFaces(block: Block): Block["faces"] {
    const result = [...block.faces];
    const existingNames = new Set(block.faces.map((f) => f.name));

    if (block.dynamicPatterns) {
      for (const pattern of block.dynamicPatterns) {
        for (const part of pattern.parts) {
          for (const face of part.faces) {
            if (!existingNames.has(face.name)) {
              result.push(face);
              existingNames.add(face.name);
            }
          }
        }
      }
    }

    return result;
  }

  /**
   * Get a chunk by its name.
   *
   * @param name The name of the chunk to get.
   * @returns The chunk with the given name, or undefined if it does not exist.
   */
  getChunkByName(name: string) {
    this.checkIsInitialized("get chunk by name", false);
    return this.chunkPipeline.getLoadedChunk(name);
  }

  /**
   * Get a chunk by its 2D coordinates.
   *
   * @param cx The x coordinate of the chunk.
   * @param cz The z coordinate of the chunk.
   * @returns The chunk at the given coordinates, or undefined if it does not exist.
   */
  getChunkByCoords(cx: number, cz: number) {
    this.checkIsInitialized("get chunk by coords", false);
    // One-entry memo keyed on the pipeline's loaded generation. Voxel reads
    // arrive in runs against the same chunk (a water column walk, a raycast,
    // a light sample and its neighbours), and each one used to build a
    // fresh "cx|cz" string to hash. The generation bumps whenever a chunk
    // loads or unloads, so a memoized chunk can never outlive its stage.
    const memo = this.loadedChunkMemo;
    const generation = this.chunkPipeline.loadedGeneration;
    if (memo.cx === cx && memo.cz === cz && memo.generation === generation) {
      return memo.chunk;
    }
    const chunk = this.options.indexedChunkLookups
      ? this.chunkPipeline.getLoadedByCoords(cx, cz)
      : this.getChunkByName(`${cx}|${cz}`);
    memo.cx = cx;
    memo.cz = cz;
    memo.generation = generation;
    memo.chunk = chunk;
    return chunk;
  }

  /**
   * Get a chunk that contains a given position.
   *
   * @param px The x coordinate of the position.
   * @param py The y coordinate of the position.
   * @param pz The z coordinate of the position.
   * @returns The chunk that contains the position at the given position, or undefined if it does not exist.
   */
  getChunkByPosition(px: number, py: number, pz: number) {
    this.checkIsInitialized("get chunk by position", false);
    // Same floor-of-scaled math as ChunkUtils.mapVoxelToChunk, without the
    // three intermediate arrays it allocated per call: this sits under every
    // getBlockAt / light read, the client's hottest path while submerged.
    const scale = 1 / this.options.chunkSize;
    return this.getChunkByCoords(
      Math.floor((px | 0) * scale),
      Math.floor((pz | 0) * scale),
    );
  }

  /**
   * Get a voxel by a 3D world position.
   *
   * @param px The x coordinate of the position.
   * @param py The y coordinate of the position.
   * @param pz The z coordinate of the position.
   * @returns The voxel at the given position, or 0 if it does not exist.
   */
  getVoxelAt(px: number, py: number, pz: number) {
    this.checkIsInitialized("get voxel", false);
    const chunk = this.getChunkByPosition(px, py, pz);
    if (chunk === undefined) return 0;
    return chunk.getVoxel(px, py, pz);
  }

  /**
   * The whole packed voxel word at a 3D world position — id, rotation,
   * stage and waterlogging together — or 0 where no chunk is loaded. For
   * callers that compare voxel states as a unit; `getVoxelAt` and its
   * siblings unpack one field each.
   */
  getRawVoxelAt(px: number, py: number, pz: number) {
    this.checkIsInitialized("get raw voxel", false);
    const chunk = this.getChunkByPosition(px, py, pz);
    if (chunk === undefined) return 0;
    return chunk.getRawValue(px, py, pz);
  }

  setVoxelAt(px: number, py: number, pz: number, voxel: number) {
    this.checkIsInitialized("set voxel", false);
    const chunk = this.getChunkByPosition(px, py, pz);
    if (chunk === undefined) return;

    const oldVoxel = chunk.getVoxel(px, py, pz);
    chunk.setVoxel(px, py, pz, voxel);

    if (oldVoxel !== voxel) this.trackChunkAt(px, py, pz);
  }

  /**
   * Get a voxel rotation by a 3D world position.
   *
   * @param px The x coordinate of the position.
   * @param py The y coordinate of the position.
   * @param pz The z coordinate of the position.
   * @returns The voxel rotation at the given position, or the default rotation if it does not exist.
   */
  getVoxelRotationAt(px: number, py: number, pz: number) {
    this.checkIsInitialized("get voxel rotation", false);
    const chunk = this.getChunkByPosition(px, py, pz);
    if (chunk === undefined) return new BlockRotation();
    if (
      this.getBlockByIdSafe(chunk.getVoxel(px, py, pz))?.rotationBitsAreState
    ) {
      return new BlockRotation();
    }
    return chunk.getVoxelRotation(px, py, pz);
  }

  /**
   * The rotation a block rule naming a `rotation` compares against at a 3D
   * world position: the voxel's raw bits 16-23 decoded as a rotation, even
   * for a block whose rotation bits are state, where
   * {@link getVoxelRotationAt} reads the identity. The server and the mesher
   * match rules against these bits, so a block can choose its dynamic parts
   * (drawn shape, collision boxes, passability, light) by state kept there.
   * Never use it to turn boxes or faces.
   *
   * @param px The x coordinate of the position.
   * @param py The y coordinate of the position.
   * @param pz The z coordinate of the position.
   * @returns The rotation the voxel's bits spell, or the default rotation if no chunk holds it.
   *
   * @example
   * ```ts
   * // A turf keeping its elevation band (0-3) as the y-rotation segment.
   * const [, band] = BlockRotation.decode(world.getVoxelRuleRotationAt(x, y, z));
   * ```
   */
  getVoxelRuleRotationAt(px: number, py: number, pz: number) {
    this.checkIsInitialized("get voxel rule rotation", false);
    const chunk = this.getChunkByPosition(px, py, pz);
    if (chunk === undefined) return new BlockRotation();
    return chunk.getVoxelRotation(px, py, pz);
  }

  /** The rotation a voxel of `block` in `chunk` collides at: the identity
   * when the block's rotation bits are state. */
  private voxelRotationOf(
    block: Block,
    chunk: Chunk,
    vx: number,
    vy: number,
    vz: number,
  ) {
    return block.rotationBitsAreState
      ? new BlockRotation()
      : chunk.getVoxelRotation(vx, vy, vz);
  }

  /**
   * Set a voxel rotation at a 3D world position.
   *
   * @param px The x coordinate of the position.
   * @param py The y coordinate of the position.
   * @param pz The z coordinate of the position.
   * @param rotation The rotation to set.
   */
  setVoxelRotationAt(
    px: number,
    py: number,
    pz: number,
    rotation: BlockRotation,
  ) {
    this.checkIsInitialized("set voxel rotation", false);
    const chunk = this.getChunkByPosition(px, py, pz);
    if (chunk === undefined) return;

    const block = this.getBlockByIdSafe(chunk.getVoxel(px, py, pz));
    if (block?.rotationBitsAreState) {
      console.error(
        `[World] refused to set a rotation on ${block.name} at ${px},${py},${pz}: its rotation bits are state`,
      );
      return;
    }

    const oldRotation = chunk.getVoxelRotation(px, py, pz);
    chunk.setVoxelRotation(px, py, pz, rotation);

    if (
      oldRotation.value !== rotation.value ||
      oldRotation.yRotation !== rotation.yRotation
    ) {
      this.trackChunkAt(px, py, pz);
    }
  }

  /**
   * Get a voxel stage by a 3D world position.
   *
   * @param px The x coordinate of the position.
   * @param py The y coordinate of the position.
   * @param pz The z coordinate of the position.
   * @returns The voxel stage at the given position, or 0 if it does not exist.
   */
  getVoxelStageAt(px: number, py: number, pz: number) {
    this.checkIsInitialized("get voxel stage", false);
    const chunk = this.getChunkByPosition(px, py, pz);
    if (chunk === undefined) return 0;
    return chunk.getVoxelStage(px, py, pz);
  }

  setVoxelStageAt(px: number, py: number, pz: number, stage: number) {
    this.checkIsInitialized("set voxel stage", false);
    const chunk = this.getChunkByPosition(px, py, pz);
    if (chunk === undefined) return;

    const oldStage = chunk.getVoxelStage(px, py, pz);
    chunk.setVoxelStage(px, py, pz, stage);

    if (oldStage !== stage) this.trackChunkAt(px, py, pz);
  }

  /**
   * Whether the voxel at a 3D world position holds the world's waterlogging
   * fluid alongside its block.
   *
   * @param px The x coordinate of the position.
   * @param py The y coordinate of the position.
   * @param pz The z coordinate of the position.
   */
  getVoxelWaterloggedAt(px: number, py: number, pz: number) {
    this.checkIsInitialized("get voxel waterlogged", false);
    const chunk = this.getChunkByPosition(px, py, pz);
    if (chunk === undefined) return false;
    return chunk.getVoxelWaterlogged(px, py, pz);
  }

  setVoxelWaterloggedAt(
    px: number,
    py: number,
    pz: number,
    isWaterlogged: boolean,
  ) {
    this.checkIsInitialized("set voxel waterlogged", false);
    const chunk = this.getChunkByPosition(px, py, pz);
    if (chunk === undefined) return;
    chunk.setVoxelWaterlogged(px, py, pz, isWaterlogged);
  }

  /**
   * The level of waterlogging fluid held by the voxel at a 3D world position.
   *
   * @param px The x coordinate of the position.
   * @param py The y coordinate of the position.
   * @param pz The z coordinate of the position.
   */
  getVoxelWaterlogLevelAt(px: number, py: number, pz: number) {
    this.checkIsInitialized("get voxel waterlog level", false);
    const chunk = this.getChunkByPosition(px, py, pz);
    if (chunk === undefined) return 0;
    return chunk.getVoxelWaterlogLevel(px, py, pz);
  }

  setVoxelWaterlogLevelAt(px: number, py: number, pz: number, level: number) {
    this.checkIsInitialized("set voxel waterlog level", false);
    const chunk = this.getChunkByPosition(px, py, pz);
    if (chunk === undefined) return;
    chunk.setVoxelWaterlogLevel(px, py, pz, level);
  }

  /**
   * Get a voxel sunlight by a 3D world position.
   *
   * @param px The x coordinate of the position.
   * @param py The y coordinate of the position.
   * @param pz The z coordinate of the position.
   * @returns The voxel sunlight at the given position, or 0 if it does not exist.
   */
  getSunlightAt(px: number, py: number, pz: number) {
    this.checkIsInitialized("get sunlight", false);
    const chunk = this.getChunkByPosition(px, py, pz);
    if (chunk === undefined) return 0;
    return chunk.getSunlight(px, py, pz);
  }

  setSunlightAt(px: number, py: number, pz: number, level: number) {
    this.checkIsInitialized("set sunlight", false);
    const chunk = this.getChunkByPosition(px, py, pz);
    if (chunk === undefined) return;
    chunk.setSunlight(px, py, pz, level);
    this.trackChunkAt(px, py, pz);
  }

  /**
   * Get a voxel torch light by a 3D world position.
   *
   * @param px The x coordinate of the position.
   * @param py The y coordinate of the position.
   * @param pz The z coordinate of the position.
   * @param color The color of the torch light.
   * @returns The voxel torchlight at the given position, or 0 if it does not exist.
   */
  getTorchLightAt(px: number, py: number, pz: number, color: LightColor) {
    this.checkIsInitialized("get torch light", false);
    const chunk = this.getChunkByPosition(px, py, pz);
    if (chunk === undefined) return 0;
    return chunk.getTorchLight(px, py, pz, color);
  }

  setTorchLightAt(
    px: number,
    py: number,
    pz: number,
    level: number,
    color: LightColor,
  ) {
    this.checkIsInitialized("set torch light", false);
    const chunk = this.getChunkByPosition(px, py, pz);
    if (chunk === undefined) return;
    chunk.setTorchLight(px, py, pz, level, color);
    this.trackChunkAt(px, py, pz);
  }

  getLightValuesAt(vx: number, vy: number, vz: number) {
    this.checkIsInitialized("get light values", false);
    const chunk = this.getChunkByPosition(vx, vy, vz);
    if (chunk === undefined) return null;
    return {
      sunlight: chunk.getSunlight(vx, vy, vz),
      red: chunk.getTorchLight(vx, vy, vz, "RED"),
      green: chunk.getTorchLight(vx, vy, vz, "GREEN"),
      blue: chunk.getTorchLight(vx, vy, vz, "BLUE"),
    };
  }

  /**
   * Get a color instance that represents what an object would be like
   * if it were rendered at the given 3D voxel coordinate. This is useful
   * to dynamically shade objects based on their position in the world. Also
   * used in {@link LightShined}.
   *
   * @param vx The voxel's X position.
   * @param vy The voxel's Y position.
   * @param vz The voxel's Z position.
   * @returns The voxel's light color at the given coordinate.
   */
  getLightColorAt(vx: number, vy: number, vz: number) {
    const lightValues = this.getLightValuesAt(vx, vy, vz);
    if (!lightValues) return new Color(1, 1, 1);

    const { sunlight, red, green, blue } = lightValues;
    const { sunlightIntensity, minLightLevel, baseAmbient } =
      this.chunkRenderer.uniforms;

    const sunlightNorm = sunlight / this.options.maxLightLevel;
    const sunlightFactor = sunlightNorm ** 2 * sunlightIntensity.value;
    const s = Math.min(
      sunlightFactor + minLightLevel.value * sunlightNorm + baseAmbient.value,
      1,
    );

    const torchR = Math.pow(red / this.options.maxLightLevel, 2);
    const torchG = Math.pow(green / this.options.maxLightLevel, 2);
    const torchB = Math.pow(blue / this.options.maxLightLevel, 2);
    const torchAttenuation = 1.0 - s * 0.8;

    return new Color(
      s + torchR * torchAttenuation,
      s + torchG * torchAttenuation,
      s + torchB * torchAttenuation,
    );
  }

  /**
   * Get the block type data by a 3D world position.
   *
   * @param px The x coordinate of the position.
   * @param py The y coordinate of the position.
   * @param pz The z coordinate of the position.
   * @returns The block at the given position, or null if it does not exist.
   */
  getBlockAt(px: number, py: number, pz: number) {
    this.checkIsInitialized("get block", false);
    const chunk = this.getChunkByPosition(px, py, pz);
    if (chunk === undefined) return null;
    const id = chunk.getVoxel(px, py, pz);
    return this.getBlockById(id);
  }

  /**
   * Get the highest block at a x/z position. Highest block means the first block counting downwards that
   * isn't empty (`isEmpty`).
   *
   * @param px The x coordinate of the position.
   * @param pz The z coordinate of the position.
   * @returns The highest block at the given position, or 0 if it does not exist.
   */
  getMaxHeightAt(px: number, pz: number) {
    this.checkIsInitialized("get max height", false);

    const vx = px | 0;
    const vz = pz | 0;

    for (let vy = this.options.maxHeight - 1; vy >= 0; vy--) {
      const block = this.getBlockAt(vx, vy, vz);

      if (block && !block.isEmpty) {
        return vy;
      }
    }

    return 0;
  }

  /**
   * Get the previous value of a voxel by a 3D world position.
   *
   * @param px The x coordinate of the position.
   * @param py The y coordinate of the position.
   * @param pz The z coordinate of the position.
   * @param count By how much to look back in the history. Defaults to `1`.
   * @returns
   */
  getPreviousValueAt(px: number, py: number, pz: number, count = 1) {
    return this.oldBlocks.previous(`${px | 0}|${py | 0}|${pz | 0}`, count);
  }

  /**
   * Remember the value a voxel held before this change, dropping the
   * voxels first recorded longest ago once the store is full. A session that
   * carves thousands of voxels would otherwise keep one string key and one
   * growing array per voxel it ever edited, forever.
   */
  private recordVoxelHistory(
    vx: number,
    vy: number,
    vz: number,
    oldValue: number,
  ) {
    this.oldBlocks.record(`${vx | 0}|${vy | 0}|${vz | 0}`, oldValue);
  }

  getBlockOf(idOrName: number | string) {
    if (typeof idOrName === "number") {
      return this.getBlockById(idOrName);
    }

    return this.getBlockByName(idOrName.toLowerCase());
  }

  /**
   * Get the block type data by a block id. Unknown ids resolve to air
   * (logged once per id) so a server/client registry gap can never take
   * down meshing, lighting, or the agent bridge.
   *
   * @param id The block id.
   * @returns The block data for the given id, or air if it is unknown.
   */
  getBlockById(id: number) {
    const block = this.registry.blocksById.get(id);

    if (block) {
      return block;
    }

    if (!warnedUnknownBlockIds.has(id)) {
      warnedUnknownBlockIds.add(id);
      console.warn(
        `[world] Unknown block id ${id}; treating as air. The client registry is likely out of sync with the server.`,
      );
    }

    const air = this.registry.blocksById.get(0);
    if (!air) {
      throw new Error(
        "Block registry has no air block; world was never initialized.",
      );
    }

    return air;
  }

  getBlockByIdSafe(id: number) {
    return this.registry.blocksById.get(id) ?? null;
  }

  /**
   * Get the block type data by a block name.
   *
   * @param name The block name.
   * @returns The block data for the given name, or null if it does not exist.
   */
  getBlockByName(name: string) {
    const block = this.registry.blocksByName.get(name.toLowerCase());

    if (!block) {
      throw new Error(`Block with name ${name} does not exist`);
    }

    return block;
  }

  getBlockEntityDataAt(px: number, py: number, pz: number): T | null {
    this.checkIsInitialized("get block entity data", false);

    const vx = Math.floor(px);
    const vy = Math.floor(py);
    const vz = Math.floor(pz);
    const voxelName = ChunkUtils.getVoxelName([vx, vy, vz]);

    return this.blockEntities.get(voxelName)?.data || null;
  }

  getBlockEntityIdAt(px: number, py: number, pz: number): string | null {
    this.checkIsInitialized("get block entity id", false);

    const vx = Math.floor(px);
    const vy = Math.floor(py);
    const vz = Math.floor(pz);
    const voxelName = ChunkUtils.getVoxelName([vx, vy, vz]);

    return this.blockEntities.get(voxelName)?.id || null;
  }

  setBlockEntityDataAt(
    px: number,
    py: number,
    pz: number,
    data: T,
    options?: { replace?: boolean },
  ) {
    this.checkIsInitialized("set block entity data", false);

    const vx = Math.floor(px);
    const vy = Math.floor(py);
    const vz = Math.floor(pz);
    const voxelName = ChunkUtils.getVoxelName([vx, vy, vz]);

    const old = this.blockEntities.get(voxelName);
    if (!old) {
      console.log("No entity found at:", px, py, pz);
      return;
    }

    this.packets.push({
      type: "METHOD",
      method: {
        name: "vox-builtin:update-block-entity",
        payload: JSON.stringify({
          id: old.id,
          json: JSON.stringify(data),
          ...(options?.replace ? {} : { isPartial: true }),
        }),
      },
    });
  }

  /**
   * Get the status of a chunk.
   *
   * @param cx The x 2D coordinate of the chunk.
   * @param cz The z 2D coordinate of the chunk.
   * @returns The status of the chunk.
   */
  getChunkStatus(
    cx: number,
    cz: number,
  ): "to request" | "requested" | "processing" | "loaded" | null {
    const name = ChunkUtils.getChunkName([cx, cz]);
    const stage = this.chunkPipeline.getStage(name);

    if (stage === "loaded") return "loaded";
    if (stage === "processing") return "processing";
    if (stage === "requested") return "requested";

    return null;
  }

  getBlockFaceMaterial(
    idOrName: number | string,
    faceName?: string,
    voxel?: Coords3,
  ) {
    this.checkIsRegistryLoaded("get material");

    const block = this.getBlockOf(idOrName);

    if (faceName === TUFTS_FACE_NAME) {
      return this.chunkRenderer.materials.get(SHARED_TUFTS_MATERIAL_KEY);
    }

    if (voxel && faceName && block.isolatedFaces.has(faceName)) {
      return this.chunkRenderer.materials.get(
        makeChunkMaterialKey(this, block.id, faceName, voxel),
      );
    }

    // Both kinds of own-texture face answer to the same face-keyed material.
    // For an isolated face that is its default, which is what callers with no
    // voxel in hand are asking for.
    if (
      faceName &&
      (block.independentFaces.has(faceName) ||
        block.isolatedFaces.has(faceName))
    ) {
      return this.chunkRenderer.materials.get(
        makeChunkMaterialKey(this, block.id, faceName),
      );
    }

    return this.chunkRenderer.materials.get(
      makeChunkMaterialKey(this, block.id),
    );
  }

  /**
   * Colour the far layer's surface-weather coat
   * (`chunkRenderer.uniforms.surfaceCoatColor`, see surface-weather.ts) as a
   * block face's texels average: the face named, or the block's top. Call
   * once block textures are painted; it returns false while the face's
   * texels cannot be read yet.
   */
  setSurfaceCoatFace(idOrName: number | string, faceName?: string): boolean {
    this.checkIsInitialized("set the surface coat face", false);
    const block = this.getBlockOf(idOrName);
    const face = faceName
      ? block.faces.find(({ name }) => name === faceName)
      : block.faces.find(
          ({ dir }) => dir[0] === 0 && dir[1] === 1 && dir[2] === 0,
        ) ?? block.faces[0];
    if (!face) {
      throw new Error(`${block.name} has no face "${faceName}" to coat with`);
    }
    const map = this.getBlockFaceMaterial(block.id, face.name)?.map;
    return applySurfaceCoatFace(
      this.chunkRenderer.uniforms,
      map instanceof AtlasTexture ? map.readRangePixels(face.range) : null,
    );
  }

  /** A block face from afar, as the chunks paint it (`readFarFaceLook`). */
  private farTerrainFaceLook(
    blockId: number,
    side: FarFaceSide,
    stage = 0,
  ): FarFaceLook | null {
    return readFarFaceLook(
      this.getBlockByIdSafe(blockId),
      blockId,
      side,
      stage,
      (block, faceName) => this.getBlockFaceMaterial(block.id, faceName),
    );
  }

  /**
   * The material bucket a geometry group lands in, mirroring
   * {@link getBlockFaceMaterial}'s resolution exactly. Geometry groups may
   * arrive keyed by face name without the face owning its own material — the
   * fluid mesher emits per-direction groups (`py`, `px`, ...) for water whose
   * registry faces are not independent, and they all resolve to the one fluid
   * material. Keying meshes by this bucket instead of the raw face name lets
   * those groups merge into a single mesh per chunk rather than five.
   */
  private getChunkMaterialBucket(
    voxel: number,
    faceName?: string,
    at?: Coords3,
  ) {
    const block = this.getBlockById(voxel);

    if (faceName === TUFTS_FACE_NAME) return SHARED_TUFTS_MATERIAL_KEY;

    if (at && faceName && block.isolatedFaces.has(faceName)) {
      return makeChunkMaterialKey(this, voxel, faceName, at);
    }

    if (faceName && block.independentFaces.has(faceName)) {
      return makeChunkMaterialKey(this, voxel, faceName);
    }

    return makeChunkMaterialKey(this, voxel);
  }

  getTextureInfo(): {
    sharedAtlas: { canvas: HTMLCanvasElement; countPerSide: number } | null;
    textures: TextureInfo[];
  } {
    this.checkIsRegistryLoaded("get texture info");

    const textures: TextureInfo[] = [];

    let sharedAtlas: {
      canvas: HTMLCanvasElement;
      countPerSide: number;
    } | null = null;

    for (const [id, block] of this.registry.blocksById) {
      for (const face of block.faces) {
        const isIsolated = face.isolated;
        const isIndependent = face.independent && !face.isolated;

        const materialKey = makeChunkMaterialKey(
          this,
          id,
          isIndependent || isIsolated ? face.name : undefined,
        );
        const mat = this.chunkRenderer.materials.get(materialKey);

        if (!mat) continue;

        const isAtlas = mat.map instanceof AtlasTexture;

        if (!isIndependent && !isIsolated && isAtlas && !sharedAtlas) {
          sharedAtlas = {
            canvas: (mat.map as AtlasTexture).canvas,
            countPerSide: (mat.map as AtlasTexture).countPerSide,
          };
        }

        let canvas: HTMLCanvasElement | null = null;
        if (isAtlas) {
          canvas = (mat.map as AtlasTexture).canvas;
        } else if (mat.map?.image instanceof HTMLCanvasElement) {
          canvas = mat.map.image;
        }

        textures.push({
          blockId: id,
          blockName: block.name,
          faceName: face.name,
          type: isIsolated
            ? "isolated"
            : isIndependent
              ? "independent"
              : "shared",
          canvas,
          range: face.range,
          materialKey,
        });
      }
    }

    return { sharedAtlas, textures };
  }

  addChunkInitListener = (
    coords: Coords2,
    listener: (chunk: Chunk) => void,
  ) => {
    const name = ChunkUtils.getChunkName(coords);

    const listeners = this.chunkInitializeListeners.get(name) || [];
    listeners.push(listener);
    this.chunkInitializeListeners.set(name, listeners);

    return () => {
      const current = this.chunkInitializeListeners.get(name);
      if (!current) return;
      const idx = current.indexOf(listener);
      if (idx !== -1) current.splice(idx, 1);
      if (current.length === 0) this.chunkInitializeListeners.delete(name);
    };
  };

  addBlockUpdateListener = (listener: BlockUpdateListener) => {
    this.blockUpdateListeners.add(listener);

    return () => {
      this.blockUpdateListeners.delete(listener);
    };
  };

  addBlockEntityUpdateListener = (listener: BlockEntityUpdateListener<T>) => {
    this.blockEntityUpdateListeners.add(listener);

    return () => {
      this.blockEntityUpdateListeners.delete(listener);
    };
  };

  /**
   * Calls `listener` before each picture of the world is drawn, once its
   * camera stands where it is drawn from and {@link isBoxInSight} answers
   * for it: the place to leave out of the picture what is not in it. Shadow
   * views, and cameras that see `OUT_OF_SIGHT_LAYER`, draw everything and
   * are not announced.
   * @returns Stops the calls.
   * @example
   * world.addViewListener((camera) => roster.cullTo(camera, world));
   */
  addViewListener = (listener: ViewListener) => {
    this.viewListeners.add(listener);

    return () => {
      this.viewListeners.delete(listener);
    };
  };

  /**
   * Register a typed event listener for chunk lifecycle events.
   *
   * @param event The event name to listen to.
   * @param listener The callback function to execute when the event is emitted.
   * @returns The world instance for chaining.
   */
  public on<K extends keyof WorldChunkEvents>(
    event: K,
    listener: WorldChunkEvents[K],
  ): this {
    this.chunkEvents.on(event, listener as any);
    return this;
  }

  /**
   * Unregister a typed event listener for chunk lifecycle events.
   *
   * @param event The event name to stop listening to.
   * @param listener The callback function to remove.
   * @returns The world instance for chaining.
   */
  public off<K extends keyof WorldChunkEvents>(
    event: K,
    listener: WorldChunkEvents[K],
  ): this {
    this.chunkEvents.off(event, listener as any);
    return this;
  }

  /**
   * Register a one-time typed event listener for chunk lifecycle events.
   *
   * @param event The event name to listen to once.
   * @param listener The callback function to execute when the event is emitted.
   * @returns The world instance for chaining.
   */
  public once<K extends keyof WorldChunkEvents>(
    event: K,
    listener: WorldChunkEvents[K],
  ): this {
    this.chunkEvents.once(event, listener as any);
    return this;
  }

  /**
   * Emit a typed chunk lifecycle event.
   * @hidden
   */
  private emitChunkEvent<K extends keyof WorldChunkEvents>(
    event: K,
    data: Parameters<WorldChunkEvents[K]>[0],
  ): void {
    this.chunkEvents.emit(event, data);
  }

  /**
   * Whether or not if this chunk coordinate is within (inclusive) the world's bounds. That is, if this chunk coordinate
   * is within {@link WorldServerOptions | WorldServerOptions.minChunk} and {@link WorldServerOptions | WorldServerOptions.maxChunk}.
   *
   * @param cx The chunk's X position.
   * @param cz The chunk's Z position.
   * @returns Whether or not this chunk is within the bounds of the world.
   */
  isWithinWorld(cx: number, cz: number) {
    const { minChunk, maxChunk } = this.options;

    return (
      cx >= minChunk[0] &&
      cx <= maxChunk[0] &&
      cz >= minChunk[1] &&
      cz <= maxChunk[1]
    );
  }

  isChunkInView(
    center: Coords2,
    target: Coords2,
    direction: Vector3,
    threshold: number,
  ) {
    const [cx, cz] = center;
    const [tx, tz] = target;
    const dx = cx - tx;
    const dz = cz - tz;

    const safeRadius = Math.max(this.renderRadius - 2, 1);
    if (dx * dx + dz * dz < safeRadius * safeRadius) {
      return true;
    }

    const dot = (tz - cz) * direction.z + (tx - cx) * direction.x;
    const det = (tz - cz) * direction.x - (tx - cx) * direction.z;
    const angle = Math.atan2(det, dot);

    return Math.abs(angle) < threshold;
  }

  /**
   * Raycast through the world of voxels and return the details of the first block intersection.
   *
   * @param origin The origin of the ray.
   * @param direction The direction of the ray.
   * @param maxDistance The maximum distance of the ray.
   * @param options The options for the ray.
   * @param options.ignoreFluids Whether or not to ignore fluids. Defaults to `true`.
   * @param options.ignorePassables Whether or not to ignore passable blocks. Defaults to `false`.
   * @param options.ignoreSeeThrough Whether or not to ignore see through blocks. Defaults to `false`.
   * @param options.ignoreList A list of blocks to ignore. Defaults to `[]`.
   * @param options.packed Read each voxel's ID and rotation from the same
   * chunk word. Preserves shape overrides and dynamic blocks. Leave off
   * (the default) if a custom getBlockAt or getVoxel supplies the block.
   * @returns
   */
  raycastVoxels = (
    origin: Coords3,
    direction: Coords3,
    maxDistance: number,
    options: {
      ignoreFluids?: boolean;
      ignorePassables?: boolean;
      ignoreSeeThrough?: boolean;
      ignoreList?: number[];
      packed?: boolean;
    } = {},
  ) => {
    this.checkIsInitialized("raycast voxels", false);

    const { ignoreFluids, ignorePassables, ignoreSeeThrough } = {
      ignoreFluids: true,
      ignorePassables: false,
      ignoreSeeThrough: false,
      ...options,
    };

    const ignoreList = options.ignoreList?.length
      ? new Set(options.ignoreList)
      : null;
    const packed = options.packed;

    // The ray reads each voxel's boxes and moves on, so a skipped voxel
    // answers with one shared list and a plain block with boxes that the
    // next voxel reuses: a light sample's ray made a rotation, a list and a
    // box for every voxel it crossed.
    return raycast(
      (wx, wy, wz) => {
        // The traversal visits integer cells. A long ray through empty
        // space used to resolve the column and read its word twice per
        // step, once for the block and once to place its turned boxes.
        const column = packed ? this.getChunkByPosition(wx, wy, wz) : null;
        if (packed && !column) return NO_COLLISION_BOXES;
        const word = column?.getRawValue(wx, wy, wz) ?? 0;
        const block = column
          ? this.getBlockById(BlockUtils.extractID(word))
          : this.getBlockAt(wx, wy, wz);

        if (!block) {
          return NO_COLLISION_BOXES;
        }

        const {
          id,
          isFluid,
          isPassable,
          isSeeThrough,
          aabbs,
          dynamicFn,
          isDynamic,
          dynamicPatterns,
        } = block;

        if (ignoreList?.has(id)) {
          return NO_COLLISION_BOXES;
        }

        if (isDynamic && !dynamicFn) {
          console.warn(
            `Block of ID ${id} is dynamic but has no dynamic function.`,
          );
        }

        if (
          (isFluid && ignoreFluids) ||
          (isPassable && ignorePassables) ||
          (isSeeThrough && ignoreSeeThrough)
        ) {
          return NO_COLLISION_BOXES;
        }

        const vx = Math.floor(wx);
        const vy = Math.floor(wy);
        const vz = Math.floor(wz);

        if (this.aabbOverrides.size > 0) {
          const key = ChunkUtils.getVoxelName([vx, vy, vz]);
          const override = this.aabbOverrides.get(key);
          if (override) {
            return override;
          }
        }

        const isPlain =
          !isDynamic && !(dynamicPatterns && dynamicPatterns.length > 0);
        // An override can give even an empty cell boxes, so check it first.
        if (column && isPlain && !aabbs.length) return NO_COLLISION_BOXES;
        const chunk = isPlain
          ? column ?? this.getChunkByPosition(vx, vy, vz)
          : null;
        if (chunk) {
          return this.placeTurnedBoxes(
            block,
            aabbs,
            chunk,
            column ? word : chunk.getRawValue(vx, vy, vz),
            vx,
            vy,
            vz,
            this.raycastBoxes,
            this.raycastList,
            packed,
          );
        }

        const rotation = this.getVoxelRotationAt(wx, wy, wz);

        if (dynamicPatterns && dynamicPatterns.length > 0) {
          const aabbsWithFlags = this.getBlockAABBsForDynamicPatterns(
            wx,
            wy,
            wz,
            dynamicPatterns,
            aabbs,
          );
          return aabbsWithFlags.map(({ aabb, worldSpace }) =>
            worldSpace
              ? aabb.translate([vx, vy, vz])
              : rotation.rotateAABB(aabb).translate([vx, vy, vz]),
          );
        }

        return (
          isDynamic
            ? dynamicFn
              ? dynamicFn([wx | 0, wy | 0, wz | 0]).aabbs
              : aabbs
            : aabbs
        ).map((aabb) => rotation.rotateAABB(aabb).translate([vx, vy, vz]));
      },
      origin,
      direction,
      maxDistance,
    );
  };

  getBlockAABBsByIdAt = (id: number, vx: number, vy: number, vz: number) => {
    const block = this.getBlockById(id);

    if (!block) {
      return [];
    }
    if (block.branch || block.branchShell) {
      return this.getBranchAABBsAt(block, vx, vy, vz);
    }
    if (block.dynamicPatterns && block.dynamicPatterns.length > 0) {
      return this.getBlockAABBsForDynamicPatterns(
        vx,
        vy,
        vz,
        block.dynamicPatterns,
        block.aabbs,
      ).map(({ aabb }) => aabb);
    }

    return block.aabbs;
  };

  /**
   * Highest local maxY from getBlockAABBsByIdAt, or undefined for no
   * boxes. Pass the voxel's block id. Reads live neighbour rules and
   * stages without materializing lists of dynamic boxes. No transforms,
   * passability tests or unit-height clamp are applied.
   */
  getBlockAABBTopByIdAt(
    id: number,
    vx: number,
    vy: number,
    vz: number,
  ): number | undefined {
    const block = this.getBlockById(id);
    if (!block) return;
    const branch = block.branch || block.branchShell;
    if (!branch && block.dynamicPatterns?.length) {
      const top = this.scanPatternTop(vx, vy, vz, block.dynamicPatterns);
      // Without a matching pattern the static boxes apply, as in
      // getBlockAABBsByIdAt.
      if (top !== undefined || !block.aabbs?.length) return top;
    }
    const boxes = branch
      ? this.getBranchAABBsAt(block, vx, vy, vz)
      : block.aabbs;
    if (!boxes.length) return;
    let top = boxes[0].maxY;
    for (let i = 1; i < boxes.length; i++) top = Math.max(top, boxes[i].maxY);
    return top;
  }

  getBlockAABBsAt = (vx: number, vy: number, vz: number) => {
    const id = this.getVoxelAt(vx, vy, vz);
    return this.getBlockAABBsByIdAt(id, vx, vy, vz);
  };

  /**
   * The voxel's declared collision boxes in world space. Movement sweeps
   * refine angled parts with their slabs. Empty for unloaded chunks,
   * passable blocks and fluids.
   */
  getCollisionAABBsAt = (vx: number, vy: number, vz: number): AABB[] => {
    return this.resolveCollisionBoxes(vx, vy, vz, false);
  };

  private resolveCollisionBoxes(
    vx: number,
    vy: number,
    vz: number,
    sweep: boolean,
  ): AABB[] {
    const chunk = this.getChunkByPosition(vx, vy, vz);
    if (!chunk) return [];

    const id = chunk.getVoxel(vx, vy, vz);
    const block = this.getBlockByIdSafe(id);
    if (!block) return [];

    const { aabbs, isPassable, isFluid, dynamicPatterns } = block;

    if (block.branch || block.branchShell) {
      if (isPassable || isFluid) return [];
      return this.getBranchAABBsAt(block, vx, vy, vz).map((aabb) =>
        aabb.translate([vx, vy, vz]),
      );
    }

    if (dynamicPatterns && dynamicPatterns.length > 0) {
      const passable = this.getBlockPassableForDynamicPatterns(
        vx,
        vy,
        vz,
        dynamicPatterns,
        isPassable,
      );
      if (passable || isFluid) return [];

      const rotation = this.voxelRotationOf(block, chunk, vx, vy, vz);
      const aabbsWithFlags = this.resolveDynamicBoxes(
        vx,
        vy,
        vz,
        dynamicPatterns,
        aabbs,
        sweep ? rotation : undefined,
      );
      return aabbsWithFlags.map(({ aabb, worldSpace }) =>
        worldSpace
          ? aabb.translate([vx, vy, vz])
          : rotation.rotateAABB(aabb).translate([vx, vy, vz]),
      );
    }

    if (isPassable || isFluid) return [];

    const rotation = this.voxelRotationOf(block, chunk, vx, vy, vz);
    const turned = this.turnedAabbsOf(block, aabbs, rotation);
    const boxes = new Array<AABB>(turned.length);
    for (let i = 0; i < turned.length; i++) {
      const box = turned[i];
      boxes[i] = new AABB(
        box.minX + vx,
        box.minY + vy,
        box.minZ + vz,
        box.maxX + vx,
        box.maxY + vy,
        box.maxZ + vz,
      );
    }
    return boxes;
  }

  /**
   * Each block's own collision boxes as a rotation turns them, in the
   * voxel's space: the same for every voxel of that block and rotation, so
   * they are turned once. Turning them for every voxel a body's sweep asked
   * about (each a dozen arrays and closures) was a fifth of everything the
   * page allocated while a player stood in a village of logs and stairs.
   */
  private turnedAabbs = new WeakMap<Block, Map<number, AABB[]>>();

  private turnedAabbsOf(
    block: Block,
    aabbs: AABB[],
    rotation: BlockRotation,
  ): AABB[] {
    let byRotation = this.turnedAabbs.get(block);
    if (!byRotation) this.turnedAabbs.set(block, (byRotation = new Map()));
    // The rotation's axis and its sixteenth of a turn about it.
    const key =
      rotation.value * 64 +
      (Math.round((rotation.yRotation * 16) / (Math.PI * 2)) & 63);
    let turned = byRotation.get(key);
    if (!turned) {
      turned = aabbs.map((aabb) => rotation.rotateAABB(aabb));
      byRotation.set(key, turned);
    }
    return turned;
  }

  /** The boxes and the list {@link collisionBoxesForSweep} hands out. */
  private sweepBoxes: AABB[] = [];
  private sweepList: AABB[] = [];

  /**
   * World-space movement bounds, including precise angled colliders on
   * `box.slab`. The list and its boxes are borrowed only until the next
   * call, which reuses them. Never keep or change what this returns.
   *
   * A body's sweep asks about every voxel around it, several times a frame,
   * most of them air: a new list for each, and new boxes for each solid
   * one, was a fifth of everything the page allocated while a player stood
   * still. The rare shapes (branches, blocks whose boxes depend on their
   * neighbours) are answered as before, with lists of their own.
   */
  collisionBoxesForSweep = (vx: number, vy: number, vz: number): AABB[] => {
    const chunk = this.getChunkByPosition(vx, vy, vz);
    if (!chunk) return NO_COLLISION_BOXES;

    const raw = chunk.getRawValue(vx, vy, vz);
    const block = this.getBlockByIdSafe(BlockUtils.extractID(raw));
    if (!block) return NO_COLLISION_BOXES;

    const { aabbs, isPassable, isFluid, dynamicPatterns } = block;
    if (
      block.branch ||
      block.branchShell ||
      (dynamicPatterns && dynamicPatterns.length > 0)
    ) {
      return this.resolveCollisionBoxes(vx, vy, vz, true);
    }
    if (isPassable || isFluid || aabbs.length === 0) return NO_COLLISION_BOXES;

    return this.placeTurnedBoxes(
      block,
      aabbs,
      chunk,
      raw,
      vx,
      vy,
      vz,
      this.sweepBoxes,
      this.sweepList,
    );
  };

  /** As {@link turnedAabbs}, keyed by a voxel's raw rotation bits. */
  private turnedAabbsByBits = new WeakMap<Block, Map<number, AABB[]>>();

  /**
   * A block's own boxes, turned as the voxel's rotation bits (`raw`'s) say
   * and placed at the voxel, written into `list` from `pool`: both are the
   * caller's to read until it next asks with the same pair.
   */
  private placeTurnedBoxes(
    block: Block,
    aabbs: AABB[],
    chunk: Chunk,
    raw: number,
    vx: number,
    vy: number,
    vz: number,
    pool: AABB[],
    list: AABB[],
    packedRotation = false,
  ): AABB[] {
    // The voxel's rotation bits name its turned boxes; the rotation itself
    // is only made the first time a block is met turned that way.
    const rotationBits = block.rotationBitsAreState ? 0 : (raw >> 16) & 0xff;
    let byRotation = this.turnedAabbsByBits.get(block);
    if (!byRotation) {
      this.turnedAabbsByBits.set(block, (byRotation = new Map()));
    }
    let turned = byRotation.get(rotationBits);
    if (!turned) {
      const rotation = packedRotation
        ? rotationInWord(block, raw)
        : this.voxelRotationOf(block, chunk, vx, vy, vz);
      turned = aabbs.map((aabb) => rotation.rotateAABB(aabb));
      byRotation.set(rotationBits, turned);
    }

    list.length = turned.length;
    for (let i = 0; i < turned.length; i++) {
      const from = turned[i];
      const box = (pool[i] ??= new AABB(0, 0, 0, 0, 0, 0));
      box.minX = from.minX + vx;
      box.minY = from.minY + vy;
      box.minZ = from.minZ + vz;
      box.maxX = from.maxX + vx;
      box.maxY = from.maxY + vy;
      box.maxZ = from.maxZ + vz;
      list[i] = box;
    }
    return list;
  }

  /** The boxes and the list a voxel raycast reads each voxel's boxes from. */
  private raycastBoxes: AABB[] = [];
  private raycastList: AABB[] = [];

  /**
   * World-space height the server's bodies find the voxel at `vx, vy, vz`
   * standing to (its block's `barrierHeight` above the voxel's floor), or
   * `-Infinity` where its block has no barrier or no chunk is loaded. The
   * client's own body collides with {@link getCollisionAABBsAt} alone; the
   * physics engine reads this so automatic moves never carry it over.
   */
  getBarrierTopAt = (vx: number, vy: number, vz: number): number => {
    const chunk = this.getChunkByPosition(vx, vy, vz);
    if (!chunk) return -Infinity;

    const block = this.getBlockByIdSafe(chunk.getVoxel(vx, vy, vz));
    const height = block?.barrierHeight;
    return typeof height === "number" ? Math.floor(vy) + height : -Infinity;
  };

  /**
   * The boxes the branch voxel of `block` at `vx, vy, vz` is drawn and
   * collides as, in blocks of the voxel: a one-voxel branch or fin's core
   * and arms, or a wide section cell's slice of its core's tube (see
   * `branch.ts`). Empty for a block that is not a branch, a cut core and a
   * shell whose core is gone.
   */
  getBranchAABBsAt = (block: Block, vx: number, vy: number, vz: number) => {
    if (!block.branch && !block.branchShell) return [];
    return branchAABBsAt(vx | 0, vy | 0, vz | 0, {
      getRawVoxelAt: (x, y, z) => this.getRawVoxelAt(x, y, z),
      getBlockById: (id) => this.getBlockByIdSafe(id),
    });
  };

  getBlockAABBsForDynamicPatterns = (
    vx: number,
    vy: number,
    vz: number,
    dynamicPatterns: BlockDynamicPattern[],
    fallback: AABB[] = [],
  ): { aabb: AABB; worldSpace: boolean }[] => {
    return this.resolveDynamicBoxes(vx, vy, vz, dynamicPatterns, fallback);
  };

  private matchesDynamicPart(
    part: BlockConditionalPart,
    vx: number,
    vy: number,
    vz: number,
  ): boolean {
    if (part.rule.type === "none") return true;
    // Match the neighbour the mesher checks for a turned slab.
    const yaw =
      part.collisionSlab &&
      !part.worldSpace &&
      this.getBlockAt(vx, vy, vz)?.yRotatable
        ? this.getVoxelRotationAt(vx, vy, vz).yRotation
        : 0;
    return BlockUtils.evaluateBlockRule(
      part.rule,
      [vx, vy, vz],
      {
        getVoxelAt: (x, y, z) => this.getVoxelAt(x, y, z),
        getVoxelRotationAt: (x, y, z) => this.getVoxelRotationAt(x, y, z),
        getVoxelRuleRotationAt: (x, y, z) =>
          this.getVoxelRuleRotationAt(x, y, z),
        getVoxelStageAt: (x, y, z) => this.getVoxelStageAt(x, y, z),
      },
      yaw,
    );
  }

  private resolveDynamicBoxes(
    vx: number,
    vy: number,
    vz: number,
    dynamicPatterns: BlockDynamicPattern[],
    fallback: AABB[],
    sweepRotation?: BlockRotation,
  ): { aabb: AABB; worldSpace: boolean }[] {
    // A part guarded on a stage the voxel is not at cannot match, so it is
    // passed over without reading its rule (a wire carries one per stage).
    const stage = this.getVoxelStageAt(vx, vy, vz);
    for (const dynamicPattern of dynamicPatterns) {
      const aabbsWithFlags: { aabb: AABB; worldSpace: boolean }[] = [];

      for (const part of BlockUtils.partsAtStage(dynamicPattern, stage)) {
        const patternsMatched = this.matchesDynamicPart(part, vx, vy, vz);

        if (patternsMatched) {
          const worldSpace = part.worldSpace ?? false;
          if (sweepRotation && part.collisionSlab) {
            const slab = slabSweepBox(
              part.collisionSlab,
              worldSpace ? undefined : sweepRotation,
            );
            if (slab) {
              // Already turned. Only the final translation is left.
              aabbsWithFlags.push({ aabb: slab, worldSpace: true });
              continue;
            }
          }
          for (const aabb of part.aabbs) {
            const resolvedAabb =
              aabb instanceof AABB
                ? worldSpace
                  ? aabb.clone()
                  : aabb
                : new AABB(
                    (aabb as AABB).minX,
                    (aabb as AABB).minY,
                    (aabb as AABB).minZ,
                    (aabb as AABB).maxX,
                    (aabb as AABB).maxY,
                    (aabb as AABB).maxZ,
                  );
            aabbsWithFlags.push({ aabb: resolvedAabb, worldSpace });
          }
        }
      }

      if (aabbsWithFlags.length > 0) {
        return aabbsWithFlags;
      }
    }

    // Server Block::resolve_boxes uses the static geometry when no
    // dynamic pattern supplies boxes for this voxel.
    return fallback.map((aabb) => ({ aabb, worldSpace: false }));
  }

  /**
   * The top resolveDynamicBoxes would report without a sweep: the first
   * pattern with any boxes wins and all its matching parts contribute.
   * Undefined when no pattern supplies boxes. Builds no box lists.
   */
  private scanPatternTop(
    vx: number,
    vy: number,
    vz: number,
    patterns: BlockDynamicPattern[],
  ): number | undefined {
    const stage = this.getVoxelStageAt(vx, vy, vz);
    for (const pattern of patterns) {
      let top: number | undefined;
      for (const part of BlockUtils.partsAtStage(pattern, stage)) {
        if (!part.aabbs.length || !this.matchesDynamicPart(part, vx, vy, vz))
          continue;
        for (const box of part.aabbs)
          top = Math.max(top ?? -Infinity, box.maxY);
      }
      if (top !== undefined) return top;
    }
  }

  getBlockPassableForDynamicPatterns = (
    vx: number,
    vy: number,
    vz: number,
    dynamicPatterns: BlockDynamicPattern[],
    defaultPassable: boolean,
  ): boolean => {
    const stage = this.getVoxelStageAt(vx, vy, vz);
    for (const dynamicPattern of dynamicPatterns) {
      for (const part of BlockUtils.partsAtStage(dynamicPattern, stage)) {
        if (typeof part.isPassable !== "boolean") continue;
        const patternsMatched = this.matchesDynamicPart(part, vx, vy, vz);

        if (patternsMatched && typeof part.isPassable === "boolean") {
          return part.isPassable;
        }
      }
    }

    return defaultPassable;
  };

  getBlockFacesForDynamicPatterns = (
    blockId: number,
    dynamicPatterns: BlockDynamicPattern[],
  ): Block["faces"] => {
    const vx = 0,
      vy = 0,
      vz = 0;

    const simulatedGetVoxelAt = (x: number, y: number, z: number) =>
      x === vx && y === vy && z === vz ? blockId : 0;

    const simulatedGetVoxelRotationAt = () => new BlockRotation();
    const simulatedGetVoxelStageAt = () => 0;

    for (const dynamicPattern of dynamicPatterns) {
      const faces: Block["faces"] = [];
      let patternsMatched = false;

      for (const part of dynamicPattern.parts) {
        const partMatched = BlockUtils.evaluateBlockRule(
          part.rule,
          [vx, vy, vz],
          {
            getVoxelAt: simulatedGetVoxelAt,
            getVoxelRotationAt: simulatedGetVoxelRotationAt,
            getVoxelStageAt: simulatedGetVoxelStageAt,
          },
        );

        if (partMatched) {
          patternsMatched = true;
          faces.push(...part.faces);
        }
      }

      if (patternsMatched && faces.length > 0) {
        return faces;
      }
    }

    return [];
  };

  /**
   * This sends a block update to the server and updates across the network. Block updates are queued to
   * {@link World.chunks | World.chunks.toUpdate} and scaffolded to the server {@link WorldClientOptions | WorldClientOptions.maxUpdatesPerUpdate} times
   * per tick. Keep in mind that for rotation and y-rotation, the value should be one of the following:
   * - Rotation: {@link PX_ROTATION} | {@link NX_ROTATION} | {@link PY_ROTATION} | {@link NY_ROTATION} | {@link PZ_ROTATION} | {@link NZ_ROTATION}
   * - Y-rotation: 0 to {@link Y_ROT_SEGMENTS} - 1.
   *
   * This ignores blocks that are not defined, and also ignores rotations for blocks that are not {@link Block | Block.rotatable} (Same for if
   * block is not {@link Block | Block.yRotatable}).
   *
   * @param vx The voxel's X position.
   * @param vy The voxel's Y position.
   * @param vz The voxel's Z position.
   * @param type The type of the voxel.
   * @param options The options for the voxel.
   * @param options.rotation The major axis rotation of the voxel.
   * @param options.yRotation The Y rotation on the major axis. Applies to blocks with major axis of PY or NY.
   * @param options.stage The stage of the voxel.
   * @param options.source Whether the update is from the client or server. Defaults to "client".
   */
  updateVoxel = (
    vx: number,
    vy: number,
    vz: number,
    type: number,
    options: {
      rotation?: number;
      yRotation?: number;
      stage?: number;
      source?: "client" | "server";
    },
  ) => {
    const {
      rotation = PY_ROTATION,
      yRotation = 0,
      stage = 0,
      source = "client",
    } = options;
    this.updateVoxels(
      [{ vx, vy, vz, type, rotation, yRotation, stage }],
      source,
    );
  };

  /**
   * Expand a batch of updates so every coupled unit it touches changes
   * whole — the mirror of the server's update intake, run on every batch
   * `updateVoxels` receives. Exposed so a caller can learn the outcome of a
   * placement before committing to it (an anchor whose partner voxel is
   * occupied expands to nothing); the result is idempotent, so it can be
   * handed straight back to {@link World.updateVoxels}. See
   * {@link expandCoupledUpdates}.
   *
   * The intake's other rule runs here too: a wide block (one whose boxes
   * take up a voxel or more beyond its own) never shares space with another
   * solid block ({@link refuseBlockedWideUpdates}), so a screen hung into a
   * wall, or a block set into a standing screen, also comes back as nothing.
   */
  expandCoupledUpdates = (updates: BlockUpdate[]): BlockUpdate[] => {
    const expanded = expandCoupledBatch(
      {
        maxHeight: this.options.maxHeight,
        getBlockById: (id) => this.getBlockByIdSafe(id) ?? undefined,
        getVoxelAt: (vx, vy, vz) => this.getVoxelAt(vx, vy, vz),
        getVoxelRotationAt: (vx, vy, vz) => this.getVoxelRotationAt(vx, vy, vz),
        getVoxelStageAt: (vx, vy, vz) => this.getVoxelStageAt(vx, vy, vz),
      },
      updates,
    );
    return refuseBlockedWideUpdates(
      {
        getBlockById: (id) => this.getBlockByIdSafe(id) ?? undefined,
        getVoxelAt: (vx, vy, vz) => this.getVoxelAt(vx, vy, vz),
        getVoxelRotationAt: (vx, vy, vz) => this.getVoxelRotationAt(vx, vy, vz),
        getCollisionAABBsAt: (vx, vy, vz) =>
          this.getCollisionAABBsAt(vx, vy, vz),
        getWideBlocks: () => this.wideBlocks.blocks(),
        getWideBlocksCovering: (vx, vy, vz) =>
          this.wideBlocks.covering(vx, vy, vz),
      },
      expanded,
    );
  };

  /**
   * Mirror of the server's placement rule so the player who places a block
   * into water does not watch a block-shaped air pocket for a round trip.
   * The server's echo is authoritative and overwrites whatever this guessed.
   */
  private predictWaterlogging({ vx, vy, vz, type, stage = 0 }: BlockUpdate) {
    const current = this.getBlockAt(vx, vy, vz);
    if (!current) return null;

    const holdsFluid =
      current.isFluid || this.getVoxelWaterloggedAt(vx, vy, vz);
    const placed = this.getBlockByIdSafe(type);
    const canHold =
      (placed?.isWaterloggable ?? false) &&
      (!placed?.branch || branchHoldsWater(placed.branch, stage));
    if (!holdsFluid || !canHold) return null;

    const chunk = this.getChunkByPosition(vx, vy, vz);
    const level = chunk
      ? BlockUtils.extractFluidLevel(chunk.getRawValue(vx, vy, vz))
      : 0;
    return { isWaterlogged: true, waterlogLevel: level };
  }

  /**
   * This sends a list of block updates to the server and updates across the network. Block updates are queued to
   * {@link World.chunks | World.chunks.toUpdate} and scaffolded to the server {@link WorldClientOptions | WorldClientOptions.maxUpdatesPerUpdate} times
   * per tick. Keep in mind that for rotation and y-rotation, the value should be one of the following:
   *
   * - Rotation: {@link PX_ROTATION} | {@link NX_ROTATION} | {@link PY_ROTATION} | {@link NY_ROTATION} | {@link PZ_ROTATION} | {@link NZ_ROTATION}
   * - Y-rotation: 0 to {@link Y_ROT_SEGMENTS} - 1.
   *
   * This ignores blocks that are not defined, and also ignores rotations for blocks that are not {@link Block | Block.rotatable} (Same for if
   * block is not {@link Block | Block.yRotatable}).
   *
   * A batch written here remeshes on the urgent lane, ahead of everything
   * the server streams in, because it is the player's own edit. That holds
   * for `"server"` too, which only keeps the batch off the wire: the way to
   * show at once an edit that a method of the game's own commits.
   *
   * @param updates A list of updates to send to the server.
   * @param source `"client"` (the default) sends the updates to the server;
   * `"server"` writes them here only.
   */
  updateVoxels = (
    updates: BlockUpdate[],
    source: "client" | "server" = "client",
  ) => {
    this.checkIsInitialized("update voxels", false);

    // Coupled units (doors, tall plants) change whole, here exactly as they
    // will on the server: breaking either half predicts both gone, placing
    // the anchor predicts its partner too. Expanding before the send means
    // the server receives the same unit-shaped batch it would have produced.
    const voxelUpdates = this.expandCoupledUpdates(updates)
      .filter((update) => {
        if (update.vy < 0 || update.vy >= this.options.maxHeight) {
          return false;
        }

        const { vx, vy, vz, type, rotation, yRotation, stage } = update;

        const currId = this.getVoxelAt(vx, vy, vz);
        const currRot = this.getVoxelRotationAt(vx, vy, vz);
        const currStage = this.getVoxelStageAt(vx, vy, vz);

        if (!this.getBlockByIdSafe(type)) {
          console.warn(`Block ID ${type} does not exist.`);
          return false;
        }

        if (
          currId === type &&
          (rotation !== undefined ? currRot.value === rotation : false) &&
          (yRotation !== undefined ? currRot.yRotation === yRotation : false) &&
          (stage !== undefined ? currStage === stage : false)
        ) {
          return false;
        }

        return true;
      })
      .map((update) => {
        if (isNaN(update.rotation)) {
          update.rotation = 0;
        }

        if (!this.getBlockById(update.type).yRotatable) {
          update.yRotation = 0;
        }

        if (update.isWaterlogged === undefined) {
          const predicted = this.predictWaterlogging(update);
          update.isWaterlogged = predicted?.isWaterlogged ?? false;
          update.waterlogLevel = predicted?.waterlogLevel ?? 0;
        }

        return update;
      });

    if (
      source === "client" &&
      voxelUpdates.length > this.options.maxOptimisticClientUpdates
    ) {
      // Bulk edit: the optimistic local path would relight and remesh for
      // minutes (or OOM the tab), and its 1000-per-frame trickle to the
      // server means a mid-edit reload silently loses the rest. Ship the
      // whole batch to the server now; the tick-batched echo brings the
      // world up to date through the incremental queue.
      for (
        let start = 0;
        start < voxelUpdates.length;
        start += this.options.maxUpdatesPerUpdate
      ) {
        this.pushBulkUpdatePacket(
          voxelUpdates.slice(start, start + this.options.maxUpdatesPerUpdate),
        );
      }
      return;
    }

    // Whatever `source` says about sending, a batch written here is this
    // client's own doing and remeshes on the urgent lane: a click whose
    // result is predicted (server-sourced, committed by a method) has to
    // show as fast as one that is sent as it is. A bulk batch stays on the
    // regular lane, where it cannot take every urgent worker.
    const isOwnEdit =
      voxelUpdates.length <= this.options.maxOptimisticClientUpdates;
    this.blockUpdatesQueue.push(
      ...voxelUpdates.map((update) => ({ source, update, isOwnEdit })),
    );

    this.processClientUpdates();
  };

  private convertServerUpdates(
    updates: UpdateProtocol[],
  ): PendingBlockUpdate[] {
    const blockUpdates: PendingBlockUpdate[] = [];
    let outside: UpdateProtocol[] | undefined;
    const ordered = this.options.orderedChunkReloads;
    const reloads = this.chunkPipeline.getReloads();
    const backlog = this.queuedBlockUpdates > 0 || this.isTrackingChunks;

    for (const update of updates) {
      const { vx, vy, vz, voxel } = update;

      if (vy < 0 || vy >= this.options.maxHeight) continue;

      // The server routes an update to every client interested in its chunk
      // or in a chunk its light can spill into, and interest starts at the
      // request, so updates reach chunks with no voxel data here yet. There
      // is nothing to write into (and light analysis against a missing chunk
      // would dereference null blocks), but dropping one is only safe when
      // the snapshot this client applies later is newer than it.
      // A chunk stays ready while a replacement waits for its frame.
      // Comparing with that old data can suppress a real update or write
      // it into the outgoing buffer. Mesh-only packets replace no words.
      const chunk = this.getChunkByPosition(vx, vy, vz);
      if (
        !chunk?.isReady ||
        (reloads.size &&
          (ordered || this.refreshingSnapshots.has(chunk.voxelSnapshotId)) &&
          reloads.get(chunk.name)?.data.voxels?.byteLength)
      ) {
        const chunkName = ChunkUtils.getChunkName(
          ChunkUtils.mapVoxelToChunk([vx, vy, vz], this.options.chunkSize),
        );
        if (!chunk?.isReady) (outside ??= []).push(update);
        if (this.chunkPipeline.getStage(chunkName) !== null) {
          // Requested, or its snapshot is waiting to be applied: that
          // snapshot can predate this update (the server sends LOAD then
          // UPDATE in order, and a received chunk sits in the processing
          // queue for frames at a join), so the update is replayed once the
          // chunk's data lands instead of being lost to it.
          this.heldServerUpdates.hold(chunkName, update);
        } else if (!warnedUnloadedUpdateChunks.has(chunkName)) {
          // Not asked for (a light-spill neighbour of an interested chunk):
          // any snapshot requested later is taken after this update.
          warnedUnloadedUpdateChunks.add(chunkName);
          console.debug(
            `[world] Skipping server block update at (${vx}, ${vy}, ${vz}): chunk ${chunkName} is outside this client's chunks.`,
          );
        }
        continue;
      }

      const type = BlockUtils.extractID(voxel);
      const rotation = BlockUtils.extractRotation(voxel);
      const [rotationValue, yRotationValue] = BlockRotation.decode(rotation);
      // A block whose rotation bits are state keeps its byte as it came: the
      // rotation decode above folds most of its values to "up".
      const stateBits = stateBitsOf(this.getBlockByIdSafe(type), voxel);
      const stage = BlockUtils.extractStage(voxel);
      const isWaterlogged = BlockUtils.extractWaterlogged(voxel);
      const waterlogLevel = BlockUtils.extractWaterlogLevel(voxel);

      // An earlier queued write can change this word before our turn,
      // even when the later update restores the current value.
      let needsUpdate = backlog || blockUpdates.length > 0;
      if (!needsUpdate) {
        const currentRotation = this.getVoxelRotationAt(vx, vy, vz);
        needsUpdate =
          this.getVoxelAt(vx, vy, vz) !== type ||
          currentRotation.value !== rotation.value ||
          currentRotation.yRotation !== rotation.yRotation ||
          this.getVoxelStageAt(vx, vy, vz) !== stage ||
          this.getVoxelWaterloggedAt(vx, vy, vz) !== isWaterlogged ||
          this.getVoxelWaterlogLevelAt(vx, vy, vz) !== waterlogLevel ||
          (stateBits !== undefined &&
            stateBits !== ((this.getRawVoxelAt(vx, vy, vz) >>> 16) & 0xff));
      }

      if (needsUpdate) {
        const entry: PendingBlockUpdate = {
          source: "server",
          update: {
            vx,
            vy,
            vz,
            type,
            rotation: rotationValue,
            yRotation: yRotationValue,
            stateBits,
            stage,
            isWaterlogged,
            waterlogLevel,
          },
        };
        // Worker serialization can replace the buffer mid-batch. Retain
        // only the payload identity, without keeping the chunk alive.
        if (ordered || this.refreshingSnapshots.has(chunk.voxelSnapshotId))
          entry.snapshot = chunk.voxelSnapshotId;
        blockUpdates.push(entry);
      }
    }

    if (outside)
      queueLightSpillRefresh(
        outside,
        this,
        this.chunkRefreshQueue,
        this.refreshingSnapshots,
      );
    return blockUpdates;
  }

  /**
   * Land a server UPDATE batch in the world.
   *
   * Order is the whole contract: the server commits writes in sequence, so
   * two batches touching one voxel must apply in arrival order or the stale
   * word wins. A small batch therefore never jumps a backlog that is still
   * draining — it queues behind it. Small batches with nothing ahead of them
   * apply now, but only under the per-frame budget; whatever the budget
   * leaves spills into the same queue, so a burst of fluid ticks costs a
   * bounded slice of each frame instead of one long one. Bulk echoes (agent
   * fills, large direct edits) always take the queue so a 50k-voxel tick
   * batch cannot freeze the main thread the way a synchronous relight would.
   */
  private ingestServerUpdates(updates: UpdateProtocol[]) {
    const blockUpdates = this.convertServerUpdates(updates);
    if (blockUpdates.length === 0) return;

    const backlogAhead = this.queuedBlockUpdates > 0 || this.isTrackingChunks;
    if (
      backlogAhead ||
      blockUpdates.length > this.options.maxImmediateServerUpdates
    ) {
      this.blockUpdatesQueue.push(...blockUpdates);
      this.processClientUpdates();
      return;
    }

    this.applyServerUpdatesImmediately(blockUpdates);
  }

  private applyServerUpdatesImmediately(blockUpdates: PendingBlockUpdate[]) {
    this.isTrackingChunks = true;

    const applied = this.processLightUpdates(blockUpdates);

    this.flushAccumulatedLightOps();
    this.isTrackingChunks = false;

    // Remesh immediately from the applied voxel data. Waiting on light
    // workers left broken blocks as ghost meshes whenever a light job
    // stalled or was still in flight — the voxel was already air (drops
    // spawned) but the chunk mesh never updated. Light completion still
    // remeshes again with corrected lighting via applyBatchResults.
    this.processDirtyChunks();

    if (applied < blockUpdates.length) {
      // The budget ran out mid-batch. Nothing is queued (that is how this
      // path was reached), so the tail lands at the head of the queue and
      // continues next frame in order — deferred, because this frame has
      // already spent its slice.
      for (let i = applied; i < blockUpdates.length; i++) {
        this.blockUpdatesQueue.push(blockUpdates[i]);
      }
      this.processClientUpdates(true);
    }
  }

  /**
   * Propagate light nodes outward through the loaded chunks. The algorithm
   * itself lives in {@link "./lighting"} and senses the world through the
   * {@link VoxelLightVolume} slice this class satisfies.
   */
  floodLight(
    queue: LightNode[],
    color: LightColor,
    min?: Coords3,
    max?: Coords3,
  ) {
    floodLight(this, queue, color, min, max);
  }

  public removeLight(voxel: Coords3, color: LightColor) {
    removeLight(this, voxel, color);
  }

  /**
   * Batch remove light from multiple voxels that previously emitted the same light color.
   * This drastically improves performance when many contiguous light sources are removed at once.
   */
  public removeLightsBatch(voxels: Coords3[], color: LightColor) {
    removeLightsBatch(this, voxels, color);
  }

  /**
   * Record that a block texture was written: drop every cached
   * {@link makeBlockMesh} group and advance
   * {@link blockTextureGeneration}. A face whose material swaps its map —
   * every own-texture face does — would otherwise leave the cached mesh
   * showing whatever the map used to be. Meshes already handed out keep their
   * textures; the next build is current.
   */
  private noteBlockTextureWritten() {
    this.blockMeshCache.clear();
    this.blockTextureGeneration += 1;
  }

  /**
   * Get a mesh of the model of the given block.
   *
   * @param id The ID of the block.
   * @param options The options of creating this block mesh.
   * @param options.material The type of material to use for this generated mesh.
   * @param options.separateFaces: Whether or not to separate the faces of the block into different meshes.
   * @param options.crumbs: Whether or not to mess up the block mesh's faces and UVs to make it look like crumbs.
   * @param options.centered: Whether or not to center the geometry vertices around origin (default: false).
   * @param options.cached: Whether to return a cached mesh if available (default: false). When true, the same mesh instance is returned for identical options. Callers should clone the mesh if they need to modify it.
   * @returns A 3D mesh (group) of the block model.
   */
  makeBlockMesh = (
    idOrName: number | string,
    options: Partial<{
      separateFaces: boolean;
      crumbs: boolean;
      material: "basic" | "standard";
      centered: boolean;
      cached: boolean;
    }> = {},
  ) => {
    this.checkIsRegistryLoaded("make block mesh");

    if (!idOrName) {
      return null;
    }

    const block = this.getBlockOf(idOrName);
    if (!block) return null;

    const { separateFaces, crumbs, material, centered, cached } = {
      separateFaces: false,
      crumbs: false,
      material: "basic",
      centered: false,
      cached: false,
      ...options,
    };

    const canCache = cached && !crumbs && !separateFaces;

    if (canCache) {
      const cacheKey = `${block.id}-${material}-${centered}`;
      const cachedMesh = this.blockMeshCache.get(cacheKey);
      if (cachedMesh) return cachedMesh;
    }

    let { faces } = block;
    const { isSeeThrough, dynamicPatterns } = block;

    if (dynamicPatterns && dynamicPatterns.length > 0) {
      faces = this.getBlockFacesForDynamicPatterns(block.id, dynamicPatterns);
    }

    const geometries = new Map<
      string,
      {
        identifier: string;
        positions: number[];
        uvs: number[];
        indices: number[];
        material: MeshStandardNodeMaterial | MeshBasicNodeMaterial;
        faces: Block["faces"];
      }
    >();

    faces.forEach((face, index) => {
      const faceScale = crumbs && separateFaces ? Math.random() + 0.5 : 1;

      const { corners, name, range } = face;

      const identifier = `${block.name}-${name}-${
        separateFaces ? index : "all"
      }`;

      let geometry = geometries.get(identifier);

      if (!geometry) {
        const chunkMat = this.getBlockFaceMaterial(block.id, name);

        const matOptions = displayCopyMaterialOptions(
          { isSeeThrough },
          chunkMat?.map,
        );

        const mat =
          material === "basic"
            ? new MeshBasicNodeMaterial(matOptions)
            : new MeshStandardNodeMaterial(matOptions);

        // An own-texture face may animate lazily off its face material's
        // draws; a display copy of the block on screen counts as one, and
        // takes up the face's art once it is painted over its placeholder.
        if (
          chunkMat &&
          (block.independentFaces.has(name) || block.isolatedFaces.has(name))
        ) {
          forwardDraws(mat, chunkMat, { followMap: true });
        }

        geometry = {
          identifier,
          positions: [],
          uvs: [],
          indices: [],
          material: mat,
          faces: [],
        };
      }

      const { positions, uvs, indices } = geometry;
      geometry.faces.push(face);

      const ndx = Math.floor(positions.length / 3);
      let { startU, endU, startV, endV } = range;

      if (crumbs) {
        if (Math.random() < 0.5) {
          startU = startU + ((endU - startU) / 2) * Math.random();
          endV = endV - ((endV - startV) / 2) * Math.random();
        } else {
          endU = endU - ((endU - startU) / 2) * Math.random();
          startV = startV + ((endV - startV) / 2) * Math.random();
        }
      }

      corners.forEach(({ uv, pos }) => {
        const offset = centered ? 0.5 : 0;
        positions.push(...pos.map((p) => p * faceScale - offset));
        uvs.push(
          uv[0] * (endU - startU) + startU,
          uv[1] * (endV - startV) + startV,
        );
      });

      indices.push(ndx, ndx + 1, ndx + 2, ndx + 2, ndx + 1, ndx + 3);

      geometries.set(identifier, geometry);
    });

    const group = new Group();

    geometries.forEach(
      ({ identifier, positions, uvs, indices, material, faces }) => {
        const geometry = new BufferGeometry();
        geometry.setAttribute(
          "position",
          new Float32BufferAttribute(positions, 3),
        );
        geometry.setAttribute("uv", new Float32BufferAttribute(uvs, 2));
        geometry.setIndex(indices);
        computeFlatNormals(geometry, positions);
        geometry.computeBoundingSphere();
        singlePassWhenOneFacing(
          material,
          geometry.getAttribute("normal")?.array,
        );
        const mesh = new Mesh(geometry, material);
        mesh.name = identifier;
        if (isSeeThrough) this.splitDisplayCopyTexels(mesh, material, faces);
        group.add(mesh);
      },
    );

    group.name = block.name;

    if (!centered) {
      group.position.x -= 0.5;
      group.position.y -= 0.5;
      group.position.z -= 0.5;
    }

    if (canCache) {
      const cacheKey = `${block.id}-${material}-${centered}`;
      this.blockMeshCache.set(cacheKey, group);
    }

    return group;
  };

  /**
   * A see-through display copy drawing order-independently: its solid
   * texels keep the copy's depth write, its translucent ones blend, as on
   * the block's chunk mesh.
   */
  private splitDisplayCopyTexels(
    mesh: Mesh,
    material: Material,
    faces: Block["faces"],
  ) {
    const split = this.seeThroughTexels;
    if (!split) return;
    const cuts = {
      hole: Math.max(material.alphaTest, 1 / 255),
      solid: split.cuts.solid,
    };
    const map = (material as MeshBasicNodeMaterial).map;
    const atlas = this.chunkRenderer.materials.get(SHARED_OPAQUE_MATERIAL_KEY)
      ?.map as AtlasTexture | undefined;
    const classes: TexelClasses = { solid: false, translucent: false };
    for (const face of faces) {
      mergeTexelClasses(
        classes,
        atlas && map === atlas
          ? atlas.rangeTexelClasses(face.range, cuts)
          : textureTexelClasses(map, cuts),
      );
    }
    split.apply(
      mesh,
      material,
      texelPlanOf(material, classes, canCutSolidTexels(material)),
    );
  }

  hasCustomBlockMaterial = (id: number) => {
    return (
      this.customMaterialBlockIds.has(id) || this.glassOwnMaterialIds.has(id)
    );
  };

  /**
   * Register a sway profile for a cutout block instead of compiling it a
   * bespoke material: the block stays in its shared cutout bucket and its
   * quads carry the profile's index into {@link swayProfileTable}.
   * Parameter defaults mirror `customShaders.sway`; `isCrossShaded` selects
   * the flattened cross-quad shading (fixed sun incidence, no face shade).
   *
   * A rooted plant bends from its root, and a plant set into a block lower
   * than its cell (a sunk garden bed) is rooted below its cell's floor: at
   * the floor of its hitbox, the rule the mesher steps a stack's vertices
   * by (`stack_root_y`). The profile carries that offset, so the two agree
   * for any block. Such a plant needs a stack group to bend; without one
   * it holds still. It also makes way for the feet in {@link parting} and
   * shakes with the crown it is in ({@link shaking}).
   *
   * A block that stands alone in its cell (a crossed plant, a crop) sways
   * as one thing: every vertex of it at one height takes the same push, so
   * its sheets lean together. A block with a face on its cell's side (a
   * leaf cube) tiles with its neighbours and moves vertex by vertex, which
   * keeps the seams between them closed (`swaysAsOne`, vertex-layout.ts).
   * The same holds for a fixed sway set with {@link customizeMaterial}.
   */
  setBlockSway = (
    idOrName: number | string,
    options: Partial<{
      speed: number;
      amplitude: number;
      scale: number;
      rooted: boolean;
      yScale: number;
      isCrossShaded: boolean;
    }> = {},
  ) => {
    this.checkIsRegistryLoaded("set block sway");

    const block = this.getBlockOf(idOrName);
    const { speed, amplitude, scale, rooted, yScale, isCrossShaded } = {
      speed: 1,
      amplitude: 0.1,
      scale: 1,
      rooted: false,
      yScale: 1,
      isCrossShaded: false,
      ...options,
    };
    const rootY = swayRootY(block.aabbs);

    const signature = [
      speed,
      amplitude,
      scale,
      rooted ? 1 : 0,
      yScale,
      isCrossShaded ? 1 : 0,
      rootY,
    ].join(",");

    let index = this.swayProfileIndexBySignature.get(signature);
    if (index === undefined) {
      if (this.swayProfileCount >= this.options.swayProfileCapacity) {
        throw new Error(
          `Sway profile table is full (capacity ${this.options.swayProfileCapacity}); raise WorldClientOptions.swayProfileCapacity.`,
        );
      }
      if (this.swayProfileCount > SWAY_PROFILE_MASK) {
        throw new Error(
          `A vertex's sway lane holds profiles up to ${SWAY_PROFILE_MASK}; this would be profile ${this.swayProfileCount}.`,
        );
      }
      index = this.swayProfileCount++;
      const table = this.swayProfileTable.value;
      table[index * 2].set(speed, amplitude, scale, yScale);
      table[index * 2 + 1].set(rooted ? 1 : 0, isCrossShaded ? 1 : 0, rootY, 0);
      this.swayProfileIndexBySignature.set(signature, index);
    }

    this.swayProfileIndexByVoxel.set(block.id, index);
  };

  /**
   * Give a block (or one of its faces) a shading of its own: a fixed sway
   * baked into its program (`customShaders.sway`), a different kind (a
   * fluid drawn as a see-through surface), or hooks that remap its texture
   * or replace its lit colour (`ChunkShadingHooks`). The block leaves any
   * shared bucket for its own material; meshes keep that material and pick
   * the new program up on their next draw.
   */
  customizeMaterial = (
    idOrName: number | string,
    faceName: string | null = null,
    customization: Partial<ChunkMaterialOptions> = {},
  ) => {
    this.checkIsRegistryLoaded("customize material");

    // Opting out has to precede the material lookup: the bucket resolution
    // reads this set, and a block-level customization on a shared-bucket
    // block must land on the block's own material, never the shared one.
    if (faceName === null) {
      const id = this.getBlockOf(idOrName).id;
      this.customMaterialBlockIds.add(id);
      this.releaseBlendedBlocks(id);
    }

    let mat = this.getBlockFaceMaterial(idOrName, faceName);

    if (!mat) {
      throw new Error(
        `Could not find material for block ${idOrName} and face ${faceName}`,
      );
    }

    const sharedFaceError = sharedFaceCustomizationError(
      this.getBlockOf(idOrName).name,
      faceName,
      mat,
      this.chunkRenderer.materials,
    );
    if (sharedFaceError) throw sharedFaceError;

    // Shared solid shapes retain a per-id alias until a caller customizes
    // one. Detach at that boundary so a bespoke shading cannot change the
    // atlas material used by every ordinary terrain section.
    if (
      faceName === null &&
      mat === this.chunkRenderer.materials.get(SHARED_OPAQUE_MATERIAL_KEY)
    ) {
      mat = forkChunkMaterial(mat);
      this.chunkRenderer.materials.set(`${this.getBlockOf(idOrName).id}`, mat);
    }

    mat.setVariant(customization);
    if (
      faceName === null &&
      (this.gpuOpaqueBlockIds.size || this.standaloneCutoutIds.size)
    ) {
      // A warmup may have checked this block before it had its own shader.
      this.blockGpuBuckets.delete(String(this.getBlockOf(idOrName).id));
    }
    this.replanSeeThroughTexels(mat);

    return mat;
  };

  /**
   * The next {@link prepareTransparency} re-plans every see-through mesh
   * drawn with `changed` (every one, without it) from scratch: its shader or
   * its bucket changed, and its texel forks copied the old.
   */
  private replanSeeThroughTexels(changed?: Material) {
    if (!this.seeThroughTexels) return;
    this.bucketBlocks = null;
    this.bucketTexelClasses.clear();
    if (changed) this.seeThroughTexels.forget(changed);
    for (const mesh of this.seeThroughMeshes) {
      if (!changed || this.seeThroughBases.get(mesh) === changed) {
        delete mesh.userData.texelPlan;
      }
    }
    this.seeThroughPlanGeneration = -1;
  }

  customizeBlockDynamic = (
    idOrName: number | string,
    fn: Block["dynamicFn"],
  ) => {
    this.checkIsRegistryLoaded("customize block dynamic");

    const block = this.getBlockOf(idOrName);

    if (!block) {
      throw new Error(
        `Block with ID ${idOrName} does not exist, could not overwrite dynamic function.`,
      );
    }

    block.dynamicFn = fn;
  };

  /**
   * Load the server's block registry ahead of its INIT: the blocks, their
   * chunk materials and texture atlas, and the mesh and light workers'
   * registries. Everything that only paints or customizes blocks (the
   * `apply*` and `customize*` calls, block meshes) can then start while the
   * join is still on the wire, instead of after it.
   *
   * `blocks` must be the registry exactly as the server sent it under
   * `digest` (the network's parsed copy of the registry it holds, which the
   * INIT that leaves the registry out is completed with), and is mutated as
   * {@link initialize} would. `sectionExtent` is the chunk shape the world
   * expects (the last INIT's, say); the materials' vertex quantization
   * follows it and is corrected at {@link initialize} if the INIT disagrees.
   * {@link initialize} then keeps all of it when its INIT names the same
   * registry, and refuses to mix registries when it names another: it emits
   * `world-definition-changed` and throws.
   */
  preloadRegistry(
    blocks: Record<string, unknown>,
    digest: string,
    sectionExtent?: { chunkSize: number; maxHeight: number; subChunks: number },
  ): Promise<void> {
    this.checkIsInitialized("preload the block registry");
    if (this.isRegistryLoaded || this.registryPreload) {
      throw new Error("The block registry has already been loaded.");
    }
    // Held for initialize, which must never load a second registry over one
    // still loading: it waits for this, then claims it.
    this.registryPreload = (async () => {
      if (sectionExtent) {
        const { chunkSize, maxHeight, subChunks } = sectionExtent;
        this.options = { ...this.options, chunkSize, maxHeight, subChunks };
      }
      this.chunkPositionUnits = positionUnitsPerBlock(this.options);
      this.loadBlockRegistry(blocks);
      await loadChunkMaterials(this);
      this.applyGlassDeclarations();
      this.postRegistryToWorkers();
      this.preloadedRegistry = {
        digest,
        blocks,
        positionUnits: this.chunkPositionUnits,
      };
      this.isRegistryLoaded = true;
    })();
    return this.registryPreload;
  }

  /** A {@link preloadRegistry} in progress or done. */
  private registryPreload: Promise<void> | null = null;

  /** The digest of the registry {@link preloadRegistry} loaded, if any. */
  get preloadedRegistryDigest(): string | null {
    return this.preloadedRegistry?.digest ?? null;
  }

  /**
   * The preloaded registry, when the INIT carries the same one: the very
   * objects, or the registry its digest names. Null when nothing was
   * preloaded. A preloaded registry the INIT does not name cannot be mixed
   * with its chunks: that is a definition change.
   */
  private claimPreloadedRegistry(
    blocks: unknown,
    extra: Record<string, unknown>,
  ) {
    const preloaded = this.preloadedRegistry;
    if (!preloaded) return null;
    this.preloadedRegistry = null;
    if (
      blocks === preloaded.blocks ||
      extra.registryDigest === preloaded.digest
    ) {
      return preloaded;
    }
    const next =
      typeof extra.registryDigest === "string"
        ? extra.registryDigest
        : "(none)";
    this.emitChunkEvent("world-definition-changed", {
      previous: `registry:${preloaded.digest}`,
      next: `registry:${next}`,
    });
    throw new Error(
      `The INIT names block registry ${next}, not the ${preloaded.digest} preloaded`,
    );
  }

  /**
   * A preloaded registry was loaded with the overrides the host declared;
   * the INIT names the world's. Different lists cannot be mixed: the
   * materials and the workers already hold the declared blocks.
   */
  private claimPreloadedBlockOverrides(serverOverrides: BlockOverride[]) {
    const previous = this.appliedBlockOverridesKey ?? blockOverridesKey([]);
    const next = blockOverridesKey(serverOverrides);
    if (previous === next) return;
    this.emitChunkEvent("world-definition-changed", {
      previous: `block-overrides:${previous}`,
      next: `block-overrides:${next}`,
    });
    throw new Error(
      "The INIT names block overrides the preloaded registry was not loaded with; declare the world's list with setBlockOverrides before preloadRegistry",
    );
  }

  /** Re-quantize the preloaded chunk materials when the INIT's chunk shape
   * turned out to differ from the one they were made for. */
  private requantizePreloadedMaterials(positionUnits: number) {
    if (positionUnits === this.chunkPositionUnits) return;
    for (const material of this.chunkRenderer.materials.values()) {
      if (material.userData.isQuantized !== true) continue;
      material.positionUnits = this.chunkPositionUnits;
    }
  }

  private postRegistryToWorkers() {
    // Both mesh pools read the one copy written here, and a worker that
    // later replaces another is written a new one: it is most of the size of
    // the registry, and nothing else on the page needs it.
    let written: MeshRegistry | null = this.registry.encodeForMeshing();
    const initMesher = () => ({
      type: "init",
      registry: written ?? this.registry.encodeForMeshing(),
    });
    this.meshWorkerPool.broadcast(initMesher);
    this.urgentMeshWorkerPool.broadcast(initMesher);
    written = null;

    this.lightWorkerPool.broadcast(() => ({
      type: "init",
      registryData: this.registry.serializeForLight(),
    }));
  }

  /** Normalize the server's block definitions and index them by id and name. */
  private loadBlockRegistry(blocks: Record<string, any>) {
    this.voxelScanIndex = undefined;
    Object.keys(blocks).forEach((name) => {
      const block = blocks[name];
      const { id, aabbs, isDynamic } = block;

      const lowerName = name.toLowerCase();

      block.independentFaces = new Set();
      block.isolatedFaces = new Set();
      if (typeof block.lightAttenuation !== "number") {
        block.lightAttenuation = 0;
      }
      if (typeof block.stackGroup !== "number") {
        block.stackGroup = 0;
      }
      if (!Array.isArray(block.coupledParts)) {
        block.coupledParts = [];
      }
      block.isCoupledAnchor = block.isCoupledAnchor === true;
      block.isAnimated = block.isAnimated === true;
      if (typeof block.castsShadow !== "boolean") {
        block.castsShadow = null;
      }

      block.faces.forEach((face) => {
        if (face.independent) {
          block.independentFaces.add(face.name);
        }
        if (face.isolated) {
          block.isolatedFaces.add(face.name);
        }
      });

      block.aabbs = aabbs.map(
        ({ minX, minY, minZ, maxX, maxY, maxZ }) =>
          new AABB(minX, minY, minZ, maxX, maxY, maxZ),
      );

      block.branch = block.branch ?? null;
      if (!Array.isArray(block.branchSockets)) {
        block.branchSockets = [];
      }
      block.branchShell = block.branchShell ?? false;
      block.rotationBitsAreState = block.rotationBitsAreState ?? false;

      if (isDynamic) {
        block.dynamicFn =
          block.branch || block.branchShell
            ? (pos) => ({
                aabbs: this.getBranchAABBsAt(block, pos[0], pos[1], pos[2]),
                faces: block.faces,
                isTransparent: block.isTransparent,
              })
            : () => {
                return {
                  aabbs: block.aabbs,
                  faces: block.faces,
                  isTransparent: block.isTransparent,
                };
              };
      }

      // Guarantee the `isLight` flag is correctly set even if the server did not provide it
      // A block is considered a light source if any coloured component is non-zero.
      block.isLight =
        (block.redLightLevel ?? 0) > 0 ||
        (block.greenLightLevel ?? 0) > 0 ||
        (block.blueLightLevel ?? 0) > 0;

      this.registry.blocksByName.set(lowerName, block);
      this.registry.blocksById.set(id, block);
      this.registry.nameMap.set(lowerName, id);
      this.registry.idMap.set(id, lowerName);
    });

    // The world's own changes to the server's blocks, on copies (the
    // objects above may be shared with a preloaded or cached registry).
    if (this.blockOverrides.length > 0) {
      const { unknown } = applyBlockOverrides(
        this.registry,
        this.blockOverrides,
      );
      if (unknown.length > 0) {
        console.warn(
          `[block overrides] no block named ${unknown.map((name) => `"${name}"`).join(", ")}; left out`,
        );
      }
    }
    this.appliedBlockOverridesKey = blockOverridesKey(this.blockOverrides);
    this.gpuOpaqueBlockIds.clear();
    if (this.drawsGpuTerrain && this.options.gpuOpaqueBlocks) {
      for (const name of this.options.gpuOpaqueBlocks) {
        const id = this.registry.nameMap.get(name.toLowerCase());
        if (id === undefined) {
          console.warn(
            `[gpuOpaqueBlocks] Unknown block "${name}". Use its registered name.`,
          );
          continue;
        }
        this.gpuOpaqueBlockIds.add(id);
      }
    }

    this.standaloneCutoutIds.clear();
    this.resolveAtlasGroup("gpuStandaloneCutouts", this.standaloneCutoutIds);

    // The client's looks over the server's blocks, after the world's own.
    this.displayBlocks = null;
    this.displayVoxelsByChunk.clear();
    if (this.displayBlockOverrides.length > 0) {
      if (!this.options.clientOnlyMeshing) {
        console.warn(
          "[display overrides] this world is drawn from the server's meshes: its blocks stay the server's",
        );
      } else {
        const displayBlocks = applyDisplayBlockOverrides(
          this.registry,
          this.displayBlockOverrides,
        );
        if (displayBlocks.unknown.length > 0) {
          console.warn(
            `[display overrides] no block named ${displayBlocks.unknown.map((name) => `"${name}"`).join(", ")}; left out`,
          );
        }
        if (displayBlocks.serverBlocks.size > 0) {
          this.displayBlocks = displayBlocks;
        }
      }
    }
    this.blendedBlockIds.clear();
    // A later material change must be able to rebuild the loaded
    // sections without asking the server for a voxel edit.
    if (
      this.options.clientOnlyMeshing &&
      !this.renderEffectsState.translucentShadows
    ) {
      this.resolveAtlasGroup("gpuBlendedBlocks", this.blendedBlockIds);
    }
    this.captureBlendedAtlasMembers();
  }

  /**
   * The static atlas groups share culling and shadow rules, but differ
   * in depth writes and the vertex layout baked into the material.
   */
  private resolveAtlasGroup(
    option: "gpuStandaloneCutouts" | "gpuBlendedBlocks",
    ids: Set<number>,
  ) {
    const names = this.options[option];
    if (!this.drawsGpuTerrain || !this.orderIndependent || !names) return;
    for (const name of names) {
      const id = this.registry.nameMap.get(name.toLowerCase());
      const block =
        id === undefined ? undefined : this.registry.blocksById.get(id);
      if (!block) {
        console.warn(
          `[${option}] Unknown block "${name}". Use its registered name.`,
        );
        continue;
      }
      if (
        !block.isSeeThrough ||
        block.isFluid ||
        block.isPlant ||
        block.isAnimated ||
        block.isDynamic ||
        block.isEntity ||
        blockCastsShadow(block) ||
        sharedCutoutMaterialKeyFor(block) !== null
      )
        continue;
      if (option === "gpuStandaloneCutouts") {
        if (block.transparentStandalone && !block.faces.some(isOwnTextureFace))
          ids.add(block.id);
      } else if (
        isMainThreadSortedBlock(block) &&
        !block.dynamicPatterns?.length &&
        !block.branch &&
        !block.branchShell &&
        !everyFaceOf(block).some(isOwnTextureFace) &&
        (block as { connected?: unknown }).connected == null &&
        !this.hasCustomBlockMaterial(block.id) &&
        !this.glassOpticsOf(block)
      ) {
        ids.add(block.id);
      }
    }
  }

  /**
   * Initialize the world with the data received from the server. This includes populating
   * the registry, setting the options, and creating the texture atlas.
   */
  async initialize() {
    if (this.isInitialized) {
      console.warn("World has already been isInitialized.");
      return;
    }

    if (this.initialData === null) {
      throw new Error(
        "World has not received any initialization data from the server.",
      );
    }

    // A failed preload left nothing claimable: the INIT's registry loads below.
    await this.registryPreload?.catch(() => {});

    const { blocks, items, options, stats, ...extra } = this.initialData;
    this.extraInitData = extra;

    // The far layer draws only for a world that samples it; the fog range
    // follows (it reaches the far layer's edge when there is one).
    this.farTerrain.configure(options?.farTerrain ?? null);
    this.applyBaseFogRange();

    this._time = stats.time;
    this._day = stats.day ?? 0;
    this.clockSyncedAt = performance.now() / 1000;

    // Loading the items registry
    if (items && Array.isArray(items)) {
      this.items.initialize(items as ItemDef[]);
    }

    // Loading the block registry, unless it was preloaded from the very
    // registry this INIT names (see preloadRegistry).
    const serverOverrides = readBlockOverrides(extra[BLOCK_OVERRIDES_INIT_KEY]);
    const preloaded = this.claimPreloadedRegistry(blocks, extra);
    if (preloaded) {
      this.claimPreloadedBlockOverrides(serverOverrides);
    } else {
      // The server's list is the world's: a remesh here must match its mesh.
      if (
        this.blockOverrides.length > 0 &&
        blockOverridesKey(this.blockOverrides) !==
          blockOverridesKey(serverOverrides)
      ) {
        console.warn(
          "[block overrides] the declared overrides differ from the server's; the server's apply",
        );
      }
      this.blockOverrides = serverOverrides;
      this.loadBlockRegistry(blocks);
    }

    // Loading the options
    this.options = {
      ...this.options,
      ...options,
    };

    this.chunkPositionUnits = positionUnitsPerBlock(this.options);

    // The cloud deck grows from the server's world seed, so every client of
    // this world sees the same clouds; a seed named in cloudsOptions is a
    // deliberate override and stays.
    const isCloudSeedAutomatic = (this.options.cloudsOptions.seed ?? -1) === -1;
    if (isCloudSeedAutomatic && typeof this.options.seed === "number") {
      this.clouds.setSeed(this.options.seed);
      this.volumetricClouds?.setSeed(this.options.seed);
    }

    // Only now are the server's chunk dimensions known; a graph keyed with
    // the client defaults would never find the camera's own section.
    this.sectionVisibility = this.options.isCullingChunksByOcclusion
      ? new SectionVisibilityGraph({
          reuseSectionVisibility: this.options.reuseSectionVisibility,
          subChunks: this.options.subChunks,
          chunkSize: this.options.chunkSize,
          maxHeight: this.options.maxHeight,
        })
      : null;
    this.sightField = this.makeSightField();

    if (typeof this.options.waterLevel === "number") {
      this.chunkRenderer.shaderLightingUniforms.waterLevel.value =
        this.options.waterLevel;
    }

    this.physics.options = this.options;

    if (preloaded) {
      this.requantizePreloadedMaterials(preloaded.positionUnits);
    } else {
      await loadChunkMaterials(this);
      this.applyGlassDeclarations();
      this.postRegistryToWorkers();
    }

    this.isInitialized = true;
    this.isRegistryLoaded = true;
    this.renderRadius = this.options.defaultRenderRadius;

    if (this.initialEntities) {
      this.handleEntities(this.initialEntities);
      this.initialEntities = null;
    }
  }
  update(
    position: Vector3 = new Vector3(),
    direction: Vector3 = new Vector3(),
    camera?: Camera,
    isSpectating = false,
  ) {
    if (!this.isInitialized) {
      return;
    }

    // Stepped by the frame's own time, so a callback that began late
    // still moves the world one refresh's worth.
    this.timer.update(frameNow());
    const delta = frameStep(this.timer.getDelta());
    this.lastFrameMs = delta * 1000;
    this.streamPacer.startFrame(this.lastFrameMs);
    this.meshView.x = direction.x;
    this.meshView.z = direction.z;

    const center = ChunkUtils.mapVoxelToChunk(
      position.toArray() as Coords3,
      this.options.chunkSize,
    );
    if (this.options.doesTickTime) {
      const { day, time } = advanceWorldClock(
        { day: this._day, time: this._time },
        clockStepSince(delta, performance.now() / 1000, this.clockSyncedAt),
        this.options.timePerDay,
      );
      this.clockSyncedAt = -Infinity;
      this._day = day;
      this._time = time;
    }

    const startOverall = performance.now();

    this.isTicking = true;
    const previousCenter = this.centerChunk;
    this.streamDestination = undefined;
    this.advancedFootprint = false;
    this.centerChunk = center;
    this.centerY = position.y;
    this.updateDistantCullState();

    const startMaintainChunks = performance.now();
    this.maintainChunks(center);
    const maintainChunksDuration = performance.now() - startMaintainChunks;

    const startRequestChunks = performance.now();
    this.updateStreamFocus(position, previousCenter, startRequestChunks);
    this.requestChunks(center, direction);
    const requestChunksDuration = performance.now() - startRequestChunks;

    const startProcessChunks = performance.now();
    this.processChunks(center);
    if (this.meshView.allowOpenLead) this.applyReadyLead(center);
    // A turn may bring a deferred column under the camera even without
    // a network delivery. Re-evaluate against the new heading now.
    if (this.meshPipeline.dirtyCount > 0) this.advanceTravelMeshes();
    const processChunksDuration = performance.now() - startProcessChunks;

    this.sweepStuckMeshJobs();

    this.refineNearbyChunkDetail();

    // Vote on native visibility against the tiles this draw will actually
    // present. Physics can consult the completed vote before moving.
    const syncTiles = this.options.farTerrainSyncVisibility && !!camera;
    this.prepareMeshLandings(!!camera);
    if (syncTiles) {
      this.updateFarTerrain(position, () =>
        this.updateChunkVisibility(camera, isSpectating),
      );
    } else if (camera) {
      this.updateChunkVisibility(camera, isSpectating);
    }

    // After the chunk work above, which is what lands the meshes a swing
    // starts on; before the render this frame, which draws the new pose.
    this.blockAnimations.update(performance.now());

    const startUpdatePhysics = performance.now();
    this.updatePhysics(delta);
    const updatePhysicsDuration = performance.now() - startUpdatePhysics;

    this.localLights.update(position, this.lightGridRenderer);

    const startUpdateUniforms = performance.now();
    this.updateUniforms(delta);
    // The flames' flicker at the clock just set, once a light.
    this.localLights.updateFlicker(
      this.chunkRenderer.uniforms.time.value,
      this.lightGridRenderer,
    );
    const updateUniformsDuration = performance.now() - startUpdateUniforms;

    const startUpdateSkyAndClouds = performance.now();
    this.updateSkyAndClouds(position);
    const updateSkyAndCloudsDuration =
      performance.now() - startUpdateSkyAndClouds;

    if (!syncTiles) this.updateFarTerrain(position);

    const startEmitServerUpdates = performance.now();
    this.emitServerUpdates();
    const emitServerUpdatesDuration =
      performance.now() - startEmitServerUpdates;

    const overallDuration = performance.now() - startOverall;
    if (overallDuration > 1000 / 60) {
      const isDebug = false;
      const log = isDebug ? console.log : () => {};
      log("maintainChunks took", maintainChunksDuration, "ms");
      log("requestChunks took", requestChunksDuration, "ms");
      log("processChunks took", processChunksDuration, "ms");
      log("updatePhysics took", updatePhysicsDuration, "ms");
      log("updateUniforms took", updateUniformsDuration, "ms");
      log("updateSkyAndClouds took", updateSkyAndCloudsDuration, "ms");
      log("emitServerUpdates took", emitServerUpdatesDuration, "ms");
    }
  }

  /**
   * Set once the chunks around the player have all loaded the first time,
   * or once waiting on them has run past `SPAWN_WINDOW_WAIT_MS`.
   */
  private hasSpawnWindow = false;

  /** When the initialized world first asked after its spawn window. */
  private spawnWindowSince: number | null = null;

  /**
   * The spawn window's chunks, as offsets from the player's chunk: the ones
   * within `SPAWN_WINDOW_RADIUS` this world will ask for at its render
   * radius.
   */
  private spawnWindowOffsets(): Coords2[] {
    const radiusSquared = this.renderRadius * this.renderRadius;
    const offsets: Coords2[] = [];
    for (let dx = -SPAWN_WINDOW_RADIUS; dx <= SPAWN_WINDOW_RADIUS; dx++) {
      for (let dz = -SPAWN_WINDOW_RADIUS; dz <= SPAWN_WINDOW_RADIUS; dz++) {
        if (dx * dx + dz * dz <= radiusSquared) offsets.push([dx, dz]);
      }
    }
    return offsets;
  }

  /**
   * Whether this world is still waiting on its spawn window
   * (`spawnWindowOffsets`): from initialization until those chunks have all
   * loaded once. Nothing is drawn yet that handling a chunk at once could
   * stall, and the join waits on exactly these, so meanwhile the network
   * decodes each packet as it arrives
   * ({@link NetIntercept.wantsMessagesOnArrival}) and a LOAD is applied as
   * it lands ({@link applySpawnWindowOnArrival}) instead of each waiting for
   * its own free turn of a main thread busy with loading work.
   *
   * @hidden
   */
  wantsMessagesOnArrival = (): boolean => {
    if (this.hasSpawnWindow || !this.isInitialized) return false;
    // A window chunk that never comes must not keep every later packet on
    // this thread: past the wait the join has given up on it too.
    const now = performance.now();
    this.spawnWindowSince ??= now;
    if (now - this.spawnWindowSince > SPAWN_WINDOW_WAIT_MS) {
      this.hasSpawnWindow = true;
      return false;
    }
    const [cx, cz] = this.centerChunk;
    for (const [dx, dz] of this.spawnWindowOffsets()) {
      if (!this.isWithinWorld(cx + dx, cz + dz)) continue;
      if (!this.getChunkByCoords(cx + dx, cz + dz)?.isReady) return true;
    }
    this.hasSpawnWindow = true;
    return false;
  };

  /**
   * Apply the spawn window's chunks that have landed now, not on the next
   * update, which during a join can be a long loading task away, and hand
   * their meshes to the workers now rather than on the next frame.
   * `processChunks` takes the nearest first, a few a pass, so these passes
   * cover the window (and at most a pass's worth of farther chunks).
   */
  private applySpawnWindowOnArrival() {
    const [cx, cz] = this.centerChunk;
    const names = this.spawnWindowOffsets().map(([dx, dz]) =>
      ChunkUtils.getChunkName([cx + dx, cz + dz]),
    );
    const processing = this.chunkPipeline.getInStage("processing");
    const perPass = Math.max(1, this.options.maxProcessesPerUpdate);
    const maxPasses = Math.ceil(names.length / perPass);
    let passes = 0;
    for (
      ;
      passes < maxPasses && names.some((name) => processing.has(name));
      passes++
    ) {
      this.processChunks(this.centerChunk);
    }
    if (passes > 0) this.processDirtyChunks();
  }

  /**
   * Stamps the moment each chunk request left for the server: `requestChunks`
   * queues the LOAD packet, but the socket only sees it on the next flush the
   * main thread gets to, and a slow chunk window has to be able to tell that
   * wait apart from the server's.
   *
   * @hidden
   */
  onPacketsSent = (packets: MessageProtocol[]) => {
    const sentAt = performance.now();
    for (const packet of packets) {
      // Encoding rewrites the packet in place on its way out: `type` becomes
      // the wire enum and `json` a string, so a sent packet is judged by
      // both spellings and its payload parsed back.
      const type: unknown = packet.type;
      if (type !== "LOAD" && type !== protocol.Message.Type.LOAD) continue;
      const json: unknown = packet.json;
      let chunks: number[][] | undefined;
      if (typeof json === "string") {
        try {
          chunks = (JSON.parse(json) as { chunks?: number[][] }).chunks;
        } catch {
          continue;
        }
      } else {
        chunks = (json as { chunks?: number[][] } | undefined)?.chunks;
      }
      if (!chunks) continue;
      for (const coords of chunks) {
        this.chunkPipeline.markSent(coords as Coords2, sentAt);
      }
    }
  };

  /**
   * The bulk lane delivers snapshots and edits in order. The latest
   * snapshot wins over earlier held edits, but a mesh refresh has no
   * such authority. Protobuf represents absent bytes as empty arrays.
   */
  private orderedLoad(data: ChunkProtocol): ChunkProtocol {
    const name = ChunkUtils.getChunkName([data.x, data.z]);
    if (data.voxels?.byteLength) this.heldServerUpdates.supersede(name);
    if (data.voxels?.byteLength && data.lights?.byteLength) return data;
    const older =
      this.chunkPipeline.getReloads().get(name) ??
      this.chunkPipeline.getProcessingData(name);
    if (!older) return data;
    return {
      ...data,
      voxels: data.voxels?.byteLength ? data.voxels : older.data.voxels,
      lights: data.lights?.byteLength ? data.lights : older.data.lights,
    };
  }

  /**
   * The message interceptor.
   *
   * @hidden
   */
  onMessage(
    message: MessageProtocol<
      any,
      unknown,
      {
        voxel: Coords3;
        json: string;
      }
    >,
  ) {
    const { type } = message;

    switch (type) {
      case "METHOD": {
        const method = message.method;
        if (method?.name === FAR_TERRAIN_METHOD) {
          this.farTerrain.onMethodReply(method.name, method.payload);
        }
        break;
      }
      case "INIT": {
        const { json, entities } = message;

        const signature = worldDefinitionSignature(
          json,
          this.isInitialized ? this.definitionSignature : null,
        );
        if (this.isInitialized && this.definitionSignature !== signature) {
          // Existing worker registries and texture atlases cannot interpret
          // a new block schema. Do not mix old local meshes with new voxels.
          this.emitChunkEvent("world-definition-changed", {
            previous: this.definitionSignature ?? "",
            next: signature,
          });
          return;
        }
        this.definitionSignature = signature;

        this.initialData = json;

        // An INIT on an already-initialized world is a rejoin after a
        // reconnect. The server process behind it may be brand new, holding
        // none of the chunks this client renders, so resync every chunk
        // stage: loaded/processing chunks re-register interest (entities
        // inside resume simulating) and in-flight requests are reissued
        // immediately instead of idling until the rerequest interval.
        if (this.isInitialized) {
          this.resyncChunkStagesAfterRejoin();
          this.resyncBlockEntitiesAfterRejoin(entities ?? []);
        } else if (entities) {
          this.initialEntities = entities;
        }

        break;
      }
      case "ENTITY": {
        const { entities } = message;

        if (entities && entities.length) {
          if (!this.isInitialized) {
            this.initialEntities = [
              ...(this.initialEntities ?? []),
              ...entities,
            ];
          } else {
            this.handleEntities(entities);
          }
        }

        break;
      }
      case "STATS": {
        const { json } = message;

        const server = { day: json.day ?? 0, time: json.time };
        if (
          isClockDriftBeyond(
            { day: this._day, time: this._time },
            server,
            this.options.timePerDay,
            this.options.timeForceThreshold,
          )
        ) {
          this._time = server.time;
          this._day = server.day;
          this.clockSyncedAt = performance.now() / 1000;
        }

        break;
      }
      case "LOAD": {
        const { chunks } = message;
        chunks.forEach((chunk) => {
          const { x, z } = chunk;
          this.chunkPipeline.markProcessing(
            [x, z],
            "load",
            this.options.orderedChunkReloads ? this.orderedLoad(chunk) : chunk,
            message.perfArrivedAt,
          );
        });
        if (this.wantsMessagesOnArrival()) this.applySpawnWindowOnArrival();
        else if (
          this.canAdvanceStream() &&
          this.chunkPipeline.getInStage("processing").size > 0
        ) {
          // A decode worker has already handed the packet back. Let
          // mesh workers overlap the wait for the next animation frame.
          // Replacements of resident chunks stay on their usual tick.
          this.processChunks(this.streamDestination ?? this.centerChunk, true);
          this.advanceTravelMeshes();
        }

        break;
      }
      case "UPDATE": {
        const { updates } = message;

        if (updates && updates.length > 0) {
          this.ingestServerUpdates(updates);
        }

        break;
      }
    }
  }

  private handleEntities = (entities: EntityProtocol<any>[]) => {
    entities.forEach((entity) => {
      const { id, type, metadata, operation } = entity;

      if (!type.startsWith("block::")) {
        return;
      }

      if (!metadata || !metadata.voxel) {
        console.log(
          "No metadata or voxel in block entity",
          id,
          type,
          operation,
          metadata,
        );
        return;
      }

      const [px, py, pz] = metadata.voxel;
      const [vx, vy, vz] = [Math.floor(px), Math.floor(py), Math.floor(pz)];
      const voxelId = ChunkUtils.getVoxelName([vx, vy, vz]);

      const data: T | null = metadata.json ?? null;

      const originalData = this.blockEntities.get(voxelId) ?? null;
      const chunkCoords = ChunkUtils.mapVoxelToChunk(
        [vx, vy, vz],
        this.options.chunkSize,
      );
      const chunkName = ChunkUtils.getChunkName(chunkCoords);
      const chunk = this.chunkPipeline.getLoadedChunk(chunkName);
      const isChunkReady = this.isChunkReadyForEntityUpdates(chunk);
      const updateData: BlockEntityUpdateData<T> = {
        id,
        voxel: [vx, vy, vz],
        oldValue: originalData?.data ?? null,
        newValue: data as T | null,
        operation,
        etype: type,
      };

      // A delete is delivered whatever the chunk's state: the listeners own
      // resources (materials, meshes, subscriptions) that must go now. A
      // create or update for a chunk without data waits in the map for the
      // chunk to land; `deliverBlockEntitiesForChunk` hands it over then.
      if (operation === "DELETE" || isChunkReady) {
        this.blockEntityUpdateListeners.forEach((listener) =>
          listener(updateData),
        );
      }

      switch (operation) {
        case "DELETE": {
          this.blockEntities.delete(voxelId, chunkName);
          const block = this.getBlockByName(type.split("::")[1]);
          if (block) {
            for (const face of block.faces) {
              if (face.isolated) {
                const voxel = [vx, vy, vz] as Coords3;
                const material = this.getBlockFaceMaterial(
                  block.id,
                  face.name,
                  voxel,
                );
                if (material) {
                  material.dispose();
                  material.map?.dispose();
                }
                const materialKey = makeChunkMaterialKey(
                  this,
                  block.id,
                  face.name,
                  voxel,
                );
                this.chunkRenderer.materials.delete(materialKey);
                this.isolatedFaces.remove(materialKey);
              }
            }
          }
          break;
        }

        case "CREATE":
        case "UPDATE": {
          this.blockEntities.record(
            voxelId,
            chunkName,
            { id, data, etype: type, operation },
            isChunkReady,
          );
          break;
        }
      }
    });
  };

  /**
   * Hand the listeners every block entity in `chunk` whose update arrived
   * before the chunk had data. Runs when a chunk's data lands, so a panel
   * whose chunk loads two minutes — or an hour — after the join is painted
   * the moment its voxels exist, from the copy kept since the join.
   */
  private deliverBlockEntitiesForChunk(chunk: Chunk) {
    for (const { voxelId, entry } of this.blockEntities.takePendingForChunk(
      chunk.name,
    )) {
      const updateData: BlockEntityUpdateData<T> = {
        id: entry.id,
        voxel: ChunkUtils.parseVoxelName(voxelId),
        oldValue: null,
        newValue: entry.data,
        operation: entry.operation,
        etype: entry.etype,
      };
      this.blockEntityUpdateListeners.forEach((listener) =>
        listener(updateData),
      );
    }
  }

  get time() {
    return this._time;
  }

  set time(time: number) {
    this._time = time;
    this.clockSyncedAt = performance.now() / 1000;

    if (this.isInitialized) {
      this.packets.push({
        type: "METHOD",
        method: {
          name: "vox-builtin:set-time",
          payload: JSON.stringify({
            time,
          }),
        },
      });
    }
  }

  /**
   * Days the world clock has completed. With {@link World.time} it forms
   * {@link World.sharedClock}; on its own it is what a moon phase or a
   * "day N" readout would count.
   */
  get day() {
    return this._day;
  }

  /**
   * Seconds since the world's clock began: `day * timePerDay + time`. Unlike
   * {@link World.time} it never wraps at midnight, and every client of a
   * world agrees on it to within the STATS sync threshold, which makes it
   * the clock for cosmetic motion all players must see alike — cloud drift,
   * the shooting-star schedule. A `/time` jump moves it within the current
   * day, so those effects jump with the sky rather than diverging from it.
   *
   * A world whose clock is frozen (`doesTickTime` false) has no shared game
   * clock at all, so the wall clock stands in: clients agree to within their
   * NTP skew, which is all a cosmetic schedule needs.
   */
  get sharedClock() {
    if (!this.options.doesTickTime) {
      return Date.now() / 1000;
    }
    return elapsedSeconds(
      { day: this._day, time: this._time },
      this.options.timePerDay,
    );
  }

  get renderRadius() {
    return this._renderRadius;
  }

  set renderRadius(radius: number) {
    this.checkIsInitialized("set render radius", false);

    radius = Math.floor(radius);

    this._renderRadius = radius;
    this._deleteRadius = radius * 1.1;

    const fogRange = this.getBaseFogRange();

    this.chunkRenderer.uniforms.fogNear.value = fogRange.near;
    this.chunkRenderer.uniforms.fogFar.value = fogRange.far;
  }

  /**
   * A fixed fog distance in blocks, independent of `renderRadius`; `null`
   * when fog is still derived from the radius. See
   * `WorldOptions.fogDistance`.
   */
  get fogDistance(): number | null {
    return this.options.fogDistance ?? null;
  }

  set fogDistance(distance: number | null) {
    this.options.fogDistance = distance;

    if (!this.isInitialized) return;

    const fogRange = this.getBaseFogRange();
    this.chunkRenderer.uniforms.fogNear.value = fogRange.near;
    this.chunkRenderer.uniforms.fogFar.value = fogRange.far;
  }

  getBaseFogRange(): WorldFogRange {
    const {
      chunkSize,
      fogNearRenderRatio,
      fogFarRenderRatio,
      fogDistance,
      farTerrainFogNearRatio,
      farTerrainFogFarRatio,
    } = this.options;

    return computeFogRange({
      chunkSize,
      renderRadius: this._renderRadius,
      fogNearRenderRatio,
      fogFarRenderRatio,
      fogDistance,
      // Before the constructor builds the layer there is nothing far to fog into.
      farTerrainDistance: this.farTerrain?.reach ?? 0,
      farTerrainFogNearRatio,
      farTerrainFogFarRatio,
    });
  }

  /**
   * How far the far-terrain layer reaches past the viewer, in blocks; 0
   * turns it off. Takes effect only in a world that serves far terrain.
   * The fog range follows it. See `WorldOptions.farTerrainDistance`.
   */
  get farTerrainDistance(): number {
    return this.options.farTerrainDistance;
  }

  set farTerrainDistance(distance: number) {
    const next = Math.max(0, Math.floor(distance));
    this.options.farTerrainDistance = next;
    this.farTerrain.distance = next;
    if (this.isInitialized) this.applyBaseFogRange();
  }

  /** Write the base fog range into the chunk uniforms. */
  private applyBaseFogRange() {
    const fogRange = this.getBaseFogRange();
    this.chunkRenderer.uniforms.fogNear.value = fogRange.near;
    this.chunkRenderer.uniforms.fogFar.value = fogRange.far;
  }

  /**
   * Drive the far layer and send the tile requests it queued. Runs after the
   * sky so the frame's sun and fog are already current.
   */
  // Inside the world and still owing its terrain: not loaded yet
  // (requested or not), or loaded moments ago with its mesh still being
  // built at some level. The far layer must not show through it
  // meanwhile. A loaded, meshed chunk with nothing to draw is not
  // pending, so the far layer keeps showing where the world is
  // genuinely empty; nor is one that has owed its mesh past the grace
  // (`CHUNK_PENDING_GRACE_MS`), so a section a missing neighbour keeps
  // failing never pins sky over the far layer.
  private readonly isFarColumnPending = (cx: number, cz: number) => {
    if (!this.isWithinWorld(cx, cz)) return false;
    const chunk = this.chunkPipeline.getLoadedByCoords(cx, cz);
    if (!chunk) return true;
    // A displayed column stays local during a border rebuild. Both
    // visibility and the far mask ask this for the same resident disc.
    if (
      chunk.isReady &&
      this.options.streamCorridor?.betweenFrames &&
      this.options.clientOnlyMeshing
    ) {
      if (this.isReadyChunkDrawn(chunk)) return false;
      // In paired mode the column's first display is the handoff.
      // A suspended tab or blocked submit can outlast the normal grace
      // with finished sections still in the upload queue. Settling now
      // would retire the tile over a partially empty local column.
      if (this.options.farTerrainSyncVisibility) return true;
    }
    const loadedAt = this.chunkPipeline.getTiming(chunk.name)?.loadedAt;
    const loadedForMs = loadedAt == null ? 0 : performance.now() - loadedAt;
    // Owed means scheduled: a section's job waiting to be dispatched
    // or running. A generation left behind by a failed job is not
    // owed, so a stranded section never pins sky over the far layer.
    let isMeshOwed = false;
    if (loadedForMs < CHUNK_PENDING_GRACE_MS) {
      const keys = this.sectionKeysOf(chunk);
      for (let level = 0; level < this.options.subChunks; level++) {
        const key = keys[level];
        if (
          this.meshPipeline.isDirty(key) ||
          this.meshPipeline.hasInFlightJob(key)
        ) {
          isMeshOwed = true;
          break;
        }
      }
    }
    return isChunkColumnPending({
      stage: "loaded",
      isReady: chunk.isReady,
      isMeshOwed,
      loadedForMs,
    });
  };

  /** Keep newly attached groups in the last camera pass until a new
   * pass can update both sides. A host dropping its camera (or turning
   * off culling) must still be able to draw those sections. */
  private prepareMeshLandings(camera: boolean) {
    const voting = camera && this.options.isCullingChunksByFrustum;
    if (this.syncLandings && !voting) {
      const all = (1 << this.options.subChunks) - 1;
      this.chunkPipeline.forEachLoaded((chunk) => {
        chunk.group.visible = true;
        this.applySectionVisibility(chunk, all);
      });
    }
    this.syncLandings =
      voting &&
      !!this.options.farTerrainSyncVisibility &&
      !!this.options.reuseSectionVisibility;
  }

  private updateFarTerrain(position: Vector3, beforeCoverage?: () => void) {
    const far = this.farTerrain;
    const reuse = this.options.reuseSectionVisibility;
    far.update(
      position,
      {
        renderRadius: this._renderRadius,
        chunkSize: this.options.chunkSize,
        loadedGeneration:
          this.chunkPipeline.loadedGeneration + this.meshGeneration,
        forEachMeshedChunk: (callback) => {
          this.chunkPipeline.forEachLoaded((chunk) => {
            if (chunk.group.parent)
              callback(
                chunk.coords[0],
                chunk.coords[1],
                reuse ? chunk : undefined,
              );
          });
        },
        isChunkPending: this.isFarColumnPending,
      },
      beforeCoverage,
    );
    const packets = far.takePackets();
    if (packets.length) this.packets.push(...packets);
  }

  get deleteRadius() {
    return this._deleteRadius;
  }

  /**
   * Flips how every chunk atlas samples at glancing angles, live: no world
   * rebuild, no chunk remesh, just the texture's filter/mip state (see
   * `AtlasTexture.applyFiltering`, `WorldOptions.blockTextureFiltering`).
   * Meant for an A/B run — flip it, hold a pose, measure, flip it back.
   */
  setBlockTextureFiltering(mode: WorldOptions["blockTextureFiltering"]): void {
    this.options.blockTextureFiltering = mode;
    this.forEachUniqueAtlasMap((map) => {
      if (map instanceof AtlasTexture) {
        map.applyFiltering(mode);
      }
    });
  }

  /** Every distinct texture bound to a chunk material's `map`, deduplicated
   * (many blocks share one shared-opaque/cutout atlas). */
  private forEachUniqueAtlasMap(fn: (map: Texture) => void): void {
    const seen = new Set<Texture>();
    for (const material of this.chunkRenderer.materials.values()) {
      const map = material.map;
      if (map && !seen.has(map)) {
        seen.add(map);
        fn(map);
      }
    }
  }

  private resyncChunkStagesAfterRejoin() {
    this.reportChunkIdReplacements(true);
    this.chunkRefreshQueue.clear();
    this.nextEdgeRefresh = new WeakMap();
    this.refreshingSnapshots = new WeakSet();
    // Held against the previous server process; the refresh snapshots the
    // rejoin requests supersede them.
    this.heldServerUpdates.clear();
    // Requested chunks are dropped and reissued; their walk placeholders go
    // with them and come back with the new request.
    this.chunkPipeline.forEach("requested", (name) => {
      const [x, z] = ChunkUtils.parseChunkName(name);
      this.sectionVisibility?.removeChunk(x, z);
    });
    for (const name of this.chunkPipeline.resyncForRejoin()) {
      this.chunkRefreshQueue.add(name);
    }
  }

  /**
   * A rejoin's INIT carries every block entity in the world, and the server
   * counts each one as delivered: it sends none of them again, and never a
   * delete for one removed while this client was away. Those entities used
   * to be parked as initial entities, which only a first join ever reads,
   * so a rejoined client kept whatever it had from before the drop. The
   * INIT is the whole truth: record what it carries, and delete what it no
   * longer has.
   */
  private resyncBlockEntitiesAfterRejoin(entities: EntityProtocol<any>[]) {
    const present = new Set<string>();
    for (const { type, metadata } of entities) {
      if (!type.startsWith("block::") || !metadata?.voxel) continue;
      const [px, py, pz] = metadata.voxel;
      present.add(
        ChunkUtils.getVoxelName([
          Math.floor(px),
          Math.floor(py),
          Math.floor(pz),
        ]),
      );
    }
    const gone: EntityProtocol<any>[] = [];
    for (const [voxelId, entry] of this.blockEntities.entries()) {
      if (present.has(voxelId)) continue;
      gone.push({
        id: entry.id,
        type: entry.etype,
        operation: "DELETE",
        metadata: { voxel: ChunkUtils.parseVoxelName(voxelId), json: null },
      });
    }
    this.handleEntities([...gone, ...entities]);
  }

  private requestChunks(center: Coords2, direction: Vector3) {
    const {
      renderRadius,
      options: {
        chunkRerequestIntervalMs,
        chunkLoadExponent,
        maxChunkRequestsPerUpdate,
      },
    } = this;

    const total = this.chunkPipeline.totalCount;
    const loadedCount = this.chunkPipeline.loadedCount;

    const ratio = total === 0 ? 1 : loadedCount / total;
    const hasDirection = direction.length() > 0;

    const angleThreshold =
      ratio === 1
        ? (Math.PI * 3) / 8
        : Math.max(ratio ** chunkLoadExponent, 0.1);

    const [centerX, centerZ] = center;
    const candidates: (ChunkRequestCandidate & { fresh: boolean })[] = [];
    // A slow jump can otherwise enqueue the entire disc in one packet,
    // ahead of the very next destination. Keep the ordinary join intact.
    const aim =
      this.hasSpawnWindow && this.meshView.arrival
        ? this.streamCorridor?.arrivalAim(direction.x, direction.z)
        : undefined;

    const renderRadiusSquared = renderRadius * renderRadius;

    const indexed = this.options.indexedChunkLookups;
    const cache = this.residentChunks?.residentOffsets(
      centerX,
      centerZ,
      renderRadius,
      indexed
        ? this.chunkPipeline.evictionGeneration
        : this.chunkPipeline.loadedGeneration,
    );
    const resident = cache?.offsets;
    // Limit retained strings to a single small request window.
    const names = indexed && renderRadius <= 32 ? cache?.names : undefined;
    // Seed positives without building names for most of a moving disc.
    // On subsequent frames only pending or new columns need a stage lookup.
    const seed =
      indexed && loadedCount > 0 && cache?.reset ? resident : undefined;
    const side = 2 * renderRadius + 1;
    for (let ox = -renderRadius; ox <= renderRadius; ox++) {
      for (let oz = -renderRadius; oz <= renderRadius; oz++) {
        const distanceSquared = ox * ox + oz * oz;
        if (distanceSquared > renderRadiusSquared) continue;

        const offset = (ox + renderRadius) * side + oz + renderRadius;
        if (resident?.[offset]) continue;
        const cx = centerX + ox;
        const cz = centerZ + oz;

        if (!this.isWithinWorld(cx, cz)) {
          continue;
        }

        if (seed && this.chunkPipeline.getLoadedByCoords(cx, cz)) {
          seed[offset] = 1;
          continue;
        }

        const chunkName = names
          ? (names[offset] ??= ChunkUtils.getChunkName([cx, cz]))
          : ChunkUtils.getChunkName([cx, cz]);
        const stage = this.chunkPipeline.getStage(chunkName);

        // Always service retries. Only untouched columns can wait.
        if (
          stage === null &&
          this.streamCorridor &&
          !this.streamCorridor.includes(ox, oz, aim)
        ) {
          continue;
        }

        if (stage === "loaded" || stage === "processing") {
          if (resident && stage === "loaded") resident[offset] = 1;
          continue;
        }

        if (stage === "requested") {
          if (
            !this.chunkPipeline.isRequestStale(
              chunkName,
              chunkRerequestIntervalMs,
            )
          ) {
            continue;
          }

          // A full batch can leave this retry behind. In a corridor, clearing
          // its stage now would turn it into a fresh, possibly off-axis
          // column on the next pass. markRequested replaces the old stage
          // once the retry actually gets a slot.
          if (!this.streamCorridor) this.chunkPipeline.expireRequest(chunkName);
        }

        // The view cone is a priority, not a filter: in-view chunks stream
        // first, but out-of-view chunks still consume any leftover budget.
        const isInView =
          !hasDirection ||
          this.isChunkInView(center, [cx, cz], direction, angleThreshold);

        candidates.push({
          cx,
          cz,
          distanceSquared,
          isInView,
          fresh: stage === null,
        });
      }
    }

    candidates.sort(compareChunkRequestPriority);

    // After a long frame, as many as a 60 fps client would have asked for
    // meanwhile (`stream-pacing.ts`).
    const requestLimit = this.streamPacer.requestLimit(
      maxChunkRequestsPerUpdate,
    );
    const toRequest: number[][] = [];
    const corridor = this.streamCorridor;
    const immediate = corridor?.immediateRadiusSquared ?? Infinity;
    let rowTime: number | undefined;
    for (const { cx, cz, distanceSquared, fresh } of candidates) {
      if (toRequest.length >= requestLimit) break;
      // Never mark a deferred column as requested. The next frame
      // reconsiders it in the new view and travel direction.
      if (
        fresh &&
        distanceSquared > immediate &&
        corridor &&
        this.farTerrain.drawsColumn(cx, cz, center) &&
        !corridor.takeFrontierSlot((rowTime ??= performance.now()))
      ) {
        continue;
      }
      toRequest.push([cx, cz]);
    }

    // Both a full request queue and a denied frontier slot leave
    // candidates behind. A narrowed arrival view is not the full disc.
    if (!aim && toRequest.length === candidates.length) corridor?.finishDrain();

    // Drain rejoin refreshes with the same per-update budget. These chunks
    // keep their local data; the request only re-registers server-side
    // interest and pulls fresh data for them.
    const refreshBatch: number[][] = [];
    let refreshBudget = requestLimit - toRequest.length;
    for (const name of this.chunkRefreshQueue) {
      if (refreshBudget <= 0) break;
      const chunk = this.getChunkByName(name);
      if (chunk) {
        const now = performance.now();
        if ((this.nextEdgeRefresh.get(chunk) ?? 0) > now) continue;
        this.nextEdgeRefresh.set(chunk, now + 1000);
        this.refreshingSnapshots.add(chunk.voxelSnapshotId);
      }
      this.chunkRefreshQueue.delete(name);
      if (!this.chunkPipeline.getStage(name)) continue;
      refreshBatch.push(ChunkUtils.parseChunkName(name) as number[]);
      refreshBudget -= 1;
    }

    this.queueColumnRequests(center, direction, toRequest, refreshBatch);
    this.reportOverdueChunkRequests();
  }

  private queueColumnRequests(
    center: Coords2,
    direction: Vector3,
    toRequest: number[][],
    refreshBatch: number[][],
  ) {
    if (toRequest.length || refreshBatch.length) {
      this.packets.push({
        type: "LOAD",
        json: {
          center,
          direction: new Vector2(direction.x, direction.z)
            .normalize()
            .toArray(),
          chunks: [...toRequest, ...refreshBatch],
        },
      });

      toRequest.forEach((coords) => {
        this.chunkPipeline.markRequested(coords as Coords2);
        // Open in the occlusion walk from the moment it is asked for: a
        // chunk with no node blocks every path through it (the walk never
        // turns back), which culled the open terrain behind each hole and
        // popped it in when the hole filled.
        if (this.options.isOcclusionOpenAtPendingChunks) {
          this.sectionVisibility?.addChunk(coords[0], coords[1]);
        }
      });
    }
  }

  /** Retarget first meshes following the actual motion of the camera. */
  private updateStreamFocus(
    position: Vector3,
    previousCenter: Coords2,
    now: number,
  ) {
    const corridor = this.streamCorridor;
    const options = this.options.streamCorridor;
    if (!corridor || !options) return;
    const view = this.meshView;
    // sample and footprint reuse their vectors.
    const oldX = view.travel?.x;
    const oldZ = view.travel?.z;
    const wasOpen = view.allowOpenLead;
    const oldLevel = view.level;
    const moved =
      previousCenter[0] !== this.centerChunk[0] ||
      previousCenter[1] !== this.centerChunk[1];
    corridor.sample(position.x, position.z, now, this.options.chunkSize);
    view.travel = corridor.direction;
    view.thirdColumn = corridor.needsThirdColumn;
    if (this.edgeWaiting && (!view.travel || view.thirdColumn || moved)) {
      this.nextNeighbourRetryMs = 0;
    }
    const long = options.betweenFrames === true && this.streamPacer.isLongFrame;
    const atSpeed = options.openLeadAtSpeed === true && !!view.travel;
    // A neighbour timeout can outlast the entire lead. Expose first
    // meshes provisionally, then close the seam when the neighbour lands.
    view.allowOpenLead = this.options.clientOnlyMeshing && (long || atSpeed);
    view.arrival = view.allowOpenLead && !view.travel && moved;
    const edgeChanged = this.setMeshFocus(position);
    if (
      options.openLeadAtSpeed &&
      (wasOpen || view.allowOpenLead) &&
      (wasOpen !== view.allowOpenLead ||
        moved ||
        edgeChanged ||
        oldLevel !== view.level ||
        oldX !== view.travel?.x ||
        oldZ !== view.travel?.z)
    ) {
      // The only pending packet might be late. Wake the scheduled pass
      // on a turn without borrowing a dispatch or resetting its clock.
      this.meshCandidates.length = 0;
      if (this.nextNeighbourRetryMs < Infinity) this.nextNeighbourRetryMs = 0;
    }
  }

  /** A preview and a real arrival must rank the same levels underfoot. */
  private setMeshFocus(position: Vector3) {
    const { chunkSize, subChunks, maxHeight } = this.options;
    const view = this.meshView;
    view.level = Math.max(
      0,
      Math.min(
        subChunks - 1,
        Math.floor(position.y / Math.floor(maxHeight / subChunks)),
      ),
    );
    const oldX = view.footprint?.x;
    const oldZ = view.footprint?.z;
    view.footprint =
      view.allowOpenLead && (view.travel || view.arrival)
        ? this.streamCorridor?.footprint(position.x, position.z, chunkSize)
        : undefined;
    // A pick from the last window may be waiting for a worker when the
    // position changes. Re-rank without resetting the dispatch budget.
    const changed = oldX !== view.footprint?.x || oldZ !== view.footprint?.z;
    if (changed || (view.footprint && this.streamPacer.isLongFrame)) {
      this.meshCandidates.length = 0;
    }
    return changed;
  }

  /** The footprint can reach a neighbour before the camera crosses. */
  private previewFootprint(x: number, z: number) {
    const view = this.meshView;
    if (!view.footprint || !this.streamCorridor) return;
    // footprint() reuses its result. Save the offsets before sampling.
    const { x: oldX, z: oldZ } = view.footprint;
    const edge = this.streamCorridor.footprint(x, z, this.options.chunkSize);
    if (!edge || (edge.x === oldX && edge.z === oldZ)) return;
    // Retarget even on a retreat so a cached pick cannot skip the
    // neighbour wait for a section that has left the footprint.
    view.footprint = edge;
    this.meshCandidates.length = 0;
    const gained =
      (edge.x !== 0 && edge.x !== oldX) || (edge.z !== 0 && edge.z !== oldZ);
    if (
      gained &&
      !this.advancedFootprint &&
      this.meshPipeline.dirtyCount &&
      this.streamPacer.canRefill(true)
    ) {
      this.advancedFootprint = true;
      this.advanceTravelMeshes();
    }
  }

  /**
   * Whether the last update measured fast travel in a configured
   * streamCorridor. Applications can pause speculative work until
   * this clears. Uses the same speed hysteresis as chunk requests.
   * Clears after a stop or jump. Always false without a corridor.
   */
  get isStreamingAhead(): boolean {
    return this.streamCorridor?.direction !== undefined;
  }

  /**
   * Hint the next camera position between draws. Only active after a
   * long frame in a client-meshed world with streamCorridor.betweenFrames.
   * An active fullHeightRadius can retarget workers inside the same column.
   * The first centre crossing per tick can still start one batch of up to
   * nine columns. No eviction, physics, camera move or extra time budget.
   * The next update takes precedence even if it goes somewhere else.
   *
   * @example
   * world.prefetchPosition(camera.position);
   */
  prefetchPosition(position: Vector3) {
    if (
      !this.isTicking ||
      !this.hasSpawnWindow ||
      !this.isInitialized ||
      this.isDisposed ||
      this.streamDestination ||
      !this.options.streamCorridor?.betweenFrames ||
      !this.options.clientOnlyMeshing ||
      !this.streamPacer.isLongFrame
    )
      return;
    const { chunkSize, maxChunkRequestsPerUpdate } = this.options;
    const x = Math.floor(position.x / chunkSize);
    const z = Math.floor(position.z / chunkSize);
    if (!Number.isFinite(position.y) || !this.isWithinWorld(x, z)) return;
    if (x === this.centerChunk[0] && z === this.centerChunk[1]) {
      // A retreat must invalidate old picks even after spending the
      // allowance. Starting work still requires time in that allowance.
      this.previewFootprint(position.x, position.z);
      return;
    }
    if (!this.streamPacer.canGoPastCap()) return;

    const start = performance.now();
    const center: Coords2 = [x, z];
    this.streamDestination = center;
    this.meshView.arrival = true;
    this.meshView.travel = undefined;
    this.meshView.thirdColumn = false;
    this.meshView.allowOpenLead = true;
    this.setMeshFocus(position);
    this.meshCandidates.length = 0;
    const batch: Coords2[] = [];
    for (const [dx, dz] of DESTINATION_OFFSETS) {
      if (batch.length >= maxChunkRequestsPerUpdate) break;
      if (dx * dx + dz * dz > this.renderRadius ** 2) continue;
      const coords: Coords2 = [x + dx, z + dz];
      if (!this.isWithinWorld(...coords)) continue;
      if (
        this.chunkPipeline.getStage(ChunkUtils.getChunkName(coords)) === null
      ) {
        batch.push(coords);
      }
    }
    this.queueColumnRequests(
      center,
      new Vector3(x - this.centerChunk[0], 0, z - this.centerChunk[1]),
      batch,
      [],
    );
    this.streamPacer.spendPastCap(performance.now() - start);
    this.applyReadyLead(center);
    if (this.chunkPipeline.processingCount && this.canAdvanceStream()) {
      this.processChunks(center, true);
    }
    if (this.meshPipeline.dirtyCount) this.advanceTravelMeshes();
  }

  // Keep dispatch priority on the path underfoot. Once a worker has
  // finished an upper section, though, holding it for a later RAF can
  // keep a whole column behind the far layer for another frame.
  private needsFirstUpload(level: number, dx: number, dz: number) {
    return (
      (this.meshView.allowOpenLead && dx * dx + dz * dz <= 2) ||
      inMeshLead(level, dx, dz, this.meshView)
    );
  }

  // A turn can change the leading corner while a result sits in the
  // queue. Rank at draw time, once for the whole drain. Equal ranks
  // keep their order, including all results beyond the short lead.
  private prioritizeFirstUploads([x, z]: Coords2) {
    const fresh = this.pendingFreshMeshResults;
    const view = this.meshView;
    if (
      fresh.length < 2 ||
      !this.options.streamCorridor?.prioritizeUploads ||
      !this.options.clientOnlyMeshing ||
      !(view.travel || view.arrival)
    )
      return;
    const rank = (r: PendingMeshResult) =>
      firstMeshLeadRank(r.level, r.cx - x, r.cz - z, view);
    fresh.sort((a, b) => rank(a) - rank(b));
  }

  // The usual RAF drain may run after the next draw. Pull forward only
  // completed first meshes that have come under the camera in the meantime.
  private applyReadyLead(center: Coords2) {
    const fresh = this.pendingFreshMeshResults;
    if (!fresh.length || !this.canAdvanceStream()) return;
    let start = performance.now();
    this.prioritizeFirstUploads(center);
    const [x, z] = center;
    for (let i = 0; i < fresh.length; i++) {
      const r = fresh[i];
      if (!this.needsFirstUpload(r.level, r.cx - x, r.cz - z)) continue;
      fresh.splice(i--, 1);
      this.applyMeshResult(
        r.cx,
        r.cz,
        r.level,
        r.geometries,
        r.connectivity,
        r.generation,
        r,
      );
      const now = performance.now();
      this.streamPacer.spendPastCap(now - start);
      if (!this.streamPacer.canGoPastCap()) return;
      start = now;
    }
    this.streamPacer.spendPastCap(performance.now() - start);
  }

  /**
   * Retries keep a lost request moving, but a chunk asked for over and over
   * with nothing ever arriving is a hole nobody sees until it is looked at.
   * Name it, with whether its requests ever left this client.
   */
  private reportOverdueChunkRequests() {
    const { chunkRequestOverdueMs, chunkRerequestIntervalMs } = this.options;
    if (!(chunkRequestOverdueMs > 0)) return;
    const now = performance.now();
    // Requests go out a batch per frame, so a wave of them crosses the
    // threshold over several frames. Looking once per retry interval names
    // the whole wave in one report instead of one report a frame.
    if (now - this.overdueRequestsCheckedAt < chunkRerequestIntervalMs) return;
    this.overdueRequestsCheckedAt = now;
    const overdue = this.chunkPipeline.takeOverdueRequests(
      now,
      chunkRequestOverdueMs,
    );
    if (overdue.length === 0) return;
    const shown = overdue
      .slice(0, MAX_OVERDUE_CHUNKS_NAMED)
      .map(
        (request) =>
          `${request.name.replace("|", ",")} (${describeChunkRequestHistory(
            request,
            now,
          )})`,
      );
    const more = overdue.length - shown.length;
    console.error(
      `[voxelize] ${overdue.length} chunk request(s) unanswered for over ` +
        `${Math.round(chunkRequestOverdueMs / 1000)}s: ${shown.join(", ")}` +
        `${more > 0 ? ` and ${more} more` : ""}. A request never sent is ` +
        "stuck in this client's outbound queue; one sent and never answered " +
        "was lost by the server or on the way back.",
    );
  }

  private reportChunkIdReplacements(force = false) {
    const count = this.chunkIdReplacements.take(performance.now(), force);
    if (count === null) return;
    console.info(
      `[voxelize] ${count} loaded chunk(s) came back from the server under new ids (a restarted server re-mints ids for chunks it regenerates); replaced their data in place`,
    );
  }

  private advanceTravelMeshes() {
    if (!this.canAdvanceStream()) return;
    const start = performance.now();
    this.processDirtyChunks();
    this.streamPacer.spendRefill(performance.now() - start);
  }

  private canAdvanceStream() {
    return (
      this.options.streamCorridor?.betweenFrames &&
      (this.meshView.travel !== undefined || this.meshView.arrival) &&
      this.options.clientOnlyMeshing &&
      this.streamPacer.canGoPastCap()
    );
  }

  private processChunks(center: Coords2, betweenFrames = false) {
    this.reportChunkIdReplacements();

    const processingSet = this.chunkPipeline.getInStage("processing");
    const reloads = this.chunkPipeline.getReloads();
    if (processingSet.size === 0 && reloads.size === 0) return;

    const toProcessArray: Array<{
      name: string;
      source: "update" | "load";
      data: ChunkProtocol & { voxelScan?: VoxelScan };
    }> = [];
    for (const name of processingSet) {
      const procData = this.chunkPipeline.getProcessingData(name);
      if (procData) {
        toProcessArray.push({ name, ...procData });
      }
    }
    // A loaded chunk's new data is applied to that same chunk below: the
    // by-coords lookup still finds it, so no second chunk is built.
    if (!betweenFrames) {
      for (const [name, reload] of reloads) {
        toProcessArray.push({ name, ...reload });
      }
    }

    toProcessArray.sort((a, b) => {
      const { x: ax, z: az } = a.data;
      const { x: bx, z: bz } = b.data;

      const ad = (ax - center[0]) ** 2 + (az - center[1]) ** 2;
      const bd = (bx - center[0]) ** 2 + (bz - center[1]) ** 2;

      return ad - bd;
    });

    const {
      maxProcessesPerUpdate,
      chunkSize,
      maxHeight,
      subChunks,
      maxLightLevel,
      clientOnlyMeshing,
    } = this.options;

    const heldUpdates: UpdateProtocol[] = [];
    const arrived: Coords2[] = [];

    const triggerInitListener = (chunk: Chunk) => {
      const listeners = this.chunkInitializeListeners.get(chunk.name);

      if (Array.isArray(listeners)) {
        this.chunkInitializeListeners.delete(chunk.name);
        listeners.slice().forEach((listener) => listener(chunk));
      }

      this.deliverBlockEntitiesForChunk(chunk);
      heldUpdates.push(...this.heldServerUpdates.take(chunk.name));
    };

    const processItem = (item: (typeof toProcessArray)[number]) => {
      const { x, z, id } = item.data;

      let chunk = this.getChunkByCoords(x, z);

      if (!chunk) {
        chunk = new Chunk(id, [x, z], {
          maxHeight,
          subChunks,
          size: chunkSize,
          maxLightLevel,
        });
      }

      if (chunk.setData(item.data)) {
        this.chunkIdReplacements.note(performance.now());
      }
      chunk.isDirty = false;

      this.chunkPipeline.markLoaded([x, z], chunk);
      arrived.push([x, z]);
      this.sectionVisibility?.addChunk(x, z);
      // A mesh packet may be merged with pending voxels, or a later
      // packet may have replaced them. Trust only the exact decoded array.
      const scan = item.data.voxelScan;
      const index = scan && this.getVoxelScanIndex();
      const verified =
        scan &&
        index &&
        scan.revision === index.revision &&
        scan.voxels === item.data.voxels &&
        scan.voxels.length === index.volume
          ? scan
          : undefined;
      const offsets = this.options.indexedBlockScans
        ? verified?.offsets
        : undefined;
      if (index?.displayIds) {
        chunk.pendingDisplayOffsets = verified?.displayOffsets;
      }
      this.localLights.handleChunkLoaded(x, z, chunk, offsets);
      this.wideBlocks.handleChunkLoaded(x, z, chunk, offsets);
      // Relighting waits for neighbours and held edits. Air is never
      // indexed, so a registry that overrides it needs the full scan.
      if (offsets && this.displayBlocks?.ids[0] === 0) {
        chunk.pendingDisplayScan = scan;
      }

      this.emitChunkEvent("chunk-data-loaded", {
        chunk,
        coords: [x, z],
      });

      const buildMeshes = () => {
        if (clientOnlyMeshing) {
          this.markChunkAndNeighborsForMeshing(x, z);
        } else {
          for (const mesh of item.data.meshes) {
            this.buildChunkMesh(x, z, mesh);
            this.meshPipeline.markFreshFromServer(x, z, mesh.level);
          }
        }
      };
      if (chunk.isReady) {
        buildMeshes();
        triggerInitListener(chunk);
      } else {
        let disposer = () => {};
        disposer = this.addChunkInitListener([x, z], () => {
          buildMeshes();
          disposer();
        });
      }
    };

    // `maxProcessesPerUpdate` a frame; after a long frame new chunks go on
    // while they are holes in the terrain and the frame's streaming share
    // lasts (`stream-pacing.ts`).
    const toProcess: typeof toProcessArray = [];
    let pastCap = 0;
    for (const item of toProcessArray) {
      // Between frames *every* ready column must pay for itself out of
      // the share. Repeated network deliveries grant no additional time.
      const isPastCap =
        betweenFrames || toProcess.length >= maxProcessesPerUpdate;
      if (isPastCap) {
        if (!processingSet.has(item.name)) continue;
        if (!this.streamPacer.canGoPastCap()) break;
      }
      const itemStart = performance.now();
      toProcess.push(item);
      processItem(item);
      if (isPastCap) {
        pastCap += 1;
        this.streamPacer.spendPastCap(performance.now() - itemStart);
      }
    }

    // After the whole batch, so an update on a chunk edge finds whichever
    // neighbours landed alongside it; ingest compares against the voxel it
    // finds, so one the snapshot already carries changes nothing.
    const tailStart = performance.now();
    if (heldUpdates.length > 0) this.ingestServerUpdates(heldUpdates);

    this.relightDisplayBlocks(arrived);
    // The chunks past the cap take their part of the batch's tail.
    if (pastCap > 0) {
      this.streamPacer.spendPastCap(
        ((performance.now() - tailStart) * pastCap) / toProcess.length,
      );
    }
  }

  /**
   * The display overrides' light (`setDisplayBlockOverrides`) for chunks
   * that just arrived lit the server's way: each of their changed blocks,
   * and each changed block of a loaded chunk round them close enough for
   * its light to cross into them, relit as if it had just turned from the
   * server's block into the drawn one. Relighting a block already relit
   * takes its light away and floods it back the same; where the drawn
   * block lets less torchlight through than the server's, the arrived
   * chunk's rim near it loses the server's brighter light first
   * (`displayRimRemovals`).
   */
  private relightDisplayBlocks(arrived: Coords2[]) {
    const displayBlocks = this.displayBlocks;
    if (displayBlocks === null || arrived.length === 0) return;
    const { chunkSize, maxHeight, maxLightLevel } = this.options;

    const voxels: Coords3[] = [];
    const taken = new Set<string>();
    const take = (voxel: Coords3) => {
      const key = ChunkUtils.getVoxelName(voxel);
      if (taken.has(key)) return;
      taken.add(key);
      voxels.push(voxel);
    };

    const arrivedChunks = new Map<string, Chunk>();
    for (const [cx, cz] of arrived) {
      const chunk = this.getChunkByCoords(cx, cz);
      if (!chunk || arrivedChunks.has(chunk.name)) continue;
      arrivedChunks.set(chunk.name, chunk);
      const scan = chunk.pendingDisplayScan;
      chunk.pendingDisplayScan = undefined;
      const own = findDisplayVoxels(
        chunk.voxels.data,
        chunkSize,
        maxHeight,
        chunk.min,
        displayBlocks.ids,
        chunk.pendingDisplayOffsets ??
          (scan?.voxels === chunk.voxels.data ? scan.offsets : undefined),
      );
      chunk.pendingDisplayOffsets = undefined;
      this.displayVoxelsByChunk.set(chunk.name, own);
      own.forEach(take);
    }
    const rim = {
      red: [] as Coords3[],
      green: [] as Coords3[],
      blue: [] as Coords3[],
    };
    for (const chunk of arrivedChunks.values()) {
      const [cx, cz] = chunk.coords;
      const minX = cx * chunkSize - maxLightLevel;
      const maxX = (cx + 1) * chunkSize - 1 + maxLightLevel;
      const minZ = cz * chunkSize - maxLightLevel;
      const maxZ = (cz + 1) * chunkSize - 1 + maxLightLevel;
      const dimmers: Coords3[] = [];
      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
          if (dx === 0 && dz === 0) continue;
          const name = ChunkUtils.getChunkName([cx + dx, cz + dz]);
          // A neighbour that arrived in this batch holds the server's light
          // too: relit with its own blocks above, nothing stale to clear.
          if (arrivedChunks.has(name)) continue;
          const near = this.displayVoxelsByChunk.get(name);
          if (!near) continue;
          for (const voxel of near) {
            const [vx, vy, vz] = voxel;
            if (vx < minX || vx > maxX || vz < minZ || vz > maxZ) continue;
            take(voxel);
            const id = this.getVoxelAt(vx, vy, vz);
            const server = displayBlocks.serverBlocks.get(id);
            const drawn = this.getBlockAt(vx, vy, vz);
            if (!server || !drawn || !dimsTorchlight(server, drawn)) continue;
            dimmers.push(voxel);
          }
        }
      }
      if (dimmers.length) displayRimRemovals(chunk, dimmers, rim);
    }
    if (voxels.length === 0) return;

    const updates = displayRelightUpdates(
      this,
      voxels,
      displayBlocks.serverBlocks,
    );
    if (updates.length === 0) return;
    const lightOps = analyzeLightOperations(
      this,
      updates,
      this.activeLightBatch?.jobs,
    );
    lightOps.removals.red.push(...rim.red);
    lightOps.removals.green.push(...rim.green);
    lightOps.removals.blue.push(...rim.blue);
    if (rim.red.length + rim.green.length + rim.blue.length > 0) {
      lightOps.hasOperations = true;
    }
    if (!lightOps.hasOperations) return;
    if (this.options.useLightWorkers) {
      this.accumulatedLightOps = accumulateLightSeeds(
        this.accumulatedLightOps,
        lightOps,
      );
      this.flushAccumulatedLightOps();
    } else {
      this.executeLightOperationsSyncAll(lightOps);
    }
  }

  /**
   * A block entity update can be handed to listeners once its chunk has
   * voxel data — that is what lets a painter find the block and key its
   * material by voxel; the chunk's meshes pick the material up whenever they
   * build, before or after.
   */
  private isChunkReadyForEntityUpdates(
    chunk: Chunk | undefined,
  ): chunk is Chunk {
    return !!chunk && chunk.isReady;
  }

  private evictLoaded(center: Coords2, deleted: Coords2[]) {
    const { deleteRadius } = this;

    const [centerX, centerZ] = center;
    const toRemove: string[] = [];
    // A teleport retires an entire disc. Give teardown the same slice as
    // mesh attachment, always freeing at least one normal intake batch.
    // Unvisited columns stay loaded and subscribed. Each removal changes
    // loadedGeneration, so the next sweep checks the current destination
    // again, including when the player has already jumped back.
    const deadline =
      this.isTicking && this.options.indexedChunkLookups
        ? performance.now() + this.options.meshApplyBudgetMs
        : Infinity;
    const minimum = Math.max(1, this.options.maxProcessesPerUpdate);
    let spent = false;

    this.chunkPipeline.forEachLoaded((chunk, name) => {
      if (spent) return;
      const [x, z] = chunk.coords;

      if ((x - centerX) ** 2 + (z - centerZ) ** 2 > deleteRadius ** 2) {
        chunk.meshes.forEach((meshes, level) => {
          for (const mesh of meshes) {
            if (mesh) {
              this.csmRenderer?.removeSkipShadowObject(mesh);
            }
          }
          this.emitChunkEvent("chunk-mesh-unloaded", {
            chunk,
            coords: chunk.coords,
            level,
            meshes,
          });
        });

        this.emitChunkEvent("chunk-unloaded", {
          chunk,
          coords: chunk.coords,
          allMeshes: new Map(chunk.meshes),
        });

        // Block entities are deliberately not pruned here: the server never
        // re-sends them for a chunk that comes back, so the map keeps them.
        for (const arenas of this.arenaSets.values()) arenas.clearChunk(x, z);
        this.sectionVisibility?.removeChunk(x, z);
        this.sightField?.removeChunk(x, z);
        this.localLights.handleChunkUnloaded(x, z);
        this.wideBlocks.handleChunkUnloaded(x, z);
        // A compact level can still be fading after an edit has removed
        // its last face and hence its entry in chunk.meshes.
        const levels = this.sectionArenas?.get(chunk) ?? chunk.meshes;
        for (const level of levels.keys()) {
          this.sectionReveals.delete(`${x},${z},${level}`);
        }
        this.sectionArenas?.delete(chunk);
        this.remove(chunk.group);
        chunk.dispose();
        this.meshPipeline.remove(x, z);
        this.borderSwapHold.dropChunk(x, z);
        this.chunkDetailFloor.delete(name);
        this.culledChunks.delete(name);
        this.displayVoxelsByChunk.delete(name);
        toRemove.push(name);
        deleted.push(chunk.coords);
        if (toRemove.length >= minimum && deadline !== Infinity) {
          spent = performance.now() >= deadline;
        }
      }
    });

    toRemove.forEach((name) => this.chunkPipeline.remove(name));
    // An unloaded chunk no longer waits to be drawn, so nothing it held back
    // needs to wait for it.
    toRemove.forEach((name) => {
      const [x, z] = ChunkUtils.parseChunkName(name);
      this.releaseBorderSwaps(x, z);
    });
  }

  private maintainChunks(center: Coords2) {
    const { deleteRadius } = this;
    const [centerX, centerZ] = center;
    const deleted: Coords2[] = [];
    if (
      !this.residentChunks ||
      this.residentChunks.needsResidentSweep(
        centerX,
        centerZ,
        deleteRadius,
        this.chunkPipeline.loadedGeneration,
      )
    ) {
      this.evictLoaded(center, deleted);
    }

    const { renderRadius } = this;
    const { chunkRerequestIntervalMs } = this.options;
    this.chunkPipeline.forEach("requested", (name) => {
      const [x, z] = ChunkUtils.parseChunkName(name);
      const distanceSquared = (x - centerX) ** 2 + (z - centerZ) ** 2;

      // `requestChunks` retries a lost request only inside the render
      // radius. One lost past it, but short of the delete radius that
      // would evict it, stayed requested for as long as the player stood
      // there: a hole that counted as pending work forever.
      const isLostOutsideView =
        distanceSquared > renderRadius ** 2 &&
        this.chunkPipeline.isRequestStale(name, chunkRerequestIntervalMs);
      if (distanceSquared > deleteRadius ** 2 || isLostOutsideView) {
        this.chunkPipeline.remove(name);
        this.sectionVisibility?.removeChunk(x, z);
        deleted.push([x, z]);
      }
    });
    // A request between attempts holds no stage for the pass above to find.
    this.chunkPipeline.forgetRequestsWhere((name) => {
      const [x, z] = ChunkUtils.parseChunkName(name);
      return (x - centerX) ** 2 + (z - centerZ) ** 2 > deleteRadius ** 2;
    });

    const processingToRemove: string[] = [];
    this.chunkPipeline.forEach("processing", (name) => {
      const procData = this.chunkPipeline.getProcessingData(name);
      if (procData) {
        const { x, z } = procData.data;
        if ((x - centerX) ** 2 + (z - centerZ) ** 2 > deleteRadius ** 2) {
          processingToRemove.push(name);
          // An abandoned destination can arrive after the streaming
          // share ran out. The server is already watching that column
          // for us even though we never built a local chunk for it.
          if (
            this.options.streamCorridor?.betweenFrames &&
            this.chunkPipeline.getTiming(name)?.requestedAt != null
          ) {
            deleted.push([x, z]);
          }
          this.sectionVisibility?.removeChunk(x, z);
        }
      }
    });
    processingToRemove.forEach((name) => this.chunkPipeline.remove(name));

    deleted.forEach((coords) => {
      const name = ChunkUtils.getChunkName(coords);
      this.chunkInitializeListeners.delete(name);
    });
    this.heldServerUpdates.prune(
      (name) => this.chunkPipeline.getStage(name) !== null,
    );

    if (deleted.length) {
      this.packets.push({
        type: "UNLOAD",
        json: {
          chunks: deleted,
        },
      });
    }
  }

  private triggerBlockUpdateListeners(
    vx: number,
    vy: number,
    vz: number,
    oldValue: number,
    newValue: number,
    source: "client" | "server",
    chunk: Chunk | null,
  ) {
    // One event for every listener: a mass edit fires this tens of
    // thousands of times a second. A listener may keep the event's voxel;
    // none may change it.
    const voxel: Coords3 = [vx, vy, vz];
    // Raw values, not extracted ids: an in-place rotation (same id, new
    // rotation bits) must re-anchor the block's light and refresh cached
    // shadow maps.
    this.localLights.handleBlockUpdate({ voxel, oldValue, newValue, chunk });
    this.wideBlocks.handleBlockUpdate(vx, vy, vz, oldValue, newValue);
    if (this.blockUpdateListeners.size === 0) return;
    const event = { voxel, oldValue, newValue, source };
    for (const listener of this.blockUpdateListeners) listener(event);
  }

  /**
   * Update the physics engine by ticking all inner AABBs.
   */
  private updatePhysics = (delta: number) => {
    if (!this.physics || !this.options.gravity) return;

    const limit = this.options.maxPhysicsStepSeconds;
    const step =
      limit !== undefined && limit > 0 ? Math.min(delta, limit) : delta;
    const noGravity =
      this.options.gravity[0] ** 2 +
        this.options.gravity[1] ** 2 +
        this.options.gravity[2] ** 2 <
      0.01;

    this.physics.bodies.forEach((body) => {
      const coords = ChunkUtils.mapVoxelToChunk(
        body.getPosition() as Coords3,
        this.options.chunkSize,
      );
      const chunk = this.getChunkByPosition(...(body.getPosition() as Coords3));

      if ((!chunk || !chunk.isReady) && this.isWithinWorld(...coords)) {
        return;
      }

      this.physics.iterateBody(body, step, noGravity);
    });
  };

  /** Show or hide the meshed cloud deck. */
  public setClassicCloudsEnabled(enabled: boolean) {
    this.isClassicCloudsEnabled = enabled;
    this.clouds.visible = enabled && !this.cloudsHiddenUnderwater;
  }

  /**
   * Draw a volumetric cloud deck with these options, reshape the one already
   * drawn, or (with `null`) drop it. It lights and hazes from the same
   * uniforms as the meshed deck and grows from the same seed.
   */
  /**
   * The world's atmosphere as every fogged surface reads it: the chunk
   * uniforms' sky fog, glow and camera water, with the beam's share.
   */
  public get atmosphere(): SkyFogInputs {
    return this.skyFogInputsOf(this.chunkRenderer.uniforms);
  }

  private skyFogInputsOf(chunk: ChunkUniforms): ChunkUniforms & SkyFogInputs {
    return {
      ...chunk,
      directSunlight: this.chunkRenderer.shaderLightingUniforms.directSunlight,
    };
  }

  public setVolumetricClouds(options: Partial<VolumetricCloudsOptions> | null) {
    if (!options) {
      if (this.volumetricClouds) {
        this.remove(this.volumetricClouds);
        this.volumetricClouds.dispose();
        this.volumetricClouds = null;
      }
      return;
    }

    const seed = options.seed ?? this.clouds.options.seed;
    if (this.volumetricClouds) {
      this.volumetricClouds.configure({ ...options, seed });
      return;
    }

    this.volumetricClouds = new VolumetricClouds(
      { ...options, seed },
      this.clouds.shared,
    );
    this.volumetricClouds.setHidden(this.cloudsHiddenUnderwater);
    this.add(this.volumetricClouds);
  }

  public updateSkyAndClouds(position: Vector3) {
    const {
      sunlightStartTimeFrac,
      sunlightEndTimeFrac,
      sunlightChangeSpan,
      timePerDay,
      minLightLevel,
    } = this.options;

    this.sky.update(position, this.time, timePerDay);
    this.clouds.update(position, this.sharedClock);
    // Slewed, not the raw shared clock, which snaps on server corrections.
    this.volumetricClouds?.update(this.shaderClock.seconds);

    // Update the sunlight intensity
    const sunlightStartTime = Math.floor(sunlightStartTimeFrac * timePerDay);
    const sunlightEndTime = Math.floor(sunlightEndTimeFrac * timePerDay);
    const sunlightChangeSpanTime = Math.floor(sunlightChangeSpan * timePerDay);

    const sunlightIntensity = Math.max(
      minLightLevel,
      this.time < sunlightStartTime
        ? 0.0
        : this.time < sunlightStartTime + sunlightChangeSpanTime
          ? (this.time - sunlightStartTime) / sunlightChangeSpanTime
          : this.time <= sunlightEndTime
            ? 1.0
            : this.time <= sunlightEndTime + sunlightChangeSpanTime
              ? 1 - (this.time - sunlightEndTime) / sunlightChangeSpanTime
              : 0.0,
    );

    this.chunkRenderer.uniforms.sunlightIntensity.value = sunlightIntensity;

    // Dim the clouds toward night. Scaled from the authored colour rather than
    // assigned from the sunlight directly: assigning drives lightness to a flat
    // 1.0 at midday, which forces every cloud to pure white whatever colour it
    // was given and saturates its shading away.
    const cloudColor = this.clouds.uniforms.cloudColor.value;
    const cloudBase = this.clouds.baseColorHSL;
    cloudColor.setHSL(
      cloudBase.h,
      cloudBase.s,
      cloudBase.l * ThreeMathUtils.clamp(sunlightIntensity, 0, 1),
    );

    const fogColor = this.chunkRenderer.uniforms.fogColor.value;
    if (fogColor) {
      fogColor.copy(this.sky.uMiddleColor.value);
    }

    this.chunkRenderer.uniforms.skyFogTopColor.value.copy(
      this.sky.uTopColor.value,
    );
    this.chunkRenderer.uniforms.skyFogMiddleColor.value.copy(
      this.sky.uMiddleColor.value,
    );
    this.chunkRenderer.uniforms.skyFogBottomColor.value.copy(
      this.sky.uBottomColor.value,
    );
    this.chunkRenderer.uniforms.skyFogOffset.value = this.sky.uSkyOffset.value;
    this.chunkRenderer.uniforms.skyFogVoidOffset.value =
      this.sky.uVoidOffset.value;
    this.chunkRenderer.uniforms.skyFogDimension.value =
      this.sky.options.dimension;

    this.chunkRenderer.shaderLightingUniforms.skyTopColor.value.copy(
      this.sky.uTopColor.value,
    );
    this.chunkRenderer.shaderLightingUniforms.skyMiddleColor.value.copy(
      this.sky.uMiddleColor.value,
    );
  }

  /**
   * Update the uniform values.
   */
  private updateUniforms = (delta: number) => {
    const seconds = this.shaderClock.advance(this.sharedClock, delta);
    this.animatedAtlasTextures.forEach((texture) =>
      texture.tickAnimations(seconds),
    );
    const uniforms = this.chunkRenderer.uniforms;
    uniforms.time.value = this.shaderClock.wrappedSeconds * 1000;
    windAt(
      seconds,
      uniforms.windSpeed.value,
      uniforms.windDirection.value,
      uniforms.windOffset.value,
    );
  };

  updateShaderLighting(camera: Camera, position: Vector3) {
    const { timePerDay } = this.options;
    const perspective = camera as PerspectiveCamera;
    if (perspective.isPerspectiveCamera) {
      this.chunkRenderer.uniforms.waterDepthClip.value.set(
        perspective.near,
        perspective.far,
      );
    }
    const timeRatio = this.time / timePerDay;
    const sunAngle = timeRatio * Math.PI * 2 - Math.PI / 2;

    const sunY = Math.sin(sunAngle);
    const sunX = Math.cos(sunAngle);

    const moonAngle = sunAngle + Math.PI;
    const moonY = Math.sin(moonAngle);
    const moonX = Math.cos(moonAngle);

    const sunDirection = this.chunkRenderer.shaderLightingUniforms.sunDirection;

    const horizonThreshold = 0.15;
    const minElevation = 0.35;
    const shadowFadeThreshold = 0.4;

    let lightX: number;
    let lightY: number;
    let shadowStrength: number;

    if (sunY > horizonThreshold) {
      lightX = sunX;
      lightY = Math.max(sunY, minElevation);

      if (sunY < shadowFadeThreshold) {
        const fadeT =
          (shadowFadeThreshold - sunY) /
          (shadowFadeThreshold - horizonThreshold);
        const smoothFadeT = fadeT * fadeT * (3 - 2 * fadeT);
        shadowStrength = 1.0 - smoothFadeT * 0.7;
      } else {
        shadowStrength = 1.0;
      }
    } else if (sunY < -horizonThreshold) {
      lightX = moonX;
      lightY = Math.max(moonY, minElevation);
      shadowStrength = 0.6;
    } else {
      const t = (horizonThreshold - sunY) / (2 * horizonThreshold);
      const smoothT = t * t * (3 - 2 * t);

      lightX = sunX * (1 - smoothT) + moonX * smoothT;
      lightY = Math.max(minElevation, sunY * (1 - smoothT) + moonY * smoothT);
      const dip = 1.0 - Math.sin(smoothT * Math.PI);
      shadowStrength = (0.3 * (1 - smoothT) + 0.6 * smoothT) * dip;
    }

    // The existing handoff dips to zero exactly at the horizon. Hold
    // that value on the moon side so casters and receivers agree, and
    // a sleeping cascade can never project its last daytime shadow.
    if (this.options.moonShadows === false) {
      if (sunY <= 0) shadowStrength = 0;
      // A stained pane has an independent strength. Bring its tint
      // back only after the sun owns the maps again.
      this.translucentShadowWeight = ThreeMathUtils.smoothstep(
        sunY,
        horizonThreshold,
        shadowFadeThreshold,
      );
      if (this.renderEffectsState.translucentShadows && this.csmRenderer) {
        this.chunkRenderer.shaderLightingUniforms.translucentShadowStrength.value =
          this.translucentShadowWeight;
      }
    }

    sunDirection.value.set(lightX, lightY, 0.3);
    sunDirection.value.normalize();

    // The disc the sky box draws, for anything that must line up with it.
    // The shading light above is clamped, tilted, and moon-blended on
    // purpose; a reflection built from it lands beside the sun, not under it.
    getVisibleDiscDirection(
      timeRatio,
      this.chunkRenderer.shaderLightingUniforms.celestialDirection.value,
    );
    // The sky's glow centres on the drawn disc too, below the horizon
    // included: pre-dawn light gathers where the sun is about to rise.
    getSunDiscDirection(
      timeRatio,
      this.chunkRenderer.uniforms.skyGlowSunDirection.value,
    );

    const sunlightIntensity = Math.max(0, sunY);

    if (sunlightIntensity > 0.5) {
      this.chunkRenderer.shaderLightingUniforms.sunColor.value.copy(
        World.warmColor,
      );
      this.chunkRenderer.shaderLightingUniforms.ambientColor.value.lerpColors(
        World.dayAmbient,
        World.warmColor,
        (sunlightIntensity - 0.5) * 0.3,
      );
    } else if (sunlightIntensity > 0) {
      this.chunkRenderer.shaderLightingUniforms.sunColor.value.lerpColors(
        World.coolColor,
        World.warmColor,
        sunlightIntensity * 2,
      );
      this.chunkRenderer.shaderLightingUniforms.ambientColor.value.lerpColors(
        World.nightAmbient,
        World.dayAmbient,
        sunlightIntensity * 2,
      );
    } else {
      this.chunkRenderer.shaderLightingUniforms.sunColor.value.copy(
        World.nightColor,
      );
      this.chunkRenderer.shaderLightingUniforms.ambientColor.value.copy(
        World.nightAmbient,
      );
    }

    this.chunkRenderer.uniforms.sunlightIntensity.value = Math.max(
      0.05,
      sunlightIntensity,
    );
    this.chunkRenderer.shaderLightingUniforms.sunlightIntensity.value =
      sunlightIntensity;

    if (this.csmRenderer) {
      this.csmRenderer.update(
        camera,
        sunDirection.value,
        position,
        shadowStrength,
      );

      const csmUniforms = this.csmRenderer.getUniforms();

      if (csmUniforms.uShadowMaps[0]) {
        this.chunkRenderer.shaderLightingUniforms.shadowMap0.value =
          csmUniforms.uShadowMaps[0];
      }
      if (csmUniforms.uShadowMaps[1]) {
        this.chunkRenderer.shaderLightingUniforms.shadowMap1.value =
          csmUniforms.uShadowMaps[1];
      }
      if (csmUniforms.uShadowMaps[2]) {
        this.chunkRenderer.shaderLightingUniforms.shadowMap2.value =
          csmUniforms.uShadowMaps[2];
      }
      if (this.renderEffectsState.translucentShadows) {
        const lighting = this.chunkRenderer.shaderLightingUniforms;
        const layer = this.csmRenderer.getTranslucentMap();
        if (layer) {
          lighting.translucentShadowAtlas.value = layer.atlas;
          lighting.translucentShadowLayers.value = layer.layers;
          lighting.translucentLatticeOn.value = layer.hasLattice ? 1 : 0;
        }
      }

      this.chunkRenderer.shaderLightingUniforms.shadowMatrix0.value.copy(
        csmUniforms.uShadowMatrices[0],
      );
      this.chunkRenderer.shaderLightingUniforms.shadowMatrix1.value.copy(
        csmUniforms.uShadowMatrices[1],
      );
      this.chunkRenderer.shaderLightingUniforms.shadowMatrix2.value.copy(
        csmUniforms.uShadowMatrices[2],
      );

      this.chunkRenderer.shaderLightingUniforms.cascadeSplit0.value =
        csmUniforms.uCascadeSplits[0];
      this.chunkRenderer.shaderLightingUniforms.cascadeSplit1.value =
        csmUniforms.uCascadeSplits[1];
      this.chunkRenderer.shaderLightingUniforms.cascadeSplit2.value =
        csmUniforms.uCascadeSplits[2];
      this.chunkRenderer.shaderLightingUniforms.shadowBias.value =
        csmUniforms.uShadowBias;
      this.chunkRenderer.shaderLightingUniforms.shadowNormalBias.value =
        csmUniforms.uShadowNormalBias;
      this.chunkRenderer.shaderLightingUniforms.shadowSlopeBiasScale.value =
        csmUniforms.uShadowSlopeBiasScale;
      this.chunkRenderer.shaderLightingUniforms.shadowSlopeBiasMin.value =
        csmUniforms.uShadowSlopeBiasMin;
      this.chunkRenderer.shaderLightingUniforms.shadowTopFaceBiasScale.value =
        csmUniforms.uShadowTopFaceBiasScale;
      this.chunkRenderer.shaderLightingUniforms.shadowSideFaceBiasScale.value =
        csmUniforms.uShadowSideFaceBiasScale;

      this.chunkRenderer.shaderLightingUniforms.shadowStrength.value =
        shadowStrength;
      this.chunkRenderer.shaderLightingUniforms.shadowDepthPerBlock.value =
        shadowDepthPerBlock(
          csmUniforms.uShadowMatrices[0],
          this.chunkRenderer.shaderLightingUniforms.sunDirection.value,
          this.csmRenderer.cascadeCoordinateSystem === WebGLCoordinateSystem
            ? 0.5
            : 1,
        );
    }

    // Every in-world entity material reads the one shared copy.
    updateEntityShadowUniforms(
      sharedEntityShadowUniforms,
      this.chunkRenderer.shaderLightingUniforms,
    );
  }

  /**
   * Whether the voxel at a world position holds water: either it is a fluid
   * block or a block waterlogged with the world's fluid. Reads the packed
   * voxel word once off the chunk instead of resolving the chunk twice (once
   * for the waterlogging bit, once for the block).
   */
  isFluidOrWaterloggedAt(vx: number, vy: number, vz: number) {
    this.checkIsInitialized("is fluid or waterlogged", false);
    const chunk = this.getChunkByPosition(vx, vy, vz);
    if (chunk === undefined) return false;
    return this.isRawVoxelFluid(chunk.getRawValue(vx, vy, vz));
  }

  private isRawVoxelFluid(raw: number) {
    if (BlockUtils.extractWaterlogged(raw)) return true;
    const block = this.registry.blocksById.get(BlockUtils.extractID(raw));
    return block !== undefined && block.isFluid;
  }

  /**
   * The water column standing over a point — its depth below the resting
   * surface and where that surface sits — or `null` when the point is not
   * in water. See {@link measureWaterColumn} for the walk itself.
   *
   * A column is one (x, z), so it lives in exactly one chunk: the chunk
   * resolves once and every block of the walk is a raw read off it. The
   * per-block `getBlockAt` walk this replaces paid a chunk name lookup and
   * a registry lookup for every block between the point and the surface,
   * so a fish forty blocks down cost forty of each, several times a second.
   */
  measureWaterColumnAt(
    x: number,
    y: number,
    z: number,
  ): WaterColumnSample | null {
    this.checkIsInitialized("measure water column", false);
    const vx = Math.floor(x);
    const vz = Math.floor(z);
    const chunk = this.getChunkByPosition(vx, Math.floor(y), vz);
    if (chunk === undefined) return null;
    return measureWaterColumn(
      (cx, cy, cz) => this.isRawVoxelFluid(chunk.getRawValue(cx, cy, cz)),
      x,
      y,
      z,
      (cx, cy, cz) =>
        this.isRawVoxelSealedFluid(
          chunk.getRawValue(cx, cy, cz),
          chunk.getRawValue(cx, cy + 1, cz),
        ),
    );
  }

  /**
   * Whether a fluid voxel is still fluid sealed under the voxel above it: an
   * opaque full cube, which the mesher fills the fluid up to instead of
   * drawing a surface (`is_sealed_under_ceiling` in the mesher).
   */
  private isRawVoxelSealedFluid(raw: number, rawAbove: number) {
    if (BlockUtils.extractFluidLevel(raw) !== 0) return false;
    if (this.isRawVoxelFluid(rawAbove)) return false;
    const above = this.registry.blocksById.get(BlockUtils.extractID(rawAbove));
    if (!above || !above.isOpaque || above.isFluid) return false;
    const [box] = above.aabbs;
    return (
      above.aabbs.length === 1 &&
      box.minX === 0 &&
      box.minY === 0 &&
      box.minZ === 0 &&
      box.maxX === 1 &&
      box.maxY === 1 &&
      box.maxZ === 1
    );
  }

  /**
   * The water column over the camera, its waterline at the open surface of
   * the water it is in. Where the column ends at a roof (a shelf, an arch,
   * a flooded cave) that is the surface {@link findWaterBodySurface} walks
   * to, not the roof's underside: the waterline is one plane for every
   * fragment in view, and at the roof it would lift the water beside the
   * rock out of the sea.
   */
  private measureCameraWaterColumn(
    cameraPosition: Vector3,
  ): WaterColumnSample | null {
    const { x, y, z } = cameraPosition;
    const column = this.measureWaterColumnAt(x, y, z);
    if (!column) return column;

    const vx = Math.floor(x);
    const vy = column.roofed
      ? Math.round(column.surfaceY) - 1
      : Math.floor(column.surfaceY);
    const vz = Math.floor(z);
    const memo = this.waterBodySurfaceMemo;
    const now = performance.now();
    if (
      memo.vx !== vx ||
      memo.vy !== vy ||
      memo.vz !== vz ||
      now - memo.atMs > 1000
    ) {
      const fromPocket =
        !column.roofed && this.isAirPocketAbove(vx, vy + 1, vz);
      if (!column.roofed && !fromPocket) {
        memo.vx = vx;
        memo.vy = vy;
        memo.vz = vz;
        memo.atMs = now;
        memo.surfaceY = column.surfaceY;
        return column;
      }
      const filter = this.waterOpticsFluidFilter;
      memo.surfaceY = findWaterBodySurface(
        (cx, cy, cz) => {
          const raw = this.getRawVoxelAt(cx, cy, cz);
          if (BlockUtils.extractWaterlogged(raw)) return true;
          const block = this.registry.blocksById.get(BlockUtils.extractID(raw));
          return !!block?.isFluid && (!filter || filter(block));
        },
        (cx, cy, cz) =>
          this.isRawVoxelSealedFluid(
            this.getRawVoxelAt(cx, cy, cz),
            this.getRawVoxelAt(cx, cy + 1, cz),
          ),
        vx,
        vy,
        vz,
        fromPocket,
      );
      memo.vx = vx;
      memo.vy = vy;
      memo.vz = vz;
      memo.atMs = now;
    }

    const surfaceY = Math.max(column.surfaceY, memo.surfaceY);
    return { depth: surfaceY - y, surfaceY };
  }

  /**
   * Whether the air over a water column's top is shut in by a roof within
   * {@link WATER_OPTICS.pocketRoofScanBlocks}: a bell or a pocket that may
   * be trapped inside deeper water, rather than open sky.
   */
  private isAirPocketAbove(vx: number, fromY: number, vz: number) {
    const limit = fromY + WATER_OPTICS.pocketRoofScanBlocks;
    for (let vy = fromY; vy < limit; vy++) {
      const raw = this.getRawVoxelAt(vx, vy, vz);
      if (this.isRawVoxelFluid(raw)) return false;
      const block = this.registry.blocksById.get(BlockUtils.extractID(raw));
      if (block && !block.isEmpty) return true;
    }
    return false;
  }

  /**
   * The regional water look at a column: the colour water takes on there
   * and how far it has turned from the world's plain water (a muddy pool, a
   * swamp), blended between the chunk's corners exactly as the surface is
   * drawn. With `y`, water that belongs to a place of its own there
   * (`WorldClientOptions.waterPlaces`) answers with that place's look.
   * `null` is plain water; `undefined` means the chunk has not arrived, so
   * nothing is known yet.
   */
  getWaterLookAt(
    x: number,
    z: number,
    y?: number,
  ): WaterLook | null | undefined {
    const place =
      y === undefined ? undefined : turnedWaterAt(this.turnedWater, x, y, z);
    if (place) return place.look;
    const size = this.options.chunkSize;
    const cx = Math.floor(x / size);
    const cz = Math.floor(z / size);
    const chunk = this.getChunkByCoords(cx, cz);
    if (!chunk) return undefined;
    return waterLookInChunk(chunk.waterTints, x / size - cx, z / size - cz);
  }

  updateWaterOptics(
    cameraPosition: Vector3,
    deltaSeconds: number,
    /** The drawing camera: its lens sizes the waterline's edge to a pixel. */
    camera?: Camera,
  ) {
    if (!this.isInitialized) return;

    let column = this.measureCameraWaterColumn(cameraPosition);
    if (column && this.waterOpticsFluidFilter) {
      const block = this.getBlockAt(
        Math.floor(cameraPosition.x),
        Math.floor(cameraPosition.y),
        Math.floor(cameraPosition.z),
      );
      if (block?.isFluid && !this.waterOpticsFluidFilter(block)) column = null;
    }

    // The surface the eye is at comes first: beside one, the eye's side of
    // the water is where it is this frame, not a value eased toward it.
    const waterline = this.updateWaterline(cameraPosition, camera);

    this.waterOptics.update({
      column,
      sunStrength: this.chunkRenderer.uniforms.sunlightIntensity.value,
      deltaSeconds,
      look: this.getWaterLookAt(
        cameraPosition.x,
        cameraPosition.z,
        cameraPosition.y,
      ),
      waterline,
    });

    const { uniforms } = this.chunkRenderer;
    uniforms.cameraSubmersion.value = this.waterOptics.submersion;
    uniforms.cameraWaterPlaneY.value = this.waterOptics.waterPlaneY;
    uniforms.underwaterAmbient.value.copy(this.waterOptics.ambientColor);
    uniforms.underwaterViewScale.value = this.waterOptics.viewExtinctionScale;
    const turned = this.waterOptics.lookAmount;
    const turbid = this.waterOptics.turbidScatter;
    uniforms.underwaterTurbid.value.set(
      turbid.r * turned,
      turbid.g * turned,
      turbid.b * turned,
      turned,
    );
    uniforms.waterlineState.value.z = this.waterOptics.submersion;

    const isSplit = waterline?.isLive ?? false;
    // A split view sees the surface from both sides at once (both draw, the
    // shading keeps each pixel's own); otherwise one side, by the eye's.
    const renderFluidBackSides = this.waterOptics.submersion >= 0.5;
    const sidesKey = isSplit ? 2 : renderFluidBackSides ? 1 : 0;
    if (sidesKey !== this.fluidMaterialSidesKey) {
      this.fluidMaterialSidesKey = sidesKey;
      this.fluidMaterialsRenderBackSide = renderFluidBackSides;
      setFluidMaterialSides(
        this.chunkRenderer.materials.values(),
        renderFluidBackSides,
        (blockId) => {
          const block = this.registry.blocksById.get(blockId);
          return (
            !block ||
            !this.waterOpticsFluidFilter ||
            this.waterOpticsFluidFilter(block)
          );
        },
        isSplit,
      );
    }

    this.sky.uUnderwaterAmbient.value.copy(this.waterOptics.ambientColor);
    this.sky.uUnderwaterFade.value = this.waterOptics.skyFade;
    this.sky.uUnderwaterSubmerged.value =
      this.waterOptics.submersion >= 0.5 ? 1 : 0;
    this.sky.uWaterline.value.copy(uniforms.cameraWaterline.value);
    this.sky.uWaterlineState.value.copy(uniforms.waterlineState.value);
    this.sky.uWaterPixelAngle.value = uniforms.waterPixelAngle.value;
    this.sky.uUnderwaterAbyssTint.value.copy(
      uniforms.underwaterAbyssTint.value,
    );
    const lighting = this.chunkRenderer.shaderLightingUniforms;
    this.sky.uCelestialDirection.value.copy(lighting.celestialDirection.value);
    this.sky.uSunColor.value.copy(lighting.sunColor.value);
    this.sky.uSunlightIntensity.value =
      this.chunkRenderer.uniforms.sunlightIntensity.value;
    this.sky.uDirectSunlight.value = lighting.directSunlight.value;

    const hideClouds = this.waterOptics.submersion >= 0.5;
    if (hideClouds !== this.cloudsHiddenUnderwater && this.clouds) {
      this.cloudsHiddenUnderwater = hideClouds;
      this.clouds.visible = this.isClassicCloudsEnabled && !hideClouds;
      this.volumetricClouds?.setHidden(hideClouds);
    }
  }

  /**
   * The water surface at the camera, for the view split at the waterline
   * (`water.waterline`): the rest height of the water the eye is in or just
   * over, lifted by the shared wave field and the live ripples there, and
   * the field's slope. Returns the eye against that surface (how far under
   * it the view's middle is, the split's reach, and whether the split is
   * live: the line somewhere in the frame), or null with no surface near.
   */
  private updateWaterline(
    cameraPosition: Vector3,
    camera?: Camera,
  ): (WaterlineEye & { isLive: boolean }) | null {
    const u = this.chunkRenderer.uniforms;
    const settings = this.waterSettingsState.waterline;
    const perspective = camera as PerspectiveCamera | undefined;
    const isPerspective = !!perspective?.isPerspectiveCamera;
    if (perspective && isPerspective) {
      const height = Math.max(u.sceneTextureSize.value.y, 1);
      u.waterPixelAngle.value =
        ThreeMathUtils.degToRad(perspective.fov) / (height > 1 ? height : 780);
    }
    // Measured whatever the setting: a camera floating at the surface
    // follows it at every quality (`cameraWaterSurface`).
    const rest = this.measureWaterlineRest(cameraPosition);
    if (rest === null) {
      u.waterlineState.value.x = 0;
      this.cameraWaterSurfaceY = null;
      return null;
    }
    const t = u.time.value;
    const field = getWaterWaveField();
    const { x, z } = cameraPosition;
    const surface =
      rest +
      field.heightAt(x, z, t) +
      this.waterRipples.heightAt(x, z, t, rest);
    const [slopeX, slopeZ] = field.slopeAt(x, z, t);
    this.cameraWaterSurfaceY = surface;
    // The lens keeps its reach as the view widens (`waterlineLensDepthAt`).
    const lensDepth =
      perspective && isPerspective
        ? waterlineLensDepthAt(settings.lensDepth, perspective.fov)
        : settings.lensDepth;
    u.cameraWaterline.value.set(surface, slopeX, slopeZ, lensDepth);
    const eyeBelow = surface - cameraPosition.y;
    if (!settings.enabled) {
      u.waterlineState.value.x = 0;
      return { below: eyeBelow, reach: 0, isLive: false };
    }
    let view: WaterlineLensView | undefined;
    if (perspective && isPerspective) {
      perspective.updateWorldMatrix(true, false);
      const e = perspective.matrixWorld.elements;
      const axes = this.waterlineLensAxes;
      axes.right.set(e[0], e[1], e[2]).normalize();
      axes.up.set(e[4], e[5], e[6]).normalize();
      axes.forward.set(-e[8], -e[9], -e[10]).normalize();
      axes.tanHalfFovY = Math.tan(ThreeMathUtils.degToRad(perspective.fov) / 2);
      axes.aspect = perspective.aspect;
      view = axes;
    }
    const lens = waterlineLensSpan(lensDepth, slopeX, slopeZ, view);
    const below = eyeBelow + lens.centre;
    // The line's own edge is a pixel of the lens wide: live a little before
    // it enters the frame, so it never arrives part-way in.
    const edge = lensDepth * u.waterPixelAngle.value * 2 + 0.004;
    const isLive = Math.abs(below) < lens.reach + edge;
    u.waterlineState.value.x = isLive ? 1 : 0;
    return { below, reach: lens.reach, isLive };
  }

  /**
   * The resting height of the water surface in the eye's column within a
   * block or two of the eye (the top of the fluid there, lowered by its
   * flow stage as the mesher lowers it), or null where there is none.
   */
  private measureWaterlineRest(position: Vector3): number | null {
    const vx = Math.floor(position.x);
    const vz = Math.floor(position.z);
    const vy0 = Math.floor(position.y);
    for (let vy = vy0 + 1; vy >= vy0 - 2; vy -= 1) {
      if (
        this.isFluidOrWaterloggedAt(vx, vy, vz) &&
        !this.isFluidOrWaterloggedAt(vx, vy + 1, vz)
      ) {
        // No waterline where the water has no surface to draw one on:
        // filled up to a ceiling, or a fluid the water optics leave to the
        // game (`waterOpticsFluidFilter`).
        const raw = this.getRawVoxelAt(vx, vy, vz);
        if (
          this.isRawVoxelSealedFluid(raw, this.getRawVoxelAt(vx, vy + 1, vz))
        ) {
          return null;
        }
        const block = this.registry.blocksById.get(BlockUtils.extractID(raw));
        if (
          block?.isFluid &&
          this.waterOpticsFluidFilter &&
          !this.waterOpticsFluidFilter(block)
        ) {
          return null;
        }
        const stage = this.getVoxelStageAt(vx, vy, vz) ?? 0;
        return (
          vy +
          Math.max(
            WATER_OPTICS.fluidSurfaceHeight -
              stage * WATER_OPTICS.fluidStageDropoff,
            0.1,
          )
        );
      }
    }
    return null;
  }

  /**
   * Throws away every cached shadow map, the sun's cascades and the local
   * lights' faces alike, so the next shadow pass draws them all again: for a
   * caller whose earlier passes left casters out on purpose.
   */
  invalidateShadowMaps() {
    this.csmRenderer?.markAllCascadesDirty();
    this.localLights.shadows.invalidateAll("incompleteDraw");
  }

  /**
   * Whether the next shadow pass needs the host's entity and pool lists.
   * Query after updating lighting. Pass true for a forced warmup.
   * With skipIdleShadowSetup enabled, a sleeping sun and an empty local
   * atlas can share an empty list. Always call renderShadowMaps so its
   * bindings and frame counters still advance.
   */
  needsShadowCasters(force = false): boolean {
    return (
      !!this.csmRenderer &&
      (force ||
        !this.options.skipIdleShadowSetup ||
        !this.csmRenderer.isShadowSkipped ||
        this.localLights.shadows.activeSlotCount !== 0)
    );
  }

  /**
   * Refresh directional and local shadows before drawing the scene.
   * @example
   * // For a world configured with outerShadowRefresh, allow a little
   * // more time between distant updates on a busy frame.
   * world.renderShadowMaps(renderer, entities, instancePools, {
   *   outerShadowSlackMs: performance.now() - frameStart > 4 ? 8 : 0,
   * });
   */
  renderShadowMaps(
    renderer: Renderer,
    entities?: Object3D[],
    instancePools?: Group[],
    options: {
      /**
       * Draw the cascades even while the sun's shadows are faded or its
       * light swings fast, both of which skip them in play. For frames drawn
       * to link programs ahead of play (see `CSMRenderer.forceRender`).
       */
      force?: boolean;
      /**
       * Extra milliseconds on this call for each configured `outerShadowRefresh`
       * interval, capped at that interval. Time still runs from the last
       * actual draw. Travel, invalidation and forced draws bypass the wait.
       * Defaults to zero. Negative and nonfinite values add no time.
       */
      outerShadowSlackMs?: number;
      /**
       * On this call, let an isolated nearest-cascade update wait one
       * draw if both limits hold since the last redraw. Pending terrain
       * and camera changes accumulate. Never skips consecutive updates,
       * first draws, explicit invalidations, forced or shared passes.
       * Omit for the normal rate. Use positive finite milliseconds and blocks.
       */
      nearShadowGrace?: ShadowRefresh;
    } = {},
  ) {
    if (!this.csmRenderer) return;
    if (options.force) this.csmRenderer.forceRender();

    // Live world bounds per pool, folded once and shared by both shadow
    // consumers so each can skip pools with no caster anywhere near its
    // light or cascade instead of paying a render call per pool per face.
    // Both depth consumers can sleep through the same frame. Their
    // render methods still handle coordinate systems, ledger counters
    // and texture bindings. Only the caster walks can be omitted.
    const needCasters = this.needsShadowCasters(options.force);
    const poolBounds = needCasters
      ? this.foldPoolCasterBounds(instancePools)
      : undefined;

    // One budget, opened once per frame: dynamic local faces reserve first
    // (a held light must not go stale because a far cascade landed), the
    // cascades spend next, and the invalidated-static FIFO drains whatever
    // remains. With zero local lights this is two counter writes.
    this.localLights.beginShadowFrame(entities);

    if (
      (entities && entities.length > 0) ||
      (instancePools && instancePools.length > 0)
    ) {
      this.csmRenderer.markCascadesForEntityRender();
    }

    // See-through scene effects and registered exclusions leave the graph
    // for both depth consumers at once, so a torch's atlas and the sun's
    // cascades can never disagree about them.
    if (needCasters) this.csmRenderer.hideNonCasters(this);
    try {
      this.csmRenderer.render(
        renderer,
        this,
        entities,
        ENTITY_SHADOW_DISTANCE,
        instancePools,
        poolBounds,
        options.outerShadowSlackMs,
        options.nearShadowGrace,
      );

      this.localLights.renderShadows(
        renderer,
        this,
        entities,
        instancePools,
        this.csmRenderer.skipShadowObjects,
        poolBounds,
      );
    } finally {
      if (needCasters) this.csmRenderer.restoreNonCasters();
    }

    // The cascade matrices move inside render(), atomically with the maps,
    // so the copies taken during update() are one write behind. Re-copy
    // after the maps land or the shader samples fresh frustums against
    // stale depths for a frame — a visible flash across the cascade band.
    const shadowMatrix0 = this.csmRenderer.getCascadeMatrix(0);
    if (shadowMatrix0) {
      this.chunkRenderer.shaderLightingUniforms.shadowMatrix0.value.copy(
        shadowMatrix0,
      );
    }
    const shadowMatrix1 = this.csmRenderer.getCascadeMatrix(1);
    if (shadowMatrix1) {
      this.chunkRenderer.shaderLightingUniforms.shadowMatrix1.value.copy(
        shadowMatrix1,
      );
    }
    const shadowMatrix2 = this.csmRenderer.getCascadeMatrix(2);
    if (shadowMatrix2) {
      this.chunkRenderer.shaderLightingUniforms.shadowMatrix2.value.copy(
        shadowMatrix2,
      );
    }
    // The entities' copy too, or bodies flash across the cascade band.
    const lighting = this.chunkRenderer.shaderLightingUniforms;
    const entity = sharedEntityShadowUniforms;
    entity.uShadowMatrix0.value.copy(lighting.shadowMatrix0.value);
    entity.uShadowMatrix1.value.copy(lighting.shadowMatrix1.value);
    entity.uShadowMatrix2.value.copy(lighting.shadowMatrix2.value);
  }

  /** Scratch for {@link foldPoolCasterBounds}; grown once per pool index. */
  private readonly poolCasterBoundsScratch: Box3[] = [];

  private foldPoolCasterBounds(
    instancePools?: Group[],
  ): (Box3 | null)[] | undefined {
    if (!instancePools || instancePools.length === 0) return undefined;
    const scratch = this.poolCasterBoundsScratch;
    while (scratch.length < instancePools.length) scratch.push(new Box3());
    for (let p = 0; p < instancePools.length; p++) {
      computePoolCasterBounds(instancePools[p], scratch[p]);
    }
    return scratch;
  }

  private buildChunkMesh(
    cx: number,
    cz: number,
    data: MeshProtocol,
    outputBytes?: number,
    sight?: SectionSight,
  ) {
    const applyStart = performance.now();
    this.buildChunkMeshTimed(cx, cz, data, sight);
    const applyMs = performance.now() - applyStart;
    this.meshApplyStats.count += 1;
    this.meshApplyStats.totalMs += applyMs;
    if (applyMs > this.meshApplyStats.maxMs) {
      this.meshApplyStats.maxMs = applyMs;
    }
    this.meshApplyStats.bytes +=
      outputBytes ?? this.estimateGeometryProtocolBytes(data.geometries);
  }

  private isQuantizedChunkVoxel(voxel: number) {
    const block = this.getBlockByIdSafe(voxel);
    if (!block) return true;
    return !isMainThreadSortedBlock(block);
  }

  /**
   * Every geometry leaves here in the canonical format for its transparency
   * class — quantized (u16 positions/uvs, i8 normals) or full-float for the
   * main-thread-sorted buckets — regardless of whether it came from the mesh
   * worker (already canonical) or from a server mesh (always f32 on the
   * wire). One format per class is a hard requirement: material shaders bake
   * the dequantization define at creation, and the region arenas'
   * `BatchedMesh` storage adopts the first geometry's attribute types.
   */
  private canonicalizeChunkGeometry(
    geo: MeshProtocol["geometries"][number],
  ): MeshProtocol["geometries"][number] {
    if (!(geo.positions instanceof Float32Array)) return geo;
    if (!(geo.uvs instanceof Float32Array)) return geo;
    if (!this.isQuantizedChunkVoxel(geo.voxel)) return geo;

    const normals =
      geo.normals instanceof Float32Array && geo.normals.length > 0
        ? geo.normals
        : computeNormalsFromBuffers(geo.positions, geo.indices);

    return {
      ...geo,
      positions: quantizePositions(geo.positions, this.chunkPositionUnits),
      uvs: quantizeUvs(geo.uvs),
      normals: quantizeNormals(normals),
      bsCenter: geo.bsCenter?.map(
        (c) => (c + POSITION_BLOCK_BIAS) * this.chunkPositionUnits,
      ) as [number, number, number] | undefined,
      bsRadius:
        geo.bsRadius === undefined
          ? undefined
          : geo.bsRadius * this.chunkPositionUnits,
    };
  }

  /** The water places a section's geometry of this block reaches into. */
  private turnedWaterIn(cx: number, cz: number, level: number, voxel: number) {
    if (this.turnedWater.length === 0) return undefined;
    if (!this.getBlockById(voxel)?.isFluid) return undefined;
    const { chunkSize, maxHeight, subChunks } = this.options;
    const height = Math.floor(maxHeight / subChunks);
    return turnedWaterIn(
      this.turnedWater,
      [cx * chunkSize, level * height, cz * chunkSize],
      [chunkSize, height, chunkSize],
    );
  }

  private makeChunkBufferGeometry(
    geo: MeshProtocol["geometries"][number],
    cx: number,
    cz: number,
    level: number,
  ): BufferGeometry {
    const isQuantized = geo.positions instanceof Uint16Array;
    const geometry = new BufferGeometry();
    geometry.setAttribute(
      "position",
      this.chunkPositionAttribute(geo.positions, geo.voxel),
    );
    geometry.setAttribute("uv", new BufferAttribute(geo.uvs, 2, isQuantized));
    geometry.setAttribute("light", new BufferAttribute(geo.lights, 1));
    // Server meshes arrive without the twist (it never crosses the wire);
    // worker meshes bring it. One derivation either way (quad-light.ts).
    geometry.setAttribute(
      "lightTwist",
      new BufferAttribute(
        geo.lightTwist ?? computeQuadLightTwist(geo.lights, geo.indices),
        4,
      ),
    );
    const tintChunk = this.getChunkByCoords(cx, cz);
    const biomeTints = tintChunk?.biomeTints;
    const waterPlaces = this.turnedWaterIn(cx, cz, level, geo.voxel);
    if (biomeTints || waterPlaces) {
      geometry.setAttribute(
        "biomeTint",
        biomeTintAttribute(
          geo.positions,
          geo.lights,
          biomeTints,
          this.options.chunkSize,
          isQuantized ? this.chunkPositionUnits : 1,
          isQuantized ? POSITION_BLOCK_BIAS : 0,
          tintChunk?.waterTints,
          waterPlaces,
        ),
      );
    }
    geometry.setIndex(new BufferAttribute(geo.indices, 1));
    if (geo.normals && geo.normals.length > 0) {
      // Byte normals four-wide, so no upload has to pad them (vertex-layout).
      geometry.setAttribute(
        "normal",
        isQuantized
          ? new BufferAttribute(
              padByteVectors(geo.normals as Int8Array),
              BYTE_VECTOR_STRIDE,
              true,
            )
          : new BufferAttribute(geo.normals, 3),
      );
    } else {
      computeFlatNormals(geometry, geo.positions);
    }

    return geometry;
  }

  /**
   * A chunk geometry's position attribute: quantized positions four-wide,
   * the fourth lane the vertex's sway profile (vertex-layout.ts), float
   * positions as they are. Shared-cutout geometry carries its sway profile
   * per vertex so one material serves every species; every geometry of a
   * qualifying block carries it, so any bucket it lands in merges.
   */
  private chunkPositionAttribute(
    positions: Float32Array | Uint16Array,
    voxel: number,
  ): BufferAttribute {
    if (!(positions instanceof Uint16Array)) {
      return new BufferAttribute(positions, 3);
    }
    const profile =
      !this.customMaterialBlockIds.has(voxel) &&
      sharedCutoutMaterialKeyFor(this.getBlockById(voxel))
        ? this.swayProfileIndexByVoxel.get(voxel) ?? 0
        : 0;
    return new BufferAttribute(
      packQuantizedPositions(
        positions,
        profile,
        undefined,
        this.isSwayAnchored(voxel) ? this.chunkPositionUnits : 0,
      ),
      POSITION_STRIDE,
    );
  }

  /**
   * Whether a block's quads carry a sway anchor: it may sway (a profile
   * that moves, or a material of its own, which may carry a fixed sway or a
   * game's displacement) and it sways as one thing (`swaysAsOne`), every
   * look it has. A block that holds still is left out: the anchor costs a
   * pass over its quads.
   */
  private isSwayAnchored = (voxel: number): boolean => {
    // A material of its own never reads the table, whatever profile the
    // block was also given.
    if (!this.customMaterialBlockIds.has(voxel)) {
      const profile = this.swayProfileIndexByVoxel.get(voxel);
      if (
        profile === undefined ||
        this.swayProfileTable.value[profile * 2].y === 0
      ) {
        return false;
      }
    }
    let asOne = this.swaysAsOneByVoxel.get(voxel);
    if (asOne === undefined) {
      const block = this.getBlockById(voxel);
      asOne =
        swaysAsOne(block.faces) &&
        (!block.stageFaces || swaysAsOne(block.stageFaces.faces));
      this.swaysAsOneByVoxel.set(voxel, asOne);
    }
    return asOne;
  };

  private placeChunkMesh(mesh: Mesh, cx: number, cz: number, level: number) {
    const { maxHeight, subChunks, chunkSize } = this.options;
    const heightPerSubChunk = Math.floor(maxHeight / subChunks);
    const isQuantized =
      mesh.geometry.getAttribute("position").array instanceof Uint16Array;

    if (isQuantized) {
      mesh.scale.setScalar(1 / this.chunkPositionUnits);
      mesh.position.set(
        cx * chunkSize - POSITION_BLOCK_BIAS,
        level * heightPerSubChunk - POSITION_BLOCK_BIAS,
        cz * chunkSize - POSITION_BLOCK_BIAS,
      );
    } else {
      mesh.position.set(
        cx * chunkSize,
        level * heightPerSubChunk,
        cz * chunkSize,
      );
    }
    mesh.updateMatrix();
    mesh.matrixAutoUpdate = false;
  }

  private buildChunkMeshTimed(
    cx: number,
    cz: number,
    data: MeshProtocol,
    sight?: SectionSight,
  ) {
    const chunk = this.getChunkByCoords(cx, cz);
    if (!chunk) return;

    const { maxHeight, subChunks, mergeChunkGeometries } = this.options;
    const { level } = data;
    const geometries = data.geometries.map((geo) =>
      this.canonicalizeChunkGeometry(geo),
    );
    const heightPerSubChunk = Math.floor(maxHeight / subChunks);

    this.sectionVisibility?.setConnectivity(
      cx,
      cz,
      level,
      data.connectivity ?? CONNECTIVITY_FULL,
    );
    if (this.sightField) {
      chunk.footprints[level] = sight?.footprint;
      chunk.outOfSightMask &= ~(1 << level);
      chunk.sightRevision = null;
      this.sightRevision = null;
      this.sightField.setSolids(
        cx,
        cz,
        level,
        sight?.solids ?? null,
        performance.now(),
      );
    }
    // A replacement can land between the visibility walk and the draw.
    // While using the previous answer, applyArenaSectionGeometry installs
    // it on new slots and we do the same for individual meshes below.
    const inherit =
      this.options.reuseSectionVisibility &&
      this.options.isCullingChunksByFrustum;
    if (!inherit) chunk.sectionVisibleMask = null;
    else if (
      this.syncLandings &&
      !chunk.group.parent &&
      this.farTerrain.holdFirstMesh(cx, cz, chunk.name)
    ) {
      // The first upload can follow a visibility walk that saw no
      // attached section. An extra draw before the next walk (e.g. a
      // still capture) must not layer the tower over the distant tile.
      chunk.group.visible = false;
      chunk.sectionVisibleMask = 0;
    }

    const oldMeshes = chunk.meshes.get(level);
    if (oldMeshes) {
      for (let i = 0; i < oldMeshes.length; i++) {
        const mesh = oldMeshes[i];
        if (mesh) {
          this.csmRenderer?.removeSkipShadowObject(mesh);
          releaseChunkMesh(mesh);
        }
      }
    }

    chunk.meshes.delete(level);

    // An animated block's voxel arrives as a geometry of its own (the mesher
    // keys it by position) and stays one: never merged with its neighbours,
    // never batched into the arena, so `blockAnimations` can move it alone.
    const animatedGeometries: MeshProtocol["geometries"] = [];
    const sharedGeometries: MeshProtocol["geometries"] = [];
    for (const geo of geometries) {
      if (this.isAnimatedGeometry(geo)) {
        animatedGeometries.push(geo);
      } else {
        sharedGeometries.push(geo);
      }
    }

    let meshGeometries = sharedGeometries;
    if (this.options.regionArenas !== null) {
      meshGeometries = [];
      const batched = this.batchedArenaBuckets();
      const arenaGeometries = new Map<string, MeshProtocol["geometries"]>();
      for (const geo of sharedGeometries) {
        const bucket = this.arenaBucketOf(geo, batched);
        if (bucket === null) {
          meshGeometries.push(geo);
          continue;
        }
        const list = arenaGeometries.get(bucket);
        if (list) list.push(geo);
        else arenaGeometries.set(bucket, [geo]);
      }
      // A compact section owns its list across remeshes. Otherwise the
      // world checks all arenas for a previously installed slot.
      let occupied: SectionArenas | undefined;
      if (this.sectionArenas) {
        let levels = this.sectionArenas.get(chunk);
        if (!levels) {
          levels = [];
          this.sectionArenas.set(chunk, levels);
        }
        levels[level] ??= new SectionArenas();
        occupied = levels[level];
      }
      // Shared buckets keep their draw creation order. The others follow
      // the order of their first face in the section.
      const previous = occupied ?? this.arenaSets;
      const buckets = new Set<string>(ARENA_BUCKETS);
      for (const bucket of arenaGeometries.keys()) buckets.add(bucket);
      for (const bucket of previous.keys()) buckets.add(bucket);
      for (const bucket of buckets) {
        const parts = arenaGeometries.get(bucket);
        if (!parts) {
          // Retire old slots even on an empty result or a material change.
          previous.get(bucket)?.clearSection(cx, cz, level);
          occupied?.delete(bucket);
          continue;
        }
        const arenas = this.applyArenaSectionGeometry(
          bucket,
          chunk,
          level,
          parts,
          heightPerSubChunk,
        );
        if (arenas) occupied?.set(bucket, arenas);
        else occupied?.delete(bucket);
      }
    }

    if (geometries.length === 0) return;

    let meshes: Mesh[] = [];

    if (meshGeometries.length === 0) {
      // The arena owns everything in this section; fall through so the
      // section still counts as landed (group registration, load events,
      // cascade invalidation).
    } else if (mergeChunkGeometries) {
      const materialToGeometries = new Map<
        string,
        {
          geo: MeshProtocol["geometries"][number];
          material: ChunkMaterial;
          voxel: number;
        }[]
      >();

      for (const geo of meshGeometries) {
        const { voxel, at, faceName } = geo;

        let material = this.getBlockFaceMaterial(
          voxel,
          faceName,
          at && at.length ? at : undefined,
        );
        if (!material) {
          const block = this.getBlockById(voxel);
          const face = block.faces.find((face) => face.name === faceName);
          if (!face?.isolated || !at) continue;
          try {
            material = this.getOrCreateIsolatedBlockMaterial(
              voxel,
              at,
              faceName,
            );
          } catch (e) {
            console.error(e);
            continue;
          }
        }
        const matKey = this.getChunkMaterialBucket(
          voxel,
          faceName,
          at && at.length ? at : undefined,
        );
        if (!materialToGeometries.has(matKey)) {
          materialToGeometries.set(matKey, []);
        }
        const arr = materialToGeometries.get(matKey);
        if (arr) arr.push({ geo, material, voxel });
      }

      meshes = [];
      for (const [materialKey, geoMats] of materialToGeometries) {
        if (geoMats.length === 0) continue;

        const material = geoMats[0].material;
        const voxel = geoMats[0].voxel;
        const isSingleVoxelMesh = geoMats.every(
          ({ voxel: geometryVoxel }) => geometryVoxel === voxel,
        );

        // One part draws from the arrays it arrived in; several are merged
        // into arrays of their own, which the mesh keeps.
        let finalGeometry: BufferGeometry;
        if (geoMats.length === 1) {
          finalGeometry = this.makeChunkBufferGeometry(
            geoMats[0].geo,
            cx,
            cz,
            level,
          );
        } else {
          const merged = mergeSectionGeometries(
            geoMats.map(({ geo }) => geo),
            this.chunkMergeExtras(cx, cz, level, voxel),
            ownMergeStorage,
          );
          if (!merged) {
            console.error(
              `Chunk section ${cx},${cz} level ${level}: ${materialKey} geometries disagree in format; bucket dropped.`,
            );
            continue;
          }
          finalGeometry = merged;
        }

        finalGeometry.computeBoundingSphere();

        const mesh = new Mesh(finalGeometry, material);
        this.placeChunkMesh(mesh, cx, cz, level);
        mesh.userData = {
          isChunk: true,
          merged: true,
          materialBucket: materialKey,
          voxel: isSingleVoxelMesh ? voxel : undefined,
          isPlant:
            materialKey === SHARED_CUTOUT_PLANT_MATERIAL_KEY ||
            (isSingleVoxelMesh && this.isPlantVoxel(voxel)),
          isTufts: materialKey === SHARED_TUFTS_MATERIAL_KEY,
        };
        if (material.transparent) {
          this.configureTransparentChunkMesh(mesh, voxel, material);
        }

        chunk.group.add(mesh);
        meshes.push(mesh);
      }
    } else {
      meshes = [];
      for (let i = 0; i < meshGeometries.length; i++) {
        const mesh = this.makeSingleChunkMesh(meshGeometries[i], cx, cz, level);
        if (!mesh) continue;
        chunk.group.add(mesh);
        meshes.push(mesh);
      }
    }

    for (const geo of animatedGeometries) {
      const mesh = this.makeSingleChunkMesh(geo, cx, cz, level);
      if (!mesh || !geo.at) continue;
      // The handle `blockAnimations` finds this voxel's mesh by.
      mesh.userData.animatedAt = [geo.at[0], geo.at[1], geo.at[2]];
      chunk.group.add(mesh);
      meshes.push(mesh);
    }

    if (!this.children.includes(chunk.group)) {
      this.add(chunk.group);
    }

    // The group holds its subtree's matrices back until told geometry landed,
    // and a mesh whose `matrixWorld` was never composed renders at the origin.
    chunk.group.updateMatrixWorld(true);

    if (inherit) {
      const visible =
        chunk.sectionVisibleMask === null ||
        ((chunk.sectionVisibleMask >> level) & 1) === 1;
      this.applyMeshVisibility(chunk, meshes, visible);
    } else {
      // Fresh meshes default to visible. Recheck distant foliage.
      chunk.plantsShown = null;
      chunk.tuftsShown = null;
    }

    if (!chunk.meshes.has(level)) {
      chunk.meshes.set(level, []);
    }

    chunk.meshes.get(level)?.push(...meshes);

    // A section remeshed mid-fade keeps its reveal: the arena slot carried
    // it through the in-place rewrite, but fresh meshes (and a freshly
    // allocated slot) start at 1 and would flash for a frame.
    const pendingReveal = this.sectionReveals.get(`${cx},${cz},${level}`);
    if (pendingReveal !== undefined) {
      this.setSectionReveal(cx, cz, level, pendingReveal);
    }

    this.csmRenderer?.markAllCascadesForRender("terrain");
    // Cached local shadow maps that reach into this chunk baked whatever
    // geometry existed when they rendered; a new mesh means new occluders.
    this.localLights.handleChunkMeshed(cx, cz);

    this.emitChunkEvent("chunk-mesh-loaded", {
      chunk,
      coords: [cx, cz],
      level,
      meshes,
    });

    if (chunk.meshes.size === this.options.subChunks) {
      this.emitChunkEvent("chunk-loaded", {
        chunk,
        coords: [cx, cz],
        allMeshes: chunk.meshes,
      });
    }
  }

  /**
   * One mesh for one geometry, placed in the chunk: the non-merged path, and
   * the only path for an animated block's per-voxel geometry. `null` when
   * the geometry has no material to wear.
   */
  private makeSingleChunkMesh(
    geo: MeshProtocol["geometries"][number],
    cx: number,
    cz: number,
    level: number,
  ): Mesh | null {
    const { voxel, at, faceName } = geo;
    const geometry = this.makeChunkBufferGeometry(geo, cx, cz, level);
    if (geo.bsCenter && geo.bsRadius !== undefined) {
      geometry.boundingSphere = new Sphere(
        new Vector3(geo.bsCenter[0], geo.bsCenter[1], geo.bsCenter[2]),
        geo.bsRadius,
      );
    } else {
      geometry.computeBoundingSphere();
    }

    let material = this.getBlockFaceMaterial(
      voxel,
      faceName,
      at && at.length ? at : undefined,
    );
    if (!material) {
      const block = this.getBlockById(voxel);
      const face = block.faces.find((face) => face.name === faceName);

      if (!face?.isolated || !at) {
        console.warn("Unlikely situation happened...");
        geometry.dispose();
        return null;
      }

      try {
        material = this.getOrCreateIsolatedBlockMaterial(voxel, at, faceName);
      } catch (e) {
        console.error(e);
        geometry.dispose();
        return null;
      }
    }
    const mesh = new Mesh(geometry, material);
    this.placeChunkMesh(mesh, cx, cz, level);
    mesh.userData = {
      isChunk: true,
      voxel,
      materialBucket: this.getChunkMaterialBucket(
        voxel,
        faceName,
        at && at.length ? at : undefined,
      ),
      isPlant: this.isPlantVoxel(voxel),
      isTufts: faceName === TUFTS_FACE_NAME,
    };
    if (material.transparent) {
      this.configureTransparentChunkMesh(mesh, voxel, material);
    }
    return mesh;
  }

  /**
   * A per-voxel geometry of a block that animates. The mesher only keys a
   * geometry by position for an isolated face or an animated block, so the
   * flag on the block is what tells the two apart.
   */
  private isAnimatedGeometry(geo: MeshProtocol["geometries"][number]) {
    if (!geo.at || geo.at.length !== 3) return false;
    return this.getBlockByIdSafe(geo.voxel)?.isAnimated === true;
  }

  /** The arena bucket a geometry is batched in, or null for a mesh. */
  private arenaBucketOf(
    geo: MeshProtocol["geometries"][number],
    batched: readonly string[],
  ) {
    const bucket = this.getChunkMaterialBucket(
      geo.voxel,
      geo.faceName,
      geo.at && geo.at.length ? geo.at : undefined,
    );
    if (batched.includes(bucket)) return bucket;
    // Only the GPU makes a block's own bucket worth batching: its sections
    // are few, and a page of its own costs what they do.
    if (!this.drawsGpuTerrain) return null;
    if (!this.isBlockGpuBucket(bucket, geo.voxel)) return null;
    // The exit pass must draw only the water near a window. Keep the
    // sections it needs separate even when they draw from the GPU.
    if (this.fluidBuckets.has(bucket) && lightsHoldPaneFaces(geo.lights)) {
      if (!this.options.gpuWindowedFluids) return null;
      const windowed = `windowed:${bucket}`;
      this.windowedFluidBuckets.set(windowed, bucket);
      return windowed;
    }
    return bucket;
  }

  private readonly blockGpuBuckets = new Map<
    string,
    { generation: number; isBatched: boolean }
  >();

  /**
   * A block-wide material can draw all its sections in one GPU bucket.
   * Static custom opaque materials opt in by name. A fluid or a split
   * see-through material needs the blended layers' accumulation.
   */
  private isBlockGpuBucket(bucket: string, voxel: number) {
    const cached = this.blockGpuBuckets.get(bucket);
    if (cached?.generation === this.blockTextureGeneration) {
      return cached.isBatched;
    }
    let isBatched = false;
    const block = this.getBlockByIdSafe(voxel);
    const base = this.chunkRenderer.materials.get(bucket);
    if (
      block &&
      base &&
      base.transparent &&
      // A fluid's bucket needs the blended layers' accumulation (it draws
      // there, refracting the scene the accumulation hands it).
      (!block.isFluid || this.orderIndependent !== null) &&
      bucket === makeChunkMaterialKey(this, voxel)
    ) {
      // A split (solid texels with depth, translucent ones blended) draws
      // its second layer from the bucket's own list while the blended
      // layers accumulate; sorted transparency has no split to give it.
      const classes = this.seeThroughTexelClassesOf(bucket, base);
      isBatched =
        this.orderIndependent !== null ||
        texelPlanOf(base, classes, canCutSolidTexels(base)) !== "split";
    } else if (
      block &&
      base &&
      this.gpuOpaqueBlockIds.has(voxel) &&
      this.customMaterialBlockIds.has(voxel) &&
      bucket === String(voxel)
    ) {
      // Keep independent and isolated faces, moving surfaces and non-solid
      // passes on their existing paths. The cull uses the resting bounds.
      const { kind, sway, hooks } = base.chunkOptions;
      // A pattern selects its geometry at mesh time. Even with attached
      // entity data it stays still until a section replacement, which
      // also replaces its bounds. Exclude procedural branches and empty
      // patterns (a dynamic callback can own those surfaces instead).
      const patterned =
        block.isDynamic &&
        !block.branch &&
        !block.branchShell &&
        !!block.dynamicPatterns?.some((pattern) => pattern.parts.length > 0);
      isBatched =
        block.isOpaque &&
        !block.isSeeThrough &&
        !block.isFluid &&
        !block.isPlant &&
        !block.isAnimated &&
        (patterned || (!block.isDynamic && !block.isEntity)) &&
        !base.transparent &&
        base.depthWrite &&
        base.depthTest &&
        base.colorWrite &&
        kind === "opaque" &&
        !sway &&
        !hooks?.displace;
    }
    if (isBatched && block?.isPlant) this.plantBuckets.add(bucket);
    if (isBatched && block?.isFluid) this.fluidBuckets.add(bucket);
    this.blockGpuBuckets.set(bucket, {
      generation: this.blockTextureGeneration,
      isBatched,
    });
    return isBatched;
  }

  /** The GPU buckets of fluids (`registerArenaRegionMesh` gives them the water's passes). */
  private readonly fluidBuckets = new Set<string>();

  /** A windowed draw resolves to the same fluid material as open water. */
  private readonly windowedFluidBuckets = new Map<string, string>();

  /**
   * The buckets whose sections are plants: hidden past the plant detail
   * distance like the shared plant bucket's.
   */
  private readonly plantBuckets = new Set<string>([
    SHARED_CUTOUT_PLANT_MATERIAL_KEY,
  ]);

  private batchedBuckets: {
    generation: number;
    buckets: readonly string[];
  } | null = null;

  /**
   * The arena buckets batched now: all of them, less a see-through bucket
   * whose textures split into a depth draw and a blended draw (translucent
   * texels beside solid ones). A batch gives one draw from its buffers, so
   * such a bucket's sections stay meshes until its textures change back.
   * A block's own see-through bucket (sea grass, lichen) is not batched:
   * measured in a large world, its sections are so sparse that a page per
   * region drew nearly as often as the section meshes it replaced.
   */
  private batchedArenaBuckets(): readonly string[] {
    if (!this.seeThroughTexels) return ARENA_BUCKETS;
    const cached = this.batchedBuckets;
    if (cached?.generation === this.blockTextureGeneration) {
      return cached.buckets;
    }
    const buckets = ARENA_BUCKETS.filter((bucket) => {
      const base = this.chunkRenderer.materials.get(bucket);
      if (!base?.transparent) return true;
      const classes = this.seeThroughTexelClassesOf(bucket, base);
      return texelPlanOf(base, classes, canCutSolidTexels(base)) !== "split";
    });
    this.batchedBuckets = {
      generation: this.blockTextureGeneration,
      buckets,
    };
    return buckets;
  }

  private applyArenaSectionGeometry(
    bucket: string,
    chunk: Chunk,
    level: number,
    geometries: MeshProtocol["geometries"],
    heightPerSubChunk: number,
  ) {
    const [cx, cz] = chunk.coords;
    const arenas = this.ensureRegionArenas(bucket);
    const gpu = arenas instanceof GpuTerrainArenas ? arenas.bucket : null;
    const packIds = gpu?.packsSectionIds === true;

    // The slot copies the merge at once, so it is written into scratch
    // arrays every section reuses.
    const merged = mergeSectionGeometries(
      geometries,
      this.chunkMergeExtras(cx, cz, level, geometries[0].voxel),
      this.arenaMergeScratch.take,
      gpu && (packIds || this.options.compactGpuTerrain)
        ? this.arenaMergeScratch.forGpuSlot
        : undefined,
      packIds,
    );
    if (!merged) {
      console.error(
        `Chunk section ${cx},${cz} level ${level}: ${bucket} geometries disagree in format; section dropped from the region arena.`,
      );
      arenas.clearSection(cx, cz, level);
      return;
    }

    const { chunkSize } = this.options;
    arenas.setSectionGeometry(
      cx,
      cz,
      level,
      merged,
      cx * chunkSize,
      level * heightPerSubChunk,
      cz * chunkSize,
    );
    // A slot drawn outside the chunk's group follows the group's last
    // visibility walk from the frame it lands, not only from its next one:
    // a section landing in a chunk held for the far layer stays hidden.
    arenas.setSectionVisible(
      cx,
      cz,
      level,
      this.isArenaSectionShown(bucket, chunk, level, chunk.sectionVisibleMask),
    );
    return arenas;
  }

  /** Scratch arrays the region arena merges write into (see applyArenaSectionGeometry). */
  private readonly arenaMergeScratch = new ScratchMergeStorage();

  /**
   * What a merged section geometry carries besides its parts' arrays, as
   * `makeChunkBufferGeometry` gives one part: the chunk's biome colour
   * corners, and a sway profile per vertex for a bucket of swaying blocks
   * (decided by the bucket's first voxel; a bucket holds one kind).
   */
  private chunkMergeExtras(
    cx: number,
    cz: number,
    level: number,
    voxel: number,
  ) {
    const isSwaying =
      !this.customMaterialBlockIds.has(voxel) &&
      sharedCutoutMaterialKeyFor(this.getBlockById(voxel)) !== null;
    return {
      biomeCorners: this.getChunkByCoords(cx, cz)?.biomeTints,
      waterCorners: this.getChunkByCoords(cx, cz)?.waterTints,
      waterPlaces: this.turnedWaterIn(cx, cz, level, voxel),
      chunkSize: this.options.chunkSize,
      positionUnits: this.chunkPositionUnits,
      positionBias: POSITION_BLOCK_BIAS,
      swayProfileOf: isSwaying
        ? (id: number) => this.swayProfileIndexByVoxel.get(id) ?? 0
        : undefined,
      isSwayAnchored: this.isSwayAnchored,
    };
  }

  get sectionVisibilityStats() {
    return this.sectionVisibility?.stats ?? null;
  }

  /**
   * Sections currently drawn partway through their own fog color, by
   * `cx,cz,level`, so a remesh mid-fade lands at the same reveal instead of
   * flashing to full for a frame. Entries leave at 1 or on chunk unload.
   */
  private sectionReveals = new Map<string, number>();

  /**
   * Draw a section partway through its own fog color: `0` is pure fog tint
   * (the sky-dome gradient it would vanish into at distance), `1` is the
   * section as itself. The terrain fade-in drives this per frame.
   *
   * Reaches both render paths of a section. Its shared-opaque geometry lives
   * in a region arena slot, whose per-instance batching color carries the
   * value into `vChunkReveal`; everything else is a per-section mesh on a
   * shared material, which gets the value through a per-draw `uChunkReveal`
   * that is reset after each draw so the same material draws every other
   * chunk unrevealed. Returns whether the section had anything to draw.
   */
  setSectionReveal(cx: number, cz: number, level: number, reveal: number) {
    const clamped = Math.min(1, Math.max(0, reveal));
    const chunk = this.getChunkByCoords(cx, cz);
    const occupied = chunk && this.sectionArenas?.get(chunk)?.[level];
    const key = occupied?.revealKey ?? `${cx},${cz},${level}`;
    if (occupied) occupied.revealKey = key;
    if (clamped >= 1) {
      this.sectionReveals.delete(key);
    } else {
      this.sectionReveals.set(key, clamped);
    }

    let isApplied = false;
    for (const arenas of (occupied ?? this.arenaSets).values()) {
      // One key for the lot: a fading section is set every frame, in
      // every bucket.
      if (arenas.setSectionReveal(cx, cz, level, clamped, key)) {
        isApplied = true;
      }
    }
    const meshes = chunk?.meshes.get(level);
    if (meshes) {
      for (const mesh of meshes) {
        if (!mesh) continue;
        applyMeshReveal(mesh, clamped);
        const layer =
          this.waterDepth.liftedOf(mesh) ??
          this.seeThroughTexels?.layerOf(mesh);
        if (layer) applyMeshReveal(layer, clamped);
        isApplied = true;
      }
    }
    return isApplied;
  }

  private ensureRegionArenas(bucket: string) {
    const existing = this.arenaSets.get(bucket);
    if (existing) return existing;

    const arenaOptions = this.options.regionArenas;
    if (!arenaOptions) {
      throw new Error(
        "Region arenas requested while WorldClientOptions.regionArenas is null.",
      );
    }

    if (
      this.drawsGpuTerrain &&
      (GPU_TERRAIN_BUCKETS.has(bucket) || !ARENA_BUCKETS.includes(bucket))
    ) {
      const arenas = this.makeGpuTerrain(bucket);
      this.arenaSets.set(bucket, arenas);
      return arenas;
    }

    const { subChunks } = this.options;
    const arenas = new ChunkRegionArenas(
      arenaOptions,
      arenaOptions.regionSizeInChunks ** 2 * subChunks,
      () => {
        const material = this.chunkRenderer.materials.get(bucket);
        if (!material) {
          throw new Error(
            "Region arena created before chunk materials loaded.",
          );
        }
        return material;
      },
      this,
      this.chunkPositionUnits,
      (mesh, isAdded) => this.registerArenaRegionMesh(bucket, mesh, isAdded),
    );
    this.arenaSets.set(bucket, arenas);
    return arenas;
  }

  /**
   * A region mesh is drawn as its bucket's section meshes were: a
   * see-through bucket's like any see-through chunk mesh (its render
   * order, and its texel plan when blended layers accumulate), and a
   * bucket that casts no shadow kept out of the shadow passes.
   */
  /**
   * A bucket drawn from the GPU (`gpu-terrain-bucket.ts`): its sections in
   * one buffer, culled and packed per pass by a compute pass, one indirect
   * draw. Its material is a fork of the bucket's (its own graph) that takes
   * the base's values before each pass, as the arena pages sharing the base
   * would.
   */
  private makeGpuTerrain(
    bucket: string,
    vertexCapacity = startVertexCapacity(
      GPU_TERRAIN_CAPACITY[bucket] ?? 1 << 17,
      this.renderRadius,
    ),
    // A bucket made in play stays hidden until its culls compile; one made
    // for the load warmup is compiled with the scene, so it shows.
    compilesAhead = this.gpuTerrainRenderer !== null,
  ) {
    const base = this.chunkRenderer.materials.get(
      this.windowedFluidBuckets.get(bucket) ?? bucket,
    );
    if (!base) {
      throw new Error(
        "GPU terrain bucket created before chunk materials loaded.",
      );
    }
    const material = base.fork();
    material.drawsGpuSections = true;
    let seenVersion = base.version;
    let seenMap = base.map;
    const { subChunks } = this.options;
    // Room for every section of a render radius well past the game's.
    const radius = 24;
    // These atlas groups stay rigid for their entire lifetime. Cutout
    // vertices can sway, fluids rise, and per-block shaders can acquire
    // displacement hooks after the first mesh lands.
    const rigid =
      bucket === SHARED_OPAQUE_MATERIAL_KEY ||
      bucket === SHARED_STANDALONE_MATERIAL_KEY ||
      bucket === SHARED_BLENDED_MATERIAL_KEY;
    const gpu: GpuTerrainArenas = new GpuTerrainArenas(
      new GpuTerrainBucket(material, {
        vertexCapacity,
        sectionCapacity: (2 * radius + 1) ** 2 * subChunks,
        positionUnits: this.chunkPositionUnits,
        culls: this.gpuTerrainCulls,
        cullPadding: this.options.gpuTerrainCullPadding,
        shadowCullPadding: this.options.gpuTerrainShadowCullPadding,
        reuseSmallTurns: this.options.reuseGpuTerrainTurns,
        reuseOffscreenUpdates: this.options.reuseGpuTerrainOffscreenUpdates,
        reuseBindings: this.options.reuseGpuTerrainBindings,
        reuseVertices: this.options.reuseGpuTerrainVertices,
        packQuadIndices: this.options.packGpuTerrainQuads,
        tightBounds: rigid && this.options.tightGpuTerrainBounds === true,
        packSectionIds:
          rigid &&
          base.userData.isQuantized === true &&
          this.options.packGpuSectionIds === true,
        mergeUploadRanges: !!this.streamCorridor,
        compact: this.options.compactGpuTerrain,
        beforeDraw: () => {
          if (base.version === seenVersion && base.map === seenMap) return;
          seenVersion = base.version;
          seenMap = base.map;
          material.copy(base);
          material.drawsGpuSections = true;
          material.needsUpdate = true;
          // A split's forks copied the old material: make them anew.
          const mesh = gpu.bucket.mesh;
          if (this.seeThroughBases.get(mesh) === material) {
            this.seeThroughTexels?.forget(material);
            delete mesh.userData.texelPlan;
            this.planSeeThroughTexels(mesh);
          }
        },
      }),
      (mesh, isAdded) => this.registerArenaRegionMesh(bucket, mesh, isAdded),
      this,
    );
    // Laid out as its sections will be before anything compiles it: three
    // builds a program from the attributes the geometry holds then, and a
    // bucket compiled empty (the shared leaves and tufts, warmed with the
    // scene before any of their sections landed) read only `sectionId`
    // forever after: every leaf at uv 0, discarded, the trees bare.
    if (!gpu.bucket.hasLayout) {
      const layout = makeChunkStandInGeometry({
        isQuantized: base.userData.isQuantized === true,
      });
      gpu.bucket.adoptLayout(layout);
      layout.dispose();
    }
    // A late material change swaps a visible slot in the same frame.
    // Those few replacements need their first cull on first use. Hiding
    // them during compilation would leave holes where the old faces were.
    if (
      compilesAhead &&
      this.gpuTerrainRenderer &&
      !this.blendedAtlasBlocks.some((block) => String(block.id) === bucket)
    ) {
      const shadowRenderer = this.localShadowProgramRenderer;
      void gpu.bucket.compileBeforeShowing(
        this.gpuTerrainRenderer,
        shadowRenderer
          ? () =>
              this.localLights.compileShadowPrograms(shadowRenderer, {
                always: [gpu.bucket.mesh],
              })
          : undefined,
      );
    }
    return gpu;
  }

  private registerArenaRegionMesh(
    bucket: string,
    mesh: Mesh,
    isAdded: boolean,
  ) {
    if (!isAdded) {
      this.csmRenderer?.removeSkipShadowObject(mesh);
      this.seeThroughMeshes.delete(mesh);
      this.waterDepth.removeGpuWater(mesh);
      return;
    }
    const material = mesh.material as ChunkMaterial;
    mesh.userData.materialBucket = bucket;
    const gpu = mesh.userData.gpuTerrain as GpuTerrainBucket | undefined;
    const windowed = this.windowedFluidBuckets.has(bucket);
    if (
      gpu &&
      (windowed || this.fluidBuckets.has(bucket)) &&
      this.orderIndependent
    ) {
      // A fluid drawn from the GPU: blended with the water's render order,
      // its depth drawn by the water-depth pass through a stand-in that
      // culls for itself, and the frame copied for refraction when it
      // draws outside the accumulation (which hands it the scene itself).
      mesh.renderOrder = transparentChunkRenderOrder(true, material.depthWrite);
      this.waterDepth.addGpuWater(
        mesh,
        (renderer, camera) => gpu.cullFor(renderer, camera),
        windowed ? gpu : undefined,
      );
      const cull = mesh.onBeforeRender;
      mesh.onBeforeRender = (...args) => {
        cull.apply(mesh, args);
        if (!this.orderIndependent?.isOpen) {
          this.captureWaterRefraction(callbackRenderer(args[0]));
        }
      };
      if (material.userData.skipShadow === true) {
        this.csmRenderer?.addSkipShadowObject(mesh);
      }
      return;
    }
    if (!material.transparent) {
      this.csmRenderer?.addSkipShadowObject(mesh);
      return;
    }
    if (this.orderIndependent) {
      this.configureOrderIndependentMesh(mesh, material, false);
      return;
    }
    mesh.renderOrder = transparentChunkRenderOrder(false, material.depthWrite);
    this.csmRenderer?.addSkipShadowObject(mesh);
  }

  private setupComponents() {
    const { skyOptions, cloudsOptions } = this.options;

    this.registry = new Registry();
    this.items = new ItemRegistry();
    this.items.setWorld(this);
    this.loader = new Loader();
    this.chunkPipeline = new ChunkPipeline({
      indexedChunkLookups: this.options.indexedChunkLookups,
    });
    this.meshPipeline = new MeshPipeline();
    this.chunkRenderer = new ChunkRenderer();
    this.parting = new PlantParting(this.chunkRenderer.uniforms);
    this.shaking = new CrownShaking(this.chunkRenderer.uniforms);
    const orderIndependent = this.options.orderIndependentTransparency;
    if (orderIndependent) {
      const defaults = defaultOrderIndependentTransparencyOptions;
      const options = {
        ...defaults,
        ...orderIndependent,
        weights: { ...defaults.weights, ...orderIndependent.weights },
      };
      this.orderIndependent = new OrderIndependentTransparency(this, options, {
        onOpen: (renderer, target) => {
          this.captureSceneDepth(renderer, target);
          this.pointWaterRefractionAt(target);
        },
        // The volumetric deck draws after the composite, so it must not
        // paint over a pane or portal in front of it: what of it lies
        // behind the blended layers draws here, under them.
        beforeComposite: (renderer, camera, layers) => {
          this.lendSceneDepthToClouds(renderer);
          this.volumetricClouds?.drawBehindBlended(renderer, camera, layers);
        },
        // The deck's half-size march, for a frame with no blended layers
        // (with them, the draw under their composite has made it).
        beforeAfter: (renderer, camera) => {
          this.lendSceneDepthToClouds(renderer);
          this.volumetricClouds?.prepare(renderer, camera);
        },
        // Water refracts what lies beyond it: glass, particles and farther
        // water behind its nearest face join the scene it reads before it
        // draws.
        // Glass behind glass multiplies (yellow over blue shows green):
        // the panes' forks draw a per-pixel product the panes then read.
        transmittanceOf: (material) => this.glassLayerForkOf(material),
        onTransmittance: (layer) => {
          const uniforms = this.chunkRenderer.uniforms;
          // With no layer this frame, the slot's own stand-in: never a
          // texture another slot holds (`textureSlot`).
          uniforms.glassLayer.value = layer ?? slotStandIn(uniforms.glassLayer);
          uniforms.glassLayerReady.value = layer ? 1 : 0;
        },
        // A solid drawn as glass (ice): its faces' signed depths add up,
        // in the glass layer's alpha, to the view's path through it.
        volumeThicknessOf: (material) =>
          this.glassVolumeThicknessForkOf(material),
        onVolumeThickness: (isDrawn) => {
          this.chunkRenderer.uniforms.glassVolumeReady.value = isDrawn ? 1 : 0;
        },
        separator: {
          depth: () => this.waterDepth.depthTexture,
          bias: WATER_DEPTH_BIAS_BLOCKS,
        },
      });
      this.seeThroughTexels = new SeeThroughTexelSplit(
        { hole: SEE_THROUGH_ALPHA_TEST, solid: options.solidTexelAlpha },
        (material) => {
          const fork = isChunkMaterial(material)
            ? forkChunkMaterial(material)
            : material.clone();
          forwardDraws(fork, material);
          return fork;
        },
      );
    }
    this.sceneDepthCopy = new SceneDepthCopy(this.chunkRenderer.uniforms);
    // A full-float chunk mesh stands at its section's corner.
    this.waterDepth = new WaterDepthPass(
      this.chunkRenderer.uniforms,
      (mesh) => {
        const { chunkSize, maxHeight, subChunks } = this.options;
        const height = Math.floor(maxHeight / subChunks);
        return [
          Math.round(mesh.position.x / chunkSize),
          Math.round(mesh.position.y / height),
          Math.round(mesh.position.z / chunkSize),
        ];
      },
      this.options.orderIndependentTransparency?.cullGpuWater,
    );

    // World shape and block data only exist after the server handshake, so
    // the facade resolves both lazily through these closures.
    this.localLights = new LocalLights(
      this.options.localLights,
      () => ({
        chunkSize: this.options.chunkSize,
        maxHeight: this.options.maxHeight,
        subChunks: this.options.subChunks,
        maxLightLevel: this.options.maxLightLevel,
      }),
      () => this.registry.blocksById.values(),
    );
    this.localLights.getLoadedChunk = (cx, cz) =>
      this.getChunkByCoords(cx, cz) ?? null;

    this.wideBlocks = new WideBlocks({
      getBlocksById: () => this.registry.blocksById,
      getPhysics: () => this.physics,
      getChunkSize: () => this.options.chunkSize,
    });

    this.blockAnimations = new BlockAnimations({
      getBlockByIdSafe: (id) => this.getBlockByIdSafe(id),
      getRawVoxelAt: (vx, vy, vz) => this.getRawVoxelAt(vx, vy, vz),
    });
    // A landed section is compared against the one it replaces: an animated
    // voxel that changed state between the two starts its swing here, one
    // that did not carries its swing over onto the new mesh.
    this.on("chunk-mesh-loaded", ({ coords: [cx, cz], level, meshes }) => {
      this.meshGeneration += 1;
      this.blockAnimations.handleSectionMeshed(
        cx,
        cz,
        level,
        meshes,
        performance.now(),
      );
    });
    this.on("chunk-mesh-unloaded", ({ coords: [cx, cz], level }) => {
      this.meshGeneration += 1;
      this.blockAnimations.handleSectionUnloaded(cx, cz, level);
    });
    // Opacity oracle for mount-aware shadow-face skipping: a face buried in
    // an opaque neighbor (the wall behind a torch) never renders.
    this.localLights.getIsOpaqueAt = (vx, vy, vz) => {
      const block = this.getBlockAt(vx, vy, vz);
      return !!block && block.isOpaque;
    };
    // Static caster collection for local shadow world cells: the chunk
    // groups whose columns intersect the light's range sphere, and the
    // region arena pages over them, where the terrain, stone and leaves of
    // those chunks live (the groups hold only what no arena batches; a torch
    // collected the groups alone, and none of its shadows had a wall or a
    // tree in them). Rendering a face from just these skips a whole-scene
    // traversal per face.
    this.localLights.shadows.getStaticCasterRoots = (x, _y, z, radius, out) => {
      const { chunkSize } = this.options;
      const minCx = Math.floor((x - radius) / chunkSize);
      const maxCx = Math.floor((x + radius) / chunkSize);
      const minCz = Math.floor((z - radius) / chunkSize);
      const maxCz = Math.floor((z + radius) / chunkSize);
      for (let cx = minCx; cx <= maxCx; cx++) {
        for (let cz = minCz; cz <= maxCz; cz++) {
          const chunk = this.getChunkByCoords(cx, cz);
          if (chunk && chunk.group.children.length > 0) {
            out.push(chunk.group);
          }
        }
      }
      for (const arenas of this.arenaSets.values()) {
        arenas.collectPagesIn(minCx, maxCx, minCz, maxCz, out);
      }
    };

    // The near cascade only spans ~14 blocks, so 2048 still gives it an
    // order of magnitude more texels per block than the far cascades; at
    // 4096 the own-character shadow refresh (a full cascade re-render
    // every third frame) was the single largest steady-state GPU cost at
    // high display resolutions. An initialize()-time downgrade to these
    // sizes used to sit behind `if (!this.csmRenderer)` and never ran,
    // because this constructor-time renderer already existed -- the sizes
    // have to be right here, at the only creation site.
    const limit = this.options.opaqueShadowSectionLimit ?? 0;
    this.csmRenderer = new CSMRenderer({
      forEachEmptyCaster:
        limit >= 1 && Number.isFinite(limit)
          ? (camera, omit) =>
              this.gpuTerrainCulls.forEachEmptyCaster(camera, limit, omit)
          : undefined,
      cascades: 3,
      outerShadowRefresh: this.options.outerShadowRefresh,
      pairTranslucentPasses: this.options.pairTranslucentPasses,
      retainOuterTransmittance: this.options.retainOuterTransmittance,
      updateCameraChildrenOnCull: this.options.updateCameraChildrenOnCull,
      shadowMapSize: 2048,
      farShadowMapSize: 2048,
      maxShadowDistance: 128,
      shadowBias: 0.00018,
      shadowNormalBias: 0.0015,
      shadowSlopeBiasScale: 0.0012,
      shadowSlopeBiasMin: 0.00012,
      shadowTopFaceBiasScale: 1.0,
      shadowSideFaceBiasScale: 1.0,
      lightMargin: 32,
    });
    this.csmRenderer.attachShadowLedger(
      this.localLights.shadowLedger,
      this.localLights.options.csmNearCascadeUnits,
      this.localLights.options.csmFarCascadeUnits,
    );
    // The optional effects the host asked for (glass panes, translucent
    // shadows), once the cascades they ride exist.
    this.setRenderEffects(this.options.renderEffects ?? {});
    // The host's water on top of its preset's (Water 2.0).
    this.setWater(this.options.water ?? {});

    const chunkUniforms = this.chunkRenderer.uniforms;
    for (const [key, value] of Object.entries(
      this.options.chunkUniformValues,
    )) {
      const uniform = (
        chunkUniforms as unknown as Record<string, { value: unknown }>
      )[key];
      if (uniform && typeof uniform.value === "number" && value !== undefined) {
        uniform.value = value;
      }
    }

    // Every node material in the world that does not fog itself takes the
    // chunks' fog after its own shading (three applies a scene's fog node
    // to each material with `fog` on).
    (this as unknown as { fogNode: unknown }).fogNode = worldFogNode(
      this.skyFogInputsOf(chunkUniforms),
    );

    // One set of glow uniforms for the dome and every fogged surface.
    this.sky = new Sky(skyOptions, {
      sunDirection: chunkUniforms.skyGlowSunDirection,
      color: chunkUniforms.skyGlowColor,
      sunHaloColor: chunkUniforms.skySunHaloColor,
      moonHaloColor: chunkUniforms.skyMoonHaloColor,
      sunDiscColor: chunkUniforms.skySunDiscColor,
      moonDiscColor: chunkUniforms.skyMoonDiscColor,
      discRadii: chunkUniforms.skyDiscRadii,
      moonFace: chunkUniforms.skyMoonFace,
    });
    this.clouds = new Clouds({
      ...cloudsOptions,
      atmosphere:
        cloudsOptions.atmosphere ?? this.skyFogInputsOf(chunkUniforms),
      sunDirection:
        cloudsOptions.sunDirection ??
        this.chunkRenderer.shaderLightingUniforms.sunDirection,
      sunColor:
        cloudsOptions.sunColor ??
        this.chunkRenderer.shaderLightingUniforms.sunColor,
      sunlightIntensity:
        cloudsOptions.sunlightIntensity ?? chunkUniforms.sunlightIntensity,
      endFadeNear: cloudsOptions.endFadeNear ?? chunkUniforms.fogNear,
      endFadeFar: cloudsOptions.endFadeFar ?? chunkUniforms.fogFar,
    });
    this.add(this.sky, this.clouds);
    if (this.options.volumetricCloudsOptions) {
      this.setVolumetricClouds(this.options.volumetricCloudsOptions);
    }
    const lighting = this.chunkRenderer.shaderLightingUniforms;
    this.farTerrain = new FarTerrain(
      {
        ...this.skyFogInputsOf(chunkUniforms),
        hardSeam: this.hardSeam,
        sunDirection: lighting.sunDirection,
        sunColor: lighting.sunColor,
        ambientColor: lighting.ambientColor,
        skyTopColor: lighting.skyTopColor,
        skyMiddleColor: lighting.skyMiddleColor,
        waterFresnelStrength: lighting.waterFresnelStrength,
        waterTint: lighting.waterTint,
        waterLookMirror: lighting.waterLookMirror,
        celestialDirection: lighting.celestialDirection,
        directSunlight: lighting.directSunlight,
      },
      {
        distance: this.options.farTerrainDistance,
        ...(this.options.farTerrainFadeMs !== undefined && {
          fadeMs: this.options.farTerrainFadeMs,
        }),
        deferIdleWork: !!this.streamCorridor,
        sea: this.options.farTerrainSea,
        mergeSkyFaces: this.options.farTerrainMergeSkyFaces,
        palette: this.options.farTerrainPalette,
        wallMaps: this.options.farTerrainWallMaps,
        faceLook: (block, side, stage) =>
          this.farTerrainFaceLook(block, side, stage),
        waterColor: this.options.farTerrainWaterColor,
        skyTopColor: this.options.farTerrainSkyTopColor,
        skySideColor: this.options.farTerrainSkySideColor,
        skyCanopy: this.options.farTerrainSkyCanopy,
        shareLayers: this.options.farTerrainShareLayers,
        skyClasses: this.options.farTerrainSkyClasses,
        detailVoxels: this.options.farTerrainDetailVoxels,
        strata: this.options.farTerrainStrata,
        floatingOnly: this.options.farTerrainFloatingOnly,
        edgeBand: this.options.farTerrainEdgeBand,
        seamBand: this.options.farTerrainSeamBand,
      },
    );
    this.add(this.farTerrain);
    // The far layer never casts: in a depth pass nothing discards it under
    // the loaded chunks, so its coarse columns would shade the real ground
    // in blocky patches.
    this.csmRenderer?.addNeverCaster(this.farTerrain);

    this.physics = new PhysicsEngine(
      this.collisionBoxesForSweep,
      (vx: number, vy: number, vz: number) => {
        const chunk = this.getChunkByPosition(vx, vy, vz);
        if (!chunk) return false;

        if (chunk.getVoxelWaterlogged(vx, vy, vz)) return true;

        const id = chunk.getVoxel(vx, vy, vz);
        const block = this.getBlockByIdSafe(id);

        return block?.isFluid ?? false;
      },
      (vx: number, vy: number, vz: number) => {
        const chunk = this.getChunkByPosition(vx, vy, vz);
        if (!chunk) return [];

        const id = chunk.getVoxel(vx, vy, vz);
        const block = this.getBlockByIdSafe(id);
        if (!block) return [];

        const { aabbs, isClimbable } = block;

        if (!isClimbable) return [];

        const rotation = this.voxelRotationOf(block, chunk, vx, vy, vz);
        return aabbs.map((aabb) =>
          rotation.rotateAABB(aabb).translate([vx, vy, vz]),
        );
      },
      (vx: number, vy: number, vz: number) => {
        const chunk = this.getChunkByPosition(vx, vy, vz);
        return chunk?.getVoxelStage(vx, vy, vz) ?? 0;
      },
      (vx: number, vy: number, vz: number) => {
        const chunk = this.getChunkByPosition(vx, vy, vz);
        if (!chunk) return 0;
        const id = chunk.getVoxel(vx, vy, vz);
        const block = this.getBlockByIdSafe(id);
        return block?.fluidFlowForce ?? 0;
      },
      this.options,
      this.getBarrierTopAt,
    );
  }

  private setupUniforms() {
    const { minLightLevel } = this.options;

    this.chunkRenderer.uniforms.minLightLevel.value = minLightLevel;
  }

  setShowGreedyDebug(show: boolean) {
    this.chunkRenderer.uniforms.showGreedyDebug.value = show ? 1.0 : 0.0;
  }

  /**
   * Apply updates from `updates[from]` on, in order, until `limit` of them
   * are applied or the slice's time is spent. Returns the position it
   * stopped at: everything before it is applied and analysed for light.
   */
  private processLightUpdates = (
    updates: PendingBlockUpdate[],
    from = 0,
    limit = Infinity,
  ): number => {
    const startTime = performance.now();

    const { maxHeight } = this.options;
    // The writes stop early enough to leave the light analysis of what was
    // written its share of the slice.
    const writeBudgetMs = this.updateSliceMs() * World.UPDATE_SLICE_WRITE_SHARE;

    const processedUpdates: ProcessedUpdate[] = [];
    let evicted: UpdateProtocol[] | undefined;
    // How far into `updates` the slice got. Counted by position, since an
    // update outside the world's height is passed over without being
    // processed.
    let consumed = from;
    const end = Math.min(updates.length, from + limit);

    this.sliceTrackedSections = this.sliceTrackedSectionsScratch;
    this.sliceTrackedSections.length = 0;

    try {
      for (; consumed < end; consumed++) {
        // Budget check before a write, never before the first: a slice always
        // makes progress, and the tail is returned to the caller to continue
        // next frame. Running out of budget is the design, not an anomaly, so
        // it is not logged. The clock is read every few writes: a write costs
        // about what reading it does.
        if (
          consumed > from &&
          ((consumed - from) & 7) === 0 &&
          performance.now() - startTime > writeBudgetMs
        ) {
          break;
        }

        const {
          source,
          isOwnEdit,
          update: {
            type,
            vx,
            vy,
            vz,
            rotation,
            yRotation,
            stateBits,
            stage,
            isWaterlogged,
            waterlogLevel,
          },
        } = updates[consumed];

        if (vy < 0 || vy >= maxHeight) continue;

        // One read of the voxel's word answers everything about what it held;
        // one write below puts the whole new word in.
        const chunk = this.getChunkByPosition(vx, vy, vz);
        const snapshot = updates[consumed].snapshot;
        if (source === "server" && !chunk?.isReady) {
          // The source left the view between slices. The queued edit no
          // longer has its wire light, so keep all reachable neighbours.
          (evicted ??= []).push({ vx, vy, vz, light: 0xfff });
          continue;
        }
        // A replacement already includes the older server write. Local
        // predictions have no snapshot and still drain and emit as usual.
        if (snapshot && chunk?.voxelSnapshotId !== snapshot) {
          continue;
        }
        const oldRaw = chunk ? chunk.getRawValue(vx, vy, vz) : 0;
        const currentId = BlockUtils.extractID(oldRaw);
        const currentBlock = this.getBlockById(currentId);
        const newBlock = this.getBlockById(type);
        const currentRotation = rotationInWord(currentBlock, oldRaw);
        const currentStage = BlockUtils.extractStage(oldRaw);
        const newRotation =
          rotation || yRotation
            ? BlockRotation.encode(rotation, yRotation)
            : UNTURNED;

        const packed = BlockUtils.insertAll(
          newBlock.id,
          newBlock.rotatable || newBlock.yRotatable ? newRotation : undefined,
          stage,
          isWaterlogged,
          waterlogLevel,
        );
        const newValue = newBlock.rotationBitsAreState
          ? withStateBits(packed, stateBits ?? 0)
          : packed;
        if (source === "server" && oldRaw === newValue) continue;
        if (chunk && oldRaw !== newValue) {
          this.recordVoxelHistory(vx, vy, vz, oldRaw);
          this.triggerBlockUpdateListeners(
            vx,
            vy,
            vz,
            oldRaw,
            newValue,
            source,
            chunk,
          );
        }

        // The word the voxel holds afterwards: the id as it was sent, then
        // every other field, each written whether or not it is zero, so a
        // field going back to zero (a stage returning to 0, a rotation back
        // to 0) lands like any other change.
        let word = BlockUtils.insertID(0, type);
        word = BlockUtils.insertStage(word, stage);
        word = BlockUtils.insertWaterlogged(word, isWaterlogged ?? false);
        word = BlockUtils.insertWaterlogLevel(word, waterlogLevel ?? 0);
        if (newBlock.rotationBitsAreState) {
          word = withStateBits(word, stateBits ?? 0);
        } else if (newBlock.rotatable || newBlock.yRotatable) {
          word = BlockUtils.insertRotation(word, newRotation);
        }
        word >>>= 0;
        const writtenRotation = chunk
          ? rotationInWord(newBlock, word)
          : UNTURNED;

        if (chunk && word !== oldRaw) {
          this.isActiveBlockUpdateOwnEdit = isOwnEdit === true;
          try {
            chunk.setRawValue(vx, vy, vz, word);
            // The meshes hear of the change by the whole word: comparing
            // one field at a time read a field going back to zero as
            // unchanged, and nothing remeshed.
            this.trackChunkAt(vx, vy, vz);
          } finally {
            this.isActiveBlockUpdateOwnEdit = false;
          }
        }

        processedUpdates.push({
          voxel: [vx, vy, vz],
          oldId: currentId,
          newId: type,
          oldBlock: currentBlock,
          newBlock: newBlock,
          oldRotation: currentRotation,
          newRotation: writtenRotation,
          oldStage: currentStage,
          stage: stage,
        });
      }
    } finally {
      // Outside a slice every mark goes through.
      this.sliceTrackedSections = null;
    }
    if (evicted)
      queueLightSpillRefresh(
        evicted,
        this,
        this.chunkRefreshQueue,
        this.refreshingSnapshots,
      );
    // A changed block placed by an edit is relit with its chunk's when a
    // neighbour arrives (`relightDisplayBlocks`).
    const displayIds = this.displayBlocks?.ids;
    if (displayIds) {
      for (const { voxel, newId } of processedUpdates) {
        if (displayIds[newId & 0xffff] === 0) continue;
        const name = ChunkUtils.getChunkName(
          ChunkUtils.mapVoxelToChunk(voxel, this.options.chunkSize),
        );
        this.displayVoxelsByChunk.get(name)?.push(voxel);
      }
    }
    const lightOps = analyzeLightOperations(
      this,
      processedUpdates,
      this.activeLightBatch?.jobs,
    );
    this.blockUpdatesApplied += processedUpdates.length;
    this.lightSeedsAnalyzed += countLightSeeds(lightOps);

    if (this.options.useLightWorkers && lightOps.hasOperations) {
      this.accumulatedLightOps = accumulateLightSeeds(
        this.accumulatedLightOps,
        lightOps,
      );
    } else if (lightOps.hasOperations) {
      this.executeLightOperationsSyncAll(lightOps);
    }

    return consumed;
  };

  /** The share of a drain slice its voxel writes may take; the light
   * analysis of what they wrote takes the rest. */
  private static readonly UPDATE_SLICE_WRITE_SHARE = 0.7;
  /** The share of a frame a drain slice still gets when the frame has no
   * room left for it. */
  private static readonly UPDATE_SLICE_LEAST_SHARE = 0.1;
  private readonly sliceTrackedSectionsScratch: number[] = [];

  /**
   * What one slice of the voxel update drain may spend, in ms.
   *
   * At most `maxLightsUpdateTime`, and no more than still fits in the frame
   * being drawn (`frameRoomMs`): the slice runs after the host's own frame
   * work, so on a frame that began late or ran long it shrinks and the
   * display's refresh is held while a backlog (a crater opening, a flood)
   * drains over more frames. A fixed slice on top of every frame is what
   * turned a mass edit into a run of missed refreshes.
   *
   * With no room at all a slice still gets a tenth of the pace frames are
   * coming at, so the backlog always moves: little on a page that holds its
   * refresh, the whole old allowance on one too slow to hold it anyway.
   */
  private updateSliceMs(): number {
    const most = this.options.maxLightsUpdateTime;
    const room = frameRoomMs();
    if (room === null) return most;
    const least = Math.min(
      most,
      framePaceMs() * World.UPDATE_SLICE_LEAST_SHARE,
    );
    return Math.min(most, Math.max(least, room));
  }

  /**
   * Drain `blockUpdatesQueue` one budgeted slice per frame. The first slice
   * runs synchronously so an optimistic local edit shows up on the frame it
   * was made; pass `deferFirstSlice` when the current frame has already
   * spent its update budget.
   */
  private processClientUpdates = (deferFirstSlice = false) => {
    if (this.queuedBlockUpdates === 0 || this.isTrackingChunks) {
      return;
    }

    this.isTrackingChunks = true;

    const processUpdatesInIdleTime = () => {
      if (this.queuedBlockUpdates > 0) {
        // One slice per frame: at most `maxUpdatesPerUpdate` writes, and
        // `processLightUpdates` stops early once the slice's time
        // (`updateSliceMs`) is spent, so a deep backlog costs a bounded
        // piece of every frame rather than one long frame. What it did not
        // reach stays where it is, ahead of everything queued since: order
        // is the contract.
        const queue = this.blockUpdatesQueue;
        const from = this.blockUpdatesQueueHead;
        const reached = this.processLightUpdates(
          queue,
          from,
          this.options.maxUpdatesPerUpdate,
        );

        for (let i = from; i < reached; i++) {
          if (queue[i].source === "client") {
            this.blockUpdatesToEmit.push(queue[i].update);
          }
        }

        if (reached >= queue.length) {
          queue.length = 0;
          this.blockUpdatesQueueHead = 0;
        } else if (reached >= 4096 && reached * 2 >= queue.length) {
          queue.splice(0, reached);
          this.blockUpdatesQueueHead = 0;
        } else {
          this.blockUpdatesQueueHead = reached;
        }

        if (this.queuedBlockUpdates > 0) {
          requestAnimationFrame(processUpdatesInIdleTime);
          return;
        }
      }

      this.flushAccumulatedLightOps();
      this.isTrackingChunks = false;
      // Same as applyServerUpdatesImmediately: voxel apply must remesh even
      // while light workers are still running, otherwise optimistic breaks
      // (and any light-worker stall) leave a solid ghost mesh over air.
      this.processDirtyChunks();
    };

    if (deferFirstSlice) {
      requestAnimationFrame(processUpdatesInIdleTime);
    } else {
      processUpdatesInIdleTime();
    }
  };

  private lastStuckMeshSweepMs = 0;
  private nextNeighbourRetryMs = Infinity;

  private budgetBorderUploads(): boolean {
    const cap = this.options.meshApplyBudgetBytes ?? 0;
    return (
      this.isTicking &&
      this.options.preflightMeshUploads === true &&
      cap > 0 &&
      Number.isFinite(cap)
    );
  }

  /**
   * The mesh pipeline's leak watchdog, run from the per-frame update on a
   * coarse cadence. Single-flight dispatch means one unsettled job silently
   * blocks its chunk level from ever re-meshing again; every past instance
   * (shed worker queues, dispatch paths missing their release) presented as
   * walkable-but-invisible chunks hours into a long session, invisible in
   * any fresh-client repro. Expiry turns whichever leak path still exists
   * into a logged self-heal instead of a permanent hole.
   */
  private sweepStuckMeshJobs() {
    const nowMs = performance.now();
    // A pending neighbour can go silent. Wake the queue at the first
    // deadline without walking deferred sections on every idle frame.
    if (nowMs >= this.nextNeighbourRetryMs) {
      this.nextNeighbourRetryMs = Infinity;
      this.edgeWaiting = false;
      if (this.meshPipeline.dirtyCount) this.scheduleDirtyChunkProcessing();
    }
    if (nowMs - this.lastStuckMeshSweepMs < 5_000) return;
    this.lastStuckMeshSweepMs = nowMs;

    // A held border swap outliving its bound means a neighbour never drew:
    // swap it in anyway (a brief gap beats a stale border) and say so.
    const overdue = this.borderSwapHold.takeOlderThan(
      nowMs,
      this.options.borderSwapHoldMs,
    );
    if (overdue.length > 0) {
      console.warn(
        `[world] ${overdue.length} re-mesh(es) waited over ` +
          `${this.options.borderSwapHoldMs}ms for a neighbour to draw and were ` +
          `released without it: ${overdue
            .map((held) => `${held.cx},${held.cz}:${held.level}`)
            .join(", ")}`,
      );
      // Losing a neighbour can expire an entire column together. Respect
      // the frame allowance without restarting the wait at the next drain.
      if (this.budgetBorderUploads()) {
        for (const held of overdue) {
          this.meshPipeline.resumeBorderUpload(
            MeshPipeline.makeKey(held.cx, held.cz, held.level),
            held.generation,
            nowMs,
          );
          this.pendingMeshResults.push({ ...held, borderExpired: true });
        }
        this.scheduleMeshResultDrain();
      } else {
        for (const held of overdue) {
          this.applyMeshResult(
            held.cx,
            held.cz,
            held.level,
            held.geometries,
            held.connectivity,
            held.generation,
            held,
            false,
          );
        }
      }
    }

    const expired = this.meshPipeline.expireStuckJobs(nowMs, 30_000);
    if (expired.length === 0) return;

    console.warn(
      `[world] mesh watchdog expired ${expired.length} stuck mesh job(s) ` +
        `(in flight >30s) and re-queued them: ${expired.join(", ")}. ` +
        `A job leaking like this used to leave its chunk invisible for the ` +
        `rest of the session.`,
    );
    this.scheduleDirtyChunkProcessing();
  }

  /**
   * Start every dirty section the mesh workers can take now, nearest the
   * camera first; each job settles on its own (`settleMeshJob`) and frees its
   * worker for the next section at once. It used to start a batch, wait for
   * the slowest job in it and then two frames: a flight dirtied sections
   * faster than that, and they waited seconds to be dispatched while the
   * workers sat idle. Air sections finish here without a worker, so a
   * window of about a frame starts at most `maxMeshesPerUpdate`; the rest
   * goes to the next frame.
   */
  private processDirtyChunks = () => {
    // A saturated pool can leave a retry scheduled past disposal. Its
    // terminated workers could never take the job or wake the next pass.
    if (this.isDisposed) return;
    const urgentKeys = this.meshPipeline.urgentDirtyKeys();
    if (
      urgentKeys.length === 0 &&
      (this.urgentMeshWorkerPool.workingCount > 0 ||
        this.urgentMeshWorkerPool.queue.length > 0)
    ) {
      // Regular meshing waits out the player's own edits; their jobs
      // settling start it again. A voxel box meshed on the urgent workers
      // (`meshVoxelBox` with `isUrgent`) settles without a pass of its own,
      // so with sections waiting this pass is asked for again next frame:
      // without it a section dirtied while a box was meshing kept its old
      // mesh until some later edit happened to start a pass.
      if (this.meshPipeline.dirtyCount > 0) {
        this.scheduleDirtyChunkProcessing();
      }
      return;
    }

    const now = performance.now();
    // An edit changes voxels and light. Its remesh used to start on the
    // voxels alone, a few milliseconds before the light worker answered, and
    // the answer then dirtied the same section again: every break and place
    // meshed, uploaded and drew its section twice, the first time with the
    // old light. The light batch's completion comes back through here, so
    // the urgent lane holds for it and one remesh carries both. Bounded: a
    // flood that takes longer than the wait is meshed without, as before.
    if (
      urgentKeys.length > 0 &&
      this.isLightWorkPending() &&
      this.meshPipeline.urgentWaitMs(now) < URGENT_MESH_LIGHT_WAIT_MS
    ) {
      this.scheduleDirtyChunkProcessing();
      return;
    }
    if (now - this.meshDispatchWindowAt > MESH_DISPATCH_WINDOW_MS) {
      this.meshDispatchWindowAt = now;
      this.meshDispatchesInWindow = 0;
    }

    const isUrgent = urgentKeys.length > 0;
    const pool = isUrgent ? this.urgentMeshWorkerPool : this.meshWorkerPool;
    // Player edits take every urgent worker; streaming keeps to
    // `meshJobsInFlight`, since more busy workers made the frames uneven.
    const jobLimit = isUrgent
      ? pool.options.maxWorker
      : Math.max(
          1,
          Math.min(pool.options.maxWorker, this.options.meshJobsInFlight),
        );
    // The nearest regular keys are picked once a window and taken from as
    // workers free up; a key started or cleaned since is skipped below.
    let candidates = isUrgent ? urgentKeys : this.meshCandidates;
    if (!isUrgent && now - this.meshCandidatesAt > MESH_DISPATCH_WINDOW_MS) {
      candidates.length = 0;
    }
    // One initial pick if the cache is empty, then one refill after
    // consuming a batch. An empty pick ends the pass immediately: another
    // scan would probe the same pending neighbours again.
    let picksLeft = candidates.length === 0 ? 2 : 1;

    for (;;) {
      if (candidates.length === 0) {
        if (isUrgent || picksLeft === 0) break;
        // A turn invalidates the ranked keys. Don't scan the whole
        // backlog for a slot we cannot take. Long frames still need
        // the fresh count to decide whether to arm the refill timer.
        if (
          this.options.streamCorridor?.betweenFrames &&
          !this.streamPacer.isLongFrame &&
          (this.meshDispatchesInWindow >= this.options.maxMeshesPerUpdate ||
            pool.workingCount + pool.queue.length >= jobLimit)
        ) {
          // A box job may hold the last slot without a terrain callback.
          if (this.meshPipeline.dirtyCount > 0)
            this.scheduleDirtyChunkProcessing();
          return;
        }
        picksLeft -= 1;
        this.meshCandidates = this.meshPipeline.nearestDirtyKeys(
          this.streamDestination ?? this.centerChunk,
          MESH_CANDIDATES,
          this.isSectionMeshable,
          now,
          this.meshView,
        );
        this.meshCandidatesAt = now;
        candidates = this.meshCandidates;
        if (candidates.length === 0) {
          // Rebuilds waiting out their cooldown: nothing announces its
          // end, so the next frame's pass looks again.
          if (this.meshPipeline.hasCoolingRebuilds) {
            this.scheduleDirtyChunkProcessing();
          }
          return;
        }
      }
      if (this.meshDispatchesInWindow >= this.options.maxMeshesPerUpdate) {
        this.scheduleNextDispatchWindow();
        return;
      }
      // Dispatch reserves a worker synchronously only when it needs one;
      // an air section completes locally without taking a slot.
      if (pool.workingCount + pool.queue.length >= jobLimit) {
        // Cached, long-frame and urgent picks can all reach this test.
        // Voxel boxes use either pool without a terrain refill callback.
        if (
          this.options.streamCorridor?.betweenFrames &&
          this.meshPipeline.dirtyCount > 0
        )
          this.scheduleDirtyChunkProcessing();
        return;
      }
      const key = candidates.shift() as string;
      if (!this.meshPipeline.shouldStartJob(key)) continue;
      const { cx, cz, level } = MeshPipeline.parseKey(key);
      const isPriority = this.meshPipeline.isUrgent(key);
      const generation = this.meshPipeline.startJob(key);
      this.meshDispatchesInWindow += 1;
      this.dispatchMeshWorker(cx, cz, level, isPriority).then(
        (result) =>
          this.settleMeshJob(
            key,
            cx,
            cz,
            level,
            generation,
            isPriority,
            result,
          ),
        (error) => {
          // A dispatch that throws (e.g. payload serialization failing an
          // array-buffer allocation under memory pressure) must still
          // settle, or its generation stays in flight forever and wedges
          // the section on a chunk that is never retried.
          console.error(`[world] mesh dispatch failed for ${key}`, error);
          this.settleMeshJob(key, cx, cz, level, generation, isPriority, null);
        },
      );
    }

    // Every startable key was started; any left over show up next frame.
    if (this.meshPipeline.hasDirtyChunks()) {
      this.scheduleDirtyChunkProcessing();
    }
  };

  /** Whether light the mesher has not seen yet is queued or being computed. */
  private isLightWorkPending(): boolean {
    return (
      this.activeLightBatch !== null ||
      this.lightJobQueue.length > 0 ||
      this.accumulatedLightOps?.hasOperations === true
    );
  }

  /**
   * Whether a dirty column's sections should be meshed now: not while a
   * neighbouring chunk is on its way (asked for, arriving, or loaded and
   * still lighting) and has been for under `MESH_NEIGHBOUR_WAIT_MS`. A section meshed
   * without a neighbour is meshed again when it lands; during a flight that
   * was two dispatches in five, and the second one was the one that showed.
   * A neighbour nobody asked for (past the load radius) or one that is late
   * holds nothing back.
   */
  private isSectionMeshable = (cx: number, cz: number) => {
    const now = performance.now();
    let open = false;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        if (dx === 0 && dz === 0) continue;
        const name = ChunkUtils.getChunkName([cx + dx, cz + dz]);
        const stage = this.chunkPipeline.getStage(name);
        if (stage === null) {
          open = true;
          continue;
        }
        if (
          stage === "loaded" &&
          this.chunkPipeline.getLoadedChunk(name)?.isReady !== false
        ) {
          continue;
        }
        const timing = this.chunkPipeline.getTiming(name);
        // Server-pushed payloads have a receipt time but no request time.
        const since =
          stage === "loaded"
            ? timing?.loadedAt
            : timing?.requestedAt ?? timing?.receivedAt;
        if (since != null && now - since < MESH_NEIGHBOUR_WAIT_MS) {
          this.nextNeighbourRetryMs = Math.min(
            this.nextNeighbourRetryMs,
            since + MESH_NEIGHBOUR_WAIT_MS,
          );
          return false;
        }
      }
    }
    // A newly loaded column here would mesh against air and re-mesh
    // against the next row of data a moment later. Defer only the first
    // dispatch, never a reload, an edit or a section inside the lead.
    const wait = this.options.streamCorridor?.edgeWaitMs;
    if (
      open &&
      wait &&
      this.streamCorridor?.onLeadingEdge(
        cx - this.centerChunk[0],
        cz - this.centerChunk[1],
        this.renderRadius,
      )
    ) {
      const chunk = this.getChunkByCoords(cx, cz);
      const loaded =
        chunk && this.chunkPipeline.getTiming(chunk.name)?.loadedAt;
      if (
        chunk &&
        loaded != null &&
        now - loaded < Math.min(wait, MESH_NEIGHBOUR_WAIT_MS) &&
        !this.sectionKeysOf(chunk).some((key) =>
          this.meshPipeline.hasDisplayed(key),
        ) &&
        this.farTerrain.drawsColumn(cx, cz, this.centerChunk)
      ) {
        this.edgeWaiting = true;
        this.nextNeighbourRetryMs = Math.min(
          this.nextNeighbourRetryMs,
          loaded + Math.min(wait, MESH_NEIGHBOUR_WAIT_MS),
        );
        return false;
      }
    }
    return true;
  };

  /**
   * One mesh job's end: urgent results (player edits) and the join flow's
   * apply at once, steady-state results queue for the budgeted drain. A job
   * that produced nothing (its chunk mid-load or gone) releases its
   * generation and retries on the next frame's pass; one that did frees its
   * worker for the next nearest section now.
   */
  private settleMeshJob(
    key: string,
    cx: number,
    cz: number,
    level: number,
    generation: number,
    isPriority: boolean,
    result: {
      geometries: GeometryProtocol[];
      connectivity: number;
      outputBytes?: number;
      sight?: SectionSight;
    } | null,
  ) {
    if (this.isDisposed) return;
    if (!result) {
      // dispatchMeshWorker answers null when the chunk is mid-load/update or
      // gone. startJob reserved this generation; without releasing it,
      // shouldStartJob stays false forever and the client keeps the
      // pre-break ghost mesh even though getVoxelAt is already air.
      this.meshPipeline.failJob(key, generation);
      this.scheduleDirtyChunkProcessing();
      return;
    }
    const center = this.streamDestination ?? this.centerChunk;
    const ahead =
      !isPriority &&
      this.isTicking &&
      this.canAdvanceStream() &&
      !this.meshPipeline.hasDisplayed(key) &&
      this.needsFirstUpload(level, cx - center[0], cz - center[1]);
    if (isPriority || !this.isTicking || ahead) {
      const start = ahead ? performance.now() : 0;
      this.applyMeshResult(
        cx,
        cz,
        level,
        result.geometries,
        result.connectivity,
        generation,
        result,
      );
      if (ahead) this.streamPacer.spendPastCap(performance.now() - start);
    } else if (this.obsoleteStreamMesh(key, generation)) {
      // The result cannot reach the screen. Give other work the freed
      // worker before releasing this key so a stream of neighbour arrivals
      // cannot immediately redispatch the same first mesh on every reply.
      // A waiting edit gets the worker first, through the usual urgent lane.
      const edited = this.meshPipeline.isUrgent(key);
      try {
        if (!edited) this.refillMeshWorkers();
      } finally {
        this.meshPipeline.onJobComplete(key, generation);
        if (this.meshPipeline.shouldStartJob(key)) {
          this.scheduleDirtyChunkProcessing();
        }
      }
      if (edited) this.refillMeshWorkers();
      return;
    } else {
      const queue = this.meshPipeline.hasDisplayed(key)
        ? this.pendingMeshResults
        : this.pendingFreshMeshResults;
      queue.push({
        cx,
        cz,
        level,
        geometries: result.geometries,
        connectivity: result.connectivity,
        outputBytes: result.outputBytes,
        generation,
        sight: result.sight,
      });
      this.scheduleMeshResultDrain();
    }
    // The section changed again while this job ran: its result re-dirties
    // it once applied, which the drain may do a frame from now.
    if (this.meshPipeline.needsRemesh(key)) {
      this.scheduleDirtyChunkProcessing();
    }
    this.refillMeshWorkers();
  }

  /**
   * Fills the free mesh workers now, between frames. A long last frame may
   * have no room to spare on the main thread: the next frame's pass fills
   * them instead, unless sections with nothing on screen are waiting and a
   * refill still fits in the frame's share (`stream-pacing.ts`).
   */
  private refillMeshWorkers = () => {
    if (this.isDisposed) return;
    if (!this.streamPacer.canRefill(this.meshPipeline.hasFreshCandidates)) {
      this.scheduleDirtyChunkProcessing();
      return;
    }
    const refillStart = performance.now();
    this.processDirtyChunks();
    this.streamPacer.spendRefill(performance.now() - refillStart);
  };

  /** The timer that starts the next dispatch window between long frames. */
  private dispatchWindowTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * A dispatch window started its `maxMeshesPerUpdate` sections: the next
   * window opens with the next frame's pass, which at 60 fps is about a
   * window away. After a long frame that was seconds, and a burst of air
   * sections (done in a moment, no worker) used up the window and left the
   * workers idle for the rest of the frame: while sections with nothing on
   * screen wait, the next window opens when this one ends instead.
   */
  private scheduleNextDispatchWindow() {
    if (
      !this.streamPacer.isLongFrame ||
      !this.meshPipeline.hasFreshCandidates
    ) {
      this.scheduleDirtyChunkProcessing();
      return;
    }
    if (this.dispatchWindowTimer !== null) return;
    const waitMs = Math.max(
      0,
      MESH_DISPATCH_WINDOW_MS - (performance.now() - this.meshDispatchWindowAt),
    );
    this.dispatchWindowTimer = setTimeout(() => {
      this.dispatchWindowTimer = null;
      this.refillMeshWorkers();
    }, waitMs);
  }

  /** The next frame's dispatch pass, once however often it is asked for. */
  private scheduleDirtyChunkProcessing = (() => {
    let scheduled = false;
    return () => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        this.processDirtyChunks();
      });
    };
  })();

  private scheduleMeshResultDrain = (() => {
    let scheduled = false;
    return () => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        this.drainPendingMeshResults();
      });
    };
  })();

  // Peek before spending a turn in either queue. A newly arrived lead can
  // pass a waiting result when we re-rank, so only hold each result once.
  private deferMeshUpload(
    next: PendingMeshResult,
    fresh: boolean,
    remaining: number,
  ) {
    // The dispatch already measured these buffers. A stale result needs to
    // release its reservation and never uses any of the byte allowance.
    if (next.waitedForBytes || (next.outputBytes ?? 0) <= remaining)
      return false;
    const { cx, cz, level, generation } = next;
    const key = MeshPipeline.makeKey(cx, cz, level);
    if (!this.meshPipeline.isCurrentGeneration(key, generation)) return false;
    if (fresh && this.options.streamCorridor?.prioritizeUploads) {
      const [x, z] = this.streamDestination ?? this.centerChunk;
      if (firstMeshLeadRank(level, cx - x, cz - z, this.meshView) < 0)
        return false;
    }
    next.waitedForBytes = true;
    return true;
  }

  /**
   * Apply queued mesh results under the per-frame time budget. At least one
   * result lands per frame — an oversized single apply cannot be refused —
   * and the budget is checked after each unit, mirroring the budgeted-drain
   * contract. Leftovers reschedule for the next frame.
   */
  private drainPendingMeshResults() {
    if (this.isDisposed) return;
    const fresh = this.pendingFreshMeshResults;
    const rebuilt = this.pendingMeshResults;
    if (fresh.length === 0 && rebuilt.length === 0) return;

    const configuredMs = this.options.meshApplyBudgetMs;
    const budgetMs = this.streamPacer.applyBudgetMs(
      configuredMs,
      fresh.length > 0,
      this.options.meshApplyCatchUpMs,
    );
    // The clock measures attachment, while the corresponding GPU writes
    // happen later. Count only accepted geometry, reusing the existing tally.
    const bytes = this.options.meshApplyBudgetBytes;
    const initialBytes = this.meshApplyStats.bytes;
    let stopAtBytes = Infinity;
    if (bytes && bytes > 0) {
      // Slow arrivals can spend the bytes of the missed frames, like
      // requests. Unlimited catch-up can swamp the draw after a pause.
      const allowance =
        budgetMs > configuredMs ? this.streamPacer.requestLimit(bytes) : bytes;
      stopAtBytes = initialBytes + allowance;
    }
    const preflight =
      this.options.preflightMeshUploads && Number.isFinite(stopAtBytes);
    const start = performance.now();

    if (fresh.length > 1) {
      this.prioritizeFirstUploads(this.streamDestination ?? this.centerChunk);
    }
    while (fresh.length > 0 || rebuilt.length > 0) {
      // New ground first; a rebuild still lands after every few of them, so
      // a long flight does not hold a changed section back for its length.
      const isTakingFresh =
        fresh.length > 0 &&
        (rebuilt.length === 0 ||
          this.freshAppliesInARow < FRESH_APPLIES_PER_REBUILD);
      const queue = isTakingFresh ? fresh : rebuilt;
      if (
        preflight &&
        this.meshApplyStats.bytes > initialBytes &&
        this.deferMeshUpload(
          queue[0],
          isTakingFresh,
          stopAtBytes - this.meshApplyStats.bytes,
        )
      )
        break;
      this.freshAppliesInARow = isTakingFresh ? this.freshAppliesInARow + 1 : 0;
      const result = queue.shift();
      if (!result) break;
      this.applyMeshResult(
        result.cx,
        result.cz,
        result.level,
        result.geometries,
        result.connectivity,
        result.generation,
        result,
        !result.borderExpired,
      );
      if (
        performance.now() - start >= budgetMs ||
        this.meshApplyStats.bytes >= stopAtBytes
      ) {
        break;
      }
    }
    // Uploads past the configured budget come out of the frame's share.
    this.streamPacer.spendPastCap(performance.now() - start - configuredMs);

    if (fresh.length > 0 || rebuilt.length > 0) {
      this.scheduleMeshResultDrain();
    }
  }

  private flushAccumulatedLightOps() {
    if (!this.accumulatedLightOps || !this.accumulatedLightOps.hasOperations) {
      return;
    }

    // At most one light batch is ever scheduled; while it runs, further ops
    // keep accumulating (they merge into fewer, better-clustered jobs).
    // Scheduling a batch per server packet used to pile up batches faster
    // than workers drained them during sustained update floods.
    if (this.activeLightBatch !== null || this.lightJobQueue.length > 0) {
      return;
    }

    // Taken before they are scheduled: if scheduling throws, the ops that
    // made it throw must not be waiting here to throw again on every later
    // edit.
    const lightOps = this.accumulatedLightOps;
    this.accumulatedLightOps = null;
    this.scheduleLightJobs(lightOps);
  }

  private scheduleLightJobs(lightOps: LightOperations) {
    const batchId = this.lightBatchIdCounter++;

    const jobsForBatch = buildLightJobs(
      lightOps,
      batchId,
      this.options,
      (color) => `light-${color}-${this.lightJobIdCounter++}`,
    );

    if (jobsForBatch.length === 0) return;

    this.lightJobQueue.push(...jobsForBatch);
    this.processNextLightBatch();
  }

  private processNextLightBatch() {
    if (this.lightJobQueue.length === 0) return;
    if (this.activeLightBatch !== null) return;

    const firstJob = this.lightJobQueue[0];
    const batchId = firstJob.batchId;

    const batchJobs: LightJob[] = [];
    while (
      this.lightJobQueue.length > 0 &&
      this.lightJobQueue[0].batchId === batchId
    ) {
      const job = this.lightJobQueue.shift();
      if (job) batchJobs.push(job);
    }

    this.activeLightBatch = {
      batchId,
      totalJobs: batchJobs.length,
      completedJobs: 0,
      results: [],
      jobs: batchJobs,
      pendingDispatch: groupLightJobs(batchJobs, this.options),
    };

    this.dispatchPendingLightJobs();
  }

  /**
   * Hand pending light jobs to workers, but only as many as can start right
   * now and fit the snapshot budget. Dispatch copies every chunk a group's
   * light can reach, so dispatching a whole batch at once used to park the
   * batch's worth of multi-megabyte copies in the pool queue — the same
   * unbounded allocation that mesh dispatch already guards against.
   */
  private dispatchPendingLightJobs() {
    const batch = this.activeLightBatch;
    if (!batch) return;

    while (
      batch.pendingDispatch.length > 0 &&
      this.lightWorkerPool.availableCount > 0
    ) {
      const group = batch.pendingDispatch[0];
      const snapshotBytes = this.lightSnapshotBytes(group);
      if (
        this.lightSnapshotBytesInFlight > 0 &&
        this.lightSnapshotBytesInFlight + snapshotBytes >
          this.options.lightSnapshotBudgetBytes
      ) {
        // A copy coming back calls this again.
        break;
      }
      batch.pendingDispatch.shift();
      this.executeLightJobGroup(group, snapshotBytes);
    }
  }

  /** Each chunk of a group's snapshot that is loaded and within light reach. */
  private forEachLightSnapshotChunk(
    group: LightJobGroup,
    visit: (chunk: Chunk | null) => void,
  ) {
    const [minChunkX, minChunkZ] = group.minChunk;
    const [maxChunkX, maxChunkZ] = group.maxChunk;
    let index = 0;
    for (let cx = minChunkX; cx <= maxChunkX; cx++) {
      for (let cz = minChunkZ; cz <= maxChunkZ; cz++) {
        const chunk = group.reachable[index++]
          ? this.getChunkByCoords(cx, cz)
          : undefined;
        visit(chunk && chunk.isReady ? chunk : null);
      }
    }
  }

  /** What copying a group's snapshot costs, whichever side makes the copy. */
  private lightSnapshotBytes(group: LightJobGroup) {
    let bytes = 0;
    this.forEachLightSnapshotChunk(group, (chunk) => {
      if (!chunk) return;
      bytes += chunk.voxels.data.byteLength + chunk.lights.data.byteLength;
    });
    return bytes;
  }

  private executeLightJobGroup(group: LightJobGroup, snapshotBytes: number) {
    const { jobs } = group;
    const [minChunkX, minChunkZ] = group.minChunk;
    const [maxChunkX, maxChunkZ] = group.maxChunk;

    const chunksData: (object | null)[] = [];
    const arrayBuffers: ArrayBuffer[] = [];
    // A LOAD can replace a column while a worker is lighting it. Keep only
    // the identities of the copied payloads, without pinning unloaded chunks.
    const snapshots = new Map<string, object>();

    this.forEachLightSnapshotChunk(group, (chunk) => {
      if (!chunk) {
        chunksData.push(null);
        return;
      }
      const [data, buffers] = chunk.serialize();
      chunksData.push(data);
      arrayBuffers.push(...buffers);
      snapshots.set(chunk.name, chunk.voxelSnapshotId);
    });

    if (snapshots.size > this.lightJobHighWaterChunks) {
      this.lightJobHighWaterChunks = snapshots.size;
    }
    // The copies are the job's memory footprint, and this one cannot be
    // made to wait: it is larger than the budget on its own. A batch merged
    // from updates dense across the whole render distance can balloon into
    // a renderer-killing burst allocation.
    if (snapshotBytes > this.options.lightSnapshotBudgetBytes) {
      const megabytes = (bytes: number) => Math.round(bytes / 1024 / 1024);
      const seeds = jobs.reduce(
        (count, { lightOps }) =>
          count +
          lightOps.removals.length +
          lightOps.floods.length +
          (lightOps.pendingRemovals?.length ?? 0),
        0,
      );
      console.warn(
        `[world] light jobs ${jobs.map((job) => job.jobId).join(", ")} copy ` +
          `${snapshots.size} chunks (${megabytes(snapshotBytes)}MB of a ` +
          `${megabytes(this.options.lightSnapshotBudgetBytes)}MB budget, grid ` +
          `${maxChunkX - minChunkX + 1}x${maxChunkZ - minChunkZ + 1}, ` +
          `${seeds} seeds); this snapshot is a large burst allocation`,
      );
    }

    this.lightSnapshotBytesInFlight += snapshotBytes;

    const packedJobs = jobs.map(({ jobId, color, boundingBox, lightOps }) => ({
      jobId,
      color,
      boundingBox,
      seeds: packLightSeeds(lightOps),
    }));
    for (const { seeds } of packedJobs) {
      arrayBuffers.push(seeds.buffer as ArrayBuffer);
    }

    this.lightWorkerPool.addJob({
      message: {
        type: "batchOperations",
        jobs: packedJobs,
        chunksData,
        chunkGridDimensions: [
          maxChunkX - minChunkX + 1,
          maxChunkZ - minChunkZ + 1,
        ],
        chunkGridOffset: [minChunkX, minChunkZ],
        options: lightJobOptions(this.options),
      },
      buffers: arrayBuffers,
      // The jobs run one after another in the one worker.
      timeoutMs: this.options.lightJobTimeoutMs * jobs.length,
      resolve: (result: { results?: LightWorkerResult[] } | null) => {
        this.lightSnapshotBytesInFlight = Math.max(
          0,
          this.lightSnapshotBytesInFlight - snapshotBytes,
        );
        jobs.forEach((job, index) => {
          const answer = result?.results?.[index] ?? null;
          if (answer) {
            for (const change of answer.modifiedChunks)
              change.snapshot = snapshots.get(
                ChunkUtils.getChunkName(change.coords),
              );
          }
          this.handleLightJobResult(job, answer);
        });
      },
    });
  }

  private handleLightJobResult(
    job: LightJob,
    result: LightWorkerResult | null,
  ) {
    if (
      !this.activeLightBatch ||
      this.activeLightBatch.batchId !== job.batchId
    ) {
      return;
    }

    const batch = this.activeLightBatch;
    // A null result means the worker failed; still advance the batch so
    // lighting never wedges, and keep remesh free via processDirtyChunks.
    if (result?.modifiedChunks) {
      batch.results.push({
        color: job.color,
        modifiedChunks: result.modifiedChunks,
        borderNeighbors: result.borderNeighbors ?? [],
        boundingBox: job.boundingBox,
      });
    }

    this.scheduleLightJobContinuationIfNeeded(batch, job, result);
    batch.completedJobs++;

    if (batch.completedJobs < batch.totalJobs) {
      // A worker slot just came free; serialize the next job into it.
      this.dispatchPendingLightJobs();
      return;
    }

    this.applyBatchResults(batch);
    this.activeLightBatch = null;
    this.processNextLightBatch();
    // Ops that accumulated while this batch ran get their turn immediately.
    this.flushAccumulatedLightOps();

    if (this.lightJobQueue.length === 0 && this.activeLightBatch === null) {
      this.settleLightJobWaitersIfIdle();
      this.processDirtyChunks();
    }
  }

  /**
   * A light job that hit the worker's node budget (see `light-worker.ts`)
   * reports the unvisited tail of its BFS in `pendingFloods` /
   * `pendingRemovals` instead of dropping it. This resubmits that tail as a
   * follow-up job on the same bounding box, so a pathological region (a
   * long open sunlight shaft under a floating island, say) ends up fully
   * lit over a few jobs instead of shipping with a permanently partial
   * light.
   *
   * The follow-up job's worker will re-serialize this chunk's CURRENT light
   * data from the live world, so this job's own contribution is merged into
   * the live chunks right now — not deferred to `applyBatchResults` at
   * batch end — otherwise the follow-up would start from data that does not
   * yet know about this job's partial progress and could overwrite it.
   */
  private scheduleLightJobContinuationIfNeeded(
    batch: LightBatch,
    job: LightJob,
    result: LightWorkerResult | null,
  ) {
    const pendingFloods = result?.pendingFloods ?? [];
    const pendingRemovals = result?.pendingRemovals ?? [];
    if (pendingFloods.length === 0 && pendingRemovals.length === 0) {
      return;
    }

    if (job.retryCount >= World.LIGHT_JOB_MAX_CONTINUATIONS) {
      console.warn(
        `[world] light job ${job.jobId} still has ${pendingFloods.length} ` +
          `flood and ${pendingRemovals.length} removal node(s) left after ` +
          `${World.LIGHT_JOB_MAX_CONTINUATIONS} follow-up job(s); leaving ` +
          `this region partially lit`,
      );
      return;
    }

    if (result?.modifiedChunks) {
      for (const {
        coords,
        lights,
        minY,
        maxY,
        snapshot,
      } of result.modifiedChunks) {
        const chunk = this.getChunkByCoords(coords[0], coords[1]);
        if (!chunk || chunk.voxelSnapshotId !== snapshot) continue;
        mergeSingleColorResult(
          chunk,
          lights,
          job.color,
          job.boundingBox,
          minY,
          maxY,
        );
      }
    }

    const continuationJob: LightJob = {
      jobId: `${job.jobId}+${job.retryCount + 1}`,
      color: job.color,
      lightOps: {
        removals: [],
        floods: pendingFloods,
        pendingRemovals,
      },
      boundingBox: job.boundingBox,
      retryCount: job.retryCount + 1,
      batchId: job.batchId,
    };

    batch.totalJobs++;
    batch.jobs.push(continuationJob);
    batch.pendingDispatch.push(
      ...groupLightJobs([continuationJob], this.options),
    );
  }

  private applyBatchResults(batch: LightBatch) {
    const { maxHeight, subChunks } = this.options;
    const subChunkHeight = maxHeight / subChunks;

    // A wall can read light across a border while another section of its
    // chunk changes independently. Collect both sets of sections, including
    // faces that sample one row above or below the changed light.
    const remesh = new Map<Chunk, Set<number>>();
    const includeRows = (chunk: Chunk, minY: number, maxY: number) => {
      let levels = remesh.get(chunk);
      if (!levels) {
        levels = new Set();
        remesh.set(chunk, levels);
      }
      const first = Math.max(0, Math.floor((minY - 1) / subChunkHeight));
      const last = Math.min(
        subChunks - 1,
        Math.floor((maxY + 1) / subChunkHeight),
      );
      for (let level = first; level <= last; level++) levels.add(level);
    };

    for (const result of batch.results) {
      for (const {
        coords,
        lights,
        minY,
        maxY,
        snapshot,
      } of result.modifiedChunks) {
        const chunk = this.getChunkByCoords(coords[0], coords[1]);
        if (!chunk || chunk.voxelSnapshotId !== snapshot) continue;
        // Every job's own light goes in, over the rows it wrote and no
        // others: two jobs of one colour can each write into a chunk their
        // boxes both cross, and a merge of the whole column walked every
        // row of every chunk a crater's relight touched, on the main
        // thread.
        mergeSingleColorResult(
          chunk,
          lights,
          result.color,
          result.boundingBox,
          minY,
          maxY,
        );

        chunk.isDirty = true;
        includeRows(chunk, minY, maxY);
      }
      for (const { coords, minY, maxY } of result.borderNeighbors) {
        const neighbor = this.getChunkByCoords(coords[0], coords[1]);
        if (neighbor) includeRows(neighbor, minY, maxY);
      }
    }

    for (const [chunk, levels] of remesh) {
      const [cx, cz] = chunk.coords;
      for (const level of levels)
        this.meshPipeline.onVoxelChange(cx, cz, level);
    }
  }

  private waitForLightJobsComplete(): Promise<void> {
    if (this.lightJobQueue.length === 0 && this.activeLightBatch === null) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.lightJobsCompleteResolvers.push(resolve);
    });
  }

  private executeLightOperationsSync(
    lightOps: { removals: Coords3[]; floods: LightNode[] },
    color: LightColor,
  ) {
    if (lightOps.removals.length > 0) {
      this.removeLightsBatch(lightOps.removals, color);
    }

    if (lightOps.floods.length > 0) {
      // Deferred seeds read their neighbours here, where the light is
      // current; the worker path does the same against its snapshot.
      this.floodLight(
        prepareLightFlood(this, lightOps.floods, color, this.options.maxHeight),
        color,
      );
    }

    const allVoxels = [
      ...lightOps.removals,
      ...lightOps.floods.map((n) => n.voxel),
    ];

    const affectedChunks = new Set<string>();
    allVoxels.forEach((voxel) => {
      const chunkCoords = ChunkUtils.mapVoxelToChunk(
        voxel,
        this.options.chunkSize,
      );
      affectedChunks.add(ChunkUtils.getChunkName(chunkCoords));
    });

    affectedChunks.forEach((chunkName) => {
      const coords = ChunkUtils.parseChunkName(chunkName);
      this.markChunkForRemesh(coords as Coords2);
    });

    if (lightOps.removals.length > 0) {
      const { maxLightLevel, chunkSize, maxHeight, subChunks } = this.options;
      let minY = maxHeight;
      let maxY = 0;

      for (const [vx, vy, vz] of lightOps.removals) {
        minY = Math.min(minY, vy);
        maxY = Math.max(maxY, vy);

        for (let dx = -maxLightLevel; dx <= maxLightLevel; dx++) {
          for (let dz = -maxLightLevel; dz <= maxLightLevel; dz++) {
            const coords = ChunkUtils.mapVoxelToChunk(
              [vx + dx, vy, vz + dz],
              chunkSize,
            );
            affectedChunks.add(ChunkUtils.getChunkName(coords));
          }
        }
      }

      minY = Math.max(0, minY - maxLightLevel);
      maxY = Math.min(maxHeight - 1, maxY + maxLightLevel);
      const subChunkHeight = maxHeight / subChunks;
      const minLevel = Math.floor(minY / subChunkHeight);
      const maxLevel = Math.min(
        subChunks - 1,
        Math.floor(maxY / subChunkHeight),
      );

      affectedChunks.forEach((chunkName) => {
        const coords = ChunkUtils.parseChunkName(chunkName);
        this.markChunkForRemeshLevels(coords as Coords2, minLevel, maxLevel);
      });
    }
  }

  private executeLightOperationsSyncAll(lightOps: LightOperations) {
    const colors: LightColor[] = ["SUNLIGHT", "RED", "GREEN", "BLUE"];
    colors.forEach((color) => {
      const key = color.toLowerCase() as "sunlight" | "red" | "green" | "blue";
      const removals = lightOps.removals[key];
      const floods = lightOps.floods[key];

      if (removals.length > 0 || floods.length > 0) {
        this.executeLightOperationsSync({ removals, floods }, color);
      }
    });
  }

  /**
   * Scaffold the server updates onto the network, including chunk requests and block updates.
   */
  private emitServerUpdates = () => {
    if (this.blockUpdatesToEmit.length === 0) {
      return;
    }

    const updates = this.blockUpdatesToEmit.splice(
      0,
      this.options.maxUpdatesPerUpdate,
    );

    this.pushBulkUpdatePacket(updates);
  };

  private encodeBlockUpdateToRaw = (update: BlockUpdate): number => {
    const { type, rotation, yRotation, stage } = update;

    const block = this.getBlockById(type);

    let raw = 0;
    raw = BlockUtils.insertID(raw, type);

    if (
      (block.rotatable || block.yRotatable) &&
      (!isNaN(rotation) || !isNaN(yRotation))
    ) {
      raw = BlockUtils.insertRotation(
        raw,
        BlockRotation.encode(rotation, yRotation),
      );
    }

    if (stage !== undefined) {
      raw = BlockUtils.insertStage(raw, stage);
    }

    return raw;
  };

  private pushBulkUpdatePacket = (updates: BlockUpdate[]) => {
    if (updates.length === 0) return;

    const processedUpdates = updates.map((update) => ({
      ...update,
      voxel: this.encodeBlockUpdateToRaw(update),
    }));

    this.packets.push({
      type: "UPDATE",
      bulkUpdate: {
        vx: processedUpdates.map((u) => u.vx),
        vy: processedUpdates.map((u) => u.vy),
        vz: processedUpdates.map((u) => u.vz),
        voxels: processedUpdates.map((u) => u.voxel),
        lights: processedUpdates.map(() => 0),
      },
    });
  };

  /**
   * The sections already marked for a remesh by the drain slice now
   * running, or null outside one. A crater's writes land thousands to a
   * section, and no mesh job starts inside a slice, so one mark a section
   * a slice says everything the rest would.
   */
  private sliceTrackedSections: number[] | null = null;

  private trackChunkAt(vx: number, vy: number, vz: number) {
    if (!this.isTrackingChunks) return;
    const { chunkSize, maxHeight, subChunks } = this.options;

    const x = vx | 0;
    const z = vz | 0;
    const cx = Math.floor(x / chunkSize);
    const cz = Math.floor(z / chunkSize);
    const lcx = x - cx * chunkSize;
    const lcz = z - cz * chunkSize;

    const subChunkHeight = maxHeight / subChunks;
    const level = Math.floor(vy / subChunkHeight);

    // A voxel on a section's top or bottom row is read by the section past
    // it too.
    let otherLevel = -1;
    if (vy % subChunkHeight === 0 && level > 0) {
      otherLevel = level - 1;
    } else if (
      vy % subChunkHeight === subChunkHeight - 1 &&
      level < subChunks
    ) {
      otherLevel = level + 1;
    }

    // An update this client wrote itself is the player's own edit (a lever
    // flip, a block placed under the crosshair), whether it is sent as it is
    // or predicts what a method will commit. Its remesh takes the urgent
    // lane unconditionally: making interaction feel instant is the entire
    // point of the optimistic path, and parking it behind the regular queue
    // (and its rebuild cooldown) reads as input lag: 60 ms on a quiet
    // section, 200 ms and more on a second click or a remesh-heavy one.
    const isUrgent = this.isActiveBlockUpdateOwnEdit;

    // A border voxel is read by the meshes next door: the adjacent chunk on
    // each border side it touches, and at a corner the diagonal one too
    // (vertex light averaging reaches it). All four corners, not only the
    // two on the main diagonal.
    const dx = lcx === 0 ? -1 : lcx === chunkSize - 1 ? 1 : 0;
    const dz = lcz === 0 ? -1 : lcz === chunkSize - 1 ? 1 : 0;

    this.trackSections(cx, cz, level, otherLevel, isUrgent);
    if (dx !== 0 && dz !== 0) {
      this.trackSections(cx + dx, cz + dz, level, otherLevel, isUrgent);
    }
    if (dx !== 0) this.trackSections(cx + dx, cz, level, otherLevel, isUrgent);
    if (dz !== 0) this.trackSections(cx, cz + dz, level, otherLevel, isUrgent);
  }

  /** Sections a slice remembers marking; past this it marks without
   * remembering. */
  private static readonly SLICE_TRACKED_SECTIONS = 96;

  private trackSections(
    cx: number,
    cz: number,
    level: number,
    otherLevel: number,
    isUrgent: boolean,
  ) {
    if (otherLevel >= 0) this.trackSection(cx, cz, otherLevel, isUrgent);
    this.trackSection(cx, cz, level, isUrgent);
  }

  private trackSection(
    cx: number,
    cz: number,
    level: number,
    isUrgent: boolean,
  ) {
    const tracked = this.sliceTrackedSections;
    if (tracked) {
      // Twenty bits a chunk coordinate, then the level and the lane: one
      // number names the mark, exactly, for any chunks loaded together.
      const mark =
        (((cx & 0xfffff) * 0x100000 + (cz & 0xfffff)) * 1024 + level) * 2 +
        (isUrgent ? 1 : 0);
      if (tracked.indexOf(mark) !== -1) return;
      if (tracked.length < World.SLICE_TRACKED_SECTIONS) tracked.push(mark);
    }
    if (this.deferRemesh(cx, cz, level)) return;
    this.meshPipeline.onVoxelChange(cx, cz, level, isUrgent);
  }

  // A corner edit can reach three absent columns. Reserving a mesh for
  // one of those fails every frame until it loads, possibly forever if
  // the camera turns away. Client meshing already invalidates all shared
  // edges on arrival. A loaded column awaiting a refresh still owns data
  // and must keep its normal retries, including the player's urgent lane.
  private deferRemesh(cx: number, cz: number, level: number): boolean {
    if (!this.options.deferUnloadedRemesh || !this.options.clientOnlyMeshing) {
      return false;
    }
    return (
      level < 0 ||
      level >= this.options.subChunks ||
      !this.chunkPipeline.getLoadedByCoords(cx, cz)
    );
  }

  private markChunkForRemesh(coords: Coords2) {
    const { subChunks } = this.options;
    this.markChunkForRemeshLevels(coords, 0, subChunks - 1);
  }

  private markChunkForRemeshLevels(
    coords: Coords2,
    minLevel: number,
    maxLevel: number,
  ) {
    if (this.deferRemesh(coords[0], coords[1], minLevel)) return;
    for (let level = minLevel; level <= maxLevel; level++) {
      this.meshPipeline.onVoxelChange(coords[0], coords[1], level);
    }
  }

  private markChunkAndNeighborsForMeshing(cx: number, cz: number) {
    const { subChunks } = this.options;
    const neighborOffsets = [
      [-1, -1],
      [0, -1],
      [1, -1],
      [-1, 0],
      [0, 0],
      [1, 0],
      [-1, 1],
      [0, 1],
      [1, 1],
    ];

    for (const [dx, dz] of neighborOffsets) {
      const nx = cx + dx;
      const nz = cz + dz;
      const neighborChunk = this.getChunkByCoords(nx, nz);

      if (!neighborChunk || !neighborChunk.isReady) {
        continue;
      }

      // The loaded disc has no outer halo. Requiring a complete 3x3
      // stencil strands its perimeter forever: an inner chunk can show a
      // canopy overhang while the chunk holding its trunk never meshes.
      // The worker already accepts null neighbors as air. Mesh every ready
      // chunk now, and invalidate these same neighbors when data arrives so
      // shared faces, AO and fluid corners are rebuilt. Dirty keys coalesce
      // in MeshPipeline; no extra world-generation requests are needed.
      // Those rebuilds swap in only once the arriving chunk is drawn (see
      // BorderSwapHold).
      const floorY = this.detailFloorYFor(nx, nz);
      const heightPerSubChunk = Math.floor(this.options.maxHeight / subChunks);
      const name = ChunkUtils.getChunkName([nx, nz]);
      // A chunk already meshed to the ground keeps that depth even once it
      // is distant again, so the levels queued below have to be chosen by
      // the depth the chunk actually holds and not by the one its distance
      // asks for. Filtering on the latter skips levels the chunk still owns,
      // leaving them stale with nothing left to queue them: the refinement
      // pass takes this floor as proof they are already up to date.
      const effectiveFloor = Math.min(
        this.chunkDetailFloor.get(name) ?? Infinity,
        floorY,
      );

      this.setDetailFloor(nx, nz, effectiveFloor);

      for (let level = 0; level < subChunks; level++) {
        if (heightPerSubChunk * (level + 1) <= effectiveFloor) continue;
        this.meshPipeline.onVoxelChange(nx, nz, level);
      }
    }

    this.scheduleDirtyChunkProcessing();
  }

  /**
   * Whether every section of a ready chunk above its detail floor has some
   * mesh on screen. A chunk that has not arrived is not drawn but is not
   * missing either: nothing borders it with a mesh that assumed it.
   */
  private isChunkDrawn(cx: number, cz: number) {
    const chunk = this.getChunkByCoords(cx, cz);
    if (!chunk || !chunk.isReady) return true;
    return this.isReadyChunkDrawn(chunk);
  }

  private isReadyChunkDrawn(chunk: Chunk) {
    const [cx, cz] = chunk.coords;
    const { subChunks, maxHeight } = this.options;
    const heightPerSubChunk = Math.floor(maxHeight / subChunks);
    const floor =
      this.chunkDetailFloor.get(chunk.name) ?? this.detailFloorYFor(cx, cz);
    if (
      this.options.streamCorridor?.betweenFrames &&
      this.options.clientOnlyMeshing
    ) {
      const first = Math.max(0, Math.floor(floor / heightPerSubChunk));
      return this.meshPipeline.hasDisplayedColumn(chunk, first, subChunks);
    }
    const keys = this.sectionKeysOf(chunk);
    for (let level = 0; level < subChunks; level++) {
      if (heightPerSubChunk * (level + 1) <= floor) continue;
      if (!this.meshPipeline.hasDisplayed(keys[level])) return false;
    }
    return true;
  }

  private sectionKeysOf(chunk: Chunk) {
    if (chunk.sectionKeys) return chunk.sectionKeys;
    const [cx, cz] = chunk.coords;
    const keys: string[] = [];
    for (let level = 0; level < this.options.subChunks; level++) {
      keys.push(MeshPipeline.makeKey(cx, cz, level));
    }
    chunk.sectionKeys = keys;
    return keys;
  }

  private hasUndrawnNeighbor(cx: number, cz: number) {
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        if (dx === 0 && dz === 0) continue;
        if (!this.isChunkDrawn(cx + dx, cz + dz)) return true;
      }
    }
    return false;
  }

  /**
   * Hands the held re-meshes around (cx, cz) back to the budgeted apply
   * queue, where each one either swaps in or, while another neighbour is
   * still undrawn, goes back on hold.
   */
  private releaseBorderSwaps(cx: number, cz: number) {
    const released = this.borderSwapHold.takeAround(cx, cz);
    if (released.length === 0) return;
    // Keep the measured size and any previous byte deferral. A neighbour
    // becoming visible is neither a free upload nor a new job.
    for (const held of released) this.pendingMeshResults.push(held);
    this.scheduleMeshResultDrain();
  }

  /**
   * Hides the chunk subtrees the camera cannot see, so the renderer's matrix
   * and culling passes stop at one node per chunk instead of descending into
   * every mesh of every chunk in the loaded disc.
   *
   * Chunks inside {@link WorldClientOptions.chunkCullShadowSafeDistance} are
   * left alone whichever way the camera points: they are still inside the shadow
   * cascades, and hiding a shadow caster is visible from the front even when
   * the caster is not.
   */
  private isPlantVoxel(voxel: number) {
    try {
      return this.getBlockById(voxel)?.isPlant === true;
    } catch {
      return false;
    }
  }

  /**
   * Shows or hides a chunk's plant meshes for its current distance band. Cached
   * per chunk because the answer only changes when a chunk crosses the boundary
   * — walking the children of every loaded chunk every frame would cost more
   * than the draw calls it saves.
   */
  private updateChunkPlantDetail(chunk: Chunk, distanceSquared: number) {
    const { plantDetailDistance, chunkSize } = this.options;
    if (plantDetailDistance === null) return;

    const radius = plantDetailDistance / chunkSize;
    const wanted = distanceSquared <= radius * radius;
    if (chunk.plantsShown === wanted) return;
    chunk.plantsShown = wanted;

    const [cx, cz] = chunk.coords;
    const plants: (ChunkRegionArenas | GpuTerrainArenas)[] = [];
    for (const bucket of this.plantBuckets) {
      const arenas = this.arenaSets.get(bucket);
      if (arenas) plants.push(arenas);
    }
    for (const [level, meshes] of chunk.meshes) {
      const isLevelVisible =
        chunk.sectionVisibleMask === null ||
        ((chunk.sectionVisibleMask >> level) & 1) === 1;
      for (const mesh of meshes) {
        if (mesh.userData?.isPlant) mesh.visible = wanted && isLevelVisible;
      }
      for (const arenas of plants) {
        arenas.setSectionVisible(cx, cz, level, wanted && isLevelVisible);
      }
    }
  }

  /**
   * Shows or hides a chunk's tuft meshes ({@link Block.tufts}) for whether
   * tufts are on ({@link setTuftsShown}) and, with a
   * {@link WorldClientOptions.tuftDetailDistance}, the chunk's distance band.
   * Cached per chunk as the plants' answer is.
   */
  private updateChunkTuftDetail(chunk: Chunk, distanceSquared: number) {
    const { tuftDetailDistance, chunkSize } = this.options;
    const radius =
      tuftDetailDistance === null ? Infinity : tuftDetailDistance / chunkSize;
    const wanted = this.tuftsShown && distanceSquared <= radius * radius;
    if (chunk.tuftsShown === wanted) return;
    chunk.tuftsShown = wanted;

    const [cx, cz] = chunk.coords;
    const tufts = this.arenaSets.get(SHARED_TUFTS_MATERIAL_KEY);
    for (const [level, meshes] of chunk.meshes) {
      const isLevelVisible =
        chunk.sectionVisibleMask === null ||
        ((chunk.sectionVisibleMask >> level) & 1) === 1;
      for (const mesh of meshes) {
        if (mesh.userData?.isTufts) mesh.visible = wanted && isLevelVisible;
      }
      tufts?.setSectionVisible(cx, cz, level, wanted && isLevelVisible);
    }
  }

  /**
   * Draws or hides every chunk's tufts ({@link Block.tufts}) from the next
   * frame, without a remesh: a canopy without them is its plain cubes.
   */
  setTuftsShown(shown: boolean) {
    if (this.tuftsShown === shown) return;
    this.tuftsShown = shown;
    this.chunkPipeline.forEachLoaded((chunk) => {
      chunk.tuftsShown = null;
    });
  }

  /**
   * Whether an arena slot draws: its level passed the chunk's visibility
   * walk (`mask`, null before the first), and a plant is inside the plant
   * radius and a tuft inside the tuft radius as well.
   */
  private isArenaSectionShown(
    bucket: string,
    chunk: Chunk,
    level: number,
    mask: number | null,
  ) {
    const isLevelVisible = mask === null || ((mask >> level) & 1) === 1;
    return (
      isLevelVisible &&
      (!this.plantBuckets.has(bucket) || chunk.plantsShown !== false) &&
      (bucket !== SHARED_TUFTS_MATERIAL_KEY || chunk.tuftsShown !== false)
    );
  }

  private applyMeshVisibility(chunk: Chunk, meshes: Mesh[], visible: boolean) {
    const isPlantShown = chunk.plantsShown !== false;
    const isTuftShown = chunk.tuftsShown !== false;
    for (const mesh of meshes) {
      mesh.visible =
        visible &&
        (isPlantShown || mesh.userData?.isPlant !== true) &&
        (isTuftShown || mesh.userData?.isTufts !== true);
    }
  }

  /**
   * Writes one section-visibility answer onto a chunk's meshes and arena
   * slots, skipping chunks whose answer has not changed since the last walk.
   */
  private applySectionVisibility(chunk: Chunk, sectionMask: number) {
    const previous = chunk.sectionVisibleMask;
    if (previous === sectionMask) return;
    chunk.sectionVisibleMask = sectionMask;
    const changed =
      this.options.reuseSectionVisibility && previous !== null
        ? previous ^ sectionMask
        : -1;
    const [cx, cz] = chunk.coords;
    const levels = this.sectionArenas?.get(chunk);

    for (const [level, meshes] of chunk.meshes) {
      if (((changed >> level) & 1) === 0) continue;
      const isLevelVisible = ((sectionMask >> level) & 1) === 1;
      this.applyMeshVisibility(chunk, meshes, isLevelVisible);
      for (const [bucket, arenas] of levels?.[level] ?? this.arenaSets) {
        arenas.setSectionVisible(
          cx,
          cz,
          level,
          this.isArenaSectionShown(bucket, chunk, level, sectionMask),
        );
      }
    }
  }

  /**
   * Whether the camera's near plane touches an opaque voxel, by the
   * mesher's connectivity meaning of opaque (a camera inside leaves or glass
   * still counts as in the open).
   */
  private isNearPlaneInOpaqueVoxel(camera: Camera, position: Vector3) {
    const perspective = camera as PerspectiveCamera;
    const reach = perspective.isPerspectiveCamera
      ? nearPlaneReach(perspective.fov, perspective.aspect, perspective.near)
      : 0;
    return isEyeInOpaqueVoxel(position, reach, this.isOpaqueVoxelAt);
  }

  private isOpaqueVoxelAt = (vx: number, vy: number, vz: number) => {
    const chunk = this.getChunkByPosition(vx, vy, vz);
    if (!chunk) return false;
    return this.getBlockByIdSafe(chunk.getVoxel(vx, vy, vz))?.isOpaque === true;
  };

  private makeSightField(): SightField | null {
    const { chunkSize, isCullingChunksBySight, maxHeight, subChunks } =
      this.options;
    if (!isCullingChunksBySight) return null;
    if (
      chunkSize % SIGHT_CELL !== 0 ||
      maxHeight % 32 !== 0 ||
      (maxHeight / subChunks) % SIGHT_CELL !== 0
    ) {
      console.warn(
        `[world] isCullingChunksBySight stays off: it needs chunks a multiple ` +
          `of ${SIGHT_CELL} blocks wide in sections a multiple of ` +
          `${SIGHT_CELL} high and a world height a multiple of 32, and this ` +
          `world has ${chunkSize}, ${maxHeight / subChunks} and ${maxHeight}.`,
      );
      return null;
    }
    return new SightField({
      chunkSize,
      maxHeight,
      subChunks,
      settleMs: SIGHT_SETTLE_MS,
      ask: (job) => {
        this.sightWorkerPool ??= new WorkerPool(SightWorker, {
          maxWorker: 1,
          name: "sight-worker",
        });
        const pool = this.sightWorkerPool;
        return new Promise((resolve) => {
          pool.addJob({
            message: job,
            timeoutMs: this.options.meshJobTimeoutMs,
            resolve,
          });
        });
      },
    });
  }

  /**
   * Takes what `camera` cannot see from where it is out of the picture it is
   * about to draw. Asked at the draw and not in {@link update}: a host may
   * move its camera in between.
   */
  private lookFrom(camera: Camera) {
    const { sightField } = this;
    if (!sightField) return;
    const perspective = camera as PerspectiveCamera;
    // Any other lens does not look out of one point.
    if (
      this.options.isCullingChunksBySight &&
      perspective.isPerspectiveCamera
    ) {
      sightField.update(
        this.chunkCullCameraPosition.setFromMatrixPosition(camera.matrixWorld),
        performance.now(),
        nearPlaneBox(perspective, this.chunkCullBox),
      );
    } else {
      sightField.pause();
    }
    if (this.sightRevision === sightField.revision) return;
    this.sightRevision = sightField.revision;
    this.chunkPipeline.forEachLoaded(this.applySight);
    for (const [object, { min, max }] of this.outOfSight) {
      if (!object.parent || this.isBoxInSight(min, max))
        this.putInSight(object);
    }
  }

  /** Leaves the sections of a chunk that are out of sight to shadow views. */
  private applySight = (chunk: Chunk) => {
    const { sightField } = this;
    if (!sightField || chunk.sightRevision === sightField.revision) return;
    chunk.sightRevision = sightField.revision;
    const [cx, cz] = chunk.coords;
    for (const [level, meshes] of chunk.meshes) {
      const bit = 1 << level;
      const isHidden = !sightField.isSectionInSight(
        cx,
        cz,
        level,
        chunk.footprints[level],
      );
      if (isHidden === ((chunk.outOfSightMask & bit) !== 0)) continue;
      chunk.outOfSightMask ^= bit;
      for (const arenas of this.arenaSets.values()) {
        if (arenas instanceof ChunkRegionArenas)
          arenas.setSectionInSight(cx, cz, level, !isHidden);
      }
      for (const mesh of meshes) {
        // An animated block may be on its way out of a pose the section's
        // report does not cover.
        if (mesh.userData.animatedAt) continue;
        mesh.traverse(isHidden ? leaveToShadowViews : returnToEveryView);
      }
    }
  };

  private putInSight(object: Object3D) {
    this.outOfSight.delete(object);
    object.traverse(returnToEveryView);
  }

  /**
   * Whether any part of a box, in world blocks, can be seen from where the
   * camera is, whichever way it looks: false only where walls, floors or
   * corners hide all of it. For what a game draws itself, a creature or a
   * sign: skip its work while this says no. Always true without
   * {@link WorldClientOptions.isCullingChunksBySight}, and while the answer
   * is not known yet.
   * @example
   * creature.visible = world.isBoxInSight(
   *   [x - 0.5, y, z - 0.5],
   *   [x + 0.5, y + 2, z + 0.5],
   * );
   */
  isBoxInSight(min: Coords3, max: Coords3): boolean {
    return (
      this.sightField?.isBoxInSight(
        min[0],
        min[1],
        min[2],
        max[0],
        max[1],
        max[2],
      ) ?? true
    );
  }

  /**
   * Takes an object of your own out of the camera's picture while none of a
   * box round it, in world blocks, can be seen past the walls between, and
   * puts it back in the frame it can. Shadows keep it. Call it every frame
   * for what is drawn in many parts, such as a character: a crowd in the
   * next room then costs nothing to draw.
   * @returns Whether it is in sight.
   * @example
   * const { x, y, z } = npc.position;
   * world.cullBySight(npc, [x - 1, y - 2, z - 1], [x + 1, y + 1, z + 1]);
   */
  cullBySight(object: Object3D, min: Coords3, max: Coords3): boolean {
    const isInSight = this.isBoxInSight(min, max);
    if (isInSight) {
      if (this.outOfSight.has(object)) this.putInSight(object);
      return true;
    }
    const held = this.outOfSight.get(object);
    if (held) {
      for (let axis = 0; axis < 3; axis++) {
        held.min[axis] = min[axis];
        held.max[axis] = max[axis];
      }
    } else {
      this.outOfSight.set(object, { min: [...min], max: [...max] });
      object.traverse(leaveToShadowViews);
    }
    return false;
  }

  /** What the search for what is in sight has done, or null without it. */
  get sightStats() {
    const { sightField } = this;
    if (!sightField) return null;
    return { ...sightField.stats, hasAnswer: sightField.hasAnswer };
  }

  private updateChunkVisibility(camera: Camera, isSpectating = false) {
    const {
      isCullingChunksByFrustum,
      isCullingChunksByOcclusion,
      isCullingChunksByFog,
      fogCullSlack,
      chunkCullShadowSafeDistance,
      chunkSize,
      subChunks,
    } = this.options;
    if (!isCullingChunksByFrustum) return;

    // The renderer only refreshes these during its own pass, which has not run
    // yet this frame; culling against last frame's camera lags the view by a
    // frame and shows up as chunks blinking in at the edge of a fast turn.
    const onlyCamera = this.options.updateCameraChildrenOnCull === false;
    if (onlyCamera) camera.updateWorldMatrix(true, false);
    else camera.updateMatrixWorld();
    this.chunkCullMatrix.multiplyMatrices(
      camera.projectionMatrix,
      camera.matrixWorldInverse,
    );
    this.chunkCullFrustum.setFromProjectionMatrix(this.chunkCullMatrix);

    let graph: SectionVisibilityGraph | null = null;
    if (isCullingChunksByOcclusion && this.sectionVisibility) {
      if (onlyCamera)
        this.chunkCullCameraPosition.setFromMatrixPosition(camera.matrixWorld);
      else camera.getWorldPosition(this.chunkCullCameraPosition);
      const fogFar = isCullingChunksByFog
        ? this.chunkRenderer.uniforms.fogFar.value + fogCullSlack
        : Infinity;
      // A noclip camera in open air sees exactly what a walking one would,
      // so the walk keeps culling; only a camera whose near plane is in
      // rock (where unmeshed interior faces let it see through) falls back.
      const isOcclusionSuspended =
        isSpectating &&
        (!this.options.isCullingSpectatorByOcclusion ||
          this.isNearPlaneInOpaqueVoxel(camera, this.chunkCullCameraPosition));
      this.sectionVisibility.walk(
        this.chunkCullCameraPosition,
        this.chunkCullMatrix,
        fogFar,
        isOcclusionSuspended,
        // During streaming the whole resident disc may need to stay
        // reachable for shadows. Test planes only on first visual use.
        !!(this.options.streamCorridor || this.options.reuseSectionVisibility),
      );
      // A walk that could not start (camera outside the loaded disc) proves
      // nothing; fall back to frustum-only culling rather than hide the world.
      if (this.sectionVisibility.isComplete) graph = this.sectionVisibility;
    }

    const [centerX, centerZ] = this.centerChunk;
    const shadowSafeSquared = (chunkCullShadowSafeDistance / chunkSize) ** 2;
    const { maxHeight } = this.options;
    const allVisibleMask = (1 << subChunks) - 1;

    const reuse = this.options.reuseSectionVisibility;
    this.chunkPipeline.forEachLoaded((chunk, name) => {
      const [cx, cz] = chunk.coords;
      const dx = cx - centerX;
      const dz = cz - centerZ;
      const distanceSquared = dx * dx + dz * dz;

      this.updateChunkPlantDetail(chunk, distanceSquared);
      this.updateChunkTuftDetail(chunk, distanceSquared);

      // A chunk landing where the far layer draws stays hidden until all
      // of it has meshed, the far layer drawing its column meanwhile
      // (`FarTerrain.hidesChunk`): asked live, before the far layer's
      // coverage pass, which holds exactly what this hides, so the frame it lands
      // it hides and the frame it finishes it shows as the far layer steps
      // aside. A chunk with nothing in the scene has nothing to hide.
      // (With the far layer off it hides nothing, and the question is not
      // even put.) A shared pending query avoids closing over each
      // coordinate pair even on frames with no holds.
      if (
        chunk.group.parent &&
        this.farTerrain.visible &&
        // Reuse the pipeline's address for settled columns. A first
        // landing must still vote on this frame's distant coverage.
        !(reuse && this.farTerrain.isSettled(name)) &&
        this.farTerrain.hidesChunk(
          cx,
          cz,
          this.isFarColumnPending,
          this.streamCorridor ? this.centerChunk : undefined,
          reuse ? name : undefined,
        )
      ) {
        chunk.group.visible = false;
        // Its arena slots draw outside the group, so they hide with it.
        this.applySectionVisibility(chunk, 0);
        return;
      }

      // Chunks inside the shadow-safe ring are still inside the shadow
      // cascades, and hiding a caster is visible from the front even when the
      // caster is not — so there the reached set (an air path exists, however
      // the camera points) decides, not the frustum-tested visible set. A
      // section no air path reaches cannot cast onto anything the camera
      // sees, so a sealed interior collapses either way.
      const isShadowSafe = distanceSquared <= shadowSafeSquared;

      const sectionMask = graph
        ? graph.columnMask(cx, cz, isShadowSafe)
        : allVisibleMask;

      this.applySectionVisibility(chunk, sectionMask);

      if (isShadowSafe) {
        chunk.group.visible = graph ? sectionMask !== 0 : true;
        return;
      }

      // The walk already carried the frustum (and fog) test per section, so
      // its verdict subsumes the whole-column box test.
      if (graph) {
        chunk.group.visible = sectionMask !== 0;
        return;
      }

      // The whole column, not the meshed part of it: a chunk's geometry can
      // reach anywhere between the floor and the ceiling, and a box that
      // tracked the geometry would have to be rebuilt on every remesh.
      this.chunkCullBox.min.set(cx * chunkSize, 0, cz * chunkSize);
      this.chunkCullBox.max.set(
        (cx + 1) * chunkSize,
        maxHeight,
        (cz + 1) * chunkSize,
      );

      chunk.group.visible = this.chunkCullFrustum.intersectsBox(
        this.chunkCullBox,
      );
    });
  }

  /**
   * The world Y a chunk should mesh up from right now. Chunks near the player
   * always mesh from the ground; distant ones start at the cull line.
   *
   * An altitude rather than a level index because the mesher takes an arbitrary
   * Y range: the cut can land wherever the cloud deck covers, instead of the
   * world having to be re-cut into sub-chunks fine enough to have a boundary
   * near it.
   */
  private detailFloorYFor(cx: number, cz: number) {
    const { distantDetailCullBelowY, nearDetailRadius } = this.options;

    if (distantDetailCullBelowY === null) return 0;
    if (!this.isDistantCullHidden()) return 0;

    const dx = cx - this.centerChunk[0];
    const dz = cz - this.centerChunk[1];

    if (dx * dx + dz * dz <= nearDetailRadius * nearDetailRadius) return 0;

    return Math.max(0, distantDetailCullBelowY);
  }

  /**
   * Whether terrain hidden by the cull would in fact be out of sight.
   *
   * Only from above the cut, where the deck that motivated it lies in between.
   * Drop below and there is nothing left covering the seam: distant mountains
   * read as sliced off in mid-air with their trees hanging over open sky. The
   * scheme switches itself off there rather than show that, and the terrain it
   * skipped is queued back in by {@link refineNearbyChunkDetail}.
   */
  private isDistantCullHidden() {
    return this.distantCullHidden;
  }

  /**
   * Decides whether the cull may be in effect at the player's current altitude.
   *
   * Deliberately lopsided. Dropping below the line switches it off at once,
   * because the moment the deck is no longer overhead the seam is in plain
   * sight; climbing back only switches it on once clear of the line by
   * {@link WorldClientOptions.distantDetailCullHysteresis}. Without that gap a
   * player resting at the cull altitude flips the state every frame, and since
   * a chunk's floor only ever ratchets downward, each flip permanently refines
   * more of the disc until the range this buys has quietly drained away.
   */
  private updateDistantCullState() {
    const { distantDetailCullBelowY, distantDetailCullHysteresis } =
      this.options;

    if (distantDetailCullBelowY === null) {
      this.distantCullHidden = false;
      return;
    }

    if (this.centerY < distantDetailCullBelowY) {
      this.distantCullHidden = false;
    } else if (
      this.centerY >=
      distantDetailCullBelowY + distantDetailCullHysteresis
    ) {
      this.distantCullHidden = true;
    }
  }

  /**
   * Records how far up a chunk is meshed, keeping {@link culledChunks} in step
   * so the two can never disagree about which chunks still owe geometry.
   */
  private setDetailFloor(cx: number, cz: number, floorY: number) {
    const name = ChunkUtils.getChunkName([cx, cz]);

    this.chunkDetailFloor.set(name, floorY);

    if (floorY > 0) {
      this.culledChunks.set(name, [cx, cz]);
    } else {
      this.culledChunks.delete(name);
    }
  }

  /**
   * Queues the terrain that was culled away while a chunk was distant, now that
   * the player has come close enough to need it. Spread over frames and ordered
   * nearest-first: the whole point of culling is a bigger radius, and a bigger
   * radius means far more chunks can cross the near boundary at once.
   */
  private refineNearbyChunkDetail() {
    const {
      distantDetailCullBelowY,
      nearDetailRadius,
      subChunks,
      maxHeight,
      maxDetailRefinementsPerUpdate,
    } = this.options;

    if (distantDetailCullBelowY === null) return;
    if (this.culledChunks.size === 0) return;

    const [centerX, centerZ] = this.centerChunk;
    // Dropping below the deck suspends the cull everywhere at once, so the
    // whole loaded disc has terrain owed back to it, not just the near ring.
    const scanRadius = this.isDistantCullHidden()
      ? nearDetailRadius
      : this.renderRadius;
    const radiusSquared = scanRadius * scanRadius;
    const candidates: { cx: number; cz: number; distanceSquared: number }[] =
      [];

    // Walks the chunks still holding terrain back rather than the disc they
    // sit in. The disc is the same size every frame whether or not anything in
    // it owes geometry, and building a key per cell to ask made the answer
    // cost more than acting on it.
    for (const [cx, cz] of this.culledChunks.values()) {
      const dx = cx - centerX;
      const dz = cz - centerZ;
      const distanceSquared = dx * dx + dz * dz;

      if (distanceSquared > radiusSquared) continue;

      const chunk = this.getChunkByCoords(cx, cz);
      if (!chunk || !chunk.isReady) continue;

      candidates.push({ cx, cz, distanceSquared });
    }

    if (candidates.length === 0) return;

    candidates.sort((a, b) => a.distanceSquared - b.distanceSquared);

    const heightPerSubChunk = Math.floor(maxHeight / subChunks);

    for (const { cx, cz } of candidates.slice(
      0,
      maxDetailRefinementsPerUpdate,
    )) {
      const floorY =
        this.chunkDetailFloor.get(ChunkUtils.getChunkName([cx, cz])) ?? 0;

      this.setDetailFloor(cx, cz, 0);

      // Includes the level the cull line ran through, whose mesh is missing
      // everything under that line and has to be rebuilt whole.
      for (let level = 0; level < subChunks; level++) {
        if (heightPerSubChunk * level > floorY) break;
        this.meshPipeline.onVoxelChange(cx, cz, level);
      }
    }

    this.scheduleDirtyChunkProcessing();
  }

  /**
   * Texture and material work needs the block registry and its materials,
   * which {@link preloadRegistry} can put in place before the INIT.
   */
  private checkIsRegistryLoaded(action: string) {
    if (this.isRegistryLoaded) return;
    this.checkIsInitialized(action, false);
  }

  /**
   * A sanity check to make sure that an action is not being performed after
   * the world has been isInitialized.
   */
  private checkIsInitialized(action: string, beforeInit = true) {
    if (beforeInit ? this.isInitialized : !this.isInitialized) {
      throw new Error(
        `Cannot ${action} ${beforeInit ? "after" : "before"} the world ${
          beforeInit ? "has been" : "is"
        } isInitialized. ${
          beforeInit
            ? "This has to be called before `world.init`."
            : "Remember to call the asynchronous function `world.init` beforehand."
        }`,
      );
    }
  }
}

type PaneDefaults = {
  depthWrite: boolean;
  skipShadow: boolean;
  side: Material["side"];
};

/**
 * How a block's own material draws as glass (`applyGlassDeclarations`). A
 * block that dims the light through it was made a cutout (its depth
 * written, a solid shadow cast); declared glass it draws as a pane: no
 * depth written (the accumulation blends it), and the sun's translucent
 * layer casts its light, so it is left out of the solid shadows. A volume
 * (`GlassOptics.volume`) draws its front faces only: its back faces end the
 * view's path through it (the volume pass) and are never drawn as faces.
 * What the material was made with comes back once neither holds.
 */
function applyPaneDrawing(
  material: ChunkMaterial,
  { dimsAsPane, isVolume }: { dimsAsPane: boolean; isVolume: boolean },
) {
  const userData = material.userData as {
    paneDefaults?: PaneDefaults;
    skipShadow?: boolean;
  };
  const defaults = (userData.paneDefaults ??= {
    depthWrite: material.depthWrite,
    skipShadow: userData.skipShadow === true,
    side: material.side,
  });
  const depthWrite = dimsAsPane ? false : defaults.depthWrite;
  const skipShadow = dimsAsPane ? true : defaults.skipShadow;
  const side = isVolume ? FrontSide : defaults.side;
  // A solid's face at the waterline lies under the surface by less than the
  // pass's margin: it draws with what lies behind the water, where the
  // water's refraction finds it (`SEPARATOR_BIAS_KEY`).
  const separatorBias = isVolume ? -WATER_DEPTH_BIAS_BLOCKS : undefined;
  const bias = material.userData as Record<string, unknown>;
  if (
    material.depthWrite === depthWrite &&
    userData.skipShadow === skipShadow &&
    material.side === side &&
    bias[SEPARATOR_BIAS_KEY] === separatorBias
  ) {
    return;
  }
  material.depthWrite = depthWrite;
  userData.skipShadow = skipShadow;
  material.side = side;
  if (separatorBias === undefined) delete bias[SEPARATOR_BIAS_KEY];
  else bias[SEPARATOR_BIAS_KEY] = separatorBias;
  material.needsUpdate = true;
}
