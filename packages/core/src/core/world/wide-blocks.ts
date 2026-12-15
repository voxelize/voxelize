import type { AABB } from "@voxelize/aabb";
import type { Collider } from "@voxelize/physics-engine";

import { BlockUtils } from "../../utils";

import { type Block, BlockRotation, type BlockUpdate } from "./block";

/** How far past its own voxel a body's sweep already finds a block's boxes. */
export const SWEEP_REACH = 1;

/**
 * Slack on a box bound, so a box that ends exactly on a voxel face is not
 * taken to reach past it.
 */
const FACE_EPSILON = 1e-3;

/**
 * Whether any of `aabbs`, in a block's own frame, reaches more than
 * {@link SWEEP_REACH} voxels past the unit voxel on any axis: further than
 * a body's sweep, which reads the voxels it passes through and one more on
 * every side, can find it from.
 */
export function reachesPastSweep(aabbs: readonly AABB[]): boolean {
  const low = -SWEEP_REACH - FACE_EPSILON;
  const high = 1 + SWEEP_REACH + FACE_EPSILON;
  return aabbs.some(
    (aabb) =>
      aabb.minX < low ||
      aabb.minY < low ||
      aabb.minZ < low ||
      aabb.maxX > high ||
      aabb.maxY > high ||
      aabb.maxZ > high,
  );
}

/**
 * Whether any of `aabbs`, in a block's own frame, reaches a whole voxel or
 * more past the unit voxel on any axis: what makes a block wide.
 */
export function spansOtherVoxels(aabbs: readonly AABB[]): boolean {
  const low = -1 + FACE_EPSILON;
  const high = 2 - FACE_EPSILON;
  return aabbs.some(
    (aabb) =>
      aabb.minX < low ||
      aabb.minY < low ||
      aabb.minZ < low ||
      aabb.maxX > high ||
      aabb.maxY > high ||
      aabb.maxZ > high,
  );
}

/**
 * Whether the solid boxes of `block` take up a voxel or more beyond its
 * own. Such a block is placed only where its boxes fit
 * ({@link refuseBlockedWideUpdates}), and is kept solid wherever it reaches
 * ({@link WideBlocks}).
 */
export function isWideBlock(block: Block): boolean {
  if (block.isPassable || block.isFluid || block.isEmpty) return false;
  return spansOtherVoxels(block.aabbs);
}

/** Whether two boxes share space, not merely a face. */
function overlap(a: AABB, b: AABB): boolean {
  return (
    a.minX < b.maxX - FACE_EPSILON &&
    a.maxX > b.minX + FACE_EPSILON &&
    a.minY < b.maxY - FACE_EPSILON &&
    a.maxY > b.minY + FACE_EPSILON &&
    a.minZ < b.maxZ - FACE_EPSILON &&
    a.maxZ > b.minZ + FACE_EPSILON
  );
}

/**
 * The slice of a world the placement rule reads: committed voxels, and the
 * wide blocks standing further off than the neighbourhood it scans.
 */
export interface WideFitView {
  getBlockById(id: number): Block | undefined;
  getVoxelAt(vx: number, vy: number, vz: number): number;
  getVoxelRotationAt(vx: number, vy: number, vz: number): BlockRotation;
  /** The solid boxes of the block standing in a voxel, in world space. */
  getCollisionAABBsAt(vx: number, vy: number, vz: number): AABB[];
  /** Every wide block standing in the loaded chunks. */
  getWideBlocks(): Iterable<{
    voxel: readonly [number, number, number];
    boxes: readonly AABB[];
  }>;
  /** The wide blocks standing in other voxels whose boxes enter the voxel. */
  getWideBlocksCovering(
    vx: number,
    vy: number,
    vz: number,
  ): Iterable<{
    voxel: readonly [number, number, number];
    boxes: readonly AABB[];
  }>;
}

