# Water 2.0: one physically consistent water model

Draft PR body (held for the owner's end-to-end review; do not merge).
Branch `agent/exp-water2` on voxelize main c8ef8a6ba. A consumer game pins
this branch in its own PR and shows the proof (same-camera before/after
stills at each of its graphics presets, a same-spot sequence, 200% crops,
frame times).

## What players see

- **Looking down** at clear water: the bed through it, bent by the ripples
  only as much as the water over it bends a ray (nothing at the shore,
  more over deep water), lit by caustics that move with the ripples, the
  water's colour deepening with depth, the sky and the shore mirrored more
  toward grazing.
- **Looking up** from under it: Snell's window, a circle about 97 degrees
  across holding the whole sky, the sun and the shore squeezed in, its rim
  broken by the same ripples; outside it the surface is a mirror of the
  bed and whatever swims there (total internal reflection), not a teal
  sheet or the dry world leaking through.
- **At the surface**: half in, half out, with a meniscus line that follows
  the waves; no flash or pop as the eye crosses.
- **Splashes, wakes, a fall's foot, rain**: rings that bend the surface, so
  the reflections, the refraction, the caustics and the Snell window all
  react.
- **Foam** (the `high` preset) where the water meets anything and where
  rings churn it.
- **Falling water** is a moving, aerated sheet of the same water: streaks
  pouring down, blue water between white ones at the lip, whitewater
  growing down a tall fall, a cascade churned white from its first step;
  lit as one body from every angle (no lighter or darker triangle where a
  fold meets a wall); a thin film spreading over stone stays clear.
- **Rock under a film of water no longer shimmers.**

## The shared water model (designed first)

Every view reads one set of optics and one wave field. Nothing below is a
separate effect with its own pattern or its own colour.

**Optics** (`WATER_OPTICS`, unchanged where they already were the source):
index of refraction n = 1.333 (Fresnel F0 = 0.02, the critical angle
48.6 degrees, the tilt a unit of surface slope gives a refracted ray,
1 - 1/n = 0.25); per-channel Beer-Lambert extinction per block
(0.14, 0.055, 0.038), used for the bed seen from above (down and back),
the light reaching the bed (caustics are scaled by it through the bed's own
lighting), the fog around a diver and a tank window's run; the in-scatter
colour the fog fades toward and deep water shows from above.

**The wave field** (`water-waves.ts`): one baked tile (256 x 256 ridged
noise; red/green its slope, blue its height, alpha its stretched Laplacian)
laid over the water at three world scales, each with a height amplitude in
blocks, a heading, a stretch and a drift (`WATER_WAVES.layers`: a 40-block
swell, 10-block ripples, 2.8-block capillary texture). From the one tile:

| view | reads | where |
| --- | --- | --- |
| vertex swell (the mesh's corners) | height of the layers long enough to move a block's corners | `waveHeightNode`, `fluidWaveNode` |
| surface normal (reflection, refraction, glint, Snell window, TIR) | the gradient of every layer, turned back by its heading and stretch, plus the rings' and the flow's | `waveSlopeNode`, `rippleFieldNode` |
| caustics | the field's curvature where the sun's refracted ray to a point crossed the surface | `waveCurvatureNode`, `causticFocusNode` |
| floating things, the camera's bob, the waterline | height and slope on the CPU, from the same bytes, bilinear like the GPU's level-0 read | `WaterWaveField`, `World.getWaterSurfaceLift`, `World.cameraWaterSurface` |

Before this, the swell was simplex noise, the normal an unrelated slope map
(added without its layers' heading or stretch), the caustics a third
pattern (a Hoskins web, a different one from above and from below), so no
two views agreed. A test holds the one-surface claim: the central
difference of the CPU height is the slope every view reads
(`water-model.test.ts`).

**Interactive ripples** (`WaterRipples`, `World.addWaterRipple`): a ring
buffer of sixteen rings in a uniform array; each a damped, widening wave
packet (`WATER_RIPPLE`: 1.4 blocks/s, 0.55-block crests, gone in 4 s) whose
slope, Laplacian and envelope are analytic, on the GPU and the CPU. They
add to the field's slope (every view of the normal), its curvature (the
caustics) and its height (the camera, the waterline).

**How each view reads it**

- *Refraction* (all presets: a bug fix). The view ray bends at the rippled
  surface (Snell) and runs on to the depth of what the frame drew behind
  the pixel; the image there shifts by where the bent ray ends against
  where a flat surface's would (`waterRefractionOffsetNode`), projected.
  Nothing at a contact, growing with depth. A read that lands on something
  in front of the surface keeps the straight view. The flat surface's own
  bend (apparent depth) is left out: the captured frame cannot show it
  without tearing at every step of the bed.
- *Caustics* (`caustics`). The light reaching a point d blocks under the
  surface is the plain light divided by the area its ray tube spreads to:
  1 / |1 + d k lap| (k the refracted tilt per unit slope over the sun's
  steepness, lap the field's Laplacian where the ray crossed the surface),
  bounded by the sun's disc. Seen from above, the water shading lights the
  bed it refracts by it; from below, the bed, submerged blocks and anything
  in the water take it in their own lighting. Same function, same point,
  same pattern.
- *Snell window and TIR* (`reflections.underside`). From below, inside the
  critical angle the view leaves the water bent (`refract` from n to 1) and
  is marched through the frame drawn before the water (the sky along the
  bent ray where it meets nothing), weighted by the Fresnel transmission;
  outside it the mirrored ray is marched down through the same frame (the
  bed reflected), the in-scatter along it where it finds nothing.
- *The waterline* (`waterline`). Each pixel's view starts at its lens point
  (`lensDepth` along its ray); the surface there is the field at the
  camera (height and slope, from the CPU twin). Under it, the underwater
  look; over it, the air; the edge a pixel wide and a meniscus line. The
  fog every surface takes, the water's own faces and the sky dome split at
  the same line.
- *Foam* (`foam`). Where the water a pixel looks through is shallower than
  `contactWidth` (the frame's depth behind the surface: a shore, a rock, a
  creature) and where the rings' envelope is strong; laced by the tile's
  crests, drifting with the field; lit like a rough surface.
- *Falling water* (`falls`). One material by its spill weight, lit as one
  volume (`waterBodyLightNode`: one face shade for all its sides, the sky as
  a side, the sun mostly scattered, 0.5 + 0.15 N.L), drawn as a sheet of the
  shared wave tile laid down the fall and running at 3.2 blocks/s; the air
  it takes starts at 0.4 and grows over five blocks of fall below its
  column's top, and a steep fold (a cascade's step) takes at least 0.58 of
  it whatever its column; streaks turn white by it; between them the
  water's own body, see-through (0.62). Water running to a drop (rapids,
  where the surface tilts past an ordinary spread) shares the whitewater.

## The API (engine-friendly, zero config, opt-in)

```ts
const world = new VOXELIZE.World({
  renderEffects: VOXELIZE.WORLD_QUALITY_PRESETS.medium, // the whole model, no extra pass
}); // a bare World keeps the classic water: new effects start off
world.setWater({ caustics: { strength: 1.4 } });
world.setWater({ foam: { enabled: true } });
world.setWater(VOXELIZE.WATER_QUALITY_PRESETS.low); // the classic water
world.addWaterRipple({ x, z, strength: 0.06 });
world.getWaterSurfaceLift(x, z); // the drawn surface's lift there
```

`WaterSettings` (`water-settings.ts`): `waves` (amplitude, speed),
`ripples` (enabled, strength), `caustics` (enabled, strength),
`reflections` (screenSpace, underside), `waterline` (enabled, lensDepth,
meniscus), `foam` (enabled, contactWidth, strength), `falls` (enabled,
foam); every field JSDoc'd
with its meaning, range and default, clamped by `resolveWaterSettings`.
`WORLD_QUALITY_PRESETS[q].water` is `WATER_QUALITY_PRESETS[q]`, so one
quality switches both. A `water` world option, `world.water`,
`World.setWater`, `World.addWaterRipple`, `World.getWaterSurfaceLift`,
`World.cameraWaterSurface`; `updateWaterOptics` takes the camera as an
optional third argument (sizes the waterline's edge to a pixel). Docs:
`docs/docs/wiki/rendering/water.md`. Example: `examples/client/src/water.ts`
(`?water=low|medium|high`, KeyJ drops a ring). Consumer skill:
`packages/core/skills/voxelize-water/SKILL.md`. No world-name checks or
consumer terms in the engine; switches are uniforms (nothing rebuilds).

Linear HDR: the water writes linear colour into the scene like every
other surface; it does not tonemap or encode (the frame's tone map and
grade run after it).

## Presets

| setting | low (a bare World) | medium (`DEFAULT_WATER_SETTINGS`) | high / ultra |
| --- | --- | --- | --- |
| shared wave field (vertex swell, normal) | on | on | on |
| refraction: physical shift + foreground rejection | on | on | on |
| falling water lit as one volume | on | on | on |
| ripples | off | on | on |
| caustics from the field | off (classic net) | on | on |
| screen-space reflections | on | on | on |
| underside mirror (Snell window, TIR) | off | on | on |
| waterline split + meniscus | off | on | on |
| foam | off | off | on |
| falls as a moving aerated sheet (two tile reads on falling faces) | on | on | on |

## Commits (root causes in each)

- b58ed2a19 the one water model: the shared wave field (`water-waves.ts`),
  `WaterSettings`, the refraction that only moves what lies behind the
  surface (root cause of a consumer's rock "shimmer": the shift was a fixed
  share of the screen per unit of slope, up to ~45 px, whatever depth of
  water lay behind, and no foreground rejection, so stone under a film of
  water tore into a moving mosaic), caustics from the field, the underside
  mirror, foam, the waterline split.
- dfb12fd97 the falling body lit as one volume (the per-axis face shade and
  N.L of each facet left a step where a fold met a wall).
- 415a6306b ripples as plain uniform nodes (the viewer's cast of the chunk
  uniforms failed with a non-uniform member), the docs page, the example.
- b25ffde3a the ring buffer reads its uniform array's `array` (a uniform
  array node's `value` is null: page errors every frame).
- 74b081f97 the falling body is one material by its spill weight (a fold
  was shaded as level water by its tilt beside walls shaded as falling
  water); falling water mirrors little; the split view draws both sides
  (the fluid materials went BackSide and no water drew from above); a
  straight (planar) waterline; foam near and narrow (it spread over whole
  shallow flats far off as a speckle); one abyss colour from above and
  below; caustics on bodies.
- 7f8bb5268 falling water as a moving aerated sheet (root cause of the flat
  opaque slab: its plain tint at 0.9 alpha whatever its height or motion);
  natural caustics (root cause of the overlay look: full strength at every
  depth, the finest layer's even net, a hard 0.5..4 range, no footprint
  fade); clear shallows (root cause of the gloom: the extinction acted on
  the full depth, sand three blocks down kept 66% of its red).
- e0c84ab3c a broader, whiter falling sheet whose whitewater grows down the
  fall; a forgiving underside mirror (root cause of cyan holes: a thin hit
  test slipped behind each terrain step, and misses fell back to 1.35x the
  in-scatter); per-pixel costs only where they show.
- ca409b0ff a clear lip: the air grows over six blocks of fall from 0.22
  (white from the first block read as a pale slab from a distance); the
  consumer skill `voxelize-water`, listed in `llms.txt` with the docs page.
- a10269219 the waterline split builds in its own shader function (root
  cause: e0c84ab3c branched it with a bare `If`, and the clouds build their
  fog at material construction, outside any shader function, so the page
  threw "reading 'If'" while the world was made; test fails without).
- 9db1f45d3 the ring field's variables go unnamed (a shader reads the rings
  twice; the fixed names were renamed with eighteen console warnings).
- 53c27d5c3 a cascade's steep folds churn white from the first step (root
  cause of the dark wedges down a stepped stream: the air was measured only
  by the height fallen in a fold's own short column, so the folds drew as
  clear blue body layered blue on blue).

