import { context, vec4 } from "three/tsl";
import {
  type Box2,
  BoxGeometry,
  type BufferAttribute,
  type Camera,
  Color,
  DoubleSide,
  FrontSide,
  Group,
  type Material,
  type MeshBasicNodeMaterial,
  type Object3D,
  PerspectiveCamera,
  type Renderer,
  Scene,
  type Texture,
  type Vector2,
  Vector3,
  Vector4,
  WGSLNodeBuilder,
} from "three/webgpu";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  createEntityShadowBody,
  setShadowBody,
} from "../core/world/entity-shadow-uniforms";
import { applyEntityLight } from "../core/world/shading/entity-light";
import {
  leaveToShadowViews,
  markShadowView,
  returnToEveryView,
} from "../core/world/shadow-casters";

import { type BoxLayer, CanvasBox } from "./canvas-box";
import { CanvasBoxBatch } from "./canvas-box-batch";
import { sharedLightCones } from "./instancing/instanced-skinned-material";

const blankCanvas = () => ({
  width: 0,
  height: 0,
  getContext: () =>
    new Proxy({}, { get: () => () => undefined, set: () => true }),
});

beforeAll(() => {
  vi.stubGlobal("document", { createElement: blankCanvas });
});

afterAll(() => {
  vi.unstubAllGlobals();
});

type Copy = { from: object; x: number; y: number; level: number };

let copies: Copy[] = [];