function boxesOfUpdate(block: Block, update: BlockUpdate): AABB[] {
  if (block.isPassable || block.isFluid || block.isEmpty) return [];
  const rotation =
    block.rotationBitsAreState || (!block.rotatable && !block.yRotatable)
      ? new BlockRotation()
      : BlockRotation.encode(
          update.rotation || 0,
          block.yRotatable ? update.yRotation ?? 0 : 0,
        );
  return block.aabbs.map((aabb) =>
    rotation.rotateAABB(aabb).translate([update.vx, update.vy, update.vz]),
  );
}

/**
 * Drop every update of a batch that would put a wide block and another
 * solid block in the same space: a wide block placed or turned into a
 * standing block's boxes, or a block placed into a standing wide block's.
 * The mirror of the server's `refuse_blocked_wide_updates`, so a refused
 * placement never shows. The rest of the batch passes through in order.
 *
 * The batch is judged as it will stand: an update that clears the block in
 * the way lets the wide block fit, and of two wide blocks that would
 * overlap, the earlier one stays. Touching is not overlapping: a screen
 * hangs flush against the wall behind it and stands on the floor.
 */
export function refuseBlockedWideUpdates(
  view: WideFitView,
  updates: BlockUpdate[],
): BlockUpdate[] {
  const isWide = (update: BlockUpdate) => {
    const block = view.getBlockById(update.type);
    return block ? isWideBlock(block) : false;
  };
  const coveringOf = (update: BlockUpdate) =>
    update.type === 0
      ? []
      : [...view.getWideBlocksCovering(update.vx, update.vy, update.vz)];
  if (!updates.some((u) => isWide(u) || coveringOf(u).length > 0)) {
    return updates;
  }

  const key = (vx: number, vy: number, vz: number) => `${vx},${vy},${vz}`;
  const last = new Map<string, BlockUpdate>();
  for (const update of updates) {
    last.set(key(update.vx, update.vy, update.vz), update);
  }
  // What the batch leaves in each voxel it writes; null keeps what stands.
  // A wide block not judged yet is not standing yet.
  const planned = new Map<string, AABB[] | null>();
  for (const [voxelKey, update] of last) {
    const block = view.getBlockById(update.type);
    planned.set(
      voxelKey,
      !block || isWideBlock(block) ? [] : boxesOfUpdate(block, update),
    );
  }
  const boxesAt = (vx: number, vy: number, vz: number) =>
    planned.get(key(vx, vy, vz)) ?? view.getCollisionAABBsAt(vx, vy, vz);

  const isBlocked = (update: BlockUpdate, placedBoxes: AABB[]) => {
    for (const placed of placedBoxes) {
      for (const far of view.getWideBlocks()) {
        const [fx, fy, fz] = far.voxel;
        if (fx === update.vx && fy === update.vy && fz === update.vz) continue;
        // The batch rewrites that voxel: it is judged by what lands there.
        if (planned.get(key(fx, fy, fz))) continue;
        if (far.boxes.some((standing) => overlap(placed, standing))) {
          return true;
        }
      }
      // Every voxel its box enters, and one more on every side: a block
      // there can reach into the box from its own voxel.
      const from = (min: number) =>
        Math.floor(min + FACE_EPSILON) - SWEEP_REACH;
      const to = (max: number) => Math.floor(max - FACE_EPSILON) + SWEEP_REACH;
      for (let x = from(placed.minX); x <= to(placed.maxX); x++) {
        for (let y = from(placed.minY); y <= to(placed.maxY); y++) {
          for (let z = from(placed.minZ); z <= to(placed.maxZ); z++) {
            if (x === update.vx && y === update.vy && z === update.vz) continue;
            if (
              boxesAt(x, y, z).some((standing) => overlap(placed, standing))
            ) {
              return true;
            }
          }
        }
      }
    }
    return false;
  };

  const kept: BlockUpdate[] = [];
  for (const update of updates) {
    const { vx, vy, vz } = update;
    const block = view.getBlockById(update.type);
    if (block && isWideBlock(block) && last.get(key(vx, vy, vz)) === update) {
      const placedBoxes = boxesOfUpdate(block, update);
      const [rotation, yRotation] = BlockRotation.decode(
        view.getVoxelRotationAt(vx, vy, vz),
      );
      const moves =
        view.getVoxelAt(vx, vy, vz) !== update.type ||
        (update.rotation !== undefined &&
          rotation !== (update.rotation || 0)) ||
        (update.yRotation !== undefined && yRotation !== update.yRotation);
      if (moves && isBlocked(update, placedBoxes)) {
        planned.set(key(vx, vy, vz), null);
        continue;
      }
      planned.set(key(vx, vy, vz), placedBoxes);
    } else if (block && last.get(key(vx, vy, vz)) === update) {
      const covering = coveringOf(update);
      if (covering.length > 0 && view.getVoxelAt(vx, vy, vz) !== update.type) {
        const placedBoxes = boxesOfUpdate(block, update);
        const inTheWay = covering.some((wide) => {
          // Where the batch rewrites that voxel, what it leaves there
          // counts: nothing once the wide block is taken down.
          const ownerKey = key(wide.voxel[0], wide.voxel[1], wide.voxel[2]);
          const rewrite = last.get(ownerKey);
          let standingBoxes: readonly AABB[] = wide.boxes;
          if (rewrite && planned.get(ownerKey)) {
            if (!isWide(rewrite)) return false;
            standingBoxes = planned.get(ownerKey) ?? [];
          }
          return placedBoxes.some((placed) =>
            standingBoxes.some((standing) => overlap(placed, standing)),
          );
        });
        if (inTheWay) {
          planned.set(key(vx, vy, vz), null);
          continue;
        }
      }
    }
    kept.push(update);
  }
  return kept;
}

