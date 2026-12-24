import { describe, expect, it } from "vitest";

import {
  SIGHT_CELL,
  sightCellsLength,
  sightCellWords,
  SightWalk,
  type SightGrid,
} from "./sight-walk";

/** The same numbers on every run. */
function dice(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function emptyGrid(
  width: number,
  height: number,
  depth: number,
  originX = 0,
  originZ = 0,
): SightGrid {
  const solids = new Uint32Array(width * depth * (height / 32));
  return { originX, originZ, width, height, depth, solids };
}

function wordOf(grid: SightGrid, x: number, y: number, z: number) {
  return (x * grid.depth + z) * (grid.height / 32) + (y >> 5);
}

function fill(grid: SightGrid, from: number[], to: number[], isSolid = true) {
  for (let x = from[0]; x <= to[0]; x++) {
    for (let y = from[1]; y <= to[1]; y++) {
      for (let z = from[2]; z <= to[2]; z++) {
        const at = wordOf(grid, x, y, z);
        if (isSolid) grid.solids[at] |= 1 << (y & 31);
        else grid.solids[at] &= ~(1 << (y & 31));
      }
    }
  }
}

function isSolid(grid: SightGrid, x: number, y: number, z: number) {
  return ((grid.solids[wordOf(grid, x, y, z)] >>> (y & 31)) & 1) === 1;
}

function isReached(
  grid: SightGrid,
  cells: Uint32Array,
  x: number,
  y: number,
  z: number,
) {
  const at =
    ((x >> 2) * (grid.depth / SIGHT_CELL) + (z >> 2)) *
      sightCellWords(grid.height) +
    (y >> 7);
  return ((cells[at] >>> ((y >> 2) & 31)) & 1) === 1;
}

/** Every block a ray passes, up to and with the first solid one. */
function followRay(
  grid: SightGrid,
  eye: number[],
  direction: number[],
  visit: (x: number, y: number, z: number) => void,
) {
  const size = [grid.width, grid.height, grid.depth];
  const at = eye.map(Math.floor);
  const step = direction.map((d) => (d > 0 ? 1 : -1));
  const per = direction.map((d) => Math.abs(1 / d));
  const next = eye.map(
    (e, axis) =>
      (direction[axis] > 0 ? at[axis] + 1 - e : e - at[axis]) * per[axis],
  );
  for (;;) {
    visit(at[0], at[1], at[2]);
    if (isSolid(grid, at[0], at[1], at[2])) return;
    const axis =
      next[0] < next[1] && next[0] < next[2] ? 0 : next[1] < next[2] ? 1 : 2;
    at[axis] += step[axis];
    next[axis] += per[axis];
    if (at[axis] < 0 || at[axis] >= size[axis]) return;
  }
}

function randomDirection(random: () => number) {
  for (;;) {
    const d = [random() * 2 - 1, random() * 2 - 1, random() * 2 - 1];
    const length = Math.hypot(d[0], d[1], d[2]);
    if (length > 0.05 && length <= 1) return d.map((v) => v / length);
  }
}

/** Rays from all over the eye's cube that end up in a cell not marked. */
function missedByRays(
  grid: SightGrid,
  centre: [number, number, number],
  half: number,
  cells: Uint32Array,
  random: () => number,
  rays: number,
) {
  const missed: string[] = [];
  for (let n = 0; n < rays; n++) {
    const eye = centre.map((c) => c + (random() * 2 - 1) * half);
    const direction = randomDirection(random);
    if (isSolid(grid, ...(eye.map(Math.floor) as [number, number, number]))) {
      continue;
    }
    followRay(grid, eye, direction, (x, y, z) => {
      if (!isReached(grid, cells, x, y, z)) {
        missed.push(
          `block ${x},${y},${z} from ${eye.map((v) => v.toFixed(3)).join(",")}`,
        );
      }
    });
  }
  return missed;
}

describe("SightWalk", () => {
  it("reaches every block a ray from the eye's cube does, in any world", () => {
    const random = dice(7);
    for (let world = 0; world < 24; world++) {
      const grid = emptyGrid(
        SIGHT_CELL * (8 + Math.floor(random() * 40)),
        32 * (1 + Math.floor(random() * 5)),
        SIGHT_CELL * (8 + Math.floor(random() * 40)),
      );
      // Scattered blocks, thin to thick, and a few slabs with holes.
      const share = [0.004, 0.02, 0.08, 0.3][world % 4];
      const { width, height, depth } = grid;
      for (let n = 0; n < width * height * depth * share; n++) {
        const x = Math.floor(random() * width);
        const y = Math.floor(random() * height);
        const z = Math.floor(random() * depth);
        fill(grid, [x, y, z], [x, y, z]);
      }
      for (let wall = 0; wall < 8; wall++) {
        const axis = Math.floor(random() * 3);
        const at = Math.floor(random() * [width, height, depth][axis]);
        const from = [0, 0, 0];
        const to = [width - 1, height - 1, depth - 1];
        from[axis] = to[axis] = at;
        fill(grid, from, to);
        for (let hole = 0; hole < 6; hole++) {
          const low = from.map((f, a) =>
            a === axis ? at : f + Math.floor(random() * (to[a] - 3)),
          );
          const high = low.map((l, a) =>
            a === axis ? at : l + Math.floor(random() * 3),
          );
          fill(grid, low, high, false);
        }
      }
      const walk = new SightWalk();
      const half = [0.25, 0.5, 1][world % 3];
      const centre = [width, height, depth].map(
        (side) =>
          (Math.floor((side * (0.2 + random() * 0.6)) / (2 * half)) + 0.5) *
          2 *
          half,
      ) as [number, number, number];
      fill(
        grid,
        centre.map((c) => Math.floor(c - half)),
        centre.map((c) => Math.ceil(c + half) - 1),
        false,
      );
      walk.setGrid(grid);
      const cells = new Uint32Array(sightCellsLength(grid));
      expect(walk.walk(centre, half, cells)).toBeGreaterThan(0);
      const missed = missedByRays(grid, centre, half, cells, random, 6000);
      expect(missed.slice(0, 3), `world ${world}`).toEqual([]);
    }
  });

  it("does not look through walls, floors or round two corners", () => {
    // Two rooms of 24 by 16 by 24 in a solid block, joined by a doorway.
    const grid = emptyGrid(96, 64, 64, -32, 16);
    fill(grid, [0, 0, 0], [95, 63, 63]);
    fill(grid, [8, 8, 8], [31, 23, 31], false);
    fill(grid, [40, 8, 8], [63, 23, 31], false);
    fill(grid, [32, 8, 28], [39, 11, 31], false);
    // A cellar right under the first room that nothing opens into.
    fill(grid, [8, 1, 8], [31, 6, 31], false);
    const walk = new SightWalk();
    walk.setGrid(grid);
    const cells = new Uint32Array(sightCellsLength(grid));
    // In line with the doorway, at the far side of the first room. The grid
    // starts at (-32, 0, 16).
    const eye: [number, number, number] = [-32 + 9.25, 10.25, 16 + 30.25];
    expect(walk.walk(eye, 0.25, cells)).toBeGreaterThan(0);
    expect(isReached(grid, cells, 30, 20, 10)).toBe(true);
    // Its own walls are hit, what is behind them is not.
    expect(isReached(grid, cells, 7, 12, 28)).toBe(true);
    expect(isReached(grid, cells, 3, 12, 28)).toBe(false);
    expect(isReached(grid, cells, 12, 3, 28)).toBe(false);
    // Of the second room only the strip in line with the doorway.
    expect(isReached(grid, cells, 63, 9, 30)).toBe(true);
    expect(isReached(grid, cells, 60, 12, 10)).toBe(false);
    expect(isReached(grid, cells, 60, 20, 30)).toBe(false);
    expect(isReached(grid, cells, 90, 40, 60)).toBe(false);
    // From beside the doorway nothing of it.
    eye[2] = 16 + 12.25;
    expect(walk.walk(eye, 0.25, cells)).toBeGreaterThan(0);
    expect(isReached(grid, cells, 30, 20, 10)).toBe(true);
    expect(isReached(grid, cells, 41, 9, 30)).toBe(false);
  });

  it("answers nothing where the eye's cube is outside or it would take too long", () => {
    const grid = emptyGrid(64, 32, 64);
    const walk = new SightWalk();
    const cells = new Uint32Array(sightCellsLength(grid));
    expect(walk.walk([8.25, 8.25, 8.25], 0.25, cells)).toBe(-1);
    walk.setGrid(grid);
    expect(walk.walk([8.25, 40.25, 8.25], 0.25, cells)).toBe(-1);
    expect(walk.walk([-0.1, 8.25, 8.25], 0.25, cells)).toBe(-1);
    expect(walk.walk([8.25, 8.25, 8.25], 0.25, cells, 100)).toBe(-1);
    fill(grid, [20, 20, 20], [20, 20, 20]);
    walk.setGrid(grid);
    expect(walk.walk([20.25, 20.25, 20.25], 0.25, cells)).toBe(-1);
    // A wider cube only partly in the block still has an answer.
    expect(walk.walk([21, 21, 21], 1, cells)).toBeGreaterThan(0);
    fill(grid, [20, 20, 20], [20, 20, 20], false);
    walk.setGrid(grid);
    const visits = walk.walk([8.25, 8.25, 8.25], 0.25, cells);
    expect(visits).toBeGreaterThan(1000);
    // Open air: everything is in sight.
    expect(cells.every((word) => word === 0xff)).toBe(true);
  });
});
