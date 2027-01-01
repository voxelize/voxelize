import "./style.css";

import * as VOXELIZE from "@voxelize/core";
import {
  DepthOfFieldPass,
  Effect,
  EffectComposer,
  EffectPass,
  FxaaEffect,
  GodRaysEffect,
  LensFlareEffect,
  POST_QUALITY_PRESETS,
  SceneOverlayEffect,
  ScenePass,
  ToneMapEffect,
  type EffectInputs,
  type Vec4Node,
} from "@voxelize/postprocessing";
import { GUI } from "lil-gui";
import { clamp, fract, Fn, mix, pow, step, uv, vec3, vec4 } from "three/tsl";
import * as THREE from "three/webgpu";

import "@voxelize/core/styles.css"; //? For official use, you should do `@voxelize/core/styles.css` instead.

import LolImage from "./assets/lol.png";
import {
  BOT_HEAD_COLOR,
  BOT_HEAD_FRONT_COLOR,
  BOT_SCALE,
} from "./config/constants";
import { critters } from "./critters";
import { Map } from "./map";
import { setupVoice } from "./voice";
import { setupWater } from "./water";
import { setupWorld } from "./world";

VOXELIZE.configurePerfLogging(
  new URLSearchParams(window.location.search).has("perf"),
);

const canvas = document.getElementById("main") as HTMLCanvasElement;

/* -------------------------------------------------------------------------- */
/*                               VOXELIZE WORLD                               */
/* -------------------------------------------------------------------------- */
// `?graphics=low|medium|high|ultra`: the world's optional effects (glass
// panes, translucent sun shadows) and the frame's (half-float buffers, lens
// flare, tone map). `low` draws as the engine did before them.
const graphicsQuality =
  VOXELIZE.parseRenderQuality(
    new URLSearchParams(window.location.search).get("graphics"),
  ) ?? "medium";
const postQuality = POST_QUALITY_PRESETS[graphicsQuality];
// `?glass=1`: the experimental glass panes, in no preset.
const isGlassOn =
  new URLSearchParams(window.location.search).get("glass") === "1";
// `?foliage=1`: experimental translucent leaves (the sun through them), in
// no preset.
const isFoliageOn =
  new URLSearchParams(window.location.search).get("foliage") === "1";
// `?fixtureshadows=1`: experimental fixture shadows (a light declared
// `fixtureShadow` starts its shadow maps at 0.2 block), in no preset and not
// effective yet (the glass and light docs page has why).
const isFixtureShadowsOn =
  new URLSearchParams(window.location.search).get("fixtureshadows") === "1";

// For a server that streams a far-terrain materials descriptor. A deep
// wall of class 2 alternates two seams over 32 blocks at two texels per block.
// This option is inert when the server sends no far terrain.
const veinWall = new Uint8Array(2 * 32 * 32 * 4);
for (let y = 0; y < 32; y++) {
  for (let x = 0; x < 32; x++) {
    const vein = y === 10 + (x >> 3) && x > 4 && x < 26;
    veinWall.set(
      vein ? [84, 229, 193, 180] : [61, 68, 81, 0],
      4 * (32 * y + x),
    );
    veinWall.set(
      y === 24 - (x >> 2) ? [163, 135, 88, 64] : [61, 68, 81, 0],
      4 * (1024 + 32 * y + x),
    );
  }
}

// Set true to fly through meshed billows at y=256. Nearby faces clear
// the view while banks beyond 42 blocks keep their full silhouette.
const flyThroughClouds = false;

const world = new VOXELIZE.World({
  // setupWorld gives this light-emitting solid its own shader.
  gpuOpaqueBlocks: ["Andesite"],
  // A registry with static standalone latticework can group its atlas shapes.
  // gpuStandaloneCutouts: ["Lattice", "Grille"],
  // Static translucent atlas finishes can share a draw without translucent shadows.
  // gpuBlendedBlocks: ["Haze", "Mist"],
  // Pool walls share their own draw while transparency accumulates.
  gpuWindowedFluids: true,
  // Let a small camera sway reuse the main view's terrain draw list.
  gpuTerrainCullPadding: 0.125,
  // Keep the list when new sections arrive outside the padded view.
  reuseGpuTerrainOffscreenUpdates: true,
  // Reject the narrow side of a rigid wall outside a camera plane.
  tightGpuTerrainBounds: true,
  // Locate lights and wide colliders while decoding new columns.
  indexedBlockScans: true,
  // Find display overrides in the same pass for arrival relighting.
  indexedDisplayScans: true,
  // Group small surfaces of each section in bounded worker transfers.
  compactMeshTransfers: "paged",
  // Stream adjacent sections in a single upload per vertex channel.
  compactGpuTerrain: true,
  reuseGpuTerrainVertices: true,
  // Upload one source index word per standard terrain quad.
  packGpuTerrainQuads: true,
  // Keep the section id beside XYZ in rigid quantized vertices.
  packGpuSectionIds: true,
  // Diffuse nights. The moon keeps its light but casts no sharp shadows.
  moonShadows: false,
  // Share outer shadow draws on a long flight, leaving the nearest map alone.
  outerShadowRefresh: [
    { intervalMs: 32, maxTravel: 1.5 },
    { intervalMs: 72, maxTravel: 4 },
  ],
  // Prepare fixed image sequences while the atlas loads.
  blockAnimationCacheBytes: 1024 * 1024,
  // For a sampler with inland lakes and no global sea.
  farTerrainSea: false,
  // Pack flat rows together when a tile carries floating land.
  farTerrainMergeSkyFaces: true,
  // Switch distant tile detail in one frame during a flight.
  farTerrainFadeMs: 0,
  // Rebuild the far side of a border edit when its column arrives.
  deferUnloadedRemesh: true,
  // Spread GPU writes across draws, scaling the allowance on slow arrivals.
  meshApplyBudgetBytes: 512 * 1024,
  // Check whether the next section fits before attaching it.
  preflightMeshUploads: true,
  meshApplyCatchUpMs: 80,
  // Keep the full forward reach and mesh the next steps underfoot first.
  // Also enables farTerrain.options.deferIdleWork and mergeUploadRanges
  // for streamed GPU terrain.
  streamCorridor: {
    minSpeed: 18,
    halfWidth: 3,
    betweenFrames: true,
    // Finish columns as the edge of a four-block-wide camera reaches them.
    fullHeightRadius: 2,
    aimOnArrival: true,
    prefetchExactMoves: true,
    maxContinuousSpeed: 48,
    smoothLongStrides: true,
    edgeWaitMs: 750,
  },
  farTerrainWallMaps: {
    span: 16,
    texelsPerSide: 32,
    panels: 2,
    maps: { 2: veinWall },
    // The first vein continues over solid ground, repeating every 16 blocks.
    tops: { 2: veinWall.subarray(0, 32 * 32 * 4) },
  },
  textureUnitDimension: 8,
  cloudsOptions: flyThroughClouds
    ? {
        billows: true,
        billowProfile: "cumulus",
        height: 12,
        dimensions: [6, 3, 6],
        billowFadeIn: [6, 42],
      }
    : {},
  // For floating worlds, keep only islands and their trees. Use
  // farTerrainSkyCanopy instead to keep ground and sea beneath the islands.
  // Worlds without a tile sampler draw no far terrain.
  farTerrainDistance: 384,
  farTerrainFloatingOnly: true,
  farTerrainShareLayers: true,
  // Use the sampler's material index at each floating column.
  farTerrainSkyClasses: true,
  // Preserve thin features if the sampler supplies full-size voxels.
  farTerrainDetailVoxels: true,
  // Carry the broad rock beds across tile edges at every detail level.
  farTerrainStrata: { period: 20, thickness: 4, contrast: 0.24 },
  renderEffects: {
    ...VOXELIZE.WORLD_QUALITY_PRESETS[graphicsQuality],
    glass: isGlassOn,
    foliage: isFoliageOn,
    fixtureShadows: isFixtureShadowsOn,
  },
  // Sized for the local-lights benchmark scenes (10k registered emitters).
  localLights: {
    maxRegisteredLights: 12288,
    compactGrid: true,
    stableLightRows: true,
    cacheStaticLightCells: true,
    skipZeroShareBlocks: true,
  },
  // The sorted pipeline draws foliage and glass once, not back then front.
  singlePassSeeThrough: true,
  // `?culling=sight` draws every section as a mesh of its own and leaves out
  // the ones behind walls.
  ...(new URLSearchParams(window.location.search).get("culling") ===
    "sight" && { regionArenas: null, isCullingChunksBySight: true }),
  // `?terrain=packed` is the terrain of a phone: shared pages without a
  // compute pass, nothing behind walls, far sun maps now and then.
  ...(new URLSearchParams(window.location.search).get("terrain") ===
    "packed" && {
    regionArenas: {
      culling: "cpu",
      regionSizeInChunks: 32,
      pageVertexCapacity: 65_535,
      firstPageVertexCapacity: 1 << 14,
      slotSlack: 1.1,
      indexPerVertexRatio: 1.5,
    },
    isCullingChunksBySight: true,
    outerShadowRefresh: [
      { intervalMs: 250, maxTravel: 8 },
      { intervalMs: 1000, maxTravel: 24 },
    ],
  }),
  // `?transparency=sorted` draws the sorted pipeline instead, for A/B.
  orderIndependentTransparency:
    new URLSearchParams(window.location.search).get("transparency") === "sorted"
      ? null
      : {
          ...VOXELIZE.defaultOrderIndependentTransparencyOptions,
          cullGpuWater: true,
          gpuSectionCullLimit: 64,
        },
});
// Glass panes (experimental): refracted, mirrored, sunlit, while the
// blended layers accumulate.
if (isGlassOn) world.setBlockGlass("Glass", {});
// Ice is a solid of glass, not a pane (`volume`), clear (`milk` 0): its
// path through the block deepens its tint, front faces only, world-space
// cracks and bubbles inside and a rim glow. It dims the light (the
// server's `light_attenuation`), so a roof of it does not pour daylight
// into the room under it.
if (isGlassOn) {
  world.setBlockGlass("Ice", {
    ior: 1.31,
    smooth: 1,
    volume: 1,
    milk: 0,
    veins: 0.35,
    bubbles: 0.6,
    glow: 0.3,
  });
}
// actual world setup code handled later after network and world are initialized

