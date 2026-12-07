import { Texture } from "three/webgpu";
import { describe, expect, it } from "vitest";

import {
  createEntityShadowUniforms,
  updateEntityShadowUniforms,
} from "./entity-shadow-uniforms";
import { createShaderLightingUniforms } from "./shading/chunk-uniforms";

describe("entity shadow uniforms", () => {
  it("carry the sun's translucent layer to bodies, off (strength 0) until the world's layer is on", () => {
    const body = createEntityShadowUniforms();
    expect(body.uTranslucentStrength.value).toBe(0);

    const world = createShaderLightingUniforms();
    const layer = new Texture();
    world.translucentShadowAtlas.value = layer;
    world.translucentShadowLayers.value = 2;
    world.translucentShadowStrength.value = 1;
    updateEntityShadowUniforms(body, world);

    // A body in a stained window's pool reads the same layer the floor
    // under it reads, so it takes the pool's colour where the sun lights it.
    expect(body.uTranslucentAtlas.value).toBe(layer);
    expect(body.uTranslucentLayers.value).toBe(2);
    expect(body.uTranslucentStrength.value).toBe(1);

    world.translucentShadowStrength.value = 0;
    updateEntityShadowUniforms(body, world);
    expect(body.uTranslucentStrength.value).toBe(0);
  });
});
