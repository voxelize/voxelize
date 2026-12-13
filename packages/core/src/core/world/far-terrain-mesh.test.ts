import { describe, expect, it } from "vitest";

import {
  buildFarLandMesh,
  buildFarSkyMesh,
  FAR_FACE_KIND,
  FAR_NO_WATER,
  FAR_POSITION_SIZE,
  FAR_QUAD_CORNERS,
  FAR_QUAD_VERTICES,
  farHash,
  farSeamDepth,
  FarMeshData,
  FarMeshInput,
} from "./far-terrain-mesh";

const TREE_CLASS = 3;

/** A canopy over `size`² cells, `crown(i, j)` giving `[top, bottom, cover, kind]` or null. */
const canopyOf = (
  size: number,
  crown: (i: number, j: number) => [number, number, number, number] | null,
) => {
  const canopy = new Uint8Array(size * size * 4);
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const cell = crown(i, j);
      if (cell) canopy.set(cell, (j * size + i) * 4);
    }
  }
  return canopy;
};

const inputOf = (
  size: number,
  height: (i: number, j: number) => number,
  overrides: Partial<FarMeshInput> = {},
): FarMeshInput => {
  const heights = new Uint16Array(size * size);
  const classes = new Uint8Array(size * size);
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) heights[j * size + i] = height(i, j);
  }
  return {
    originX: 64,
    originZ: -32,
    step: 4,
    size,
    heights,
    classes,
    tints: null,
    sky: null,
    canopy: null,
    classCount: TREE_CLASS,
    treeClass: TREE_CLASS,
    skyClass: 0,
    waterSurface: null,
    ...overrides,
  };
};

const must = <T>(value: T | null | undefined): T => {
  if (value === null || value === undefined)
    throw new Error("expected a value");
  return value;
};

type Quad = {
  corners: [number, number, number][];
  ground: number;
  top: number;
  cls: number;
  kind: number;
  occlusion: number[];
};

/** Each corner's first vertex among a quad's six. */
const firstOfCorner = [0, 1, 2, 3].map((k) =>
  (FAR_QUAD_CORNERS as readonly number[]).indexOf(k),
);

const quadsOf = (mesh: FarMeshData): Quad[] => {
  const quads: Quad[] = [];
  for (let q = 0; q < mesh.quads; q++) {
    const corners: [number, number, number][] = [];
    const occlusion: number[] = [];
    for (let k = 0; k < 4; k++) {
      const v = q * FAR_QUAD_VERTICES + firstOfCorner[k];
      corners.push([
        mesh.position[v * FAR_POSITION_SIZE],
        mesh.position[v * FAR_POSITION_SIZE + 1],
        mesh.position[v * FAR_POSITION_SIZE + 2],
      ]);
      occlusion.push(mesh.material[v * 4 + 2]);
    }
    const v = q * FAR_QUAD_VERTICES;
    quads.push({
      corners,
      ground: mesh.column[v * 2],
      top: mesh.column[v * 2 + 1],
      cls: mesh.material[v * 4],
      kind: mesh.material[v * 4 + 1],
      occlusion,
    });
  }
  return quads;
};

const isFlat = (q: Quad) => q.corners.every(([, y]) => y === q.corners[0][1]);
const tops = (mesh: FarMeshData) =>
  quadsOf(mesh).filter((q) => isFlat(q) && q.kind !== FAR_FACE_KIND.wall);
const walls = (mesh: FarMeshData) =>
  quadsOf(mesh).filter((q) => q.kind === FAR_FACE_KIND.wall);

