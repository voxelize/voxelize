/**
 * Stable identity of a registered local light. Packed `index:20 | generation:12`;
 * `0` is the invalid handle. Handles are plain numbers: storable, comparable,
 * and allocation-free.
 */
export type LightHandle = number;

export const INVALID_LIGHT_HANDLE: LightHandle = 0;

export type LightShape = "point" | "spot" | "capsule";

export type LightShadowPolicy =
  | "none" //        analytic only; may leak through occluders
  | "voxelMask" //   masked by the baked flood field (static sources only)
  | "shadowMap"; //  requests a shadow slot; honored by the shadow phase (Engine PR B)

export interface FlickerProfile {
  /** Hz of the primary intensity wobble. */
  speed: number;
  /** 0..1 fraction of intensity the wobble spans. */
  amplitude: number;
}

export interface LocalLightDescriptor {
  shape: LightShape;
  /** Linear RGB, each 0..1. Exactly one of `color` | `colorTemperatureK`. */
  color?: [number, number, number];
  /** Kelvin, converted once at registration (1800K torch .. 6500K daylight). */
  colorTemperatureK?: number;
  /** Peak contribution in tonemapped-scene-relative units; 1.0 is a full torch. */
  intensity: number;
  /** Hard cutoff in blocks; falloff reaches exactly 0 here. */
  range: number;
  /**
   * Static sources are maskable by the flood field and assert that
   * `setPosition` will never be called on them.
   */
  isStatic: boolean;
  shadowPolicy: LightShadowPolicy;
  /** Spot only: axis the cone opens around. */
  direction?: [number, number, number];
  /** Spot only: full outer cone angle in degrees. */
  angleDeg?: number;
  /** Spot only: inner full-brightness cone as a fraction of the outer. */
  innerRatio?: number;
  /** Capsule only: second endpoint relative to the position. */
  endOffset?: [number, number, number];
  /**
   * Scales this light's analytic contribution — and, with it, the coverage
   * claim that suppresses the baked flood term. `1` (default): the light's
   * full visible output is analytic wherever it reaches. Lower values lean
   * on the flood base instead (useful for aggregated dense fields whose few
   * proxy records cannot reproduce a distributed glow).
   */
  analyticShare?: number;
  /** Shader-evaluated intensity wobble; never touches selection or packing. */
  flicker?: FlickerProfile;
  /** Additive selection-score bias for gameplay-critical lights. */
  priorityBias?: number;
  /**
   * Experimental, not effective yet: with the world's
   * `renderEffects.fixtureShadows` on (in no preset), this light's shadow
   * maps start at `FIXTURE_SHADOW_NEAR` (0.2 block) instead of half a block
   * out and its lookups take eight more taps, so its own cap and bars could
   * occlude it. Measured on a lamp whose roof and base sit flush on its
   * glowing core, it changes nothing: the anchor (the centroid of every
   * dynamic-pattern variant's emissive faces) sits on the ground variant's
   * roof, and flush caps would need an area light's penumbra. See the glass
   * and light docs page. Needs `shadowPolicy: "shadowMap"`.
   */
  fixtureShadow?: boolean;
}

/**
 * Declared by the game per block id (or name). When none is declared for an
 * emitting block, the engine derives a default from the block's flood light
 * levels — point shape, color from normalized RGB levels, range from the max
 * channel level, static, `voxelMask` — so unconfigured emitter blocks work.
 */
export interface BlockLightProfile
  extends Partial<Omit<LocalLightDescriptor, "isStatic">> {
  /** Emitter origin within the voxel. Default `[0.5, 0.5, 0.5]`. */
  offset?: [number, number, number];
  /** Collapse dense same-block emitters into per-section proxies. */
  aggregation?: "none" | "cluster";
  /** Emitters per 16-block section above which aggregation kicks in. */
  aggregateThreshold?: number;
  /** Proxy records a section may hold once aggregated. */
  maxProxiesPerSection?: number;
}

/**
 * `off` is the user-facing disable: exactly the legacy flood-lit frame plus
 * emissive faces. `potato` is the identical-looking low-end fallback tier —
 * same rendering, kept separate so a device auto-downgrade and an explicit
 * user setting remain distinguishable.
 */
