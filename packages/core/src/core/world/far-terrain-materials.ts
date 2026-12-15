/**
 * The far layer's materials as GPU data: by default one texture-array layer per block
 * face the materials name, and per class a row of layer indices and shares
 * the fragment shader reads to paint each face (far-terrain.ts). Pure: the
 * caller uploads the arrays.
 */

import type {
  FarFaceLook,
  FarFaceSide,
  FarTerrainMaterial,
  FarTerrainTree,
  FarWallMaps,
} from "./far-terrain-tiles";

/** Texels per side of a regular block face, also the default panel size. */
export const FAR_LAYER_SIZE = 16;

/** Texels of the class table per class row (see FarMaterialTable). */
export const FAR_MATERIAL_TEXELS = 3;

/** Added to a layer index in the class table when its face takes the tint. */
export const FAR_TINTED_LAYER = 1000;

/**
 * Added to a class's top layer index when that top is a fluid's surface (a
 * lake or river standing above the far sea): the shader draws it as water.
 */
export const FAR_FLUID_LAYER = 2000;

/** Marks a deep layer with a self-light mask and world-scale UVs. */
export const FAR_WALL_LAYER = 4000;

/** Validate before allocating the renderer's textures. Zero keeps the ordinary shader. */
export function farWallSpan(art?: FarWallMaps): number {
  if (!art) return 0;
  const span = art.span ?? FAR_LAYER_SIZE;
  if (!Number.isFinite(span) || span <= 0) {
    throw new RangeError(
      `farTerrainWallMaps span ${span} must be a positive finite size in blocks`,
    );
  }
  const panels = art.panels ?? 1;
  if (!Number.isInteger(panels) || panels < 1 || panels > 256) {
    throw new RangeError(
      "farTerrainWallMaps panels must be an integer from 1 to 256",
    );
  }
  const side = art.texelsPerSide ?? FAR_LAYER_SIZE;
  if (side !== 16 && side !== 32) {
    throw new RangeError(
      `farTerrainWallMaps texelsPerSide ${side} must be 16 or 32`,
    );
  }
  let hasMaps = false;
  for (const kind of ["maps", "tops"] as const) {
    const bytes = side ** 2 * 4 * (kind === "maps" ? panels : 1);
    for (const [cls, pixels] of Object.entries(art[kind] ?? {})) {
      if (!/^(0|[1-9][0-9]*)$/.test(cls) || Number(cls) > 255) {
        throw new RangeError(
          `farTerrainWallMaps.${kind} class ${cls} must be an integer from 0 to 255`,
        );
      }
      if (pixels.length !== bytes) {
        throw new RangeError(
          `farTerrainWallMaps.${kind} class ${cls} has ${pixels.length} bytes. Supply ${bytes} RGBA bytes, bottom row first`,
        );
      }
      hasMaps = true;
    }
  }
  return hasMaps ? span : 0;
}

/** Flat covers (dithered per block on a top) one class may carry. */
const FLAT_SLOTS = 3;

/**
 * Per class `FAR_MATERIAL_TEXELS` RGBA texels, row-major by class:
 * 0. top layer, then up to three flat cover layers (-1 for none).
 *    For a custom ground image the first cover is -2 minus its layer
 *    and all shares are zero. Keep the original top for other face kinds.
 * 1. the flat covers' cumulative shares, then the side block's depth;
 * 2. the cap (the top block's side), side and deep layers, and the
 *    underside layer. A custom deep layer uses FAR_WALL_LAYER and
 *    leaves the original deep block on the underside.
 * The materials' classes come first, then one per tree species from
 * `treeClass` on: its leaves on top and underneath, its log for walls.
 * A layer index carries `FAR_TINTED_LAYER` when its face takes the tint,
 * and a class's top layer `FAR_FLUID_LAYER` when it is a fluid's surface.
 */
export type FarMaterialTable = {
  classes: number;
  /** The class of the first tree species. */
  treeClass: number;
  /** RGBA float texels, `FAR_MATERIAL_TEXELS` per class. */
  table: Float32Array;
  /** `layerSize`² RGBA8 sRGB texels per layer, bottom row first. */
  layers: Uint8Array;
  layerSize: 16 | 32;
  layerCount: number;
};

