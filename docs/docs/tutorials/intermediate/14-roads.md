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

Use integer deck anchors in order. Width 1 suits a track. Width 2 occupies offsets 0 and +1 on the perpendicular axis even when walking west or south. Width 3 occupies −1 through +1. The maximum width is 32. A square brush fills bends and emits each cell once.

The inside of a rising turn is shorter than the centerline. If the two flights would meet at a double step, the planner redistributes the rise across adjacent lanes while keeping the centerline and both entrances fixed. It checks headroom again at each adjusted tread. Use the height on each tile when placing stairs and supports. If even the shortest lane cannot fit the rise, the plan returns `RoadError::Grade`. Move the bend or add a landing.

The protected-cell callback must see identical terrain from every chunk, including neighbors. Report any block that must survive, including unloaded cells at runtime. It tests deck and headroom, routes around obstructions with a bounded cardinal search and stops supports on contact. An occupied door, impossible grade or exhausted budget returns an error before any placement. Split long regions at shared anchors and cache the result. The upper XZ bounds are exclusive.

For a guard wall, set rail_height to 1. This includes a curb alongside the deck and one course above it, leaving the ends open. Use support_every and support_depth for bents. Map step and lane to stripes, ties and alternating motifs. Use surface(x,z) to reserve a road before planting trees. See examples/server/worlds/roads.rs.

For a district grid use the Voronoi boundaries directly. Each call includes a width-dependent border in its inputs and returns each street tile in the requested rectangle once. Adjacent chunks can run in any order. Use the same terrain sampler at shared boundaries. The grid is a horizontal mask, so the generator controls grading and lot exclusions.

```rust
use voxelize::RoadCell;

for [x, z] in RoadCell::streets(seed, 64, 2, [min_x, min_z], [max_x, max_z])? {
    let stone = RoadCell::sample(seed, 4, x, z);
    if !protected(x, grade, z) {
        chunk.set_voxel(x, grade, z, if stone.edge() < 0.4 { grout } else { paver });
    }
}
```

`edge()` measures F2 − F1 in blocks. Near zero the two closest sites are nearly equidistant. The street grid follows changes of nearest site to keep corners connected even at width one. For an individual route between doors, set `RoadOptions.winding` to 90 and `cell_size` to 16 to bias the search toward small edge distances. Zero winding skips noise entirely. Use a finer scale for joints and the cell id for individual tile variations.

For a temporary crossing in a saved world, reserve a distinct block stage. During setup, call `world.chunks_mut().set_discard_on_load(Some(is_temporary))` with a predicate of type `fn(u32) -> bool` over packed voxels. Only use this for single solid cells without attachments. The loader removes matching stages before meshing and rebuilds heights on changes. Runtime teardown still belongs to the system that placed the crossing. Leave this unset for permanent roads.
