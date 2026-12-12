---
name: voxelize-far-terrain
description: Configure the distant landscape in Voxelize. Use when extending views past loaded chunks, supplying floating terrain, or checking where far tree crowns and trunks stand.
library: "@voxelize/core"
library_version: "3.0.0"
sources:
  - packages/core/src/core/world/world-options.ts
  - packages/core/src/core/world/far-terrain.ts
  - packages/core/src/core/world/far-terrain-mesh.ts
  - packages/core/src/core/world/shading/far-strata.ts
  - server/world/far_terrain.rs
  - examples/client/src/main.ts
  - docs/docs/wiki/rendering/far-terrain.md
---

# Far terrain

Register a sampler on the server with `World::set_far_terrain`. Match the generator's surface heights at each tile sample, including the shared edge. Clients draw these tiles beyond loaded chunks when `farTerrainDistance` is positive. Its default is zero.

```ts
import * as VOXELIZE from "@voxelize/core";

const world = new VOXELIZE.World({
  farTerrainDistance: 384,
  farTerrainFloatingOnly: true,
  farTerrainSkyClasses: true,
  farTerrainStrata: { period: 20, thickness: 4, contrast: 0.24 },
});
```

Choose a tree anchor when configuring a world. Both switches default to false.

- `farTerrainFloatingOnly: true` keeps the distant islands and trees, with open air below them. It disables the far terrain floor, sea and seabed. Detailed chunks keep their water.
- `farTerrainSkyCanopy: true` keeps the distant ground and sea as well as the islands. Trees grow on the islands.

By default the descriptor's `skyMaterial` selects one material for every island. Independently, `farTerrainSkyClasses: true` reads the material index from each tile's `colors` byte per sample. Supply matching indices along shared edges. The ground and any floating slab above it share that index, so floating-only worlds can dedicate the byte entirely to the islands.

With either switch, canopy offsets start at the upper face in the tile's `sky` pair. A missing slab skips the tree. With both off, tree offsets start at `heights` even under a slab. Each world uses one anchor for all tree species.

For trunks at the finest detail, set bit 7 of the canopy kind only in the trunk cell and use a base step of one or two blocks. The lower seven bits index the server's tree materials. Check that crowns meet the detailed blocks at the transition, especially above water.

To echo layered geology beyond the chunks, set `farTerrainStrata` at construction. It defaults to false. Use `true` for gently sloping beds every 24 blocks. To match your sampler, supply a whole-block `period`, a smaller positive whole-block `thickness`, a `contrast` from 0 to 1 and an optional `rise` in blocks per step along x and z. Set `rise: [0, 0]` for level beds. Only the deep wall colour changes. The server still determines every voxel.

See the client settings in `examples/client/src/main.ts` and the worked sample in `docs/docs/wiki/rendering/far-terrain.md`.
