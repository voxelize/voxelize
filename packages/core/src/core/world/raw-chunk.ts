import { ChunkProtocol } from "@voxelize/protocol";
import ndarray, { NdArray } from "ndarray";

import { ChunkSharedPool } from "../../libs/chunk-shared-pool";
import { WorkerTransfer } from "../../libs/worker-transfer";
import { Coords2, Coords3 } from "../../types";
import { BlockUtils } from "../../utils/block-utils";
import { ChunkUtils } from "../../utils/chunk-utils";
import { LightColor, LightUtils } from "../../utils/light-utils";

import { BlockRotation } from "./block";

export type SerializedChunkPayload = {
  id: string;
  x: number;
  z: number;
  voxels: ArrayBufferLike;
  lights: ArrayBufferLike;
  voxelsByteOffset?: number;
  voxelsLength?: number;
  lightsByteOffset?: number;
  lightsLength?: number;
  transferMode: "transfer" | "shared";
  options: RawChunkOptions;
};

export type RawChunkOptions = {
  size: number;
  maxHeight: number;
  maxLightLevel: number;
  subChunks: number;
};

export class RawChunk {
  public options: RawChunkOptions;

  public id: string;

  public name: string;

  public coords: Coords2;

  public min: Coords3;

  public max: Coords3;

  public voxels: NdArray<Uint32Array>;

  public lights: NdArray<Uint32Array>;

  constructor(id: string, coords: Coords2, options: RawChunkOptions) {
    this.id = id;
    this.name = ChunkUtils.getChunkName(coords);

    this.coords = coords;
    this.options = options;

    const { size, maxHeight } = options;

    this.voxels = ndarray(new Uint32Array(0), [size, maxHeight, size]);
    this.lights = ndarray(new Uint32Array(0), [size, maxHeight, size]);

    const [x, z] = coords;

    this.min = [x * size, 0, z * size];
    this.max = [(x + 1) * size, maxHeight, (z + 1) * size];
  }

  private static copyToTransferableArrayBuffer(
    source: ArrayBufferLike,
    byteOffset: number,
    byteLength: number,
  ): ArrayBuffer {
    const view = new Uint8Array(source, byteOffset, byteLength);
    const copy = new ArrayBuffer(byteLength);
    new Uint8Array(copy).set(view);
    return copy;
  }

  serialize(): [SerializedChunkPayload, ArrayBuffer[]] {
    const strategy = WorkerTransfer.getStrategy();
    if (strategy === "shared") {
      ChunkSharedPool.getInstance().ensureChunk(this);
    }

    const isSharedBacked =
      strategy === "shared" &&
      typeof SharedArrayBuffer !== "undefined" &&
      this.voxels.data.buffer instanceof SharedArrayBuffer;

    if (isSharedBacked) {
      return [
        {
          id: this.id,
          x: this.coords[0],
          z: this.coords[1],
          voxels: this.voxels.data.buffer,
          voxelsByteOffset: this.voxels.data.byteOffset,
          voxelsLength: this.voxels.data.length,
          lights: this.lights.data.buffer,
          lightsByteOffset: this.lights.data.byteOffset,
          lightsLength: this.lights.data.length,
          transferMode: "shared",
          options: this.options,
        },
        [],
      ];
    }

    const voxelsCopy = RawChunk.copyToTransferableArrayBuffer(
      this.voxels.data.buffer,
      this.voxels.data.byteOffset,
      this.voxels.data.byteLength,
    );
    const lightsCopy = RawChunk.copyToTransferableArrayBuffer(
      this.lights.data.buffer,
      this.lights.data.byteOffset,
      this.lights.data.byteLength,
    );

    return [
      {
        id: this.id,
        x: this.coords[0],
        z: this.coords[1],
        voxels: voxelsCopy,
        lights: lightsCopy,
        transferMode: "transfer",
        options: this.options,
      },
      [voxelsCopy, lightsCopy],
    ];
  }

