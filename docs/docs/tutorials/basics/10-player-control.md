---
sidebar_position: 10
---

# Player Control

`RigidControls` handles walking, running, jumping, flying, and collision detection. It wraps ThreeJS's PointerLockControls.

## Setup Controls

```javascript title="main.js"
const inputs = new VOXELIZE.Inputs();

const rigidControls = new VOXELIZE.RigidControls(
  camera,
  renderer.domElement,
  world,
  {
    initialPosition: [0, 40, 0],
  }
);

rigidControls.connect(inputs);
```

`connect` registers default movement keys (WASD, Space, Shift).

### Turning on a touch screen

By default, mobile controls remember the last touch heading independently
of scripted view changes. To let the player continue looking around from a
new heading after a teleport, reset or boarding, opt into one shared target.

```javascript
const touch = new VOXELIZE.MobileRigidControls(camera, renderer.domElement, world, {
  followViewChanges: true,
});
touch.setDirection(1, -0.25, 0); // Face east and slightly down.
touch.setLookDirection(2, 0); // Drag two pixels from there.
```

Call `setDirection` once when the view changes. Deliver each drag delta in
pixels, even if several arrive before the next `update()`.

## Update Loop

```javascript title="main.js"
function animate(timestamp) {
  requestAnimationFrame(animate);

  // The refresh this frame is drawn for. The engine steps by it.
  VOXELIZE.setFrameTime(timestamp ?? null);

  if (world.isInitialized) {
    world.update(
      camera.getWorldPosition(new THREE.Vector3()),
      camera.getWorldDirection(new THREE.Vector3())
    );

    rigidControls.update();
  }

  world.renderFrame(renderer, camera, null);

  VOXELIZE.setFrameTime(null);
}
```

`setFrameTime` hands the engine the timestamp the browser gave the callback.
A callback can start late (a garbage collection, a timer, a burst of network
messages), and the frame is still drawn for the same refresh. Stepped by that
refresh's time, the player and the world move one even step a frame; stepped
by the wall clock, a frame that began 10 ms late moves a frame and a half and
the next one half a frame, which shows as a stutter at a steady 60 fps.
Without the call the engine falls back to the wall clock.

Click the canvas to lock the pointer and start moving:

![](../assets/rigid-controls-basic.png)

## Add Fly and Ghost Mode

```javascript title="main.js"
inputs.bind("g", rigidControls.toggleGhostMode);
inputs.bind("f", rigidControls.toggleFly);
```

- Press `F` to toggle flying
- Press `G` to toggle ghost mode (no-clip)

## Limit a long step

A stall can carry a fast body past the terrain it checked on the last
frame. To bound its movement, set `constrainVelocity` on the body. This
example limits horizontal travel to two blocks per step and leaves the
vertical component alone.

```javascript title="main.js"
const previous = rigidControls.body.constrainVelocity;
rigidControls.body.constrainVelocity = (body, dt) => {
  previous?.(body, dt);
  const v = body.velocity;
  const distance = Math.hypot(v[0], v[2]) * dt;
  if (distance > 2) {
    v[0] *= 2 / distance;
    v[2] *= 2 / distance;
  }
};
```

The callback runs on each active physics step after forces, impulses,
friction and drag. `dt` is the step duration in seconds, which can be zero.
Adjust only the velocity components in place. The normal collision sweep
uses that velocity and handles any obstacles. For bodies you create,
`world.physics.addBody({ constrainVelocity })` accepts the same callback.

Restore `rigidControls.body.constrainVelocity = previous` when leaving the
mode. The default is `undefined`. This limits local prediction only.
Multiplayer servers still need to validate movement.

## Full Code

```javascript title="main.js"
import * as VOXELIZE from "@voxelize/core";
import * as THREE from "three/webgpu";

const canvas = document.getElementById("canvas");

const world = new VOXELIZE.World({
  textureUnitDimension: 16,
});

const camera = new THREE.PerspectiveCamera(
  75,
  window.innerWidth / window.innerHeight,
  0.1,
  3000
);

const renderer = new THREE.WebGPURenderer({
  antialias: true,
  powerPreference: "high-performance",
  canvas,
});
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setPixelRatio(window.devicePixelRatio || 1);
renderer.outputColorSpace = THREE.SRGBColorSpace;
// Nothing draws until the GPU device is up.
await renderer.init();

window.addEventListener("resize", () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

const network = new VOXELIZE.Network();
network.register(world);

const inputs = new VOXELIZE.Inputs();

const rigidControls = new VOXELIZE.RigidControls(
  camera,
  renderer.domElement,
  world,
  {
    initialPosition: [0, 40, 0],
  }
);

rigidControls.connect(inputs);

inputs.bind("g", rigidControls.toggleGhostMode);
inputs.bind("f", rigidControls.toggleFly);

function animate() {
  requestAnimationFrame(animate);

  if (world.isInitialized) {
    world.update(
      camera.getWorldPosition(new THREE.Vector3()),
      camera.getWorldDirection(new THREE.Vector3())
    );

    rigidControls.update();
  }

  world.renderFrame(renderer, camera, null);
}

async function start() {
  animate();

  await network.connect("http://localhost:4000");
  await network.join("tutorial");

  await world.initialize();

  world.sky.setShadingPhases([
    {
      name: "sunrise",
      color: {
        top: new THREE.Color("#7694CF"),
        middle: new THREE.Color("#B0483A"),
        bottom: new THREE.Color("#222"),
      },
      skyOffset: 0.05,
      voidOffset: 0.6,
      start: 0.2,
    },
    {
      name: "daylight",
      color: {
        top: new THREE.Color("#73A3FB"),
        middle: new THREE.Color("#B1CCFD"),
        bottom: new THREE.Color("#222"),
      },
      skyOffset: 0,
      voidOffset: 0.6,
      start: 0.25,
    },
    {
      name: "sunset",
      color: {
        top: new THREE.Color("#A57A59"),
        middle: new THREE.Color("#FC5935"),
        bottom: new THREE.Color("#222"),
      },
      skyOffset: 0.05,
      voidOffset: 0.6,
      start: 0.7,
    },
    {
      name: "night",
      color: {
        top: new THREE.Color("#000"),
        middle: new THREE.Color("#000"),
        bottom: new THREE.Color("#000"),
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

  const allFaces = ["px", "nx", "py", "ny", "pz", "nz"];
  await world.applyBlockTexture("Dirt", allFaces, "/blocks/dirt.png");
  await world.applyBlockTexture("Stone", allFaces, "/blocks/stone.png");
  await world.applyBlockTexture(
    "Grass Block",
    ["px", "pz", "nx", "nz"],
    "/blocks/grass_side.png"
  );
  await world.applyBlockTexture("Grass Block", "py", "/blocks/grass_top.png");
  await world.applyBlockTexture("Grass Block", "ny", "/blocks/dirt.png");
}

start();
```

This matches the code in the tutorial repository.
