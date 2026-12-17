import {
  BackSide,
  BufferGeometry,
  type Camera,
  DepthTexture,
  DoubleSide,
  FloatType,
  Frustum,
  type Material,
  Matrix4,
  Mesh,
  NearestFilter,
  type Object3D,
  type PerspectiveCamera,
  RedFormat,
  type Renderer,
  RenderTarget,
  Scene,
  type Texture,
  UnsignedByteType,
  Vector2,
} from "three/webgpu";

import { TRANSPARENT_OVER_FLUID_RENDER_ORDER } from "../../common";

import { type ChunkMaterial, forkChunkMaterial } from "./chunk-materials";
import { makeChunkStandInGeometry } from "./chunk-stand-in";
import { renderClearing } from "./clearing-render";
import { forwardDraws } from "./forward-draws";
import type { GpuTerrainBucket } from "./gpu-terrain-bucket";
import { shareBuffers } from "./see-through-texels";
import {
  WATER_DEPTH_DRAWN,
  WATER_DEPTH_DRY,
  WATER_DEPTH_SIDE_BEHIND,
  WATER_DEPTH_SIDE_FRONT,
  WATER_DEPTH_UNKNOWN,
} from "./water-depth-constants";

/** The uniforms every chunk material shares with the pass. */
export type WaterDepthUniforms = {
  waterDepth: { value: Texture };
  waterDepthState: { value: number };
  /** The size of the target the panes draw into, to turn pixels into UVs. */
  waterDepthViewport: { value: Vector2 };
  /** The camera's near and far planes, to compare depths as distances. */
  waterDepthClip: { value: Vector2 };
  /**
   * Behind each pixel, the nearest place the water held by a window ends:
   * its back faces (the far wall, the surface from below) near every
   * section of water with a pane face in view. Read by the window's own
   * fragments for the run of water they show.
   */
  waterExitDepth: { value: Texture };
  waterExitReady: { value: number };
};

/** Where a chunk mesh's section sits, in sections. */
export type SectionCoords = [cx: number, level: number, cz: number];

/**
 * Bits 18 and 19 of the packed light attribute together: a fluid face
 * pressed against a see-through solid (`FLUID_PANE_BIT` in the mesher).
 */
const FLUID_PANE_BITS = (1 << 18) | (1 << 19);

/** Whether a water mesh has a face against a window. */
export function holdsPaneFaces(geometry: BufferGeometry): boolean {
  const lights = geometry.getAttribute("light")?.array;
  return lights ? lightsHoldPaneFaces(lights) : false;
}

/** {@link holdsPaneFaces} for a geometry's packed light words. */
export function lightsHoldPaneFaces(lights: ArrayLike<number>): boolean {
  for (let i = 0; i < lights.length; i++) {
    if ((lights[i] & FLUID_PANE_BITS) === FLUID_PANE_BITS) return true;
  }
  return false;
}

function sectionKey(cx: number, level: number, cz: number) {
  return `${cx},${level},${cz}`;
}

/** Whether an object is drawn at all: it and every ancestor up to a scene. */
function isShown(object: Object3D) {
  for (let node: Object3D | null = object; node; node = node.parent) {
    if (!node.visible) return false;
    if (!node.parent) return (node as Scene).isScene === true;
  }
  return false;
}

/**
 * The sections whose water can stand between the camera and a pane: the
 * pane's own and every one around it. Water that is not touching a pane's
 * section can only be in front of it through air the pane looks out of,
 * which leaves the pane in front of that water on screen.
 */
export function sectionsAround([cx, level, cz]: SectionCoords): string[] {
  const keys: string[] = [];
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dz = -1; dz <= 1; dz++) {
        keys.push(sectionKey(cx + dx, level + dy, cz + dz));
      }
    }
  }
  return keys;
}

/**
 * The draw ranges a pane mesh and its lifted child take for a render: the
 * mesh (before the water) keeps what is behind it and the child (after the
 * water) the rest. With nothing drawn, every fragment counts as behind and
 * the child draws nothing; with no water near, the mesh does.
 */
export function paneDrawCounts(state: number): {
  pane: number;
  lifted: number;
} {
  if (state === WATER_DEPTH_DRY) return { pane: 0, lifted: Infinity };
  if (state === WATER_DEPTH_DRAWN) return { pane: Infinity, lifted: Infinity };
  return { pane: Infinity, lifted: 0 };
}