describe("buildFarLandMesh", () => {
  it("draws one top per cell at its sample's height, rounded to a whole block", () => {
    const mesh = must(
      buildFarLandMesh(inputOf(3, (i, j) => 100.4 + i + 10 * j)),
    );
    const flat = tops(mesh);
    expect(flat).toHaveLength(4);
    const ys = flat.map((q) => q.corners[0][1]).sort((a, b) => a - b);
    expect(ys).toEqual([100, 101, 110, 111]);
    // Cell (1, 1) spans one step from the tile origin's second sample.
    const cell = flat.find((q) => q.corners[0][1] === 111);
    const xs = new Set(must(cell).corners.map(([x]) => x));
    const zs = new Set(must(cell).corners.map(([, , z]) => z));
    expect(xs).toEqual(new Set([4, 8]));
    expect(zs).toEqual(new Set([4, 8]));
  });

  it("walls a step from the lower top up, for the higher column", () => {
    // West cells at 100, east cells at 92: one riser 8 blocks tall.
    const input = inputOf(3, (i) => (i === 0 ? 100 : 92));
    input.classes = Uint8Array.from([1, 2, 2, 1, 2, 2, 1, 2, 2]);
    const risers = walls(must(buildFarLandMesh(input))).filter((q) =>
      q.corners.every(([x]) => x === 4),
    );
    // The same step along the whole line is one quad.
    expect(risers).toHaveLength(1);
    expect(new Set(risers[0].corners.map(([, , z]) => z))).toEqual(
      new Set([0, 8]),
    );
    for (const riser of risers) {
      const ys = riser.corners.map(([, y]) => y);
      expect(Math.min(...ys)).toBe(92);
      expect(Math.max(...ys)).toBe(100);
      // Painted as the west column: its ground and class, no water over it.
      expect([riser.ground, riser.top, riser.cls]).toEqual([
        100,
        FAR_NO_WATER,
        1,
      ]);
    }
  });

  it("skirts every tile edge down past anything a coarser neighbour leaves open", () => {
    const mesh = must(buildFarLandMesh(inputOf(3, () => 90)));
    const skirts = walls(mesh);
    // Two cells along each of four edges, nothing else steps.
    expect(skirts).toHaveLength(8);
    for (const skirt of skirts) {
      const ys = skirt.corners.map(([, y]) => y);
      expect(Math.max(...ys)).toBe(90);
      expect(Math.min(...ys)).toBeLessThanOrEqual(90 - 3 * 4);
    }
  });

  it("darkens a top's corners beside a higher column, as the chunk mesher does", () => {
    const mesh = must(
      buildFarLandMesh(inputOf(3, (i) => (i === 2 ? 120 : 100))),
    );
    const flat = tops(mesh).filter((q) => q.corners[0][1] === 100);
    // Cell (1, j) borders the tall shared column on its +x side.
    const beside = flat.filter((q) => q.corners.some(([x]) => x === 8));
    for (const quad of beside) {
      const open = quad.corners.map(([x], k) => [x, quad.occlusion[k]]);
      for (const [x, occlusion] of open) {
        if (x === 8) expect(occlusion).toBeLessThan(255);
        else expect(occlusion).toBe(255);
      }
    }
    // Spread over a 4-block cell, a quarter of a block's darkening.
    expect(Math.min(...beside.flatMap((q) => q.occlusion))).toBeGreaterThan(
      200,
    );
  });

  it("stands the canopy's crowns on their trunks, in their species' class, over shaded ground", () => {
    // One crown of species 1 three cells round its trunk at cell (4, 4):
    // leaves from 6 to 16 blocks over the ground.
    const canopy = canopyOf(9, (i, j) =>
      Math.hypot(i - 4, j - 4) <= 3
        ? [16, 6, 255, i === 4 && j === 4 ? 0x81 : 1]
        : null,
    );
    const quads = quadsOf(
      must(buildFarLandMesh(inputOf(9, () => 80, { step: 2, canopy }))),
    );
    const crownFaces = quads.filter((q) => q.kind === FAR_FACE_KIND.crown);
    expect(crownFaces.length).toBeGreaterThan(0);
    for (const face of crownFaces) expect(face.cls).toBe(TREE_CLASS + 1);
    const crownTops = crownFaces.filter(
      (q) => isFlat(q) && q.corners[0][1] === q.top,
    );
    expect(new Set(crownTops.map((q) => q.corners[0][1]))).toEqual(
      new Set([96]),
    );
    // A crown's cells merge into runs: fewer tops than its 29 cells.
    expect(crownTops.length).toBeLessThan(29);
    const undersides = crownFaces.filter(
      (q) => isFlat(q) && q.corners[0][1] < q.top,
    );
    expect(new Set(undersides.map((q) => q.corners[0][1]))).toEqual(
      new Set([86]),
    );
    expect(crownFaces.some((q) => !isFlat(q))).toBe(true);
    // One trunk, a block across, bark from the ground up into the leaves.
    const trunks = quads.filter((q) => q.kind === FAR_FACE_KIND.trunk);
    expect(trunks).toHaveLength(4);
    for (const trunk of trunks) {
      expect(trunk.cls).toBe(TREE_CLASS + 1);
      const ys = trunk.corners.map(([, y]) => y);
      expect([Math.min(...ys), Math.max(...ys)]).toEqual([80, 86]);
      for (const axis of [0, 2]) {
        const values = trunk.corners.map((corner) => corner[axis]);
        expect(Math.max(...values) - Math.min(...values)).toBeLessThanOrEqual(
          1,
        );
      }
    }
    // The ground goes on under the crown, in its shade.
    const shaded = quads.filter(
      (q) =>
        q.kind === FAR_FACE_KIND.top && q.occlusion.every((ao) => ao < 200),
    );
    expect(shaded.length).toBeGreaterThan(0);
    // No canopy, no crowns.
    expect(
      quadsOf(must(buildFarLandMesh(inputOf(9, () => 80, { step: 2 })))).some(
        (q) => q.kind !== FAR_FACE_KIND.top && q.kind !== FAR_FACE_KIND.wall,
      ),
    ).toBe(false);
  });

  it("anchors crowns, seams and trunks to floating land without changing the ground", () => {
    const sky = new Uint16Array(4 * 4 * 2);
    // The two adjoining cells span a chunk line at local x = 4.
    sky.set([200, 180, 200, 180], (4 + 1) * 2);
    const input = inputOf(4, () => 43, {
      step: 2,
      seamEvery: 4,
      sky,
      skyCanopy: true,
      canopy: canopyOf(4, () => [12, 7, 255, 0x81]),
    });
    const quads = quadsOf(must(buildFarLandMesh(input)));
    const trees = (q: Quad) =>
      q.kind === FAR_FACE_KIND.crown ||
      q.kind === FAR_FACE_KIND.crownSeam ||
      q.kind === FAR_FACE_KIND.trunk;
    expect(quads.filter((q) => !trees(q))).toEqual(
      quadsOf(must(buildFarLandMesh({ ...input, canopy: null }))),
    );
    expect(quads.filter((q) => q.kind === FAR_FACE_KIND.trunk)).toHaveLength(8);
    expect(
      quads.filter((q) => q.kind === FAR_FACE_KIND.crownSeam),
    ).toHaveLength(1);
    for (const q of quads.filter(trees)) {
      expect(q.ground).toBe(200);
      expect(q.cls).toBe(TREE_CLASS + 1);
      const trunk = q.kind === FAR_FACE_KIND.trunk;
      expect(q.top).toBe(trunk ? 207 : 212);
      const ys = q.corners.map(([, y]) => y);
      expect(Math.min(...ys)).toBeGreaterThanOrEqual(trunk ? 200 : 207);
      expect(Math.max(...ys)).toBeLessThanOrEqual(trunk ? 207 : 212);
    }
    // A submerged terrain bed must not cull trees on the islands above it.
    const wet = buildFarLandMesh({ ...input, waterSurface: 80 });
    expect(quadsOf(must(wet)).filter(trees)).toEqual(quads.filter(trees));
    expect(
      buildFarLandMesh({ ...input, sky: null, waterSurface: 80 }),
    ).toBeNull();
  });

  it("builds only trees in the land pass for a world of floating slabs", () => {
    const sky = new Uint16Array(4 * 4 * 2);
    sky.set([200, 180, 200, 180], 10);
    const input = inputOf(4, (i, j) => 260 + i + j, {
      step: 2,
      seamEvery: 4,
      sky,
      floatingOnly: true,
      // These would produce ground quads, water, risers and skirts.
      smooth: [1],
      waterSurface: 250,
      waterTops: new Uint16Array(16).fill(270),
      afloat: new Uint8Array(16).fill(1),
      canopy: canopyOf(4, () => [12, 7, 255, 0x80]),
    });
    const mesh = must(buildFarLandMesh(input));
    expect(mesh.counts.crowns).toBeGreaterThan(0);
    expect(mesh.counts.seams).toBe(1);
    expect(mesh.counts.crowns + mesh.counts.seams).toBe(mesh.quads);
    expect([mesh.minY, mesh.maxY]).toEqual([200, 212]);
    expect(buildFarLandMesh({ ...input, sky: null })).toBeNull();
    expect(buildFarLandMesh({ ...input, sky: new Uint16Array(32) })).toBeNull();
    expect(buildFarLandMesh({ ...input, canopy: null })).toBeNull();
    expect(buildFarSkyMesh(input)).toEqual(
      buildFarSkyMesh({ ...input, floatingOnly: false }),
    );
  });

  it("keeps trees on the terrain by default even under floating land", () => {
    const input = inputOf(3, () => 75, {
      step: 2,
      canopy: canopyOf(3, () => [10, 3, 255, 0x80]),
    });
    const sky = new Uint16Array(3 * 3 * 2);
    sky.set([200, 180]);
    const plain = must(buildFarLandMesh(input));
    expect(buildFarLandMesh({ ...input, sky })).toEqual(plain);
    expect(buildFarLandMesh({ ...input, sky, skyCanopy: false })).toEqual(
      plain,
    );
    const trunks = quadsOf(plain).filter((q) => q.kind === FAR_FACE_KIND.trunk);
    expect(trunks).toHaveLength(16);
    expect(trunks.every((q) => q.ground === 75)).toBe(true);
  });

  it("keeps a crown in a cell trees cover only partly at that share", () => {
    const crowned = (cover: number) => {
      const canopy = canopyOf(33, () => [14, 9, cover, 0]);
      const mesh = must(
        buildFarLandMesh(inputOf(33, () => 80, { step: 16, canopy })),
      );
      return quadsOf(mesh)
        .filter(
          (q) =>
            q.kind === FAR_FACE_KIND.crown &&
            isFlat(q) &&
            q.corners[0][1] === q.top,
        )
        .reduce((cells, q) => {
          const xs = q.corners.map(([x]) => x);
          return cells + (Math.max(...xs) - Math.min(...xs)) / 16;
        }, 0);
    };
    expect(crowned(255)).toBe(32 * 32);
    const half = crowned(128) / (32 * 32);
    expect(half).toBeGreaterThan(0.4);
    expect(half).toBeLessThan(0.6);
    expect(crowned(0)).toBe(0);
  });

  it("builds nothing the far water plane hides", () => {
    // A sea floor at 60 under a plane at 86.875, rising to a shore at 90.
    const input = inputOf(5, (i) => (i < 3 ? 60 : 90), {
      waterSurface: 86.875,
    });
    const quads = quadsOf(must(buildFarLandMesh(input)));
    for (const quad of quads) {
      for (const [, y] of quad.corners) expect(y).toBeGreaterThanOrEqual(86);
    }
    // The shore's riser starts at the water, not the sea floor.
    const riser = quads.find(
      (q) =>
        q.kind === FAR_FACE_KIND.wall && q.corners.every(([x]) => x === 12),
    );
    expect(Math.min(...must(riser).corners.map(([, y]) => y))).toBe(86);
    // A tile wholly under water builds nothing.
    expect(
      buildFarLandMesh(inputOf(3, () => 50, { waterSurface: 86.875 })),
    ).toBeNull();
  });

  it("builds the floor under the plane as deep as it is asked to, with the trees that wade there", () => {
    // A sea floor at 60 and a shoal at 80 under a plane at 86.875.
    const canopy = canopyOf(5, () => [12, 5, 255, 0]);
    const input = inputOf(5, (i) => (i < 2 ? 60 : 80), {
      waterSurface: 86.875,
      submergedDepth: 16,
      canopy,
    });
    const quads = quadsOf(must(buildFarLandMesh(input)));
    // The shoal is built, ten blocks under; the deep floor, 26 under, is not.
    const flat = quads.filter((q) => q.kind === FAR_FACE_KIND.top);
    expect(new Set(flat.map((q) => q.corners[0][1]))).toEqual(new Set([80]));
    // Its riser stops at the depth asked for.
    for (const quad of quads) {
      for (const [, y] of quad.corners) expect(y).toBeGreaterThanOrEqual(70);
    }
    // A tree wading on the shoal keeps its crown; none stands on the deep
    // floor, which is not built.
    const crowns = quads.filter((q) => q.kind === FAR_FACE_KIND.crown);
    expect(crowns.length).toBeGreaterThan(0);
    for (const crown of crowns) expect(crown.ground).toBe(80);
  });

  describe("fresh water over its bed", () => {
    // A pond 3 cells wide in the middle of a 5-cell tile: bed at 80 under
    // water whose top is 86, banks at 88.
    const isPond = (i: number, j: number) =>
      i >= 1 && i <= 3 && j >= 1 && j <= 3;
    const waterTops = new Uint16Array(36);
    const afloat = new Uint8Array(36);
    for (let j = 0; j < 6; j++) {
      for (let i = 0; i < 6; i++) {
        if (isPond(i, j)) waterTops[j * 6 + i] = 86;
      }
    }
    afloat[2 * 6 + 2] = 2;
    afloat[2 * 6 + 3] = 2;
    const pond = () =>
      quadsOf(
        must(
          buildFarLandMesh(
            inputOf(6, (i, j) => (isPond(i, j) ? 80 : 88), {
              waterTops,
              afloat,
            }),
          ),
        ),
      );

    it("builds the bed and tells its faces the water over them", () => {
      const quads = pond();
      const beds = quads.filter(
        (q) => q.kind === FAR_FACE_KIND.top && q.corners[0][1] === 80,
      );
      expect(beds.length).toBeGreaterThan(0);
      for (const bed of beds) expect(bed.top).toBe(86);
      // Dry tops carry none.
      for (const top of quads.filter(
        (q) => q.kind === FAR_FACE_KIND.top && q.corners[0][1] === 88,
      )) {
        expect(top.top).toBe(FAR_NO_WATER);
      }
      // The bank's wall down to the bed stands in the pond's water too.
      const banks = quads.filter(
        (q) =>
          q.kind === FAR_FACE_KIND.wall &&
          Math.min(...q.corners.map(([, y]) => y)) === 80 &&
          Math.max(...q.corners.map(([, y]) => y)) === 88,
      );
      expect(banks.length).toBeGreaterThan(0);
      for (const bank of banks) expect(bank.top).toBe(86);
    });

    it("lays what floats on the water, a run of it as one quad", () => {
      const pads = pond().filter((q) => q.kind === FAR_FACE_KIND.afloat);
      expect(pads).toHaveLength(1);
      expect(pads[0].cls).toBe(1);
      expect(pads[0].corners.every(([, y]) => y === 86)).toBe(true);
      const xs = pads[0].corners.map(([x]) => x);
      expect([Math.min(...xs), Math.max(...xs)]).toEqual([8, 16]);
      expect(pads[0].top).toBe(FAR_NO_WATER);
    });

    it("ignores water that does not stand above the ground", () => {
      const dry = quadsOf(
        must(buildFarLandMesh(inputOf(6, () => 90, { waterTops, afloat }))),
      );
      expect(dry.some((q) => q.kind === FAR_FACE_KIND.afloat)).toBe(false);
      for (const q of dry) expect(q.top).toBe(FAR_NO_WATER);
    });
  });

  it("merges an open run of equal tops into one quad", () => {
    const flat = tops(must(buildFarLandMesh(inputOf(5, () => 90))));
    // Four cells a row, four rows.
    expect(flat).toHaveLength(4);
    for (const quad of flat) {
      const xs = quad.corners.map(([x]) => x);
      expect(Math.max(...xs) - Math.min(...xs)).toBe(16);
    }
  });

  describe("seams where a loaded chunk can end", () => {
    const seams = (mesh: FarMeshData) =>
      quadsOf(mesh).filter((q) => q.kind === FAR_FACE_KIND.seam);
    const spanOf = (q: Quad, axis: number) => {
      const values = q.corners.map((corner) => corner[axis]);
      return [Math.min(...values), Math.max(...values)];
    };

    it("runs one down from the ground along every chunk line inside the tile", () => {
      // Eight 4-block cells from world x 64 and z -32: chunk lines of 16 cross
      // the tile at local 16 on both axes, and its edges lie on two more.
      const mesh = must(
        buildFarLandMesh(inputOf(9, () => 90, { seamEvery: 16 })),
      );
      const found = seams(mesh);
      expect(found).toHaveLength(2);
      const alongZ = must(found.find((q) => spanOf(q, 0)[1] === 16));
      expect(spanOf(alongZ, 0)).toEqual([16, 16]);
      expect(spanOf(alongZ, 2)).toEqual([0, 32]);
      const alongX = must(found.find((q) => spanOf(q, 2)[1] === 16));
      expect(spanOf(alongX, 2)).toEqual([16, 16]);
      expect(spanOf(alongX, 0)).toEqual([0, 32]);
      for (const seam of found) {
        expect(spanOf(seam, 1)).toEqual([90 - farSeamDepth(4), 90]);
      }
      expect(mesh.counts.seams).toBe(2);
      // The tile's own edges are chunk lines too: their skirts reach as deep.
      for (const skirt of walls(mesh)) {
        expect(spanOf(skirt, 1)[0]).toBeLessThanOrEqual(90 - farSeamDepth(4));
      }
    });

    it("builds none for a tile no chunk stands beside", () => {
      for (const seamEvery of [null, 0, undefined]) {
        const mesh = must(
          buildFarLandMesh(inputOf(9, () => 90, { seamEvery })),
        );
        expect(seams(mesh)).toHaveLength(0);
        expect(mesh.counts.seams).toBe(0);
      }
    });

    it("starts under the riser where the two columns differ, as the lower one's", () => {
      // West of the chunk line at 100 (class 1), east at 92 (class 2).
      const input = inputOf(9, (i) => (i < 4 ? 100 : 92), { seamEvery: 16 });
      input.classes = Uint8Array.from({ length: 81 }, (_, at) =>
        at % 9 < 4 ? 1 : 2,
      );
      const mesh = must(buildFarLandMesh(input));
      const onLine = seams(mesh).filter((q) => spanOf(q, 0).join() === "16,16");
      expect(onLine).toHaveLength(1);
      expect(spanOf(onLine[0], 1)).toEqual([92 - farSeamDepth(4), 92]);
      expect(onLine[0].cls).toBe(2);
      expect(onLine[0].ground).toBe(92);
      // The riser above it is still the higher column's.
      const riser = must(
        walls(mesh).find(
          (q) => spanOf(q, 0)[0] === 16 && spanOf(q, 0)[1] === 16,
        ),
      );
      expect(spanOf(riser, 1)).toEqual([92, 100]);
    });

    it("stops at the far water plane", () => {
      const mesh = must(
        buildFarLandMesh(
          inputOf(9, (i) => (i < 4 ? 60 : 90), {
            seamEvery: 16,
            waterSurface: 86.875,
          }),
        ),
      );
      for (const seam of seams(mesh)) {
        expect(spanOf(seam, 1)).toEqual([86, 90]);
      }
      // The line between the sea floor and the shore has none: its lower
      // column is under the water.
      expect(seams(mesh).some((q) => spanOf(q, 0)[1] === 16)).toBe(false);
    });

    it("closes a crown a chunk line cuts, over the height both sides share", () => {
      // Leaves from 6 to 16 over every cell, the last sample row (the next
      // tile's first cell) included.
      const canopy = canopyOf(9, () => [16, 6, 255, 1]);
      const quads = quadsOf(
        must(buildFarLandMesh(inputOf(9, () => 80, { canopy, seamEvery: 16 }))),
      );
      const cuts = quads.filter((q) => q.kind === FAR_FACE_KIND.crownSeam);
      // Local 16 and the far edge at 32, on both axes.
      expect(cuts).toHaveLength(4);
      for (const cut of cuts) {
        expect(spanOf(cut, 1)).toEqual([86, 96]);
        expect(cut.cls).toBe(TREE_CLASS + 1);
      }
      expect(new Set(cuts.map((q) => spanOf(q, 0).join()))).toEqual(
        new Set(["16,16", "32,32", "0,32"]),
      );
    });
  });

  it("is the same tile for every caller", () => {
    const canopy = canopyOf(17, (i, j) =>
      (i * 5 + j * 3) % 4 === 0 ? [12, 5, 255, (i + j) % 3] : null,
    );
    const input = inputOf(17, (i, j) => 70 + ((i * 7 + j * 3) % 5), {
      step: 2,
      canopy,
    });
    const a = must(buildFarLandMesh(input));
    const b = must(buildFarLandMesh(input));
    expect(Array.from(a.position)).toEqual(Array.from(b.position));
    expect(Array.from(a.material)).toEqual(Array.from(b.material));
  });
});

