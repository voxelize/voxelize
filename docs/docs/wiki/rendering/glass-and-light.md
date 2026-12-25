---
sidebar_position: 3
---

# Lighting Engine Upgrade: Coloured Light, Glass and the Lens

The lighting engine upgrade: coloured light through glass, leaves and water (translucent sun shadows); smooth light on see-through blocks; torchlight tinted by the stained glass it passes; glass panes that refract, mirror the sky and show their depth; and the frame's lens (flare, god rays, tone map). The effects are grouped into quality presets so a game can offer them as one setting. Each costs nothing while it is off, and `low` draws exactly as the engine did before they existed. Ship `low` as the default until the next step is measured (frame time and GPU frame time, same scene) on the hardware your players use.

| Effect | Where | What it costs while on |
| --- | --- | --- |
| Glass panes (experimental, in no preset) | `World.setBlockGlass` + `renderEffects.glass` | one or two extra reads of the scene, on glass pixels only, and one replay of the frame's pane draws while glass is in view |
| Translucent sun shadows | `renderEffects.translucentShadows` | one caster pass per near cascade when the cascade redraws (a still scene keeps it), two reads per lit fragment in the near cascades |
| Lens flare | `LensFlareEffect` | a one-pixel pass and a few dozen operations per pixel, only while the sun is in view |
| God rays | `GodRaysEffect` | two half-size passes (the sky around the sun, then a 24-step gather toward it), only while the sun is in view or near it |
| Half-float frame + tone map | `EffectComposer({ frameBufferType: HalfFloatType })` + `ToneMapEffect` | twice the frame's bandwidth |
| Translucent foliage (experimental, in no preset) | `renderEffects.foliage` | a few operations per lit cutout fragment, in a program built only while it is on |
| Glass depth (experimental, in no preset) | `renderEffects.glassDepth` (with `glass`) | a ray-box exit and a `pow` per glass pixel, in a branch of the glass pane program |
| Solid glass: ice (experimental, with `glass`) | `GlassOptics.volume` (`veins`, `glow`) on a block declared glass | for blocks declared so, while glass is on: one redraw of their faces per frame into the glass layer's alpha (which turns half float), and per pixel of them two noise reads and an `exp` |
| Smooth water (experimental, in no preset) | `renderEffects.smoothWater` | its own fluid program: three ripple reads at one isotropic level per water pixel, as the stepped water reads them |
| Smooth light on see-through blocks | `BlockBuilder::smooth_light`, or a world's `BlockOverride` | none per frame: per-corner light averaged while meshing (a dense leaf section meshes about 2x slower) |
| Fixture shadows (experimental, in no preset; no visible effect yet, see below) | `renderEffects.fixtureShadows` + a light profile's `fixtureShadow` | a fixture light's six faces redraw when it turns; eight more shadow taps per pixel that light reaches |
| Coloured torchlight (light filters) | `BlockBuilder::light_filter`, or a world's `BlockOverride` | none per frame: it runs where block light already floods, per edit |

## Presets

```ts title="One setting for the world and the frame"
import * as VOXELIZE from "@voxelize/core";
import {
  EffectComposer,
  EffectPass,
  LensFlareEffect,
  POST_QUALITY_PRESETS,
  ToneMapEffect,
} from "@voxelize/postprocessing";
import { HalfFloatType } from "three/webgpu";

const quality = VOXELIZE.parseRenderQuality(params.get("graphics")) ?? "low";
const post = POST_QUALITY_PRESETS[quality];

const world = new VOXELIZE.World({
  orderIndependentTransparency: VOXELIZE.defaultOrderIndependentTransparencyOptions,
  renderEffects: VOXELIZE.WORLD_QUALITY_PRESETS[quality],
});

const composer = new EffectComposer(
  renderer,
  post.hdr ? { frameBufferType: HalfFloatType } : {},
);
const lensFlare = post.lensFlare ? new LensFlareEffect(camera) : null;
const toneMap = post.toneMap ? new ToneMapEffect({ operator: post.toneMap }) : null;
composer.addPass(
  new EffectPass(
    bloom,
    ...(lensFlare ? [lensFlare] : []),
    ...(toneMap ? [toneMap] : []),
    grade,
  ),
);

// Each frame, before the composer renders:
if (lensFlare) world.getCelestialLight(lensFlare.light);
```

| Quality | World | Frame |
| --- | --- | --- |
| `low` | as before | as before |
| `medium` | as before | lens flare |
| `high` | translucent shadows | lens flare, god rays, half-float buffers, `highlights` tone map |
| `ultra` | as `high` | as `high` |

`world.setRenderEffects({ glass, translucentShadows })` switches the world's half at run time. No chunk program is rebuilt (each effect is a uniform the chunk shading branches on); what a switch builds, once, is what then draws in a new way: the glass blocks' blended pane layer when `glass` turns on, the see-through materials' caster forks when `translucentShadows` first does. Apply it at a pause, such as a settings screen. The frame's buffers are made for the quality the composer was created with, so a host applies a new frame quality on its next join.

## Batching custom solid lights

Giving a solid block a custom shader takes it out of the shared terrain
material. When it repeats in many sections, list it in `gpuOpaqueBlocks`
to draw all its sections in one indirect draw per pass. The example
client uses this for a light-emitting mineral.

```ts
const world = new VOXELIZE.World({ gpuOpaqueBlocks: ["Andesite"] });

// After registry load, before the first meshes arrive.
world.customizeMaterial("Andesite", null, {
  hooks: {
    key: "mineral-glow",
    lit: ({ albedo, totalLight }) => albedo.mul(totalLight.add(0.1)),
  },
});
```

Names are case-insensitive. Each selected material needs separate GPU
buffers, so start with the most common and check the section counts in
`world.regionArenaStats.buckets` by block id. The default list is empty.
The option applies to depth-writing opaque blocks with a block-wide
shader. You can include a block with dynamic patterns if the mesher
selects its faces and they stay still between edits. A stage update
replaces the section and its bounds. Attached block entity data stays
independent of the draw. Independent faces, animated blocks and shaders with vertex
displacement keep their usual rendering path. With `regionArenas: null`
all sections keep individual meshes.

## Preparing specific terrain draws

An individually batched block reads positions from its own section
records. Even when the rendering pipelines match, the first draw can
build a new node graph. If profiling shows a cost at first sight, pass
a short list of registered names during loading, after the registry and
material overrides are ready and before compiling the scene.

```ts
await world.prepareSharedGpuTerrain(renderer, ["Glass", "Frost Ice"]);
await renderer.compileAsync(world, camera);
```

Names are case insensitive. Each eligible block uses its real GPU buffers
and counts as an example of its draw state. This trades some loading time
and memory for smoother travel. The default still prepares just the shared
draws and a representative per state. Duplicate, unknown or ineligible
names cost no extra buffers. Disabling region arenas disables preparation.

## Grouping standalone cutouts

Small static shapes can share an atlas draw across block types. For example,
a workshop has several castings with gaps between the bars.

```ts
const world = new VOXELIZE.World({
  orderIndependentTransparency: VOXELIZE.defaultOrderIndependentTransparencyOptions,
  gpuStandaloneCutouts: ["Lattice", "Grille"],
});
```

Use the registered names of see-through, non-shadow-casting blocks with
`transparentStandalone` and ordinary atlas faces. The default list is empty.
With region arenas and order-independent transparency these draw in
`shared-standalone`. Both sides, depth writes, texel classification, the
lighting model and per-section visibility carry over. One section with
both shapes uses one slot. The most useful groups have the same texel
coverage. A translucent patch can trigger a second pass for the group.

Plants, moving blocks, fluids, entities and blocks with independent or
isolated faces stay separate. Glass declarations and whole-block shader
overrides opt out. Set those up before meshing. The atlas still has a
separate tile for each texture, so painting one leaves the others alone.

## Grouping blended atlas faces

For several translucent finishes on the same kinds of surfaces, group
their registered names in one GPU draw. The default list is empty.

```ts
const world = new VOXELIZE.World({
  orderIndependentTransparency: VOXELIZE.defaultOrderIndependentTransparencyOptions,
  gpuBlendedBlocks: ["Haze", "Mist"],
});
```

