---
sidebar_position: 5
---

# HDR, Exposure and Colour Grading

A world's frame is drawn in linear HDR and brought to the screen the way a camera brings a scene to a photograph: light keeps its value past white all the way to the end, the eye adapts between darkness and daylight, the brightest light blooms, one filmic curve rolls the highlights off instead of clipping them, and a grade gives the world its colour mood for the hour.

Everything is one setting on the world, `world.rendering.hdr`, read every frame:

```ts
world.rendering.hdr.bloom.enabled = false;        // no bloom from the next frame
world.rendering.hdr.exposure.compensation = 0.5;  // half a stop brighter
world.rendering.hdr.grade.day = { saturation: 1.1, temperature: 0.15 };
```

A world that sets nothing gets the defaults (`DEFAULT_HDR_SETTINGS`): an HDR frame with the eye's adaptation, the `filmic` curve, the bloom, and a neutral grade.

## The pipeline

In order, with each stage's colour space:

| stage | colour space | what it does |
| --- | --- | --- |
| 1. scene | linear HDR | Opaque, then the blended layers (water, glass). Light keeps its value past 1: the sun, lamps, lava, glints, emissive faces. |
| 2. bloom | linear HDR | The light above `bloom.threshold` (measured in exposed units) is spread by the lens; the share it spreads is taken from the source, so the frame keeps its energy. |
| 3. exposure | linear HDR | `exposure.compensation` plus the eye's adaptation, as one multiplier. |
| 4. tone map | linear HDR in, display-linear (0..1) out | One curve, `tonemap.operator`. |
| 5. grade | display (sRGB-encoded while graded) | The world's grade for the hour and for the eye's darkness. |
| 6. output | sRGB | Encoded once, by the pass that draws to the screen. The interface (DOM) is laid over it, never tone mapped or graded. |

Nothing in the middle clamps or encodes early: the chunk light's response curve (the fitted shape that gives the engine its look) follows the ACES fit up to 1 and continues along its tangent past it, so a day's diffuse light looks as it always did while bright light keeps growing for the one tone map at the end. Entities lit as a whole (`LightShined`) follow the same response and are no longer capped at 1 on an HDR frame. Light you compute yourself (instanced creatures, say) follows it by passing `world.rendering.isHdrLight` to `blockLightToneMap` or `composeEntityLight`.

The world's light keeps its value past white only while it is drawn into an HDR frame: `HdrEffects` tells the world so when it is built (`world.rendering.bindFrame`). A client that draws without it keeps the 8-bit light of before, whatever `hdr.enabled` says, so adding the engine's HDR changes nothing until the effects are in the chain. A client with an HDR chain of its own (half-float buffers and a tone map) calls `world.rendering.bindFrame(true)`.

The exposure is applied after the bloom, god rays and the lens flare, so whatever a lens adds is exposed with the scene. Because the bloom's threshold is measured on exposed light, "bloom, then exposure" behaves the same as "exposure, then bloom": what blooms is what shows brighter than white, whatever the eye's adaptation.

With `hdr.enabled: false` the frame is 8-bit: light is capped at white as it is drawn, there is no exposure or tone map, the bloom spreads what reaches near white (screened over the frame: the threshold is taken as at most 0.9 there, since nothing passes white), and only the grade applies. That is the cheapest frame and the engine's look before HDR.

## Client setup

The postprocessing package's `HdrEffects` draws the stages from the world's settings:

```ts title="Client Setup"
import * as VOXELIZE from "@voxelize/core";
import {
  EffectComposer,
  EffectPass,
  HdrEffects,
  ScenePass,
} from "@voxelize/postprocessing";
import * as THREE from "three/webgpu";

const world = new VOXELIZE.World({
  // Any part of the settings, over their defaults; or a preset.
  hdr: VOXELIZE.HDR_QUALITY_PRESETS.high,
});

const hdr = new HdrEffects({ source: world.rendering, camera });
const composer = new EffectComposer(
  renderer,
  hdr.isHdr ? { frameBufferType: THREE.HalfFloatType } : {},
);
composer.addPass(
  new ScenePass((renderer, target) => world.renderFrame(renderer, camera, target)),
);
// Meter, bloom, tone map, grade, in that order, in the pass that draws to
// the screen: no pass of their own.
composer.addPass(new EffectPass(...hdr.effects));
```

Other effects fit between them, and `effectsWith` puts each where it belongs: light in the scene before the meter (`scene`: metered, bloomed and exposed), lens effects that add light (`LensFlareEffect`, `GodRaysEffect`) after the bloom and before the tone map (`lens`: exposed with the scene), effects on what is shown (`VignetteEffect`) after the tone map and before the grade (`display`). The meter comes before the bloom and the tone map: it meters the pass's input before they read the exposure.

