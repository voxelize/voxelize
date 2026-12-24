import {
  attribute,
  ceil,
  clamp,
  diffuseColor,
  float,
  floor,
  If,
  mat3,
  max,
  min,
  mix,
  mod,
  modelWorldMatrix,
  normalGeometry,
  normalize,
  positionGeometry,
  positionLocal,
  referenceAttribute,
  select,
  varyingProperty,
  vec2,
  vec3,
  vec4,
} from "three/tsl";
import {
  Box2,
  BoxGeometry,
  BufferAttribute,
  type BufferGeometry,
  type Camera,
  type Color,
  DataTexture,
  DoubleSide,
  DynamicDrawUsage,
  Group,
  InstancedInterleavedBuffer,
  InstancedMesh,
  InterleavedBufferAttribute,
  LinearMipMapLinearFilter,
  MeshBasicNodeMaterial,
  NearestFilter,
  type NodeBuilder,
  NormalBlending,
  Object3D,
  type Renderer,
  type Scene,
  SRGBColorSpace,
  Vector2,
  type Vector3,
} from "three/webgpu";

import {
  type EntityShadowBody,
  sharedEntityShadowUniforms,
} from "../core/world/entity-shadow-uniforms";
import { markLightConesCovered } from "../core/world/light-cones";
import {
  type EntityLightValue,
  entityLightOriginalOf,
} from "../core/world/shading/entity-light";
import {
  entityShadow,
  shadowedBodyColorNode,
} from "../core/world/shading/entity-shadow";
import { lightConeShading } from "../core/world/shading/light-cones";
import {
  type FloatNode,
  type Mat4Node,
  materialValue,
  type Vec3Node,
  type Vec4Node,
} from "../core/world/shading/types";
import { materialTexture } from "../core/world/shading/uniforms";

import {
  BoxLayer,
  CANVAS_BOX_ATLAS_GUTTER,
  CANVAS_BOX_CUTOUT_ALPHA,
  CANVAS_BOX_GROUP_FACES,
  type CanvasBoxAtlasLayout,
} from "./canvas-box";
import { markInstanceChanged } from "./instancing/instance-write";
import { sharedLightCones } from "./instancing/instanced-skinned-material";

/**
 * Mip levels a box's paint keeps in the shared sheet. A layer's atlas is laid
 * out on multiples of eight texels, so halving it three times moves no texel
 * across a cell and these levels are copied as they are. From where the next
 * one would be read, a texel of paint is an eighth of a pixel.
 */
const LEVELS = 4;

/** A texel count in the packed words below has to stay under this. */
const MOST_TEXELS = 256;
/** Added to a box's depth in texels: its clear texels are cut out. */
const CUT = MOST_TEXELS;
/** Added to it as well: the box is a turned one ({@link facesOf}). */
const TURNED = MOST_TEXELS * 2;
/** The sheet's columns of eight texels have to stay under this. */
const MOST_COLUMNS = 512;

const cellOf = (texels: number) =>
  Math.ceil((texels + CANVAS_BOX_ATLAS_GUTTER * 2) / CANVAS_BOX_ATLAS_GUTTER) *
  CANVAS_BOX_ATLAS_GUTTER;

/**
 * The canvas of each face, in texels, in the order the geometry draws them.
 * As `CanvasBox` builds a box, its caps are painted on canvases as large as
 * the front's. A turned one has its depth along x and its width along z, and
 * caps painted at their own size.
 */
function facesOf(
  { widthSegments: wide, heightSegments: tall, depthSegments: deep }: BoxLayer,
  isTurned: boolean,
): [number, number][] {
  const cap: [number, number] = isTurned ? [deep, wide] : [wide, tall];
  return [[wide, tall], [wide, tall], cap, cap, [deep, tall], [deep, tall]];
}

/**
 * Whether a layer's atlas lies the way the batch's shader works it out from
 * the box's texels alone: six cells in a row, each with its own gutter.
 */
function isLaidOutAs(
  layout: CanvasBoxAtlasLayout,
  faces: [number, number][],
): boolean {
  if (layout.height !== cellOf(Math.max(...faces.map(([, tall]) => tall)))) {
    return false;
  }
  let cellX = 0;
  for (let i = 0; i < CANVAS_BOX_GROUP_FACES.length; i++) {
    const rect = layout.rects[CANVAS_BOX_GROUP_FACES[i]];
    const [width, height] = faces[i];
    if (
      rect.width !== width ||
      rect.height !== height ||
      rect.cellX !== cellX ||
      rect.cellWidth !== cellOf(width)
    ) {
      return false;
    }
    cellX += rect.cellWidth;
  }
  return layout.width === cellX;
}

