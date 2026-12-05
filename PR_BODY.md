# Lighting engine upgrade: coloured light through glass, leaves and water; smooth light on see-through blocks; tinted torchlight

Draft PR body (held for Ian's end-to-end review; do not merge). Branch
`agent/exp-glass`, on top of the render-upgrade merge (glass optics,
translucent sun shadows, lens flare, god rays, tone map). A consumer game shows it in a
staff-only showcase world (its own PR pins this branch).

## What the upgrade does

- **Coloured light through glass, leaves and water.** The sun's light
  through a see-through block is filtered by it (the translucent sun
  layer): a stained window lays its colours on the floor, square for square
  and lead node for lead node (an authored pattern is cast as drawn), stacked
  filters multiply (yellow then blue lands green, in either order), leaves
  dapple, ice and water tint what lies under them. A glass bucket now always
  draws split, so smooth panes cast too (27394aedd).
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

The consumer PR's `screenshots/dev/exp-glass/` (README, 1200x780 pairs, 200% crops):
chapel pools, the Checker Window (ruby/azure checker cast square for square
beside a plain pane's smooth light), the lantern court's tinted torchlight,
the ice cave, the pond tunnel, the glasshouse, filter-through with and
without the depth pass.

## Cost

See `PERF-PLAN.md`: what each effect adds per frame, memory (the coloured
light's layer: 24 MiB at the default shadow map size, only while on), the
mesher cost of smooth light, and the one-URL GPU bench the consumer ships
(`/exp-glass?glass=1&foliage=1&graphics=high&glassbench=1`) to price each
effect on a machine with a GPU. With every new flag off, frame time is
indistinguishable from the base it is built on (ABBA sessions, this host).

## Tests

Mesher face matrix and parity (Rust and wasm), light filters, block
overrides, the render-effects flags (each in no preset, nothing built or
drawn while off), smooth glass, the split for glass buckets, the warning for
glass drawn as a cutout, the glass depth flag. `cargo check --workspace
--all-targets`, `cargo test -p voxelize-mesher`, light propagation tests,
vitest core + postprocessing, tsc, the engine-boundary gate.