type Pane = { lifted: Mesh; section: SectionCoords };

/**
 * Which side of the water each blended see-through fragment draws on,
 * decided per pixel.
 *
 * Water writes no depth and composites a copy of everything drawn before it
 * as its refraction, so a pane fragment behind the nearest water face has to
 * draw before the water, inside that copy, and one in front of it after the
 * water, or the water paints over it. Which one a face is depends on where
 * the camera stands: the floor of a glass tunnel under a pool is behind the
 * surface seen from above and in front of the water seen from inside the
 * tunnel, so no answer per face holds.
 *
 * Before the frame, `render` draws the depth of the water near the panes in
 * view into a texture, with the water's own vertex shader so the waves
 * match. Every pane mesh then draws twice from the same buffers: itself,
 * before the water, keeping the fragments behind that depth, and its lifted
 * child, after the water, keeping the rest. A material fork per side carries
 * the test, so neither draw changes a uniform mid-frame.
 */
export class WaterDepthPass {
  private readonly scene = new Scene();
  // Three releases the compiled draws when their geometry dies. Keep one
  // triangle per vertex layout until this pass goes away.
  private readonly warmLayouts = new Map<string, BufferGeometry>();
  /** Each water mesh's stand-in in the depth scene, by section. */
  private readonly water = new Map<string, Map<Mesh, Mesh>>();
  private readonly panes = new Map<Mesh, Pane>();
  /**
   * A GPU fluid draw's stand-in shares its geometry and culls it for this
   * pass's camera. Only a bucket dedicated to windows draws exits too.
   */
  private readonly buckets = new Map<Mesh, Mesh>();
  private readonly windowBuckets = new Map<
    Mesh,
    Pick<GpuTerrainBucket, "hasSection" | "stats">
  >();
  private readonly depthMaterials = new WeakMap<Material, ChunkMaterial>();
  private readonly exitMaterials = new WeakMap<Material, ChunkMaterial>();
  /** Per section, how many of its water meshes have a face against a window. */
  private readonly windowed = new Map<string, number>();
  /** Every section around a windowed one; rebuilt when `windowed` changes. */
  private exitSections: Set<string> | null = null;
  private readonly forks = new WeakMap<
    Material,
    { behind: ChunkMaterial; front: ChunkMaterial }
  >();
  private target: RenderTarget | null = null;
  private exitTarget: RenderTarget | null = null;
  private drawnCamera: Camera | null = null;
  private readonly drawnView = new Matrix4();
  private readonly drawnProjection = new Matrix4();
  private checkedFrame = -1;
  private shown: Mesh[] = [];
  private readonly frustum = new Frustum();
  private readonly viewProjection = new Matrix4();
  private readonly size = new Vector2();
  private readonly near = new Set<string>();

  constructor(
    private readonly uniforms: WaterDepthUniforms,
    private readonly sectionOf: (mesh: Mesh) => SectionCoords,
    private readonly cullGpuWater = false,
  ) {
    this.scene.matrixWorldAutoUpdate = false;
  }

  /** A water mesh: its depth is drawn while a pane near it is in view. */
  addWater(mesh: Mesh) {
    const [cx, level, cz] = this.sectionOf(mesh);
    const key = sectionKey(cx, level, cz);
    const water = mesh.material as ChunkMaterial;
    const standIn = new Mesh(mesh.geometry, this.depthMaterialFor(water));
    standIn.userData = {
      depthMaterial: standIn.material,
      exitMaterial: this.exitMaterialFor(water),
    };
    standIn.matrixAutoUpdate = false;
    standIn.matrixWorldAutoUpdate = false;
    standIn.visible = false;
    this.scene.add(standIn);

    let section = this.water.get(key);
    if (!section) {
      section = new Map();
      this.water.set(key, section);
    }
    section.set(mesh, standIn);

    const isWindowed = holdsPaneFaces(mesh.geometry);
    if (isWindowed) {
      this.windowed.set(key, (this.windowed.get(key) ?? 0) + 1);
      this.exitSections = null;
    }

    mesh.geometry.addEventListener("dispose", () => {
      this.scene.remove(standIn);
      const current = this.water.get(key);
      current?.delete(mesh);
      if (current?.size === 0) this.water.delete(key);
      if (isWindowed) {
        const left = (this.windowed.get(key) ?? 1) - 1;
        if (left > 0) {
          this.windowed.set(key, left);
        } else {
          this.windowed.delete(key);
          this.exitSections = null;
        }
      }
    });
  }

