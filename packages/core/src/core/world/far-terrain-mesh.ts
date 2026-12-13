/**
 * The geometry a far-terrain tile becomes, as plain typed arrays so a worker
 * can build it: stepped columns one cell per sample, the way distant blocks
 * look, with the generator's tree crowns standing where its trees stand,
 * skirts down from every tile edge so a coarser neighbour never shows a
 * crack, and seams along the lines a loaded chunk can end on so the layer
 * is never open where the chunks stop.
 * What paints each face (which block, which tint) is decided per fragment
 * from the attributes written here; see far-terrain.ts.
 */

/** What a face is, for the shader to pick its texture. */
export const FAR_FACE_KIND = {
  /** The ground's upward face: the material's top, flat covers dithered in. */
  top: 0,
  /** A riser or cliff: the ground block's side, then the strata below it. */
  wall: 1,
  /** A tree crown's face: its species' leaves. */
  crown: 2,
  /** The underside of floating land. */
  bottom: 3,
  /** A crown's trunk: its species' bark. */
  trunk: 4,
  /**
   * A seam through the ground on a line a loaded chunk can end on, painted
   * as a wall. The layer's columns are a shell, and where the chunks stop
   * beside a column standing higher than their real ground the view ran
   * in under its top and out to the sky. A seam is drawn only where the
   * chunks cover one side of it and not the other (far-terrain shading), so
   * it closes exactly that edge and nothing else.
   */
  seam: 5,
  /** The same through a crown the line cuts, painted as its leaves. */
  crownSeam: 6,
  /**
   * What floats on water (a pond's lily pads): its class's top lying on the
   * water over a cell, see-through between its leaves.
   */
  afloat: 7,
} as const;

/**
 * The water level a face carries when no fresh water stands over it (its
 * `column`'s second value; see {@link FarMeshData}).
 */
export const FAR_NO_WATER = -32768;

/**
 * Blocks a seam reaches down from the lower of its two columns: past any
 * step the real ground takes within a cell of the line, a cliff included.
 * Under the tops it costs nothing to look at.
 */
export const farSeamDepth = (step: number) => Math.max(32, step * 8);

export type FarMeshInput = {
  /** World x and z of sample (0, 0). */
  originX: number;
  originZ: number;
  step: number;
  size: number;
  heights: ArrayLike<number>;
  classes: ArrayLike<number>;
  /** RGB per sample (128 = unchanged), or null. */
  tints: ArrayLike<number> | null;
  /** `(top, bottom)` per sample of floating land, or null. */
  sky: ArrayLike<number> | null;
  /** Share horizontal faces along equal floating land spans in a row. */
  mergeSkyFaces?: boolean;
  /**
   * Optional full-resolution faces in the floating batch. Each eight-byte
   * record holds tile-local x, absolute y, tile-local z (u16 LE), a material
   * class and visible face bits in -X, +X, -Y, +Y, -Z, +Z order.
   */
  detailVoxels?: Uint8Array | null;
  /**
   * The tree crowns over each cell as `(top, bottom, cover, kind)`, the
   * tile's own (`FarTileData.canopy`), or null for none.
   */
  canopy: ArrayLike<number> | null;
  /** Root trees at a positive `sky` top instead of `heights`. Defaults to false. */
  skyCanopy?: boolean;
  /** Use `classes` on floating columns too. Defaults to the uniform `skyClass`. */
  skyClasses?: boolean;
  /** Build only floating land and its trees. Implies `skyCanopy`. Defaults to false. */
  floatingOnly?: boolean;
  /** Ground classes the materials name; a sample's class is clamped under it. */
  classCount: number;
  /**
   * Per ground class, 1 where the class is drawn as a surface through its
   * samples instead of stepped columns (`FarTerrainMaterial.smooth`), or
   * null for none.
   */
  smooth?: ArrayLike<number> | null;
  /** The class of the first tree species; a crown wears its species' class. */
  treeClass: number;
  /** The class floating land wears. */
  skyClass: number;
  /** The far water plane's y: nothing under it is built. Null builds all. */
  waterSurface: number | null;
  /**
   * The top of the fresh water standing over each sample (`FarTileData.water`),
   * or null: the faces of a bed under it carry that level, for the shading
   * to draw them through it.
   */
  waterTops?: ArrayLike<number> | null;
  /** What floats on that water per sample (`FarTileData.afloat`), or null. */
  afloat?: ArrayLike<number> | null;
  /**
   * Blocks under the far water plane the land is still built, for a tile
   * the loaded chunks can stand beside. From above the plane hides that
   * floor, but a view down through the chunks' own water near their edge
   * runs out past it, under the plane, and with nothing built there fell
   * onto the seabed far below: a band of deep dark water along the loaded
   * edge over any shoal. Null or 0 builds nothing under the plane.
   */
  submergedDepth?: number | null;
  /**
   * Blocks between the lines a loaded chunk can end on (the chunk size), in
   * world x and z: the tile carries a seam along each one that falls on its
   * cell edges ({@link FAR_FACE_KIND.seam}). Null or 0 builds none, for a
   * tile no chunk will ever stand beside.
   */
  seamEvery?: number | null;
};

/**
 * Vertices a quad is drawn with: its own two triangles, corners
 * `FAR_QUAD_CORNERS`, with no index buffer. The far batch changes whenever a
 * tile lands, and ANGLE's Metal backend (every browser on a Mac) answers a
 * draw from a changed index buffer by waiting for the GPU and scanning the
 * whole buffer for primitive-restart markers on the CPU.
 */
export const FAR_QUAD_VERTICES = 6;

/** The quad corner (0-3, counter-clockwise) each of its six vertices is. */
export const FAR_QUAD_CORNERS = [0, 1, 2, 0, 2, 3] as const;

/**
 * Components of a position: x, y, z and a zero. Metal reads vertex data at
 * strides of four bytes, and ANGLE answers a 6-byte one by converting the
 * whole buffer into an aligned copy, again after every upload into it.
 */
export const FAR_POSITION_SIZE = 4;

/**
 * One mesh's vertex data, `FAR_QUAD_VERTICES` vertices a quad. Positions
 * (`FAR_POSITION_SIZE` a vertex) are relative to the tile's origin
 * (`originX`, 0, `originZ`). `column` is per vertex the ground top of the
 * column the face belongs to and, for a crown or a trunk, the canopy over
 * it (which its leaves are shaded below), for any other face the top of
 * the fresh water standing over it ({@link FAR_NO_WATER} for none); `material` is class, kind,
 * occlusion (255 open) and an unused byte; `tint` is RGB plus the tile's
 * cell size in blocks (one for sparse detail), which the shader scales its
 * texels to.
 */
