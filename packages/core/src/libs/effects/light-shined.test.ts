import {
  BoxGeometry,
  Color,
  type Material,
  Mesh,
  MeshBasicNodeMaterial,
  Object3D,
  Scene,
  Vector3,
} from "three/webgpu";
import { describe, expect, it, vi } from "vitest";

import type { World } from "../../core";
import { RawChunk } from "../../core/world/raw-chunk";
import { isLightConesCovered, LightCones } from "../../core/world/light-cones";
import { entityLightOriginalOf } from "../../core/world/shading/entity-light";
import { ownUniform } from "../../core/world/shading/uniforms";

import { LightShined } from "./light-shined";

type LightValues = {
  red: number;
  green: number;
  blue: number;
  sunlight: number;
};
type LocalLightOut = {
  color: [number, number, number];
  count: number;
  claim: number;
  windowFade: number;
};

const makeWorld = (
  over: {
    light?: LightValues;
    sunlightIntensity?: number;
    localLight?: { color: [number, number, number]; claim: number };
  } = {},
) => {
  const counter = { raycasts: 0 };
  const world = {
    chunkRenderer: {
      uniforms: {
        sunlightIntensity: { value: over.sunlightIntensity ?? 1 },
        minLightLevel: { value: 0.1 },
        baseAmbient: { value: 0.1 },
      },
      shaderLightingUniforms: {
        sunColor: { value: new Color(1, 1, 1) },
        ambientColor: { value: new Color(0.4, 0.4, 0.4) },
        sunDirection: { value: new Vector3(0, 1, 0) },
        shadowStrength: { value: 1 },
      },
    } as World["chunkRenderer"],
    options: { maxLightLevel: 15 } as World["options"],
    csmRenderer: {} as World["csmRenderer"],
    lightCones: new LightCones(),
    localLights: {
      options: { maskKnee: 0.25 } as World["localLights"]["options"],
      blockLightOwnership: over.localLight ? 1 : 0,
      queryLocalLights: (_pos: Vector3, out: LocalLightOut) => {
        if (!over.localLight) return;
        out.color[0] = over.localLight.color[0];
        out.color[1] = over.localLight.color[1];
        out.color[2] = over.localLight.color[2];
        out.count = 1;
        out.claim = over.localLight.claim;
        out.windowFade = 1;
      },
    } as Partial<World["localLights"]> as World["localLights"],
    getLightValuesAt: () =>
      over.light ?? { red: 0, green: 0, blue: 0, sunlight: 15 },
    measureWaterColumnAt: () => null,
    raycastVoxels: () => {
      counter.raycasts += 1;
      return null;
    },
  };
  return { counter, world: world as Partial<World> as World };
};

/** The multiplier a mesh under the effect ends up with after one update. */
const litColorOf = (shined: LightShined) => {
  const parent = new Object3D();
  const mesh = new Mesh(new BoxGeometry(), new MeshBasicNodeMaterial());
  parent.add(mesh);
  shined.add(mesh);
  shined.update();
  const uniforms = mesh.userData.lightUniforms as { value: Color }[];
  expect(uniforms).toHaveLength(1);
  return uniforms[0].value;
};

/** Whether the effect composed its voxel light into `material`. */
const isLit = (material: Material) =>
  entityLightOriginalOf(material as MeshBasicNodeMaterial) !== null;

/** A colour node a material is built with, to tell its own nodes apart. */
const ownColorNode = () =>
  ownUniform(
    new Color(0.3, 0.6, 0.9),
  ) as unknown as MeshBasicNodeMaterial["colorNode"];

const makeShinedObject = (shined: LightShined) => {
  const parent = new Object3D();
  const obj = new Object3D();
  parent.add(obj);
  shined.add(obj);
  return obj;
};

