import {
  CanvasTexture,
  ClampToEdgeWrapping,
  Color,
  NearestFilter,
  NearestMipmapNearestFilter,
  SRGBColorSpace,
  Texture,
  Vector3,
  type Renderer,
} from "three/webgpu";

import { ThreeUtils } from "../../utils";
import {
  regenerateMipmaps,
  writeTextureImage,
  writeTextureTile,
} from "../../utils/gpu-texture-writes";

import {
  type FaceAnimationFrame,
  faceAnimationFrameAt,
} from "./face-animation-frame";
import {
  classifyTexels,
  mergeTexelClasses,
  readImagePixels,
  type TexelAlphaCuts,
  type TexelClasses,
  UNREADABLE_TEXELS,
} from "./see-through-texels";
import { UV } from "./uv";

type BakedFrame = {
  /** Top row first for the atlas canvas, bottom row first for the GPU. */
  canvas: ImageData;
  gpu: Uint8Array;
};

type AtlasAnimationPatch = {
  scratch: HTMLCanvasElement;
  baked?: BakedFrame;
  x: number;
  y: number;
  size: number;
  dstPosition: Vector3;
};

/** See `WorldOptions.blockTextureFiltering`. */
export type AtlasFilteringMode = "nearest" | "mip-aniso";

/** The glancing-angle fix's anisotropy: enough to kill the streak without
 * paying for the GPU's full max (8 or 16 on most hardware). */
const MIP_ANISO_LEVEL = 4;

// Keep at most 32 strips of a 2048px atlas of 16px tiles, even when
// several consumers walk it in different orders across loading frames.
const MAX_READBACK_BYTES = 4 * 1024 * 1024;
const READBACK_LIFETIME_MS = 1500;

/**
 * The filter/mip/anisotropy settings for a mode, pulled out of
 * `AtlasTexture.applyFiltering` so the mapping is testable without a
 * canvas or a GL context.
 */
export function resolveAtlasFiltering(mode: AtlasFilteringMode): {
  minFilter: typeof NearestFilter | typeof NearestMipmapNearestFilter;
  magFilter: typeof NearestFilter;
  generateMipmaps: boolean;
  anisotropy: number;
} {
  const isMipAniso = mode === "mip-aniso";
  return {
    minFilter: isMipAniso ? NearestMipmapNearestFilter : NearestFilter,
    // Magnification (up close) is untouched either way: nearest-only, so a
    // texel stays a hard-edged square right in front of the camera. Only
    // minification (a wall far off axis) ever reaches a lower mip level.
    magFilter: NearestFilter,
    generateMipmaps: isMipAniso,
    anisotropy: isMipAniso ? MIP_ANISO_LEVEL : 1,
  };
}

/**
 * A texture atlas is a collection of textures that are packed into a single texture.
 * This is useful for reducing the number of draw calls required to render a scene, since
 * all block textures can be rendered with a single draw call.
 *
 * By default, the texture atlas creates an additional border around each texture to prevent
 * texture bleeding.
 *
 * ![Texture bleeding](/img/docs/texture-bleeding.png)
 *
 * @noInheritDoc
 */
export class AtlasTexture extends CanvasTexture {
  private static sharedUnknownTexture: AtlasTexture | null = null;

  /**
   * The number of textures per side of the texture atlas
   */
  public countPerSide: number;

  /**
   * Since the texture atlas is a square, the dimension is the length of one side.
   */
  public dimension: number;

  /**
   * The canvas that is used to generate the texture this.
   */
  public canvas: HTMLCanvasElement;

  /**
   * The margin between each block texture in the this.
   */
  public atlasMargin = 0;

  /**
   * The offset of each block's texture to the end of its border.
   */
  public atlasOffset = 0;

  /**
   * The ratio of the texture on the atlas to the original texture.
   */
  public atlasRatio = 0;

