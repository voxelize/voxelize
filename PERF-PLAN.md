# Lighting engine upgrade: performance plan

What the lighting engine upgrade (coloured light through glass, leaves and
water; smooth light on see-through blocks; tinted torchlight; glass panes
with depth) costs, how to measure it on a machine with a GPU, and what to
make cheaper or put behind a toggle. Branch this branch; the consumer
game's PR pins it and carries the showcase world and the bench page.

Ian's rule (2026-12-04) stands: zero frame-time cost at defaults. Every
effect below is off in the engine's defaults (`WORLD_QUALITY_PRESETS.low`,
`POST_QUALITY_PRESETS.low`), and the consumer's lowest graphics preset is
exactly that: the frame as it drew before this work (the effects-off A/B in
section 7 is its guard). A consumer that offers presets tiers them by the
costs below: the cheap looks first (glass panes, smooth water: no extra
pass), then the passes (the coloured sun layer, translucent foliage, the
glass depth, god rays, the flare, a half-float frame). Its device detection
starts a weak or software GPU at the lowest preset.

## 1. The one-command GPU bench (run this on a machine with a GPU)

The agent host has no GPU (software WebGPU only), so its frame times say
little about a player's. The bench prices every effect on the machine it
runs on:

1. Run the consumer game locally as usual (server + client), with a staff
   account (the showcase world is staff-only).
2. Open
   the showcase world's page on the local client with
   `?glass=1&foliage=1&graphics=high&glassbench=1`
   (add `&benchpose=court`, `pond` or `cave` to stand at a fixed spot; by
   default it times the view you are in, so stand where the glass, the
   water and the trees are in view).
3. Leave the tab in front, untouched, for about 3 minutes. The page waits
   20 s for the world to settle, holds the render scale at 1, then switches
   each configuration on in turn, two rounds in reverse order (ABBA): a 3 s
   warm-up (programs build on first use) and an 8 s window each.
4. The table appears over the page, in the console (`[glass-bench] done`)
   and in `window.__glassBenchResults`.

Columns: frame p50/p95 (requestAnimationFrame interval: capped by the
display's refresh, so read the GPU columns), GPU p50/p95 (the renderer's
timestamp queries: the GPU's own time per frame), GPU cost vs off, draw
calls. Configurations:

| name | what turns on |
| --- | --- |
| `off` | every new effect off |
| `colouredLight` | `translucentShadows`: the sun's coloured light through glass, leaves and water |
| `glass` | glass panes: refraction, Fresnel, glint, stained filters |
| `smoothGlass` | glass panes, every stained glass drawn smooth (`GlassOptics.smooth`) |
| `glassDepth` | glass panes + the depth pass (Beer-Lambert tint, Fresnel rim) |
| `smoothWater` | continuous water shading |
| `foliage` | translucent foliage |
| `fixtureShadows` | fixture-shadowed lights' near plane and extra taps (no visible effect yet: the docs page's Fixture Shadows) |
| `all` | everything, plus lens flare and god rays |

`smooth_light` is meshed in, not drawn, so it has no runtime switch: its
cost is on the CPU, in the mesher (section 4).

**Threshold:** an effect whose GPU cost vs `off` is over about 1 ms per
frame at 1080p on a mid-range GPU gets a cheaper path or a quality toggle
(section 6).

**Stress run (one command):** the same page with `glassbench=stress`
(`&benchseconds=300` for five minutes) stands west of the showcase's Stress
Yard (two big walls of mixed stained glass, a dense leaf mass, a pool a
third under ice, a grid of lanterns), turns every effect on, starts the
world's stress run (wanderers, a lantern lit or darkened 6 times a second)
and samples every 10 s: frame p50/p95, GPU time, the JS heap, the
renderer's resident textures and geometries, draw calls, and every GPU,
shader or WGSL error on the console. It reports the series and the slopes
per minute (a leak is a heap or texture slope).

## 2. What each effect adds per frame