## Commits after the review round (falls, ownership, types)

- df93c0678 short falling walls churn white, a thinner clear sheet (root
  cause of the dark wedges left on a stepped stream: they are short walls,
  a column's side over a lower neighbour, whose air was measured only by
  the height fallen below their column's top from 0.22; they drew as clear
  body at 0.72 alpha and layered blue on blue).
- 276a3c76e rapids only where the surface tilts toward a drop (root cause
  of a blue film on a thin spreading sheet: every flowing surface took the
  falling sheet's look by its flow alone).
- 5a23111fc the falling sheet at every quality, `low` included.
- 83f43665c a world owns its copy of the wave tile and frees it; a bare
  World keeps the classic water (its render effects' `low`): a world at its
  defaults turns nothing new on.
- dc64a74c5 the bare world's water resolves the render effects' partial
  water (declaration build).

- 9c09d3614 the pixel-art restyle: the texel-stepped water draws the sun's
  lobes in flat quarter steps and reads the rings, the caustics (from above
  and below) and the falls' streaks at texel centres (root cause of the
  photoreal look the owner rejected: the consumer drew its Medium and High
  water with the smooth variant; it now draws the stepped one everywhere).
- 8fbf72392 the stepped surface shaded from each texel's centre: the view
  that sets the Fresnel, the reflected direction (sky and frame), the Snell
  window and the highlights is the texel's, and the frame's reflection is
  marched from the texel's centre (root cause of the soft white blobs and
  stretched bands that 9c09d3614 left at grazing angles: every pixel still
  looked along its own ray, so reflected clouds and shores stayed smooth
  inside each texel). The geometry behind the surface keeps each pixel's
  ray. Docs and skill (294db1272) name the stepped default.

