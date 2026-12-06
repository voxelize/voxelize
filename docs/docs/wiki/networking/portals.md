---
sidebar_position: 6
---

# Portals

A portal joins two worlds of one server through a frame standing in each. Near one, the player sees the other world live through it, players and all, and hears the voices there; walking through moves them into that world without a loading screen.

The server places portals, at startup or while it runs; each world tells its clients about its own ends in its INIT and again whenever they change. On the client, `Portals` opens a second socket of the same client that joins the far world as an **observer** (sent only the chunks, peers and voices around the far frame, never a player there) and draws it into the opening with a second `World`. A third socket watches this side of the portal, unseen (`keepWayBack`, on by default), so that after a crossing the window back already holds the world just left: the two trade places, and neither world loads again.

## Placing a portal

```rust title="Server"
use voxelize::{PortalEnd, PortalFrame};

server.add_world(meadow).expect("meadow");
server.add_world(canyon).expect("canyon");

server
    .add_portal(
        "gate",
        // center (eye height, on the ground), horizontal normal [x, z], width, height
        PortalEnd::new("meadow", PortalFrame::new([0.5, 66.0, -8.0], [0.0, 1.0], 3.0, 4.0)),
        PortalEnd::new("canyon", PortalFrame::new([10.5, 80.0, 0.0], [1.0, 0.0], 3.0, 4.0)),
    )
    .expect("the gate links");
```

The normal points out of the frame's front. A portal works from both sides: walking into the front of one frame comes out of the front of the other, and walking into its back comes out of the back, and the window shows the same, so looking into a frame's back shows what lies behind the other. Both worlds must share a chunk shape; `add_portal` says what is wrong when they, or a frame, do not fit.

The opening is drawn as a box reaching 0.3 blocks past the frame's plane, away from the eye, and only where the eye looks through the opening, so a frame of any thickness works. For a frame that looks alike from both sides, run the plane through the middle of its blocks (the example's frame blocks fill z -8 to -7, and its plane is at z = -7.5).

`WorldConfig` has two knobs: `portal_observer_radius` (chunks around the frame an observer is sent, default 3) and `portal_cross_tolerance` (how far from the frame, in blocks, a crossing is still accepted, default 1.5).

## Changing portals while the server runs

Each end leads to the world named in the other end, so where a portal goes is set by linking it. On a running server, link and unlink with messages to the server actor, the same way worlds are created and destroyed:

```rust title="Server"
use voxelize::{AddPortal, CreateWorld, GcPolicy, PortalEnd, PortalFrame, RemovePortal};

let server = handle.server(); // Addr<Server>
server.send(CreateWorld { name: "instance-7".into(), config, gc_policy: GcPolicy::Never }).await??;
server
    .send(AddPortal {
        id: "instance-door".into(),
        a: PortalEnd::new("meadow", PortalFrame::new([0.5, 66.0, 4.0], [0.0, -1.0], 3.0, 4.0)),
        b: PortalEnd::new("instance-7", PortalFrame::new([0.5, 40.0, 0.0], [1.0, 0.0], 3.0, 4.0)),
    })
    .await??;

// later
server.send(RemovePortal { id: "instance-door".into() }).await??;
```

Players in both worlds hear of the change at once (`vox-builtin:portals-changed`), and a window onto a removed portal closes. To send a portal somewhere else, remove it and add it again under the same id. Destroying a world removes every portal into it. `remove_portal` on an id that is not linked fails with `PortalError::UnknownPortal`, listing the ids that are.

## Deciding who may cross

The engine checks that the player is a player in that world and stands at the frame. Whatever else a crossing takes (a key, a quest step, a party all present) is the game's, given once for every portal of every world:

```rust title="Server"
use std::sync::Arc;

let server = Server::new()
    .portal_guard(Arc::new(|world, client_id, portal| {
        if portal.id == "vault" && !has_vault_key(world, client_id) {
            return Err("the vault is locked".to_owned());
        }
        Ok(())
    }))
    .build();
```

The guard runs only for crossings the engine would let through. Its `Err` is the reason the player's client is told; without a guard, every player at a frame goes through.

## Drawing and crossing

```ts title="Client"
import { Portals, World } from "@voxelize/core";

const portals = new Portals({
  world,
  network,
  controls,
  camera,
  voice, // optional
  createWorld: () => new World({ textureUnitDimension: 8 }),
  setup: async ({ world: far }) => {
    // once per far world: make what it adds per call
    await applyBlockTextures(far); // what the main world was given
  },
});
network.register(portals);

await network.join("meadow");
await world.initialize();
await portals.prepare(); // during loading, while frames are drawn

function frame() {
  world.update(controls.object.position, direction);
  portals.update();
}

composer.addPass(new ScenePass((r, target) => portals.renderFrame(r, camera, target)));
```

```mermaid
sequenceDiagram
    participant Player as Player socket
    participant Observer as Observer socket
    participant Server
    Observer->>Server: JOIN canyon (observer of "gate")
    Server-->>Observer: INIT, chunks and peers around the canyon frame
    Note over Player: steps through the meadow frame
    Player->>Server: METHOD vox-builtin:portal-cross { portal: "gate" }
    Server-->>Player: vox-builtin:portal-crossed
    Player->>Server: LEAVE meadow, JOIN canyon
    Server-->>Player: INIT canyon, player placed at the canyon frame
    Note over Player,Observer: the far world covers the screen until canyon has drawn all it showed, and the player stands on its ground until their own chunk lands
    Observer->>Server: JOIN meadow (observer of "gate")
```

Anything drawn only on a crossing, such as an effect pass played from `onCross`, builds its pipeline the first time it draws, and that first crossing pauses for it. Draw it while loading: set `composer.isWarming` until `prepare()` resolves.

The far worlds themselves never wait for a crossing to be drawn. The way back is shown only once a crossing turns it into the window, and the window's world only while the frame is in view, so on a frame that does not show one, `Portals` draws it unseen if its land changed since it was last drawn (`World.meshGeneration`): as a window shows it from each side of the portal, one side a frame (from just behind its end looking out of the front, then the other way round). Its materials are built and its meshes on the GPU before it is first seen, and once its land settles it is not drawn at all. `prepare()` resolves once both are drawn with the land at their ends, so the host keeps drawing frames while it runs; if none do, it warns after `handoffTimeoutMs` and the first look back through a crossing pauses to build the way back.

A refused crossing (too far from the frame, an observer trying to cross, an unknown portal, the game's guard) comes back as `vox-builtin:method-rejected` with the reason; the player is put back where they stepped in and the reason is logged.

The full example is `examples/server/worlds/portal_test` and `examples/client/src/portals.ts`: run `pnpm demo` and open `http://localhost:3000/?world=portal-near`. Opened with `&automation` added, from the browser console, `__example__.network.action("portal-test:toggle")` removes the gate or links it again, and `__example__.network.action("portal-test:seal")` has the example's portal guard turn crossings away.
