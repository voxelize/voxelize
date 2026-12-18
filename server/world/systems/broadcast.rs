use std::time::Instant;

use hashbrown::HashMap;
use log::{debug, log_enabled, Level};
use serde_json::{json, Map, Value};
use specs::{ReadExpect, System, WriteExpect};
use tokio::sync::mpsc::UnboundedSender;

use crate::{
    common::ClientFilter,
    encode_message, fits_one_datagram,
    perf::{self, OutboundPerfKind},
    server::Message,
    state_flush_budget,
    world::{
        profiler::Profiler, system_profiler::WorldTimingContext, Client, Clients, MessageQueues,
        Stats, WorldConfig,
    },
    EncodedMessage, EncodedMessageQueue, EntityOperation, LogRateLimiter, MessageType,
    ReplicatedStateBuffer, Transports,
};

/// How often (wall-clock ms) each client's motion-gap distribution is
/// aggregated into an `entity_motion_gap` perf event.
const MOTION_GAP_REPORT_INTERVAL_MS: u64 = 5000;

pub struct BroadcastSystem;

fn filter_key(filter: &ClientFilter) -> String {
    match filter {
        ClientFilter::All => "all".to_string(),
        ClientFilter::Direct(id) => format!("direct:{}", id),
        ClientFilter::Include(ids) => {
            let mut sorted = ids.clone();
            sorted.sort();
            format!("include:{}", sorted.join(","))
        }
        ClientFilter::Exclude(ids) => {
            let mut sorted = ids.clone();
            sorted.sort();
            format!("exclude:{}", sorted.join(","))
        }
    }
}

fn can_batch(msg_type: i32) -> bool {
    matches!(
        MessageType::try_from(msg_type),
        Ok(MessageType::Peer) | Ok(MessageType::Entity) | Ok(MessageType::Event)
    )
}

fn is_immediate(message: &Message) -> bool {
    match MessageType::try_from(message.r#type) {
        // Session control-plane (JOIN/LEAVE peer lifecycle) and interactive
        // messages encode synchronously and go out the same tick — they must
        // never lose a tick to the async encode round-trip.
        Ok(MessageType::Chat)
        | Ok(MessageType::Method)
        | Ok(MessageType::Join)
        | Ok(MessageType::Leave) => true,
        // A voice frame is 20 ms of sound: a tick lost to the async encode
        // round-trip is latency every listener hears.
        Ok(MessageType::Voice) => true,
        // Messages carrying an entity CREATE encode synchronously so a
        // freshly spawned entity reaches nearby clients on the tick it first
        // streams, instead of losing a tick to the async encode round-trip.
        Ok(MessageType::Entity) => message
            .entities
            .iter()
            .any(|e| EntityOperation::try_from(e.operation) == Ok(EntityOperation::Create)),
        _ => false,
    }
}

/// World-data-plane messages ride the connection's BULK lane: they can be
/// megabytes deep while a client streams chunks, and must never delay
/// control-plane traffic (lifecycle, chat, live state). Load -> Update
/// ordering is preserved within the lane, which is what keeps late voxel
/// edits correct relative to the chunk snapshots they modify.
fn is_bulk(msg_type: i32) -> bool {
    matches!(
        MessageType::try_from(msg_type),
        Ok(MessageType::Load) | Ok(MessageType::Unload) | Ok(MessageType::Update)
    )
}

fn send_lane_routed(client: &Client, msg_type: i32, data: Vec<u8>) {
    if is_bulk(msg_type) {
        let _ = client.sender.send_bulk(data);
    } else {
        let _ = client.sender.send(data);
    }
}

fn should_send_to_transport(msg_type: i32) -> bool {
    matches!(
        MessageType::try_from(msg_type),
        Ok(MessageType::Entity) | Ok(MessageType::Peer)
    )
}

fn is_recipient(id: &str, filter: &ClientFilter) -> bool {
    match filter {
        ClientFilter::All => true,
        ClientFilter::Direct(direct_id) => direct_id == id,
        ClientFilter::Include(ids) => ids.iter().any(|included_id| included_id == id),
        ClientFilter::Exclude(ids) => !ids.iter().any(|excluded_id| excluded_id == id),
    }
}

