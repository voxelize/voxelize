import {
  type Box3,
  Frustum,
  type PerspectiveCamera,
  Vector3,
} from "three/webgpu";

/**
 * Face order for connectivity bits: -X, +X, -Y, +Y, -Z, +Z. Mirrors
 * `crates/mesher/src/mesher/connectivity.rs`; change neither side alone.
 */
const FACE_COUNT = 6;

/**
 * All fifteen unordered face pairs connected — the encoding for a section the
 * eye passes straight through (all air, or not yet meshed).
 */
export const CONNECTIVITY_FULL = 0x7fff;

const FACE_OFFSETS: readonly (readonly [number, number, number])[] = [
  [-1, 0, 0],
  [1, 0, 0],
  [0, -1, 0],
  [0, 1, 0],
  [0, 0, -1],
  [0, 0, 1],
];

const OPPOSITE_FACE = [1, 0, 3, 2, 5, 4];
const ALL_FACES = (1 << FACE_COUNT) - 1;

const pairBit = (a: number, b: number) => {
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  const offset = (lo * (2 * FACE_COUNT - lo - 1)) / 2;
  return 1 << (offset + (hi - lo - 1));
};

/**
 * `FACE_ROW_BITS[face]` selects the connectivity bits that pair `face` with
 * any other face, so "which faces can I leave through, having entered here"
 * is one AND instead of five pair lookups.
 */
const FACE_ROW_BITS = (() => {
  const rows = new Int32Array(FACE_COUNT * FACE_COUNT);
  for (let a = 0; a < FACE_COUNT; a++) {
    for (let b = 0; b < FACE_COUNT; b++) {
      if (a !== b) rows[a * FACE_COUNT + b] = pairBit(a, b);
    }
  }
  return rows;
})();

/**
 * Distance from the eye to the farthest corner of a perspective camera's
 * near plane: how far into the scene the eye itself can clip.
 */
export const nearPlaneReach = (
  fovDegrees: number,
  aspect: number,
  near: number,
) => {
  const tan = Math.tan((fovDegrees * Math.PI) / 360);
  return near * Math.sqrt(1 + tan * tan * (1 + aspect * aspect));
};

/**
 * The box round a perspective camera's eye and its near plane, in world
 * blocks: what lies in it the camera can look through, since it draws only
 * from the near plane on. Reads the camera's matrices, so update them first.
 */
export const nearPlaneBox = (camera: PerspectiveCamera, box: Box3): Box3 => {
  const { elements: world } = camera.matrixWorld;
  const { elements: lens } = camera.projectionMatrix;
  const { near } = camera;
  // Half its size, and how far a shifted lens moves it off the middle.
  const wide = (near * (1 + Math.abs(lens[8]))) / lens[0];
  const high = (near * (1 + Math.abs(lens[9]))) / lens[5];
  const min = [0, 0, 0];
  const max = [0, 0, 0];
  for (let axis = 0; axis < 3; axis++) {
    const eye = world[12 + axis];
    const middle = eye - world[8 + axis] * near;
    const half =
      Math.abs(world[axis]) * wide + Math.abs(world[4 + axis]) * high;
    min[axis] = Math.min(eye, middle - half);
    max[axis] = Math.max(eye, middle + half);
  }
  box.min.fromArray(min);
  box.max.fromArray(max);
  return box;
};

/**
 * Whether any voxel within `reach` of the eye (per axis) is opaque: the eight
 * corners of that cube. Below one voxel of width the cube spans at most two
 * voxels per axis, so its corners visit every voxel it touches. This is the
 * test for "the near plane is in rock", where unmeshed interior faces let
 * the camera see through what connectivity calls sealed.
 */
export const isEyeInOpaqueVoxel = (
  position: { x: number; y: number; z: number },
  reach: number,
  isOpaqueAt: (vx: number, vy: number, vz: number) => boolean,
) => {
  const r = Math.min(Math.max(reach, 0), 0.49);
  for (let corner = 0; corner < 8; corner++) {
    if (
      isOpaqueAt(
        Math.floor(position.x + (corner & 1 ? r : -r)),
        Math.floor(position.y + (corner & 2 ? r : -r)),
        Math.floor(position.z + (corner & 4 ? r : -r)),
      )
    ) {
      return true;
    }
  }
  return false;
};