  /**
   * The list of block animations that are being used by this texture atlas.
   */
  public animations: {
    animation: FaceAnimation;
    /** Unused: frames come from {@link animationClock}, not timers. */
    timer: null;
    patch: AtlasAnimationPatch;
    durationsMs: number[];
    /** The frame last drawn, as index * (fades + 1) + step; -1 for none. */
    drawnFrame: number;
    frames?: (BakedFrame | undefined)[];
  }[] = [];

  // An image can appear on several faces at once. All the slots in one
  // atlas have identical dimensions and padding.
  private readonly bakedImages = new WeakMap<HTMLImageElement, BakedFrame>();
  private bakedBytes = 0;

  /**
   * Seconds the animated faces read their frame from. The world points it
   * at its shared shader clock, so every client shows the same frame of the
   * same water at the same moment; on its own it runs on local time.
   */
  public animationClock: () => number = () => performance.now() / 1000;

  private readonly scratchFrame: FaceAnimationFrame = {
    index: 0,
    next: 0,
    fadeStep: 0,
  };

  private pendingAnimationPatches = new Map<
    FaceAnimation,
    AtlasAnimationPatch
  >();

  /**
   * Ranges something has drawn into since the atlas was built. Every slot
   * starts as the unknown checker; a slot missing from this set is still
   * wearing it, which is what {@link isRangePainted} answers for the texture
   * census. Shared with clones, which share the pixels too.
   */
  private paintedRangeKeys = new Set<string>();

  /**
   * Ranges painted by a fallback fill rather than by their own art. Kept
   * apart from {@link paintedRangeKeys} so the census can still report them
   * as missing their real texture; a real draw clears the mark.
   */
  private fallbackRangeKeys = new Set<string>();

  /**
   * {@link rangeTexelClasses} answers by range and cuts, dropped for a range
   * whenever something draws into it. Shared with clones, like the pixels.
   */
  private texelClassCache = new Map<string, TexelClasses>();

  // A pass over a registry (transmittance, icons, terrain) asks for thousands
  // of tiny rectangles. A canvas read can flush the entire backing surface,
  // even on a CPU canvas. Read occupied rows once across loading tasks.
  // Clones share the canvas, so they share invalidation and the expiry too.
  private readback = {
    rows: new Map<number, Uint8ClampedArray>(),
    pendingExpiry: false,
  };

  private invalidatePixelRows(top: number, height: number) {
    const { rows } = this.readback;
    if (!rows.size) return;
    const inner = Math.max(1, Math.round(this.dimension * this.atlasRatio));
    for (const y of rows.keys()) {
      if (y < top + height && y + inner > top) rows.delete(y);
    }
  }

  private static rangeKey(range: UV) {
    return `${range.startU}|${range.startV}|${range.endU}|${range.endV}`;
  }

  /** Whether anything has been drawn into `range` since the atlas was built. */
  isRangePainted(range: UV) {
    return this.paintedRangeKeys.has(AtlasTexture.rangeKey(range));
  }

  /**
   * How many ranges have been drawn into since the atlas was built. It moves
   * when a slot gets its first paint, by whichever path (a drawn image, an
   * animation's keyframe): what a reader waiting on an unpainted slot
   * watches, in place of asking again every frame.
   */
  get paintedRangeCount() {
    return this.paintedRangeKeys.size;
  }

  /** Whether `range` wears a fallback fill instead of its own texture. */
  isRangeFallback(range: UV) {
    return this.fallbackRangeKeys.has(AtlasTexture.rangeKey(range));
  }

