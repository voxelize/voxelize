import {
  BoxGeometry,
  Mesh,
  MeshBasicNodeMaterial,
  PerspectiveCamera,
  Renderer,
  Scene,
} from "three/webgpu";
import { describe, expect, it, vi } from "vitest";

import { applyMeshReveal } from "./mesh-reveal";
import type { ChunkMaterial } from "./shading/chunk-material";

/** What the reveal reads off a chunk material: its flag and its value. */
const chunkMaterial = () =>
  Object.assign(new MeshBasicNodeMaterial(), {
    isChunkMaterial: true,
    chunkReveal: 1,
  }) as unknown as ChunkMaterial;

/**
 * three's own `Renderer.renderObject` (the hooks, the override swap) with
 * the draw itself stubbed: `draw` sees each draw's material and reveal.
 */
const drawWith = (
  draw: (material: ChunkMaterial | MeshBasicNodeMaterial) => void,
) => {
  const renderer = {
    _currentSourceMaterial: null,
    _handleObjectFunction: (
      _object: Mesh,
      material: ChunkMaterial | MeshBasicNodeMaterial,
    ) => draw(material),
  };
  return (mesh: Mesh, scene: Scene, camera: PerspectiveCamera) =>
    Renderer.prototype.renderObject.call(
      renderer as unknown as Renderer,
      mesh,
      scene,
      camera,
      mesh.geometry,
      mesh.material as ChunkMaterial,
      null,
      null as never,
    );
};

describe("applyMeshReveal", () => {
  it("draws a fading section at its reveal and every other at 1", () => {
    const material = chunkMaterial();
    const fading = new Mesh(new BoxGeometry(), material);
    const other = new Mesh(new BoxGeometry(), material);
    const scene = new Scene();
    const camera = new PerspectiveCamera();
    const seen: number[] = [];
    const render = drawWith(() => seen.push(material.chunkReveal));

    applyMeshReveal(fading, 0.25);
    render(fading, scene, camera);
    render(other, scene, camera);

    expect(seen).toEqual([0.25, 1]);
    expect(material.chunkReveal).toBe(1);
  });

  it("puts the shared material back after a pass with an override material", () => {
    // The shadow cascades and the water's depth passes draw with
    // `scene.overrideMaterial`: three hands the mesh's own material to
    // `onBeforeRender` and the override to `onAfterRender`. The reset went
    // by the latter and left the fading value on the shared material, so
    // every section of the bucket drew in its fog colour (Town's Dune
    // rippled tops, sky-tinted with their texture gone).
    const material = chunkMaterial();
    const fading = new Mesh(new BoxGeometry(), material);
    const other = new Mesh(new BoxGeometry(), material);
    const camera = new PerspectiveCamera();
    const shadowPass = new Scene();
    shadowPass.overrideMaterial = new MeshBasicNodeMaterial();
    const mainPass = new Scene();
    const seen: number[] = [];
    const render = drawWith((drawn) => {
      if (drawn === material) seen.push(material.chunkReveal);
    });

    applyMeshReveal(fading, 0);
    render(fading, shadowPass, camera);
    expect(material.chunkReveal).toBe(1);

    // The fade ends; the other sections, and this one, draw as themselves.
    applyMeshReveal(fading, 1);
    render(other, mainPass, camera);
    render(fading, mainPass, camera);
    expect(seen).toEqual([1, 1]);
    expect(material.chunkReveal).toBe(1);
  });

  it("puts the material back when the fade ends between the two hooks", () => {
    const material = chunkMaterial();
    const mesh = new Mesh(new BoxGeometry(), material);
    applyMeshReveal(mesh, 0.5);
    const scene = new Scene();
    const camera = new PerspectiveCamera();
    mesh.onBeforeRender(
      null as never,
      scene,
      camera,
      mesh.geometry,
      material,
      null as never,
    );
    expect(material.chunkReveal).toBe(0.5);
    applyMeshReveal(mesh, 1);
    expect(material.chunkReveal).toBe(1);
  });

  it("chains the mesh's own hooks and restores them at 1", () => {
    const material = chunkMaterial();
    const mesh = new Mesh(new BoxGeometry(), material);
    const before = vi.fn();
    const after = vi.fn();
    mesh.onBeforeRender = before;
    mesh.onAfterRender = after;
    applyMeshReveal(mesh, 0.5);
    drawWith(() => {})(mesh, new Scene(), new PerspectiveCamera());
    expect(before).toHaveBeenCalledTimes(1);
    expect(after).toHaveBeenCalledTimes(1);
    applyMeshReveal(mesh, 1);
    expect(mesh.onBeforeRender).toBe(before);
    expect(mesh.onAfterRender).toBe(after);
    expect(mesh.userData.chunkReveal).toBeUndefined();
  });
});