type SectionNode = {
  cx: number;
  cz: number;
  level: number;
  connectivity: number;
  neighbors: (SectionNode | null)[];
  /**
   * Generation stamp: an air path from the camera reaches this section. A
   * section that is reached but not visible sits outside the frustum or fog
   * — it may still cast shadows, so shadow-safe chunks keep it drawn.
   */
  reachedGen: number;
  /** For a tested section, the view generation if visible, its negative if culled. */
  visibleGen: number;
  /** Directions shared by all paths reaching this node this BFS. */
  traveledMask: number;
  /** Faces of this node the BFS entered through this BFS. */
  entryMask: number;
};

type SectionColumn = (SectionNode | undefined)[] & {
  reachedAt?: number;
  mask?: number;
};

export type SectionVisibilityGraphOptions = {
  subChunks: number;
  chunkSize: number;
  maxHeight: number;
  /** Keep shadow-safe column answers across frames of the same traversal.
   * In a deferred walk, test only sections queried for this view. */
  reuseSectionVisibility?: boolean;
};

/**
 * Sodium-style section traversal graph. Each meshed section reports which of
 * its face pairs see each other through non-opaque voxels; a BFS from the
 * camera's section walks the graph, only continuing through a section when
 * the face it entered connects to the face it wants to leave by, and never
 * doubling back toward the camera. Sections the walk cannot reach are
 * occluded — enclosed interiors stop paying for the terrain around them.
 *
 * What the walk reaches depends on the section it starts in and on the
 * graph, and on nothing else about the camera, so it is kept until one of
 * those changes: a camera turning or moving inside its section, which is
 * most frames, only retests the reached sections against its frustum and
 * fog.
 */
export class SectionVisibilityGraph {
  /**
   * Sections by chunk column, `cx` then `cz`, one slot per level. Numbers all
   * the way down: the cull pass asks about every section of every loaded chunk
   * every frame, and a string key per question was a steady stream of garbage.
   */
  private columns = new Map<number, Map<number, SectionColumn>>();
  private nodeCount = 0;
  /**
   * Both the FIFO and the list kept for frustum tests. Keep the array's
   * storage across walks and release only the stale references at its end.
   */
  private reached: (SectionNode | undefined)[] = [];
  private reachedLength = 0;
  /** Stamps a section the kept walk reached. */
  private reachedGeneration = 0;
  /** Stamps a section the last `walk` call found in the frustum and fog. */
  private visibleGeneration = 0;
  /** Counts every change to the graph: a section added or removed, a
   * connectivity that changed. */
  private topologyVersion = 0;
  /** The section and graph the kept walk was made from. */
  private walkedFrom: SectionNode | null = null;
  private walkedVersion = -1;
  private walkCount = 0;
  private isLastWalkComplete = false;
  private lastReachedCount = 0;
  private lastVisibleCount = 0;
  private sealedConnectivityCount = 0;

  private frustum = new Frustum();
  private corner = new Vector3();
  private visibilityPending = false;
  private eye = new Vector3();
  private fogFarSquared = Infinity;

  constructor(private options: SectionVisibilityGraphOptions) {}

  private nodeAt(cx: number, cz: number, level: number) {
    return this.columns.get(cx)?.get(cz)?.[level];
  }

  private heightPerSubChunk() {
    return Math.floor(this.options.maxHeight / this.options.subChunks);
  }

  addChunk(cx: number, cz: number) {
    for (let level = 0; level < this.options.subChunks; level++) {
      this.ensureNode(cx, cz, level);
    }
  }

  removeChunk(cx: number, cz: number) {
    const row = this.columns.get(cx);
    const column = row?.get(cz);
    if (!row || !column) return;
    for (const node of column) {
      if (!node) continue;
      if (node.connectivity !== CONNECTIVITY_FULL) {
        this.sealedConnectivityCount -= 1;
      }
      for (let face = 0; face < FACE_COUNT; face++) {
        const neighbor = node.neighbors[face];
        if (neighbor) neighbor.neighbors[OPPOSITE_FACE[face]] = null;
      }
      this.nodeCount -= 1;
    }
    row.delete(cz);
    if (row.size === 0) this.columns.delete(cx);
    this.topologyVersion += 1;
  }