| effect | passes and draws added | per-pixel work | when |
| --- | --- | --- | --- |
| coloured light (`translucentShadows`) | one caster render of the scene per near cascade (2) into the translucent layer, only when a near cascade redraws (the sun steps or the camera moves far; a still scene keeps it); casters are the see-through chunk meshes only | 4 taps of the layer per lit fragment in the near cascades | in `high` and `ultra` |
| glass panes (`glass`) | one replay of the frame's pane draws into the glass transmittance layer while glass is in view; the panes' split (solid and translucent halves) is one extra draw per glass mesh | per glass pixel: 1-2 scene-depth reads, 1 scene-colour read, the glass layer read, Fresnel and sky | `?glass=1` |
| smooth glass (`GlassOptics.smooth`) | none | none (the mean texel replaces the texture read) | per block |
| glass depth (`glassDepth`) | none | per glass pixel: a ray-box exit, a `pow`, the rim term | `?glassdepth=1` |
| solid glass: ice (`GlassOptics.volume`) | while volume blocks are in view: one redraw of their kept draws' faces into the glass layer's alpha (additive) | per volume pixel: a ray-box exit, two Perlin noise reads, an `exp` and a `pow` (the layer is read anyway); other glass pixels a uniform branch | blocks declared glass with `volume` (the consumer's ice with `?glass=1`) |
| smooth water (`smoothWater`) | none | per water pixel: 3 ripple-layer reads at one isotropic level (was: anisotropic gradient reads, see 5) | `?glass=1` in the Glass Garden |
| translucent foliage (`foliage`) | none | per leaf pixel: the transmission lobe | `?foliage=1` |
| fixture shadows (`fixtureShadows`; not effective yet) | none per frame: a fixture-shadowed light's six cube faces redraw once when the flag turns (and as any shadow-mapped light's do on an edit); shadow-mapped lights stay capped by `maxShadowedLights` (nearest first) | per pixel lit by a fixture light: 8 more shadow taps (12 in all) | `?fixtureshadows=1` |
| smooth light (`smooth_light`) | none | none (per-vertex light, interpolated as before) | per block, per world |
| tinted torchlight (`light_filter`) | none | none (voxel light, per channel) | per block |

## 3. Memory

| map | size | format | bytes |
| --- | --- | --- | --- |
| translucent sun layer (coloured light) | `max(256, shadowMapSize / 2)` square per near cascade, 2 side by side: 2048 x 1024 at the default `shadowMapSize` 2048 | RGBA16F + depth | 16 MiB colour + 8 MiB depth = 24 MiB, only while `translucentShadows` is on (freed when it turns off) |
| glass transmittance layer | the frame's size (1920 x 1080: 2.07 Mpx) | RGBA16F (its alpha adds up the volumes' thickness), sharing the frame's depth | 15.8 MiB at 1080p (was 7.9 at RGBA8), made the first frame glass draws |
| caster and glass-layer material forks | one per see-through material | - | negligible (programs, built once) |
| light filters, smooth light, overrides | - | - | none: same voxel light channels, same vertex format |

## 4. CPU: mesher and workers

`smooth_light` changes how a see-through face's corners are lit (averaged
like an opaque face's, instead of its own voxel's light): measured with the
mesher's stress bench, the same scenes with and without it.

```text
cargo run --release -p voxelize-mesher --example stress -- --save off.json
cargo run --release -p voxelize-mesher --example stress -- --smooth-light --compare off.json
```

Results on the agent host (EPYC, one core): section 7. A dense leaf
canopy meshes about 2.3x slower with smooth light (35 to 80 ms a section).

