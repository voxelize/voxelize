import { Box3, Matrix4, PerspectiveCamera, Vector3 } from "three/webgpu";
import { describe, expect, it, vi } from "vitest";

import {
  CONNECTIVITY_FULL,
  isEyeInOpaqueVoxel,
  nearPlaneBox,
  nearPlaneReach,
  SectionVisibilityGraph,
} from "./section-visibility";

const CHUNK_SIZE = 16;
const MAX_HEIGHT = 64;
const SUB_CHUNKS = 4;

const pairBit = (a: number, b: number) => {
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  const offset = (lo * (2 * 6 - lo - 1)) / 2;
  return 1 << (offset + (hi - lo - 1));
};

const makeGraph = () =>
  new SectionVisibilityGraph({
    subChunks: SUB_CHUNKS,
    chunkSize: CHUNK_SIZE,
    maxHeight: MAX_HEIGHT,
  });

/**
 * A camera at `position` looking down +X with a wide FOV, so the whole strip
 * of chunks along +X sits inside the frustum.
 */
const walk = (
  graph: SectionVisibilityGraph,
  position: Vector3,
  fogFar = Infinity,
) => {
  const camera = new PerspectiveCamera(90, 1, 0.1, 10_000);
  camera.position.copy(position);
  camera.lookAt(position.x + 100, position.y, position.z);
  camera.updateMatrixWorld();
  const matrix = new Matrix4().multiplyMatrices(
    camera.projectionMatrix,
    camera.matrixWorldInverse,
  );
  graph.walk(position, matrix, fogFar);
};

