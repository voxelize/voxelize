import {
  type BatchedMesh,
  BufferAttribute,
  BufferGeometry,
  type Camera,
  Group,
  MeshBasicNodeMaterial,
  OrthographicCamera,
} from "three/webgpu";
import { describe, expect, it } from "vitest";

import { ChunkMaterial } from "./chunk-materials";
import { ChunkRegionArenas, setSectionBounds } from "./chunk-region-arenas";
import { markShadowView } from "./shadow-casters";
import type { ChunkRegionArenasOptions } from "./world-options";

/** `quads` unit quads in a row, the shape a section's opaque bucket takes. */
const sectionGeometry = (quads: number) => {
  const positions = new Float32Array(quads * 4 * 3);
  const indices = new Uint32Array(quads * 6);
  for (let q = 0; q < quads; q++) {
    positions.set([q, 0, 0, q + 1, 0, 0, q + 1, 1, 0, q, 1, 0], q * 12);
    const v = q * 4;
    indices.set([v, v + 1, v + 2, v, v + 2, v + 3], q * 6);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(positions, 3));
  geometry.setIndex(new BufferAttribute(indices, 1));
  return geometry;
};

const makeArenas = (
  parent: Group,
  onRegionMesh?: (mesh: BatchedMesh, isAdded: boolean) => void,
  options: Partial<ChunkRegionArenasOptions> = {},
) =>
  new ChunkRegionArenas(
    {
      regionSizeInChunks: 4,
      pageVertexCapacity: 64,
      slotSlack: 1.25,
      indexPerVertexRatio: 1.5,
      ...options,
    },
    64,
    () => new MeshBasicNodeMaterial() as unknown as ChunkMaterial,
    parent,
    1,
    onRegionMesh,
  );

describe("ChunkRegionArenas remesh", () => {
  it("swaps a section's geometry within one call, whatever the new size", () => {
    // Whether the rewrite fits the slot, needs a new slot, or grows the
    // whole region, the section is never without a slot between calls: no
    // frame can draw the region with the section missing.
    const parent = new Group();
    const arenas = makeArenas(parent);
    const isShown = () =>
      arenas.setSectionReveal(1, 1, 0, 1) && arenas.stats.sections === 1;

    arenas.setSectionGeometry(1, 1, 0, sectionGeometry(2), 16, 0, 16);
    expect(isShown()).toBe(true);
    for (const quads of [1, 2, 6, 40, 3, 200]) {
      arenas.setSectionGeometry(1, 1, 0, sectionGeometry(quads), 16, 0, 16);
      expect(isShown()).toBe(true);
      expect(parent.children).toHaveLength(1);
    }
  });

  it("clears a section only when its new geometry is empty", () => {
    const parent = new Group();
    const arenas = makeArenas(parent);
    arenas.setSectionGeometry(0, 0, 1, sectionGeometry(4), 0, 32, 0);
    arenas.setSectionGeometry(0, 0, 1, sectionGeometry(0), 0, 32, 0);
    expect(arenas.stats.sections).toBe(0);
    expect(parent.children).toHaveLength(0);
  });
});