fn connection_queue_depths(clients: &Clients, filter: &ClientFilter) -> Map<String, Value> {
    clients
        .iter()
        .filter(|(id, _)| is_recipient(id, filter))
        .map(|(id, client)| (id.clone(), json!(client.sender.len())))
        .collect()
}

fn log_outbound_perf(
    encoded: &EncodedMessage,
    world: &str,
    tick: u64,
    queue_depths: Map<String, Value>,
) {
    let Some(outbound) = encoded.perf.as_ref() else {
        return;
    };
    let outbound_queue_depth = queue_depths.values().filter_map(Value::as_u64).sum::<u64>();
    match &outbound.kind {
        OutboundPerfKind::Chat {
            body_preview,
            t_send_ms,
        } => perf::log(
            "chat_core_broadcast",
            world,
            json!({
                "traceId": outbound.trace_id,
                "tSendMs": t_send_ms,
                "bodyPreview": body_preview,
                "tick": tick,
                "byteSize": encoded.data.len(),
                "outboundQueueDepth": outbound_queue_depth,
                "connectionOutboundQueueDepths": queue_depths,
            }),
        ),
        OutboundPerfKind::Entity { item_count } => perf::log(
            "entity_batch_send",
            world,
            json!({
                "traceId": outbound.trace_id,
                "tick": tick,
                "itemCount": item_count,
                "byteSize": encoded.data.len(),
                "outboundQueueDepth": outbound_queue_depth,
                "connectionOutboundQueueDepths": queue_depths,
            }),
        ),
    }
}

fn merge_messages(base: &mut Message, other: Message) {
    base.peers.extend(other.peers);
    base.entities.extend(other.entities);
    base.events.extend(other.events);
}

fn batch_messages(messages: Vec<(Message, ClientFilter)>) -> Vec<(Message, ClientFilter)> {
    let mut batched: HashMap<(i32, String), (Message, ClientFilter)> = HashMap::new();
    let mut unbatched: Vec<(Message, ClientFilter)> = Vec::new();

    for (message, filter) in messages {
        let msg_type = message.r#type;

        // Hash batching UPDATEs both moved them before their LOADs
        // and lost the chunks of subsequent mesh/data UPDATEs.
        if is_bulk(msg_type) {
            crate::split_bulk(message, |piece| unbatched.push((piece, filter.clone())));
        } else if can_batch(msg_type) {
            let key = (msg_type, filter_key(&filter));

            if let Some((existing, _)) = batched.get_mut(&key) {
                merge_messages(existing, message);
            } else {
                batched.insert(key, (message, filter));
            }
        } else {
            unbatched.push((message, filter));
        }
    }

    let mut result: Vec<(Message, ClientFilter)> = batched.into_values().collect();
    result.extend(unbatched);
    result
}

/// Hand `data` to the client's WebRTC data channel, whole. False when there
/// is no open channel or the message is too big for one datagram: those go
/// over the WebSocket instead. The channel's writer fragments anything it is
/// given, so fragmenting here as well split every large message twice, and
/// the client, which undoes one level, decoded the inner fragments as
/// messages ("invalid wire type 4").
fn send_rtc(rtc_sender: Option<&UnboundedSender<Vec<u8>>>, data: &[u8]) -> bool {
    match rtc_sender {
        Some(rtc_sender) if fits_one_datagram(data.len()) => rtc_sender.send(data.to_vec()).is_ok(),
        _ => false,
    }
}

/// Send encoded bytes to a client over its WebRTC data channel when one is
/// available and the message fits one datagram, otherwise over its
/// WebSocket channel.
fn send_to_client(
    client: &Client,
    rtc_sender: Option<&UnboundedSender<Vec<u8>>>,
    data: &[u8],
) -> StateLane {
    if send_rtc(rtc_sender, data) {
        return StateLane::Lossy;
    }
    let _ = client.sender.send(data.to_vec());
    StateLane::Reliable
}

