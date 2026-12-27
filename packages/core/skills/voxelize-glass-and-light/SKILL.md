---
name: voxelize-glass-and-light
description: The lighting engine upgrade - make a Voxelize game's glass, sunlight and sky read like a shader pack (coloured light through glass, leaves and water; smooth light on see-through blocks; stained glass that tints torchlight; ice a world can make see-through; glass with depth) without costing frames at its default setting - glass blocks that refract the scene behind them, mirror the sky by Fresnel and filter it by their colour (World.setBlockGlass; experimental, in no preset), stained glass that colours the sun's light on the floor (translucent sun shadows), a lens flare on the sun, half-float frames with a tone map, and one low/medium/high/ultra graphics setting over all of it. Use when adding glass, stained glass or windows, coloured light through glass, a sun flare or starburst, HDR or tone mapping, or a graphics quality setting, or when glass looks flat, stained glass casts no coloured light, or a quality step costs frames.
library: "@voxelize/core"
library_version: "3.0.0"
sources:
  - server/world/config.rs
  - server/world/voxels/space/lighting.rs
  - examples/server/worlds/flat/mod.rs
  - docs/docs/wiki/blocks/chunk-meshing.md
  - packages/core/src/core/network/workers/decode-utils.ts
  - packages/core/src/core/world/world-options.ts
  - packages/core/src/core/world/sight-field.ts
  - docs/docs/wiki/rendering/sight-culling.md
  - packages/core/src/core/world/workers/mesh-transfer.ts
  - packages/core/src/core/world/stream-corridor.ts
  - packages/physics-engine/src/rigid-body.ts
  - packages/physics-engine/src/index.ts
  - docs/docs/tutorials/basics/10-player-control.md
  - packages/core/src/core/world/local-lights/clustering.ts
  - packages/core/src/core/world/local-lights/types.ts
  - packages/core/src/core/world/gpu-terrain-bucket.ts
  - packages/core/src/core/world/chunk-materials.ts
  - packages/core/src/core/world/order-independent-transparency.ts
  - packages/core/src/core/world/water-depth.ts
  - packages/core/src/core/world/clouds.ts
  - packages/core/src/core/world/render-effects.ts
  - packages/core/src/core/world/far-terrain.ts
  - packages/core/src/core/world/far-terrain-materials.ts
  - packages/core/src/core/world/far-terrain-mesh.ts
  - packages/core/src/core/world/far-terrain-tiles.ts
  - packages/core/src/core/world/shading/far-terrain.ts
  - packages/core/src/core/world/shading/glass.ts
  - packages/core/src/core/world/shading/shadows.ts
  - packages/core/src/core/world/csm-renderer.ts
  - packages/core/src/core/world/outer-shadows.ts
  - packages/core/src/core/world/oit-covering.ts
  - packages/core/src/core/world/block-overrides.ts
  - packages/core/src/core/world/shading/foliage.ts
  - packages/core/src/utils/light-utils.ts
  - packages/core/src/utils/uniform-uploads.ts
  - packages/core/src/core/world/index.ts
  - packages/postprocessing/src/effects/lens-flare.ts
  - packages/postprocessing/src/effects/tone-map.ts
  - packages/postprocessing/src/effects/bloom.ts
  - packages/postprocessing/src/quality.ts
  - examples/server/registry.rs
  - server/world/voxels/block/rules.rs
  - docs/docs/wiki/blocks/block-registry.md
  - examples/client/src/main.ts
  - examples/client/src/world.ts
  - docs/docs/wiki/rendering/glass-and-light.md
---

# The lighting engine upgrade in Voxelize: coloured light, glass and the lens

The lighting engine upgrade: coloured light through glass, leaves and water; smooth light on see-through blocks; torchlight tinted by stained glass; glass panes with refraction, Fresnel and depth; the lens (flare, god rays, tone map). Optional effects, grouped into one quality setting. Each costs nothing while it is off, and `low` draws exactly as the engine did before they existed: same passes, same buffers, uniform branches that are not taken. A game ships `low` as its default until it has measured the next step on the hardware its players use.

The worked version is `examples/client/src/main.ts` (`?graphics=low|medium|high|ultra`); the docs page is `docs/docs/wiki/rendering/glass-and-light.md`.

## One setting, two halves

The world's half is `renderEffects` (`WorldRenderEffects`); the frame's half comes from `@voxelize/postprocessing`.

```ts
import * as VOXELIZE from "@voxelize/core";
import {
  BloomEffect,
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
  orderIndependentTransparency: {
    ...VOXELIZE.defaultOrderIndependentTransparencyOptions,
    cullGpuWater: true,
    gpuSectionCullLimit: 64,
  },
  renderEffects: VOXELIZE.WORLD_QUALITY_PRESETS[quality],
});
// Experimental glass panes: only with renderEffects.glass (in no preset).
// world.setBlockGlass("Glass", {}); // by name, before the registry loads

const composer = new EffectComposer(renderer, post.hdr ? { frameBufferType: HalfFloatType } : {});
const bloom = new BloomEffect({ isHdr: post.hdr });
const lensFlare = post.lensFlare ? new LensFlareEffect(camera) : null;
const toneMap = post.toneMap ? new ToneMapEffect({ operator: post.toneMap }) : null;
composer.addPass(
  new EffectPass(bloom, ...(lensFlare ? [lensFlare] : []), ...(toneMap ? [toneMap] : []), grade),
);

// Each frame, before composer.render():
if (lensFlare) world.getCelestialLight(lensFlare.light);
```

