---
name: voxelize-water
description: Water 2.0 - one physically consistent water model in Voxelize, where looking down, looking up from under it, the eye crossing the surface, splashes and falls all read one wave field and one set of optics - caustics on the bed seen from above and below, Snell's window with a mirror outside it, a half-in/half-out waterline, interactive ripples, foam, falling water as an aerated sheet - configured with world.setWater and the water half of the quality presets. Use when water looks flat, glassy, gloomy or noisy, when adding splashes or wakes, when a camera or a floating object should ride the surface, when tuning underwater fog, caustics or waterfalls, or when wiring water into a graphics setting.
library: "@voxelize/core"
library_version: "3.0.0"
sources:
  - packages/core/src/core/world/index.ts
  - packages/core/src/core/world/world-options.ts
  - packages/core/src/core/world/water-depth.ts
  - packages/core/src/core/world/water-settings.ts
  - packages/core/src/core/world/water-waves.ts
  - packages/core/src/core/world/water-optics.ts
  - packages/core/src/core/world/shading/water-surface.ts
  - packages/core/src/core/world/shading/water-view.ts
  - packages/core/src/core/world/render-effects.ts
  - examples/client/src/water.ts
  - examples/client/src/main.ts
  - docs/docs/wiki/rendering/water.md
---

# Water in Voxelize: one model, every view

Every view of the water reads one wave field (a baked tile laid at three world scales: a swell, ripples, capillary texture) and one set of optics (index of refraction 1.333, per-channel absorption per block, in-scatter). The vertex swell, the surface normal (reflection, refraction, glint, Snell's window), the caustics, the waterline and anything floating sample the same field, on the GPU and on the CPU, so they agree. All of it is client-side looks: the server's water and gameplay are untouched.

## Zero config, one line per change

```ts
import * as VOXELIZE from "@voxelize/core";

const world = new VOXELIZE.World({
  renderEffects: VOXELIZE.WORLD_QUALITY_PRESETS.medium, // the whole model, no extra pass
});
// A bare `new VOXELIZE.World()` keeps the classic water (new effects start off);
// world.setWater(VOXELIZE.DEFAULT_WATER_SETTINGS) turns the model on alone.

world.setWater({ caustics: { strength: 1.4 } });
world.setWater({ foam: { enabled: true } }); // on in the high preset
world.setWater({ waves: { amplitude: 1.8, speed: 1.2 } }); // choppier
world.setWater(VOXELIZE.WATER_QUALITY_PRESETS.low); // the classic water
console.log(world.water.waterline.enabled);
```

`VOXELIZE.WORLD_QUALITY_PRESETS[quality].water` is `VOXELIZE.WATER_QUALITY_PRESETS[quality]`, so `world.setRenderEffects(VOXELIZE.WORLD_QUALITY_PRESETS.high)` switches the world's effects and its water together. Every switch is a uniform: nothing rebuilds.

Sections: `waves` (amplitude 0..3, speed 0..4), `ripples` (enabled, strength), `caustics` (enabled, strength 0..2), `reflections` (screenSpace, underside), `waterline` (enabled, lensDepth, meniscus), `foam` (enabled, contactWidth, strength), `falls` (enabled, foam). The docs page has every field's meaning, range and default.

## Repeated windows into fluid

With order-independent transparency, pass `gpuWindowedFluids: true` to
`new World` to batch sections where fluid touches a pane. Each fluid uses
an extra GPU bucket for these sections so the exit depth still comes
from their back faces. This trades buffer space for fewer calls in each
pass. Check `world.regionArenaStats.buckets` for `windowed:<block id>`.
The default is off. Sorted transparency or `regionArenas: null` keeps
the individual meshes. See `examples/client/src/main.ts`.

## Feed it the camera and the splashes

```ts
// Once a frame, after world.update: underwater fog, the waterline split, the camera's surface.
world.updateWaterOptics(eye, deltaSeconds, camera);

// A body fell in: a ring that bends the reflections, caustics and Snell window.
// `y` keeps it on that water; without it every pool in the column ripples.
world.addWaterRipple({ x: body.position.x, y: surfaceY, z: body.position.z, strength: 0.06 });

// Ride the drawn surface (a float, a hull, a camera bob).
const lift = world.getWaterSurfaceLift(x, z, y);
const surfaceAtEye = world.cameraWaterSurface; // null away from water
```

## Texel-stepped by default

With `renderEffects.smoothWater` off (every quality preset), the field is read at each 1/16-block texel's centre and the sun's highlights come in flat steps: the water is drawn in the same crisp texels as the blocks. `smoothWater: true` reads the same model continuously.

## What each view does (so you can tell a bug from the model)

- Looking down: the bed shifts only as much as the water over it bends a ray (nothing at a shore), caustics brighten shallow sunlit beds gently and fade out by about nine blocks, the sky is mirrored by Fresnel.
- Looking up: the sky and the shore squeezed into Snell's window; outside it the surface mirrors the bed.
- At the surface: the view splits on a straight line where a lens plane `lensDepth` ahead of the eye meets the water (0.2 blocks at a 100 degree view; the line can be in the frame while the eye is within about 1.56 times that of the surface, so keep it short of a wading body's eye over the water). `world.waterOptics.submersion` is the share of the frame under the line that frame, never eased: do not smooth it again in your own effects, or a body that drops in sees clear water for a moment.
- Water a region has turned (`Chunk.waterTints`, `world.getWaterLookAt(x, z)`): the same veil from above and from under it. Partly turned water keeps far things in sight under a veil as thick as it has turned; wholly turned water is a thick fog. Scale an effect of your own by `world.waterOptics.lookAmount`.
- Water of one place (a milky spring in a cave, a dyer's vat): the world option `waterPlaces`, boxes with a `color` and an `amount`. It goes before the region's look, and the water over and under the box stays plain. Lay its sides through rock or air. It is read when a chunk is meshed; `world.getWaterLookAt(x, z, y)` tells what is there.
- Falling water and water running to a drop: one moving, aerated sheet, more churned the further it has fallen. Texel-stepped it pours in four overlapping layers of torn, flat-toned ribbons, gathering and thickening over the first block they fall, on a film that shows the rock behind; none is white and none is a thin straight line. On smooth water it is streaks of the wave tile, whiter toward the foot. White is where it lands: froth on a level pool at every quality, light blue against the sheet and white a few texels out, plus `foam` (its rings' web in the same texels and tones) and your own particles.

The engine's example client (`examples/client/src/water.ts`) wires all of it: `?water=low|medium|high`, and KeyJ drops a ring ahead of the camera.