/// Which lane a state message went out on: the data channel, which may drop
/// it, or the socket, which will not.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum StateLane {
    Lossy,
    Reliable,
}

impl<'a> System<'a> for BroadcastSystem {
    type SystemData = (
        ReadExpect<'a, Transports>,
        ReadExpect<'a, Clients>,
        ReadExpect<'a, WorldTimingContext>,
        ReadExpect<'a, Stats>,
        ReadExpect<'a, WorldConfig>,
        WriteExpect<'a, MessageQueues>,
        WriteExpect<'a, EncodedMessageQueue>,
        WriteExpect<'a, ReplicatedStateBuffer>,
        WriteExpect<'a, Profiler>,
    );

    fn run(&mut self, data: Self::SystemData) {
        let (
            transports,
            clients,
            timing,
            stats,
            config,
            mut queues,
            mut encoded_queue,
            mut replicated_state,
            _profiler,
        ) = data;
        let world_name = &*timing.world_name;

        let messages_with_world_name: Vec<(Message, ClientFilter)> = queues
            .drain_prioritized()
            .into_iter()
            .map(|(mut message, filter)| {
                message.world_name = world_name.clone();
                (message, filter)
            })
            .collect();

        let (immediate_messages, deferred_messages): (Vec<_>, Vec<_>) = messages_with_world_name
            .into_iter()
            .partition(|(msg, _)| is_immediate(msg));

        let immediate_encoded: Vec<(EncodedMessage, ClientFilter)> = immediate_messages
            .into_iter()
            .map(|(message, filter)| {
                let msg_type = message.r#type;
                let outbound_perf = perf::outbound(&message);
                let chunk_count = message.chunks.len();
                let queued_at = Instant::now();
                let data = encode_message(&message);
                let encoded_at = Instant::now();
                let encoded = EncodedMessage {
                    data,
                    msg_type,
                    // Voice is the one immediate message that is a stream,
                    // not a fact: it takes the unreliable lane when the
                    // client has one, so a lost frame is skipped instead of
                    // holding up every frame behind it.
                    is_rtc_eligible: msg_type == MessageType::Voice as i32,
                    perf: outbound_perf,
                    chunk_count,
                    queued_at,
                    encode_ms: (encoded_at - queued_at).as_secs_f32() * 1000.0,
                    encoded_at,
                };
                (encoded, filter)
            })
            .collect();

        let batched_messages = batch_messages(deferred_messages);

        // Count actual pieces in wire order. A meshes-only LOAD counts
        // toward the sequence, but cannot complete the spawn window.
        for (message, filter) in &batched_messages {
            if message.r#type != MessageType::Load as i32 {
                continue;
            }
            if let ClientFilter::Direct(id) = filter {
                if let Some(client) = clients.get(id) {
                    client.sender.join_trace().load_queued(
                        message
                            .chunks
                            .iter()
                            .filter(|chunk| !chunk.voxels.is_empty())
                            .map(|chunk| crate::Vec2(chunk.x, chunk.z)),
                    );
                }
            }
        }
        encoded_queue.append(batched_messages);
        encoded_queue.process();

        let async_messages = encoded_queue.receive();
        let mut done_messages = immediate_encoded;
        done_messages.extend(async_messages);

        // ---- Reliable ordered events (must-deliver, FIFO) -----------------
        //
        // Entity lifecycle bytes sent here PREEMPT the same tick's state
        // budget below: a burst of CREATEs/DELETEs must reach the client
        // ahead of (not interleaved with a full budget of) motion traffic on
        // the shared control lane.
        let mut lifecycle_bytes_by_client: HashMap<String, usize> = HashMap::new();

