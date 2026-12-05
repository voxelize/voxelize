use serde_json::Value;
use specs::Builder;

use super::*;
use crate::{
    Client, ClientFilter, Message, MessageQueues, MessageType, WorldConfig, METHOD_REJECTED_REPLY,
};

const RANGE: f32 = 32.0;

fn world(name: &str) -> World {
    World::new(
        name,
        &WorldConfig::new()
            .saving(false)
            .voice_range(Some(RANGE))
            .build(),
    )
}

/// Two worlds sharing one directory, linked by `gate`: a frame at the
/// origin of `here` facing +z, and one in `there` facing +x.
fn linked() -> (World, World) {
    let directory = PortalDirectory::default();
    let mut here = world("here");
    let mut there = world("there");
    here.share_portal_directory(&directory);
    there.share_portal_directory(&directory);
    directory.link(
        "gate",
        PortalEnd::new(
            "here",
            PortalFrame::new([0.0, 66.0, 0.0], [0.0, 1.0], 2.0, 3.0),
        ),
        PortalEnd::new(
            "there",
            PortalFrame::new([40.0, 80.0, 8.0], [1.0, 0.0], 2.0, 3.0),
        ),
    );
    (here, there)
}

fn add_member(world: &mut World, id: &str, at: [f32; 3], observes: Option<&str>) -> Entity {
    let mut builder = world
        .ecs_mut()
        .create_entity()
        .with(PositionComp(Vec3(at[0], at[1], at[2])))
        .with(DirectionComp(Vec3(0.0, 0.0, -1.0)))
        .with(ChunkRequestsComp::default())
        .with(CurrentChunkComp::default())
        .with(MetadataComp::default());
    if let Some(portal) = observes {
        builder = builder.with(ObserverComp {
            portal: portal.to_owned(),
        });
    }
    let entity = builder.build();
    let (control, _) = tokio::sync::mpsc::unbounded_channel();
    let (bulk, _) = tokio::sync::mpsc::unbounded_channel();
    world.clients_mut().insert(
        id.to_owned(),
        Client {
            id: id.to_owned(),
            entity,
            username: id.to_owned(),
            sender: WsSender::new(control, bulk),
            motion_protocol: Default::default(),
        },
    );
    entity
}

/// The method replies queued for `client_id`: each reply's name and body.
fn replies(world: &mut World, client_id: &str) -> Vec<(String, Value)> {
    world
        .write_resource::<MessageQueues>()
        .drain_prioritized()
        .into_iter()
        .filter(|(message, filter)| {
            message.r#type == MessageType::Method as i32
                && matches!(filter, ClientFilter::Direct(id) if id == client_id)
        })
        .filter_map(|(message, _)| {
            let method = message.method?;
            Some((method.name, serde_json::from_str(&method.payload).unwrap()))
        })
        .collect()
}

