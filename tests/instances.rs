//! Save once, load once, fork several times. Real world actors and the
//! normal JOIN handler. No HTTP or external service is needed here.
use actix::Actor;
use std::{fs, path::PathBuf, sync::Arc, time::Duration};
use tokio::sync::mpsc;
use voxelize::*;

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("instance-{}", nanoid::nanoid!()));
        let config = WorldConfig::new()
            .saving(true)
            .save_dir(path.to_str().unwrap())
            .build();
        let mut chunks = Chunks::new(&config);
        let mut chunk = Chunk::new(
            "seed",
            0,
            0,
            &ChunkOptions {
                size: config.chunk_size,
                sub_chunks: config.sub_chunks,
                max_height: config.max_height,
            },
        );
        chunk.status = ChunkStatus::Ready;
        chunk.set_voxel(1, 1, 1, 7);
        chunks.map.insert(Vec2(0, 0), chunk);
        assert!(chunks.save(&Vec2(0, 0)));
        Self(path)
    }
    fn file(&self) -> PathBuf {
        self.0
            .join("chunks")
            .join(format!("{}.json", ChunkUtils::get_chunk_name(0, 0)))
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[test]
fn retired_instance_timers_cannot_keep_or_repopulate_a_registration() {
    let id = "timing-retirement";
    let context = WorldTimingContext::new(id);
    let retained_name = context.world_name.clone();
    let duplicate = WorldTimingContext::new(id);
    let last = context.clone();
    let in_flight = context.timer("old");
    drop(context);
    drop(duplicate);
    assert!(get_all_world_names().contains(&retained_name));
    drop(last);
    assert!(!get_all_world_names().contains(&retained_name));
    let replacement = WorldTimingContext::new(id);
    drop(in_flight);
    drop(replacement.timer("new"));
    let summary = get_timing_summary_for_world(id);
    assert!(summary.contains_key("new"));
    assert!(!summary.contains_key("old"));
    drop(replacement);
    assert!(!get_all_world_names().contains(&retained_name));
}

#[test]
fn instances_share_only_immutable_arrays_and_do_not_repair_the_source() {
    let fixture = Fixture::new();
    let server = Server::new().debug(false).build();
    let cfg = WorldConfig::new().build();
    let template = WorldTemplate::open(&fixture.0, &cfg, &server.registry).unwrap();
    let bytes = fs::read(fixture.file()).unwrap();
    let fork = || {
        let mut chunks = Chunks::new(&cfg);
        template.mount(&mut chunks).unwrap();
        assert!(chunks.folder().is_none());
        let coords = Vec2(0, 0);
        assert!(chunks.test_load(&coords));
        chunks.try_load(&coords, &server.registry).unwrap()
    };
    let mut a = fork();
    let b = fork();
    assert!(Arc::ptr_eq(&a.voxels, &b.voxels));
    a.set_voxel(1, 1, 1, 11);
    assert_eq!(a.get_voxel(1, 1, 1), 11);
    assert_eq!(b.get_voxel(1, 1, 1), 7);
    assert_eq!(fork().get_voxel(1, 1, 1), 7);
    assert_eq!(fs::read(fixture.file()).unwrap(), bytes);
    let wrong_shape = WorldConfig::new().max_height(cfg.max_height * 2).build();
    assert!(template.mount(&mut Chunks::new(&wrong_shape)).is_err());
    fs::write(fixture.file(), b"bad").unwrap();
    assert!(WorldTemplate::open(&fixture.0, &cfg, &server.registry).is_err());
    assert_eq!(fs::read(fixture.file()).unwrap(), b"bad");
}

#[test]
fn roster_transfer_capacity_and_collecting_world_resources() {
    actix::System::new().block_on(async {
        let fixture = Fixture::new();
        let mut server = Server::new()
            .debug(false)
            .max_worlds(3)
            .world_pool(PoolConfig {
                prealloc: 2,
                reset: ResetPolicy::ReuseWarm,
            })
            .build();
        let cfg = WorldConfig::new().build();
        let template = WorldTemplate::open(&fixture.0, &cfg, &server.registry).unwrap();
        server.add_world(World::new("origin", &cfg)).unwrap();
        let addr = server.start();
        let request = |name: &str, who: &str, lifetime: Arc<()>| CreateInstance {
            world: CreateWorld {
                name: name.to_string(),
                config: cfg.clone(),
                gc_policy: GcPolicy::WhenEmpty {
                    grace: Duration::from_millis(50),
                },
            },
            roster: [who.to_string()].into(),
            template: template.clone(),
            initialize: Box::new(move |world| {
                world.ecs_mut().insert(lifetime);
                assert!(world.chunks().test_load(&Vec2(0, 0)));
            }),
        };
        let lifetime = Arc::new(());
        let weak = Arc::downgrade(&lifetime);
        addr.send(request("private-a", "p1", lifetime))
            .await
            .unwrap()
            .unwrap();
        addr.send(request("private-b", "p2", Arc::new(())))
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(
            addr.send(request("private-c", "p3", Arc::new(())))
                .await
                .unwrap(),
            Err(WorldLifecycleError::CapacityReached { .. })
        ));
        let (tx, _rx) = mpsc::unbounded_channel();
        let (bulk, _bulk_rx) = mpsc::unbounded_channel();
        let (id, session) = addr
            .send(Connect {
                identity: SessionIdentity::for_client("p1"),
                sender: WsSender::new(tx, bulk),
                is_transport: false,
            })
            .await
            .unwrap();
        let join = |world: &str| {
            ClientMessage::new(
                id.clone(),
                Message::new(&MessageType::Join)
                    .json(&serde_json::json!({"world":world,"username":"one"}).to_string())
                    .build(),
                0,
                Some(session.clone()),
            )
        };
        assert_eq!(addr.send(join("origin")).await.unwrap(), None);
        assert!(addr
            .send(join("private-b"))
            .await
            .unwrap()
            .unwrap()
            .contains("roster"));
        let count = |name: &str| addr.send(DescribeWorld { name: name.into() });
        assert_eq!(count("origin").await.unwrap().unwrap().player_count, 1);
        assert_eq!(addr.send(join("private-a")).await.unwrap(), None);
        assert_eq!(count("private-a").await.unwrap().unwrap().player_count, 1);
        assert_eq!(count("origin").await.unwrap().unwrap().player_count, 0);
        assert_eq!(addr.send(join("origin")).await.unwrap(), None);
        for _ in 0..100 {
            if weak.upgrade().is_none() {
                break;
            }
            actix::clock::sleep(Duration::from_millis(20)).await;
        }
        assert!(count("private-a").await.unwrap().is_none());
        assert!(weak.upgrade().is_none(), "retained ECS");
        assert!(!get_all_world_names().iter().any(|s| s == "private-a"));
        assert!(count("private-b").await.unwrap().is_some());
        addr.send(DestroyWorld {
            name: "private-b".into(),
            force: true,
        })
        .await
        .unwrap()
        .unwrap();
        let metrics = addr.send(GetLifecycleMetrics).await.unwrap();
        assert_eq!(
            (
                metrics.created,
                metrics.destroyed,
                metrics.pooled,
                metrics.live_worlds
            ),
            (2, 2, 0, 1)
        );
    });
}

