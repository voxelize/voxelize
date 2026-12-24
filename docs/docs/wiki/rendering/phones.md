---
sidebar_position: 7
---

# Fewer Draws on a Phone

A phone is slow at being told what to draw, not at drawing it. A loaded building is several hundred chunk meshes, each drawn again in every shadow map, and every one of them binds its material and its buffers anew.

These options draw the same picture with a third of the objects, without compute passes or indirect draws, which some phones do not survive.

## Example: A Building That Walks Smoothly

```ts title="Client Setup"
import * as VOXELIZE from "@voxelize/core";

const world = new VOXELIZE.World({
  // Sections share a few big meshes. The CPU says which parts are drawn.
  regionArenas: {
    culling: "cpu",
    regionSizeInChunks: 32,
    pageVertexCapacity: 65_535,
    firstPageVertexCapacity: 1 << 14,
    slotSlack: 1.1,
    indexPerVertexRatio: 1.5,
  },
  // Leaves and glass once, not back faces and then front faces.
  orderIndependentTransparency: null,
  singlePassSeeThrough: true,
  // Nothing that walls hide.
  isCullingChunksBySight: true,
  // The far sun maps now and then, not on every step.
  outerShadowRefresh: [
    { intervalMs: 250, maxTravel: 8 },
    { intervalMs: 1000, maxTravel: 24 },
  ],
});
```

In the demo, `?terrain=packed` turns it on.

## What Each One Saves

Objects drawn a frame, shadow maps included, in the hall of a lodge of some thirty rooms with four chunks of view:

|                                         | Standing | Walking |
| --------------------------------------- | -------- | ------- |
| A mesh per section                      | 511      | 1,039   |
| Packed pages                            | 367      | 616     |
| Packed pages, far sun maps now and then | 334      | 388     |
| The same, and characters in one batch   | 272      | 319     |

Walking costs more than standing because every step moves the sun maps along.

- **Pages** hold the terrain that most sections are made of. A page binds its material and buffers once and then draws its sections in view. At most 65,535 vertices keep its indices at two bytes, which takes a third off its memory. Pages start at `firstPageVertexCapacity` and double, so a small world stays small.
- **`singlePassSeeThrough`** halves the draws of plants, leaves and glass in the sorted pipeline.
- **[`isCullingChunksBySight`](./sight-culling.md)** leaves out what walls hide. It saves most in closed rooms and nothing in the open.
- **`outerShadowRefresh`** waits up to `intervalMs` between two drawings of a far map, or until the viewer has gone `maxTravel` blocks. The nearest map keeps up with every step.

The last row is [`CanvasBoxBatch`](../entities/many-characters.md), which draws every character in one call.

## Watching It Work

`world.regionArenaStats` lists the pages and how full they are, and `world.sightStats` what the sight worker did. Measure while walking and on the first turn, not only while standing.
