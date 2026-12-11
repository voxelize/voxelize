/**
 * The frame's CPU work in a dense world, counted and (on request) timed.
 *
 * One synthetic world stands in for a consumer's busiest scene: a disc of
 * terrain chunks, the furniture of chunks the player has flown past (hidden,
 * kept for when they come back) beside the furniture still in view, walking
 * creatures, a warmed instanced roster that is mostly empty, and a few
 * see-through panes casting into the coloured-light layer. Each frame the
 * camera flies on and the loop's CPU-side passes run as a frame runs them:
 * the world-matrix walk, the light pass over every shined object, and the
 * shadow cascades with the coloured-light layer.
 *
 * The census counts the work each pass does per frame (matrix updates,
 * light writes, objects the coloured-light passes walk) and holds it to the
 * budget in `frame-work-census.json`: a change that makes a frame walk,
 * relight or redraw what it did not before fails here, on any machine, with
 * no GPU and no clock. When a change means to do more work, re-pin with
 * `VOXELIZE_FRAME_CENSUS_UPDATE=1` and say why in the commit.
 *
 * `VOXELIZE_FRAME_BENCH=<file>` also times each pass (several runs, median
 * per frame) and writes the numbers to `<file>`: the A/B benchmark the
 * engine's frame-time work is measured with (run the same file against the
 * code before and after).
 */
import fs from "node:fs";
import path from "node:path";

import {
  BoxGeometry,
  Color,
  type Material,
  Matrix4,
  Mesh,
  MeshBasicNodeMaterial,
  Object3D,
  PerspectiveCamera,
  type RenderTarget,
  Scene,
  Vector3,
  type WebGPURenderer,
} from "three/webgpu";
import { describe, expect, it } from "vitest";

import { LightShined } from "../../libs/effects/light-shined";
import { InstancedEntityRoster } from "../../libs/instancing/instanced-entity-roster";
import * as utils from "../../utils";

import { StaticGroup } from "./chunk";
import { CSMRenderer } from "./csm-renderer";
import { LightCones } from "./light-cones";

import type { World } from "./index";

const BUDGET_PATH = path.join(__dirname, "frame-work-census.json");
/** A count may grow this much past its budget before the census fails. */
const TOLERANCE = 1.15;

/** The dense world's size: a 12-chunk disc, a long flight's furniture. */
export const DENSE_WORLD = Object.freeze({
  chunks: 450,
  meshesPerChunk: 6,
  furniture: 500,
  /** Share of the furniture whose chunks the player has left. */
  hiddenFurniture: 0.85,
  partsPerFurniture: 5,
  creatures: 60,
  bonesPerCreature: 12,
  rosterPools: 150,
  meshesPerPool: 3,
  poolsInUse: 20,
  panes: 40,
  frames: 120,
});

const SUN = new Vector3(-0.4, -1, 0.3).normalize();

/** The parts of `utils` a version of the engine may not have yet. */
const shownWalk = (utils as Record<string, unknown>).updateShownMatrixWorld as
  | ((node: Object3D, force?: boolean) => void)
  | undefined;

/** A container that parks what it hides, walked the way the engine offers. */
class Furniture extends StaticGroup {}
class ShownFurniture extends Object3D {
  override updateMatrixWorld(force?: boolean) {
    if (shownWalk) shownWalk(this, force === true);
    else super.updateMatrixWorld(force);
  }
}

const makeWorld = () => {
  const world = {
    chunkRenderer: {
      uniforms: {
        sunlightIntensity: { value: 1 },
        minLightLevel: { value: 0.1 },
        baseAmbient: { value: 0.1 },
      },
      shaderLightingUniforms: {
        sunColor: { value: new Color(1, 1, 1) },
        ambientColor: { value: new Color(0.4, 0.4, 0.4) },
        sunDirection: { value: new Vector3(0, 1, 0) },
        shadowStrength: { value: 1 },
      },
    },
    options: { maxLightLevel: 15 },
    csmRenderer: {},
    lightCones: new LightCones(),
    localLights: {
      options: { maskKnee: 0.25 },
      blockLightOwnership: 0,
      queryLocalLights: () => undefined,
    },
    // Light that varies over the ground, so samples differ by place.
    getLightValuesAt: (x: number, _y: number, z: number) => ({
      red: Math.abs(Math.floor(x / 7)) % 4,
      green: 0,
      blue: Math.abs(Math.floor(z / 9)) % 3,
      sunlight: 15,
    }),
    measureWaterColumnAt: () => null,
    raycastVoxels: () => null,
  };
  return world as unknown as World;
};