  /** A GPU-drawn fluid's mesh; `cull` packs its sections for a camera. */
  addGpuWater(
    mesh: Mesh,
    cull: (renderer: Renderer, camera: Camera) => void,
    windows?: Pick<GpuTerrainBucket, "hasSection" | "stats">,
  ) {
    const water = mesh.material as ChunkMaterial;
    const standIn = new Mesh(mesh.geometry, this.depthMaterialFor(water));
    standIn.matrixAutoUpdate = false;
    standIn.matrixWorldAutoUpdate = false;
    standIn.frustumCulled = false;
    standIn.visible = false;
    // Its depth material places vertices by the bucket's section records.
    standIn.userData.gpuTerrain = mesh.userData.gpuTerrain;
    if (windows) {
      standIn.userData.depthMaterial = standIn.material;
      standIn.userData.exitMaterial = this.exitMaterialFor(water);
      this.windowBuckets.set(mesh, windows);
    }
    standIn.onBeforeRender = (renderer, _scene, camera) =>
      cull(renderer as unknown as Renderer, camera);
    this.scene.add(standIn);
    this.buckets.set(mesh, standIn);
  }

  removeGpuWater(mesh: Mesh) {
    const standIn = this.buckets.get(mesh);
    if (!standIn) return;
    this.scene.remove(standIn);
    this.buckets.delete(mesh);
    this.windowBuckets.delete(mesh);
  }

  /**
   * A blended see-through mesh: it takes the fork that keeps what is behind
   * the water, and a child that draws the rest after the water. Returns the
   * child.
   */
  addPane(mesh: Mesh): Mesh {
    const { behind, front } = this.forksOf(mesh.material as ChunkMaterial);
    mesh.material = behind;

    const source = mesh.geometry;
    const geometry = shareBuffers(source);
    const lifted = new Mesh(geometry, front);
    lifted.renderOrder = TRANSPARENT_OVER_FLUID_RENDER_ORDER;
    lifted.matrixAutoUpdate = false;
    lifted.userData = { isLiftedPane: true };
    mesh.add(lifted);

    this.panes.set(mesh, { lifted, section: this.sectionOf(mesh) });
    source.addEventListener("dispose", () => {
      geometry.dispose();
      this.panes.delete(mesh);
    });
    return lifted;
  }

  /** The child that draws `mesh`'s part in front of the water, if a pane. */
  liftedOf(mesh: Mesh): Mesh | null {
    return this.panes.get(mesh)?.lifted ?? null;
  }

  /**
   * Before a pane mesh draws: which of its two draws run. Checks once a
   * render that the depth was drawn for this very camera; for another
   * camera, or one that has moved since, every pane falls back to drawing
   * before the water.
   */
  prepareDraw(renderer: Renderer, camera: Camera, mesh: Mesh, lifted: Mesh) {
    const frame = renderer.info.frame;
    if (frame !== this.checkedFrame) {
      this.checkedFrame = frame;
      this.checkRender(renderer, camera);
    }
    const counts = paneDrawCounts(this.uniforms.waterDepthState.value);
    mesh.geometry.setDrawRange(0, counts.pane);
    lifted.geometry.setDrawRange(0, counts.lifted);
  }

  /** The depth drawn by the last {@link render}, while it holds water. */
  get depthTexture(): Texture | null {
    return this.uniforms.waterDepthState.value === WATER_DEPTH_DRAWN
      ? this.target?.depthTexture ?? null
      : null;
  }

