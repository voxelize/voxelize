import {
  DataTexture,
  FloatType,
  NearestFilter,
  RedIntegerFormat,
  RGBAFormat,
  type Renderer,
  UnsignedIntType,
  Vector3,
  Vector4,
} from "three/webgpu";

import {
  writeTextureRowRuns,
  writeTextureRows,
} from "../../../utils/gpu-texture-writes";
import {
  localLightFalloff,
  maskedWindowDistance,
} from "../block-light-transfer";
import { textureSlot, worldUniform } from "../shading/uniforms";

import { sampleFlicker } from "./flicker";
import {
  LIGHT_FLAG_FLICKER,
  LIGHT_FLAG_MASKED,
  LIGHT_FLAG_SHADOW_REQUEST,
  LIGHT_FLAG_STATIC,
  LIGHT_SHAPE_CAPSULE,
  LIGHT_SHAPE_SPOT,
  LightSourceRegistry,
  lightHandleIndex,
} from "./registry";
import { lambertReachGain } from "./shader";
import type { ShadowTexelRecord } from "./shadow-scheduler";
import {
  defaultLocalLightsOptions,
  LocalLightSample,
  LocalLightsOptions,
  LocalLightStats,
} from "./types";

/**
 * Compile-time slot count of the shader loop. Quality tiers cap how many
 * slots the CPU fills, never this constant, so no tier change recompiles.
 */
export const MAX_LIGHTS_PER_CELL = 8;

/** Grid cells per texture row; with 8 slots each, rows are 256 texels wide. */
export const GRID_CELLS_PER_ROW = 32;

/** Hard ceiling of the packed set: a grid slot holds `row + 1` in a byte. */
export const MAX_CLUSTERED_LIGHTS = 255;

/**
 * A grid slot: the light's packed data row + 1 in the low byte (0 is
 * an empty slot and ends the cell's list) and the slot's fade weight 0..255
 * in the high byte. Mirrored by `localLightSlot` in shader.ts.
 */
export const SLOT_ROW_MASK = 0xff;
export const SLOT_WEIGHT_SHIFT = 8;
const SLOT_WEIGHT_SCALE = 255;

/**
 * Texels per packed light record: position/range, color/flags, aux, flicker,
 * plus two shadow texels (slot/masks/near, far/tanHalf/weight) that stay zero
 * for unshadowed lights. Widening the record keeps shadow parameters inside
 * the one existing data texture instead of spending another texture unit.
 */
const DATA_TEXELS_PER_LIGHT = 6;

/**
 * Overflow slots per cell: the lights that reach a cell past its slots, lit
 * by the shader the way a slot is (one function) minus the shadow map. Laid
 * out like the grid's slots (row + 1, share byte), so a tier's slot cap
 * never decides whether a lamp lights a cell — only whether it casts a
 * shadow there. Mirrored by `localLightOverflowSlot` in shader.ts.
 */
export const OVERFLOW_SLOTS_PER_CELL = 16;

/** Shader-facing flag bits packed into texel 1's `w` (mirrored in shader.ts). */
export const PACKED_FLAG_MASKED = 1;
export const PACKED_FLAG_FLICKER = 2;
export const PACKED_FLAG_SHADOWED = 4;

const LUMA_R = 0.2126;
const LUMA_G = 0.7152;
const LUMA_B = 0.0722;

const positiveMod = (value: number, modulus: number) =>
  ((value % modulus) + modulus) % modulus;

/**
 * Storage cell along one axis of a point `rel` cells into the window, the
 * way `localLightCell` computes it: in-window cell plus the origin's storage
 * offset, wrapped once.
 */
const wrapCell = (rel: number, offset: number, dim: number) => {
  const cell = Math.floor(rel) + offset;
  return cell >= dim ? cell - dim : cell;
};

/** Distance from `p` to the span `[lo, lo + size]`, 0 inside it. */
const spanDistance = (p: number, lo: number, size: number) =>
  p < lo ? lo - p : p > lo + size ? p - lo - size : 0;

const CACHED_CELLS = 64;

/**
 * One fixed-size entry per *selected* light at most. Keep the falloff as
 * a double: rounding before multiplying by the current energy can flip a
 * near tie in offerToCell. No row indices, winners or fades live here.
 */
class StaticLightCells {
  readonly cells = new Uint32Array(CACHED_CELLS);
  readonly falloffs = new Float64Array(CACHED_CELLS);
  count = -1;
  handle = 0;
  shape = 0;
  flags = 0;
  x = 0;
  y = 0;
  z = 0;
  range = 0;
  cellSize = 0;
  minX = 0;
  minY = 0;
  minZ = 0;
  maxX = 0;
  maxY = 0;
  maxZ = 0;
}

/**
 * Private to one grid with immutable dimensions. Its toroidal storage
 * addresses are absolute world cells modulo those dimensions. A scroll
 * changes an emitter's addresses only if the clipped world bounds change.
 */
class StaticCellCache {
  private readonly entries: StaticLightCells[];
  private readonly entryOf: Uint8Array;
  private next = 0;

  constructor(capacity: number) {
    this.entries = Array.from(
      { length: Math.min(capacity, MAX_CLUSTERED_LIGHTS) },
      () => new StaticLightCells(),
    );
    this.entryOf = new Uint8Array(capacity);
  }

  lookup(
    registry: LightSourceRegistry,
    i: number,
    cellSize: number,
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
  ) {
    let slot = this.entryOf[i] - 1;
    if (slot < 0) {
      slot = this.next;
      if (++this.next === this.entries.length) this.next = 0;
      const previous = this.entries[slot].handle;
      if (previous) this.entryOf[lightHandleIndex(previous)] = 0;
      this.entryOf[i] = slot + 1;
    }
    const entry = this.entries[slot];
    const handle = registry.handleAt(i);
    const { positions, ranges, flags, shapes } = registry;
    // Also check the position and mask in case a slot cycled through
    // every generation since this grid last saw it.
    if (
      entry.handle === handle &&
      entry.shape === shapes[i] &&
      entry.flags === flags[i] &&
      entry.x === positions[i * 3] &&
      entry.y === positions[i * 3 + 1] &&
      entry.z === positions[i * 3 + 2] &&
      entry.range === ranges[i] &&
      entry.cellSize === cellSize &&
      entry.minX === minX &&
      entry.minY === minY &&
      entry.minZ === minZ &&
      entry.maxX === maxX &&
      entry.maxY === maxY &&
      entry.maxZ === maxZ
    ) {
      // Don't keep trying to cache a stencil that didn't fit.
      return entry.count <= CACHED_CELLS ? entry : undefined;
    }
    entry.handle = handle;
    entry.shape = shapes[i];
    entry.flags = flags[i];
    entry.x = positions[i * 3];
    entry.y = positions[i * 3 + 1];
    entry.z = positions[i * 3 + 2];
    entry.range = ranges[i];
    entry.cellSize = cellSize;
    entry.minX = minX;
    entry.minY = minY;
    entry.minZ = minZ;
    entry.maxX = maxX;
    entry.maxY = maxY;
    entry.maxZ = maxZ;
    entry.count = -1;
    return entry;
  }
}

/**
 * A moving emitter can repack the lights without changing a single slot.
 * Overflow even clears and rewrites cells in the same pack. Check the final
 * bytes once, after the fades, against the last image queued for upload.
 * Visit only touched cells, comparing a pair of compact slots per word.
 */
class CompactSlotChanges {
  // Do not trade a large upload for an unbounded number of queue calls.
  private readonly runs = new Uint32Array(16 * 2);
  private readonly columns = new Uint32Array(this.runs.length);
  private readonly words: Uint32Array;
  private readonly previous: Uint32Array;
  private readonly touched: Uint32Array;
  private readonly stride: number;

  private readonly gapRows: number;

  constructor(data: Uint16Array, slotsPerCell: number, gapRows = 0) {
    this.gapRows = Number.isFinite(gapRows)
      ? Math.max(0, Math.floor(gapRows))
      : 0;
    this.words = new Uint32Array(data.buffer, data.byteOffset, data.length / 2);
    this.previous = new Uint32Array(this.words.length);
    this.stride = slotsPerCell / 2;
    this.touched = new Uint32Array(Math.ceil(data.length / slotsPerCell / 32));
  }

  touch(cell: number) {
    this.touched[cell >>> 5] |= 1 << (cell & 31);
  }

  /** A tier change queued an immediate upload of zeros. */
  clear() {
    this.previous.fill(0);
    this.touched.fill(0);
  }

  upload(texture: DataTexture, renderer?: Renderer | null): boolean {
    let count = 0;
    let rows = 0;
    const { touched, words, previous, stride, columns } = this;
    for (let i = 0; i < touched.length; i++) {
      let bits = touched[i];
      if (!bits) continue;
      touched[i] = 0;
      let first = words.length,
        last = -1;
      while (bits) {
        const bit = 31 - Math.clz32(bits);
        bits ^= 1 << bit;
        const base = (i * 32 + bit) * stride;
        for (let k = base; k < base + stride; k++) {
          if (previous[k] === words[k]) continue;
          previous[k] = words[k];
          first = Math.min(first, k);
          last = Math.max(last, k);
        }
      }
      if (last < 0) continue;
      // One 32-cell word covers exactly one row. Combine neighbouring
      // rows before deciding between partial writes and a full refresh.
      rows++;
      if (count > this.runs.length) continue;
      // One comparison word spans two texels. Always include both
      // halves so the source offset stays aligned to four bytes.
      const base = i * 32 * stride;
      const x0 = (first - base) * 2;
      const x1 = (last - base + 1) * 2;
      if (count && this.runs[count - 1] === i) {
        this.runs[count - 1]++;
        columns[count - 2] = Math.min(columns[count - 2], x0);
        columns[count - 1] = Math.max(columns[count - 1], x1);
      } else if (count < this.runs.length) {
        columns[count] = x0;
        columns[count + 1] = x1;
        this.runs[count++] = i;
        this.runs[count++] = i + 1;
      } else {
        count = this.runs.length + 1;
      }
    }
    if (!rows) return false;
    if (this.gapRows && count > 2 && count <= this.runs.length) {
      // Runs are already sorted. Re-sending the clean rows between
      // them is cheaper than a second queue call for small gaps. Keep
      // the exact same cutoff for a full refresh, whatever the budget.
      const runs = this.runs;
      let spare = Math.floor(touched.length / 2) - rows;
      let end = 2;
      for (let i = 2; i < count; i += 2) {
        const gap = runs[i] - runs[end - 1];
        if (gap <= this.gapRows && gap <= spare) {
          runs[end - 1] = runs[i + 1];
          columns[end - 2] = Math.min(columns[end - 2], columns[i]);
          columns[end - 1] = Math.max(columns[end - 1], columns[i + 1]);
          spare -= gap;
        } else {
          columns[end] = columns[i];
          columns[end + 1] = columns[i + 1];
          runs[end++] = runs[i];
          runs[end++] = runs[i + 1];
        }
      }
      count = end;
    }
    const patched =
      renderer &&
      count <= this.runs.length &&
      rows * 2 <= touched.length &&
      writeTextureRowRuns(
        renderer,
        texture,
        words,
        texture.image.width,
        Uint16Array.BYTES_PER_ELEMENT,
        this.runs,
        count,
        "r16uint",
        columns,
      );
    if (!patched) texture.needsUpdate = true;
    return true;
  }
}

type LightClusterGridOptions = Pick<
  LocalLightsOptions,
  | "gridCellSize"
  | "gridDims"
  | "maxClusteredLights"
  | "maxLightsPerCell"
  | "analyticRadius"
  | "selectionHysteresis"
  | "maskKnee"
  | "fluidSpecularStrength"
