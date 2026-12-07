import { greedyFaceUvCpu } from "./face-uv";

/**
 * The lattice half of the sun's translucent layer (`CSMRenderer`'s
 * `latticeMaterialFor`): per texel, the see-through face nearest the sun, as
 * a receiver needs it to find that face's own texel where its sun ray
 * crosses the face (`sunTransmittance`). Four half floats:
 *
 * - x: the face's plane along its axis, in blocks from the frame's origin
 *   (`TranslucentLatticeFrame.origin`, whole blocks), so a half float holds
 *   it exactly (whole blocks to 2048, sixteenths to 128);
 * - y: the face's atlas cell column;
 * - z: `plane * LATTICE_PLANE_STRIDE + cell row`, `plane` 1..6 for +x, -x,
 *   +y, -y, +z, -z and 0 where no face (the clear) or a face whose texels
 *   cannot be looked up this way (its uvs are not its plane's, a smooth
 *   pane, a texture of its own);
 * - w: the luminance of the face's mean transmittance (what the light half
 *   multiplied in for it), which the texel's own is measured against.
 *
 * Exact in a half float while the atlas has at most 256 cells a side.
 */
export const LATTICE_PLANE_STRIDE = 256;

/**
 * How far (in cells) a face's own uvs may lie from its plane's
 * (`greedyFaceUv` of its position) for the lattice to look its texels up by
 * the plane: a third of a 16-texel cell's texel.
 */
export const LATTICE_MAP_TOLERANCE = 0.02;

/**
 * Below this alpha a texel is a hole the light passes whole: the
 * see-through materials' alpha test (`SEE_THROUGH_ALPHA_TEST`).
 */
export const LATTICE_HOLE_ALPHA = 0.1;

/** Rec. 709 luminance of linear rgb: what the lattice's pattern is measured in. */
export const LATTICE_LUMA = [0.2126, 0.7152, 0.0722] as const;

/**
 * How far toward the sun (blocks) a face must lie from a receiver to filter
 * its light: the face's own surface and anything on the sun's side of it
 * take none of its pattern.
 */
export const LATTICE_BEHIND_BLOCKS = 0.01;

/**
 * Texels per screen pixel, on the face, over which the lattice fades into
 * the face's mean (full pattern at or below the first, the mean at or
 * above the second): a pattern finer than two pixels would alias on screen.
 */
export const LATTICE_FADE_TEXELS_PER_PIXEL = [0.5, 1] as const;

export type LatticeAxis = 0 | 1 | 2;

/** A see-through face as the lattice half holds it. */
export type LatticeFace = {
  /** Its outward normal's axis (0 x, 1 y, 2 z) and sign. */
  axis: LatticeAxis;
  sign: 1 | -1;
  /** Its plane's world coordinate along `axis`. */
  plane: number;
  /** Its texture's atlas cell (column, row). */
  cell: readonly [number, number];
  /** The luminance of its mean transmittance. */
  meanLuminance: number;
};

/** The plane code of a face (1..6), 0 for none. */
export function latticePlaneCode(axis: LatticeAxis, sign: 1 | -1): number {
  return axis * 2 + (sign > 0 ? 1 : 2);
}

/** What the lattice caster writes for `face` (see the layout above). */
export function packLatticeFace(
  face: LatticeFace | null,
  origin: readonly [number, number, number],
): [number, number, number, number] {
  if (!face) return [0, 0, 0, 1];
  return [
    face.plane - origin[face.axis],
    face.cell[0],
    latticePlaneCode(face.axis, face.sign) * LATTICE_PLANE_STRIDE + face.cell[1],
    face.meanLuminance,
  ];
}

/** A lattice texel back to its face, or null for none. */
export function unpackLatticeFace(
  texel: readonly [number, number, number, number],
  origin: readonly [number, number, number],
): LatticeFace | null {
  const packed = Math.floor(texel[2] + 0.5);
  const code = Math.floor(packed / LATTICE_PLANE_STRIDE);
  if (code < 1 || code > 6) return null;
  const axis = Math.floor((code - 1) / 2) as LatticeAxis;
  const sign = (code - 1) % 2 === 0 ? 1 : -1;
  return {
    axis,
    sign,
    plane: texel[0] + origin[axis],
    cell: [Math.floor(texel[1] + 0.5), packed - code * LATTICE_PLANE_STRIDE],
    meanLuminance: texel[3],
  };
}

/**
 * Where the sun ray through `point` (world) crosses `face`: how far toward
 * the sun (`along`, blocks; the face filters the point's light only when
 * it is above `LATTICE_BEHIND_BLOCKS`) and the crossing itself. Null when
 * the ray runs along the face.
 */
export function latticeCrossing(
  point: readonly [number, number, number],
  sunward: readonly [number, number, number],
  face: Pick<LatticeFace, "axis" | "plane">,
): { along: number; at: [number, number, number] } | null {
  const toward = sunward[face.axis];
  if (Math.abs(toward) < 0.02) return null;
  const along = (face.plane - point[face.axis]) / toward;
  return {
    along,
    at: [
      point[0] + sunward[0] * along,
      point[1] + sunward[1] * along,
      point[2] + sunward[2] * along,
    ],
  };
}

const wrap = (value: number) => value - Math.floor(value);

/**
 * The texel (column, row of the atlas's pixels) a receiver at `point`
 * takes from `face` in the sun's light along `sunward`: what the receiving
 * shader samples (`sunTransmittance`), and what the face itself draws at
 * that place. `atlasCells` cells a side, `atlasPixels` pixels a side; each
 * cell keeps a quarter-cell margin round its texture (the chunk shading's
 * `innerMin`, `innerSize`). Null when the face does not filter the point.
 */
export function latticeTexelAt(
  point: readonly [number, number, number],
  sunward: readonly [number, number, number],
  face: LatticeFace,
  atlasCells: number,
  atlasPixels: number,
): [number, number] | null {
  const crossing = latticeCrossing(point, sunward, face);
  if (!crossing || crossing.along <= LATTICE_BEHIND_BLOCKS) return null;
  const normal: [number, number, number] = [0, 0, 0];
  normal[face.axis] = face.sign;
  const [qu, qv] = greedyFaceUvCpu(normal, [
    wrap(crossing.at[0]),
    wrap(crossing.at[1]),
    wrap(crossing.at[2]),
  ]);
  const u = (face.cell[0] + 0.25 + 0.5 * qu) / atlasCells;
  const v = (face.cell[1] + 0.25 + 0.5 * qv) / atlasCells;
  return [Math.floor(u * atlasPixels), Math.floor(v * atlasPixels)];
}