describe("LightShined packed samples", () => {
  it("requests packed shadow rays independently of the light sampler", () => {
    const { world } = makeWorld();
    const cast = vi.spyOn(world, "raycastVoxels");
    const position = new Vector3(2, 4, 7);
    const ordinary = new LightShined(world);
    const packed = new LightShined(world, { packedShadowRays: true });
    const color = ordinary.lightAt(position).clone();
    expect(packed.lightAt(position).toArray()).toEqual(color.toArray());
    expect(cast.mock.calls.map((args) => args[3]?.packed)).toEqual([
      undefined,
      true,
    ]);
  });

  it("uses one live word even across edits, negative seams and a column leaving", () => {
    const chunk = new RawChunk("swatch", [-1, -1], {
      size: 2,
      maxHeight: 2,
      maxLightLevel: 15,
      subChunks: 1,
    });
    chunk.lights.data = new Uint32Array(8);
    const { world } = makeWorld({
      sunlightIntensity: 0.65,
      localLight: { color: [0.8, 0.12, 0.3], claim: 0.72 },
    });
    let loaded = true;
    const column = (x: number, _y: number, z: number) =>
      loaded && x >= -2 && x < 0 && z >= -2 && z < 0 ? chunk : undefined;
    Object.assign(world, { getChunkByPosition: column });
    world.getLightValuesAt = vi.fn((x: number, y: number, z: number) =>
      column(x, y, z)
        ? {
            sunlight: chunk.getSunlight(x, y, z),
            red: chunk.getTorchLight(x, y, z, "RED"),
            green: chunk.getTorchLight(x, y, z, "GREEN"),
            blue: chunk.getTorchLight(x, y, z, "BLUE"),
          }
        : null,
    );
    const read = vi.spyOn(chunk, "getRawLight");
    const reference = new LightShined(world, { maxBrightness: 4 });
    const fast = new LightShined(world, {
      packedSamples: true,
      maxBrightness: 4,
    });
    const compare = (p: Vector3) => {
      const expected = reference.lightAt(p).clone();
      const n = read.mock.calls.length;
      expect(fast.lightAt(p).toArray()).toEqual(expected.toArray());
      expect(read.mock.calls).toHaveLength(
        n + Number(!!column(Math.floor(p.x), 0, Math.floor(p.z))),
      );
    };
    const here = new Vector3(-0.2, 1.9, -1.6);
    for (const word of [0x0fa7, 0x710e, 0xffff, 0]) {
      chunk.setRawLight(-1, 1, -2, word);
      compare(here);
    }
    expect(read.mock.calls[0]).toEqual([-1, 1, -2]);
    compare(new Vector3(-1, 2, -2));
    compare(new Vector3(-1, -0.01, -2));
    compare(new Vector3(-2.01, 1, -2));
    loaded = false;
    compare(new Vector3(-1, 2, -2));
    compare(here);
    expect(world.getLightValuesAt).toHaveBeenCalledTimes(9);
  });
});

describe("LightShined sampling cadence", () => {
  it("only visits the 64 active roots after retiring 1024", () => {
    const { world, counter } = makeWorld();
    const shined = new LightShined(world, { sampleIntervalFrames: 1 });
    let visits = 0;
    for (let i = 0; i < 1088; i++) {
      const root = makeShinedObject(shined);
      Object.defineProperty(root, "visible", {
        get() {
          visits++;
          return true;
        },
      });
      if (i >= 64) shined.setSuspended(root, true);
    }
    shined.update();
    expect(visits).toBe(64);
    expect(counter.raycasts).toBe(64);
    shined.dispose();
  });

  it("samples a stationary object on its interval, not every frame", () => {
    const { counter, world } = makeWorld();
    const shined = new LightShined(world, { sampleIntervalFrames: 4 });
    makeShinedObject(shined);

    shined.update();
    const afterFirst = counter.raycasts;
    expect(afterFirst).toBe(1);

    for (let i = 0; i < 12; i++) shined.update();

    // Twelve further frames at an interval of four allow three refreshes.
    expect(counter.raycasts - afterFirst).toBe(3);
  });

  it("staggers objects so samples spread across frames", () => {
    const { counter, world } = makeWorld();
    const shined = new LightShined(world, { sampleIntervalFrames: 4 });
    for (let i = 0; i < 4; i++) makeShinedObject(shined);

    shined.update();
    counter.raycasts = 0;

    const perFrame: number[] = [];
    for (let i = 0; i < 8; i++) {
      const before = counter.raycasts;
      shined.update();
      perFrame.push(counter.raycasts - before);
    }

    // Four objects on a four-frame interval with distinct phases: exactly
    // one refresh lands per frame instead of four every fourth frame.
    expect(perFrame).toEqual([1, 1, 1, 1, 1, 1, 1, 1]);
  });

  it("resamples immediately when the object actually moves", () => {
    const { counter, world } = makeWorld();
    const shined = new LightShined(world, {
      sampleIntervalFrames: 60,
      resampleDistance: 0.5,
    });
    const obj = makeShinedObject(shined);

    shined.update();
    counter.raycasts = 0;

    obj.position.set(0.1, 0, 0);
    shined.update();
    expect(counter.raycasts).toBe(0);

    obj.position.set(3, 0, 0);
    shined.update();
    expect(counter.raycasts).toBe(1);
  });
});