        for (encoded, filter) in done_messages {
            let use_rtc = encoded.is_rtc_eligible;
            let is_entity_lifecycle =
                MessageType::try_from(encoded.msg_type) == Ok(MessageType::Entity);

            if let ClientFilter::Direct(id) = &filter {
                if let Some(client) = clients.get(id) {
                    if use_rtc && send_rtc(client.sender.rtc().as_ref(), &encoded.data) {
                        continue;
                    }
                    if log_enabled!(Level::Debug)
                        && MessageType::try_from(encoded.msg_type) == Ok(MessageType::Load)
                    {
                        // The number a slow chunk window gets blamed on: how
                        // long the chunks sat between the tick that decided
                        // to send them and the tick that reached the socket.
                        // One line per client per chunk batch, so rate-limited.
                        static CHUNK_SEND_LOG: LogRateLimiter = LogRateLimiter::new();
                        if let Some(suppressed) = CHUNK_SEND_LOG.allow(250) {
                            debug!(
                                "[chunk-send] {} chunk(s), {}KB to {}: {:.1}ms from queue to \
                                 socket hand-off ({:.1}ms of it encoding), {} bulk message(s) \
                                 already waiting on the lane (+{} similar line(s) suppressed)",
                                encoded.chunk_count,
                                encoded.data.len() / 1024,
                                id,
                                encoded.queued_at.elapsed().as_secs_f32() * 1000.0,
                                encoded.encode_ms,
                                client.sender.bulk_len(),
                                suppressed,
                            );
                        }
                    }
                    // A join in flight is timed to its first LOAD's socket write.
                    let first_load_of_join = if encoded.msg_type == MessageType::Load as i32 {
                        client.sender.join_trace().first_load_sent(
                            world_name,
                            encoded.queued_at,
                            encoded.encoded_at,
                            encoded.chunk_count,
                            encoded.data.len(),
                        )
                    } else {
                        None
                    };
                    if let Some(join) = first_load_of_join {
                        let _ = client.sender.send_first_load(encoded.data.clone(), join);
                    } else {
                        send_lane_routed(client, encoded.msg_type, encoded.data.clone());
                    }
                    if is_entity_lifecycle {
                        *lifecycle_bytes_by_client.entry(id.clone()).or_default() +=
                            encoded.data.len();
                    }
                }
                let queue_depths = connection_queue_depths(&clients, &filter);
                log_outbound_perf(&encoded, world_name, stats.tick, queue_depths);
                continue;
            }

            clients.iter().for_each(|(id, client)| {
                match &filter {
                    ClientFilter::All => {}
                    ClientFilter::Include(ids) => {
                        if !ids.iter().any(|i| *i == *id) {
                            return;
                        }
                    }
                    ClientFilter::Exclude(ids) => {
                        if ids.iter().any(|i| *i == *id) {
                            return;
                        }
                    }
                    _ => {}
                };

                if use_rtc && send_rtc(client.sender.rtc().as_ref(), &encoded.data) {
                    return;
                }

                send_lane_routed(client, encoded.msg_type, encoded.data.clone());
                if is_entity_lifecycle {
                    *lifecycle_bytes_by_client.entry(id.clone()).or_default() += encoded.data.len();
                }
            });

            if !transports.is_empty() && should_send_to_transport(encoded.msg_type) {
                transports.values().for_each(|sender| {
                    let _ = sender.send(encoded.data.clone());
                });
            }
            let queue_depths = connection_queue_depths(&clients, &filter);
            log_outbound_perf(&encoded, world_name, stats.tick, queue_depths);
        }

        // ---- Latest-wins state flush (drop-old-ok) ------------------------
        //
        // Ships each client's coalesced state snapshot (entity motion +
        // metadata + peer updates) staged this tick — or accumulated across
        // gated ticks — AFTER the reliable sends above, so a same-tick
        // entity CREATE always reaches the client before the first UPDATE
        // for that entity.
        //
        // Each flush is scheduled earliest-deadline-first under a DYNAMIC
        // byte budget derived from the socket's live backlog and the
        // wall-clock tick duration: overdue slots (past their lane's max
        // age) always ship, the rest fill the budget in deadline order. A
        // client whose socket is genuinely backed up is skipped ("gated"):
        // its slots stay in the buffer and keep being overwritten by newer
        // values, so when the socket drains it receives one current snapshot
        // instead of a replay of stale positions.
        // This is what keeps the outbound path bounded AND fresh — see
        // `world::replication` before changing it.
        // Stamp outbound state/peer messages with the monotonic dispatch
        // counter so the client's out-of-order watermark keeps working even in
        // frozen-time worlds where `stats.tick` stays 0.
        let tick = stats.dispatch_count();
        let now_ms = stats.elapsed().as_millis() as u64;
        let tick_ms = (stats.delta as f64 * 1000.0).max(1.0);
        let mut gated_clients = 0;