> &
  Partial<
    Pick<
      LocalLightsOptions,
      | "slotFadeMs"
      | "compactGrid"
      | "compactGridGapRows"
      | "stableLightRows"
      | "cacheStaticLightCells"
      | "fadingRowReserve"
      | "windowFadeBlocks"
      | "highResolutionPixels"
      | "highResolutionLightsPerCell"
      | "highResolutionHysteresis"
    >
  >;

/**
 * The world-space clustered light layer: selects the highest-importance
 * registered lights around the camera (deterministically, with hysteresis),
 * bins them into a camera-centered world-aligned cell grid, and packs both
 * into two small data textures every chunk material samples.
 *
 * A cell keeps the lights that light *it* best — ranked by their falloff at
 * the cell, not by distance to the camera — so walking around never changes
 * which lights a corner is lit by. Whatever does change a cell's lights (a
 * light entering or leaving the selection, a rival winning its slot, the
 * resolution gate) fades per slot over `slotFadeMs` instead of popping. Cells
 * live in toroidal storage (world cell mod dims), so a cell keeps its slots
 * and their fades while the window scrolls around it.
 *
 * All per-frame work runs on preallocated scratch; a frame in which neither
 * the registry nor the camera cell changed and nothing is fading does
 * nothing at all.
 */
export class LightClusterGrid {
  readonly uniforms = {
    lightGrid: textureSlot("uint"),
    lightData: textureSlot("float"),
    /**
     * Per light record row, this frame's flicker: [intensity scale, origin
     * offset xyz] (`updateFlicker`). One texel wide.
     */
    flickerNow: textureSlot("float"),
    /** Per cell, the lights past its slots (`writeCellOverflow`). */
    lightOverflow: textureSlot("uint"),
    gridOrigin: worldUniform(new Vector3()),
    gridCellSize: worldUniform(8),
    gridDims: worldUniform(new Vector3()),
    /** The window origin's cell mod the dims: its storage cell, per axis. */
    gridStorageOffset: worldUniform(new Vector3()),
    /**
     * The point the window is centred on (xyz), written every frame, and
     * the rim fade width in blocks (w). The rim fade is continuous in it, so
     * a world point's analytic light never steps when the window scrolls.
     */
    gridCenter: worldUniform(new Vector4()),
    /** Half extent the window covers around its centre on every frame. */
    gridHalf: worldUniform(new Vector3()),
    clusteredCount: worldUniform(0),
    maskKnee: worldUniform(5 / 15),
    specularStrength: worldUniform(1),
    /** 0..1: how strongly analytic claims suppress the baked flood term. */
    ownership: worldUniform(1),
    debugMode: worldUniform(0),
    emissiveLevels: worldUniform(new Vector4(1.0, 1.75, 2.5, 3.5)),
  };

  /** Selected registry slot per rank; `selectedCount` entries are live. */
  readonly selectedIndices: Uint32Array;
  selectedCount = 0;

  /**
   * Registry slot per packed data row. Selected lights occupy the prefix,
   * followed by lights still fading out. Use selectedIndices for rank order.
   */
  readonly packedIndices: Uint32Array;
  packedCount = 0;

  /**
   * Shadow-slot data source, wired by the facade once the shadow scheduler
   * exists. Null keeps every record unshadowed (Engine PR A behavior).
   */
  shadowProvider: ((index: number) => ShadowTexelRecord | null) | null = null;

  private readonly registry: LightSourceRegistry;
  private readonly gridDims: [number, number, number];
  /** Height in cells of a horizontal band, or zero for linear layout. */
  readonly bandHeight: number;
  private readonly rowBases?: Uint32Array;
  private readonly cellCount: number;
  private readonly gridTexture: DataTexture;
  private readonly dataTexture: DataTexture;
  private readonly overflowTexture: DataTexture;
  private readonly overflowData: Uint32Array | Uint16Array;
  private readonly gridData: Uint32Array | Uint16Array;
  private readonly gridChanges?: CompactSlotChanges;
  private readonly overflowChanges?: CompactSlotChanges;
  private readonly staticCells?: StaticCellCache;
  private readonly lightData: Float32Array;
  private readonly flickerData: Float32Array;
  private readonly flickerTexture: DataTexture;
  /** Whether the last `updateFlicker` wrote a flame (see there). */
  // Include the previous tail when the last flickering light leaves.
  private previousFlickerEnd = 0;

  private readonly heapScores: Float64Array;
  private readonly heapIndices: Uint32Array;
  private readonly sortedScores: Float64Array;
  /**
   * Generation of the light selected in the previous pass, per slot; `0` is
   * never a live generation. Keying hysteresis to the generation (not the
   * slot) keeps a freshly added light from inheriting the boost of a removed
   * one that happened to reuse its slot.
   */
  private readonly selectedGenerations: Uint16Array;
  /** Pass stamp per registry slot: the light joined the selection then. */
  private readonly entryStamps: Uint32Array;
  /**
   * When each light joined the selection, while it still fades in: its
   * share of a cell's overflow ramps up with the same curve its
   * slots do, so a light entering the selection never pops in where it
   * overflows. `enteringLights` lists the ones still ramping.
   */
  private readonly entryTimes: Float64Array;
  private readonly isEntering: Uint8Array;
  private readonly entryPresence?: Uint8Array;
  private readonly slotByRow?: Uint8Array;
  private readonly enteringLights: Int32Array;
  private enteringCount = 0;
  /** sampleFlicker's [scale, dx, dy, dz], reused per sample. */
  private readonly flickerScratch = new Float32Array(4);
  private nowMs = 0;
  /** Cells whose overflow must follow entry fades (`touchedCells[0..n)`). */
  private entryRefreshCount = 0;
  /** Compact grids track which cells received an offer from an entering light. */
  private readonly entryOfferStamps?: Uint32Array;
  /** Packed row per registry slot for the current pass; -1 unpacked. */
  private readonly rowOf: Int16Array;
  /** Stable rows can differ from selection rank, used for overflow ties. */
  private readonly rankOfRow?: Uint8Array;
  /** Where each light stood when last packed, to tell motion from rivalry. */
  private readonly packedPositions: Float32Array;

  // Persistent per-slot state, `cell * MAX_LIGHTS_PER_CELL + slot`.
  private readonly slotHandles: Uint32Array;
  private readonly slotWeights: Float32Array;
  /** 1: the slot is (fading into) steady; 0: it is fading out. */
  private readonly slotTargets: Uint8Array;
  private readonly cellSlotCounts: Uint8Array;
  /** World cell each storage cell last held, to spot a scroll's new cells. */
  private readonly cellTags: Int32Array;
  private readonly isCellTagged: Uint8Array;

  // Per-pass desired membership, same layout.
  private readonly desiredLights: Int32Array;
  private readonly desiredImportances: Float32Array;
  private readonly desiredCounts: Uint8Array;
  /**
   * Per cell, the most important light reaching it that is not static (a
   * held torch, a lantern on a creature): -1 when none does. It keeps a slot
   * past the cap, see `reserveDynamicSlots`.
   */
  private readonly reservedLights: Int32Array;
  private readonly reservedImportances: Float32Array;
  private readonly cellStamps: Uint32Array;
  private readonly cellVisits: Uint32Array;
  private readonly touchedCells: Int32Array;
  private readonly visitedCells: Int32Array;
  private readonly occupiedCells: Int32Array;
  private occupiedCount = 0;
  /**
   * Every light offered to each cell this pass, slot or not: a linked list
   * per cell (`offerHead`, valid while the cell's stamp is this pass's),
   * so the overflow can be merged after the slots are settled.
   */
  private readonly offerHead: Int32Array;
  private offerLight = new Int32Array(1 << 14);
  private offerNext = new Int32Array(1 << 14);
  private offerImportance = new Float32Array(1 << 14);
  private offerCount = 0;
  /** Cells whose overflow slots hold anything right now. */
  private readonly overflowCells: Int32Array;
  private readonly hasOverflow: Uint8Array;
  private overflowCount = 0;
  private isOverflowDirty = false;
  // One cell's overflow candidates, before the strongest are kept.
  private overflowRows = new Int32Array(64);
  private overflowShares = new Float32Array(64);
  private overflowRanks = new Float32Array(64);
  private readonly activeCells: Int32Array;
  private readonly isCellActive: Uint8Array;
  private activeCount = 0;

  // One cell's reconcile scratch.
  private readonly mergeHandles = new Uint32Array(MAX_LIGHTS_PER_CELL);
  private readonly mergeWeights = new Float32Array(MAX_LIGHTS_PER_CELL);
  private readonly mergeTargets = new Uint8Array(MAX_LIGHTS_PER_CELL);
  private readonly isPreviousMatched = new Uint8Array(MAX_LIGHTS_PER_CELL);

  private maxClusteredLights: number;
  private maxLightsPerCell: number;
  private analyticRadius: number;
  private readonly selectionHysteresis: number;
  private readonly slotFadeMs: number;
  private readonly fadingRowReserve: number;
  private readonly windowFadeBlocks: number;
  private readonly highResolutionPixels: number;
  private readonly highResolutionLightsPerCell: number;
  private readonly highResolutionHysteresis: number;
  private isHighResolution = false;
  /** The next pack starts every cell fresh: its lights at full weight. */
  private isResetPending = true;
  private passStamp = 0;
  private lastFadeAt = Number.NaN;

  private lastRegistryRevision = 0;
  private lastCameraCellX = Number.NaN;
  private lastCameraCellY = Number.NaN;
  private lastCameraCellZ = Number.NaN;
  private isForceDirty = true;