describe("SectionVisibilityGraph", () => {
  it("hides the whole wedge behind a chunk with no node, even across open air", () => {
    // Three open rows along +X; chunk (2, 0) has no node. A walk never turns
    // back, so no path reaches (4, 0) around the gap: open terrain in plain
    // view is culled until the hole's own chunk arrives.
    const graph = makeGraph();
    for (let cx = 0; cx <= 4; cx++) {
      for (let cz = -1; cz <= 1; cz++) {
        if (cx === 2 && cz === 0) continue;
        graph.addChunk(cx, cz);
      }
    }
    walk(graph, new Vector3(8, 8, 8));
    expect(graph.isComplete).toBe(true);
    expect(graph.isSectionVisible(4, 0, 0)).toBe(false);
    expect(graph.isSectionVisible(3, 0, 0)).toBe(false);

    // A placeholder for the requested chunk (a node with no connectivity
    // yet) is walked through like air, so nothing behind a hole is hidden.
    graph.addChunk(2, 0);
    walk(graph, new Vector3(8, 8, 8));
    expect(graph.isSectionVisible(3, 0, 0)).toBe(true);
    expect(graph.isSectionVisible(4, 0, 0)).toBe(true);
  });

  it("keeps a placeholder open until the chunk's real connectivity lands", () => {
    const graph = makeGraph();
    for (let cx = 0; cx <= 3; cx++) graph.addChunk(cx, 0);
    walk(graph, new Vector3(8, 8, 8));
    expect(graph.isSectionVisible(3, 0, 0)).toBe(true);

    // Once meshed, a sealed section does occlude what is behind it.
    for (let level = 0; level < SUB_CHUNKS; level++) {
      graph.setConnectivity(1, 0, level, 0);
    }
    walk(graph, new Vector3(8, 8, 8));
    expect(graph.isSectionVisible(3, 0, 0)).toBe(false);
  });

  it("steps aside for frustum-only culling while suspended (a noclip eye in rock)", () => {
    const graph = makeGraph();
    for (let cx = 0; cx <= 4; cx++) {
      graph.addChunk(cx, 0);
      for (let level = 0; level < SUB_CHUNKS; level++)
        graph.setConnectivity(cx, 0, level, 0);
    }
    const camera = new PerspectiveCamera(90, 1, 0.1, 1000);
    for (const x of [8, 15.9, 16.1, 31.9, 32.1]) {
      camera.position.set(x, 8, 8);
      camera.lookAt(80, 8, 8);
      camera.updateMatrixWorld();
      const matrix = new Matrix4().multiplyMatrices(
        camera.projectionMatrix,
        camera.matrixWorldInverse,
      );
      graph.walk(camera.position, matrix, Infinity, true);
      expect(graph.isComplete).toBe(false);
      expect(graph.isSectionVisible(4, 0, 0)).toBe(true);
    }
    walk(graph, new Vector3(8, 8, 8));
    expect(graph.isComplete).toBe(true);
    expect(graph.isSectionVisible(4, 0, 0)).toBe(false);
  });
  it("matches the Rust pair-bit layout: all fifteen pairs fill 0x7FFF", () => {
    let all = 0;
    for (let a = 0; a < 6; a++) {
      for (let b = a + 1; b < 6; b++) {
        all |= pairBit(a, b);
      }
    }
    expect(all).toBe(CONNECTIVITY_FULL);
  });

  it("sees through open sections and stops at a sealed one", () => {
    const graph = makeGraph();
    for (let cx = 0; cx <= 4; cx++) graph.addChunk(cx, 0);

    // Seal every level of the column at cx=2.
    for (let level = 0; level < SUB_CHUNKS; level++) {
      graph.setConnectivity(2, 0, level, 0);
    }

    walk(graph, new Vector3(8, 8, 8));

    expect(graph.isComplete).toBe(true);
    expect(graph.isSectionVisible(1, 0, 0)).toBe(true);
    // The wall itself is reached (its near face is visible)...
    expect(graph.isSectionVisible(2, 0, 0)).toBe(true);
    // ...but nothing behind it is, not even as a shadow caster.
    expect(graph.isSectionVisible(3, 0, 0)).toBe(false);
    expect(graph.isSectionVisible(4, 0, 0)).toBe(false);
    expect(graph.isSectionReached(3, 0, 0)).toBe(false);
    expect(graph.isSectionReached(4, 0, 0)).toBe(false);
  });

  it("routes around a wall through connected sections", () => {
    const graph = makeGraph();
    for (let cx = 0; cx <= 4; cx++) graph.addChunk(cx, 0);

    // The wall at cx=2 is sealed at the camera's level but open above:
    // level 1 connects -X to +X, and the columns on both sides connect
    // vertically, so the walk can climb over.
    graph.setConnectivity(2, 0, 0, 0);
    graph.setConnectivity(2, 0, 1, pairBit(0, 1));

    walk(graph, new Vector3(8, 8, 8));

    expect(graph.isSectionVisible(3, 0, 1)).toBe(true);
    // Sodium's no-backtrack rule: the path over the wall traveled +Y, so it
    // may not turn back -Y behind it. Deliberate over-cull, matching Sodium.
    expect(graph.isSectionVisible(3, 0, 0)).toBe(false);
  });

  it("cannot pass through a section whose entry face does not connect", () => {
    const graph = makeGraph();
    for (let cx = 0; cx <= 3; cx++) graph.addChunk(cx, 0);

    // cx=2 level 0 connects only -Y to +Y: enterable from -X (it is adjacent
    // and reached), but its -X face pairs with nothing, so the walk cannot
    // continue to +X.
    graph.setConnectivity(2, 0, 0, pairBit(2, 3));
    // Seal the other levels of the wall column so nothing routes over it.
    for (let level = 1; level < SUB_CHUNKS; level++) {
      graph.setConnectivity(2, 0, level, 0);
    }

    walk(graph, new Vector3(8, 8, 8));

    expect(graph.isSectionVisible(2, 0, 0)).toBe(true);
    expect(graph.isSectionVisible(3, 0, 0)).toBe(false);
  });

  it("reports incomplete when the camera stands outside the graph", () => {
    const graph = makeGraph();
    graph.addChunk(5, 5);

    walk(graph, new Vector3(8, 8, 8));

    expect(graph.isComplete).toBe(false);
    expect(graph.isSectionVisible(5, 5, 0)).toBe(true);
  });

  it("fog-culls sections wholly past the far edge", () => {
    const graph = makeGraph();
    for (let cx = 0; cx <= 8; cx++) graph.addChunk(cx, 0);

    walk(graph, new Vector3(8, 8, 8), 40);

    expect(graph.isSectionVisible(2, 0, 0)).toBe(true);
    expect(graph.isSectionVisible(8, 0, 0)).toBe(false);
    // Fog prunes visibility, never the walk: the far section stays reached.
    expect(graph.isSectionReached(8, 0, 0)).toBe(true);
  });

  it("keeps sections visible after their chunk unloads mid-walk history", () => {
    const graph = makeGraph();
    for (let cx = 0; cx <= 2; cx++) graph.addChunk(cx, 0);
    walk(graph, new Vector3(8, 8, 8));

    graph.removeChunk(1, 0);

    // Unknown sections must never be claimed hidden.
    expect(graph.isSectionVisible(1, 0, 0)).toBe(true);
  });

  it("keeps columns on both sides of zero apart, and counts what unloads", () => {
    const graph = makeGraph();
    const columns: [number, number][] = [
      [-1, -1],
      [-1, 1],
      [1, -1],
      [-12, 7],
    ];
    for (const [cx, cz] of columns) graph.addChunk(cx, cz);
    expect(graph.sectionCount).toBe(columns.length * SUB_CHUNKS);

    graph.removeChunk(-1, 1);
    graph.removeChunk(-1, 1);
    expect(graph.sectionCount).toBe((columns.length - 1) * SUB_CHUNKS);

    // The camera's column is untouched by its neighbour's unload; a walk
    // from it completes and reaches its own sections.
    walk(graph, new Vector3(-8, 8, -8));
    expect(graph.isComplete).toBe(true);
    expect(graph.isSectionReached(-1, -1, 0)).toBe(true);

    graph.clear();
    expect(graph.sectionCount).toBe(0);
  });
});