export type LightQualityTier =
  | "ultra"
  | "high"
  | "medium"
  | "low"
  | "potato"
  | "off";

export interface LocalLightsOptions {
  /** Pool capacity for registered lights (static emitters + dynamic sources). */
  maxRegisteredLights: number;
  /**
   * Skip registration and aggregation for blocks whose profile declares
   * `analyticShare: 0`. They keep their voxel lighting and can be enabled
   * by a later profile change. Programmatic lights keep their handles.
   * Off by default. Set at construction.
   * @example
   * new World({ localLights: { skipZeroShareBlocks: true } });
   */
  skipZeroShareBlocks?: boolean;
  /** Lights the clustered layer may select per pass; capped at 255. */
  maxClusteredLights: number;
  /** Grid slots filled per cell; the shader loop is compiled for 8. */
  maxLightsPerCell: number;
  /** Blocks from the camera within which lights become analytic. */
  analyticRadius: number;
  /** Grid cell size in blocks. */
  gridCellSize: number;
  /** Grid cells per axis `[x, y, z]`; the window scrolls with the camera. */
  gridDims: [number, number, number];
  /**
   * Use WebGPU r16uint storage for the grid and overflow tables. Halves
   * their upload size without changing light selection, grid resolution
   * or fade precision. Resolves each fading cell once per update, then
   * compares the final rows with a CPU copy to skip identical uploads.
   * On a resident device, compact table writes also trim untouched
   * columns from both ends of a row run. Record and flicker textures upload only
   * their active rows, including fading lights and resets.
   * Set at construction on native WebGPU only.
   * Omit for the default 32-bit format, including WebGL fallbacks.
   *
   * Use "horizontal" when emitters move mostly along the ground. It
   * groups rows at similar elevations into neighbouring texture rows so
   * the queue can write many at once. Selection and fades are identical.
   * If gridDims cannot form complete 32-cell rows per horizontal band,
   * this is equivalent to true.
   * @example
   * new World({ localLights: { compactGrid: "horizontal", gridDims: [16, 12, 16] } });
   */
  compactGrid?: boolean | "horizontal";
  /**
   * Extra unchanged rows allowed between two dirty runs in a compact
   * light table. Merges nearby writes without changing the slots or
   * exceeding a half-table patch. The default of 0 only joins adjacent
   * dirty rows. Ignored unless compactGrid is enabled.
   * @example
   * new World({ localLights: { compactGrid: true, compactGridGapRows: 2 } });
   */
  compactGridGapRows?: number;
  /**
   * Keep compact grid references stable when camera motion reorders
   * selected lights. Retain each surviving record inside the new active
   * prefix and fill any holes in score order. Reduces uploads for fixed
   * lights without changing selection, overflow tie breaks or fades.
   * Off by default. Set at construction with compactGrid enabled.
   * @example
   * new World({ localLights: { compactGrid: true, stableLightRows: true } });
   */
  stableLightRows?: boolean;
  /**
   * Reuse the cells and attenuation of static point and spot lights in
   * the compact grid. Useful when moving sources frequently trigger a
   * repack among many fixed lights. Selection, energy, shadows and fades
   * still update normally. Stores up to 255 lights of 64 cells each
   * (192 KiB of cell data at most, plus keys and one byte per registered
   * slot). Larger lights use the regular binning pass.
   * Off by default. Set at construction with compactGrid enabled.
   * @example
   * new World({ localLights: { compactGrid: true, cacheStaticLightCells: true } });
   */
  cacheStaticLightCells?: boolean;
  /** Sections scanned for emitters per frame at most. */
  maxSectionScansPerFrame: number;
  /**
   * The window, in ms, a section's emitter scans are counted in. A scan
   * reads the whole section, and a stream of changes (flames spreading
   * through one) alters its emitters every frame: a section scanned
   * `sectionRescansPerWindow` times inside one window waits, still
   * pending, and is read again when the window closes.
   */
  sectionRescanWindowMs: number;
  /**
   * Scans one section may take inside `sectionRescanWindowMs`. An edit made
   * in a quiet section is scanned the frame it lands.
   */
  sectionRescansPerWindow: number;
  /** Multiplier a light's score gets while selected, against churn. */
  selectionHysteresis: number;
  /** How long a light takes to fade into or out of a cell, in ms. */
  slotFadeMs: number;
  /** How long a light's shadow takes to fade in or out, in ms. */
  shadowFadeMs: number;
  /**
   * Data rows kept free for lights fading out of the selection, so the
   * selection never has to cut one off mid-fade.
   */
  fadingRowReserve: number;
  /** Width of the window-rim fade, in blocks. */
  windowFadeBlocks: number;
  /**
   * Drawing-buffer pixels at and above which a cell keeps at most
   * `highResolutionLightsPerCell` steady lights: the per-fragment loop is
   * paid per pixel, so large buffers can trade light count for frame time.
   * The default cap is every slot (`MAX_LIGHTS_PER_CELL`), so a tier keeps
   * its own per-cell count at any resolution. A cell that drops a lamp
   * hands it back to its flood, which is dimmer and flat, so a lower cap
   * draws a straight line along the cell edge wherever three lamps share a
   * cell: at 2, every retina screen saw it on "high" (16 Oct). Frame time
   * at 2560x1440 over a three-lamp floor: 6.0 ms at 2, 6.1 ms at 4.
   */
  highResolutionPixels: number;
  highResolutionLightsPerCell: number;
  /**
   * Fractional band around `highResolutionPixels` the gate must cross to
   * flip, so an adaptive render scale hovering at the threshold does not
   * toggle it every step.
   */
  highResolutionHysteresis: number;
  /** Initial quality tier. */
  qualityTier: LightQualityTier;
  /** Strength of local specular on fluids; 0 disables. */
  fluidSpecularStrength: number;
  /** Flood-mask knee: flood level (0..1) at which masked lights reach full. */
  maskKnee: number;
  /** Shadowed local lights at once; each owns a fixed atlas region. */
  maxShadowedLights: number;
  /** Edge length of the shared depth atlas, in pixels. */
  shadowAtlasSize: number;
  /** Edge length of one atlas cell (one cube face render), in pixels. */
  shadowSlotSize: number;
  /** Face units the shadow ledger may spend per frame (CSM + local). */
  shadowLedgerUnitsPerFrame: number;
  /** Ledger cost of the CSM near cascade, in face units. */
  csmNearCascadeUnits: number;
  /** Ledger cost of one CSM far cascade, in face units. */
  csmFarCascadeUnits: number;
  /**
   * A challenger light must out-score a shadow holder by `ratio` for
   * `frames` consecutive frames before evicting it from the atlas.
   */
  shadowEvictionHysteresis: { ratio: number; frames: number };
  /** Constant occluder-side depth bias in blocks (linear light space). */
  localShadowBias: number;
  /** Receiver offset along the surface normal, in shadow texels. */
  localShadowNormalBiasTexels: number;
  /** PCF tap spread, in shadow texels. */
  localShadowPcfRadius: number;
  /** 1 = an occluded fragment loses the light entirely. */
  localShadowStrength: number;
}