  constructor(registry: LightSourceRegistry, options: LightClusterGridOptions) {
    const settings = { ...defaultLocalLightsOptions, ...options };
    this.registry = registry;
    this.gridDims = [...settings.gridDims];
    this.cellCount = this.gridDims[0] * this.gridDims[1] * this.gridDims[2];
    this.maxClusteredLights = Math.min(
      settings.maxClusteredLights,
      MAX_CLUSTERED_LIGHTS,
    );
    this.maxLightsPerCell = Math.min(
      settings.maxLightsPerCell,
      MAX_LIGHTS_PER_CELL,
    );
    this.analyticRadius = settings.analyticRadius;
    this.selectionHysteresis = settings.selectionHysteresis;
    this.slotFadeMs = settings.slotFadeMs;
    this.fadingRowReserve = Math.min(
      Math.max(settings.fadingRowReserve, 0),
      MAX_CLUSTERED_LIGHTS,
    );
    this.windowFadeBlocks = Math.max(settings.windowFadeBlocks, 1e-3);
    this.highResolutionPixels = settings.highResolutionPixels;
    this.highResolutionLightsPerCell = settings.highResolutionLightsPerCell;
    this.highResolutionHysteresis = settings.highResolutionHysteresis;

    const gridWidth = GRID_CELLS_PER_ROW * MAX_LIGHTS_PER_CELL;
    const gridHeight = Math.ceil(this.cellCount / GRID_CELLS_PER_ROW);
    // Only rearrange whole texture rows. Preserve logical cell order
    // for the toroidal window, light arbitration and both fade lists.
    const [width, height, depth] = this.gridDims;
    let band = 1;
    while ((band * width) % GRID_CELLS_PER_ROW && band < GRID_CELLS_PER_ROW)
      band *= 2;
    this.bandHeight =
      settings.compactGrid === "horizontal" &&
      height % band === 0 &&
      band < height
        ? band
        : 0;
    if (this.bandHeight) {
      const span = width * band;
      const bases = (this.rowBases = new Uint32Array(gridHeight));
      let row = 0;
      for (let z = 0; z < depth; z++)
        for (let y = 0; y < height; y += band)
          for (let i = 0; i < span; i += GRID_CELLS_PER_ROW)
            bases[row++] = (y * depth + z * band) * width + i;
    }
    const Slots = settings.compactGrid ? Uint16Array : Uint32Array;
    this.gridData = new Slots(gridWidth * gridHeight);
    this.gridTexture = new DataTexture(
      this.gridData,
      gridWidth,
      gridHeight,
      RedIntegerFormat,
      UnsignedIntType,
    );
    this.gridTexture.minFilter = NearestFilter;
    this.gridTexture.magFilter = NearestFilter;
    this.gridTexture.generateMipmaps = false;
    this.gridTexture.flipY = false;

    this.lightData = new Float32Array(
      DATA_TEXELS_PER_LIGHT * 4 * MAX_CLUSTERED_LIGHTS,
    );
    this.dataTexture = new DataTexture(
      this.lightData,
      DATA_TEXELS_PER_LIGHT,
      MAX_CLUSTERED_LIGHTS,
      RGBAFormat,
      FloatType,
    );
    this.dataTexture.minFilter = NearestFilter;
    this.dataTexture.magFilter = NearestFilter;
    this.dataTexture.generateMipmaps = false;
    this.dataTexture.flipY = false;

    this.flickerData = new Float32Array(4 * MAX_CLUSTERED_LIGHTS);
    for (let row = 0; row < MAX_CLUSTERED_LIGHTS; row++) {
      this.flickerData[row * 4] = 1;
    }
    this.flickerTexture = new DataTexture(
      this.flickerData,
      1,
      MAX_CLUSTERED_LIGHTS,
      RGBAFormat,
      FloatType,
    );
    this.flickerTexture.minFilter = NearestFilter;
    this.flickerTexture.magFilter = NearestFilter;
    this.flickerTexture.generateMipmaps = false;
    this.flickerTexture.flipY = false;
    this.flickerTexture.needsUpdate = true;

    const overflowWidth = GRID_CELLS_PER_ROW * OVERFLOW_SLOTS_PER_CELL;
    this.overflowData = new Slots(overflowWidth * gridHeight);
    this.overflowTexture = new DataTexture(
      this.overflowData,
      overflowWidth,
      gridHeight,
      RedIntegerFormat,
      UnsignedIntType,
    );
    this.overflowTexture.minFilter = NearestFilter;
    this.overflowTexture.magFilter = NearestFilter;
    this.overflowTexture.generateMipmaps = false;
    this.overflowTexture.flipY = false;
    if (
      this.gridData instanceof Uint16Array &&
      this.overflowData instanceof Uint16Array
    ) {
      this.gridChanges = new CompactSlotChanges(
        this.gridData,
        MAX_LIGHTS_PER_CELL,
        settings.compactGridGapRows,
      );
      this.overflowChanges = new CompactSlotChanges(
        this.overflowData,
        OVERFLOW_SLOTS_PER_CELL,
        settings.compactGridGapRows,
      );
      this.entryOfferStamps = new Uint32Array(this.cellCount);
      this.entryPresence = new Uint8Array(MAX_CLUSTERED_LIGHTS);
      this.slotByRow = new Uint8Array(MAX_CLUSTERED_LIGHTS + 1);
      if (settings.stableLightRows)
        this.rankOfRow = new Uint8Array(MAX_CLUSTERED_LIGHTS);
      if (settings.cacheStaticLightCells)
        this.staticCells = new StaticCellCache(registry.capacity);
      // Both formats bind as texture_2d<u32>. Keep the unsigned texture
      // type for the shader. Three's WebGPU backend takes the *storage*
      // format verbatim, though its TS declaration lists only GL names.
      const storage = "r16uint" as DataTexture["internalFormat"];
      this.gridTexture.internalFormat = storage;
      this.overflowTexture.internalFormat = storage;
    }
    // Both integer textures upload their zeros now: the overflow texture is
    // otherwise only flagged once a cell overflows.
    this.gridTexture.needsUpdate = true;
    this.overflowTexture.needsUpdate = true;

    const cellSize = settings.gridCellSize;
    this.uniforms.lightGrid.value = this.gridTexture;
    this.uniforms.lightData.value = this.dataTexture;
    this.uniforms.flickerNow.value = this.flickerTexture;
    this.uniforms.lightOverflow.value = this.overflowTexture;
    this.uniforms.gridCellSize.value = cellSize;
    this.uniforms.gridDims.value.set(...this.gridDims);
    // The window's low edge sits `dim >> 1` cells below the camera cell and
    // its high edge `dim - (dim >> 1)` above it, so whatever the camera's
    // offset inside its cell, the smaller of the two minus one cell is
    // always covered.
    const guaranteedHalf = (dim: number) =>
      Math.min(dim >> 1, dim - (dim >> 1) - 1) * cellSize;
    this.uniforms.gridHalf.value.set(
      guaranteedHalf(this.gridDims[0]),
      guaranteedHalf(this.gridDims[1]),
      guaranteedHalf(this.gridDims[2]),
    );
    this.uniforms.gridCenter.value.w = this.windowFadeBlocks;
    this.uniforms.maskKnee.value = settings.maskKnee;
    this.uniforms.specularStrength.value = settings.fluidSpecularStrength;

    this.selectedIndices = new Uint32Array(MAX_CLUSTERED_LIGHTS);
    this.packedIndices = new Uint32Array(MAX_CLUSTERED_LIGHTS);
    this.heapScores = new Float64Array(MAX_CLUSTERED_LIGHTS);
    this.heapIndices = new Uint32Array(MAX_CLUSTERED_LIGHTS);
    this.sortedScores = new Float64Array(MAX_CLUSTERED_LIGHTS);
    this.selectedGenerations = new Uint16Array(registry.capacity);
    this.entryStamps = new Uint32Array(registry.capacity);
    this.entryTimes = new Float64Array(registry.capacity);
    this.isEntering = new Uint8Array(registry.capacity);
    this.enteringLights = new Int32Array(registry.capacity);
    this.rowOf = new Int16Array(registry.capacity).fill(-1);
    this.packedPositions = new Float32Array(registry.capacity * 3);

    const slotCount = this.cellCount * MAX_LIGHTS_PER_CELL;
    this.slotHandles = new Uint32Array(slotCount);
    this.slotWeights = new Float32Array(slotCount);
    this.slotTargets = new Uint8Array(slotCount);
    this.cellSlotCounts = new Uint8Array(this.cellCount);
    this.cellTags = new Int32Array(this.cellCount * 3);
    this.isCellTagged = new Uint8Array(this.cellCount);
    this.desiredLights = new Int32Array(slotCount);
    this.desiredImportances = new Float32Array(slotCount);
    this.desiredCounts = new Uint8Array(this.cellCount);
    this.reservedLights = new Int32Array(this.cellCount).fill(-1);
    this.reservedImportances = new Float32Array(this.cellCount);
    this.cellStamps = new Uint32Array(this.cellCount);
    this.cellVisits = new Uint32Array(this.cellCount);
    this.touchedCells = new Int32Array(this.cellCount);
    this.visitedCells = new Int32Array(this.cellCount);
    this.occupiedCells = new Int32Array(this.cellCount);
    this.activeCells = new Int32Array(this.cellCount);
    this.isCellActive = new Uint8Array(this.cellCount);
    this.offerHead = new Int32Array(this.cellCount).fill(-1);
    this.overflowCells = new Int32Array(this.cellCount);
    this.hasOverflow = new Uint8Array(this.cellCount);
  }

  setTierCaps(caps: {
    maxClusteredLights: number;
    maxLightsPerCell: number;
    analyticRadius: number;
    fluidSpecularStrength: number;
    blockLightOwnership: number;
  }) {
    this.maxClusteredLights = Math.min(
      caps.maxClusteredLights,
      MAX_CLUSTERED_LIGHTS,
    );
    this.maxLightsPerCell = Math.min(
      caps.maxLightsPerCell,
      MAX_LIGHTS_PER_CELL,
    );
    this.analyticRadius = caps.analyticRadius;
    this.uniforms.specularStrength.value = caps.fluidSpecularStrength;
    this.uniforms.ownership.value = Math.min(
      Math.max(caps.blockLightOwnership, 0),
      1,
    );
    if (this.maxClusteredLights === 0) {
      // A zero-cap tier (off/potato) takes effect on the frame it is set:
      // the selection and the GPU grid clear synchronously, so a frame
      // rendered between this call and the next update() cannot draw the
      // stale clustered set on top of the just-restored flood term.
      this.selectedCount = 0;
      for (let row = 0; row < this.packedCount; row++) {
        this.rowOf[this.packedIndices[row]] = -1;
      }
      this.packedCount = 0;
      this.uniforms.clusteredCount.value = 0;
      this.gridData.fill(0);
      this.gridTexture.needsUpdate = true;
      this.selectedGenerations.fill(0);
      this.clearCellState();
    }
    this.isForceDirty = true;
  }

  /**
   * A camera jump larger than the analytic radius means the previous
   * selection belongs to somewhere else entirely; hysteresis must not drag
   * it across the map, and nothing there should fade in from black.
   */
  resetHysteresis() {
    this.selectedGenerations.fill(0);
    this.isResetPending = true;
    this.isForceDirty = true;
  }

  /**
   * The drawing buffer's pixel count, fed every frame. Crossing the
   * high-resolution gate (with hysteresis) changes how many steady lights a
   * cell keeps; the cells that lose or gain one fade like any other change.
   */
  setRenderPixels(pixels: number) {
    const threshold = this.highResolutionPixels;
    const band = this.highResolutionHysteresis;
    const isHigh = this.isHighResolution
      ? pixels >= threshold * (1 - band)
      : pixels >= threshold * (1 + band);
    if (isHigh === this.isHighResolution) return;
    this.isHighResolution = isHigh;
    this.isForceDirty = true;
  }

  get isHighResolutionGate(): boolean {
    return this.isHighResolution;
  }

  dispose() {
    this.gridTexture.dispose();
    this.dataTexture.dispose();
    this.flickerTexture.dispose();
    this.overflowTexture.dispose();
  }

  /**
   * Selection + binning + packing when the registry or the camera's grid
   * cell moved since the last pass, then this frame's slot fades.
   */
  update(
    cameraX: number,
    cameraY: number,
    cameraZ: number,
    stats: LocalLightStats,
    nowMs = performance.now(),
    renderer?: Renderer | null,
  ) {
    this.nowMs = nowMs;
    const cellSize = this.uniforms.gridCellSize.value;
    const center = this.uniforms.gridCenter.value;
    center.x = cameraX;
    center.y = cameraY;
    center.z = cameraZ;
    const cameraCellX = Math.floor(cameraX / cellSize);
    const cameraCellY = Math.floor(cameraY / cellSize);
    const cameraCellZ = Math.floor(cameraZ / cellSize);

    const isDirty =
      this.isForceDirty ||
      this.registry.revision !== this.lastRegistryRevision ||
      cameraCellX !== this.lastCameraCellX ||
      cameraCellY !== this.lastCameraCellY ||
      cameraCellZ !== this.lastCameraCellZ;

    stats.registered = this.registry.aliveCount;
    stats.highResolution = this.isHighResolution ? 1 : 0;
    const fadeStepMs = Number.isFinite(this.lastFadeAt)
      ? Math.max(nowMs - this.lastFadeAt, 0)
      : 0;
    this.lastFadeAt = nowMs;

    if (isDirty) {
      this.isForceDirty = false;
      this.lastRegistryRevision = this.registry.revision;
      this.lastCameraCellX = cameraCellX;
      this.lastCameraCellY = cameraCellY;
      this.lastCameraCellZ = cameraCellZ;

      const originCellX = cameraCellX - (this.gridDims[0] >> 1);
      const originCellY = cameraCellY - (this.gridDims[1] >> 1);
      const originCellZ = cameraCellZ - (this.gridDims[2] >> 1);
      this.uniforms.gridOrigin.value.set(
        originCellX * cellSize,
        originCellY * cellSize,
        originCellZ * cellSize,
      );
      this.uniforms.gridStorageOffset.value.set(
        positiveMod(originCellX, this.gridDims[0]),
        positiveMod(originCellY, this.gridDims[1]),
        positiveMod(originCellZ, this.gridDims[2]),
      );

      this.passStamp = (this.passStamp + 1) >>> 0;
      if (this.passStamp === 0) {
        this.cellStamps.fill(0);
        this.cellVisits.fill(0);
        this.entryStamps.fill(0);
        this.entryOfferStamps?.fill(0);
        this.passStamp = 1;
      }

      const selectStart = performance.now();
      this.select(cameraX, cameraY, cameraZ, stats);
      const packStart = performance.now();
      this.pack(stats, renderer);
      const end = performance.now();

      stats.selectMs = packStart - selectStart;
      stats.packMs = end - packStart;
      if (stats.selectMs > stats.selectMsPeak)
        stats.selectMsPeak = stats.selectMs;
      if (stats.packMs > stats.packMsPeak) stats.packMsPeak = stats.packMs;
      stats.clustered = this.selectedCount;
      this.uniforms.clusteredCount.value = this.packedCount;
    } else {
      stats.selectMs = 0;
      stats.packMs = 0;
    }

    if (!isDirty && this.activeCount === 0 && this.enteringCount === 0) return;
    if (!isDirty && this.enteringCount > 0) this.refreshPresence();
    if (this.activeCount > 0) this.stepFades(fadeStepMs, stats, isDirty);
    if (this.enteringCount > 0) this.stepEntries(isDirty);
    if (this.gridChanges?.upload(this.gridTexture, renderer))
      stats.gridTextureUploads++;
    this.overflowChanges?.upload(this.overflowTexture, renderer);
  }