  /**
   * The RGBA8 pixels painted inside `range` (its texture, without the
   * margin around it), or null while nothing has been painted there. One
   * independent copy, even when multiple faces share a slot.
   */
  readRangePixels(range: UV): Uint8ClampedArray | null {
    if (!this.isRangePainted(range)) return null;
    const context = this.canvas.getContext("2d");
    if (!context) return null;
    const size = Math.max(1, Math.round(this.dimension * this.atlasRatio));
    const x = Math.round(
      (range.startU - this.atlasOffset) * this.canvas.width + this.atlasMargin,
    );
    const y = Math.round(
      (1 - range.endV - this.atlasOffset) * this.canvas.height +
        this.atlasMargin,
    );
    const { width } = this.canvas;
    const stripBytes = width * size * 4;
    if (
      this.countPerSide === 1 ||
      stripBytes > MAX_READBACK_BYTES ||
      x < 0 ||
      x + size > width
    ) {
      return context.getImageData(x, y, size, size).data;
    }
    const cache = this.readback;
    const { rows } = cache;
    let strip = rows.get(y);
    if (!strip) {
      if ((rows.size + 1) * stripBytes > MAX_READBACK_BYTES) rows.clear();
      strip = context.getImageData(0, y, width, size).data;
      rows.set(y, strip);
      if (!cache.pendingExpiry) {
        cache.pendingExpiry = true;
        setTimeout(() => {
          rows.clear();
          cache.pendingExpiry = false;
        }, READBACK_LIFETIME_MS);
      }
    }
    const stride = width * 4;
    const line = size * 4;
    const pixels = new Uint8ClampedArray(size * line);
    for (let row = 0; row < size; row++) {
      const offset = row * stride + x * 4;
      pixels.set(strip.subarray(offset, offset + line), row * line);
    }
    return pixels;
  }

  /**
   * Whether `range` holds solid or translucent texels (see
   * `classifyTexels`): its painted pixels, every keyframe of an animation
   * playing there, or the opaque unknown checker while nothing is painted.
   */
  rangeTexelClasses(range: UV, cuts: TexelAlphaCuts): TexelClasses {
    const key = `${AtlasTexture.rangeKey(range)}|${cuts.hole}|${cuts.solid}`;
    const cached = this.texelClassCache.get(key);
    if (cached) return { ...cached };

    const rangeKey = AtlasTexture.rangeKey(range);
    const animation = this.animations.find(
      (entry) => AtlasTexture.rangeKey(entry.animation.range) === rangeKey,
    );
    let classes: TexelClasses;
    if (animation) {
      classes = { solid: false, translucent: false };
      for (const [, frame] of animation.animation.keyframes) {
        if ((frame as Color).isColor) {
          classes.solid = true;
          continue;
        }
        const pixels = readImagePixels(frame);
        mergeTexelClasses(
          classes,
          pixels ? classifyTexels(pixels, cuts) : UNREADABLE_TEXELS,
        );
      }
    } else if (!this.isRangePainted(range)) {
      classes = { solid: true, translucent: false };
    } else {
      const pixels = this.readRangePixels(range);
      classes = pixels
        ? classifyTexels(pixels, cuts)
        : { ...UNREADABLE_TEXELS };
    }
    this.texelClassCache.set(key, classes);
    return { ...classes };
  }

  private forgetTexelClasses(range?: UV) {
    if (!range) {
      this.texelClassCache.clear();
      return;
    }
    const prefix = `${AtlasTexture.rangeKey(range)}|`;
    for (const key of this.texelClassCache.keys()) {
      if (key.startsWith(prefix)) this.texelClassCache.delete(key);
    }
  }

  /**
   * Paint `range` with a stand-in colour and remember that it is one, so a
   * later census still lists the slot as unpainted by its own art.
   */
  fillRangeAsFallback(range: UV, color: Color) {
    this.drawImageToRange(range, color);
    this.fallbackRangeKeys.add(AtlasTexture.rangeKey(range));
    this.needsUpdate = true;
  }

