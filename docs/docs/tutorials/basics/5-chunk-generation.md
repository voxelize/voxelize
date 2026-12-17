---
sidebar_position: 5
---

# Chunk Generation

![](../assets/beautiful-mountains.png)

Populate empty chunks with terrain using chunk stages. Each chunk goes through all stages in sequence.

## Using FlatlandStage

Voxelize includes a built-in `FlatlandStage` for flat terrain. Add it to the world's pipeline:

```rust title="src/main.rs"
use voxelize::{Block, FlatlandStage, Registry, Server, Voxelize, World, WorldConfig};

#[actix_web::main]
async fn main() -> std::io::Result<()> {
    let dirt = Block::new("Dirt").id(1).build();
    let stone = Block::new("Stone").id(2).build();
    let grass_block = Block::new("Grass Block").id(3).build();

    let config = WorldConfig::new()
        .min_chunk([-10, -10])
        .max_chunk([10, 10])
        .build();

    let mut world = World::new("tutorial", &config);

    {
        let mut pipeline = world.pipeline_mut();
        pipeline.add_stage(
            FlatlandStage::new()
                .add_soiling(stone.id, 10)
                .add_soiling(dirt.id, 2)
                .add_soiling(grass_block.id, 1),
        )
    }

    let mut registry = Registry::new();
    registry.register_blocks(&[dirt, stone, grass_block]);

    let mut server = Server::new()
        .port(4000)
        .registry(&registry)
        .build();

    server
        .add_world(world)
        .expect("Failed to add world to server");

    Voxelize::run(server).await
}
```

This creates layers from bottom-up:

- 10 layers of stone
- 2 layers of dirt
- 1 layer of grass block

:::tip
The curly braces around `pipeline_mut()` drop the pipeline reference automatically after use.
:::

## How Chunk Stages Work

Each stage implements the `ChunkStage` trait. The `process` method receives:

- `chunk` - The chunk to populate
- `resources` - Access to registry and world config
- `space` - Optional neighboring chunk data

Stages run in parallel across multiple threads.

```mermaid
flowchart LR
    subgraph Pipeline["Chunk Pipeline"]
        E[Empty Chunk]
        S1[FlatlandStage]
        S2[BiomeStage]
        S3[TreeStage]
        S4[LightingStage]
        D[Done]
    end

    E --> S1 --> S2 --> S3 --> S4 --> D

    style E fill:#e5e7eb,stroke:#9ca3af
    style D fill:#10b981,stroke:#059669,stroke-width:2px
    style S1 fill:#fbbf24,stroke:#f59e0b
    style S2 fill:#fbbf24,stroke:#f59e0b
    style S3 fill:#fbbf24,stroke:#f59e0b
    style S4 fill:#fbbf24,stroke:#f59e0b
```

## Custom Stages

Here's a simplified version of how `FlatlandStage` works internally:

```rust title="Custom Flatland Stage"
use voxelize::{ChunkStage, Chunk, ResourceResults, Space, VoxelAccess, Vec3};

pub struct MyFlatlandStage {
    height: i32,
    top: u32,
    middle: u32,
    bottom: u32,
}

impl ChunkStage for MyFlatlandStage {
    fn name(&self) -> String {
        "MyFlatland".to_owned()
    }

    fn process(&self, mut chunk: Chunk, _: ResourceResults, _: Option<Space>) -> Chunk {
        let Vec3(min_x, _, min_z) = chunk.min;
        let Vec3(max_x, _, max_z) = chunk.max;

        for vx in min_x..max_x {
            for vz in min_z..max_z {
                for vy in 0..self.height {
                    if vy == 0 {
                        chunk.set_voxel(vx, vy, vz, self.bottom);
                    } else if vy == self.height - 1 {
                        chunk.set_voxel(vx, vy, vz, self.top);
                    } else {
                        chunk.set_voxel(vx, vy, vz, self.middle);
                    }
                }
            }
        }

        chunk
    }
}
```

## Using Space for Neighboring Chunks

When a stage needs data from surrounding chunks (for trees, caves, etc), use `Space`:

```rust title="Stage with Neighbors"
impl ChunkStage for MyStage {
    fn neighbors(&self, _: &WorldConfig) -> usize {
        3
    }

    fn needs_space() -> Option<SpaceData> {
        Some(SpaceData {
            needs_lights: true,
            ..Default::default()
        })
    }

    fn process(&self, chunk: Chunk, _: ResourceResults, space: Option<Space>) -> Chunk {
        let space = space.unwrap();
        space.get_sunlight(...);
        chunk
    }
}
```