/** Whether a box is a turned one, or null where it is neither. */
function turnOf(layer: BoxLayer): boolean | null {
  const layout = layer.atlas?.layout;
  if (!layout) return null;
  for (const isTurned of [false, true]) {
    if (
      isLaidOutAs(layout, facesOf(layer, isTurned)) &&
      standsAs(layer, isTurned)
    ) {
      return isTurned;
    }
  }
  return null;
}

type Place = { x: number; y: number; width: number; height: number };

/**
 * One texture for the paint of every box: rows of equal height, filled left
 * to right, twice as tall whenever they no longer fit. The paint only ever
 * lives on the graphics chip: it is copied there from each layer's own
 * texture.
 */
class PaintSheet {
  texture: DataTexture;
  readonly size: Vector2;

  private readonly rows: { y: number; height: number; end: number }[] = [];
  private readonly freed = new Map<string, Place[]>();
  // Without corners a Box2 starts at infinity.
  private readonly region = new Box2(new Vector2(), new Vector2());
  private readonly corner = new Vector2();
  private bottom = 0;
  /** The texture the sheet grew out of, until its paint is copied over. */
  private outgrown: DataTexture | null = null;

  constructor(
    width: number,
    height: number,
    private readonly tallest: number,
  ) {
    this.size = new Vector2(width, height);
    this.texture = this.makeTexture();
  }

  /** Room for a box's atlas, or null when the sheet is full. */
  take(width: number, height: number): Place | null {
    const reused = this.freed.get(`${width}x${height}`)?.pop();
    if (reused) return reused;
    if (width > this.size.x) return null;
    let row = this.rows.find(
      (row) => row.height === height && row.end + width <= this.size.x,
    );
    if (!row) {
      let tall = this.size.y;
      while (this.bottom + height > tall) tall *= 2;
      if (tall > this.tallest) return null;
      if (tall > this.size.y) {
        this.outgrown ??= this.texture;
        this.size.y = tall;
        this.texture = this.makeTexture();
      }
      row = { y: this.bottom, height, end: 0 };
      this.bottom += height;
      this.rows.push(row);
    }
    const place = { x: row.end, y: row.y, width, height };
    row.end += width;
    return place;
  }

  give(place: Place) {
    const key = `${place.width}x${place.height}`;
    const freed = this.freed.get(key);
    if (freed) freed.push(place);
    else this.freed.set(key, [place]);
  }

  /** Copies `layer`'s paint to `place`, and lets go of its own texture. */
  paint(renderer: Renderer, layer: BoxLayer, place: Place) {
    const { outgrown } = this;
    if (outgrown) {
      const { width, height } = outgrown.image;
      this.copy(renderer, outgrown, { x: 0, y: 0, width, height });
      outgrown.dispose();
      this.outgrown = null;
    }
    const own = layer.atlas?.texture;
    if (!own) return;
    this.copy(renderer, own, place);
    // The canvas keeps the paint, should the layer ever draw itself again.
    own.dispose();
  }

  dispose() {
    this.outgrown?.dispose();
    this.texture.dispose();
  }

  private copy(
    renderer: Renderer,
    from: DataTexture | NonNullable<BoxLayer["atlas"]>["texture"],
    { x, y, width, height }: Place,
  ) {
    for (let level = 0; level < LEVELS; level++) {
      this.region.max.set(width >> level, height >> level);
      this.corner.set(x >> level, y >> level);
      renderer.copyTextureToTexture(
        from,
        this.texture,
        this.region,
        this.corner,
        level,
        level,
      );
    }
  }

  private makeTexture(): DataTexture {
    const { x: width, y: height } = this.size;
    const texture = new DataTexture(null, width, height);
    texture.name = "canvas-box-batch";
    texture.colorSpace = SRGBColorSpace;
    texture.magFilter = NearestFilter;
    texture.minFilter = LinearMipMapLinearFilter;
    texture.matrixAutoUpdate = false;
    // Storage for the levels that are copied in, and nothing to upload.
    texture.mipmaps = Array.from({ length: LEVELS }, (_, level) => ({
      data: new Uint8Array(0),
      width: width >> level,
      height: height >> level,
    }));
    texture.source.dataReady = false;
    texture.needsUpdate = true;
    return texture;
  }
}

