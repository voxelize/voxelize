# Ambient particle sweeps

Ambient site schedulers and ambient block emitters use `world.getVoxelAt` by
default. On a chunked world, resolve consecutive reads in a row together.

```ts
import { setAmbientSweepMode } from "@voxelize/particles";

setAmbientSweepMode(world, "chunks");
// Restore individual world queries at any time.
setAmbientSweepMode(world, "voxels");
```

This setting takes effect for all schedulers on that world at their next
update. Use chunk mode when `world.options.chunkSize` is a positive integer,
`world.getChunkByCoords(cx, cz)` returns a loaded chunk or undefined, and
`chunk.getVoxel(x, y, z)` takes world coordinates and returns the same id as
`world.getVoxelAt(x, y, z)`. A missing chunk must mean air.

At a radius of 40 horizontally and 24 vertically, centred on x = 0 with
16-wide chunks, the sweep reads 321,489 cells through 23,814 chunk lookups.
The order, frame budget and emission clock stay the same. Each run reads a
fresh chunk reference so the next sweep sees replacements and unloads.
Block edits still recheck the voxel and its six neighbours immediately.
