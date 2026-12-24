import * as THREE from "three/webgpu";

import { writeTextureRowRuns } from "../../utils/gpu-texture-writes";

const BONE_TEXTURE_MAX_WIDTH = 2048;
/** RGBA half floats: four channels of two bytes. */
const BONE_TEXEL_BYTES = 8;
// The queue reads both bounds synchronously. Share one rectangle across
// all variants without allocating in the frame loop.
const uploadRows = new Uint32Array(2);
const uploadColumns = new Uint32Array(2);
const IDENTITY_MATRIX_ELEMENTS = [
  1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
] as const;
/// The identity's half-float bits, converted once. A pool resets every bone
/// slot of every instance to it, and converting per slot was the whole cost
/// of building a many-boned pool: a thousand instances of a two-hundred-bone
/// variant is three million conversions, ~10 ms of one frame in Chrome.
const IDENTITY_MATRIX_HALF_FLOATS = Uint16Array.from(
  IDENTITY_MATRIX_ELEMENTS,
  (value) => THREE.DataUtils.toHalfFloat(value),
);

/** The half-float typed array, where the browser has one. */
type HalfFloatArray = {
  readonly [index: number]: number;
  set(values: ArrayLike<number>, offset?: number): void;
};
const HalfFloatArray = (
  globalThis as {
    Float16Array?: new (buffer: ArrayBufferLike) => HalfFloatArray;
  }
).Float16Array;

export class BoneTextureManager {
  private texture: THREE.DataTexture;
  private data: Uint16Array;
  /// The same bytes as `data`, written as half floats natively: a crowd
  /// poses thousands of bones a frame, and converting each element in JS
  /// (`toHalfFloat`) was a third of the bone writes' cost.
  private halves: HalfFloatArray | null;
  private width: number;
  private height: number;
  private bonesPerInstance: number;
  private maxInstances: number;
  private freeSlots: number[] = [];
  private usedSlots: Set<number> = new Set();
  private dirtyMinPixel = Infinity;
  private dirtyMaxPixel = -1;

  constructor(maxInstances: number, bonesPerInstance: number) {
    this.maxInstances = maxInstances;
    this.bonesPerInstance = bonesPerInstance;

    const pixelsPerInstance = bonesPerInstance * 4;
    this.width = Math.min(
      BONE_TEXTURE_MAX_WIDTH,
      pixelsPerInstance * maxInstances,
    );
    this.height = Math.ceil((pixelsPerInstance * maxInstances) / this.width);

    const totalPixels = this.width * this.height;
    this.data = new Uint16Array(totalPixels * 4);
    this.halves = HalfFloatArray ? new HalfFloatArray(this.data.buffer) : null;
    this.fillIdentity(maxInstances * bonesPerInstance);

    this.texture = new THREE.DataTexture(
      this.data,
      this.width,
      this.height,
      THREE.RGBAFormat,
      THREE.HalfFloatType,
    );
    this.texture.needsUpdate = true;
    this.texture.magFilter = THREE.NearestFilter;
    this.texture.minFilter = THREE.NearestFilter;

    for (let i = maxInstances - 1; i >= 0; i--) {
      this.freeSlots.push(i);
    }
  }

  private markDirty(instanceIndex: number, boneIndex: number): void {
    const pixelStart = (instanceIndex * this.bonesPerInstance + boneIndex) * 4;
    const pixelEnd = pixelStart + 3;
    if (pixelStart < this.dirtyMinPixel) this.dirtyMinPixel = pixelStart;
    if (pixelEnd > this.dirtyMaxPixel) this.dirtyMaxPixel = pixelEnd;
  }

  /// Identity in the first `boneSlots` bone slots, by doubling copies of one
  /// slot: the same bytes and dirty range as writing each slot in turn, at
  /// copy speed.
  private fillIdentity(boneSlots: number): void {
    if (boneSlots <= 0) return;
    const length = boneSlots * 16;
    this.data.set(IDENTITY_MATRIX_HALF_FLOATS, 0);
    for (let filled = 16; filled < length; filled *= 2) {
      this.data.copyWithin(filled, 0, Math.min(filled, length - filled));
    }
    this.dirtyMinPixel = Math.min(this.dirtyMinPixel, 0);
    this.dirtyMaxPixel = Math.max(this.dirtyMaxPixel, boneSlots * 4 - 1);
  }

  private setIdentityMatrix(instanceIndex: number, boneIndex: number): void {
    const pixelOffset = (instanceIndex * this.bonesPerInstance + boneIndex) * 4;
    const dataOffset = pixelOffset * 4;

    this.data.set(IDENTITY_MATRIX_HALF_FLOATS, dataOffset);
    this.markDirty(instanceIndex, boneIndex);
  }

  private setMatrixData(dataOffset: number, elements: ArrayLike<number>): void {
    if (this.halves) {
      this.halves.set(elements, dataOffset);
      return;
    }
    for (let i = 0; i < elements.length; i++) {
      this.data[dataOffset + i] = THREE.DataUtils.toHalfFloat(elements[i]);
    }
  }

  allocate(): number {
    const slot = this.freeSlots.pop();
    if (slot === undefined) {
      console.warn("BoneTextureManager: No free slots available");
      return -1;
    }
    this.usedSlots.add(slot);

    for (let b = 0; b < this.bonesPerInstance; b++) {
      this.setIdentityMatrix(slot, b);
    }

    return slot;
  }

