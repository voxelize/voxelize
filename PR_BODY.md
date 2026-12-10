# Lighting engine upgrade: coloured light through glass, leaves and water; smooth light on see-through blocks; tinted torchlight

Draft PR body (held for Ian's end-to-end review; do not merge). Branch
of this PR, on top of the render-upgrade merge (glass optics,
translucent sun shadows, lens flare, god rays, tone map). A consumer game shows it in a
staff-only showcase world (its own PR pins this branch).

## What the upgrade does

- **Coloured light through glass, leaves and water.** The sun's light
  through a see-through block is filtered by it (the translucent sun
  layer): a stained window lays its colour on the floor, stacked filters
  multiply (yellow then blue lands green, in either order), leaves dapple,
  ice and water tint what lies under them. A pane's own pattern is cast as
  drawn, as sharp as its texture and still: a stained pane lays its lead
  lattice on the floor (run 8, 0dc75450b). The layer holds each face's mean
  light (no pattern finer than a face, nothing to alias), and a lattice
  half names, per texel, the face nearest the sun; a receiver crosses its
  own sun ray with that face's plane and reads the texel the face draws
  there from the block atlas, so the lattice lies where the face's texels
  cast it whatever the layer's grid (see Run 8). A glass bucket
  always draws split, so smooth panes cast too (27394aedd). Below the
  horizon a pane mirrors the ground (the light reaching it), not the sky's
  colour, so a stained roof's underside reads backlit in its own colour,
  not pale blue (9ee65d50a). A body (creature, character, the arm)
  standing in a pool takes its colour where the sun lights it, its shadow
  inside the pool (f2b1a68cd: the layer was read by the chunk shading only;
  a body's sun was a grey scalar).
- **Smooth light on see-through blocks.** `Block::smooth_light` (or a world's
  `BlockOverride::smooth_light`): a lake, a sheet of ice or a canopy is lit
  continuously at its corners instead of block by block.
- **Tinted torchlight.** `light_filter: [r, g, b]`: stained glass takes levels
  off each channel of the block light passing it, on the server and in the
  client's light workers alike.
- **Display overrides** (run 9). `World.setDisplayBlockOverrides(list)`: a
  look the client draws and lights over the server's blocks while the
  server keeps its own, and with them the light gameplay reads (the
  consumer's crops, spawning, freezing and creatures). The client's
  registry takes the list after the world's overrides; a chunk arrives lit
  the server's way, so its changed blocks are relit on arrival as if each
  had just turned from the server's block into the drawn one (see Run 9).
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
  and drew after the water, f5f08a263). Since run 10 clear ice reads white
  and frosty (a white skin stronger at grazing, crisp white bubbles and
  streaks frozen in layers, a faint cyan only where thick), it keeps its
  face against a pane or leaves (seen from above under a glass roof), and
  it reads its own path at every quality (see Run 10).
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
  server and in the wasm mesher (tests on both sides); a see-through solid
  (one that dims the light) keeps its face against a pane or a cutout mass,
  so a volume always has its front (run 10).

Off by default: every new effect is behind a flag in no preset;
`translucentShadows` (from the render upgrade) is in `high` and `ultra`.

## Run 7: three blockers from a consumer's local run

A consumer ran the branch locally in one of its worlds, at its
default settings and at the high quality. Each fix states its root cause
and evidence in its commit; all three were pre-existing or high-quality
only, and the consumer's main draws the first two exactly as the branch
did.

- **A giant tree's trunk drew dark from where it steps out wider**
  (a77bb1c64, mesher). A face's corner chose the cells it takes occlusion
  and light from by its position against the block's bounds on every axis,
  its own normal included. A wide trunk level's bark lies inside its shell
  cells; turned to the low side (west, north), its corners read the cells
  behind it, the opaque inner shell: AO 0 of 3. Evidence: the chunk
  shader's AO view read 0.59 on the lower level against 1.0 above, with
  equal voxel sunlight and sun shadow. Along the normal the side is now the
  face's direction; across it, the corner's side of the bounds as before
  (a cube's, a slab's or a stair tread's faces read the same cells).
  `a_face_inside_its_cell_takes_occlusion_from_the_side_it_faces` fails
  before (AO [0,0,0,0]) and passes after; the server-meshed branch fixture
  is regenerated (5205769bb).
- **A stream stepping down sand read as steps with the water's faces
  missing** (0487a13f5, water). The stream's voxels are all source blocks:
  level slabs with fronts in the air and sloping corners. A front drew at
  the bare alpha floor (0.58) in its own faint colour, and a slope (normal
  y 0.7 to 0.8) as half a level surface refracting the bed behind it
  through a shallow column's tint. `waterSpillNode` weighs water running
  over an edge (a front that is not a tank window, a slope between steep
  and all but level, never from under the water); it draws at
  `WATER_OPTICS.spillAlpha` (0.9) at least and `spillBody` (0.85) of the
  way to its lit body colour. `water-spill.test.ts` runs the node's
  compiled WGSL.
- **"Waving dithering" beside a stained column at the high quality**
  (97d99e142, the coloured sun layer). A stained pane's lattice (a
  sixteenth of a block) was cast texel by texel into the translucent
  layer, half the depth map's resolution and redrawn as the sun moves: a
  blurred, mottled patch on the ground beside or behind the column whose
  mottling crawled while the camera stood still. Toggling
  `translucentShadows` off removed it and nothing else in the frame
  changed with it. The sun's caster now casts each face's mean
  transmittance (`castsMean`, `meanGlassTransmittance`); the camera's
  glass layer keeps its texels. Tests: `glass-caster.test.ts` and
  `render-effects-world.test.ts`. (A trade-off that broke the rule that an
  authored pattern casts as drawn: run 8 brings the lattice back, still.)

The consumer's proof (its PR): same-camera before (its main, this engine's
main) and after stills at the reported poses, 200% crops, and two frames
of a still camera beside stained glass at the high quality with their
diff (identical but for clouds, the god rays they shape and swaying
leaves).

## Run 8: the lattice back in the coloured light, still; water folds; joined glass

- **A stained pane's lattice is cast again, crisp and with no crawl**
  (0dc75450b, 9db0829ec). Root cause of the crawl 97d99e142 traded the
  lattice away for: the translucent layer is half the depth map's
  resolution (near cascade: 1024 texels over ~41 blocks, 0.04 block a
  texel; the second cascade 0.17), and a stained pane's lattice is drawn in
  sixteenths of a block (its diagonal lead lines ~0.044 block across, less
  on a face oblique to the sun), so cast texel by texel it was point-sampled
  at about one layer texel per line (under half a texel in the second
  cascade): aliased. Each redraw then sampled it on a new grid: a sun step
  (every 0.01 rad) rotates the light's basis, and a camera step refitted the
  cascade by whole depth texels, half a layer texel. The alias pattern
  re-rasterised into a new mottle at every redraw. Fix: the layer gains a
  lattice half (one more region per near cascade in the same half-float
  texture; no new binding): the see-through faces are drawn again, opaque on
  the layer's depth so the face nearest the sun holds each texel, writing
  its plane (from a whole-block origin, exact in half floats), its atlas
  cell and its mean's luminance. A receiver in a coloured pool crosses its
  sun ray with that face's plane (among the half's 2x2 texels round it, the
  one whose block holds the crossing, so each side of a seam between two
  colours reads its own) and reads the texel the face draws there from the
  atlas (`greedyFaceUv`): the light is the face's mean scaled by the texel's
  luminance over the mean's. The light half keeps the mean over the whole
  face (holes as clear), so nothing in it can alias; it is the fallback past
  the near cascades and where a face's texels shrink below two screen
  pixels (the lattice fades into it between 0.5 and 1 texel a pixel). The
  near cascades snap their fit to the layer's texel while it is drawn, so a
  walk moves the layer's grid by whole texels of its own. Measured by the
  consumer at the high quality (its PR): consecutive frames with the clock
  held and the layer redrawn between them differ by at most 23 levels on 2
  pixels of 21000 in the coloured patch (0 at or above 16 in a second
  scene); a camera path out and back returns the same frame (max 9 levels);
  with the sun moving, the cast drifts rigidly with it (the same whole-pixel
  shift each frame). Medium and Low draw nothing new.
