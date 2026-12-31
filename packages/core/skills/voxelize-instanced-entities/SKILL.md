---
name: voxelize-instanced-entities
description: Add animals, creatures, mobs, NPC bodies or any many-of-a-kind animated entity to a Voxelize game with GPU instancing - defineSkinnedFamily (box parts, named bones, animate), the server entity type and its metadata, InstancedEntityRoster warmup, lighting and shadows. Use when a Voxelize project needs a new creature or entity type, wants hundreds of moving entities cheaply, or asks how entities are rendered.
library: "@voxelize/core"
library_version: "3.0.0"
sources:
  - packages/core/src/libs/instancing/define-skinned-family.ts
  - packages/core/src/libs/instancing/instanced-entity.ts
  - packages/core/src/libs/instancing/skinned-instance-pool.ts
  - packages/core/src/libs/instancing/skinned-parts.ts
  - packages/core/src/libs/instancing/instanced-entity-roster.ts
  - examples/client/src/critters.ts
  - examples/server/worlds/shared/methods.rs
  - examples/server/worlds/flat/mod.rs
  - server/world/systems/path/entity_tree.rs
  - packages/core/src/libs/motion/stride-gait.ts
  - packages/core/src/core/entities.ts
  - packages/core/src/libs/instancing/mesh-reach.ts
  - packages/core/src/libs/effects/light-shined.ts
  - packages/core/src/libs/canvas-box-batch.ts
  - packages/particles/src/types.ts
  - examples/client/src/main.ts
---

# Instanced entities in Voxelize

Many entities of one kind (a herd, a school, a crowd) draw as **one `InstancedMesh` per variant**, skinned on the GPU from a bone texture. A family is declared once; the engine builds geometry, paints the atlas, skins, lights per instance from the voxel light, flashes on hit, casts and receives shadows, and follows the server's entity stream.

Everything below is exported from `@voxelize/core`. The full worked example is `examples/client/src/critters.ts` (client) and the `spawn-critter` method in `examples/server/worlds/shared/methods.rs` (server) in the Voxelize repo.

## 1. Declare the family (client)

```ts
import * as VOXELIZE from "@voxelize/core";

export const critters = VOXELIZE.defineSkinnedFamily({
  type: "critter",                       // the server's entity type (etype)
  variants: ["sand", "moss"],            // first one is the default
  bones: ["body", "head", "legL", "legR"],
  parts: (variant, isBaby) => [          // one box per part; index = atlas row
    { bone: "body", size: [0.5, 0.4, 0.7], at: [0, 0.45, 0], paint: "#c9a56b" },
    { bone: "head", size: [0.32, 0.3, 0.3], at: [0, 0.7, 0.45],
      pivot: [0, 0.6, 0.3], paint: headPainter(variant) },
    { bone: "legL", size: [0.12, 0.25, 0.12], at: [-0.15, 0.125, 0],
      pivot: [-0.15, 0.25, 0], paint: "#3b2b1a" },
    { bone: "legR", size: [0.12, 0.25, 0.12], at: [0.15, 0.125, 0],
      pivot: [0.15, 0.25, 0], paint: "#3b2b1a" },
  ],
  legSwing: 0.6,                         // leg sweep at full stride
  animate: (pose) => {
    const swing = Math.sin(pose.stride) * 0.6 * pose.swing;
    pose.rotateBone("legL", swing);
    pose.rotateBone("legR", -swing);
  },
});
```

Conventions (getting these wrong is the usual bug):
- Mesh units, origin **at the feet**, **+y up, +z forward** (the way it faces). `size` is the whole body at `size = 1`; the server's `size` metadata scales it.
- A part rotates about its **`pivot`** (hip, neck, tail root). Every part on one bone shares that bone's pivot. Without a pivot it rotates about the origin.
- `paint` is a CSS colour or a `FacePainter` `(ctx, face, width, height)`; faces are `0=+x 1=-x 2=+y 3=-y 4=+z (front) 5=-z (back)`. Painters run at one texel density across parts (`density`, default 16 texels per block), so keep pixel art in texels, not fractions.
- `pose.stride` is the walk phase, advanced by distance travelled and paced from the measured legs, so feet never skate; `pose.swing` is the swing amplitude (0 at rest). `pose.time` is the world's shader clock (all clients agree) for idle motion; `pose.movement` eases 0..1 between rest and travel. Gait, head look, strikes, hit flash, death and IK feet: the `voxelize-entity-motion` skill.
- Calm idle motion reads natural; fast constant wiggle does not. Tie fast motion to `movement` or to an event in `pose.data`.
- `hasBabies: true` gives `parts(variant, true)` its own body; `config: { material, emissive, surface, hitEffectIntensity, ... }` passes anything else to the pool (see `SkinnedFamilyConfig`).

