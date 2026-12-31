import { ChunkRenderer } from "./chunk-renderer";
import { CloudsOptions } from "./clouds";
import type { FarTerrainStrata } from "./far-terrain";
import type { FarWallMaps } from "./far-terrain-tiles";
import { LocalLightsOptions } from "./local-lights/types";
import { MemoryPressureOptions } from "./memory-pressure";
import type { OrderIndependentTransparencyOptions } from "./order-independent-transparency";
import type { ShadowRefresh } from "./outer-shadows";
import type { WorldRenderEffects } from "./render-effects";
import { SkyOptions } from "./sky";
import type { StreamCorridorOptions } from "./stream-corridor";
import type { VolumetricCloudsOptions } from "./volumetric-clouds";
import type { WaterPlace } from "./water-places";
import type { WaterSettingsInput } from "./water-settings";

/**
 * The client-side options to create a world. These are client-side only and can be customized to specific use.
 */
export type WorldClientOptions = {
  /**
   * Optional upper bound on the time integrated by client rigid bodies
   * per frame, in seconds. Match this to a controller's own step limit
   * so a long frame cannot apply its forces for longer than intended.
   * Excess time is discarded for physics only. World time, network
   * handling and visual effects retain the full elapsed time.
   * Omitted or non-positive means no limit, the default.
   * @example
   * new World({ maxPhysicsStepSeconds: 0.1 });
   */
  maxPhysicsStepSeconds?: number;

  /**
   * The maximum chunk requests this world can request from the server per world update. Defaults to `12` chunks.
   */
  maxChunkRequestsPerUpdate: number;

  /**
   * Limit new requests during fast travel to a swath along horizontal
   * motion and a disc around the player. First meshes at eye level and
   * one section below get a short lead. Leaves resident columns, edits
   * and retries untouched. The full radius fills back in after slowing.
   * Also merges pending GPU terrain writes and enables FarTerrain's
   * aligned tile probes. It skips scans of idle queues and settled tiles
   * while still checking chunk coverage and eviction deadlines every frame.
   * Optional, off by default. Best paired with far terrain as side views
   * and abrupt turns can show lower detail until those chunks arrive.
   *
   * @example
   * new World({ streamCorridor: { minSpeed: 18, halfWidth: 3, maxContinuousSpeed: 54, betweenFrames: true } });
   */
  streamCorridor?: StreamCorridorOptions;

  /**
   * Opt into fair, bounded reuse of directional shadow maps beyond
   * the nearest cascade. Each entry gives the minimum interval (ms)
   * until the viewer moves maxTravel blocks. The first entry controls
   * cascade 1. A missing or invalid entry never waits. Omit the array
   * for the original schedule. See ShadowRefresh.
   *
   * @example
   * new World({ outerShadowRefresh: [{ intervalMs: 25, maxTravel: 1 }] });
   */
  outerShadowRefresh?: readonly ShadowRefresh[];

  /**
   * Draw each near shadow camera's light and lattice passes consecutively.
   * Only sweep terrain in the caster list. With reuseGpuTerrainSweep
   * both passes share one terrain visibility sweep.
   * Does not change the atlas layout or shadow refresh cadence.
   * Defaults to false. Only applies when translucent shadows are enabled.
   *
   * @example
   * new World({ pairTranslucentPasses: true, reuseGpuTerrainSweep: true });
   */
  pairTranslucentPasses?: boolean;

  /**
   * For static translucent casters, retain the tint and lattice of the
   * second shadow camera while only the first camera redraws. This trades
   * two full caster passes for two viewport clears. With pairTranslucentPasses
   * one draw clears both the first camera's cells. The outer tint follows
   * the opaque map's refresh schedule, including after terrain streams in.
   * A partial update keeps the last full draw's lattice origin for up to
   * two blocks of motion on each axis, then refreshes both layers.
   * Call invalidateShadowMaps() for immediate material or shape changes.
   * Off by default. Only affects translucent sunlight.
   *
   * @example
   * new World({ retainOuterTransmittance: true });
   */
  retainOuterTransmittance?: boolean;

  /**
   * Before drawing translucent sunlight, skip a GPU terrain bucket with
   * no sections in this cascade. Limit the CPU visibility check to
   * buckets with at most this many sections. Larger buckets always use
   * their usual GPU cull. Forced warmup visits every caster.
   *
   * Off by default. Use with pairTranslucentPasses to share the check
   * between the transmission and lattice regions.
   * @example
   * new World({ translucentShadowSectionLimit: 64, pairTranslucentPasses: true });
   */
  translucentShadowSectionLimit?: number;

  /**
   * Before a directional depth pass, test small GPU terrain groups
   * against that cascade. Skip the indirect draw and cull dispatch if
   * every visible section misses. Larger groups keep the GPU path.
   * The limit is per group. Zero (default) disables the CPU test.
   * Forced warmup visits all materials.
   *
   * @example
   * new World({ opaqueShadowSectionLimit: 64 });
   */
  opaqueShadowSectionLimit?: number;

  /**
   * Cast directional shadows from the moon below the horizon handoff.
   * Defaults to true. Set false for nights with diffuse illumination:
   * the sun still fades at dusk, then the cascades sleep until dawn.
   * The sky, light direction, voxel lighting and local shadows are unchanged.
   *
   * @example
   * new World({ moonShadows: false });
   */
  moonShadows?: boolean;

  /**
   * Skip the pool bounds and scene visibility walks when directional
   * shadows have faded and no local shadow slots are active. A forced
   * shader warmup still prepares every caster. Off by default.
   *
   * @example
   * new World({ moonShadows: false, skipIdleShadowSetup: true });
   */
  skipIdleShadowSetup?: boolean;

  /**
   * The maximum amount of chunks received from the server that can be processed per world update.
   * By process, it means to be turned into a `Chunk` instance. Defaults to `8` chunks.
   */
  maxProcessesPerUpdate: number;

  /**
   * The maximum voxel updates that can be sent to the server per world update. Defaults to `1000` updates.
   */
  maxUpdatesPerUpdate: number;

  /**
   * Client batches larger than this skip the optimistic local apply (with
   * its per-frame relight) and stream straight to the server; the world
   * catches up from the server's tick-batched echo. Keeps bulk edits
   * (WorldEdit) from freezing the tab and guarantees the whole batch is on
   * the wire before any reload. Defaults to `4000` updates.
   */
  maxOptimisticClientUpdates: number;

  /**
   * Server update batches larger than this are drained through the
   * incremental per-frame update queue instead of being applied (and
   * relit) synchronously in one shot. Defaults to `500` updates.
   */
  maxImmediateServerUpdates: number;

  /**
   * Milliseconds a light worker job may run before its worker is presumed
   * dead (an OOMed worker dies without any error event) and replaced.
   * Defaults to `20000`.
   */
  lightJobTimeoutMs: number;

  /**
   * Bytes of chunk copies the light workers may hold at once. A relight
   * copies every chunk its light can reach, so jobs that would take the
   * copies in flight past this wait for one to come back; a single job
   * larger than the whole budget still runs, alone, with a warning.
   * Defaults to 96 MB.
   */
  lightSnapshotBudgetBytes: number;

  /**
   * Milliseconds a mesh worker job may run before its worker is presumed
   * dead and replaced. Defaults to `30000`.
   */
  meshJobTimeoutMs: number;

  /**
   * Reduce the number of buffers received from a mesh worker by copying
   * up to 32 KiB per geometry. `true` sends one buffer per small surface.
   * `"paged"` also groups small surfaces of one section into pages up to
   * 64 KiB. Keeping one surface retains its page. Animated and isolated
   * surfaces keyed by position always get their own buffer in both modes.
   * Each typed array keeps its own offset and length. Larger geometries
   * and the default (`false`) keep separate transfers per channel.
   *
   * @example
   * const world = new World({ compactMeshTransfers: "paged" });
   */
  compactMeshTransfers?: boolean | "paged";

  /**
   * Test four voxel words at a time when checking for empty sections
   * before worker dispatch. Useful with tall columns and large empty
   * ranges. Reads the current voxels on every check. Any nonzero word,
   * including metadata alone, still requests a mesh. Defaults to false.
   *
   * @example
   * const world = new World({ batchAirChecks: true });
   */
  batchAirChecks?: boolean;

  /**
   * Chunk sections the mesh dispatcher may start in about a frame, air
   * sections (which finish without a worker) included; the rest wait for
   * the next frame. Workers are refilled as their jobs finish, so this only
   * bounds the main thread's dispatch work. Defaults to `32`.
   */
  maxMeshesPerUpdate: number;

  /**
   * Regular (non-urgent) chunk mesh jobs running at once; each worker that
   * finishes takes the next nearest section. More stream terrain in sooner
   * and cost frame time: on a sprint flight (M5 Max) 2 drew a column about
   * 0.9 s after it came into range where 1 took 1.7 s, for about a
   * millisecond more a frame, and 3 or 4 doubled the slowest frames.
   * Capped by the mesh worker pool. Defaults to `2`.
   */
  meshJobsInFlight: number;

  /**
   * How long, in milliseconds, a finished re-mesh of a section already on
   * screen may wait for a ready neighbour to draw before it swaps in. The
   * re-mesh removes the wall the section drew against that neighbour while
   * it was missing, so swapping it in first opened a gap along the border.
   * `0` swaps every re-mesh in on arrival, the old behaviour. Read on every
   * apply, so it can be flipped for A/B timing. Defaults to `20000`, below
   * the 30 s mesh-job watchdog the held job still counts against.
   */
  borderSwapHoldMs: number;

  /**
   * Mesh workers for the world's own chunks, never more than the device has
   * cores. Each holds the mesher and its copy of the block registry (tens
   * of megabytes), so a page that loads few chunks, or runs on a device
   * short of memory, asks for fewer. Defaults to 4.
   */
  maxMeshWorkers: number;

  /**
   * Dedicated mesh workers reserved for client-originated voxel edits,
   * never more than `maxMeshWorkers`.
   */
  maxUrgentMeshWorkers: number;

  /**
   * World Y under which distant chunks are left unmeshed, trading the terrain
   * below it for a much larger render radius. Only chunks farther away than
   * {@link nearDetailRadius} are culled; the ones around the player always mesh
   * to the ground, and a chunk fills in the rest as the player approaches.
   * `null` (the default) meshes everything everywhere.
   *
   * Culling leaves the underside of distant terrain open, so this is only
   * invisible when something opaque sits over the cut — a cloud deck whose
   * lowest surface is above the cut line. Set it above that and distant
   * mountains read as hollow shells.
   *
   * For the same reason the cull applies only while the player is above this
   * line. Underneath it the deck is no longer in the way, so the world meshes
   * in full and gives up the range until they climb back over it.
   *
   * Only applies under {@link clientOnlyMeshing}; server-meshed worlds render
   * what they are sent.
   */
  distantDetailCullBelowY: number | null;

  /**
   * Chunk radius within which every sub-chunk level is meshed regardless of
   * {@link distantDetailCullBelowY}. Defaults to `10` chunks.
   */
  nearDetailRadius: number;

  /**
   * How far above {@link distantDetailCullBelowY} the player must climb before
   * culling resumes, having dropped below it. Falling below the line always
   * suspends culling immediately — the gap only delays switching it back on,
   * so that standing at the line does not flip the two states frame by frame.
   * Defaults to `8` blocks.
   */
  distantDetailCullHysteresis: number;

  /**
   * How many chunks may have their culled levels queued for meshing per world
   * update. Refinement is spread over frames and ordered nearest-first so
   * walking into a region never lands as one burst of mesh jobs. Defaults to
   * `4` chunks.
   */
  maxDetailRefinementsPerUpdate: number;

  /**
   * Whether whole chunk subtrees are hidden while the camera cannot see them.
   *
   * three.js culls per mesh, but it pays to walk the scene graph first: every
   * node is visited by the matrix pass and the culling pass whether or not it
   * ends up drawn, and a wide render radius is tens of thousands of visits per
   * frame. Testing one box per chunk and hiding the ones that miss lets the
   * renderer skip those branches outright.
   *
   * Requires a camera to be passed to {@link World.update}; without one there
   * is nothing to cull against and every chunk stays visible.
   */
  isCullingChunksByFrustum: boolean;

  /**
   * Blocks within which chunks stay visible even when the camera is looking
   * away from them, because geometry behind the camera still casts shadows into
   * the view. Defaults to `160` blocks, comfortably past the shadow cascades'
   * 128-block reach; shorten it below that and near shadows start vanishing as
   * the player turns.
   *
   * In blocks rather than chunks so that a world choosing a coarser chunk size
   * does not silently pin hundreds of chunks visible.
   */
  chunkCullShadowSafeDistance: number;

  /**
   * Whether to hide chunk sections the camera provably cannot see through the
   * terrain, walking the mesher-reported face-connectivity graph outward from
   * the camera's own section (Sodium-style occlusion culling). An enclosed
   * interior stops drawing the world around it. Requires
   * {@link WorldClientOptions.isCullingChunksByFrustum}, since the walk also
   * carries the frustum test.
   */
  isCullingChunksByOcclusion: boolean;

  /**
   * Whether a chunk joins the occlusion walk as open air from the moment it
   * is requested, until its own connectivity lands. A chunk with no node
   * blocks every path through it (the walk never turns back), so without
   * this the open terrain behind each still-loading chunk was culled and
   * popped in when the hole filled. `false` is the old behaviour; read when
   * each request is issued.
   */
  isOcclusionOpenAtPendingChunks: boolean;

  /**
   * Whether the occlusion walk keeps running for a spectating (noclip)
   * camera. A noclip camera can sit inside rock, where faces between solid
   * voxels are never meshed and it sees straight through to whatever the
   * walk would call hidden; so while any voxel the near plane can touch is
   * opaque the walk steps aside for frustum-only culling, and everywhere
   * else (open air, a cave it flew into) it culls exactly as it does for a
   * walking player. `false` suspends occlusion for the whole flight, the
   * old behaviour. Read every frame, so it can be flipped for A/B timing.
   */
  isCullingSpectatorByOcclusion: boolean;

  /**
   * Whether to leave out what is behind walls, floors and corners as seen
   * from the very block the camera is in, whichever way it looks. A worker
   * follows every line of sight out of that block through the loaded world,
   * by the solid blocks each section's mesh reports, and a section none of
   * whose shapes they reach is not drawn. It hides far more than
   * {@link isCullingChunksByOcclusion}, whose question is only whether air
   * leads somewhere: from a room inside a large building that is nearly all
   * of the building.
   *
   * What was in sight is remembered by block, so a walk through known rooms
   * asks nothing anew. Until an answer is there, and while the near plane is
   * inside a solid block, everything is drawn as without it; a wall that
   * opens shows what is behind it in the same frame. Shadows keep every
   * section: what is out of sight still shades what is not. Ask
   * {@link World.isBoxInSight} about anything else that stands in the world.
   *
   * It acts on every section the GPU does not pick for itself: all of them
   * with {@link regionArenas} `null` or its `culling: "cpu"`, and otherwise
   * only the meshes of buckets that are not batched. It needs
   * {@link clientOnlyMeshing}, a chunk size divisible by 4 and a height
   * divisible by 32. Read every frame once it was on at the world's start, so
   * it can be flipped for A/B timing. Off by default.
   * @example
   * // Many rooms on a phone: only the ones in sight cost draw calls.
   * const world = new World({
   *   regionArenas: null,
   *   isCullingChunksBySight: true,
   * });
   */
  isCullingChunksBySight: boolean;

  /**
   * Whether the occlusion walk also prunes sections past the fog's far edge,
   * where every fragment already resolves to pure fog color.
   */
  isCullingChunksByFog: boolean;

  /**
   * Blocks past the fog far edge a section may reach before fog culling hides
   * it, absorbing the difference between a section's center distance and the
   * nearest fragment the fog actually shades.
   */
  fogCullSlack: number;

  /**
   * Block distance out to which plant decoration (grass tufts, flowers — any
   * block the registry marks `isPlant`) is drawn. Beyond it those meshes are
   * hidden. `null` (the default) draws them everywhere.
   *
   * Plants cannot share a mesh with the terrain: each species is its own
   * double-sided alpha-tested material, so a chunk with grass and two flower
   * species costs three extra draw calls no matter how few blocks are in them.
   * Across a wide render disc that is most of the frame's draw calls spent on
   * geometry a metre wide, which past a couple of hundred blocks covers well
   * under a pixel.
   *
   * This hides whole meshes rather than fading them, so set it past the point
   * where a tuft is still resolvable or the boundary reads as a moving edge in
   * the ground cover.
   */
  plantDetailDistance: number | null;

  /**
   * Block distance out to which blocks' tufts ({@link Block.tufts}) are
   * drawn; beyond it a chunk's tuft batch is hidden and its canopies are
   * their plain cubes. `null` (the default) draws them everywhere. Like
   * {@link plantDetailDistance} it hides whole sections rather than fading,
   * so set it where a tuft's ragged edge no longer reads.
   */
  tuftDetailDistance: number | null;

  /**
   * Whether to use client-only meshing. When true, chunks are always meshed locally.
   * When false, server-provided meshes are used for initial chunk load.
   * Defaults to `true`.
   */
  clientOnlyMeshing: boolean;

  /**
   * When an edit or a light flood reaches beyond the loaded columns, let
   * the arriving column request its own meshes. Avoids retrying sections
   * that have no voxel data, including the one above the world ceiling.
   * Loaded neighbours still rebuild immediately. Off by default. Only
   * applies with {@link clientOnlyMeshing}.
   * @example
   * const world = new World({ deferUnloadedRemesh: true });
   */
  deferUnloadedRemesh?: boolean;

  /**
   * Has no effect. An arriving column always reads each affected rim
   * voxel once, however many display overrides filter the same
   * torchlight next to it.
   * @deprecated Rim reads are always batched; remove this option.
   */
  batchDisplayRims?: boolean;

  /**
   * The minimum light level even when sunlight and torch light levels are at zero. Defaults to `0.04`.
   */
  minLightLevel: number;

  /**
   * The fraction of the day that sunlight starts to appear. Defaults to `0.25`.
   */
  sunlightStartTimeFrac: number;

  /**
   * The fraction of the day that sunlight starts to disappear. Defaults to `0.7`.
   */
  sunlightEndTimeFrac: number;

  /**
   * The fraction of the day that sunlight takes to change from appearing to disappearing
   * or disappearing to appearing. Defaults to `0.1`.
   */
  sunlightChangeSpan: number;

  /**
   * How long a requested chunk may go unanswered before the request is presumed
   * lost and reissued, in milliseconds. Defaults to `5000`ms.
   */
  chunkRerequestIntervalMs: number;

  /**
   * How long a chunk may stay asked for with no data arriving before the
   * world reports it as unanswered, in milliseconds. The request itself is
   * retried every `chunkRerequestIntervalMs` meanwhile; the report names each
   * stuck chunk once per interval while it stays stuck, with how often it
   * was asked for and whether any request left this client. `0` turns the
   * report off. Defaults to `60000`ms.
   */
  chunkRequestOverdueMs: number;

  /**
   * The default render radius of the world, in chunks. Change this through `world.renderRadius`. Defaults to `8` chunks.
   */
  defaultRenderRadius: number;

  /**
   * Fraction of render distance where horizon fog starts. Defaults to `0.45`.
   */
  fogNearRenderRatio: number;

  /**
   * Fraction of render distance where horizon fog fully hides terrain. Defaults to `0.78`.
   */
  fogFarRenderRatio: number;

  /**
   * A fixed fog distance in blocks, independent of `renderRadius`. `null`
   * (the default) derives fog from `fogNearRenderRatio`/`fogFarRenderRatio`
   * as before, so fog moves every time the radius changes. Set it to hold
   * fog steady across radius changes — for example raising `renderRadius`
   * for a vista capture without paying for fog pushed out to match. Always
   * clamped to at most the current render distance (`world.fogDistance`,
   * `World.getBaseFogRange`).
   */
  fogDistance: number | null;

  /**
   * How the block atlas samples at glancing angles. `"nearest"` (the
   * default) is the original path: no mips, so a steep wall far from
   * straight-on aliases into streaks because there is no lower-resolution
   * level to fall back to. `"mip-aniso"` builds a full mip chain
   * (`NearestMipmapNearestFilter` — each level stays hard-edged, only the
   * level picked changes, so up-close texels stay exactly as crisp) plus
   * anisotropy 4 for the glancing-angle case specifically. Costs a mip
   * chain build per atlas upload and `gl.generateMipmap` after every
   * animated-tile patch (`AtlasTexture.flushAnimationPatches`); A/B before
   * defaulting a consumer to it. `World.setBlockTextureFiltering` flips it
   * live for an A/B run without rebuilding the world.
   */
  blockTextureFiltering: "nearest" | "mip-aniso";

  /**
   * Pixel storage per shared atlas for decoded, immutable image keyframes
   * passed to `applyBlockFrames`. Defaults to 0 (compose on demand). Set
   * a byte budget to prepare padded frames once during registration and
   * reuse them until the atlas is released. Leave off for mutable images.
   * Uncached frames, crossfades and single-cell textures still play live.
   * @example
   * const world = new World({ blockAnimationCacheBytes: 1024 * 1024 });
   */
  blockAnimationCacheBytes?: number;

  /**
   * The default dimension to a single unit of a block face texture. If any texture loaded is greater, it will be downscaled to this resolution.
   * Defaults to `8` pixels.
   */
  textureUnitDimension: number;

  /**
   * The flat colour {@link World.fillUnpaintedSurfaces} paints over a
   * surface still wearing the magenta-and-black unknown checker when there
   * is no better default to give it. A quiet warm grey by default, so a
   * stage with a missing texture reads as unfinished rather than broken.
   */
  unpaintedFallbackColor: string;

  /**
   * The exponent applied to the ratio that chunks are loaded, which would then be used to determine whether an angle to a chunk is worth loading.
   * Defaults to `8`.
   */
  chunkLoadExponent: number;

  /**
   * The options to create the sky. Defaults to `{}`.
   */
  skyOptions: Partial<SkyOptions>;

  /**
   * The options to create the clouds. Defaults to `{}`.
   */
  cloudsOptions: Partial<CloudsOptions>;

  /**
   * A volumetric cloud deck drawn beside (or instead of) the meshed one;
   * `null` draws none. Change it live with `World.setVolumetricClouds`.
   * Defaults to `null`.
   */
  volumetricCloudsOptions: Partial<VolumetricCloudsOptions> | null;

  /**
   * How far the far-terrain layer reaches past the viewer, in blocks, in a
   * world that serves far terrain (`farTerrain` in its INIT options). `0`
   * (the default) draws none. Change it through `world.farTerrainDistance`.
   */
  farTerrainDistance: number;

  /**
   * Linear RGB per class the world's far-terrain sampler emits, flattened
   * (`[r0, g0, b0, r1, ...]`), for a world whose descriptor names no
   * `materials` (with materials the layer paints each class from its
   * blocks' textures). An empty palette (the default) draws every class
   * grey.
   */
  farTerrainPalette: number[];

  /**
   * World-scale RGBA maps for selected far walls and ground surfaces,
   * with alpha as their self-lighting mask. Omit for ordinary block faces.
   * @example
   * new World({ farTerrainWallMaps: { maps: { 2: new Uint8Array(1024).fill(80) } } });
   */
  farTerrainWallMaps?: FarWallMaps;

  /**
   * Draw the far terrain's global sea and seabed. Defaults to true. Set
   * this to false at construction on a world with only local bodies of
   * water. The layer still draws lakes and rivers from its tile samples.
   *
   * @example
   * new World({ farTerrainDistance: 384, farTerrainSea: false });
   */
  farTerrainSea?: boolean;

  /**
   * Join adjacent floating land cells of equal top and bottom into rows
   * for smaller far meshes. Useful for long, flat spans. Defaults to false.
   *
   * @example
   * new World({ farTerrainDistance: 384, farTerrainMergeSkyFaces: true });
   */
  farTerrainMergeSkyFaces?: boolean;
  /**
   * Resolve the frame's distant tiles before culling local sections.
   * Useful for fast movement through tall, progressively meshed columns.
   * An opaque tile can cover a partial column on the very frame the tile
   * arrives. Runs the distant pass before physics and uses the last sky
   * direction for distant shadows. With reuseSectionVisibility, the
   * first mesh attaching under a presented tile also waits for the next
   * camera pass. With clientOnlyMeshing and streamCorridor.betweenFrames,
   * the tile stays until each required local section first displays,
   * even after a long pause. Defaults to false.
   *
   * @example
   * new World({ farTerrainDistance: 384, farTerrainSyncVisibility: true });
   */
  farTerrainSyncVisibility?: boolean;

  /**
   * Duration of the dissolve between distant tile resolutions in
   * milliseconds (default 450). Use zero to switch complete tiles in
   * one frame during fast travel. This can make detail changes more
   * apparent. Does not change the handoff to local chunk meshes.
   *
   * @example
   * new World({ farTerrainDistance: 384, farTerrainFadeMs: 0 });
   */
  farTerrainFadeMs?: number;

  /** The far water plane's colour. Defaults to a deep sea blue. */
  farTerrainWaterColor: string;

  /** Top colour of far floating land, without a `skyMaterial`. */
  farTerrainSkyTopColor: string;

  /** Underside and wall colour of far floating land, without a `skyMaterial`. */
  farTerrainSkySideColor: string;

  /**
   * Set to `true` when the server measures distant tree crowns from the
   * top of floating land. Samples without floating land then have no trees.
   * Defaults to `false`, measuring every tree from the terrain height.
   * @example
   * new World({ farTerrainDistance: 384, farTerrainSkyCanopy: true });
   */
  farTerrainSkyCanopy?: boolean;
  /**
   * Share identical 16 × 16 far face layers on upload. Useful when a
   * large palette repeats textures across sides or material classes.
   * Off by default. The remaining distinct layers must fit the device.
   * @example
   * new World({ farTerrainDistance: 384, farTerrainShareLayers: true });
   */
  farTerrainShareLayers?: boolean;

  /**
   * Give each floating column the material selected by the tile's `colors`
   * sample. Ground and floating land then share a class at the same x, z.
   * Defaults to `false`, using the descriptor's `skyMaterial` throughout.
   * @example
   * new World({ farTerrainDistance: 384, farTerrainSkyClasses: true });
   */
  farTerrainSkyClasses?: boolean;
  /**
   * Preserve sparse, one-block features supplied by the server's far
   * sampler beyond the loaded chunks. Uses the terrain materials and
   * coverage mask. Off by default. Has no effect on physics or edits.
   * @example
   * new World({ farTerrainDistance: 384, farTerrainDetailVoxels: true });
   */
  farTerrainDetailVoxels?: boolean;

  /**
   * Add stepped beds to the deep material of distant cliffs. Off by
   * default. Pass true for a bed every 24 blocks or set the dimensions.
   * @example
   * new World({ farTerrainDistance: 384, farTerrainStrata: true });
   */
  farTerrainStrata?: boolean | FarTerrainStrata;

  /**
   * Draw only floating land and its trees in the far layer. Omits terrain,
   * the sea and its bed, and implies `farTerrainSkyCanopy`. Defaults to
   * `false`. Detailed chunks and their water are unaffected.
   * @example
   * new World({ farTerrainDistance: 384, farTerrainFloatingOnly: true });
   */
  farTerrainFloatingOnly?: boolean;

  /**
   * With the far layer on, fog starts at this fraction of the render
   * distance and closes at the far layer's edge, so loaded terrain stays
   * nearly clear and the far layer fades into haze. Defaults to `0.6`.
   */
  farTerrainFogNearRatio: number;

  /**
   * With the far layer on, fog closes at this multiple of its reach. Past
   * `1` the layer's far stretch stays partly clear (a range 850 blocks off
   * is about half hazed at 1.6 with a 1024 reach) and the layer thins into
   * the haze across its outer `farTerrainEdgeBand`. Defaults to `1`.
   */
  farTerrainFogFarRatio: number;

  /**
   * The outer share of the far layer's reach across which it thins into
   * the haze, so its edge never cuts against the sky. Defaults to `0.1`.
   */
  farTerrainEdgeBand: number;

  /**
   * How many blocks of the loaded area's outer edge hand over to the far
   * layer across a dithered band, up to half a chunk; 0 leaves the edge
   * hard. Defaults to `0`: the band dithers by screen pixel, which
   * shimmers as the view moves, and over anything standing off the ground
   * (a floating island, a tall crown) it interleaves two different shapes.
   */
  farTerrainSeamBand: number;

  /**
   * Compile out the transition on both sides of a zero-width seam. Opaque
   * chunk fragments no longer need a coverage lookup or a discard, allowing
   * early depth rejection. The distant layer still masks loaded columns.
   * Off by default. A positive farTerrainSeamBand at construction keeps
   * the adjustable shader. Otherwise, when enabled, the edge stays hard
   * for the lifetime of the world even if the band is changed later.
   *
   * @example new World({ fixedFarTerrainSeam: true })
   */
  fixedFarTerrainSeam?: boolean;

  /**
   * Starting values for the chunk shading's numeric uniforms (their nodes
   * are shared by every material, so they are set, never replaced).
   * Defaults to `{}`.
   */
  chunkUniformValues: Partial<Record<keyof ChunkRenderer["uniforms"], number>>;

  /**
   * The threshold to force the server's time to the client's time. Defaults to `0.1`.
   */
  timeForceThreshold: number;

  /**
   * The interval between each time the world requests the server for its stats. Defaults to 500ms.
   */
  statsSyncInterval: number;

  maxLightsUpdateTime: number;

  /**
   * Budgets, capacities, and quality tier of the local light emitter system
   * (`world.localLights`). See {@link LocalLightsOptions} for the knobs;
   * defaults make an unconfigured world pay nothing.
   */
  localLights: Partial<LocalLightsOptions>;

  /**
   * Whether to use web workers for light calculations. Defaults to true.
   */
  useLightWorkers: boolean;

  /**
   * Maximum concurrent light workers. Defaults to 2.
   */
  maxLightWorkers: number;

  /**
   * Maximum number of retries for stale light jobs before falling back to sync. Defaults to 3.
   */
  lightJobRetryLimit: number;

  /**
   * Whether to merge chunk geometries to reduce draw calls. Useful for mobile. Defaults to false.
   */
  mergeChunkGeometries: boolean;

  /**
   * Jobs allowed to wait for a free mesh or light worker before the oldest
   * are shed. Dispatch is already gated on free worker slots, so this is the
   * backstop that keeps a future caller from parking unbounded serialized
   * chunk payloads in a pool queue. Defaults to `8`.
   */
  maxQueuedWorkerJobs: number;

  /**
   * Distinct voxels tracked by {@link World.getPreviousValueAt}. The history
   * is a debugging convenience, not gameplay state, so it evicts oldest-first
   * instead of growing with every voxel a session ever edits. Defaults to
   * `4096`.
   */
  maxVoxelHistoryVoxels: number;

  /**
   * Previous values retained per voxel. Defaults to `4`.
   */
  maxVoxelHistoryPerVoxel: number;

  /**
   * Renderer heap watchdog thresholds. See {@link MemoryPressureOptions}.
   */
  memoryPressure: Partial<MemoryPressureOptions>;

  /**
   * Shared buffers for the terrain most sections are made of: the opaque
   * blocks, leaves, plants and tufts, drawn a whole region at a time. See
   * {@link ChunkRegionArenasOptions}, whose `culling` says whether the GPU
   * or the CPU picks what a pass draws. `null` disables batching and keeps
   * per-section meshes.
   */
  regionArenas: ChunkRegionArenasOptions | null;

  /**
   * Extra blocks around each plane of the main GPU terrain cull. Small
   * translations within this margin reuse the visible sections. By default a turn
   * or a change to a section still refreshes the list. A larger value
   * trades extra triangles at the edges for fewer compute dispatches.
   * Must be finite and nonnegative. Defaults to 0 (exact view).
   * @example
   * const world = new World({ gpuTerrainCullPadding: 0.125 });
   */
  gpuTerrainCullPadding?: number;

  /**
   * Extra blocks around the shadow camera's GPU terrain section list.
   * The same shadow camera can reuse a list during small translations.
   * A different cascade or uncovered frustum refreshes the list. Geometry
   * changes also refresh it by default. This never moves the shadow map
   * or its clipping planes.
   * Larger values trade extra clipped triangles for fewer compute passes.
   * Defaults to 0 (exact view). Must be finite and nonnegative.
   * @example
   * const world = new World({ gpuTerrainShadowCullPadding: 0.5 });
   */
  gpuTerrainShadowCullPadding?: number;

  /**
   * Reuse a padded GPU terrain list through small rotations when the
   * previous planes cover the new view across the bucket's bounds.
   * Applies independently to positive {@link gpuTerrainCullPadding} and
   * {@link gpuTerrainShadowCullPadding} margins.
   * Defaults to false. A stale or very wide bound can reduce reuse.
   * @example
   * const world = new World({
   *   gpuTerrainCullPadding: 1,
   *   reuseGpuTerrainTurns: true,
   * });
   */
  reuseGpuTerrainTurns?: boolean;

  /**
   * Reuse padded GPU terrain lists when updated sections lie completely
   * outside the original padded view. Tests a single bound per change and
   * view. A moved bound or a buffer resize still invalidates the list.
   * Off by default. Each camera needs a positive {@link gpuTerrainCullPadding}
   * or {@link gpuTerrainShadowCullPadding} to benefit.
   * @example
   * const world = new World({
   *   gpuTerrainCullPadding: 1,
   *   reuseGpuTerrainOffscreenUpdates: true,
   * });
   */
  reuseGpuTerrainOffscreenUpdates?: boolean;

  /**
   * Cull rigid, shared GPU terrain against each section's axis-aligned
   * bounds. Helps narrow views and tall sections. Outward rounding keeps
   * edge faces visible. Per-block materials, fluids and swaying cutouts
   * keep their spheres. Off by default. No effect with regionArenas: null.
   *
   * @example
   * const world = new World({ tightGpuTerrainBounds: true });
   */
  tightGpuTerrainBounds?: boolean;

  /**
   * Locate wide colliders, block lights and display overrides in the network
   * decode workers.
   * Reduces main-thread work for tall, sparsely lit columns. Off by default.
   * Dense or partial columns and synchronous loads keep the local scan.
   * The block registry must stay fixed after initialization. Light profiles
   * and edits to loaded voxels can still change.
   *
   * @example
   * const world = new World({ indexedBlockScans: true });
   */
  indexedBlockScans?: boolean;

  /**
   * Locate display override voxels in decode workers, sharing a pass with
   * `indexedBlockScans` when both are on. Off by default. Only active with
   * display overrides. If the hint is unavailable or edited before relighting,
   * the column is scanned locally. Use chunk setters for edits during arrival.
   *
   * @example
   * const world = new World({ indexedDisplayScans: true });
   */
  indexedDisplayScans?: boolean;

  /**
   * Places whose water has a look of its own, each a box of the world: a
   * milky hot spring in a cave, a dyer's vat. Water over and under a box
   * stays as it is, which a region's look (`Chunk.waterTints`) cannot do.
   * Read when a chunk is meshed. None by default.
   *
   * @example
   * const world = new World({
   *   waterPlaces: [
   *     { min: [78, 9, -25], max: [98, 14, -5], color: "#8fd6cf", amount: 1 },
   *   ],
   * });
   */
  waterPlaces?: readonly WaterPlace[];

  /**
   * Keep server block edits in delivery order across replacement loads.
   * For an ordered connection where a complete voxel snapshot includes all
   * earlier writes. New edits wait for the replacement data before being
   * compared with it. Mesh refreshes alone do not supersede edits. Off by
   * default. Local predicted edits keep the normal queue.
   *
   * @example
   * const world = new World({ orderedChunkReloads: true });
   */
  orderedChunkReloads?: boolean;

  /**
   * Pack new GPU sections side by side so adjacent writes can be sent
   * together. Saves upload calls during streaming. A section that grows
   * on its first edit may have to move, then retains normal headroom.
   * Tracks the material buckets used by each section so an edit, visibility
   * change or fade skips unrelated draws. The index lasts until eviction.
   * The GPU merge writes triangle indices at their final vertex offsets.
   * Complete worker UV and light arrays also go straight to the slot.
   * On WebGPU, batch up to 1 MiB of aligned edits to resident geometry
   * in one mapped upload per cull. Other edits use ordinary updates.
   * Default false. Does not change how individual meshes are drawn.
   *
   * @example
   * const world = new World({ compactGpuTerrain: true });
   */
  compactGpuTerrain?: boolean;

  /**
   * Store a rigid GPU section's id in the spare fourth component of
   * quantized positions. Saves four bytes per vertex and one upload per
   * fresh vertex range. Only rigid shared atlas draws with at most 65,536
   * section slots qualify. Float, wind and per-block draws retain separate
   * ids. Complete worker byte normals on this path widen directly into
   * the GPU slot without an intermediate section array. Missing or mixed
   * normals use the usual merge. Off by default. Can be combined with
   * `compactGpuTerrain`.
   *
   * @example
   * const world = new World({ packGpuSectionIds: true });
   */
  packGpuSectionIds?: boolean;

  /**
   * Upload one source word per ordinary terrain quad. The GPU expands
   * the original six indices when packing a section for drawing. A
   * section with custom triangles falls back intact. Trades encoding
   * and compute work for less upload traffic during streaming. Keeps
   * the same buffer capacity. Off by default. Requires GPU terrain.
   *
   * @example
   * const world = new World({ packGpuTerrainQuads: true });
   */
  packGpuTerrainQuads?: boolean;

  /**
   * Reuse unchanged draw bindings on GPU terrain buckets. Camera
   * culling, indirect draws and shared uniforms still run. Graphs with
   * custom per-object work or extra storage keep the usual refresh.
   * Off by default. Requires GPU terrain.
   *
   * @example
   * const world = new World({ reuseGpuTerrainBindings: true });
   */
  reuseGpuTerrainBindings?: boolean;

  /**
   * Compare vertex and index data on in-place GPU terrain remeshes,
   * including the retained prefix when a section shrinks or grows. A change in
   * winding can upload only the affected index span. Trades CPU work for
   * smaller GPU uploads. Growth always writes the newly live suffix. New
   * slots and replacements after arena growth use full writes. Off by
   * default. Requires compactGpuTerrain.
   *
   * @example
   * const world = new World({ compactGpuTerrain: true, reuseGpuTerrainVertices: true });
   */
  reuseGpuTerrainVertices?: boolean;

  /**
   * Avoid rechecking sibling GPU terrain buckets for each draw in a
   * prepared view. A new frame, camera or view matrix, a changed section
   * or a bucket entering or leaving the group forces a fresh sweep.
   * The first two distinct margins each share one read-only storage
   * binding per sweep for their six planes. Every draw still checks its
   * own list. Useful with many materials or transparency passes.
   * Off by default.
   * @example
   * const world = new World({ reuseGpuTerrainSweep: true });
   */
  reuseGpuTerrainSweep?: boolean;

  /**
   * Give a replacement section the column's last visibility and foliage
   * decisions immediately, including while a distant tile covers the
   * column. Reuse the reached mask inside the shadow-safe ring until
   * the eye section or connectivity changes. Frustum and fog are tested
   * per view on first use. Only touch levels whose visibility changed.
   * Lend loaded column addresses to the distant coverage pass to avoid
   * rebuilding them as new sections arrive. Useful for tall columns. Off by
   * default, which asks the next visibility walk to update every level.
   * Requires frustum culling.
   * @example
   * const world = new World({ reuseSectionVisibility: true });
   */
  reuseSectionVisibility?: boolean;

  /**
   * By default chunk and cascade culling update the camera and its
   * children. Set false to update just the parent chain and camera for
   * those tests. Audio listeners and held props then update with the
   * scene draw. Leave enabled if a child must run before a cull.
   * @example
   * const world = new World({ updateCameraChildrenOnCull: false });
   */
  updateCameraChildrenOnCull?: boolean;

  /**
   * Defer the scene walk of invisible mesh, sprite, line and points
   * leaves attached directly to the world. Defaults to false. Custom
   * matrix hooks, cameras and objects with children keep updating.
   * A deferred leaf catches up on the first walk after it becomes
   * visible. Keep the default when reading hidden matrixWorld values
   * directly, or call updateWorldMatrix(true, false) before such a read.
   * @example
   * const world = new World({ deferHiddenLeafMatrices: true });
   */
  deferHiddenLeafMatrices?: boolean;
  /**
   * Maintain an ordered list and a numeric address index of live chunks.
   * Useful when many independent bodies sample different columns each frame.
   * Trades a few references per loaded chunk and work on load and eviction
   * for fewer temporary strings and map probes. Reuse the loaded footprint
   * and address strings for pending columns up to radius 32.
   * Retries always check the live pipeline. Off by default.
   *
   * @example
   * const world = new World({ indexedChunkLookups: true });
   */
  indexedChunkLookups?: boolean;

  /**
   * Opaque blocks with a block-wide `customizeMaterial` shader to
   * batch on the GPU. Each named material gets its own buffers and one
   * indirect draw per pass across all its sections. Choose frequently
   * repeated blocks. Names match the registry case-insensitively.
   *
   * Includes static blocks and mesh-time patterns, even when a pattern
   * has block entity data. Stage changes must remesh the section.
   * Defaults to none. Shared materials already batch. Displaced, animated
   * and per-face materials keep their usual path, as does a world with
   * `regionArenas: null`. Set the shader before the first meshes arrive.
   * @example
   * const world = new World({ gpuOpaqueBlocks: ["Andesite"] });
   */
  gpuOpaqueBlocks?: readonly string[];

  /**
   * Names of static, non-shadow-casting standalone cutouts that can
   * share one GPU bucket. Useful for families of small atlas shapes with
   * a common depth-writing material. Names are case insensitive. Empty by
   * default. Requires region arenas and order-independent transparency.
   * Independent surfaces, animation, glass, plants and shader overrides
   * keep their original paths. Configure before the first meshes arrive.
   * @example
   * const world = new World({
   *   orderIndependentTransparency: defaultOrderIndependentTransparencyOptions,
   *   gpuStandaloneCutouts: ["Lattice", "Grille"],
   * });
   */
  gpuStandaloneCutouts?: readonly string[];

  /**
   * Static, unframed see-through blocks sharing a blended atlas draw.
   * Names are case insensitive. Defaults to none. Requires client meshing,
   * region arenas and order-independent transparency. Only non-shadow-casting blocks
   * that write no depth qualify. Fluids, plants, independent textures,
   * glass optics and shader overrides keep their own materials.
   *
   * Translucent shadows need each block's own light transmission and
   * disable the group. Enabling them later, declaring glass or changing
   * a shader retires the affected members for this session. Loaded
   * sections switch as the normal mesh queue rebuilds them.
   * @example
   * const world = new World({
   *   orderIndependentTransparency: defaultOrderIndependentTransparencyOptions,
   *   gpuBlendedBlocks: ["Haze", "Mist"],
   * });
   */
  gpuBlendedBlocks?: readonly string[];

  /**
   * Batch fluid touching see-through solids in its own GPU draw per
   * fluid. Useful for worlds with many windows into water. The separate
   * bucket also draws the back faces that measure the water's thickness.
   * Defaults to false. Requires region arenas and order-independent
   * transparency. Sorted water keeps its individual meshes.
   * @example
   * const world = new World({
   *   orderIndependentTransparency: defaultOrderIndependentTransparencyOptions,
   *   gpuWindowedFluids: true,
   * });
   */
  gpuWindowedFluids?: boolean;

  /**
   * Slots in the shared cutout buckets' sway-profile uniform table (one
   * vec4 pair each). Slot 0 is reserved for "no sway", so a world can
   * register one fewer distinct profile than this. Defaults to `16`.
   */
  swayProfileCapacity: number;

  /**
   * Per-frame time budget for applying completed regular mesh results on
   * the main thread, in milliseconds. At least one result always applies
   * per frame; the budget is checked after each apply. Urgent (player-edit)
   * results and the initial join flow bypass the budget entirely.
   * With indexedChunkLookups, a separate slice of the same duration
   * retires distant chunks during play, at least maxProcessesPerUpdate
   * at a time. Defaults to `3`.
   */
  meshApplyBudgetMs: number;

  /**
   * Optional second limit for the regular mesh queue, in decoded geometry
   * bytes per frame. Useful when fast CPU attachment schedules more GPU
   * writes than the next draw can absorb. Uses {@link World.meshApplyStats}
   * bytes, which need not equal the driver's final upload size.
   *
   * By default, finish the section that crosses this limit. See
   * {@link preflightMeshUploads} to check the next result before applying it.
   * Frames borrowing extra time for fresh terrain scale the allowance by
   * elapsed frame time at the same 60 Hz reference rate as chunk requests.
   * Urgent edits, immediate arrivals and initial loading bypass the limit.
   * Omit or set to 0 for no limit.
   *
   * @example
   * const world = new World({ meshApplyBudgetMs: 1, meshApplyBudgetBytes: 512 * 1024 });
   */
  meshApplyBudgetBytes?: number;

  /**
   * Check the next queued section's decoded size against the unused
   * {@link meshApplyBudgetBytes} allowance. Once a nonempty section lands,
   * stop before a result that would exceed the allowance. A section can
   * wait for bytes only once, even across a border hold. Expired border
   * swaps use the same queue without renewing the hold.
   * The first nonempty result and fresh uploads
   * in the prioritized travel lead always proceed, even when oversized.
   * Can delay distant terrain and rebuilds. Defaults to false and has
   * no effect without a positive byte budget.
   *
   * @example
   * new World({ meshApplyBudgetBytes: 512 * 1024, preflightMeshUploads: true });
   */
  preflightMeshUploads?: boolean;

  /**
   * Minimum duration in milliseconds of an isolated long frame before
   * queued mesh uploads can borrow extra time from the streaming budget.
   * A single pause can otherwise cause a second spike from buffer writes.
   * Consecutive long frames always allow catch-up, even below this limit.
   * Requests, worker refills, and immediate uploads are unaffected.
   * Defaults to 0 (allow catch-up after every long frame).
   */
  meshApplyCatchUpMs?: number;

  /**
   * Draw every blended surface order-independently (see
   * {@link OrderIndependentTransparencyOptions}): water, glass, the
   * translucent texels of any see-through block, and every transparent
   * material in the world's scene, accumulated in any order and composited
   * once. Requires the host to draw the world with `World.renderFrame` into
   * a render target with a float depth texture; a frame that cannot
   * accumulate says why and draws its layers in list order. `null` (the default) keeps the sorted pipeline: per-face
   * sorting, medium bands and the per-pixel water side of glass.
   */
  orderIndependentTransparency: OrderIndependentTransparencyOptions | null;

  /**
   * Draw see-through blocks (foliage, glass) in one pass. The renderer draws
   * a see-through mesh of two-sided faces twice, its back faces and then its
   * front faces. Neither way of blending needs that: a cutout writes depth,
   * so its nearest texel wins in any order, and the quads of a blended mesh
   * are sorted back to front or add up in any order. Halves the draws of
   * foliage and glass where each draw is dear, such as on a phone. Texels
   * of a cutout that are neither clear nor solid blend with the rest of
   * their section in mesh order. Off by default.
   *
   * @example
   * const world = new World({ singlePassSeeThrough: true });
   */
  singlePassSeeThrough?: boolean;

  /**
   * The optional rendering effects the world starts with (see
   * {@link WorldRenderEffects}; `World.setRenderEffects` switches them
   * later). Defaults to `DEFAULT_WORLD_RENDER_EFFECTS` (the `medium`
   * preset: glass panes on, translucent shadows off).
   */
  renderEffects: Partial<WorldRenderEffects>;

  /**
   * Water 2.0's settings (`WaterSettings`: the shared wave field, ripples,
   * caustics, reflections, the waterline, foam), laid over the defaults and
   * over `renderEffects.water`. Leave it out for the default water; change
   * it later with `World.setWater`.
   *
   * @example
   * ```ts
   * new VOXELIZE.World({ water: { foam: { enabled: true } } });
   * ```
   */
  water: WaterSettingsInput;
};