/**
 * A renderer that walks a scene the way three's render lists do (hidden
 * subtrees skipped, every visible mesh handed to the render-object function
 * or counted as a draw), so a pass costs what walking its scene costs.
 */
const makeRenderer = (counts: { visits: number }) => {
  let target: RenderTarget | null = null;
  let renderObjectFunction: ((...args: unknown[]) => void) | null = null;
  const walk = (object: Object3D, scene: Scene) => {
    counts.visits += 1;
    const mesh = object as Mesh;
    if (mesh.isMesh) {
      if (renderObjectFunction) {
        renderObjectFunction(
          object,
          scene,
          null,
          mesh.geometry,
          mesh.material,
          null,
          null,
          null,
          "default",
        );
      }
    }
    const children = object.children;
    for (let i = 0; i < children.length; i++) {
      if (children[i].visible) walk(children[i], scene);
    }
  };
  const stub = {
    autoClear: true,
    autoClearColor: true,
    autoClearDepth: true,
    autoClearStencil: true,
    setRenderTarget: (next: RenderTarget | null) => {
      target = next;
    },
    getRenderTarget: () => target,
    cameras: [] as unknown[],
    clear: () => undefined,
    getClearColor: (color: Color) => color,
    getClearAlpha: () => 1,
    setClearColor: () => undefined,
    getRenderObjectFunction: () => renderObjectFunction,
    setRenderObjectFunction: (fn: ((...args: unknown[]) => void) | null) => {
      renderObjectFunction = fn;
    },
    renderObject: () => undefined,
    render: (scene: Scene) => {
      const children = scene.children;
      for (let i = 0; i < children.length; i++) {
        if (children[i].visible) walk(children[i], scene);
      }
    },
  };
  return stub as unknown as WebGPURenderer;
};

const box = new BoxGeometry();
const mesh = (material: Material, name = "") => {
  const made = new Mesh(box, material);
  made.name = name;
  return made;
};

/** The dense world, built the same way every time. */
const buildDenseWorld = () => {
  const n = DENSE_WORLD;
  const scene = new Scene();
  // As the engine's world scene: at the origin for good, walked once a frame.
  scene.matrixAutoUpdate = false;
  const world = makeWorld();
  const shined = new LightShined(world, { sampleIntervalFrames: 8 });
  const opaque = new MeshBasicNodeMaterial();
  opaque.name = "opaque";
  const glassMaterial = new MeshBasicNodeMaterial();
  glassMaterial.name = "glass";

  // Terrain: a disc of chunks at fixed places, a few see-through panes.
  const side = Math.ceil(Math.sqrt(n.chunks));
  let panes = 0;
  for (let c = 0; c < n.chunks; c++) {
    const chunk = new StaticGroup();
    chunk.position.set(
      ((c % side) - side / 2) * 16,
      0,
      (Math.floor(c / side) - side / 2) * 16,
    );
    for (let m = 0; m < n.meshesPerChunk; m++) chunk.add(mesh(opaque));
    if (panes < n.panes && c % Math.floor(n.chunks / n.panes) === 0) {
      chunk.add(mesh(glassMaterial, "glass"));
      panes += 1;
    }
    scene.add(chunk);
  }

  // Furniture: most of it from chunks left behind, hidden.
  const furniture = new ShownFurniture();
  furniture.matrixAutoUpdate = false;
  for (let f = 0; f < n.furniture; f++) {
    const piece = new Furniture();
    piece.position.set((f % 40) * 13 - 260, 70, Math.floor(f / 40) * 17 - 100);
    for (let p = 0; p < n.partsPerFurniture; p++) {
      const part = mesh(new MeshBasicNodeMaterial());
      part.position.set(0, p * 0.1, 0);
      piece.add(part);
    }
    piece.visible = f >= n.furniture * n.hiddenFurniture;
    furniture.add(piece);
    shined.add(piece);
  }
  scene.add(furniture);

  // Creatures: walking, each a shined root of bones.
  const creatures: Object3D[] = [];
  for (let c = 0; c < n.creatures; c++) {
    const body = new Object3D();
    body.position.set((c % 10) * 9 - 45, 70, Math.floor(c / 10) * 11 - 30);
    let parent: Object3D = body;
    for (let b = 0; b < n.bonesPerCreature; b++) {
      const bone = mesh(new MeshBasicNodeMaterial());
      bone.position.set(0, 0.2, 0);
      parent.add(bone);
      if (b % 3 === 2) parent = bone;
    }
    scene.add(body);
    shined.add(body);
    creatures.push(body);
  }

  // A warmed instanced roster, mostly waiting for its first instance.
  const roster = new InstancedEntityRoster();
  for (let p = 0; p < n.rosterPools; p++) {
    const pool = new Object3D();
    for (let m = 0; m < n.meshesPerPool; m++) {
      const instanced = mesh(opaque) as Mesh & {
        isInstancedMesh?: boolean;
        count?: number;
      };
      instanced.visible = p < n.poolsInUse;
      pool.add(instanced);
    }
    roster.add(pool);
  }
  scene.add(roster);

  const csm = new CSMRenderer();
  csm.setTranslucentCasters({
    materialFor: (object) => (object.name === "glass" ? glassMaterial : null),
    latticeMaterialFor: (object) =>
      object.name === "glass" ? glassMaterial : null,
  });
  const camera = new PerspectiveCamera(75, 16 / 9, 0.1, 1000);
  return { scene, shined, creatures, csm, camera };
};