type WideBlockPhysics = {
  addCollider(aabbs: readonly AABB[]): Collider;
  removeCollider(collider: Collider): void;
};

/** A wide block in a loaded chunk, as the tracker hands it out. */
export type StandingWideBlock = {
  voxel: [number, number, number];
  /** Its boxes in world space. */
  boxes: AABB[];
  /** The voxels other than its own that its boxes enter, as `x,y,z` keys. */
  cells: string[];
};

const NONE: StandingWideBlock[] = [];

/** The voxels `boxes` enter, as `x,y,z` keys. */
function cellsEntered(boxes: readonly AABB[]): string[] {
  const cells = new Set<string>();
  const from = (min: number) => Math.floor(min + FACE_EPSILON);
  const to = (max: number) => Math.floor(max - FACE_EPSILON);
  for (const box of boxes) {
    for (let x = from(box.minX); x <= to(box.maxX); x++) {
      for (let y = from(box.minY); y <= to(box.maxY); y++) {
        for (let z = from(box.minZ); z <= to(box.maxZ); z++) {
          cells.add(`${x},${y},${z}`);
        }
      }
    }
  }
  return [...cells];
}

/** The part of a chunk the scan reads: its voxel words and where it stands. */
type ScannedChunk = {
  min: readonly [number, number, number];
  voxels: {
    data: ArrayLike<number>;
    stride: readonly number[];
    offset: number;
  };
};

export type WideBlocksDeps = {
  /** The registry's blocks by id; asked again whenever it may have changed. */
  getBlocksById: () => ReadonlyMap<number, Block>;
  getPhysics: () => WideBlockPhysics;
  /** Voxels along a chunk's side. */
  getChunkSize: () => number;
};