- **Joined glass keeps its cast outline whole** (7f4b7e53c). A connected
  block draws its faces as its frame alone, in quads a texel wide: cast
  with a whole-face mean (holes as clear) its outline all but vanished, and
  looked up in the lattice half (which samples such a strip only where it
  covers a texel centre) it came out in dashes. A framed block casts as
  before 0dc75450b (its mean over its frame, holes discarded) and stays out
  of the lattice lookup (`meanTransmittance.w` 0).
- **Water sloping to one corner folds through that corner** (4d46f0339,
  mesher) and **a bent quad's shared corners take the sum of its triangles'
  normals** (6013e4ad7, mesher and `chunk-normals.ts`, twins to the bit).
  A water voxel dropping (or rising) to one corner is a quad bent along a
  diagonal; the light's diagonal rule could leave its odd corner alone in
  one triangle, the other level, and a vertex shared by both took the last
  triangle's normal. The water shading weighs a face by its normal (level
  surface vs water running over an edge), so one half drew as clear water
  over the bed. Both are fixed and tested. The consumer's lighter triangles
  on a stepped stream's sloped corners were not these (next item). The
  server-meshed branch fixture is regenerated (028072cb0: one scene with
  water, indices only).
- **A cascade's sloped corners are lit as its walls** (4db050f60,
  4b5de4bc8; run 9). Root cause of the lighter triangles the consumer
  reported on a stepped stream (read as faces missing): the surface folds
  where a corner drops to the next level (normal y ~0.79) were lit by the
  chunk lighting as their own facets, turned to the sun and the sky the
  walls beside them turn from (debug N.L 0.87 against 0.31, sky share 0.9
  against 0.5 at the consumer's camera); the reflection and the water's
  depth absorption changed nothing measurable (A/Bs with each off). Fix:
  `waterLightNormalNode` gives a fluid face the normal it takes its light
  by: a slope, by its spill weight, is laid level, so it takes the sun,
  sky, face shade and shadow gate of the wall it runs into; a level
  surface, a wall and every face seen from under the water keep their own,
  and the water's reflection, refraction and glint keep the face's normal.
  Water running over an edge also shows none of the bed it refracts now
  (`spillBody` 1): a slope refracts the bed and a free wall does not, so
  its 15% share kept slopes lighter wherever the refraction capture is live
  (Low and High on this host). Measured at the consumer's camera, the step
  in luminance across each edge a slope shares with a wall: median 12.5,
  max 20.8 before, 3.7, max 9.4 after at the high quality; 15.5, max 18.1
  before, 3.3, max 9.9 after at the low quality. What is left is corners
  where a fold faces another axis than the wall beside it: the face shade
  any two walls meeting at a corner have. Level water is untouched (a
  stream losing an eighth of a block a block turns its light under a
  degree).
- **Display overrides: a look over the server's blocks, lit on the client**
  (18f4afd9a, 12d958a88; run 9). Why: the consumer's review put gameplay
  light back to the server's own blocks in every world, and its clear ice
  and stained glass that tints torchlight can no longer be world overrides
  there. A client registry differing in light fields alone breaks
  client/server light parity: chunks arrive lit the server's way and only
  the client's later relights of edits would light the drawn blocks, in
  patches. `setDisplayBlockOverrides` (before the registry loads; the
  `BlockOverride` fields): the client's registry takes the list after the
  world's own (`display-blocks.ts` keeps each replaced block as the server
  has it), so materials and the mesh and light workers draw and light the
  changed blocks. Each chunk that arrives has its changed blocks, and those
  of loaded chunks round it within the light's reach, relit through the
  client's own light analysis and workers as if each had just turned from
  the server's block into the drawn one: sunlight floods into ice drawn
  see-through, a stained pane's filter comes off the torchlight the server
  let through. Where the drawn block lets less torchlight through than the
  server's, a chunk arriving next to one already relit brings the server's
  brighter light, which a removal from the block cannot reach (a removal
  only takes light dimmer than where it starts): the arrived chunk's rim
  within reach is cleared first (`displayRimRemovals`). Edits keep the
  light: the client relights every edit, its own and the server's, with
  its registry. A world drawn from the server's meshes keeps the server's
  blocks (warned). Measured by the consumer in its world at the high
  quality, after a reload: under an ice roof (enclosed) sunlight 11 in the
  ice and 10, 9, 8 below it (the server's 0); past an amber window
  (12, 9, 1) and an emerald one (6, 11, 3), where the low quality (the
  server's blocks) reads (12, 11, 9). The arrival scan is 0.22 ms a chunk
  on this host (131 072 voxels); only a chunk holding a changed block pays
  for a relight.

## Run 10: a volume seen from above, two root causes; clear ice retuned white

A consumer's review of its clear ice seen from above (a stone basin roofed
with its ice under a layer of its glass): only the glass's frame lines
along the rim, the dark basin straight through, no tint, no frost.

- **A slot loaded with another slot's size** (98db2ee69). The glass layer
  held the view's path through the ice (read back after the volume pass:
  1.0 through a one-block sheet), but the ice read none (debug view 9: a
  path of 0.1, the clamp's floor, on every pixel) at the medium quality,
  and at the high one wherever its program built early. The accumulation
  pass's WGSL loaded the layer as
  `textureLoad(glassLayer, floor(uv * textureDimensions(translucentShadowAtlas)))`:
  three's WGSL builder caches a texture's size per texture object
  (`WGSLNodeBuilder.generateTextureDimension`), and every texture slot of a
  kind started from, and went back to, one shared placeholder, so a program
  built while two slots held it loaded the second with the first's size
  for good; the translucent shadow atlas (1x1 while the coloured sun layer
  is off) came first. Every pixel loaded texel (0, 0). Shown in the page:
  the layer cleared to 1.5 read 0.5 (the clear, not the sums), a ramp
  written into the layer read its texel (0, 0), and the WGSL above. Fix:
  each slot holds its own 1x1 stand-in (`slotStandIn`), and every place
  that empties a slot points it back at its own. Test:
  `texture-slots.test.ts` builds the WGSL three emits for the chunk
  uniforms' atlas read and then the glass layer read and checks every
  `textureLoad` scales by its own texture's size (fails with the shared
  placeholder).
