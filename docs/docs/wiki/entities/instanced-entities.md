---
sidebar_position: 3
---

# Instanced Entities

A [custom entity](./custom-entities.md) is one three.js object per entity, which is right for a handful of bots or projectiles. A herd, a school of fish or a crowd needs **instancing**: every entity of one variant is a slot in a single `InstancedMesh`, skinned on the GPU from a bone texture. Two hundred walkers of three variants cost three draw calls.

`defineSkinnedFamily` declares such a family in one place. The engine builds the geometry from box parts, paints the atlas, skins and animates it, lights each instance from the voxel light, flashes it on hit, casts and receives shadows, and follows the server's entity stream.

```mermaid
flowchart LR
  S[Server: create_entity critter + VariantComp] -->|ENTITY stream: position, direction, variant| E[Entities]
  E -->|setClass critter| I[InstancedEntity: damped motion, slot, light]
  I -->|instance + bone matrices| P[SkinnedInstancePool: one InstancedMesh per variant]
  R[InstancedEntityRoster] -->|warm, update, shadows| P
```

## Declare the family

```ts title="critters.ts"
import * as VOXELIZE from "@voxelize/core";

export const critters = VOXELIZE.defineSkinnedFamily({
  type: "critter",
  variants: ["sand", "moss", "slate"],
  bones: ["body", "head", "legL", "legR"],
  parts: (variant) => [
    { bone: "body", size: [0.5, 0.4, 0.7], at: [0, 0.45, 0], paint: "#c9a56b" },
    { bone: "head", size: [0.32, 0.3, 0.3], at: [0, 0.7, 0.45], pivot: [0, 0.6, 0.3], paint: "#c9a56b" },
    { bone: "legL", size: [0.12, 0.25, 0.12], at: [-0.15, 0.125, 0], pivot: [-0.15, 0.25, 0], paint: "#3b2b1a" },
    { bone: "legR", size: [0.12, 0.25, 0.12], at: [0.15, 0.125, 0], pivot: [0.15, 0.25, 0], paint: "#3b2b1a" },
  ],
  legSwing: 0.6,
  animate: (pose) => {
    const swing = Math.sin(pose.stride) * 0.6 * pose.swing;
    pose.rotateBone("legL", swing);
    pose.rotateBone("legR", -swing);
  },
});
```

- Mesh units with the origin at the feet, +y up and +z forward.
- Each part turns about its bone's `pivot` (a hip, a neck).
- `paint` is a colour or a per-face painter; faces are `0=+x 1=-x 2=+y 3=-y 4=+z 5=-z`.
- `pose.stride` is the walk phase, advanced by the distance travelled and paced from the measured leg length, so feet keep pace with the ground; `pose.swing` is the swing amplitude, 0 at rest.
- `pose.time` is the world's shader clock, so every client poses idle motion alike. `pose.movement` eases from 0 at rest to 1 while travelling.
- The same motion kit (`StrideGait`, `dampPosition`, `computeHeadLook`, `AttackMotion`, hit flash, `DeathAnimation`, two-bone and FABRIK IK with a voxel ground sampler) is exported for entities you animate yourself.

## Install it

```ts title="main.ts"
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

await roster.warm({ budgetMs: 40 }); // before the player is let in

// each frame
roster.update(deltaTime, renderer);
world.updateShaderLighting(camera, playerPosition); // also lights the instances' shadows
world.renderShadowMaps(renderer, roster.listShadowCasterPools());
```

For families with many baked variants, set `SkinnedInstancePool.sleepEmptyVariants`
to `true` to skip frame updates for variants with no allocated slots. Each variant
still gets its initial upload and the final reset after the last slot is freed.
Allocating a slot wakes the variant immediately. Hidden occupants keep their
slots. The default is `false`, and you can change it between frames.

With `managesInstanceVisibility = true` the pool hides empty meshes and the
empty group on slot changes. The roster can skip checking every baked count
on every frame. Leave the default `false` if you set visibility yourself or
attach other objects to the pool. Turning it off shows the group and hands
the meshes back to the next roster update. This works independently of
`sleepEmptyVariants`.

### Bake only what this world can hold

The registered pools often cover more than one world. Say which variants this one can show, and
nothing else is baked, uploaded or compiled while the player waits:

```ts title="main.ts"
const residents = new Set(["critter:red", "critter:red:baby", "critter:blue"]);
await roster.warm({
  budgetMs: 40,
  isWanted: (family, variant, isBaby) =>
    residents.has(`${family}:${variant}${isBaby ? ":baby" : ""}`),
});
```

`roster.readWarmupStats()` counts only what was asked for, so a loading bar still ends at its end. A
variant that was left out and turns up all the same bakes on the frame that first draws it: name
everyone who can appear, not only who usually does.

### Leave out who is not in the picture

One draw holds every living body of a variant, so a herd behind the camera costs what one in front of it does. Ask before each picture:

```ts title="main.ts"
world.addViewListener((camera) => roster.cullTo(camera, world));
```

A variant is then drawn only while one of its bodies may be in the picture. Given the world, one that stands [behind walls](../rendering/sight-culling.md) is not. Shadows keep everybody, and a variant draws in its first couple of seconds wherever it is, so that its program is built before anyone looks.

## Spawn it from the server

```rust title="methods.rs"
world
    .create_entity(&nanoid!(), "critter")
    .with(PositionComp::new(x, y, z))
    .with(DirectionComp::default())
    .with(VariantComp::new("moss"))
    .build();
```

`VariantComp` is a plain component; a [metadata system](../networking/metadata-processing.md) writes it into the entity's metadata as `variant`, which is what the client reads. Motion stays on the server: move `PositionComp` and `DirectionComp` there.

## Going further

- `critters.Entity` is the generated entity class; subclass it and pass `entity: MyCritter` to `install` for per-entity state.
- `tint: ({ id, variant, isBaby }) => [r, g, b] | null` in the definition gives each individual its own colouring over its variant's paint (a darker, paler or warmer animal), with no extra texture or draw call; derive it from the id so every client sees the same animal. Near-white texels (teeth, claws, eye glints) keep their paint. `InstancedEntity` subclasses override `instanceTint()`; a bare pool takes `setInstanceTint(slot, r, g, b)`.
- `InstancedEntity` is the base class, for families with their own `SkinnedInstancePool` and `animate(time, deltaTime)`.
- `SkinnedFamilyConfig` takes per-variant bone counts, surfaces, material options, emissive faces, alpha-cut shadows and a custom texture source.
- A body of many joints (tentacles, a long tail) can work its pose out in plain numbers. Fill one `Float32Array`, sixteen numbers a bone in the order of `Matrix4.elements`, and call `pool.setBones(slot, bones)`: one copy instead of a `Matrix4` and a write per joint.

The working version of everything on this page is `examples/client/src/critters.ts` and the `spawn-critter` method in `examples/server/worlds/shared/methods.rs`. Run `pnpm demo` and call `spawnCritters(x, y, z, 50)` in the console.