  /**
   * Create a new texture this.
   *
   * @param textureMap A map that points a side name to a texture or color.
   * @param ranges The ranges on the texture atlas generated by the server.
   * @param options The options used to create the texture this.
   * @returns The texture atlas generated.
   */
  // Defaults exist because three.js constructs textures with no arguments:
  // `Texture.clone()` is `new this.constructor().copy(source)`, so a clone
  // passes through here before `copy` installs the real atlas state. With
  // required arguments that path fed NaN into the power-of-two loop below,
  // which can never converge on NaN — a held torch cloning its flame strip
  // froze the whole tab.
  constructor(
    countPerSide = 1,
    dimension = 1,
    canvas = document.createElement("canvas"),
    filtering: AtlasFilteringMode = "nearest",
  ) {
    super(canvas);

    this.canvas = canvas;

    this.countPerSide = countPerSide;
    this.dimension = dimension;

    if (countPerSide === 1) {
      this.atlasOffset = 0;
      this.atlasRatio = 1;
      this.atlasMargin = 0;
    } else {
      this.atlasOffset = 1 / (countPerSide * 4);

      this.atlasMargin = 1;
      this.atlasRatio =
        (this.atlasMargin / this.atlasOffset / countPerSide -
          2 * this.atlasMargin) /
        dimension;

      if (!Number.isFinite(this.atlasRatio)) {
        // The doubling loop below cannot converge on NaN or Infinity; it
        // would spin the main thread forever. Refuse loudly instead.
        throw new Error(
          `AtlasTexture cannot be built from countPerSide=${countPerSide}, ` +
            `dimension=${dimension}: the atlas ratio is not finite`,
        );
      }

      while (this.atlasRatio !== Math.floor(this.atlasRatio)) {
        this.atlasRatio *= 2;
        this.atlasMargin *= 2;
      }
    }

    const canvasWidth =
      (dimension * this.atlasRatio + this.atlasMargin * 2) * countPerSide;
    const canvasHeight =
      (dimension * this.atlasRatio + this.atlasMargin * 2) * countPerSide;
    this.canvas.width = canvasWidth;
    this.canvas.height = canvasHeight;

    const context = this.canvas.getContext("2d");
    context.imageSmoothingEnabled = false;

    this.wrapS = ClampToEdgeWrapping;
    this.wrapT = ClampToEdgeWrapping;
    this.applyFiltering(filtering);
    this.needsUpdate = true;
    this.colorSpace = SRGBColorSpace;

    const unknown = AtlasTexture.makeUnknownImage(canvasWidth / countPerSide);

    for (let x = 0; x < countPerSide; x++) {
      for (let y = 0; y < countPerSide; y++) {
        context.drawImage(
          unknown,
          (x / countPerSide) * canvasWidth,
          (y / countPerSide) * canvasHeight,
          canvasWidth / countPerSide,
          canvasHeight / countPerSide,
        );
      }
    }
  }

  /**
   * Switches how this atlas samples at glancing angles. Safe to call on a
   * live atlas already bound to chunk materials (sets `needsUpdate` so the
   * next upload carries the new filter/mip settings) — an A/B run can flip
   * this without rebuilding the world. See `WorldOptions.blockTextureFiltering`.
   */
  applyFiltering(mode: AtlasFilteringMode): void {
    const settings = resolveAtlasFiltering(mode);
    this.minFilter = settings.minFilter;
    this.magFilter = settings.magFilter;
    this.generateMipmaps = settings.generateMipmaps;
    this.anisotropy = settings.anisotropy;
    this.needsUpdate = true;
  }

  /**
   * Carries the atlas geometry so `clone()` yields a faithful atlas view
   * sharing the source's pixels, with independently settable repeat/offset
   * (how the held torch windows its flame strip). Animations deliberately do
   * not transfer: their timers drive the source's own offsets, and a clone
   * inheriting them would be fought over by two drivers.
   */
  copy(source: this): this {
    super.copy(source);
    this.canvas = source.canvas;
    this.countPerSide = source.countPerSide;
    this.dimension = source.dimension;
    this.atlasMargin = source.atlasMargin;
    this.atlasOffset = source.atlasOffset;
    this.atlasRatio = source.atlasRatio;
    this.paintedRangeKeys = source.paintedRangeKeys;
    this.fallbackRangeKeys = source.fallbackRangeKeys;
    this.texelClassCache = source.texelClassCache;
    this.readback = source.readback;
    return this;
  }

  /**
   * Paints the entire canvas with a specified color using Three.js Color.
   *
   * @param color A Three.js Color instance to use for painting.
   */
  paintColor(color: Color) {
    this.drawImageToRange(
      {
        startU: 0,
        endU: 1,
        startV: 0,
        endV: 1,
      },
      color,
    );
  }