export type FarMeshData = {
  position: Int16Array;
  column: Int16Array;
  material: Uint8Array;
  tint: Uint8Array;
  quads: number;
  /** Quads by what they are, for the budget. */
  counts: FarMeshCounts;
  minY: number;
  maxY: number;
};

export type FarMeshCounts = {
  tops: number;
  risers: number;
  skirts: number;
  crowns: number;
  seams: number;
};

/** The chunk mesher's vertex occlusion, by level (0 fully shut, 3 open). */
const AO_LEVELS = [30, 120, 180, 255];

class QuadWriter {
  position: Int16Array;
  column: Int16Array;
  material: Uint8Array;
  tint: Uint8Array;
  quads = 0;
  minY = Infinity;
  maxY = -Infinity;
  counts: FarMeshCounts = {
    tops: 0,
    risers: 0,
    skirts: 0,
    crowns: 0,
    seams: 0,
  };

  /** The tile's cell size, carried in each vertex's spare tint byte. */
  constructor(
    capacity: number,
    private readonly step: number,
  ) {
    const vertices = Math.max(1, capacity) * FAR_QUAD_VERTICES;
    this.position = new Int16Array(vertices * FAR_POSITION_SIZE);
    this.column = new Int16Array(vertices * 2);
    this.material = new Uint8Array(vertices * 4);
    this.tint = new Uint8Array(vertices * 4);
  }

  private grow() {
    const grown = (array: Int16Array | Uint8Array) => {
      const next = new (array.constructor as
        | typeof Int16Array
        | typeof Uint8Array)(array.length * 2);
      next.set(array);
      return next;
    };
    this.position = grown(this.position) as Int16Array;
    this.column = grown(this.column) as Int16Array;
    this.material = grown(this.material) as Uint8Array;
    this.tint = grown(this.tint) as Uint8Array;
  }

  /**
   * A quad from four corners `[x, y, z]` counter-clockwise seen from the side
   * it faces, with one occlusion value per corner.
   */
  quad(
    corners: readonly (readonly [number, number, number])[],
    occlusion: readonly number[],
    ground: number,
    top: number,
    cls: number,
    kind: number,
    slot: number,
    tint: readonly number[],
    step = this.step,
  ) {
    const next = (this.quads + 1) * FAR_QUAD_VERTICES;
    if (next * FAR_POSITION_SIZE > this.position.length) this.grow();
    for (let n = 0; n < FAR_QUAD_VERTICES; n++) {
      const k = FAR_QUAD_CORNERS[n];
      const v = this.quads * FAR_QUAD_VERTICES + n;
      const [x, y, z] = corners[k];
      this.position[v * FAR_POSITION_SIZE] = x;
      this.position[v * FAR_POSITION_SIZE + 1] = y;
      this.position[v * FAR_POSITION_SIZE + 2] = z;
      this.column[v * 2] = ground;
      this.column[v * 2 + 1] = top;
      this.material[v * 4] = cls;
      this.material[v * 4 + 1] = kind;
      this.material[v * 4 + 2] = occlusion[k];
      this.material[v * 4 + 3] = slot;
      this.tint[v * 4] = tint[0];
      this.tint[v * 4 + 1] = tint[1];
      this.tint[v * 4 + 2] = tint[2];
      this.tint[v * 4 + 3] = Math.min(255, step);
      if (y < this.minY) this.minY = y;
      if (y > this.maxY) this.maxY = y;
    }
    this.quads += 1;
  }

  finish(): FarMeshData | null {
    if (this.quads === 0) return null;
    const vertices = this.quads * FAR_QUAD_VERTICES;
    // A detail-only tile is sized exactly. Transfer its buffers straight
    // to the renderer, trimming only writers with spare capacity.
    const full = this.position.length === vertices * FAR_POSITION_SIZE;
    return {
      position: full
        ? this.position
        : this.position.slice(0, vertices * FAR_POSITION_SIZE),
      column: full ? this.column : this.column.slice(0, vertices * 2),
      material: full ? this.material : this.material.slice(0, vertices * 4),
      tint: full ? this.tint : this.tint.slice(0, vertices * 4),
      quads: this.quads,
      counts: this.counts,
      minY: this.minY,
      maxY: this.maxY,
    };
  }
}

/**
 * A 32-bit integer hash of a lattice point and a salt, in [0, 1). The
 * coordinates are mixed in one after the other, so no sign or swap of them
 * maps to the same value and no pattern mirrors across an axis.
 */
export function farHash(x: number, z: number, salt: number): number {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(salt | 0, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h ^= Math.imul(z | 0, 0x165667b1);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return ((h >>> 0) & 0xffffff) / 0x1000000;
}

/** Salt of the hash that keeps a crown in a cell crowns only partly cover. */
const CANOPY_SALT = 0x5eed;

const OPEN = [255, 255, 255, 255];
const NEUTRAL_TINT = [128, 128, 128];

/** What a crown's shade leaves of the light on the ground under it. */
const UNDER_CROWN = 0.55;

/**
 * Blocks around a crowned cell whose crowns shade its leaves: about a
 * broad crown's radius, so a dome's rim sits in the shade of its top.
 */
const CANOPY_SHADE_REACH = 6;

/** The four samples beside a sample. */
const FAR_NEIGHBOURS = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
] as const;

/**
 * A tile's land: per cell a column at its sample's height (whole blocks), a
 * wall along every edge whose two columns differ (facing the lower,
 * belonging to the higher), skirts down from the tile's four edges, a seam
 * along every line a loaded chunk can end on (`seamEvery`), and a crown
 * over the cells a forest covers. Nothing under `waterSurface` is
 * built: the far water plane hides it (but see `submergedDepth`). Cell `(i, j)` spans
 * `[i, i + 1) x [j, j + 1)` steps; the last sample row is the next tile's
 * first cell, so this tile walls that shared edge and the next leaves its
 * low edge alone. Open tops of one height, class and tint merge into runs.
 * Crowns are the tile's canopy samples: per cell a box from the crown's
 * underside to its top, with a side wherever one stands out past its
 * neighbour, over shaded ground, standing on a trunk at the finest cells.
 * A class the input marks `smooth` is instead a surface through its
 * samples, with no wall between two of its cells.
 */
