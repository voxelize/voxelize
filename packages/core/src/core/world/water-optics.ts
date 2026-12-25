import { Color, MathUtils } from "three/webgpu";

/**
 * Per-channel coefficients for Beer-Lambert water extinction, expressed per
 * block (~meter) of water. All water rendering derives from this one table.
 */
export type WaterChannelCoefficients = {
  red: number;
  green: number;
  blue: number;
};

/**
 * The single source of truth for how water absorbs and scatters light.
 *
 * Every underwater visual — fog color and density, terrain and entity light
 * attenuation, sky dome fading, first-person prop tinting — is derived from
 * these values so the whole scene stays physically coherent.
 */
export const WATER_OPTICS = Object.freeze({
  /**
   * Beer-Lambert downwelling extinction per channel, per block of depth.
   * A clear-water exploration profile: shallow reef colors remain legible,
   * red fades first through the shelf, and blue still dies away in the abyss.
   * These are authored game coefficients, not measured optical properties.
   */
  downwellingExtinction: { red: 0.14, green: 0.055, blue: 0.038 },

  /**
   * Depth (blocks) under which the light reaching a face keeps its colour
   * (Water 2.0): the downwelling extinction acts on `absorbingDepth(d) =
   * d^2 / (d + shallowClearDepth)`, about the depth itself past a dozen
   * blocks and a fraction of it in the shallows, so sand two to four blocks
   * down stays bright, clear and sunlit and the blue-green ramps in only
   * with depth. Read by the light on submerged faces, the ambient around a
   * diver and the bed seen from above alike.
   */
  shallowClearDepth: 6,

  /**
   * Scale from downwelling extinction to extinction along the camera's view
   * ray, which drives the exponential in-scattering fog while submerged.
   * 0.22 lets shallow daylight water carry about 1.6 times as far as the
   * earlier 0.35 did (read as murk); depth, night and caves still close in
   * through the scatter colour the fog fades toward.
   */
  viewExtinctionScale: 0.22,

  /**
   * How much farther the view extinction closes with no sun on the water,
   * blending to 1 in full sun. Clear-water clarity is a daylight look: by
   * night it let the seabed stand out across a whole dark ocean.
   */
  nightViewExtinctionBoost: 3.5,

  /**
   * Fraction of downwelling extinction applied to the in-scattered color for
   * above-surface views. Full endpoint extinction makes a deep column collapse
   * into an oil-dark patch because much of the visible scatter came from
   * shallower points along the ray; this approximates that integrated path.
   */
  aboveSurfaceScatterDepthScale: 0.3,

  /**
   * A regional water look: water that has taken on a colour of its own,
   * as a muddy pool or a swamp has. A chunk carries the look at its four
   * corners (`Chunk.waterTints`) and every surface vertex and the camera
   * blend between them, so `amount` (how far the water has turned, 0..1)
   * and the colour change over many blocks, never along an edge.
   */
  regionalLook: {
    /** The look comes on as 1 - (1 - amount)^this. The world's plain water
     * is a bright, saturated colour, and an even mix of it with a darker
     * look is neither: it reads grey. Shaped, a place a third turned
     * already wears most of the look, and the grey is a narrow band at the
     * very edge of a region. */
    amountCurve: 2.4,
    /** Extinction per block of turned water over what lies under it, seen
     * from above. Turned water is turbid: at 5 a hand's depth of it hides
     * most of what is below, and half a block hides all of it, so the bed,
     * a wading leg and a body just under the surface are simply gone and
     * the water is a sheet of its own colour. */
    bodyDensity: 5,
    /** How much of the surface texture's own colour turned water keeps.
     * None: the texture is a saturated blue, and a little of it greys any
     * warm look. Its brightness still carries the ripple art. */
    textureKeep: 0,
    /** Gain on the look's colour where it stands in for the texture, over
     * the texture's brightness: set so the look's colour is the water's
     * colour in full daylight. */
    bodyGain: 3.7,
    /** Caustics left on the bed under fully turned water. */
    causticKeep: 0,
    /** The share of the sky's mirror, and of the sun's glint, fully turned
     * water keeps: it shows its own colour where clear water shows sky. */
    reflectionKeep: 0.8,
    /** The share of the sky its ripple crests still catch. */
    crestKeep: 0.6,
    /** In-scatter of fully turned water, relative to the look's colour,
     * under full sun: what the camera's fog fades toward inside it. */
    scatterGain: 1.15,
    /** That in-scatter dims by this per block of depth: turned water lets
     * little light down, so it is dark a few blocks under. */
    scatterDepthDimming: 0.28,
    /** The camera's view extinction is multiplied by 1 + this in fully
     * turned water: sight closes from tens of blocks to under two. Partly
     * turned water is that for its turned share only (`lookAmount` of the
     * view), as its surface hides only that share of the bed from above:
     * the rest of the view stays as clear as plain water, under a veil of
     * the look's colour. Multiplying the whole view's extinction by the
     * share instead closed sight to a block in water whose bed showed
     * plainly from the bank. */
    viewExtinctionBoost: 60,
    /** How fast the camera's look follows the water it is in, per second:
     * quick enough to keep up with a swimmer, slow enough that a chunk
     * arriving never pops the colour. */
    smoothingSpeed: 2.5,
  },

  /**
   * In-scattered water color just below the surface under full sun (SRGB).
   * Deeper ambient colors come from filtering this through
   * {@link WATER_OPTICS.downwellingExtinction}, which naturally walks the
   * palette from bright teal to saturated blue to near-black.
   */
  surfaceScatterColor: "#37b6c5",

  /** Fraction of surface scatter that remains under moonlight and stars. */
  nightScatterFloor: 0.06,

  /** Eye depth over which underwater rendering blends in at the waterline. */
  waterlineFadeDepth: 0.12,

  /**
   * Smoothing speed (per second) when the camera submerges away from any
   * surface: a camera carried into water that has no surface near it (a
   * fall's column, a jump between places). At a surface the submersion is
   * where the eye is and is not eased (`WaterOpticsFrameInput.waterline`).
   */
  submersionRiseSpeed: 16,

  /** Smoothing speed (per second) when the camera leaves such water. */
  submersionFallSpeed: 11,

  /** Smoothing speed (per second) for camera depth changes. */
  depthSmoothingSpeed: 7,

  /**
   * Extinction used to fade the sky dome and celestial sprites with camera
   * depth, so the sun and sky stay visible from the shallows but vanish in
   * the deep.
   */
  skyFadeExtinction: 0.1,

  /** Sun-scaled strength of the ambient scatter glow on submerged terrain. */
  scatterFillSunStrength: 0.2,

  /** Sunless base strength of the ambient scatter glow on submerged terrain. */
  scatterFillBase: 0.03,

  /**
   * Scale from downwelling extinction to the water surface's own
   * tint-with-depth absorption, seen when looking at water from outside.
   */
  surfaceAbsorptionScale: 0.55,

  /** Grazing-angle opacity added by the water's Fresnel reflection. */
  fresnelAlphaStrength: 0.65,

  /**
   * The reflected sun. Up close the surface normal carries the full ripple
   * field, so a tight disc around the mirror direction breaks into the
   * glitter of a real sun path: every facet tilted onto the sun is one
   * spark. Alignment cosines bound the disc; strength is its peak.
   */
  sunGlintStartCos: 0.996,
  sunGlintFullCos: 0.9998,
  sunGlintStrength: 0.9,

  /**
   * The same glint on far water, blended in across the ripple fade band.
   * Out there the slope map's mips have averaged the ripples flat, and the
   * tight disc would focus back into one hard blob; a wider, dimmer disc
   * reads as the soft sun path a calm distance shows instead.
   */
  sunGlintFarStartCos: 0.95,
  sunGlintFarStrength: 0.3,

  /**
   * The two Blinn-Phong lobes under the glint: a broad one (power 32) that
   * is the sun's halo smeared across the ripples, and a medium one (power
   * 96) between it and the disc. Strengths are the peak added on a facet
   * aligned to the sun; the broad lobe takes its full strength on top faces
   * and the base on walls. Low, because the disc carries the brightness —
   * with strong lobes the whole sun path saturated into one white patch.
   */
  specularBroadBaseStrength: 0.04,
  specularBroadTopStrength: 0.06,
  specularMediumStrength: 0.12,

  /**
   * How much of the sky a water surface sees, read off the voxel sunlight
   * on it (the light grid's level over 15). Water passes sunlight through
   * unchanged, so a surface under open sky carries the full level and a
   * pool sealed in rock carries none. The sky reflection, the sun's lobes
   * and glint, and the sunlit in-scatter of deep water ramp in across this
   * band (a smoothstep): none at or below `skyExposureNone`, all of it at or
   * above `skyExposureFull`. Open water is exactly as it was, and shore
   * water under a canopy or a short overhang (level 10 and up) keeps
   * nearly all of it; a cave pool stops mirroring a sky it cannot see. The
   * band spans the levels sunlight loses spreading in from a shaft or a
   * cave mouth, so the reflection fades over several blocks of water there
   * instead of along a line.
   */
  skyExposureNone: 2 / 15,
  skyExposureFull: 11 / 15,

  /**
   * What a surface that sees no sky mirrors instead: the rock around it,
   * lit by whatever lights the surface itself (lamps, the ambient floor),
   * at this reflectance. Dark in an unlit cave, warm beside a lamp.
   */
  enclosedReflectance: 0.25,

  /**
   * What keeps water that sees no sky reading as water when nothing lights
   * it. Its tint takes the light the surface stands in, but never less
   * than `enclosedTintFloor` of it: unlit, the tint glowed one flat sheet
   * across a dark cave pool; fully lit-only, the pool went as black as a
   * hole. Its mirror also carries a faint sheen of that floor's tint at
   * `enclosedSheenStrength`, which the Fresnel and its ripple steps shape:
   * dark and see-through below the eye, ripples catching it toward grazing.
   */
  enclosedTintFloor: 0.25,
  enclosedSheenStrength: 0.5,

  /**
   * View-incidence cosine (geometric surface normal vs. view direction)
   * below which the surface's screen-space refraction distortion is fully
   * suppressed. At grazing angles the displaced sample no longer lands on
   * geometry that sits behind the surface, which reads as ghost copies and
   * frame-to-frame color flashing; reflection dominates there anyway.
   */
  refractionGrazingCutoffCos: 0.3,

  /**
   * View-incidence cosine above which refraction distortion runs at full
   * strength. Top-down views (open ocean, pools seen from above) sit near
   * 1.0 and keep their full rippled-displacement look.
   */
  refractionFullStrengthCos: 0.85,

  /**
   * Per-channel floor of the near-camera light filter so first-person props
   * keep a readable silhouette even in the abyss.
   */
  lightFilterFloor: 0.04,

  /**
   * Drawing-buffer pixel count above which the refraction capture turns
   * itself off. The capture is a mid-render-pass framebuffer copy, which on
   * tile-based GPUs splits the pass and pays a full store + reload of the
   * framebuffer. Measured: fine at 7.5M pixels, 33ms frames at 14.7M. The
   * line sits just above a native Retina laptop (1728x1080 at 2x = 7.5M) so
   * ordinary high-density play keeps its refraction; 4K-at-2x and capture
   * sessions skip the copy once it would scale with output. Evaluated
   * against the live buffer every frame, so a render scale that steps a
   * huge display down far enough brings the capture back.
   */
  refractionMaxDrawingBufferPixels: 8_000_000,

  /**
   * Distance band (blocks) over which the largest ripple layer's share of
   * the grazing reflectivity hands over to the statistical factor below.
   * The slope map's mips flatten the normal on their own out here; what
   * they cannot supply is the reflectivity a wavy surface has in aggregate.
   */
  baseWaveFadeStartBlocks: 144,
  baseWaveFadeEndBlocks: 256,

  /**
   * What grazing-angle fresnel decays toward across the base-wave fade
   * band. A wavy surface tilts half its normals toward the viewer, so its
   * aggregate reflectivity sits well below a flat mirror's; once the mips
   * no longer supply that variation per-fragment, this factor supplies it
   * statistically, keeping far water the same tint-dominant shade it had
   * when the ripples were resolved.
   */
  distantFresnelFactor: 0.55,

  /**
   * Distance band (blocks) over which the near-water treatments fade: crest
   * highlights, caustics, the flow crests, and the tight sun glint. Beyond
   * it the fine ripples are subpixel and those cues would only shimmer.
   */
  rippleFadeStartBlocks: 48,
  rippleFadeEndBlocks: 96,

  /**
   * The tileable slope map the surface normal is read from, baked once per
   * world (`water-normal-texture.ts`). Ridged noise: every octave folds
   * about zero so its zero crossings become sharp crests between smooth
   * troughs — the silhouette wind ripples actually have. The former sum of
   * four sinusoids had no creases anywhere, and a surface without them
   * reads as gel: one smooth bulge of sun, one smooth wobble of floor.
   * Texture lookups also replace the per-pixel trigonometry, and the mip
   * chain calms far water for free where the old octaves had to be faded
   * by hand.
   */
  surfaceNormalTexture: {
    size: 256,
    latticePeriod: 4,
    // Two octaves, not a fractal stack: each layer should be glassy facets
    // with crests at one dominant scale, and the three layers between them
    // cover the range. Crests at every octave in every layer read as grain.
    octaves: 2,
    gain: 0.5,
    ridgeSharpness: 1.3,
    seed: 1337,
    // 4, not the device maximum: at grazing incidence the bump already
    // fades toward flat, so the extra taps 8x or 16x would spend on the
    // horizon band sharpen ripples the shader is suppressing anyway. Each
    // level doubles the worst-case taps of every layer on every far pixel.
    anisotropy: 4,
  },

  /**
   * The slope map sampled at three world scales and summed into the
   * surface normal, the way every shader-pack water does it: a swell, the
   * ripples riding it, and the capillary texture riding those. `tileBlocks`
   * is the world size of one repeat; `drift` is the pattern's velocity in
   * blocks per second, each layer on its own heading so the sheet never
   * reads as one texture sliding; `rotation` turns the tile so the three
   * scales do not line up; `stretch` scales the tile along its rotated
   * axes, so a layer's ridges run long across one direction the way wind
   * ripples run across the wind instead of forming isotropic cells; `bump`
   * is the slope the tile's steepest facet contributes, so the sum bounds
   * the surface tilt. Most of the bump sits in the fine layer: that is the
   * glitter, while a coarse layer with the same bump reads as marble veins.
   */
  surfaceNormalLayers: [
    {
      tileBlocks: 40,
      drift: [0.5, 0.3],
      rotation: 0.0,
      stretch: [1.0, 1.0],
      bump: 0.05,
    },
    {
      tileBlocks: 10,
      drift: [-0.25, 0.45],
      rotation: 1.1,
      stretch: [1.0, 1.8],
      bump: 0.08,
    },
    {
      tileBlocks: 2.8,
      drift: [-0.3, -0.25],
      rotation: 2.3,
      stretch: [1.0, 1.6],
      bump: 0.11,
    },
  ],

  /**
   * The fine layer's bump is modulated by the swell layer's height, so the
   * capillary ripples come in patches — calm water between gusts, a
   * roughened patch where one is passing, drifting with the swell. Below
   * the floor share of its bump the fine layer never drops; without the
   * modulation the whole surface carried the same grain everywhere and
   * read as frosted glass.
   */
  ripplePatchFloor: 0.3,

  /**
   * Share of the ripple bump kept at grazing incidence (on the geometric
   * normal). Near the horizon the ripples are subpixel and the slope map
   * would only add noise to what should be a mirror of the sky.
   */
  grazingBumpKeep: 0.3,

  /**
   * A rippled normal can reflect the view ray back down into the water.
   * Such a facet is pulled toward flat by up to this share, growing with
   * the power below as the reflected ray dips toward the surface plane, so
   * the reflection never samples the sky from under the horizon.
   */
  reflectionFoldbackStrength: 0.5,
  reflectionFoldbackExponent: 8,

  /**
   * Crests of the medium and fine ripple layers (the slope map's height
   * channel) catch the sky. Height is 0..1 across the tile; the band maps
   * it onto the highlight's strength. Read off the same field the normal
   * comes from, so a highlight sits on the ridge it belongs to.
   */
  crestHighlightStart: 0.62,
  crestHighlightFull: 0.95,

  /**
   * Screen-space refraction displacement per unit of surface slope, before
   * `uWaterRefractionStrength`. The floor bends where the surface tilts —
   * the same ripples the reflection shows — instead of under a separate
   * slow swell that wobbled the whole bed like a set gel.
   */
  refractionSlopeScale: 2.0,

  /**
   * Standing water over ground, as seen from above through its surface.
   * The refraction sample is the floor of the column, so it takes the
   * floor's optics rather than reading as the dry ground it was a moment
   * before the water arrived:
   *
   * - Beer-Lambert absorption over the down-and-back light path, as
   *   `floorAbsorptionPathScale` blocks of extinction per block of water,
   *   using the same per-channel table as everything else. Depth is capped
   *   at `floorAbsorptionMaxDepth`: past that the deep-surface haze below
   *   carries the deep look, and stacking both went black.
   * - A flat wet-surface darkening (`wetFloorDarken`) so the shoreline
   *   reads even under a film too thin to absorb anything — wet stone is
   *   darker than dry stone, and that boundary is the strongest cue that
   *   there is water here at all.
   * - The water's own in-scatter growing with thickness, at
   *   `shallowScatterDensity` per block up to `shallowScatterMaxMix` of the
   *   surface color, so a two-block pool is visibly more water than a
   *   spreading edge a tenth of a block deep.
   */
  floorAbsorptionPathScale: 1.6,
  floorAbsorptionMaxDepth: 4,
  /** Local-column haze above water, including elevated lakes. Shores retain
   * their existing clarity; deep beds fade even without refraction capture. */
  deepSurfaceClearDepth: 3,
  deepSurfaceExtinction: 0.08,
  /** Surface-return light is weaker than the ambient seen while submerged.
   * Filtering it separately avoids a milky cyan sheet over deep oceans. */
  deepSurfaceScatterScale: { red: 0.35, green: 0.42, blue: 0.62 },

  wetFloorDarken: 0.8,
  shallowScatterDensity: 0.5,
  shallowScatterMaxMix: 0.35,

  /**
   * An air-side wall — a waterfall's face, the front of a spread, a column
   * pouring off a step — is looked at through water too: a fluid face only
   * exists where its voxel holds fluid, so at least that voxel of water
   * stands behind it. The wall's refraction sample takes this many blocks
   * of the floor absorption and in-scatter above. Without it the wall
   * composited the scene behind it untouched, at a depth of zero, and read
   * as a hole: a cascade down a staircase drew as floating sheets with
   * every riser missing. Panes keep their window treatment.
   */
  wallPathBlocks: 1.0,
  /**
   * Share of the surface's opacity floor a wall keeps while the camera is
   * under water. Seen from inside, a wall is the way out — near normal
   * incidence it transmits almost everything — so it stays lighter than the
   * surface; raising it with the air-side walls veiled the view out of a
   * tank. The blend follows the smoothed submersion, so the wall's opacity
   * crosses over with everything else as the camera breaks the surface.
   */
  submergedWallAlphaScale: 0.55,

  /**
   * Caustics on the floor: bright where the surface is locally flat and
   * acts as a lens, read off the same analytic slope field that shapes the
   * normal so the light moves with the ripples it belongs to. A slope of
   * `causticLensSlope` or more is fully dark. They fade with depth as real
   * caustics blur (`causticDepthFalloff` per block), with sun and shadow,
   * and with the ripple distance band.
   */
  causticStrength: 0.35,
  causticLensSlope: 0.1,
  causticDepthFalloff: 0.7,

  /**
   * The same light seen from below: while the camera is submerged, sunlit
   * submerged faces carry a slow caustic net projected down the sun
   * direction, brightening the lit colour by up to `bedCausticStrength`.
   * Gated by the direct sun on the face, so it vanishes in shadow, at night
   * and in the deep (`bedCausticDepthFalloff` per block).
   */
  bedCausticStrength: 2.4,
  bedCausticDepthFalloff: 0.08,

  /**
   * The older per-texel underside (`surfaceUndersideScale` 2, A/B only).
   * Inside Snell's window (the cone overhead whose rays refract out to the
   * sky) it shows the sky and the sun; outside it, total internal reflection
   * mirrors the water body. The same caustic web as the bed rides on top,
   * so the surface reads as a moving ceiling of light.
   * `undersideWindowSoftness` widens the window's rim (in sin units), the
   * opacities keep the dry world from showing through unrefracted.
   * `refractiveIndex` is shared by every style.
   */
  refractiveIndex: 1.333,
  undersideWindowSoftness: 0.12,
  undersideWebStrength: 0.55,
  undersideWindowOpacity: 0.93,
  undersideMirrorOpacity: 0.95,

  /**
   * The soft Snell window (`surfaceUndersideScale` 3, A/B only; the
   * default is style 1 below). Inside the window the surface shows the
   * frame captured before water drew — the sky, the sun, the shore above —
   * shifted by the ripples, so it reads as looking up
   * through clear water. Outside it, total internal reflection is a calm
   * mirror of the water's own scatter colour. Nothing is snapped to texels
   * and the caustic web stays on the bed, leaving the ceiling a faint
   * shimmer at most; the view-path fog dims all of it with depth and the
   * scatter colour carries the night.
   *
   * `undersideRippleKeep` is the share of the ripple normal the window and
   * the shift see (calmer than the top side; styles 3 and 4),
   * `undersideDistortion` scales the refraction slope for the shift (every
   * style that samples the capture, the default included),
   * `undersideCleanSoftness` widens the window's rim in sin units,
   * `undersideMirrorScale` sets the mirror
   * against the scatter the fog fades toward (just above it, so the
   * ceiling reads without going grey), and `undersideShimmerStrength` is
   * the web's peak on the window.
   */
  undersideRippleKeep: 0.45,
  undersideDistortion: 0.55,
  undersideCleanSoftness: 0.22,
  undersideMirrorScale: 1.15,
  undersideShimmerStrength: 0.05,

  /**
   * The continuous ceiling (`surfaceUndersideScale` 4, A/B only). No
   * window: the whole underside is one lit film, `undersideFilmScale` times
   * the scatter colour the fog fades toward (a little lighter, so the
   * ceiling reads as the bright side of the water without going grey). The
   * scene above shows through it as `undersideTransmitOverhead` times the
   * cosine to straight up raised to `undersideTransmitFalloff` — brightest
   * above and nothing at grazing (where a real surface mirrors the water,
   * and where the shore above would otherwise hang in the water as dark
   * ghosts), with no edge anywhere for a disc to form on. `undersideRippleShade` is the ripples'
   * light and shade on the film. Live-tunable through the
   * `surfaceUndersideTuning` uniform.
   */
  undersideFilmScale: 1.3,
  undersideTransmitOverhead: 0.55,
  undersideTransmitFalloff: 2,
  undersideRippleShade: 0.08,

  /**
   * The Snell window (`surfaceUndersideScale` 1, the default; the film
   * above is style 4). Seen from below, the surface transmits only within
   * the critical angle of straight up (48.6 degrees for water); beyond it,
   * it reflects everything. The underside is evaluated per 1/16-block
   * texel: each texel's ray meets the ripple-tilted surface, and whether
   * it is inside the window is decided per texel, so the window's rim is a
   * ragged, pixel-stepped edge the ripples keep moving rather than a soft
   * halo. Inside, the frame drawn before water shows (the sky dome maps the
   * whole sky into the window by refraction, sky.ts), scaled by
   * `undersideWindowGain` and by the Fresnel transmission, so the window is
   * the brightest thing in view; it falls off toward the rim, where the
   * surface turns into a mirror. Outside, the surface mirrors the water
   * below: the in-scatter looking down, lifted toward the lit bed in
   * shallow water (`undersideReflectionScale`, `undersideShallowBedLift`
   * over `undersideShallowBedDepth` blocks), and broken by the sun's
   * glitter where a ripple facet turns a texel's ray onto it.
   *
   * `undersideWindowRippleKeep` is the share of the ripple normal the
   * window test sees (most of it: the rim should shiver),
   * `undersideReflectionRipple` the ripples' flat light-and-shade steps on
   * the mirror (so the band past the rim moves instead of sitting flat),
   * `undersideGlitterCos` the cosine to the sun inside which a texel
   * glints, and `undersideGlitterStrength` its peak against the sun
   * colour.
   */
  undersideWindowRippleKeep: 0.8,
  undersideWindowGain: 1.25,
  undersideReflectionScale: 1.35,
  undersideReflectionRipple: 0.14,
  undersideShallowBedLift: 0.55,
  undersideShallowBedDepth: 4,
  undersideGlitterCos: 0.9985,
  undersideGlitterStrength: 1.6,

  /**
   * The dry world through the surface. Past the window a real surface
   * mirrors the water, and that hid everything above it: a shore read as a
   * teal wall from below, with no beach, tree or house in sight. The frame
   * drawn before water shows through the whole underside instead,
   * `undersideSceneTransmit` of it at the window's rim, falling to
   * `undersideSceneGrazingShare` of that at grazing. The window blends on
   * top, so the share is continuous across the rim and the window stays the
   * brightest thing overhead; the view-path fog already in that frame fades
   * a far shore into the water.
   */
  undersideSceneTransmit: 0.85,
  undersideSceneGrazingShare: 0.6,

  /**
   * The underwater fog's in-scatter brightens looking up and darkens
   * looking down: the light arrives from the surface, so a ray toward it
   * scatters more of it into the eye than a ray into the depths. The
   * target is the scatter colour times `1 + underwaterInScatterTilt * y`
   * for the ray's unit direction y: unchanged looking level.
   */
  underwaterInScatterTilt: 0.35,

  /**
   * Flow. Water runs downhill along its own surface, and a fluid's top face
   * is a bilinear patch through the mesher's corner heights, which step
   * down one stage per block away from the source. That rest height is a
   * potential for the flow: neighbouring faces share their corner heights,
   * so it is continuous across the whole sheet, and it falls away from the
   * source. Its contour lines are therefore the crests of a flow running
   * downstream — smooth across every face by construction, spaced
   * `flowCrestSpacingBlocks` apart where the sheet falls a full stage per
   * block, wider where the fall is gentler, and absent on still water,
   * whose surface is flat. Drawing crests off a per-face direction instead
   * left a phase seam at every voxel edge.
   *
   * The crests tilt the normal downhill (`flowSlopeAmplitude`, so
   * reflection, refraction and caustics travel with them) and catch a
   * highlight on their tops (`flowStreakStrength`). Downhill is the flow
   * the mesher packs at every surface vertex — the slope of the rendered
   * surface at that corner, the same value for every face meeting there —
   * interpolated across the face, so the direction field is continuous
   * and the cue fades out across a face whose far corners sit on still
   * water. (A slope read per face from screen derivatives left a visible
   * seam wherever two faces disagreed on direction.) `flowBandSpeed` is in
   * the shader's wave-time units, which advance 0.5/s: on a full-stage
   * slope the crests run 6.5 × 0.5 / (2π / (0.1 × 1.5)) / 0.1 ≈ 0.8 blocks
   * per second.
   */
  flowCrestSpacingBlocks: 1.5,
  flowBandSpeed: 6.5,
  flowSlopeAmplitude: 0.09,
  flowStreakStrength: 0.4,

  /**
   * Opacity floor of a water face, top or air-side wall alike. With the
   * refraction capture live the shader composites the floor itself, so
   * whatever alpha leaves to the blend only shows the dry ground through
   * the water again and dilutes every cue above. Without the capture the
   * surface is a plain tinted layer and keeps more of the ground visible
   * through it. Walls used to take about half of this, which is the other
   * half of why a spread's leading edge and a waterfall's face vanished.
   */
  surfaceAlphaFloor: 0.58,
  refractedSurfaceAlphaFloor: 0.8,

  /**
   * Water running over an edge (`waterSpillNode`): a wall standing in the
   * air (the front of a terrace, a fall, a spread's leading edge; never a
   * tank window) and a surface sloping down to a lower level. Moving water
   * is its own body, not a window: drawn at `spillAlpha` at least, its
   * colour `spillBody` of the way to the body's own (lit, tinted) colour
   * from the refracted bed. A stream stepping down sand drew each step's
   * slope as the bed behind it at the alpha floor (half that on a slope
   * only half a "top"), so a cascade read as steps of sand with the water's
   * faces missing. `spillBody` is all the way: a slope still refracts the
   * bed below it (a free wall does not), so with the refraction capture
   * live the share of the bed left in it (0.15 at 0.85) kept a cascade's
   * sloped corners lighter than its walls once both took the same light
   * (`waterLightNormalNode`). `spillSlope`: the up-facing range (normal y)
   * a slope spans, from steep to all but level.
   */
  spillAlpha: 0.9,
  spillBody: 1,
  /**
   * The falling body's light (`waterBodyLightNode`): sunlight scattered
   * through the aerated volume (`scattered`, the same on every face) and a
   * gentle lean toward the sun (`directional`, times N.L), so its sunlit
   * side is brighter without any two faces meeting at a step.
   */
  spillVolumeLight: Object.freeze({ scattered: 0.5, directional: 0.15 }),
  /**
   * The share of its Fresnel mirror falling water keeps: churned and full
   * of air, a fall's face scatters rather than mirrors (a calm sheet of the
   * same water would read as polished glass).
   */
  spillMirror: 0.35,

  /**
   * Falling water as a moving, aerated sheet (Water 2.0, `water.falls`), laid
   * in its own frame (across the fall and down it) and running down at
   * `speed` blocks a second, more churned the further it has fallen.
   *
   * Stepped water draws the sheet in overlapping flat-toned ribbons on a thin
   * film, gathering as it falls on a ramp of its own (`FALLS_ART` in
   * `shading/water-falls.ts`). Of the numbers here it takes `speed` and
   * `rapids*` alone.
   *
   * Smooth water lays the shared wave tile on it, stretched long down the
   * fall (`streak*`): streaks of water pouring, turning to whitewater with
   * the air (`whiteSoftness`), and between them the water's own tinted body,
   * see-through at `clearAlpha`. The air grows with how far the water has
   * fallen below its column's top
   * (`aerationBase + aerationGain * fallen / aerateBlocks`). Water dropping
   * down a steep fold (a cascade's step, a chute: the surface tilted between
   * `foldTilt[0]` and `foldTilt[1]` of up, eased out toward level by
   * `foldTilt[2..3]`) is churned from the first step, whatever the height of
   * its own short column: it takes at least `foldAeration`.
   */
  falls: Object.freeze({
    speed: 3.2,
    streakWide: 2.6,
    streakFine: 0.95,
    streakLong: 4,
    aerateBlocks: 5,
    aerationBase: 0.4,
    aerationGain: 0.55,
    foldAeration: 0.58,
    foldTilt: [0.05, 0.3, 0.97, 0.75] as const,
    whiteSoftness: 0.5,
    clearAlpha: 0.62,
    /**
     * Rapids: water flowing toward a drop takes this share of the falling
     * sheet's whitewater, where its surface tilts past an ordinary spread
     * (`rapidsTilt`, normal y: none at 0.995 and flatter, all at 0.97 and
     * steeper). A spread's surface drops a level an eighth of a block a
     * block (normal y 0.992) and stays clear: a thin film flowing over
     * stone is a window onto the stone, not a sheet.
     */
    rapidsShare: 0.55,
    rapidsTilt: [0.995, 0.97] as const,
  }),
  spillSlope: [0.3, 0.5, 0.95, 0.995] as const,

  /**
   * A vertical water face pressed against a see-through solid (a Barrier or
   * glass tank wall) is a window pane, not a lake surface. Fluids draw
   * DoubleSide and do not write depth, so the near pane, its back, and the
   * far wall of a tank otherwise stack into a milky sheet; in air only the
   * outward face draws, which leaves one layer. These scales fade the lake
   * treatment on that layer at head-on incidence — no sky gloss, the color
   * pulled toward the water tint, thinner — so a tank window is a tinted
   * sheet of water you look through, at every angle; grazing angles keep
   * more of the lake shading. A pane is never dropped for being looked at
   * straight on: that read as a dry room with fish floating in it, and the
   * per-pixel head-on test that did the dropping was a cone through the
   * pane, which drew as a circle. The mesher marks panes (`FLUID_PANE_BIT`);
   * a vertical face against open air — the front of a spreading flow, a
   * waterfall, a leak's edge — is the water's own surface and never takes
   * this treatment. Underwater viewing is untouched (`airSideFace` is 0
   * while submerged).
   */
  airSideFaceAlphaScale: 0.42,
  airSideFaceGlossScale: 0.0,
  airSideFaceTintMix: 0.85,
  /**
   * How much of the flat water colour a window lays over the refracted view
   * behind it, relative to the lake surface's tint amount. The run's own fog
   * already colours what lies behind the glass; the flat layer on top only
   * frosted the pane.
   */
  airSideFaceRefractionTintScale: 0.3,

  /**
   * What a tank window shows is the water behind it. The eye's ray crosses
   * the pane and runs through the tank to the first thing in it — a fish,
   * the floor, the back wall — or out of the water through the surface or
   * the far wall; along that run the water absorbs and in-scatters as the
   * fog does around a diver. Without it a tank of any size read as a dry
   * room with fish hanging in the air: the pane was a thin tinted sheet and
   * the floor through it looked like the floor through a door.
   *
   * Extinction per block along that run, per channel, relative to the
   * downwelling extinction. Stronger than the diver's view fog
   * (`viewExtinctionScale`), whose clarity is tuned for swimming through
   * open water: from outside, a tank has to read as water at a glance,
   * with the far wall gone blue and a fish near the glass still crisp.
   * Kept light enough that a small tank still reads as clear glass with
   * water behind it, not a blue haze: at 0.7 a three-block tank went flat
   * and matte (18 Oct).
   */
  paneViewExtinctionScale: 0.28,
  /**
   * The run assumed where the frame has nothing to measure it with (no
   * glass in view to draw the water's exit for — a Barrier tank — or no
   * scene depth on this target): a fixed few blocks of water.
   */
  paneFallbackPathBlocks: 3,
  /** Longest run a pane fogs over; past it the water is all scatter. */
  paneMaxPathBlocks: 48,

  /** Max blocks scanned upward when measuring a water column's surface. */
  maxSurfaceScanBlocks: 96,

  /**
   * Bounds of the walk that finds the open surface of the water a roofed
   * column belongs to (`findWaterBodySurface`): voxels visited, and blocks
   * it strays sideways from the column. A shelf or an arch in open sea
   * costs a few dozen visits; a sealed cave spends the budget and keeps
   * its highest roof.
   */
  bodySurfaceSearchVoxels: 4096,
  bodySurfaceSearchRadius: 32,

  /**
   * A column whose top meets air under a roof this close above it (an air
   * bell, a pocket under a sunken ceiling) may be a bubble trapped inside
   * deeper water, so its open surface is looked for too. The walk from a
   * pocket never descends and stops after this many voxels: the way out to
   * the higher water is at the pocket's edge, and a pond under a canopy
   * should cost next to nothing.
   */
  pocketRoofScanBlocks: 16,
  pocketSurfaceSearchVoxels: 512,

  /**
   * Height of a resting fluid surface within its voxel. Mirrors
   * FLUID_BASE_HEIGHT in the mesher so the waterline plane matches the
   * rendered surface.
   */
  fluidSurfaceHeight: 0.875,

  /**
   * How far a flowing fluid's surface drops per stage of spread. Mirrors
   * FLUID_STAGE_DROPOFF in the mesher; sets the crest spacing of the flow
   * cue in blocks rather than in height.
   */
  fluidStageDropoff: 0.1,
});