| Quality | World | Frame |
| --- | --- | --- |
| `low` | as before | as before |
| `medium` | as before | lens flare |
| `high` | translucent sun shadows | lens flare, god rays, half-float buffers, `highlights` tone map |
| `ultra` | as `high` | as `high` |

`world.setRenderEffects(...)` switches the world's half at run time. No chunk program is rebuilt, but what then draws in a new way builds once (the glass buckets' blended layer, the caster forks on the first translucent-shadow cast), so apply it at a pause such as a settings screen. The frame's buffers are made with the composer: a new frame quality applies on the next join.

## Lighting fresh chunks on the server

If the generation profiler spends time in the light scan or flood, try
`WorldConfig::new().indexed_light_propagation(true).build()` as in
`examples/server/worlds/flat/mod.rs`. This borrows a full 3×3 window
of power-of-two chunks for the existing queues. The default is off.
Edges and other layouts retain the ordinary lookup. Compare scan and
flood on the same route with new chunks. This setting leaves edits alone.

## Batching opaque fixtures

For a static solid with a custom shader repeated across many sections,
pass `gpuOpaqueBlocks: ["Andesite"]` to `new World`. After registry load,
set the block's `world.customizeMaterial("Andesite", null, { hooks })`
before the first meshes arrive. See the working pair in
`examples/client/src/main.ts` and `examples/client/src/world.ts`.
Each named material costs its own GPU buffers and draws once per pass.
Check `world.regionArenaStats.buckets` by block id. Ordinary shared solids
already batch. Per-face, animated and displaced shaders keep their usual
path, and `regionArenas: null` disables batching entirely. With
`culling: "cpu"` in `regionArenas` the CPU picks the sections instead of a
compute pass, for phones; `gpuOpaqueBlocks` does nothing there.

## Warming a measured first draw

If profiling finds a graph build on a specific terrain bucket after
loading, call `await world.prepareSharedGpuTerrain(renderer, ["Glass"])`
before compiling the scene. Each eligible registered name warms the
real section bindings of that bucket. Keep this list short. The default
prepares shared buckets and one example per state to save memory.

## Grouping see-through atlas faces

For many small static atlas shapes, list the registered names in
`gpuStandaloneCutouts: ["Lattice", "Grille"]`. This optional list groups
non-shadow-casting, see-through `transparentStandalone` shapes in
`shared-standalone` when region arenas and order-independent transparency
are active. Look for fewer GPU buckets. Match the texel coverage within
the group to avoid an extra split pass. Set per-block shader and glass
overrides before meshing to keep them separate.

For static translucent finishes that write no depth, use
`gpuBlendedBlocks: ["Haze", "Mist"]` on the same world options. Defaults
to none. Use client meshing so live changes can rebuild occupied sections.
Check `world.regionArenaStats.buckets["shared-blended"]` and
compare draws and section counts through edits. Skip connected frames,
glass optics, custom materials, separate textures, moving surfaces,
shadow casters, plants, entities and fluids. Translucent shadows need
individual transmission and disable this group. Live overrides replace
affected sections via the mesh queue. Those members stay separate until
the next world load.

## Reuse terrain culls through camera sway

For tall, narrow sections where walls outside the frustum still cost
triangles, try `new World({ tightGpuTerrainBounds: true })`. It tests a
box around each rigid shared section for both the camera and shadows.
The default uses spheres. Fluids, wind-driven cutouts and per-block
shaders keep spheres. As in `examples/client/src/main.ts`, the main
camera's `gpuTerrainCullPadding` can still allow small translations.
Sample `world.countGpuTerrainTriangles(camera)` at the same views in
each mode. This walks the loaded sections so keep it outside gameplay.

When receiving many small surfaces from mesh workers costs frame time,
try `new World({ compactMeshTransfers: "paged" })` as in the example
client. The worker copies up to 32 KiB per geometry, grouping the small
surfaces of one section into pages of up to 64 KiB. Position-keyed
surfaces stay independent. If individual meshes keep too many pages
alive, use `true` for one buffer per small surface. Large surfaces and
the default (`false`) keep separate transfers per channel. Check the time
to finish a moving view as well as time in message handlers.

When small GPU section uploads dominate a moving view, try
`new World({ compactGpuTerrain: true })`. Fresh neighbours can share
a write per channel. Quantized sections without anchored sway measure
their bounds while merging. Keep the scratch geometry local to the
synchronous copy. Check both upload counts and relocation costs on
the first edit that grows a section. The default keeps spare room.