fn cross(world: &mut World, client_id: &str) -> (String, Value) {
    world.cross_portal(client_id, r#"{"portal":"gate"}"#);
    let mut replies = replies(world, client_id);
    assert_eq!(replies.len(), 1, "every crossing is answered once");
    replies.remove(0)
}

fn position_of(world: &World, entity: Entity) -> [f32; 3] {
    world
        .read_component::<PositionComp>()
        .get(entity)
        .unwrap()
        .0
        .to_arr()
}

#[test]
fn both_worlds_list_their_own_end_of_a_link() {
    let (here, there) = linked();
    let [near] = &here.portals()[..] else {
        panic!("one portal stands here");
    };
    let [far] = &there.portals()[..] else {
        panic!("one portal stands there");
    };
    assert_eq!(near.target_world, "there");
    assert_eq!(far.target_world, "here");
    assert_eq!(near.frame, far.target_frame);
    assert_eq!(far.frame, near.target_frame);
}

#[test]
fn a_crossing_at_the_frame_is_answered_with_the_far_pose_and_lands_there() {
    let (mut here, mut there) = linked();
    add_member(&mut here, "walker", [0.5, 66.5, 0.4], None);

    let (reply, body) = cross(&mut here, "walker");
    assert_eq!(reply, PORTAL_CROSSED_REPLY);
    assert_eq!(body["world"], "there");
    assert_eq!(body["portal"], "gate");
    // Half a block right of the near frame, 0.4 in front of it: the far
    // frame faces +x, so its right is -z and its back is -x.
    let expected = [39.6, 80.5, 8.5];
    let position: Vec<f32> = serde_json::from_value(body["position"].clone()).unwrap();
    for (got, want) in position.iter().zip(expected) {
        assert!(
            (got - want).abs() < 1e-4,
            "{position:?} is not {expected:?}"
        );
    }

    let arriving = add_member(&mut there, "walker", [0.0, 0.0, 0.0], None);
    there.place_portal_arrival("walker", arriving);
    let placed = position_of(&there, arriving);
    for (got, want) in placed.iter().zip(expected) {
        assert!((got - want).abs() < 1e-4, "{placed:?} is not {expected:?}");
    }

    let again = add_member(&mut there, "walker", [1.0, 2.0, 3.0], None);
    there.place_portal_arrival("walker", again);
    assert_eq!(
        position_of(&there, again),
        [1.0, 2.0, 3.0],
        "an arrival is taken once"
    );
}

#[test]
fn a_crossing_away_from_the_frame_is_refused_with_the_distance() {
    let (mut here, mut there) = linked();
    add_member(&mut here, "walker", [0.0, 66.0, 6.0], None);

    let (reply, body) = cross(&mut here, "walker");
    assert_eq!(reply, METHOD_REJECTED_REPLY);
    let reason = body["reason"].as_str().unwrap();
    assert!(reason.contains("6.0 blocks away"), "{reason}");

    let arriving = add_member(&mut there, "walker", [1.0, 2.0, 3.0], None);
    there.place_portal_arrival("walker", arriving);
    assert_eq!(position_of(&there, arriving), [1.0, 2.0, 3.0]);
}

#[test]
fn a_crossing_names_the_portals_when_it_names_none_that_stands_here() {
    let (mut here, _) = linked();
    add_member(&mut here, "walker", [0.0, 66.0, 0.5], None);
    here.cross_portal("walker", r#"{"portal":"door"}"#);
    let replies = replies(&mut here, "walker");
    let reason = replies[0].1["reason"].as_str().unwrap();
    assert!(
        reason.contains("\"door\"") && reason.contains("gate"),
        "{reason}"
    );
}

#[test]
fn the_guard_decides_a_crossing_the_engine_found_at_the_frame() {
    let (mut here, _) = linked();
    let asked: Arc<RwLock<Vec<(String, String)>>> = Arc::default();
    let record = Arc::clone(&asked);
    here.portal_directory()
        .set_guard(Arc::new(move |_, client_id, portal| {
            record
                .write()
                .unwrap()
                .push((client_id.to_owned(), portal.target_world.clone()));
            if client_id == "stranger" {
                return Err("the gate does not know you".to_owned());
            }
            Ok(())
        }));
    add_member(&mut here, "walker", [0.5, 66.5, 0.4], None);
    add_member(&mut here, "stranger", [0.5, 66.5, 0.4], None);
    add_member(&mut here, "far-off", [0.0, 66.0, 6.0], None);

    assert_eq!(cross(&mut here, "walker").0, PORTAL_CROSSED_REPLY);
    let (reply, body) = cross(&mut here, "stranger");
    assert_eq!(reply, METHOD_REJECTED_REPLY);
    assert_eq!(body["reason"], "the gate does not know you");
    assert_eq!(cross(&mut here, "far-off").0, METHOD_REJECTED_REPLY);

    assert_eq!(
        *asked.read().unwrap(),
        [
            ("walker".to_owned(), "there".to_owned()),
            ("stranger".to_owned(), "there".to_owned()),
        ],
        "a crossing the engine refuses never reaches the guard"
    );
}

#[test]
fn a_refresh_lets_go_of_the_observers_of_a_removed_end_and_tells_everyone_else() {
    let (_, mut there) = linked();
    add_member(&mut there, "player", [0.0, 80.0, 0.0], None);
    add_member(&mut there, "observer:walker", [40.0, 80.0, 8.0], Some("gate"));

    there.portal_directory().unlink("gate");
    there.refresh_portals(&["gate".to_owned()]);

    assert!(!there.clients().contains_key("observer:walker"));
    assert!(there.clients().contains_key("player"));
    let pushed: Vec<(String, Value)> = there
        .write_resource::<MessageQueues>()
        .drain_prioritized()
        .into_iter()
        .filter(|(_, filter)| matches!(filter, ClientFilter::All))
        .filter_map(|(message, _)| message.method)
        .map(|method| (method.name, serde_json::from_str(&method.payload).unwrap()))
        .collect();
    assert_eq!(
        pushed,
        [(PORTALS_CHANGED.to_owned(), json!({ "portals": [] }))]
    );
}

#[test]
fn an_observer_cannot_cross() {
    let (mut here, _) = linked();
    add_member(&mut here, "observer:walker", [0.0, 66.0, 0.0], Some("gate"));
    let (reply, body) = cross(&mut here, "observer:walker");
    assert_eq!(reply, METHOD_REJECTED_REPLY);
    assert!(body["reason"].as_str().unwrap().contains("observer"));
}

#[test]
fn an_observer_at_the_frame_hears_the_voices_near_it() {
    let (mut here, _) = linked();
    add_member(&mut here, "speaker", [4.0, 66.0, 4.0], None);
    add_member(&mut here, "observer:walker", [0.0, 66.0, 0.0], Some("gate"));
    for id in ["speaker", "observer:walker"] {
        here.on_voice(
            id,
            Message::new(&MessageType::Voice)
                .json(r#"{"mic":"muted"}"#)
                .build(),
        );
    }
    assert_eq!(
        here.voice_listeners_near("speaker", [4.0, 66.0, 4.0], RANGE),
        vec!["observer:walker".to_owned()]
    );
}

#[test]
fn an_observer_loads_only_the_chunks_around_its_frame() {
    let (mut here, _) = linked();
    let entity = add_member(&mut here, "observer:walker", [0.0, 66.0, 0.0], Some("gate"));
    let radius = here.config().portal_observer_radius as i32;
    let load = json!({
        "center": [50, 50],
        "direction": [0.0, 1.0],
        "chunks": [[0, 0], [radius, 0], [radius + 1, 0], [50, 50]],
    });
    here.on_load(
        "observer:walker",
        Message::new(&MessageType::Load)
            .json(&load.to_string())
            .build(),
    );

    let requests = here.read_component::<ChunkRequestsComp>();
    let requests = requests.get(entity).unwrap();
    let mut asked: Vec<[i32; 2]> = requests
        .requests
        .iter()
        .map(|coords| [coords.0, coords.1])
        .collect();
    asked.sort();
    assert_eq!(asked, vec![[0, 0], [radius, 0]]);
    assert_eq!(
        requests.center,
        Vec2(0, 0),
        "the frame is the centre, not the claim"
    );
}