/**
 * Tunables for the per-region `BatchedMesh` arenas that batch every
 * section of a batched chunk bucket into a few multi-draw calls per region.
 */
export type ChunkRegionArenasOptions = {
  /**
   * The width and depth of a region, in chunk columns. Every section whose
   * chunk falls inside the same region shares one `BatchedMesh`.
   */
  regionSizeInChunks: number;

  /**
   * Vertices a page of a region holds. A region is pages that never grow:
   * one that fills opens another, so what one frame uploads when a region
   * gains room is one page (about 9 MB at the default), never the whole
   * region. Larger pages mean fewer draws, smaller ones smaller uploads; a
   * section larger than a page gets a page of its own.
   */
  pageVertexCapacity: number;

  /**
   * Vertices the first page of a region holds, each further one twice as
   * many up to {@link pageVertexCapacity}. A bucket with little in it, the
   * flowers of a small map, then never holds a full page's memory. Only read
   * with `culling: "cpu"`. Every page is full size by default.
   */
  firstPageVertexCapacity?: number;

  /**
   * Multiplier applied to a section's vertex/index count when reserving its
   * arena slot, so small remeshes update in place instead of reallocating.
   */
  slotSlack: number;

  /**
   * Index capacity per vertex of capacity. Quad geometry uses six indices for
   * every four vertices, hence the 1.5 default.
   */
  indexPerVertexRatio: number;

  /**
   * What picks the sections a pass draws. `"gpu"`: a compute pass packs a
   * bucket's visible sections into one indirect draw. `"cpu"`: each page
   * lists its visible sections itself and draws each from the shared
   * buffers with a plain draw call, in the view and in every shadow map.
   * That takes no compute, no storage buffers and no indirect draws, for a
   * device whose WebGPU does not survive them, at a fraction of what a mesh
   * per section costs. Blocks with a material of their own stay meshes, and
   * {@link WorldClientOptions.isCullingChunksBySight} works on every
   * section. The options that tune the GPU path do nothing. `"gpu"` by
   * default.
   * @example
   * const world = new World({
   *   regionArenas: {
   *     culling: "cpu",
   *     regionSizeInChunks: 32,
   *     // Up to here a page's indices take two bytes each.
   *     pageVertexCapacity: 65_535,
   *     firstPageVertexCapacity: 1 << 14,
   *     slotSlack: 1.1,
   *     indexPerVertexRatio: 1.5,
   *   },
   * });
   */
  culling?: "gpu" | "cpu";
};