  /**
   * Writes this frame's flicker of every packed light for the shaders
   * (`uniforms.flickerNow`): `sampleFlicker` at `timeMs`, the clock the
   * frame's other shader motion reads, once a light instead of once a
   * fragment. Call it every drawn frame, after {@link update}. A frame
   * with no flickering light packed uploads nothing.
   */
  updateFlicker(timeMs: number, renderer?: Renderer | null): void {
    const { flags, flickers } = this.registry;
    const data = this.flickerData;
    const scratch = this.flickerScratch;
    const seconds = timeMs * 0.001;
    let end = 0;
    for (let row = 0; row < this.packedCount; row++) {
      const i = this.packedIndices[row];
      const base = row * 4;
      if (flags[i] & LIGHT_FLAG_FLICKER) {
        sampleFlicker(
          flickers[i * 4],
          flickers[i * 4 + 1],
          flickers[i * 4 + 2],
          seconds,
          scratch,
        );
        data[base] = scratch[0];
        data[base + 1] = scratch[1];
        data[base + 2] = scratch[2];
        data[base + 3] = scratch[3];
        end = row + 1;
      } else {
        data[base] = 1;
        data[base + 1] = 0;
        data[base + 2] = 0;
        data[base + 3] = 0;
      }
    }
    // Reset dormant rows as well. An inactive row might later be
    // reused by a steady light without another flicker pass to upload it.
    const last = this.previousFlickerEnd;
    this.previousFlickerEnd = end;
    const rows = Math.max(end, last);
    if (!rows) return;
    for (let row = this.packedCount; row < last; row++) {
      const base = row * 4;
      data[base] = 1;
      data[base + 1] = data[base + 2] = data[base + 3] = 0;
    }
    this.publishRecords(this.flickerTexture, data, rows, renderer);
  }

  // Slots can only refer to a contiguous prefix of the record table,
  // including rows retained for fading lights. A resident WebGPU copy
  // can accept that prefix in one write. On a cold draw, context loss
  // or format mismatch, Three still owns the complete CPU image.
  private publishRecords(
    texture: DataTexture,
    data: Float32Array,
    rows: number,
    renderer?: Renderer | null,
  ) {
    if (
      this.gridChanges &&
      renderer &&
      writeTextureRows(
        renderer,
        texture,
        data,
        texture.image.width,
        4 * Float32Array.BYTES_PER_ELEMENT,
        0,
        rows,
        "rgba32float",
      )
    )
      return;
    texture.needsUpdate = true;
  }

  /**
   * CPU mirror of the shader's light response, for entities and particles:
   * accumulates the falloff-weighted color of every light the point's cell
   * holds, scaled by each slot's fade, with the same spot/capsule shaping,
   * shader-matched flicker, and — when the caller supplies its local flood
   * level — the same occlusion mask the world surfaces use, so an entity
   * behind a wall stops tinting from the light the wall blocks. Mirrors the
   * chunk shader's per-fragment structure exactly: only lights present in
   * the point's grid cell contribute — color and claim alike — so a point
   * outside the window or in an overflowed cell keeps its flood look on
   * entities just as it does on blocks, and both the color and `out.claim`
   * (the unoccluded luminance claim that drives the flood remainder) carry
   * the same window fade the shader applies, keeping the combined block
   * light continuous across the rim. Zero allocation; the caller owns `out`
   * and may reuse one `options` scratch object across calls (`floodMask` is
   * the knee-mapped local flood level, 1 = fully open; `timeMs` drives the
   * same flicker curve the shader evaluates).
   */
  sampleIrradiance(
    point: [number, number, number],
    out: LocalLightSample,
    options?: { floodMask?: number; timeMs?: number },
  ): number {
    const [x, y, z] = point;
    const floodMask = options?.floodMask ?? 1;
    const timeMs = options?.timeMs ?? 0;
    const outColor = out.color;
    const {
      positions,
      ranges,
      colors,
      intensities,
      shares,
      flags,
      shapes,
      aux,
      flickers,
    } = this.registry;
    let contributors = 0;
    let claim = 0;
    let hueR = 0;
    let hueG = 0;
    let hueB = 0;

    // Cell membership, mirroring localLightCell + the fixed slot list in
    // the shader. -1 = outside the window: nothing lights or claims here.
    const origin = this.uniforms.gridOrigin.value;
    const cellSize = this.uniforms.gridCellSize.value;
    const [dimX, dimY, dimZ] = this.gridDims;
    const relX = (x - origin.x) / cellSize;
    const relY = (y - origin.y) / cellSize;
    const relZ = (z - origin.z) / cellSize;
    let gridBase = -1;
    let cell = -1;
    if (
      relX >= 0 &&
      relY >= 0 &&
      relZ >= 0 &&
      relX < dimX &&
      relY < dimY &&
      relZ < dimZ
    ) {
      const offset = this.uniforms.gridStorageOffset.value;
      cell =
        (wrapCell(relZ, offset.z, dimZ) * dimY +
          wrapCell(relY, offset.y, dimY)) *
          dimX +
        wrapCell(relX, offset.x, dimX);
      gridBase = this.gridBaseOf(cell);
    }
    const windowFade = this.windowFadeAt(x, y, z);
    const gridData = this.gridData;
    const overflowData = this.overflowData;
    const overflowBase = cell >= 0 ? this.overflowBaseOf(cell) : -1;
    // The cell's slots, then its overflow, through one body: the shader
    // lights both with localLightResponse (only slots add a shadow map,
    // which the CPU stands in for with the flood mask either way).
    const listEnd = MAX_LIGHTS_PER_CELL + OVERFLOW_SLOTS_PER_CELL;
    for (let s = 0; gridBase >= 0 && s < listEnd; s++) {
      const isOverflow = s >= MAX_LIGHTS_PER_CELL;
      const slot = isOverflow
        ? overflowData[overflowBase + s - MAX_LIGHTS_PER_CELL]
        : gridData[gridBase + s];
      const row = slot & SLOT_ROW_MASK;
      if (row === 0) {
        if (isOverflow) break;
        s = MAX_LIGHTS_PER_CELL - 1;
        continue;
      }
      const slotWeight = (slot >> SLOT_WEIGHT_SHIFT) / SLOT_WEIGHT_SCALE;
      const i = this.packedIndices[row - 1];

      let ox = positions[i * 3];
      let oy = positions[i * 3 + 1];
      let oz = positions[i * 3 + 2];
      if (shapes[i] === LIGHT_SHAPE_CAPSULE) {
        const axx = aux[i * 4];
        const axy = aux[i * 4 + 1];
        const axz = aux[i * 4 + 2];
        const len2 = Math.max(axx * axx + axy * axy + axz * axz, 1e-6);
        const t = Math.min(
          Math.max(
            ((x - ox) * axx + (y - oy) * axy + (z - oz) * axz) / len2,
            0,
          ),
          1,
        );
        ox += axx * t;
        oy += axy * t;
        oz += axz * t;
      }

      const dx = ox - x;
      const dy = oy - y;
      const dz = oz - z;
      const range = ranges[i];
      const d2 = dx * dx + dy * dy + dz * dz;
      // The shader's llLightHue: no range cutoff, inverse square distance.
      const hueWeight = (slotWeight * intensities[i] * shares[i]) / (1 + d2);
      hueR += colors[i * 3] * hueWeight;
      hueG += colors[i * 3 + 1] * hueWeight;
      hueB += colors[i * 3 + 2] * hueWeight;
      if (d2 >= range * range) continue;
      const dist = Math.sqrt(Math.max(d2, 1e-6));
      // Masked lights window by their flood's L1 diamond, like the shader.
      const windowDist =
        flags[i] & LIGHT_FLAG_MASKED
          ? maskedWindowDistance(dist, dx, dy, dz)
          : dist;
      if (windowDist >= range) continue;
      const falloff = localLightFalloff(windowDist, range, d2);

      // The shader's flame: brightness, and a shiver of the point its lit
      // colour leaves from (the claim keeps the real origin).
      let flicker = 1;
      let litFalloff = falloff;
      if (flags[i] & LIGHT_FLAG_FLICKER) {
        const f = this.flickerScratch;
        sampleFlicker(
          flickers[i * 4],
          flickers[i * 4 + 1],
          flickers[i * 4 + 2],
          timeMs * 0.001,
          f,
        );
        flicker = f[0];
        const mx = dx + f[1];
        const my = dy + f[2];
        const mz = dz + f[3];
        const movedD2 = mx * mx + my * my + mz * mz;
        const movedDist = Math.sqrt(Math.max(movedD2, 1e-6));
        litFalloff = localLightFalloff(
          flags[i] & LIGHT_FLAG_MASKED
            ? maskedWindowDistance(movedDist, mx, my, mz)
            : movedDist,
          range,
          movedD2,
        );
      }

      let angular = 1;
      if (shapes[i] === LIGHT_SHAPE_SPOT) {
        // -L · spotDir against the cone edges, matching the shader.
        const cos =
          (-dx / dist) * aux[i * 4] +
          (-dy / dist) * aux[i * 4 + 1] +
          (-dz / dist) * aux[i * 4 + 2];
        angular = Math.min(
          Math.max((cos - aux[i * 4 + 3]) * flickers[i * 4 + 3], 0),
          1,
        );
        angular *= angular;
        if (angular <= 0) continue;
      }

      // The claim: falloff, cone shaping and the slot's fade — no flicker,
      // no shadow map. Accumulated before the occlusion continue, because
      // a wall-blocked light still owns its coverage: the baked flood term
      // must not refill the side the analytic model keeps dark. A masked
      // light claims only what its flood mask lets it deliver, like the
      // shader: where the mask fades it out, the flood takes over.
      claim +=
        slotWeight *
        intensities[i] *
        shares[i] *
        falloff *
        angular *
        (flags[i] & LIGHT_FLAG_MASKED ? floodMask : 1) *
        (colors[i * 3] * LUMA_R +
          colors[i * 3 + 1] * LUMA_G +
          colors[i * 3 + 2] * LUMA_B);

      // Masked lights (and shadow-requesting statics, whose atlas map the
      // CPU cannot read) use the flood mask as their occlusion term.
      let occlusion = 1;
      if (
        flags[i] & LIGHT_FLAG_MASKED ||
        (flags[i] & LIGHT_FLAG_SHADOW_REQUEST && flags[i] & LIGHT_FLAG_STATIC)
      ) {
        occlusion = floodMask;
      }
      if (occlusion <= 0) continue;

      // The shader's wrap rises with distance; the consumer applies the
      // near wrap to the whole sum, so each light carries the difference.
      const energy =
        slotWeight *
        intensities[i] *
        shares[i] *
        litFalloff *
        angular *
        flicker *
        occlusion *
        lambertReachGain(dist / range);
      outColor[0] += colors[i * 3] * energy;
      outColor[1] += colors[i * 3 + 1] * energy;
      outColor[2] += colors[i * 3 + 2] * energy;
      contributors++;
    }
    // The analytic tint rides the same window fade the shader applies to
    // fragments; the claim stays unfaded and the fade is reported alongside
    // it, so consumers reproduce the shader's exact crossfade
    // (blockLightFloodRemainder mixes the owned remainder toward 1 by it)
    // and an entity's combined block light stays continuous across the rim
    // exactly like the ground under it.
    outColor[0] *= windowFade;
    outColor[1] *= windowFade;
    outColor[2] *= windowFade;
    out.count = contributors;
    out.claim = claim;
    if (out.lightHue) {
      out.lightHue[0] = hueR;
      out.lightHue[1] = hueG;
      out.lightHue[2] = hueB;
    }
    out.windowFade = windowFade;
    return contributors;
  }

