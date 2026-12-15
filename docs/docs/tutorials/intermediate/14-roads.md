---
sidebar_position: 14
---

# Roads across chunks

A road plan is a Rust value. Nothing runs until a generator or world system requests one. The result contains world coordinates and roles. Place registered blocks there with the usual chunk writes during generation or queued voxel updates at runtime. Physics, saves, breaking, lighting and replication then work like any other block.

```rust
use voxelize::{RoadOptions, RoadPlan};

let plan = RoadPlan::between(
    &[[-25, 61, 8], [3, 63, 8], [3, 63, -22]],
    RoadOptions { width: 2, ..Default::default() },
    |[x, y, z]| protected(x, y, z),
)?;
for tile in plan.within([min_x, min_z], [max_x, max_z]) {
    let [x, y, z] = tile.at;
    chunk.set_voxel(x, y, z, palette(tile));
}
```

Use integer deck anchors in order. Width 1 suits a track. Width 2 occupies offsets 0 and +1 on the perpendicular axis even when walking west or south. Width 3 occupies −1 through +1. The maximum width is 32. A square brush fills bends and emits each cell once. The planner grades in whole steps and rejects excessive rises or conflicting grades. Insert an intermediate anchor for a landing.

The protected-cell callback must see identical terrain from every chunk, including neighbors. Report any block that must survive, including unloaded cells at runtime. It tests deck and headroom, routes around obstructions with a bounded cardinal search and stops supports on contact. An occupied door, impossible grade or exhausted budget returns an error before any placement. Split long regions at shared anchors and cache the result. The upper XZ bounds are exclusive.

For a guard wall, set rail_height to 1. This includes a curb alongside the deck and one course above it, leaving the ends open. Use support_every and support_depth for bents. Map step and lane to stripes, ties and alternating motifs. Use surface(x,z) to reserve a road before planting trees. See examples/server/worlds/roads.rs.

For district streets, sample `RoadCell::sample(seed, 64, x, z).edge()` at world coordinates. This is F2 − F1 in blocks. Values below 2 trace irregular connected boundaries. Use the cell id to select the interior material. For a constant-width street, pick junction anchors on that field and set cell_size to 64 and winding to 80. This makes a route cheaper near boundaries. Zero winding skips noise entirely. Sample the field again with a smaller size such as 4 for worn paving and cobble joints. Both scales work through zero and across negative chunk seams.

For a temporary crossing in a saved world, reserve a distinct block stage. During setup, call `world.chunks_mut().set_discard_on_load(Some(is_temporary))` with a predicate of type `fn(u32) -> bool` over packed voxels. Only use this for single solid cells without attachments. The loader removes matching stages before meshing and rebuilds heights on changes. Runtime teardown still belongs to the system that placed the crossing. Leave this unset for permanent roads.