/** A colour laid over a box, and how much of it shows (0 to 1). */
export type CanvasBoxTint = { color: Vector3; amount: number };

export type CanvasBoxBatchOptions = {
  /** The most boxes drawn; any further ones draw themselves. */
  maxBoxes: number;
  /** The width in texels of the sheet that holds every box's paint. */
  sheetWidth: number;
  /** The sheet's height to begin with. It doubles as boxes join. */
  sheetHeight: number;
  /** The height it stops at. A box that finds no room draws itself. */
  maxSheetHeight: number;
  /**
   * How many boxes that are not in the picture yet are painted into the
   * sheet a frame, so that none is left to do when they come into it.
   */
  paintsAhead: number;
  /**
   * The tint of a box whose material has a colour node of the game's own (a
   * flash when it is hit). Leave it out and such boxes draw themselves.
   *
   * @example
   * ```ts
   * new CanvasBoxBatch({ tintOf: (material) => material.userData.hit });
   * ```
   */
  tintOf?: (material: MeshBasicNodeMaterial) => CanvasBoxTint | null;
};

const defaultOptions: CanvasBoxBatchOptions = {
  maxBoxes: 1024,
  sheetWidth: 2048,
  sheetHeight: 512,
  maxSheetHeight: 4096,
  paintsAhead: 2,
};

/** One layer in the batch: its instance, its paint, and what it was made of
 * when it joined. */
type Slot = {
  index: number;
  layer: BoxLayer;
  body: Object3D;
  place: Place;
  /** The paint last copied (the atlas texture's version). */
  painted: number;
  isTurned: boolean;
  geometry: BufferGeometry;
  material: MeshBasicNodeMaterial;
  colorNode: MeshBasicNodeMaterial["colorNode"];
  /** The update that last found the layer in its body, or -1. */
  seenAt: number;
};

/** The words of one instance, besides its matrix. */
const WORDS = 16;
/** Light (3) and whether only shadow views see it. */
const LIGHT = 0;
/** The body's bounding sphere, or a radius of -1 on a box in no shadow. */
const BOUNDS = 4;
/** Tint (3) and its amount. */
const TINT = 8;
/** The paint's corner, and the box's texels across, up and deep, the last
 * with {@link CUT} and {@link TURNED}. */
const PAINT = 12;

const NO_SHADOW = -1;

const vPaint = varyingProperty("vec2", "vBoxPaint");
const vNormal = varyingProperty("vec3", "vBoxNormal");
const vPosition = varyingProperty("vec3", "vBoxPosition");
/** Light, and whether clear texels are cut out. */
const vLight = varyingProperty("vec4", "vBoxLight");
const vBounds = varyingProperty("vec4", "vBoxBounds");
const vTint = varyingProperty("vec4", "vBoxTint");

const cell = (texels: FloatNode): FloatNode =>
  ceil(
    texels.add(CANVAS_BOX_ATLAS_GUTTER * 2).div(CANVAS_BOX_ATLAS_GUTTER),
  ).mul(CANVAS_BOX_ATLAS_GUTTER);

/**
 * What a box's own material draws (`BoxLayer`, lit by `LightShined`), with
 * everything that differs from box to box read from its instance.
 */
class CanvasBoxBatchMaterial extends MeshBasicNodeMaterial {
  static override get type() {
    return "CanvasBoxBatchMaterial";
  }

  private readonly cones = sharedLightCones();

  constructor(public sheet: PaintSheet) {
    super();
    this.name = "canvas-box-batch";
    this.side = DoubleSide;
    this.toneMapped = false;
    markLightConesCovered(this);
  }

  /** The sheet's texture and size, as the shader finds them on each draw. */
  get sheetTexture() {
    return this.sheet.texture;
  }
  get sheetSize() {
    return this.sheet.size;
  }

