/**
 * What can be seen from a small cube of space, by following every line of
 * sight out of it through the open cells of the world.
 *
 * The eye is somewhere in a cube round `centre`, `half` to each side. A
 * direction is kept as the ratios of its three axes, and all directions are
 * split into narrow cones: by the sign of each axis, by its longest axis and
 * into tiles over the other two. In each cone the cells are visited outwards,
 * layer by layer along the longest axis. A cell remembers the directions that
 * came into it, as an interval of each ratio; they go on through each of its
 * open faces, less those that miss the face from everywhere in the cube.
 * Where nothing is left the cell is out of sight, and so is everything only
 * reached through it.
 *
 * Every step errs to the open side: an interval is the hull of what came in,
 * and further out cells are taken together, two and then four a side, open
 * towards a neighbour if any part of the face between them is. So the answer
 * holds every cell a ray from the cube can reach, and some it cannot
 * (`sight-walk.test.ts` checks the first against rays).
 */

/** The answer is given in cells of this many blocks a side. */
export const SIGHT_CELL = 4;
const SIGHT_CELL_SHIFT = 2;

/** Cones are tiles of this many by this many over the two shorter axes. */
const TILES = 4;

/**
 * How far out, in blocks, cells of one and of two blocks a side are used.
 * Twice as far costs twice the visits in the open, for a few percent fewer
 * cells in the answer.
 */
const REACH_OF_LEVEL = [16, 48, Infinity];
const LEVELS = REACH_OF_LEVEL.length;

/** Stands in for the ratio to a distance of zero. */
const FAR = 1e6;

export type SightGrid = {
  /** The grid's lower corner, in blocks; it starts at y 0. */
  originX: number;
  originZ: number;
  /** Blocks on each axis. `width` and `depth` are multiples of 4, `height`
   * of 32. */
  width: number;
  height: number;
  depth: number;
  /** A bit per block, set where the block shuts out what is behind it.
   * Columns along y, x first and then z, `height / 32` words each, the
   * lowest block in the lowest bit. */
  solids: Uint32Array;
};

/** Words of one column of the answer. */
export function sightCellWords(height: number): number {
  return Math.ceil(height / (SIGHT_CELL * 32));
}

/** Words the whole answer takes: columns of cells along y, x first. */
export function sightCellsLength(
  grid: Pick<SightGrid, "width" | "height" | "depth">,
): number {
  return (
    (grid.width >> SIGHT_CELL_SHIFT) *
    (grid.depth >> SIGHT_CELL_SHIFT) *
    sightCellWords(grid.height)
  );
}

/** Whether the grid's block at (x, y, z), counted from its corner, is solid. */
function isSolidAt(grid: SightGrid, x: number, y: number, z: number) {
  return (
    ((grid.solids[(x * grid.depth + z) * (grid.height >> 5) + (y >> 5)] >>>
      (y & 31)) &
      1) ===
    1
  );
}

/** Every pair of bits of `word` as one, in the lower half. */
function pairs(word: number): number {
  let bits = (word | (word >>> 1)) & 0x55555555;
  bits = (bits | (bits >>> 1)) & 0x33333333;
  bits = (bits | (bits >>> 2)) & 0x0f0f0f0f;
  bits = (bits | (bits >>> 4)) & 0x00ff00ff;
  return (bits | (bits >>> 8)) & 0x0000ffff;
}

/** Per axis, direction and level: the distances of a cell's near side from
 * the eye's cube, and what adding the cell to an index means. */
type Ruler = {
  /** How many cells lie on this side of the eye, its own included. */
  count: number;
  /** From the cube's centre to the near side of cell 0, the first cell the
   * cube touches: 0 or less. */
  start: number;
  /** How many cells from there the cube touches. */
  touched: number;
  /** Blocks to a cell. */
  step: number;
  /** The nearest and the farthest cell n's near side can be from the eye. */
  low: Float64Array;
  high: Float64Array;
  /** One over each. */
  perLow: Float64Array;
  perHigh: Float64Array;
  /** The lowest block of cell n. */
  block: Int32Array;
};

export class SightWalk {
  private grid: SightGrid | null = null;
  /** Per level above the first, a bit per cell that holds a solid block. */
  private filled: Uint32Array[] = [];
  private rulers: Ruler[] = [];
  /** Cells a layer can be wide. */
  private stride = 0;
  /** The interval of each ratio (six numbers a cell) of two layers, and the
   * stamp of the layer that wrote them. */
  private hulls = [new Float64Array(0), new Float64Array(0)];
  private stamps = [new Int32Array(0), new Int32Array(0)];
  private stamp = 1;