  /**
   * Draw a texture to a range on the texture atlas.
   *
   * @param range The range on the texture atlas to draw the texture to.
   * @param image The texture to draw to the range.
   */
  drawImageToRange(
    range: UV,
    image:
      | typeof Image
      | HTMLImageElement
      | HTMLCanvasElement
      | Color
      | Texture,
    clearRect = true,
    opacity = 1.0,
  ) {
    const { startU, endV } = range;

    const image2 = ThreeUtils.isTexture(image)
      ? (image.image as CanvasImageSource)
      : (image as HTMLImageElement);

    if (!image2) {
      return;
    }

    const rangeKey = AtlasTexture.rangeKey(range);
    this.paintedRangeKeys.add(rangeKey);
    this.fallbackRangeKeys.delete(rangeKey);
    this.invalidatePixelRows(
      (1 - endV - this.atlasOffset) * this.canvas.height,
      this.dimension * this.atlasRatio + 2 * this.atlasMargin,
    );
    if (range.startU === 0 && range.endU === 1) this.forgetTexelClasses();
    else this.forgetTexelClasses(range);

    const context = this.canvas.getContext("2d");

    context.save();

    const canvasWidth = this.canvas.width;
    const canvasHeight = this.canvas.height;

    context.globalAlpha = opacity;

    if (opacity !== 1) context.globalCompositeOperation = "lighter";

    if (clearRect) {
      context.clearRect(
        (startU - this.atlasOffset) * canvasWidth,
        (1 - endV - this.atlasOffset) * canvasHeight,
        this.dimension * this.atlasRatio + 2 * this.atlasMargin,
        this.dimension * this.atlasRatio + 2 * this.atlasMargin,
      );
    }

    if ((image as any as Color).isColor) {
      const originalColor = image as any as Color;
      // Use getHexString() directly - it returns the sRGB hex that was originally passed in
      // Do NOT use convertLinearToSRGB() as that would double-convert and wash out colors
      // When Color is created from hex string like "#9be9a8", getHexString() returns "9be9a8"
      context.fillStyle = `#${originalColor.getHexString()}`;
      context.fillRect(
        (startU - this.atlasOffset) * canvasWidth,
        (1 - endV - this.atlasOffset) * canvasHeight,
        this.dimension * this.atlasRatio + 2 * this.atlasMargin,
        this.dimension * this.atlasRatio + 2 * this.atlasMargin,
      );

      return;
    }

    this.drawPaddedTile(
      context,
      image2,
      (startU - this.atlasOffset) * canvasWidth,
      (1 - endV - this.atlasOffset) * canvasHeight,
    );

    context.restore();

    this.needsUpdate = true;
  }

  /**
   * Draws a texture into the cell whose top-left corner is (x, y): the
   * texture in the middle and its edge texels repeated out across the
   * margin. A sample that lands just past the tile's edge (an antialiased
   * pixel centre outside a quad, a mip or anisotropic tap) reads the edge's
   * own texel. The margin used to hold the whole texture stretched over the
   * cell, so the texel next to the edge came from a few texels in: on a
   * plant, whose edges are clear, petals and leaves drew as dashed lines
   * along every quad's border.
   */
  private drawPaddedTile(
    context: CanvasRenderingContext2D,
    source: CanvasImageSource,
    x: number,
    y: number,
  ) {
    const margin = this.atlasMargin;
    const inner = this.dimension * this.atlasRatio;
    const sourceWidth =
      (source as HTMLImageElement).naturalWidth ||
      (source as { width: number }).width;
    const sourceHeight =
      (source as HTMLImageElement).naturalHeight ||
      (source as { height: number }).height;

    context.drawImage(source, x + margin, y + margin, inner, inner);

    if (margin <= 0 || !sourceWidth || !sourceHeight) return;

    const right = sourceWidth - 1;
    const bottom = sourceHeight - 1;
    const far = x + margin + inner;
    const low = y + margin + inner;
    // [sx, sy, sw, sh, dx, dy, dw, dh]: four edge strips, four corners.
    const pieces: number[][] = [
      [0, 0, 1, sourceHeight, x, y + margin, margin, inner],
      [right, 0, 1, sourceHeight, far, y + margin, margin, inner],
      [0, 0, sourceWidth, 1, x + margin, y, inner, margin],
      [0, bottom, sourceWidth, 1, x + margin, low, inner, margin],
      [0, 0, 1, 1, x, y, margin, margin],
      [right, 0, 1, 1, far, y, margin, margin],
      [0, bottom, 1, 1, x, low, margin, margin],
      [right, bottom, 1, 1, far, low, margin, margin],
    ];
    for (const [sx, sy, sw, sh, dx, dy, dw, dh] of pieces) {
      context.drawImage(source, sx, sy, sw, sh, dx, dy, dw, dh);
    }
  }