describe("SectionVisibilityGraph, merging paths", () => {
  it("uses a later entry face when only that entry opens the exit", () => {
    const graph = makeGraph();
    graph.addChunk(0, 0);
    graph.addChunk(1, 0);
    graph.addChunk(0, 1);
    graph.addChunk(1, 1);
    graph.addChunk(2, 1);
    // +X then +Z reaches the junction first, entering through -Z. Only
    // the second path (+Z then +X) enters through the connected -X face.
    graph.setConnectivity(1, 1, 0, pairBit(0, 1));
    const eye = new Vector3(8, 8, 8);
    walk(graph, eye);
    expect(graph.isSectionVisible(2, 1, 0)).toBe(true);
    graph.removeChunk(0, 1);
    walk(graph, eye);
    expect(graph.isSectionReached(2, 1, 0)).toBe(false);
    graph.addChunk(0, 1);
    walk(graph, eye);
    expect(graph.isSectionReached(2, 1, 0)).toBe(true);
  });

  // Reference walk with the original requeue-on-widening rule. Coordinates
  // here are [cx, level, cz]. Look neighbors up by position independently
  // of the graph's links and check each face pair directly.
  const reference = (cells: Map<string, number>, start: number[]) => {
    const queue = [start];
    const seen = new Map([[start.join(), { traveled: 0, entries: 63 }]]);
    for (const pos of queue) {
      const state = seen.get(pos.join());
      const bits = cells.get(pos.join());
      if (!state || bits === undefined) throw new Error("Missing test cell");
      for (let face = 0; face < 6; face++) {
        const opposite = 1 << (face ^ 1);
        if (state.traveled & opposite) continue;
        let open = pos === start;
        for (let entry = 0; !open && entry < 6; entry++) {
          if (entry !== face && (state.entries & (1 << entry)) !== 0) {
            open = (bits & pairBit(entry, face)) !== 0;
          }
        }
        if (!open) continue;
        const next = pos.slice();
        next[face >> 1] += face & 1 ? 1 : -1;
        const key = next.join();
        if (!cells.has(key)) continue;
        const old = seen.get(key);
        const traveled = (old?.traveled ?? 0) | state.traveled | (1 << face);
        const entries = (old?.entries ?? 0) | opposite;
        if (old?.traveled === traveled && old.entries === entries) continue;
        seen.set(key, { traveled, entries });
        queue.push(next);
      }
    }
    return new Set(seen.keys());
  };

  it("matches requeueing across gaps, slopes and three-way merges", () => {
    let seed = 17;
    const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
    for (let trial = 0; trial < 12; trial++) {
      const graph = makeGraph();
      const cells = new Map<string, number>();
      const start = [(trial % 3) - 1, trial % SUB_CHUNKS, 1 - (trial % 3)];
      for (let cx = -4; cx <= 4; cx++) {
        for (let cz = -4; cz <= 4; cz++) {
          if ((cx !== start[0] || cz !== start[2]) && next() % 9 === 0) {
            continue;
          }
          for (let y = 0; y < SUB_CHUNKS; y++) {
            const roll = next() % 10;
            const bits =
              roll < 4 ? CONNECTIVITY_FULL : roll < 6 ? 0 : next() >>> 17;
            cells.set([cx, y, cz].join(), bits);
            graph.setConnectivity(cx, cz, y, bits);
          }
        }
      }
      const eye = new Vector3()
        .fromArray(start)
        .multiplyScalar(CHUNK_SIZE)
        .addScalar(CHUNK_SIZE / 2);
      walk(graph, eye, 32);
      const actual = new Set<string>();
      for (const key of cells.keys()) {
        const [x, y, z] = key.split(",").map(Number);
        if (graph.isSectionReached(x, z, y)) actual.add(key);
      }
      expect(actual).toEqual(reference(cells, start));
    }
  });
});