  /** Takes a new grid, or the one it has after its blocks changed. */
  setGrid(grid: SightGrid) {
    this.grid = grid;
    this.filled = [grid.solids];
    for (let level = 1; level < LEVELS; level++) {
      this.filled.push(this.coarser(grid, this.filled[level - 1], level));
    }
    // A cone is at most as wide as it is deep, plus the cube's own width.
    let widest = 0;
    let from = 0;
    const extent = Math.max(grid.width, grid.height, grid.depth);
    for (let level = 0; level < LEVELS && from < extent; level++) {
      const to = Math.min(extent, REACH_OF_LEVEL[level]);
      widest = Math.max(widest, (to >> level) + 4);
      from = to;
    }
    if (widest > this.stride) {
      this.stride = widest;
      this.hulls = [0, 1].map(() => new Float64Array(widest * widest * 6));
      this.stamps = [0, 1].map(() => new Int32Array(widest * widest));
      this.stamp = 1;
    }
  }

  private coarser(grid: SightGrid, finer: Uint32Array, level: number) {
    const width = grid.width >> level;
    const depth = grid.depth >> level;
    const words = Math.ceil((grid.height >> level) / 32);
    const finerWords = Math.ceil((grid.height >> (level - 1)) / 32);
    const cells = new Uint32Array(width * depth * words);
    for (let x = 0; x < width; x++) {
      for (let z = 0; z < depth; z++) {
        const at = (x * depth + z) * words;
        const from = (2 * x * (2 * depth) + 2 * z) * finerWords;
        const beside = from + 2 * depth * finerWords;
        for (let w = 0; w < finerWords; w++) {
          const bits =
            finer[from + w] |
            finer[from + finerWords + w] |
            finer[beside + w] |
            finer[beside + finerWords + w];
          if (bits !== 0) cells[at + (w >> 1)] |= pairs(bits) << ((w & 1) * 16);
        }
      }
    }
    return cells;
  }

  /**
   * Marks in `out` (`sightCellsLength` words, cleared first) every cell a
   * line of sight reaches from within `half` of `centre`, a cell it ends at
   * included. Answers how many cells were visited, or -1 where there is no
   * answer: the eye's cube is not inside the grid, no block it touches is
   * open, or the walk would take more than `maxVisits`.
   */
  walk(
    centre: readonly [number, number, number],
    half: number,
    out: Uint32Array,
    maxVisits = Infinity,
  ): number {
    const { grid } = this;
    if (!grid) return -1;
    const eye = [centre[0] - grid.originX, centre[1], centre[2] - grid.originZ];
    const size = [grid.width, grid.height, grid.depth];
    for (let axis = 0; axis < 3; axis++) {
      if (eye[axis] - half < 0 || eye[axis] + half > size[axis]) return -1;
    }
    if (!this.isAnyOpenWithin(eye, half)) return -1;
    out.fill(0);
    this.layRulers(eye, half, size);
    let visits = 0;
    for (let main = 0; main < 3; main++) {
      for (let signs = 0; signs < 8; signs++) {
        for (let tile = 0; tile < TILES * TILES; tile++) {
          visits += this.followCone(main, signs, tile, half, out);
          if (visits > maxVisits) return -1;
        }
      }
    }
    return visits;
  }

  private isAnyOpenWithin(eye: number[], half: number) {
    const grid = this.grid as SightGrid;
    const low = eye.map((at) => Math.floor(at - half));
    const high = eye.map((at) => Math.ceil(at + half) - 1);
    for (let x = low[0]; x <= high[0]; x++) {
      for (let y = low[1]; y <= high[1]; y++) {
        for (let z = low[2]; z <= high[2]; z++) {
          if (!isSolidAt(grid, x, y, z)) return true;
        }
      }
    }
    return false;
  }

  /** The ruler of `axis`, looking up (1) or down (0) it, at `level`. */
  private rulerAt(axis: number, isUp: number, level: number) {
    return this.rulers[(axis * 2 + isUp) * LEVELS + level];
  }