- **A volume's front given to a pane** (c73b10168). Roofed with the
  consumer's glass, its ice drew nothing seen from above: the face matrix
  kept the lower id's face where two different double-sided see-through
  blocks meet (the glass's), and a volume is drawn from its front faces
  alone. A see-through solid (drawn double-sided, dimming the light through
  it) now keeps its face against a pane or a cutout mass, and a pane's face
  there gives way to it; its face writes no depth, so nothing fights it.
  The mesher's `Block` takes `light_attenuation` from the server's block
  and, through the worker, from the client's registry, so a display
  override's attenuation reaches the wasm mesher. Tests: the face matrix
  (ice-like solid against panes and leaves, inside a chunk and across a
  border, server and client halves), a solid roofed with a pane, ruby glass
  or leaves keeps its top face.
- **Clear ice white and frosty** (88a3e17ea, 3e06b210a; the consumer's
  review with photographs of real ice: "feels too blue", "quite white").
  A clear volume keeps a third of its art's hue and absorbs it at 0.5 a
  block (a block tints by a few percent, three a faint cyan, which also
  glows from a fill past its first block); its frosted skin is a cool white
  times the light's brightness, 0.26 face-on so what lies behind still
  shows, toward 0.8 at grazing; white specks, 2x2 flattened bubbles and
  straight streaks lie in three layers under each face (0.15, 0.42 and
  0.75 deep, read where the view's ray crosses each, so they shift with the
  view), on the block texture's grid in world space (crisp, different in
  every block, one streak direction per 1.5-block patch, fading to their
  mean past 16-32 blocks); no stained sheen on a volume. Milky volumes
  draw as before.

