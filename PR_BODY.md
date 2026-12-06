# Lighting engine upgrade: coloured light through glass, leaves and water; smooth light on see-through blocks; tinted torchlight

Draft PR body (held for Ian's end-to-end review; do not merge). Branch
of this PR, on top of the render-upgrade merge (glass optics,
translucent sun shadows, lens flare, god rays, tone map). A consumer game shows it in a
staff-only showcase world (its own PR pins this branch).

## What the upgrade does

- **Coloured light through glass, leaves and water.** The sun's light
  through a see-through block is filtered by it (the translucent sun
  layer): a stained window lays its colours on the floor, square for square
  and lead node for lead node (an authored pattern is cast as drawn), stacked
  filters multiply (yellow then blue lands green, in either order), leaves
  dapple, ice and water tint what lies under them. A glass bucket now always
  draws split, so smooth panes cast too (27394aedd). Below the horizon a
  pane mirrors the ground (the light reaching it), not the sky's colour, so
  a stained roof's underside reads backlit in its own colour, not pale blue
  (9ee65d50a). A body (creature,
  character, the arm) standing in a pool takes its colour where the sun
  lights it, its shadow inside the pool (f2b1a68cd: the layer was read by
  the chunk shading only; a body's sun was a grey scalar).
- **Smooth light on see-through blocks.** `Block::smooth_light` (or a world's
  `BlockOverride::smooth_light`): a lake, a sheet of ice or a canopy is lit
  continuously at its corners instead of block by block.
- **Tinted torchlight.** `light_filter: [r, g, b]`: stained glass takes levels
  off each channel of the block light passing it, on the server and in the
  client's light workers alike.
- **Glass with depth** (`renderEffects.glassDepth`, experimental, in no
  preset): Beer-Lambert tint by the view's path through the block and a
  Fresnel rim of sky, so a glass cube's faces read apart.
- **Continuous water** (`renderEffects.smoothWater`, experimental, in no
  preset): no per-texel steps, no block lattice; its ripple reads are now
  isotropic (4d0d5f91e), the cost it carried on this host.
- **Solid ice** (`GlassOptics.volume`, `milk`, `veins`, `bubbles`, `glow`;
  with `glass`, all default 0 but `milk` 1): a glass block can be a solid,
  not a pane. It draws only its front faces; before the blended layers its
  faces add their signed view depths into the glass layer's alpha (now half
  float), so each pixel reads the view's path through the whole solid
  (8ca282d44, e7df2f5ff). `milk` is the share of what the path takes that
  scatters: 1 milky ice, 0 clear ice whose path only deepens its tint, with
  a faint frosted skin, fine cracks (`veins`) and sparse trapped bubbles
  (`bubbles`), all world-space noise (73ad7ba32; Ian, 5:12 PM PT: ice is
  clear, or packed and super solid, which is an opaque block). It is lit
  as a solid (lamps by distance alone, no face shade, a side's sky share:
  54d73b56d, 19b2f2077), and an opaque one outweighs the panes behind it in
  the order-independent mix (73ad7ba32). A see-through block that dims the
  light draws as glass when declared glass. Root causes of the ice reviews,
  one per commit: a flat, bright cave (undimmed ice skylights washed out
  the lanterns); a hollow glass box (a pane's opacity was its texel alpha,
  and glass drew both sides); the slab's per-block checker (where ice meets
  a wall its face is culled and a per-block path took over: 4cffec250); a
  ridge down a pillar (72125fe60); the "inner corner" down a 2x2 pillar (no
  face between ice voxels is drawn; the pillar's own near corner, seen
  along its diagonal and lit as two surfaces: 54d73b56d); the ceiling
  recess's separate cubes (19b2f2077); the sawtooth along the ice-water lip
  (not the mesh, which a mesher test pins sealed: the water's refraction
  read the frame before the ice above its surface was drawn, 998c4a57a, and
  the ice's face at the waterline sat inside the pass's 0.02-block margin
  and drew after the water, f5f08a263).