  override setupPosition(_builder: NodeBuilder) {
    // Bound per object, as the instanced creatures' is, not as a uniform
    // array of every matrix.
    const matrix = referenceAttribute(
      "instanceMatrix",
      "mat4",
    ) as unknown as Mat4Node;
    const light = attribute("boxLight", "vec4") as unknown as Vec4Node;
    const paint = attribute("boxPaint", "vec4") as unknown as Vec4Node;
    const corner = attribute("boxCorner", "vec3") as unknown as Vec3Node;

    const gutter = CANVAS_BOX_ATLAS_GUTTER;
    const { y: wide, z: tall } = paint;
    const deep = mod(paint.w, MOST_TEXELS);
    const isTurned = paint.w.greaterThan(TURNED - 0.5);
    // Two faces of the box's width, two caps, two ends (`facesOf`).
    const { z: face } = corner;
    const isCap = face.greaterThan(1.5).and(face.lessThan(3.5));
    const capAcross = select(isTurned, deep, wide);
    const capUp = select(isTurned, wide, tall);
    const across = select(
      face.greaterThan(3.5),
      deep,
      select(isCap, capAcross, wide),
    );
    const up = select(isCap, capUp, tall);
    const cellX = min(face, 2)
      .mul(cell(wide))
      .add(clamp(face.sub(2), 0, 2).mul(cell(capAcross)))
      .add(max(face.sub(4), 0).mul(cell(deep)));
    const texel = vec2(
      mod(paint.x, MOST_COLUMNS)
        .mul(gutter)
        .add(cellX)
        .add(gutter)
        .add(corner.x.mul(across)),
      floor(paint.x.div(MOST_COLUMNS))
        .mul(gutter)
        .add(cell(max(tall, capUp)))
        .sub(gutter)
        .sub(up)
        .add(corner.y.mul(up)),
    );
    vPaint.assign(texel.div(materialValue("sheetSize", "vec2")));

    const place = matrix.mul(vec4(positionGeometry, 1)).xyz;
    vPosition.assign(modelWorldMatrix.mul(vec4(place, 1)).xyz);
    vNormal.assign(
      normalize(mat3(modelWorldMatrix).mul(mat3(matrix).mul(normalGeometry))),
    );
    vLight.assign(vec4(light.xyz, mod(floor(paint.w.div(CUT)), 2)));
    vBounds.assign(attribute("boxBounds", "vec4"));
    vTint.assign(attribute("boxTint", "vec4"));

    // A box only shadow views see shrinks to a point in every other.
    positionLocal.assign(place.mul(select(light.w.greaterThan(0.5), 0, 1)));
    return positionLocal;
  }

  override setupDiffuseColor() {
    const texel = materialTexture("color", this, "sheetTexture").sample(vPaint);
    vLight.w
      .greaterThan(0.5)
      .and(texel.a.lessThanEqual(CANVAS_BOX_CUTOUT_ALPHA))
      .discard();
    const color = texel.rgb.toVar("boxColor");
    If(vBounds.w.greaterThan(NO_SHADOW / 2), () => {
      color.mulAssign(
        entityShadow(sharedEntityShadowUniforms).within(
          normalize(vNormal) as unknown as Vec3Node,
          vPosition as unknown as Vec3Node,
          vBounds as unknown as Vec4Node,
        ),
      );
    });
    color.assign(mix(color, vTint.rgb, vTint.a));
    color.mulAssign(
      lightConeShading(this.cones).entityLit(
        vLight.rgb as unknown as Vec3Node,
        vPosition as unknown as Vec3Node,
      ),
    );
    diffuseColor.assign(vec4(color, float(1)));
  }

  override setupOutput(builder: NodeBuilder, outputNode: Vec4Node) {
    const fogged = super.setupOutput(builder, outputNode) as Vec4Node;
    return vec4(
      lightConeShading(this.cones).applyScatter(
        vec3(fogged.xyz) as unknown as Vec3Node,
        vPosition as unknown as Vec3Node,
      ),
      fogged.w,
    ) as unknown as Vec4Node;
  }
}

/** A box one block wide, each corner knowing its face and its place in it. */
function unitBox() {
  const geometry = new BoxGeometry(1, 1, 1);
  const uv = geometry.getAttribute("uv") as BufferAttribute;
  const corners = new Float32Array(uv.count * 3);
  for (const { start, count, materialIndex } of geometry.groups) {
    for (let i = start; i < start + count; i++) {
      const vertex = geometry.getIndex()?.getX(i) ?? i;
      corners.set(
        [uv.getX(vertex), uv.getY(vertex), materialIndex ?? 0],
        vertex * 3,
      );
    }
  }
  geometry.setAttribute("boxCorner", new BufferAttribute(corners, 3));
  // Seven attributes and the matrix are the most three binds per object
  // where a depth pass draws the boxes with a material of its own.
  geometry.deleteAttribute("uv");
  geometry.clearGroups();
  return geometry;
}