/**
 * Radians of flow-crest phase per block of rest height: one full crest every
 * {@link WATER_OPTICS.flowCrestSpacingBlocks} blocks on a sheet falling a
 * full stage per block.
 */
export const FLOW_CREST_PHASE_PER_HEIGHT =
  (2 * Math.PI) /
  (WATER_OPTICS.fluidStageDropoff * WATER_OPTICS.flowCrestSpacingBlocks);

/**
 * Rest height within its voxel above which a fluid surface vertex is a spill
 * corner — one the mesher raised to the full block because fluid stands on
 * a voxel sharing it, so the sheet meets the wall of the block pouring onto
 * it. A resting surface sits at {@link WATER_OPTICS.fluidSurfaceHeight} and
 * every flow stage only lowers it, so nothing else reaches past this
 * midpoint. The vertex stage leaves these corners out of the wave: the wall
 * edge they are welded to sits on its voxel floor and cannot move with them.
 */
export const FLUID_SPILL_CORNER_MIN_HEIGHT =
  (WATER_OPTICS.fluidSurfaceHeight + 1) / 2;

export const WATER_SURFACE_SCATTER_COLOR = new Color(
  WATER_OPTICS.surfaceScatterColor,
);

function scaleCoefficients(
  coefficients: WaterChannelCoefficients,
  scale: number,
): WaterChannelCoefficients {
  return {
    red: coefficients.red * scale,
    green: coefficients.green * scale,
    blue: coefficients.blue * scale,
  };
}

