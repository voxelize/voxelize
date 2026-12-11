# Perf: win back the frame-time regression (hidden-object walks, the coloured-light layer, settled lights, terrain slots, mean texels)

Ian, 10 Dec: "performance is one of the things i pride about voxelize, can't
be regressing like that." Rule from now on: no frame-time regressions; the
consumer game's dense terrain world stays inside the 120 Hz budget (8.33 ms of
loop work per frame), ideally back near the 2 Dec median of 6.7 ms.

Engine half. The consumer game's PR (`agent/perf`) pins this branch and
carries the consumer half (music synthesis in a worker, block-entity upkeep).

## Update (11 Dec 03:40 UTC): the fixes are on main

voxelize main has since taken the same six fixes as separate commits from
Ian's own session (cc523b79a, 4c33dc4af, 8fffe7de8, 5f65fde38, bd88d62dc,
fa951edd7) and the water work this branch had left out. Main is merged into
this branch (8c1bd71c8) and they merged as identical content. **What this PR
adds over main now:** the frame-work census (a CPU-side perf guard that runs
in CI with no GPU), the frame-budget rule's section on walking only what is
drawn, and the measurements below. Further cuts land here as they are
measured.

## What changed (one commit per fix)

| Commit | Fix | Reported on Ian's Mac (his local session) |
|---|---|---|
| efe287606 | **GPU terrain buckets reuse freed room at any size** (`FreeRanges`): freed stretches merge with their neighbours, a request is carved from the smallest that holds it; a slot whose section remeshes under 75% of its capacity gives its tail back; room freed at the end pulls the end back; freed record ids are reused oldest first. Before, a freed slot could only be taken by a section of the same size (within 30%), so a traveller's bucket held a third of itself free and still grew. | terrain memory fix (bucket growth) |
| 640c59212 | **Streaming reuses each chunk's section keys** (`Chunk.sectionKeys`; `setSectionReveal(..., key)` takes an optional precomputed key, default unchanged). | garbage 147 -> 130 MB/s |
| 5229a24ba | **Mean texels wait for a slot's first paint, not every frame.** A still-unpainted see-through face reset the generation, so every frame read every see-through block's texels back from the atlas for as long as the slot stayed unpainted (missing art). Now the read waits for `AtlasTexture.paintedRangeCount` (new getter) to move. | (part of the walk/light numbers) |
| bbec08106 | **The coloured-light layer's passes walk only its casters.** Each translucent-caster pass is a full scene render (up to four per near-cascade redraw); every one walked the whole world to reject all but a few see-through meshes. The casters are collected once per redraw and swapped in as the scene's children (restored in `finally`); nothing see-through in the scene = one clearing pass. | coloured-light pass 1.5 -> 0.85 ms |
| 36fb91fb6 | **LightShined rests settled roots and passes over hidden ones.** A root whose lights all stand on the sampled colour (landed within 1/1024), with nothing shined nested below it, is not walked again until its sample or subtree changes; hidden roots are skipped and take their light outright when shown again. | light pass 0.08 -> 0.02 ms (small scene) |
| 11f8fc1ae | **`updateShownMatrixWorld(node, force)`** (new export, `utils/shown-matrix-walk.ts`): three's world-matrix walk minus hidden subtrees; a skipped child is flagged when its parent moved and recomputes on the walk of the frame it is shown. `InstancedEntityRoster` uses it (mostly empty, hidden meshes) and no longer allocates a stack per frame. | walk 0.27 -> 0.13 ms (small scene, with the consumer's block entities) |

All of it is default behaviour with no visual change: same pixels, less work.
No consumer-specific code in the engine (the engine boundary check is clean on
the code).

## What was left out of Ian's working-tree patch (not perf)

Ian's exported patch also carried Water 2.0 look work in progress. Left out,
for its own PR:

- `world/water-optics.ts` + test (waterline lens span, turbid scatter),
  `world/water-settings.ts` (waterline `lensDepth` default 0.3 -> 0.2),
  `shading/sky-fog.ts` (two-share turbid underwater fog),
  `shading/chunk-uniforms.ts` (`underwaterTurbid` uniform),
  `docs/docs/wiki/rendering/water.md`, `skills/voxelize-water/SKILL.md`.
- `world/index.ts`: the waterline/turbid hunks (lens axes, `updateWaterline`
  returning the eye, the fluid filter in `measureWaterlineRest`). Only the
  mean-texel and section-key hunks were taken.
- Kept although they sit beside the water work: `render-effects-world.test.ts`
  (its only change is the mean-texel test) and `textures.ts`
  (`paintedRangeCount`, which the mean-texel fix reads).

## Tests

- vitest on every touched file: free-ranges, gpu-terrain-bucket,
  csm-renderer, render-effects-world, light-shined, instanced-entity-roster,
  shown-matrix-walk: 7 files, 130 tests, all pass.
- `frame-work-census.test.ts` (new): passes on this branch; run against
  main's engine (39ddb4b53) it fails on all four counts it guards.
- `@voxelize/core` build incl. `tsc --emitDeclarationOnly`: 0 errors.
- eslint/prettier on touched files: no new findings vs base 39ddb4b53;
  engine boundary check clean.

## Measurements: deterministic A/B (CPU side, same scene, main vs this branch)

`packages/core/src/core/world/frame-work-census.test.ts` builds one dense
synthetic world (a 450-chunk disc; 500 pieces of furniture, 85% of them
hidden because their chunks were left behind; 60 walking creatures; a
warmed instanced roster of 150 mostly empty pools; 40 see-through panes)
and flies it frame after frame through the loop's CPU-side passes: the
world-matrix walk, the LightShined pass, and the shadow cascades with the
coloured-light layer, through a renderer stub that walks a scene the way
three's render lists do. `VOXELIZE_FRAME_BENCH=<file>` times each pass.

Same file run against 39ddb4b53 and this branch, alternating, 3 rounds x 5
runs x 120 frames, median ms per frame (node on the agent host; the ratios
are the claim, not the absolute numbers):

| Pass | main | this branch | change |
|---|---|---|---|
| World-matrix walk | 0.174 ms | 0.120 ms | -31% |
| LightShined pass | 0.367 ms | 0.072 ms | -80% |
| Shadow cascades + coloured-light layer | 0.705 ms | 0.357 ms | -49% |
| **total** | **1.244 ms** | **0.557 ms** | **-55%** |

Counted work per frame: matrix updates 2,762 -> 1,982; light writes 3,500
-> 148; light traversals 3,780 -> 81; objects the coloured-light passes walk
18,528 -> 160 (the shadow passes' own walks unchanged at 9,264).

The consumer's own A/B (its block-entity upkeep on `updateShownMatrixWorld`
and `StaticGroup`, music synthesis in a worker) is in its PR: block-entity
upkeep 0.73 -> 0.06 ms a frame; a 12-pitch music cue's start held the main
thread 373-391 ms (longest stall 70 ms) before, 0-3 ms after.

Reported by Ian's local session on his Mac (not re-measured here):
coloured-light pass 1.5 -> 0.85 ms; streaming garbage 147 -> 130 MB/s.

A scripted in-world flight on a shared GPU pod was tried and dropped as a
measure: loop time there is dominated by the headless GPU process's
back-pressure (`writeBuffer`/`writeTexture`), +-30% run to run, too noisy to
resolve a 1-2 ms change.

## Perf guard

`frame-work-census.test.ts` holds the dense world's per-frame counts to
`frame-work-census.json` (fails past +15%; `VOXELIZE_FRAME_CENSUS_UPDATE=1`
re-pins, with the reason in the commit). It needs no GPU and no clock, so it
runs wherever the engine's vitest suite runs (this repo's CI, and the
consumer's voxelize gate). The frame-budget rule gains a section on walking
only what is drawn.