const isWhite = ({ r, g, b }: Color) => r === 1 && g === 1 && b === 1;

/**
 * Draws the boxes of many bodies in one call. A character is a dozen
 * `CanvasBox`es and more, each a draw of its own in the picture and again in
 * every shadow map, so a hall with ten people costs hundreds of draws; here
 * they are one instanced mesh with one texture. The bodies stay as they are:
 * move, pose, paint, light and hide them as before.
 *
 * Boxes join when they are built with `mergeFaces` (`mergeBoxFaces` on a
 * `Character`), opaque or cut out, and lit by `LightShined`. Any other box,
 * and everything else a body carries, goes on drawing itself.
 *
 * @example
 * ```ts
 * const bodies = new CanvasBoxBatch();
 * world.add(bodies);
 * bodies.join(character);
 *
 * // Each frame, after everything has moved:
 * world.updateMatrixWorld();
 * bodies.update(renderer);
 * world.renderShadowMaps(renderer, entities, [bodies]);
 * ```
 *
 * To hide a body or a part of one, set its `visible`, or its layers from the
 * `CanvasBox` up: a `BoxLayer`'s own layers are what the batch hides it by.
 */
export class CanvasBoxBatch extends Group {
  readonly options: CanvasBoxBatchOptions;

  /**
   * While false, every box draws itself. A game that builds its shaders in
   * the background sets it once the batch's is there: until then the renderer
   * would leave the batch out of the picture, and every body with it.
   *
   * @example
   * ```ts
   * bodies.isOn = false;
   * await renderer.compileAsync(bodies, camera, world);
   * bodies.isOn = true;
   * ```
   */
  isOn = true;

  readonly mesh: InstancedMesh<BoxGeometry, CanvasBoxBatchMaterial>;

  private readonly sheet: PaintSheet;
  private readonly words: Float32Array;
  private readonly views: Record<
    "boxLight" | "boxBounds" | "boxTint" | "boxPaint",
    InterleavedBufferAttribute
  >;
  private readonly bodies = new Set<Object3D>();
  private readonly slots = new Map<BoxLayer, Slot>();
  private readonly freeIndices: number[] = [];
  /** Boxes to paint ahead of time, the next one last. */
  private readonly ahead: BoxLayer[] = [];
  /** Boxes that cannot join, with the colour node they were turned down with. */
  private refused = new WeakMap<BoxLayer, unknown>();
  private readonly placing = new Float32Array(16);
  private readonly wording = new Float32Array(WORDS);
  private now = 0;

  constructor(options: Partial<CanvasBoxBatchOptions> = {}) {
    super();
    this.options = { ...defaultOptions, ...options };
    const { maxBoxes, sheetWidth, sheetHeight, maxSheetHeight } = this.options;
    if (sheetWidth > MOST_COLUMNS * CANVAS_BOX_ATLAS_GUTTER) {
      throw new Error(`CanvasBoxBatch sheetWidth ${sheetWidth} is too wide.`);
    }

    this.sheet = new PaintSheet(sheetWidth, sheetHeight, maxSheetHeight);
    const geometry = unitBox();
    this.words = new Float32Array(maxBoxes * WORDS);
    const buffer = new InstancedInterleavedBuffer(this.words, WORDS, 1);
    buffer.setUsage(DynamicDrawUsage);
    const view = (name: string, offset: number) => {
      const attribute = new InterleavedBufferAttribute(buffer, 4, offset);
      geometry.setAttribute(name, attribute);
      return attribute;
    };
    this.views = {
      boxLight: view("boxLight", LIGHT),
      boxBounds: view("boxBounds", BOUNDS),
      boxTint: view("boxTint", TINT),
      boxPaint: view("boxPaint", PAINT),
    };

    this.mesh = new InstancedMesh(
      geometry,
      new CanvasBoxBatchMaterial(this.sheet),
      maxBoxes,
    );
    this.mesh.name = "canvas-box-batch";
    this.mesh.instanceMatrix.setUsage(DynamicDrawUsage);
    this.mesh.instanceMatrix.array.fill(0);
    this.mesh.count = 1;
    // The bodies are culled one by one, not the batch.
    this.mesh.frustumCulled = false;
    this.mesh.onBeforeRender = (_renderer, scene, camera) =>
      this.showTo(camera, scene as Scene);
    this.add(this.mesh);
  }