describe("ChunkRegionArenas pages", () => {
  const capacities = (parent: Group) =>
    parent.children.map(
      (child) => (child as BatchedMesh).geometry.getAttribute("position").count,
    );

  it("opens a page when one fills, and never grows one", () => {
    // A grown buffer is rebuilt and uploaded whole in one frame; a region
    // gains room a page at a time instead.
    const parent = new Group();
    const arenas = makeArenas(parent);
    for (let cx = -2; cx < 2; cx++) {
      arenas.setSectionGeometry(cx, 0, 0, sectionGeometry(5), cx * 16, 0, 0);
    }
    // Four sections of 25 reserved vertices: two to a 64-vertex page.
    expect(arenas.stats).toEqual({ regions: 1, pages: 2, sections: 4 });
    expect(capacities(parent)).toEqual([64, 64]);

    // A section larger than a page gets a page of its own, sized to it.
    arenas.setSectionGeometry(0, 1, 0, sectionGeometry(40), 0, 0, 16);
    expect(capacities(parent)).toEqual([64, 64, 200]);
  });

  it("compacts a page to fit a slot into the room freed slots left", () => {
    const parent = new Group();
    const arenas = makeArenas(parent);
    arenas.setSectionGeometry(-1, 0, 0, sectionGeometry(5), -16, 0, 0);
    arenas.setSectionGeometry(0, 0, 0, sectionGeometry(5), 0, 0, 0);
    arenas.clearSection(-1, 0, 0);
    // The page's end has 14 vertices free, its freed slot 25 more.
    arenas.setSectionGeometry(1, 0, 0, sectionGeometry(5), 16, 0, 0);
    expect(arenas.stats).toEqual({ regions: 1, pages: 1, sections: 2 });
    expect(arenas.setSectionReveal(0, 0, 0, 1)).toBe(true);
    expect(arenas.setSectionReveal(1, 0, 0, 1)).toBe(true);
  });

  it("starts a region small when asked, and doubles up to a full page", () => {
    // The flowers of a small map must not hold a forest's page.
    const parent = new Group();
    const arenas = makeArenas(parent, undefined, {
      regionSizeInChunks: 32,
      pageVertexCapacity: 256,
      firstPageVertexCapacity: 64,
    });
    for (let cx = -16; cx < 16; cx++) {
      arenas.setSectionGeometry(cx, 0, 0, sectionGeometry(5), cx * 16, 0, 0);
    }
    expect(capacities(parent)).toEqual([64, 128, 256, 256, 256]);
    expect(arenas.stats).toEqual({ regions: 1, pages: 5, sections: 32 });
  });

  it("opens a page when one is out of slots, however small its sections", () => {
    const parent = new Group();
    const arenas = makeArenas(parent, undefined, { pageVertexCapacity: 1024 });
    for (let level = 0; level < 17; level++) {
      arenas.setSectionGeometry(0, 0, level, sectionGeometry(1), 0, level, 0);
    }
    expect(capacities(parent)).toEqual([1024, 1024]);
    expect(arenas.stats.sections).toBe(17);
  });

  it("holds a small world built round the origin in one region", () => {
    const parent = new Group();
    const arenas = makeArenas(parent, undefined, { regionSizeInChunks: 32 });
    for (const [cx, cz] of [
      [-16, -16],
      [-1, 0],
      [0, -1],
      [15, 15],
    ]) {
      arenas.setSectionGeometry(cx, cz, 0, sectionGeometry(1), 0, 0, 0);
    }
    expect(arenas.stats.regions).toBe(1);
    arenas.setSectionGeometry(16, 0, 0, sectionGeometry(1), 0, 0, 0);
    expect(arenas.stats.regions).toBe(2);
  });

  it("names each page to its host once as it joins and once as it leaves", () => {
    // The host hides a page from the shadow passes or plans its texels the
    // way it did the section meshes; a page leaves when its last section
    // does, or with the arenas.
    const parent = new Group();
    const events: [BatchedMesh, boolean][] = [];
    const arenas = makeArenas(parent, (mesh, isAdded) =>
      events.push([mesh, isAdded]),
    );

    arenas.setSectionGeometry(0, 0, 0, sectionGeometry(2), 0, 0, 0);
    arenas.setSectionGeometry(5, 0, 0, sectionGeometry(2), 80, 0, 0);
    expect(events.map(([, isAdded]) => isAdded)).toEqual([true, true]);
    const [[first], [second]] = events;
    expect(first).not.toBe(second);
    expect(parent.children).toEqual([first, second]);

    arenas.clearSection(0, 0, 0);
    expect(events[2]).toEqual([first, false]);
    expect(arenas.stats.regions).toBe(1);
    arenas.dispose();
    expect(events[3]).toEqual([second, false]);
    expect(parent.children).toEqual([]);
  });
});