- **Glass lets through what lies behind it again** (dfb087d2a): since
  e7df2f5ff the camera's glass layer cleared to white at alpha 0, and a
  renderer with an alpha canvas premultiplies the clear colour by its
  alpha, so the layer cleared black and every pane over a pixel no other
  pane covered let nothing through (clear glass dark, clear ice navy). It
  clears to opaque white; the volumes' thickness sums ride above that base.
  Clear ice's skin strengthens toward grazing and takes the light's
  brightness, not its hue (7c423b42f, 6ff594d33), and its cracks are a
  world-space Voronoi's cell borders, straight fracture planes in sparse
  patches (0882365bd), not a wavy web that read as the pool's caustics.
- **Fixture shadows: shipped disabled, not effective yet**
  (`renderEffects.fixtureShadows` + a light profile's `fixtureShadow`,
  experimental, in no preset): a fixture light's cube faces start 0.2 block
  out instead of 0.5, with eight more shadow taps. On a lamp whose roof and
  base sit flush on its glowing core, the frame with the flag on matches the
  frame with it off. Root causes: a light's anchor is the centroid of its
  block's emissive faces, and a dynamic-pattern block's faces join every
  variant's (the lamp's light sits on its ground variant's roof, past
  everything the near plane keeps); and flush caps cut ~57 degree cones from
  one point, so a point light's shadow of them would black out what the
  core's glowing sides still light (an area-light penumbra is needed). The
  docs page says so; no preset or game should turn it on.
- **Block-light banding, root cause** (docs page, "Why Block Light Bands"):
  the flood fill drops a level per block along open paths, faces
  interpolate it between corners, and each level is a fixed brightness
  step: a band per block, in diamonds round the source. Selected local
  lights replace it per pixel where they reach (the flood yields); it shows
  past their range and caps, in proxies, in daylight's washed share and on
  fluids.
- **A world's own blocks** (`World::set_block_overrides`): one server, one
  registry; a world changes blocks for itself (see-through ice, a glass
  wall that draws its clear inside, filters) and its clients apply the same
  list, so local remeshes match.
- **Correct transparency between kinds**: the face matrix of every pair of
  transparent kinds, inside a chunk and across a border, the same on the
  server and in the wasm mesher (tests on both sides).

Off by default: every new effect is behind a flag in no preset;
`translucentShadows` (from the render upgrade) is in `high` and `ultra`.

## Proof