  /** How many boxes the batch draws right now. */
  get drawnBoxes(): number {
    let drawn = 0;
    for (const slot of this.slots.values())
      if (slot.seenAt === this.now) drawn++;
    return drawn;
  }

  /** Draws `body`'s boxes from now on, whatever is put on it later included. */
  join(body: Object3D) {
    if (this.bodies.has(body)) return;
    this.bodies.add(body);
    body.traverse((part) => {
      if (part instanceof BoxLayer) this.ahead.unshift(part);
    });
  }

  /** Gives `body`'s boxes back their own draws. */
  leave(body: Object3D) {
    if (!this.bodies.delete(body)) return;
    for (const [layer, slot] of this.slots)
      if (slot.body === body) this.release(layer);
  }

  /**
   * Takes over how each body stands, is lit and painted now. Once a frame,
   * after the world's matrices are up to date and before its shadow maps.
   */
  update(renderer: Renderer) {
    this.now++;
    if (this.isOn) {
      const root = rootOf(this);
      for (const body of this.bodies)
        if (isShown(body, root)) this.visit(body, renderer);
      this.paintAhead(renderer);
    }
    let count = 0;
    for (const slot of this.slots.values()) {
      if (slot.seenAt === this.now) count = Math.max(count, slot.index + 1);
      else this.park(slot);
    }
    // A compile passes over a mesh without instances: until the batch is on,
    // it has one that shrinks to a point.
    this.mesh.count = this.isOn ? count : 1;
  }

  dispose() {
    for (const layer of [...this.slots.keys()]) this.release(layer);
    this.bodies.clear();
    this.ahead.length = 0;
    this.sheet.dispose();
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
    this.mesh.dispose();
  }

  private visit(part: Object3D, renderer: Renderer) {
    if (!part.visible) return;
    if (part instanceof BoxLayer) this.write(part, renderer);
    for (const child of part.children) this.visit(child, renderer);
  }

  private write(layer: BoxLayer, renderer: Renderer) {
    const slot = this.slotFor(layer);
    if (!slot) return;
    const { atlas } = layer;
    if (atlas && slot.painted !== atlas.texture.version)
      this.paint(slot, renderer);
    layer.layers.mask = 0;
    slot.seenAt = this.now;
    this.writeMatrix(slot);
    this.writeWords(slot);
  }

  /** The layer's slot, made or given up as the layer now is. */
  private slotFor(layer: BoxLayer): Slot | null {
    const material = layer.material as MeshBasicNodeMaterial;
    const { colorNode } = material;
    const isSolid =
      material.visible &&
      !material.transparent &&
      material.opacity === 1 &&
      layer.renderOrder === 0;
    const slot = this.slots.get(layer);
    if (slot) {
      if (
        isSolid &&
        slot.material === material &&
        slot.colorNode === colorNode &&
        slot.geometry === layer.geometry
      ) {
        return slot;
      }
      this.release(layer);
    }
    if (!isSolid || this.refused.get(layer) === colorNode) return null;
    const admitted = this.canJoin(layer) ? this.admit(layer, material) : null;
    if (!admitted) this.refused.set(layer, colorNode);
    return admitted;
  }

  private canJoin(layer: BoxLayer): boolean {
    const material = layer.material as MeshBasicNodeMaterial;
    const { atlas } = layer;
    if (
      !atlas?.layout ||
      atlas.layout.width > this.options.sheetWidth ||
      Math.max(
        layer.widthSegments,
        layer.heightSegments,
        layer.depthSegments,
      ) >= MOST_TEXELS ||
      turnOf(layer) === null
    ) {
      return false;
    }
    const { shadowBody, entityLight, skipShadow } = material.userData as {
      shadowBody?: EntityShadowBody;
      entityLight?: EntityLightValue;
      skipShadow?: boolean;
    };
    if (
      !material.isMeshBasicNodeMaterial ||
      material.map !== atlas.texture ||
      material.blending !== NormalBlending ||
      !material.depthTest ||
      !material.depthWrite ||
      !isWhite(material.color) ||
      (material.side !== DoubleSide && layer.isCutout) ||
      material.positionNode ||
      skipShadow === true ||
      !entityLight ||
      (shadowBody && !isShadedInPlace(shadowBody))
    ) {
      return false;
    }
    const own = entityLightOriginalOf(material);
    if (!own || own.outputNode) return false;
    return (
      own.colorNode === (shadowBody ? shadowedBodyColorNode() : null) ||
      !!this.options.tintOf?.(material)
    );
  }