#[test]
fn guarded_admission_changes_live_and_collects_unclaimed_reservations() {
    actix::System::new().block_on(async {
        let fixture = Fixture::new();
        let mut server = Server::new().debug(false).build();
        let cfg = WorldConfig::new().build();
        let template = WorldTemplate::open(&fixture.0, &cfg, &server.registry).unwrap();
        server.add_world(World::new("origin", &cfg)).unwrap();
        let addr = server.start();
        let enabled = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let spawn = |name: &str, timeout| {
            let flag = enabled.clone();
            CreateGuardedInstance {
                world: CreateWorld {
                    name: name.into(),
                    config: cfg.clone(),
                    gc_policy: GcPolicy::WhenEmpty {
                        grace: Duration::from_millis(45),
                    },
                },
                template: template.clone(),
                first_join_timeout: timeout,
                admit: Box::new(move |id, identity| {
                    id == "player"
                        && identity.claims["valid"] == true
                        && flag.load(std::sync::atomic::Ordering::Relaxed)
                }),
                initialize: Box::new(|_| {}),
            }
        };
        addr.send(spawn("guarded", Duration::from_millis(600)))
            .await
            .unwrap()
            .unwrap();
        addr.send(spawn("unclaimed", Duration::from_millis(60)))
            .await
            .unwrap()
            .unwrap();
        let connect = |valid| {
            let (tx, rx) = mpsc::unbounded_channel();
            let (bulk, bx) = mpsc::unbounded_channel();
            (
                addr.send(Connect {
                    identity: SessionIdentity {
                        claims: serde_json::json!({"valid":valid}),
                        ..SessionIdentity::for_client("player")
                    },
                    sender: WsSender::new(tx, bulk),
                    is_transport: false,
                }),
                rx,
                bx,
            )
        };
        let (first, _rx, _bx) = connect(true);
        let (id, key) = first.await.unwrap();
        let join = |world: &str, session: &str| {
            ClientMessage::new(
                id.clone(),
                Message::new(&MessageType::Join)
                    .json(&serde_json::json!({"world":world,"username":"one"}).to_string())
                    .build(),
                0,
                Some(session.to_owned()),
            )
        };
        assert_eq!(addr.send(join("origin", &key)).await.unwrap(), None);
        assert!(addr.send(join("guarded", &key)).await.unwrap().is_some());
        enabled.store(true, std::sync::atomic::Ordering::Relaxed);
        assert_eq!(addr.send(join("guarded", &key)).await.unwrap(), None);
        let (other, _rx2, _bx2) = connect(false);
        let (_, unverified) = other.await.unwrap();
        assert!(addr
            .send(join("guarded", &unverified))
            .await
            .unwrap()
            .is_some());
        let count = |name: &str| addr.send(DescribeWorld { name: name.into() });
        actix::clock::sleep(Duration::from_millis(710)).await;
        assert!(count("unclaimed").await.unwrap().is_none());
        assert_eq!(count("guarded").await.unwrap().unwrap().player_count, 1);
        assert_eq!(addr.send(join("origin", &key)).await.unwrap(), None);
        for _ in 0..100 {
            if count("guarded").await.unwrap().is_none() {
                return;
            }
            actix::clock::sleep(Duration::from_millis(20)).await;
        }
        panic!("empty guarded instance retained");
    });
}