  /**
   * Rewrite only the shadow-facing data (flags bit 2 + texels 4–5) of every
   * packed record. Runs when shadow slots change on a frame where the main
   * pack did not — a ≤ 32 KB re-upload, counted in stats.
   */
  refreshShadowTexels(stats: LocalLightStats): void {
    for (let row = 0; row < this.packedCount; row++) {
      this.writeShadowTexels(row, this.packedIndices[row]);
    }
    this.dataTexture.needsUpdate = true;
    stats.dataTextureUploads++;
  }

  // ── internals ────────────────────────────────────────────────────────────

  /** Mirrors `localLightWindowFade` in shader.ts. */
  private windowFadeAt(x: number, y: number, z: number): number {
    const center = this.uniforms.gridCenter.value;
    const half = this.uniforms.gridHalf.value;
    const edge = Math.min(
      half.x - Math.abs(x - center.x),
      half.y - Math.abs(y - center.y),
      half.z - Math.abs(z - center.z),
    );
    return Math.min(Math.max(edge / center.w, 0), 1);
  }

  /** Toroidal storage cell of a world cell, mirroring `localLightCell`. */
  private storageIndex(cellX: number, cellY: number, cellZ: number): number {
    const [dimX, dimY, dimZ] = this.gridDims;
    return (
      (positiveMod(cellZ, dimZ) * dimY + positiveMod(cellY, dimY)) * dimX +
      positiveMod(cellX, dimX)
    );
  }

  /** Physical slot cell in both textures. Mirrored by cellOf in shading. */
  private slotCell(cell: number): number {
    return this.rowBases ? this.rowBases[cell >>> 5] + (cell & 31) : cell;
  }

  private gridBaseOf(cell: number): number {
    return this.slotCell(cell) * MAX_LIGHTS_PER_CELL;
  }

  /** Steady lights a cell may keep this frame. */
  private slotCap(): number {
    if (this.isHighResolution) {
      return Math.min(this.maxLightsPerCell, this.highResolutionLightsPerCell);
    }
    return this.maxLightsPerCell;
  }

  private clearCellState() {
    this.cellSlotCounts.fill(0);
    this.isCellTagged.fill(0);
    this.isCellActive.fill(0);
    this.activeCount = 0;
    // Forgetting which cells are occupied means no pass will revisit them:
    // their texels must go now, or they keep row numbers that the next
    // pass hands to other lights.
    this.occupiedCount = 0;
    this.gridData.fill(0);
    this.gridChanges?.clear();
    this.gridTexture.needsUpdate = true;
    this.clearOverflow();
    this.overflowChanges?.clear();
    this.overflowTexture.needsUpdate = true;
    this.isOverflowDirty = false;
    this.isResetPending = true;
  }

  private encodeWeight(weight: number): number {
    // Smoothstep: a fade eases in and out instead of starting and stopping
    // abruptly, and a crossfade's two sides still sum to one.
    const eased = weight * weight * (3 - 2 * weight);
    return Math.round(eased * SLOT_WEIGHT_SCALE);
  }

  private writeShadowTexels(row: number, i: number): void {
    const data = this.lightData;
    const base = row * DATA_TEXELS_PER_LIGHT * 4;
    const registryFlags = this.registry.flags[i];
    const record = this.shadowProvider ? this.shadowProvider(i) : null;
    const hasShadowData =
      record !== null &&
      record.slot >= 0 &&
      (record.staticMask | record.dynamicMask) !== 0;

    let packed =
      (registryFlags & LIGHT_FLAG_FLICKER ? PACKED_FLAG_FLICKER : 0) |
      (this.registry.shapes[i] << 4);
    if (hasShadowData) {
      packed |= PACKED_FLAG_SHADOWED;
    }
    if (
      registryFlags & LIGHT_FLAG_MASKED ||
      (registryFlags & LIGHT_FLAG_SHADOW_REQUEST &&
        registryFlags & LIGHT_FLAG_STATIC)
    ) {
      // A static light that wants (or is still waiting for) a shadow slot
      // leans on the flood mask instead of leaking — and the bit stays set
      // for holders too: passes that cannot afford the atlas sampler (fluid
      // specular) occlude by the mask alone, while the diffuse ladder
      // COMPOSES the per-light atlas on top of it. The mask floor is what
      // keeps a holder's unmapped faces (mount-skipped, or FIFO-pending)
      // from pouring unoccluded light through the very block they are
      // mounted against.
      packed |= PACKED_FLAG_MASKED;
    }
    data[base + 7] = packed;

    if (hasShadowData && record) {
      data[base + 16] = record.slot;
      data[base + 17] = record.staticMask;
      data[base + 18] = record.dynamicMask;
      data[base + 19] = record.near;
      data[base + 20] = record.far;
      data[base + 21] = record.tanHalf;
      data[base + 22] = record.weight;
      data[base + 23] = 0;
    } else {
      data[base + 16] = -1;
      data[base + 17] = 0;
      data[base + 18] = 0;
      data[base + 19] = 0;
      data[base + 20] = 0;
      data[base + 21] = 0;
      data[base + 22] = 0;
      data[base + 23] = 0;
    }
  }

  private select(
    cameraX: number,
    cameraY: number,
    cameraZ: number,
    stats: LocalLightStats,
  ) {
    const {
      aliveIndices,
      aliveCount,
      positions,
      ranges,
      colors,
      intensities,
      priorityBiases,
      shares,
    } = this.registry;
    const radius = this.analyticRadius;
    // Rows are kept free for lights fading out of the selection, so a light
    // leaving it can finish its fade instead of vanishing.
    const limit = Math.min(
      this.maxClusteredLights,
      MAX_CLUSTERED_LIGHTS - this.fadingRowReserve,
    );
    const cellSize = this.uniforms.gridCellSize.value;
    // Candidates must be able to touch both the analytic radius and the
    // exact cell-aligned window the binning and the shader use (the vertical
    // span is deliberately shorter than the horizontal): a light outside it
    // could never be binned, so selecting it would waste a slot.
    const origin = this.uniforms.gridOrigin.value;
    const lowX = Math.max(origin.x, cameraX - radius);
    const lowY = Math.max(origin.y, cameraY - radius);
    const lowZ = Math.max(origin.z, cameraZ - radius);
    const highX = Math.min(
      origin.x + this.gridDims[0] * cellSize,
      cameraX + radius,
    );
    const highY = Math.min(
      origin.y + this.gridDims[1] * cellSize,
      cameraY + radius,
    );
    const highZ = Math.min(
      origin.z + this.gridDims[2] * cellSize,
      cameraZ + radius,
    );
    const heapScores = this.heapScores;
    const heapIndices = this.heapIndices;
    let heapSize = 0;
    let candidates = 0;

    for (let k = 0; k < aliveCount; k++) {
      const i = aliveIndices[k];
      if (!this.registry.isEnabledAt(i)) continue;
      // Programmatic lights and block scans without skipZeroShareBlocks
      // can register inert records. Selecting one spends a cell slot and
      // shader iteration on zero energy, crowding out contributing lights.
      if (shares[i] <= 0) continue;
      const px = positions[i * 3];
      const py = positions[i * 3 + 1];
      const pz = positions[i * 3 + 2];
      const range = ranges[i];
      if (
        px < lowX - range ||
        px > highX + range ||
        py < lowY - range ||
        py > highY + range ||
        pz < lowZ - range ||
        pz > highZ + range
      ) {
        continue;
      }
      const dx = px - cameraX;
      const dy = py - cameraY;
      const dz = pz - cameraZ;
      const d2 = dx * dx + dy * dy + dz * dz;
      candidates++;
      if (limit <= 0) continue;

      const luma =
        intensities[i] *
        (colors[i * 3] * LUMA_R +
          colors[i * 3 + 1] * LUMA_G +
          colors[i * 3 + 2] * LUMA_B);
      let score = (luma * range * range) / Math.max(d2, 1) + priorityBiases[i];
      if (this.selectedGenerations[i] === this.registry.generationAt(i)) {
        score *= this.selectionHysteresis;
      }

      if (heapSize < limit) {
        heapScores[heapSize] = score;
        heapIndices[heapSize] = i;
        heapSize++;
        if (heapSize === limit) {
          // Heapify once when full; cheaper than sift-up per insert.
          for (let n = (heapSize >> 1) - 1; n >= 0; n--) {
            this.siftDown(n, heapSize);
          }
        }
      } else if (
        score > heapScores[0] ||
        (score === heapScores[0] && i < heapIndices[0])
      ) {
        heapScores[0] = score;
        heapIndices[0] = i;
        this.siftDown(0, heapSize);
      }
    }

    stats.candidates = candidates;

    // Rank selected lights deterministically by (score desc, slot asc).
    const count = heapSize;
    const selected = this.selectedIndices;
    const sortedScores = this.sortedScores;
    for (let n = 0; n < count; n++) {
      selected[n] = heapIndices[n];
      sortedScores[n] = heapScores[n];
    }
    for (let a = 1; a < count; a++) {
      const index = selected[a];
      const score = sortedScores[a];
      let b = a - 1;
      while (
        b >= 0 &&
        (sortedScores[b] < score ||
          (sortedScores[b] === score && selected[b] > index))
      ) {
        selected[b + 1] = selected[b];
        sortedScores[b + 1] = sortedScores[b];
        b--;
      }
      selected[b + 1] = index;
      sortedScores[b + 1] = score;
    }

    let churn = 0;
    const selectedGenerations = this.selectedGenerations;
    for (let n = 0; n < count; n++) {
      const i = selected[n];
      if (selectedGenerations[i] !== this.registry.generationAt(i)) {
        churn++;
        this.entryStamps[i] = this.passStamp;
        // After a reset every cell starts at full weight, and so does this.
        if (!this.isResetPending) {
          this.entryTimes[i] = this.nowMs;
          if (this.isEntering[i] === 0) {
            this.isEntering[i] = 1;
            this.enteringLights[this.enteringCount++] = i;
          }
        }
      }
    }
    let previousCount = 0;
    for (let k = 0; k < aliveCount; k++) {
      const i = aliveIndices[k];
      if (selectedGenerations[i] === this.registry.generationAt(i)) {
        previousCount++;
      }
    }
    churn += Math.max(previousCount - (count - churn), 0);
    stats.selectionChurn = churn;

    selectedGenerations.fill(0);
    for (let n = 0; n < count; n++) {
      const i = selected[n];
      selectedGenerations[i] = this.registry.generationAt(i);
    }

    this.selectedCount = count;
  }