If source index uploads dominate, try `new World({ packGpuTerrainQuads: true })`
as in `examples/client/src/main.ts`. GPU terrain sections upload one
32-bit word per quad instead of six when every quad uses
`[0, 1, 2, 2, 1, 3]` or `[0, 1, 3, 3, 2, 0]` relative to its base vertex.
Other sections keep flat indices. Compare upload bytes and the cost of
decoding during the cull pass that packs visible indices. Pool capacity,
final draw indices and the indirect draw list stay unchanged. This defaults
off and works with or without `compactGpuTerrain`.

For rigid shared draws try `new World({ packGpuSectionIds: true })`.
The fourth component of each quantized position can hold a section
id when no vertex uses it for wind. This removes a four-byte attribute
and one upload per fresh range. Buckets above 65,536 slots, float
positions, wind and per-block materials keep separate ids. The option
defaults off and works with or without `compactGpuTerrain`. Compare
upload bytes during a flight and check the shadows after editing.

For GPU terrain, `new World({ gpuTerrainCullPadding: 0.125 })` lets small
translations reuse a view's section list. Choose a finite, nonnegative
margin in blocks. Zero keeps the default exact cull. The example client
uses one eighth of a block. Measure dispatches with the camera swaying
and check the extra triangles near the edges of the view. By default a
turn triggers a fresh cull. With padding, `reuseGpuTerrainTurns: true`
also permits small rotations when the previous planes still cover
the new view throughout the bucket. Check dispatches during slow
pans. Shadow cameras have their own `gpuTerrainShadowCullPadding`.

Edits and visibility changes invalidate the list by default. Try
`reuseGpuTerrainOffscreenUpdates: true` when streaming changes many
sections outside the view. A positive margin lets that camera keep its
list through changes beyond the original padded planes. Measure compute
dispatches during arrivals and turn back to check the new surfaces.

## Stream detail along a fast camera path

For a fixed registry and tall columns with sparse block lights and wide
colliders, try `new World({ indexedBlockScans: true })`. The decode worker
indexes their offsets together. Compare decode latency and main-thread
chunk and light work on the same route. The default is off. Dense columns,
synchronous packets and partial data can still scan locally. Player edits
and changing light profiles keep working.

For sparse display overrides, try `new World({ indexedDisplayScans: true })`.
It defaults to off and can share the worker pass with `indexedBlockScans`.
The display list only uses the remaining transfer budget. Keep writes in
chunk callbacks on world or chunk setters so an early edit can invalidate
the list before arrival relighting. Compare display relight and decode time
along the same route.

If full snapshots and edits arrive in order, use
`new World({ orderedChunkReloads: true })` to keep edits that arrive while
a replacement column waits for its frame. Each voxel snapshot must already
include earlier server writes. Mesh-only packets do not replace those
writes. This is independent of the worker index and defaults to off.

Dense groups of display filters need no option: on arrival a column reads
each affected edge voxel once, sharing its packed light across overlapping
filters. `batchDisplayRims` is deprecated and has no effect.

If light or edit traffic reaches past the loaded region, use
`new World({ deferUnloadedRemesh: true })` to queue work only for
sections with local voxel data. Arrival rebuilds the shared border.
The option defaults to off and requires client-side meshing. Loaded
columns still retry failed jobs.

For a world with far terrain, `streamCorridor: { minSpeed: 18, halfWidth: 3 }`
on `new World` concentrates new requests along the actual motion above
18 horizontal blocks per second. Workers prioritize first meshes at eye
and floor level up to two columns ahead. Increase the half width in chunks for
frequent turns. Use at least two. Measure loaded detail under the camera
while moving at top speed. Looking sideways can show the distant layer
until the rider slows. The default uses the full disc at every speed.
For client-side meshing, add `betweenFrames: true` inside the corridor
to spend remaining streaming time after long frames on decoded arrivals
and first meshes along the path. The latter can draw before their
neighbours arrive, then rebuild on arrival. It defaults to false.
Completed first meshes in the immediate 3×3 also use that allowance.
If a long frame changes columns and loses the travel heading, try
`aimOnArrival: true` with `betweenFrames` on client meshes. The first
batch keeps a three-column disc plus the forward view. Test a sudden
turn, a vertical view and the stationary fill on the following update.

With client meshes, use `openLeadAtSpeed: true` to let the first
meshes along a fast path start before pending neighbours arrive even
on short frames. Test a turn with a late packet at 8 ms cadence. Check
that no additional upload time is charged. Defaults to false.

For a whole-column handoff add `fullHeightRadius: 2` to cover a
four-block-wide body. With `betweenFrames` on long frames or
`openLeadAtSpeed` during sustained travel this lets first meshes at
every height under that body start while neighbours are pending. The
radius defaults to zero and is capped at half a chunk. Check for extra
border work and cross a seam at an angle to test all four columns.
Check that all levels arrive before the far layer steps aside and that
border rebuilds of complete columns keep the local geometry visible.

If attachments finish quickly but queue writes spike, try
`new World({ meshApplyBudgetBytes: 512 * 1024, preflightMeshUploads: true })`.
This checks the next section's decoded size before accepting it. The
first nonempty upload still lands. A result can wait for bytes once,
even across a border hold.
With `streamCorridor.prioritizeUploads`, fresh meshes in the travel lead
skip this check. Compare actual queue writes and look for slower distant
handoffs or delayed rebuilds. See `examples/client/src/main.ts`.

