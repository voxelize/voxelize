# Ambient particle sweeps

Ambient site schedulers and ambient block emitters use `world.getVoxelAt` by
default. On a chunked world, resolve consecutive reads in a row together.

```ts
import { setAmbientSweepMode } from "@voxelize/particles";

setAmbientSweepMode(world, "chunks");
// Restore individual world queries at any time.
setAmbientSweepMode(world, "voxels");
```

This setting takes effect for all schedulers on that world at their next
update. Use chunk mode when `world.options.chunkSize` is a positive integer,
`world.getChunkByCoords(cx, cz)` returns a loaded chunk or undefined, and
`chunk.getVoxel(x, y, z)` takes world coordinates and returns the same id as
`world.getVoxelAt(x, y, z)`. A missing chunk must mean air.

At a radius of 40 horizontally and 24 vertically, centred on x = 0 with
16-wide chunks, the sweep reads 321,489 cells through 23,814 chunk lookups.
The order, frame budget and emission clock stay the same. Each run reads a
fresh chunk reference so the next sweep sees replacements and unloads.
Block edits still recheck the voxel and its six neighbours immediately.

A long pause can otherwise cause every emitter to scan its full box at
once. On a busy world you can spread discovery over several frames.

```ts
setAmbientSweepMode(world, "packed", { paceResume: true });
```

This option works in both chunk modes. It keeps the first interval over
50 ms under each scheduler’s normal voxel ceiling. The scheduler uses spare
capacity on subsequent frames to catch up, keeping at most one box of work.
It always reads around the current position. Consecutive slow frames keep
their usual real-time pacing. After a pause some new sources may appear
later. Block edits still apply immediately and the shared beat clock keeps
running. Omit the option or return to voxel mode to clear any remaining work.

## Fading soft particles near the camera

To walk through a plume without a single sprite filling the view, set
`ParticleConfig.nearFade` on its look and prewarm it as usual.

```ts
import type { ParticleConfig, ParticleSystem } from "@voxelize/particles";

function prepareMist(system: ParticleSystem, smoke: ParticleConfig) {
  const mist = { ...smoke, isCutout: false, nearFade: { start: 0.5, end: 1.5 } };
  system.prewarm(mist);
  return mist;
}
```

Distance is the centre's depth along the camera's forward axis in world
units. Within `start` the particle keeps moving but skips drawing. Opacity
ramps smoothly up to its ordinary life-based value at `end`. Use finite
values with `0 <= start < end` and soft particles only. Each distinct
range owns a separate layer and capacity. Omitting the option retains the
ordinary layer, with no per-particle depth calculation or shader change.

## Skipping empty draws

By default the renderer sees all particle meshes, even those with zero
instances. Leave them visible while compiling shaders. Once warmup has
finished, call `system.setCullEmptyDraws(true)` to keep unused meshes out
of render lists and transparency sorting. The system controls mesh
visibility in this mode. Each update wakes the air and water draws
independently when they have particles to show. Call
`system.setCullEmptyDraws(false)` before warming shaders again.

## Lighting at an emitter

A luminous tool or moving fixture may be too small to appear in the
block light grid. A lit look can account for the light at its source.

```ts
const spray = { ...drops, isLit: true, sourceLight: 0x408bc9 };
```

The brighter of the emitter and voxel samples wins per channel in
linear space. Both the palette and fade colours take this tint.
One burst still uses one voxel sample. The option creates no lights,
materials or extra layers. Leave it unset for ordinary voxel lighting.
Unlit looks ignore it.

## Visibility through a camera

Set `ParticleConfig.cameraLayer` to a Three.js layer number from 0 to 31.
It defaults to 0. Each channel has its own pool, including the wet and dry
draws for a soft particle. Enable the channel during shader warmup.

```ts
const hint = { ...spark, cameraLayer: 7 };
camera.layers.enable(7);
particles.prewarm(hint);
particles.burst(hint, { position, count: 1, speed: { min: 0, max: 0 } });
camera.layers.disable(7);
```

Other views can still see the burst. Particles keep ageing and expire
normally. A bloom-exempt mesh also joins the designated bloom channel,
so reserve that channel for the bloom mask.

## Casting no shadow

A shadow map draws every particle solid, whatever its texture or fade, so a
puff of mist drifting past a wall lays a dark square on it. Set
`castsShadow: false` on a look that should let the sun and lamps through.

```ts
const mist = { ...smoke, castsShadow: false };
particles.prewarm(mist);
```

`@voxelize/core` then leaves its draws out of every depth pass, for the sun
and for lamps. The look keeps a layer and capacity of its own. Another
renderer should skip a direct child of the scene whose
`userData.isNeverCaster` is true.

## Thin looks in front of water

`@voxelize/core` mixes the see-through layers of a pixel by how solid each is,
in no order. A faint puff of mist right in front of water comes out mostly
water-coloured, and is cut along a ruled line where the water ends. Set
`isVeil: true` on such a look to lay it over what is behind it:

```ts
const mist = { ...smoke, castsShadow: false, isVeil: true };
particles.prewarm(mist);
```

Mist behind the water still shows through it. The look keeps a layer and
capacity of its own.
