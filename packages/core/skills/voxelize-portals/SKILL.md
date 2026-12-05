---
name: voxelize-portals
description: Add see-through portals between two worlds of one Voxelize server - a frame in one world that shows the other world live through it, with the players standing there visible and heard, that a player walks through without a loading screen. Covers placing portals on the server (Server::add_portal, PortalEnd, PortalFrame), linking, moving and removing them while it runs (AddPortal, RemovePortal), deciding who may cross (portal_guard), the Portals class on the client (prepare, update, renderFrame, the far world's setup), what the server checks on a crossing, and the observer socket behind the window. Use when adding a portal, door or gateway between worlds, when the view through one is black, stale or clipped, or when a crossing is refused or stalls.
library: "@voxelize/core"
library_version: "3.0.0"
sources:
  - packages/core/src/core/portals/index.ts
  - packages/core/src/core/portals/frame.ts
  - packages/core/src/core/portals/view.ts
  - packages/core/src/core/world/index.ts
  - server/world/portals/mod.rs
  - server/server/mod.rs
  - server/server/portals.rs
  - server/server/builder.rs
  - examples/server/worlds/portal_test/mod.rs
  - examples/client/src/portals.ts
---

# See-through portals in Voxelize

A portal is two frames, one in each of two worlds of the same server. Standing near one, the player sees the other world through it, drawn live from where they stand: walk sideways and the view shifts like a window. Players over there are drawn through it, and their voices come through it. Walking through moves the player into the other world with no loading screen.

Behind the window is a second socket of the same client. It joins the other world as an *observer*: the server sends it the chunks, peers and voices around that world's frame, and nothing else. It is never a player there: nobody sees it, it cannot edit, and it does not count toward the world's players. A second `World` on the page draws what it receives into the opening. Walking through asks the server, which moves the player's own socket over; the far world covers the screen until the world crossed into has drawn everything the far world showed of it, so the hand-back changes nothing on screen, and then it turns around to look back through the frame just used. A third socket (`keepWayBack`, on by default) watches this side of the portal the whole time, unseen; on a crossing the two trade places, the one holding the world just left becoming the window back, so neither world loads again.

The worked version is `examples/server/worlds/portal_test` (two worlds and the portal between them) and `examples/client/src/portals.ts`: run `pnpm demo` and open `?world=portal-near`. Its two server actions change the gate while it runs (open `?world=portal-near&automation` to reach `__example__` from the console): `__example__.network.action("portal-test:toggle")` removes the portal or links it again, and `__example__.network.action("portal-test:seal")` has its portal guard turn crossings away.

## Server: link two worlds

```rust
use voxelize::{PortalEnd, PortalFrame};

server.add_world(meadow)?;
server.add_world(canyon)?;
server
    .add_portal(
        "gate",
        PortalEnd::new("meadow", PortalFrame::new([0.5, 66.0, -8.0], [0.0, 1.0], 3.0, 4.0)),
        PortalEnd::new("canyon", PortalFrame::new([10.5, 80.0, 0.0], [1.0, 0.0], 3.0, 4.0)),
    )
    .expect("the gate links");
```

`PortalFrame::new(center, normal, width, height)`: an upright rectangle centred on `center`, facing the horizontal `normal` (given as `[x, z]`). The side the normal points to is the front. A portal works from both sides: a player walking into the front of one frame walks out of the front of the other, turned to match, and one walking into its back walks out of the back; looking into a frame's back shows what lies behind the other. Put the centre about where a standing player's eyes are and the bottom on the ground: the crossing is tested with the eye. Run the plane through the middle of the frame's blocks (`z + 0.5` for a frame in block row `z`) so the frame looks alike from both sides; the opening reaches 0.3 blocks past the plane, away from the eye, and is drawn only where the eye looks through it, so a thinner or offset frame still shows nothing around it.

`add_portal` refuses (with a `PortalError` that says why) an id already used, a world not added yet, both ends in one world, a frame with a zero or non-horizontal normal or no size, and two worlds whose chunk shape differs: one `World` on the client draws both in turn, so they must share chunk size, sub-chunks and height. Both worlds also share the server's block registry.

Each end leads to the world named in the other end: that is the whole of "where a portal goes".

### While the server runs

Portals change at runtime the way worlds do, by message to the server actor (`handle.server()` is its `Addr<Server>`):

```rust
use voxelize::{AddPortal, PortalEnd, PortalFrame, RemovePortal};

server.send(AddPortal {
    id: "instance-door".into(),
    a: PortalEnd::new("meadow", PortalFrame::new([0.5, 66.0, 4.0], [0.0, -1.0], 3.0, 4.0)),
    b: PortalEnd::new("instance-7", PortalFrame::new([0.5, 40.0, 0.0], [1.0, 0.0], 3.0, 4.0)),
}).await??;
server.send(RemovePortal { id: "instance-door".into() }).await??;
```

Both worlds push their new list to their players at once (`vox-builtin:portals-changed`, `{ portals }`), observers watching through a removed end are let go, and `Portals` closes a window whose portal is gone. To move a portal or send it to another world, remove it and add it again under the same id: the client tells the new end from the old one by value, not by id. `DestroyWorld` removes every portal into the world it destroys. Removing an id that is not linked fails with `PortalError::UnknownPortal`, naming the linked ids. A crossing the server already accepted still lands.

### Who may cross

The engine checks the crossing is physically sound (a player, at the frame). The game decides the rest with one guard for every portal of every world, including worlds created later:

```rust
let server = Server::new()
    .portal_guard(Arc::new(|world, client_id, portal| {
        if portal.id == "vault" && !has_vault_key(world, client_id) {
            return Err("the vault is locked".to_owned());
        }
        Ok(())
    }))
    .build();
```

It runs only for crossings the engine would let through; the error text it returns is the reason the client is told. A panicking guard refuses the crossing with the panic as the reason.

Per world, in `WorldConfig`:

- `portal_observer_radius` (chunks, default 3): how far around its frame an observer is sent chunks. The client draws the far world at this radius. For a crossing nothing changes on screen at, make it the client's own render radius: the window then shows all the world will, and the hand-back waits for exactly that much of it. Smaller is cheaper and the land past it fills in after the crossing.
- `portal_cross_tolerance` (blocks, default 1.5): how far from the frame the server still accepts a crossing, for the lag between where the client is and where the server last heard it was.

Each world lists its ends in its INIT as `portals`: `{ id, frame, targetWorld, targetFrame }`, and sends the same list again as `vox-builtin:portals-changed` whenever it changes.

## Client: `Portals`

```ts
const portals = new VOXELIZE.Portals({
  world, network, controls, camera,
  voice,                                   // optional: hear voices through it
  createWorld: () => new VOXELIZE.World({ textureUnitDimension: 8 }),
  setup: async ({ world: far, network: farNetwork }) => {
    await applyMyBlockTextures(far);       // what the main world was given
    const peers = makeFarPeers();          // one per far world; drawn only: packInfo returns nothing
    far.add(peers);
    farNetwork.register(peers);
    return { update: () => peers.update() };
  },
});
network.register(portals);                 // before joining

await network.join("meadow");
await world.initialize();
await portals.prepare();                   // while loading, drawing frames: builds, joins and draws the far worlds

// each frame, after world.update(...)
portals.update();

// draw through it, in place of world.renderFrame
composer.addPass(new ScenePass((r, target) => portals.renderFrame(r, camera, target)));
```

- What `setup` adds should make the far world look like the world itself: the same sky, block textures and fog range, and the players in it drawn as in the world (the example copies the fog uniforms each frame in its `update` hook and dresses far peers with the same function). Whatever differs changes on screen the moment a crossing hands the screen back.
- `createWorld` makes the far world: a second `World`, the same blocks, usually the game's world options. Keep it cheap (no shadows). It is drawn at the screen's resolution; `resolutionScale` below 1 draws fewer pixels at the cost of a blurred view.
- `setup` runs once for each far world (two with `keepWayBack`), after it first joins and initializes and before it is first drawn. Make what it adds there, per call: one `Peers` or mesh cannot be in two worlds' scenes. Give it what the main world was given after its own `initialize` (block textures) and whatever should be seen over there (its `Peers`, entities). A far `Peers` must not send: override `packInfo` to return nothing. Its `update` hook runs every frame the far world is shown; `positionOf` places far voices when peers keep their position somewhere other than `metadata.position`.
- `prepare()` builds the far worlds, joins the worlds on both sides of the nearest portal, and resolves once each is drawn with the land at its end, so keep drawing frames (`renderFrame`) while it runs; it warns after `handoffTimeoutMs` if none drew them. A far world first built mid-play stalls frames while its materials compile; `Portals` warns when that happens.
- A far world not shown in a frame (the window out of view, or the way back, which shows only after a crossing turns it into the window) is drawn unseen whenever its land changed (`World.meshGeneration`), so the frame that first shows it builds nothing and uploads nothing. Once its land settles it costs nothing.
- Options: `openDistance` (16) and `closeDistance` (24) blocks: the far world is joined within the first and let go past the second, so a player at the edge does not join and leave each step; `resolutionScale` (1); `handoffTimeoutMs` (10 s) bounds each half of a crossing; `keepWayBack` (true) keeps the world left loaded for the window back, at the cost of loading this side of a portal twice while near it.

What the game reads: `portals.list` (the ends in the player's world, kept current), `portals.onCross(portal)` (the server let the player through), and `portals.stats`: `framesDrawn`, `crossings`, `refusals`.

`World.leaveWorld()` is the piece both sockets use to change worlds without a reload: it lets go of every chunk, block entity and pending edit, keeps the registry and materials, and the next INIT starts it again from that world's options, clock and entities. A game can use it on its own to move a player between worlds of the same definition.

## Crossing

1. The eye's step from one frame to the next passes through the opening, from either side: `Portals` sends `vox-builtin:portal-cross` with the portal's id, and draws the far world full-screen from where the player stands.
2. The server checks the player is a player there (not an observer), the portal stands in that world, and the player is within `portal_cross_tolerance` of the frame, then asks the game's `portal_guard` if there is one. It answers `vox-builtin:portal-crossed`, or refuses with `vox-builtin:method-rejected` and a reason.
3. On the answer, the client carries the eye, the facing and the velocity through the portal, leaves the world (`leaveWorld`) and joins the other on the same socket. The server places the player at the far frame when the JOIN arrives.
4. The far world, which already shows that place, covers the screen until the main world has drawn every chunk the far world drew (within its render radius) and the chunks around the player, and the player stands on its ground (`World.groundStandIn`) until their own chunk lands, so a walk does not stop for it; then the main world draws and the window shows the frame just used: with `keepWayBack`, through the socket that has been watching the world left all along, so looking back shows it at once; without, the window's socket joins it, and it loads in view.

Refused or unanswered, the player is put back where they stepped in from and the reason is logged.

## When something is off

- **The opening is never drawn**: `portals.list` is empty (no `add_portal` for this world), the player is further than `openDistance`, or the frame is behind them. `stats.framesDrawn` counts the frames it was.
- **The view through it is untextured or empty**: `setup` did not give the far world its block textures, or `prepare` was not awaited and it is still loading.
- **Players over there are missing**: the far world has no `Peers`, or they are further from the frame than the server sends an observer.
- **The window closes by itself while the player stands at it**: the portal was removed, or moved under its id (`RemovePortal`, `DestroyWorld` of the far world); a moved one reopens onto its new far side the next frame.
- **A crossing is refused with a game's reason**: the `portal_guard` returned it.
- **A crossing is refused with "blocks away"**: the server's last word of the player's position is too far from the frame; raise `portal_cross_tolerance` or send position more often.
- **The first crossing pauses, later ones do not**: something drawn only on a crossing (an effect pass in `onCross`, say) builds its pipeline then. Draw it while loading: the example sets `composer.isWarming` until `prepare()` resolves. If `prepare()` warned that the far worlds were not drawn, the host drew no frames while it ran, and the first look back through a crossing builds the way back's world.
- **A crossing lands inside the ground or in the air**: the far frame does not stand on the ground there. Frames are placed by the server's own code; put them where the far world's surface is known.