/* -------------------------------------------------------------------------- */
/*                         THREE-JS UTILITIES/CLASSES                         */
/* -------------------------------------------------------------------------- */
const camera = new THREE.PerspectiveCamera(
  90,
  window.innerWidth / window.innerHeight,
  0.1,
  5000,
);
// Particle hints can share this mask with labels. With @voxelize/particles,
// prewarm and emit { ...look, cameraLayer: sceneOverlay.cameraLayer }.
// camera.layers.disable(sceneOverlay.cameraLayer) hides both during capture.
const sceneOverlay = { cameraLayer: VOXELIZE.SCENE_OVERLAY_LAYER };
camera.layers.enable(sceneOverlay.cameraLayer);

const renderer = new THREE.WebGPURenderer({
  canvas,
});
renderer.setSize(
  renderer.domElement.offsetWidth,
  renderer.domElement.offsetHeight,
);
renderer.setPixelRatio(1);
renderer.outputColorSpace = THREE.SRGBColorSpace;
// Nothing draws until the device is up (`start` waits on it).
const rendererReady = renderer.init();
// Allow a few unchanged uniform words per write during this world's use.
world.onDispose(VOXELIZE.coalesceUniformUploads(renderer));

// resize window event listener found inside start() function

/* -------------------------------------------------------------------------- */
/*                             VISUAL IMPROVEMENTS                            */
/* -------------------------------------------------------------------------- */
const lightShined = new VOXELIZE.LightShined(world);

// `?bodies=batch` draws the boxes of every player and bot in one call.
const bodies =
  new URLSearchParams(window.location.search).get("bodies") === "batch"
    ? new VOXELIZE.CanvasBoxBatch()
    : null;
if (bodies) world.add(bodies);

world.sky.setShadingPhases([
  // start of sunrise
  {
    name: "sunrise",
    color: {
      top: "#7694CF",
      middle: "#B0483A",
      bottom: "#222",
    },
    skyOffset: 0.05,
    voidOffset: 0.6,
    start: 0.2,
  },
  // end of sunrise
  {
    name: "daylight",
    color: {
      top: "#73A3FB",
      middle: "#B1CCFD",
      bottom: "#222",
    },
    skyOffset: 0,
    voidOffset: 0.6,
    start: 0.25,
  },
  // start of sunset
  {
    name: "sunset",
    color: {
      top: "#A57A59",
      middle: "#FC5935",
      bottom: "#222",
    },
    skyOffset: 0.05,
    voidOffset: 0.6,
    start: 0.7,
  },
  // end of sunset
  {
    name: "night",
    color: {
      top: "#000",
      middle: "#000",
      bottom: "#000",
    },
    skyOffset: 0.1,
    voidOffset: 0.6,
    start: 0.75,
  },
]);

world.sky.paint("bottom", VOXELIZE.artFunctions.drawSun());
world.sky.paint("top", VOXELIZE.artFunctions.drawStars());
world.sky.paint("top", VOXELIZE.artFunctions.drawMoon());
world.sky.paint("sides", VOXELIZE.artFunctions.drawStars());

// const sky = new VOXELIZE.Sky(2000);
// sky.paint("top", VOXELIZE.artFunctions.drawSun);
// world.add(sky);

// const clouds = new VOXELIZE.Clouds({
//   uFogColor: sky.uMiddleColor,
// });

// world.add(clouds);
// world.setFogColor(sky.getMiddleColor());

/* -------------------------------------------------------------------------- */
/*                               PLAYER CONTROLS                              */
/* -------------------------------------------------------------------------- */
const inputs = new VOXELIZE.Inputs<"menu" | "in-game" | "chat">();

// To run around the world
const controls = new VOXELIZE.RigidControls(
  camera,
  renderer.domElement,
  world,
  {
    initialPosition: [0, 82, 0],
    flyForce: 400,
    // stepHeight: 1,
  },
);

// Limit any one step after resuming a background tab to a column.
// Normal movement still uses the full force, drag and collision model.
controls.body.constrainVelocity = ({ velocity }, dt) => {
  const travel = Math.hypot(velocity[0], velocity[2]) * dt;
  if (travel > world.options.chunkSize) {
    const fraction = world.options.chunkSize / travel;
    velocity[0] *= fraction;
    velocity[2] *= fraction;
  }
};

controls.connect(inputs, "in-game");

inputs.bind(
  "KeyG",
  () => {
    controls.toggleGhostMode();
  },
  "in-game",
);
inputs.bind("KeyF", controls.toggleFly, "in-game");

// To add/remove blocks
const voxelInteract = new VOXELIZE.VoxelInteract(controls.object, world, {
  highlightType: "outline",
  highlightColor: new THREE.Color("#000"),
  highlightOpacity: 0.5,
  inverseDirection: true,
  // potentialVisuals: true,
});
world.add(voxelInteract);

let radius = 1;
const maxRadius = 10;
const minRadius = 1;
const circular = true;

inputs.scroll(
  () => {
    radius = Math.min(maxRadius, radius + 1);
  },
  () => {
    radius = Math.max(minRadius, radius - 1);
  },
  "in-game",
);

// A tree that is chopped at shakes: where its trunk is, and when it was hit.
const chopped = { x: 0, z: 0, foot: 0, reach: 5, at: -Infinity };
const shakeTree = () => {
  const since = (performance.now() - chopped.at) / 1000;
  world.shaking.clear();
  if (since > 2) return;
  const swing = 0.05 * Math.exp(-3 * since);
  world.shaking.add(chopped, {
    leanX: swing * Math.sin(20 * since),
    leanZ: 0.4 * swing * Math.cos(17 * since),
    tremble: 2 * swing,
    phase: 30 * since,
  });
};

const bulkDestroy = () => {
  if (!voxelInteract.target) return;

  const [vx, vy, vz] = voxelInteract.target;

  if (world.getBlockAt(vx, vy, vz)?.name === "Oak Log") {
    Object.assign(chopped, { x: vx + 0.5, z: vz + 0.5, foot: vy + 1 });
    chopped.at = performance.now();
  }

  const updates: VOXELIZE.BlockUpdate[] = [];

  for (let x = -radius; x <= radius; x++) {
    for (let y = -radius; y <= radius; y++) {
      for (let z = -radius; z <= radius; z++) {
        if (circular && x ** 2 + y ** 2 + z ** 2 > radius ** 2 - 1) continue;

        updates.push({
          vx: vx + x,
          vy: vy + y,
          vz: vz + z,
          type: 0,
        });
      }
    }
  }

  if (updates.length) controls.world.updateVoxels(updates);
};
inputs.click("left", bulkDestroy, "in-game");

// unsure where holdingBlockType equivilent is located

const HOTBAR_CONTENT = [0, 1, 5, 20, 50000, 13131, 45, 300, 1000, 500];
const bar = new VOXELIZE.ItemSlots({
  verticalCount: 1,
  horizontalCount: HOTBAR_CONTENT.length,
  wrapperStyles: {
    left: "50%",
    transform: "translateX(-50%)",
  },
  scrollable: false,
});

document.body.appendChild(bar.element);

inputs.click(
  "middle",
  () => {
    if (!voxelInteract.target) return;
    const [vx, vy, vz] = voxelInteract.target;
    const block = controls.world.getBlockAt(vx, vy, vz);
    const slot = bar.getFocused();
    slot.setObject(world.makeBlockMesh(block.id, { material: "standard" }));
    slot.setContent(block.id);
  },
  "in-game",
);

const bulkPlace = () => {
  if (!voxelInteract.potential) return;

  const {
    voxel: [vx, vy, vz],
    rotation,
    yRotation,
    yRotation4,
    yRotation8,
  } = voxelInteract.potential;

  const updates: VOXELIZE.BlockUpdate[] = [];
  const block = world.getBlockById(bar.getFocused().content);

  for (let x = -radius; x <= radius; x++) {
    for (let y = -radius; y <= radius; y++) {
      for (let z = -radius; z <= radius; z++) {
        if (circular && x ** 2 + y ** 2 + z ** 2 > radius ** 2 - 1) continue;

        updates.push({
          vx: vx + x,
          vy: vy + y,
          vz: vz + z,
          type: block.id,
          rotation: block.rotatable ? rotation : 0,
          yRotation:
            block.yRotatableSegments === "All"
              ? yRotation
              : block.yRotatableSegments === "Eight"
                ? yRotation8
                : yRotation4,
        });
      }
    }
  }

  if (updates.length) controls.world.updateVoxels(updates);
};