/** The graphics chip throws on a copy that is not inside both textures. */
function expectInside(texture: Texture, at: Vector2, size: Vector2, n: number) {
  const { width, height } = texture.image as { width: number; height: number };
  for (const value of [at.x, at.y, size.x, size.y]) {
    expect(Number.isInteger(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(0);
  }
  expect(size.x * size.y).toBeGreaterThan(0);
  expect(at.x + size.x).toBeLessThanOrEqual(width >> n);
  expect(at.y + size.y).toBeLessThanOrEqual(height >> n);
}

const renderer = {
  copyTextureToTexture: (
    from: Texture,
    to: Texture,
    region: Box2,
    at: Vector2,
    fromLevel: number,
    toLevel: number,
  ) => {
    const size = region.max.clone().sub(region.min);
    expectInside(from, region.min, size, fromLevel);
    expectInside(to, at, size, toLevel);
    copies.push({ from, x: at.x, y: at.y, level: fromLevel });
  },
} as unknown as Renderer;

let scene: Scene;
let batch: CanvasBoxBatch;
beforeEach(() => {
  copies = [];
  scene = new Scene();
  batch = new CanvasBoxBatch();
  scene.add(batch);
});

const materialOf = (layer: BoxLayer) => layer.material as MeshBasicNodeMaterial;

/** Lights a box as LightShined does once its body is in the world. */
function light(box: CanvasBox, value = new Color(0.5, 0.6, 0.7)) {
  for (const layer of box.boxLayers)
    for (const material of [layer.material].flat() as MeshBasicNodeMaterial[])
      applyEntityLight(material, { value }, sharedLightCones());
  return box;
}

const limb = (options: ConstructorParameters<typeof CanvasBox>[0] = {}) =>
  new CanvasBox({
    width: 0.4,
    height: 0.9,
    depth: 0.2,
    widthSegments: 8,
    heightSegments: 18,
    depthSegments: 4,
    mergeFaces: true,
    receiveShadows: true,
    side: DoubleSide,
    ...options,
  });

/**
 * A box as a game may turn it: its depth along x, and caps that are painted at
 * their own size.
 */
function turned(options: ConstructorParameters<typeof CanvasBox>[0] = {}) {
  const box = limb(options);
  for (const layer of box.boxLayers) {
    const { width, height, depth, widthSegments, depthSegments } = layer;
    layer.geometry.dispose();
    layer.geometry = new BoxGeometry(depth, height, width);
    for (const cap of ["top", "bottom"]) {
      const canvas = layer.materials.get(cap)?.map?.image as HTMLCanvasElement;
      canvas.width = depthSegments;
      canvas.height = widthSegments;
    }
    layer.syncAtlas();
  }
  return box;
}

/** A body of lit limbs, standing in the scene. */
function bodyOf(...boxes: CanvasBox[]) {
  const body = new Group();
  for (const box of boxes) body.add(light(box));
  scene.add(body);
  batch.join(body);
  return body;
}

function step() {
  scene.updateMatrixWorld();
  batch.update(renderer);
}

const attributeOf = (name: string) =>
  batch.mesh.geometry.getAttribute(name) as BufferAttribute;

const word = (name: "boxLight" | "boxBounds" | "boxTint" | "boxPaint", i = 0) =>
  new Vector4().fromBufferAttribute(attributeOf(name), i);

/** Whether the renderer is left to draw the layer itself. */
const drawsItself = (layer: BoxLayer) => layer.layers.mask !== 0;

/** Draws the batch for `camera`, as far as its own hook goes. */
const drawFor = (camera: Camera, on: Scene = scene) =>
  batch.mesh.onBeforeRender(
    renderer as never,
    on,
    camera,
    batch.mesh.geometry,
    batch.mesh.material as Material,
    null as never,
  );

describe("a batch of canvas boxes", () => {
  it("draws every box of a body where the box stands, and none twice", () => {
    const arm = limb();
    const hood = limb({ layers: 2, gap: 0.05, cutoutLayers: true });
    const hat = turned();
    arm.position.set(3, 1, -2);
    arm.rotation.set(0.4, 1.1, -0.3);
    hood.position.set(-1, 2, 0);
    hat.position.set(0, 3, 0);
    const body = bodyOf(arm, hood, hat);
    body.position.set(10, 20, 30);
    step();

    expect(batch.mesh.count).toBe(4);
    const layers = [arm, hood, hat].flatMap(({ boxLayers }) => boxLayers);
    layers.forEach((layer, i) => {
      expect(drawsItself(layer)).toBe(false);
      // The far corner of the box, by its own matrix and by the batch's.
      layer.geometry.computeBoundingBox();
      const own = (layer.geometry.boundingBox?.max ?? new Vector3())
        .clone()
        .applyMatrix4(layer.matrixWorld);
      const matrix = layer.matrixWorld.clone();
      batch.mesh.getMatrixAt(i, matrix);
      const drawn = new Vector3(0.5, 0.5, 0.5).applyMatrix4(matrix);
      expect(drawn.distanceTo(own)).toBeLessThan(1e-4);
    });
  });

  it("tells the shader each box's light, bounds and texels", () => {
    const box = limb({ layers: 2, gap: 0.02, cutoutLayers: true });
    const bounds = createEntityShadowBody(new Vector4(1, 2, 3, 4));
    box.setShadowBody(bounds);
    const plain = limb({ receiveShadows: false });
    bodyOf(box, plain);
    step();
    expect(word("boxLight").x).toBeCloseTo(0.5);
    expect(word("boxLight").z).toBeCloseTo(0.7);
    expect(word("boxBounds").toArray()).toEqual([1, 2, 3, 4]);
    expect(word("boxBounds", 2).w).toBe(-1);
    expect(word("boxPaint").toArray().slice(1)).toEqual([8, 18, 4]);
    expect(word("boxPaint", 1).toArray().slice(1)).toEqual([8, 18, 4 + 256]);
    // Two layers of one size lie side by side on the sheet: six cells of 24.
    expect(word("boxPaint", 1).x - word("boxPaint").x).toBe((24 * 6) / 8);
  });

  it("copies a box's paint once, and again when it is repainted", () => {
    const box = limb();
    bodyOf(box);
    const { atlas } = box.boxLayers[0];
    const thrownAway = vi.fn();
    atlas?.texture.addEventListener("dispose", thrownAway);
    step();
    step();
    expect(copies.map(({ level }) => level)).toEqual([0, 1, 2, 3]);
    expect(copies.every(({ from }) => from === atlas?.texture)).toBe(true);
    expect(thrownAway).toHaveBeenCalledTimes(1);

    box.paint("front", new Color("red"));
    step();
    step();
    expect(copies).toHaveLength(8);
  });

  it("paints a body's boxes before it is seen, a few a frame", () => {
    const body = bodyOf(limb(), limb(), limb());
    body.visible = false;
    step();
    expect(copies).toHaveLength(2 * 4);
    expect(batch.mesh.count).toBe(0);
    step();
    expect(copies).toHaveLength(3 * 4);
    body.visible = true;
    step();
    expect(copies).toHaveLength(3 * 4);
    expect(batch.mesh.count).toBe(3);
  });

  it("leaves out what is hidden or away, and takes it back", () => {
    const [head, arm] = [limb(), limb()];
    const body = bodyOf(head, arm);
    step();
    expect(batch.drawnBoxes).toBe(2);

    head.visible = false;
    step();
    expect(batch.drawnBoxes).toBe(1);
    expect(batch.mesh.instanceMatrix.array.slice(0, 16)).toEqual(
      new Float32Array(16),
    );

    scene.remove(body);
    step();
    expect(batch.drawnBoxes).toBe(0);

    head.visible = true;
    scene.add(body);
    step();
    expect(batch.drawnBoxes).toBe(2);
    expect(copies).toHaveLength(2 * 4);
  });

  it("keeps a body behind a wall for the views that see through it", () => {
    const body = bodyOf(limb(), limb());
    const eye = new PerspectiveCamera();
    const sun = markShadowView(new PerspectiveCamera());
    step();
    drawFor(eye);
    expect(word("boxLight").w).toBe(0);

    body.traverse(leaveToShadowViews);
    step();
    drawFor(eye);
    expect([word("boxLight").w, word("boxLight", 1).w]).toEqual([1, 1]);
    drawFor(sun);
    expect(word("boxLight").w).toBe(0);

    // Seen again between the update and the draw.
    drawFor(eye);
    body.traverse(returnToEveryView);
    drawFor(eye);
    expect(word("boxLight").w).toBe(0);
  });

  it("gives a box its own draw back, on the layers of its body", () => {
    const box = limb();
    const body = bodyOf(box);
    step();
    body.traverse(leaveToShadowViews);
    batch.leave(body);
    expect(box.boxLayers[0].layers.mask).toBe(box.layers.mask);
    step();
    expect(batch.mesh.count).toBe(0);

    batch.join(body);
    body.traverse(returnToEveryView);
    step();
    expect(drawsItself(box.boxLayers[0])).toBe(false);
    batch.isOn = false;
    step();
    expect(drawsItself(box.boxLayers[0])).toBe(true);
    // Something for a compile to find, and nothing to see.
    expect(batch.mesh.count).toBe(1);
    expect(batch.mesh.instanceMatrix.array.slice(0, 16)).toEqual(
      new Float32Array(16),
    );
  });

  it("leaves boxes it cannot draw alike to themselves", () => {
    const faces = limb({ mergeFaces: false });
    const glass = limb({ transparent: true });
    const tapered = limb();
    tapered.boxLayers[0].geometry.getAttribute("position").setX(0, 0.1);
    const red = limb();
    materialOf(red.boxLayers[0]).color.set("red");
    // Its inside shows through the clear texels, and it draws none.
    const shell = limb({
      layers: 2,
      gap: 0.1,
      cutoutLayers: true,
      side: FrontSide,
    });
    shell.remove(shell.boxLayers[0]);
    bodyOf(faces, glass, tapered, red, shell);
    // Not lit yet: its light has not been composed.
    const dark = limb();
    const late = new Group().add(dark);
    scene.add(late);
    batch.join(late);
    step();
    expect(batch.mesh.count).toBe(0);
    for (const box of [faces, glass, tapered, red, shell, dark])
      expect(box.boxLayers.every(drawsItself)).toBe(true);

    light(dark);
    step();
    expect(batch.mesh.count).toBe(1);
    materialOf(dark.boxLayers[0]).transparent = true;
    step();
    expect(drawsItself(dark.boxLayers[0])).toBe(true);
    materialOf(dark.boxLayers[0]).transparent = false;
    step();
    expect(drawsItself(dark.boxLayers[0])).toBe(false);
  });

  it("asks the game for the tint of a colour node it does not know", () => {
    const flash = { color: new Vector3(1, 0, 0), amount: 0 };
    const build = () => {
      const box = limb();
      const material = materialOf(box.boxLayers[0]);
      material.colorNode = vec4(1);
      material.userData.flash = flash;
      return box;
    };
    const unknown = build();
    bodyOf(unknown);
    step();
    expect(drawsItself(unknown.boxLayers[0])).toBe(true);

    batch = new CanvasBoxBatch({
      tintOf: ({ userData }) => userData.flash ?? null,
    });
    scene.add(batch);
    const known = build();
    bodyOf(known);
    flash.amount = 0.5;
    step();
    expect(drawsItself(known.boxLayers[0])).toBe(false);
    expect(word("boxTint").toArray()).toEqual([1, 0, 0, 0.5]);
  });

  it("grows its sheet, and draws what does not fit as before", () => {
    batch = new CanvasBoxBatch({
      sheetWidth: 160,
      sheetHeight: 40,
      maxSheetHeight: 80,
    });
    scene.add(batch);
    // One atlas of 144 x 40 to a row.
    const boxes = [limb(), limb(), limb()];
    bodyOf(...boxes);
    step();
    expect(boxes.map(({ boxLayers }) => drawsItself(boxLayers[0]))).toEqual([
      false,
      false,
      true,
    ]);
    const { sheetTexture, sheetSize } = batch.mesh.material as unknown as {
      sheetTexture: { image: { height: number } };
      sheetSize: { y: number };
    };
    expect([sheetTexture.image.height, sheetSize.y]).toEqual([80, 80]);

    // A box thrown away leaves its place to the next.
    boxes[0].dispose();
    boxes[0].removeFromParent();
    step();
    expect(drawsItself(boxes[2].boxLayers[0])).toBe(false);
    expect(batch.mesh.count).toBe(2);
  });

  it("carries the paint over when the sheet grows", () => {
    batch = new CanvasBoxBatch({ sheetWidth: 160, sheetHeight: 40 });
    scene.add(batch);
    const { texture: small } = batch["sheet"];
    bodyOf(limb());
    step();
    copies = [];
    bodyOf(limb());
    step();
    expect(copies.slice(0, 4).every(({ from }) => from === small)).toBe(true);
    expect(copies).toHaveLength(8);
    expect(copies[4]).toMatchObject({ x: 0, y: 40, level: 0 });
  });

  it("stops at the most boxes it was made for", () => {
    batch = new CanvasBoxBatch({ maxBoxes: 2 });
    scene.add(batch);
    const boxes = [limb(), limb(), limb()];
    const body = bodyOf(...boxes);
    step();
    expect(batch.mesh.count).toBe(2);
    expect(drawsItself(boxes[2].boxLayers[0])).toBe(true);
    // Taken off and kept: its place goes to whoever asks next.
    body.remove(boxes[0]);
    body.add(light(limb()));
    batch.leave(new Group());
    boxes[1].dispose();
    step();
    expect(drawsItself(boxes[2].boxLayers[0])).toBe(false);
  });
});

/** The program three writes for `object` drawn with `material`. */
function programOf(object: Object3D, material: Material) {
  const backend = {
    utils: { getTextureSampleData: () => ({ primarySamples: 1 }) },
  };
  const Builder = WGSLNodeBuilder as unknown as new (
    object: Object3D,
    renderer: object,
  ) => {
    scene: Scene;
    material: Material;
    camera: Camera;
    context: { material: Material };
    build(): { vertexShader: string; fragmentShader: string };
  };
  const builder = new Builder(object, {
    backend,
    isRenderer: true,
    depth: true,
    hasFeature: () => false,
    getRenderTarget: () => null,
    getMRT: () => null,
    contextNode: context(),
    shadowMap: { enabled: false },
    lighting: { enabled: false },
    library: { fromMaterial: (own: Material) => own },
    getUniformBufferLimit: () => 65536,
    debug: { diagnostics: { keywords: false } },
  });
  builder.scene = new Scene();
  builder.material = material;
  builder.camera = new PerspectiveCamera();
  builder.context.material = material;
  return builder.build();
}

type Axes = { x: number; y: number; z: number; w?: number };

/**
 * The sheet texel the vertex program gives a corner: its own lines, up to
 * the one that writes `vBoxPaint`, run as they stand.
 */
function sheetTexelBy(vertexShader: string) {
  const flow = vertexShader
    .slice(vertexShader.indexOf("// flow"))
    .split("varyings.vBoxPosition")[0]
    .replace(/varyings\.vBoxPaint = /, "return ")
    .replace(/ \/ object\.\w+/, "")
    .replace(/vec2<f32>/g, "pair");
  const names = [...new Set(flow.match(/nodeVar\d+/g))];
  const run = new Function(
    "boxPaint, boxCorner, floor, ceil, min, max, clamp, tsl_mod_float, pair",
    `let ${names.join(", ")};\n${flow}`,
  );
  return (paint: Axes, corner: Axes): [number, number] =>
    run(
      paint,
      corner,
      Math.floor,
      Math.ceil,
      Math.min,
      Math.max,
      (x: number, low: number, high: number) =>
        Math.min(Math.max(x, low), high),
      (x: number, y: number) => x - y * Math.floor(x / y),
      (x: number, y: number) => [x, y],
    );
}

/** Whether the vertex program has a box's clear texels cut out: 0 or 1. */
function cutBy(vertexShader: string) {
  const [, word] =
    vertexShader.match(/vBoxLight = vec4<f32>\( boxLight\.xyz, (.*) \);/) ?? [];
  const run = new Function("boxPaint, floor, tsl_mod_float", `return ${word}`);
  return (paint: Axes): number =>
    run(paint, Math.floor, (x: number, y: number) => x - y * Math.floor(x / y));
}

describe("the program of a batch", () => {
  it("reads each corner's texel off the box's own part of the sheet", () => {
    const sizes = [
      [8, 18, 4],
      [13, 21, 5],
      [16, 16, 16],
      [1, 7, 40],
      [20, 3, 9],
    ];
    // Both ways a box can stand, each with an outer layer cut out of it.
    const boxes = [limb, turned].flatMap((make) =>
      sizes.map(([widthSegments, heightSegments, depthSegments]) =>
        make({
          widthSegments,
          heightSegments,
          depthSegments,
          layers: 2,
          cutoutLayers: true,
        }),
      ),
    );
    bodyOf(...boxes);
    step();
    const { vertexShader } = programOf(batch.mesh, batch.mesh.material);
    const texelOf = sheetTexelBy(vertexShader);
    const isCutBy = cutBy(vertexShader);

    const corners = attributeOf("boxCorner");
    const layers = boxes.flatMap(({ boxLayers }) => boxLayers);
    expect(batch.mesh.count).toBe(layers.length);
    layers.forEach((layer, box) => {
      const { atlas } = layer;
      const layout = atlas?.layout;
      if (!layout) throw new Error("no atlas");
      const place = copies.find(({ from }) => from === atlas.texture);
      if (!place) throw new Error("not painted");
      expect(isCutBy(word("boxPaint", box))).toBe(layer.isCutout ? 1 : 0);
      const uv = layer.geometry.getAttribute("uv");
      for (let i = 0; i < corners.count; i++) {
        const [x, y] = texelOf(
          word("boxPaint", box),
          new Vector3().fromBufferAttribute(corners, i),
        );
        // The atlas goes to its place as it was uploaded: bottom row first.
        expect(x).toBeCloseTo(place.x + uv.getX(i) * layout.width, 3);
        expect(y).toBeCloseTo(place.y + uv.getY(i) * layout.height, 3);
      }
    });
  });

  it("cuts clear texels out and fogs the rest with the scene", () => {
    const { fragmentShader } = programOf(batch.mesh, batch.mesh.material);
    expect(fragmentShader).toContain("discard");
    expect(fragmentShader.match(/textureSample\(/g)).toHaveLength(1);
  });
});