export const WATER_VIEW_EXTINCTION: WaterChannelCoefficients =
  scaleCoefficients(
    WATER_OPTICS.downwellingExtinction,
    WATER_OPTICS.viewExtinctionScale,
  );

/** Extinction along the run of water seen through a tank window. */
export const WATER_PANE_EXTINCTION: WaterChannelCoefficients =
  scaleCoefficients(
    WATER_OPTICS.downwellingExtinction,
    WATER_OPTICS.paneViewExtinctionScale,
  );

/**
 * The underwater in-scatter's brightness, against the scatter colour, for
 * a ray whose unit direction has vertical component `dirY` (mirrors the
 * fog fragment and the sky dome's reflection band).
 */
export function underwaterInScatterScale(dirY: number): number {
  const y = Math.min(1, Math.max(-1, dirY));
  return 1 + WATER_OPTICS.underwaterInScatterTilt * y;
}

/**
 * The in-scatter seen looking straight down from just under the surface,
 * against the scatter colour, per channel (Water 2.0): the light coming up
 * from below was scattered deeper, where the water has taken more red, so
 * the abyss is bluer than the water around the eye. It is the colour deep
 * water shows from above (`deepSurfaceScatterScale` through the column)
 * before the surface's transmission (1 - F) / n^2 takes its share, so the
 * fog a diver looks down into and the sea seen from above are one colour.
 */