Check `world.regionArenaStats.buckets["shared-blended"]`. One section
with both finishes uses one slot. Positions and UVs stay full precision
and the renderer still draws both sides. Prefer finishes with similar
alpha coverage. A group with both solid and translucent texels uses two
passes over the same slot.

Names match case-insensitively. This requires client meshing and region arenas. It applies
to static see-through atlas blocks without depth writes or shadow casting.
Connected frames, glass optics, per-block shaders, independent and isolated
textures, plants, moving blocks, entities and fluids stay separate.

Translucent shadows need a separate transmission colour per block, so
enabling them retires the group. A late `setBlockGlass` or block-wide
`customizeMaterial` retires just that member. Set these up before meshing
when possible. Live changes keep existing faces visible while the normal
mesh queue replaces affected sections. Each replacement starts using its
own shader and shadow colour when it lands. A new replacement draw builds
its cull on first use so the faces stay visible. Switch at a pause to allow
for this one-time cost. Retired members stay separate until the next world
load.

## Packing streamed terrain

```ts
const world = new VOXELIZE.World({ compactGpuTerrain: true });
```

When the camera crosses several sections per frame, padding between
sections can force a separate GPU write per section and vertex channel.
This option packs arriving meshes in whole quads and submits adjacent
ranges together. Rebuilding in place retains existing section ids. An
unused biome tint channel stays at its initial zero until the first tint.
For quantized meshes with a constant sway profile per part, the merge
also measures the exact bounds as it packs positions. Float positions
and anchored sway keep the separate bounds scan. A scratch geometry
serves one synchronous upload at a time.

The default keeps headroom in every slot. With packing on, the first edit
that enlarges a section may move it. The new slot gets normal headroom
for subsequent edits. Compare buffer writes and occupied vertices on a
moving route and while building. Individual meshes and CPU arenas are
unchanged.

## Packing source indices for terrain quads

```ts
const world = new VOXELIZE.World({ packGpuTerrainQuads: true });
```

If streaming terrain spends a large share of its upload budget on indices,
enable `packGpuTerrainQuads` for GPU terrain buckets. It defaults to
`false` and works independently of `compactGpuTerrain`.

Each quad must use one of two index sequences relative to its base vertex,
`[0, 1, 2, 2, 1, 3]` or `[0, 1, 3, 3, 2, 0]`. A section can mix the two
diagonals. If any group of indices differs, the whole section keeps its
flat index list.

Eligible sections upload one 32-bit word per source quad instead of six
(4 bytes of index data per quad, down from 24). The GPU expands these words
when it packs visible indices during culling. Pool capacity, vertex data,
final draw indices and the indirect draw list stay the same. Compare upload
bytes and the cost of packing visible quads on the same moving route.

## Keeping unchanged vertex channels on the GPU

```ts
const world = new VOXELIZE.World({
  compactGpuTerrain: true,
  reuseGpuTerrainVertices: true,
});
```

Turn on `reuseGpuTerrainVertices` to compare a replacement in the same
slot against its previous CPU copy. Unchanged channels keep their GPU
data. Within each light or index buffer, the first and last changed words
bound a single upload, even across multiple material parts. Packed
positions upload one span from the first changed vertex to the end
of the last changed material. This includes any unchanged materials
between those edits. The renderer still measures every position when
it computes the section bounds.

A new neighbour can hide faces at the end of a section. When the shorter
index list matches the old prefix, the renderer updates the draw count
and invalidates the previous cull without uploading indices. The retained
vertices can also stay on the GPU. If the next edit adds faces in that slot,
the upload always includes the newly visible tail. For example, growing
from 80 to 128 vertices with a matching prefix writes 48 vertices. With
quad packing, their 72 indices use 12 source words. An earlier change in
the same channel extends its upload to include that edit. New slots,
changes of index format and the first replacement after arena growth
still initialize the relevant buffers in full.

The comparison costs CPU time. Check both section build time and queue
writes on a representative edit or lighting workload. This option defaults
to off and requires `compactGpuTerrain`.

## Sharing a position buffer with section ids

```ts
const world = new VOXELIZE.World({ packGpuSectionIds: true });
```

A rigid, quantized vertex has a spare fourth component in its position.
With this option the main and shadow passes read the section id there.
That saves four bytes per vertex and a buffer write for each fresh
range of section ids. The default uses a separate attribute. Only shared
rigid opaque and standalone atlas draws with up to 65,536 slots qualify.
Floating point positions, wind animation and custom block shaders keep
the separate attribute. Combine this with `compactGpuTerrain` to pack
eligible worker positions straight into their destination as the
section bounds are measured.

## Reusing unchanged terrain bindings

```ts
const world = new VOXELIZE.World({ reuseGpuTerrainBindings: true });
```

This option is off by default. It lets a GPU terrain draw reuse its
per-object bindings when the only storage it reads is the bucket’s own
read-only section records. View culling, shared uniforms and indirect
draws still run. A reveal update, buffer disposal, geometry edit or switch
of index or indirect buffers forces a full refresh. Dynamic buffers,
material overrides and unknown per-object callbacks retain the normal
refresh path. As with any static attribute, mark CPU edits with
`needsUpdate` so the version advances.

To measure, compare the count of full WebGPU binding updates during a
stationary view, then fly through streaming sections, change a block and
check both the image and the shadow pass. CPU terrain draws are unaffected.

## Culling tall sections

```ts
const world = new VOXELIZE.World({ tightGpuTerrainBounds: true });
```

A wall almost parallel to a view edge can send many hidden triangles to
the GPU. The default test uses a sphere around each section. This option
tests a box against the six camera planes in both main and shadow views.
It uses the same eight numbers per section and rounds the box outward.
An oversized section falls back to a sphere.

The option applies to shared opaque terrain and the rigid atlas groups
from `gpuStandaloneCutouts` and `gpuBlendedBlocks`. Water, swaying
cutouts and custom materials keep the existing sphere test. Individual
meshes and CPU arenas are unaffected.

Compare `world.countGpuTerrainTriangles(camera)` at matching viewpoints
with the same loaded sections and view padding. This diagnostic walks
all loaded sections. Use it outside the frame loop. Compare actual GPU
time too, since a box costs more arithmetic per section.

## Reusing a terrain draw list

Camera motion as small as breathing can trigger new GPU culls for
every terrain material. Give the main view a small margin in blocks
to let translations reuse the previous draw list.

```ts
const world = new VOXELIZE.World({ gpuTerrainCullPadding: 0.125 });
```

The GPU includes sections a little beyond each of the six clipping
planes. The renderer can reuse that list while it still covers the
current view. The margin stays where the list was built. By default turns, edits
and visibility changes refresh the affected lists. Shadow cameras
still cull against their own exact planes.

The default is zero. Use a finite, nonnegative distance. A wider margin
sends more triangles through clipping. Compare compute dispatches and
triangle counts at a fixed view with camera sway enabled, then check
the same costs while moving through the scene.

To keep the list when the camera turns slightly, enable the extra
bounds check together with padding.

```ts
const world = new VOXELIZE.World({
  gpuTerrainCullPadding: 1,
  reuseGpuTerrainTurns: true,
});
```

This option defaults to false. With it enabled the renderer checks how
far each plane might move across the occupied region. It reuses the list
only if the whole change fits within the original margin. Wide regions
and distant coordinates can limit reuse. Shadow cameras can use a
separate margin, `gpuTerrainShadowCullPadding`, also zero by default.

When sections arrive behind the camera, try keeping the list through
changes outside the padded view. Each view with a positive margin checks
the changed bound against its own last dispatched planes. If a turn
has already used some of the margin, the next draw checks coverage
again over the new bounds. Changes near a plane, moved bounds and
buffer growth can still trigger a fresh dispatch.

```ts
const world = new VOXELIZE.World({
  gpuTerrainCullPadding: 0.125,
  reuseGpuTerrainOffscreenUpdates: true,
});
```

This defaults to false. Compare dispatches while streaming sections
and check the newly loaded area after turning around.

## Diffuse moonlight