For a camera placed between ticks call `world.prefetchPosition(position)`
after moving it. Or set `prefetchExactMoves: true` inside the corridor
to do that automatically on `RigidControls.teleportToExact`. This takes
at most one batch of nine columns after a long frame. Verify that
`betweenFrames` and client-side meshing are both on.
Test a move where only the edge of the square crosses a seam, then a
retreat. Workers should follow the footprint while the network batch
stays available for the first centre crossing.
Set `maxContinuousSpeed` to a plausible upper speed in blocks per second
to keep a third column ahead during long steps. Add `smoothLongStrides: true`
if steering corrections swing distant requests across the path. This aims
new requests along two consecutive whole-column steps within that speed
while first meshes follow the latest step. Test a right-angle turn to
check that requests follow it immediately. With a drawn far layer,
`edgeWaitMs: 750` can avoid meshing the outer ring twice while the next
row loads. The wait is capped at one second and defaults to zero.
The corridor sets `world.farTerrain.options.deferIdleWork` to true.
This avoids scanning empty queues and repeats a request scan when the
plan changes or a retry is due. Tile fades and chunk coverage still
update each frame. Without a corridor the option defaults to false.
The corridor also enables `mergeUploadRanges` for GPU terrain buckets,
combining overlapping and adjacent edits before upload. To assess it
compare both WebGPU write counts and bytes during streaming. Edits to
nearby visibility flags and reveal values can trade a few extra bytes
for fewer writes.
See the example client and the glass and light page.

For a fast physics body, terrain may still be loading when a long frame
arrives. `controls.body.constrainVelocity = (body, dt) => { ... }` lets
you limit the step after drag and before the collision sweep. Project
the hull using `body.velocity` and the actual `dt` in seconds. Check
`world.farTerrain.isHeld(cx, cz, "upcoming")` for a chunk whose local
meshes will be hidden by a far tile in the next draw. The two-argument
form reports the last completed coverage during physics. Reduce
the component heading into missing terrain in place and keep motion
parallel to the boundary. Handle zero duration. Restore the previous
hook when dismounting. It defaults to `undefined`. The Player Control
tutorial shows a horizontal travel limit.

## Diffuse nights

Use `new World({ moonShadows: false })` to let the directional cascades
sleep at night. By default the moon casts shadows. Check the same wall
behind a stained pane at noon, midnight and after dawn. The pane should
cast colour again after sunrise. Local lamps keep their own shadows.
An explicit warmup still exercises the depth programs.

## Share distant directional shadow draws during continuous movement

For a fast camera, try `new World({ outerShadowRefresh: [{ intervalMs: 32, maxTravel: 1.5 }, { intervalMs: 72, maxTravel: 4 }] })`.
The first entry controls the second map. Either time or travel since its last
draw makes a pending map eligible. Oldest eligible goes first. Check
cascade draw counts during a long pan and inspect moving shadows at the
first split. Reduce the interval if a silhouette lags. Omit for the default
schedule. The nearest map keeps its usual rate.

On a busy frame, try
`world.renderShadowMaps(renderer, entities, instancePools, { outerShadowSlackMs: 8 })`.
This adds up to 8 ms to each configured interval for this call only. The cap is
one extra interval per map, measured from the last actual draw. Travel limits,
explicit invalidations and forced draws bypass the wait. Omit for zero slack.
See `examples/client/src/main.ts` for a choice based on elapsed frame time.

To absorb a short spike on a fast display, try passing
`nearShadowGrace: { intervalMs: 12, maxTravel: 0.4 }` to
`renderShadowMaps` on that call. Only an isolated nearest update may
wait, at most once, while both limits hold since the previous draw.
The map and fit stay paired. Forced frames, explicit invalidations and
eligible outer passes bypass it. Omit for the normal rate. Watch nearby
moving shadows for a one-frame lag. Use positive finite limits.

## Skip zero-share block handles

Set `localLights: { skipZeroShareBlocks: true }` when large numbers of
emitters have block profiles with `analyticShare: 0`. The scanner retains
the section for future profile changes and omits the unused handles.
This reduces the registered total. Verify both edits and a profile switch
back to a positive share. Voxel lighting remains active. Off by default.

## Reduce uniform writes on WebGPU

When a frame issues many tiny uniform uploads, try
`world.onDispose(coalesceUniformUploads(renderer, { maxGapBytes: 32 }))`
from `@voxelize/core`. Compare both the number and size of queue writes.
This opt-in lets each write span short gaps in the CPU copy of a node
uniform group. The limit defaults to 16 bytes per gap. Releasing the
request restores the previous behaviour on a shared renderer.

## Reduce WebGPU light table uploads

For native WebGPU, set `localLights: { compactGrid: true }` on the world
to store each packed light row and weight in two bytes. This halves the
grid and overflow textures without changing the shader or quality tier.
A CPU copy lets the renderer skip unchanged tables as lights move. After
the first draw, small edits update only the affected rows.
When moving past many fixed lamps, try
`localLights: { compactGrid: true, stableLightRows: true }`. Surviving
lights keep their texture rows when possible, so rank changes alone
can leave both tables untouched. Compare upload bytes and queue calls
along the same route. The default is off.
Keep the default 32-bit tables for a WebGL fallback. See the example
client and the glass and light page.

