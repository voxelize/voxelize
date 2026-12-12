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
  farTerrainStrata: { period: 20, thickness: 4, contrast: 0.24 },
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

## Layered cliffs

Set `farTerrainStrata: true` at construction for gently sloping beds in the deep material of distant walls. This works with ground and floating land. When constructing `FarTerrain` directly, use `strata`. Both default to false, which omits the shading work.

Pass an object to match the scale and slope of your generator's layers. All fields are optional.

| Field | Default | Meaning |
| --- | --- | --- |
| `period` | 24 | Whole blocks between beds, at least 2 |
| `thickness` | 5 at the default period | A fifth of the period rounded to the nearest block, at least 1. Set any positive whole number below the period. |
| `contrast` | 0.2 | Fraction of linear colour removed inside a bed, from 0 to 1 |
| `rise` | `[1 / 16, -1 / 32]` | Vertical change per block along x and z. Use `[0, 0]` for horizontal beds. |

The shader counts whole voxels from the world origin across tile boundaries and detail levels. Layers lose contrast as their width approaches a pixel. They need no extra tile data or draw calls. Nearby chunks keep their actual blocks, so match the settings to their generation.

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