export const defaultLocalLightsOptions: LocalLightsOptions = {
  maxRegisteredLights: 4096,
  maxClusteredLights: 192,
  maxLightsPerCell: 8,
  analyticRadius: 64,
  gridCellSize: 8,
  gridDims: [24, 12, 24],
  maxSectionScansPerFrame: 16,
  sectionRescanWindowMs: 250,
  sectionRescansPerWindow: 2,
  selectionHysteresis: 1.2,
  slotFadeMs: 320,
  shadowFadeMs: 320,
  fadingRowReserve: 32,
  windowFadeBlocks: 16,
  highResolutionPixels: 2_100_000,
  highResolutionLightsPerCell: 8,
  highResolutionHysteresis: 0.15,
  qualityTier: "high",
  fluidSpecularStrength: 1,
  maskKnee: 5 / 15,
  maxShadowedLights: 3,
  shadowAtlasSize: 2048,
  shadowSlotSize: 256,
  shadowLedgerUnitsPerFrame: 12,
  csmNearCascadeUnits: 4,
  csmFarCascadeUnits: 6,
  shadowEvictionHysteresis: { ratio: 1.25, frames: 30 },
  localShadowBias: 0.035,
  localShadowNormalBiasTexels: 1.5,
  localShadowPcfRadius: 1.0,
  localShadowStrength: 1.0,
};