  private layRulers(eye: number[], half: number, size: number[]) {
    this.rulers = [];
    for (let axis = 0; axis < 3; axis++) {
      for (let isUp = 0; isUp < 2; isUp++) {
        for (let level = 0; level < LEVELS; level++) {
          const step = 1 << level;
          // From the block at the cube's back: a ray may start in any of
          // the blocks the cube touches.
          const back = isUp
            ? Math.floor(eye[axis] - half)
            : Math.ceil(eye[axis] + half) - 1;
          const own = back >> level;
          const count = isUp ? (size[axis] >> level) - own : own + 1;
          const start = isUp
            ? own * step - eye[axis]
            : eye[axis] - (own + 1) * step;
          const ruler: Ruler = {
            count,
            start,
            touched: Math.ceil((half - start) / step),
            step,
            low: new Float64Array(count + 1),
            high: new Float64Array(count + 1),
            perLow: new Float64Array(count + 1),
            perHigh: new Float64Array(count + 1),
            block: new Int32Array(count + 1),
          };
          for (let n = 0; n <= count; n++) {
            const low = Math.max(0, start + n * step - half);
            const high = start + n * step + half;
            ruler.low[n] = low;
            ruler.high[n] = high;
            ruler.perLow[n] = low > 1 / FAR ? 1 / low : FAR;
            ruler.perHigh[n] = high > 1 / FAR ? 1 / high : FAR;
            ruler.block[n] = (isUp ? own + n : own - n) * step;
          }
          this.rulers.push(ruler);
        }
      }
    }
  }

  /**
   * Whether light passes between the cell whose lowest block is (x, y, z)
   * and its lower neighbour on `axis`: any two blocks that meet there are
   * both open. The axis' own coordinate is a multiple of the cell's size
   * above 0.
   */
  private isFaceOpen(
    axis: number,
    level: number,
    x: number,
    y: number,
    z: number,
  ): boolean {
    const grid = this.grid as SightGrid;
    const side = 1 << level;
    const { solids, depth } = grid;
    const words = grid.height >> 5;
    if (axis === 1) {
      for (let dx = 0; dx < side; dx++) {
        for (let dz = 0; dz < side; dz++) {
          if (
            !isSolidAt(grid, x + dx, y, z + dz) &&
            !isSolidAt(grid, x + dx, y - 1, z + dz)
          ) {
            return true;
          }
        }
      }
      return false;
    }
    const word = y >> 5;
    const bit = y & 31;
    const mask = (1 << side) - 1;
    const across = axis === 0 ? words : depth * words;
    const back = axis === 0 ? depth * words : words;
    let at = (x * depth + z) * words + word;
    for (let n = 0; n < side; n++, at += across) {
      if (((~(solids[at] | solids[at - back]) >>> bit) & mask) !== 0) {
        return true;
      }
    }
    return false;
  }