/**
 * The wide blocks of the loaded chunks: where each stands, the voxels its
 * boxes enter (what {@link refuseBlockedWideUpdates} reads), and a collider
 * for each one a body's sweep would miss.
 *
 * A block lives in one voxel, but its boxes may be larger than that voxel:
 * a wall screen three and a half voxels wide hangs on one. A body's sweep
 * reads the voxels it passes through and one more on every side, so a box
 * that reaches further than that is missed: the body stands in voxels that
 * hold air, two or more away from the voxel that holds the block. (A wide
 * block that stays within that reach is found by the sweep as it is.)
 *
 * So every block that outreaches the sweep in the loaded chunks stands in the physics engine
 * as a collider of its own, added when its chunk's data lands or the block
 * is placed and dropped when the chunk leaves or the block is broken or
 * turned. The server keeps the same blocks solid for the bodies it
 * simulates (`server/world/voxels/wide.rs`). A registry with no wide block
 * scans nothing.
 */
export class WideBlocks {
  private readonly standing = new Map<string, StandingWideBlock>();
  private readonly colliders = new Map<string, Collider>();
  /** Voxel -> the wide blocks, standing elsewhere, whose boxes enter it. */
  private readonly covered = new Map<string, Set<string>>();
  private readonly byChunk = new Map<string, Set<string>>();
  /** 1 for every id that is a wide block; null until the registry is read. */
  private wideIds: Uint8Array | null = null;
  private wideCount = 0;
  private readFrom: ReadonlyMap<number, Block> | null = null;
  private readSize = -1;

  constructor(private readonly deps: WideBlocksDeps) {}

  /** How many wide blocks stand as colliders now. */
  get count(): number {
    return this.colliders.size;
  }

  /** Every wide block in the loaded chunks, with its world-space boxes. */
  blocks(): Iterable<StandingWideBlock> {
    return this.standing.values();
  }

  /**
   * The wide blocks standing in other voxels whose boxes enter the voxel:
   * what a block placed there has to fit beside.
   */
  covering(vx: number, vy: number, vz: number): StandingWideBlock[] {
    if (this.covered.size === 0) return NONE;
    const owners = this.covered.get(`${vx},${vy},${vz}`);
    if (!owners) return NONE;
    const blocks: StandingWideBlock[] = [];
    for (const owner of owners) {
      const block = this.standing.get(owner);
      if (block) blocks.push(block);
    }
    return blocks;
  }

  /**
   * A chunk's voxels landed (again). Replace the old colliders immediately,
   * using the decoder's candidate offsets when it indexed the full column.
   */
  handleChunkLoaded(
    cx: number,
    cz: number,
    chunk: ScannedChunk,
    offsets?: Uint32Array,
  ): void {
    this.handleChunkUnloaded(cx, cz);
    const wideIds = this.readRegistry();
    if (!wideIds) return;

    const { data, stride, offset } = chunk.voxels;
    const [strideX, strideY, strideZ] = stride;
    // The scan below walks the words in storage order and turns a position
    // back into a voxel, which needs the plain layout chunks are made with.
    if (offset !== 0 || strideZ !== 1 || strideX % strideY !== 0) {
      throw new Error(
        `[wide-blocks] unexpected voxel layout: offset ${offset}, stride ${stride.join(",")}`,
      );
    }
    const count = offsets?.length ?? data.length;
    for (let n = 0; n < count; n++) {
      const i = offsets ? offsets[n] : n;
      const raw = data[i];
      if (wideIds[raw & 0xffff] === 0) continue;
      const x = Math.floor(i / strideX);
      const inColumn = i - x * strideX;
      const y = Math.floor(inColumn / strideY);
      const z = inColumn - y * strideY;
      this.add(chunk.min[0] + x, y, chunk.min[2] + z, raw);
    }
  }

  /** A chunk left: the wide blocks it held stop being solid. */
  handleChunkUnloaded(cx: number, cz: number): void {
    const held = this.byChunk.get(`${cx},${cz}`);
    if (!held) return;
    for (const voxelKey of [...held]) this.drop(voxelKey);
  }