/**
 * Tier presets are data only: applying one changes pack-time caps and
 * uniforms, never shaders. `potato` turns the clustered layer off entirely,
 * rendering exactly the pre-local-lights frame plus emissive faces.
 */
export const LIGHT_QUALITY_TIERS: Record<
  LightQualityTier,
  Pick<
    LocalLightsOptions,
    | "maxClusteredLights"
    | "maxLightsPerCell"
    | "analyticRadius"
    | "fluidSpecularStrength"
    | "maxShadowedLights"
    | "shadowAtlasSize"
    | "shadowSlotSize"
    | "shadowLedgerUnitsPerFrame"
  > & {
    /**
     * Whether the analytic layer owns visible block-source lighting at this
     * tier. Invariant, not configuration: every tier that renders clustered
     * lights owns them exclusively (1 — nothing double-lights), and the
     * zero-cap tiers render the exact legacy flood frame (0). Deliberately
     * absent from {@link LocalLightsOptions}: hybrid visible stacking is
     * not a supported state, and only the demo's debug hook writes the
     * underlying uniform directly for QA A/B captures.
     */
    blockLightOwnership: number;
  }
> = {
  ultra: {
    maxClusteredLights: 255,
    maxLightsPerCell: 8,
    analyticRadius: 96,
    fluidSpecularStrength: 1,
    blockLightOwnership: 1,
    maxShadowedLights: 4,
    shadowAtlasSize: 4096,
    shadowSlotSize: 512,
    shadowLedgerUnitsPerFrame: 16,
  },
  high: {
    maxClusteredLights: 192,
    // Every slot: a cell past its cap drops its weakest lamps to their
    // flood, a straight line along the cell edge. Measured 16 Oct at
    // 2560x1440 over 100 lamps: 2 -> 8 per cell cost 0.1-0.2 ms a frame.
    maxLightsPerCell: 8,
    analyticRadius: 64,
    fluidSpecularStrength: 1,
    blockLightOwnership: 1,
    maxShadowedLights: 3,
    shadowAtlasSize: 2048,
    shadowSlotSize: 256,
    shadowLedgerUnitsPerFrame: 12,
  },
  medium: {
    maxClusteredLights: 128,
    maxLightsPerCell: 3,
    analyticRadius: 48,
    fluidSpecularStrength: 0,
    blockLightOwnership: 1,
    maxShadowedLights: 2,
    shadowAtlasSize: 2048,
    shadowSlotSize: 256,
    shadowLedgerUnitsPerFrame: 8,
  },
  low: {
    maxClusteredLights: 64,
    maxLightsPerCell: 2,
    analyticRadius: 32,
    fluidSpecularStrength: 0,
    blockLightOwnership: 1,
    maxShadowedLights: 0,
    shadowAtlasSize: 1024,
    shadowSlotSize: 256,
    shadowLedgerUnitsPerFrame: 4,
  },
  potato: {
    maxClusteredLights: 0,
    maxLightsPerCell: 0,
    analyticRadius: 0,
    fluidSpecularStrength: 0,
    blockLightOwnership: 0,
    maxShadowedLights: 0,
    shadowAtlasSize: 1024,
    shadowSlotSize: 256,
    shadowLedgerUnitsPerFrame: 4,
  },
  off: {
    maxClusteredLights: 0,
    maxLightsPerCell: 0,
    analyticRadius: 0,
    fluidSpecularStrength: 0,
    blockLightOwnership: 0,
    maxShadowedLights: 0,
    shadowAtlasSize: 1024,
    shadowSlotSize: 256,
    shadowLedgerUnitsPerFrame: 4,
  },
};