inputs.click(
  "right",
  () => {
    if (!voxelInteract.potential) return;
    const {
      voxel: [vx, vy, vz],
    } = voxelInteract.potential;
    if (!voxelInteract.target) return;
    const currentBlock = world.getBlockAt(...voxelInteract.target);
    const slot = bar.getFocused();
    const id = slot.content;
    if (!id) return;

    const block = world.getBlockById(id);
    if (!block.isPassable) {
      const aabbs = world.getBlockAABBsByIdAt(id, vx, vy, vz);
      if (
        aabbs.find((aabb) =>
          aabb.clone().translate([vx, vy, vz]).intersects(controls.body.aabb),
        )
      )
        return;
    }

    if (currentBlock.isEntity) {
      const [tx, ty, tz] = voxelInteract.target;
      world.setBlockEntityDataAt(tx, ty, tz, {
        color: [Math.random(), Math.random(), Math.random()],
      });
      return;
    }

    bulkPlace();
  },
  "in-game",
);

// Add a character to the control
world.loader.loadTexture(LolImage, (texture) => {
  character.head.paint("front", texture);
});
const createCharacter = () => {
  const character = new VOXELIZE.Character({ mergeBoxFaces: bodies !== null });
  // Light neutral panels: the LightShined tint (and with it every colored
  // local light) reads on the body from any angle, instead of drowning in
  // the default dark navy/brown palette.
  character.head.paint("all", new THREE.Color("#E7E1D5"));
  character.body.paint("all", new THREE.Color("#DDD5C6"));
  character.leftArm.paint("all", new THREE.Color("#D3CCBD"));
  character.rightArm.paint("all", new THREE.Color("#D3CCBD"));
  character.leftLeg.paint("all", new THREE.Color("#C9C2B3"));
  character.rightLeg.paint("all", new THREE.Color("#C9C2B3"));
  world.add(character);
  lightShined.add(character);
  bodies?.join(character);

  world.loader.load().then(() => {
    character.head.paint("front", world.loader.getTexture(LolImage));
  });

  return character;
};

const character = createCharacter();
controls.attachCharacter(character);

// To change the perspective of the player
const perspective = new VOXELIZE.Perspective(controls, world);
perspective.connect(inputs, "in-game");
// Perspective hides the body in first person. Keep its materials while
// taking it out of the per-frame lighting walk until it returns.
perspective.onChangeState = (state) => {
  lightShined.setSuspended(character, state === "first");
};
perspective.onChangeState(perspective.state);

inputs.bind(
  "KeyT",
  () => {
    controls.unlock(() => {
      inputs.setNamespace("chat");
    });
  },
  "in-game",
);

inputs.bind(
  "Escape",
  () => {
    controls.lock();
  },
  "chat",
  {
    // Need this so that ESC doesn't unlock the pointerlock.
    occasion: "keyup",
  },
);

inputs.bind(
  "Enter",
  () => {
    controls.lock();
  },
  "chat",
);

inputs.bind("KeyP", () => {
  voxelInteract.toggle();
});

// Water 2.0 (`water.ts`): `?water=low|medium|high`, KeyJ drops a ripple.
const water = setupWater(world, camera);
inputs.bind("KeyJ", () => water.splashAhead(), "in-game");

inputs.bind("KeyV", () => {
  method.call("time", {
    time: world.options.timePerDay / 2,
  });
});

/* -------------------------------------------------------------------------- */
/*                          LOCAL LIGHTS DEMO / BENCH                         */
/* -------------------------------------------------------------------------- */

// Analytic profiles for the demo's authored light blocks. The torch declares
// no offset: its anchor derives from the emissive tip face, so shadow
// projection and light bounds originate at the flame, not the block center —
// and lean with the stick when the block is rotated.
// analyticShare leans these hero lights toward the per-pixel (shadowable)
// layer: the flood base still carries the broad glow, but occlusion reads
// as real darkness instead of a slight dip.
world.localLights.setBlockProfile("Torch", {
  colorTemperatureK: 1900,
  intensity: 1.1,
  range: 13,
  analyticShare: 0.85,
  shadowPolicy: "shadowMap",
  flicker: { speed: 6, amplitude: 0.08 },
});
world.localLights.setBlockProfile("Ember Lamp", {
  color: [1, 0.35, 0.15],
  intensity: 1.5,
  range: 14,
  analyticShare: 0.85,
  shadowPolicy: "shadowMap",
  // A full glowing cube: no `fixtureShadow` (its own faces, half a block
  // out, would shade it).
});
world.localLights.setBlockProfile("Azure Lamp", {
  color: [0.3, 0.55, 1],
  intensity: 1.5,
  range: 14,
  analyticShare: 0.85,
  shadowPolicy: "shadowMap",
});

// KeyH cycles the shader debug views (off, cell occupancy, isolated
// contribution, leak mask, shadow slots, shadow visibility, flood-ownership
// remainder); KeyY cycles quality tiers; KeyX toggles the selected-light
// bounds overlay; KeyC orbits a dynamic light around you.
inputs.bind("KeyH", () => {
  const next = ((world.localLights.getDebugMode() + 1) % 7) as
    | 0
    | 1
    | 2
    | 3
    | 4
    | 5
    | 6;
  world.localLights.setDebugMode(next);
  console.log(`[demo] local light debug mode: ${next}`);
});

const LIGHT_TIERS: VOXELIZE.LightQualityTier[] = [
  "ultra",
  "high",
  "medium",
  "low",
  "potato",
  "off",
];
inputs.bind("KeyY", () => {
  const current = LIGHT_TIERS.indexOf(world.localLights.getQualityTier());
  const next = LIGHT_TIERS[(current + 1) % LIGHT_TIERS.length];
  world.localLights.setQualityTier(next);
  console.log(`[demo] local light quality tier: ${next}`);
});

let isLightOverlayShown = false;
inputs.bind("KeyX", () => {
  isLightOverlayShown = !isLightOverlayShown;
  if (isLightOverlayShown) {
    world.localLights.showDebugOverlay(world);
  } else {
    world.localLights.hideDebugOverlay();
  }
});

let orbitLightHandle = VOXELIZE.INVALID_LIGHT_HANDLE;
const orbitLightPosition = new THREE.Vector3();
const updateOrbitLight = () => {
  if (orbitLightHandle === VOXELIZE.INVALID_LIGHT_HANDLE) return;
  const t = performance.now() * 0.0012;
  orbitLightPosition.set(
    controls.object.position.x + Math.cos(t) * 6,
    controls.object.position.y + 1,
    controls.object.position.z + Math.sin(t) * 6,
  );
  world.localLights.setPosition(orbitLightHandle, orbitLightPosition);
};
const toggleOrbitLight = () => {
  if (orbitLightHandle === VOXELIZE.INVALID_LIGHT_HANDLE) {
    orbitLightHandle = world.localLights.add(
      {
        shape: "point",
        colorTemperatureK: 1900,
        intensity: 1.2,
        range: 14,
        isStatic: false,
        shadowPolicy: "none",
        priorityBias: 2,
        flicker: { speed: 9, amplitude: 0.1 },
      },
      controls.object.position,
    );
  } else {
    world.localLights.remove(orbitLightHandle);
    orbitLightHandle = VOXELIZE.INVALID_LIGHT_HANDLE;
  }
};
inputs.bind("KeyC", toggleOrbitLight);

// A held hero light: follows the player and requests a shadow slot, so
// walking past a pillar swings a real moving shadow around it (KeyR).
let heldLightHandle = VOXELIZE.INVALID_LIGHT_HANDLE;
const heldLightPosition = new THREE.Vector3();
const updateHeldLight = () => {
  if (heldLightHandle === VOXELIZE.INVALID_LIGHT_HANDLE) return;
  heldLightPosition.copy(controls.object.position);
  heldLightPosition.y += 0.4;
  world.localLights.setPosition(heldLightHandle, heldLightPosition);
};
const toggleHeldLight = () => {
  if (heldLightHandle === VOXELIZE.INVALID_LIGHT_HANDLE) {
    heldLightHandle = world.localLights.add(
      {
        shape: "point",
        colorTemperatureK: 1900,
        intensity: 1.2,
        range: 14,
        isStatic: false,
        shadowPolicy: "shadowMap",
        priorityBias: 2,
        flicker: { speed: 9, amplitude: 0.08 },
      },
      controls.object.position,
    );
  } else {
    world.localLights.remove(heldLightHandle);
    heldLightHandle = VOXELIZE.INVALID_LIGHT_HANDLE;
  }
};
inputs.bind("KeyR", toggleHeldLight);

/* -------------------------------------------------------------------------- */
/*                       LOCAL SHADOW DEMO SCENE / CASTERS                    */
/* -------------------------------------------------------------------------- */

// Local light shadows and CSM want the demo's dynamic casters each frame:
// the player's own character, every REMOTE player's avatar, and every
// entity that exposes a caster object (pigs and bots below). Peer avatars
// come from peers.collectShadowCasters — the peers map is the live truth,
// so join/leave/reconnect churn is covered the same frame. Omitting an
// avatar from this list would let the cached world passes bake it into a
// frozen stamp and deny it a live shadow. Scratch array, rebuilt in place.
const shadowCasters: THREE.Object3D[] = [];
const collectShadowCasters = () => {
  shadowCasters.length = 0;
  peers.collectShadowCasters(shadowCasters);
  shadowCasters.push(...roster.listShadowCasterPools());
  entities.map.forEach((entity) => {
    const caster = (entity as { shadowCaster?: THREE.Object3D }).shadowCaster;
    if (caster) shadowCasters.push(caster);
  });
  return shadowCasters;
};