  private siftDown(node: number, size: number) {
    const scores = this.heapScores;
    const indices = this.heapIndices;
    for (;;) {
      const left = node * 2 + 1;
      if (left >= size) return;
      const right = left + 1;
      // The "smallest" element sits at the root: lower score, or equal
      // score with the higher slot index (so ties evict the later handle).
      let smallest = left;
      if (
        right < size &&
        (scores[right] < scores[left] ||
          (scores[right] === scores[left] && indices[right] > indices[left]))
      ) {
        smallest = right;
      }
      if (
        scores[smallest] > scores[node] ||
        (scores[smallest] === scores[node] && indices[smallest] < indices[node])
      ) {
        return;
      }
      const score = scores[node];
      const index = indices[node];
      scores[node] = scores[smallest];
      indices[node] = indices[smallest];
      scores[smallest] = score;
      indices[smallest] = index;
      node = smallest;
    }
  }

  // A change of rank can otherwise rewrite every cell reached by a light
  // even when its coverage and all of the cell's choices stay identical.
  private packSelectedRows() {
    const ranks = this.rankOfRow;
    const count = this.selectedCount;
    // Ranks start at zero, so 255 can stand for a vacant row even at cap.
    ranks?.fill(MAX_CLUSTERED_LIGHTS, 0, count);
    for (let row = 0; row < this.packedCount; row++) {
      const i = this.packedIndices[row];
      if (
        ranks &&
        row < count &&
        this.selectedGenerations[i] &&
        this.entryStamps[i] !== this.passStamp
      ) {
        ranks[row] = 0; // Reserve the incumbent until its new rank is known.
      } else {
        this.rowOf[i] = -1;
      }
    }
    let vacant = 0;
    for (let rank = 0; rank < count; rank++) {
      const i = this.selectedIndices[rank];
      let row = rank;
      if (ranks) {
        row = this.rowOf[i];
        if (row < 0) {
          while (ranks[vacant] !== MAX_CLUSTERED_LIGHTS) vacant++;
          row = vacant++;
        }
        ranks[row] = rank;
      }
      this.rowOf[i] = row;
      this.packedIndices[row] = i;
    }
  }

  private pack(stats: LocalLightStats, renderer?: Renderer | null) {
    const registry = this.registry;
    const {
      positions,
      ranges,
      colors,
      intensities,
      shares,
      shapes,
      aux,
      flickers,
    } = registry;
    const [dimX, dimY, dimZ] = this.gridDims;
    const cellSize = this.uniforms.gridCellSize.value;
    const origin = this.uniforms.gridOrigin.value;
    const originX = Math.round(origin.x / cellSize);
    const originY = Math.round(origin.y / cellSize);
    const originZ = Math.round(origin.z / cellSize);
    const isReset = this.isResetPending;
    this.isResetPending = false;
    const stamp = this.passStamp;
    // All offers are clamped to this window. Reuse the shader's origin
    // offset for compact grids, so even negative world coordinates only
    // need one wrap per axis inside the innermost loop.
    const offset = this.gridChanges
      ? this.uniforms.gridStorageOffset.value
      : undefined;
    const slotCap = this.slotCap();
    const cellStamps = this.cellStamps;
    const entryOfferStamps = this.entryOfferStamps;
    const desiredCounts = this.desiredCounts;
    const reservedLights = this.reservedLights;
    const reservedImportances = this.reservedImportances;
    let touchedCount = 0;
    let overflowed = 0;
    this.offerCount = 0;

    // 1. Desired membership: each selected light offers itself to every
    // cell it reaches, and each cell keeps its `slotCap` most important
    // offers. Importance is the light's falloff at the cell, independent of
    // the camera, so the camera moving never reorders a cell.
    for (let rank = 0; rank < this.selectedCount; rank++) {
      const i = this.selectedIndices[rank];
      const px = positions[i * 3];
      const py = positions[i * 3 + 1];
      const pz = positions[i * 3 + 2];
      const range = ranges[i];
      const isCapsule = shapes[i] === LIGHT_SHAPE_CAPSULE;

      let minX = px - range;
      let minY = py - range;
      let minZ = pz - range;
      let maxX = px + range;
      let maxY = py + range;
      let maxZ = pz + range;
      // A capsule reaches from both endpoints; grow the cell AABB to cover
      // the far end as well.
      if (isCapsule) {
        const ex = px + aux[i * 4];
        const ey = py + aux[i * 4 + 1];
        const ez = pz + aux[i * 4 + 2];
        minX = Math.min(minX, ex - range);
        minY = Math.min(minY, ey - range);
        minZ = Math.min(minZ, ez - range);
        maxX = Math.max(maxX, ex + range);
        maxY = Math.max(maxY, ey + range);
        maxZ = Math.max(maxZ, ez + range);
      }
      const cellMinX = Math.max(Math.floor(minX / cellSize), originX);
      const cellMinY = Math.max(Math.floor(minY / cellSize), originY);
      const cellMinZ = Math.max(Math.floor(minZ / cellSize), originZ);
      const cellMaxX = Math.min(
        Math.floor(maxX / cellSize),
        originX + dimX - 1,
      );
      const cellMaxY = Math.min(
        Math.floor(maxY / cellSize),
        originY + dimY - 1,
      );
      const cellMaxZ = Math.min(
        Math.floor(maxZ / cellSize),
        originZ + dimZ - 1,
      );

      const energy =
        intensities[i] *
        shares[i] *
        (colors[i * 3] * LUMA_R +
          colors[i * 3 + 1] * LUMA_G +
          colors[i * 3 + 2] * LUMA_B);
      // Cells the sphere misses entirely are skipped: they would spend a
      // slot on a light that contributes nothing there.
      const isReachTested = !isCapsule;
      const isMasked = (registry.flags[i] & LIGHT_FLAG_MASKED) !== 0;
      const isDynamic = (registry.flags[i] & LIGHT_FLAG_STATIC) === 0;
      const entering = this.isEntering[i] ? entryOfferStamps : undefined;
      const rangeSq = range * range;

      const cached =
        !isDynamic && !isCapsule
          ? this.staticCells?.lookup(
              registry,
              i,
              cellSize,
              cellMinX,
              cellMinY,
              cellMinZ,
              cellMaxX,
              cellMaxY,
              cellMaxZ,
            )
          : undefined;
      if (cached && cached.count >= 0) {
        // Replay in the original z/y/x order within the current rank.
        // A changed intensity can promote even a previous overflow light.
        for (let k = 0; k < cached.count; k++) {
          const cell = cached.cells[k];
          if (cellStamps[cell] !== stamp)
            this.beginCellOffers(cell, stamp, touchedCount++);
          const importance = energy * cached.falloffs[k];
          this.recordOffer(cell, i, importance);
          if (entering) entering[cell] = stamp;
          overflowed += this.offerToCell(cell, i, importance, slotCap);
        }
        continue;
      }
      const offerStart = this.offerCount;
      for (let cz = cellMinZ; cz <= cellMaxZ; cz++) {
        const dz = spanDistance(pz, cz * cellSize, cellSize);
        const sz = offset
          ? wrapCell(cz - originZ, offset.z, dimZ)
          : positiveMod(cz, dimZ);
        for (let cy = cellMinY; cy <= cellMaxY; cy++) {
          const dy = spanDistance(py, cy * cellSize, cellSize);
          const sy = offset
            ? wrapCell(cy - originY, offset.y, dimY)
            : positiveMod(cy, dimY);
          for (let cx = cellMinX; cx <= cellMaxX; cx++) {
            const dx = spanDistance(px, cx * cellSize, cellSize);
            const d2 = dx * dx + dy * dy + dz * dz;
            if (isReachTested && d2 >= rangeSq) continue;
            // A masked light reaches no further than its flood's diamond.
            const windowDist = isMasked
              ? maskedWindowDistance(Math.sqrt(d2), dx, dy, dz)
              : Math.sqrt(d2);
            if (isReachTested && windowDist >= range) continue;
            const cell =
              (sz * dimY + sy) * dimX +
              (offset
                ? wrapCell(cx - originX, offset.x, dimX)
                : positiveMod(cx, dimX));
            if (cellStamps[cell] !== stamp)
              this.beginCellOffers(cell, stamp, touchedCount++);
            const falloff = localLightFalloff(windowDist, range, d2);
            if (cached) {
              const k = this.offerCount - offerStart;
              if (k < CACHED_CELLS) {
                cached.cells[k] = cell;
                cached.falloffs[k] = falloff;
              }
            }
            const importance = energy * falloff;
            this.recordOffer(cell, i, importance);
            if (entering) entering[cell] = stamp;
            overflowed += this.offerToCell(cell, i, importance, slotCap);
            if (isDynamic) {
              const held = reservedLights[cell];
              const heldImportance = reservedImportances[cell];
              if (
                held < 0 ||
                importance > heldImportance ||
                (importance === heldImportance && i < held)
              ) {
                reservedLights[cell] = i;
                reservedImportances[cell] = importance;
              }
            }
          }
        }
      }
      if (cached) cached.count = this.offerCount - offerStart;
    }

    if (slotCap > 0) overflowed -= this.reserveDynamicSlots(touchedCount);

    // 2. Reconcile every cell touched this pass or holding slots from the
    // last one against its desired membership.
    const cellVisits = this.cellVisits;
    let visitedCount = 0;
    let refreshCount = 0;
    for (let t = 0; t < touchedCount; t++) {
      const cell = this.touchedCells[t];
      cellVisits[cell] = stamp;
      this.visitedCells[visitedCount++] = cell;
      // Every cell still gets its full pack. Keep only those that need
      // entry updates between packs, including offers that won no slot.
      if (entryOfferStamps?.[cell] === stamp)
        this.touchedCells[refreshCount++] = cell;
    }
    this.entryRefreshCount = entryOfferStamps ? refreshCount : touchedCount;
    for (let o = 0; o < this.occupiedCount; o++) {
      const cell = this.occupiedCells[o];
      if (cellVisits[cell] === stamp) continue;
      cellVisits[cell] = stamp;
      this.visitedCells[visitedCount++] = cell;
    }
    let occupiedCount = 0;
    for (let v = 0; v < visitedCount; v++) {
      const cell = this.visitedCells[v];
      this.reconcileCell(cell, isReset, originX, originY, originZ);
      if (this.cellSlotCounts[cell] > 0) {
        this.occupiedCells[occupiedCount++] = cell;
      }
    }
    this.occupiedCount = occupiedCount;

    // 3. Rows for the selection, then lights still fading out of some cell.
    this.packSelectedRows();
    const rowOf = this.rowOf;
    let packedCount = this.selectedCount;
    let fadingLights = 0;
    let fadingSlots = 0;
    for (let o = 0; o < occupiedCount; o++) {
      const cell = this.occupiedCells[o];
      const base = cell * MAX_LIGHTS_PER_CELL;
      let count = this.cellSlotCounts[cell];
      for (let k = 0; k < count; k++) {
        const target = this.slotTargets[base + k];
        if (this.slotWeights[base + k] !== target) fadingSlots++;
        if (target === 1) continue;
        const i = lightHandleIndex(this.slotHandles[base + k]);
        if (rowOf[i] >= 0) continue;
        if (packedCount < MAX_CLUSTERED_LIGHTS) {
          rowOf[i] = packedCount;
          this.packedIndices[packedCount++] = i;
          fadingLights++;
          continue;
        }
        // Every row is taken: this fade ends here.
        for (let m = k; m < count - 1; m++) {
          this.slotHandles[base + m] = this.slotHandles[base + m + 1];
          this.slotWeights[base + m] = this.slotWeights[base + m + 1];
          this.slotTargets[base + m] = this.slotTargets[base + m + 1];
        }
        count--;
        k--;
      }
      this.cellSlotCounts[cell] = count;
    }
    this.packedCount = packedCount;
    this.refreshPresence();

    // 4. Grid texels for every visited cell (cleared cells write zeros),
    // and each one's overflow: every light that reaches it past its slots.
    // Cells with overflow last pass and not visited now lost all their
    // lights.
    this.clearOverflow();
    for (let v = 0; v < visitedCount; v++) {
      const cell = this.visitedCells[v];
      // Compact tables upload only at the end of update. stepFades will
      // write both rows for every active cell, including fades ending on
      // this frame. Avoid sorting the intermediate overflow as well.
      if (this.gridChanges && this.isCellActive[cell]) continue;
      this.writeCellSlots(cell);
      // Below the cap every offer won a slot. Settled slots carry
      // full weight, so no part of those lights can spill. The clear
      // above already dirtied any overflow row vacated this pass.
      if (
        !this.gridChanges ||
        (cellStamps[cell] === stamp && desiredCounts[cell] >= slotCap)
      ) {
        this.writeCellOverflow(cell);
      }
    }
    if (this.isOverflowDirty) {
      this.overflowTexture.needsUpdate = true;
      this.isOverflowDirty = false;
    }

    // 5. Light records.
    const data = this.lightData;
    for (let row = 0; row < packedCount; row++) {
      const i = this.packedIndices[row];
      const base = row * DATA_TEXELS_PER_LIGHT * 4;
      const energy = intensities[i] * shares[i];
      data[base] = positions[i * 3];
      data[base + 1] = positions[i * 3 + 1];
      data[base + 2] = positions[i * 3 + 2];
      data[base + 3] = ranges[i];
      data[base + 4] = colors[i * 3] * energy;
      data[base + 5] = colors[i * 3 + 1] * energy;
      data[base + 6] = colors[i * 3 + 2] * energy;
      data[base + 7] = 0; // flags land in writeShadowTexels below
      data[base + 8] = aux[i * 4];
      data[base + 9] = aux[i * 4 + 1];
      data[base + 10] = aux[i * 4 + 2];
      data[base + 11] = aux[i * 4 + 3];
      data[base + 12] = flickers[i * 4];
      data[base + 13] = flickers[i * 4 + 1];
      data[base + 14] = flickers[i * 4 + 2];
      data[base + 15] = flickers[i * 4 + 3];
      this.writeShadowTexels(row, i);
      this.packedPositions[i * 3] = positions[i * 3];
      this.packedPositions[i * 3 + 1] = positions[i * 3 + 1];
      this.packedPositions[i * 3 + 2] = positions[i * 3 + 2];
    }

    stats.cellsOverflowed = overflowed;
    stats.fadingSlots = fadingSlots;
    stats.fadingLights = fadingLights;
    if (!this.gridChanges) {
      this.gridTexture.needsUpdate = true;
      stats.gridTextureUploads++;
    }
    if (packedCount || !this.gridChanges || !renderer) {
      this.publishRecords(this.dataTexture, data, packedCount, renderer);
      stats.dataTextureUploads++;
    }
  }