type Census = {
  matrixOps: number;
  lightWrites: number;
  traversals: number;
  layerVisits: number;
  shadowVisits: number;
};

type FrameTimes = {
  walkMs: number;
  lightMs: number;
  shadowMs: number;
  totalMs: number;
};

/** Counts calls of a prototype method while `run` runs. */
const counting = <T extends object>(
  proto: T,
  names: (keyof T)[],
  run: () => void,
) => {
  const originals = names.map((name) => proto[name]);
  let calls = 0;
  names.forEach((name, i) => {
    const original = originals[i] as unknown as (...args: unknown[]) => unknown;
    (proto as Record<keyof T, unknown>)[name] = function (
      this: unknown,
      ...args: unknown[]
    ) {
      calls += 1;
      return original.apply(this, args);
    };
  });
  try {
    run();
  } finally {
    names.forEach((name, i) => {
      (proto as Record<keyof T, unknown>)[name] = originals[i];
    });
  }
  return calls;
};

/** Flies the dense world for `frames` frames; per-frame counts or times. */
const fly = (frames: number, mode: "count" | "time") => {
  const built = buildDenseWorld();
  const { scene, shined, creatures, csm, camera } = built;
  const visits = { visits: 0 };
  const renderer = makeRenderer(visits);
  const census: Census = {
    matrixOps: 0,
    lightWrites: 0,
    traversals: 0,
    layerVisits: 0,
    shadowVisits: 0,
  };
  const times: FrameTimes[] = [];
  const step = (frame: number) => {
    // The camera flies on; the creatures walk.
    camera.position.set(frame * 0.25, 90, frame * 0.1);
    camera.lookAt(frame * 0.25 + 20, 70, frame * 0.1 + 10);
    camera.updateMatrixWorld();
    for (let c = 0; c < creatures.length; c++) {
      creatures[c].position.x += 0.05;
      creatures[c].rotation.y += 0.01;
    }
  };
  // Warm up: the light pass settles, the cascades draw once.
  for (let frame = 0; frame < 30; frame++) {
    step(frame);
    scene.updateMatrixWorld();
    shined.update();
    csm.update(camera, SUN, camera.position);
    csm.render(renderer, scene);
  }
  for (let frame = 30; frame < 30 + frames; frame++) {
    step(frame);
    if (mode === "count") {
      census.matrixOps += counting(
        Matrix4.prototype,
        ["multiplyMatrices", "compose"],
        () => scene.updateMatrixWorld(),
      );
      let traversals = 0;
      census.lightWrites += counting(Color.prototype, ["lerp", "copy"], () => {
        traversals = counting(Object3D.prototype, ["traverse"], () =>
          shined.update(),
        );
      });
      census.traversals += traversals;
      const before = visits.visits;
      const layer = { visits: 0 };
      const render = csm as unknown as {
        renderTranslucentCasters?: (...a: unknown[]) => void;
      };
      const original = render.renderTranslucentCasters;
      if (original) {
        render.renderTranslucentCasters = function (
          this: unknown,
          ...args: unknown[]
        ) {
          const start = visits.visits;
          original.apply(this, args);
          layer.visits += visits.visits - start;
        };
      }
      csm.update(camera, SUN, camera.position);
      csm.render(renderer, scene);
      if (original) render.renderTranslucentCasters = original;
      census.layerVisits += layer.visits;
      census.shadowVisits += visits.visits - before - layer.visits;
    } else {
      const t0 = performance.now();
      scene.updateMatrixWorld();
      const t1 = performance.now();
      shined.update();
      const t2 = performance.now();
      csm.update(camera, SUN, camera.position);
      csm.render(renderer, scene);
      const t3 = performance.now();
      times.push({
        walkMs: t1 - t0,
        lightMs: t2 - t1,
        shadowMs: t3 - t2,
        totalMs: t3 - t0,
      });
    }
  }
  const perFrame = (value: number) => Math.round((value / frames) * 10) / 10;
  return {
    census: {
      matrixOps: perFrame(census.matrixOps),
      lightWrites: perFrame(census.lightWrites),
      traversals: perFrame(census.traversals),
      layerVisits: perFrame(census.layerVisits),
      shadowVisits: perFrame(census.shadowVisits),
    },
    times,
  };
};

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

