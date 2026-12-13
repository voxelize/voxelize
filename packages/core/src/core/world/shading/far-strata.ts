import { dot, floor, fract, smoothstep, step, vec2 } from "three/tsl";

import type { FloatNode, Vec3Node } from "./types";

/**
 * Repeating beds in the deep material on distant cliff walls. Dimensions
 * stay in blocks at every detail level. Set this at world construction.
 * @example
 * new World({ farTerrainDistance: 384, farTerrainStrata: { period: 20, thickness: 4 } });
 */
export type FarTerrainStrata = {
  /** Whole blocks between beds, at least 2. Defaults to 24. */
  period?: number;
  /** Whole blocks per bed, below the period. Defaults to a fifth, at least 1. */
  thickness?: number;
  /** Fraction of linear colour to subtract, from 0 to 1. Defaults to 0.2. */
  contrast?: number;
  /** Vertical rise per block along x and z. Defaults to [1/16, -1/32]. */
  rise?: readonly [number, number];
};

/** Resolve once, before allocating the layer or compiling the material. */
export function resolveFarStrata(
  input?: boolean | FarTerrainStrata,
): Required<FarTerrainStrata> | undefined {
  if (input === false || input === undefined) return;
  const settings: FarTerrainStrata = input === true ? {} : input;
  const {
    period = 24,
    thickness = Math.max(1, Math.round(period / 5)),
    contrast = 0.2,
    rise = [1 / 16, -1 / 32],
  } = settings;
  if (!Number.isSafeInteger(period) || period < 2)
    throw new RangeError(
      `farTerrainStrata.period ${period} must be a whole number of at least 2 blocks`,
    );
  if (!Number.isSafeInteger(thickness) || thickness < 1 || thickness >= period)
    throw new RangeError(
      `farTerrainStrata.thickness ${thickness} must be a whole number from 1 to ${period - 1}`,
    );
  if (!Number.isFinite(contrast) || contrast < 0 || contrast > 1)
    throw new RangeError(
      `farTerrainStrata.contrast ${contrast} must be a fraction from 0 to 1`,
    );
  if (!Array.isArray(rise) || rise.length !== 2 || !rise.every(Number.isFinite))
    throw new RangeError(
      `farTerrainStrata.rise ${rise} must be two finite numbers [x, z]`,
    );
  if (contrast === 0) return;
  return { period, thickness, contrast, rise: [rise[0], rise[1]] };
}

/** Anchor each bed to whole world voxels, including across tile edges. */
export function farStrataShade(
  p: Vec3Node,
  outward: Vec3Node,
  footprint: FloatNode,
  { period, thickness, contrast, rise }: Required<FarTerrainStrata>,
): FloatNode {
  // Sample inside the face so rounding on an integer plane cannot change
  // which column it belongs to. Use row centres to wrap negative y too.
  const block = floor(p.sub(outward.mul(0.25)));
  const y = block.y.sub(floor(dot(block.xz, vec2(rise[0], rise[1]))));
  const phase = fract(y.add(0.5).mul(1 / period));
  const bed = step(thickness / period, phase).oneMinus();
  // Lose the contrast before the narrower of the two widths goes subpixel.
  const width = Math.min(thickness, period - thickness);
  const fade = smoothstep(width * 0.4, width, footprint).oneMinus();
  return bed.mul(contrast).mul(fade).oneMinus();
}