export function underwaterAbyssTint(): WaterChannelCoefficients {
  const W = WATER_OPTICS;
  const n = W.refractiveIndex;
  const leave = (1 - 0.02) / (n * n);
  const depth = 16 * W.aboveSurfaceScatterDepthScale;
  const of = (scale: number, extinction: number) =>
    (scale * Math.exp(-extinction * depth)) / leave;
  return {
    red: of(W.deepSurfaceScatterScale.red, W.downwellingExtinction.red),
    green: of(W.deepSurfaceScatterScale.green, W.downwellingExtinction.green),
    blue: of(W.deepSurfaceScatterScale.blue, W.downwellingExtinction.blue),
  };
}

/** The classic abyss: the in-scatter tilt's own floor, the same in every channel. */
export const CLASSIC_ABYSS_TINT = 1 - WATER_OPTICS.underwaterInScatterTilt;

/**
 * The share of light the surface passes from above to a ray meeting it
 * from below at `cosIncidence` to its normal (mirrors the Snell-window
 * underside): none beyond the critical angle, where the surface reflects
 * everything, and Schlick's Fresnel on the air-side angle inside it.
 */
export function undersideTransmission(cosIncidence: number): number {
  const cosI = Math.min(1, Math.max(0, cosIncidence));
  const n = WATER_OPTICS.refractiveIndex;
  const sinT2 = n * n * (1 - cosI * cosI);
  if (sinT2 >= 1) return 0;
  const cosT = Math.sqrt(1 - sinT2);
  return 1 - (0.02 + 0.98 * Math.pow(1 - cosT, 5));
}

