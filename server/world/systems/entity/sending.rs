use hashbrown::{HashMap, HashSet};
use specs::{Entities, Join, LendJoin, ReadExpect, ReadStorage, System, WriteExpect, WriteStorage};

use crate::{
    classify_interest, motion_max_age_for, perf, world::system_profiler::WorldTimingContext,
    BackgroundEntitiesSaver, Bookkeeping, ChunkInterests, ClientFilter, Clients, DirectionComp,
    DoNotPersistComp, ETypeComp, EntityFlag, EntityIDs, EntityOperation, EntityProtocol, IDComp,
    InteractorComp, InterestTransition, KdTree, Message, MessageQueues, MessageType, MetadataComp,
    MotionSample, OnRequestMetadataClients, Physics, PositionComp, QuantizedMotion,
    ReplicatedStateBuffer, RigidBodyComp, Stats, TargetComp, Vec3, VoxelComp, WorldConfig,
    METADATA_MAX_AGE_MS,
};

const BLOCK_ENTITY_PREFIX: &str = "block::";

#[derive(Default)]
pub struct EntitiesSendingSystem;

/// Per-client output of one tick: lifecycle transitions (reliable events)
/// plus counters for the state staged into the latest-wins buffer.
#[derive(Default)]
struct ClientUpdates {
    lifecycle: Vec<EntityProtocol>,
    staged_count: usize,
    staged_bytes: usize,
}

impl<'a> System<'a> for EntitiesSendingSystem {
    type SystemData = (
        Entities<'a>,
        ReadExpect<'a, BackgroundEntitiesSaver>,
        ReadExpect<'a, KdTree>,
        ReadExpect<'a, Clients>,
        ReadExpect<'a, OnRequestMetadataClients>,
        (ReadExpect<'a, WorldConfig>, ReadExpect<'a, ChunkInterests>),
        ReadExpect<'a, WorldTimingContext>,
        ReadExpect<'a, Stats>,
        WriteExpect<'a, MessageQueues>,
        WriteExpect<'a, ReplicatedStateBuffer>,
        WriteExpect<'a, Bookkeeping>,
        WriteExpect<'a, Physics>,
        WriteExpect<'a, EntityIDs>,
        ReadStorage<'a, EntityFlag>,
        ReadStorage<'a, IDComp>,
        ReadStorage<'a, ETypeComp>,
        ReadStorage<'a, InteractorComp>,
        ReadStorage<'a, DoNotPersistComp>,
        ReadStorage<'a, PositionComp>,
        ReadStorage<'a, DirectionComp>,
        ReadStorage<'a, RigidBodyComp>,
        ReadStorage<'a, TargetComp>,
        ReadStorage<'a, VoxelComp>,
        WriteStorage<'a, MetadataComp>,
    );