  /**
   * Gives each touched cell's most important non-static light a slot past
   * the cap when the cap's ranking left it out. A static light that loses
   * its slot still shows through its flood; a dynamic one (the torch in the
   * player's hand) has no flood, so losing the slot blacked its light out
   * across the whole 8-block cell, a hard line on the cell border. Nothing
   * is evicted to make room: an evicted static would fall back to its flood,
   * which the dynamic light's claim then dims. The shader and the CPU sample
   * read up to `MAX_LIGHTS_PER_CELL` and stop at the first empty slot, so a
   * cap-plus-one list needs nothing else. Returns how many lights it placed.
   */
  private reserveDynamicSlots(touchedCount: number): number {
    const lights = this.desiredLights;
    let placed = 0;
    for (let t = 0; t < touchedCount; t++) {
      const cell = this.touchedCells[t];
      const reserved = this.reservedLights[cell];
      if (reserved < 0) continue;
      const base = cell * MAX_LIGHTS_PER_CELL;
      const count = this.desiredCounts[cell];
      if (count >= MAX_LIGHTS_PER_CELL) continue;
      let isListed = false;
      for (let k = 0; k < count; k++) {
        if (lights[base + k] === reserved) {
          isListed = true;
          break;
        }
      }
      if (isListed) continue;
      lights[base + count] = reserved;
      this.desiredImportances[base + count] = this.reservedImportances[cell];
      this.desiredCounts[cell] = count + 1;
      placed++;
    }
    return placed;
  }

  private beginCellOffers(cell: number, stamp: number, index: number) {
    this.cellStamps[cell] = stamp;
    this.desiredCounts[cell] = 0;
    this.reservedLights[cell] = -1;
    this.offerHead[cell] = -1;
    this.touchedCells[index] = cell;
  }

  /**
   * Offer a light to a cell's desired list (importance descending, ties to
   * the lower registry slot, so the order never depends on the camera).
   * Returns 1 when a light fell off a full list.
   */
  private offerToCell(
    cell: number,
    i: number,
    importance: number,
    cap: number,
  ): number {
    if (cap <= 0) return 1;
    const base = cell * MAX_LIGHTS_PER_CELL;
    const lights = this.desiredLights;
    const importances = this.desiredImportances;
    const count = this.desiredCounts[cell];
    let at = count;
    while (at > 0) {
      const above = importances[base + at - 1];
      if (
        above > importance ||
        (above === importance && lights[base + at - 1] < i)
      ) {
        break;
      }
      at--;
    }
    if (at >= cap) return 1;
    for (let k = Math.min(count, cap - 1); k > at; k--) {
      lights[base + k] = lights[base + k - 1];
      importances[base + k] = importances[base + k - 1];
    }
    lights[base + at] = i;
    importances[base + at] = importance;
    if (count < cap) {
      this.desiredCounts[cell] = count + 1;
      return 0;
    }
    return 1;
  }

  /**
   * One cell's new slot list: its desired lights (keeping the weight of any
   * it already held), then the lights it held that are still alive and
   * still reach it but lost their place, fading out from where they were.
   */
  private reconcileCell(
    cell: number,
    isReset: boolean,
    originX: number,
    originY: number,
    originZ: number,
  ) {
    const [dimX, dimY, dimZ] = this.gridDims;
    const base = cell * MAX_LIGHTS_PER_CELL;
    const desired =
      this.cellStamps[cell] === this.passStamp ? this.desiredCounts[cell] : 0;
    const tags = this.cellTags;
    const tagBase = cell * 3;
    // The scrolling window contains exactly one world cell per storage
    // slot. If its old tag is still inside, that cell hasn't changed.
    // A moved emitter often leaves most of the compact grid untouched.
    // Keep those lists in place, including entry weights still advancing
    // in stepFades. Row remapping and overflow still run in pack.
    if (
      this.gridChanges &&
      !isReset &&
      this.isCellTagged[cell] &&
      this.cellSlotCounts[cell] === desired &&
      tags[tagBase] >= originX &&
      tags[tagBase] < originX + dimX &&
      tags[tagBase + 1] >= originY &&
      tags[tagBase + 1] < originY + dimY &&
      tags[tagBase + 2] >= originZ &&
      tags[tagBase + 2] < originZ + dimZ
    ) {
      let k = 0;
      for (; k < desired; k++) {
        const slot = base + k;
        if (
          !this.slotTargets[slot] ||
          this.slotHandles[slot] !==
            this.registry.handleAt(this.desiredLights[slot])
        )
          break;
      }
      if (k === desired) return;
    }

    const storageX = cell % dimX;
    const storageY = Math.floor(cell / dimX) % dimY;
    const storageZ = Math.floor(cell / (dimX * dimY));
    const cellX = originX + positiveMod(storageX - originX, dimX);
    const cellY = originY + positiveMod(storageY - originY, dimY);
    const cellZ = originZ + positiveMod(storageZ - originZ, dimZ);
    // A cell the window just scrolled onto (or any cell after a reset)
    // starts fresh: what the storage held belonged to another world cell.
    const isFresh =
      isReset ||
      this.isCellTagged[cell] === 0 ||
      tags[tagBase] !== cellX ||
      tags[tagBase + 1] !== cellY ||
      tags[tagBase + 2] !== cellZ;
    if (isFresh) {
      tags[tagBase] = cellX;
      tags[tagBase + 1] = cellY;
      tags[tagBase + 2] = cellZ;
      this.isCellTagged[cell] = 1;
    }

    const previous = isFresh ? 0 : this.cellSlotCounts[cell];
    const matched = this.isPreviousMatched;
    matched.fill(0);
    const handles = this.mergeHandles;
    const weights = this.mergeWeights;
    const targets = this.mergeTargets;
    let count = 0;

    for (let d = 0; d < desired; d++) {
      const i = this.desiredLights[base + d];
      const handle = this.registry.handleAt(i);
      let weight = -1;
      for (let k = 0; k < previous; k++) {
        if (matched[k] === 0 && this.slotHandles[base + k] === handle) {
          matched[k] = 1;
          weight = this.slotWeights[base + k];
          break;
        }
      }
      if (weight < 0) weight = this.entryWeight(i, isFresh);
      handles[count] = handle;
      weights[count] = weight;
      targets[count] = 1;
      count++;
    }

    const registry = this.registry;
    for (let k = 0; k < previous && count < MAX_LIGHTS_PER_CELL; k++) {
      if (matched[k] === 1) continue;
      const weight = this.slotWeights[base + k];
      if (weight <= 0) continue;
      const handle = this.slotHandles[base + k];
      const i = registry.resolve(handle);
      // Gone or switched off: the source itself vanished, so does its light.
      if (i < 0 || !registry.isEnabledAt(i) || registry.shares[i] <= 0) {
        continue;
      }
      // Moved out of reach: it contributes nothing here any more.
      if (!this.reachesCell(i, cellX, cellY, cellZ)) continue;
      handles[count] = handle;
      weights[count] = weight;
      targets[count] = 0;
      count++;
    }

    let isFading = false;
    for (let k = 0; k < count; k++) {
      this.slotHandles[base + k] = handles[k];
      this.slotWeights[base + k] = weights[k];
      this.slotTargets[base + k] = targets[k];
      if (weights[k] !== targets[k]) isFading = true;
    }
    this.cellSlotCounts[cell] = count;
    if (isFading && this.isCellActive[cell] === 0) {
      this.isCellActive[cell] = 1;
      this.activeCells[this.activeCount++] = cell;
    }
  }

  /** Starting weight of a light new to a cell. */
  private entryWeight(i: number, isFresh: boolean): number {
    if (isFresh) return 1;
    // New to the selection: fade in.
    if (this.entryStamps[i] === this.passStamp) return 0;
    // A light that moved carries its light with it into the cell.
    if (
      this.packedPositions[i * 3] !== this.registry.positions[i * 3] ||
      this.packedPositions[i * 3 + 1] !== this.registry.positions[i * 3 + 1] ||
      this.packedPositions[i * 3 + 2] !== this.registry.positions[i * 3 + 2]
    ) {
      return 1;
    }
    // Otherwise it already reached this cell and just won its place (a
    // rival left, or the cell's cap grew): fade in.
    return 0;
  }

  private reachesCell(
    i: number,
    cellX: number,
    cellY: number,
    cellZ: number,
  ): boolean {
    const { positions, ranges, shapes } = this.registry;
    if (shapes[i] === LIGHT_SHAPE_CAPSULE) return true;
    const cellSize = this.uniforms.gridCellSize.value;
    const range = ranges[i];
    const dx = spanDistance(positions[i * 3], cellX * cellSize, cellSize);
    const dy = spanDistance(positions[i * 3 + 1], cellY * cellSize, cellSize);
    const dz = spanDistance(positions[i * 3 + 2], cellZ * cellSize, cellSize);
    return dx * dx + dy * dy + dz * dz < range * range;
  }

