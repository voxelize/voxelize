# HDR, exposure and colour grading: `world.rendering.hdr`

Draft PR body (held for review; do not merge). Branch `agent/exp-hdr` on
voxelize main c8ef8a6ba (the lighting engine upgrade, #158). A consumer
game's PR pins this branch and maps its graphics presets and its worlds'
looks onto the API.

## What it does

A world's frame is drawn in linear HDR and brought to the screen the way a
camera makes a photograph: light keeps its value past white to the end of
the frame, the eye adapts between darkness and daylight, the brightest
light blooms (taking its energy from the source), one filmic curve rolls
highlights off in their own colour instead of clipping them flat, and a
grade gives each world its colour mood for the hour and for the dark.

All of it is one documented, typed, opt-out API on the world:

```ts
world.rendering.hdr.bloom.enabled = false;           // one line
world.rendering.hdr.exposure.compensation = 0.5;     // half a stop brighter
world.rendering.hdr.grade.day = { temperature: 0.15, saturation: 1.1 };
world.rendering.setHdr(VOXELIZE.HDR_QUALITY_PRESETS.medium);
```

A world that sets nothing gets `DEFAULT_HDR_SETTINGS`: an HDR frame, the
eye's adaptation, the `filmic` tone map, the bloom and a neutral grade.
The postprocessing package's `HdrEffects` draws it:

```ts
const hdr = new HdrEffects({ source: world.rendering, camera });
const composer = new EffectComposer(renderer, hdr.isHdr ? { frameBufferType: THREE.HalfFloatType } : {});
composer.addPass(new ScenePass((r, target) => world.renderFrame(r, camera, target)));
composer.addPass(new EffectPass(...hdr.effects)); // meter, bloom, tone map, grade
```

Docs page: `docs/docs/wiki/rendering/hdr-and-color-grading.md`. Runnable
example: `examples/client` (`?graphics=low|medium|high`; a grade of its
own with time-of-day keys and a dark grade; `B` toggles the bloom, `E`
pins the exposure).

## Pipeline order and colour spaces

| # | stage | colour space | where |
| --- | --- | --- | --- |
| 1 | scene: opaque, then the blended layers (water, glass) | linear HDR (half float) | `World.renderFrame` |
| 2 | bloom: the light above `bloom.threshold` measured in exposed units, spread by the lens, the spread share taken from the source | linear HDR | `HdrEffects.bloom` (`BloomEffect` `composite: "conserve"`) |
| 3 | exposure: `exposure.compensation` + the eye's adaptation | linear HDR | `HdrEffects.meter` (metered), applied in `HdrEffects.toneMap` |
| 4 | tone map: one curve (`tonemap.operator`) | linear HDR in, display-linear 0..1 out | `HdrEffects.toneMap` |
| 5 | grade: the world's grade for the hour and the eye | display (sRGB-encoded while graded, handed on linear) | `HdrEffects.grade` |
| 6 | output | sRGB, encoded once by the pass that draws to the screen | `EffectPass` |

The interface (DOM) is laid over the canvas: never tone mapped or graded.
Water, AO and any other scene effect output linear HDR into stage 1 and
neither tone map nor encode themselves.

Order decision: the exposure multiplies in the tone-map stage, after the
bloom and after any lens effect a host places between them (flare, god
rays), so whatever a lens adds is exposed with the scene. The bloom's
threshold is measured on exposed light (`exposure × luminance`) while the
glow stays in scene units, which makes "bloom, then exposure" equal to
"exposure, then bloom": what blooms is what shows brighter than white,
whatever the eye's adaptation, and the energy taken equals the energy
spread.

With `hdr.enabled: false` (an 8-bit frame) stages 2-4 reduce to the
engine's frame before this work: light capped at white as it is drawn, the
bloom screened from what reaches near white, no exposure or tone map; the
grade applies.

## The public API (core, `world.rendering.hdr`, type `HdrSettings`)

Every field has JSDoc (meaning, range, default) in
`packages/core/src/core/world/hdr.ts`.

| field | type | default | what it does |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | linear HDR (half-float frame, light past white kept); false: the 8-bit frame. Read when `HdrEffects` is built. |
| `exposure.compensation` | stops | 0 | on top of the adaptation (or alone while it is off) |
| `adaptation.enabled` | boolean | `true` | meter and adapt on the GPU |
| `adaptation.target` | scene-linear luminance | 0.18 | the metered log-average shown unchanged |
| `adaptation.strength` | 0..1 | 0.7 | share of a change of light made up (night stays night) |
| `adaptation.minExposure` / `maxExposure` | stops | -2 / 2.5 | limits |
| `adaptation.toBrightSeconds` / `toDarkSeconds` | s | 0.6 / 2.5 | time constants (dark to bright faster) |
| `adaptation.deadband` | stops | 0.15 | metered changes inside it move nothing (no pumping) |
| `adaptation.centerWeight` | 0..1 | 0.5 | centre-weighted metering |
| `tonemap.operator` | `filmic` \| `agx` \| `aces` \| `neutral` \| `highlights` | `filmic` | the one curve |
| `tonemap.knee` | 0..0.95 | 0.7 | `filmic`/`highlights` shoulder start |
| `tonemap.desaturation` | 0..1 | 0.15 | `filmic`: light far past white toward white |
| `bloom.enabled` | boolean | `true` | off: no blur chain at all |
| `bloom.threshold` / `knee` | exposed linear | 1 / 0.5 | what blooms, and the soft ramp |
| `bloom.strength` | 0..1 | 0.15 | share of the light above the threshold spread |
| `bloom.radius` | 0..1 | 0.65 | width |
| `bloom.levels` | int | 6 | mip levels (read when built) |
| `grade.enabled` | boolean | `true` | |
| `grade.day` | `Partial<ColorGrade>` | neutral | the day's grade |
| `grade.keys` | `{ at, grade }[]` | `[]` | grades by the time of day (fraction of the day), blended, wrapping midnight |
| `grade.dark` | `Partial<ColorGrade>` \| null | null | blended in by the eye's darkness (daylight at the camera) |
| `grade.darkBelow` / `dayAbove` / `darkSeconds` | | 0.12 / 0.55 / 1.4 | |

`ColorGrade`: `lift`, `gamma`, `gain` (RGB), `brightness`, `contrast` +
`pivot` (S-curve keeping black and white), `stretch`, `saturation`,
`vibrance`, `temperature`, `tint` (white balance keeping luminance),
`shadowAmount`, `shadowRange`, `shadowTint`. An optional 3D LUT goes to
`HdrEffects` (`lut`).

Also: `World` option `hdr` (a patch at construction), `world.rendering.setHdr(...patches)`,
`world.rendering.resetAdaptation()` (snap for captures and teleports),
`HdrEffects.meter.stepSeconds` (a fixed adaptation step per frame for
frame-stepped capture rigs), `world.daylightAt(position)`.

## Presets (`HDR_QUALITY_PRESETS`, named bundles of the same settings)

| preset | frame | eye adaptation | tone map | bloom |
| --- | --- | --- | --- | --- |
| `low` | 8-bit | off | none | screened from near-white, 5 levels |
| `medium` | half float | on | `filmic` | conserving, 5 levels |
| `high`, `ultra` | half float | on | `filmic` | conserving, 6 levels |

Every preset grades. `POST_QUALITY_PRESETS` keeps the flare and god rays;
its `hdr`/`toneMap` are documented as the hand-built chain's.

## Root causes (each in its commit)

1. **Light past white was compressed in the middle of the frame.** The
   chunk fragment tone-maps its light multiplier through an ACES fit that
   flattens at ~1.03, the far terrain does the same, and the CPU twin for
   whole objects (`composeEntityLight`, `LightShined`) followed it and then
   capped entities at 1: a tone map before the tone map, so a frame could
   not hold bright light however its buffers were stored. With HDR on (the
   `hdrLight` chunk uniform, `lightResponse`), the response is the fit up
   to 1 and its tangent past it (continuous in value and slope): diffuse
   daylight looks exactly as before, and bright light keeps growing for
   the one final tone map; the entity cap applies on 8-bit frames only.
2. **No exposure or eye adaptation existed.** `AutoExposureEffect`: a
   64x36 grid of four-tap cells (log luminance, centre-weighted, clamped to
   [1/4096, 64]) in one compute dispatch, summed by one 256-thread
   workgroup that steps the adapted log luminance (faster toward bright,
   dead band, limits) and writes the exposure to a 1x1 texture the tone map
   and the bloom read. No readback, so the frame never waits; without
   compute, or before the first meter lands, the exposure is the
   compensation alone (a guard against an unwritten texel's 0).
3. **The tone maps were per channel**, so a bright orange (lava, a sunset
   disc) skewed to yellow and white. `filmic` compresses the brightest
   channel and scales the others with it (hue held), the identity below
   the knee (the frame's graded look kept), a rational shoulder that
   reaches white only at infinity (detail kept among bright values), and a
   path to white by how much light the shoulder held back.
4. **The bloom added energy** (a high pass screened over the frame: lit
   areas grew halos and the frame went milky). `composite: "conserve"`
   takes the spread share from each pixel and lays it back blurred; only
   the light above the threshold (soft knee) spreads.
5. **Grades lived in each host.** `ColorGradeEffect` and the core's
   resolver (`gradeForTime`, `resolveColorGrade`, `easeDarkness`) make a
   world's grade data: a day grade, keys by the hour, a dark grade by the
   daylight at the eye.

## Perf

PERF_TABLE_PLACEHOLDER

## Shared files touched

Engine: `core/world/index.ts` (field next to `daylightAt`, import after
world-options, exports after world-clock, one `syncWorld` line in
`renderFrame` after the GPU terrain culls, construction before the sky's
glow uniforms, `daylightAt`), `core/world/world-options.ts` (`hdr`
option after `skyOptions`), `core/world/shading/chunk-material.ts` (the
response curve call, 2 lines), `shading/chunk-uniforms.ts` (`hdrLight`),
`shading/block-light.ts` (`acesFitHdrNode`), `shading/far-terrain.ts`
(the response past 1), `block-light-transfer.ts` (CPU twin),
`entity-light.ts` (`isHdr` option), `libs/effects/light-shined.ts`
(the cap on 8-bit frames only), postprocessing `effects/bloom.ts`
(`composite`, `exposureNode`, `isEnabled`), `effects/tone-map.ts`
(`filmic`, `exposureNode`, `desaturation`), `index.ts`, `quality.ts`
(docs), `examples/client/src/main.ts`. New: `core/world/hdr.ts`,
`core/world/world-rendering.ts`, postprocessing `effects/auto-exposure.ts`,
`effects/color-grade.ts`, `hdr.ts`, the docs page, tests.

Overlap with the sibling render branches (`agent/exp-water2`,
`agent/exp-ao`): both touch `world/index.ts`, `chunk-material.ts`,
`chunk-uniforms.ts`; water also `world-options.ts`; AO the example.
`git merge-tree` of this branch with each of them (heads b25ffde3a and
c1e3df2b1) merges without conflicts; the World wiring was moved off the
anchors they append to (d7b9a4213). Water and AO output linear HDR into
the scene stage; nothing here tone maps or encodes before stage 4.

## Tests

TESTS_PLACEHOLDER