```ts
composer.addPass(
  new EffectPass(...hdr.effectsWith({ lens: [lensFlare], display: [vignette] })),
);
```

On an 8-bit frame there is no tone map (`hdr.toneMap` is null); `effects` and `effectsWith` leave it out. Whichever of the four effects updates first in a frame reads that frame's settings, so a chain needs every one it uses, nothing else.

A scene drawn over the frame with a depth of its own (`SceneOverlayEffect`: a first-person arm and held item) is lit in the same linear light as the world, so on an HDR frame it goes in `lens`, before the tone map: exposed, tone mapped and graded with the world it stands in (after the tone map its colours would be shown unexposed). An effect after the grade that opens the frame's alpha for what the page shows behind the canvas then keeps what the overlay covers shut (the alpha of `overlay.compileTarget.texture`), or the opening shows through it.

`hdr.enabled` and `hdr.bloom.levels` shape the frame's buffers and the bloom's mip chain, so they are read when `HdrEffects` is built; change them with a new `HdrEffects` and composer (for example after a reload: the world warns once when `hdr.enabled` no longer matches the built frame). Every other field is read every frame.

## Presets

`HDR_QUALITY_PRESETS` are named bundles of the same settings, one per render quality (the names of `WORLD_QUALITY_PRESETS`). Apply one with the world's `hdr` option or `world.rendering.setHdr(...)` before `HdrEffects` is built; whatever a preset leaves out keeps its value. Applied later, its per-frame settings show from the next frame and its `enabled` and bloom `levels` when the effects are next built.

| preset | frame | eye adaptation | tone map | bloom |
| --- | --- | --- | --- | --- |
| `low` | 8-bit | off | none | what reaches white, screened (5 levels) |
| `medium` | half float | on | `filmic` | energy-keeping, 5 levels |
| `high`, `ultra` | half float | on | `filmic` | energy-keeping, 6 levels |

A game with its own quality setting maps its choices onto these (and may lay its own values over them: a bloom of its own, say). Every preset grades.

## Exposure and the eye's adaptation

The frame is metered every frame on the GPU (the log-average luminance of a 64x36 grid of cells, four taps each, weighted to the centre) and the exposure eases toward bringing it to `adaptation.target`:

```ts
world.rendering.hdr.adaptation = {
  enabled: true,
  target: 0.18,         // the metered luminance shown unchanged
  strength: 0.7,        // how fully a change of light is made up (0..1)
  minExposure: -2,      // stops, for the brightest scenes
  maxExposure: 2.5,     // stops, for the darkest: night stays night
  toBrightSeconds: 0.6, // out of a cave into daylight: fast
  toDarkSeconds: 2.5,   // into the dark: slower, like the eye
  deadband: 0.15,       // stops: a small turn of the head moves nothing
  centerWeight: 0.5,
  submergedMinExposure: 0, // under water the eye never stops down past this
  nightMaxExposure: 0.5,    // under a dark sky the eye opens only this far
};
```