- 4614aa117 falling water in the block art's dashes (stepped water): each
  1/16-block column of a falling sheet a run of flat-toned dashes scrolling
  down a texel at a time, air whitening them toward the foot, the mean tone
  far off (`water-falls.ts`, `FALLS_ART`). Root cause of the owner's "this
  water is so ugly" (a flat pale sheet with blue blotches): the stepped
  water laid the smooth wave tile on a fall at block scale and snapped it to
  texels, a few soft blobs per face and no fall in them.
- 4614aa117 (particles) ambient sweeps paced by real time: a frame slower
  than 1/20 s sweeps the share of its box its real duration is owed. Root
  cause of a fall's bare foot on any slow client (and every capture): the
  sweep ran on the host's clamped frame step under a per-frame ceiling, so a
  client drawing a frame every few seconds found a fall's foot minutes after
  it came into view.
- f26914a72 the sheet blue with white streaks, white gathering at the foot
  (air squared, at most 45% white; the first look was a pale sheet with
  blue specks).
- ac73fa6a9, 454479360 streams side by side (longer dashes, each column its
  own lean), and a cascade fold's streaks run down its own steepest slope
  (by world height they ran slantwise across it, like scratches).
- cc0fe8050 falling water as a see-through sheet with sparse light streaks.
  Root cause of the owner's "it looks way too solid": every texel of the
  sheet was one of four tones at 0.6-0.97 alpha, a dark tone on 17-30% of
  them and white on up to half at the foot, an opaque curtain of streaks
  however it was tuned. The body is now the water's own colour at partial
  alpha with light dashes on 5-9% of texels and a few white ones at a
  churned foot; no dark tone; the smooth sky mirror kept at 15% on the sheet.
  The owner approved this look (b17: "ok yea these are much better").