## Warm chunk shaders for the current view

Call `world.compilePasses(composer.sceneTarget, renderer, camera)` with
the view used by `world.renderFrame`. If `passes.blended?.coversBlendedChunks`
and `passes.isBlended(material)` are both true, a chunk stand-in only needs
the accumulation color pass. Keep the main color pass for any other view
that draws that material. Warm the depth and shadow draws separately.
The demo's `window.__bench__.chunkWarmupPasses()` lists both color passes
by bucket. Compare it with `?transparency=sorted`.

## Draw a mirror or a screen

A second view of the world is one more `world.renderFrame(renderer, lens,
view)` before `composer.render()`. Give `view` a `DepthTexture` and the
type and colour space of `composer.sceneTarget`: it then draws with the
pipelines the main view has built. Each target keeps its own blended layers,
depth copy, water refraction and cloud march from frame to frame. A new size
makes them all anew, so resize a view when it needs it, not every frame.
Dispose the target when the view is gone. Add
`lens.layers.enable(OUT_OF_SIGHT_LAYER)` when the world culls by sight. See
the order-independent transparency page.

## Skip empty water passes

For worlds with long views away from water, set `cullGpuWater: true` in
`orderIndependentTransparency` as above. Each frame the CPU checks each
fluid bucket up to its first visible section. When no water is in view the
engine skips the water depth and exit passes and blends the layers once.
The default is off. Compare frame times both facing and looking away from
the water. This checks the frustum and section visibility, so a pool fully
hidden behind a wall can still cost a pass.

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

## Draw foliage and glass once on a phone

With the sorted pipeline (`orderIndependentTransparency: null`) set
`singlePassSeeThrough: true`. Every see-through section otherwise draws
twice, back faces and then front faces. Cutouts write depth and blended
quads are sorted, so one pass shows the same picture with half the draws.
Water keeps its sides. Compare `renderer.info.render.drawCalls` in a view
full of plants. The demo sets it; open it with `?transparency=sorted`.

## Pack the terrain on a phone

With `culling: "cpu"` the sections that share a material lie in a few big
pages, with no compute pass and no indirect draw. A page binds its material
and buffers once, which is what a phone spends its frame on:

```ts
regionArenas: {
  culling: "cpu",
  regionSizeInChunks: 32,
  pageVertexCapacity: 65_535, // more doubles the size of its indices
  firstPageVertexCapacity: 1 << 14, // pages double from here
  slotSlack: 1.1,
  indexPerVertexRatio: 1.5,
},
```

Nested options are not merged with the defaults, so give all of them. Set
`outerShadowRefresh` too, or a walk redraws the far sun maps on every step.
The demo does all of it with `?terrain=packed`. Count objects while walking,
not only while standing.

## Leave out what walls hide on a phone

A building with open doors is drawn whole from every room, because air
leads everywhere. Set `isCullingChunksBySight: true` with
`regionArenas: null`, or packed as above, and only what can be seen from the
camera's block is drawn, whichever way it looks. A worker finds that out;
until it has, everything is drawn. Shadows keep every section. The server's world needs
`client_only_meshing(true)`. Call `world.cullBySight(object, min, max)` each
frame for a character or machine of your own, and pass
`isInSight: (min, max) => world.isBoxInSight(min, max)` to `Entities` so that
hidden animals are posed less often. A second camera needs
`camera.layers.enable(OUT_OF_SIGHT_LAYER)`. The demo turns it on with
`?culling=sight`. Compare draw calls from inside a closed room; open ground
hides little.

## Flying through meshed clouds

Set `flyThroughClouds` to true in `examples/client/src/main.ts` to try `cloudsOptions: { billows: true, billowProfile: "cumulus", height: 12, dimensions: [6, 3, 6], billowFadeIn: [6, 42] }` at world creation. Fly into the bank and look across a distant ridge. The nearest faces disappear within six blocks of the camera, with normal opacity from 42 blocks out. Widen that range if faces fill the view. The default is `[0, 8]`. Both distances must be finite, with `0 <= start < end`. The volumetric deck uses its own lighting and fade.

Compare the overlapping crowns with the default `billowProfile: "layered"`. Cumulus uses the cull worker’s `includeValues: "corners"` to thin exposed tips. Check a cell boundary at grazing incidence. A one-cell margin lets neighbouring workers agree on the surface weights. Leave `billows` off for the original noise deck.

For the volume, try `world.setVolumetricClouds({ edgeOpacity: 0.5, shadowSkyMix: 0.6 })` with classic clouds disabled. Look past a thin voxel edge at a distant object, then fly under a bank. Use the default 0.8 and 0.12 for comparison. Profile the grazing view since the ray can travel further through thinner edges. Soft uses only the shadow control.

## Glass (experimental)

Glass panes are in no preset: opt in with `renderEffects: { glass: true }`. They are experimental, compiled and tested, and off unless a host asks for them; nothing below happens without the flag.