export type FarFaceKey =
  | `${number}:${FarFaceSide}`
  | `${number}:${FarFaceSide}:${number}`;

/** The key a block face's look is kept under, by the stage that picks it. */
export function farFaceKey(
  block: number,
  side: FarFaceSide,
  stage = 0,
): FarFaceKey {
  return stage ? `${block}:${side}:${stage}` : `${block}:${side}`;
}

/**
 * Every face a set of materials and tree species paints with, once each, as
 * the block, its side and the stage that picks its look.
 */
export function farMaterialFaces(
  materials: readonly FarTerrainMaterial[],
  trees: readonly FarTerrainTree[] = [],
): [number, FarFaceSide, number][] {
  const seen = new Set<string>();
  const faces: [number, FarFaceSide, number][] = [];
  const add = (block: number, side: FarFaceSide, stage = 0) => {
    const key = farFaceKey(block, side, stage);
    if (seen.has(key)) return;
    seen.add(key);
    faces.push([block, side, stage]);
  };
  for (const material of materials) {
    add(material.top, "top");
    add(material.top, "side");
    add(material.side, "side");
    if (material.deep !== undefined) add(material.deep, "side");
    for (const cover of material.covers ?? []) add(cover.block, "top");
  }
  for (const tree of trees) {
    add(tree.leaves, "top", tree.leavesStage ?? 0);
    add(tree.log, "side");
  }
  return faces;
}

const SRGB_TO_LINEAR = (() => {
  const table = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    table[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }
  return table;
})();

const linearToByte = (v: number) => {
  const c = Math.min(1, Math.max(0, v));
  const s = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.round(s * 255);
};

/**
 * One face's texels as a `FAR_LAYER_SIZE` layer: box-filtered in linear
 * light when larger, nearest when smaller, rows flipped so the image's top
 * is the layer's top. See-through texels (a leaf's gaps) keep their
 * transparency in alpha, the share of the texel the face covers, for a
 * crown to see into; their colour is a darker shade of the face's own, as
 * the inside of a canopy looks, for the faces drawn opaque and for the
 * mips, which average it in.
 */
export function farLayerTexels(
  look: FarFaceLook,
  out: Uint8Array,
  offset: number,
) {
  const n = FAR_LAYER_SIZE;
  const pixels = look.pixels;
  const size = look.size ?? 0;
  if (!pixels || size <= 0) {
    const solid = look.color.map(linearToByte);
    for (let to = offset; to < offset + n * n * 4; to += 4) {
      out[to] = solid[0];
      out[to + 1] = solid[1];
      out[to + 2] = solid[2];
      out[to + 3] = 255;
    }
    return;
  }
  const fill = look.color.map((c) => linearToByte(c * 0.55));
  // A one-sample box needs no conversion to linear light and back.
  // Keep the cutout threshold, colour behind holes and vertical flip
  // identical to the larger-image path, including for odd source sizes.
  if (size <= n) {
    for (let y = 0; y < n; ++y) {
      const row = Math.floor((y * size) / n) * size;
      let to = offset + (n - 1 - y) * n * 4;
      for (let x = 0; x < n; ++x, to += 4) {
        const at = (row + Math.floor((x * size) / n)) * 4;
        const visible = pixels[at + 3] >= 128;
        out[to] = visible ? pixels[at] : fill[0];
        out[to + 1] = visible ? pixels[at + 1] : fill[1];
        out[to + 2] = visible ? pixels[at + 2] : fill[2];
        out[to + 3] = visible ? 255 : 0;
      }
    }
    return;
  }
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const x0 = Math.floor((x * size) / n);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * size) / n));
      const y0 = Math.floor((y * size) / n);
      const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * size) / n));
      let r = 0;
      let g = 0;
      let b = 0;
      let weight = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const at = (sy * size + sx) * 4;
          if (pixels[at + 3] < 128) continue;
          r += SRGB_TO_LINEAR[pixels[at]];
          g += SRGB_TO_LINEAR[pixels[at + 1]];
          b += SRGB_TO_LINEAR[pixels[at + 2]];
          weight += 1;
        }
      }
      // Image row y is the layer's row n - 1 - y: GL samples bottom up.
      const to = offset + ((n - 1 - y) * n + x) * 4;
      if (weight === 0) {
        out.set([fill[0], fill[1], fill[2], 0], to);
      } else {
        out.set(
          [
            linearToByte(r / weight),
            linearToByte(g / weight),
            linearToByte(b / weight),
            Math.round((255 * weight) / ((x1 - x0) * (y1 - y0))),
          ],
          to,
        );
      }
    }
  }
}