  registerAnimation(
    range: UV,
    keyframes: [number, Color | HTMLImageElement][],
    fadeFrames = 0,
    cacheBytes = 0,
  ) {
    const animation = new FaceAnimation(range, keyframes, fadeFrames);

    // Animation frames never set `needsUpdate` on this texture: doing so
    // re-uploads the entire atlas canvas to the GPU every frame change,
    // which for a fading animation means a multi-megabyte texSubImage2D
    // stall on nearly every frame. Frames are composited on a per-animation
    // scratch canvas instead, mirrored onto the atlas canvas (so full
    // uploads stay coherent), and queued as a small sub-rectangle GPU patch
    // that the world flushes before rendering.
    const bake =
      Number.isFinite(cacheBytes) &&
      cacheBytes > 0 &&
      this.countPerSide > 1 &&
      fadeFrames === 0 &&
      this.flipY &&
      !this.premultiplyAlpha;
    const patch = this.makeAnimationPatch(animation, bake);
    const entry = {
      animation,
      timer: null as null,
      patch,
      frames: bake
        ? keyframes.map(([, source]) =>
            this.bakeFrame(patch, source, cacheBytes),
          )
        : undefined,
      durationsMs: animation.keyframes.map(([duration]) => duration),
      drawnFrame: -1,
    };
    this.animations.push(entry);
    this.forgetTexelClasses(range);
    this.tickAnimation(entry, this.animationClock());
  }