`world.setBlockGlass(name, optics)` makes a see-through block glass. It needs the order-independent accumulation (`orderIndependentTransparency`); with the sorted pipeline nothing changes. While `renderEffects.glass` is on, each glass face seen from the front:

- refracts the scene behind it as a voxel-thick slab would (read from the scene target the water already uses, so nothing is copied), less for what lies far behind;
- mirrors the sky dome by Schlick's Fresnel (4% head-on, all of it at grazing angles) and catches the sun as a sharp highlight;
- filters what lies behind it by the hue of a saturated texel (stained glass turns the scene behind it red); pale texels (frame lines) keep the alpha-blended look;
- multiplies with the glass behind or in front of it: a yellow pane over a blue one shows green (a per-pixel product of the panes in view, drawn only while glass is in view).

`GlassOptics` scales the physical defaults (`DEFAULT_GLASS_OPTICS`): `refraction`, `ior`, `reflection`, `tint`, `highlight`. Changing optics later builds nothing.

Pitfalls:

- A block that is not drawn see-through is left as it is, with a console warning naming it.
- A connected block (`connected_frame` with `clear_interior` on the server) has no face inside its frame where blocks join: there is nothing there to refract or mirror. Give a window that should read as glass a full face.
- WebGPU allows 16 sampled textures per fragment stage. See-through chunk programs sit at 13 and glass ones at 16 (measured: one more made them 17, "exceeds the maximum per-stage limit", and nothing glass drew); a texture added to the glass shading breaks them with only a console GPU validation error. Put new per-pixel data in a texture they read already (the volumes' thickness rides in the glass layer's alpha).

## Angled panels

See `angled_panel` in `examples/server/registry.rs` and the angled collision section of `docs/docs/wiki/blocks/block-registry.md`. Give the matching dynamic part a `collision_slab` with local XZ endpoints, perpendicular half-width and vertical bounds. Both movement engines slide the body along its face. Keep the part’s ordinary boxes for picking and side-mounted placements. Align endpoints across cells and make the face flush with any supports. Test with two rows so a walker cannot simply step over the panel.

For a landing check, read `world.collisionBoxesForSweep(vx, vy, vz)` and test `box.intersectsFootprint(x, z, halfWidth, halfDepth)` before using `box.maxY`. Include the adjacent cells for overhanging parts. The next query reuses the boxes. For server clearance use `Physics::visit_solid_tops(space, registry, &probe, |top| ...)`.

## Solid glass: ice (experimental)

`GlassOptics.volume` (with `glass` on) makes a glass block a solid, not a pane: `setBlockGlass("Ice", { ior: 1.31, smooth: 1, volume: 1, milk: 0, veins: 0.35, bubbles: 0.6, glow: 0.3 })` (clear ice; `milk` 1, the default, is milky ice that whitens with thickness). It draws only its front faces (no back faces or inner edges showing through); before the blended layers its faces are redrawn into the glass layer's alpha (a face toward the camera adding its way to the scene, others subtracting theirs), so each pixel reads the view's path through the whole solid, also where it ends against a wall, and Beer-Lambert over it sets how much of what lies behind shows (`exp(-volume * path)`), the rest scattered as the face's own lit colour: a thin edge clear, a pillar milky. It is lit as a solid, not a surface (lamps by distance alone, no face shade, the sky's share of a side; only the sun keeps its direction, half wrapped), so a pillar's faces meet without a step of light at the corner. `veins` adds faint world-space noise cracks inside and `bubbles` sparse trapped bubbles (no per-block repeat), `glow` a rim glow. All default 0 but `milk` (1). Let the block dim the light too (`light_attenuation`): undimmed ice skylights flood a cave with daylight, which washes out its lanterns.

## Glass depth (experimental)

`renderEffects.glassDepth` (with `glass`; in no preset) gives glass panes their depth: the tint deepens with the view's path through the block (Beer-Lambert from a ray-box exit: face-on keeps the tint, a side seen edge-on reads deeper), and every face mirrors a floor of sky plus a Fresnel rim toward grazing, so a glass cube's faces read apart. A branch of the glass pane program: off, nothing changes.

## Fixture shadows (experimental, not effective yet)

`renderEffects.fixtureShadows` (in no preset) with `fixtureShadow: true` on a shadow-mapped light's block profile starts that light's cube faces at `FIXTURE_SHADOW_NEAR` (0.2 block) instead of half a block out and adds eight shadow taps, so its own cap and bars could shade it. It does not yet: measured on a lamp whose roof and base sit flush on its glowing core, the frame with the flag on matches the frame with it off. A light without a declared `offset` anchors at the centroid of its block's emissive faces, which for a dynamic-pattern block joins every variant's (the lamp's light sits on top of its ground variant's roof), and flush caps cut ~57 degree cones from one point: a point shadow would black out what the core's glowing sides still light. It needs a per-variant anchor and an area-light penumbra. Do not turn it on for a game; do not promise it in a changelog.

## Translucent sun shadows