  setConnectivity(cx: number, cz: number, level: number, connectivity: number) {
    const node = this.ensureNode(cx, cz, level);
    if (
      node.connectivity !== CONNECTIVITY_FULL &&
      connectivity === CONNECTIVITY_FULL
    ) {
      this.sealedConnectivityCount -= 1;
    } else if (
      node.connectivity === CONNECTIVITY_FULL &&
      connectivity !== CONNECTIVITY_FULL
    ) {
      this.sealedConnectivityCount += 1;
    }
    if (node.connectivity === connectivity) return;
    node.connectivity = connectivity;
    this.topologyVersion += 1;
  }

  clear() {
    this.columns.clear();
    this.visibilityPending = false;
    this.nodeCount = 0;
    this.reached.length = 0;
    this.reachedLength = 0;
    this.walkedFrom = null;
    this.topologyVersion += 1;
    this.isLastWalkComplete = false;
    this.sealedConnectivityCount = 0;
    this.lastReachedCount = 0;
    this.lastVisibleCount = 0;
  }

  get sectionCount() {
    return this.nodeCount;
  }

  get stats() {
    if (this.visibilityPending) this.testVisibility();
    return {
      sections: this.nodeCount,
      // "Constrained" counts sections reporting anything other than fully
      // open connectivity — zero means no real connectivity data has arrived.
      constrained: this.sealedConnectivityCount,
      reached: this.lastReachedCount,
      visible: this.lastVisibleCount,
      isComplete: this.isLastWalkComplete,
      // Traversals made, against `walk` calls that reused the one before.
      walks: this.walkCount,
    };
  }

  /**
   * Whether the last {@link walk} started from a loaded section. When the
   * camera stands outside the graph the walk cannot claim anything is hidden,
   * and callers must fall back to frustum-only culling.
   */
  get isComplete() {
    return this.isLastWalkComplete;
  }

  isSectionVisible(cx: number, cz: number, level: number) {
    if (!this.isLastWalkComplete) return true;
    const node = this.nodeAt(cx, cz, level);
    if (!node) return true;
    return this.visibleInView(node);
  }

  isSectionReached(cx: number, cz: number, level: number) {
    if (!this.isLastWalkComplete) return true;
    const node = this.nodeAt(cx, cz, level);
    if (!node) return true;
    return node.reachedGen === this.reachedGeneration;
  }

  /**
   * A whole column's answers at once, one bit a level: the levels the last
   * walk left visible, or with `isReached` the ones it reached. The same
   * answers as {@link isSectionVisible} and {@link isSectionReached} level
   * by level, for a caller that asks about every level of every chunk.
   */
  columnMask(cx: number, cz: number, isReached: boolean) {
    const levels = this.options.subChunks;
    const all = levels >= 31 ? -1 : (1 << levels) - 1;
    if (!this.isLastWalkComplete) return all;
    // A deferred walk through an open world often reaches every section.
    // Missing nodes are visible too. Any edit since the walk falls back
    // to the per-level check until the new graph has been visited.
    if (
      isReached &&
      this.visibilityPending &&
      levels < 31 &&
      this.walkedVersion === this.topologyVersion &&
      this.lastReachedCount === this.nodeCount
    )
      return all;
    const column = this.columns.get(cx)?.get(cz);
    if (!column) return all;
    // A new node can replace a missing level between a walk and a
    // query. Skip both reads and writes until the graph catches up.
    const reusable =
      isReached &&
      this.options.reuseSectionVisibility &&
      this.walkedVersion === this.topologyVersion;
    const reachedGeneration = this.reachedGeneration;
    if (
      reusable &&
      column.reachedAt === reachedGeneration &&
      column.mask !== undefined
    )
      return column.mask;
    let mask = 0;
    for (let level = 0; level < levels; level++) {
      const node = column[level];
      if (
        !node ||
        (isReached
          ? node.reachedGen === reachedGeneration
          : this.visibleInView(node))
      ) {
        mask |= 1 << level;
      }
    }
    if (reusable) {
      column.reachedAt = reachedGeneration;
      column.mask = mask;
    }
    return mask;
  }