  private admit(layer: BoxLayer, material: MeshBasicNodeMaterial): Slot | null {
    const body = this.bodyOf(layer);
    const layout = layer.atlas?.layout;
    if (!body || !layout) return null;
    if (this.isFull) this.reclaim();
    if (this.isFull) return null;
    const { width, height } = layout;
    let place = this.sheet.take(width, height);
    if (!place && this.reclaim()) place = this.sheet.take(width, height);
    if (!place) return null;
    const slot: Slot = {
      index: this.freeIndices.pop() ?? this.slots.size,
      layer,
      body,
      place,
      painted: -1,
      isTurned: turnOf(layer) === true,
      geometry: layer.geometry,
      material,
      colorNode: material.colorNode,
      seenAt: -1,
    };
    this.slots.set(layer, slot);
    layer.geometry.addEventListener("dispose", this.onDispose);
    return slot;
  }

  private get isFull(): boolean {
    return this.slots.size >= this.options.maxBoxes;
  }

  /** The body that carries `layer`, if it is one of the batch's. */
  private bodyOf(layer: BoxLayer): Object3D | null {
    let part: Object3D | null = layer;
    while (part && !this.bodies.has(part)) part = part.parent;
    return part;
  }

  /** Frees the places of boxes their bodies no longer wear (a hat taken off
   * and kept), and says whether there were any. */
  private reclaim(): boolean {
    const { size } = this.slots;
    for (const [layer, { body }] of this.slots)
      if (this.bodyOf(layer) !== body) this.release(layer);
    return this.slots.size < size;
  }

  /** A layer thrown away frees its place without a word from its body. */
  private readonly onDispose = ({ target }: { target: unknown }) => {
    for (const [layer, { geometry }] of this.slots) {
      if (geometry === target) return this.release(layer);
    }
  };

  private release(layer: BoxLayer) {
    const slot = this.slots.get(layer);
    if (!slot) return;
    this.park(slot);
    this.slots.delete(layer);
    this.freeIndices.push(slot.index);
    this.sheet.give(slot.place);
    slot.geometry.removeEventListener("dispose", this.onDispose);
    // There may be room now for one that found none.
    this.refused = new WeakMap();
  }

  /** Out of the picture: the instance shrinks to nothing and the layer has
   * its own draw back. */
  private park(slot: Slot) {
    if (slot.seenAt < 0) return;
    slot.seenAt = -1;
    const { layer } = slot;
    layer.layers.mask = layersOf(layer).mask;
    const { instanceMatrix } = this.mesh;
    const start = slot.index * 16;
    instanceMatrix.array.fill(0, start, start + 16);
    markInstanceChanged(instanceMatrix, slot.index);
  }

  private paint(slot: Slot, renderer: Renderer) {
    const { atlas } = slot.layer;
    if (!atlas) return;
    slot.painted = atlas.texture.version;
    this.sheet.paint(renderer, slot.layer, slot.place);
  }

  private paintAhead(renderer: Renderer) {
    let left = this.options.paintsAhead;
    while (left > 0) {
      const layer = this.ahead.pop();
      if (!layer) return;
      const slot = this.slotFor(layer);
      if (!slot || slot.painted === layer.atlas?.texture.version) continue;
      this.paint(slot, renderer);
      left--;
    }
  }

  private writeMatrix({ layer, index, isTurned }: Slot) {
    const { placing } = this;
    const { elements } = layer.matrixWorld;
    const [x, y, z] = extentOf(layer, isTurned);
    for (let i = 0; i < 4; i++) {
      placing[i] = elements[i] * x;
      placing[4 + i] = elements[4 + i] * y;
      placing[8 + i] = elements[8 + i] * z;
      placing[12 + i] = elements[12 + i];
    }
    const { instanceMatrix } = this.mesh;
    if (
      copyIfChanged(placing, instanceMatrix.array as Float32Array, index * 16)
    )
      markInstanceChanged(instanceMatrix, index);
  }

