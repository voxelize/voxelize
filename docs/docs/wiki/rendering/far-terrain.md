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
  farTerrainSkyClasses: true,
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

## Materials for floating land

By default the descriptor's `skyMaterial` selects one material for all floating land. Set `farTerrainSkyClasses: true` to choose a material per sample. When constructing `FarTerrain` directly, set `skyClasses: true`.

The server writes the zero-based index into the descriptor's `materials` table at `tile.colors[j * size + i]`. Each slab uses that material on its top, sides and underside. The final row and column supply the neighbouring slab's exposed steps, so their indices must match the adjacent tile. An index above the last material selects the last one.

This option shares the existing sample with the ground. In floating-only mode the byte is free for the slab. With both layers visible, they use the same index at a given x and z. Tree species still use the separate canopy record.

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