With `renderEffects.translucentShadows`, see-through meshes in the two near cascades draw into a half-resolution layer: the light their texels let through (a stained texel's colour, a frame line's grey) and their depth. Casters multiply into it, so light through a yellow pane and a blue one lands green, and lit fragments multiply the sun by it: a ruby pane lays a pink pool on the floor and clear glass casts its frame lines. Bodies (creatures, characters, the arm) read it too: one standing in the pool turns its colour where the sun lights it, its shadow stays inside the pool. The layer redraws only with its cascade (a still scene keeps it), but that redraw is real work while the sun or camera moves: keep it at `high` unless measured.

## Lens flare

`new LensFlareEffect(camera)` adds a starburst, glow, chromatic halo and ghosts around the sun, faded by a one-pixel visibility pass (depth on a ring around the light; the frame's colour there, so a cloud dims it and a stained pane in front of the sun tints it). Feed it every frame with `world.getCelestialLight(lensFlare.light)`: the sky's disc, its colour, and a beam that follows the weather, daylight and the horizon. With the sun behind the camera or off the frame it skips its pass and is one uniform branch. `lensFlare.enabled = false` turns it off without a rebuild. It builds its pipeline in the first frame drawn, so warm the composer during load.

## God rays

`new GodRaysEffect(camera)` adds shafts of sunlight through gaps in trees, terrain and clouds: two half-size passes (the open sky around the sun, then a gather toward it) while the sun is near the view, nothing otherwise. Feed it like the flare, `world.getCelestialLight(godRays.light)`, and put it before the flare in the pass.

## Half-float frame and tone map

`EffectComposer`'s `frameBufferType: HalfFloatType` keeps light past white for the bloom and the tone map (twice the frame's bandwidth). Build the bloom with `isHdr: true` (`BloomOptions`): a NaN or an infinite texel otherwise spreads through its mip chain and blacks out the frame. Put `ToneMapEffect` after the bloom and before a grade. Its operators (`ToneMapOperator`): `highlights`, the one the presets pick, is the identity up to a 0.9 knee with a soft shoulder above, so a look graded for 8 bits is unchanged; `agx`, `aces` and `neutral` are three's curves.

## Coloured torchlight through stained glass (light filters)

Torchlight is voxel light: red, green and blue levels flooded per voxel on the server and again by the client's light workers. A block's `light_filter: [r, g, b]` (`BlockBuilder::light_filter`, client `Block.lightFilter`) takes that many levels off each channel as the light enters it, on top of the usual step. A ruby pane `[0, 6, 6]` passes red; amber `[0, 2, 8]` then azure `[8, 3, 0]` leave green in either order (levels taken off add, so filters multiply). Sunlight is one channel and is never filtered (the translucent sun shadows colour the sun). It costs no frame: it runs where light already floods, per edit. Declaring filters changes how a world is lit at every quality, so ship it as its own change with before/after stills.

## A world's own blocks (block overrides)