// `?shadows=off` keeps the exact Engine-PR-A frame (no CSM, no atlas) for
// apples-to-apples benchmark comparisons.
const SHADOWS_ENABLED =
  new URLSearchParams(window.location.search).get("shadows") !== "off";

// Generic proof stage built from demo primitives: marble floor + back wall,
// warm and cool lamp poles, an upright torch, a rotated wall torch, and a
// pillar standing between the warm lamp and the wall.
const buildShadowStage = (ox: number, oy: number, oz: number) => {
  const idOf = (name: string) => world.getBlockByName(name)?.id ?? 0;
  const marble = idOf("Marble");
  const ember = idOf("Ember Lamp");
  const azure = idOf("Azure Lamp");
  const torch = idOf("Torch");
  const pole = idOf("Oak Pole");
  const updates: VOXELIZE.BlockUpdate[] = [];

  for (let x = -13; x <= 13; x++) {
    for (let z = -13; z <= 13; z++) {
      updates.push({ vx: ox + x, vy: oy - 1, vz: oz + z, type: marble });
    }
  }
  for (let x = -9; x <= 9; x++) {
    for (let y = 0; y < 5; y++) {
      updates.push({ vx: ox + x, vy: oy + y, vz: oz + 7, type: marble });
    }
  }
  // Street-lamp shape: the support column stands *beside* the lamp head so
  // the pool under the lamp stays open (the column still casts its own
  // honest sliver of shadow to the side).
  updates.push({ vx: ox - 1, vy: oy, vz: oz, type: pole });
  updates.push({ vx: ox - 1, vy: oy + 1, vz: oz, type: pole });
  updates.push({ vx: ox - 1, vy: oy + 2, vz: oz, type: pole });
  updates.push({ vx: ox, vy: oy + 2, vz: oz, type: ember });
  // Cool lamp on its own side column to the south-west.
  updates.push({ vx: ox - 9, vy: oy, vz: oz - 4, type: pole });
  updates.push({ vx: ox - 9, vy: oy + 1, vz: oz - 4, type: pole });
  updates.push({ vx: ox - 9, vy: oy + 2, vz: oz - 4, type: pole });
  updates.push({ vx: ox - 8, vy: oy + 2, vz: oz - 4, type: azure });
  // Upright torch on the floor; wall torch rotated out of the back wall.
  updates.push({ vx: ox + 4, vy: oy, vz: oz + 4, type: torch });
  updates.push({
    vx: ox - 4,
    vy: oy + 2,
    vz: oz + 6,
    type: torch,
    rotation: VOXELIZE.NZ_ROTATION,
  });
  // Static pillar between the warm lamp and the back wall.
  for (let y = 0; y < 3; y++) {
    updates.push({ vx: ox + 2, vy: oy + y, vz: oz + 3, type: marble });
  }
  world.updateVoxels(updates);
};

const clearShadowStage = (ox: number, oy: number, oz: number) => {
  // The stage floor replaced the plain's own surface layer; restore stone
  // there instead of leaving a crater that changes nearby chunk geometry.
  const stone = world.getBlockByName("Stone")?.id ?? 0;
  const updates: VOXELIZE.BlockUpdate[] = [];
  for (let x = -14; x <= 14; x++) {
    for (let z = -14; z <= 14; z++) {
      updates.push({ vx: ox + x, vy: oy - 1, vz: oz + z, type: stone });
      for (let y = 0; y <= 7; y++) {
        updates.push({ vx: ox + x, vy: oy + y, vz: oz + z, type: 0 });
      }
    }
  }
  world.updateVoxels(updates);
};

// World-space debug quad showing the live shadow atlas depth (brightened,
// with slot grid lines) — the "what is the atlas actually holding" view.
let atlasViewerMesh: THREE.Mesh | null = null;
const toggleAtlasViewer = (x: number, y: number, z: number, size: number) => {
  if (atlasViewerMesh) {
    world.remove(atlasViewerMesh);
    atlasViewerMesh.geometry.dispose();
    (atlasViewerMesh.material as THREE.Material).dispose();
    atlasViewerMesh = null;
    return;
  }
  const { shadow } = world.localLights.shadingInputs;
  const material = new THREE.NodeMaterial();
  material.side = THREE.DoubleSide;
  material.fragmentNode = Fn(() => {
    const depth = (shadow.atlas.sample(uv()) as unknown as VOXELIZE.Vec4Node).r;
    // Perspective depth clusters near 1; stretch the useful range.
    const shade = pow(clamp(depth.oneMinus(), 0, 1), 0.3);
    const cell = fract(uv().mul(shadow.params.x.div(shadow.params.y)));
    const line = step(cell.x, 0.02).add(step(cell.y, 0.02));
    return vec4(
      mix(vec3(shade), vec3(1, 0.55, 0.1), clamp(line, 0, 1).mul(0.6)),
      1,
    );
  })();
  material.userData.skipShadow = true;
  atlasViewerMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(size, size),
    material,
  );
  atlasViewerMesh.position.set(x, y, z);
  world.add(atlasViewerMesh);
};

// Headless benchmark hooks: deterministic scenes, stats sampling, tier and
// debug switching. Driven by scripts/bench-local-lights.mjs.
const frameSamples = new Float64Array(600);
let frameSampleCount = 0;
let frameSampleCursor = 0;
let lastFrameAt = 0;
const recordFrame = (now: number) => {
  if (lastFrameAt > 0) {
    frameSamples[frameSampleCursor] = now - lastFrameAt;
    frameSampleCursor = (frameSampleCursor + 1) % frameSamples.length;
    if (frameSampleCount < frameSamples.length) frameSampleCount++;
  }
  lastFrameAt = now;
};
const frameStats = () => {
  const sorted = [...frameSamples.slice(0, frameSampleCount)].sort(
    (a, b) => a - b,
  );
  const at = (q: number) =>
    sorted.length === 0 ? 0 : sorted[Math.floor(q * (sorted.length - 1))];
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99), samples: sorted.length };
};