describe("LightShined at rest", () => {
  const litBox = (shined: LightShined) => {
    const parent = new Object3D();
    const box = new Object3D();
    const mesh = new Mesh(new BoxGeometry(), new MeshBasicNodeMaterial());
    box.add(mesh);
    parent.add(box);
    shined.add(box);
    const lights = () => box.userData.lightUniforms as { value: Color }[];
    return { box, mesh, lights };
  };

  it("stops walking a root whose lights have reached the sampled colour", () => {
    const { world } = makeWorld();
    const shined = new LightShined(world, { sampleIntervalFrames: 4 });
    const { box, lights } = litBox(shined);
    const walks = vi.spyOn(box, "traverse");

    // The first update puts the light on the sampled colour outright.
    shined.update();
    expect(walks).toHaveBeenCalledTimes(1);
    const lit = lights()[0].value.clone();

    for (let i = 0; i < 20; i++) shined.update();
    expect(walks).toHaveBeenCalledTimes(1);
    expect(lights()[0].value.equals(lit)).toBe(true);
  });

  it("eases again as soon as the light around it changes, and lands on it", () => {
    const light = { red: 0, green: 0, blue: 0, sunlight: 15 };
    const { world } = makeWorld({ light });
    const shined = new LightShined(world, { sampleIntervalFrames: 1 });
    const { box, lights } = litBox(shined);
    shined.update();
    const bright = lights()[0].value.clone();
    const walks = vi.spyOn(box, "traverse");

    light.sunlight = 0;
    shined.update();
    expect(walks).toHaveBeenCalledTimes(1);
    const firstStep = lights()[0].value.clone();
    expect(firstStep.r).toBeLessThan(bright.r);

    // The easing is the same ten percent a frame as ever...
    shined.update();
    const dark = shined.lightAt(new Vector3()).clone();
    expect(lights()[0].value.r).toBeCloseTo(
      firstStep.r + (dark.r - firstStep.r) * 0.1,
      10,
    );

    // ...and it ends exactly on the new colour, where the walks stop.
    for (let i = 0; i < 200; i++) shined.update();
    expect(lights()[0].value.equals(dark)).toBe(true);
    const settled = walks.mock.calls.length;
    for (let i = 0; i < 20; i++) shined.update();
    expect(walks).toHaveBeenCalledTimes(settled);
    expect(settled).toBeLessThan(120);
  });

  it("eases a light put on a resting root from outside", () => {
    const { world } = makeWorld();
    const shined = new LightShined(world, { sampleIntervalFrames: 4 });
    const { lights } = litBox(shined);
    for (let i = 0; i < 5; i++) shined.update();
    const lit = lights()[0].value.clone();

    // Worn gear swapped in one frame: one light out, another in.
    const worn = { value: new Color(1, 1, 1) };
    lights().splice(0, 1, worn);
    shined.update();
    expect(worn.value.r).toBeCloseTo(1 + (lit.r - 1) * 0.1, 10);
    for (let i = 0; i < 200; i++) shined.update();
    expect(worn.value.equals(lit)).toBe(true);
  });

  it("snaps a resting root's new part to its light on the next update", () => {
    const { world } = makeWorld();
    const shined = new LightShined(world, { sampleIntervalFrames: 4 });
    const { box, lights } = litBox(shined);
    for (let i = 0; i < 5; i++) shined.update();
    const lit = lights()[0].value.clone();

    box.add(new Mesh(new BoxGeometry(), new MeshBasicNodeMaterial()));
    expect(lights()).toHaveLength(2);
    shined.update();
    expect(lights()[1].value.equals(lit)).toBe(true);
  });

  it("keeps easing the lights of a root shined inside another", () => {
    const { world } = makeWorld();
    const shined = new LightShined(world, { sampleIntervalFrames: 4 });
    const { box } = litBox(shined);
    for (let i = 0; i < 5; i++) shined.update();
    const walks = vi.spyOn(box, "traverse");

    // Shined on its own after the outer root came to rest.
    const inner = new Object3D();
    inner.add(new Mesh(new BoxGeometry(), new MeshBasicNodeMaterial()));
    shined.add(inner);
    box.add(inner);
    expect(inner.userData.lightUniforms).toHaveLength(1);

    for (let i = 0; i < 10; i++) shined.update();
    expect(walks).toHaveBeenCalledTimes(10);
  });

  it("passes over a hidden root, and lights it outright when it returns", () => {
    const light = { red: 0, green: 0, blue: 0, sunlight: 15 };
    const { counter, world } = makeWorld({ light });
    const shined = new LightShined(world, { sampleIntervalFrames: 1 });
    const { box, lights } = litBox(shined);
    shined.update();
    const bright = lights()[0].value.clone();

    box.visible = false;
    light.sunlight = 0;
    const sampled = counter.raycasts;
    for (let i = 0; i < 10; i++) shined.update();
    expect(counter.raycasts).toBe(sampled);
    expect(lights()[0].value.equals(bright)).toBe(true);

    // Back in a darker place: no easing out of the light it left in.
    box.visible = true;
    shined.update();
    const dark = shined.lightAt(new Vector3()).clone();
    expect(dark.r).toBeLessThan(bright.r);
    expect(lights()[0].value.equals(dark)).toBe(true);
  });

  it("resumes off phase at the live override without waking settled neighbours", () => {
    const light = { red: 0, green: 0, blue: 0, sunlight: 15 };
    const { world, counter } = makeWorld({ light });
    const shined = new LightShined(world, { sampleIntervalFrames: 60 });
    const { box, lights } = litBox(shined);
    const neighbour = litBox(shined);
    const origin = new Vector3(0.9, 2, 3);
    shined.setPositionOverride(box, origin);
    shined.update();
    const initial = lights()[0].value.clone();
    const walks = vi.spyOn(neighbour.box, "traverse");
    const read = vi.spyOn(world, "getLightValuesAt");
    shined.setSuspended(box, true);
    shined.setSuspended(box, true);
    light.sunlight = 0;
    origin.x += 0.2; // Cross a voxel boundary below the movement threshold.
    shined.update();
    expect(counter.raycasts).toBe(2);
    expect(lights()[0].value.equals(initial)).toBe(true);
    shined.setSuspended(box, false);
    shined.setSuspended(box, false);
    shined.update();
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(1, 2, 3);
    const dark = shined.lightAt(origin).clone();
    expect(dark.r).toBeLessThan(initial.r);
    expect(lights()[0].value.equals(dark)).toBe(true);
    expect(walks).not.toHaveBeenCalled();
  });

  it("walks every resting root once more when the shined set changes", () => {
    const { world } = makeWorld();
    const shined = new LightShined(world, { sampleIntervalFrames: 4 });
    const { box } = litBox(shined);
    for (let i = 0; i < 5; i++) shined.update();
    const walks = vi.spyOn(box, "traverse");

    const other = makeShinedObject(shined);
    shined.update();
    shined.update();
    expect(walks).toHaveBeenCalledTimes(1);

    shined.remove(other);
    shined.update();
    shined.update();
    expect(walks).toHaveBeenCalledTimes(2);
  });
});