  /**
   * Whether a full-width, half-open vertical range contains only raw air.
   * Used before serializing a meshing stencil: empty sky needs no worker.
   * Reads current storage every time, so bulk loads, edits and shared-buffer
   * replacement cannot leave a stale occupancy cache. Nonzero metadata is
   * conservatively sent to the mesher too. Set `batch` to combine
   * four adjacent Uint32 words per test on large empty spans.
   */
  isAirRange(minY: number, maxY: number, batch = false): boolean {
    const { size, maxHeight } = this.options;
    const data = this.voxels.data;
    if (
      !Number.isInteger(minY) ||
      !Number.isInteger(maxY) ||
      minY < 0 ||
      maxY > maxHeight ||
      minY >= maxY ||
      data.length !== size * maxHeight * size
    ) {
      return false;
    }
    for (let x = 0; x < size; x++) {
      const start = (x * maxHeight + minY) * size;
      const end = (x * maxHeight + maxY) * size;
      let i = start;
      if (batch) {
        // Each X span has its own tail. Crossing it would inspect a
        // different section, including on odd strides and sliced views.
        for (; i + 3 < end; i += 4) {
          if ((data[i] | data[i + 1] | data[i + 2] | data[i + 3]) !== 0)
            return false;
        }
      }
      for (; i < end; i++) {
        if (data[i] !== 0) return false;
      }
    }
    return true;
  }

  private static makeUint32View(
    buffer: ArrayBufferLike,
    byteOffset?: number,
    length?: number,
  ): Uint32Array {
    const resolvedByteOffset = byteOffset ?? 0;
    const resolvedLength =
      length ??
      (buffer.byteLength - resolvedByteOffset) / Uint32Array.BYTES_PER_ELEMENT;
    return new Uint32Array(buffer, resolvedByteOffset, resolvedLength);
  }

  private static makeWorkerArray(
    buffer: ArrayBufferLike,
    shouldCopy: boolean,
    byteOffset?: number,
    length?: number,
  ): Uint32Array {
    const view = RawChunk.makeUint32View(buffer, byteOffset, length);
    return shouldCopy ? new Uint32Array(view) : view;
  }

  static deserialize(data: SerializedChunkPayload): RawChunk {
    const {
      id,
      x,
      z,
      voxels,
      lights,
      options,
      voxelsByteOffset,
      voxelsLength,
      lightsByteOffset,
      lightsLength,
      transferMode,
    } = data;

    const chunk = new RawChunk(id, [x, z], options);
    const shouldCopySharedData = transferMode === "shared";

    if (lights && lights.byteLength)
      chunk.lights.data = RawChunk.makeWorkerArray(
        lights,
        shouldCopySharedData,
        lightsByteOffset,
        lightsLength,
      );
    if (voxels && voxels.byteLength)
      chunk.voxels.data = RawChunk.makeWorkerArray(
        voxels,
        shouldCopySharedData,
        voxelsByteOffset,
        voxelsLength,
      );

    return chunk;
  }

  /**
   * Takes a server payload for this chunk's coordinates. Returns whether it
   * came under a different id: a server process mints ids for the chunks it
   * generates, so after a restart it answers for the same place under a new
   * one. The chunk is still that place, so it adopts the id and the data;
   * throwing here wedged the per-frame chunk step on the first such payload.
   */
  setData(data: ChunkProtocol): boolean {
    const { id, x, z } = data;

    if (this.coords[0] !== x || this.coords[1] !== z) {
      throw new Error("Chunk coords mismatch");
    }

    const idChanged = this.id !== id;
    this.id = id;

    const { voxels, lights } = data;

    if (lights && lights.byteLength) this.lights.data = new Uint32Array(lights);
    if (voxels && voxels.byteLength) this.voxels.data = new Uint32Array(voxels);

    return idChanged;
  }

  /**
   * Get the raw voxel value at a given voxel coordinate.
   *
   * @param vx The x voxel coordinate.
   * @param vy The y voxel coordinate.
   * @param vz The z voxel coordinate.
   * @returns The raw voxel value at the given voxel coordinate. If the voxel is not within
   * the chunk, this method returns `0`.
   */
  getRawValue(vx: number, vy: number, vz: number) {
    // Inlined bounds check + local mapping: this is the hottest read in the
    // client (every column walk, raycast step, and light sample lands here),
    // and the tuple-returning helpers it used to call allocated two arrays
    // per read. A water column walk of sixty blocks made a hundred and
    // twenty of them per entity per frame.
    const lx = (vx | 0) - this.min[0];
    const ly = (vy | 0) - this.min[1];
    const lz = (vz | 0) - this.min[2];
    const { size, maxHeight } = this.options;
    if (
      lx < 0 ||
      lx >= size ||
      ly < 0 ||
      ly >= maxHeight ||
      lz < 0 ||
      lz >= size
    ) {
      return 0;
    }
    return this.voxels.get(lx, ly, lz);
  }