describe("noclip eye probe", () => {
  // A 3-wide wall of rock at voxel x = 5..7, everything else air.
  const isRock = (vx: number) => vx >= 5 && vx <= 7;
  const isOpaqueAt = (vx: number) => isRock(vx);

  it("measures the near plane's farthest corner", () => {
    // 90 deg vertical fov at 16:9 and near 0.1: half extents 0.1 x 0.178.
    const reach = nearPlaneReach(90, 16 / 9, 0.1);
    expect(reach).toBeCloseTo(0.1 * Math.sqrt(1 + 1 + (16 / 9) ** 2), 6);
  });

  it("boxes in exactly what lies between the eye and its near plane", () => {
    const camera = new PerspectiveCamera(100, 2.17, 0.1, 500);
    const reach = nearPlaneReach(100, 2.17, 0.1);
    const box = new Box3();
    let widest = 0;
    for (let turn = 0; turn < 64; turn++) {
      camera.position.set(4.7, 9.3, -7.2);
      camera.rotation.set(
        ((turn % 8) - 3.5) * 0.4,
        turn * 0.37,
        turn % 3 === 0 ? 0.2 : 0,
        "YXZ",
      );
      camera.updateMatrixWorld();
      nearPlaneBox(camera, box);
      const corners = [-1, 1].flatMap((x) =>
        [-1, 1].map((y) => new Vector3(x, y, -1).unproject(camera)),
      );
      const around = new Box3().setFromPoints([...corners, camera.position]);
      for (const side of ["min", "max"] as const) {
        for (const axis of ["x", "y", "z"] as const) {
          expect(box[side][axis]).toBeCloseTo(around[side][axis], 5);
        }
      }
      widest = Math.max(widest, box.max.x - 4.7, 4.7 - box.min.x);
    }
    // Never further than the farthest corner, and mostly well short of it.
    expect(widest).toBeLessThanOrEqual(reach + 1e-6);
    camera.rotation.set(0, 0, 0);
    camera.updateMatrixWorld();
    expect(nearPlaneBox(camera, box).max.x - 4.7).toBeLessThan(0.26);
  });

  it("calls an eye in open air clear, even a noclip one", () => {
    const reach = nearPlaneReach(90, 16 / 9, 0.1);
    expect(isEyeInOpaqueVoxel({ x: 2.5, y: 8, z: 8 }, reach, isOpaqueAt)).toBe(
      false,
    );
  });

  it("flags an eye inside rock", () => {
    const reach = nearPlaneReach(90, 16 / 9, 0.1);
    expect(isEyeInOpaqueVoxel({ x: 6.5, y: 8, z: 8 }, reach, isOpaqueAt)).toBe(
      true,
    );
  });

  it("flags an eye in air whose near plane clips into the wall", () => {
    const reach = nearPlaneReach(90, 16 / 9, 0.1);
    // 0.1 blocks from the wall face at x = 5: the near plane reaches in.
    expect(isEyeInOpaqueVoxel({ x: 4.9, y: 8, z: 8 }, reach, isOpaqueAt)).toBe(
      true,
    );
    // 0.5 blocks off it does not.
    expect(isEyeInOpaqueVoxel({ x: 4.5, y: 8, z: 8 }, reach, isOpaqueAt)).toBe(
      false,
    );
  });

  it("floors negative coordinates onto the right voxel", () => {
    const probed: number[] = [];
    isEyeInOpaqueVoxel({ x: -0.5, y: 0.5, z: 0.5 }, 0, (vx) => {
      probed.push(vx);
      return false;
    });
    expect(new Set(probed)).toEqual(new Set([-1]));
  });

  it("keeps culling behind a sealed wall for an unsuspended noclip walk", () => {
    const graph = makeGraph();
    for (let cx = 0; cx <= 4; cx++) graph.addChunk(cx, 0);
    for (let level = 0; level < SUB_CHUNKS; level++) {
      graph.setConnectivity(2, 0, level, 0);
    }
    // The eye is in open air (the probe says so), so the world passes
    // isSuspended = false even though the player is noclipping.
    walk(graph, new Vector3(8, 8, 8));
    expect(graph.isComplete).toBe(true);
    expect(graph.isSectionVisible(3, 0, 0)).toBe(false);
  });
});