        for (client_id, client) in clients.iter() {
            let rtc_sender = client.sender.rtc();

            // Gate on the CONTROL lane only: bulk chunk streaming must never
            // stall live state — that starvation is what made a newcomer
            // invisible to an existing client while it loaded chunks. An RTC
            // channel exposes no backlog, but a flush too big for one of its
            // datagrams still goes down the control lane, so that lane's
            // backlog gates every client.
            let backlog = client.sender.control_len();
            let Some(budget_bytes) =
                state_flush_budget(config.entity_flush_base_bytes_per_tick, tick_ms, backlog)
            else {
                if replicated_state.has_pending(client_id) {
                    gated_clients += 1;
                }
                continue;
            };

            // Lifecycle preempts state: bytes of entity CREATE/DELETE/
            // OUT_OF_RANGE traffic already written to this client's control
            // lane this tick come out of the state budget, so a lifecycle
            // burst is never chased down the socket by a full budget of
            // motion. Overdue (SLA-forced) slots still ship; the guarantee
            // trade is deliberate — a few tiny quantized updates never
            // meaningfully delay lifecycle, while a starved CREATE is
            // player-visible.
            let lifecycle_bytes = lifecycle_bytes_by_client
                .get(client_id)
                .copied()
                .unwrap_or(0);
            let budget_bytes = budget_bytes.saturating_sub(lifecycle_bytes);

            let Some(flush) = replicated_state.drain_client(client_id, now_ms, budget_bytes) else {
                continue;
            };

            if !flush.entities.is_empty() {
                let mut message = Message::new(&MessageType::Entity)
                    .entities(&flush.entities)
                    .tick(tick);
                if let Some(trace_id) = flush.trace_ids.last() {
                    message = message.json(&json!({ "townPerfTraceId": trace_id }).to_string());
                }
                let data = encode_message(&message.build());
                let lane = send_to_client(client, rtc_sender.as_ref(), &data);
                replicated_state.note_entities_sent(
                    client_id,
                    &flush.entities,
                    lane == StateLane::Lossy,
                    now_ms,
                );

                if perf::is_enabled() {
                    let mut depths = Map::new();
                    depths.insert(client_id.clone(), json!(client.sender.len()));
                    perf::log(
                        "entity_batch_send",
                        world_name,
                        json!({
                            "traceId": flush.trace_ids.last(),
                            "coalescedTraceIds": flush.trace_ids,
                            "tick": tick,
                            "itemCount": flush.entities.len(),
                            "motionCount": flush.motion_count,
                            "forcedCount": flush.forced_count,
                            "budgetBytes": budget_bytes,
                            "byteSize": data.len(),
                            "pendingAfterFlush": replicated_state.pending_entities(client_id),
                            "outboundQueueDepth": client.sender.len(),
                            "connectionOutboundQueueDepths": depths,
                        }),
                    );
                }
            }

            if perf::is_enabled() {
                if let Some(report) = replicated_state.take_motion_gap_report(
                    client_id,
                    now_ms,
                    MOTION_GAP_REPORT_INTERVAL_MS,
                ) {
                    perf::log(
                        "entity_motion_gap",
                        world_name,
                        json!({
                            "tick": tick,
                            "clientId": client_id,
                            "count": report.count,
                            "p50Ms": report.p50_ms,
                            "p95Ms": report.p95_ms,
                            "p99Ms": report.p99_ms,
                            "maxMs": report.max_ms,
                        }),
                    );
                }
            }

            if !flush.peers.is_empty() {
                let message = Message::new(&MessageType::Peer)
                    .peers(&flush.peers)
                    .tick(tick)
                    .build();
                let data = encode_message(&message);
                let lane = send_to_client(client, rtc_sender.as_ref(), &data);
                replicated_state.note_peers_sent(
                    client_id,
                    &flush.peers,
                    lane == StateLane::Lossy,
                    now_ms,
                );

                if perf::is_enabled() {
                    perf::log(
                        "peer_batch_send",
                        world_name,
                        json!({
                            "tick": tick,
                            "clientId": client_id,
                            "itemCount": flush.peers.len(),
                            "byteSize": data.len(),
                            "outboundQueueDepth": client.sender.len(),
                        }),
                    );
                }
            }
        }