  /**
   * Set the raw voxel value at a given voxel coordinate.
   *
   * Note: This method is purely client-side and does not affect the actual values on the server.
   *
   * @param vx The x voxel coordinate.
   * @param vy The y voxel coordinate.
   * @param vz The z voxel coordinate.
   * @param value The raw voxel value to set at the given voxel coordinate.
   * @returns The raw voxel value at the given voxel coordinate.
   */
  setRawValue(vx: number, vy: number, vz: number, val: number) {
    if (!this.contains(vx, vy, vz)) return 0;
    const [lx, ly, lz] = this.toLocal(vx, vy, vz);
    return this.voxels.set(lx, ly, lz, val);
  }

  /**
   * Get the raw light value at a given voxel coordinate.
   *
   * @param vx The x voxel coordinate.
   * @param vy The y voxel coordinate.
   * @param vz The z voxel coordinate.
   * @returns The raw light value at the given voxel coordinate.
   */
  getRawLight(vx: number, vy: number, vz: number) {
    // Same inlining as getRawValue: a light sample reads this four times
    // (sun + three torch channels) per entity per frame.
    const lx = (vx | 0) - this.min[0];
    const ly = (vy | 0) - this.min[1];
    const lz = (vz | 0) - this.min[2];
    const { size, maxHeight } = this.options;
    if (
      lx < 0 ||
      lx >= size ||
      ly < 0 ||
      ly >= maxHeight ||
      lz < 0 ||
      lz >= size
    ) {
      return 0;
    }
    return this.lights.get(lx, ly, lz);
  }

  /**
   * Set the raw light value at a given voxel coordinate.
   *
   * Note: This method is purely client-side and does not affect the actual values on the server.
   *
   * @param vx The x voxel coordinate.
   * @param vy The y voxel coordinate.
   * @param vz The z voxel coordinate.
   * @param level The raw light level to set at the given voxel coordinate.
   * @returns The raw light level at the given voxel coordinate.
   */
  setRawLight(vx: number, vy: number, vz: number, level: number) {
    if (!this.contains(vx, vy, vz)) return 0;
    const [lx, ly, lz] = this.toLocal(vx, vy, vz);
    return this.lights.set(lx, ly, lz, level);
  }

  /**
   * Get the voxel type ID at a given voxel or world coordinate.
   *
   * @param vx The x voxel coordinate.
   * @param vy The y voxel coordinate.
   * @param vz The z voxel coordinate.
   * @returns The voxel type ID at the given voxel coordinate.
   */
  getVoxel(vx: number, vy: number, vz: number) {
    return BlockUtils.extractID(this.getRawValue(vx | 0, vy | 0, vz | 0));
  }

  /**
   * Set the voxel type ID at a given voxel coordinate.
   *
   * Note: This method is purely client-side and does not affect the actual values on the server.
   *
   * @param vx The x voxel coordinate.
   * @param vy The y voxel coordinate.
   * @param vz The z voxel coordinate.
   * @param id The voxel type ID to set at the given voxel coordinate.
   * @returns The voxel type ID at the given voxel coordinate.
   */
  setVoxel(vx: number, vy: number, vz: number, id: number) {
    const value = BlockUtils.insertID(0, id);
    this.setRawValue(vx, vy, vz, value);
    return id;
  }

  /**
   * Get the voxel rotation at a given voxel coordinate.
   *
   * @param vx The x voxel coordinate.
   * @param vy The y voxel coordinate.
   * @param vz The z voxel coordinate.
   * @returns The voxel rotation at the given voxel coordinate.
   */
  getVoxelRotation(vx: number, vy: number, vz: number) {
    if (!this.contains(vx, vy, vz)) return new BlockRotation();
    return BlockUtils.extractRotation(this.getRawValue(vx, vy, vz));
  }

  /**
   * Set the voxel rotation at a given voxel coordinate.
   *
   * Note: This method is purely client-side and does not affect the actual values on the server.
   *
   * @param vx The x voxel coordinate.
   * @param vy The y voxel coordinate.
   * @param vz The z voxel coordinate.
   * @param rotation The voxel rotation to set at the given voxel coordinate.
   */
  setVoxelRotation(
    vx: number,
    vy: number,
    vz: number,
    rotation: BlockRotation,
  ) {
    const value = BlockUtils.insertRotation(
      this.getRawValue(vx, vy, vz),
      rotation,
    );
    this.setRawValue(vx, vy, vz, value);
  }