describe("LightShined brightness", () => {
  it("keeps an object in open noon sun at the terrain's brightness, under 1", () => {
    const { world } = makeWorld();
    const lit = litColorOf(new LightShined(world));
    // The additive composition put this at ~1.2; the shader's own curve
    // lands open sun around 0.8–0.9.
    expect(Math.max(lit.r, lit.g, lit.b)).toBeLessThan(0.95);
    expect(Math.min(lit.r, lit.g, lit.b)).toBeGreaterThan(0.6);
  });

  it("does not blow out on a level-15 emitter under a bank of analytic lights", () => {
    // The lantern plinth at night: full flood, a lit-floor proxy carrying
    // four emitters' intensity in the cell, and the flood fully claimed.
    const { world } = makeWorld({
      light: { red: 15, green: 15, blue: 15, sunlight: 15 },
      sunlightIntensity: 0.085,
      localLight: { color: [4, 4, 4], claim: 4 },
    });
    const lit = litColorOf(new LightShined(world));
    expect(Math.max(lit.r, lit.g, lit.b)).toBeLessThanOrEqual(1);
    expect(Math.max(lit.r, lit.g, lit.b)).toBeGreaterThan(0.7);
  });

  it("honours a lower explicit brightness cap", () => {
    const { world } = makeWorld({
      light: { red: 15, green: 15, blue: 15, sunlight: 15 },
    });
    const lit = litColorOf(new LightShined(world, { maxBrightness: 0.5 }));
    expect(Math.max(lit.r, lit.g, lit.b)).toBeLessThanOrEqual(0.5);
  });
});