/** Mutated in place every update; never reallocated. */
export interface LocalLightStats {
  registered: number;
  candidates: number;
  clustered: number;
  cellsOverflowed: number;
  /** Cost of the current frame's phases; `0` on frames that skipped them. */
  selectMs: number;
  packMs: number;
  scanMs: number;
  /** Worst frame since the last {@link LocalLights.resetPeakStats}. */
  selectMsPeak: number;
  packMsPeak: number;
  scanMsPeak: number;
  sectionsPendingScan: number;
  selectionChurn: number;
  /** Cell slots mid-fade after the last update. */
  fadingSlots: number;
  /** Lights still packed only to finish fading out of the selection. */
  fadingLights: number;
  /** 1 while the drawing buffer is past the high-resolution gate. */
  highResolution: number;
  gridTextureUploads: number;
  dataTextureUploads: number;
  /** Lights currently holding a shadow slot. */
  shadowed: number;
  /** Atlas faces rendered this frame (static + dynamic). */
  shadowFacesRendered: number;
  shadowFacesStatic: number;
  shadowFacesDynamic: number;
  /** Main-thread cost of the shadow schedule + face renders this frame. */
  shadowScheduleMs: number;
  shadowScheduleMsPeak: number;
  /** Cumulative cache invalidations (block edits, streaming, regions). */
  shadowInvalidations: number;
  /** Cumulative slot evictions through the challenger hysteresis. */
  atlasEvictions: number;
  /** Active shadow slots over capacity, 0..1. */
  atlasOccupancy: number;
  /**
   * Of the frames in which a shadowed light was live, the fraction served
   * entirely from its cached static faces. Resets with peak stats.
   */
  shadowCacheHitRate: number;
  /** Ledger units the CSM cascades consumed this frame. */
  ledgerUnitsCsm: number;
  /** Ledger units local faces consumed this frame. */
  ledgerUnitsLocal: number;
  /** GPU bytes held by the shadow atlas (0 until first allocation). */
  atlasBytes: number;
}

/** Zero-allocation output target for {@link LocalLights.queryLocalLights}. */
export interface LocalLightSample {
  /**
   * Combined linear RGB arriving at the query point, already scaled by the
   * window-rim fade like the chunk shader's analytic term.
   */
  color: [number, number, number];
  /** Lights that contributed. */
  count: number;
  /**
   * Unoccluded luminance the cell-held lights *claim* at the point (falloff
   * and cone shaping only — no flicker, occlusion, shadows, or rim fade).
   * Consumers that also apply a baked flood term scale that term by the
   * flood remainder derived from this claim and {@link windowFade},
   * mirroring the chunk shader's ownership blend, so a point covered by
   * analytic lights is never lit by both models.
   */
  claim: number;
  /**
   * Colour of the cell's lights at the point, written when present: each
   * light's colour by inverse square distance, with no range cutoff. The
   * flood term borrows it for the channels it has run out of
   * (`blockLightCurveRGB`'s `fill`), mirroring the chunk shader's
   * `llLightHue`.
   */
  lightHue?: [number, number, number];
  /**
   * Window-rim fade at the point (1 deep inside the grid window, 0 at and
   * beyond its edge) — the crossfade weight between the owned composition
   * and the legacy flood frame.
   */
  windowFade: number;
}

/**
 * Kelvin to linear RGB, Tanner Helland's fit, normalized so the hottest
 * channel is 1. Evaluated once per registration, never per frame.
 */
export function colorTemperatureToRgb(
  kelvin: number,
): [number, number, number] {
  const t = Math.min(Math.max(kelvin, 1000), 40000) / 100;
  let r: number;
  let g: number;
  let b: number;
  if (t <= 66) {
    r = 255;
    g = 99.4708025861 * Math.log(t) - 161.1195681661;
    b = t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307;
  } else {
    r = 329.698727446 * Math.pow(t - 60, -0.1332047592);
    g = 288.1221695283 * Math.pow(t - 60, -0.0755148492);
    b = 255;
  }
  const clamp = (v: number) => Math.min(Math.max(v, 0), 255) / 255;
  const cr = clamp(r);
  const cg = clamp(g);
  const cb = clamp(b);
  const max = Math.max(cr, cg, cb, 1e-4);
  return [cr / max, cg / max, cb / max];
}
