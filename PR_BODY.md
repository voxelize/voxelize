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
  draws split, so smooth panes cast too (27394aedd). A body (creature,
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
- **Solid ice** (`GlassOptics.volume`, `veins`, `glow`; with `glass`, all
  default 0): a glass block can be a solid, not a pane. It draws only its
  front faces; before the blended layers, its faces add their signed view
  depths into the glass layer's alpha (now half float), so each pixel reads
  the view's path through the whole solid, and Beer-Lambert over it makes a
  thin edge clear and a pillar milky; faint world-space noise veins and a
  rim glow (8ca282d44, e7df2f5ff). It is lit as a solid: lamps by distance
  alone, no face shade, a side's sky share, the sun half wrapped
  (54d73b56d, 19b2f2077). A see-through block that dims the light now draws
  as glass when declared glass. Root causes of Ian's ice reviews, one per
  commit: a flat, bright cave (undimmed ice skylights poured full daylight
  in, which washes out lantern light: the consumer's ice dims light); a
  hollow glass box (a pane's opacity was its texel alpha, and glass drew
  both sides); the slab's per-block checker (where ice meets a wall its
  face is culled, and a per-block path took over there: 4cffec250); a ridge
  down a pillar (the scattered hue followed the straight path: 72125fe60);
  the "inner corner" down a 2x2 pillar (no face between ice voxels is drawn:
  it is the pillar's own near corner, the pose looking along its diagonal,
  lit as two surfaces, a lantern 1.5 blocks off one face lighting it three
  times the other and the per-axis face shade splitting them again:
  54d73b56d); the ceiling recess's separate cubes (each facet of a skylight's
  column took its own face shade and sky share: 19b2f2077); a sawtooth of
  dark gaps along the ice-water lip (not the mesh, which a new mesher test
  pins sealed: the water's refraction, drawn before the ice standing above
  its surface, bent its reads across the waterline into the dark water
  under the slab; while the pass splits at the water a read must now land
  on the water's own surface: 998c4a57a; and the ice's face at the
  waterline, under the surface by less than the pass's 0.02-block margin,
  drew after the water, a band of holes the ripples smeared: a solid now
  builds with a margin below zero, f5f08a263); the back columns' "seam"
  and see-through look (2x2 pillars seen obliquely: the wedge at the near
  corner is a sliver of ice, clear under a depth-only model; a frosted
  surface now scatters 35% of the light through any face, 8ae9f5d0c).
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
