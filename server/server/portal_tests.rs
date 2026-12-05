use super::*;
use crate::world::{PortalEnd, PortalError, PortalFrame, WorldConfig, PORTALS_INIT_KEY};
use crate::{decode_message, GcPolicy, GetWorldStats};

const NEAR: &str = "near";
const FAR: &str = "far";

fn frame() -> PortalFrame {
    PortalFrame::new([0.0, 66.0, 0.0], [0.0, 1.0], 2.0, 3.0)
}

fn server_with(worlds: &[(&str, WorldConfig)]) -> Server {
    let mut server = Server::new().debug(false).build();
    for (name, config) in worlds {
        server
            .add_world(World::new(name, config))
            .expect("world should register");
    }
    server
}

fn linked_server() -> Server {
    let config = WorldConfig::new().saving(false).build();
    let mut server = server_with(&[(NEAR, config.clone()), (FAR, config)]);
    server
        .add_portal(
            "gate",
            PortalEnd::new(NEAR, frame()),
            PortalEnd::new(FAR, frame()),
        )
        .expect("the gate links");
    server
}

fn fake_socket() -> (WsSender, mpsc::UnboundedReceiver<Vec<u8>>) {
    let (control_tx, control_rx) = mpsc::unbounded_channel();
    let (bulk_tx, _) = mpsc::unbounded_channel();
    (WsSender::new(control_tx, bulk_tx), control_rx)
}

fn join(world: &str, extra: Value) -> Message {
    let mut body = json!({ "world": world, "username": "walker" });
    body.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    Message::new(&MessageType::Join)
        .json(&body.to_string())
        .build()
}

fn observe(world: &str, portal: &str) -> Message {
    join(world, json!({ "role": "observer", "portal": portal }))
}

fn request(server: &mut Server, id: &str, token: &str, data: Message) -> Option<String> {
    server.on_request(id, data, None, 0, Some(token))
}

async fn member_count(server: &Server, world: &str) -> usize {
    server
        .worlds
        .get(world)
        .unwrap()
        .send(GetWorldStats)
        .await
        .unwrap()
        .client_count
}

/// The INITs that arrived on a fake socket, as their JSON bodies.
fn inits(rx: &mut mpsc::UnboundedReceiver<Vec<u8>>) -> Vec<Value> {
    let mut inits = vec![];
    while let Ok(bytes) = rx.try_recv() {
        let message = decode_message(&bytes).or_else(|_| {
            let mut decoder = lz4_flex::frame::FrameDecoder::new(&bytes[..]);
            let mut decompressed = Vec::new();
            std::io::Read::read_to_end(&mut decoder, &mut decompressed).unwrap();
            decode_message(&decompressed)
        });
        if let Ok(message) = message {
            if message.r#type == MessageType::Init as i32 {
                inits.push(serde_json::from_str(&message.json).unwrap());
            }
        }
    }
    inits
}

#[test]
fn a_link_is_refused_with_the_reason_it_cannot_open() {
    actix::System::new().block_on(async {
        let config = WorldConfig::new().saving(false).build();
        let tall = WorldConfig::new().saving(false).max_height(512).build();
        let mut server = server_with(&[(NEAR, config.clone()), (FAR, config), ("tall", tall)]);
        let end = |world: &str| PortalEnd::new(world, frame());

        assert!(matches!(
            server.add_portal("gate", end(NEAR), end("nowhere")),
            Err(PortalError::UnknownWorld { world, .. }) if world == "nowhere"
        ));
        assert!(matches!(
            server.add_portal("gate", end(NEAR), end(NEAR)),
            Err(PortalError::SameWorld { .. })
        ));
        assert!(matches!(
            server.add_portal("gate", end(NEAR), end("tall")),
            Err(PortalError::MismatchedWorlds { .. })
        ));
        let flat = PortalEnd::new(
            FAR,
            PortalFrame::new([0.0, 66.0, 0.0], [0.0, 1.0], 0.0, 3.0),
        );
        assert!(matches!(
            server.add_portal("gate", end(NEAR), flat),
            Err(PortalError::BadFrame { world, .. }) if world == FAR
        ));

        server.add_portal("gate", end(NEAR), end(FAR)).unwrap();
        assert!(matches!(
            server.add_portal("gate", end(NEAR), end(FAR)),
            Err(PortalError::DuplicateId { .. })
        ));
    });
}