`light_filter` (tinted torchlight) costs a per-channel subtraction where
light already floods (server and the client's light workers), per edit, not
per frame.

## 5. Cheaper paths done

- **Smooth water** (voxelize 4d0d5f91e): the stepped water reads its three
  ripple layers at uv held constant over each 1/16-block texel, so its
  gradient reads are one bilinear tap; smooth water's continuous uv made
  them real anisotropic reads (the normal map is anisotropic, 4x): up to
  four trilinear taps per layer on every grazing pixel. Smooth water now
  reads each layer at one isotropic level. Measured on this host before the
  fix: about 2x frame time over the same view with it off.

## 6. Candidates if the bench shows a cost over about 1 ms

- **Coloured light:** draw the translucent layer for cascade 0 only (the
  near 30 m, where pools are seen); quarter instead of half the depth map's
  resolution; 1 tap instead of 4 on fragments far from a caster's edge.
- **Glass panes:** skip the glass transmittance replay when only one pane
  covers the pixel (most panes); drop the refraction depth reads for panes
  beyond ~40 blocks; a toggle `glassRefraction` for the slab shift.
- **Glass depth:** compute the path length per vertex instead of per pixel
  (a box's chord is linear across a face); or keep only the Fresnel rim.
- **Smooth water:** ripple layers from 3 to 2 beyond ~40 blocks; stepped
  water past a distance (the lattice is invisible there anyway).
- **Translucent foliage:** only on the near cascade's leaves.

## 7. Measurements so far (agent host, software WebGPU)

Software WebGPU (SwiftShader) on a shared 48-vCPU host, 600x390, render
radius 6, the showcase's overview pose; frame times follow the host's load,
so read them for the shape of the costs, not as a player's numbers. Each
effect alone on one page, switched at run time, two rounds in reverse order
(ABBA), 2 runs of 20 s per configuration per round.

**Before the smooth-water fix** (round 7):

| configuration | runs | frames | frame ms, mean of runs (min-max) | frame p95 ms (median of runs) | FPS (mean) | GPU-process CPU ms/frame, median (min-max) | renderer CPU ms/frame, median | host load (1 min) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| off | 4 | 92 | 914 (862-1026) | 1325 | 1.10 | 11516 (10141-12107) | 47 | 23-36 |
| glass | 4 | 64 | 1299 (1060-1458) | 2750 | 0.78 | 13615 (10640-15743) | 74 | 41-51 |
| shadows | 4 | 62 | 1345 (1188-1562) | 2875 | 0.75 | 13309 (11938-15895) | 72 | 49-58 |
| foliage | 4 | 65 | 1349 (1066-1793) | 2425 | 0.77 | 13126 (12202-15657) | 70 | 52-59 |
| smoothWater | 4 | 47 | 1806 (1730-1905) | 3837 | 0.55 | 15819 (13157-16358) | 72 | 53-57 |
| all | 4 | 43 | 1964 (1867-2095) | 3566 | 0.51 | 15918 (15154-16678) | 86 | 25-44 |

**After it** (round 8, with the glass depth pass; host load lower):

| configuration | runs | frames | frame ms, mean of runs (min-max) | frame p95 ms (median of runs) | FPS (mean) | GPU-process CPU ms/frame, median (min-max) | renderer CPU ms/frame, median | host load (1 min) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| off | 4 | 89 | 934 (797-1004) | 1478 | 1.08 | 13225 (11199-14238) | 60 | 28-32 |
| glass | 4 | 79 | 1064 (943-1164) | 1952 | 0.95 | 14090 (11692-15005) | 56 | 27-38 |
| glassDepth | 4 | 84 | 982 (882-1042) | 1599 | 1.02 | 13608 (13122-14146) | 60 | 27-31 |
| shadows | 4 | 85 | 975 (935-1011) | 1482 | 1.03 | 13326 (12517-14308) | 46 | 29-32 |
| foliage | 4 | 84 | 987 (847-1129) | 1807 | 1.03 | 13175 (12047-14107) | 52 | 28-35 |
| smoothWater | 4 | 88 | 948 (826-1222) | 1052 | 1.08 | 12151 (11209-16038) | 50 | 27-37 |
| all | 4 | 89 | 913 (836-976) | 1711 | 1.10 | 12383 (10895-13240) | 42 | 26-29 |

Smooth water went from about 2x the frame time of `off` to within the
noise of it; the glass depth pass sits within the noise of plain glass.

**Every new effect off vs the base this branch is built on** (the showcase
host's `test` world, the same server; sessions branch, base, base, branch;
3 runs of 25 s each): pooled frame medians 1059 ms (branch) vs 1068 ms
(base): indistinguishable.

| configuration | runs | frames | frame ms, mean of runs (min-max) | frame p95 ms (median of runs) | FPS (mean) | GPU-process CPU ms/frame, median (min-max) | renderer CPU ms/frame, median | host load (1 min) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| branch | 6 | 130 | 1408 (797-2535) | 2071 | 0.85 | 14290 (5785-20013) | 106 | 31-58 |
| base | 6 | 104 | 1971 (796-2677) | 3641 | 0.66 | 16077 (5728-18018) | 149 | 53-79 |

**Every effect off vs main** (both repos' current main: the consumer's main
client 6952b0760, whose later commits change no client code, on this
engine's main 5b6aa5466; against this branch's client; the `test` world on
the same server, `?graphics=low`; sessions branch, main, main, branch, 3
runs of 25 s each; the host's load moved under the sessions, so each is
shown with it):

| session | runs | frames | frame ms, mean of runs (min-max) | frame p95 ms (median of runs) | FPS (mean) | GPU-process CPU ms/frame, median (min-max) | renderer CPU ms/frame, median | host load (1 min) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 branch | 3 | 38 | 2049 (1956-2225) | 3342 | 0.49 | 14816 (13281-18178) | 152 | 42-55 |
| 2 main | 3 | 80 | 1099 (632-1570) | 2251 | 1.04 | 11748 (6390-16550) | 100 | 26-35 |
| 3 main | 3 | 62 | 1267 (1094-1441) | 2102 | 0.80 | 11979 (11852-15086) | 94 | 31-33 |
| 4 branch | 3 | 75 | 1121 (727-1329) | 1950 | 0.96 | 13316 (6566-13402) | 78 | 36-37 |

Session 1 ran under a heavier host load than the rest; of the other three,
the branch's frame time (1121 ms) sits between main's two (1099 and 1267
ms). The CPU-accounted GPU-process time per frame reads about 11% higher
on the branch's sessions (13.3-14.8 s vs 11.7-12.0 s), but those ran at the
higher loads and every session's runs spread 6.4-18.2 s: this host cannot
resolve a difference that size either way. A machine with a GPU decides
it: the same pose on both clients with every effect off.

**Stress run, 10 minutes** (`glassbench=stress&benchseconds=600` over the
consumer's Stress Yard: two 12-high walls of mixed stained glass, a dense
leaf mass on log columns, a pool a third under ice, 34 lantern cells; every
effect on, fixture shadows included; the world's stress run lighting or
darkening a lantern 6 times a second with 4-6 wanderers; 600x390, software
WebGPU; samples every 10 s, shown every ~40 s; for the first ~130 s the
page had not drawn the world yet: 1 ms frames, no draw calls):

| at s | frame p50 ms | frame p95 ms | GPU p50 ms | JS heap MiB | textures | geometries | draw calls |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 10 | 1 | 3 | - | 714 | 152 | 181 | 0 |
| 45 | 1 | 30 | - | 810 | 167 | 202 | 0 |
| 93 | 1 | 3 | - | 724 | 169 | 208 | 0 |
| 128 | 1 | 4 | - | 781 | 1042 | 1140 | 0 |
| 171 | 1060 | 2545 | 31.2 | 755 | 1043 | 1302 | 75 |
| 213 | 1703 | 3612 | - | 772 | 1046 | 1395 | 71 |
| 251 | 1663 | 1941 | - | 772 | 1047 | 1489 | 71 |
| 293 | 1909 | 2176 | - | 734 | 1047 | 1533 | 66 |
| 332 | 2080 | 2365 | - | 757 | 1047 | 1595 | 68 |
| 369 | 1803 | 2172 | - | 779 | 1047 | 1637 | 66 |
| 409 | 1979 | 2191 | 83.3 | 803 | 1047 | 1719 | 73 |
| 448 | 1934 | 2167 | 96.8 | 827 | 1047 | 1815 | 68 |
| 484 | 2045 | 2172 | 97.2 | 846 | 1048 | 1893 | 68 |
| 521 | 1730 | 4165 | - | 722 | 1048 | 1947 | 70 |
| 559 | 1775 | 2055 | - | 743 | 1048 | 2011 | 70 |
| 595 | 1797 | 2149 | - | 770 | 1048 | 2094 | 49 |

- **GPU, shader and WGSL errors: 0.** The device was never lost and the page
  never crashed; frame p50 about 1.9 s on this rasteriser (GPU-timer p50
  ~97 ms where the timer answered).
- **JS heap: flat.** 715-852 MiB, a garbage collector's sawtooth with no
  trend (772 MiB at the start of the steady part, 777 at its end).
- **Resident textures: flat.** 1047-1048 once the world had loaded.
- **Resident geometries: rising in some sessions, on main too; not a
  per-frame leak.** About 110 a minute while the run edits, and 44 a minute
  in a still stress-yard scene after it. The same count, sampled every 45 s
  for 3 minutes in each effects-off A/B session on the `test` world (below):
  branch 45 and 0 a minute, main 78 and 0 a minute. At the showcase's spawn
  with every effect on and the world loaded it stayed at 1313 for 3 minutes;
  a trace of every geometry created there and not disposed (a hook on
  `BufferGeometry.setAttribute`/`setIndex`/`dispose`) named chunk-section
  uploads into region arenas (91), cloud cells shifting with the wind (16)
  and GPU-terrain index views (16): nothing from the glass, translucent
  layer, OIT or local-light paths. The episodic growth (main's included) is
  left for its own investigation; it is not this branch's.
- **Chunk loading starves under constant light edits on this host.** With
  the run on, 90 of the view's 113 chunk columns had geometry after eight
  minutes; the last 23 meshed within 48 s of the run stopping. Each lantern
  edit relights and remeshes the sections round it; the engine already
  applies first meshes ahead of rebuilds (`FRESH_APPLIES_PER_REBUILD`), so
  the hold-up is upstream of the apply queue (the light and mesh workers'
  queues, on a host where a frame takes ~2 s); not traced further. Two of
  the yard's after stills taken with the run on show the far end of the yard
  missing for this reason; they were retaken with the run off.

**Mesher, smooth light** (the stress bench, one core, release, median ms
per 32x64x32 section; `--smooth-light` lights the leaves, the water and the
glass smoothly; the scenes without them mesh the same and move only by the
host's noise, about +/-30%):

| scene | off | smooth light | |
| --- | --- | --- | --- |
| canopy (dense leaves) | 35.0 | 80.1 | 2.3x slower |
| terrain (with water and leaves) | 3.1 | 5.0 | 1.6x slower |
| glass and lamps | 36.2 | 40.5 | 1.1x slower |
| sea | 6.1 | 5.1 | within noise |

Smooth light costs mesher time, not frame time: a canopy section remeshes
in about twice the time (on a worker, per edit or load). Candidates if that
shows in chunk-load times: smooth light on water and ice only (where the
block-by-block squares showed), or a leaf path that averages the four
corner lights without the occlusion queries a solid face's AO takes.