  /**
   * Draws the depth of the water near the panes in view (`"panes"`), or of
   * all the water in view (`"all"`), for `camera`. Call it once a frame,
   * before the scene renders with that camera.
   */
  render(renderer: Renderer, camera: Camera, scope: "panes" | "all" = "panes") {
    const state = this.uniforms.waterDepthState;
    for (const standIn of this.shown) standIn.visible = false;
    this.shown = [];
    this.checkedFrame = -1;
    this.uniforms.waterExitReady.value = 0;

    if (!(camera as PerspectiveCamera).isPerspectiveCamera) {
      this.drawnCamera = null;
      state.value = WATER_DEPTH_UNKNOWN;
      return;
    }
    const perspective = camera as PerspectiveCamera;
    perspective.updateWorldMatrix(true, false);
    this.drawnCamera = camera;
    this.drawnView.copy(camera.matrixWorldInverse);
    this.drawnProjection.copy(camera.projectionMatrix);

    this.viewProjection.multiplyMatrices(
      camera.projectionMatrix,
      camera.matrixWorldInverse,
    );
    this.frustum.setFromProjectionMatrix(this.viewProjection);

    this.near.clear();
    if (scope === "all") {
      for (const key of this.water.keys()) this.near.add(key);
    } else {
      for (const [mesh, pane] of this.panes) {
        if (!isShown(mesh) || !this.frustum.intersectsObject(mesh)) continue;
        for (const key of sectionsAround(pane.section)) this.near.add(key);
      }
    }
    for (const key of this.near) {
      const section = this.water.get(key);
      if (!section) continue;
      for (const [mesh, standIn] of section) {
        if (!isShown(mesh) || !this.frustum.intersectsObject(mesh)) continue;
        standIn.matrixWorld.copy(mesh.matrixWorld);
        standIn.visible = true;
        this.shown.push(standIn);
      }
    }
    if (scope === "all" || this.near.size > 0) {
      // The renderer can replace the camera or change its projection
      // before drawing. In that case keep the normal depth passes.
      const checkSections =
        this.cullGpuWater &&
        !(camera as { isArrayCamera?: boolean }).isArrayCamera &&
        !renderer.xr?.isPresenting &&
        !renderer.reversedDepthBuffer &&
        renderer.coordinateSystem === camera.coordinateSystem;
      for (const [mesh, standIn] of this.buckets) {
        if (!isShown(mesh)) continue;
        if (checkSections) {
          // A bucket has infinite mesh bounds, even when all its live
          // sections are hidden. Its section records are authoritative.
          const gpu: GpuTerrainBucket | undefined = standIn.userData.gpuTerrain;
          if (gpu?.hasDrawnSection?.(camera, this.viewProjection) === false)
            continue;
        }
        // A bucket swaps its geometry when it grows.
        standIn.geometry = mesh.geometry;
        standIn.matrixWorld.copy(mesh.matrixWorld);
        standIn.visible = true;
        this.shown.push(standIn);
      }
    }
    if (this.shown.length === 0) {
      state.value = WATER_DEPTH_DRY;
      return;
    }

    const size = renderer.getDrawingBufferSize(this.size);
    const target = this.targetOfSize(Math.floor(size.x), Math.floor(size.y));
    const previousTarget = renderer.getRenderTarget();
    const previousAutoClear = renderer.autoClear;
    renderer.setRenderTarget(target);
    renderer.autoClear = false;
    renderClearing(renderer, this.scene, camera, { depth: true });
    this.renderExit(renderer, camera, size);
    renderer.autoClear = previousAutoClear;
    renderer.setRenderTarget(previousTarget);

    this.uniforms.waterDepth.value = target.depthTexture;
    this.uniforms.waterDepthClip.value.set(perspective.near, perspective.far);
    state.value = WATER_DEPTH_DRAWN;
  }

  /**
   * An individual water mesh can border a GPU window. Query the bucket's
   * live slots for these rare mixed sections, so edits and chunk unloads
   * need no second copy of the membership list. Water-depth section keys
   * use x,level,z while GPU slots use x,z,level.
   */
  private bordersGpuWindow(key: string) {
    const [cx, level, cz] = key.split(",").map(Number);
    for (const bucket of this.windowBuckets.values()) {
      for (let x = cx - 1; x <= cx + 1; x++) {
        for (let z = cz - 1; z <= cz + 1; z++) {
          for (let y = level - 1; y <= level + 1; y++) {
            if (bucket.hasSection(`${x},${z},${y}`)) return true;
          }
        }
      }
    }
    return false;
  }