(window as Window & { __bench__?: object }).__bench__ = {
  entityMessages: () => entityMessageCount,
  // Inspect which color passes to warm for each chunk material, and whether
  // on a mesh: the rest draw only from the arenas and the GPU buckets.
  chunkWarmupPasses: () => {
    const passes = world.compilePasses(composer.sceneTarget, renderer, camera);
    const meshed = world.sectionMeshMaterials();
    return Array.from(world.chunkRenderer.materials, ([bucket, material]) => {
      const blended = !!passes.blended && passes.isBlended(material);
      const main = !blended || !passes.blended?.coversBlendedChunks;
      return { bucket, main, blended, mesh: meshed.has(material) };
    });
  },
  runScene: (scene: string, block: string, origin: number[], count: number) =>
    method.call("bench-lights", { scene, block, origin, count }),
  stats: () => ({
    frame: frameStats(),
    localLights: { ...world.localLights.stats },
    render: { ...renderer.info.render },
    memory:
      (performance as Performance & { memory?: { usedJSHeapSize: number } })
        .memory?.usedJSHeapSize ?? 0,
  }),
  resetFrameStats: () => {
    frameSampleCount = 0;
    frameSampleCursor = 0;
    lastFrameAt = 0;
    world.localLights.resetPeakStats();
  },
  setTier: (tier: VOXELIZE.LightQualityTier) =>
    world.localLights.setQualityTier(tier),
  setDebugMode: (mode: 0 | 1 | 2 | 3 | 4 | 5 | 6) =>
    world.localLights.setDebugMode(mode),
  // DEBUG-ONLY ownership override for QA A/B captures: pokes the raw
  // uniform to render the pre-ownership additive composition (0) against
  // the shipped exclusive-ownership behavior (1). Deliberately not part of
  // the engine's configuration surface — hybrid visible stacking is not a
  // supported state, and any tier change resets this to the invariant.
  setOwnership: (value: number) => {
    world.localLights.grid.uniforms.ownership.value = Math.min(
      Math.max(value, 0),
      1,
    );
  },
  // Positions of every registered light, for QA sweeps of leftover emitters.
  lightReport: () => {
    const { registry } = world.localLights;
    const out: number[][] = [];
    for (let n = 0; n < registry.aliveCount; n++) {
      const i = registry.aliveIndices[n];
      out.push([
        Math.round(registry.positions[i * 3] * 10) / 10,
        Math.round(registry.positions[i * 3 + 1] * 10) / 10,
        Math.round(registry.positions[i * 3 + 2] * 10) / 10,
      ]);
    }
    return out;
  },
  setAggregation: (block: string, mode: "none" | "cluster") =>
    world.localLights.setBlockProfile(block, { aggregation: mode }),
  setProfile: (block: string | number, profile: VOXELIZE.BlockLightProfile) =>
    world.localLights.setBlockProfile(block, profile),
  clearProfile: (block: string) => world.localLights.clearBlockProfile(block),
  toggleOrbit: () => toggleOrbitLight(),
  toggleHeldLight: () => toggleHeldLight(),
  // Worst-case shadow benchmark: a shadow-requesting light that never stops
  // moving, so its whole face set re-renders every frame the ledger allows.
  toggleOrbitShadowed: () => {
    if (orbitLightHandle === VOXELIZE.INVALID_LIGHT_HANDLE) {
      orbitLightHandle = world.localLights.add(
        {
          shape: "point",
          colorTemperatureK: 1900,
          intensity: 1.2,
          range: 14,
          isStatic: false,
          shadowPolicy: "shadowMap",
          priorityBias: 4,
        },
        controls.object.position,
      );
    } else {
      world.localLights.remove(orbitLightHandle);
      orbitLightHandle = VOXELIZE.INVALID_LIGHT_HANDLE;
    }
  },
  teleport: (x: number, y: number, z: number) => {
    controls.teleport(x, y, z);
    // Move the server-side avatar too: entity interest management follows
    // it, and the anti-cheat clamp would otherwise crawl it there slowly.
    method.call("teleport-client", { position: [x, y, z] });
  },
  lookAt: (x: number, y: number, z: number) => controls.lookAt(x, y, z),
  setDirection: (dx: number, dy: number, dz: number) =>
    controls.setDirection(dx, dy, dz),
  setTime: (time: number) => method.call("time", { time }),
  setTimeFrac: (frac: number) =>
    method.call("time", { time: world.options.timePerDay * frac }),
  worldReady: () => world.isInitialized,
  pendingWork: () => ({
    scans: world.localLights.stats.sectionsPendingScan,
    chunksProcessing: world.chunkPipeline.processingCount,
    chunksRequested: world.chunkPipeline.requestedCount,
  }),
  getVoxel: (x: number, y: number, z: number) => world.getVoxelAt(x, y, z),
  getPosition: () => controls.object.position.toArray(),
  getCameraFacing: () =>
    camera.getWorldDirection(new THREE.Vector3()).toArray(),
  charLight: () => {
    const sample = {
      color: [0, 0, 0] as [number, number, number],
      count: 0,
      claim: 0,
      windowFade: 1,
    };
    world.localLights.queryLocalLights(character.position, sample);
    const uniform = (
      character.userData.lightUniforms as { value: THREE.Color }[] | undefined
    )?.[0]?.value;
    return {
      position: character.position.toArray(),
      sample,
      uniform: uniform ? [uniform.r, uniform.g, uniform.b] : null,
    };
  },
  getBlockNameAt: (x: number, y: number, z: number) =>
    world.getBlockAt(x, y, z)?.name ?? "<none>",
  listEntities: () => {
    const out: { type: string; position: number[] }[] = [];
    entities.map.forEach((entity) => {
      const caster = (entity as { shadowCaster?: THREE.Object3D }).shadowCaster;
      out.push({
        type: entity.entType ?? "?",
        position: (caster ?? entity).position.toArray(),
      });
    });
    return out;
  },
  // ── shadow proof / bench hooks (Engine PR B) ─────────────────────────────
  buildShadowStage: (x: number, y: number, z: number) =>
    buildShadowStage(x, y, z),
  clearShadowStage: (x: number, y: number, z: number) =>
    clearShadowStage(x, y, z),
  placeBlock: (
    x: number,
    y: number,
    z: number,
    name: string,
    rotation?: number,
  ) =>
    world.updateVoxels([
      {
        vx: x,
        vy: y,
        vz: z,
        type: name === "air" ? 0 : world.getBlockByName(name)?.id ?? 0,
        rotation,
      },
    ]),
  spawnPigs: (
    x: number,
    y: number,
    z: number,
    count = 1,
    radius = 3.5,
    speed = 0.35,
    kind = "pig",
  ) =>
    method.call("spawn-pig", {
      position: [x, y, z],
      count,
      radius,
      speed,
      kind,
    }),
  clearPigs: () => method.call("clear-pigs", {}),
  spawnFauna: (x: number, y: number, z: number, count = 1) =>
    method.call("spawn-fauna", { position: [x, y, z], count }),
  spawnCritters: (x: number, y: number, z: number, count = 12) =>
    method.call("spawn-critter", { position: [x, y, z], count }),
  // The flat world's box, solid to the player (`CollidersComp`).
  spawnBox: (x: number, y: number, z: number) =>
    method.call("spawn", { position: [x, y, z] }),
  toggleAtlasViewer: (x: number, y: number, z: number, size = 6) =>
    toggleAtlasViewer(x, y, z, size),
  setPerspective: (state: "first" | "second" | "third") => {
    perspective.state = state;
  },
  walk: (forwardMs: number) => {
    controls.movements.front = true;
    setTimeout(() => {
      controls.movements.front = false;
    }, forwardMs);
  },
  toggleDebugPanel: () => debug.toggle(),
  ledgerStats: () => ({ ...world.localLights.shadowLedger.frameStats }),
  invalidationLog: () => world.localLights.shadows.invalidationLog.slice(),
  invalidateShadowRegion: (
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
  ) =>
    world.localLights.invalidateShadowRegion({
      min: new THREE.Vector3(minX, minY, minZ),
      max: new THREE.Vector3(maxX, maxY, maxZ),
    }),
};

inputs.bind(
  "KeyZ",
  () => {
    console.log("hello");
    method.call("spawn-bot", {
      position: controls.object.position.toArray(),
    });
  },
  "in-game",
);

inputs.bind(
  "KeyO",
  () => {
    method.call("spawn-fauna", {
      position: controls.object.position.toArray(),
      count: 150,
    });
  },
  "in-game",
);

inputs.bind(
  "KeyU",
  () => {
    method.call("clear-fauna", {});
  },
  "in-game",
);

inputs.bind(
  "KeyB",
  () => {
    if (!voxelInteract.target) return;
    method.call("break-with-drop", { voxel: voxelInteract.target });
  },
  "in-game",
);

inputs.bind(
  "KeyL",
  () => {
    let nearestId: string | null = null;
    let nearestDistanceSq = Infinity;
    entities.map.forEach((entity) => {
      if (entity.entType !== "drop") return;
      const distanceSq = entity.position.distanceToSquared(
        controls.object.position,
      );
      if (distanceSq < nearestDistanceSq) {
        nearestDistanceSq = distanceSq;
        nearestId = entity.entId;
      }
    });
    if (nearestId) {
      method.call("pickup-drop", { id: nearestId });
    }
  },
  "in-game",
);

inputs.bind("KeyN", () => {
  events.emit("test", {
    test: "Hello World",
    nested: {
      test: "Hello World",
      array: [1, 2, 3],
      arrayOfObjects: [
        {
          test: "Hello World",

          nested: {
            test: "Hello World",
            array: [1, 2, 3],

            arrayOfObjects: [
              {
                test: "Hello World",
              },
            ],
          },
        },
      ],
    },
  });
});

const RANDOM_TELEPORT_WIDTH = 1000000;
inputs.bind("]", () => {
  controls.teleportToTop(
    Math.random() * RANDOM_TELEPORT_WIDTH,
    Math.random() * RANDOM_TELEPORT_WIDTH,
  );
});

// map toggle bind located after map initialization

// inputs.bind("escape", () => {
//   map.setVisible(false);
// });

// inputs.bind("l", () => {
//   network.action("create_world", "new_world");
// });

// inputs.bind(
//   "b",
//   () => {
//     inputs.remap("t", "c", { occasion: "keyup" });
//   },
//   "in-game",
//   { identifier: "BRUH" }
// );

// inputs.bind(
//   "o",
//   () => {
//     console.log(controls.object.position);
//   },
//   "in-game"
// );

/* -------------------------------------------------------------------------- */
/*                           MULTIPLAYER CHARACTERS                           */
/* -------------------------------------------------------------------------- */
type PeersMeta = {
  direction: number[];
  position: number[];
  holding_object_id: number;
};

class Peers extends VOXELIZE.Peers<VOXELIZE.Character, PeersMeta> {
  constructor(public object?: THREE.Object3D) {
    super(object);
  }

  createPeer = createCharacter;

  onPeerLeave = (_id: string, peer: VOXELIZE.Character | undefined) => {
    if (peer) bodies?.leave(peer);
  };

  onPeerUpdate = (
    object: VOXELIZE.Character,
    data: PeersMeta,
    info: { id: string; username: string },
  ) => {
    object.set(data.position, data.direction);
    object.username = info.username;
    if (
      object instanceof VOXELIZE.Character &&
      data.holding_object_id !== undefined &&
      data.holding_object_id !== object.userData.holdingObjectId &&
      world.isInitialized
    ) {
      const newHoldingObjectId = data.holding_object_id;
      const characterBlock = world.makeBlockMesh(newHoldingObjectId, {
        material: "basic",
      });
      if (characterBlock) {
        const size = 0.3;
        characterBlock.quaternion.setFromAxisAngle(
          new THREE.Vector3(0, 1, 0),
          -Math.PI / 4,
        );
        characterBlock.scale.set(size, size, size);
        characterBlock.position.set(0, -size * 0.5, -size * 0.5);
      }
      object.setArmHoldingObject(characterBlock);
      object.userData.holdingObjectId = data.holding_object_id;
    }
  };

  packInfo = () => {
    const emptyQ = new THREE.Quaternion();
    const emptyP = new THREE.Vector3();

    if (!this.object) return;

    const {
      x: dx,
      y: dy,
      z: dz,
    } = new THREE.Vector3(0, 0, -1)
      .applyQuaternion(this.object.getWorldQuaternion(emptyQ))
      .normalize();
    const { x: px, y: py, z: pz } = this.object.getWorldPosition(emptyP);

    let holdingObjectId = 0;

    if (this.ownPeer) {
      holdingObjectId = this.ownPeer.userData.holdingObjectId ?? 0;
    }

    return {
      id: this.ownID,
      username: this.ownUsername,
      metadata: {
        position: [px, py, pz],
        direction: [dx, dy, dz],
        holding_object_id: holdingObjectId,
      } as any as PeersMeta,
    };
  };
}
const peers = new Peers(controls.object);