describe("LightShined change detection", () => {
  const lightUniformsOf = (obj: Object3D) =>
    (obj.userData.lightUniforms ?? []) as { value: Color }[];

  it("sets up equipment added after registration, before its first draw", () => {
    const { world } = makeWorld();
    const shined = new LightShined(world);
    const parent = new Object3D();
    const character = new Object3D();
    parent.add(character);
    shined.add(character);
    shined.update();
    expect(lightUniformsOf(character)).toHaveLength(0);

    const hat = new Object3D();
    const brim = new Mesh(new BoxGeometry(), new MeshBasicNodeMaterial());
    hat.add(brim);
    character.add(hat);
    expect(isLit(brim.material)).toBe(true);
    expect(lightUniformsOf(character)).toHaveLength(1);
    expect(character.userData.justChanged).toBe(true);

    // A grandchild added under the late child is covered too.
    const feather = new Mesh(new BoxGeometry(), new MeshBasicNodeMaterial());
    hat.add(feather);
    expect(lightUniformsOf(character)).toHaveLength(2);
  });

  it("leaves children arrays and materials as plain objects", () => {
    const { world } = makeWorld();
    const shined = new LightShined(world);
    const parent = new Object3D();
    const material = new MeshBasicNodeMaterial();
    const mesh = new Mesh(new BoxGeometry(), material);
    const children = mesh.children;
    parent.add(mesh);
    shined.add(mesh);
    expect(mesh.material).toBe(material);
    expect(mesh.children).toBe(children);
  });

  it("stops setting up a subtree once removed from the shined object", () => {
    const { world } = makeWorld();
    const shined = new LightShined(world);
    const parent = new Object3D();
    const character = new Object3D();
    const cape = new Object3D();
    character.add(cape);
    parent.add(character);
    shined.add(character);
    character.remove(cape);
    cape.add(new Mesh(new BoxGeometry(), new MeshBasicNodeMaterial()));
    expect(lightUniformsOf(character)).toHaveLength(0);

    shined.remove(character);
    character.add(new Mesh(new BoxGeometry(), new MeshBasicNodeMaterial()));
    expect(lightUniformsOf(character)).toHaveLength(0);
  });
});