The consumer's proof (its PR): the basin straight down and at three
quarters at each quality, against its main, the two root causes' debug
views, the look before and after, and its showcase's ice.

## Proof

The consumer PR's proof stills (README, 1200x780 pairs, 200% crops):
chapel pools, the Checker Window (ruby/azure checker cast square for square
beside a plain pane's smooth light), the lantern court's tinted torchlight,
the ice cave, the pond tunnel, the glasshouse, filter-through with and
without the depth pass.

## Cost

See `PERF-PLAN.md`: what each effect adds per frame, memory (the coloured
light's layer: 24 MiB at the default shadow map size, only while on, plus
16 MiB for its lattice half since run 8: two more half-float regions; the
lattice half is drawn with the light half, when a near cascade redraws, and
a receiver in a coloured pool pays four texel loads and one atlas read), the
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

## Tests (merged with main at eac490d5c, run locally)

At eac490d5c, the merge of origin/main ffca076a0 (greedy-mesh T-junctions
closed at chunk edges, the mesh-reveal fade reset moved to `mesh-reveal.ts`;
far terrain's real water top, #159) into the run 10 head 6da9c64da. The
mesher and world/index.ts merged cleanly; the two parity fixtures conflicted
and were regenerated with the server's writers (`UPDATE_CONNECTED_PARITY=1
UPDATE_STAGE_FACES_PARITY=1 cargo test --lib -- ..._parity_fixture_is_what_the_server_meshes`):
this branch's `blocks` registry plus main's geometry, the only geometry
change being main's T-junction splits in one scene each ("panes in a stone
wall", "a wall with its middle painted, on stone"). The rust-ci.yml jobs,
mirrored:

- engine boundary: `node --test scripts/engine-boundary/check.test.mjs` 18
  passed; `node scripts/engine-boundary/check.mjs` clean (run with the
  untracked scratch `tmp/` excluded; the gate lists untracked files).
- `cargo test --lib`: 550 passed, 1 ignored.
- `cargo test -p voxelize-gen --release`: 97 passed. With
  `--features unstable-landscape,kit,gen-counters`: 152 passed, 2 ignored.
  `cargo bench -p voxelize-gen --features unstable-landscape --no-run`
  builds; the `walk_bench --quick --workers 1` smoke runs.
- `cargo test -p voxelize-mesher`: 154 passed, 4 ignored (the branch's 150
  plus main's 4 `watertight_tests`, which pass alongside the glass and
  transparency rules).
- `pnpm test` (vitest, every package, against a wasm mesher rebuilt from
  the merged tree; then the boundary gate's tests): 1956 passed, 1 skipped,
  5 failed, all environmental and the same five as at the run 10 head: the
  four `packages/viewer/src/node/server.test.ts` cases that serve on a free
  OS port (ECONNREFUSED on 127.0.0.1:37223; this sandbox reaches only
  5100-5999), and `border-swap-hold.test.ts`'s server-bound timing case
  under the parallel run's load (its file alone: 6 passed). The parity
  files (connected 9, stage-faces 7, transparency 5, branch 23, tufts 4,
  mesh-packing 3) pass on the regenerated fixtures; main's
  `mesh-reveal.test.ts` (4) and `neighbour-arrival-remesh.test.ts` (1) pass.
- `tsc --noEmit` core: clean. eslint (no CI job): main's merged files are clean; `world/index.ts` has 25 `import/order` errors that were already there at the run 10 head, none from the merge.
- Test files the branch added, by run (as listed at the run 10 head). New in run 10: `texture-slots.test.ts` (the WGSL three emits
  for the atlas read then the glass layer read: every `textureLoad` scaled
  by its own texture's size; two slots never share a texture; a material
  texture falls back to its slot's own stand-in; fails with the shared
  placeholder), `transparency-parity.test.ts` (the matrix's solid rows on
  the client, a display override's attenuation reaching the mesher, a block
  a display override makes a see-through solid keeps its face against
  glass), `local-lights/shadows.test.ts` (a disposed atlas leaves the slot
  on its own depth stand-in). Since run 9: `light-seams.test.ts` through
  the real light worker module (a roof of ice the server keeps opaque,
  relit on arrival, equals the drawn ice lit from scratch; an amber pane
  likewise; the rim removals), `display-blocks.test.ts`;
  `water-spill.test.ts` runs the generated WGSL of `waterLightNormalNode`
  (folds facing -z, +x and a diagonal take their wall's normal and its
  N.L; level surfaces, walls, undersides and the view from under water
  keep theirs; an eighth-a-block stream turns under a degree; the turn
  follows the spill weight) and pins `spillBody` at 1. Since run 7:
  `translucent-lattice.test.ts`, `chunk-normals.test.ts`, the lattice half,
  the layer-texel snap and an identical redraw in `csm-renderer.test.ts`,
  the lattice fork in `render-effects-world.test.ts`, holes in the face mean
  in `glass-caster.test.ts`; `branch-parity.test.ts` (23) and
  `mesh-packing-parity.test.ts` pass.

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
proof folder (its README lists them); 200% crops support them.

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
