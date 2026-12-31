---
sidebar_position: 1
---

# Order-Independent Transparency

`orderIndependentTransparency` makes a world blend every see-through surface (water, glass, the soft edges of leaves, particles, a game's own effects) by distance, whatever order it draws in.

Without it, a world sorts: objects by distance, glass faces by their centres, effects by the medium they stand in. Any sort is wrong somewhere in a voxel world, where one mesh holds a whole section's glass and a tunnel runs through a pool. The interactive walkthrough at [/oit](/oit) shows how the pass works, with a live demo.

## Client Setup

Turn it on, and let the world draw its own frame into the composer's scene target, which carries a depth texture:

```ts title="Client Setup"
import * as VOXELIZE from "@voxelize/core";
import { EffectComposer, ScenePass } from "@voxelize/postprocessing";

const world = new VOXELIZE.World({
  orderIndependentTransparency:
    VOXELIZE.defaultOrderIndependentTransparencyOptions,
});

const composer = new EffectComposer(renderer);
composer.addPass(
  new ScenePass((renderer, target) => world.renderFrame(renderer, camera, target)),
);
```

`renderFrame` installs the world's sort, draws the depth of the water near the panes in view, draws the scene, then accumulates its blended layers against the scene's own depth and composites them. Render the shadow maps first, then the composer, once a frame:

```ts title="Frame Loop"
world.updateShaderLighting(camera, controls.object.position);
world.renderShadowMaps(renderer, shadowCasters);
composer.render();
```

See the full implementation in `examples/client/src/main.ts`; `?transparency=sorted` switches it back to the sorted pipeline for comparison.

## A second view in the frame

A mirror, or a screen that shows the world, is one more `renderFrame` with its own camera and target. Draw it before the composer:

```ts title="Second View"
const size = [512, 512] as const;
const { type, colorSpace } = composer.sceneTarget.texture;
const view = new THREE.RenderTarget(...size, {
  type,
  colorSpace,
  depthTexture: new THREE.DepthTexture(...size, THREE.FloatType),
});
const lens = new THREE.PerspectiveCamera(60, 1, 0.1, 64);
// What the player's camera cannot see is in this picture too.
lens.layers.enable(VOXELIZE.OUT_OF_SIGHT_LAYER);

world.renderFrame(renderer, lens, view);
composer.render();
```

Each target keeps what is drawn with it from frame to frame: its blended layers, the copy of its depth, the frame its water refracts and the half-size march of its clouds. With the type and the colour space of the scene target the view draws with the pipelines that are already built, so it costs its draws and nothing else. `view.dispose()` lets go of all of that too, and so does a new size: resize a view when it needs it, not every frame.

## Skip empty water passes

When the world holds GPU fluid sections outside the camera's view, their
shared mesh can still trigger water depth draws and a second accumulation of
the blended layers. To skip that work, enable the per-section check.

```ts
const world = new VOXELIZE.World({
  orderIndependentTransparency: {
    ...VOXELIZE.defaultOrderIndependentTransparencyOptions,
    cullGpuWater: true,
    gpuSectionCullLimit: 64,
  },
});
```

The check defaults to off. The CPU tests live section bounds each frame
until it finds one visible section per fluid bucket. The test includes
the GPU terrain cull margin and keeps borderline sections. A body of water
behind a wall can still be inside the frustum. Individual water meshes
retain their usual checks. When no water is in view, the engine skips the
depth and exit draws and blends once. Compare frame costs looking toward
and away from water at the same render distance.

## Skip empty transparent terrain draws

For sparse GPU terrain materials, try `gpuSectionCullLimit: 64` in
`orderIndependentTransparency`. Zero disables the extra work by default.
Use a nonnegative integer. It limits how many live sections a draw can
have before the CPU leaves it entirely to the GPU. The test stops at the
first potentially visible section. It includes the packed view margin
and keeps borderline sections through turns.

The check runs before recording transparent cutouts and blended layers.
An empty draw can disappear from both sides of a water pass. The water
depth check above is independent. Opaque draws, shadow passes, XR and
camera arrays keep their usual path. Measure CPU time and draw counts
as small groups enter and leave view. A scene with every material visible
can spend more time checking than it saves.

## Fewer draws without it

A host that keeps the sorted pipeline (`orderIndependentTransparency: null`,
the default) can draw its see-through blocks in one pass:

```ts
const world = new World({ singlePassSeeThrough: true });
```

Otherwise every section of foliage and glass draws twice, its back faces and
then its front faces. Cutouts write depth, so the nearest texel wins in any
order. The quads of a blended mesh are sorted back to front before they draw.
On a view full of plants this saves about a sixth of all draws. Water keeps
its own sides. The option is off by default. Try it where every draw costs,
such as on a phone, and compare a view through plants and stacked panes: a
cutout whose texels are neither clear nor solid blends in mesh order.

## Warming Shaders

Adopt chunk materials before compiling them and include the texel forks. Pass the same target, renderer and camera you use in `renderFrame` to select the color passes for each chunk.

```ts title="Shader Warmup"
const materials = [...world.chunkRenderer.materials.values()];
const forks = world.adoptOrderIndependentMaterials(materials);
const passes = world.compilePasses(composer.sceneTarget, renderer, camera);
const plan = [...materials, ...forks].map((material) => {
  const blended = passes.blended && passes.isBlended(material) ? passes.blended : null;
  const main = blended?.coversBlendedChunks ? null : passes.main;
  return { material, main, blended };
});
```

For each non-null pass, bind its `target` and `mrt` before compiling. Keep depth and shadow passes separate. If a second view draws the same chunk, include its passes too. Run `window.__bench__.chunkWarmupPasses()` in the demo to see the plan by bucket.

A chunk program is the largest a world compiles, and it is compiled once for each kind of object that draws with it. Most terrain draws from the GPU buckets, which `prepareSharedGpuTerrain` puts into the scene to be compiled there, blended ones included: leave those out of the scene's own color pass as above. A plain stand-in mesh is needed only for the materials sections draw as meshes of their own:

```ts title="Only What Draws"
const held = new Set(idsOfThisMap); // or leave it out for every block
const meshed = world.sectionMeshMaterials(held);
const standIns = [...meshed, ...world.adoptOrderIndependentMaterials(meshed)];
```

Those are faces with a texture to themselves, blocks that animate, and blocks nothing batches. Warm every material instead in a world that moves blocks as voxel boxes (`world.meshVoxelBox`): a box draws any block as a mesh, and its opaque blocks as a page, for which `world.regionArenaMaterials` names the material.

## What Takes Part

| Material                                                      | Draws                               |
| ------------------------------------------------------------- | ----------------------------------- |
| Transparent, no depth write, normal or premultiplied blending | accumulated                         |
| Writes depth (cutouts, solid texels)                          | before the accumulation, with depth |
| Additive or multiply blending, or a whole `fragmentNode`      | after the composite                 |
| `userData[VOXELIZE.ORDER_INDEPENDENT_KEY] = false`            | after the composite                 |

A layer weighs in a pixel by how solid it is, whatever lies in front, so a thin one right in front of a denser one is averaged with it: a puff of mist before a waterfall comes out mostly blue. Set `userData[VOXELIZE.OIT_VEIL_KEY] = true` on such a material before its first draw and it hides about as much as it would drawn last (`isVeil` on a `@voxelize/particles` look). What lies behind water is composited before the water, veil or not.

See-through blocks are split by what their textures hold: texels at or above `solidTexelAlpha` draw solid and write depth, so the lead lines of stained glass stay crisp; texels between the alpha test and that blend.

## Checking It

```ts title="Stats"
const stats = world.orderIndependent?.stats;
// opened, skipped (by reason), adopted, lateAdopted, drawnAfter
```

A render that cannot accumulate (straight to the canvas, no depth texture, a multisampled target) logs the reason once and blends in list order. A material in `lateAdopted` compiled twice; adopt it before the warmup.