describe("LightShined shared materials", () => {
  const uniformsOf = (obj: Object3D) =>
    (obj.userData.lightUniforms ?? []) as { value: Color }[];

  /** Two display copies of one cached block mesh: meshes sharing a material. */
  const twoRootsSharing = (material: MeshBasicNodeMaterial) => {
    const scene = new Scene();
    const first = new Object3D();
    const second = new Object3D();
    const firstMesh = new Mesh(new BoxGeometry(), material);
    const secondMesh = new Mesh(new BoxGeometry(), material);
    first.add(firstMesh);
    second.add(secondMesh);
    scene.add(first, second);
    return { first, second, firstMesh, secondMesh };
  };

  it("gives a second root sharing a material its own light", () => {
    const { world } = makeWorld();
    const shined = new LightShined(world);
    const material = new MeshBasicNodeMaterial();
    const { first, second, firstMesh, secondMesh } = twoRootsSharing(material);
    shined.add(first);
    shined.add(second);

    expect(firstMesh.material).toBe(material);
    expect(secondMesh.material).not.toBe(material);
    expect(uniformsOf(first)).toHaveLength(1);
    expect(uniformsOf(second)).toHaveLength(1);
    expect(uniformsOf(second)[0]).not.toBe(uniformsOf(first)[0]);
    expect(isLit(secondMesh.material as MeshBasicNodeMaterial)).toBe(true);
  });

  it("keeps lighting the second root after the first is removed", () => {
    const light = { red: 0, green: 0, blue: 0, sunlight: 15 };
    const { world } = makeWorld({ light });
    const shined = new LightShined(world, { sampleIntervalFrames: 1 });
    const { first, second } = twoRootsSharing(new MeshBasicNodeMaterial());
    shined.add(first);
    shined.add(second);
    shined.update();
    const frozen = uniformsOf(first)[0].value.clone();

    shined.remove(first);
    light.sunlight = 0;
    second.position.set(10, 0, 0);
    for (let i = 0; i < 4; i++) shined.update();

    expect(uniformsOf(first)[0].value.equals(frozen)).toBe(true);
    expect(uniformsOf(second)[0].value.r).toBeLessThan(frozen.r);
  });

  it("starts the copy from the material's own nodes", () => {
    const { world } = makeWorld();
    const shined = new LightShined(world);
    const material = new MeshBasicNodeMaterial();
    const own = ownColorNode();
    material.colorNode = own;
    const { first, second, secondMesh } = twoRootsSharing(material);
    shined.add(first);
    shined.add(second);

    const copy = secondMesh.material as MeshBasicNodeMaterial;
    expect(copy).not.toBe(material);
    // Composed over the material's own colour, not over the light the
    // first root composed into it.
    expect(entityLightOriginalOf(copy)?.colorNode).toBe(own);
    expect(entityLightOriginalOf(material)?.colorNode).toBe(own);
    expect(copy.colorNode).not.toBe(own);
    // Same own colour, same cones: one composed graph for both, each
    // reading its own light colour per draw.
    expect(copy.colorNode).toBe(material.colorNode);
    expect(copy.outputNode).toBe(material.outputNode);
    expect(copy.userData.entityLight).toBeDefined();
    expect(copy.userData.entityLight).not.toBe(material.userData.entityLight);
  });

  it("makes one copy per root however many of its meshes share the material", () => {
    const { world } = makeWorld();
    const shined = new LightShined(world);
    const material = new MeshBasicNodeMaterial();
    const { first, second, secondMesh } = twoRootsSharing(material);
    const secondTwin = new Mesh(new BoxGeometry(), material);
    second.add(secondTwin);
    shined.add(first);
    shined.add(second);

    expect(secondMesh.material).not.toBe(material);
    expect(secondTwin.material).toBe(secondMesh.material);
    expect(uniformsOf(second)).toHaveLength(1);
  });

  it("lets go of a removed root, and the next root adopts its material", () => {
    const light = { red: 0, green: 0, blue: 0, sunlight: 15 };
    const { world } = makeWorld({ light });
    const shined = new LightShined(world, { sampleIntervalFrames: 1 });
    const owners = (
      shined as unknown as {
        materialOwners: WeakMap<Material, { root: Object3D | null }>;
      }
    ).materialOwners;
    const material = new MeshBasicNodeMaterial();
    const { first, second, secondMesh } = twoRootsSharing(material);
    shined.add(first);
    const firstUniform = uniformsOf(first)[0];
    shined.remove(first);
    expect(owners.get(material)?.root).toBeNull();

    // A later root meets the released material: no copy, one uniform.
    shined.add(second);
    expect(secondMesh.material).toBe(material);
    expect(uniformsOf(second)).toEqual([firstUniform]);
    expect(owners.get(material)?.root).toBe(second);
    light.sunlight = 0;
    second.position.set(10, 0, 0);
    for (let i = 0; i < 4; i++) shined.update();
    expect(firstUniform.value.r).toBeLessThan(0.5);

    // While that root lives, another still gets its own copy.
    const scene = second.parent as Scene;
    const third = new Object3D();
    const thirdMesh = new Mesh(new BoxGeometry(), material);
    third.add(thirdMesh);
    scene.add(third);
    shined.add(third);
    expect(thirdMesh.material).not.toBe(material);
  });

  it("disposes a root's copy on remove and reuses it if the root returns", () => {
    const { world } = makeWorld();
    const shined = new LightShined(world);
    const material = new MeshBasicNodeMaterial();
    const { first, second, secondMesh } = twoRootsSharing(material);
    shined.add(first);
    shined.add(second);
    const copy = secondMesh.material as MeshBasicNodeMaterial;
    let disposed = 0;
    copy.addEventListener("dispose", () => {
      disposed += 1;
    });

    shined.remove(second);
    expect(disposed).toBe(1);
    shined.add(second);
    expect(secondMesh.material).toBe(copy);
    expect(uniformsOf(second)).toHaveLength(1);
    shined.remove(second);
    expect(disposed).toBe(2);
  });

  it.each(["remove", "dispose"] as const)(
    "keeps a suspended root hooked with its own materials until %s",
    (operation) => {
      const shined = new LightShined(makeWorld().world);
      const material = new MeshBasicNodeMaterial();
      const { first, second, secondMesh } = twoRootsSharing(material);
      shined.add(first);
      shined.add(second);
      const copy = secondMesh.material as MeshBasicNodeMaterial;
      const release = vi.spyOn(copy, "dispose");
      shined.setSuspended(second, true);
      const late = new Mesh(new BoxGeometry(), material);
      second.add(late);
      expect(late.material).toBe(copy);
      expect(release).not.toHaveBeenCalled();
      if (operation === "remove") shined.remove(second);
      else shined.dispose();
      expect(release).toHaveBeenCalledTimes(1);
      shined.setSuspended(second, false);
      expect(shined.list.has(second)).toBe(false);
      const after = new Mesh(new BoxGeometry(), new MeshBasicNodeMaterial());
      second.add(after);
      expect(isLit(after.material)).toBe(false);
    },
  );

  it("keeps sharing inside the owning root's own subtree", () => {
    const { world } = makeWorld();
    const shined = new LightShined(world);
    const material = new MeshBasicNodeMaterial();
    const scene = new Scene();
    const outer = new Object3D();
    const inner = new Object3D();
    const mesh = new Mesh(new BoxGeometry(), material);
    inner.add(mesh);
    outer.add(inner);
    scene.add(outer);
    shined.add(outer);
    shined.add(inner);
    expect(mesh.material).toBe(material);
  });
});