// createPeer code found in Peers class

// onPeerUpdate code located in Peers class

peers.setOwnPeer(character);

world.add(peers);

/* -------------------------------------------------------------------------- */
/*                                  DEBUGGING                                 */
/* -------------------------------------------------------------------------- */
const debug = new VOXELIZE.Debug(document.body, {
  dataStyles: {
    top: "unset",
    bottom: "10px",
    left: "10px",
  },
});

debug.registerDisplay(
  "Chunks Requested",
  () => world.chunkPipeline.requestedCount,
);
debug.registerDisplay(
  "Chunks Processing",
  () => world.chunkPipeline.processingCount,
);
debug.registerDisplay("Chunks Loaded", () => world.chunkPipeline.loadedCount);

debug.registerDisplay("Local Lights", () => {
  const { registered, clustered, candidates } = world.localLights.stats;
  return `${clustered}/${candidates} of ${registered}`;
});

debug.registerDisplay("Light CPU", () => {
  const { selectMs, packMs, scanMs } = world.localLights.stats;
  return `${(selectMs + packMs).toFixed(2)}ms +scan ${scanMs.toFixed(2)}ms`;
});

debug.registerDisplay("Shadows", () => {
  const s = world.localLights.stats;
  return (
    `${s.shadowed} slot(s) | faces ${s.shadowFacesStatic}s+${s.shadowFacesDynamic}d` +
    ` | cache ${(s.shadowCacheHitRate * 100).toFixed(0)}%`
  );
});

debug.registerDisplay("Shadow ledger", () => {
  const l = world.localLights.shadowLedger.frameStats;
  return (
    `${l.used}/${l.budget}u (csm ${l.csmNearUnits + l.csmFarUnits}` +
    `, local ${l.localDynamicUnits + l.localStaticUnits})` +
    `${l.csmFarDenied > 0 ? " far-deferred" : ""}`
  );
});

debug.registerDisplay("Position", controls, "voxel");

debug.registerDisplay("Voxel Stage", () => {
  return world.getVoxelStageAt(...controls.voxel);
});

debug.registerDisplay("Time", () => {
  return `${Math.floor(
    (world.time / world.options.timePerDay) * 100,
  )}% (${world.time.toFixed(2)})`;
});

debug.registerDisplay("Sunlight", () => {
  return world.getSunlightAt(...controls.voxel);
});

["Red", "Green", "Blue"].forEach((color) => {
  debug.registerDisplay(`${color} Light`, () => {
    return world.getTorchLightAt(...controls.voxel, color.toUpperCase() as any);
  });
});

debug.registerDisplay("Holding", () => {
  const slot = bar.getFocused();
  if (!slot) return;

  const id = slot.getContent();
  const block = world.getBlockById(id);
  return block ? block.name : "<Empty>";
});

debug.registerDisplay("Looking at", () => {
  const { target } = voxelInteract;
  if (!target) return "<Empty>";

  const [x, y, z] = target;
  const block = world.getBlockAt(x, y, z);
  return block ? block.name : "<Empty>";
});

debug.registerDisplay("Build radius", () => {
  return radius;
});

debug.registerDisplay("# of triangles", () => {
  return renderer.info.render.triangles;
});

debug.registerDisplay("# of points", () => {
  return renderer.info.render.points;
});

debug.registerDisplay("Concurrent WebWorkers", () => {
  return VOXELIZE.WorkerPool.WORKING_COUNT;
});

// packet queue length defined after network is initialized

const gui = new GUI();
gui.domElement.style.top = "10px";

inputs.bind("KeyJ", () => debug.toggle(), "*");

// debug.registerDisplay("Active Voxels", async () => {
//   const data = await fetch(`${BACKEND_SERVER}info`);
//   const json = await data.json();
//   return json.worlds.terrain.chunks.active_voxels;
// });

/* -------------------------------------------------------------------------- */
/*                               NETWORK MANAGER                              */
/* -------------------------------------------------------------------------- */
// Transfer crowded pose updates in a single buffer per packet.
const network = new VOXELIZE.Network({ transferMotionBatches: true });
debug.registerDisplay("Packet queue length", network, "packetQueueLength"); //! usually under debug section

// Diagnostic: count entity payloads reaching the client (bench hook below).
let entityMessageCount = 0;

const chat = new VOXELIZE.Chat();
const entities = new VOXELIZE.Entities({ physics: world.physics });
const method = new VOXELIZE.Method();
const events = new VOXELIZE.Events();
network
  .register(world)
  .register(peers)
  .register(chat)
  .register(entities)
  .register(method)
  .register(events)
  .register(controls);

// Proximity voice (voice.ts): I turns it on, then hold I to talk.
const voiceChat = setupVoice({
  network,
  inputs,
  camera,
  positionOf: (id) => peers.getPeerById(id)?.position,
});
debug.registerDisplay("Voice", () => {
  const state = voiceChat.voice.getState();
  if (state.range === null) return "none in this world";
  if (!state.isEnabled) return "off (I turns it on)";
  const heard = voiceChat.voice.getSpeakers().length;
  return `${state.isTransmitting ? "talking" : "hold I to talk"}, hearing ${heard}`;
});

/* -------------------------------------------------------------------------- */
/*                                UNSORTED CODE                               */
/* -------------------------------------------------------------------------- */
const BACKEND_SERVER_INSTANCE = new URL(window.location.href);
const VOXELIZE_LOCALSTORAGE_KEY = "voxelize-world";

const currentWorldName =
  new URLSearchParams(window.location.search).get("world") ??
  localStorage.getItem(VOXELIZE_LOCALSTORAGE_KEY) ??
  "terrain";

if (BACKEND_SERVER_INSTANCE.origin.includes("localhost")) {
  BACKEND_SERVER_INSTANCE.port = "4000";
}

const BACKEND_SERVER = BACKEND_SERVER_INSTANCE.toString();

class Box extends VOXELIZE.Entity<{
  position: VOXELIZE.Coords3;
}> {
  constructor(id: string) {
    super(id);

    this.add(
      new THREE.Mesh(
        new THREE.BoxGeometry(0.5, 0.5, 0.5),
        new THREE.MeshBasicMaterial(),
      ),
    );

    lightShined.add(this);
  }

  onCreate = (data: { position: VOXELIZE.Coords3 }) => {
    this.position.set(...data.position);
  };

  onUpdate = (data: { position: VOXELIZE.Coords3 }) => {
    this.position.set(...data.position);
  };
}

class Fauna extends VOXELIZE.Entity<{
  position: VOXELIZE.Coords3;
  direction?: number[];
}> {
  private targetPosition = new THREE.Vector3();

  constructor(id: string) {
    super(id);

    // A stable per-entity hue so individual movers are distinguishable in
    // the 150+ entity stress scene.
    let hash = 0;
    for (let i = 0; i < id.length; i++) {
      hash = (hash * 31 + id.charCodeAt(i)) | 0;
    }
    const color = new THREE.Color().setHSL(
      (Math.abs(hash) % 360) / 360,
      0.8,
      0.6,
    );

    this.add(
      new THREE.Mesh(
        new THREE.BoxGeometry(0.6, 0.6, 0.6),
        new THREE.MeshBasicMaterial({ color }),
      ),
    );
  }

  onCreate = (data: { position: VOXELIZE.Coords3 }) => {
    this.position.set(...data.position);
    this.targetPosition.set(...data.position);
  };

  onUpdate = (data: { position: VOXELIZE.Coords3 }) => {
    this.targetPosition.set(...data.position);
  };

  update = () => {
    this.position.lerp(this.targetPosition, 0.25);
  };

  snapToTarget = () => {
    this.position.copy(this.targetPosition);
  };
}

/**
 * A generic demo animal: a pink quadruped built from the engine's Creature
 * primitive. It tints under local lights (LightShined) and is handed to the
 * shadow pipeline as a dynamic caster, so it blocks lamp light and drags a
 * moving shadow as it wanders.
 */
class DemoAnimal extends VOXELIZE.Entity<{
  position: VOXELIZE.Coords3;
  direction?: number[];
}> {
  creature: VOXELIZE.Creature;
  shadowCaster: THREE.Object3D;

  constructor(id: string, options: Partial<VOXELIZE.CreatureOptions>) {
    super(id);

    this.creature = new VOXELIZE.Creature({
      walkingSpeed: 1.6,
      ...options,
    });
    // The stock creature is knee-high; demo animals are block-scale casters.
    this.creature.scale.set(4.5, 4.5, 4.5);
    this.add(this.creature);
    // The entity group stays at the origin (creature.set drives world
    // position), so the creature's own position is world-space — exactly
    // what the shadow scheduler's range tests need.
    this.shadowCaster = this.creature;

    lightShined.add(this.creature);
  }

  onCreate = (data: { position: VOXELIZE.Coords3; direction?: number[] }) => {
    this.creature.set(data.position, data.direction ?? [0, 0, -1]);
    this.creature.snapToTarget();
  };

  onUpdate = (data: { position: VOXELIZE.Coords3; direction?: number[] }) => {
    this.creature.set(data.position, data.direction ?? [0, 0, -1]);
  };

  update = () => {
    this.creature.update();
  };
}

class Pig extends DemoAnimal {
  constructor(id: string) {
    super(id, {
      head: { color: "#F2A0B4", faceColor: "#E87D9B" },
      body: { color: "#EE8FA6" },
      legs: { color: "#D97A93" },
    });
  }
}