## 2. Install it (client, once)

```ts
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
// a variant with nobody in the picture is not drawn, its shadows stay
world.addViewListener((camera) => roster.cullTo(camera, world));

// before letting the player in: bake every variant now, not on first sight
await roster.warm({ budgetMs: 40 });

// every frame
entities.update();
roster.update(deltaTime, renderer);
world.updateShaderLighting(camera, playerPosition); // also lights every entity's shadow
world.renderShadowMaps(renderer, [...otherCasters, ...roster.listShadowCasterPools()]);
```

A game with many creatures bakes only those the world being joined can hold:

```ts
const residents = { critter: ["brown", "white", "white:baby"] };
await roster.warm({
  budgetMs: 40,
  isWanted: (family, variant, isBaby) =>
    residents[family]?.includes(isBaby ? `${variant}:baby` : variant) ?? false,
});
```

The others are neither baked nor waited for, and the shader warmup finds nothing
of theirs to build. One that turns up all the same bakes on first sight, a hitch
`readLazyWorkAfterInteractive()` names, so keep the list held against the
server's spawns by a test.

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

One draw holds every living body of a variant, wherever it stands, so
without `roster.cullTo` a herd behind the camera costs what one in front of
it does. `addViewListener` runs before every picture of the world with the
camera that takes it, not for shadow maps. A variant draws in its first 120
pictures either way, to have its program built before anybody looks. Leave
the world out (`roster.cullTo(camera)`) to go by the camera alone.

`lightAt` is what lights each instance like the block it stands on (`LightShined.lightAt`). Leave it out and instances render at full white. A pool holds 128 instances per variant by default (`maxPerVariant`); past that `allocate` returns -1 and warns once.

For an ordinary mesh registered with `lightShined.add(model)`, call
`lightShined.setSuspended(model, true)` when parking it and pass `false`
when it returns. The demo does this for the hidden first-person body
in `examples/client/src/main.ts`. Instanced pools keep using `lightAt`.

## 3. Spawn it (server, Rust)

If entities often despawn and respawn between server ticks, enable
`WorldConfig::new().incremental_entity_index(true).build()` as in the flat
example. The spatial index checks the generation of each live handle
before testing for movement. Reusing the same position is safe. Keep
the spatial index the server installed when using a custom dispatcher.

The client only renders what the server streams. Create entities of the same type and put what the client reads into metadata (`position` and `direction` are sent for you):

```rust
world
    .create_entity(&nanoid!(), "critter")
    .with(PositionComp::new(x, y, z))
    .with(DirectionComp::default())
    .with(VariantComp::new("moss"))   // a component a system writes as metadata "variant"
    .build();
```

A metadata system copies the component in every tick (`metadata.set("variant", variant)`, see `VariantMetadataSystem` in the example) and must run before `EntitiesMetaSystem` in the dispatcher. Motion is authoritative on the server: move `PositionComp`/`DirectionComp` there, and the client damps toward it.

## 4. When you need more than `animate`

Subclass the entity for per-entity state (springs, look targets, swim state):

```ts
class Critter extends critters.Entity {
  private isSwimming = false;
  protected onData(data: CritterData) {
    super.onData(data); // keeps `pose.data` current for `animate`
    this.isSwimming = !!data.swimming;
  }
}
critters.install({ entities, roster, world, lightAt, entity: Critter });
```

Or subclass `InstancedEntity` directly with your own `SkinnedInstancePool` and `animate(time, deltaTime)` using `setBone(index, matrix)`. Override `resolveMotion` to attach to a rider, `bodyPitch`/`bodyRoll` to bank, `readVariant` if the variant lives under another key. `markHit()` flashes the instance.

A body of many joints (tentacles, a long tail) is cheaper to pose in plain numbers than with a `Matrix4` per joint. Keep one flat array per entity and hand it over whole:

```ts
// Sixteen numbers a bone, in the order of Matrix4.elements.
const bones = new Float32Array(boneCount * 16);
// ...turn the joints, write their columns...
pool.setBones(slot, bones);
```

