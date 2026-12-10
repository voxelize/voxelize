/**
 * The world's optional rendering effects, switched at run time
 * (`World.setRenderEffects`) and grouped into quality presets a host can
 * offer as one setting. Each costs nothing while it is off: a uniform
 * branch in the chunk shading and no extra pass.
 */
import {
  WATER_QUALITY_PRESETS,
  type WaterSettingsInput,
} from "./water-settings";

export type WorldRenderEffects = {
  /**
   * Experimental, and on in no preset: a host opts in with
   * `{ glass: true }`. Blocks declared glass (`World.setBlockGlass`) draw
   * as panes while the blended layers accumulate: their faces refract the
   * scene behind them, mirror the sky by Fresnel, catch the sun, and
   * multiply with the panes behind them. Costs only on glass pixels (one or
   * two extra reads of the scene, and one replay of the frame's pane draws
   * while glass is in view).
   */
  glass: boolean;
  /**
   * See-through blocks tint the sun's light behind them: a stained pane
   * lays its hue and its lead lattice on the floor, a frame line its
   * shadow. Two more caster passes per near cascade (each face's mean
   * light, then the face nearest the sun for its texels' lookup), drawn
   * only when a near cascade redraws (a still scene keeps them); four reads
   * per lit fragment in the near cascades, and in a coloured pool four
   * texel loads and one atlas read more, so the lattice is the texture's
   * own, stable however the layer's texels fall.
   */
  translucentShadows: boolean;
  /**
   * Experimental, and on in no preset: leaves, grass and other cutouts let
   * the sun through, so seen against the light they glow in their own
   * colour. Its own program for the shared cutout materials, built when it
   * first turns on; nothing is drawn twice. Off, those materials build
   * exactly as before.
   */
  foliage?: boolean;
  /**
   * Experimental, and on in no preset: water is shaded continuously in
   * world space (its ripples, the Snell window, its glint and reflection do
   * not step per 1/16-block texel) and draws its mean colour instead of its
   * texture's texels, so no lattice repeats block by block across a lake.
   * Its own program for the fluid materials, built when it first turns on;
   * off, they build exactly as before.
   */
  smoothWater?: boolean;
  /**
   * Experimental, and on in no preset; needs `glass`. Glass panes draw
   * their depth: a block's tint deepens with the view's path through it
   * (Beer-Lambert, so a side seen edge-on reads deeper than one face-on),
   * and every face mirrors a little sky, more toward its rim (Fresnel), so
   * the faces of a glass cube read apart. A uniform branch in the glass
   * pane program alone (built only for declared glass): a ray-box exit and
   * a `pow` per glass pixel.
   */
  glassDepth?: boolean;
  /**
   * Experimental, on in no preset, and not effective yet. Lights declared
   * `fixtureShadow` (with `shadowPolicy: "shadowMap"`) start their shadow
   * maps at 0.2 block instead of half a block, so their own fixture could
   * occlude them; on a lamp whose caps sit flush on its core it changes
   * nothing visible (the docs page has the causes). Off, every light's maps
   * start half a block out; on, only those lights redraw their faces, and
   * their lookups take eight more taps.
   */
  fixtureShadows?: boolean;
  /**
   * Water 2.0 (`WaterSettings`): the shared wave field, its interactive
   * ripples, caustics, reflections, the waterline and foam, laid over the
   * world's water section by section (`World.setWater`). Each quality
   * carries its `WATER_QUALITY_PRESETS` entry; leave it out to keep the
   * water as it is.
   */
  water?: WaterSettingsInput;
};

export type RenderQuality = "low" | "medium" | "high" | "ultra";

export const RENDER_QUALITIES: readonly RenderQuality[] = [
  "low",
  "medium",
  "high",
  "ultra",
];

/**
 * What each quality turns on in the world. `low` is the world as it drew
 * before these effects existed (its water the classic water:
 * `WATER_QUALITY_PRESETS.low`); the experimental glass panes are in none
 * of them. The postprocessing package's `POST_QUALITY_PRESETS` is the
 * frame's half of the same setting.
 *
 * @example
 * ```ts
 * const quality = VOXELIZE.parseRenderQuality(params.get("graphics")) ?? "low";
 * const world = new VOXELIZE.World({
 *   orderIndependentTransparency: VOXELIZE.defaultOrderIndependentTransparencyOptions,
 *   renderEffects: VOXELIZE.WORLD_QUALITY_PRESETS[quality],
 * });
 * ```
 */
export const WORLD_QUALITY_PRESETS: Readonly<
  Record<RenderQuality, Readonly<WorldRenderEffects>>
> = Object.freeze({
  low: Object.freeze({
    glass: false,
    translucentShadows: false,
    foliage: false,
    smoothWater: false,
    glassDepth: false,
    fixtureShadows: false,
    water: WATER_QUALITY_PRESETS.low,
  }),
  medium: Object.freeze({
    glass: false,
    translucentShadows: false,
    foliage: false,
    smoothWater: false,
    glassDepth: false,
    fixtureShadows: false,
    water: WATER_QUALITY_PRESETS.medium,
  }),
  high: Object.freeze({
    glass: false,
    translucentShadows: true,
    foliage: false,
    smoothWater: false,
    glassDepth: false,
    fixtureShadows: false,
    water: WATER_QUALITY_PRESETS.high,
  }),
  ultra: Object.freeze({
    glass: false,
    translucentShadows: true,
    foliage: false,
    smoothWater: false,
    glassDepth: false,
    fixtureShadows: false,
    water: WATER_QUALITY_PRESETS.ultra,
  }),
});

/** Every optional world effect off: the world as it drew before them. */
export const DEFAULT_WORLD_RENDER_EFFECTS: Readonly<WorldRenderEffects> =
  WORLD_QUALITY_PRESETS.low;

/** A quality name from a string (a setting, a query), or null for anything else. */
export function parseRenderQuality(value: unknown): RenderQuality | null {
  return typeof value === "string" &&
    (RENDER_QUALITIES as readonly string[]).includes(value)
    ? (value as RenderQuality)
    : null;
}

/**
 * The materials `foliage` switches: the world's shared cutout materials
 * (leaves, plants, tufts). A pure step so the switch is testable: sets the
 * variant where it differs and returns how many programs that rebuilds.
 */
export function applyFoliageVariant(
  materials: Iterable<{
    isFoliage?: boolean;
    kind?: string;
    setVariant?: (options: { foliage: boolean }) => void;
  }>,
  isOn: boolean,
): number {
  let rebuilt = 0;
  for (const material of materials) {
    if (material.kind !== "cutout" || !material.setVariant) continue;
    if ((material.isFoliage === true) === isOn) continue;
    material.setVariant({ foliage: isOn });
    rebuilt++;
  }
  return rebuilt;
}

/**
 * The materials `smoothWater` switches: the fluid materials. Sets the
 * variant where it differs and returns how many programs that rebuilds.
 */
export function applySmoothWaterVariant(
  materials: Iterable<{
    isSmoothWater?: boolean;
    kind?: string;
    setVariant?: (options: { smoothWater: boolean }) => void;
  }>,
  isOn: boolean,
): number {
  let rebuilt = 0;
  for (const material of materials) {
    if (material.kind !== "fluid" || !material.setVariant) continue;
    if ((material.isSmoothWater === true) === isOn) continue;
    material.setVariant({ smoothWater: isOn });
    rebuilt++;
  }
  return rebuilt;
}
