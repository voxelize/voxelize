/**
 * Voxelize's shading library, in TSL: the chunk material and the pieces
 * every other world-lit material composes from (sky fog, underwater fog,
 * light cones, local lights, the sun's cascades, entity shadows), all
 * reading one world's shared uniform nodes.
 */
export * from "./block-light";
export * from "./chunk-material";
export * from "./chunk-uniforms";
export type { ChunkVaryings } from "./chunk-vertex";
export * from "./conventions";
export {
  type CrownShake,
  CrownShaking,
  MAX_SHAKING_CROWNS,
  type ShakingCrown,
} from "./crown-shaking";
export * from "./entity-light";
export * from "./entity-shadow";
export * from "./far-seam";
export * from "./glass";
export * from "./light-cones";
export * from "./local-lights";
export * from "./noise";
export { MAX_PARTING_FEET, PlantParting } from "./plant-parting";
export * from "./shadows";
export * from "./sky-fog";
export * from "./surface-weather";
export * from "./transmittance-blending";
export * from "./types";
export * from "./uniforms";
export * from "./water-caustics";
