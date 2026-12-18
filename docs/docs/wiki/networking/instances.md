---
sidebar_position: 6
---

# Private world instances

Use `CreateInstance` to give a group of connected players a fresh copy of saved terrain.

## Open the source once

The directory contains a `chunks` folder. Pass the same registry, chunk size, height, subdivisions and bounds you used to save the terrain.

```rust title="Load the terrain before starting the server"
use voxelize::{Server, WorldConfig, WorldTemplate};

fn terrain(server: &Server, config: &WorldConfig) -> std::io::Result<WorldTemplate> {
    WorldTemplate::open("maps/course", config, &server.registry)
}
```

An invalid chunk fails the load and leaves the file untouched. Iterate over `template.chunks()` to locate landmarks before creating any worlds. The snapshot contains terrain. Supply resident entities, methods and systems in the initializer. Missing coordinates use the instance's own generation pipeline.

## Reserve a world for two players

Pass the server's client IDs from two authenticated connections. Choose a fresh name for each run. The server rejects an empty roster, a roster over the configured client limit or a world with saving enabled.

```rust title="Create a private session and release it"
use actix::Addr;
use std::{error::Error, time::Duration};
use voxelize::{
    CreateInstance, CreateWorld, DestroyWorld, GcPolicy, Server,
    WorldConfig, WorldHandle, WorldTemplate,
};

async fn reserve(
    server: &Addr<Server>,
    template: &WorldTemplate,
    config: WorldConfig,
    name: String,
    ids: [String; 2],
) -> Result<WorldHandle, Box<dyn Error>> {
    let world = CreateWorld {
        name,
        config,
        gc_policy: GcPolicy::WhenEmpty { grace: Duration::from_secs(15) },
    };
    Ok(server.send(CreateInstance {
        world,
        template: template.clone(),
        roster: ids.clone().into(),
        initialize: Box::new(move |world| {
            world.ecs_mut().insert(ids);
        }),
    }).await??)
}

async fn retire(server: &Addr<Server>, name: String) -> Result<(), Box<dyn Error>> {
    server.send(DestroyWorld { name, force: true }).await??;
    Ok(())
}
```

The initializer runs before the server accepts joins. Each instance has its own entities, resources and queues. Voxel arrays share storage until the first edit. A write copies the affected array and stays in that instance.

## Transfer and cleanup

Send the instance name to admitted clients only after creation succeeds. A client issues its usual JOIN for that name. The server checks admission before leaving the previous world, so a refused join keeps the player where they were.

Set `ServerBuilder::max_worlds` to cap all worlds together. On `CapacityReached`, keep the group waiting. Use a startup deadline for groups that never arrive. The empty-world grace timer starts only after the last occupant leaves and stops on reentry.

At the end, return players to their destination before calling `retire`. Forced teardown removes the name immediately and queues resource disposal behind any in-flight tick. Release your own handles, too.

See `tests/instances.rs` for the full actor example with joins, admission failure, capacity, automatic collection and forced teardown. The [dispatcher guide](./custom-dispatcher.md) covers system setup.

## Accept new members after creation

Use `CreateGuardedInstance` when the guest list can change. The predicate runs on the server with the socket's verified identity before each transfer. Keep it fast and free of I/O.

```rust title="Accept authenticated guests from a live list"
use std::{collections::HashSet, sync::{Arc, RwLock}, time::Duration};
use voxelize::{CreateGuardedInstance, CreateWorld, GcPolicy, WorldConfig, WorldTemplate};

fn request(name: String, config: WorldConfig, template: WorldTemplate,
           guests: Arc<RwLock<HashSet<String>>>) -> CreateGuardedInstance {
    CreateGuardedInstance {
        world: CreateWorld {
            name, config,
            gc_policy: GcPolicy::WhenEmpty { grace: Duration::from_secs(20) },
        },
        template,
        first_join_timeout: Duration::from_secs(90),
        admit: Box::new(move |id, session| session.claims["valid"] == true
            && guests.read().is_ok_and(|ids| ids.contains(id))),
        initialize: Box::new(|_| {}),
    }
}
```

Set the capacity in the world config. Grant membership only after verifying the invitation. Removing someone from the list denies future joins. A connected user keeps their seat until they leave. The first join cancels the startup deadline. After that, the normal empty-world timer handles cleanup.