class Sheep extends DemoAnimal {
  constructor(id: string) {
    super(id, {
      head: { color: "#E8E4DA", faceColor: "#8A8378" },
      body: { color: "#F2EFE7" },
      legs: { color: "#B5AC9C" },
    });
  }
}

class Drop extends VOXELIZE.Entity<{
  position: VOXELIZE.Coords3;
}> {
  constructor(id: string) {
    super(id);

    this.add(
      new THREE.Mesh(
        new THREE.OctahedronGeometry(0.4),
        new THREE.MeshBasicMaterial({ color: 0xffcc33 }),
      ),
    );
  }

  onCreate = (data: { position: VOXELIZE.Coords3 }) => {
    this.position.set(...data.position);
  };

  onUpdate = (data: { position: VOXELIZE.Coords3 }) => {
    this.position.set(...data.position);
  };

  update = () => {
    this.rotation.y += 0.05;
  };
}

{
  const originalOnMessage = entities.onMessage.bind(entities);
  entities.onMessage = (message, ...rest) => {
    if (message?.entities?.length) {
      entityMessageCount += message.entities.length;
    }
    return originalOnMessage(message, ...rest);
  };
}

inputs.on("namespace", (namespace) => {
  console.log("namespace changed", namespace);
});
inputs.setNamespace("menu");

world.addChunkInitListener([0, 0], () => {
  controls.teleportToTop(0, 0);
});

controls.on("lock", () => {
  inputs.setNamespace("in-game");
});

controls.on("unlock", () => {
  inputs.setNamespace("menu");
});

// let hand = "glass";

VOXELIZE.ColorText.SPLITTER = "$";

type BotData = {
  position: VOXELIZE.Coords3;
  direction: number[];
  target: {
    targetType: VOXELIZE.TargetType;
    position: VOXELIZE.Coords3;
  };
  path: {
    maxNodes: number;
    path: VOXELIZE.Coords3[];
  };
};

const botPaths = new THREE.Group();
world.add(botPaths);

const options = { pathVisible: false };
class Bot extends VOXELIZE.Entity<BotData> {
  entityId: string;
  character: VOXELIZE.Character;
  path = new THREE.Group();

  constructor(id: string) {
    super(id);

    this.entityId = id;

    this.character = new VOXELIZE.Character({
      nameTagOptions: {
        fontFace: "ConnectionSerif-d20X",
      },
      mergeBoxFaces: bodies !== null,
    });
    this.character.username = "$#B4D4FF$Eric's Bot";

    // lightShined.add(this.character);

    this.character.head.paint("all", new THREE.Color(BOT_HEAD_COLOR));
    this.character.head.paint("front", new THREE.Color(BOT_HEAD_FRONT_COLOR));
    this.character.scale.set(BOT_SCALE, BOT_SCALE, BOT_SCALE);

    this.character.position.y += this.character.totalHeight / 4;
    this.add(this.character);

    lightShined.add(this.character);
    bodies?.join(this.character);

    botPaths.add(this.path);
  }

  adjustPosition = (position: VOXELIZE.Coords3) => {
    position[1] += this.character.totalHeight / 4;
    return position;
  };

  onCreate = (data: BotData) => {
    const adjustedPosition = this.adjustPosition(data.position);
    console.log(adjustedPosition);
    this.character.set(adjustedPosition, [0, 0, 0]);
  };

  onDelete = () => {
    this.path.children.forEach((node) => {
      this.path.remove(node);
    });

    botPaths.remove(this.path);
    bodies?.leave(this.character);
  };

  onUpdate = (data: BotData) => {
    const { position, target } = data;

    const adjustedPosition = this.adjustPosition(position);

    const origin = this.character.position;

    const [tx, ty, tz] = target.position || [0, 0, 0];
    const delta = new THREE.Vector3(tx, ty, tz).sub(origin);
    const direction = delta.clone().normalize();

    this.character.set(adjustedPosition, direction.toArray());

    this.path.children.forEach((node) => {
      this.path.remove(node);
    });

    const { path } = data;

    if (path.path && options.pathVisible) {
      const { path: nodes } = path;

      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        const color = new THREE.Color("#fff");
        const geometry = new THREE.BoxGeometry(0.2, 0.2, 0.2);
        const material = new THREE.MeshBasicMaterial({
          color,
          opacity: 0.3,
          transparent: true,
        });
        const mesh = new THREE.Mesh(geometry, material);
        mesh.position.set(...node);
        mesh.position.addScalar(0.5);
        this.path.add(mesh);
      }
    }
  };

  update = () => {
    this.character.update();
  };
}

entities.setClass("bot", Bot);
entities.setClass("box", Box);
entities.setClass("fauna", Fauna);
entities.setClass("drop", Drop);
entities.setClass("pig", Pig);
entities.setClass("sheep", Sheep);

// Instanced entity families: the roster owns their pools (one draw call per
// variant), and each family registers its entity class for its type.
const roster = new VOXELIZE.InstancedEntityRoster();
world.add(roster);
const critterPool = critters.install({
  entities,
  roster,
  world,
  lightAt: lightShined.lightAt,
});
critterPool.sleepEmptyVariants = true;
critterPool.managesInstanceVisibility = true;
world.addViewListener((view) => roster.cullTo(view, world));

world.add(entities);

events.on("test", (payload) => {
  console.log("test event:", payload);
});

// Create a test for atlas
// setTimeout(() => {
//   let i = -Math.floor(world.chunkmaterials.size / 2);
//   const width = 2;

//   for (const mat of world.chunkmaterials.values()) {
//     const plane = new THREE.Mesh(
//       new THREE.PlaneGeometry(width, width),
//       new THREE.MeshBasicMaterial({
//         map: mat.map,
//       })
//     );

//     plane.position.x = i++ * width;
//     plane.position.y = -width;

//     world.add(plane);
//   }
// }, 1000);

// const portraits = new VOXELIZE.BlockPortraits(world);

// for (let i = 0; i < 5; i++) {
//   const canvas = portraits.add("fuck" + i, 2);
//   VOXELIZE.DOMUtils.applyStyles(canvas, {
//     position: "fixed",
//     top: `${Math.floor(i / 10) * 100}px`,
//     right: `${(i % 10) * 100}px`,
//     zIndex: "10000000000000000",
//     background: "black",
//   });
//   document.body.appendChild(canvas);
// }

const map = new Map(world, document.getElementById("biomes") || document.body);
inputs.bind("m", map.toggle); //! does not seem to work

// let isLoading = true;
// const loadingFade = 500;
const loading = document.getElementById("loading") as HTMLDivElement;
loading.style.display = "none";
// const loadingBar = document.getElementById(
//   "loading-bar-inner"
// ) as HTMLDivElement;
// loading.style.transition = `${loadingFade}ms opacity ease`;

world.addBlockEntityUpdateListener((data) => {
  if (data.operation === "UPDATE" || data.operation === "CREATE") {
    // console.log("data", data);
    const color = data.newValue.color ?? [0, 0, 0];
    console.log("color", color, data.voxel);
    world.applyBlockTextureAt(
      "mushroom",
      "top-py",
      new THREE.Color(...color),
      data.voxel,
    );
  }
  // console.log(
  //   JSON.stringify(data.oldValue, null, 2),
  //   JSON.stringify(data.newValue, null, 2)
  // );
});

const arm = new VOXELIZE.Arm();
const armScene = new THREE.Scene();
const armCamera = camera.clone();
lightShined.add(arm);
armScene.add(arm);
arm.connect(inputs, "in-game");
controls.attachArm(arm);

window.addEventListener("resize", () => {
  const width = window.innerWidth as number;
  const height = window.innerHeight as number;

  renderer.setSize(width, height);
  renderer.setPixelRatio(window.devicePixelRatio);
  composer.setSize(
    ...renderer.getDrawingBufferSize(new THREE.Vector2()).toArray(),
  );

  camera.aspect = width / height;
  camera.updateProjectionMatrix();

  armCamera.aspect = width / height;
  armCamera.updateProjectionMatrix();
});

bar.onFocusChange((_, current) => {
  const armBlock = world.makeBlockMesh(current.content, {
    material: "basic",
  });
  arm.setArmObject(armBlock, false);

  const characterBlock = world.makeBlockMesh(current.content, {
    material: "basic",
  });
  if (characterBlock) {
    const size = 0.3;
    characterBlock.quaternion.setFromAxisAngle(
      new THREE.Vector3(0, 1, 0),
      -Math.PI / 4,
    );
    characterBlock.scale.set(size, size, size);
    characterBlock.position.set(0, -size * 0.5, -size * 0.5);
  }
  character.userData.holdingObjectId = current.content;
  character.setArmHoldingObject(characterBlock);
});