:::info
Using `Space` slows generation since neighboring chunks must be processed first.
:::

## Reacting to edits after generation

A running simulation can see a block before the next queued edit reaches it.
When visiting scattered positions, make one projection of the pending writes
and skip positions whose contents are about to change.

```rust
use std::collections::HashSet;
use voxelize::{Chunks, Vec3};

fn unclaimed(chunks: &Chunks, probes: &HashSet<Vec3<i32>>) -> usize {
    let edits = chunks.pending_updates_matching(|p| probes.contains(p));
    probes.len() - edits.len()
}
```

The result maps positions to raw voxel values. Zero means a queued removal.
An absent position has no matching pending write. Staged, queued and parked
edits count, and an external edit wins over a simulation update at the same
position. The predicate can run more than once per position. For a single
inclusive box use `pending_updates_in_bounds(min, max)`. Both calls leave the
queues untouched. Read the committed voxel again before acting on a later tick.

## Paths across chunk borders

The optional `voxelize::paths` module plans a strip between two deck
anchors in world coordinates. `Route::new(a, b)?` gives a one-block
direct connection. A stage can share the same footprint with a route
follower or use it to test terrain before writing any blocks.

```rust
use voxelize::{Chunk, paths::{Alignment, Axis, Part, Piers,
    Profile, Route, RouteError, RouteOptions}};

fn crossing(chunk: &mut Chunk, solid: impl Fn([i32; 3]) -> bool,
            ids: [u32; 5]) -> Result<usize, RouteError> {
    let route = Route::between([-29, 32, 0], [28, 36, 8], RouteOptions {
        width: 2,
        alignment: Alignment::Elbow { along: Axis::X, landing: 3 },
    })?;
    if route.obstruction(3, solid).is_some() {
        return Ok(0);
    }
    let profile = Profile {
        trim: true, rail_height: 1,
        piers: Some(Piers { every: 7, depth: 24 }),
    };
    Ok(route.stamp(chunk, profile, |tile| match tile.part {
        Part::Deck if tile.weave(2) => ids[0],
        Part::Deck => ids[1],
        Part::Trim => ids[2],
        Part::Rail => ids[3],
        Part::Support => ids[4],
    }))
}
```

Both ends are inclusive. Heights are floor voxels. Each step rises
at most one voxel. A steeper climb needs a longer approach. For even
widths the extra lane is on the positive cross axis, so reversing the
endpoints gives identical writes. An offset elbow needs at least
`2 * max(landing, 1) + width` stations, including both anchors. In the
example a two-lane bend and two three-station landings need eight stations
along X. If a shorter span returns `RouteError::NoTurnSpace`, shorten the
landings or request fewer lanes. Aligned anchors need no bend.
The crossing above uses
a two-lane stair and a trim and rail on each side. A stage can instead
place a central guide by inspecting `tile.lane` or a shaped tread by
comparing adjacent `route.section(u)` heights.

Adjacent sections share at least `width` deck tiles. When a two-wide
walk moves one block sideways the connecting row has three tiles. To
walk two characters through the turn, pick the lowest and highest shared
cross coordinates, then turn across the connecting row. A winding route
returns to the chord one station before each anchor. Its guard strips
follow the outside of the bend even across chunk boundaries.

Every worker must use the same full-world terrain function for
`obstruction`. It returns the first blocked headroom voxel. Try another
alignment or skip that connection on **all** workers. Never choose a
detour from one partly filled chunk. `stamp` clips to the owning chunk,
preserves occupied voxels and ends each support at its first contact.
`Route::visit` accepts inclusive XZ bounds and an independent callback
for stages replacing the surface or using a bulk writer. Both evaluate
the neighbouring sections at a seam. Saved chunks retain their edits.

For natural networks create `let field = CellField::new(42, 48);`.
`field.road(x, z, 3)` tests a three-wide connected boundary between
Voronoi cells. `field.sample(x, z)` returns the site ID and the difference
between the two nearest distances (F2 − F1) in voxels. Pick a material per
site, then use a small gap to draw mortar or wear along the edges.
For a winding connection between fixed anchors choose
`Alignment::Winding { cells: field, amplitude: 4 }`. The offset is smooth
between knots and fades to zero at both ends. The sampler and route
have no mutable random stream or per-tile allocations.