        // The last word must arrive. State sent on the lossy lane that
        // nothing newer has followed is repeated here on the socket, after
        // this tick's flush so whatever just went out counts as the newer
        // one (see `LOSSY_SETTLE_MS`). A backed-up socket waits its turn:
        // what is owed keeps, and keeps being replaced by newer sends.
        for (client_id, client) in clients.iter() {
            if client.sender.control_len() > crate::STATE_FLUSH_MAX_SOCKET_BACKLOG {
                continue;
            }
            let entities = replicated_state.take_settled_entities(client_id, now_ms);
            if !entities.is_empty() {
                let message = Message::new(&MessageType::Entity)
                    .entities(&entities)
                    .tick(tick)
                    .build();
                let _ = client.sender.send(encode_message(&message));
            }
            let peers = replicated_state.take_settled_peers(client_id, now_ms);
            if !peers.is_empty() {
                let message = Message::new(&MessageType::Peer)
                    .peers(&peers)
                    .tick(tick)
                    .build();
                let _ = client.sender.send(encode_message(&message));
            }
        }

        replicated_state.set_gated_clients(gated_clients);
    }
}

// use log::info;
// use specs::{ReadExpect, System, WriteExpect};

// use crate::{
//     common::ClientFilter,
//     server::encode_message,
//     world::{profiler::Profiler, Clients, MessageQueue},
//     EncodedMessage, EncodedMessageQueue, MessageType, Transports,
// };

// pub struct BroadcastSystem;

// impl<'a> System<'a> for BroadcastSystem {
//     type SystemData = (
//         ReadExpect<'a, Transports>,
//         ReadExpect<'a, Clients>,
//         WriteExpect<'a, MessageQueue>,
//         WriteExpect<'a, EncodedMessageQueue>,
//         WriteExpect<'a, Profiler>,
//     );

//     fn run(&mut self, data: Self::SystemData) {
//         let (transports, clients, mut queue, mut encoded_queue, mut profiler) = data;

//         profiler.time("broadcast");

//         let all_messages: Vec<_> = queue.drain(..).collect();

//         let (chunk_messages, other_messages): (Vec<_>, Vec<_>) = all_messages
//             .into_iter()
//             .partition(|message| !message.0.chunks.is_empty());

//         encoded_queue.append(chunk_messages);
//         encoded_queue.process();

//         let done_messages = encoded_queue.receive();

//         let other_messages_encoded: Vec<_> = other_messages
//             .into_iter()
//             .map(|(message, filter)| (EncodedMessage(encode_message(&message)), filter))
//             .collect();

//         let all_messages: Vec<_> = done_messages
//             .into_iter()
//             .chain(other_messages_encoded.into_iter())
//             .collect();

//         if all_messages.is_empty() {
//             return;
//         }

//         for (encoded, filter) in all_messages {
//             transports.values().for_each(|recipient| {
//                 recipient.do_send(encoded.to_owned());
//             });