One server, one registry: a world that wants a block drawn another way declares `World::set_block_overrides(vec![BlockOverride::new("Ice").see_through(), ...])` before the server adds it. Its copy of the registry is changed (meshing, lighting, the mesher's copy), its INIT carries the list (`blockOverrides`), and the client applies the same list to its copy before materials and workers read a block, so a local remesh agrees with the server's mesh. Fields: `is_see_through`, `is_opaque`, `is_transparent`, `transparent_standalone`, `light_attenuation`, `light_filter`, `occludes_fluid`, `connected_clear_interior` (`false` draws a joined glass wall's panes, so the glass shader has a surface there). Other worlds keep the blocks as registered.

- A host that preloads the registry (`preloadRegistry`) declares the same list first with `world.setBlockOverrides(list)`; a preloaded registry whose list differs from the INIT's is refused like another registry (`world-definition-changed`).
- A look the server must not apply (gameplay reads the server's light) is a display override: `world.setDisplayBlockOverrides(list)` before the registry loads, client-side only. The client's registry takes it after the world's list; each chunk arrives lit the server's way and its changed blocks (and the loaded neighbours' within light reach) are relit on arrival as if just turned from the server's block into the drawn one (`display-blocks.ts`; `light-seams.test.ts` checks the result equals the drawn world lit from scratch). Needs `clientOnlyMeshing`.
- An ice block made see-through draws its translucent texels blended; declare it glass too (`setBlockGlass("Ice", { ior: 1.31, volume: 2.2 })`) for refraction, Fresnel and a solid's milkiness. It may dim the light (`light_attenuation` above 0): declared glass it keeps its own material and draws as a pane. Only `transparent_standalone` blocks draw with the shared cutouts whatever they are declared (the client warns: `draws with the shared cutouts`). A pane's texture alpha is what it lets through: opaque art (alpha 1 everywhere, as ice usually is) draws solid even as a pane; apply a translucent copy (`world.applyTextureGroup`), or declare it a volume.

## Translucent foliage (experimental)

`renderEffects: { foliage: true }` (in no preset) gives the shared cutout materials (leaves, plants, tufts) a program of their own that lets the sun through: seen against a low sun, a canopy glows in its own colour, gated by the leaf's cascade shadow and the translucent sun tint. Off, the cutouts build exactly as before (no new program key); switching it on builds that one program once.

## No grid on transparent surfaces

Three things draw a block-sized or texel-sized pattern on a transparent surface; each has an opt-in fix that costs nothing while off:

- **Authored patterns stay.** A checker of stained-glass blocks, or a stained texture's lead lattice, is art: it is drawn and cast as drawn (its coloured light lays the same pattern on the floor). Only a pattern the renderer makes on a surface meant to be continuous (water, ice, plain glass) is a defect.
- **A texture's mottling repeated block by block on a surface meant to be continuous** (ice): declare the glass smooth, `setBlockGlass("Ice", { smooth: 1 })` (needs `renderEffects.glass`). The pane, and the light it lets through, take the texture's mean texel (`meanGlassTexel`: its translucent texels' colour in linear light, every kept texel's opacity). Never on stained glass whose lead lattice is the point: smooth erases it from the window and from its light.
- **Water shaded per 1/16-block texel** (the ripples, the Snell window, rain rings, stepped Fresnel and glint) and its texture repeated per block: `renderEffects.smoothWater` (in no preset) builds a fluid program that samples all of it at the fragment and draws the water's mean colour.
- **Flat light**: a see-through block's faces take its own voxel's light, so where light varies a lake or a canopy shows as squares. `BlockBuilder::smooth_light(true)` (or a world's `BlockOverride::smooth_light`) averages the light at each corner instead.

A joined glass sheet with a clear interior draws nothing inside its outline; name a clear texel of its texture (`ConnectedFrame::clear_texel`, or `BlockOverride::connected_clear_texel`) and the inside is drawn as quads sampling only that texel: the same look, a surface for the glass panes, no glint repeated.

## Which faces a pair of transparent blocks keeps

Pinned on both meshers (`crates/mesher/src/mesher/transparency_tests.rs`, `workers/transparency-parity.test.ts`), inside a chunk and across a border: a kind against itself draws nothing between (a cutout mass keeps both faces within its depth); two different double-sided see-through blocks keep exactly one face, the lower id's; a cutout mass keeps its face over a pane's; water keeps its window face against a pane and loses it to a solid that occludes fluid; an opaque neighbour keeps its face and hides the see-through one.

## Proving it

- Measure before you ship a default: frame time and GPU frame time at the game's default quality, the same scene, camera and render radius, with and without the change. A default that costs frames is a regression, whatever it looks like.
- Look at it in the running game at golden hour: a stained pane's light on a pale floor, the sun through glass and over water, the sun in view for the flare, and once with the effects off (`world.setRenderEffects(VOXELIZE.WORLD_QUALITY_PRESETS.low)`) from the same pose.

### Distant terrain with inland water only

Use `new World({ farTerrainDistance: 384, farTerrainSea: false })` when
the sampler supplies the ground everywhere, including beneath lakes.
This omits the global sea plane, seabed and sea-depth updates. A tile's
water heights and regional colours still work. Omit the option for a
world with an ocean. See `examples/client/src/main.ts`.

### Switching distant tile detail

Use `new World({ farTerrainDistance: 384, farTerrainFadeMs: 0 })` if the
viewer can cross several detail boundaries during a single dissolve.
Each complete replacement then appears in one frame. Watch a distant
ridge during a turn. If a step in its silhouette is too abrupt, try
180 ms or omit the option for the default 450 ms. See
`examples/client/src/main.ts`.

### Flat spans on distant floating land

Use `new World({ farTerrainDistance: 384, farTerrainMergeSkyFaces: true })`
for a sampler that supplies long rows of equal `sky` top and bottom pairs.
The worker emits a top and underside per matching row segment. Walls,
texel scale and lighting stay the same. Leave this off (the default) for
heavily fragmented surfaces where little can merge and scratch buffers
may need to grow. See `examples/client/src/main.ts`.

### A luminous pattern beyond loaded chunks

Use `farTerrainWallMaps` on `new World` if a material's deep wall should
carry an image at constant world scale across far terrain levels. Supply
`{ span: 24, maps: { 2: pixels } }` to repeat every 24 blocks on material
class 2. By default `pixels` is a 16 × 16 RGBA8 Uint8Array, bottom row first. Alpha
is a self-lighting mask. Avoid tiny isolated highlights. Use contiguous
bands and let the texture array handle mipmaps. For a longer vertical
repeat, set `panels: 2` and concatenate two panels per class, top panel
first. Count one array layer per panel and include all the block faces
when checking the 256-layer limit.

For a world-aligned upper face use `{ maps: {}, tops: { 2: pixels } }`.
It replaces the flat covers on solid ground and follows the same scale
and light mask. Provide one square per top even with multiple wall panels.
Share the same Uint8Array between top classes to pay for one layer.

For two texels per block, use `{ span: 16, texelsPerSide: 32, panels: 2, maps: { 2: pair } }`.
Supply 4,096 bytes per panel (8,192 bytes in `pair`). Each mapped class uses
the same resolution. This quadruples the shared array's base storage and
keeps one sample per wall fragment. Omit `farTerrainWallMaps` for plain
block faces. See the mineral vein example in `examples/client/src/main.ts`
and the glass and light page for the server descriptor prerequisite.