#[test]
fn an_observer_joins_beside_its_own_player_and_takes_no_players_place() {
    actix::System::new().block_on(async {
        let mut server = linked_server();
        let (player, _player_rx) = fake_socket();
        let (id, player_token) =
            server.register_session(SessionIdentity::for_client("walker"), false, player);
        assert_eq!(
            request(&mut server, &id, &player_token, join(NEAR, json!({}))),
            None
        );

        let (watcher, mut watcher_rx) = fake_socket();
        let (_, watcher_token) =
            server.register_session(SessionIdentity::for_client("walker"), false, watcher);
        assert_eq!(
            request(&mut server, &id, &watcher_token, observe(FAR, "gate")),
            None
        );

        assert_eq!(member_count(&server, FAR).await, 1);
        assert_eq!(
            server.world_player_count(FAR),
            0,
            "an observer is no player"
        );
        assert!(!server.is_in_world(&id, FAR));
        assert!(
            server.is_in_world(&id, NEAR),
            "the player stays where it is"
        );

        let inits = inits(&mut watcher_rx);
        assert_eq!(inits.len(), 1);
        assert_eq!(
            inits[0]["id"],
            id.as_str(),
            "the INIT names the player behind it"
        );
        assert_eq!(inits[0][PORTALS_INIT_KEY][0]["id"], "gate");
        assert_eq!(inits[0][PORTALS_INIT_KEY][0]["targetWorld"], NEAR);
    });
}

#[test]
fn an_observer_join_must_name_a_portal_that_stands_in_the_world() {
    actix::System::new().block_on(async {
        let mut server = linked_server();
        let (sender, _rx) = fake_socket();
        let (id, token) =
            server.register_session(SessionIdentity::for_client("walker"), false, sender);

        let unnamed = request(
            &mut server,
            &id,
            &token,
            join(FAR, json!({ "role": "observer" })),
        );
        assert!(unnamed.unwrap().contains("names no portal"));
        let unknown = request(&mut server, &id, &token, observe(FAR, "door"));
        assert!(unknown.unwrap().contains("no end of portal door"));
        assert_eq!(member_count(&server, FAR).await, 0);
    });
}

#[test]
fn an_observer_may_load_chunks_and_listen_and_nothing_else() {
    let message = |kind: MessageType| Message::new(&kind).build();
    assert!(is_observer_message(&message(MessageType::Load)));
    assert!(is_observer_message(&message(MessageType::Unload)));
    assert!(is_observer_message(&message(MessageType::Voice)));

    let mut speaking = message(MessageType::Voice);
    speaking.voices.push(Default::default());
    assert!(!is_observer_message(&speaking));
    for kind in [
        MessageType::Peer,
        MessageType::Chat,
        MessageType::Update,
        MessageType::Method,
        MessageType::Event,
    ] {
        assert!(!is_observer_message(&message(kind)), "{kind:?}");
    }
}

#[test]
fn an_observer_socket_becomes_the_player_when_it_joins_as_one() {
    actix::System::new().block_on(async {
        let mut server = linked_server();
        let (sender, mut rx) = fake_socket();
        let (id, token) =
            server.register_session(SessionIdentity::for_client("walker"), false, sender);
        assert_eq!(
            request(&mut server, &id, &token, observe(FAR, "gate")),
            None
        );
        assert_eq!(member_count(&server, FAR).await, 1);

        assert_eq!(
            request(&mut server, &id, &token, join(FAR, json!({}))),
            None
        );
        assert_eq!(member_count(&server, FAR).await, 1, "the observer made way");
        assert_eq!(server.world_player_count(FAR), 1);
        assert!(server.is_in_world(&id, FAR));
        assert_eq!(inits(&mut rx).len(), 2, "one INIT for each role");

        let leave = Message::new(&MessageType::Leave).text(FAR).build();
        assert_eq!(request(&mut server, &id, &token, leave), None);
        assert_eq!(member_count(&server, FAR).await, 0);
    });
}

