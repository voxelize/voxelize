import { describe, expect, it, vi } from "vitest";
import {
  AlwaysDepth,
  type Material,
  type Mesh,
  NodeMaterial,
  QuadMesh,
  type Renderer,
  type RenderTarget,
} from "three/webgpu";

import { ScissoredDepthClear } from "./scissored-depth-clear";

// A graph built ahead (`prepare`) is reused by the draw only when both see
// the material in the same state: `QuadMesh.render` swapped a vertex node in
// for the draw alone, so the first clear built its graph again, in a frame.
describe("ScissoredDepthClear", () => {
  const makeRenderer = () => {
    const seen: { via: string; vertexNode: unknown; target: unknown }[] = [];
    let target: unknown = null;
    const vertexOf = (object: unknown) =>
      ((object as Mesh).material as Material & { vertexNode: unknown })
        .vertexNode;
    const renderer = {
      autoClear: true,
      getClearDepth: () => 1,
      getRenderTarget: () => target,
      setRenderTarget: (next: unknown) => {
        target = next;
      },
      compileAsync: (object: unknown) => {
        seen.push({ via: "compile", vertexNode: vertexOf(object), target });
        return Promise.resolve();
      },
      render: (object: unknown) => {
        seen.push({ via: "render", vertexNode: vertexOf(object), target });
      },
    } as unknown as Renderer;
    return { renderer, seen };
  };

  it("builds ahead in the state it draws in, once per renderer", async () => {
    const clear = new ScissoredDepthClear();
    const { renderer, seen } = makeRenderer();
    const twin = { id: "twin" } as unknown as RenderTarget;
    const atlas = { id: "atlas" } as unknown as RenderTarget;

    await clear.prepare(renderer, twin);
    await clear.prepare(renderer, twin);
    expect(seen.filter((s) => s.via === "compile")).toHaveLength(1);
    expect(seen[0].target).toBe(twin);
    expect(renderer.getRenderTarget()).toBeNull();

    renderer.setRenderTarget(atlas);
    clear.clear(renderer);
    const draw = seen.find((s) => s.via === "render")!;
    expect(draw.target).toBe(atlas);
    expect(draw.vertexNode).toBeTruthy();
    expect(draw.vertexNode).toBe(seen[0].vertexNode);
    expect(renderer.autoClear).toBe(true);
  });

  it("covers exactly the two near quarters and owns only their geometry", () => {
    const stockMaterial = new NodeMaterial();
    const shared = new QuadMesh(stockMaterial).geometry;
    const original = Array.from(shared.getAttribute("position").array);
    const sharedDispose = vi.fn();
    shared.addEventListener("dispose", sharedDispose);
    try {
      const clear = new ScissoredDepthClear("white", "alternating-quarters");
      const { renderer } = makeRenderer();
      const draws: Mesh[] = [];
      Object.assign(renderer, {
        render: (mesh: Mesh) => {
          expect(renderer.autoClear).toBe(false);
          draws.push(mesh);
        },
      });
      clear.clear(renderer);
      expect(renderer.autoClear).toBe(true);
      expect(draws).toHaveLength(1);
      const { geometry, material } = draws[0];
      expect(material).toMatchObject({
        colorWrite: true,
        depthWrite: true,
        depthFunc: AlwaysDepth,
      });
      expect(geometry).not.toBe(shared);
      expect(geometry.index).toBeNull();
      const p = geometry.getAttribute("position");
      expect(p.count).toBe(12);
      // Each triangle uses three corners of a quarter. The pair must
      // omit opposite corners, so the common edge is a diagonal.
      const omitted = new Map<number, number[]>([
        [-1, []],
        [0, []],
      ]);
      for (let i = 0; i < p.count; i += 3) {
        const [a, b, c] = [i, i + 1, i + 2].map((j) => p.getX(j));
        const [u, v, w] = [i, i + 1, i + 2].map((j) => p.getY(j));
        const left = Math.min(a, b, c);
        expect(omitted.has(left)).toBe(true);
        expect([a, b, c].every((x) => x === left || x === left + 0.5)).toBe(true);
        expect([u, v, w].every((y) => Math.abs(y) === 1)).toBe(true);
        expect((b - a) * (w - u) - (c - a) * (v - u)).toBe(1);
        // Number the corners 0, 1, 2, 3 in row order (sum 6).
        const corner = (x: number, y: number) => (x - left) * 2 + y + 1;
        omitted.get(left)!.push(6 - corner(a, u) - corner(b, v) - corner(c, w));
      }
      for (const pair of omitted.values()) {
        expect(pair).toHaveLength(2);
        expect(pair[0] + pair[1]).toBe(3);
      }
      const dispose = vi.fn();
      geometry.addEventListener("dispose", dispose);
      clear.dispose();
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(sharedDispose).not.toHaveBeenCalled();
      expect(Array.from(shared.getAttribute("position").array)).toEqual(original);
    } finally {
      shared.removeEventListener("dispose", sharedDispose);
      stockMaterial.dispose();
    }
  });
});