Under water (`world.waterOptics.submersion` past a half) the exposure never falls below `submergedMinExposure`: daylit shallows stay bright and their sand readable however bright the surface overhead meters, while deep, dark water still opens the eye up. Null turns the floor off. At night (the sun's strength under 0.15, blended up to 0.6) the eye opens only to `nightMaxExposure`: a cave by day is lifted up to `maxExposure`, but a moonlit field stays a moonlit field instead of a dim day.

`strength` under 1 keeps some of the difference: a cave four stops darker than the day outside is lifted by about three, so it still reads as a cave, and night stays night. A settled eye ignores changes in the metered light smaller than the dead band, which is why the exposure does not pump while the view moves a little; a larger change starts it moving, and it follows until it is within a fifth of the band of the metered light (`ADAPTATION_SETTLE_SHARE`), so a pose settles to the same exposure whichever side the eye came from. Nothing is read back to the CPU, so the frame never waits on the meter. Without compute (WebGL 2) the exposure is `exposure.compensation` alone.

For before/after captures, pin it: turn `adaptation.enabled` off and set `exposure.compensation`, or keep it on and call `world.rendering.resetAdaptation()` (or `hdr.resetAdaptation()`) to snap the eye to the scene on the next frame. `hdr.meter.stepSeconds` makes the eye step a fixed time per frame, the exposure and the grade's darkness alike (a capture that steps frames by hand sees the same adaptation at any frame rate).

## Tone map

| operator | what it does |
| --- | --- |
| `filmic` (default) | Identity up to `knee` (0.7), then a shoulder reaching white only at infinity, on each colour's brightest channel so its hue holds: a sunset disc stays orange, lava red-orange. Light far past white runs toward white by `desaturation` (0.15). |
| `agx` | Blender's AgX: filmic, flatter mid tones, highlights desaturating as film does. |
| `aces` | The ACES fit: contrasty and saturated; hues skew in the highlights. |
| `neutral` | Khronos PBR Neutral: hues held, a small offset off the darks. |
| `highlights` | Identity up to the knee, then a shoulder per channel (the engine's earlier curve). |

## Bloom

```ts
world.rendering.hdr.bloom = {
  enabled: true,
  threshold: 1,   // exposed light: 1 is display white
  knee: 0.5,      // the soft ramp over the threshold
  strength: 0.3,  // the share of the light above the threshold the lens spreads
  radius: 0.5,    // how wide, 0..1
  levels: 6,      // mip levels (read when built)
};
```

Only what shows brighter than white blooms, and the spread light is taken from the source, so a lamp or the sun glows without a milky haze over the rest of the frame.

### Emissive faces

An emissive face renders as its texture times its level (the engine's table: 1, 1.75, 2.5, 3.5), levels tuned for an 8-bit frame, where each channel past white clips (an amber lamp reads lemon-bright) and the bloom keys on near-white. On an HDR frame nothing clips and only light past white blooms, so the same face showed as a flat amber-cream block, and boosting it alone only whitens it through the tone map's shoulder. So on an HDR frame an emissive face shows the colour the 8-bit frame showed (each channel capped at white) scaled past white by `1 + (level - 1) * hdr.emissive.gain` (default 1.5: a lantern's panel 2.1 times white, a flame 3.25 times), set so the `filmic` shoulder's whitening (meant for the sun and glints far past white) leaves its hue and saturation as the 8-bit frame showed them: it keeps that colour and blooms by day, while a face that reads as lit rather than as a light (level 1) shows exactly as before. The sky and lit surfaces are untouched. The whitening is undone for an eye near no exposure (by day); where the eye opens far (a cave), a lamp whitens a little, as a bright light does.

```ts
world.rendering.hdr.emissive.gain = 1; // a softer glow; 0: capped at white, no glow of its own
```

## Colour grading by world and time of day

A grade is a set of display-space adjustments (`ColorGrade`): `lift`, `gamma`, `gain` per channel; `brightness`; `contrast` (an S-curve about `pivot` that keeps black and white); `stretch`; `saturation`; `vibrance`; `temperature` and `tint` (a white balance that keeps luminance); and `shadowAmount`, `shadowRange`, `shadowTint` (the hue the darks lean to). Every neutral value changes nothing.

`hdr.grade` holds a day grade, keys by the time of day, and a grade for the dark:

```ts title="A hot, hazy world's grade"
world.rendering.hdr.grade = {
  enabled: true,
  day: { temperature: 0.1, contrast: 0.16, lift: [0.012, 0.008, 0.004] },
  keys: [
    // Fractions of the day (world.time / timePerDay), blended smoothly
    // and wrapping round midnight; fields a key leaves out take the day's.
    { at: 0.5, grade: { temperature: 0.14, lift: [0.02, 0.014, 0.008] } },
    { at: 0.73, grade: { temperature: 0.18 } },
    { at: 0.88, grade: { temperature: -0.04 } },
  ],
  // Where little daylight reaches the eye (night, a cave): blended in by
  // the eye's darkness, eased over darkSeconds.
  dark: { contrast: 0.2, pivot: 0.12, shadowAmount: 0.3, shadowTint: [0.78, 0.96, 1.22] },
  darkBelow: 0.12,
  dayAbove: 0.55,
  darkSeconds: 1.4,
};
```

The eye's darkness is the daylight at the camera (its voxel's sunlight times the sun's strength): a cellar at noon grades as night does. A dark grade's contrast and darkening suit an eye that has opened in the dark; on an 8-bit frame (`enabled: false`, no adaptation) nothing lifts a cave first, so give it a dark grade that only tints (`contrast: 0`), or its darks go to black. `HdrEffects` takes an optional 3D LUT (sRGB in and out) for a look made in a grading tool: `new HdrEffects({ source, camera, lut })`, mixed in by `hdr.grade.lutAmount.value` (0..1) on the effect.

## Costs

| stage | GPU work |
| --- | --- |
| HDR frame | half-float frame buffers: twice the 8-bit frame's bandwidth |
| eye adaptation | two compute dispatches a frame: 2304 cells of four taps, one workgroup to sum them |
| tone map, grade | a few operations in the pass that already draws to the screen |
| bloom | the blur's mip chain (one compute submission); none while off |

The runnable example (`examples/client`, `?graphics=low|medium|high`) shows the presets and a per-world grade, with `B` toggling the bloom and `E` pinning the exposure.
