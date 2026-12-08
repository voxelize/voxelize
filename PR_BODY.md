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
| `enabled` | boolean | `true` | linear HDR (half-float frame, light past white kept); false: the 8-bit frame. Read when `HdrEffects` is built; the world's light follows the frame actually bound (`isHdrLight`), so a host without `HdrEffects` sees no change. |
| `exposure.compensation` | stops | 0 | on top of the adaptation (or alone while it is off) |
| `adaptation.enabled` | boolean | `true` | meter and adapt on the GPU |
| `adaptation.target` | scene-linear luminance | 0.18 | the metered log-average shown unchanged |
| `adaptation.strength` | 0..1 | 0.7 | share of a change of light made up (night stays night) |
| `adaptation.minExposure` / `maxExposure` | stops | -2 / 2.5 | limits |
| `adaptation.toBrightSeconds` / `toDarkSeconds` | s | 0.6 / 2.5 | time constants (dark to bright faster) |
| `adaptation.deadband` | stops | 0.15 | a settled eye ignores changes inside it (no pumping); a larger change moves it until within a fifth of the band |
| `adaptation.centerWeight` | 0..1 | 0.5 | centre-weighted metering |
| `adaptation.submergedMinExposure` | stops or null | 0 | under water (`waterOptics.submersion` > 0.5) the eye never stops down past it: daylit shallows stay bright and their sand readable |
| `adaptation.nightMaxExposure` | stops or null | 0.5 | the most the eye opens under a dark sky (blended to `maxExposure` by the sun's strength 0.15..0.6): night stays night, caves by day still open up |
| `tonemap.operator` | `filmic` \| `agx` \| `aces` \| `neutral` \| `highlights` | `filmic` | the one curve |
| `tonemap.knee` | 0..0.95 | 0.7 | `filmic`/`highlights` shoulder start |
| `tonemap.desaturation` | 0..1 | 0.15 | `filmic`: light far past white toward white |
| `bloom.enabled` | boolean | `true` | off: no blur chain at all |
| `bloom.threshold` / `knee` | exposed linear | 1 / 0.5 | what blooms, and the soft ramp (on an 8-bit frame at most 0.9, and the ramp at most what is left up to white) |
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
`world.rendering.resetAdaptation()` and `HdrEffects.resetAdaptation()` (snap
for captures and teleports), `HdrEffects.meter.stepSeconds` (a fixed step per
frame for frame-stepped capture rigs: the exposure and the grade's darkness),
`HdrEffects.effectsWith({ scene, lens, display })` (a chain's own effects
placed where they belong), `world.rendering.bindFrame(isHdr, owner)` and
`world.rendering.isHdrLight` (the kind of frame the world is drawn into:
`HdrEffects` binds itself; a host's own HDR chain calls it; light a host
computes itself passes `isHdrLight` to `blockLightToneMap` /
`composeEntityLight`), `world.daylightAt(position)`.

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
6. **Night was lifted to a dim afternoon** (found in game: the eye opened
   1.9 stops on a moonlit scene, which meters as dark as a cave):
   `nightMaxExposure` caps the eye under a dark sky (01157fcb6).
7. **Daylit shallows must stay bright under water** (a review note: the
   bright surface overhead could stop the eye down over the seabed):
   `submergedMinExposure` (64ebaa921).
8. **The reduce kernel did not build** in the browser (a plain index into a
   workgroup array has no node type): every index is a node (3c88f53ab).
9. **An independent read of the change found six more** (1a093e48b, each
   with a test that fails without it): the default `enabled: true`
   uncapped the light of any host drawing an 8-bit composer without
   `HdrEffects` (the OIT docs page, say), and `hdr.enabled` changed live
   flipped the world's light but not the built frame; now the world's
   light follows the frame bound by `HdrEffects` (`bindFrame`,
   `isHdrLight`) and a mismatch warns once. The Low preset's threshold of 1
   bloomed nothing on an 8-bit frame (capped at 0.9 there).
   `BloomEffect.isEnabled = false` left the last chain's glow on screen,
   and `grade.enabled = false` kept a LUT (both gated in the fragment now).
   Stepped captures eased the grade's darkness on wall-clock time (now by
   `stepSeconds`), and equal dark/day edges made a NaN darkness that the
   easing carried for good. The settings were applied only from the
   meter's update (a chain without it froze them; any of the effects
   drives now), and the docs' chain snippet threw on an 8-bit frame
   (`effectsWith`).

10. **The dead band's resting point depended on the path** (seen in a
    consumer game: one pose settled at +0.46 stop from brighter and +0.66
    from darker, 0.2 stop apart): the eye stopped at the band's edge on the
    side it came from. A settled eye still ignores changes within the band;
    a larger change starts it moving and it follows the metered light until
    within a fifth of the band (`ADAPTATION_SETTLE_SHARE`), never past it
    (e51e7cbaf; GPU state carries the moving flag, `adaptStep` returns
    `{ adapted, isMoving }`).