export const defaultWorldClientOptions: WorldClientOptions = {
  maxChunkRequestsPerUpdate: 12,
  maxProcessesPerUpdate: 4,
  maxUpdatesPerUpdate: 1000,
  maxOptimisticClientUpdates: 4000,
  maxImmediateServerUpdates: 500,
  lightJobTimeoutMs: 20000,
  lightSnapshotBudgetBytes: 96 * 1024 * 1024,
  meshJobTimeoutMs: 30000,
  maxLightsUpdateTime: 5, // ms
  maxMeshesPerUpdate: 32,
  meshJobsInFlight: 2,
  borderSwapHoldMs: 20000,
  maxMeshWorkers: 4,
  maxUrgentMeshWorkers: 4,
  skipIdleShadowSetup: false,
  isCullingChunksByFrustum: true,
  chunkCullShadowSafeDistance: 160,
  isCullingChunksByOcclusion: true,
  isOcclusionOpenAtPendingChunks: true,
  isCullingSpectatorByOcclusion: true,
  isCullingChunksBySight: false,
  isCullingChunksByFog: true,
  fogCullSlack: 16,
  plantDetailDistance: null,
  tuftDetailDistance: null,
  distantDetailCullBelowY: null,
  nearDetailRadius: 10,
  distantDetailCullHysteresis: 8,
  maxDetailRefinementsPerUpdate: 4,
  clientOnlyMeshing: true,
  minLightLevel: 0.04,
  chunkRerequestIntervalMs: 5000,
  chunkRequestOverdueMs: 60_000,
  defaultRenderRadius: 6,
  fogNearRenderRatio: 0.45,
  fogFarRenderRatio: 0.78,
  fogDistance: null,
  blockTextureFiltering: "nearest",
  textureUnitDimension: 8,
  unpaintedFallbackColor: "#8f8a84",
  chunkLoadExponent: 8,
  skyOptions: {},
  cloudsOptions: {},
  volumetricCloudsOptions: null,
  farTerrainDistance: 0,
  farTerrainPalette: [],
  farTerrainSea: true,
  farTerrainMergeSkyFaces: false,
  farTerrainSyncVisibility: false,
  farTerrainWaterColor: "#2d6a9a",
  farTerrainSkyTopColor: "#6f9d4e",
  farTerrainSkySideColor: "#6e665c",
  farTerrainSkyCanopy: false,
  farTerrainShareLayers: false,
  farTerrainSkyClasses: false,
  farTerrainDetailVoxels: false,
  farTerrainStrata: false,
  farTerrainFloatingOnly: false,
  farTerrainFogNearRatio: 0.6,
  farTerrainFogFarRatio: 1,
  farTerrainEdgeBand: 0.1,
  farTerrainSeamBand: 0,
  chunkUniformValues: {},
  sunlightStartTimeFrac: 0.25,
  sunlightEndTimeFrac: 0.7,
  sunlightChangeSpan: 0.15,
  timeForceThreshold: 0.1,
  statsSyncInterval: 500,
  localLights: {},
  useLightWorkers: true,
  maxLightWorkers: 4,
  lightJobRetryLimit: 3,
  mergeChunkGeometries: false,
  maxQueuedWorkerJobs: 8,
  maxVoxelHistoryVoxels: 4096,
  maxVoxelHistoryPerVoxel: 4,
  memoryPressure: {},
  regionArenas: {
    regionSizeInChunks: 8,
    pageVertexCapacity: 1 << 18,
    slotSlack: 1.1,
    indexPerVertexRatio: 1.5,
  },
  swayProfileCapacity: 16,
  meshApplyBudgetMs: 3,
  orderIndependentTransparency: null,
  renderEffects: {},
  water: {},
};

