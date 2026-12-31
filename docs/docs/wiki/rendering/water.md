---
sidebar_position: 4
---

# Water

Voxelize draws water as one physically consistent model: every view of it (looking down, looking up from under it, the camera crossing the surface, a splash) reads the same few parameters and the same wave field, so they agree with each other.

- **One wave field** (`water-waves.ts`): a baked tile of ridged noise laid at three world scales (a swell, the ripples riding it, the capillary texture riding those). The vertex swell, the surface normal (reflection, refraction, the sun's glint, the Snell window), the caustics, the waterline and anything floating read it, on the GPU and on the CPU (`WaterWaveField`, `World.getWaterSurfaceLift`) alike.
- **One set of optics** (`WATER_OPTICS`): the index of refraction (1.333: Fresnel, Snell's window, how far a ripple bends light), per-channel absorption per block (the colour of deep water from above, the fog around a diver, the light reaching the bed), in-scatter.
- **Interactive ripples**: rings you add with `World.addWaterRipple` bend that same field, so reflections, refraction, caustics and the Snell window all react to a splash.

It needs no configuration. Every effect is a typed, documented setting you can switch or tune in a line.

## Settings

```ts title="Zero config, then one line per change"
import * as VOXELIZE from "@voxelize/core";

// A world at its defaults turns nothing new on: the classic water.
const plain = new VOXELIZE.World();

// A quality preset switches the model on (the water half of WORLD_QUALITY_PRESETS):
const world = new VOXELIZE.World({
  renderEffects: VOXELIZE.WORLD_QUALITY_PRESETS.medium, // the whole model, no extra pass
});
plain.setWater(VOXELIZE.DEFAULT_WATER_SETTINGS); // or the water alone, in one line

// Tune or switch an effect at any time; the rest keeps its value.
world.setWater({ caustics: { strength: 1.4 } });
world.setWater({ foam: { enabled: true } });
world.setWater({ waves: { amplitude: 1.8, speed: 1.2 } }); // choppier water
world.setWater(VOXELIZE.WATER_QUALITY_PRESETS.low); // the classic water

console.log(world.water.waterline.enabled); // read the settings in force
```

| Setting | What it does | `medium` (`DEFAULT_WATER_SETTINGS`) |
| --- | --- | --- |
| `waves.amplitude` (0..3) | Height of every wave layer, and with it every slope the views read and the caustics it focuses. 0 is a mirror. | 1 |
| `waves.speed` (0..4) | How fast the waves drift. | 1 |
| `ripples.enabled` | Rings from `addWaterRipple` bend the surface. | true |
| `ripples.strength` (0..3) | Scales every ring's height. | 1 |
| `caustics.enabled` | Light focused by the waves onto the bed, submerged blocks and what stands in the water, the same pattern from above and from below. Off: the classic caustic net. | true |
| `caustics.strength` (0..2) | 1 is the physical amount. | 1 |
| `reflections.screenSpace` | The surface mirrors the scene (falls back to the sky). | true |
| `reflections.underside` | From below, total internal reflection mirrors the underwater scene; the Snell window shows the sky and the shore squeezed in. | true |
| `waterline.enabled` | Half in, half out: the view splits where the lens meets the water, with a meniscus line. | true |
| `waterline.lensDepth` (0.02..1) | How far in front of the eye the split is taken, in blocks, at a 100 degree view (the lens keeps its reach at any other). The line can be in the frame while the eye is within 1.56 times this of the surface: keep that short of a wading body's eye over the water. | 0.2 |
| `waterline.meniscus` (0..1) | Strength of the line. | 0.6 |
| `foam.enabled` | Foam where water meets anything (a shore, a rock, a creature) and where rings churn it (a fall's foot). | false (on in `high`) |
| `foam.contactWidth` (0..1) | Width of the contact band, blocks of depth. | 0.12 |
| `foam.strength` (0..1) | Opacity of the densest foam. | 0.85 |
| `falls.enabled` | Falling water and water running to a drop as one moving, aerated sheet, see-through where it is thin and more churned the further it has fallen, with froth where it lands on stepped water. | true |
| `falls.foam` (0..2) | Scales how churned it is: the brighter ribbons of stepped water and (up to 1) the froth where it lands, the whitewater of smooth water. | 1 |

`WATER_QUALITY_PRESETS` (`low`, `medium`, `high`, `ultra`) are also carried by `WORLD_QUALITY_PRESETS`, so one quality setting switches the world's effects and its water together. `low` is the water as the engine drew it before this model, with its refraction fixed and falling water drawn as the moving sheet (`falls` costs four value-noise reads on falling faces and two on the blocks of the pool round a foot, two texture reads on smooth water); a world starts with it, as with every new effect. `medium` (`DEFAULT_WATER_SETTINGS`, the column above) is the whole model at no extra pass; `high` adds foam.

Every switch is a uniform the water shading branches on: changing a setting rebuilds no program and takes effect from the next frame. All of it is client-side looks; the server's water, light and gameplay are unchanged.

## Batching fluid behind windows

For a scene full of tanks or glass channels, batch the fluid touching
glass separately from open water. Each fluid uses an extra GPU buffer
set so those sections can share a draw in each pass. Their back faces
still supply the exit depth used to measure the thickness of the water.

```ts
const world = new VOXELIZE.World({
  orderIndependentTransparency: VOXELIZE.defaultOrderIndependentTransparencyOptions,
  gpuWindowedFluids: true,
});
```

The option defaults to false. It has no effect with sorted transparency
or `regionArenas: null`. In a loading warmup, call
`world.prepareSharedGpuTerrain(renderer)` before
`world.compileWaterDepthPrograms(renderer, camera)` so the depth shaders
can compile against the GPU vertex layout. The `windowed:<block id>`
entries in `world.regionArenaStats.buckets` count the sections drawing
this way.

## Interactions

```ts title="A body falls in"
world.addWaterRipple({
  x: body.position.x,
  y: surfaceY,
  z: body.position.z,
  strength: 0.06,
});
```

`strength` is the ring's peak height in blocks at its start (a body falling in about 0.06, a swimmer's stroke about 0.02). `y` is the height of the water the ring runs over: it shows within a block of that and not past two, so what lands at a fall's foot does not churn the pool at its top. Leave it out and the ring runs over every surface in the column. Up to sixteen rings live at once; the oldest gives way. A ring runs outward at 1.4 blocks a second and fades over about four seconds (`WATER_RIPPLE`).

## Floating things and the camera

`World.getWaterSurfaceLift(x, z, y)` is how far the drawn surface is lifted off its rest height there right now (the swell and the live rings; `y`, about how high that surface is, leaves out rings on water above or below it): a hull, a float or a camera that rides it stays on the surface the player sees. `World.cameraWaterSurface` is the surface's height at the camera, measured each frame by `updateWaterOptics` (pass the camera as its third argument so the waterline's edge is one pixel wide).

## How each view reads the model

- **Looking down.** The refracted view bends at the rippled surface and lands on whatever lies behind it at its own depth: the shift is zero where the water meets what it lies on and grows with depth, and a read that would land on something in front of the surface keeps the straight view, so nothing opaque ever wobbles. The bed is absorbed per channel over the down-and-back path and lit by caustics: the light the field's curvature focuses where the sun's refracted ray crossed the surface (`causticFocusNode`: one over the area a ray tube spreads to). Deep water tints toward the in-scatter. Reflection follows Fresnel.
- **Looking up.** Inside the critical angle (48.6 degrees for n = 1.333) the view leaves the water bent away from the vertical and is marched through the frame drawn before the water: the sky, the sun and the shore squeezed into the window. Outside it, total internal reflection marches the mirrored ray down through the same frame: the bed reflected. The underwater fog is the same in-scatter colour the surface shows from above.
- **At the surface.** Each pixel's view starts at its lens point (`waterline.lensDepth` along its ray); below the surface there it sees the underwater view, above it the air, with a meniscus line between, following the waves at the camera. The lens is placed from the camera's own pitch, roll and field of view each frame, so the line enters and leaves the frame at its edge, a pixel at a time. The eye's own side of the water (`world.waterOptics.submersion`) is the share of the frame under the line that same frame and is not eased over time: a body that drops in has the water in front of everything under it from the first frame. It eases only where the eye enters water with no surface near (through the side of a fall). Water shows one side to an eye in the air, the other from below and both while the view is split. One shader serves all three (it reads the side before each draw), so crossing the surface builds none.
- **Water a region has turned.** Where chunks carry a regional look (`Chunk.waterTints`, read with `World.getWaterLookAt`), partly turned water is one thing from both sides: from above its body is a veil over the bed as thick as the water has turned, and from under it the same share of the view fades into the look's colour within a block or two while the rest carries on through plain water. What you saw from the bank is still in sight once you are in. Wholly turned water is a thick fog from both sides. For an effect of your own (a lens tint, drifting silt) read `world.waterOptics.lookAmount` and `lookColor`; `turbidScatter` is the turned share's in-scatter under the current light.
- **Water of one place.** A look that belongs to one spot (a milky hot spring in a cave, a dyer's vat) goes into the world option `waterPlaces`: boxes, each with a `color` and an `amount`. Water inside a box is drawn as turned water is, and it goes before the chunk's own look; water over and under the box in the same columns stays plain, which corners of a chunk cannot do. Lay the box's sides through rock or air, or let the water run out of it over a fall, where the look fades from one end of the fall to the other. A place is read when a chunk is meshed. `World.getWaterLookAt(x, z, y)` tells what is there.
- **Falling water.** Water running over an edge is one material whatever its tilt: lit as one scattering volume (one face shade, mostly its scattered light with a gentle lean to the sun) and drawn as a moving, aerated sheet that slides down at the fall's speed, so the folds and walls of a stepped stream meet without a step. On the texel-stepped surface it is block art: five flat tones on the blocks' own 1/16 grid. Four layers of torn ribbons pour over each other, each at a pace of its own, and a point's tone is how many of them cross it, from a thin film that shows the rock behind to a pale core. It tips over an edge as clear as the level water, then gathers into ribbons and thickens over the first block it falls: as clear all the way down, a short fall reads as a pane of blue glass. No tone is white, no ribbon is a thin straight line and every edge is one small step of tone: slim bright marks on a flat sheet read as sticks pasted over the water, and a bright shape alone on clear water reads as an island. The white belongs to where the water lands: froth churning in whole texels round the foot of a fall into a level pool, at every quality (plus `foam` and your own particles). It meets the sheet in the same light blue as the ribbons and brightens to white clumps a few texels out: white right against the sheet reads as a bar ruled along the landing. The web of foam that rings churn up over the pool (`foam`) runs out from it in the same texels and tones. On the smooth surface it is the wave tile laid down the fall, whitewater growing with the height fallen, see-through between the streaks.
- **Caustics** are the light the waves gather on whatever lies under the water: soft rippling cells, bright and readable in sunlit shallows and fading slowly with depth (`exp(-0.08 * depth)`, as the classic caustic net faded). The lens is the field's curvature read a few mip levels soft (`WATER_CAUSTICS.lensLevels`), so the light gathers under each ripple's whole crest rather than in hairline filaments; each wave layer focuses only within its own reach (the capillary glitter is a shallows' thing), and they fade with the bed's footprint on the screen, in calm patches, in the sun's shadow and with a low sun. Shallow water keeps its light: the absorption acts on `d^2 / (d + 6)` blocks of depth.

## Texel-stepped or smooth

The surface follows the world's `renderEffects.smoothWater` switch (off in every `WORLD_QUALITY_PRESETS` entry). Off, every view reads the wave field at the centre of each 1/16-block texel: the normal, the rings and the caustics from above and below change texel by texel, falling water is drawn in overlapping flat-toned ribbons of whole texels, and the sun's lobes, glint and Fresnel come in flat steps, so the water is drawn in the same crisp texels as the blocks around it, with no airbrushed highlight. The sun's lobes and glint, and the glitter seen through the surface from below, are the sun's own light: they reach only water the sun reaches (the shadow map, read at the texel's centre, and the voxel's sunlight), so a wall's shadow on the water holds no glints. On, the same field and optics are read continuously (a smooth, more photographic surface). Both are one model with the same settings; the stepped reads are the cheaper of the two (one bilinear tap per wave layer).

## Runnable example

The engine's example client takes the quality from the page's query and shows the water settings: run it (`examples/client`, `pnpm dev`) and open `?graphics=high`, or `?water=low` for the classic water. `examples/client/src/water.ts` feeds the camera to the water each frame, adds a ring where the head goes in or comes out, and drops one three blocks ahead on `KeyJ`.
