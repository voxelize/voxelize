# Lighting engine upgrade: performance plan

What the lighting engine upgrade (coloured light through glass, leaves and
water; smooth light on see-through blocks; tinted torchlight; glass panes
with depth) costs, how to measure it on a machine with a GPU, and what to
make cheaper or put behind a toggle. Branch this branch; the consumer
game's PR pins it and carries the showcase world and the bench page.

Ian's rule (2026-12-04) stands: zero frame-time cost at defaults. Every
effect below is off by default; only `translucentShadows` sits in a preset
(`high` and `ultra`, from the render-upgrade work).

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
| `all` | everything, plus lens flare and god rays |

`smooth_light` is meshed in, not drawn, so it has no runtime switch: its
cost is on the CPU, in the mesher (section 4).

**Threshold:** an effect whose GPU cost vs `off` is over about 1 ms per
frame at 1080p on a mid-range GPU gets a cheaper path or a quality toggle
(section 6).

## 2. What each effect adds per frame

| effect | passes and draws added | per-pixel work | when |
| --- | --- | --- | --- |
| coloured light (`translucentShadows`) | one caster render of the scene per near cascade (2) into the translucent layer, only when a near cascade redraws (the sun steps or the camera moves far; a still scene keeps it); casters are the see-through chunk meshes only | 4 taps of the layer per lit fragment in the near cascades | in `high` and `ultra` |
| glass panes (`glass`) | one replay of the frame's pane draws into the glass transmittance layer while glass is in view; the panes' split (solid and translucent halves) is one extra draw per glass mesh | per glass pixel: 1-2 scene-depth reads, 1 scene-colour read, the glass layer read, Fresnel and sky | `?glass=1` |
| smooth glass (`GlassOptics.smooth`) | none | none (the mean texel replaces the texture read) | per block |
| glass depth (`glassDepth`) | none | per glass pixel: a ray-box exit, a `pow`, the rim term | `?glassdepth=1` |
| smooth water (`smoothWater`) | none | per water pixel: 3 ripple-layer reads at one isotropic level (was: anisotropic gradient reads, see 5) | `?glass=1` in the Glass Garden |
| translucent foliage (`foliage`) | none | per leaf pixel: the transmission lobe | `?foliage=1` |
| smooth light (`smooth_light`) | none | none (per-vertex light, interpolated as before) | per block, per world |
| tinted torchlight (`light_filter`) | none | none (voxel light, per channel) | per block |

## 3. Memory

| map | size | format | bytes |
| --- | --- | --- | --- |
| translucent sun layer (coloured light) | `max(256, shadowMapSize / 2)` square per near cascade, 2 side by side: 2048 x 1024 at the default `shadowMapSize` 2048 | RGBA16F + depth | 16 MiB colour + 8 MiB depth = 24 MiB, only while `translucentShadows` is on (freed when it turns off) |
| glass transmittance layer | the frame's size (1920 x 1080: 2.07 Mpx) | RGBA8, sharing the frame's depth | 7.9 MiB at 1080p, made the first frame glass draws |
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

Results on the agent host (EPYC, one core): see the table in section 7.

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

(Filled in from this host's runs; numbers are CPU-rendered, for the shape
of the costs only.)