For a cloudy night, use `new VOXELIZE.World({ moonShadows: false })`.
The sun still casts shadows. When it sets, all three directional maps
stop refreshing during play. Opaque and stained glass shadows fade out
at dusk and return at dawn. The sky, voxel lighting and local light
shadows keep their own settings. An explicit shader warmup can still draw
the maps. The default is `true`, which casts shadows by moonlight.

For worlds with many object pools, `skipIdleShadowSetup: true` avoids
walking the pools and hiding scene effects on frames without a shadow
pass. The renderer checks the directional fade and live local shadow
slots each frame. As soon as a light needs a map or a warmup requests a
draw, the normal exclusion and bounds checks apply again. The option
defaults to false.

## Lighting moving objects

For a busy scene, use `new VOXELIZE.LightShined(world, { packedSamples: true })`.
It reads one light word for all four channels and shares the computed
flood colour with the analytic light filter. Edits are visible at the
usual sample interval. Loaded columns still admit full sun above their
ceiling and missing columns supply zero. Leave the option off (the
default) to use a custom `World.getLightValuesAt` implementation.

If you keep an ordinary mesh between visits, use
`lightShined.setSuspended(model, true)` after hiding or detaching it.
The model leaves the active `list`, so even a long trip only visits
the roots still in use. It keeps its materials and position override.
Call `lightShined.setSuspended(model, false)` on return for a fresh
sample on the first visible update. Suspension leaves visibility alone.
Call `lightShined.remove(model)` when the model is retired permanently.

## Reusing distant directional shadows

The nearest shadow map follows the camera and nearby actors every frame it needs to.
With a flying camera moving continuously, outer maps can compete for the same draw.
Set `outerShadowRefresh` to give that draw to the oldest eligible map.

```ts
const world = new VOXELIZE.World({
  outerShadowRefresh: [
    { intervalMs: 32, maxTravel: 1.5 }, // second map
    { intervalMs: 72, maxTravel: 4 },   // third map
  ],
});
```

Each pending map becomes eligible after its interval or travel limit, whichever
comes first. Both limits start at the last actual draw. The frame budget can
defer a grant. The map and its projection stay paired until the grant, including
while terrain edits accumulate. Explicit invalidations skip the wait.
Use positive finite milliseconds and blocks. Missing or invalid entries wait
zero milliseconds. Omit the option or pass an empty list for the original
schedule. Longer waits may show lagging shadows on moving objects.

When simulation takes more of a frame than usual, give the outer maps extra
time on that call. For example, record `frameStart = performance.now()` before
updating the world and allow another 8 ms after a busy update.

```ts
world.renderShadowMaps(renderer, entities, instancePools, {
  outerShadowSlackMs: performance.now() - frameStart > 4 ? 8 : 0,
});
```

The example intervals become 40 and 80 ms for this call. Each map accepts at
most one extra interval. Repeated requests still measure from the last draw,
so a 32 ms interval becomes eligible by 64 ms even under continuous load.
Omitted, nonfinite and negative values add zero. The nearest map, first draws,
travel limits, explicit invalidations and forced frames keep their usual timing.

### Holding one nearby shadow update

For a busy frame on a fast display, pass an optional `nearShadowGrace` to
`renderShadowMaps`. A small interval keeps this off for slower displays.

```ts
const grace = { intervalMs: 12, maxTravel: 0.4, allowFarOnly: true };
// In the animation callback after updating the scene
world.renderShadowMaps(renderer, entities, instancePools, {
  nearShadowGrace: performance.now() - frameStart > 4 ? grace : undefined,
});
```

The nearest cascade can keep its current map and matrix paired for one
more frame. Both limits start at the last draw.
The example needs an age below 12 ms and travel below 0.4 blocks.
Pending changes survive and the next requested draw goes ahead even
on another busy frame. First draws, explicit invalidations and forced
frames always proceed. Omitting `nearShadowGrace` or passing nonpositive
or nonfinite limits preserves the normal schedule.
This can delay a moving shadow by one frame. Check the nearest feet
and shadows of fast objects when choosing limits.

By default only an isolated nearest update can wait. In this example,
`allowFarOnly` also lets the third or a more distant map draw on its own
when selected by `outerShadowRefresh`. Those maps use only the distant
depth pass, so both glass projections stay paired with their original
depth maps. When the second map is selected, both near updates proceed
as usual. If the local light budget denies the distant draw, both pending
updates survive and the nearest one still has priority on the next draw.

### Reusing static window shadows

With translucent shadows enabled, a near camera draws both the colour
passing through a pane and the pattern of its frame. By default a redraw
of one camera also refreshes the other camera's glass. For buildings with
many static windows, keep the second camera's glass until its opaque map
refreshes.

```ts
const world = new VOXELIZE.World({
  outerShadowRefresh: [{ intervalMs: 24, maxTravel: 1.5 }],
  retainOuterTransmittance: true,
});
```

This replaces the second camera's glass draws with a viewport clear per
region of the first camera. It leaves the nearest map on its usual schedule.
Both cameras use the whole-block origin of their last full refresh. Crossing
a block boundary keeps the pattern anchored to its pane. Moving over two
blocks from that origin on any axis, replacing the caster source or forcing
a warmup triggers a full refresh. Streamed terrain follows the outer
map's delay. Call `world.invalidateShadowMaps()` for immediate changes to
glass or lighting. Leave the switch off for moving translucent actors that
need both projections every frame, or when the clears cost more than the
window draws.

## Requesting detail during fast travel

If a fast camera leaves holes in the loaded terrain while far terrain
is available, reduce the width of the new frontier along its path.

```ts
const world = new VOXELIZE.World({
  farTerrainDistance: 384,
  streamCorridor: {
    minSpeed: 18,
    halfWidth: 3,
    betweenFrames: true,
    openLeadAtSpeed: true,
    fullHeightRadius: 2,
    aimOnArrival: true,
    prefetchExactMoves: true,
    maxContinuousSpeed: 48,
    smoothLongStrides: true,
    edgeWaitMs: 750,
  },
});
```

This keeps the full forward reach of the render radius. Above 18 horizontal
blocks per second the client asks for columns within three chunks of the
path ahead, including a disc of radius three at the camera. It uses
horizontal movement, so looking sideways leaves the path unchanged.
When workers fall behind, first meshes in the next two columns at eye
level and one section below have priority over other heights. The
strip includes one column on each side to cover a path along a seam.
Resident columns, refreshes and lost requests follow the usual rules.
On slowing below three quarters of the threshold, the client resumes
filling the disc in all directions. Teleports reset the sample.

With client-side meshing, `betweenFrames: true` also lets decoded
arrivals reach mesh workers and completed first meshes in that strip
land between draws. This uses the existing spare streaming time after
frames longer than 25 ms. A first mesh at eye level or one level below
in the two columns ahead can start while an adjacent column is still
on the wire. Its exposed edges are rebuilt when the neighbour arrives.
Already displayed sections keep their normal wait for complete borders.
In the nine columns under and immediately beside the viewer, completed
first meshes at other heights can use the same allowance. This helps
the far layer hand off a whole column at once. A complete local column
stays visible while its borders are rebuilt. In this mode both visibility
and distant coverage reuse the first successful check of the displayed
levels. Lowering the detail floor checks the additional levels, and
unloading the column discards the result.
At normal frame rates, when stationary, or
with the default `false`, draws pace both operations as usual. The
network worker still decodes packets in order. Edits keep their priority.
With `betweenFrames` and client meshing, a worker result superseded by
newer data skips the upload queue at any frame rate. A result superseded
while queued also skips the border wait. The previous mesh stays on
screen while the latest version takes its turn.

For abrupt jumps on slow frames, `aimOnArrival` lets the first request
batch follow the horizontal camera direction while velocity is unknown.
A disc at least three columns deep remains around the new position, plus
the normal forward reach. A vertical view keeps the entire disc. So do
the initial join and the next stationary frame. Existing requests can
still retry in any direction. This option defaults to false and requires
`betweenFrames` with client meshing.

For fast motion at a high refresh rate, `openLeadAtSpeed` lets client
workers start the first eye and floor meshes along the path while
neighbour packets are pending. A change of course wakes deferred work.
The next regular worker pass still uses the same dispatch and upload
limits. Existing meshes wait for their neighbours as usual. This option
defaults to false and works independently of `betweenFrames`. Turn it
on when a neighbour wait can outlast the time to reach the next seam.
Inspect border rebuild counts as well as coverage during turns.