describe("the frame's CPU work in a dense world", () => {
  it("stays within its counted budget", () => {
    if (!shownWalk) return; // an engine without the hidden-object walk has no budget here
    const { census } = fly(DENSE_WORLD.frames, "count");
    if (process.env.VOXELIZE_FRAME_CENSUS_UPDATE === "1") {
      fs.writeFileSync(
        BUDGET_PATH,
        `${JSON.stringify({ perFrame: census }, null, 2)}\n`,
      );
    }
    const budget = JSON.parse(fs.readFileSync(BUDGET_PATH, "utf8"))
      .perFrame as Census;
    const over = (Object.keys(budget) as (keyof Census)[]).filter(
      (key) => census[key] > budget[key] * TOLERANCE + 0.5,
    );
    expect(
      over.map(
        (key) =>
          `${key}: ${census[key]} per frame against a budget of ${budget[key]}`,
      ),
    ).toEqual([]);
  });

  it.runIf(!!process.env.VOXELIZE_FRAME_BENCH)(
    "times each pass (benchmark)",
    () => {
      const runs = Number(process.env.VOXELIZE_FRAME_BENCH_RUNS ?? 5);
      const results: Record<keyof FrameTimes, number>[] = [];
      for (let run = 0; run < runs; run++) {
        const { times } = fly(DENSE_WORLD.frames, "time");
        results.push({
          walkMs: median(times.map((t) => t.walkMs)),
          lightMs: median(times.map((t) => t.lightMs)),
          shadowMs: median(times.map((t) => t.shadowMs)),
          totalMs: median(times.map((t) => t.totalMs)),
        });
      }
      const summary = {
        engine: shownWalk ? "with the hidden-object walk" : "without it",
        runs,
        frames: DENSE_WORLD.frames,
        medianOfRuns: {
          walkMs: median(results.map((r) => r.walkMs)),
          lightMs: median(results.map((r) => r.lightMs)),
          shadowMs: median(results.map((r) => r.shadowMs)),
          totalMs: median(results.map((r) => r.totalMs)),
        },
        perRun: results,
        census: fly(DENSE_WORLD.frames, "count").census,
      };
      fs.writeFileSync(
        process.env.VOXELIZE_FRAME_BENCH as string,
        JSON.stringify(summary, null, 2),
      );
    },
  );
});