describe("LightShined detached subtrees", () => {
  /**
   * The entity manager releases an entity by detaching its root, so a lit
   * character inside it keeps a parent. With `skipDetached` the effect stops
   * paying for it (perf audit fix 1); without it the old cost remains.
   */
  const releasedCharacter = (shined: LightShined) => {
    const scene = new Scene();
    const entity = new Object3D();
    const character = new Object3D();
    entity.add(character);
    scene.add(entity);
    shined.add(character);
    return { scene, entity, character };
  };

  it("skips a lit child once its root is detached from the scene", () => {
    const { counter, world } = makeWorld();
    const shined = new LightShined(world, {
      sampleIntervalFrames: 1,
      skipDetached: true,
    });
    const { scene, entity } = releasedCharacter(shined);
    shined.update();
    expect(counter.raycasts).toBe(1);

    scene.remove(entity);
    for (let i = 0; i < 5; i++) shined.update();
    expect(counter.raycasts).toBe(1);

    // Streamed back in under a scene: lit again.
    scene.add(entity);
    shined.update();
    expect(counter.raycasts).toBe(2);
  });

  it("keeps the old per-frame cost when off", () => {
    const { counter, world } = makeWorld();
    const shined = new LightShined(world, { sampleIntervalFrames: 1 });
    const { scene, entity } = releasedCharacter(shined);
    scene.remove(entity);
    for (let i = 0; i < 5; i++) shined.update();
    expect(counter.raycasts).toBe(5);
  });
});