## Perf

Measured on the agent host (software WebGPU, SwiftShader, 48 shared cores,
1200x780, render radius 6): frame times follow the host's load (siblings
capture at the same time), so read them for shape, not as a player's
numbers. Baseline measured first, on main's own build, before any change.

**Base vs this branch, per preset, in a consumer game's three worlds (same pose and hour each; 40 s
windows of the page's own frame intervals, world C 300 s: its frames take ~27 s here):**

| preset | world | base median / p95 ms | branch median / p95 ms | median change | base GPU-process s/frame | branch GPU-process s/frame |
| --- | --- | --- | --- | --- | --- | --- |
| high | world B (arrival) | 7533 / 7833 | 6191 / 6566 | -18% | 93.9 | 78.5 |
| high | world A (golden hour) | 8291 / 9266 | 9100 / 9824 | +10% | 106.7 | 93.2 |
| high | world C (arrival) | 24382 / 28732 | 27032 / 28399 | +11% | 340.4 | 372.2 |
| medium | world B (arrival) | 7850 / 8366 | 6641 / 6933 | -15% | 97.4 | 89.9 |
| medium | world A (golden hour) | 10000 / 10275 | 9025 / 9333 | -10% | 99.1 | 97.5 |
| medium | world C (arrival) | 20549 / 21066 | 20633 / 21132 | +0% | 295.4 | 300.1 |
| low | world B (arrival) | 7750 / 8183 | 6933 / 7016 | -11% | 99.0 | 93.2 |
| low | world A (golden hour) | 9841 / 10475 | 9891 / 10441 | +1% | 111.1 | 113.1 |
| low | world C (arrival) | 18166 / 19766 | 20999 / 22282 | +16% | 273.8 | 305.9 |

Medians move between -18% and +16% from the base's with the host's load, which moves as
much: the same build at the same pose ran 8266 ms a frame at load 45 and 5016 ms at load 20. The
best-matched pair (both at load 25-29) is world C at Medium, the heaviest: 20549 -> 20633 ms median
(+0%), p95 21066 -> 21132 (+0%). Low, which runs no meter or tone map, moved -11% to +16%: this
host's noise. No cost separates from it; a quiet machine is where a few percent would show.

**Each stage on and off in one page (branch, High, same pose; ABBA, 3
frames a window, medians and p95 over 6 frames each):**

| stage | on median / p95 ms | off median / p95 ms |
| --- | --- | --- |
| bloom (`hdr.bloom.enabled`) | 6478 / 6951 | 6183 / 6536 |
| eye adaptation (`hdr.adaptation.enabled`) | 6704 / 7594 | 8988 / 10340 (load spikes in the off windows) |
| grade (`hdr.grade.enabled`) | 6068 / 6651 | 5891 / 6022 |
| tone map `filmic` vs `highlights` | 7191 / 7701 | 7276 / 7915 |

All within the host's noise (the bloom +5% and the grade +3% are smaller
than the spread between identical windows). What a GPU pays, by
construction: the meter is two compute dispatches (9216 bilinear taps, one
256-thread workgroup); the tone map and grade are a few operations in the
pass that already draws to the screen (one 1x1 texture read); the bloom
runs 6 mip levels at High and 5 at Medium where it ran 8 before (cheaper);
Medium's frame is now half float (twice the 8-bit frame's bandwidth: the
one new cost, on Medium only). Low is the frame of before.

## Proof (in a consumer game, software WebGPU, 1200x780, no HUD)

Base build vs this branch at the same camera, hour and preset, in the
consumer's own production client (its PR body and capture README have
every frame and number):

- **Golden hour into the sun** (High, Medium): the disc a flat white blob
  with the clouds round it blown out before; a round disc with the cloud
  bars across it and the sky's peach and lilac kept after. Mean luma
  136 -> 136 at High (the exposure lands where the base frame was), p95
  230 -> 214, clipped pixels 14.3% -> 11.0% (Medium 16.5% -> 9.3%).
  Sunset: clipped 13.3% -> 9.8% (Medium 11.3% -> 5.7%); the sky gradient's
  row-to-row steps of two or more levels 0.01% -> 0.00% (no banding).
- **A dark tunnel walked out of**, the eye settled at each step (GPU meter
  read back): +2.5, +2.5, +1.0, +0.5 stops. Stepping straight from
  the settled deep tunnel into daylight (0.06 s of the eye a drawn frame),
  the frame is dazzled first and settles monotonically (mean luma 197 ->
  196 -> 178 -> 162 -> 151 -> 143, settled 126): no flash back, no pumping.
- **Daylit shallows under water** (four blocks over sand at midday): the
  sand bright and readable, mean luma 116 -> 119, nothing crushed; the eye
  opened 0.4 stop and never stopped down (`submergedMinExposure`).
- **Lava and lamps at night**: the night stays night (the eye at the 0.5
  stop night cap) and reads better: crushed pixels 7.5% -> 0.9%; the
  cracks keep their orange.
