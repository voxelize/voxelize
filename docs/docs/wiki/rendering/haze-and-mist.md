---
sidebar_position: 8
---

# Haze and Ground Mist

Two layers of air lie between the camera and what it looks at, on top of the fog that hides the edge of the loaded chunks. Both take the colour of the sky behind a surface, its glow round the sun included, so far things melt into the sky instead of into one flat colour. Both are off until you turn them on.

- **Haze** (`aerialHaze`) is the air itself: thin, hundreds of blocks deep. Each ridge sits a step paler than the one before it.
- **Ground mist** (`groundMist`) is a layer a few blocks deep over water and low ground. Trees and roofs stand out of it.

Chunks, water, clouds, instanced entities and every node material with `fog` on (the default) are seen through them. Additive materials only fade. Under rock (`fogVerticalBlend`) and under water neither is drawn.

## Example: A Misty Morning

```ts title="Every Frame, After world.update"
const { groundMist, groundMistBanks, groundMistLook } =
  world.chunkRenderer.uniforms;
const hour = (world.time / world.options.timePerDay) * 24;
const isMorning = hour > 4 && hour < 8;

// Haze per block at the base, the height of the base, the height over which
// it thins by e, and the most of a surface that it may cover.
groundMist.value.set(0.12, WATER_LEVEL, 1.5, isMorning ? 0.7 : 0);

// How strong the banks and gaps are, how many blocks from one to the next,
// and how far they have drifted along x and z.
groundMistBanks.value.set(0.6, 36, world.time * 0.3, 0);

// How many blocks round the camera stay clear of it, and how much of the
// colour of the sky it takes on: 0 is a grey as bright as the sky, 1 the sky.
groundMistLook.value.set(10, 0.3);
```

Ease the density in and out rather than switching it. Without mist (a `w` of 0) a fragment pays for one comparison.

## Choosing the Numbers

The engine follows every line of sight through the layer exactly, so the same mist is a thin sheet from a tower and closes in with distance for somebody who stands in it. What you choose is how far one sees down there:

| Density at the base | Half of it is hidden after |
| ------------------- | -------------------------- |
| 0.03                | 23 blocks                  |
| 0.06                | 12 blocks                  |
| 0.12                | 6 blocks                   |

The base is the lowest ground that has mist, usually the surface of the water. With a height of 1.5 there is a quarter of it two blocks up and hardly any at six, so a lawn over a river stays clear to play on while the river is covered. Raise the height as the density falls and it looks as if it lifted.

Banks (`x` of `groundMistBanks`) make it up to that much thicker and thinner from place to place: 0 is an even layer, 1 leaves bare gaps. They are read where the line of sight goes through the mist, not where it ends, so two things behind one another stand in the same bank. Move `z` and `w` with a clock that all players share, and all of them see the same banks.

Two numbers of `groundMistLook` decide whether it is a breath or a veil. Left at their defaults (0 and 1) the mist starts at the lens and has the colour of the sky behind it, so a red sunrise paints everything in it red. With a few blocks kept clear (`x`) the ground a player stands on stays as it is and the mist lies further out. With little of the sky's colour (`y`) it is pale with a hint of warmth, and what stands in it keeps its own colours. The most it may cover (`w` of `groundMist`) is the third: under 0.75 nothing ever drowns in it.

## Haze

```ts title="Once"
// Haze per block of path, base, the height over which it thins, the most.
world.chunkRenderer.uniforms.aerialHaze.value.set(0.001, 64, 140, 0.4);
```

Haze is thinned by the height at the middle of the line of sight, which is right for air that is far deeper than the land is high. Do not use it for a low layer: from a hill there would be none of it in the valley.