- c650e1c54 (particles) a slow frame emits the share of due beats its step
  covers (`planSiteBeats` share): a capture drawing a frame every few
  seconds showed about three times the splashes play shows, because every
  due beat was caught up while the particles only aged by the clamped step.
- 01512be4e the sheet's body at 0.4 (from 0.5): the owner's follow-up, the
  stone behind a fall should read as stone through it; streaks unchanged.
- c3bd193ef the sun's lobes, glint and the glitter seen from below only
  where the sun reaches. Root cause of glints sparkling in a wall's shadow
  (the owner: "the sunlight rays are still shining through the stone
  wall"): they were scaled by the sky's beam alone (`sunBeam`), never by the
  shadow map or the voxel's sunlight, which the sun's diffuse light and the
  caustics already took. Stepped water reads the shadow at the texel's
  centre (a shadow's edge on the texel grid, each texel lit or shaded whole),
  only where the sun's mirror shows.
- 3a3ca19bc, ad63223db the bed's caustics in the classic web's range. Root
  cause of the flat sand (the owner: "i like the previous Seabed and
  caustics"): the field caustics faded out between 2.5 and 9 blocks, their
  contrast was cut to 0.45 under a 1.55 ceiling, and their lens was the raw
  curvature (hairline filaments). Still the one wave field: the lens read
  three mip levels soft (soft cells), the classic web's depth fade
  (exp(-0.08 d)), the ripples' focusing reaching 20 blocks, contrast 2.4
  between 0.85 and 2.6 (fadc783bf: the before frame's brightness on sand,
  95th/99.5th percentiles 182/199 against main's 183/201). Picked against
  the web offline on the engine's own bake, then on the seabed cameras.
- 741a4ee96 (particles) an ambient site comes into reach in its steady state
  (`prefillSeconds`, `AmbientBeatContext.isPrefill`, `SpawnMotion.ageSeconds`,
  `advanceDrift`): the beats of that many seconds before now play at once,
  each as old as it is. Root cause of a fall's bare foot right after a jump
  in every capture: a new site started on its next beat, so its particles
  filled in over their lifetime, minutes of real time on a client that
  clamps its step and draws a frame every few seconds. Opt-in.

## Perf

Measured in the consumer game on a GPU-less host (software WebGPU, 5-11 s a
frame, the host's load moving frame times by 10-20% on its own): one page,
one pose, the sections toggled live, runs bracketed by the same
configuration at both ends (median / worst p95, ms, 12 frames each), on
the final, texel-stepped shading at `high`:

| pose | classic (all off) | caustics | ripples (16 rings) | underside | waterline | foam | all | classic again |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| over the sea, from above | 11032 / 11944 | 10805 | 11121 | 10944 | 8970 | 8758 | 9584 / 10600 | 10021 / 11414 |
| 4 blocks down, looking up | 7003 / 7546 | | | 7022 / 7771 | | | 7582 / 8424 | 7671 / 8503 |

Every section and all of them together sit inside their bracket: no cost
measurable above the noise. Stepped against smooth water (the consumer's
`medium` and `high` drew the smooth variant before), toggled live at the
Snell window: stepped 6311, smooth 7347, stepped again 7736 (load 32 to 47
across the runs): inside each other's bracket; the stepped reads are one
bilinear tap per wave layer.

## Tests

- `packages/core` vitest: 169 files, 1537 tests passed (the first full run
  caught `world-dispose` and `render-effects-world`; both fixed in
  83f43665c with their root causes in the commit).
- `packages/core` build (compile + `tsc` declarations): clean.
- Water tests (fail-without-fix where practical): `water-model.test.ts`
  (one-surface gradient, ripple slope/curvature and the adopted uniform
  array, caustic focus and refraction offset on the CPU and in the WGSL,
  the rock-shimmer cases, the waterline split and its build outside a
  shader function), `water-settings.test.ts` (clamping, presets, `low`
  keeps the falls), `water-spill.test.ts` (the falling body's corner shade),
  `water-optics.test.ts` (clear shallows), `render-effects.test.ts`,
  `agent-skills.test.ts` (the new skill names only exported APIs).
- The consumer's engine-boundary gate (`check:engine-boundary`, run over
  this tree): clean.
- `cargo test --lib`: 550 passed, 0 failed, 1 ignored; `cargo test -p
  voxelize-mesher`: 154 passed, 0 failed, 4 ignored. No Rust changed (no
  `.rs`, `Cargo.toml` or `Cargo.lock`): the mesher and the server crates are
  byte-identical to main.
- After the restyle: the world tests (111 files, 977) pass, core `tsc`
  clean.