describe("buildFarLandMesh, a smooth class", () => {
  // Class 1 smooth, class 2 stepped (rock standing in it).
  const smooth = Uint8Array.from([0, 1, 0]);
  const slopeOf = (q: Quad) =>
    Math.max(...q.corners.map(([, y]) => y)) -
    Math.min(...q.corners.map(([, y]) => y));
  const groundTops = (mesh: FarMeshData) =>
    quadsOf(mesh).filter((q) => q.kind === FAR_FACE_KIND.top);

  it("is a surface through its samples, with no riser between its cells", () => {
    // A ramp a block a sample along x, all of it smooth.
    const input = inputOf(5, (i) => 100 + i, {
      classes: new Uint8Array(25).fill(1),
      smooth,
    });
    const mesh = must(buildFarLandMesh(input));
    const surface = groundTops(mesh);
    expect(surface).toHaveLength(16);
    for (const q of surface) {
      // Each corner stands at the sample under it: x / step blocks up.
      for (const [x, y] of q.corners) expect(y).toBe(100 + x / 4);
      expect(slopeOf(q)).toBe(1);
    }
    // Inside the tile nothing stands between two smooth cells.
    const inner = walls(mesh).filter((q) =>
      q.corners.every(([x, , z]) => x > 0 && x < 16 && z > 0 && z < 16),
    );
    expect(inner).toHaveLength(0);
  });

  it("meets its neighbour cell along one edge", () => {
    const input = inputOf(4, (i, j) => 100 + ((i * 7 + j * 3) % 5), {
      classes: new Uint8Array(16).fill(1),
      smooth,
    });
    const surface = groundTops(must(buildFarLandMesh(input)));
    // Every corner a cell has at a point is the height every other cell
    // there has.
    const at = new Map<string, number>();
    for (const q of surface) {
      for (const [x, y, z] of q.corners) {
        const key = `${x},${z}`;
        const seen = at.get(key);
        if (seen !== undefined) expect(y).toBe(seen);
        at.set(key, y);
      }
    }
  });

  it("does not climb a stepped column beside it, which keeps its riser", () => {
    // Sand at 100 round a column of rock at 130 (sample (1, 1)).
    const input = inputOf(4, (i, j) => (i === 1 && j === 1 ? 130 : 100), {
      classes: Uint8Array.from(
        Array.from({ length: 16 }, (_, at) => (at === 5 ? 2 : 1)),
      ),
      smooth,
    });
    const mesh = must(buildFarLandMesh(input));
    const sand = groundTops(mesh).filter((q) => q.cls === 1);
    // No corner of the sand is pulled up to the rock.
    for (const q of sand) for (const [, y] of q.corners) expect(y).toBe(100);
    const rock = groundTops(mesh).filter((q) => q.cls === 2);
    expect(rock).toHaveLength(1);
    expect(rock[0].corners.every(([, y]) => y === 130)).toBe(true);
    // Its walls stand from the sand to its top.
    const sides = walls(mesh).filter((q) => q.cls === 2 && slopeOf(q) === 30);
    expect(sides.length).toBeGreaterThanOrEqual(4);
  });

  it("tells a sloping top the fresh water over it, not its own ground", () => {
    // A smooth ramp, a block a sample along x; the cells in the middle row
    // stand under water at 110, the rest are dry.
    const waterTops = new Uint16Array(25);
    for (let i = 0; i < 5; i++) waterTops[2 * 5 + i] = 110;
    const input = inputOf(5, (i) => 100 + i, {
      classes: new Uint8Array(25).fill(1),
      smooth,
      waterTops,
    });
    const surface = groundTops(must(buildFarLandMesh(input)));
    expect(surface).toHaveLength(16);
    for (const q of surface) {
      expect(slopeOf(q)).toBe(1);
      const z = Math.min(...q.corners.map(([, , cz]) => cz));
      expect(q.top).toBe(z === 8 ? 110 : FAR_NO_WATER);
    }
  });

  it("leaves every class that is not smooth as it was", () => {
    const height = (i: number, j: number) => 100 + i + 3 * j;
    const plain = buildFarLandMesh(inputOf(5, height));
    const flagged = buildFarLandMesh(
      inputOf(5, height, { smooth: Uint8Array.from([0, 1]) }),
    );
    expect(flagged).toEqual(plain);
  });

  it("is never stood over by a seam where its surface slopes along a chunk line", () => {
    // Falling three blocks a sample along z, all of it smooth, with chunk
    // lines across the tile: a seam is a quad of one top, the surface over
    // it slopes, and the seam must start under the lower end.
    const input = inputOf(9, (_i, j) => 120 - 3 * j, {
      classes: new Uint8Array(81).fill(1),
      smooth,
      seamEvery: 16,
    });
    const mesh = must(buildFarLandMesh(input));
    const surfaceAt = (z: number) => 120 - 3 * (z / 4);
    const seamQuads = quadsOf(mesh).filter((q) => q.kind === FAR_FACE_KIND.seam);
    expect(seamQuads.length).toBeGreaterThan(0);
    for (const q of seamQuads) {
      const top = Math.max(...q.corners.map(([, y]) => y));
      const lowest = Math.min(...q.corners.map(([, , z]) => surfaceAt(z)));
      expect(top).toBeLessThanOrEqual(lowest);
    }
  });

  it("skirts its tile edges from under the lower end of each edge", () => {
    const input = inputOf(3, (i, j) => 100 + 2 * i + j, {
      classes: new Uint8Array(9).fill(1),
      smooth,
    });
    const mesh = must(buildFarLandMesh(input));
    const surface = groundTops(mesh);
    const lowestAt = (x: number, z: number) =>
      Math.min(
        ...surface.flatMap((q) =>
          q.corners.filter(([cx, , cz]) => cx === x && cz === z).map(([, y]) => y),
        ),
      );
    // The west skirt's top never stands over the surface at that edge.
    const west = walls(mesh).filter((q) => q.corners.every(([x]) => x === 0));
    expect(west.length).toBeGreaterThan(0);
    for (const q of west) {
      const top = Math.max(...q.corners.map(([, y]) => y));
      const zs = q.corners.map(([, , z]) => z);
      const edge = Math.min(lowestAt(0, Math.min(...zs)), lowestAt(0, Math.max(...zs)));
      expect(top).toBeLessThanOrEqual(edge);
    }
  });
});