/** Cosine of the critical angle, from straight up, seen from below. */
export const UNDERSIDE_CRITICAL_COS = Math.sqrt(
  1 - 1 / (WATER_OPTICS.refractiveIndex * WATER_OPTICS.refractiveIndex),
);

/**
 * The share of the scene above in the underside's colour at `cosIncidence`
 * (mirrors the Snell window in shading/water-surface.ts): the window's Fresnel transmission over
 * the dry world showing through the rest of the surface.
 */
export function undersideSceneShare(cosIncidence: number): number {
  const cosI = Math.min(1, Math.max(0, cosIncidence));
  const leak =
    WATER_OPTICS.undersideSceneTransmit *
    MathUtils.lerp(
      WATER_OPTICS.undersideSceneGrazingShare,
      1,
      Math.min(cosI / UNDERSIDE_CRITICAL_COS, 1),
    );
  const window = undersideTransmission(cosI);
  return window + (1 - window) * leak;
}

/**
 * How much of a depth the downwelling extinction acts on
 * (`WATER_OPTICS.shallowClearDepth`): d^2 / (d + clear), so shallow water
 * keeps its light and deep water absorbs as before.
 */
export function absorbingDepth(depth: number): number {
  const d = Math.max(depth, 0);
  return (d * d) / (d + WATER_OPTICS.shallowClearDepth);
}