  /**
   * Get the voxel stage at a given voxel coordinate.
   *
   * @param vx The x voxel coordinate.
   * @param vy The y voxel coordinate.
   * @param vz The z voxel coordinate.
   * @returns The voxel stage at the given voxel coordinate.
   */
  getVoxelStage(vx: number, vy: number, vz: number) {
    if (!this.contains(vx, vy, vz)) return 0;
    return BlockUtils.extractStage(this.getRawValue(vx, vy, vz));
  }

  /**
   * Set the voxel stage at a given voxel coordinate.
   *
   * Note: This method is purely client-side and does not affect the actual values on the server.
   *
   * @param vx The x voxel coordinate.
   * @param vy The y voxel coordinate.
   * @param vz The z voxel coordinate.
   * @param stage The voxel stage to set at the given voxel coordinate.
   * @returns The voxel stage at the given voxel coordinate.
   */
  setVoxelStage(vx: number, vy: number, vz: number, stage: number) {
    const value = BlockUtils.insertStage(this.getRawValue(vx, vy, vz), stage);
    this.setRawValue(vx, vy, vz, value);
    return stage;
  }

  /**
   * Whether the voxel at a given coordinate holds the world's waterlogging
   * fluid alongside its block.
   *
   * @param vx The x voxel coordinate.
   * @param vy The y voxel coordinate.
   * @param vz The z voxel coordinate.
   */
  getVoxelWaterlogged(vx: number, vy: number, vz: number) {
    if (!this.contains(vx, vy, vz)) return false;
    return BlockUtils.extractWaterlogged(this.getRawValue(vx, vy, vz));
  }

  /**
   * Set whether the voxel at a given coordinate holds the waterlogging fluid.
   *
   * Note: This method is purely client-side and does not affect the actual values on the server.
   *
   * @param vx The x voxel coordinate.
   * @param vy The y voxel coordinate.
   * @param vz The z voxel coordinate.
   * @param isWaterlogged Whether the voxel holds the waterlogging fluid.
   */
  setVoxelWaterlogged(
    vx: number,
    vy: number,
    vz: number,
    isWaterlogged: boolean,
  ) {
    const value = BlockUtils.insertWaterlogged(
      this.getRawValue(vx, vy, vz),
      isWaterlogged,
    );
    this.setRawValue(vx, vy, vz, value);
    return isWaterlogged;
  }

  /**
   * The level of waterlogging fluid held by the voxel at a given coordinate.
   *
   * @param vx The x voxel coordinate.
   * @param vy The y voxel coordinate.
   * @param vz The z voxel coordinate.
   */
  getVoxelWaterlogLevel(vx: number, vy: number, vz: number) {
    if (!this.contains(vx, vy, vz)) return 0;
    return BlockUtils.extractWaterlogLevel(this.getRawValue(vx, vy, vz));
  }

  /**
   * Set the level of waterlogging fluid held by the voxel at a coordinate.
   *
   * Note: This method is purely client-side and does not affect the actual values on the server.
   *
   * @param vx The x voxel coordinate.
   * @param vy The y voxel coordinate.
   * @param vz The z voxel coordinate.
   * @param level The fluid level, 0 through 7.
   */
  setVoxelWaterlogLevel(vx: number, vy: number, vz: number, level: number) {
    const value = BlockUtils.insertWaterlogLevel(
      this.getRawValue(vx, vy, vz),
      level,
    );
    this.setRawValue(vx, vy, vz, value);
    return level;
  }

  /**
   * Get the red light level at a given voxel coordinate.
   *
   * @param vx The x voxel coordinate.
   * @param vy The y voxel coordinate.
   * @param vz The z voxel coordinate.
   * @returns The red light level at the given voxel coordinate. If the voxel coordinate is out of bounds, returns 0.
   */
  getRedLight(vx: number, vy: number, vz: number) {
    if (!this.contains(vx, vy, vz)) {
      return 0;
    }

    const [lx, ly, lz] = this.toLocal(vx, vy, vz);
    return this.getLocalRedLight(lx, ly, lz);
  }

