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

It acts on every section the CPU picks: all of them with `regionArenas: null`, and all of them in the shared pages of a phone ([Fewer Draws on a Phone](./phones.md) has that recipe). Terrain that the GPU culls for itself keeps its own test. The server's world needs `client_only_meshing(true)`, since the client's mesher reports what is solid and where each section's shapes lie.

In the demo, `?culling=sight` turns it on. Stand in a closed room and compare `renderer.info.render.drawCalls`.

## Other Things That Stand Behind Walls

The world only hides its own sections. Hand it what you draw in many parts, with a box round it:

```ts title="A crowd in the next room"
for (const npc of npcs) {
  const { x, y, z } = npc.position;
  world.cullBySight(npc, [x - 1, y - 2, z - 1], [x + 1, y + 1, z + 1]);
}
```

It is left to shadow views while none of the box can be seen, and is back in the frame it can. `cullBySight` returns whether it is in sight, and `world.isBoxInSight(min, max)` only answers.

Let the entities you pose every frame ask as well. One that is behind a wall then updates as rarely as one off screen:

```ts title="Animals in a tank two rooms away"
const entities = new VOXELIZE.Entities({
  offscreenUpdateInterval: 4,
  isInSight: (min, max) => world.isBoxInSight(min, max),
});
```

An [instanced roster](../entities/instanced-entities.md) leaves out the variants nobody of whom is in sight with `world.addViewListener((camera) => roster.cullTo(camera, world))`.

The answers do not depend on where the camera looks, so a quick turn never catches them out. They are `true` whenever it is not known.

## What It Promises

- Nothing in sight is ever missing. While a worker looks for the answer, and while the near plane is inside a solid block, everything is drawn.
- A wall that opens shows what is behind it in the same frame. A new wall starts to hide things a second later.
- Shadows stay whole: what is out of sight still casts them.
- Answers are kept for the last 128 blocks the camera was in, and the worker asks ahead of a moving camera. A chunk that unloads behind the camera leaves them be; they go when it comes back.
- A camera that stands still is asked about once more, from where it is instead of its whole block. That hides up to a third more.

A camera of your own that looks from somewhere else needs one line, or it misses what the main camera cannot see:

```ts title="A second camera"
camera.layers.enable(VOXELIZE.OUT_OF_SIGHT_LAYER);
```

`world.sightStats` tells how many answers were asked for and found, how many an edit threw away, and how long the last one took.

Compare both settings in your own world, since open ground hides little. Set `world.options.isCullingChunksBySight = false` to switch it off while the world runs. The chunk size must be a multiple of 4 and the world height a multiple of 32, or the world warns and leaves it off.