export function getDownwellingTransmittance(depth: number, out: Color): Color {
  const clampedDepth = absorbingDepth(depth);
  const { red, green, blue } = WATER_OPTICS.downwellingExtinction;
  return out.setRGB(
    Math.exp(-red * clampedDepth),
    Math.exp(-green * clampedDepth),
    Math.exp(-blue * clampedDepth),
  );
}

export function getEffectiveScatterStrength(sunStrength: number): number {
  const sun = MathUtils.clamp(sunStrength, 0, 1);
  return (
    WATER_OPTICS.nightScatterFloor + (1 - WATER_OPTICS.nightScatterFloor) * sun
  );
}

export function getUnderwaterAmbientColor(
  depth: number,
  sunStrength: number,
  out: Color,
): Color {
  getDownwellingTransmittance(depth, out);
  const scatter = getEffectiveScatterStrength(sunStrength);
  return out.multiply(WATER_SURFACE_SCATTER_COLOR).multiplyScalar(scatter);
}

export type FluidQuery = (vx: number, vy: number, vz: number) => boolean;

export type WaterColumnSample = {
  depth: number;
  surfaceY: number;
  /** The column ends at a roof: `surfaceY` is its underside. */
  roofed?: boolean;
};

/**
 * The water column over a point. `isSealedAt` says whether a fluid voxel is
 * still water sealed under a roof: the mesher fills such a voxel to its top
 * and draws no surface (`is_sealed_under_ceiling` in the mesher), so its
 * waterline is the roof rather than the resting height, and a diver pressed
 * against a flooded cave roof stays under.
 */
export function measureWaterColumn(
  isFluidAt: FluidQuery,
  x: number,
  y: number,
  z: number,
  isSealedAt?: FluidQuery,
): WaterColumnSample | null {
  const vx = Math.floor(x);
  const vz = Math.floor(z);
  let vy = Math.floor(y);

  if (!isFluidAt(vx, vy, vz)) {
    return null;
  }

  const maxY = vy + WATER_OPTICS.maxSurfaceScanBlocks;
  while (vy + 1 <= maxY && isFluidAt(vx, vy + 1, vz)) {
    vy += 1;
  }

  const roofed = isSealedAt?.(vx, vy, vz) ?? false;
  const surfaceY = vy + (roofed ? 1 : WATER_OPTICS.fluidSurfaceHeight);
  const depth = surfaceY - y;
  if (depth <= 0) {
    return null;
  }

  return roofed ? { depth, surfaceY, roofed } : { depth, surfaceY };
}

/**
 * The open surface of the water a roofed column belongs to. Under a shelf
 * or an arch in open sea the column's own top is the rock's underside, and
 * a waterline there cut the water beside it in two: everything above the
 * rock lost its fog and its depth, a hard line across the view that jumped
 * as the diver swam in and out from under the overhang.
 *
 * Walks the connected fluid from the column's top voxel `(vx, vy, vz)`,
 * highest voxel first, so wherever the water rises it climbs straight to
 * the top and a shelf costs only the walk to its edge. The first column
 * top that is not sealed is the surface. A cave sealed all round keeps its
 * highest roof the walk reaches, so a low roof never cuts its own higher
 * dome out of the water either.
 *
 * `fromPocket` starts from a column whose top is open to air trapped under
 * a roof: an air bell in a sunken hall. That top is the fallback, and only
 * a surface higher than it counts, so a diver under the bell sees the sea
 * the bell sits in rather than the bubble's floor as the waterline.
 */