  /**
   * Set the red light level at a given voxel coordinate.
   *
   * Note: This method is purely client-side and does not affect the actual values on the server.
   *
   * @param vx The x voxel coordinate
   * @param vy The y voxel coordinate
   * @param vz The z voxel coordinate
   * @param level The red light level to set at the given voxel coordinate.
   * @returns The red light level at the given voxel coordinate. If the voxel coordinate is out of bounds, returns 0.
   */
  setRedLight(vx: number, vy: number, vz: number, level: number) {
    if (!this.contains(vx, vy, vz)) {
      return 0;
    }

    const [lx, ly, lz] = this.toLocal(vx, vy, vz);
    return this.setLocalRedLight(lx, ly, lz, level);
  }

  /**
   * Get the green light level at a given voxel coordinate.
   *
   * @param vx The x voxel coordinate
   * @param vy The y voxel coordinate
   * @param vz The z voxel coordinate
   * @returns The green light level at the given voxel coordinate. If the voxel coordinate is out of bounds, returns 0.
   */
  getGreenLight(vx: number, vy: number, vz: number) {
    if (!this.contains(vx, vy, vz)) {
      return 0;
    }

    const [lx, ly, lz] = this.toLocal(vx, vy, vz);
    return this.getLocalGreenLight(lx, ly, lz);
  }

  /**
   * Set the green light level at a given voxel coordinate.
   *
   * Note: This method is purely client-side and does not affect the actual values on the server.
   *
   * @param vx The x voxel coordinate
   * @param vy The y voxel coordinate
   * @param vz The z voxel coordinate
   * @param level The green light level to set at the given voxel coordinate.
   * @returns The green light level at the given voxel coordinate. If the voxel coordinate is out of bounds, returns 0.
   */
  setGreenLight(vx: number, vy: number, vz: number, level: number) {
    if (!this.contains(vx, vy, vz)) {
      return 0;
    }

    const [lx, ly, lz] = this.toLocal(vx, vy, vz);
    return this.setLocalGreenLight(lx, ly, lz, level);
  }

  /**
   * Get the blue light level at a given voxel coordinate.
   *
   * @param vx The x voxel coordinate
   * @param vy The y voxel coordinate
   * @param vz The z voxel coordinate
   * @returns The blue light level at the given voxel coordinate. If the voxel coordinate is out of bounds, returns 0.
   */
  getBlueLight(vx: number, vy: number, vz: number) {
    if (!this.contains(vx, vy, vz)) {
      return 0;
    }

    const [lx, ly, lz] = this.toLocal(vx, vy, vz);
    return this.getLocalBlueLight(lx, ly, lz);
  }

  /**
   * Set the blue light level at a given voxel coordinate.
   *
   * Note: This method is purely client-side and does not affect the actual values on the server.
   *
   * @param vx The x voxel coordinate
   * @param vy The y voxel coordinate
   * @param vz The z voxel coordinate
   * @param level The blue light level to set at the given voxel coordinate.
   * @returns The blue light level at the given voxel coordinate. If the voxel coordinate is out of bounds, returns 0.
   */
  setBlueLight(vx: number, vy: number, vz: number, level: number) {
    if (!this.contains(vx, vy, vz)) {
      return 0;
    }

    const [lx, ly, lz] = this.toLocal(vx, vy, vz);
    return this.setLocalBlueLight(lx, ly, lz, level);
  }

  /**
   * Get the colored torch light level at a given voxel coordinate.
   *
   * @param vx The x voxel coordinate
   * @param vy The y voxel coordinate
   * @param vz The z voxel coordinate
   * @param color The color of the light to get at the given voxel coordinate.
   * @returns The light level at the given voxel coordinate. If the voxel coordinate is out of bounds, returns 0.
   */
  getTorchLight(vx: number, vy: number, vz: number, color: LightColor) {
    switch (color) {
      case "RED":
        return this.getRedLight(vx, vy, vz);
      case "GREEN":
        return this.getGreenLight(vx, vy, vz);
      case "BLUE":
        return this.getBlueLight(vx, vy, vz);
      default:
        throw new Error("Received unknown light color...");
    }
  }