  /**
   * Runs the traversal for the current camera. The walk itself follows only
   * connectivity — frustum and fog decide which reached sections count as
   * visible, never where the walk may go, so the reached set stays a pure
   * "an air path exists" answer that shadow-safe chunks can trust. `fogFar`
   * (in blocks, horizontal) is the fully-fogged distance; `Infinity` disables
   * fog culling.
   *
   * `isSuspended` is the caller saying the air-path proof does not hold for
   * this view: a noclip camera inside rock sees through the unmeshed faces
   * between solid voxels, so connectivity is no evidence that anything is
   * hidden. The walk then reports incomplete and callers fall back to
   * frustum-only culling. A noclip camera in open air is not suspended; it
   * sees exactly what a walking player at the same eye would.
   *
   * With `deferVisibility`, frames that only ask for shadow-safe reachability
   * skip the frustum and fog pass. A visibility query or stats read still
   * gets the exact result for this walk, even if the camera has since moved.
   */
  walk(
    cameraPosition: Vector3,
    projectionScreenMatrix: Parameters<Frustum["setFromProjectionMatrix"]>[0],
    fogFar: number,
    isSuspended = false,
    deferVisibility = false,
  ) {
    this.visibilityPending = false;
    if (isSuspended) {
      this.isLastWalkComplete = false;
      this.lastReachedCount = 0;
      this.lastVisibleCount = 0;
      return;
    }
    const { chunkSize } = this.options;
    const heightPerSubChunk = this.heightPerSubChunk();

    this.frustum.setFromProjectionMatrix(projectionScreenMatrix);

    const startCx = Math.floor(cameraPosition.x / chunkSize);
    const startCz = Math.floor(cameraPosition.z / chunkSize);
    const startLevel = Math.min(
      this.options.subChunks - 1,
      Math.max(0, Math.floor(cameraPosition.y / heightPerSubChunk)),
    );

    const start = this.nodeAt(startCx, startCz, startLevel);
    if (!start) {
      this.isLastWalkComplete = false;
      this.lastReachedCount = 0;
      this.lastVisibleCount = 0;
      return;
    }
    this.isLastWalkComplete = true;

    if (
      start !== this.walkedFrom ||
      this.topologyVersion !== this.walkedVersion
    ) {
      this.traverse(start);
      this.walkedFrom = start;
      this.walkedVersion = this.topologyVersion;
    }

    this.lastReachedCount = this.reachedLength;
    this.eye.copy(cameraPosition);
    this.fogFarSquared = fogFar * fogFar;
    this.visibleGeneration += 1;
    if (deferVisibility) this.visibilityPending = true;
    else this.testVisibility();
  }

  private visibleInView(node: SectionNode) {
    if (this.visibilityPending) {
      // A column outside shadow range needs a frustum test. Testing every
      // reached section here would also visit the entire shadow-safe disc.
      if (this.options.reuseSectionVisibility) {
        return (
          node.reachedGen === this.reachedGeneration && this.testReached(node)
        );
      }
      this.testVisibility();
    }
    return node.visibleGen === this.visibleGeneration;
  }

  private testReached(node: SectionNode) {
    const gen = this.visibleGeneration;
    if (node.visibleGen === gen) return true;
    if (node.visibleGen === -gen) return false;
    const visible =
      node === this.walkedFrom ||
      this.isSectionInRange(node, this.eye, this.fogFarSquared);
    node.visibleGen = visible ? gen : -gen;
    return visible;
  }

  private testVisibility() {
    this.visibilityPending = false;
    const reached = this.reached;
    const reachedLength = this.reachedLength;
    let visibleCount = 0;
    for (let i = 0; i < reachedLength; i++) {
      if (this.testReached(reached[i] as SectionNode)) visibleCount += 1;
    }

    this.lastVisibleCount = visibleCount;
  }