  private followCone(
    main: number,
    signs: number,
    tile: number,
    half: number,
    out: Uint32Array,
  ): number {
    const grid = this.grid as SightGrid;
    const { stride } = this;
    const words = grid.height >> 5;
    const cellDepth = grid.depth >> SIGHT_CELL_SHIFT;
    const cellWords = sightCellWords(grid.height);
    const mainUp = signs & 1;
    const secondUp = (signs >> 1) & 1;
    const thirdUp = (signs >> 2) & 1;
    // The two shorter axes, and which one is the height.
    const second = main === 0 ? 1 : 0;
    const third = main === 2 ? 1 : 2;

    // The cone: second over main in [fromA, toA], third over main in
    // [fromB, toB], and what that leaves for third over second.
    const column = tile % TILES;
    const row = (tile - column) / TILES;
    const fromA = row / TILES;
    const toA = (row + 1) / TILES;
    const fromB = column / TILES;
    const toB = (column + 1) / TILES;
    const fromC = fromB / toA;
    const toC = fromA > 0 ? toB / fromA : FAR;

    let visits = 0;
    let level = 0;
    let finer = 0;
    let index = 0;
    let previous = 0;
    for (;;) {
      const u = this.rulerAt(main, mainUp, level);
      const v = this.rulerAt(second, secondUp, level);
      const w = this.rulerAt(third, thirdUp, level);
      const { step } = u;
      const behind = this.hulls[previous];
      const behindStamps = this.stamps[previous];
      const here = this.hulls[1 - previous];
      const hereStamps = this.stamps[1 - previous];
      const last = this.stamp;
      const stamp = ++this.stamp;
      const isCoarser = level > finer;

      // One over the farthest and the nearest this layer's near and far
      // sides can be.
      const nearPerHigh = u.perHigh[index];
      const nearPerLow = u.perLow[index];
      const farPerHigh = u.perHigh[index + 1];
      const mainBlock = u.block[index];
      // The lowest block past the layer's near side, looking along it.
      const mainFace = mainUp ? mainBlock : mainBlock + step;

      const firstJ = Math.max(
        0,
        Math.floor((fromA * u.low[index] - half - v.start) / step),
      );
      const lastJ = Math.min(
        v.count - 1,
        Math.floor((toA * u.high[index + 1] + half - v.start) / step),
      );
      const firstK = Math.max(
        0,
        Math.floor((fromB * u.low[index] - half - w.start) / step),
      );
      const lastK = Math.min(
        w.count - 1,
        Math.floor((toB * u.high[index + 1] + half - w.start) / step),
      );

      let isAnyOpen = false;
      const isEyeLayer = level === 0 && index < u.touched;
      for (let j = firstJ; j <= lastJ; j++) {
        const secondBlock = v.block[j];
        const secondFace = secondUp ? secondBlock : secondBlock + step;
        // Second over main at the cell's near sides, and one over second.
        const lowA = v.low[j] * nearPerHigh;
        const highA = v.high[j + 1] * nearPerLow;
        const lowAFar = v.low[j] * farPerHigh;
        const highASide = v.high[j] * nearPerLow;
        const perHighFar = v.perHigh[j + 1];
        const perLowNear = v.perLow[j];
        const perHighNear = v.perHigh[j];
        for (let k = firstK; k <= lastK; k++) {
          const n = j * stride + k;
          const fromBehind =
            index > 0 && !isCoarser && behindStamps[n] === last;
          const fromSecond = j > 0 && hereStamps[n - stride] === stamp;
          const fromThird = k > 0 && hereStamps[n - 1] === stamp;
          const isEye = isEyeLayer && j < v.touched && k < w.touched;
          if (
            !fromBehind &&
            !fromSecond &&
            !fromThird &&
            !isEye &&
            !isCoarser
          ) {
            continue;
          }
          const thirdBlock = w.block[k];
          const x = main === 0 ? mainBlock : secondBlock;
          const y =
            main === 1 ? mainBlock : main === 0 ? secondBlock : thirdBlock;
          const z = main === 2 ? mainBlock : thirdBlock;

          let a0 = FAR;
          let a1 = -1;
          let b0 = FAR;
          let b1 = -1;
          let c0 = FAR;
          let c1 = -1;
          let isReached = false;
          let isOpen = false;
          // One block is open or it is not; a larger cell is as open as the
          // face it is entered through.
          const isShut = level === 0 && isSolidAt(grid, x, y, z);

          if (isEye) {
            a0 = fromA;
            a1 = toA;
            b0 = fromB;
            b1 = toB;
            c0 = fromC;
            c1 = toC;
            isReached = true;
            isOpen = !isShut;
          } else if (fromBehind) {
            const at = n * 6;
            const p0 = Math.max(behind[at], lowA);
            const p1 = Math.min(behind[at + 1], highA);
            const q0 = Math.max(behind[at + 2], w.low[k] * nearPerHigh);
            const q1 = Math.min(behind[at + 3], w.high[k + 1] * nearPerLow);
            const r0 = Math.max(behind[at + 4], w.low[k] * perHighFar);
            const r1 = Math.min(behind[at + 5], w.high[k + 1] * perLowNear);
            if (p0 <= p1 && q0 <= q1 && r0 <= r1) {
              isReached = true;
              if (
                level === 0
                  ? !isShut
                  : this.isFaceOpen(
                      main,
                      level,
                      main === 0 ? mainFace : x,
                      main === 1 ? mainFace : y,
                      main === 2 ? mainFace : z,
                    )
              ) {
                isOpen = true;
                a0 = p0;
                a1 = p1;
                b0 = q0;
                b1 = q1;
                c0 = r0;
                c1 = r1;
              }
            }
          } else if (isCoarser) {
            // The smaller cells of the layer behind that this one spans.
            const fv = this.rulerAt(second, secondUp, finer);
            const fw = this.rulerAt(third, thirdUp, finer);
            const ratio = step / fv.step;
            const firstFine =
              Math.round((v.start - fv.start) / fv.step) + j * ratio;
            const firstFineK =
              Math.round((w.start - fw.start) / fw.step) + k * ratio;
            for (let dj = 0; dj < ratio; dj++) {
              const fj = firstFine + dj;
              if (fj < 0) continue;
              for (let dk = 0; dk < ratio; dk++) {
                const fk = firstFineK + dk;
                if (fk < 0) continue;
                const m = fj * stride + fk;
                if (behindStamps[m] !== last) continue;
                const at = m * 6;
                const p0 = Math.max(behind[at], fv.low[fj] * nearPerHigh);
                const p1 = Math.min(
                  behind[at + 1],
                  fv.high[fj + 1] * nearPerLow,
                );
                const q0 = Math.max(behind[at + 2], fw.low[fk] * nearPerHigh);
                const q1 = Math.min(
                  behind[at + 3],
                  fw.high[fk + 1] * nearPerLow,
                );
                const r0 = Math.max(
                  behind[at + 4],
                  fw.low[fk] * fv.perHigh[fj + 1],
                );
                const r1 = Math.min(
                  behind[at + 5],
                  fw.high[fk + 1] * fv.perLow[fj],
                );
                if (p0 > p1 || q0 > q1 || r0 > r1) continue;
                isReached = true;
                const sb = fv.block[fj];
                const tb = fw.block[fk];
                if (
                  !this.isFaceOpen(
                    main,
                    finer,
                    main === 0 ? mainFace : sb,
                    main === 1 ? mainFace : main === 0 ? sb : tb,
                    main === 2 ? mainFace : tb,
                  )
                ) {
                  continue;
                }
                isOpen = true;
                a0 = Math.min(a0, p0);
                a1 = Math.max(a1, p1);
                b0 = Math.min(b0, q0);
                b1 = Math.max(b1, q1);
                c0 = Math.min(c0, r0);
                c1 = Math.max(c1, r1);
              }
            }
          }
          if (fromSecond) {
            const at = (n - stride) * 6;
            const p0 = Math.max(here[at], lowAFar);
            const p1 = Math.min(here[at + 1], highASide);
            const q0 = Math.max(here[at + 2], w.low[k] * farPerHigh);
            const q1 = Math.min(here[at + 3], w.high[k + 1] * nearPerLow);
            const r0 = Math.max(here[at + 4], w.low[k] * perHighNear);
            const r1 = Math.min(here[at + 5], w.high[k + 1] * perLowNear);
            if (p0 <= p1 && q0 <= q1 && r0 <= r1) {
              isReached = true;
              if (
                level === 0
                  ? !isShut
                  : this.isFaceOpen(
                      second,
                      level,
                      second === 0 ? secondFace : x,
                      second === 1 ? secondFace : y,
                      z,
                    )
              ) {
                isOpen = true;
                a0 = Math.min(a0, p0);
                a1 = Math.max(a1, p1);
                b0 = Math.min(b0, q0);
                b1 = Math.max(b1, q1);
                c0 = Math.min(c0, r0);
                c1 = Math.max(c1, r1);
              }
            }
          }
          if (fromThird) {
            const at = (n - 1) * 6;
            const p0 = Math.max(here[at], lowAFar);
            const p1 = Math.min(here[at + 1], highA);
            const q0 = Math.max(here[at + 2], w.low[k] * farPerHigh);
            const q1 = Math.min(here[at + 3], w.high[k] * nearPerLow);
            const r0 = Math.max(here[at + 4], w.low[k] * perHighFar);
            const r1 = Math.min(here[at + 5], w.high[k] * perLowNear);
            if (p0 <= p1 && q0 <= q1 && r0 <= r1) {
              isReached = true;
              const face = thirdUp ? thirdBlock : thirdBlock + step;
              if (
                level === 0
                  ? !isShut
                  : this.isFaceOpen(
                      third,
                      level,
                      x,
                      third === 1 ? face : y,
                      third === 2 ? face : z,
                    )
              ) {
                isOpen = true;
                a0 = Math.min(a0, p0);
                a1 = Math.max(a1, p1);
                b0 = Math.min(b0, q0);
                b1 = Math.max(b1, q1);
                c0 = Math.min(c0, r0);
                c1 = Math.max(c1, r1);
              }
            }
          }
          if (!isReached) continue;
          visits++;
          out[
            ((x >> SIGHT_CELL_SHIFT) * cellDepth + (z >> SIGHT_CELL_SHIFT)) *
              cellWords +
              (y >> 7)
          ] |= 1 << ((y >> SIGHT_CELL_SHIFT) & 31);
          if (!isOpen) continue;
          const at = n * 6;
          here[at] = a0;
          here[at + 1] = a1;
          here[at + 2] = b0;
          here[at + 3] = b1;
          here[at + 4] = c0;
          here[at + 5] = c1;
          hereStamps[n] = stamp;
          isAnyOpen = true;
        }
      }
      if (!isAnyOpen && !isEyeLayer) return visits;

      // On to the next layer, in larger cells once it is far enough out and
      // the plane between them is a plane between larger cells as well.
      previous = 1 - previous;
      finer = level;
      const next = mainUp ? mainBlock + step : mainBlock - 1;
      if (next < 0 || index + 1 >= u.count) return visits;
      const out_ = u.start + (index + 1) * step;
      while (
        level < LEVELS - 1 &&
        out_ >= REACH_OF_LEVEL[level] &&
        (mainUp ? next : next + 1) % (2 << level) === 0
      ) {
        level++;
      }
      const ruler = this.rulerAt(main, mainUp, level);
      index = Math.abs((next >> level) - (ruler.block[0] >> level));
    }
  }
}
