---
sidebar_position: 5
---

# Far terrain

Voxelize draws sampled terrain beyond loaded chunks when the server registers a sampler with `World::set_far_terrain` and the client sets a positive reach in blocks.

```ts title="Floating forests in examples/client/src/main.ts"
import * as VOXELIZE from "@voxelize/core";

const world = new VOXELIZE.World({
  farTerrainDistance: 384,
  farTerrainFloatingOnly: true,
});
```

Change the reach at runtime with `world.farTerrainDistance`. Its default of zero disables the layer. A server without a sampler draws no far terrain at any distance.

Choose the landscape at construction. These options affect the far layer only. Detailed chunks keep their real terrain and water.

| Option | Distant landscape | Trees grow on |
| --- | --- | --- |
| Both off (default) | Ground, sea, seabed and any floating slabs | Ground |
| `farTerrainSkyCanopy: true` | Ground, sea, seabed and any floating slabs | Slabs |
| `farTerrainFloatingOnly: true` | Floating slabs over open air | Slabs |

Floating-only mode implies `farTerrainSkyCanopy`. Its shadow map uses the slabs and their trees. It skips the far water depth map.

## Where trees stand

The server returns one terrain height, one optional floating slab and one optional canopy record per sample. For trees anchored to floating land, measure offsets from the slab's upper face. A missing slab leaves the cell treeless.

For example, a sample with the following values draws the same tree at two possible elevations.

| Tile field | Value | Meaning |
| --- | --- | --- |
| `heights` | 43 | Terrain surface |
| `sky` | `[200, 180]` | Floating land from y 180 to y 200 |
| `canopy` | `[12, 7, 255, 128]` | Crown offsets of 12 and 7 blocks, full coverage, species zero with a trunk |

The default places the crown at y 50–55 on dry terrain. With `farTerrainSkyCanopy: true` the crown spans y 207–212 and the trunk reaches from y 200 to y 207. Cells one or two blocks wide draw trunks. Coarser cells retain crowns and use coverage to preserve forest density.

When constructing `FarTerrain` directly, the corresponding options are `skyCanopy` and `floatingOnly`. Both entry points use the same tile format and the species in the descriptor's `trees` table.