describe("ChunkRegionArenas pages in an area", () => {
  it("collects the pages of every region over the chunk range, and only those", () => {
    const parent = new Group();
    const arenas = makeArenas(parent);
    // Regions are 4x4 chunks, the first round the origin (-2 to 1): (1,1)
    // and (-2,0) share region 0,0; (9,1) is region 2,0; (-3,1) is region
    // -1,0.
    arenas.setSectionGeometry(1, 1, 0, sectionGeometry(2), 16, 0, 16);
    arenas.setSectionGeometry(-2, 0, 0, sectionGeometry(2), -32, 0, 0);
    arenas.setSectionGeometry(9, 1, 0, sectionGeometry(2), 144, 0, 16);
    arenas.setSectionGeometry(-3, 1, 0, sectionGeometry(2), -48, 0, 16);
    const near: unknown[] = [];
    arenas.collectPagesIn(-2, 1, -2, 1, near as never);
    expect(near).toHaveLength(1);
    const wide: unknown[] = [];
    arenas.collectPagesIn(-3, 8, 0, 1, wide as never);
    expect(wide).toHaveLength(3);
    for (const mesh of wide) expect(parent.children).toContain(mesh);
  });
});

/** The sections a page draws for `camera`, as its draw list names them. */
const drawnFor = (page: BatchedMesh, camera: Camera) => {
  camera.updateMatrixWorld(true);
  const state = page as unknown as {
    _multiDrawCount: number;
    _indirectTexture: { image: { data: Uint32Array } };
    _updateDrawParameters(...args: unknown[]): void;
  };
  state._updateDrawParameters(camera, page.geometry, page.material, "merged");
  return [
    ...state._indirectTexture.image.data.slice(0, state._multiDrawCount),
  ].sort();
};

describe("ChunkRegionArenas sections out of sight", () => {
  const overhead = () => new OrthographicCamera(-99, 99, 99, -99, -99, 99);

  it("leaves them to shadow views, until their shapes change", () => {
    const parent = new Group();
    const arenas = makeArenas(parent);
    arenas.setSectionGeometry(0, 0, 0, sectionGeometry(2), 0, 0, 0);
    arenas.setSectionGeometry(1, 0, 0, sectionGeometry(2), 16, 0, 0);
    const [page] = parent.children as BatchedMesh[];
    const eye = overhead();
    const sun = markShadowView(overhead());

    arenas.setSectionInSight(1, 0, 0, false);
    expect(drawnFor(page, eye)).toEqual([0]);
    expect(drawnFor(page, sun)).toEqual([0, 1]);
    arenas.setSectionInSight(1, 0, 0, true);
    expect(drawnFor(page, eye)).toEqual([0, 1]);

    // A rewrite in its own slot: what it holds now may well be in sight.
    arenas.setSectionInSight(1, 0, 0, false);
    arenas.setSectionGeometry(1, 0, 0, sectionGeometry(1), 16, 0, 0);
    expect(drawnFor(page, eye)).toEqual([0, 1]);
  });

  it("does not hand the answer on to the next section in a freed slot", () => {
    const parent = new Group();
    const arenas = makeArenas(parent);
    arenas.setSectionGeometry(0, 0, 0, sectionGeometry(2), 0, 0, 0);
    arenas.setSectionGeometry(1, 0, 0, sectionGeometry(2), 16, 0, 0);
    arenas.setSectionInSight(1, 0, 0, false);
    arenas.clearSection(1, 0, 0);
    arenas.setSectionGeometry(0, 1, 0, sectionGeometry(2), 0, 0, 16);
    const [page] = parent.children as BatchedMesh[];
    expect(drawnFor(page, overhead())).toEqual([0, 1]);
  });
});

describe("setSectionBounds", () => {
  it("bounds a section from its positions, as the batch's slot takes them", () => {
    const geometry = new BufferGeometry();
    geometry.setAttribute(
      "position",
      new BufferAttribute(new Uint16Array([4, 9, 2, 0, 10, 3, 7, 0, 6, 1, 5, 0]), 4),
    );
    setSectionBounds(geometry);
    expect(geometry.boundingBox!.min.toArray()).toEqual([4, 1, 2]);
    expect(geometry.boundingBox!.max.toArray()).toEqual([10, 9, 7]);
    // The sphere holds the box.
    const sphere = geometry.boundingSphere!;
    expect(sphere.containsPoint(geometry.boundingBox!.min)).toBe(true);
    expect(sphere.containsPoint(geometry.boundingBox!.max)).toBe(true);
  });
});