### No two alike: per-individual tint

A herd baked from one atlas per variant can still hold darker, paler or warmer animals. Give the family a `tint` and each individual wears its own RGB multiplier over the paint, at no extra texture or draw call:

```ts
const critters = defineSkinnedFamily({
  // ...
  tint: ({ id, variant, isBaby }) => {
    const shade = 0.8 + 0.3 * idUnit(id); // a hash of the id, 0..1
    return [shade, shade, shade];         // or null: the paint as baked
  },
});
```

Derive it from the entity id (or anything else every client shares) so every player sees the same animal. The material eases the tint off near-white texels, so teeth, claws and eye glints stay as painted when a coat darkens. On an `InstancedEntity` subclass, override `instanceTint()` instead; it is asked whenever the entity takes a slot (first frame, a variant or age change), and `applyTint()` rewrites it at any other time. A pool used without an entity class takes `pool.setInstanceTint(slot, r, g, b)` once after `allocate`; `free` restores the paint.

## 5. Off-screen updates

`new Entities({ offscreenUpdateInterval: 4 })` poses an entity on one frame in four while it is out of view and more than 16 blocks from the camera (pass the camera to `entities.update`). "Out of view" is a sphere around the entity, so it has to be the right sphere:

- **Where.** The entity's own `position`. A class that leaves its group at the origin and poses a child in world space is judged by the position the server last sent.
- **How big.** An `InstancedEntity` bounds itself: its variant's measured reach (`rig.reach`, the farthest rest-pose vertex from the origin) times its `size`. Any other class gets two blocks unless it sets `offscreenRadius`, or the game answers for all its classes in one place with the `offscreenRadiusOf` option (`pool.getInstanceReach(slot)` is a pooled body's reach at the scale it was last drawn).
- **Behind walls.** With `isInSight: (min, max) => world.isBoxInSight(min, max)` (and the world's `isCullingChunksBySight` on) an entity none of whose sphere's box can be seen past walls and floors counts as out of view too, even beside the camera.
- **Never.** An entity that must move every frame wherever it is (a carried light, a projectile) sets `offscreenUpdateInterval = 1`.

A body bigger than its sphere is posed at a quarter of the frame rate while its far end is on screen: it reads as a stutter in a wing or a tail at the edge of the view.

## 6. Players and NPCs built from boxes

A `Character` is not a family: every one is a dozen `CanvasBox`es with paint
of its own, and each box is a draw in the picture and in every shadow map.
Join them to one `CanvasBoxBatch` instead:

```ts
const bodies = new VOXELIZE.CanvasBoxBatch();
world.add(bodies);
const npc = new VOXELIZE.Character({ mergeBoxFaces: true });
lightShined.add(npc);
bodies.join(npc); // and bodies.leave(npc) before npc.dispose()

// Each frame, after everything has moved:
world.updateMatrixWorld();
bodies.update(renderer);
world.renderShadowMaps(renderer, casters, [bodies]);
```

Posing, painting, lighting and hats stay as they are. Boxes without
`mergeBoxFaces` or `LightShined`, see-through ones and name tags draw
themselves. A material with a colour node of your own needs
`tintOf: (material) => material.userData.hit`. Set `bodies.isOn = false` until
its shader is compiled, or everybody is missing meanwhile. The demo turns it
on with `?bodies=batch`.

## Hiding prompts for a recording

Give a pooled prompt from `@voxelize/particles` the same camera layer as a name tag.
Use `{ ...look, cameraLayer: SCENE_OVERLAY_LAYER }` for both prewarm and emission.
Enable that layer on the viewing camera before warmup as in `examples/client/src/main.ts`.
Disable it while filming and restore its previous state afterwards.
Leave physical effects on the default layer so a spark still flies when the prompt disappears.

## Verify

- `readLazyWorkAfterInteractive()` is empty after joining and spawning every variant: anything listed was baked mid-play (a hitch) because warmup missed it.
- Spawn a crowd (the example's `spawnCritters(x, y, z, 200)` in the console) and check the draw calls stay at one per variant (`renderer.info.render.calls`).
- Look at it in game at day and night: lit like the ground, shadows on, legs planted at rest.

## Do not

- Build a `THREE.Mesh` per entity for anything that can number in the dozens: that is what this replaces.
- Make a creature a block. Animals are entities.
- Pass `isBaby` without `hasBabies: true` and expect a different body: babies share the adult body otherwise.