  /**
   * Where the water held by the windows in view ends behind each pixel: the
   * nearest back face of the water around every section with a pane face.
   * A ray in through a window leaves through one of them (the far wall,
   * the surface from below) unless something in the tank stops it first,
   * which the frame's own depth answers. Water with no window near draws
   * nothing here, so an open sea costs no second pass.
   */
  private renderExit(renderer: Renderer, camera: Camera, size: Vector2) {
    const hasBuckets = this.windowBuckets.size > 0;
    if (this.windowed.size === 0 && !hasBuckets) return;
    if (!this.exitSections) {
      this.exitSections = new Set();
      for (const key of this.windowed.keys()) {
        const [cx, level, cz] = key.split(",").map(Number);
        for (const around of sectionsAround([cx, level, cz])) {
          this.exitSections.add(around);
        }
      }
    }
    const exits: Mesh[] = [];
    // The depth draw already synchronized geometry, transform, visibility
    // and this camera's packed indices, including a bucket that just grew.
    for (const [mesh, windows] of this.windowBuckets) {
      const standIn = this.buckets.get(mesh);
      if (standIn?.visible && windows.stats.sections > 0) exits.push(standIn);
    }
    const keys = hasBuckets ? this.water.keys() : this.exitSections;
    for (const key of keys) {
      if (
        hasBuckets &&
        !this.exitSections.has(key) &&
        !this.bordersGpuWindow(key)
      )
        continue;
      const section = this.water.get(key);
      if (!section) continue;
      for (const [mesh, standIn] of section) {
        if (!isShown(mesh) || !this.frustum.intersectsObject(mesh)) continue;
        standIn.matrixWorld.copy(mesh.matrixWorld);
        exits.push(standIn);
      }
    }
    if (exits.length > 0) {
      for (const standIn of this.shown) standIn.visible = false;
      for (const standIn of exits) {
        standIn.material = standIn.userData.exitMaterial as Material;
        standIn.visible = true;
      }
      const target = this.exitTargetOfSize(
        Math.floor(size.x),
        Math.floor(size.y),
      );
      renderer.setRenderTarget(target);
      renderClearing(renderer, this.scene, camera, { depth: true });
      this.uniforms.waterExitDepth.value = target.depthTexture;
      this.uniforms.waterExitReady.value = 1;
    }
    for (const standIn of exits) {
      standIn.material = standIn.userData.depthMaterial as Material;
      standIn.visible = false;
    }
    for (const standIn of this.shown) standIn.visible = true;
  }

  /**
   * Links the depth programs of every fluid in `fluids` before any of its
   * water is in the scene. A stand-in's material is made when its first
   * water mesh arrives, so a fluid first met in play (a lava lake the
   * player walks up to) linked its two programs in that frame, and the
   * GPU process's link held up the frame's next upload for 150-250 ms.
   * Compiled the way {@link render} draws them: against this pass's own
   * scene (no lights, no fog) with a render target bound.
   */
  async compileFor(
    renderer: Renderer,
    camera: Camera,
    fluids: Iterable<ChunkMaterial>,
    warmWindowBuckets = false,
  ) {
    const warm = new Scene();
    warm.matrixWorldAutoUpdate = false;
    const add = (
      water: ChunkMaterial,
      geometry: BufferGeometry,
      gpu?: Mesh,
    ) => {
      for (const material of [
        this.depthMaterialFor(water),
        this.exitMaterialFor(water),
      ]) {
        const stand = new Mesh(geometry, material);
        stand.frustumCulled = false;
        if (gpu) stand.userData.gpuTerrain = gpu.userData.gpuTerrain;
        warm.add(stand);
      }
    };
    for (const water of fluids) {
      // Before the first column arrives we cannot know if it carries
      // regional colour. That extra vertex stream keys both depth draws.
      const isQuantized = water.userData.isQuantized === true;
      for (const hasBiomeTint of [true, false]) {
        const layout = `${isQuantized}/${hasBiomeTint}`;
        let geometry = this.warmLayouts.get(layout);
        if (!geometry) {
          geometry = makeChunkStandInGeometry({ isQuantized, hasBiomeTint });
          this.warmLayouts.set(layout, geometry);
        }
        add(water, geometry);
      }
    }
    if (warmWindowBuckets) {
      // Open water has the same layout and shader as a windowed bucket
      // first encountered later. Borrow the live geometry, never dispose it.
      for (const mesh of this.buckets.keys()) {
        add(mesh.material as ChunkMaterial, mesh.geometry, mesh);
      }
    }
    if (warm.children.length === 0) return;
    const previousTarget = renderer.getRenderTarget();
    const target = this.target ?? this.targetOfSize(1, 1);
    renderer.initRenderTarget(target);
    renderer.setRenderTarget(target);
    try {
      return renderer.compileAsync(warm, camera, this.scene);
    } finally {
      renderer.setRenderTarget(previousTarget);
    }
  }