    fn run(&mut self, data: Self::SystemData) {
        let (
            entities,
            bg_saver,
            kdtree,
            clients,
            on_request_clients,
            (config, chunk_interests),
            timing,
            stats,
            mut queue,
            mut replicated_state,
            mut bookkeeping,
            mut physics,
            mut entity_ids,
            flags,
            ids,
            etypes,
            interactors,
            do_not_persist,
            positions,
            directions,
            rigid_bodies,
            targets,
            voxels,
            mut metadatas,
        ) = data;

        let visible_radius = config.entity_visible_radius;
        let release_radius = config.entity_release_radius;
        let keep_alive_interval = config.entity_keep_alive_interval;
        let motion_max_age_ms = config.entity_motion_max_age_ms;
        // Use the monotonic dispatch counter (not the game tick) so keep-alive
        // cadence and outbound tick stamps keep advancing even in frozen-time
        // worlds where `stats.tick` never moves.
        let tick = stats.dispatch_count();
        let now_ms = stats.elapsed().as_millis() as u64;

        let mut new_entity_handlers = HashMap::new();

        for (ent, interactor) in (&entities, &interactors).join() {
            new_entity_handlers.insert(
                ent,
                (
                    interactor.collider_handle().clone(),
                    interactor.body_handle().clone(),
                ),
            );
        }

        // Borrow current IDs for the deletion pass. Last tick's records
        // already form the exact index we need to identify new entities.
        let updated_ids: HashSet<&String> = (&ids, &entities, &flags)
            .join()
            .map(|(id, _, _)| &id.0)
            .collect();

        let old_entities = std::mem::take(&mut bookkeeping.entities);
        let old_motion = std::mem::take(&mut bookkeeping.motion);

        let old_entity_handlers = std::mem::take(&mut physics.entity_to_handlers);

        let mut deleted_entities: Vec<(String, String, String)> = Vec::new();

        for (id, (etype, ent, metadata, persisted)) in old_entities.iter() {
            if updated_ids.contains(id) {
                continue;
            }

            if *persisted {
                bg_saver.remove(id);
            }
            entity_ids.remove(id);

            if let Some((collider_handle, body_handle)) = old_entity_handlers.get(ent) {
                physics.unregister(body_handle, collider_handle);
            }

            deleted_entities.push((id.clone(), etype.clone(), metadata.to_string()));
        }

        physics.entity_to_handlers = new_entity_handlers;

        let mut new_bookkeeping_records = HashMap::with_capacity(updated_ids.len());
        let mut new_motion: HashMap<String, QuantizedMotion> = HashMap::new();
        let mut entity_positions: HashMap<&str, Vec3<f32>> = HashMap::new();
        // Legacy trigger for block entities: full-map change (or first sight).
        let mut changed_blocks: HashSet<&str> = HashSet::new();
        // Borrow subscription sets once per visible block during the existing
        // snapshot pass. No all-blocks scan per client and no copied sets.
        let mut scoped_blocks = HashMap::new();
        // Motion lane: entity id -> encoded motion.v1 payload, present when
        // the QUANTIZED motion changed — sub-resolution jitter stages nothing.
        let mut changed_motion: HashMap<&str, Vec<u8>> = HashMap::new();
        // Metadata lane: entity id -> non-motion JSON, present when it changed.
        let mut changed_non_motion: HashMap<&str, String> = HashMap::new();
        // The same lane with the world's on-request keys, for the clients
        // that asked for them; built only while one has.
        let on_request_keys = &config.on_request_metadata_keys;
        let is_on_request_wanted = !on_request_clients.0.is_empty();
        let mut changed_requested_non_motion: HashMap<&str, String> = HashMap::new();

        for (
            ent,
            id,
            metadata,
            etype,
            _,
            do_not_persist,
            position,
            direction,
            rigid_body,
            target,
            voxel,
        ) in (
            &entities,
            &ids,
            &mut metadatas,
            &etypes,
            &flags,
            do_not_persist.maybe(),
            positions.maybe(),
            directions.maybe(),
            rigid_bodies.maybe(),
            targets.maybe(),
            voxels.maybe(),
        )
            .join()
        {
            if metadata.is_empty() {
                continue;
            }

            let persisted = do_not_persist.is_none();

            let is_new = !old_entities.contains_key(&id.0);
            if etype.0.starts_with(BLOCK_ENTITY_PREFIX) {
                // Both protocols send a block's full snapshot at distance
                // zero. Avoid a duplicate non-motion payload and position.
                if config.chunk_scoped_block_entities {
                    if let Some(subscribers) =
                        chunk_interests.block_subscribers(metadata, config.chunk_size)
                    {
                        scoped_blocks.insert(id.0.as_str(), subscribers);
                    }
                }
                let (json, changed) = metadata.full_snapshot();
                if is_new || changed {
                    changed_blocks.insert(id.0.as_str());
                }
                new_bookkeeping_records
                    .insert(id.0.clone(), (etype.0.clone(), ent, json, persisted));
                continue;
            }

            let pos = position
                .map(|p| p.0.clone())
                .or_else(|| voxel.map(|v| Vec3(v.0 .0 as f32, v.0 .1 as f32, v.0 .2 as f32)))
                .unwrap_or(Vec3(0.0, 0.0, 0.0));
            entity_positions.insert(id.0.as_str(), pos);
            if let Some(position) = position {
                let sample = MotionSample {
                    position: [position.0 .0, position.0 .1, position.0 .2],
                    direction: direction.map(|d| [d.0 .0, d.0 .1, d.0 .2]),
                    rigid_body: rigid_body.map(|r| (r.0.in_fluid, r.0.ratio_in_fluid)),
                    target: target.and_then(|t| t.position.as_ref().map(|p| [p.0, p.1, p.2])),
                };
                let quantized = QuantizedMotion::from_sample(&sample);
                let is_motion_changed = old_motion.get(&id.0) != Some(&quantized);
                if is_motion_changed && !is_new {
                    changed_motion.insert(id.0.as_str(), quantized.encode());
                }
                new_motion.insert(id.0.clone(), quantized);
            }
            let snapshot = metadata.snapshot_for_replication(on_request_keys, is_on_request_wanted);

            if !is_new {
                if let Some(non_motion) = snapshot.updated_non_motion_json {
                    changed_non_motion.insert(id.0.as_str(), non_motion);
                }
                if let Some(requested) = snapshot.updated_requested_non_motion_json {
                    changed_requested_non_motion.insert(id.0.as_str(), requested);
                }
            }

            new_bookkeeping_records.insert(
                id.0.to_owned(),
                (etype.0.to_owned(), ent, snapshot.full_json, persisted),
            );
        }

        let mut client_updates: HashMap<String, ClientUpdates> = HashMap::new();

        for (id, etype, metadata) in &deleted_entities {
            for client_id in clients.keys() {
                if bookkeeping.interests.untrack(client_id, id) {
                    client_updates
                        .entry(client_id.clone())
                        .or_default()
                        .lifecycle
                        .push(EntityProtocol {
                            operation: EntityOperation::Delete,
                            id: id.clone(),
                            r#type: etype.clone(),
                            metadata: Some(metadata.clone()),
                            motion: None,
                        });
                }
            }
        }

        for (client_id, client) in clients.iter() {
            let client_pos = match positions.get(client.entity) {
                Some(p) => p.0.clone(),
                None => continue,
            };

            let is_compact = client.motion_protocol.is_compact();
            // A client that asked for the on-request keys reads the lane that
            // carries them (the same lane when the world names none).
            let non_motion_lane = if is_on_request_wanted
                && !on_request_keys.is_empty()
                && on_request_clients.0.contains(client_id)
            {
                &changed_requested_non_motion
            } else {
                &changed_non_motion
            };
            let updates = client_updates.entry(client_id.clone()).or_default();

            if let Some(tracked) = bookkeeping.interests.tracked_mut(client_id) {
                tracked.retain(|entity_id, last_sent_tick| {
                    let record = new_bookkeeping_records.get(entity_id);
                    if config.chunk_scoped_block_entities {
                        // Block ledgers release by voxel on DELETE. This goes
                        // only to the departing client and never enters the
                        // authoritative despawn path above.
                        if let Some((etype, entity, json, _)) = record
                            .or_else(|| old_entities.get(entity_id))
                            .filter(|(etype, ..)| etype.starts_with(BLOCK_ENTITY_PREFIX))
                        {
                            if !scoped_blocks
                                .get(entity_id.as_str())
                                .is_some_and(|subscribers| subscribers.contains(client_id))
                            {
                                // Avoid shipping the block's payload again.
                                // Metadata-only entities can instead release
                                // with their last complete snapshot.
                                let address = match voxels.get(*entity) {
                                    Some(VoxelComp(Vec3(x, y, z))) => {
                                        format!(r#"{{"voxel":[{x},{y},{z}]}}"#)
                                    }
                                    None => old_entities
                                        .get(entity_id)
                                        .map(|(_, _, previous, _)| previous)
                                        .unwrap_or(json)
                                        .to_string(),
                                };
                                updates.lifecycle.push(EntityProtocol {
                                    operation: EntityOperation::Delete,
                                    id: entity_id.clone(),
                                    r#type: etype.clone(),
                                    metadata: Some(address),
                                    motion: None,
                                });
                                return false;
                            }
                        }
                    }
                    let Some((etype, _, json_str, _)) = record else {
                        // Despawned ids were already untracked and notified, so
                        // a missing record means the entity has no streamable
                        // state left; release it on the client as well.
                        let old_etype = old_entities
                            .get(entity_id)
                            .map(|(etype, ..)| etype.clone())
                            .unwrap_or_default();
                        updates.lifecycle.push(EntityProtocol {
                            operation: EntityOperation::OutOfRange,
                            id: entity_id.clone(),
                            r#type: old_etype,
                            metadata: None,
                            motion: None,
                        });
                        return false;
                    };

                    // Distance zero gives these rare updates flush priority.
                    if etype.starts_with(BLOCK_ENTITY_PREFIX) {
                        if changed_blocks.contains(entity_id.as_str()) {
                            replicated_state.stage_metadata(
                                client_id,
                                entity_id,
                                etype,
                                json_str.to_string(),
                                false,
                                0.0,
                                now_ms,
                                METADATA_MAX_AGE_MS,
                            );
                            updates.staged_count += 1;
                            updates.staged_bytes += json_str.len();
                            *last_sent_tick = tick;
                        }
                        return true;
                    }

                    let distance_sq = entity_positions
                        .get(entity_id.as_str())
                        .map(|entity_pos| {
                            let dx = entity_pos.0 - client_pos.0;
                            let dy = entity_pos.1 - client_pos.1;
                            let dz = entity_pos.2 - client_pos.2;
                            dx * dx + dy * dy + dz * dz
                        })
                        .unwrap_or(f32::INFINITY);

                    match classify_interest(true, distance_sq, visible_radius, release_radius) {
                        InterestTransition::Leave => {
                            updates.lifecycle.push(EntityProtocol {
                                operation: EntityOperation::OutOfRange,
                                id: entity_id.clone(),
                                r#type: etype.clone(),
                                metadata: None,
                                motion: None,
                            });
                            false
                        }
                        _ => {
                            let motion = changed_motion.get(entity_id.as_str());
                            let is_motion_fresh = motion.is_some();
                            let max_age_ms =
                                motion_max_age_for(motion_max_age_ms, distance_sq, visible_radius);
                            let mut is_staged = false;

                            if is_compact {
                                if let Some(payload) = motion {
                                    replicated_state.stage_motion(
                                        client_id,
                                        entity_id,
                                        etype,
                                        payload.clone(),
                                        distance_sq,
                                        now_ms,
                                        max_age_ms,
                                    );
                                    updates.staged_count += 1;
                                    updates.staged_bytes += payload.len();
                                    is_staged = true;
                                }
                                if let Some(non_motion) = non_motion_lane.get(entity_id.as_str()) {
                                    replicated_state.stage_metadata(
                                        client_id,
                                        entity_id,
                                        etype,
                                        non_motion.clone(),
                                        false,
                                        distance_sq,
                                        now_ms,
                                        METADATA_MAX_AGE_MS,
                                    );
                                    updates.staged_count += 1;
                                    updates.staged_bytes += non_motion.len();
                                    is_staged = true;
                                }
                            } else if is_motion_fresh
                                || non_motion_lane.contains_key(entity_id.as_str())
                            {
                                // Legacy clients receive the full metadata
                                // map exactly as before the compact path
                                // existed, but scheduled with motion-lane
                                // urgency whenever the entity actually moved
                                // — same freshness, fatter encoding.
                                replicated_state.stage_metadata(
                                    client_id,
                                    entity_id,
                                    etype,
                                    json_str.to_string(),
                                    is_motion_fresh,
                                    distance_sq,
                                    now_ms,
                                    if is_motion_fresh {
                                        max_age_ms
                                    } else {
                                        METADATA_MAX_AGE_MS
                                    },
                                );
                                updates.staged_count += 1;
                                updates.staged_bytes += json_str.len();
                                is_staged = true;
                            }

                            if is_staged {
                                *last_sent_tick = tick;
                            } else if tick.saturating_sub(*last_sent_tick) >= keep_alive_interval {
                                replicated_state.stage_keep_alive(
                                    client_id,
                                    entity_id,
                                    etype,
                                    distance_sq,
                                    now_ms,
                                );
                                updates.staged_count += 1;
                                *last_sent_tick = tick;
                            }
                            true
                        }
                    }
                });
            }

            for (_, ent) in kdtree.entities_within_radius(&client_pos, visible_radius) {
                let Some(id) = ids.get(*ent) else {
                    continue;
                };

                if bookkeeping.interests.is_tracked(client_id, &id.0) {
                    continue;
                }

                let Some((etype, _, json_str, _)) = new_bookkeeping_records.get(&id.0) else {
                    continue;
                };

                if etype.starts_with(BLOCK_ENTITY_PREFIX) {
                    continue;
                }

                client_updates
                    .entry(client_id.clone())
                    .or_default()
                    .lifecycle
                    .push(EntityProtocol {
                        operation: EntityOperation::Create,
                        id: id.0.clone(),
                        r#type: etype.clone(),
                        metadata: Some(json_str.to_string()),
                        motion: None,
                    });

                bookkeeping.interests.track(client_id, &id.0, tick);
            }
        }

        let mut announce = |client_id: &String, entity_id: &str, etype: &str, json: &str| {
            if bookkeeping.interests.is_tracked(client_id, entity_id) {
                return;
            }
            client_updates
                .entry(client_id.clone())
                .or_default()
                .lifecycle
                .push(EntityProtocol {
                    operation: EntityOperation::Create,
                    id: entity_id.to_owned(),
                    r#type: etype.to_owned(),
                    metadata: Some(json.to_owned()),
                    motion: None,
                });
            bookkeeping.interests.track(client_id, entity_id, tick);
        };
        if config.chunk_scoped_block_entities {
            // A client can enter an unchanged block's chunk at any time.
            for (entity_id, subscribers) in scoped_blocks {
                let (etype, _, json, _) = &new_bookkeeping_records[entity_id];
                for client_id in subscribers {
                    if clients.contains_key(client_id) {
                        announce(client_id, entity_id, etype, json);
                    }
                }
            }
        } else {
            // Global block entities stream to everyone at first sight.
            for entity_id in changed_blocks {
                let (etype, _, json, _) = &new_bookkeeping_records[entity_id];
                for client_id in clients.keys() {
                    announce(client_id, entity_id, etype, json);
                }
            }
        }

        bookkeeping.entities = new_bookkeeping_records;
        bookkeeping.motion = new_motion;

        // Channel routing (see `world::replication`): lifecycle transitions
        // (CREATE / DELETE / OUT_OF_RANGE) are reliable EVENTS a client must
        // never miss — they go through the FIFO message queue. Motion and
        // metadata UPDATEs are latest-wins STATE — they were staged above
        // into the per-client, per-entity slot buffer, where a newer value
        // overwrites an undelivered older one, and the broadcast system
        // flushes them earliest-deadline-first under a dynamic budget.
        for (client_id, updates) in client_updates {
            let ClientUpdates {
                lifecycle,
                staged_count,
                staged_bytes,
            } = updates;

            if !lifecycle.is_empty() {
                for update in &lifecycle {
                    // A pending state slot staged before this transition must
                    // never be flushed after it (it would resurrect an entity
                    // the client just released or deleted).
                    replicated_state.clear_entity(&client_id, &update.id);
                }

                let mut message = Message::new(&MessageType::Entity)
                    .entities(&lifecycle)
                    .tick(tick);
                if perf::is_enabled() {
                    let trace_id =
                        log_lifecycle_batch_queue(&timing.world_name, tick, &client_id, &lifecycle);
                    message = message
                        .json(&serde_json::json!({ "townPerfTraceId": trace_id }).to_string());
                }
                queue.push((message.build(), ClientFilter::Direct(client_id.clone())));
            }

            if staged_count > 0 && perf::is_enabled() {
                let trace_id = log_state_batch_queue(
                    &timing.world_name,
                    tick,
                    &client_id,
                    staged_count,
                    staged_bytes,
                );
                replicated_state.note_trace_id(&client_id, trace_id);
            }
        }
    }
}

/// The server half of the lifecycle ledger: one event per reliable entity
/// lifecycle batch queued for a client, with per-operation counts and the
/// first affected entity id, correlatable with the client's
/// `entity_lifecycle_apply` events through the trace id.
fn log_lifecycle_batch_queue(
    world_name: &str,
    tick: u64,
    client_id: &str,
    lifecycle: &[EntityProtocol],
) -> String {
    let trace_id = perf::next_trace_id("entity");
    let count_of = |operation: EntityOperation| {
        lifecycle
            .iter()
            .filter(|update| update.operation == operation)
            .count()
    };
    perf::log(
        "entity_batch_queue",
        world_name,
        serde_json::json!({
            "traceId": trace_id,
            "kind": "lifecycle",
            "tick": tick,
            "clientId": client_id,
            "itemCount": lifecycle.len(),
            "createCount": count_of(EntityOperation::Create),
            "deleteCount": count_of(EntityOperation::Delete),
            "outOfRangeCount": count_of(EntityOperation::OutOfRange),
            "firstEntityId": lifecycle.first().map(|update| update.id.as_str()),
            "metadataBytes": lifecycle
                .iter()
                .map(|update| update.metadata.as_ref().map_or(0, String::len))
                .sum::<usize>(),
        }),
    );
    trace_id
}

fn log_state_batch_queue(
    world_name: &str,
    tick: u64,
    client_id: &str,
    item_count: usize,
    payload_bytes: usize,
) -> String {
    let trace_id = perf::next_trace_id("entity");
    perf::log(
        "entity_batch_queue",
        world_name,
        serde_json::json!({
            "traceId": trace_id,
            "kind": "state",
            "tick": tick,
            "clientId": client_id,
            "itemCount": item_count,
            "metadataBytes": payload_bytes,
        }),
    );
    trace_id
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{decode_motion, Client, MotionProtocol, WorldConfig, WsSender};
    use serde_json::json;
    use specs::{Builder, Entity, RunNow, World, WorldExt};

    const CLIENT_ID: &str = "client";

    fn make_world_with_protocol(entity_count: usize, motion_protocol: MotionProtocol) -> World {
        // A motion max age far beyond test runtime keeps deadline forcing
        // out of these system-level tests; the wall-clock SLA behavior is
        // covered with a simulated clock in replication::tests.
        let config = WorldConfig::new().entity_motion_max_age_ms(600_000).build();
        make_world_custom(entity_count, motion_protocol, config)
    }

    fn make_world_custom(
        entity_count: usize,
        motion_protocol: MotionProtocol,
        config: WorldConfig,
    ) -> World {
        let mut world = World::new();

        world.register::<EntityFlag>();
        world.register::<IDComp>();
        world.register::<ETypeComp>();
        world.register::<InteractorComp>();
        world.register::<DoNotPersistComp>();
        world.register::<PositionComp>();
        world.register::<DirectionComp>();
        world.register::<RigidBodyComp>();
        world.register::<TargetComp>();
        world.register::<VoxelComp>();
        world.register::<MetadataComp>();

        world.insert(BackgroundEntitiesSaver::new(&config));
        world.insert(WorldTimingContext::new("test"));
        world.insert(Stats::new(false, "", 0.0));
        world.insert(MessageQueues::new());
        world.insert(ReplicatedStateBuffer::new());
        world.insert(Bookkeeping::new());
        world.insert(ChunkInterests::new());
        world.insert(Physics::new());
        world.insert(EntityIDs::new());
        world.insert(config);

        let client_entity = world
            .create_entity()
            .with(PositionComp::new(0.0, 0.0, 0.0))
            .build();

        let (control, _control_rx) = tokio::sync::mpsc::unbounded_channel();
        let (bulk, _bulk_rx) = tokio::sync::mpsc::unbounded_channel();
        let mut clients = Clients::new();
        clients.insert(
            CLIENT_ID.to_owned(),
            Client {
                id: CLIENT_ID.to_owned(),
                username: CLIENT_ID.to_owned(),
                entity: client_entity,
                sender: WsSender::new(control, bulk),
                motion_protocol,
            },
        );
        world.insert(clients);
        world.insert(OnRequestMetadataClients::default());

        let mut kdtree = KdTree::new();
        for i in 0..entity_count {
            let position = Vec3(i as f32 + 1.0, 0.0, 0.0);
            let mut metadata = MetadataComp::new();
            metadata.set_value("position", json!([position.0, position.1, position.2]));

            let entity = world
                .create_entity()
                .with(EntityFlag)
                .with(IDComp::new(&format!("bot-{}", i)))
                .with(ETypeComp::new("bot", false))
                .with(PositionComp::new(position.0, position.1, position.2))
                .with(metadata)
                .build();
            kdtree.add_entity(entity, position);
        }
        world.insert(kdtree);
        world.maintain();

        world
    }

    fn make_world(entity_count: usize) -> World {
        make_world_with_protocol(entity_count, MotionProtocol::LegacyJson)
    }

    fn run_tick(world: &mut World, tick: u64) {
        {
            let mut stats = world.write_resource::<Stats>();
            stats.tick = tick;
            stats.dispatch_count = tick;
        }
        EntitiesSendingSystem::default().run_now(world);
    }

    fn drain_queued_entity_ops(world: &World) -> Vec<EntityProtocol> {
        let mut queues = world.write_resource::<MessageQueues>();
        queues
            .drain_prioritized()
            .into_iter()
            .flat_map(|(message, _)| message.entities)
            .map(|entity| EntityProtocol {
                operation: EntityOperation::try_from(entity.operation).unwrap(),
                id: entity.id,
                r#type: entity.r#type,
                metadata: if entity.metadata.is_empty() {
                    None
                } else {
                    Some(entity.metadata)
                },
                motion: entity.motion,
            })
            .collect()
    }

    fn drain_state(world: &World) -> Vec<EntityProtocol> {
        let mut buffer = world.write_resource::<ReplicatedStateBuffer>();
        buffer
            .drain_client(CLIENT_ID, u64::MAX / 2, usize::MAX)
            .map(|flush| flush.entities)
            .unwrap_or_default()
    }

    mod chunk_scoped_block_entities {
        use super::*;
        use crate::{Registry, Vec2};

        const CHUNK: Vec2<i32> = Vec2(-1, 2);

        fn marker(world: &mut World) -> Entity {
            let address = VoxelComp::new(-1, 5, 32);
            let mut metadata = MetadataComp::new();
            metadata.set("voxel", &address);
            metadata.set_value("json", json!({"value": 1}));
            world
                .create_entity()
                .with(EntityFlag)
                .with(IDComp::new("marker"))
                .with(ETypeComp::new("block::marker", true))
                .with(address)
                .with(metadata)
                .build()
        }

        fn scoped() -> World {
            let config = WorldConfig::new()
                .chunk_size(16)
                .chunk_scoped_block_entities(true)
                .build();
            make_world_custom(0, MotionProtocol::LegacyJson, config)
        }

        /// Compare two builds on the same machine. One client has left
        /// the area. The records are still authoritative on the server.
        #[test]
        #[ignore = "local timing comparison"]
        fn retained_block_tick() {
            use crate::{CollidersComp, EntitiesMetaSystem, JsonComp};
            use std::time::Instant;

            let mut world = scoped();
            world.register::<CollidersComp>();
            world.register::<JsonComp>();
            let payload = json!({"data": "a".repeat(512)}).to_string();
            for i in 0..2048 {
                world
                    .create_entity()
                    .with(EntityFlag)
                    .with(IDComp::new(&format!("record-{i}")))
                    .with(ETypeComp::new("block::record", true))
                    .with(VoxelComp::new(i * 16, 5, -1))
                    .with(JsonComp::new(&payload))
                    .with(MetadataComp::new())
                    .build();
            }
            let mut sender = EntitiesSendingSystem::default();
            let mut samples = Vec::new();
            for tick in 0..110 {
                let start = Instant::now();
                EntitiesMetaSystem.run_now(&world);
                sender.run_now(&world);
                if tick >= 10 {
                    samples.push(start.elapsed());
                }
            }
            assert_eq!(world.read_resource::<Bookkeeping>().entities.len(), 2048);
            assert!(drain_queued_entity_ops(&world).is_empty());
            assert!(drain_state(&world).is_empty());
            samples.sort_unstable();
            eprintln!(
                "2048 retained blocks, median {:?}, p95 {:?}",
                samples[49], samples[94]
            );
        }

        fn snapshot(ops: &[EntityProtocol], operation: EntityOperation) -> serde_json::Value {
            assert_eq!(ops.len(), 1);
            assert_eq!(ops[0].operation, operation);
            assert_eq!(ops[0].id, "marker");
            serde_json::from_str(ops[0].metadata.as_deref().unwrap()).unwrap()
        }

        #[test]
        fn default_remains_global() {
            let mut world = make_world(0);
            assert!(
                !world
                    .read_resource::<WorldConfig>()
                    .chunk_scoped_block_entities
            );
            marker(&mut world);
            run_tick(&mut world, 1);
            snapshot(&drain_queued_entity_ops(&world), EntityOperation::Create);
            run_tick(&mut world, 2);
            assert!(drain_queued_entity_ops(&world).is_empty());
            assert!(drain_state(&world).is_empty());
        }

        #[test]
        fn enter_update_leave_and_reenter_with_latest_snapshot() {
            let mut world = scoped();
            let ent = marker(&mut world);
            let change = |world: &World, value: usize| {
                world
                    .write_storage::<MetadataComp>()
                    .get_mut(ent)
                    .unwrap()
                    .set_value("json", json!({"value": value}));
            };
            run_tick(&mut world, 1);
            assert!(drain_queued_entity_ops(&world).is_empty());
            world
                .write_resource::<ChunkInterests>()
                .add(CLIENT_ID, &CHUNK);
            run_tick(&mut world, 2);
            let first = snapshot(&drain_queued_entity_ops(&world), EntityOperation::Create);
            assert_eq!(first["json"]["value"], 1);

            change(&world, 2);
            run_tick(&mut world, 3);
            assert!(drain_queued_entity_ops(&world).is_empty());
            let update = snapshot(&drain_state(&world), EntityOperation::Update);
            assert_eq!(update["json"]["value"], 2);
            change(&world, 3);
            run_tick(&mut world, 4);
            assert_eq!(
                world
                    .read_resource::<ReplicatedStateBuffer>()
                    .pending_entities(CLIENT_ID),
                1
            );
            world
                .write_resource::<ChunkInterests>()
                .remove(CLIENT_ID, &CHUNK);
            run_tick(&mut world, 5);
            let leave = snapshot(&drain_queued_entity_ops(&world), EntityOperation::Delete);
            assert_eq!(leave["voxel"], json!([-1, 5, 32]));
            assert!(leave.get("json").is_none());
            assert!(
                drain_state(&world).is_empty(),
                "a stale update would resurrect the view"
            );
            assert!(world.entities().is_alive(ent));
            assert!(world.read_resource::<Bookkeeping>().entities["marker"].3);

            change(&world, 4);
            run_tick(&mut world, 6);
            assert!(drain_queued_entity_ops(&world).is_empty());
            assert!(drain_state(&world).is_empty());
            world
                .write_resource::<ChunkInterests>()
                .add(CLIENT_ID, &CHUNK);
            run_tick(&mut world, 7);
            let latest = snapshot(&drain_queued_entity_ops(&world), EntityOperation::Create);
            assert_eq!(latest["json"]["value"], 4);
            world.delete_entity(ent).unwrap();
            world.maintain();
            run_tick(&mut world, 8);
            snapshot(&drain_queued_entity_ops(&world), EntityOperation::Delete);
            assert!(!world
                .read_resource::<Bookkeeping>()
                .entities
                .contains_key("marker"));
        }

        #[test]
        fn one_subscriber_leaving_does_not_remove_anothers_view() {
            let mut world = scoped();
            let mut other = world.read_resource::<Clients>()[CLIENT_ID].clone();
            other.id = "other".to_owned();
            world
                .write_resource::<Clients>()
                .insert(other.id.clone(), other);
            for id in [CLIENT_ID, "other"] {
                world.write_resource::<ChunkInterests>().add(id, &CHUNK);
            }
            let ent = marker(&mut world);
            run_tick(&mut world, 1);
            assert_eq!(drain_queued_entity_ops(&world).len(), 2);
            world
                .write_resource::<ChunkInterests>()
                .remove("other", &CHUNK);
            world
                .write_storage::<MetadataComp>()
                .get_mut(ent)
                .unwrap()
                .set_value("json", json!({"value": 8}));
            run_tick(&mut world, 2);
            let mut messages = world.write_resource::<MessageQueues>().drain_prioritized();
            assert_eq!(messages.len(), 1);
            let (message, filter) = messages.pop().unwrap();
            assert!(matches!(filter, ClientFilter::Direct(id) if id == "other"));
            assert_eq!(
                message.entities[0].operation,
                EntityOperation::Delete as i32
            );
            let update = snapshot(&drain_state(&world), EntityOperation::Update);
            assert_eq!(update["json"]["value"], 8);
            assert_eq!(
                world
                    .read_resource::<ReplicatedStateBuffer>()
                    .pending_entities("other"),
                0
            );
        }

        #[test]
        fn unavailable_voxel_waits_and_releases_with_the_previous_address() {
            let mut world = scoped();
            world
                .write_resource::<ChunkInterests>()
                .add_many(CLIENT_ID, &[CHUNK, Vec2(0, 0)]);
            let ent = marker(&mut world);
            world.write_storage::<VoxelComp>().remove(ent);
            let address = world
                .write_storage::<MetadataComp>()
                .get_mut(ent)
                .unwrap()
                .map
                .remove("voxel")
                .unwrap();
            run_tick(&mut world, 1);
            assert!(drain_queued_entity_ops(&world).is_empty());
            world
                .write_storage::<MetadataComp>()
                .get_mut(ent)
                .unwrap()
                .set_value("voxel", address.clone());
            run_tick(&mut world, 2);
            snapshot(&drain_queued_entity_ops(&world), EntityOperation::Create);
            world
                .write_storage::<MetadataComp>()
                .get_mut(ent)
                .unwrap()
                .set_value("voxel", json!([0, 0]));
            run_tick(&mut world, 3);
            let leave = snapshot(&drain_queued_entity_ops(&world), EntityOperation::Delete);
            assert_eq!(leave["voxel"], address);
        }

        #[test]
        fn init_replays_held_chunks_and_transports_keep_the_whole_world() {
            for enabled in [true, false] {
                let config = WorldConfig::new()
                    .chunk_size(16)
                    .chunk_scoped_block_entities(enabled)
                    .build();
                let mut world = crate::World::new("test", &config);
                world.ecs_mut().insert(Registry::new());
                marker(world.ecs_mut());
                let init_ids = |world: &crate::World, transport| {
                    let (init, ids) = world.generate_init_message(
                        CLIENT_ID, None, None, None, None, None, transport, None,
                    );
                    assert_eq!(init.entities.len(), ids.len());
                    ids
                };
                assert_eq!(init_ids(&world, false).is_empty(), enabled);
                assert_eq!(init_ids(&world, true), ["marker"]);
                world.chunk_interest_mut().add(CLIENT_ID, &CHUNK);
                assert_eq!(init_ids(&world, false), ["marker"]);
            }
        }
    }

    fn move_entity(world: &mut World, entity_id: &str, position: [f32; 3]) {
        let ids = world.read_storage::<IDComp>();
        let mut positions = world.write_storage::<PositionComp>();
        let mut metadatas = world.write_storage::<MetadataComp>();
        for (id, pos, metadata) in (&ids, &mut positions, &mut metadatas).join() {
            if id.0 == entity_id {
                pos.0 = Vec3(position[0], position[1], position[2]);
                metadata.set_value("position", json!(position));
            }
        }
    }

    #[test]
    fn unchanged_entities_do_not_resend_every_tick() {
        let mut world = make_world(150);

        // Tick 1: all 150 entities enter the client's interest set as
        // reliable CREATEs carrying their full snapshot — the client's
        // complete initial state.
        run_tick(&mut world, 1);
        let created = drain_queued_entity_ops(&world);
        assert_eq!(created.len(), 150);
        assert!(created
            .iter()
            .all(|op| op.operation == EntityOperation::Create && op.metadata.is_some()));
        assert_eq!(
            world
                .read_resource::<ReplicatedStateBuffer>()
                .total_pending(),
            0
        );

        // Ticks 2-10: no motion or metadata changed, so nothing is queued
        // and nothing is staged — unchanged entities are silent until their
        // keep-alive.
        for tick in 2..=10 {
            run_tick(&mut world, tick);
            assert!(drain_queued_entity_ops(&world).is_empty());
            assert_eq!(
                world
                    .read_resource::<ReplicatedStateBuffer>()
                    .total_pending(),
                0,
                "unchanged entities were re-staged on tick {}",
                tick
            );
        }
    }

    #[test]
    fn only_the_changed_entity_is_staged() {
        let mut world = make_world(150);
        run_tick(&mut world, 1);
        drain_queued_entity_ops(&world);

        move_entity(&mut world, "bot-7", [99.0, 0.0, 0.0]);

        run_tick(&mut world, 2);
        assert!(drain_queued_entity_ops(&world).is_empty());

        let staged = drain_state(&world);
        assert_eq!(staged.len(), 1);
        assert_eq!(staged[0].id, "bot-7");
        assert_eq!(staged[0].operation, EntityOperation::Update);
    }

    #[test]
    fn sub_resolution_jitter_stages_nothing() {
        let mut world = make_world(10);
        run_tick(&mut world, 1);
        drain_queued_entity_ops(&world);

        // A jostle far below the wire's quantization resolution (1/512
        // block) — the incident shape where settled entities kept streaming.
        move_entity(&mut world, "bot-3", [4.0 + 0.0005, 0.0, 0.0]);

        run_tick(&mut world, 2);
        assert!(drain_state(&world).is_empty());
    }

    #[test]
    fn legacy_clients_receive_the_full_metadata_json() {
        let mut world = make_world(3);
        run_tick(&mut world, 1);
        drain_queued_entity_ops(&world);

        move_entity(&mut world, "bot-1", [50.0, 0.0, 0.0]);
        run_tick(&mut world, 2);

        let staged = drain_state(&world);
        assert_eq!(staged.len(), 1);
        assert!(staged[0].motion.is_none());
        let metadata = staged[0].metadata.as_deref().unwrap();
        assert!(metadata.contains("position"));
    }

    #[test]
    fn compact_clients_receive_motion_payloads_instead_of_json() {
        let mut world = make_world_with_protocol(3, MotionProtocol::CompactV1);
        run_tick(&mut world, 1);
        let created = drain_queued_entity_ops(&world);
        // Complete initial state still arrives as full JSON CREATEs.
        assert_eq!(created.len(), 3);
        assert!(created.iter().all(|op| op.metadata.is_some()));

        move_entity(&mut world, "bot-1", [50.0, 0.0, 0.0]);
        run_tick(&mut world, 2);

        let staged = drain_state(&world);
        assert_eq!(staged.len(), 1);
        assert!(staged[0].metadata.is_none(), "motion must not ship as JSON");
        let decoded = decode_motion(staged[0].motion.as_deref().unwrap()).unwrap();
        assert_eq!(decoded.position, [50.0, 0.0, 0.0]);
    }

    #[test]
    fn compact_clients_receive_non_motion_changes_as_stripped_json() {
        let mut world = make_world_with_protocol(3, MotionProtocol::CompactV1);
        run_tick(&mut world, 1);
        drain_queued_entity_ops(&world);

        {
            let ids = world.read_storage::<IDComp>();
            let mut metadatas = world.write_storage::<MetadataComp>();
            for (id, metadata) in (&ids, &mut metadatas).join() {
                if id.0 == "bot-2" {
                    metadata.set_value("text", json!("hello"));
                }
            }
        }

        run_tick(&mut world, 2);
        let staged = drain_state(&world);
        assert_eq!(staged.len(), 1);
        assert!(staged[0].motion.is_none());
        let metadata = staged[0].metadata.as_deref().unwrap();
        assert!(metadata.contains("text"));
        assert!(
            !metadata.contains("position"),
            "motion keys must not ride the compact metadata lane"
        );
    }

    /// Compare builds on one machine. Time the sender alone, with every
    /// entity moving and both compact lanes sharing a slot every fourth tick.
    #[test]
    #[ignore = "local timing comparison"]
    fn moving_metadata_tick() {
        use std::collections::BTreeMap;
        use std::time::Instant;

        const COUNT: usize = 150;
        const WARMUP: usize = 20;
        const SAMPLES: usize = 200;
        for protocol in [MotionProtocol::LegacyJson, MotionProtocol::CompactV1] {
            let compact = protocol.is_compact();
            let mut world = make_world_with_protocol(COUNT, protocol);
            assert!(world.read_resource::<WorldConfig>().entity_visible_radius > COUNT as f32);

            // Sort by the raw key, including one that sorts differently after escaping.
            let mut expected = BTreeMap::new();
            for i in 0..9 {
                expected.insert(format!("field{i}"), json!(i));
            }
            expected.insert("field\"9".to_owned(), json!(9));
            expected.insert("revision".to_owned(), json!(0));
            for metadata in (&mut world.write_storage::<MetadataComp>()).join() {
                for (key, value) in &expected {
                    metadata.set_value(key, value.clone());
                }
            }
            run_tick(&mut world, 1);
            assert_eq!(drain_queued_entity_ops(&world).len(), COUNT);

            let mut samples = Vec::with_capacity(SAMPLES);
            let mut updates = 0;
            let mut payload_bytes = 0;
            for step in 1..=WARMUP + SAMPLES {
                let z = if step % 2 == 0 { 0.25_f32 } else { -0.25 };
                let revised = step % 4 == 0;
                if revised {
                    expected.insert("revision".to_owned(), json!(step / 4));
                }
                {
                    let mut positions = world.write_storage::<PositionComp>();
                    let mut metadatas = world.write_storage::<MetadataComp>();
                    for (pos, metadata) in (&mut positions, &mut metadatas).join() {
                        pos.0 .2 = z;
                        metadata.set_value("position", json!([pos.0 .0, 0.0, z]));
                        if revised {
                            metadata.set_value("revision", json!(step / 4));
                        }
                    }
                }

                let start = Instant::now();
                run_tick(&mut world, step as u64 + 1);
                let elapsed = start.elapsed();
                let staged = drain_state(&world);
                assert_eq!(staged.len(), COUNT);
                if step > WARMUP {
                    samples.push(elapsed);
                    updates += staged.len();
                }
                for update in staged {
                    let index: usize = update.id.strip_prefix("bot-").unwrap().parse().unwrap();
                    let position = [index as f32 + 1.0, 0.0, z];
                    if compact {
                        let motion = decode_motion(update.motion.as_deref().unwrap()).unwrap();
                        assert_eq!(motion.position, position);
                    } else {
                        assert!(update.motion.is_none());
                        expected.insert("position".to_owned(), json!(position));
                    }
                    let json =
                        (!compact || revised).then(|| serde_json::to_string(&expected).unwrap());
                    assert_eq!(update.metadata, json);
                    if step > WARMUP {
                        payload_bytes += update.motion.as_ref().map_or(0, Vec::len)
                            + update.metadata.as_ref().map_or(0, String::len);
                    }
                }
            }
            assert!(drain_queued_entity_ops(&world).is_empty());
            assert_eq!(
                world
                    .read_resource::<ReplicatedStateBuffer>()
                    .dropped_updates(),
                0
            );
            samples.sort_unstable();
            let median = (samples[SAMPLES / 2 - 1] + samples[SAMPLES / 2]) / 2;
            let p95 = samples[(95 * SAMPLES).div_ceil(100) - 1];
            eprintln!(
                "{protocol:?}: {COUNT} movers, {SAMPLES} ticks, {updates} updates, \
                 {payload_bytes} payload bytes, median {median:?}, p95 {p95:?}"
            );
        }
    }

    #[test]
    fn a_changing_150_entity_scene_flushes_bounded_bytes_per_tick() {
        // The incident shape: ~150 tracked entities all moving every tick.
        // Under the deadline scheduler with the default budget every flush
        // stays bounded while every entity still meets its freshness SLA
        // (the wall-clock bound is exercised in replication::tests; here we
        // verify the system-level staging feeds it correctly).
        let mut world = make_world(150);

        fn mutate_all(world: &mut World, tick: u64) {
            let flags = world.read_storage::<EntityFlag>();
            let mut positions = world.write_storage::<PositionComp>();
            let mut metadatas = world.write_storage::<MetadataComp>();
            for (_, pos, metadata) in (&flags, &mut positions, &mut metadatas).join() {
                pos.0 .0 += 0.1 * tick as f32;
                metadata.set_value("position", json!([pos.0 .0, pos.0 .1, pos.0 .2]));
                metadata.set_value("blob", json!("p".repeat(760)));
            }
        }

        fn wire_bytes(updates: &[EntityProtocol]) -> usize {
            updates
                .iter()
                .map(|u| {
                    u.id.len()
                        + u.r#type.len()
                        + u.metadata.as_ref().map_or(0, String::len)
                        + u.motion.as_ref().map_or(0, Vec::len)
                        + 8
                })
                .sum()
        }

        run_tick(&mut world, 1);
        assert_eq!(drain_queued_entity_ops(&world).len(), 150);

        // All 150 changing at once: an unbudgeted drain carries >100 KB, the
        // budgeted drain stays within the configured bound.
        mutate_all(&mut world, 2);
        run_tick(&mut world, 2);
        let before = {
            let mut buffer = world.write_resource::<ReplicatedStateBuffer>();
            let flush = buffer.drain_client(CLIENT_ID, 0, usize::MAX).unwrap();
            wire_bytes(&flush.entities)
        };
        assert!(
            before > 100_000,
            "expected the unbudgeted scene to exceed 100 KB, got {} bytes",
            before
        );

        let budget = world
            .read_resource::<WorldConfig>()
            .entity_flush_base_bytes_per_tick;
        for tick in 3..=12 {
            mutate_all(&mut world, tick);
            run_tick(&mut world, tick);
            let now_ms = tick * 16;
            let mut buffer = world.write_resource::<ReplicatedStateBuffer>();
            let flush = buffer.drain_client(CLIENT_ID, now_ms, budget).unwrap();
            let bytes = wire_bytes(&flush.entities);
            // Within the SLA window nothing is forced, so the flush honors
            // the budget (plus at most one update of slack).
            assert!(
                bytes <= budget + 900,
                "budgeted flush ballooned to {} bytes on tick {}",
                bytes,
                tick
            );
        }
    }

    #[test]
    fn a_new_entity_creates_reliably_while_the_state_lane_is_saturated() {
        // The survival-loop regression shape: a drop spawns mid-fight while
        // 150 movers churn the state lane every tick. Its CREATE must queue
        // as a reliable event on the tick it first streams — never staged
        // behind (or budgeted with) the saturated latest-wins lane.
        let mut world = make_world(150);
        run_tick(&mut world, 1);
        assert_eq!(drain_queued_entity_ops(&world).len(), 150);

        for i in 0..150 {
            move_entity(&mut world, &format!("bot-{}", i), [i as f32, 5.0, 5.0]);
        }

        let drop_position = Vec3(1.0, 0.0, 1.0);
        let mut metadata = MetadataComp::new();
        metadata.set_value("position", json!([1.0, 0.0, 1.0]));
        let drop_entity = world
            .create_entity()
            .with(EntityFlag)
            .with(IDComp::new("drop-1"))
            .with(ETypeComp::new("drop", false))
            .with(PositionComp::new(1.0, 0.0, 1.0))
            .with(metadata)
            .build();
        world
            .write_resource::<KdTree>()
            .add_entity(drop_entity, drop_position);
        world.maintain();

        run_tick(&mut world, 2);

        let reliable = drain_queued_entity_ops(&world);
        assert_eq!(reliable.len(), 1, "only the CREATE rides the event queue");
        assert_eq!(reliable[0].operation, EntityOperation::Create);
        assert_eq!(reliable[0].id, "drop-1");
        assert!(
            reliable[0].metadata.is_some(),
            "CREATE carries the snapshot"
        );

        // The 150 movers went to the state lane, not the reliable queue.
        assert_eq!(
            world
                .read_resource::<ReplicatedStateBuffer>()
                .pending_entities(CLIENT_ID),
            150
        );
    }

    #[test]
    fn a_despawn_deletes_reliably_and_clears_pending_state() {
        let mut world = make_world(3);
        run_tick(&mut world, 1);
        drain_queued_entity_ops(&world);

        // Stage undelivered motion for the entity, then despawn it before
        // the state ever flushes.
        move_entity(&mut world, "bot-1", [40.0, 0.0, 0.0]);
        run_tick(&mut world, 2);
        assert_eq!(
            world
                .read_resource::<ReplicatedStateBuffer>()
                .pending_entities(CLIENT_ID),
            1
        );

        {
            let target = {
                let entities = world.entities();
                let ids = world.read_storage::<IDComp>();
                (&entities, &ids)
                    .join()
                    .find(|(_, id)| id.0 == "bot-1")
                    .map(|(entity, _)| entity)
                    .unwrap()
            };
            world.delete_entity(target).unwrap();
        }
        world.maintain();

        run_tick(&mut world, 3);

        let reliable = drain_queued_entity_ops(&world);
        assert_eq!(reliable.len(), 1);
        assert_eq!(reliable[0].operation, EntityOperation::Delete);
        assert_eq!(reliable[0].id, "bot-1");

        // The undelivered motion staged before the despawn can never flush
        // after it — no resurrection.
        assert!(drain_state(&world)
            .iter()
            .all(|update| update.id != "bot-1"));
    }

    #[test]
    fn unchanged_entities_keep_alive_without_payload() {
        let mut world = make_world(3);
        let keep_alive_interval = world
            .read_resource::<WorldConfig>()
            .entity_keep_alive_interval;

        run_tick(&mut world, 1);
        drain_queued_entity_ops(&world);

        run_tick(&mut world, 1 + keep_alive_interval);
        let staged = drain_state(&world);
        assert_eq!(staged.len(), 3);
        assert!(staged
            .iter()
            .all(|op| op.metadata.is_none() && op.motion.is_none()));
    }

    #[test]
    fn frozen_game_tick_still_keeps_entities_alive() {
        // Permanent-night worlds are built with `does_tick_time(false)`, so
        // `stats.tick` is frozen at 0 forever. Keep-alives must STILL fire:
        // they key off the monotonic dispatch counter, which advances every
        // dispatch regardless of whether game time ticks. Before the fix the
        // sending system read `stats.tick`, so in these worlds keep-alives
        // never fired and idle entities went silent until the client dropped
        // them (permanently invisible while the wave HUD still counted them).
        let mut world = make_world(1);
        let keep_alive_interval = world
            .read_resource::<WorldConfig>()
            .entity_keep_alive_interval;

        // Drive the world with the GAME TICK FROZEN at 0, advancing ONLY the
        // monotonic dispatch counter (what a `does_tick_time(false)` world
        // does at runtime via UpdateStatsSystem::advance_dispatch).
        fn run_frozen_dispatch(world: &mut World, dispatch_count: u64) {
            {
                let mut stats = world.write_resource::<Stats>();
                stats.tick = 0; // game time never advances in these worlds
                stats.dispatch_count = dispatch_count;
            }
            EntitiesSendingSystem::default().run_now(world);
        }

        // First dispatch: the idle entity enters interest as a reliable CREATE.
        run_frozen_dispatch(&mut world, 1);
        let created = drain_queued_entity_ops(&world);
        assert_eq!(created.len(), 1);
        assert!(created
            .iter()
            .all(|op| op.operation == EntityOperation::Create));

        // Nothing about the entity changes; only the dispatch counter climbs.
        // At the keep-alive cadence a payload-less keep-alive is staged even
        // though the game tick has been pinned at 0 the entire time.
        run_frozen_dispatch(&mut world, 1 + keep_alive_interval);

        // Sanity: the game tick truly never advanced.
        assert_eq!(world.read_resource::<Stats>().tick, 0);

        let staged = drain_state(&world);
        assert_eq!(staged.len(), 1);
        assert!(staged
            .iter()
            .all(|op| op.metadata.is_none() && op.motion.is_none()));
    }

    fn spawn_entity_at(world: &mut World, id: &str, position: Vec3<f32>) -> Entity {
        let mut metadata = MetadataComp::new();
        metadata.set_value("position", json!([position.0, position.1, position.2]));
        metadata.set_value("label", json!("spawned-late"));
        metadata.set_value("isHostile", json!(true));

        let entity = world
            .create_entity()
            .with(EntityFlag)
            .with(IDComp::new(id))
            .with(ETypeComp::new("bot", false))
            .with(PositionComp::new(position.0, position.1, position.2))
            .with(metadata)
            .build();
        world
            .write_resource::<KdTree>()
            .add_entity(entity, position);
        world.maintain();
        entity
    }

    #[test]
    fn a_mid_session_spawn_creates_with_its_full_non_motion_metadata() {
        let mut world = make_world(1);
        run_tick(&mut world, 1);
        drain_queued_entity_ops(&world);

        // The dynamic-spawn shape: the entity is built mid-session (a
        // LazyUpdate applied by maintain) with its non-motion fields already
        // set, then first seen by the sending system on a later tick.
        spawn_entity_at(&mut world, "late-spawn", Vec3(2.0, 0.0, 0.0));

        run_tick(&mut world, 2);
        let ops = drain_queued_entity_ops(&world);
        let create = ops
            .iter()
            .find(|op| op.id == "late-spawn")
            .expect("a mid-session spawn must CREATE for the connected client");
        assert_eq!(create.operation, EntityOperation::Create);
        let metadata = create.metadata.as_deref().unwrap();
        assert!(metadata.contains("\"label\":\"spawned-late\""));
        assert!(metadata.contains("\"isHostile\":true"));
    }

    #[test]
    fn an_entity_entering_interest_range_creates_with_full_metadata() {
        let mut world = make_world(0);
        let visible_radius = world.read_resource::<WorldConfig>().entity_visible_radius;
        let far = Vec3(visible_radius * 4.0, 0.0, 0.0);
        let entity = spawn_entity_at(&mut world, "wanderer", far.clone());

        // Spawned out of range: ticks pass, the metadata snapshot cache
        // warms up, and nothing is ever sent to the client.
        for tick in 1..=3 {
            run_tick(&mut world, tick);
            assert!(drain_queued_entity_ops(&world).is_empty());
        }

        // The entity walks into range. The CREATE must still carry the full
        // metadata even though none of it changed since spawn.
        let near = [2.0, 0.0, 0.0];
        move_entity(&mut world, "wanderer", near);
        world
            .write_resource::<KdTree>()
            .update_entity(entity, Vec3(near[0], near[1], near[2]));

        run_tick(&mut world, 4);
        let ops = drain_queued_entity_ops(&world);
        assert_eq!(ops.len(), 1);
        assert_eq!(ops[0].operation, EntityOperation::Create);
        assert_eq!(ops[0].id, "wanderer");
        let metadata = ops[0].metadata.as_deref().unwrap();
        assert!(metadata.contains("\"label\":\"spawned-late\""));
        assert!(metadata.contains("\"isHostile\":true"));
    }
}