describe("LightShined and the light cones", () => {
  it("shines the world's flashlights on every material it lights", () => {
    // A creature once stayed dark in a beam: its light
    // came from here, the beam only from the chunk and instanced shaders.
    const { world } = makeWorld();
    const shined = new LightShined(world);
    const material = new MeshBasicNodeMaterial();
    const root = new Object3D();
    root.add(new Mesh(new BoxGeometry(), material));
    shined.add(root);

    expect(isLightConesCovered(material)).toBe(true);
    expect(isLit(material)).toBe(true);
    // The cones lit through the colour, their glow over the output.
    expect(material.colorNode).not.toBeNull();
    expect(material.outputNode).not.toBeNull();
  });
});

describe("LightShined across worlds", () => {
  it("lights art shared page-wide again in the next world, from its own hook", () => {
    // Item art outlives a world switched away from in place: the next
    // world's effect lights it with its own uniform, wrapping the art's own
    // hook once, not the dead effect's wrapper.
    const material = new MeshBasicNodeMaterial();
    const own = ownColorNode();
    material.colorNode = own;
    const first = new LightShined(makeWorld().world);
    const firstRoot = new Object3D();
    firstRoot.add(new Mesh(new BoxGeometry(), material));
    first.add(firstRoot);
    const firstLit = material.colorNode;
    first.dispose();

    const second = new LightShined(makeWorld().world);
    const secondRoot = new Object3D();
    secondRoot.add(new Mesh(new BoxGeometry(), material));
    second.add(secondRoot);

    expect(secondRoot.userData.lightUniforms).toHaveLength(1);
    expect(entityLightOriginalOf(material)?.colorNode).toBe(own);
    expect(material.colorNode).not.toBe(firstLit);
  });

  it("still skips a material another system lights itself", () => {
    // The first-person arm lights its held items' copies itself.
    const material = new MeshBasicNodeMaterial();
    material.userData.heldObjectLighting = true;
    const shined = new LightShined(makeWorld().world);
    const root = new Object3D();
    root.add(new Mesh(new BoxGeometry(), material));
    shined.add(root);
    expect(root.userData.lightUniforms).toBeUndefined();
    expect(isLit(material)).toBe(false);
  });

  it("skips a material that builds in its own voxel light", () => {
    const material = new MeshBasicNodeMaterial();
    material.userData.lightEffectSetup = true;
    const shined = new LightShined(makeWorld().world);
    const root = new Object3D();
    root.add(new Mesh(new BoxGeometry(), material));
    shined.add(root);
    expect(root.userData.lightUniforms).toBeUndefined();
    expect(isLit(material)).toBe(false);
  });

  it("lets go of every shined object on dispose", () => {
    const shined = new LightShined(makeWorld().world);
    const root = new Object3D();
    const mesh = new Mesh(new BoxGeometry(), new MeshBasicNodeMaterial());
    root.add(mesh);
    shined.add(root);
    shined.dispose();
    // No longer hooked: a child added later is not set up.
    const late = new Mesh(new BoxGeometry(), new MeshBasicNodeMaterial());
    root.add(late);
    expect(isLit(late.material)).toBe(false);
  });
});