The consumer PR's proof stills (README, 1200x780 pairs, 200% crops):
chapel pools, the Checker Window (ruby/azure checker cast square for square
beside a plain pane's smooth light), the lantern court's tinted torchlight,
the ice cave, the pond tunnel, the glasshouse, filter-through with and
without the depth pass.

## Cost

See `PERF-PLAN.md`: what each effect adds per frame, memory (the coloured
light's layer: 24 MiB at the default shadow map size, only while on), the
mesher cost of smooth light, and the one-URL GPU bench the consumer ships
(its showcase world's page with `?glass=1&foliage=1&graphics=high&glassbench=1`) to price each
effect on a machine with a GPU. With every new flag off, frame time is
indistinguishable from the base it is built on (ABBA sessions, this host).

## Stress run and effects-off parity (this host, software WebGPU)

`PERF-PLAN.md` section 7 has the series. Ten minutes over the consumer's
Stress Yard with every effect on (fixture shadows included) while its stress
run lit or darkened a lantern 6 times a second among 4-6 wanderers:

- 0 GPU, shader or WGSL errors; no lost device, no crash.
- JS heap flat (715-852 MiB, no trend); resident textures flat (1047-1048).
- Resident geometries rise in some sessions and not others, and on main as
  well (effects-off A/B: branch 45 and 0 a minute, main 78 and 0); a trace
  of every geometry made and not disposed in a still scene named chunk
  uploads, cloud cells and GPU-terrain index views, nothing from this
  branch's paths. Not this branch's; left for its own investigation.
- Under constant light edits this host's chunk loading starves (90 of 113
  columns meshed after 8 minutes, the rest within 48 s of the run
  stopping); first meshes already apply ahead of rebuilds, so the hold-up is
  upstream (the light and mesh workers); not traced further.

Every effect off against both repos' current main (the `test` world,
`?graphics=low`, sessions branch, main, main, branch): frame time 1121 ms
(branch) against 1099 and 1267 ms (main) at similar host load; one branch
session under a heavier load read 2049 ms. The CPU-accounted GPU-process
time per frame reads ~11% higher on the branch's sessions, which ran at the
higher loads, with runs spreading 6.4-18.2 s: not resolvable here; a machine
with a GPU decides it.

## Tests (merged with origin/main 5b6aa5466, run locally)

Final run on this branch's head (no Rust changed after the cargo runs):

- `cargo check --workspace --all-targets`: clean.
- `cargo test --lib`: 550 passed, 1 ignored (fixed on the way: four parity
  fixtures regenerated, the block JSON gained `lightFilter`/`smoothLight`;
  a race between two physics tests sharing a process-wide toggle, present on
  main, serialized).
- `cargo test -p voxelize-mesher`: 143 passed, 4 ignored.
- `pnpm test` (vitest, every package, and the boundary gate's tests): 1900
  passed, 1 skipped, 4 failed, all four in `packages/viewer/src/node/server.test.ts`
  (untouched by this branch): the test serves on a free OS port and this
  sandbox only reaches 5100-5999 (`connect ECONNREFUSED 127.0.0.1:44637`).
  Fixed on the way earlier: `texture-slot-uv` (failing on main without a
  consumer's three patch) and a wall-clock budget test that measured the host.
- `tsc --noEmit` core and postprocessing: clean. Engine boundary gate: clean
  (1562 files), also under the consumer's denylist.
- Not run here: `cargo test -p voxelize-gen --release` (the CI's generator
  job; untouched by this branch).

## Edge-case checklist

Proof shot (the consumer PR's proof stills, 1200x780 pairs + 200% crops) or
automated test per item; a gap is listed plainly.

| case | proof | status |
| --- | --- | --- |
| glass next to glass of another colour | face matrix tests (`crates/mesher/src/mesher/transparency_tests.rs`, wasm `transparency-parity.test.ts`: one face kept, the lower id's, inside a chunk and across a border); the filter cubes, the prism wall | pass |
| glass against water, ice and leaves (sorting, culling) | the same matrix (water keeps its window face against glass, loses it to ice; leaves keep theirs); the walkway, the pond tunnel, the frozen pond | pass |
| camera inside water | the pond under the walkway (Snell window, smooth) | pass |
| camera inside glass or leaves | no proof shot | gap |
| several layers of transparency | the filter cubes (two cubes, four faces), the pond tunnel (glass, then water) | pass |
| checker window casts a checker | the checker window + `crops-200/checker-floor-200.png` | pass |
| lights inside glass | the lantern court (lanterns in stained cubes: tinted light at each foot) | pass |
| lights under water | no proof shot | gap |
| lanterns on the floor | the ice cave (floor lanterns) | pass (no fixture shadows yet) |
| lanterns hanging, in alcoves; fixture-shadowed lanterns | the consumer's lamp grotto (a floor lamp and a hanging lamp in a dark room): both light it; with `fixtureShadows` on the frame matches the frame with it off (root causes above) | gap (fixture shadows not effective) |
| lights placed and broken rapidly | light-filter flood and removal tests (`server/world/generators/lights_tests.rs`, `light-seams.test.ts`); the consumer's 10-minute stress run (6 lantern edits a second, every effect on): 0 errors, heap and textures flat; chunk loading starves on this host while it runs (see Stress run) | pass (with the loading caveat) |
| chunk borders and load/unload with lights near edges | face matrix and parity across chunk borders (tests); no live load/unload proof | partial |
| night, day, dawn | the lantern court (midnight), golden hour and noon pairs; no dawn shot | partial |
| pool shelf under ice | the consumer's stress-yard pair + `crops-200/stress-pool-shelf-200.png`: the per-block tile a review saw is main's opaque Ice texture, on the before side only; after (smooth water, see-through frosted ice) the shelf is continuous | pass |
| flowing water: waterfall into a pool | the waterfall + `crops-200/waterfall-junction-200.png` (no seam where the falling sheet meets the pool) | pass |
| flowing water at chunk borders, on slopes, next to glass | no proof shot | gap |
| entities and players in coloured light | no proof shot | gap |
| low-end settings with everything off | `render-effects-world.test.ts` (every new effect off builds and draws nothing new); off vs the base: pooled frame medians 1059 vs 1068 ms | pass |
| toggling each effect live, no reload | every perf run toggles each effect live (`setRenderEffects`), no console errors; the GPU bench does the same | pass |
| stress scene, memory flat, no WGSL errors over minutes | not built | gap |

## The ten edge cases (Ian, 2:09 PM PT): status after run 6

Proof frames (single 1200x780 stills, no HUD) are the consumer PR's
`screenshots/dev/exp-glass/`; 200% crops support them.

| # | case | proof / test | status |
| --- | --- | --- | --- |
| 1 | an entity in a stained sun pool | `edge-ruby-pool-entity-after.png` + `crops-200/ruby-pool-entity-200.png`: sheep standing in the ruby pool, their wool pink where the filtered sun lights it (f2b1a68cd; `entity-shadow-uniforms.test.ts`) | pass for animals; a player-like bot is placed but does not draw in the capture client (its look comes from a backend this sandbox does not run), so no player frame |
| 2 | stacked panes multiply; clear over stained | `edge-stacked-pool-after.png` + `crops-200/stacked-pool-200.png`: ruby over azure lays their dim product, neither colour alone; clear glass over amber an amber pool; the layer's multiply blending (`transmittance-blending.test.ts`) | pass |
| 3 | a blocker cuts the pool | `edge-ruby-pool-after.png` + `crops-200/ruby-post-shadow-200.png`: the post's shadow cuts the pink pool (it had stood where its shadow and the pool's edge leave from one line, never in the pool) | pass |
| 4 | torchlight through stained glass onto an entity at night | `lantern-court-sheep-after.png` + `crops-200/lantern-sheep-ruby-200.png`: sheep and the floor in front of the ruby lantern cage take its pink light. Fixed on the way (32baeeec3): a lamp's analytic light ignored the glass (only the flood is filtered) and owns the light near the lamp, so the lamp's warm white won; it now takes the flood's filter (`analyticFilterTint`, `block-light-transfer.test.ts`), on chunks and entities | pass |
| 5 | panes and partial blocks cast shaped shadows | `edge-shapes-pool-after.png` + `crops-200/shapes-pool-200.png`: a slab on a ruby roof cuts a square of shade in the pool; the only panes the consumer has are clear, and they cast their frame lines | pass (clear panes only) |
| 6 | leaves over stained glass; stained glass over water | `edge-leaves-pool-after.png`, `edge-water-pool-after.png` + crops: the leaves dapple the green pool; the azure roof colours the water and its bed | pass |
| 7 | camera inside glass, ice and leaves | `inside-glass-after.png`, `inside-ice-after.png`, `inside-leaves-after.png`: inside a solid's faces are not drawn from within (front faces only), and inside clear ice that leaves the view clear, as through the ice | pass |
| 8 | lights under water | `edge-pool-night-after.png` + `crops-200/pool-glow-night-200.png` | pass |
| 9 | flowing water and glass across a chunk border | `edge-channel-after.png` + `crops-200/channel-step-200.png`: the step and the glass wall run across z -16 with no seam; face matrix and parity tests across borders | pass |
| 10 | the pool tracks a moving sun | `csm-renderer.test.ts` (3bd7b6457: the layer redraws in the same frames as its cascades, never more than 0.01 rad behind); `edge-sun-1..4-after.png` at four times | pass |

The stained roof's sky-blue underside (5:29 PM review) is fixed in
9ee65d50a; `glass-mirror.test.ts` runs the mirror's compiled WGSL (a face
turned down mirrors only the ground).