describe("SectionVisibilityGraph, the kept walk", () => {
  const RADIUS = 5;
  /** A disc of chunks whose sections carry a repeatable mix of open, sealed
   * and partly open connectivity. */
  const fill = (graph: SectionVisibilityGraph, salt = 0) => {
    let seed = 12345 + salt;
    const next = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed;
    };
    for (let cx = -RADIUS; cx <= RADIUS; cx++) {
      for (let cz = -RADIUS; cz <= RADIUS; cz++) {
        graph.addChunk(cx, cz);
        for (let level = 0; level < SUB_CHUNKS; level++) {
          const roll = next() % 10;
          const connectivity =
            roll < 5 ? CONNECTIVITY_FULL : roll < 7 ? 0 : next() & 0x7fff;
          graph.setConnectivity(cx, cz, level, connectivity);
        }
      }
    }
  };
  const look = (
    graph: SectionVisibilityGraph,
    eye: Vector3,
    toward: Vector3,
    fogFar = Infinity,
    deferVisibility = false,
  ) => {
    const camera = new PerspectiveCamera(70, 1.6, 0.1, 10_000);
    camera.position.copy(eye);
    camera.lookAt(toward);
    camera.updateMatrixWorld();
    const matrix = new Matrix4().multiplyMatrices(
      camera.projectionMatrix,
      camera.matrixWorldInverse,
    );
    graph.walk(eye, matrix, fogFar, false, deferVisibility);
    return matrix;
  };
  const answers = (graph: SectionVisibilityGraph) => {
    const rows: string[] = [];
    for (let cx = -RADIUS; cx <= RADIUS; cx++) {
      for (let cz = -RADIUS; cz <= RADIUS; cz++) {
        let visible = 0;
        let reached = 0;
        for (let level = 0; level < SUB_CHUNKS; level++) {
          if (graph.isSectionVisible(cx, cz, level)) visible |= 1 << level;
          if (graph.isSectionReached(cx, cz, level)) reached |= 1 << level;
        }
        // The column's answer in one call is the levels' answers.
        expect(graph.columnMask(cx, cz, false)).toBe(visible);
        expect(graph.columnMask(cx, cz, true)).toBe(reached);
        rows.push(`${cx},${cz}:${visible}/${reached}`);
      }
    }
    return rows.join(" ");
  };
  /** The answers a graph gives that has never walked before. */
  const fresh = (
    eye: Vector3,
    toward: Vector3,
    fogFar = Infinity,
    edit?: (graph: SectionVisibilityGraph) => void,
  ) => {
    const graph = makeGraph();
    fill(graph);
    edit?.(graph);
    look(graph, eye, toward, fogFar);
    return answers(graph);
  };

  it("reuses only shadow-safe answers until the start or graph changes", () => {
    const graph = new SectionVisibilityGraph({
      subChunks: SUB_CHUNKS,
      chunkSize: CHUNK_SIZE,
      maxHeight: MAX_HEIGHT,
      reuseSectionVisibility: true,
    });
    fill(graph);
    const eye = new Vector3(8, 20, 8);
    const ahead = new Vector3(100, 20, 8);
    const back = new Vector3(-100, 20, 8);
    for (const [view, fog] of [
      [ahead, Infinity],
      [back, 25],
      [ahead, 50],
    ] as const) {
      look(graph, eye, view, fog, true);
      const mask = graph.columnMask(2, 0, true);
      expect(answers(graph)).toBe(fresh(eye, view, fog));
      expect(graph.columnMask(2, 0, true)).toBe(mask);
    }
    expect(graph.stats.walks).toBe(1);
    const edit = (g: SectionVisibilityGraph) => {
      for (let level = 0; level < SUB_CHUNKS; level++)
        g.setConnectivity(1, 0, level, 0);
    };
    edit(graph);
    look(graph, eye, ahead, Infinity, true);
    expect(answers(graph)).toBe(fresh(eye, ahead, Infinity, edit));
    expect(graph.columnMask(2, 0, true)).toBe(0);
    // The same graph can still be queried while a chunk is replaced.
    graph.removeChunk(2, 0);
    graph.setConnectivity(2, 0, 0, 0);
    expect(graph.columnMask(2, 0, true)).toBe(14);
    graph.setConnectivity(2, 0, 1, 0);
    expect(graph.columnMask(2, 0, true)).toBe(12);
    graph.addChunk(2, 0);
    look(graph, new Vector3(40, 20, 8), back);
    expect(graph.columnMask(2, 0, true) & 2).toBe(2);
    answers(graph);
    graph.clear();
    expect(graph.columnMask(2, 0, true)).toBe(15);
  });

  it("turning and moving inside a section reuses the walk and answers as a new one would", () => {
    const graph = makeGraph();
    fill(graph);
    const views: [Vector3, Vector3, number][] = [
      [new Vector3(8, 20, 8), new Vector3(100, 20, 8), Infinity],
      [new Vector3(8, 20, 8), new Vector3(-100, 30, 40), Infinity],
      [new Vector3(3, 17, 12), new Vector3(8, 200, 9), Infinity],
      [new Vector3(14, 30, 2), new Vector3(-50, 0, -80), 40],
      [new Vector3(8, 20, 8), new Vector3(100, 20, 8), 24],
    ];
    for (const [eye, toward, fogFar] of views) {
      look(graph, eye, toward, fogFar);
      expect(answers(graph)).toBe(fresh(eye, toward, fogFar));
    }
    expect(graph.stats.walks).toBe(1);
  });

  it("skips plane tests for reachability and runs them once on the first visible column", () => {
    const graph = makeGraph();
    for (let cx = -2; cx <= 2; cx++) graph.addChunk(cx, 0);
    const test = vi.spyOn(graph["frustum"].planes[0], "distanceToPoint");
    const eye = new Vector3(8, 8, 8);
    const east = new Vector3(100, 8, 8);
    const west = new Vector3(-100, 8, 8);
    look(graph, eye, east, Infinity, true);
    expect(graph.columnMask(2, 0, true)).toBe((1 << SUB_CHUNKS) - 1);
    expect(graph.isSectionReached(-2, 0, 0)).toBe(true);
    expect(test).not.toHaveBeenCalled();

    // A turn replaces the unqueried view, keeping the same traversal.
    look(graph, eye, west, Infinity, true);
    expect(graph.columnMask(2, 0, false)).toBe(0);
    const calls = test.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    expect(graph.isSectionVisible(-2, 0, 0)).toBe(true);
    expect(graph.stats.walks).toBe(1);
    expect(test).toHaveBeenCalledTimes(calls);
    look(graph, eye, east, Infinity, true);
    expect(graph.isSectionVisible(-2, 0, 0)).toBe(false);
    expect(graph.isSectionVisible(2, 0, 0)).toBe(true);
  });

  it("reports deferred stats for the original eye and drops unfinished views on reset", () => {
    const graph = makeGraph();
    const eager = makeGraph();
    for (const g of [graph, eager]) {
      for (let cx = 0; cx <= 4; cx++) g.addChunk(cx, 0);
    }
    const eye = new Vector3(8, 8, 8);
    const east = new Vector3(100, 8, 8);
    look(eager, eye, east, 25);
    const matrix = look(graph, eye, east, 25, true);
    eye.set(1000, 8, 8);
    matrix.identity();
    expect(graph.stats).toEqual(eager.stats);
    expect(answers(graph)).toBe(answers(eager));

    const start = new Vector3(8, 8, 8);
    look(graph, start, east, 25, true);
    look(graph, eye, east, 25, true);
    expect(graph.stats.visible).toBe(0);
    look(graph, start, east, 25, true);
    graph.walk(start, matrix, Infinity, true, true);
    expect(graph.stats.visible).toBe(0);
    expect(graph.isSectionVisible(4, 0, 0)).toBe(true);
    look(graph, start, east, 25, true);
    expect(graph.isSectionVisible(4, 0, 0)).toBe(false);
    look(graph, start, east, 25, true);
    graph.clear();
    expect(graph.stats.visible).toBe(0);
  });

  it("tests only the outer ring at radius 12 and completes the same count on demand", () => {
    const options = { chunkSize: 16, maxHeight: 512, subChunks: 16 };
    const eager = new SectionVisibilityGraph(options);
    const graph = new SectionVisibilityGraph({
      ...options,
      reuseSectionVisibility: true,
    });
    const disc: [number, number, boolean][] = [];
    for (let x = -12; x <= 12; x++) {
      for (let z = -12; z <= 12; z++) {
        const d2 = x * x + z * z;
        if (d2 > 12 * 12) continue;
        disc.push([x, z, d2 <= 10 * 10]);
        eager.addChunk(x, z);
        graph.addChunk(x, z);
      }
    }
    // With no fog every range test visits the first plane. The walk's
    // starting section is visible by definition, without a plane test.
    const eagerTests = vi.spyOn(eager["frustum"].planes[0], "distanceToPoint");
    const tests = vi.spyOn(graph["frustum"].planes[0], "distanceToPoint");
    const eye = new Vector3(8, 40, 8);
    const toward = new Vector3(-120, 42, 56);
    look(eager, eye, toward);
    look(graph, eye, toward, Infinity, true);
    expect(tests).not.toHaveBeenCalled();
    const masks = (g: SectionVisibilityGraph) =>
      disc.map(([x, z, shadowSafe]) => g.columnMask(x, z, shadowSafe));
    const expected = masks(eager);
    expect(masks(graph)).toEqual(expected);
    expect(masks(graph)).toEqual(expected);
    expect(eagerTests).toHaveBeenCalledTimes(441 * 16 - 1);
    expect(tests).toHaveBeenCalledTimes((441 - 317) * 16);
    expect(graph.stats).toEqual(eager.stats);
    expect(masks(graph)).toEqual(expected);
    expect(tests).toHaveBeenCalledTimes(441 * 16 - 1);
  });

  it("keeps partial views exact across turns, fog, edits and replaced columns", () => {
    const graph = new SectionVisibilityGraph({
      subChunks: SUB_CHUNKS,
      chunkSize: CHUNK_SIZE,
      maxHeight: MAX_HEIGHT,
      reuseSectionVisibility: true,
    });
    const eager = makeGraph();
    fill(graph);
    fill(eager);
    const eye = new Vector3(8, 20, 8);
    const check = () => {
      for (let x = -RADIUS; x <= RADIUS; x++) {
        for (const z of [-2, 0, 3]) {
          for (const reached of [false, true]) {
            expect(graph.columnMask(x, z, reached)).toBe(
              eager.columnMask(x, z, reached),
            );
          }
          expect(graph.isSectionVisible(x, z, 1)).toBe(
            eager.isSectionVisible(x, z, 1),
          );
        }
      }
    };
    for (const [x, fog] of [
      [100, Infinity],
      [-100, Infinity],
      [-100, 18],
    ]) {
      const toward = new Vector3(x, 20, 8);
      look(eager, eye, toward, fog);
      look(graph, eye, toward, fog, true).identity();
      check();
    }
    // Replace the camera's column between queries. Existing nodes keep
    // the old walk's answers, new nodes have no reach stamp, holes pass.
    for (const g of [graph, eager]) {
      g.removeChunk(0, 0);
      g.setConnectivity(0, 0, 1, 0);
      g.setConnectivity(-1, 0, 1, 0);
    }
    eye.set(-7, 17, 4);
    check();
    expect(graph.stats).toEqual(eager.stats);
    expect(graph.stats.walks).toBe(1);
    look(eager, eye, new Vector3(80, 12, 8));
    look(graph, eye, new Vector3(80, 12, 8), Infinity, true);
    check();
    expect(graph.stats).toEqual(eager.stats);
    expect(graph.stats.walks).toBe(2);
  });

  it("walks again from another section", () => {
    const graph = makeGraph();
    fill(graph);
    const steps: [Vector3, Vector3][] = [
      [new Vector3(8, 20, 8), new Vector3(100, 20, 8)],
      // Up a level, then across into the next chunk, then back.
      [new Vector3(8, 40, 8), new Vector3(100, 20, 8)],
      [new Vector3(24, 40, 8), new Vector3(100, 20, 8)],
      [new Vector3(8, 20, 8), new Vector3(100, 20, 8)],
    ];
    for (const [eye, toward] of steps) {
      look(graph, eye, toward);
      expect(answers(graph)).toBe(fresh(eye, toward));
    }
    expect(graph.stats.walks).toBe(4);
  });

  it("walks again when the graph changes, and only then", () => {
    const eye = new Vector3(8, 20, 8);
    const toward = new Vector3(100, 20, 8);
    const graph = makeGraph();
    fill(graph);
    look(graph, eye, toward);

    // A remesh that reports what the section already had changes nothing.
    graph.setConnectivity(3, 0, 1, CONNECTIVITY_FULL);
    graph.setConnectivity(3, 0, 1, CONNECTIVITY_FULL);
    look(graph, eye, toward);
    const walksBefore = graph.stats.walks;

    const edits: ((g: SectionVisibilityGraph) => void)[] = [
      (g) => g.setConnectivity(1, 0, 1, 0),
      (g) => g.removeChunk(2, 1),
      (g) => g.addChunk(RADIUS + 1, 0),
      (g) => g.setConnectivity(1, 0, 1, CONNECTIVITY_FULL),
    ];
    const applied: ((g: SectionVisibilityGraph) => void)[] = [];
    for (const edit of edits) {
      edit(graph);
      applied.push(edit);
      look(graph, eye, toward);
      // The extra column is outside the disc `answers` reads; the rest must
      // match a graph built the same way and walked once.
      expect(answers(graph)).toBe(
        fresh(eye, toward, Infinity, (g) => applied.forEach((e) => e(g))),
      );
    }
    expect(graph.stats.walks).toBe(walksBefore + edits.length);
  });

  it("starts over after a clear", () => {
    const graph = makeGraph();
    fill(graph);
    look(graph, new Vector3(8, 20, 8), new Vector3(100, 20, 8));
    graph.clear();
    fill(graph);
    look(graph, new Vector3(8, 20, 8), new Vector3(100, 20, 8));
    expect(answers(graph)).toBe(
      fresh(new Vector3(8, 20, 8), new Vector3(100, 20, 8)),
    );
  });

  it("a walk that could not start, or was suspended, leaves the next one right", () => {
    const eye = new Vector3(8, 20, 8);
    const toward = new Vector3(100, 20, 8);
    const graph = makeGraph();
    fill(graph);
    look(graph, eye, toward);
    // Outside the loaded disc: nothing is claimed hidden.
    look(graph, new Vector3(4000, 20, 8), toward);
    expect(graph.isComplete).toBe(false);
    expect(graph.columnMask(0, 0, false)).toBe((1 << SUB_CHUNKS) - 1);
    graph.walk(eye, new Matrix4(), Infinity, true);
    expect(graph.isComplete).toBe(false);
    look(graph, eye, toward);
    expect(graph.isComplete).toBe(true);
    expect(answers(graph)).toBe(fresh(eye, toward));
  });
});