  /** Bake only immutable, decoded frames at registration. The scratch
   * surface is a single cell. Never read back the full atlas. */
  private bakeFrame(
    patch: AtlasAnimationPatch,
    source: Color | HTMLImageElement,
    budget: number,
  ): BakedFrame | undefined {
    if ("isColor" in source || !source.complete || !source.naturalWidth) return;
    const found = this.bakedImages.get(source);
    if (found) return found;
    const { size, scratch } = patch;
    const stride = 4 * size;
    const bytes = size * stride;
    if (this.bakedBytes + bytes * 2 > budget) return;
    this.drawAnimationKeyframe(patch, source, true, 1);
    let canvas: ImageData;
    try {
      canvas = scratch.getContext("2d").getImageData(0, 0, size, size);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "SecurityError"))
        throw error;
      // A cross-origin image can be drawn but not read. Reset the
      // scratch surface so a later readable frame can still be baked.
      scratch.width = size;
      scratch.getContext("2d").imageSmoothingEnabled = false;
      return;
    }
    const gpu = new Uint8Array(bytes);
    for (let i = 0; i < bytes; i += stride) {
      gpu.set(canvas.data.subarray(i, i + stride), bytes - stride - i);
    }
    const frame = { canvas, gpu };
    this.bakedBytes += 2 * bytes;
    this.bakedImages.set(source, frame);
    return frame;
  }

  /**
   * Draws whichever animated faces changed frame since the last call, read
   * off {@link animationClock}. Called once a frame by the world; a face
   * whose frame has not changed costs a lookup and nothing else.
   */
  tickAnimations(seconds = this.animationClock()) {
    for (const entry of this.animations) this.tickAnimation(entry, seconds);
  }

  private tickAnimation(
    entry: AtlasTexture["animations"][number],
    seconds: number,
  ) {
    const { animation, patch } = entry;
    const fades = animation.fadeFrames;
    const frame = faceAnimationFrameAt(
      entry.durationsMs,
      fades,
      seconds * 1000,
      this.scratchFrame,
    );
    const drawn = frame.index * (fades + 1) + frame.fadeStep;
    if (drawn === entry.drawnFrame) return;
    entry.drawnFrame = drawn;

    const current = animation.keyframes[frame.index][1];
    patch.baked =
      this.flipY && !this.premultiplyAlpha
        ? entry.frames?.[frame.index]
        : undefined;
    if (patch.baked) {
      this.commitAnimationPatch(animation, patch);
      return;
    }
    if (frame.fadeStep === 0) {
      this.drawAnimationKeyframe(patch, current, this.countPerSide !== 1, 1);
    } else {
      const fraction = frame.fadeStep / (fades + 1);
      this.drawAnimationKeyframe(
        patch,
        animation.keyframes[frame.next][1],
        true,
        fraction,
      );
      this.drawAnimationKeyframe(patch, current, false, 1 - fraction);
    }
    this.commitAnimationPatch(animation, patch);
  }

  private makeAnimationPatch(
    animation: FaceAnimation,
    bake: boolean,
  ): AtlasAnimationPatch {
    const { startU, endV } = animation.range;
    const canvasWidth = this.canvas.width;
    const canvasHeight = this.canvas.height;
    const size = Math.round(
      this.dimension * this.atlasRatio + 2 * this.atlasMargin,
    );
    const x = Math.round((startU - this.atlasOffset) * canvasWidth);
    const y = Math.round((1 - endV - this.atlasOffset) * canvasHeight);

    const scratch = document.createElement("canvas");
    scratch.width = size;
    scratch.height = size;
    scratch.getContext("2d", {
      willReadFrequently: bake,
    }).imageSmoothingEnabled = false;

    return {
      scratch,
      x,
      y,
      size,
      // The atlas uploads flipped (flipY), so texel row 0 is the canvas's
      // bottom row and the canvas-space rect flips.
      dstPosition: new Vector3(x, canvasHeight - y - size, 0),
    };
  }

  private drawAnimationKeyframe(
    patch: AtlasAnimationPatch,
    image: Color | HTMLImageElement,
    clearRect: boolean,
    opacity: number,
  ) {
    const context = patch.scratch.getContext("2d");
    const size = patch.size;

    context.save();
    context.globalAlpha = opacity;
    if (opacity !== 1) context.globalCompositeOperation = "lighter";

    if (clearRect) {
      context.clearRect(0, 0, size, size);
    }

    if ((image as Color).isColor) {
      context.fillStyle = `#${(image as Color).getHexString()}`;
      context.fillRect(0, 0, size, size);
      context.restore();
      return;
    }

    this.drawPaddedTile(context, image as HTMLImageElement, 0, 0);

    context.restore();
  }

  private commitAnimationPatch(
    animation: FaceAnimation,
    patch: AtlasAnimationPatch,
  ) {
    // Keep the CPU-side atlas canvas coherent so any later full upload
    // (context loss, needsUpdate from static texture edits) stays correct.
    this.invalidatePixelRows(patch.y, patch.size);
    const context = this.canvas.getContext("2d");
    if (patch.baked) {
      context.putImageData(patch.baked.canvas, patch.x, patch.y);
    } else {
      context.clearRect(patch.x, patch.y, patch.size, patch.size);
      context.drawImage(patch.scratch, patch.x, patch.y);
    }

    // An animated slot is painted by its keyframes, never by
    // drawImageToRange; the census must count it as dressed all the same.
    const rangeKey = AtlasTexture.rangeKey(animation.range);
    this.paintedRangeKeys.add(rangeKey);
    this.fallbackRangeKeys.delete(rangeKey);

    this.pendingAnimationPatches.set(animation, patch);
  }

  flushAnimationPatches(renderer: Renderer) {
    // Called by the world right before rendering: queued animation frames
    // upload as sub-rectangle patches of the GPU texture. No-op when no
    // animation ticked since the last flush.
    if (this.pendingAnimationPatches.size === 0) return;

    for (const patch of this.pendingAnimationPatches.values()) {
      const isWritten = patch.baked
        ? writeTextureTile(
            renderer,
            this,
            patch.baked.gpu,
            patch.dstPosition.x,
            patch.dstPosition.y,
            patch.size,
          )
        : writeTextureImage(
            renderer,
            this,
            patch.scratch,
            patch.dstPosition.x,
            patch.dstPosition.y,
            patch.size,
            patch.size,
          );
      if (!isWritten) {
        // Not GPU-resident yet (or the WebGL 2 fallback): the atlas canvas
        // already mirrors every patch, so a full upload covers them.
        this.pendingAnimationPatches.clear();
        this.needsUpdate = true;
        return;
      }
    }
    this.pendingAnimationPatches.clear();

    // A patch only touches mip level 0. With mips on (`mip-aniso`), every
    // level above it would otherwise keep whatever frame was baked in at
    // the last full upload forever: a flowing lava or water tile more than
    // a few blocks off would show a stuck frame while everything up close
    // animated. The chain is rebuilt only when one is in use.
    if (this.generateMipmaps) regenerateMipmaps(renderer, this);
  }

  static makeUnknownImage(
    dimension: number,
    color1 = "#FF00FF",
    color2 = "#000000",
  ) {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");

    context.imageSmoothingEnabled = false;
    context.canvas.width = dimension;
    context.canvas.height = dimension;

    const halfDim = dimension / 2;

    context.fillStyle = color1;
    context.fillRect(0, 0, halfDim, halfDim);
    context.fillRect(halfDim, halfDim, halfDim, halfDim);

    context.fillStyle = color2;
    context.fillRect(halfDim, 0, halfDim, halfDim);
    context.fillRect(0, halfDim, halfDim, halfDim);

    return canvas;
  }

  /**
   * The magenta-and-black checker every surface with no texture yet is given.
   * One instance serves all of them, so treat it as read-only: painting into
   * it or disposing it reaches every one of those surfaces at once.
   */
  static makeUnknownTexture(dimension: number) {
    if (AtlasTexture.sharedUnknownTexture) {
      return AtlasTexture.sharedUnknownTexture;
    }

    const newAtlas = new AtlasTexture(1, dimension);
    const image = AtlasTexture.makeUnknownImage(dimension);

    newAtlas.drawImageToRange(
      {
        startU: 0,
        endU: 0,
        startV: 0,
        endV: 0,
      },
      image,
    );

    newAtlas.minFilter = NearestFilter;
    newAtlas.magFilter = NearestFilter;
    newAtlas.generateMipmaps = false;
    newAtlas.needsUpdate = true;
    newAtlas.colorSpace = SRGBColorSpace;

    AtlasTexture.sharedUnknownTexture = newAtlas;
    return newAtlas;
  }
}

/**
 * The animation data that is used internally in an atlas texture. This holds the data and will be used to draw on the texture atlas.
 */
export class FaceAnimation {
  /**
   * The range of the texture atlas that this animation uses.
   */
  public range: UV;

  /**
   * The keyframes of the animation. This will be queried and drawn to the
   * texture atlas.
   */
  public keyframes: [number, HTMLImageElement | Color][];

  /**
   * The fading duration between each keyframe in milliseconds.
   */
  public fadeFrames: number;

  /**
   * Create a new face animation. This holds the data and will be used to draw on the texture atlas.
   *
   * @param range The range of the texture atlas that this animation uses.
   * @param keyframes The keyframes of the animation. This will be queried and drawn to the texture atlas.
   * @param fadeFrames The fading duration between each keyframe in milliseconds.
   */
  constructor(
    range: UV,
    keyframes: [number, HTMLImageElement | Color][],
    fadeFrames = 0,
  ) {
    if (!range) {
      throw new Error("Texture range is required for FaceAnimation.");
    }

    if (keyframes.length <= 1) {
      throw new Error("FaceAnimation must have at least two keyframe.");
    }

    this.range = range;
    this.keyframes = keyframes as any;
    this.fadeFrames = fadeFrames;
  }
}