  private writeWords({ layer, material, index, place, isTurned }: Slot) {
    const { wording: row, words } = this;
    const { shadowBody, entityLight } = material.userData as {
      shadowBody?: EntityShadowBody;
      entityLight: EntityLightValue;
    };
    const { value: light } = entityLight;
    row[LIGHT] = light.r;
    row[LIGHT + 1] = light.g;
    row[LIGHT + 2] = light.b;
    // `showTo` knows the camera.
    row[LIGHT + 3] = words[index * WORDS + LIGHT + 3];
    if (shadowBody) {
      const { x, y, z, w } = shadowBody.selfBounds;
      row[BOUNDS] = x;
      row[BOUNDS + 1] = y;
      row[BOUNDS + 2] = z;
      row[BOUNDS + 3] = w;
    } else {
      row.fill(0, BOUNDS, BOUNDS + 3);
      row[BOUNDS + 3] = NO_SHADOW;
    }
    const tint = this.options.tintOf?.(material);
    row[TINT] = tint?.color.x ?? 0;
    row[TINT + 1] = tint?.color.y ?? 0;
    row[TINT + 2] = tint?.color.z ?? 0;
    row[TINT + 3] = tint?.amount ?? 0;
    row[PAINT] =
      place.x / CANVAS_BOX_ATLAS_GUTTER +
      (place.y / CANVAS_BOX_ATLAS_GUTTER) * MOST_COLUMNS;
    row[PAINT + 1] = layer.widthSegments;
    row[PAINT + 2] = layer.heightSegments;
    row[PAINT + 3] =
      layer.depthSegments +
      (layer.isCutout ? CUT : 0) +
      (isTurned ? TURNED : 0);
    if (copyIfChanged(row, words, index * WORDS)) this.markWords(index);
  }

  /** Leaves out of `camera`'s picture the boxes whose layers it does not see:
   * a body behind a wall, which still casts its shadow. */
  private showTo(camera: Camera, scene: Scene) {
    // A depth pass draws every box, whatever this says.
    if (scene.overrideMaterial) return;
    const { words } = this;
    for (const { layer, index, seenAt } of this.slots.values()) {
      if (seenAt !== this.now) continue;
      const at = index * WORDS + LIGHT + 3;
      const isHidden = camera.layers.test(layersOf(layer)) ? 0 : 1;
      if (words[at] === isHidden) continue;
      words[at] = isHidden;
      this.markWords(index);
    }
  }

  private markWords(index: number) {
    markInstanceChanged(this.views.boxLight, index);
    markInstanceChanged(this.views.boxPaint, index);
  }
}

/** The layers a box in the batch is seen on: its own are taken. */
const layersOf = ({ parent }: BoxLayer) => (parent ?? ON_EVERY_VIEW).layers;
const ON_EVERY_VIEW = new Object3D();

/** Copies `from` over `to` at `start` and says whether that changed it. */
function copyIfChanged(
  from: Float32Array,
  to: Float32Array,
  start: number,
): boolean {
  for (let i = 0; i < from.length; i++) {
    if (to[start + i] !== from[i]) {
      to.set(from, start);
      return true;
    }
  }
  return false;
}

function rootOf(object: Object3D): Object3D {
  let root = object;
  while (root.parent) root = root.parent;
  return root;
}

/** Whether `body` and all it hangs from are visible under `root`. */
function isShown(body: Object3D, root: Object3D): boolean {
  let object = body;
  while (object.visible && object.parent) object = object.parent;
  return object === root && object.visible;
}

/** A layer's size along the axes of its geometry ({@link facesOf}). */
const extentOf = (
  { width, height, depth }: BoxLayer,
  isTurned: boolean,
): [number, number, number] =>
  isTurned ? [depth, height, width] : [width, height, depth];

/** Whether nobody moved a corner of the layer's box. */
function standsAs(layer: BoxLayer, isTurned: boolean): boolean {
  const { geometry } = layer;
  if (geometry.type !== "BoxGeometry") return false;
  const { array } = geometry.getAttribute("position");
  const half = extentOf(layer, isTurned).map((size) => Math.fround(size / 2));
  for (let i = 0; i < array.length; i++)
    if (Math.abs(array[i]) !== half[i % 3]) return false;
  return array.length === 72;
}

/** Whether the body is shaded where it is drawn, by whatever is in the way. */
function isShadedInPlace(body: EntityShadowBody): boolean {
  const { elements } = body.worldMatrix;
  return (
    body.minOccluderDepth === 0 &&
    body.ignoresSelf === 0 &&
    body.worldOffset.lengthSq() === 0 &&
    elements.every((value, i) => value === (i % 5 === 0 ? 1 : 0))
  );
}