export function findWaterBodySurface(
  isFluidAt: FluidQuery,
  isSealedAt: FluidQuery,
  vx: number,
  vy: number,
  vz: number,
  fromPocket = false,
): number {
  const radius = WATER_OPTICS.bodySurfaceSearchRadius;
  const span = radius * 2 + 1;
  const minY = fromPocket ? vy : vy - radius;
  const maxY = vy + WATER_OPTICS.maxSurfaceScanBlocks;
  const levels: number[][] = [];
  const seen = new Set<number>();
  let top = -1;

  const push = (x: number, y: number, z: number) => {
    const dx = x - vx + radius;
    const dz = z - vz + radius;
    if (dx < 0 || dx >= span || dz < 0 || dz >= span) return;
    if (y < minY || y > maxY) return;
    const level = y - minY;
    const key = (level * span + dx) * span + dz;
    if (seen.has(key) || !isFluidAt(x, y, z)) return;
    seen.add(key);
    (levels[level] ??= []).push(dx * span + dz);
    if (level > top) top = level;
  };

  let highestRoof = vy + (fromPocket ? WATER_OPTICS.fluidSurfaceHeight : 1);
  const budget = fromPocket
    ? WATER_OPTICS.pocketSurfaceSearchVoxels
    : WATER_OPTICS.bodySurfaceSearchVoxels;
  let visits = 0;
  push(vx, vy, vz);
  while (top >= 0 && visits < budget) {
    const level = levels[top];
    if (!level || level.length === 0) {
      top -= 1;
      continue;
    }
    const packed = level.pop() as number;
    const x = vx + Math.floor(packed / span) - radius;
    const z = vz + (packed % span) - radius;
    const y = top + minY;
    visits += 1;

    if (!isFluidAt(x, y + 1, z)) {
      if (!isSealedAt(x, y, z)) {
        if (!fromPocket || y > vy) return y + WATER_OPTICS.fluidSurfaceHeight;
      } else {
        highestRoof = Math.max(highestRoof, y + 1);
      }
    }
    push(x, y + 1, z);
    push(x + 1, y, z);
    push(x - 1, y, z);
    push(x, y, z + 1);
    push(x, y, z - 1);
    push(x, y - 1, z);
  }

  return highestRoof;
}

function expSmooth(
  current: number,
  target: number,
  speed: number,
  deltaSeconds: number,
): number {
  const alpha = 1 - Math.exp(-speed * deltaSeconds);
  return MathUtils.lerp(current, target, alpha);
}

export type WaterOpticsFrameInput = {
  /**
   * The water column over the camera this frame (`null` in air), measured
   * by the caller — `World.measureWaterColumnAt` resolves the chunk once
   * and walks it directly, which is why the query is not taken here.
   */
  column: WaterColumnSample | null;
  sunStrength: number;
  deltaSeconds: number;
  /**
   * The regional water look where the camera is (`World.getWaterLookAt`):
   * `null` for the world's plain water, `undefined` where it is not known
   * (no chunk there yet), which holds the look the camera already has.
   */
  look?: WaterLook | null;
  /**
   * The eye against the water surface it is at, as drawn (`World`'s
   * waterline measure), while one is within a block or two; `null` or left
   * out with none near. Given, the submersion is where the eye is against
   * that surface this frame and nothing eased over time: an eased value
   * trails a body that falls in, and for as long as it trails, everything
   * under the water is drawn without the water in front of it. The frame it
   * stops being given, the submersion is wholly the side the eye is on.
   */
  waterline?: WaterlineEye | null;
};

/** The eye against the surface it is at (`WaterOpticsFrameInput.waterline`). */
export type WaterlineEye = {
  /**
   * How far under the surface the view's middle is, blocks (negative over
   * it): the eye's own depth, moved by the lens's tilt while the view is
   * split.
   */
  below: number;
  /**
   * Half the height the view's split takes up there, blocks: the view is
   * all air at `below <= -reach` and all water at `below >= reach`. Zero
   * where the view is not split (the classic switch), which fades in over
   * {@link WATER_OPTICS.waterlineFadeDepth} under the surface instead.
   */
  reach: number;
};

/** The field of view (degrees, vertical) `waterline.lensDepth` is given at. */
export const WATERLINE_LENS_FOV = 100;

/**
 * The split's lens depth at a field of view: `lensDepth` at
 * {@link WATERLINE_LENS_FOV} degrees, shallower for a wider view and deeper
 * for a narrower one. What it keeps is the lens's reach: the furthest the
 * eye can be from the surface with the line in the frame is
 * `depth / cos(fov / 2)` (looking down at it), and a view that widens as a
 * body sprints or falls would otherwise carry the line into the frame of
 * someone wading, who stood clear of it at rest.
 */
export function waterlineLensDepthAt(
  lensDepth: number,
  fovDegrees: number,
): number {
  const halfCos = (degrees: number) =>
    Math.cos(MathUtils.degToRad(MathUtils.clamp(degrees, 10, 170) / 2));
  return (lensDepth * halfCos(fovDegrees)) / halfCos(WATERLINE_LENS_FOV);
}

/** The camera's frame for {@link waterlineLensSpan}: unit axes in the world. */
export type WaterlineLensView = {
  forward: { x: number; y: number; z: number };
  up: { x: number; y: number; z: number };
  right: { x: number; y: number; z: number };
  /** Tangent of half the vertical field of view. */
  tanHalfFovY: number;
  /** Width over height. */
  aspect: number;
};

/**
 * Where the lens of the view's split (`water.waterline`) sits against the
 * surface: the split's lens is a plane `lensDepth` in front of the eye,
 * square to the view, and each pixel is under water where its point of that
 * plane is under the surface (the surface at the eye, tilted by the swell's
 * `slopeX`/`slopeZ`). `centre` is how far the plane's middle is under the
 * eye against that surface, `reach` the half height it spans there, blocks:
 * with the eye `below` the surface, the view is split exactly while
 * `|below + centre| < reach`.
 *
 * Both follow the camera: looking down lowers the lens, a wide field of
 * view makes it taller. A reach guessed for a level view (the first one,
 * `lensDepth * 1.25`) is short of this whenever the view tilts, so the
 * split came on with a slab of the frame already under the line: a block of
 * the underwater look appearing whole at the foot of the screen, and
 * leaving whole, as the eye bobbed across the guess.
 */
export function waterlineLensSpan(
  lensDepth: number,
  slopeX: number,
  slopeZ: number,
  view?: WaterlineLensView,
): { centre: number; reach: number } {
  if (!view) return { centre: 0, reach: lensDepth * 1.25 + 0.02 };
  const against = (axis: { x: number; y: number; z: number }) =>
    slopeX * axis.x + slopeZ * axis.z - axis.y;
  return {
    centre: lensDepth * against(view.forward),
    reach:
      lensDepth *
      view.tanHalfFovY *
      (view.aspect * Math.abs(against(view.right)) +
        Math.abs(against(view.up))),
  };
}

/**
 * The share of the view that starts under the water, 0..1, for an eye at a
 * surface (`WaterlineEye`): what the eye's own submersion is there.
 */