export function buildFarLandMesh(input: FarMeshInput): FarMeshData | null {
  const { step, size, heights, classes, tints, canopy, treeClass } = input;
  const cells = size - 1;
  const floatingOnly = input.floatingOnly;
  // Floating land has its own mesh. This pass still owns the trees.
  if (floatingOnly && (!input.sky || !canopy)) return null;
  const skyCanopy = floatingOnly || input.skyCanopy;
  const groundCells = floatingOnly ? 0 : cells;
  const groundSamples = floatingOnly ? 0 : size * size;
  // The far water plane's top block, and the height nothing is built
  // under: the plane itself, or `submergedDepth` below it.
  const sea =
    !floatingOnly && Number.isFinite(input.waterSurface)
      ? Math.floor(input.waterSurface as number)
      : -Infinity;
  const water = sea - Math.max(0, Math.floor(input.submergedDepth ?? 0));
  const ground = new Int16Array(groundSamples);
  // Only the trees move. Keep the terrain heights, water beds, skirts
  // and ambient occlusion independent of any floating land above them.
  // Reuse the ground buffer unless tree offsets refer to a second surface.
  const roots = skyCanopy ? new Int16Array(size * size) : ground;
  let crowns = 0;
  const crownBase = new Int16Array(size * size);
  const crownTop = new Int16Array(size * size);
  const slot = new Uint8Array(size * size);
  const trunk = new Uint8Array(size * size);
  const lastClass = Math.max(0, input.classCount - 1);
  // The fresh water over each column, where it stands above its bed.
  const waterTop = new Int16Array(groundSamples).fill(FAR_NO_WATER);
  const { waterTops, afloat } = input;
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const at = j * size + i;
      if (!floatingOnly) {
        const surface = Math.round(heights[at]);
        ground[at] = surface;
        if (waterTops && waterTops[at] > surface) waterTop[at] = waterTops[at];
      }
      // A tree stands wherever its ground is built: a willow wading in a
      // swamp keeps its crown, over the floor the water covers.
      if (!canopy) continue;
      const top = canopy[at * 4];
      if (top <= 0) continue;
      if (skyCanopy) roots[at] = Math.round(input.sky?.[at * 2] ?? 0);
      const g = roots[at];
      if (g <= water || (skyCanopy && g <= 0)) continue;
      // A cell crowns cover only in part (one coarser than its trees) keeps
      // a crown at that chance, so a forest keeps its density from afar.
      const cover = canopy[at * 4 + 2];
      const x = input.originX + i * step;
      const z = input.originZ + j * step;
      if (cover < 255 && farHash(x, z, CANOPY_SALT) * 255 >= cover) continue;
      const kind = canopy[at * 4 + 3];
      crownTop[at] = g + top;
      crownBase[at] = g + Math.min(canopy[at * 4 + 1], top - 1);
      slot[at] = kind & 0x7f;
      trunk[at] = kind & 0x80 ? 1 : 0;
      crowns += 1;
    }
  }
  if (floatingOnly && !crowns) return null;

  const tintOf = (at: number) =>
    tints
      ? [tints[at * 3], tints[at * 3 + 1], tints[at * 3 + 2]]
      : NEUTRAL_TINT;
  const classOf = (at: number) => Math.min(classes[at], lastClass);
  const groundAt = (i: number, j: number) => ground[j * size + i];

  // Smooth classes are a surface through the samples: each cell's top has
  // its four corners at the four samples round it, so two smooth cells meet
  // along one edge and no riser stands between them. A sample of a class
  // that is not smooth (rock standing in sand) lends its corner the lowest
  // of its smooth neighbours instead of its own height, so the surface
  // does not climb a wall; the wall keeps its riser.
  const smooth = floatingOnly ? null : input.smooth ?? null;
  const isSmooth = (at: number) =>
    smooth !== null && smooth[classOf(at)] === 1 && ground[at] > water;
  const vertex = new Int16Array(groundSamples);
  if (smooth) {
    for (let j = 0; j < size; j++) {
      for (let i = 0; i < size; i++) {
        const at = j * size + i;
        if (isSmooth(at)) {
          vertex[at] = ground[at];
          continue;
        }
        let low = Infinity;
        for (const [di, dj] of FAR_NEIGHBOURS) {
          const ni = i + di;
          const nj = j + dj;
          if (ni < 0 || nj < 0 || ni >= size || nj >= size) continue;
          const near = nj * size + ni;
          if (isSmooth(near)) low = Math.min(low, ground[near]);
        }
        vertex[at] = Number.isFinite(low) ? low : ground[at];
      }
    }
  }
  const vertexAt = (i: number, j: number) => vertex[j * size + i];
  // Whether a smooth cell's four corners stand at one height: it is then a
  // level top like any other, and may join a run of them.
  const isLevel = (i: number, j: number) => {
    const y = vertexAt(i, j);
    return (
      vertexAt(i + 1, j) === y &&
      vertexAt(i, j + 1) === y &&
      vertexAt(i + 1, j + 1) === y
    );
  };

  // Chunk-mesher occlusion at a top's corner: the two cells sharing its
  // edges and the one sharing only the corner, counted when they stand
  // higher. Spread over a cell of `step` blocks, so the strength is scaled
  // to keep the darkened area what a block's would be.
  const strength = 1 / step;
  const inside = (a: number, b: number) =>
    a >= 0 && b >= 0 && a <= cells && b <= cells;
  const occlusion = (i: number, j: number, di: number, dj: number) => {
    const y = groundAt(i, j);
    const ii = i + di;
    const jj = j + dj;
    const side1 = inside(ii, j) && groundAt(ii, j) > y ? 1 : 0;
    const side2 = inside(i, jj) && groundAt(i, jj) > y ? 1 : 0;
    const corner = inside(ii, jj) && groundAt(ii, jj) > y ? 1 : 0;
    const level = side1 && side2 ? 0 : 3 - (side1 + side2 + corner);
    return Math.round(255 - (255 - AO_LEVELS[level]) * strength);
  };
  const cornersOf = (i: number, j: number) => {
    const shade = !skyCanopy && crownTop[j * size + i] > 0 ? UNDER_CROWN : 1;
    return [
      occlusion(i, j, -1, -1),
      occlusion(i, j, -1, 1),
      occlusion(i, j, 1, 1),
      occlusion(i, j, 1, -1),
    ].map((ao) => Math.round(ao * shade));
  };
  const isOpen = (corners: number[]) => corners.every((ao) => ao === 255);
  const sameTint = (a: number, b: number) =>
    !tints ||
    (tints[a * 3] === tints[b * 3] &&
      tints[a * 3 + 1] === tints[b * 3 + 1] &&
      tints[a * 3 + 2] === tints[b * 3 + 2]);

  const writer = new QuadWriter(
    floatingOnly ? crowns * 4 : cells * cells * 2 + cells * 4,
    step,
  );
  const s = step;

  // Tops, an open run of equal cells as one quad.
  for (let j = 0; j < groundCells; j++) {
    const z0 = j * s;
    const z1 = z0 + s;
    let i = 0;
    while (i < cells) {
      const at = j * size + i;
      const g = ground[at];
      if (g <= water) {
        i += 1;
        continue;
      }
      const x0 = i * s;
      if (isSmooth(at) && !(isLevel(i, j) && vertexAt(i, j) === g)) {
        // A surface through its samples. (Open: a slope has no wall beside
        // it to darken its corners.)
        const x1 = x0 + s;
        writer.quad(
          [
            [x0, vertexAt(i, j), z0],
            [x0, vertexAt(i, j + 1), z1],
            [x1, vertexAt(i + 1, j + 1), z1],
            [x1, vertexAt(i + 1, j), z0],
          ],
          OPEN,
          g,
          waterTop[at],
          classOf(at),
          FAR_FACE_KIND.top,
          0,
          tintOf(at),
        );
        writer.counts.tops += 1;
        i += 1;
        continue;
      }
      const corners = cornersOf(i, j);
      let end = i;
      if (isOpen(corners)) {
        while (end + 1 < cells) {
          const next = j * size + end + 1;
          if (
            ground[next] !== g ||
            waterTop[next] !== waterTop[at] ||
            classOf(next) !== classOf(at) ||
            !sameTint(next, at) ||
            !isOpen(cornersOf(end + 1, j)) ||
            (isSmooth(next) &&
              !(isLevel(end + 1, j) && vertexAt(end + 1, j) === g))
          )
            break;
          end += 1;
        }
      }
      const x1 = (end + 1) * s;
      // Corners counter-clockwise from above: (x0,z0) (x0,z1) (x1,z1) (x1,z0).
      writer.quad(
        [
          [x0, g, z0],
          [x0, g, z1],
          [x1, g, z1],
          [x1, g, z0],
        ],
        corners,
        g,
        waterTop[at],
        classOf(at),
        FAR_FACE_KIND.top,
        0,
        tintOf(at),
      );
      writer.counts.tops += 1;
      i = end + 1;
    }
  }

  // What floats on the water over a cell lies on it, a run of the same as
  // one quad.
  if (afloat && !floatingOnly) {
    for (let j = 0; j < cells; j++) {
      let i = 0;
      while (i < cells) {
        const at = j * size + i;
        const level = waterTop[at];
        if (!afloat[at] || level === FAR_NO_WATER) {
          i += 1;
          continue;
        }
        let end = i;
        while (
          end + 1 < cells &&
          afloat[at + (end + 1 - i)] === afloat[at] &&
          waterTop[at + (end + 1 - i)] === level
        )
          end += 1;
        const x0 = i * s;
        const x1 = (end + 1) * s;
        writer.quad(
          [
            [x0, level, j * s],
            [x0, level, j * s + s],
            [x1, level, j * s + s],
            [x1, level, j * s],
          ],
          OPEN,
          level,
          FAR_NO_WATER,
          Math.min(afloat[at] - 1, lastClass),
          FAR_FACE_KIND.afloat,
          0,
          NEUTRAL_TINT,
        );
        writer.counts.tops += 1;
        i = end + 1;
      }
    }
  }

  // A wall between two columns, from the lower top up to the higher, above
  // the water.
  const wall = (
    owner: number,
    low: number,
    high: number,
    corners: (bottom: number, upper: number) => [number, number, number][],
  ) => {
    const bottom = Math.max(low, water);
    if (high <= bottom) return;
    writer.quad(
      corners(bottom, high),
      OPEN,
      ground[owner],
      waterTop[owner],
      classOf(owner),
      FAR_FACE_KIND.wall,
      0,
      tintOf(owner),
    );
    writer.counts.skirts += 1;
  };
  // Risers between columns: along each line between two rows of cells, a
  // run of the same step belonging to the same kind of column is one quad.
  // (A riser under water carries the higher of its two columns' water: the
  // bank a lake's bed meets is as much under it as the bed.)
  type Riser = {
    owner: number;
    low: number;
    high: number;
    faces: 1 | -1;
    wet: number;
  };
  // `edge` is the two samples at the ends of the line between a and b:
  // where one side is smooth its top meets the line at their heights, and
  // the riser reaches them so no gap opens under or over it.
  const riserBetween = (
    a: number,
    b: number,
    edge: readonly [number, number],
  ): Riser | null => {
    const ya = ground[a];
    const yb = ground[b];
    const smoothA = isSmooth(a);
    const smoothB = isSmooth(b);
    // Two smooth cells meet along one edge.
    if (smoothA && smoothB) return null;
    if (ya === yb && !smoothA && !smoothB) return null;
    const owner = ya > yb ? a : b;
    let low = Math.min(ya, yb);
    let high = Math.max(ya, yb);
    if (smoothA || smoothB) {
      const [e0, e1] = edge;
      low = Math.min(low, vertex[e0], vertex[e1]);
      high = Math.max(high, vertex[e0], vertex[e1]);
    }
    low = Math.max(low, water);
    if (high <= low) return null;
    return {
      owner,
      low,
      high,
      faces: ya > yb ? 1 : -1,
      wet: Math.max(waterTop[a], waterTop[b]),
    };
  };
  const sameRiser = (r: Riser, q: Riser) =>
    r.low === q.low &&
    r.high === q.high &&
    r.faces === q.faces &&
    r.wet === q.wet &&
    classOf(r.owner) === classOf(q.owner) &&
    sameTint(r.owner, q.owner);
  const riser = (r: Riser, corners: [number, number, number][]) => {
    writer.quad(
      corners,
      OPEN,
      ground[r.owner],
      r.wet,
      classOf(r.owner),
      FAR_FACE_KIND.wall,
      0,
      tintOf(r.owner),
    );
    writer.counts.risers += 1;
  };
  // Planes x = (i + 1) * step, runs along z; the riser faces the lower side.
  for (let i = 0; i < groundCells; i++) {
    const x = (i + 1) * s;
    let run: Riser | null = null;
    let from = 0;
    const flush = (to: number) => {
      if (!run) return;
      const z0 = from * s;
      const z1 = to * s;
      const { low: b, high: u } = run;
      riser(
        run,
        run.faces > 0
          ? [
              [x, b, z0],
              [x, u, z0],
              [x, u, z1],
              [x, b, z1],
            ]
          : [
              [x, b, z1],
              [x, u, z1],
              [x, u, z0],
              [x, b, z0],
            ],
      );
      run = null;
    };
    for (let j = 0; j < cells; j++) {
      const at = j * size + i;
      const next = riserBetween(at, at + 1, [at + 1, at + 1 + size]);
      if (run && next && sameRiser(run, next)) continue;
      flush(j);
      if (next) {
        run = next;
        from = j;
      }
    }
    flush(cells);
  }
  // Planes z = (j + 1) * step, runs along x.
  for (let j = 0; j < groundCells; j++) {
    const z = (j + 1) * s;
    let run: Riser | null = null;
    let from = 0;
    const flush = (to: number) => {
      if (!run) return;
      const x0 = from * s;
      const x1 = to * s;
      const { low: b, high: u } = run;
      riser(
        run,
        run.faces > 0
          ? [
              [x0, b, z],
              [x1, b, z],
              [x1, u, z],
              [x0, u, z],
            ]
          : [
              [x0, b, z],
              [x0, u, z],
              [x1, u, z],
              [x1, b, z],
            ],
      );
      run = null;
    };
    for (let i = 0; i < cells; i++) {
      const at = j * size + i;
      const next = riserBetween(at, at + size, [at + size, at + size + 1]);
      if (run && next && sameRiser(run, next)) continue;
      flush(i);
      if (next) {
        run = next;
        from = i;
      }
    }
    flush(cells);
  }

  // Lines a loaded chunk can end on, as the cell edges (1..cells) they fall
  // on along an axis whose first sample stands at world `origin`.
  const seamEvery = Math.max(0, Math.floor(input.seamEvery ?? 0));
  const seamDepth = farSeamDepth(step);
  const seamEdges = (origin: number): number[] => {
    const edges: number[] = [];
    if (seamEvery <= 0) return edges;
    for (let k = 1; k <= cells; k++) {
      const at = origin + k * s;
      if (at % seamEvery === 0) edges.push(k);
    }
    return edges;
  };
  const seamsX = seamEdges(input.originX);
  const seamsZ = seamEdges(input.originZ);

  // Skirts: from each edge cell's lower top down past anything a coarser
  // neighbour could leave open, facing out of the tile. A tile's edge is
  // also where the chunks can end, so with seams a skirt reaches as deep.
  const skirtDepth = Math.max(4, step * 3, seamEvery > 0 ? seamDepth : 0);
  const span = cells * s;
  // A skirt reaches up to its cell's top, or for a smooth cell to the lower
  // end of the edge its top meets the tile's edge along.
  const skirtTop = (cell: number, flat: number, e0: number, e1: number) =>
    isSmooth(cell) ? Math.min(vertex[e0], vertex[e1]) : flat;
  for (let k = 0; k < groundCells; k++) {
    const a0 = k * s;
    const a1 = a0 + s;
    const west = k * size;
    const westTop = skirtTop(west, ground[west], west, west + size);
    wall(west, westTop - skirtDepth, westTop, (b, u) => [
      [0, b, a1],
      [0, u, a1],
      [0, u, a0],
      [0, b, a0],
    ]);
    const north = k;
    const northTop = skirtTop(north, ground[north], north, north + 1);
    wall(north, northTop - skirtDepth, northTop, (b, u) => [
      [a0, b, 0],
      [a0, u, 0],
      [a1, u, 0],
      [a1, b, 0],
    ]);
    const eastIn = k * size + cells - 1;
    const eastLow = skirtTop(
      eastIn,
      Math.min(ground[eastIn], ground[eastIn + 1]),
      eastIn + 1,
      eastIn + 1 + size,
    );
    const eastBottom = isSmooth(eastIn) ? eastLow : ground[eastIn];
    wall(eastIn, eastBottom - skirtDepth, eastLow, (b, u) => [
      [span, b, a0],
      [span, u, a0],
      [span, u, a1],
      [span, b, a1],
    ]);
    const southIn = (cells - 1) * size + k;
    const southLow = skirtTop(
      southIn,
      Math.min(ground[southIn], ground[southIn + size]),
      southIn + size,
      southIn + size + 1,
    );
    const southBottom = isSmooth(southIn) ? southLow : ground[southIn];
    wall(southIn, southBottom - skirtDepth, southLow, (b, u) => [
      [a1, b, span],
      [a1, u, span],
      [a0, u, span],
      [a0, b, span],
    ]);
  }

  // Seams through the ground, along the chunk lines inside the tile (its
  // edges have their skirts): from the lower of the two columns down, since
  // a riser already stands between two tops that differ. A run of the same
  // height and look is one quad.
  type Seam = { owner: number; top: number; bottom: number; wet: number };
  // `edge` is the two samples at the ends of the line between a and b: a
  // smooth top meets the line at their heights, and the seam starts under
  // the lower of them so it never stands over a surface that slopes along
  // the line.
  const seamBetween = (
    a: number,
    b: number,
    edge: readonly [number, number],
  ): Seam | null => {
    const owner = ground[a] <= ground[b] ? a : b;
    const top =
      isSmooth(a) || isSmooth(b)
        ? Math.min(ground[owner], vertex[edge[0]], vertex[edge[1]])
        : ground[owner];
    const bottom = Math.max(top - seamDepth, water);
    return top > bottom
      ? { owner, top, bottom, wet: Math.max(waterTop[a], waterTop[b]) }
      : null;
  };
  const sameSeam = (r: Seam, q: Seam) =>
    r.top === q.top &&
    r.wet === q.wet &&
    classOf(r.owner) === classOf(q.owner) &&
    sameTint(r.owner, q.owner);
  const seam = (r: Seam, corners: [number, number, number][]) => {
    writer.quad(
      corners,
      OPEN,
      r.top,
      r.wet,
      classOf(r.owner),
      FAR_FACE_KIND.seam,
      0,
      tintOf(r.owner),
    );
    writer.counts.seams += 1;
  };
  /** Runs of `between(n)` over `n` in `0..cells`, each handed to `emit`. */
  const runs = <T>(
    between: (n: number) => T | null,
    same: (r: T, q: T) => boolean,
    emit: (run: T, from: number, to: number) => void,
  ) => {
    let run: T | null = null;
    let from = 0;
    for (let n = 0; n < cells; n++) {
      const next = between(n);
      if (run && next && same(run, next)) continue;
      if (run) emit(run, from, n);
      run = next;
      from = n;
    }
    if (run) emit(run, from, cells);
  };
  for (const k of seamsX) {
    if (k >= groundCells) continue;
    const x = k * s;
    runs(
      (j) =>
        seamBetween(j * size + k - 1, j * size + k, [
          j * size + k,
          (j + 1) * size + k,
        ]),
      sameSeam,
      (r, from, to) =>
        seam(r, [
          [x, r.bottom, from * s],
          [x, r.top, from * s],
          [x, r.top, to * s],
          [x, r.bottom, to * s],
        ]),
    );
  }
  for (const k of seamsZ) {
    if (k >= groundCells) continue;
    const z = k * s;
    runs(
      (i) =>
        seamBetween((k - 1) * size + i, k * size + i, [
          k * size + i,
          k * size + i + 1,
        ]),
      sameSeam,
      (r, from, to) =>
        seam(r, [
          [from * s, r.bottom, z],
          [to * s, r.bottom, z],
          [to * s, r.top, z],
          [from * s, r.top, z],
        ]),
    );
  }

  // Bare tiles have no crown sides, seams or trunks to scan.
  if (!crowns) return writer.finish();

  // The canopy over each crowned cell: the highest crown within
  // CANOPY_SHADE_REACH blocks, the leaves whose shade a crown's own leaves
  // stand in. A dome's rim is low only for being the rim.
  const canopyTop = new Int16Array(size * size);
  const reach = Math.max(1, Math.round(CANOPY_SHADE_REACH / step));
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const at = j * size + i;
      if (crownTop[at] <= 0) continue;
      let highest = crownTop[at];
      const first = Math.max(0, i - reach);
      const last = Math.min(size - 1, i + reach);
      const end = Math.min(size - 1, j + reach);
      for (let nj = Math.max(0, j - reach); nj <= end; nj++) {
        const row = nj * size;
        for (let k = row + first; k <= row + last; k++) {
          highest = Math.max(highest, crownTop[k]);
        }
      }
      canopyTop[at] = highest;
    }
  }

  // Crowns: a box per crowned cell, sides only where it stands out past the
  // neighbouring crown (a neighbour outside the tile counts as open).
  const crownOf = (i: number, j: number): [number, number] | null => {
    if (!inside(i, j)) return null;
    const at = j * size + i;
    return crownTop[at] > 0 ? [crownBase[at], crownTop[at]] : null;
  };
  const crownFace = (
    at: number,
    corners: [number, number, number][],
    base: number,
    tip: number,
  ) => {
    writer.quad(
      corners,
      OPEN,
      roots[at],
      Math.max(tip, canopyTop[at]),
      treeClass + slot[at],
      FAR_FACE_KIND.crown,
      0,
      tintOf(at),
    );
    writer.counts.crowns += 1;
  };
  // Tops and undersides, a run of one crown's cells as one quad.
  const sameCrown = (a: number, b: number) =>
    crownTop[a] === crownTop[b] &&
    crownBase[a] === crownBase[b] &&
    slot[a] === slot[b] &&
    sameTint(a, b);
  for (let j = 0; j < cells; j++) {
    const z0 = j * s;
    const z1 = z0 + s;
    let i = 0;
    while (i < cells) {
      const at = j * size + i;
      if (crownTop[at] <= 0) {
        i += 1;
        continue;
      }
      let end = i;
      while (end + 1 < cells && sameCrown(at, j * size + end + 1)) end += 1;
      const x0 = i * s;
      const x1 = (end + 1) * s;
      const base = crownBase[at];
      const tip = crownTop[at];
      crownFace(
        at,
        [
          [x0, tip, z0],
          [x0, tip, z1],
          [x1, tip, z1],
          [x1, tip, z0],
        ],
        base,
        tip,
      );
      // The underside shows only to a viewer under the leaves, which only
      // the finest cells are near enough for.
      if (step <= 2) {
        crownFace(
          at,
          [
            [x1, base, z0],
            [x1, base, z1],
            [x0, base, z1],
            [x0, base, z0],
          ],
          base,
          tip,
        );
      }
      i = end + 1;
    }
  }
  for (let j = 0; j < cells; j++) {
    const z0 = j * s;
    const z1 = z0 + s;
    for (let i = 0; i < cells; i++) {
      const own = crownOf(i, j);
      if (!own) continue;
      const at = j * size + i;
      const [base, tip] = own;
      const x0 = i * s;
      const x1 = x0 + s;
      const sides: [
        number,
        number,
        (b: number, u: number) => [number, number, number][],
      ][] = [
        [
          i - 1,
          j,
          (b, u) => [
            [x0, b, z1],
            [x0, u, z1],
            [x0, u, z0],
            [x0, b, z0],
          ],
        ],
        [
          i + 1,
          j,
          (b, u) => [
            [x1, b, z0],
            [x1, u, z0],
            [x1, u, z1],
            [x1, b, z1],
          ],
        ],
        [
          i,
          j - 1,
          (b, u) => [
            [x0, b, z0],
            [x0, u, z0],
            [x1, u, z0],
            [x1, b, z0],
          ],
        ],
        [
          i,
          j + 1,
          (b, u) => [
            [x0, b, z1],
            [x1, b, z1],
            [x1, u, z1],
            [x0, u, z1],
          ],
        ],
      ];
      for (const [ni, nj, corners] of sides) {
        const other = crownOf(ni, nj);
        if (!other) {
          crownFace(at, corners(base, tip), base, tip);
          continue;
        }
        const [otherBase, otherTip] = other;
        if (otherBase > base) {
          crownFace(at, corners(base, Math.min(tip, otherBase)), base, tip);
        }
        if (otherTip < tip) {
          crownFace(at, corners(Math.max(base, otherTip), tip), base, tip);
        }
      }
    }
  }

  // Seams through the canopy: where a chunk line parts two crowned cells,
  // the height both crowns share has no side (neither stands out past the
  // other), and a crown the chunks cut there showed its inside. The tile's
  // far edges count: the last sample row is the next tile's first cell.
  type CrownSeam = { owner: number; base: number; tip: number };
  const crownSeamBetween = (a: number, b: number): CrownSeam | null => {
    if (crownTop[a] <= 0 || crownTop[b] <= 0) return null;
    const base = Math.max(crownBase[a], crownBase[b]);
    const tip = Math.min(crownTop[a], crownTop[b]);
    return tip > base ? { owner: a, base, tip } : null;
  };
  const sameCrownSeam = (r: CrownSeam, q: CrownSeam) =>
    r.base === q.base &&
    r.tip === q.tip &&
    slot[r.owner] === slot[q.owner] &&
    canopyTop[r.owner] === canopyTop[q.owner] &&
    sameTint(r.owner, q.owner);
  const crownSeam = (r: CrownSeam, corners: [number, number, number][]) => {
    writer.quad(
      corners,
      OPEN,
      roots[r.owner],
      Math.max(r.tip, canopyTop[r.owner]),
      treeClass + slot[r.owner],
      FAR_FACE_KIND.crownSeam,
      0,
      tintOf(r.owner),
    );
    writer.counts.seams += 1;
  };
  for (const k of seamsX) {
    const x = k * s;
    runs(
      (j) => crownSeamBetween(j * size + k - 1, j * size + k),
      sameCrownSeam,
      (r, from, to) =>
        crownSeam(r, [
          [x, r.base, from * s],
          [x, r.tip, from * s],
          [x, r.tip, to * s],
          [x, r.base, to * s],
        ]),
    );
  }
  for (const k of seamsZ) {
    const z = k * s;
    runs(
      (i) => crownSeamBetween((k - 1) * size + i, k * size + i),
      sameCrownSeam,
      (r, from, to) =>
        crownSeam(r, [
          [from * s, r.base, z],
          [to * s, r.base, z],
          [to * s, r.tip, z],
          [from * s, r.tip, z],
        ]),
    );
  }

  // Trunks, where crowns are near enough to tell a tree from a cloud of
  // leaves: a column of bark one block across from the ground up into the
  // crown, in the cell the tree stands in.
  if (step <= 2) {
    for (let j = 0; j < cells; j++) {
      const z0 = j * s;
      const z1 = z0 + 1;
      for (let i = 0; i < cells; i++) {
        const at = j * size + i;
        if (!trunk[at] || crownTop[at] <= 0) continue;
        const g = roots[at];
        const up = crownBase[at];
        if (up <= g) continue;
        const x0 = i * s;
        const x1 = x0 + 1;
        const bark = (corners: [number, number, number][]) => {
          writer.quad(
            corners,
            OPEN,
            g,
            up,
            treeClass + slot[at],
            FAR_FACE_KIND.trunk,
            0,
            tintOf(at),
          );
          writer.counts.crowns += 1;
        };
        bark([
          [x0, g, z1],
          [x0, up, z1],
          [x0, up, z0],
          [x0, g, z0],
        ]);
        bark([
          [x1, g, z0],
          [x1, up, z0],
          [x1, up, z1],
          [x1, g, z1],
        ]);
        bark([
          [x0, g, z0],
          [x0, up, z0],
          [x1, up, z0],
          [x1, g, z0],
        ]);
        bark([
          [x0, g, z1],
          [x1, g, z1],
          [x1, up, z1],
          [x0, up, z1],
        ]);
      }
    }
  }
  return writer.finish();
}

