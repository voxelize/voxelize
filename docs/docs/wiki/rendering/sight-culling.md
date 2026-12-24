---
sidebar_position: 6
---

# What Walls Hide

`isCullingChunksBySight` leaves out every chunk section that walls, floors and corners hide from the block the camera is in.

The occlusion walk (`isCullingChunksByOcclusion`, on by default) asks whether air leads from the camera to a section. In a building with open doors it always does, so the whole building is drawn from every room. This option follows the lines of sight instead.

## Example: A House of Many Rooms on a Phone

```ts title="Client Setup"
import * as VOXELIZE from "@voxelize/core";

const world = new VOXELIZE.World({
  regionArenas: null,
  isCullingChunksBySight: true,
});
```

It acts on sections drawn as meshes of their own, which `regionArenas: null` makes all of them. Terrain drawn from region arenas is already few draws. The server's world needs `client_only_meshing(true)`, since the client's mesher reports what is solid and where each section's shapes lie.

In the demo, `?culling=sight` turns it on. Stand in a closed room and compare `renderer.info.render.drawCalls`.

## Other Things That Stand Behind Walls

The world only hides its own sections. Ask it about a creature, a sign or a lamp:

```ts title="Skip what is out of sight"
creature.visible = world.isBoxInSight(
  [x - 0.5, y, z - 0.5],
  [x + 0.5, y + 2, z + 0.5],
);
```

The answer does not depend on where the camera looks, so a quick turn never catches it out. It is `true` whenever it is not known.

## What It Promises

- Nothing in sight is ever missing. While a worker looks for the answer, and while the near plane is inside a solid block, everything is drawn.
- A wall that opens shows what is behind it in the same frame. A new wall starts to hide things a second later.
- Shadows stay whole: what is out of sight still casts them.
- Answers are kept for the last 128 blocks the camera was in, and the worker asks ahead of a moving camera.

A camera of your own that looks from somewhere else needs one line, or it misses what the main camera cannot see:

```ts title="A second camera"
camera.layers.enable(VOXELIZE.OUT_OF_SIGHT_LAYER);
```

`world.sightStats` tells how many answers were asked for and found, how many an edit threw away, and how long the last one took.

Compare both settings in your own world, since open ground hides little. Set `world.options.isCullingChunksBySight = false` to switch it off while the world runs. The chunk size must be a multiple of 4 and the world height a multiple of 32, or the world warns and leaves it off.