  dispose() {
    for (const geometry of this.warmLayouts.values()) geometry.dispose();
    this.warmLayouts.clear();
    this.target?.dispose();
    this.target = null;
    this.exitTarget?.dispose();
    this.exitTarget = null;
  }

  private checkRender(renderer: Renderer, camera: Camera) {
    const state = this.uniforms.waterDepthState;
    if (state.value === WATER_DEPTH_UNKNOWN) return;
    if (
      camera !== this.drawnCamera ||
      !camera.matrixWorldInverse.equals(this.drawnView) ||
      !camera.projectionMatrix.equals(this.drawnProjection)
    ) {
      state.value = WATER_DEPTH_UNKNOWN;
      this.uniforms.waterExitReady.value = 0;
      return;
    }
    const target = renderer.getRenderTarget();
    if (target) {
      this.uniforms.waterDepthViewport.value.set(target.width, target.height);
    } else {
      renderer.getDrawingBufferSize(this.uniforms.waterDepthViewport.value);
    }
  }

  private targetOfSize(width: number, height: number) {
    if (this.target?.width === width && this.target.height === height) {
      return this.target;
    }
    this.target?.dispose();
    this.target = makeDepthTarget(width, height);
    return this.target;
  }

  private exitTargetOfSize(width: number, height: number) {
    if (this.exitTarget?.width === width && this.exitTarget.height === height) {
      return this.exitTarget;
    }
    this.exitTarget?.dispose();
    this.exitTarget = makeDepthTarget(width, height);
    return this.exitTarget;
  }

  /**
   * The water's own vertex shader (its waves move the surface) over a
   * fragment stage that writes nothing but depth. Both sides: the nearest
   * water face is the surface's top from above and its underside from
   * below, where the water itself draws back faces.
   */
  private depthMaterialFor(water: ChunkMaterial) {
    const cached = this.depthMaterials.get(water);
    if (cached) return cached;
    const depth = water.fork();
    depth.setVariant({ depthOnly: true });
    depth.side = DoubleSide;
    depth.transparent = false;
    depth.depthWrite = true;
    this.depthMaterials.set(water, depth);
    return depth;
  }

  /** {@link depthMaterialFor}, drawing only the water's back faces. */
  private exitMaterialFor(water: ChunkMaterial) {
    const cached = this.exitMaterials.get(water);
    if (cached) return cached;
    const exit = this.depthMaterialFor(water).fork();
    exit.side = BackSide;
    this.exitMaterials.set(water, exit);
    return exit;
  }

  private forksOf(material: ChunkMaterial) {
    let forks = this.forks.get(material);
    if (!forks) {
      const behind = forkChunkMaterial(material);
      behind.waterDepthSide = WATER_DEPTH_SIDE_BEHIND;
      forwardDraws(behind, material);
      const front = forkChunkMaterial(material);
      front.waterDepthSide = WATER_DEPTH_SIDE_FRONT;
      forwardDraws(front, material);
      forks = { behind, front };
      this.forks.set(material, forks);
    }
    return forks;
  }
}

function makeDepthTarget(width: number, height: number) {
  const depthTexture = new DepthTexture(width, height, FloatType);
  depthTexture.minFilter = NearestFilter;
  depthTexture.magFilter = NearestFilter;
  return new RenderTarget(width, height, {
    format: RedFormat,
    type: UnsignedByteType,
    depthBuffer: true,
    depthTexture,
    generateMipmaps: false,
    minFilter: NearestFilter,
    magFilter: NearestFilter,
  });
}