  /**
   * A voxel changed. Takes the raw words: turning a wide block in place
   * changes only its rotation bits, and moves where it is solid.
   */
  handleBlockUpdate(
    vx: number,
    vy: number,
    vz: number,
    oldValue: number,
    newValue: number,
  ): void {
    if (oldValue === newValue) return;
    const wideIds = this.readRegistry();
    if (!wideIds) return;
    const wasWide = wideIds[oldValue & 0xffff] === 1;
    const isWide = wideIds[newValue & 0xffff] === 1;
    if (!wasWide && !isWide) return;
    this.drop(`${vx},${vy},${vz}`);
    if (isWide) this.add(vx, vy, vz, newValue);
  }

  dispose(): void {
    const physics = this.deps.getPhysics();
    for (const collider of this.colliders.values()) {
      physics.removeCollider(collider);
    }
    this.colliders.clear();
    this.standing.clear();
    this.covered.clear();
    this.byChunk.clear();
  }

  /** The lookup of wide ids, or null when the registry holds none. */
  private readRegistry(): Uint8Array | null {
    const blocksById = this.deps.getBlocksById();
    if (blocksById !== this.readFrom || blocksById.size !== this.readSize) {
      this.readFrom = blocksById;
      this.readSize = blocksById.size;
      const wideIds = new Uint8Array(0x10000);
      let count = 0;
      for (const [id, block] of blocksById) {
        if (id > 0 && id <= 0xffff && isWideBlock(block)) {
          wideIds[id] = 1;
          count++;
        }
      }
      this.wideIds = wideIds;
      this.wideCount = count;
    }
    return this.wideCount > 0 ? this.wideIds : null;
  }

  private chunkKeyOf(vx: number, vz: number): string {
    const size = this.deps.getChunkSize();
    return `${Math.floor(vx / size)},${Math.floor(vz / size)}`;
  }

  private add(vx: number, vy: number, vz: number, raw: number): void {
    const block = this.deps.getBlocksById().get(BlockUtils.extractID(raw));
    if (!block) return;
    const rotation = block.rotationBitsAreState
      ? new BlockRotation()
      : BlockUtils.extractRotation(raw);
    const boxes = block.aabbs.map((aabb) =>
      rotation.rotateAABB(aabb).translate([vx, vy, vz]),
    );
    if (boxes.length === 0) return;

    const voxelKey = `${vx},${vy},${vz}`;
    this.drop(voxelKey);

    const cells = cellsEntered(boxes).filter((cell) => cell !== voxelKey);
    this.standing.set(voxelKey, { voxel: [vx, vy, vz], boxes, cells });
    for (const cell of cells) {
      let owners = this.covered.get(cell);
      if (!owners) {
        owners = new Set();
        this.covered.set(cell, owners);
      }
      owners.add(voxelKey);
    }
    // The sweep finds a box within its reach by itself.
    if (reachesPastSweep(block.aabbs)) {
      this.colliders.set(voxelKey, this.deps.getPhysics().addCollider(boxes));
    }

    const chunkKey = this.chunkKeyOf(vx, vz);
    let held = this.byChunk.get(chunkKey);
    if (!held) {
      held = new Set();
      this.byChunk.set(chunkKey, held);
    }
    held.add(voxelKey);
  }

  private drop(voxelKey: string): void {
    const block = this.standing.get(voxelKey);
    if (!block) return;
    this.standing.delete(voxelKey);
    for (const cell of block.cells) {
      const owners = this.covered.get(cell);
      owners?.delete(voxelKey);
      if (owners && owners.size === 0) this.covered.delete(cell);
    }
    const collider = this.colliders.get(voxelKey);
    if (collider) {
      this.deps.getPhysics().removeCollider(collider);
      this.colliders.delete(voxelKey);
    }
    const chunkKey = this.chunkKeyOf(block.voxel[0], block.voxel[2]);
    const held = this.byChunk.get(chunkKey);
    held?.delete(voxelKey);
    if (held && held.size === 0) this.byChunk.delete(chunkKey);
  }
}