// When panels need a 32² array, preserve each regular face's original
// 16² grid. Replicate each RGBA word into a 2×2 square so the first mip
// recovers the original face. Work backwards to expand in place.
function doubleFace(texels: Uint32Array, start: number) {
  const stride = FAR_LAYER_SIZE * 2;
  for (let y = FAR_LAYER_SIZE - 1; y >= 0; y--) {
    for (let x = FAR_LAYER_SIZE - 1; x >= 0; x--) {
      const rgba = texels[start + y * FAR_LAYER_SIZE + x];
      const at = start + 2 * (y * stride + x);
      texels[at] = rgba;
      texels[at + 1] = rgba;
      texels[at + stride] = rgba;
      texels[at + stride + 1] = rgba;
    }
  }
}

// Compare after resizing, colour conversion, cutout fill, row flip and
// any doubling to a 32² layer. A hash only narrows the search. Even a
// collision must preserve every texel, including transparent ones
// sampled in the lower mip levels.
function reuseLayer(
  pixels: Uint32Array,
  next: number,
  words: number,
  seen: Map<number, number[]>,
) {
  const start = next * words;
  let hash = 2166136261;
  for (let i = 0; i < words; i++)
    hash = Math.imul(hash ^ pixels[start + i], 16777619);
  const matches = seen.get(hash);
  if (!matches) {
    seen.set(hash, [next]);
    return next;
  }
  for (const layer of matches) {
    const offset = layer * words;
    let i = 0;
    while (i < words && pixels[start + i] === pixels[offset + i]) i++;
    if (i === words) return layer;
  }
  matches.push(next);
  return next;
}

/**
 * The table and layers for `materials` and the tree species, with `look`
 * resolving each face farMaterialFaces names. A material's covers are flat
 * covers the shader dithers in per block, the first three by share.
 */