  private writeCellSlots(cell: number) {
    const slotCell = this.slotCell(cell);
    this.gridChanges?.touch(slotCell);
    const gridBase = slotCell * MAX_LIGHTS_PER_CELL;
    const base = cell * MAX_LIGHTS_PER_CELL;
    const count = this.cellSlotCounts[cell];
    for (let k = 0; k < MAX_LIGHTS_PER_CELL; k++) {
      if (k >= count) {
        this.gridData[gridBase + k] = 0;
        continue;
      }
      const row = this.rowOf[lightHandleIndex(this.slotHandles[base + k])];
      this.gridData[gridBase + k] =
        (row + 1) |
        (this.encodeWeight(this.slotWeights[base + k]) << SLOT_WEIGHT_SHIFT);
    }
  }

  /** Advance every fading slot by one frame, dropping finished fade-outs. */
  private stepFades(
    dtMs: number,
    stats: LocalLightStats,
    hasUploaded: boolean,
  ) {
    const step = this.slotFadeMs > 0 ? dtMs / this.slotFadeMs : 1;
    let fadingSlots = 0;
    let a = 0;
    while (a < this.activeCount) {
      const cell = this.activeCells[a];
      const base = cell * MAX_LIGHTS_PER_CELL;
      const count = this.cellSlotCounts[cell];
      let kept = 0;
      for (let k = 0; k < count; k++) {
        const target = this.slotTargets[base + k];
        const weight =
          target === 1
            ? Math.min(this.slotWeights[base + k] + step, 1)
            : Math.max(this.slotWeights[base + k] - step, 0);
        if (target === 0 && weight <= 0) continue;
        if (kept !== k) {
          this.slotHandles[base + kept] = this.slotHandles[base + k];
          this.slotTargets[base + kept] = target;
        }
        this.slotWeights[base + kept] = weight;
        if (weight !== target) fadingSlots++;
        kept++;
      }
      this.cellSlotCounts[cell] = kept;
      this.writeCellSlots(cell);
      // On a frame without a pack, stepEntries refreshes overflow for
      // cells offered an entering light. Other slots can fade separately.
      if (
        !this.entryOfferStamps ||
        hasUploaded ||
        !this.enteringCount ||
        this.entryOfferStamps[cell] !== this.passStamp
      ) {
        this.writeCellOverflow(cell);
      }
      let isFading = false;
      for (let k = 0; k < kept; k++) {
        if (this.slotWeights[base + k] !== this.slotTargets[base + k]) {
          isFading = true;
          break;
        }
      }
      if (isFading) {
        a++;
      } else {
        this.isCellActive[cell] = 0;
        this.activeCells[a] = this.activeCells[--this.activeCount];
      }
    }
    stats.fadingSlots = fadingSlots;
    if (!this.gridChanges) {
      this.gridTexture.needsUpdate = true;
      if (!hasUploaded) stats.gridTextureUploads++;
    }
    if (this.isOverflowDirty) {
      this.overflowTexture.needsUpdate = true;
      this.isOverflowDirty = false;
    }
  }

  private recordOffer(cell: number, i: number, importance: number) {
    if (this.offerCount === this.offerLight.length) {
      const light = new Int32Array(this.offerCount * 2);
      const next = new Int32Array(this.offerCount * 2);
      const ranked = new Float32Array(this.offerCount * 2);
      light.set(this.offerLight);
      next.set(this.offerNext);
      ranked.set(this.offerImportance);
      this.offerLight = light;
      this.offerNext = next;
      this.offerImportance = ranked;
    }
    const entry = this.offerCount++;
    this.offerLight[entry] = i;
    this.offerNext[entry] = this.offerHead[cell];
    this.offerImportance[entry] = importance;
    this.offerHead[cell] = entry;
  }

  /** How far light `i` has faded in since it joined the selection, eased. */
  private presenceByte(i: number): number {
    if (this.isEntering[i] === 0 || this.slotFadeMs <= 0)
      return SLOT_WEIGHT_SCALE;
    const t = Math.min(
      Math.max((this.nowMs - this.entryTimes[i]) / this.slotFadeMs, 0),
      1,
    );
    return this.encodeWeight(t);
  }

  // A selected light can reach dozens of cells. Compute the common fade
  // once per row before overflow, including frames with no new selection.
  private refreshPresence() {
    const presence = this.entryPresence;
    if (!presence) return;
    for (let row = 0; row < this.selectedCount; row++)
      presence[row] = this.presenceByte(this.packedIndices[row]);
  }

  /**
   * While lights are still fading into the selection, their share of each
   * cell's overflow grows every frame. Refresh those cells before retiring
   * lights so the final frame still writes their full weight.
   */
  private stepEntries(hasPacked: boolean) {
    if (!hasPacked) {
      for (let t = 0; t < this.entryRefreshCount; t++) {
        this.writeCellOverflow(this.touchedCells[t]);
      }
      if (this.isOverflowDirty) {
        this.overflowTexture.needsUpdate = true;
        this.isOverflowDirty = false;
      }
    }
    let k = 0;
    while (k < this.enteringCount) {
      const i = this.enteringLights[k];
      if (this.nowMs - this.entryTimes[i] >= this.slotFadeMs) {
        this.isEntering[i] = 0;
        this.enteringLights[k] = this.enteringLights[--this.enteringCount];
      } else {
        k++;
      }
    }
  }

  /** The eased weight a cell's slot list gives light `i`, 0 when absent. */
  private slotWeightByte(cell: number, i: number): number {
    const base = cell * MAX_LIGHTS_PER_CELL;
    const handle = this.registry.handleAt(i);
    const count = this.cellSlotCounts[cell];
    for (let k = 0; k < count; k++) {
      if (this.slotHandles[base + k] === handle) {
        return this.encodeWeight(this.slotWeights[base + k]);
      }
    }
    return 0;
  }

  /**
   * The cell's overflow list: every light offered to it this pass, each by
   * the share its slot leaves (all of it without a slot, `1 - w` while a
   * slot fades, ramping in with a light new to the selection), strongest
   * first when more than `OVERFLOW_SLOTS_PER_CELL` want in. The shader
   * lights these exactly like slots, minus the shadow map, so a lamp a full
   * cell cannot slot still lights it the way it lights the next cell: no
   * line along the cell edge.
   */
  private writeCellOverflow(cell: number) {
    let count = 0;
    const hasOffers = this.cellStamps[cell] === this.passStamp;
    // Compact slots already carry the eased weight. Index this cell's
    // rows once so every offer costs one lookup.
    // No clear between cells. The packed row must match on lookup,
    // and writeCellSlots zeros unused words when the list shrinks.
    const byRow = this.slotByRow;
    const start = byRow ? this.gridBaseOf(cell) : 0;
    if (byRow && hasOffers) {
      for (let k = this.cellSlotCounts[cell] - 1; k >= 0; k--) {
        byRow[this.gridData[start + k] & SLOT_ROW_MASK] = k;
      }
    }
    for (
      let e = hasOffers ? this.offerHead[cell] : -1;
      e >= 0;
      e = this.offerNext[e]
    ) {
      const i = this.offerLight[e];
      const row = this.rowOf[i];
      if (row < 0) continue;
      const presence = this.entryPresence
        ? this.entryPresence[row]
        : this.presenceByte(i);
      let weight: number;
      if (byRow) {
        const word = this.gridData[start + byRow[row + 1]];
        weight =
          (word & SLOT_ROW_MASK) === row + 1 ? word >>> SLOT_WEIGHT_SHIFT : 0;
      } else {
        weight = this.slotWeightByte(cell, i);
      }
      const shareByte = presence - weight;
      if (shareByte <= 0) continue;
      // Keep the original arithmetic for float rank ties.
      const share = presence / SLOT_WEIGHT_SCALE - weight / SLOT_WEIGHT_SCALE;
      if (count === this.overflowRows.length) {
        const rows = new Int32Array(count * 2);
        const shares = new Float32Array(count * 2);
        const ranks = new Float32Array(count * 2);
        rows.set(this.overflowRows);
        shares.set(this.overflowShares);
        ranks.set(this.overflowRanks);
        this.overflowRows = rows;
        this.overflowShares = shares;
        this.overflowRanks = ranks;
      }
      this.overflowRows[count] = row;
      this.overflowShares[count] = shareByte;
      this.overflowRanks[count] = this.offerImportance[e] * share;
      count++;
    }

    const base = this.overflowBaseOf(cell);
    const data = this.overflowData;
    if (count === 0) {
      if (this.hasOverflow[cell] === 1) {
        data.fill(0, base, base + OVERFLOW_SLOTS_PER_CELL);
        this.hasOverflow[cell] = 0;
        this.markOverflow(cell);
      }
      return;
    }
    // Strongest first, breaking ties in selection order even if the
    // physical records stayed in their previous rows.
    const kept = Math.min(count, OVERFLOW_SLOTS_PER_CELL);
    for (let k = 0; k < kept; k++) {
      let best = k;
      for (let m = k + 1; m < count; m++) {
        const rank = this.overflowRanks[m];
        const bestRank = this.overflowRanks[best];
        if (
          rank > bestRank ||
          (rank === bestRank &&
            this.selectionRank(this.overflowRows[m]) <
              this.selectionRank(this.overflowRows[best]))
        ) {
          best = m;
        }
      }
      if (best !== k) {
        const row = this.overflowRows[k];
        const share = this.overflowShares[k];
        const rank = this.overflowRanks[k];
        this.overflowRows[k] = this.overflowRows[best];
        this.overflowShares[k] = this.overflowShares[best];
        this.overflowRanks[k] = this.overflowRanks[best];
        this.overflowRows[best] = row;
        this.overflowShares[best] = share;
        this.overflowRanks[best] = rank;
      }
      data[base + k] =
        (this.overflowRows[k] + 1) |
        (this.overflowShares[k] << SLOT_WEIGHT_SHIFT);
    }
    data.fill(0, base + kept, base + OVERFLOW_SLOTS_PER_CELL);
    if (this.hasOverflow[cell] === 0) {
      this.hasOverflow[cell] = 1;
      this.overflowCells[this.overflowCount++] = cell;
    }
    this.markOverflow(cell);
  }

  private selectionRank(row: number) {
    return this.rankOfRow?.[row] ?? row;
  }

  private markOverflow(cell: number) {
    if (this.overflowChanges) this.overflowChanges.touch(this.slotCell(cell));
    else this.isOverflowDirty = true;
  }

  /** Empties every cell's overflow (the next pass rebuilds them). */
  private clearOverflow() {
    for (let k = 0; k < this.overflowCount; k++) {
      const cell = this.overflowCells[k];
      if (this.hasOverflow[cell] === 0) continue;
      const base = this.overflowBaseOf(cell);
      this.overflowData.fill(0, base, base + OVERFLOW_SLOTS_PER_CELL);
      this.hasOverflow[cell] = 0;
      this.markOverflow(cell);
    }
    this.overflowCount = 0;
  }

  private overflowBaseOf(cell: number): number {
    return this.slotCell(cell) * OVERFLOW_SLOTS_PER_CELL;
  }

  /** Masked by the flood (`PACKED_FLAG_MASKED`), as `writeShadowTexels` packs it. */
  private isMaskedLight(i: number): boolean {
    const flags = this.registry.flags[i];
    return (
      (flags & LIGHT_FLAG_MASKED) !== 0 ||
      ((flags & LIGHT_FLAG_SHADOW_REQUEST) !== 0 &&
        (flags & LIGHT_FLAG_STATIC) !== 0)
    );
  }
}