// A corner's low three bits are its x, y and z offsets. The order around
// each face is also used by the shader to find its owning chunk column.
const DETAIL_FACES = [
  [4, 6, 2, 0], // -X
  [1, 3, 7, 5], // +X
  [1, 5, 4, 0], // -Y
  [2, 6, 7, 3], // +Y
  [2, 3, 1, 0], // -Z
  [4, 5, 7, 6], // +Z
];

function detailFaceCount(records: Uint8Array) {
  let count = 0;
  for (let i = 7; i < records.length; i += 8) {
    for (let bits = records[i]; bits; bits &= bits - 1) count++;
  }
  return count;
}

function writeDetail(
  writer: QuadWriter,
  records: Uint8Array,
  lastClass: number,
) {
  // Translate the same eight corners for every record. The sampler
  // already culled shared faces, including across tile boundaries.
  const points = Array.from({ length: 8 }, (): [number, number, number] => [
    0, 0, 0,
  ]);
  const faces = DETAIL_FACES.map((indices) => indices.map((i) => points[i]));
  const data = new DataView(
    records.buffer,
    records.byteOffset,
    records.byteLength,
  );
  for (let at = 0; at < records.length; at += 8) {
    const x = data.getUint16(at, true);
    const y = data.getUint16(at + 2, true);
    const z = data.getUint16(at + 4, true);
    const cls = Math.min(records[at + 6], lastClass);
    const mask = records[at + 7];
    for (let i = 0; i < 8; i++) {
      points[i][0] = x + (i & 1);
      points[i][1] = y + ((i >> 1) & 1);
      points[i][2] = z + (i >> 2);
    }
    for (let side = 0; side < 6; side++) {
      if (!(mask & (1 << side))) continue;
      const kind =
        side === 2
          ? FAR_FACE_KIND.bottom
          : side === 3
            ? FAR_FACE_KIND.top
            : FAR_FACE_KIND.wall;
      writer.quad(
        faces[side],
        OPEN,
        y + 1,
        FAR_NO_WATER,
        cls,
        kind,
        0,
        NEUTRAL_TINT,
        1,
      );
    }
  }
}