- **Two more worlds** (their arrival poses, High, Medium and Low): a hot,
  hazy grade (mean luma 98 -> 117 at High, nothing clipped) and a humid,
  green one looking into dark foliage (72 -> 104 at High, 73 -> 108 at
  Medium: the eye opens about a stop on a dark view; Low 77 -> 77).
- **The dead band settles the same from either side** (root cause 10): the
  hot world's arrival re-taken at High and Medium settles at +0.536 and
  +0.539 stop (adapted light 0.02 stop from the metered, inside the 0.03
  settle), where the single band left the same pose at +0.46 and +0.66;
  the two frames match (mean luma 117.4 and 117.5, clipped 0.06% each,
  where Medium's old frame clipped 4.3% at the horizon).
- **Midday** with the default target (0.18): a mostly sunlit-ground view
  meters 0.12 and opens about half a stop (mean luma 110 -> 126, p95
  215 -> 235, clipped 0.1% -> 0.3%); views with sky land within 0.1 stop
  of the base. `adaptation.target` is the one number to move if a game
  wants its day exactly as before.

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
(the cap on 8-bit frames only, by `rendering.isHdrLight`), postprocessing `effects/bloom.ts`
(`composite`, `exposureNode`, `isEnabled`), `effects/tone-map.ts`
(`filmic`, `exposureNode`, `desaturation`), `index.ts`, `quality.ts`
(docs), `examples/client/src/main.ts`. New: `core/world/hdr.ts`,
`core/world/world-rendering.ts`, postprocessing `effects/auto-exposure.ts`,
`effects/color-grade.ts`, `hdr.ts`, the docs page, tests.

Overlap with the sibling render branches (`agent/exp-water2`,
`agent/exp-ao`): both touch `world/index.ts`, `chunk-material.ts`,
`chunk-uniforms.ts`; water also `world-options.ts`; AO the example.
`git merge-tree` of this branch with each of them (heads 6414a8779 and
e27175ad5, 8 Dec 07:16 UTC) merges without a conflict but `PR_BODY.md`
(each branch's own); the World wiring was moved off the anchors they
append to (d7b9a4213). Water and AO output linear HDR into
the scene stage; nothing here tone maps or encodes before stage 4.

## Tests

Each new test fails without its fix (the review fixes' tests call API that
did not exist or assert values the old code got wrong).

- `packages/core/src/core/world/hdr.test.ts`: 28 pass (the filmic curve's
  identity below the knee, value and slope continuity at it, never
  reaching white, its inverse, hue held through the shoulder, whitening
  only by `desaturation`; adaptation: target -> 0 stops, strength, limits,
  bright faster than dark, the dead band against pumping, no overshoot,
  frame-rate independence; the HDR light response equal to the fit below 1
  and growing past it; presets as bundles of the public settings, copies
  never aliasing the defaults, in-place patches; grade keys by the hour
  wrapping midnight, the dark blend, equal dark/day edges never NaN; the
  dead band settling within a fifth of itself from darker and from brighter;
  WorldRendering: the 8-bit light until an HDR frame is bound, the bound
  frame followed with one warning when `hdr.enabled` no longer matches it,
  a disposed chain never unbinding its replacement, eased darkness,
  one-frame reset, live edits; the underwater floor; the night cap).
- `packages/core/src/core/world/**` and the LightShined/arm-shadow suites
  after the review fixes: 112 files, 1013/1013 pass.
- `packages/postprocessing`: 53/53 pass (`hdr.test.ts` 16: the stages'
  order, the 8-bit chain without a tone map and its bloom of what reaches
  white, settings written once a frame from whichever effect updates
  first, the capture step driving the grade's easing, the world's eye
  reset with the exposure, binding and unbinding the world's frame,
  `effectsWith`'s order, the grade's and the bloom's gates; the meter's
  fixed fallback without compute and its fixed step; white balance keeping
  luminance; clamps).
- `tsc --noEmit` for core and postprocessing: clean. The example
  (`examples/client`): `src/main.ts` clean; the one error is the existing
  `src/world.ts` import of `@voxelize/aabb` (its package exports).
- The whole vitest run before the review fixes: 1992 pass, 1 skipped, 4
  fail, all four in `packages/viewer` `server.test.ts` (`listen(0)` on a
  random port, refused by this host's loopback port filter; untouched
  package).
- Rust (no Rust changed): `cargo test --lib` 550 pass, 1 ignored; `cargo
  test -p voxelize-mesher` 154 pass, 4 ignored.
- In the browser (software WebGPU, in a consumer game): the kernels and
  the merged pass build and run; the GPU meter's state read back matches
  the CPU twin's arithmetic (metered 0.177, adapted 0.161, +0.11 stops at
  golden hour).

## Follow-ups (known, not done here)

- The example (`examples/client`) builds and type-checks, but was not run
  in a browser here: its server binds port 4000 on every interface, which
  the agent host forbids (loopback, ports 5100-5999 only).
