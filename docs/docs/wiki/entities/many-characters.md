---
sidebar_position: 4
---

# Many Characters at Once

`CanvasBoxBatch` draws the boxes of every character in one call.

A `Character` is a dozen `CanvasBox`es, each a draw of its own in the picture and again in every shadow map. Ten people in a hall cost a few hundred draws a frame, which a phone feels.

## Example: A Hall Full of People

```ts title="One batch for everybody"
import * as VOXELIZE from "@voxelize/core";

const bodies = new VOXELIZE.CanvasBoxBatch();
world.add(bodies);

class Peers extends VOXELIZE.Peers<VOXELIZE.Character> {
  createPeer = () => {
    const peer = new VOXELIZE.Character({
      mergeBoxFaces: true,
      receiveShadows: true,
    });
    lightShined.add(peer);
    bodies.join(peer);
    return peer;
  };

  onPeerLeave = (_id: string, peer?: VOXELIZE.Character) => {
    if (!peer) return;
    bodies.leave(peer);
    lightShined.remove(peer);
    peer.dispose();
  };
}
```

```ts title="Each frame, once everything has moved"
world.updateMatrixWorld();
bodies.update(renderer);
world.renderShadowMaps(renderer, shadowCasters, [bodies]);
composer.render();
```

The characters stay as they are. Move, pose, paint, light and hide them as before. A hat or a cape put on later joins by itself.

In the demo, `?bodies=batch` turns it on. Compare `renderer.info.render.drawCalls` with a few bots around.

## What Joins

- Boxes built with `mergeFaces`, which `mergeBoxFaces` sets on a whole `Character`.
- Opaque ones, and ones with holes (a hood, a visor).
- Boxes lit by `LightShined`.

Name tags, held blocks, see-through boxes and meshes of your own go on drawing themselves, in the right order with the batch.

A box whose material has a colour node of your own stays out too, since the batch cannot know what it draws. A flash on a hit is the usual one, so tell the batch where to find it:

```ts title="A red flash when somebody is hit"
const bodies = new VOXELIZE.CanvasBoxBatch({
  // `{ color: Vector3, amount: 0..1 }`, laid over the paint before the light.
  tintOf: (material) => material.userData.hit ?? null,
});
```

To hide a body or a part of it, set its `visible`, or the `layers` of its `CanvasBox`. The `layers` of the `BoxLayer` meshes inside belong to the batch.

## Switching Over Without a Blink

The first picture with the batch builds its shader. A game that builds shaders in the background leaves the batch off until it is there, and every box draws itself meanwhile:

```ts title="After the world has loaded"
bodies.isOn = false;
await renderer.compileAsync(bodies, camera, world);
bodies.isOn = true;
```

## Room for More

Every box's paint is copied into one sheet on the graphics chip, which starts at 2048 by 512 texels and doubles until `maxSheetHeight`. The batch holds `maxBoxes` boxes, 1024 by default, some eighty characters. Boxes past either limit draw themselves.

`bodies.drawnBoxes` tells how many boxes the batch draws right now.