  /**
   * The traversal itself: every section an air path from `start` reaches,
   * stamped and listed. Connectivity alone decides where it goes.
   */
  private traverse(start: SectionNode) {
    this.walkCount += 1;
    this.reachedGeneration += 1;
    const gen = this.reachedGeneration;
    const reached = this.reached;
    let reachedLength = 0;

    start.reachedGen = gen;
    start.traveledMask = 0;
    start.entryMask = ALL_FACES;
    reached[reachedLength++] = start;

    for (let head = 0; head < reachedLength; head++) {
      const node = reached[head] as SectionNode;

      let exitableMask = 0;
      if (node === start || node.connectivity === CONNECTIVITY_FULL) {
        // Open all the way through: whichever face it was entered by, every
        // other face is a way out, and the one entered by is never taken
        // (it doubles back).
        exitableMask = ALL_FACES;
      } else {
        for (let entry = 0; entry < FACE_COUNT; entry++) {
          if ((node.entryMask & (1 << entry)) === 0) continue;
          for (let exit = 0; exit < FACE_COUNT; exit++) {
            if (node.connectivity & FACE_ROW_BITS[entry * FACE_COUNT + exit]) {
              exitableMask |= 1 << exit;
            }
          }
        }
      }

      for (let face = 0; face < FACE_COUNT; face++) {
        if ((exitableMask & (1 << face)) === 0) continue;
        if (node.traveledMask & (1 << OPPOSITE_FACE[face])) continue;

        const neighbor = node.neighbors[face];
        if (!neighbor) continue;

        const entryFaceBit = 1 << OPPOSITE_FACE[face];

        if (neighbor.reachedGen === gen) {
          // The opposite-face check forbids reversing along any axis.
          // Every path to this neighbor therefore has the same traveled
          // directions and length (Manhattan distance). FIFO visits all
          // its parents before expanding it, so merge their entry faces
          // in place. Allowing backtracking would require requeueing.
          neighbor.entryMask |= entryFaceBit;
          continue;
        }

        neighbor.reachedGen = gen;
        neighbor.traveledMask = node.traveledMask | (1 << face);
        neighbor.entryMask = entryFaceBit;
        reached[reachedLength++] = neighbor;
      }
    }

    // A longer earlier walk left sections past this one's end; let go of
    // them, or a chunk unloaded since would stay reachable from here.
    for (let i = reachedLength; i < this.reachedLength; i++) {
      reached[i] = undefined;
    }
    this.reachedLength = reachedLength;
  }

  private isSectionInRange(
    node: SectionNode,
    cameraPosition: Vector3,
    fogFarSquared: number,
  ) {
    const { chunkSize } = this.options;
    const heightPerSubChunk = this.heightPerSubChunk();

    const minX = node.cx * chunkSize;
    const minY = node.level * heightPerSubChunk;
    const minZ = node.cz * chunkSize;
    const maxX = minX + chunkSize;
    const maxY = minY + heightPerSubChunk;
    const maxZ = minZ + chunkSize;

    if (Number.isFinite(fogFarSquared)) {
      const nearestX = Math.min(Math.max(cameraPosition.x, minX), maxX);
      const nearestZ = Math.min(Math.max(cameraPosition.z, minZ), maxZ);
      const dx = nearestX - cameraPosition.x;
      const dz = nearestZ - cameraPosition.z;
      if (dx * dx + dz * dz > fogFarSquared) return false;
    }

    // Inline AABB-vs-frustum p-vertex test; Frustum.intersectsBox needs a
    // Box3 and this runs thousands of times per frame.
    const planes = this.frustum.planes;
    for (let i = 0; i < 6; i++) {
      const plane = planes[i];
      this.corner.set(
        plane.normal.x > 0 ? maxX : minX,
        plane.normal.y > 0 ? maxY : minY,
        plane.normal.z > 0 ? maxZ : minZ,
      );
      if (plane.distanceToPoint(this.corner) < 0) return false;
    }

    return true;
  }

  private ensureNode(cx: number, cz: number, level: number) {
    let row = this.columns.get(cx);
    if (!row) {
      row = new Map();
      this.columns.set(cx, row);
    }
    let column = row.get(cz);
    if (!column) {
      column = new Array<SectionNode | undefined>(this.options.subChunks);
      row.set(cz, column);
    }
    const existing = column[level];
    if (existing) return existing;

    const node: SectionNode = {
      cx,
      cz,
      level,
      connectivity: CONNECTIVITY_FULL,
      neighbors: [null, null, null, null, null, null],
      reachedGen: -1,
      visibleGen: 0,
      traveledMask: 0,
      entryMask: 0,
    };
    column[level] = node;
    this.nodeCount += 1;
    this.topologyVersion += 1;

    for (let face = 0; face < FACE_COUNT; face++) {
      const [dx, dy, dz] = FACE_OFFSETS[face];
      const neighborLevel = level + dy;
      if (neighborLevel < 0 || neighborLevel >= this.options.subChunks) {
        continue;
      }
      const neighbor = this.nodeAt(cx + dx, cz + dz, neighborLevel);
      if (!neighbor) continue;
      node.neighbors[face] = neighbor;
      neighbor.neighbors[OPPOSITE_FACE[face]] = node;
    }

    return node;
  }
}