/* -------------------------------------------------------------------------- */
/*                               MAIN GAME LOOPS                              */
/* -------------------------------------------------------------------------- */
const update = () => {
  if (!world.isInitialized) return;

  perspective.update();
  voxelInteract.update();
  controls.update();
  lightShined.update();

  const inWater =
    world.getBlockAt(...camera.getWorldPosition(new THREE.Vector3()).toArray())
      ?.name === "Water";

  const fogNear = inWater
    ? 0.1 * world.options.chunkSize * world.renderRadius
    : 0.7 * world.options.chunkSize * world.renderRadius;
  const fogFar = inWater
    ? 0.8 * world.options.chunkSize * world.renderRadius
    : world.options.chunkSize * world.renderRadius;
  const fogColor = inWater
    ? new THREE.Color("#5F9DF7")
    : world.chunkRenderer.uniforms.fogColor.value;

  world.chunkRenderer.uniforms.fogNear.value = THREE.MathUtils.lerp(
    world.chunkRenderer.uniforms.fogNear.value,
    fogNear,
    0.08,
  );

  world.chunkRenderer.uniforms.fogFar.value = THREE.MathUtils.lerp(
    world.chunkRenderer.uniforms.fogFar.value,
    fogFar,
    0.08,
  );

  world.chunkRenderer.uniforms.fogColor.value.lerp(fogColor, 0.08);

  updateOrbitLight();
  updateHeldLight();

  // The grass makes way for our own feet and for everybody else's.
  const { aabb } = controls.body;
  const { bodyHeight, eyeHeight } = controls.options;
  world.parting.clear();
  world.parting.add(
    (aabb.minX + aabb.maxX) / 2,
    aabb.minY,
    (aabb.minZ + aabb.maxZ) / 2,
  );
  for (const { position } of peers.map.values()) {
    const feet = position.y - bodyHeight * eyeHeight;
    world.parting.add(position.x, feet, position.z);
  }
  shakeTree();

  world.update(
    controls.object.position,
    camera.getWorldDirection(new THREE.Vector3()),
  );
  water.update();

  entities.update();
  // Controls and entity poses can move the eye after perspective.update().
  perspective.clampToSightline();
  roster.update(1 / 60, renderer);

  peers.update();
  voiceChat.update();
  debug.update();
};

let isFocused = true;

/** The engine's block overlay as an effect of the frame's effect pass. */
class BlockOverlay extends Effect {
  constructor(readonly overlay: VOXELIZE.BlockOverlayEffect) {
    super("block-overlay", "src");
  }

  fragment({ color }: EffectInputs): Vec4Node {
    return this.overlay.apply(color);
  }

  update() {
    this.overlay.update();
  }
}

const composer = new EffectComposer(
  renderer,
  postQuality.hdr ? { frameBufferType: THREE.HalfFloatType } : {},
);
// The world draws its own frame: shadows already rendered, the scene pass,
// then its blended layers accumulated against the scene's own depth.
composer.addPass(
  new ScenePass((r, target) => world.renderFrame(r, camera, target)),
);

// Depth of field that focuses on what the crosshair points at; K switches
// it. Off, the pass is skipped and costs nothing. It reads the scene's depth
// and eases its focus by the frame time the composer is rendered with.
const depthOfField = new DepthOfFieldPass(camera);
depthOfField.enabled = false;
composer.addPass(depthOfField);
inputs.bind(
  "KeyK",
  () => {
    depthOfField.enabled = !depthOfField.enabled;
    // Start on what the crosshair is on, not where the focus last sat.
    if (depthOfField.enabled) depthOfField.resetFocus();
  },
  "in-game",
);

const overlayEffect = new VOXELIZE.BlockOverlayEffect(world, camera);
overlayEffect.addOverlay("water", new THREE.Color("#5F9DF7"), 0.001);
// The arm draws over the finished frame with a depth buffer of its own.
const armOverlay = new SceneOverlayEffect(armScene, armCamera);
// The sun through the lens, fed from the sky each frame, and the tone map
// for a half-float frame (both free while off).
const lensFlare = postQuality.lensFlare ? new LensFlareEffect(camera) : null;
// Shafts of light before a low sun (high and up).
const godRays = postQuality.godRays ? new GodRaysEffect(camera) : null;
const toneMap = postQuality.toneMap
  ? new ToneMapEffect({ operator: postQuality.toneMap })
  : null;
composer.addPass(
  new EffectPass(
    new FxaaEffect(),
    new BlockOverlay(overlayEffect),
    ...(godRays ? [godRays] : []),
    ...(lensFlare ? [lensFlare] : []),
    ...(toneMap ? [toneMap] : []),
    armOverlay,
  ),
);
composer.setSize(
  ...renderer.getDrawingBufferSize(new THREE.Vector2()).toArray(),
);

/** The longest step a frame is drawn with: a tab back from the background does not jump. */
const MAX_FRAME_SECONDS = 0.1;

const briefShadowGrace = { intervalMs: 12, maxTravel: 0.4 };
const animate = (timestamp?: number) => {
  requestAnimationFrame(animate);
  const frameStart = performance.now();
  const frameSeconds =
    lastFrameAt > 0
      ? Math.min((frameStart - lastFrameAt) / 1000, MAX_FRAME_SECONDS)
      : 0;
  recordFrame(frameStart);
  // Every engine timer steps by the refresh this frame is drawn for, so a
  // callback that starts late (a collection, a timer) does not stutter.
  VOXELIZE.setFrameTime(timestamp ?? null);
  if (isFocused) update();
  if (bodies) {
    world.updateMatrixWorld();
    bodies.update(renderer);
  }
  // Drive the sun/moon + CSM uniforms and render the shadow maps (cascades
  // plus the local-light atlas) exactly the way a production host does.
  if (world.isInitialized && SHADOWS_ENABLED) {
    world.updateShaderLighting(camera, controls.object.position);
    if (lensFlare) world.getCelestialLight(lensFlare.light);
    if (godRays) world.getCelestialLight(godRays.light);
    // On busy frames give distant maps another 8 ms. Moving far enough
    // still wakes them immediately.
    const busy = performance.now() - frameStart > 4;
    world.renderShadowMaps(
      renderer,
      collectShadowCasters(),
      bodies ? [bodies] : undefined,
      {
        outerShadowSlackMs: busy ? 8 : 0,
        nearShadowGrace: busy ? briefShadowGrace : undefined,
      },
    );
  }
  composer.render(frameSeconds);
  VOXELIZE.setFrameTime(null);
};

const start = async () => {
  let clearUpdate: any;

  const handleVisibilityChange = () => {
    if (document.hidden) {
      console.log("Page is hidden");
      isFocused = false;
      if (!clearUpdate) {
        clearUpdate = VOXELIZE.setWorkerInterval(update, 1000 / 60);
      }
    } else {
      console.log("Page is visible");
      if (clearUpdate) {
        clearUpdate();
        clearUpdate = null;
      }
      isFocused = true;
    }
  };

  document.addEventListener("visibilitychange", handleVisibilityChange);

  await rendererReady;
  animate();

  await network.connect(BACKEND_SERVER, { secret: "test" });
  await network.join(currentWorldName);

  await world.initialize();
  await setupWorld(world);

  gui
    .add({ time: world.time }, "time", 0, world.options.timePerDay, 0.01)
    .onFinishChange((time: number) => {
      world.time = time;
    });

  gui
    .add({ world: currentWorldName }, "world", ["terrain", "flat", "test"])
    .onChange((worldName: string) => {
      localStorage.setItem(VOXELIZE_LOCALSTORAGE_KEY, worldName);
      window.location.reload();
    });

  gui.add(options, "pathVisible").onChange((value: boolean) => {
    options.pathVisible = value;
  });

  world.renderRadius = 8;
  gui.add(world, "renderRadius", 3, 20, 1);

  gui.add(voxelInteract.options, "ignoreFluids");

  // Mist over the low ground around us: thickest at our feet and under them.
  gui.add({ mist: 0 }, "mist", 0, 0.3, 0.01).onChange((density: number) => {
    const { groundMist, groundMistBanks, groundMistLook } =
      world.chunkRenderer.uniforms;
    const { minY } = controls.body.aabb;
    groundMist.value.set(density, minY, 1.5, density > 0 ? 0.7 : 0);
    groundMistBanks.value.set(0.6, 36, 0, 0);
    groundMistLook.value.set(10, 0.3);
  });

  gui.add(map, "dimension", 1, 10, 0.1);

  HOTBAR_CONTENT.forEach((id, index) => {
    const slot = bar.getSlot(0, index);
    const mesh = world.makeBlockMesh(id, { material: "standard" });
    if (mesh) slot.setObject(mesh);
    if (id === 500) {
      slot.setPerspective("pz");
    }
    slot.setContent(id);
  });
  [
    "Digit1",
    "Digit2",
    "Digit3",
    "Digit4",
    "Digit5",
    "Digit6",
    "Digit7",
    "Digit8",
    "Digit9",
    "Digit0",
  ].forEach((key) => {
    inputs.bind(
      key,
      () => {
        const index = parseInt(key.replace("Digit", ""));
        bar.setFocused(0, index - 1);
      },
      "in-game",
    );
  });
  bar.connect(inputs);

  inputs.bind(
    ";",
    () => {
      const updates: VOXELIZE.BlockUpdate[] = [];
      const [vx, vy, vz] = controls.voxel;
      const width = 80;
      const height = 80;
      for (let x = -width / 2; x <= width / 2; x++) {
        for (let y = 0; y <= height; y++) {
          updates.push({
            type: 1,
            vx: vx,
            vy: vy + y,
            vz: vz + x,
          });
        }
      }

      world.updateVoxels(updates);
    },
    "in-game",
  );

  // world.addBlockUpdateListener(({ voxel, oldValue, newValue }) => {
  //   console.log("block update", voxel, oldValue, newValue);
  // });

  // const inventoryTest = new VOXELIZE.ItemSlots({
  //   verticalCount: 10,
  //   horizontalCount: 10,
  // });

  // document.body.appendChild(inventoryTest.element);

  // const zeroZero = inventoryTest.getSlot(0, 0);
  // zeroZero.setContent(1);
  // zeroZero.setObject(world.makeBlockMesh(1, { material: "standard" }));
};

start();