  free(slot: number): void {
    if (!this.usedSlots.has(slot)) {
      console.warn("BoneTextureManager: Trying to free unused slot", slot);
      return;
    }
    this.usedSlots.delete(slot);
    this.freeSlots.push(slot);

    for (let b = 0; b < this.bonesPerInstance; b++) {
      this.setIdentityMatrix(slot, b);
    }
  }

  setBoneMatrix(
    instanceIndex: number,
    boneIndex: number,
    matrix: THREE.Matrix4,
  ): void {
    if (instanceIndex < 0 || instanceIndex >= this.maxInstances) return;
    if (boneIndex < 0 || boneIndex >= this.bonesPerInstance) return;

    const pixelOffset = (instanceIndex * this.bonesPerInstance + boneIndex) * 4;
    const dataOffset = pixelOffset * 4;

    this.setMatrixData(dataOffset, matrix.elements);
    this.markDirty(instanceIndex, boneIndex);
  }

  /// Bone 0 and up of one instance, sixteen numbers a bone in the order of
  /// `Matrix4.elements`, in one copy.
  setBones(instanceIndex: number, bones: Float32Array): void {
    if (instanceIndex < 0 || instanceIndex >= this.maxInstances) return;
    const count = bones.length / 16;
    if (!Number.isInteger(count) || count > this.bonesPerInstance) {
      throw new RangeError(
        `setBones takes 16 numbers for each of up to ${this.bonesPerInstance} bones, got ${bones.length}`,
      );
    }
    if (count === 0) return;
    this.setMatrixData(instanceIndex * this.bonesPerInstance * 16, bones);
    this.markDirty(instanceIndex, 0);
    this.markDirty(instanceIndex, count - 1);
  }

  /// How far from its origin the pose of `instanceIndex` may reach, in mesh
  /// units and never too short, by its bones as last written and the `limbs`
  /// of its mesh (`measureLimbs`): a folded wing reaches further than at
  /// rest once it is spread. A bone's matrix turns, scales and moves its
  /// vertices about its pivot, so none of them ends up farther out than the
  /// pivot, the move and its own limb laid end to end.
  poseReach(instanceIndex: number, limbs: Float32Array): number {
    let reach = 0;
    for (let bone = 0; bone < this.bonesPerInstance; bone++) {
      const length = limbs[bone * 2 + 1];
      // No vertex follows it.
      if (length === 0) continue;
      const at = (instanceIndex * this.bonesPerInstance + bone) * 16;
      const scale = Math.max(
        this.columnLength(at),
        this.columnLength(at + 4),
        this.columnLength(at + 8),
      );
      reach = Math.max(
        reach,
        limbs[bone * 2] + this.columnLength(at + 12) + length * scale,
      );
    }
    return reach;
  }

  private columnLength(at: number): number {
    const { data, halves } = this;
    let sum = 0;
    for (let i = at; i < at + 3; i++) {
      const value = halves ? halves[i] : THREE.DataUtils.fromHalfFloat(data[i]);
      sum += value * value;
    }
    return Math.sqrt(sum);
  }

  // Upload the changed pixels in one rectangle. Most poses touch a small
  // part of one 16 KiB row. A range wrapping across rows needs their
  // full width to cover both ends in one queue call.
  //
  // A hidden page skips the upload and keeps the dirty range for its first
  // visible frame. Its update tick still runs at 60 Hz off a worker timer,
  // and uploads that no frame consumes piled up in the GPU process (~7 MB/s,
  // only reclaimed in bursts): a tab left hidden on a sleeping Mac grew
  // Arc's GPU process to 50 GB overnight and froze the machine.
  upload(renderer: THREE.Renderer): void {
    if (this.dirtyMaxPixel < 0) return;
    if (typeof document !== "undefined" && document.hidden) return;

    const startRow = Math.floor(this.dirtyMinPixel / this.width);
    const endRow = Math.floor(this.dirtyMaxPixel / this.width);
    const singleRow = startRow === endRow;
    uploadRows[0] = startRow;
    uploadRows[1] = endRow + 1;
    uploadColumns[0] = singleRow ? this.dirtyMinPixel % this.width : 0;
    uploadColumns[1] = singleRow
      ? (this.dirtyMaxPixel % this.width) + 1
      : this.width;
    const isWritten = writeTextureRowRuns(
      renderer,
      this.texture,
      this.data,
      this.width,
      BONE_TEXEL_BYTES,
      uploadRows,
      uploadRows.length,
      undefined,
      uploadColumns,
    );
    // Not GPU-resident yet: the first bind uploads the full data array.
    if (!isWritten) this.texture.needsUpdate = true;
    this.dirtyMinPixel = Infinity;
    this.dirtyMaxPixel = -1;
  }

  getTexture(): THREE.DataTexture {
    return this.texture;
  }

  getWidth(): number {
    return this.width;
  }

  getHeight(): number {
    return this.height;
  }

  getBonesPerInstance(): number {
    return this.bonesPerInstance;
  }

  getActiveCount(): number {
    return this.usedSlots.size;
  }

  dispose(): void {
    this.texture.dispose();
  }
}