With either option, use `fullHeightRadius` when handing off from a
distant model requires the whole column. This is the half-width of a
square in blocks around the moving camera. At a seam the square can
touch two columns or four at a corner. The first eye and floor meshes
there have highest streaming priority. Workers can then start the other
heights in those columns even if neighbouring data is pending. This can
cost extra border rebuilds. The option uses the same time and worker
limits. The radius must be finite and nonnegative. It is capped at half
a chunk. Zero (the default) leaves the normal eye and floor strip alone.

When a camera moves between ticks, hint its new position as soon as it
is known. With the options above, `RigidControls.teleportToExact` does
this automatically. For a custom camera call it yourself.

```ts
camera.position.copy(nextPose);
world.prefetchPosition(camera.position);
```

With an active `fullHeightRadius`, a hint can move the edge of the square
across a seam before its centre crosses. Workers follow the new footprint
and can use one additional dispatch pass per tick within the remaining
streaming budget. Pulling back removes the neighbour's priority.
This leaves the network batch available for the first centre crossing.

The first centre crossing after a long frame can request up to nine columns,
within the usual batch size, and start the first eye and floor meshes
around the new position. This spends remaining streaming time even if a
jump cleared the heading. The last draw keeps its centre and the next
update takes over normally. The hint never moves the camera or waits for
network data. It has no effect during join, on short frames or without
both client-side meshing and `betweenFrames`. The automatic hint is off
by default.

Set `maxContinuousSpeed` to the fastest expected horizontal velocity
in blocks per second, including a margin for corrections. A plausible
stride of a whole column gives a third column priority. Very long pauses
(over two seconds) still reset heading. Omitting the speed retains the
usual two-column and 900 ms cutoffs.

If repeated steering corrections swing distant requests from side to
side, enable `smoothLongStrides` with `maxContinuousSpeed`. Two consecutive
steps of at least a chunk within the speed limit aim new requests along
their combined displacement. The width stays fixed. First meshes follow
the latest step. Stops, jumps, shorter steps, right angles and reversals
discard the previous step. The option defaults to false.

`edgeWaitMs` lets the drawn far layer stand in for a first mesh on
the leading edge while adjacent data arrives. This can save a second
upload of the same surfaces a moment later. Only new columns on the
outer ring of a radius of seven or more qualify. Waiting ends when
the stencil fills, the column leaves the leading edge or the timeout
expires (at most one second after load). Long strides bypass it. Zero
or omission disables it. Set a value near the time to travel one column
and measure rebuilds and coverage during turns.

When steering a fast body, check which layer will draw the terrain
beneath it. In a `constrainVelocity` callback use
`world.farTerrain.isHeld(cx, cz, "upcoming")` with chunk coordinates.
It returns true if the visibility pass chose a coarse replacement for
a partially meshed chunk. The default `isHeld(cx, cz)` reports the last
completed coverage until the far layer updates later in the frame.
Check voxel and section availability separately. A column that has yet
to arrive has no local geometry to hold back.

Use a positive speed and a half width of at least two chunks. Allow extra
width for quick turns. A rider looking sideways can see the coarse far
layer in the distance until the next columns arrive. Keep the default
(omit `streamCorridor`) for a full disc at all speeds, especially if
there is no far terrain available. Compare pending columns and terrain
under the camera both on a straight path and after turning across it.

Use `world.isStreamingAhead` after the update to let background work
yield during fast travel. This flag follows the corridor's measured
speed, including its hysteresis. It clears on stops and jumps and stays
false without `streamCorridor`. Check the mesh queue separately if you
need to know whether terrain is ready.

With a streaming corridor the engine defers the section frustum test until
a column needs the result. A small resident disc inside the directional
shadow range often asks only which sections are reachable. Reading the
visibility counters can also trigger the deferred test.

The corridor also enables `world.farTerrain.options.deferIdleWork` at
construction. The far layer skips an exhausted request scan until the
plan changes or the first retry comes due. The mesh queue wakes for
new tiles, rebuilds and retries when a worker is available. A finest
tile spanning a whole number of chunks needs one coverage probe per
chunk, since its coarser ancestors share the same alignment. Fades,
eviction checks and local mesh handoffs still run every frame.
The option defaults to false without a corridor.

The same opt-in sets `GpuTerrainBucketOptions.mergeUploadRanges` for
terrain drawn from GPU buffers. Before a cull or a buffer resize, each
bucket combines overlapping and adjacent pending edits. Visibility flags
and section records may include up to 32 unchanged bytes between edits
to reduce the number of queue writes. Vertex data, section IDs and
indices keep every gap because a resize can leave their previous values
only on the GPU. Compare both the number and size of buffer writes for
the same flight path. A direct bucket defaults to separate writes.

## Scanning tall columns in the decode worker

```ts
const world = new VOXELIZE.World({ indexedBlockScans: true });
```

For worlds with few wide blocks and light sources per column, the decode
worker can look up both kinds in a single pass. It sends a compact list of
voxel offsets alongside each complete column. This trades some worker time
and transfer memory for shorter main-thread scans when travelling. No server
change is required. The default is off.

Use a fixed block registry after initialization. All block emitters count,
including those excluded by the current light profile. Changing that profile
or editing a block still works. Wide colliders are installed before the
loaded event as usual. Synchronous joins, partial or dense columns and
replaced voxel data can still take the full local path. Compare main-thread
chunk application and local light time as well as network decode latency on
the same route before adopting it.

For sparse display overrides such as filtered glass, the same worker can
also locate the voxels that need relighting on arrival.

```ts
const world = new VOXELIZE.World({
  indexedBlockScans: true,
  indexedDisplayScans: true,
});
```

Each flag works independently and defaults to off. With both enabled the
worker reads each word once. Both lists share a transfer budget of 32 KiB
or one eighth of the column bytes, whichever is smaller. If the display
list overflows, a complete light and collider list still gets through.
Without display overrides there is no extra work. A replaced snapshot or
an edit before the arrival relight triggers a full local scan. Make edits
through world or chunk setters so these writes are visible to the index.

## Ordering edits when a loaded column is replaced

```ts
const world = new VOXELIZE.World({ orderedChunkReloads: true });
```

Use this on an ordered stream where every full snapshot includes the
preceding server edits. The old column stays visible while replacement
voxels wait for the next processing slice. New server edits follow those
voxels into the world. A later snapshot supersedes earlier server writes
that are still queued for the old column. A mesh refresh carries no such
information and keeps the pending voxel payload. Local predicted edits
keep their usual path. This option defaults to off and works independently
of the worker scan.

## Streaming beside filtered glass

A column arrives with the server's light. When adjacent panes tint
torchlight only on the display, the column must clear the affected
border before flooding it again. Many nearby panes can cover the same
voxel. The column reads its packed light just once, preserving the
order of removals for every colour, and appends straight into the shared
removal lists. Server lighting is unchanged. This needs no option; the
old `batchDisplayRims` option is deprecated and has no effect.

The visit map is only allocated for an incoming column next to more than
one filter that dims light. It takes one byte per rim voxel and lives
until this relight finishes.

## Editing at the edge of a loaded region

```ts
const world = new VOXELIZE.World({ deferUnloadedRemesh: true });
```

An edit to a corner voxel can affect four columns. A light removal can
reach farther. If a neighbouring column has no data, a job for that
section can retry every frame, even after the viewer turns away.
Enable this option to queue only sections with local voxel data.
The client builds the rest when their columns arrive and rebuilds the
shared edges then. The world ceiling has no section above it.

Local edits to loaded columns retain their priority, including when a new
snapshot is pending. Failed worker jobs still retry. The option defaults
to off and has no effect when the server supplies the initial meshes.

## Keeping baked emitters out of the analytical light registry

When a block gets all of its light from the voxel field, a corresponding
clustered light can never contribute. For worlds containing many such
blocks, use the following option.

```ts
new VOXELIZE.World({ localLights: { skipZeroShareBlocks: true } });
```