/**
/**
 * Floating land of a tile as boxy slabs, as buildFarSkyArrays lays them out:
 * a top and an underside per cell (or, with `mergeSkyFaces`, per matching
 * run) that carries sky land, a full wall where the land ends, and steps
 * where two land cells' tops or bottoms differ.
 * Each step stops at the opposite face of its own slab. Neighbouring
 * samples can be at disjoint heights, especially on a coarse tile, and
 * then both sides are fully exposed with open air between them.
 * By default all faces wear `skyClass`. With `skyClasses`, the column
 * owning each face supplies its class, including across a tile edge.
 * Optional detail voxels can also stand alone in an otherwise empty tile.
 */
export function buildFarSkyMesh(input: FarMeshInput): FarMeshData | null {
  const { sky, size, step, skyClass, detailVoxels, mergeSkyFaces } = input;
  if (!sky && !detailVoxels?.length) return null;
  const lastClass = Math.max(0, input.classCount - 1);
  const cells = size - 1;
  // A merged edge must reproduce every cell boundary in packed positions.
  const merge = mergeSkyFaces && Number.isInteger(step) && cells * step <= 32767;
  // Long spans need only a few quads per row. Let QuadWriter double its
  // scratch on fragmented tiles instead of reserving every cell up front.
  const perRow = merge ? Math.min(8, cells * 2) : cells * 2;
  const writer = new QuadWriter(
    (sky ? cells * perRow : 0) +
      (detailVoxels ? detailFaceCount(detailVoxels) : 0),
    step,
  );
  if (detailVoxels?.length) writeDetail(writer, detailVoxels, lastClass);
  if (!sky) return writer.finish();
  const classes = input.skyClasses ? input.classes : null;
  const has = (i: number, j: number) => sky[(j * size + i) * 2] > 0;
  const topOf = (i: number, j: number) => Math.round(sky[(j * size + i) * 2]);
  const bottomOf = (i: number, j: number) =>
    Math.round(sky[(j * size + i) * 2 + 1]);
  const classOf = (i: number, j: number) =>
    classes ? Math.min(classes[j * size + i], lastClass) : skyClass;
  const s = step;
  const wall = (corners: [number, number, number][], i: number, j: number) =>
    writer.quad(
      corners,
      OPEN,
      topOf(i, j),
      FAR_NO_WATER,
      classOf(i, j),
      FAR_FACE_KIND.wall,
      0,
      NEUTRAL_TINT,
    );
  for (let j = 0; j < cells; j++) {
    const z0 = j * s;
    const z1 = z0 + s;
    let runEnd = 0;
    for (let i = 0; i < cells; i++) {
      const x0 = i * s;
      const x1 = x0 + s;
      const here = has(i, j);
      if (here && i >= runEnd) {
        const t = topOf(i, j);
        const b = bottomOf(i, j);
        const cls = classOf(i, j);
        // Every vertex shares the same class, tint and open occlusion.
        // UVs and cover choices use world position in the fragment shader.
        // The extra sample east of the last cell contributes walls only.
        let endX = x1;
        if (merge) {
          runEnd = i + 1;
          while (
            runEnd < cells &&
            has(runEnd, j) &&
            topOf(runEnd, j) === t &&
            bottomOf(runEnd, j) === b &&
            classOf(runEnd, j) === cls
          ) {
            runEnd++;
          }
          endX = runEnd * s;
        }
        writer.quad(
          [
            [x0, t, z0],
            [x0, t, z1],
            [endX, t, z1],
            [endX, t, z0],
          ],
          OPEN,
          t,
          FAR_NO_WATER,
          cls,
          FAR_FACE_KIND.top,
          0,
          NEUTRAL_TINT,
        );
        writer.quad(
          [
            [endX, b, z0],
            [endX, b, z1],
            [x0, b, z1],
            [x0, b, z0],
          ],
          OPEN,
          t,
          FAR_NO_WATER,
          cls,
          FAR_FACE_KIND.bottom,
          0,
          NEUTRAL_TINT,
        );
      }
      const east = has(i + 1, j);
      if (here !== east) {
        const [ci, cj] = here ? [i, j] : [i + 1, j];
        const b = bottomOf(ci, cj);
        const t = topOf(ci, cj);
        wall(
          here
            ? [
                [x1, b, z0],
                [x1, t, z0],
                [x1, t, z1],
                [x1, b, z1],
              ]
            : [
                [x1, b, z1],
                [x1, t, z1],
                [x1, t, z0],
                [x1, b, z0],
              ],
          ci,
          cj,
        );
      } else if (here) {
        const t0 = topOf(i, j);
        const t1 = topOf(i + 1, j);
        const b0 = bottomOf(i, j);
        const b1 = bottomOf(i + 1, j);
        if (t0 !== t1) {
          const [lo, hi, ci, faces] =
            t0 > t1
              ? [Math.max(t1, b0), t0, i, 1]
              : [Math.max(t0, b1), t1, i + 1, -1];
          wall(
            faces > 0
              ? [
                  [x1, lo, z0],
                  [x1, hi, z0],
                  [x1, hi, z1],
                  [x1, lo, z1],
                ]
              : [
                  [x1, lo, z1],
                  [x1, hi, z1],
                  [x1, hi, z0],
                  [x1, lo, z0],
                ],
            ci,
            j,
          );
        }
        // The underside steps too: the deeper cell's side shows between
        // the two bottoms, or a stepped underside opens into the hollow
        // island and out past its rim to the sky.
        if (b0 !== b1) {
          const [lo, hi, ci, faces] =
            b0 < b1
              ? [b0, Math.min(b1, t0), i, 1]
              : [b1, Math.min(b0, t1), i + 1, -1];
          wall(
            faces > 0
              ? [
                  [x1, lo, z0],
                  [x1, hi, z0],
                  [x1, hi, z1],
                  [x1, lo, z1],
                ]
              : [
                  [x1, lo, z1],
                  [x1, hi, z1],
                  [x1, hi, z0],
                  [x1, lo, z0],
                ],
            ci,
            j,
          );
        }
      }
      const south = has(i, j + 1);
      if (here !== south) {
        const [ci, cj] = here ? [i, j] : [i, j + 1];
        const b = bottomOf(ci, cj);
        const t = topOf(ci, cj);
        wall(
          here
            ? [
                [x0, b, z1],
                [x1, b, z1],
                [x1, t, z1],
                [x0, t, z1],
              ]
            : [
                [x0, t, z1],
                [x1, t, z1],
                [x1, b, z1],
                [x0, b, z1],
              ],
          ci,
          cj,
        );
      } else if (here) {
        const t0 = topOf(i, j);
        const t1 = topOf(i, j + 1);
        const b0 = bottomOf(i, j);
        const b1 = bottomOf(i, j + 1);
        if (t0 !== t1) {
          const [lo, hi, cj, faces] =
            t0 > t1
              ? [Math.max(t1, b0), t0, j, 1]
              : [Math.max(t0, b1), t1, j + 1, -1];
          wall(
            faces > 0
              ? [
                  [x0, lo, z1],
                  [x1, lo, z1],
                  [x1, hi, z1],
                  [x0, hi, z1],
                ]
              : [
                  [x0, hi, z1],
                  [x1, hi, z1],
                  [x1, lo, z1],
                  [x0, lo, z1],
                ],
            i,
            cj,
          );
        }
        if (b0 !== b1) {
          const [lo, hi, cj, faces] =
            b0 < b1
              ? [b0, Math.min(b1, t0), j, 1]
              : [b1, Math.min(b0, t1), j + 1, -1];
          wall(
            faces > 0
              ? [
                  [x0, lo, z1],
                  [x1, lo, z1],
                  [x1, hi, z1],
                  [x0, hi, z1],
                ]
              : [
                  [x0, hi, z1],
                  [x1, hi, z1],
                  [x1, lo, z1],
                  [x0, lo, z1],
                ],
            i,
            cj,
          );
        }
      }
    }
  }
  return writer.finish();
}