//             match &filter {
//                 ClientFilter::Direct(id) => {
//                     if let Some(client) = clients.get(id) {
//                         client.addr.do_send(encoded);
//                     }
//                 }
//                 ClientFilter::All => {
//                     clients.values().for_each(|client| {
//                         client.addr.do_send(encoded.to_owned());
//                     });
//                 }
//                 ClientFilter::Include(ids) => {
//                     clients.iter().for_each(|(id, client)| {
//                         if ids.contains(id) {
//                             client.addr.do_send(encoded.to_owned());
//                         }
//                     });
//                 }
//                 ClientFilter::Exclude(ids) => {
//                     clients.iter().for_each(|(id, client)| {
//                         if !ids.contains(id) {
//                             client.addr.do_send(encoded.to_owned());
//                         }
//                     });
//                 }
//             }
//         }

//         profiler.time_end("broadcast");
//     }
// }

#[cfg(test)]
mod tests {
    use specs::{Builder, WorldExt};
    use tokio::sync::mpsc;

    use super::*;
    use crate::{fragment_message, WsSender};

    #[test]
    fn large_loads_split_in_chunk_order_and_updates_cannot_jump_barriers() {
        use crate::{protocols, MessageQueues, EDITS_PER_FRAME};
        use prost::Message as _;

        let mut queues = MessageQueues::new();
        let mut load = Message::new(&MessageType::Load)
            .world_name("w")
            .tick(7)
            .build();
        for x in 0..100 {
            load.chunks.push(protocols::Chunk {
                x,
                voxels: vec![x as u8; 3000],
                ..Default::default()
            });
        }
        let mut edits = Message::new(&MessageType::Update).build();
        edits.updates = (0..201)
            .map(|vx| protocols::Update {
                vx,
                ..Default::default()
            })
            .collect();
        let mut refresh = load.clone();
        refresh.r#type = MessageType::Update as i32;
        for message in [
            load.clone(),
            edits.clone(),
            Message::new(&MessageType::Unload).build(),
            refresh.clone(),
        ] {
            queues.push((message, ClientFilter::All));
        }
        let mut parts = batch_messages(queues.drain_prioritized())
            .into_iter()
            .map(|(m, _)| m)
            .peekable();
        for expected in [
            load,
            edits,
            Message::new(&MessageType::Unload).build(),
            refresh,
        ] {
            let mut chunks = Vec::new();
            let mut updates = Vec::new();
            let mut pieces = 0;
            while parts
                .peek()
                .is_some_and(|part| part.r#type == expected.r#type)
            {
                let part = parts.next().unwrap();
                assert_eq!(part.world_name, expected.world_name);
                assert_eq!(part.tick, expected.tick);
                assert!(part.encoded_len() <= 8192);
                assert!(part.updates.len() <= EDITS_PER_FRAME);
                let wire = encode_message(&part);
                assert!(wire.len() <= 8192);
                let wire = if part.encoded_len() > 4096 {
                    let mut raw = Vec::new();
                    std::io::Read::read_to_end(
                        &mut lz4_flex::frame::FrameDecoder::new(&wire[..]),
                        &mut raw,
                    )
                    .unwrap();
                    raw
                } else {
                    wire
                };
                let decoded = crate::decode_message(&wire).unwrap();
                chunks.extend(decoded.chunks);
                updates.extend(decoded.updates);
                pieces += 1;
            }
            assert!(pieces > 0);
            assert_eq!(chunks, expected.chunks);
            assert_eq!(updates, expected.updates);
        }
        assert!(parts.next().is_none());
    }

    /// A client whose socket and RTC channel are both observable.
    fn client_with_rtc() -> (
        Client,
        mpsc::UnboundedReceiver<Vec<u8>>,
        mpsc::UnboundedReceiver<Vec<u8>>,
    ) {
        let (control_tx, control_rx) = mpsc::unbounded_channel();
        let (bulk_tx, _bulk_rx) = mpsc::unbounded_channel();
        let (rtc_tx, rtc_rx) = mpsc::unbounded_channel();
        let sender = WsSender::new(control_tx, bulk_tx);
        sender.attach_rtc(rtc_tx);
        let mut ecs = specs::World::new();
        let client = Client {
            id: "client".to_owned(),
            username: "client".to_owned(),
            entity: ecs.create_entity().build(),
            sender,
            motion_protocol: Default::default(),
        };
        (client, control_rx, rtc_rx)
    }

    fn drain(rx: &mut mpsc::UnboundedReceiver<Vec<u8>>) -> Vec<Vec<u8>> {
        std::iter::from_fn(|| rx.try_recv().ok()).collect()
    }

    #[test]
    fn a_voice_message_goes_out_the_tick_it_is_queued_and_on_no_shared_lane() {
        let voice = Message::new(&MessageType::Voice).build();
        assert!(is_immediate(&voice), "20 ms of sound cannot wait a tick");
        assert!(
            !can_batch(voice.r#type),
            "each message has its own listeners"
        );
        assert!(!is_bulk(voice.r#type));
        assert!(!should_send_to_transport(voice.r#type));
    }

    #[test]
    fn a_voice_frame_rides_rtc_and_falls_back_to_the_websocket() {
        let mut message = Message::new(&MessageType::Voice).build();
        message.voices = vec![crate::protocols::Voice {
            sender: "speaker".to_owned(),
            seq: 1,
            data: vec![9; crate::VOICE_MAX_FRAME_BYTES],
            end: false,
        }];
        let data = encode_message(&message);
        assert!(
            fits_one_datagram(data.len()),
            "the largest frame is one datagram"
        );

        let (client, mut control_rx, mut rtc_rx) = client_with_rtc();
        assert!(send_rtc(client.sender.rtc().as_ref(), &data));
        assert_eq!(drain(&mut rtc_rx), vec![data.clone()]);
        assert!(drain(&mut control_rx).is_empty());

        assert!(
            !send_rtc(None, &data),
            "no channel: the caller sends it on the socket"
        );
    }

    #[test]
    fn a_small_message_rides_rtc_whole() {
        let (client, mut control_rx, mut rtc_rx) = client_with_rtc();
        let data = vec![7u8; 1200];

        send_to_client(&client, client.sender.rtc().as_ref(), &data);

        assert_eq!(drain(&mut rtc_rx), vec![data]);
        assert!(drain(&mut control_rx).is_empty());
    }

    #[test]
    fn a_message_too_big_for_one_datagram_goes_over_the_websocket() {
        let (client, mut control_rx, mut rtc_rx) = client_with_rtc();
        let data = vec![7u8; 40_000];
        assert!(!fits_one_datagram(data.len()));

        send_to_client(&client, client.sender.rtc().as_ref(), &data);

        assert!(drain(&mut rtc_rx).is_empty());
        assert_eq!(drain(&mut control_rx), vec![data]);
    }

    #[test]
    fn what_rides_rtc_passes_the_channel_writer_unsplit() {
        // The data channel's writer runs `fragment_message` over everything
        // it is handed. Anything broadcast sends there must come out as the
        // one unchanged datagram, or the client sees nested fragments.
        let (client, _control_rx, mut rtc_rx) = client_with_rtc();
        for len in [1, 4_000, 15_991] {
            let data = vec![3u8; len];
            send_to_client(&client, client.sender.rtc().as_ref(), &data);
            for sent in drain(&mut rtc_rx) {
                assert_eq!(fragment_message(&sent), vec![sent.clone()]);
            }
        }
    }

    #[test]
    fn a_closed_rtc_channel_falls_back_to_the_websocket() {
        let (control_tx, mut control_rx) = mpsc::unbounded_channel();
        let (bulk_tx, _bulk_rx) = mpsc::unbounded_channel();
        let (rtc_tx, rtc_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let sender = WsSender::new(control_tx, bulk_tx);
        drop(rtc_rx);
        let mut ecs = specs::World::new();
        let client = Client {
            id: "client".to_owned(),
            username: "client".to_owned(),
            entity: ecs.create_entity().build(),
            sender,
            motion_protocol: Default::default(),
        };
        let data = vec![1u8; 64];

        send_to_client(&client, Some(&rtc_tx), &data);

        assert_eq!(drain(&mut control_rx), vec![data]);
    }
}