#[test]
fn a_running_server_links_and_unlinks_portals_by_message() {
    actix::System::new().block_on(async {
        let addr = Server::new().debug(false).build().start();
        for name in [NEAR, FAR] {
            addr.send(CreateWorld {
                name: name.to_owned(),
                config: WorldConfig::new().saving(false).build(),
                gc_policy: GcPolicy::Never,
            })
            .await
            .unwrap()
            .expect("the world is created");
        }
        let add = || AddPortal {
            id: "gate".to_owned(),
            a: PortalEnd::new(NEAR, frame()),
            b: PortalEnd::new(FAR, frame()),
        };
        let remove = || RemovePortal {
            id: "gate".to_owned(),
        };

        assert_eq!(addr.send(add()).await.unwrap(), Ok(()));
        assert!(matches!(
            addr.send(add()).await.unwrap(),
            Err(PortalError::DuplicateId { .. })
        ));
        assert_eq!(addr.send(remove()).await.unwrap(), Ok(()));
        assert_eq!(
            addr.send(remove()).await.unwrap(),
            Err(PortalError::UnknownPortal {
                portal: "gate".to_owned(),
                linked: vec![],
            })
        );
    });
}

#[test]
fn removing_a_portal_lets_its_observers_go_and_keeps_their_sockets_open() {
    actix::System::new().block_on(async {
        let mut server = linked_server();
        let (sender, _rx) = fake_socket();
        let (id, token) =
            server.register_session(SessionIdentity::for_client("walker"), false, sender);
        assert_eq!(
            request(&mut server, &id, &token, observe(FAR, "gate")),
            None
        );
        assert_eq!(member_count(&server, FAR).await, 1);

        server.remove_portal("gate").unwrap();
        assert_eq!(member_count(&server, FAR).await, 0);

        // Until its client hears the portal is gone, the socket goes on
        // asking for chunks; an error here would close it.
        let load = Message::new(&MessageType::Load).json("{}").build();
        assert_eq!(request(&mut server, &id, &token, load), None);
        let leave = Message::new(&MessageType::Leave).text(FAR).build();
        assert_eq!(request(&mut server, &id, &token, leave), None);

        server
            .add_portal(
                "gate",
                PortalEnd::new(NEAR, frame()),
                PortalEnd::new(FAR, frame()),
            )
            .unwrap();
        assert_eq!(
            request(&mut server, &id, &token, observe(FAR, "gate")),
            None
        );
        assert_eq!(member_count(&server, FAR).await, 1);
    });
}

#[test]
fn a_portal_moved_under_its_own_id_lets_go_of_who_watched_the_old_frame() {
    actix::System::new().block_on(async {
        let mut server = linked_server();
        let (sender, _rx) = fake_socket();
        let (id, token) =
            server.register_session(SessionIdentity::for_client("walker"), false, sender);
        request(&mut server, &id, &token, observe(FAR, "gate"));
        assert_eq!(member_count(&server, FAR).await, 1);

        server.remove_portal("gate").unwrap();
        let moved = PortalFrame::new([20.0, 70.0, 0.0], [1.0, 0.0], 2.0, 3.0);
        server
            .add_portal(
                "gate",
                PortalEnd::new(NEAR, frame()),
                PortalEnd::new(FAR, moved),
            )
            .unwrap();
        assert_eq!(member_count(&server, FAR).await, 0);
    });
}

#[test]
fn destroying_a_world_removes_the_portals_into_it() {
    actix::System::new().block_on(async {
        let addr = Server::new().debug(false).build().start();
        for name in [NEAR, FAR] {
            addr.send(CreateWorld {
                name: name.to_owned(),
                config: WorldConfig::new().saving(false).build(),
                gc_policy: GcPolicy::Never,
            })
            .await
            .unwrap()
            .expect("the world is created");
        }
        addr.send(AddPortal {
            id: "gate".to_owned(),
            a: PortalEnd::new(NEAR, frame()),
            b: PortalEnd::new(FAR, frame()),
        })
        .await
        .unwrap()
        .expect("the gate links");

        addr.send(DestroyWorld {
            name: FAR.to_owned(),
            force: true,
        })
        .await
        .unwrap()
        .expect("the far world is destroyed");

        assert!(matches!(
            addr.send(RemovePortal {
                id: "gate".to_owned()
            })
            .await
            .unwrap(),
            Err(PortalError::UnknownPortal { .. })
        ));
    });
}

#[test]
fn a_disconnected_observer_leaves_the_world_it_watched() {
    actix::System::new().block_on(async {
        let mut server = linked_server();
        let (sender, _rx) = fake_socket();
        let (id, token) =
            server.register_session(SessionIdentity::for_client("walker"), false, sender);
        assert_eq!(
            request(&mut server, &id, &token, observe(FAR, "gate")),
            None
        );
        assert_eq!(member_count(&server, FAR).await, 1);

        server.unregister_session(&id, &token);
        assert_eq!(member_count(&server, FAR).await, 0);
    });
}
