---
name: voxelize-roads
description: Opt-in roads in Rust. Use when connecting doors, streets, paths, rails or bridges across chunks with fixed widths and terrain clearance.
library: "@voxelize/core"
library_version: "3.0.0"
sources:
  - server/world/generators/road.rs
  - examples/server/worlds/roads.rs
  - docs/docs/tutorials/intermediate/14-roads.md
---

# Routing between anchors

Build a server plan with `voxelize::RoadPlan::between` once per region. Pass ordered integer XYZ tread anchors, `voxelize::RoadOptions` and a stable protected-terrain callback. Choose width 1 for a rail strip, 2 for a pair of lanes biased toward positive coordinates or 3 for a centered causeway. The brush includes headroom. Handle planning errors before writing anything.

Use `plan.within(min, max)` with exclusive world XZ limits in each chunk. Choose registered materials by role, lane and step. Query `plan.surface(x,z)` for grading or exclusions. The example places rails and stops the piers at terrain. Keep other props away from the reserved headroom.

The cell edge value from `voxelize::RoadCell::sample(seed, size, x, z).edge()` traces streets near zero. Use the same seed and cell_size with nonzero winding to bias a planned route along them. Use a second smaller scale for grout. Keep all seeds and coordinates independent of chunk order.

For a connected street grid use `RoadCell::streets(seed, 64, width, min, max)?` per chunk. It returns unique world XZ cells with exclusive upper bounds. The caller controls surface elevations and protected lots. Use `voxelize::RoadPlan` for individual graded routes requiring obstacles, curbs or supports.