This skips automatic light handles for block profiles with zero
`analyticShare`. The default retains the handles. Voxel flood lighting and
manually added lights are unaffected. Editing a block or changing its
profile still invalidates the relevant sections. When comparing light counts
expect a smaller registered total, even in a stationary scene.

## Fewer uniform uploads on WebGPU

When many small uniforms change at once, a separate queue call for each
vector or scalar can cost more than sending the unchanged words between
them. Opt in once on the renderer that draws the scene.

```ts
import { coalesceUniformUploads } from "@voxelize/core";

world.onDispose(coalesceUniformUploads(renderer, { maxGapBytes: 32 }));
```

With no call, the renderer uses its normal upload policy. The helper lets
Three combine updates within a node uniform group across gaps of up to
16 bytes by default. A limit rounds down to whole four-byte words and caps
at 256 bytes per gap. Zero makes no request. Only these CPU-backed
uniforms are eligible. Storage, attributes and the WebGL fallback keep
their original paths.

The latest active request wins on a shared renderer. The returned function
releases it. If several scenes share a canvas, release it when leaving the
scene. Profile both bytes and calls on a representative route. Larger gaps
can raise bandwidth without improving frame time.

## Smaller light grids on WebGPU

If the game requires a native WebGPU device, the two light lookup tables
can use half as many bytes per entry.

```ts
const world = new VOXELIZE.World({ localLights: { compactGrid: true } });
```

Each light index and its fade weight fit in two bytes. Both textures
use `r16uint` storage, sampled as unsigned integers with the usual
shader. This affects the main grid and the overflow table. It preserves
the light budget, cell size, fades and shadows. At the default grid
dimensions a full upload of both tables drops from 648 to 324 KiB.
The compact path keeps a CPU copy of those 324 KiB and a pair of
one-bit-per-cell masks. When lights move, only tables whose final slots
or fade weights changed need another upload. After the first scene draw
the engine can write consecutive rows directly to a resident texture.
Each table falls back to one full refresh when more than half the rows
change, more than 16 runs change, or the texture is unavailable.
The same option writes the live beginning of the separate light and
flicker textures directly on WebGPU. This includes records that are still
fading and resets after the last flicker. Each occupied row costs 96 bytes
for the light and 16 bytes for flicker. A cold or incompatible texture
still receives a full upload through the renderer.

On a device where many small writes cost more than a little extra
bandwidth, try `compactGridGapRows: 2` alongside `compactGrid`. The default
is zero. Two runs separated by up to two clean rows can then share a
single write. All partial writes together still cover at most half the
table. One extra row costs 512 bytes in the main grid and 1,024 in the
overflow table.

Measure the queue time during movement on the target device. Leave the
option off (the default) if the renderer can fall back to WebGL.

### Keeping fixed lamps in the same texture rows

```ts
const world = new VOXELIZE.World({
  localLights: { compactGrid: true, stableLightRows: true },
});
```

As a camera passes between two lamps their selection scores can trade
places. By default the engine packs light records in score order, which
also changes the references in every grid cell reached by either lamp.
Enable `stableLightRows` at construction to keep surviving records in
place while they fit in the active part of the texture. New lights and
records displaced by a shrinking selection fill the gaps in score order.
Both compact layouts support this option. It adds a 255-byte rank table
and preserves selection, overflow tie breaks, shadows and fades.

Compare grid and overflow texture writes on the same moving path.
Record updates still run, and a scene where most lights move between
cells may see little benefit. The default is off.

### Reusing cells for fixed lights

```ts
const world = new VOXELIZE.World({
  localLights: { compactGrid: true, cacheStaticLightCells: true },
});
```

When a few moving sources keep refreshing an otherwise fixed set of
lamps, enable `cacheStaticLightCells` at construction. Both compact
layouts can reuse the cells and attenuation of a static point or spot
light while its clipped bounds and emission geometry stay unchanged.
Energy, rankings, shadow selection and fades still update. Capsules,
moving lights and sources reaching more than 64 cells use ordinary
binning. The cache holds up to 255 lights and uses at most 192 KiB
for cell data, plus keys and one byte per registry slot. It defaults
to off. Measure the light packing stage while travelling with the
expected mix of fixed and moving lights.

## Flying through meshed clouds

Enable `billows` for rolling banks with translucent edges. Give a flier a clear view by setting the distances, in world blocks, over which the nearest faces fade into view.

```ts title="Cumulus with room to fly"
import * as VOXELIZE from "@voxelize/core";

const world = new VOXELIZE.World({
  cloudsOptions: {
    billows: true,
    billowProfile: "cumulus",
    height: 12,
    dimensions: [6, 3, 6],
    billowFadeIn: [6, 42],
  },
});
```

In this example a face six blocks away or closer is invisible. Its opacity rises smoothly to the usual value at 42 blocks. More distant faces keep their voxel outlines. Both distances must be finite with `0 <= start < end`. The default range is `[0, 8]`. The setting changes two constants in the meshed billow material at construction. It leaves the worker mesh, the far fade and the separate volumetric renderer unchanged.

The default `billowProfile` is `"layered"`. Choose `"cumulus"` to grow a second crown that can overhang the first bank. Start with 12 or more cells of height. Lower `threshold` to fill gaps or lower `noiseScale` for broader banks. Set `flyThroughClouds` in `examples/client/src/main.ts` to try the example.

For cumulus the worker calls `cull` with `includeValues: "corners"`. Each vertex draws its opacity from the eight cells around it. A single full cell contributes a quarter, a flat surface contributes one. Keep a one-cell margin in `realMin` and `realMax` when splitting a field across meshes so both sides see the same neighbours. The mesh carries one float per vertex in either profile.

## Lighting a volumetric deck

Set the opacity of the thinnest voxel face and the sky colour in shadow without regenerating the noise field.

```ts title="Let distant peaks show through the edges"
import * as VOXELIZE from "@voxelize/core";

const world = new VOXELIZE.World();
world.setClassicCloudsEnabled(false);
world.setVolumetricClouds({ edgeOpacity: 0.5, shadowSkyMix: 0.6 });
```

`edgeOpacity` defaults to 0.8. Lower values let more light through before extinction fills a voxel face. More of the ray can stay visible through thin layers, so measure at grazing angles. Soft cloud ignores this option.

`shadowSkyMix` defaults to 0.12. Both styles use it to mix white (0) with the overhead sky hue (1) where direct sunlight falls away. Both controls clamp to 0–1. Pass `null` to `setVolumetricClouds` and enable classic clouds to return to the mesh.


## Glass Panes (experimental)

Glass panes are in no preset: a host opts in with `renderEffects: { glass: true }` (or `world.setRenderEffects({ glass: true })`). They are experimental work, compiled and tested but off unless asked for.

A see-through block draws as a flat blend of its texels unless the game declares it glass:

```ts title="Declare glass by name, before the registry loads"
world.setBlockGlass("Glass", {});
world.setBlockGlass("Stained Pane", { tint: 1, refraction: 0.8 });
```

While the blended layers accumulate ([order-independent transparency](./order-independent-transparency.md) is required), each face of a glass block seen from the front is a thin dielectric over the scene drawn before it:

- **Refraction**: what lies behind is read from the scene target (the one the accumulation already hands the water, so nothing is copied) where a slab of the glass one block thick would shift it. The shift shrinks with the distance behind the pane: far hills hardly move, a block just behind the glass moves by a third of itself at 45°. Whatever stands in front of the pane is never pulled into it.
- **Reflection**: the sky dome along the mirrored ray (the same dome the water mirrors), by Schlick's Fresnel: 4% head-on at an index of 1.5, all of it at a grazing angle. A face that sees no sky mirrors a dim share of it.
- **The sun**: a sharp highlight where the face mirrors the disc, gated by the cascades.
- **Colour**: a saturated texel filters the light through it by its hue (stained glass turns the scene behind it red); a pale texel (a frame line) keeps the alpha-blended look it always had.
- **Glass behind glass multiplies**: before the blended layers accumulate, the panes in view draw again into a per-pixel product of what each lets through (on the scene's depth, so a pane behind a wall counts for nothing), and every pane filters what lies behind it by that product. A yellow pane over a blue one shows green, as light through two filters does. Only frames with glass in view draw it.

The clear texels of a glass block (alpha-test holes in an ordinary see-through block) draw as panes too. Each pane takes a small weight among the blended layers in its pixel (`OIT_COVERING_ALPHA`): it covers the scene behind it, which it already holds, yet a frame line or a tinted pane behind it keeps its colour in the mix.

`GlassOptics` scales the physical defaults: `refraction` (share of the slab's shift), `ior`, `reflection`, `tint` (how far a coloured texel filters) and `highlight`. Changing them builds nothing; declaring a block glass after its materials compiled rebuilds them once.

### Depth (experimental)

With `renderEffects.glassDepth` (and `glass`) on, a glass block shows its depth: the tint deepens with the view's path through the block (Beer-Lambert: the face-on tint raised to the path length in blocks, so a side seen edge-on reads deeper than a face seen square), and every face mirrors a floor of sky plus a Fresnel rim toward grazing, so the faces of a glass cube catch different amounts of sky and read apart. It is a branch of the glass pane program, in no preset.

### Solid Glass: Ice (experimental)

A pane's opacity is its texel's alpha and its depth pass stops at its own block, so a pillar of ice two blocks deep draws as one thin tinted sheet, and through its clear faces every back face and inner edge of the solid shows: a hollow glass box. `GlassOptics.volume` makes a glass block a solid of its kind instead:

```ts title="Clear ice: tinted by its thickness, bubbles and cracks inside"
world.setBlockGlass("Ice", {
  ior: 1.31,
  smooth: 1, // one even colour, not its art's mottling block by block
  volume: 1, // a solid of glass (any value above 0)
  milk: 0, // clear: the path deepens its tint, never whitens it (1: milky ice)
  veins: 0.35, // fine cracks, world-space noise
  bubbles: 0.6, // sparse trapped bubbles, world-space noise
  glow: 0.3, // a soft glow toward grazing rims
});
```

- It draws only its front faces. Before the blended layers accumulate, the order-independent transparency draws the volumes' faces again into the alpha of the glass layer (the panes' transmittance, now half float): a face turned toward the camera adds the way from it to the scene, any other subtracts the way from it to the scene, so per pixel the alpha is the view's path through every solid of glass in front of the scene, including a run that ends against a wall, where the solid's face is culled (faces behind the scene are depth-tested out). The path is continuous across blocks: no block's own path is ever used while the pass draws.
- Beer-Lambert over that path: `exp(-volume * path)` of what lies behind comes through, the rest scatters as the face's own lit colour (so a lantern beside it lights it warm), on a hue that saturates within a block or two (scattered light carries no image of the straight path, so a pillar is one even colour, with no ridge where its path peaks). Its frosted surface scatters a share of the light through any face too (`GLASS.volumeSurfaceFrost`, 35%), so a thin rim or the wedge at a pillar's near corner reads milky rather than clear; the milkiness rises with the path from there, and a pillar reads solid.
- It is lit as a solid, not a surface: the light it scatters entered wherever it reached the solid, so its faces take no direction of their own. Clustered lights reach it by distance alone (a Lambert wrap of 1), the room fill takes no facing, it takes no face shade (a device that keeps an opaque cube's faces apart) and the sky's share and a lamp's ceiling weight of a side, whichever way a face looks; only the sun keeps its direction, half wrapped, so ice in daylight still has a lit top. Two faces of one pillar, or the facets of a skylight's column seen from under it, meet without a step of light; lit as surfaces, a lamp beside one face lit it three times its neighbour, and the corner read as an inner edge.
- `milk` (0..1, default 1) is the share of what the path takes that scatters (whitens) rather than absorbs: 1 is milky ice, thicker whiter; 0 is clear ice, whose path only deepens its tint and which keeps a faint frosted skin (`GLASS.volumeClearSkin`), stronger toward grazing (`volumeEdgeSkin`): a rim or a sheet's edge seen along it is a frosty highlight, not a sliver of whatever the thin wedge refracts. For ice that is solid and opaque, use an opaque block of its own.
- `veins` (0..1) adds fine cracks: the borders of a world-space Voronoi's cells (straight-edged fracture planes) in sparse patches, read halfway along the way in, which scatter a little more (ridges of a smooth noise drew a wavy web that read as a water caustic); `bubbles` (0..1) adds sparse specks of another world-space noise there (trapped bubbles): no per-block repeat. `glow` (0..1) brightens grazing rims.

In the order-independent mix a solid weighs by its opacity's odds (`frost / (1 - frost)`, up to `OIT_COVERING_WEIGHT_MAX`, 64, where a pane weighs at most 1): the mix knows no order, and weighed like a pane an opaque pillar let a third of the glass behind it show through.

A sheet of it on water is sealed at its lip (its underside covers the water under it, its side stands a full block down past the water's surface). The water draws in the pass that splits at its own surface and refracts the frame drawn before it, which lacks the ice standing above that surface; so while the pass splits, a refracted read must land on the water's own surface (the separating surface's depth), else the water shows what lies straight below. Without that, ripples bent the read across the waterline into the dark water under the ice, a sawtooth of dark gaps along the lip.

Every default is 0 (a pane, as before), and it draws only while `renderEffects.glass` is on. Faces between two blocks of one kind are culled as for any see-through block that is not standalone. The glass programs already sit at WebGPU's limit of 16 sampled textures, so the thickness rides in a texture they read anyway: a depth texture of its own made them 17, and nothing drew.

## Translucent Sun Shadows

With `translucentShadows` on, each near shadow cascade gets a second map at half its resolution: the depth of the nearest see-through caster and the light it lets through. See-through meshes draw into it with a fork of their own material that writes their texels' transmittance (a stained texel's filter, a frame line's grey, nothing through a solid texel). It is drawn with its cascade, so a still scene never redraws it. Casters multiply into it (`applyTransmittanceBlending`): sunlight through a yellow pane and then a blue one lands green, whichever is nearer, and the layer keeps the nearest caster's depth for receivers to compare with. Each face passes the square root of its texel's transmittance, so a block, crossed through two faces, filters once. The chunk shading multiplies the sun by it (`sunTransmittance`), a 2x2 box so a pane's edge is not a stair of texels. Past the near cascades, see-through blocks cast nothing, as before.

Bodies read the same layer: a creature, a character or the first-person arm standing in a stained window's pool takes the pool's colour on the share of it the sun lights (above its shade floor), its shadowed side keeps its own colour, and its shadow on the floor lies inside the pool, since the floor's sun is both shadowed and tinted.

The layer colours the **direct** sun only. Indoors (a chapel lit through its windows) that is nearly all the light on the floor and the pools read saturated; on an open floor outdoors the sky's light (voxel sky light, one untinted channel) is most of it, so the same glass lays a pastel pool, and near sunset, with the sun a few degrees up, a faint one. A stained texture's lead lattice is cast as drawn: dark nodes inside the coloured light.

## Lens Flare

`LensFlareEffect(camera)` adds what a lens adds around a bright light: a starburst (screen-aligned spikes), a glow, a faint chromatic halo, and ghosts along the line from the light through the frame's centre. A one-pixel pass a frame tests the scene's depth on a ring around the light (sky where nothing was drawn) and the frame's colour there: a cloud dims it, and a pane of stained glass in front of the sun (blended, so the depth still reads sky) tints the whole flare its hue. It is eased over `smoothing` seconds. With the light behind the camera or off the frame, that pass is skipped and the fragment is a branch on one uniform.

`world.getCelestialLight(lensFlare.light)` feeds it the disc the sky draws, its colour, and its beam: the direct share the weather lets through, squared daylight (the moon barely flares), faded out below the horizon.

## God Rays

`GodRaysEffect(camera)` draws crepuscular rays: shafts of the sun's light through gaps in what stands before it. A half-size pass keeps the open sky around the sun (where the scene drew nothing, in the frame's own colour there, so a cloud dims it); a second gathers that sky along the line toward the sun at each pixel, fading along the way. The composite adds the shafts in the light's colour, fed like the flare: `world.getCelestialLight(godRays.light)`. With the sun behind the camera or well off the frame both passes are skipped. `enabled` turns it off without a rebuild; `intensity`, `length`, `decay` and `coreRadius` shape it.

## Tone Map

`ToneMapEffect` belongs after the bloom (which reads the light before it is compressed) and before a grade. Its operators:

- `highlights`: unchanged up to `knee`, then a soft shoulder that reaches white only at infinity. A frame graded for a screen keeps its look; only light past white rolls off.
- `agx`, `aces`, `neutral`: three's AgX, ACES filmic and Khronos PBR Neutral curves.

The chunk shading already fits its light per fragment, so an 8-bit frame needs no tone map; a half-float one keeps the sun, its glints on glass and water, and emissive cores past white for the bloom and the shoulder.

With half-float buffers, build the bloom with `new BloomEffect({ ..., isHdr: true })`. A half-float frame keeps what an 8-bit one clamps on write: a NaN (a 0/0 upstream) or an infinite texel (light past half float's 65504) would go down the bloom's mip chain and come back up over every pixel, blacking out the frame. `isHdr` makes the bloom's input finite (`finiteColor`) and caps it at 64; off, the bloom builds exactly as before.

## Fixture Shadows (experimental, not effective yet)

A shadow-mapped light (`shadowPolicy: "shadowMap"`) starts its cube faces half a block out, so its own model never shades it. With `renderEffects.fixtureShadows` on, a light whose block profile sets `fixtureShadow: true` starts them at `FIXTURE_SHADOW_NEAR` (0.2 block) instead, and its lookups take eight more taps. The aim is a lantern shaded by its own frame: the ceiling over a floor lantern dark, a bar's shadow sharp by the lantern and wider with distance.

It does not get there yet; keep it off. On a lamp with a glowing core (0.34 x 0.28 block) under a roof and over a base, both flush on the core, and three variants (on the ground, on a post, hanging), the frame with the flag on matches the frame with it off. Two causes:

- **The anchor.** A light without a declared `offset` sits at the centroid of its block's emissive faces, and a dynamic-pattern block's faces join every variant's: this lamp's light sits at the mean of its three cores (0.47 up the block), on top of the ground lamp's roof and within 0.2 block of the hanging lamp's frame. Nothing of the fixture between the light and the room lies past the near plane.
- **Flush caps want an area light.** Anchored at its own core's centre, the roof's underside and the base's top are 0.14 block away and 0.22 wide each side: from that one point they cut cones of about 57 degrees. A cube shadow from the anchor would black out the ceiling over a floor lamp and the floor under a hanging one, which the real core's glowing sides still light; their real shadow is dark only near the cap's axis and soft far past the point light's edge, a penumbra set by the core's size against the cap's distance, not by a few shadow texels.

What remains: an anchor per dynamic-pattern variant, and an area-light penumbra for the light's own fixture. Until then a fixture that casts, anchors inside its core (a declared `offset`) and keeps its cap and bars well clear of the core is the only case the flag can shade, and none is measured.

```ts title="The flag and the profile field (experimental)"
world.localLights.setBlockProfile("Lantern", {
  shadowPolicy: "shadowMap",
  fixtureShadow: true,
});
world.setRenderEffects({ fixtureShadows: true });
```

## Why Block Light Bands

Block light is a flood fill: each voxel holds a level per channel (0-15) that drops by one per block from its source along any open path, and a face interpolates the levels at its corners. The level is therefore piecewise linear: its slope turns at every block edge and runs in diamonds around the source (a Manhattan distance), and the transfer curve maps each level to a fixed geometric step in brightness, so each block of falloff reads as a band. The local lights are the fix where they reach: a light the clustered system selects claims its fragments, the flood yields (`floodRemainder` falls to 0), and the pixel takes the analytic term (inverse-square, per pixel, shadowed by its cube map for `shadowMap` lights). The bands remain wherever no analytic light claims a fragment: past a light's range, past the selection caps, for lights folded into proxies with `analyticShare` under 1, in daylight's washed share (the sun hands it back to the flood), and on fluids.

## Coloured Torchlight

Block light is flooded per channel (red, green, blue, 0-15) on the server and again by the client's light workers. A block's `light_filter: [r, g, b]` (`BlockBuilder::light_filter`; `Block.lightFilter` on the client) takes that many levels off each channel as light enters it, on top of the usual step. A ruby pane `[0, 6, 6]` lets red through; amber `[0, 2, 8]` and azure `[8, 3, 0]` in a row leave green in either order: a level taken off is a factor of light let through, so filters multiply. Sunlight is a single channel and is never filtered (the translucent sun shadows above colour the sun). Both propagators apply the same step (`filtered_light_level`, `LightUtils.filteredLightLevel`), and a pane swapped for another colour relights like a fresh flood. Near a lamp its analytic light (the clustered per-pixel light) owns the light and casts no coloured shadow of its own, so it takes what the filter took from the flood there (`analyticFilterTint`: the flood's hue over the lamp's, per channel; 1 where nothing filtered it): the floor and a body in front of a ruby lantern cage are red, on the chunks and on entities alike.

## A World's Own Blocks

The server keeps one registry for all its worlds. A world that wants a block drawn differently declares overrides for itself before it is added:

```rust title="Ice you can see into, a glass wall that draws its panes, coloured torchlight"
world.set_block_overrides(vec![
    BlockOverride::new("Ice").see_through().light_attenuation(2),
    BlockOverride::new("Glass").connected_clear_interior(false),
    BlockOverride::new("Ruby Glass").light_filter([0, 6, 6]),
]);
```

The world meshes and lights with its changed copy, and its INIT carries the list (`blockOverrides`); the client applies it to copies of its registry entries before its materials and its mesh and light workers read them, so a local remesh matches the server's mesh. A host that preloads the registry (`world.preloadRegistry`) declares the same list first with `world.setBlockOverrides(list)`; a different list in the INIT is refused like another registry. Other worlds keep the blocks as registered.

A look that must not change what the server stores or lights for gameplay (ice you can see into, stained glass that colours the torchlight through it, in every world at a client's higher graphics settings) is a display override instead: `world.setDisplayBlockOverrides(list)` before the registry loads, the same fields. The server never applies it. The client's registry takes it after the world's own overrides, so its materials and its mesh and light workers draw and light the changed blocks; a chunk arrives lit the server's way, so its changed blocks, and those of the loaded chunks round it within the light's reach, are relit on arrival as if each had just turned from the server's block into the drawn one (`display-blocks.ts`). From then on the client's relight of every edit, its own and the server's, keeps that light. It needs the client to mesh every chunk (`clientOnlyMeshing`); a world drawn from the server's meshes keeps the server's blocks (the client warns).

Such a block can be drawn as glass (`setBlockGlass`), dimming the light or not: a see-through block that dims the light through it (`light_attenuation` above 0) is otherwise a cutout, but declared glass it keeps its own material and draws as a pane (no depth written; the sun's translucent layer casts its light). Let ice dim the light: undimmed, sunlight falls at full strength straight down any column of it, so an ice skylight floods the cave under it with daylight, and daylight washes out the analytic light of its lanterns. One that stands alone like leaves still draws with the shared cutouts, never as glass (the client warns). What a pane lets through is its texture's alpha: an opaque texture (ice's art usually is) draws solid even as glass, so give the world a translucent copy of it (`world.applyTextureGroup`), or make it a volume (above), whose path sets its opacity.

## Translucent Foliage (experimental)

With `renderEffects.foliage` (in no preset), leaves, plants and tufts let the sun through: seen against a low sun a canopy glows in its own colour, a forward lobe toward the eye plus a diffuse share for a face lit from behind, gated by the leaf's own cascade shadow. It is a program variant of the shared cutout materials, built when the flag first turns on; with it off they build exactly as before.

## Transparent Neighbours

Which faces two transparent blocks keep where they meet, on the server's mesher and the client's wasm remesh alike, inside a chunk and across a chunk border: a kind against itself draws nothing between them (a cutout mass keeps both faces within its standalone depth); two different double-sided see-through blocks keep one face, the lower id's (two coplanar faces would fight over one depth where their solid texels write it); a cutout mass keeps its face over a pane's; water keeps its window face against a pane (faded head-on by the water shader) and loses it to a solid that occludes fluid, such as ice; an opaque block keeps its face and hides the see-through face pressed to it.

## No Grid on Transparent Surfaces

Nothing in the engine's transparency is screen-door or dithered: blended surfaces accumulate order-independently. An authored pattern is drawn and cast as drawn: a checker of stained-glass blocks, or a stained glass texture's lead lattice, lays the same pattern in its coloured light on the floor. What must not show is a pattern the renderer makes on a surface meant to be continuous (water, ice, plain glass): a texture or a light step repeated per block or per texel. Each has an opt-in fix that builds and draws nothing while off:

| Pattern | Cause | Fix |
| --- | --- | --- |
| Mottling repeated block by block on ice, or on any glass meant to read as one sheet | the texture drawn texel for texel, every block alike | `GlassOptics.smooth: 1` (with `renderEffects.glass`): the pane and its coloured light take the texture's mean texel. Never on art whose pattern is the point (stained glass's lead lattice): that would erase it from the window and from its light |
| A mosaic on water | ripples, the Snell window, rain rings, Fresnel and the glint stepped per 1/16-block texel; the water texture repeated per block | `renderEffects.smoothWater` (in no preset): a fluid program that samples them at the fragment and draws the water's mean colour |
| Block-sized squares on water, ice or leaves where the light varies | see-through blocks are flat-lit (each face in its own voxel's light) | `BlockBuilder::smooth_light(true)` or a world's `BlockOverride::smooth_light`: light averaged at each corner |
| Glints repeated on every block of a joined glass wall | drawing a joined sheet's inside draws the texture's glints too | `ConnectedFrame::clear_texel` (or `BlockOverride::connected_clear_texel`): the clear inside drawn sampling one clear texel |

## Distant terrain without an ocean

By default the far layer draws a global sea at the server descriptor's
`waterSurface`. A sampler that supplies terrain everywhere, with only
local lakes and rivers, can omit the sea at construction.

```ts
import { World } from "@voxelize/core";

const world = new World({ farTerrainDistance: 384, farTerrainSea: false });
```

This skips the two sea and seabed meshes and the sea-depth raster.
The far layer meshes land all the way down, even below the nominal sea
level. Individual tiles can still carry water heights and regional
colours. The first tile with a water colour starts the colour map.
Loaded chunk water, the fog range and terrain shadows stay the same.

## Timing distant detail changes

By default a change in tile resolution dissolves over 450 milliseconds.
A fast turn can interrupt that dissolve. To swap tile sets in one frame,
use `new World({ farTerrainDistance: 384, farTerrainFadeMs: 0 })`.
Expect sharper steps in the distant silhouette. The option accepts any
finite nonnegative duration in milliseconds. It leaves the local mesh
coverage mask and the fog at the horizon alone.

If local sections can arrive before the tile that will cover their
column, use `new World({ farTerrainSyncVisibility: true })` alongside
the desired distance. With a camera, the renderer resolves distant
tiles before native visibility and builds the mask from the same
decision. A newly opaque tile can immediately cover a partially
loaded column until the remaining sections arrive. This moves distant
terrain before physics, so distant shadows use the previous sky
direction. With `reuseSectionVisibility: true` and frustum culling, the
first upload after a draw also inherits any visible tile over its column.
Extra renders between updates then show only the distant tile until the
camera and mask agree on the handoff. This includes GPU arena sections.
For client-only meshing with `streamCorridor.betweenFrames`, a long
pause can outlast the ordinary six-second grace while sections still
await upload. Synchronized visibility keeps a covering tile until all
local sections above the detail floor have had a first result, including
empty results. If a worker never returns a result the column may stay
coarse until recovery. The near guard still takes precedence.
The default keeps the existing order. A custom renderer can
pass its visibility callback as the third argument to
`FarTerrain.update` for the same ordering. It also runs with distance
zero so local rendering continues when the distant layer is disabled.

## Packing flat spans on distant floating land

For a server that sends long, flat stretches in `FarTerrainTile.sky`,
enable row merging when constructing the world.

```ts
import { World } from "@voxelize/core";

const world = new World({ farTerrainDistance: 384, farTerrainMergeSkyFaces: true });
```

The worker draws one top and one underside for each run along X of
matching top and bottom heights. Gaps, height changes and tile edges end
a run. A flat row of 32 cells takes two horizontal quads instead of 64.
Walls keep their original steps. Textures and cover patterns still use
world coordinates at the tile's cell scale.

This reduces vertex data for flat spans within the existing draw batches.
The worker starts with smaller scratch buffers and doubles them as needed.
On irregular floating land the extra comparisons and buffer growth may
outweigh the savings. The default is `false`, with a pair of horizontal
faces per occupied cell. Ground terrain is unaffected.

## Keeping detail on distant walls

A far terrain column normally repeats its block face once per sampling cell.
For an image that must hold its size as the cell spacing doubles, set
`farTerrainWallMaps` when constructing the world. Each entry overrides one
material class in the server's far terrain descriptor. It replaces the deep
part of a vertical face. The cap and upper strata still use their blocks.

```ts
import { World } from "@voxelize/core";

const rock = new Uint8Array(16 * 16 * 4);
for (let y = 0; y < 16; y++) {
  for (let x = 0; x < 16; x++) {
    const vein = y === 5 + (x >> 3) && x > 2 && x < 13;
    rock.set(vein ? [84, 229, 193, 180] : [61, 68, 81, 0], 4 * (16 * y + x));
  }
}
const world = new World({
  farTerrainDistance: 384,
  farTerrainWallMaps: { span: 24, maps: { 2: rock } },
});
```

The image runs bottom row first, 16 × 16 sRGB texels by default. Its fourth byte
controls self-lighting. At 0 the surface takes ambient light and shadows,
at 255 it keeps its own colour under any lighting. Fog still applies.
The mask does not cast light. The square repeats every `span` world
blocks on each axis (default 16), with its upper edge aligned to the
column top. The regular material array supplies mipmaps and filtering.

For a continuous horizontal pattern, add `tops: { 2: rock }` beside
`maps`. One square covers `span` blocks toward negative X and positive Z,
anchored at the world origin, even across different sample spacings.
The square replaces the material's upper face and flat covers. Fluids,
tree crowns and undersides keep their ordinary materials. Leave `maps`
empty to use horizontal art alone. Each distinct top Uint8Array costs
one layer regardless of `panels`. Reuse the same object across classes
to share a layer. Tops use one filtered sample in the existing draw.

For a longer vertical sequence, concatenate panels from the top of the
column downwards. Each panel still starts with its bottom row. With
`{ span: 24, panels: 2, maps: { 2: pair } }`, `pair` holds 2,048 bytes.
The first image covers depths 0 to 24, the second 24 to 48, then both
repeat. The surface blocks can obscure part of the first image. Every
mapped class uses the same panel count. Leave room in the array for
the original block faces plus one layer per panel per class, up to 256
layers in total. Each fragment samples just one layer. Omitting `panels`
keeps the original single image per class.

Choose `texelsPerSide: 32` for finer strokes within the same span.
With `{ span: 16, texelsPerSide: 32, panels: 2, maps: { 2: pair } }`
the wall carries two texels per block and repeats every 32 blocks
vertically. Supply 4,096 RGBA bytes per panel (8,192 bytes in `pair`).
This setting applies to all mapped classes. When a descriptor uses a
mapped class, the whole material array grows from 16 × 16 to 32 × 32
per layer, four times the base storage. Ordinary block faces keep
their original grid with one 2 × 2 square per texel. The shader samples
the same array once per wall fragment and builds its gradients from
world coordinates across panel and tile boundaries.

Omit the option to compile the original shader. Maps only affect material
descriptors and have no effect in a palette-only world. A class with no
map keeps its block face. Loaded voxels and collision are unchanged.

## Particle visibility

In `@voxelize/particles`, `ParticleConfig.cameraLayer` selects one Three.js
camera channel for the pool. It defaults to 0. To hide hints with name
tags, give them `cameraLayer: SCENE_OVERLAY_LAYER` and enable that layer
on your normal camera before prewarming. Disable the layer on a recording
camera. This works even for an effect already in flight. If you also set
`isBloomExempt`, reserve its extra channel for the bloom mask.