/**
 * The options defined on the server-side, passed to the client on network joining.
 */
export type WorldServerOptions = {
  /**
   * The number of sub-chunks that divides a chunk vertically.
   */
  subChunks: number;

  /**
   * The width and depth of a chunk, in blocks.
   */
  chunkSize: number;

  /**
   * The height of a chunk, in blocks.
   */
  maxHeight: number;

  /**
   * The maximum light level that propagates in this world, including sunlight and torch light.
   */
  maxLightLevel: number;

  /**
   * The minimum chunk coordinate of this world, inclusive.
   */
  minChunk: [number, number];

  /**
   * The maximum chunk coordinate of this world, inclusive.
   */
  maxChunk: [number, number];

  /**
   * The gravity of everything physical in this world.
   */
  gravity: number[];

  /**
   * The minimum bouncing impulse of everything physical in this world.
   */
  minBounceImpulse: number;

  doesTickTime: boolean;

  /**
   * The air drag of everything physical.
   */
  airDrag: number;

  /**
   * The fluid drag of everything physical.
   */
  fluidDrag: number;

  /**
   * The density of the fluid in this world.
   */
  fluidDensity: number;

  /**
   * The time per day in seconds.
   */
  timePerDay: number;

  /**
   * The nominal water level of this world, in blocks.
   */
  waterLevel: number;

  /**
   * The server's world seed. Shared cosmetic randomness — the cloud deck, the
   * shooting-star schedule — derives from it so every client of one world
   * sees the same sky.
   */
  seed: number;

  /**
   * How far a player's voice carries, in blocks: where its distance falloff
   * reaches silence. `null` or absent when the world has no voice (see
   * `VoiceChat`).
   */
  voiceRange?: number | null;
};

/**
 * The options to create a world. This consists of {@link WorldClientOptions} and {@link WorldServerOptions}.
 */
export type WorldOptions = WorldClientOptions & WorldServerOptions;