describe("farHash", () => {
  it("hashes lattice points into [0, 1) the same way every time", () => {
    const values = [farHash(3, -7, 1), farHash(3, -7, 1), farHash(-3, 7, 1)];
    expect(values[0]).toBe(values[1]);
    expect(values[0]).not.toBe(values[2]);
    for (const v of values) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });
});

describe("buildFarSkyMesh", () => {
  it("is null without floating land", () => {
    expect(buildFarSkyMesh(inputOf(3, () => 90))).toBeNull();
    const empty = inputOf(3, () => 90, { sky: new Uint16Array(18) });
    expect(buildFarSkyMesh(empty)).toBeNull();
  });

  it("winds the six unit faces of a detail-only tile outward at full resolution", () => {
    // An unaligned slice exercises byte order and each high byte. The
    // positive Y and Z faces reach the height and tile limits exactly.
    const detailVoxels = new Uint8Array([
      99, 5, 1, 254, 127, 255, 1, 1, 63, 99,
    ]).subarray(1, 9);
    const input = inputOf(33, () => 0, {
      step: 16,
      originX: -512,
      originZ: 512,
      floatingOnly: true,
      detailVoxels,
    });
    const mesh = must(buildFarSkyMesh(input));
    expect(mesh.quads).toBe(6);
    expect([mesh.minY, mesh.maxY]).toEqual([32766, 32767]);
    const origin = [261, 32766, 511];
    const { wall, bottom, top } = FAR_FACE_KIND;
    const faces = quadsOf(mesh);
    expect(faces.map((q) => q.kind)).toEqual([
      wall,
      wall,
      bottom,
      top,
      wall,
      wall,
    ]);
    for (const [side, q] of faces.entries()) {
      expect([q.cls, q.ground, q.top]).toEqual([1, 32767, FAR_NO_WATER]);
      const axis = side >> 1;
      const u = (axis + 1) % 3;
      const v = (axis + 2) % 3;
      const offset = side & 1;
      const [a, b, c, d] = q.corners;
      for (const p of q.corners) {
        expect(p[axis]).toBe(origin[axis] + offset);
        expect([0, 1]).toContain(p[u] - origin[u]);
        expect([0, 1]).toContain(p[v] - origin[v]);
      }
      // The projected signed area of each triangle gives the normal.
      for (const [p, r] of [
        [b, c],
        [c, d],
      ]) {
        const area =
          (p[u] - a[u]) * (r[v] - a[v]) - (p[v] - a[v]) * (r[u] - a[u]);
        expect(area).toBe(offset ? 1 : -1);
      }
    }
  });

  it("honours exposed face masks and keeps the sampled slab unchanged", () => {
    const sky = new Uint16Array(18);
    sky.set([200, 180], 8);
    const input = inputOf(3, () => 0, { sky });
    const slab = must(buildFarSkyMesh(input));
    for (const detailVoxels of [null, new Uint8Array()])
      expect(buildFarSkyMesh({ ...input, detailVoxels })).toEqual(slab);
    // Two blocks on opposite edges. Only their outward walls show.
    const detailVoxels = new Uint8Array([
      0, 0, 210, 0, 3, 0, 1, 1, 7, 0, 215, 0, 4, 0, 255, 2,
    ]);
    const mesh = must(buildFarSkyMesh({ ...input, detailVoxels }));
    expect(mesh.quads).toBe(slab.quads + 2);
    const [west, east, ...rest] = quadsOf(mesh);
    expect(rest).toEqual(quadsOf(slab));
    expect([west.cls, east.cls]).toEqual([1, TREE_CLASS - 1]);
    expect(west.corners.every(([x]) => x === 0)).toBe(true);
    expect(east.corners.every(([x]) => x === 8)).toBe(true);
    expect([mesh.minY, mesh.maxY]).toEqual([180, 216]);
    for (let v = 0; v < mesh.quads * FAR_QUAD_VERTICES; v++)
      expect(mesh.tint[4 * v + 3]).toBe(v < 2 * FAR_QUAD_VERTICES ? 1 : 4);
  });

  it("opts into the sampled material on all six faces without changing geometry", () => {
    const sky = new Uint16Array(18);
    sky.set([200, 180], 4 * 2);
    const classes = new Uint8Array(9);
    classes[4] = 1;
    const input = inputOf(3, () => 90, { sky, classes, skyClass: 2 });
    const uniform = must(buildFarSkyMesh(input));
    expect(quadsOf(uniform).every((q) => q.cls === 2)).toBe(true);
    const sampled = must(buildFarSkyMesh({ ...input, skyClasses: true }));
    expect(sampled).toEqual(buildFarSkyMesh({ ...input, skyClass: 1 }));
    expect(sampled.position).toEqual(uniform.position);
  });

  it("uses the exposed column's class for both steps at a shared tile edge", () => {
    for (const axis of [0, 2]) {
      const sky = new Uint16Array(18);
      const classes = new Uint8Array(9);
      // At the east or south edge the last sample supplies the higher
      // step. Its invalid class clamps below the first tree material.
      const next = axis === 0 ? 5 : 7;
      sky.set([200, 160], 4 * 2);
      sky.set([210, 180], next * 2);
      classes[4] = 1;
      classes[next] = 255;
      const input = inputOf(3, () => 0, {
        floatingOnly: true,
        skyClasses: true,
        sky,
        classes,
      });
      const edge = walls(must(buildFarSkyMesh(input))).filter((q) =>
        q.corners.every((p) => p[axis] === 2 * input.step),
      );
      expect(edge.map((q) => [q.ground, q.cls])).toEqual([
        [210, TREE_CLASS - 1],
        [200, 1],
      ]);
    }
  });

  it("merges flat rows up to the shared edge with both windings and texel scale intact", () => {
    // The final shared row and column continue onto a neighbouring tile.
    const sky = new Uint16Array(33 * 33 * 2);
    for (let n = 0; n < sky.length; n += 2) sky.set([200, 180], n);
    const input = inputOf(33, () => 90, { sky, skyClass: 2 });
    expect(must(buildFarSkyMesh(input)).quads).toBe(32 * 32 * 2);
    const mesh = must(buildFarSkyMesh({ ...input, mergeSkyFaces: true }));
    expect(mesh.quads).toBe(32 * 2);
    const [top, bottom] = quadsOf(mesh);
    expect(top.kind).toBe(FAR_FACE_KIND.top);
    expect(top.corners).toEqual([
      [0, 200, 0],
      [0, 200, 4],
      [128, 200, 4],
      [128, 200, 0],
    ]);
    expect(bottom.kind).toBe(FAR_FACE_KIND.bottom);
    expect(bottom.corners).toEqual([
      [128, 180, 0],
      [128, 180, 4],
      [0, 180, 4],
      [0, 180, 0],
    ]);
    for (const q of [top, bottom]) {
      expect([q.ground, q.top, q.cls]).toEqual([200, FAR_NO_WATER, 2]);
      expect(q.occlusion).toEqual([255, 255, 255, 255]);
    }
    const tint = [128, 128, 128, input.step];
    expect(mesh.tint.every((v, i) => v === tint[i % 4])).toBe(true);
  });

  it("splits both faces at a change of either height or a gap and keeps each wall", () => {
    const sky = new Uint16Array(9 * 9 * 2);
    for (let i = 0; i < 9; i++) {
      if (i === 5) continue;
      sky.set([i < 4 ? 200 : 195, i < 2 ? 170 : 180], (9 + i) * 2);
    }
    const input = inputOf(9, () => 90, { sky });
    const original = must(buildFarSkyMesh(input));
    const mesh = must(buildFarSkyMesh({ ...input, mergeSkyFaces: true }));
    expect(walls(mesh)).toEqual(walls(original));
    const horizontal = tops(mesh);
    for (const kind of [FAR_FACE_KIND.top, FAR_FACE_KIND.bottom]) {
      const runs = horizontal.filter((q) => q.kind === kind);
      expect(
        runs.map((q) => {
          const xs = q.corners.map(([x]) => x);
          return [Math.min(...xs), Math.max(...xs)];
        }),
      ).toEqual([
        [0, 8],
        [8, 16],
        [16, 20],
        [24, 32],
      ]);
    }
  });

  it("splits merged runs where the sampled class changes", () => {
    // One flat row of eight cells whose class changes after the third.
    const sky = new Uint16Array(9 * 9 * 2);
    const classes = new Uint8Array(9 * 9);
    for (let i = 0; i < 9; i++) {
      sky.set([200, 180], (9 + i) * 2);
      classes[9 + i] = i < 3 ? 1 : 2;
    }
    const input = inputOf(9, () => 90, {
      sky,
      classes,
      skyClasses: true,
      mergeSkyFaces: true,
    });
    const runs = tops(must(buildFarSkyMesh(input))).filter(
      (q) => q.kind === FAR_FACE_KIND.top,
    );
    expect(
      runs.map((q) => {
        const xs = q.corners.map(([x]) => x);
        return [Math.min(...xs), Math.max(...xs), q.cls];
      }),
    ).toEqual([
      [0, 12, 1],
      [12, 32, 2],
    ]);
  });

  it("grows scratch without changing packed faces on 32 × 32 alternating steps", () => {
    const sky = new Uint16Array(33 * 33 * 2);
    for (let n = 0; n < 33 * 33; n++) {
      sky[2 * n] = 200 + (n & 1);
      sky[2 * n + 1] = 180 - (n & 1);
    }
    const input = inputOf(33, () => 90, { sky });
    const original = must(buildFarSkyMesh(input));
    const mesh = must(buildFarSkyMesh({ ...input, mergeSkyFaces: true }));
    // Each cell has a top, a bottom and two steps at both owned edges.
    expect(mesh.quads).toBe(32 * 32 * 6);
    for (const key of ["position", "column", "material", "tint"] as const) {
      const expected = original[key];
      expect(mesh[key].length).toBe(expected.length);
      expect(mesh[key].every((v, i) => v === expected[i])).toBe(true);
    }
  });

  it("makes a boxy slab: top, underside and four full walls for one island cell", () => {
    const sky = new Uint16Array(9 * 2);
    sky[(1 * 3 + 1) * 2] = 200;
    sky[(1 * 3 + 1) * 2 + 1] = 180;
    const mesh = must(
      buildFarSkyMesh(inputOf(3, () => 90, { sky, skyClass: 2 })),
    );
    const quads = quadsOf(mesh);
    expect(quads).toHaveLength(6);
    expect(quads.filter((q) => q.kind === FAR_FACE_KIND.top)).toHaveLength(1);
    expect(quads.filter((q) => q.kind === FAR_FACE_KIND.bottom)).toHaveLength(
      1,
    );
    expect(quads.filter((q) => q.kind === FAR_FACE_KIND.wall)).toHaveLength(4);
    expect(quads.every((q) => q.cls === 2)).toBe(true);
  });

  it("closes a stepped underside: a wall between two cells' bottoms", () => {
    // Two cells side by side, one top, the west one hanging 12 deeper.
    const sky = new Uint16Array(16 * 2);
    sky[(1 * 4 + 1) * 2] = 200;
    sky[(1 * 4 + 1) * 2 + 1] = 168;
    sky[(1 * 4 + 2) * 2] = 200;
    sky[(1 * 4 + 2) * 2 + 1] = 180;
    const mesh = must(
      buildFarSkyMesh(inputOf(4, () => 90, { sky, skyClass: 2 })),
    );
    const step = quadsOf(mesh).filter(
      (q) =>
        q.kind === FAR_FACE_KIND.wall &&
        q.corners.every(([x]) => x === 2 * 4) &&
        Math.min(...q.corners.map(([, y]) => y)) === 168 &&
        Math.max(...q.corners.map(([, y]) => y)) === 180,
    );
    expect(step).toHaveLength(1);
  });

  // The wall keeps its owner's top for shading. Check both directions
  // on both axes, even where two separate slabs occupy one shared edge.
  const expectEdge = (
    a: [top: number, bottom: number],
    b: [top: number, bottom: number],
    spans: [low: number, high: number, ownerTop: number][],
  ) => {
    for (const axis of [0, 2]) {
      for (const reversed of [false, true]) {
        const sky = new Uint16Array(16 * 2);
        const here = 4 + 1;
        const next = here + (axis === 0 ? 1 : 4);
        sky.set(reversed ? b : a, 2 * here);
        sky.set(reversed ? a : b, 2 * next);
        const input = inputOf(4, () => 0, { sky });
        const edge = walls(must(buildFarSkyMesh(input)))
          .filter((q) => q.corners.every((p) => p[axis] === 2 * input.step))
          .map((q) => {
            const ys = q.corners.map(([, y]) => y);
            return [Math.min(...ys), Math.max(...ys), q.ground];
          })
          .sort((left, right) => left[0] - right[0]);
        expect(edge).toEqual(spans);
      }
    }
  };

  it("leaves air between disjoint slabs", () => {
    expectEdge(
      [110, 90],
      [190, 160],
      [
        [90, 110, 110],
        [160, 190, 190],
      ],
    );
  });

  it("keeps each full side next to air or a touching slab", () => {
    expectEdge([110, 90], [0, 0], [[90, 110, 110]]);
    expectEdge(
      [110, 90],
      [160, 110],
      [
        [90, 110, 110],
        [110, 160, 160],
      ],
    );
  });

  it("exposes only the steps outside the overlap", () => {
    expectEdge(
      [110, 90],
      [150, 100],
      [
        [90, 100, 110],
        [110, 150, 150],
      ],
    );
    expectEdge(
      [110, 90],
      [105, 95],
      [
        [90, 95, 110],
        [105, 110, 110],
      ],
    );
    expectEdge([110, 90], [110, 90], []);
  });
});