  /**
   * Set the colored torch light level at a given voxel coordinate.
   *
   * Note: This method is purely client-side and does not affect the actual values on the server.
   *
   * @param vx The x voxel coordinate
   * @param vy The y voxel coordinate
   * @param vz The z voxel coordinate
   * @param level The light level to set at the given voxel coordinate.
   * @param color The color of the light to set at the given voxel coordinate.
   * @returns The light level at the given voxel coordinate. If the voxel coordinate is out of bounds, returns 0.
   */
  setTorchLight(
    vx: number,
    vy: number,
    vz: number,
    level: number,
    color: LightColor,
  ) {
    switch (color) {
      case "RED":
        return this.setRedLight(vx, vy, vz, level);
      case "GREEN":
        return this.setGreenLight(vx, vy, vz, level);
      case "BLUE":
        return this.setBlueLight(vx, vy, vz, level);
      default:
        throw new Error("Received unknown light color...");
    }
  }

  /**
   * Get the sunlight level at a given voxel coordinate.
   *
   * @param vx The x voxel coordinate
   * @param vy The y voxel coordinate
   * @param vz The z voxel coordinate
   * @returns The sunlight level at the given voxel coordinate. If the voxel coordinate is out of bounds, returns 0.
   */
  getSunlight(vx: number, vy: number, vz: number) {
    if (!this.contains(vx, vy, vz)) {
      if (vy < 0) {
        return 0;
      }
      return this.options.maxLightLevel;
    }

    const [lx, ly, lz] = this.toLocal(vx, vy, vz);
    return this.getLocalSunlight(lx, ly, lz);
  }

  /**
   * Set the sunlight level at a given voxel coordinate.
   *
   * Note: This method is purely client-side and does not affect the actual values on the server.
   *
   * @param vx The x voxel coordinate
   * @param vy The y voxel coordinate
   * @param vz The z voxel coordinate
   * @param level The sunlight level to set at the given voxel coordinate.
   * @returns The sunlight level at the given voxel coordinate. If the voxel coordinate is out of bounds, returns 0.
   */
  setSunlight(vx: number, vy: number, vz: number, level: number) {
    if (!this.contains(vx, vy, vz)) {
      return 0;
    }

    const [lx, ly, lz] = this.toLocal(vx, vy, vz);
    return this.setLocalSunlight(lx, ly, lz, level);
  }

  /**
   * Whether or not is this chunk ready to be rendered and seen in the world.
   */
  get isReady() {
    return this.lights.data.length !== 0 && this.voxels.data.length !== 0;
  }

  private getLocalRedLight(lx: number, ly: number, lz: number) {
    return LightUtils.extractRedLight(this.lights.get(lx, ly, lz));
  }

  private setLocalRedLight(lx: number, ly: number, lz: number, level: number) {
    return this.lights.set(
      lx,
      ly,
      lz,
      LightUtils.insertRedLight(this.lights.get(lx, ly, lz), level),
    );
  }

  private getLocalGreenLight(lx: number, ly: number, lz: number) {
    return LightUtils.extractGreenLight(this.lights.get(lx, ly, lz));
  }

  private setLocalGreenLight(
    lx: number,
    ly: number,
    lz: number,
    level: number,
  ) {
    return this.lights.set(
      lx,
      ly,
      lz,
      LightUtils.insertGreenLight(this.lights.get(lx, ly, lz), level),
    );
  }

  private getLocalBlueLight(lx: number, ly: number, lz: number) {
    return LightUtils.extractBlueLight(this.lights.get(lx, ly, lz));
  }

  private setLocalBlueLight(lx: number, ly: number, lz: number, level: number) {
    return this.lights.set(
      lx,
      ly,
      lz,
      LightUtils.insertBlueLight(this.lights.get(lx, ly, lz), level),
    );
  }

  private getLocalSunlight(lx: number, ly: number, lz: number) {
    return LightUtils.extractSunlight(this.lights.get(lx, ly, lz));
  }

  private setLocalSunlight(lx: number, ly: number, lz: number, level: number) {
    return this.lights.set(
      lx,
      ly,
      lz,
      LightUtils.insertSunlight(this.lights.get(lx, ly, lz), level),
    );
  }

  private toLocal(vx: number, vy: number, vz: number) {
    const [mx, my, mz] = this.min;
    return [(vx | 0) - mx, (vy | 0) - my, (vz | 0) - mz];
  }

  private contains(vx: number, vy: number, vz: number) {
    const { size, maxHeight } = this.options;
    const lx = (vx | 0) - this.min[0];
    const ly = (vy | 0) - this.min[1];
    const lz = (vz | 0) - this.min[2];

    return (
      lx >= 0 && lx < size && ly >= 0 && ly < maxHeight && lz >= 0 && lz < size
    );
  }
}