export function buildFarMaterialTable(
  materials: readonly FarTerrainMaterial[],
  look: (block: number, side: FarFaceSide, stage: number) => FarFaceLook,
  trees: readonly FarTerrainTree[] = [],
  art?: FarWallMaps,
  shareLayers = false,
): FarMaterialTable {
  const faces = farMaterialFaces(materials, trees);
  const extra = art
    ? materials.reduce((n, _, cls) => n + Number(!!art.maps[cls]), 0)
    : 0;
  const panels = art?.panels ?? 1;
  // Distinct ground images in class order. They follow the faces and walls.
  const topLayers = new Map<Uint8Array, number>();
  if (art?.tops) {
    materials.forEach((material, cls) => {
      const image = art.tops?.[cls];
      if (
        image &&
        !topLayers.has(image) &&
        !look(material.top, "top", 0).isFluid
      ) {
        topLayers.set(image, topLayers.size);
      }
    });
  }
  const capacity = Math.max(
    1,
    faces.length + extra * panels + topLayers.size,
  );
  const layerOf = new Map<string, number>();
  const layerSize =
    (extra || topLayers.size) && art?.texelsPerSide === 32
      ? 32
      : FAR_LAYER_SIZE;
  const area = layerSize ** 2;
  const layers = new Uint8Array(capacity * area * 4);
  const words = new Uint32Array(layers.buffer);
  const seen = shareLayers ? new Map<number, number[]>() : null;
  let next = 0;
  for (const [block, side, stage] of faces) {
    // Write into the next unused layer. A duplicate leaves that slot
    // available for the next face. Semantic flags stay in the class row.
    farLayerTexels(look(block, side, stage), layers, next * area * 4);
    if (layerSize === 32) doubleFace(words, next * area);
    const layer = seen ? reuseLayer(words, next, area, seen) : next;
    if (layer === next) next++;
    layerOf.set(farFaceKey(block, side, stage), layer);
  }
  // Wall panels follow the last kept face layer, then the ground images.
  const firstTop = next + extra * panels;
  for (const [image, slot] of topLayers) {
    topLayers.set(image, firstTop + slot);
    layers.set(image, (firstTop + slot) * area * 4);
  }
  const layerCount = Math.max(1, firstTop + topLayers.size);
  if ((topLayers.size || (extra && panels > 1)) && layerCount > 256) {
    throw new RangeError(
      `farTerrainWallMaps needs ${layerCount} layers including block faces. Reduce panels or maps to fit 256.`,
    );
  }
  const code = (block: number, side: FarFaceSide, stage = 0) => {
    const layer = layerOf.get(farFaceKey(block, side, stage)) ?? 0;
    return look(block, side, stage).isTinted ? layer + FAR_TINTED_LAYER : layer;
  };

  const treeClass = materials.length;
  const classes = Math.max(1, treeClass + trees.length);
  const table = new Float32Array(classes * FAR_MATERIAL_TEXELS * 4).fill(-1);
  const row = (cls: number) => cls * FAR_MATERIAL_TEXELS * 4;
  materials.forEach((material, cls) => {
    const at = row(cls);
    const pixels = art?.tops?.[cls];
    const top =
      pixels && !look(material.top, "top", 0).isFluid
        ? topLayers.get(pixels)
        : undefined;
    const flat =
      top === undefined ? (material.covers ?? []).slice(0, FLAT_SLOTS) : [];
    if (top !== undefined) table[at + 1] = -2 - top;
    table[at] =
      code(material.top, "top") +
      (look(material.top, "top", 0).isFluid ? FAR_FLUID_LAYER : 0);
    let cumulative = 0;
    flat.forEach((cover, k) => {
      table[at + 1 + k] = code(cover.block, "top");
      cumulative += Math.max(0, cover.share);
      table[at + 4 + k] = Math.min(1, cumulative);
    });
    for (let k = flat.length; k < FLAT_SLOTS; k++) {
      table[at + 4 + k] = Math.min(1, cumulative);
    }
    table[at + 7] = material.sideDepth ?? 3;
    const deep = material.deep ?? material.side;
    table[at + 8] = code(material.top, "side");
    table[at + 9] = code(material.side, "side");
    table[at + 10] = code(deep, "side");
    table[at + 11] = code(deep, "side");
    const wall = art?.maps[cls];
    if (wall) {
      layers.set(wall, next * area * 4);
      table[at + 10] = next + FAR_WALL_LAYER;
      next += panels;
    }
  });
  trees.forEach((tree, slot) => {
    const at = row(treeClass + slot);
    const leaves = code(tree.leaves, "top", tree.leavesStage ?? 0);
    const log = code(tree.log, "side");
    table[at] = leaves;
    table.fill(0, at + 4, at + 7);
    table[at + 7] = 0;
    table.fill(log, at + 8, at + 11);
    table[at + 11] = leaves;
  });
  return {
    classes,
    treeClass,
    table,
    layers:
      layerCount < capacity ? layers.slice(0, layerCount * area * 4) : layers,
    layerSize,
    layerCount,
  };
}

/**
 * A palette as materials: one solid layer per class and no covers, then a
 * last class for floating land with `skyTop` on top and `skySide` around.
 */
export function farPaletteTable(
  palette: ArrayLike<number>,
  skyTop: readonly [number, number, number] = [0.5, 0.5, 0.5],
  skySide: readonly [number, number, number] = [0.5, 0.5, 0.5],
  shareLayers = false,
): FarMaterialTable {
  const classes = Math.max(1, Math.floor(palette.length / 3));
  const materials: FarTerrainMaterial[] = [];
  for (let c = 0; c < classes; c++) materials.push({ top: c, side: c });
  materials.push({ top: classes, side: classes + 1 });
  return buildFarMaterialTable(
    materials,
    (block) => {
      if (block === classes) return { color: skyTop, isTinted: false };
      if (block === classes + 1) return { color: skySide, isTinted: false };
      return {
        color:
          palette.length >= 3
            ? [
                palette[block * 3],
                palette[block * 3 + 1],
                palette[block * 3 + 2],
              ]
            : [0.5, 0.5, 0.5],
        isTinted: false,
      };
    },
    [],
    undefined,
    shareLayers,
  );
}