export function waterlineSubmersion(eye: WaterlineEye): number {
  if (eye.reach > 0) {
    return MathUtils.clamp(0.5 + eye.below / (2 * eye.reach), 0, 1);
  }
  return MathUtils.clamp(eye.below / WATER_OPTICS.waterlineFadeDepth, 0, 1);
}

/** A regional water look at a point: the colour water takes on there
 * (0..1) and how far it has turned (0 plain water, 1 wholly that colour). */
export type WaterLook = { r: number; g: number; b: number; amount: number };

/**
 * Per-frame driver of the camera's underwater state. Smooths submersion and
 * depth across the waterline, and derives the ambient water color, sky fade,
 * and near-camera light filter that the renderer uniforms consume.
 */
export class WaterOptics {
  public submersion = 0;

  public depth = 0;

  public waterPlaneY = 0;

  public skyFade = 0;

  /**
   * The underwater view extinction this frame, relative to the baked
   * `viewExtinctionScale`: 1 under full sun, up to
   * `nightViewExtinctionBoost` with none, times
   * `1 + regionalLook.viewExtinctionBoost * lookAmount` in turned water. In
   * partly turned water that product is one number standing in for two
   * shares (`turbidScatter`): right for an effect that takes one number,
   * while the fog itself takes the shares apart.
   */
  public viewExtinctionScale = 1;

  public readonly ambientColor = new Color(0, 0, 0);

  public readonly lightFilter = new Color(1, 1, 1);

  /**
   * How strongly the water around the camera wears its regional look,
   * 0..1, eased over time and shaped as the surface shader shapes it
   * (`regionalLook.amountCurve`): what a view effect of the app's own (a
   * lens tint, drifting silt) should scale by. Follows the camera's place
   * in air too, so it is already there at the moment of a dive.
   */
  public lookAmount = 0;

  /** The eased amount before shaping. */
  private lookTurned = 0;

  /** The colour of that look (meaningful while `lookAmount` is over 0). */
  public readonly lookColor = new Color(0, 0, 0);

  /** The look, premultiplied, as it is eased: colour times amount. */
  private readonly lookPremultiplied = new Color(0, 0, 0);

  /**
   * The in-scatter of the turned share of the water around the camera (the
   * look's colour under this light, at this depth); black in plain water.
   * Partly turned water is seen through as two shares, the way its surface
   * shows it from above (`regionalLook.bodyDensity`): `lookAmount` of the
   * view passes through fully turned water and fades into this within a
   * block or two, the rest through plain water and into the plain scatter.
   * `ambientColor` is the two mixed, `viewExtinctionScale` one number
   * standing in for both.
   */
  public readonly turbidScatter = new Color(0, 0, 0);

  private readonly transmittanceScratch = new Color();

  /** Whether the last frame had the eye at a surface (`waterline` given). */
  private wasAtSurface = false;

  update(input: WaterOpticsFrameInput): void {
    const { column, sunStrength, deltaSeconds } = input;
    const delta = MathUtils.clamp(deltaSeconds, 0, 0.1);

    const targetSubmersion = column
      ? MathUtils.clamp(column.depth / WATER_OPTICS.waterlineFadeDepth, 0, 1)
      : 0;
    const targetDepth = column ? column.depth : 0;
    if (column) {
      this.waterPlaneY = column.surfaceY;
    }

    if (input.waterline) {
      // At a surface the eye's side of it is where the eye is, this frame.
      this.submersion = waterlineSubmersion(input.waterline);
      this.wasAtSurface = true;
    } else if (this.wasAtSurface) {
      // The frame the surface is left behind (sunk past it, climbed out, or
      // carried across by one slow frame) the eye is wholly on its own side:
      // easing from where the surface left it would trail the body again.
      this.wasAtSurface = false;
      this.submersion = targetSubmersion;
    } else {
      const submersionSpeed =
        targetSubmersion > this.submersion
          ? WATER_OPTICS.submersionRiseSpeed
          : WATER_OPTICS.submersionFallSpeed;
      this.submersion = expSmooth(
        this.submersion,
        targetSubmersion,
        submersionSpeed,
        delta,
      );
      if (this.submersion < 0.002 && targetSubmersion === 0) {
        this.submersion = 0;
      }
    }

    this.depth = column
      ? expSmooth(
          this.depth,
          targetDepth,
          WATER_OPTICS.depthSmoothingSpeed,
          delta,
        )
      : targetDepth;

    getUnderwaterAmbientColor(this.depth, sunStrength, this.ambientColor);

    this.viewExtinctionScale = MathUtils.lerp(
      WATER_OPTICS.nightViewExtinctionBoost,
      1,
      MathUtils.clamp(sunStrength, 0, 1),
    );

    // The regional look, eased premultiplied so the colour and the amount
    // arrive together: turned water scatters its own colour and closes the
    // view, each in proportion to how far it has turned.
    if (input.look !== undefined) {
      const R = WATER_OPTICS.regionalLook;
      const to = input.look;
      const amount = to ? MathUtils.clamp(to.amount, 0, 1) : 0;
      this.lookTurned = expSmooth(
        this.lookTurned,
        amount,
        R.smoothingSpeed,
        delta,
      );
      this.lookPremultiplied.setRGB(
        expSmooth(
          this.lookPremultiplied.r,
          to ? to.r * amount : 0,
          R.smoothingSpeed,
          delta,
        ),
        expSmooth(
          this.lookPremultiplied.g,
          to ? to.g * amount : 0,
          R.smoothingSpeed,
          delta,
        ),
        expSmooth(
          this.lookPremultiplied.b,
          to ? to.b * amount : 0,
          R.smoothingSpeed,
          delta,
        ),
      );
      if (this.lookTurned < 0.002 && amount === 0) {
        this.lookTurned = 0;
        this.lookPremultiplied.setRGB(0, 0, 0);
      }
      this.lookAmount = 1 - (1 - this.lookTurned) ** R.amountCurve;
    }
    if (this.lookTurned > 0) {
      const R = WATER_OPTICS.regionalLook;
      const inverse = 1 / Math.max(this.lookTurned, 1e-3);
      this.lookColor.setRGB(
        this.lookPremultiplied.r * inverse,
        this.lookPremultiplied.g * inverse,
        this.lookPremultiplied.b * inverse,
      );
      const scatter =
        getEffectiveScatterStrength(sunStrength) *
        R.scatterGain *
        Math.exp(-R.scatterDepthDimming * Math.max(this.depth, 0));
      this.turbidScatter.copy(this.lookColor).multiplyScalar(scatter);
      this.ambientColor.lerp(this.turbidScatter, this.lookAmount);
      this.viewExtinctionScale *= 1 + R.viewExtinctionBoost * this.lookAmount;
    } else {
      this.turbidScatter.setRGB(0, 0, 0);
    }

    this.skyFade =
      this.submersion *
      (1 - Math.exp(-WATER_OPTICS.skyFadeExtinction * this.depth));

    getDownwellingTransmittance(this.depth, this.transmittanceScratch);
    const floor = WATER_OPTICS.lightFilterFloor;
    this.lightFilter.setRGB(
      MathUtils.lerp(
        1,
        floor + (1 - floor) * this.transmittanceScratch.r,
        this.submersion,
      ),
      MathUtils.lerp(
        1,
        floor + (1 - floor) * this.transmittanceScratch.g,
        this.submersion,
      ),
      MathUtils.lerp(
        1,
        floor + (1 - floor) * this.transmittanceScratch.b,
        this.submersion,
      ),
    );
  }
}
