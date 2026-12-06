use super::*;
use crate::LogRateLimiter;

#[derive(Serialize, Deserialize)]
struct OnLoadRequest {
    center: Vec2<i32>,
    direction: Vec2<f32>,
    chunks: Vec<Vec2<i32>>,
}

#[derive(Serialize, Deserialize)]
struct OnUnloadRequest {
    chunks: Vec<Vec2<i32>>,
}

#[derive(Serialize, Deserialize)]
struct OnEventRequest {
    name: String,
    payload: Value,
}

impl World {
    /// Handler for protobuf requests from clients.
    pub(crate) fn on_request(&mut self, client_id: &str, data: Message) {
        // State-before-command: any position packets staged ahead of this
        // request must be visible to its handler.
        self.apply_inbound_state();

        if perf::is_enabled() {
            self.write_resource::<WorldPerfMetrics>().record_message();
            if data.r#type == MessageType::Chat as i32 {
                if let Some(mut fields) = perf::chat_fields(&data) {
                    if let Value::Object(ref mut values) = fields {
                        values.insert("clientId".to_owned(), json!(client_id));
                        values.insert("tick".to_owned(), json!(self.stats().tick));
                    }
                    perf::log("chat_core_process", &self.name, fields);
                }
            }
        }
        let msg_type = MessageType::from_i32(data.r#type).unwrap();

        match msg_type {
            MessageType::Peer => self.on_peer(client_id, data),
            MessageType::Load => self.on_load(client_id, data),
            MessageType::Unload => self.on_unload(client_id, data),
            MessageType::Method => self.on_method(client_id, data),
            MessageType::Chat => self.on_chat(client_id, data),
            MessageType::Update => self.on_update(client_id, data),
            MessageType::Event => self.on_event(client_id, data),
            // Normally staged for the tick start (`InboundVoiceBuffer`);
            // this is the lane for a caller that hands one over directly.
            MessageType::Voice => self.on_voice(client_id, data),
            MessageType::Transport => {
                if self.transport_handle.is_none() {
                    warn!("Transport calls are being called, but no transport handlers set!");
                } else {
                    let handle = self.transport_handle.as_ref().unwrap().to_owned();

                    handle(
                        self,
                        serde_json::from_str(&data.json)
                            .expect("Something went wrong with the transport JSON value."),
                    );
                }
            }
            _ => {
                info!("Received message with unrecognized type: {:?}", msg_type);
            }
        }
    }

    /// Handler for `Peer` type messages.
    pub(super) fn on_peer(&mut self, client_id: &str, data: Message) {
        let client_ent = if let Some(client) = self.clients().get(client_id) {
            client.entity.to_owned()
        } else {
            return;
        };

        data.peers.into_iter().for_each(|peer| {
            let Peer {
                metadata, username, ..
            } = peer;

            {
                let mut names = self.write_component::<NameComp>();
                if let Some(n) = names.get_mut(client_ent) {
                    n.0 = username.to_owned();
                }
            }

            self.client_parser.clone()(self, &metadata, client_ent);

            if let Some(client) = self.clients_mut().get_mut(client_id) {
                client.username = username;
            }
        })
    }

    /// Handler for `Load` type messages.
    pub(super) fn on_load(&mut self, client_id: &str, data: Message) {
        let client_ent = if let Some(client) = self.clients().get(client_id) {
            client.entity.to_owned()
        } else {
            return;
        };

        let json: OnLoadRequest = match serde_json::from_str(&data.json) {
            Ok(json) => json,
            Err(_e) => {
                warn!("`on_load` error. Could not read JSON string: {}", data.json);
                return;
            }
        };

        let mut chunks = json.chunks;
        let mut center = json.center;
        if let Some(anchor) = self.observer_anchor_chunk(client_ent) {
            let radius = self.config().portal_observer_radius as i32;
            let asked = chunks.len();
            chunks.retain(|coords| {
                let dx = coords.0 - anchor.0;
                let dz = coords.1 - anchor.1;
                dx * dx + dz * dz <= radius * radius
            });
            if chunks.len() < asked {
                static CLAMP_LOG: LogRateLimiter = LogRateLimiter::new();
                if let Some(suppressed) = CLAMP_LOG.allow(5000) {
                    warn!(
                        "[portals] observer {} asked for {} chunk(s) past {} chunks from its frame \
                         in world {}; they are not sent (+{} similar line(s) suppressed)",
                        client_id,
                        asked - chunks.len(),
                        radius,
                        self.name,
                        suppressed
                    );
                }
            }
            center = anchor;
        }
        if chunks.is_empty() {
            return;
        }

        {
            let mut storage = self.write_component::<ChunkRequestsComp>();

            // Check for component existence
            if let Some(requests) = storage.get_mut(client_ent) {
                chunks.iter().for_each(|coords| {
                    requests.add(coords);
                });

                requests.set_center(&center);
                requests.set_direction(&json.direction);
                requests.sort();
            } else {
                warn!(
                    "Client entity doesn't have ChunkRequestsComp component: {}",
                    client_id
                );
                //TODO: We could re-add the component here, server doesn't panic now though
            }
        }
    }

    /// Handler for `Unload` type messages.
    pub(super) fn on_unload(&mut self, client_id: &str, data: Message) {
        let client_ent = if let Some(client) = self.clients().get(client_id) {
            client.entity.to_owned()
        } else {
            return;
        };

        let json: OnUnloadRequest = match serde_json::from_str(&data.json) {
            Ok(json) => json,
            Err(_e) => {
                warn!(
                    "`on_unload` error. Could not read JSON string: {}",
                    data.json
                );
                return;
            }
        };

        let chunks = json.chunks;
        if chunks.is_empty() {
            return;
        }

        {
            let mut storage = self.write_component::<ChunkRequestsComp>();

            if let Some(requests) = storage.get_mut(client_ent) {
                chunks.iter().for_each(|coords| {
                    requests.remove(coords);
                });
            }
        }

        {
            let mut interests = self.chunk_interest_mut();

            let mut to_remove = Vec::new();

            chunks.iter().for_each(|coords| {
                interests.remove(client_id, coords);

                if !interests.has_interests(coords) {
                    to_remove.push(coords);
                }
            });

            drop(interests);

            // Nobody wants these any more: drop their queued stages and
            // meshes, but let work already running land on the chunk, and
            // keep the stages of a chunk a neighbor is waiting on. Pulling
            // in-flight work out threw its result away and left neighbors
            // waiting on a stage nothing would run.
            to_remove.into_iter().for_each(|coords| {
                let is_awaited = self.chunks().listeners.contains_key(coords);
                self.pipeline_mut().release_unwanted(coords, is_awaited);
                self.mesher_mut().drop_queued(coords);
            })
        }
    }

    /// Handler for `Update` type messages.
    pub(super) fn on_update(&mut self, client_id: &str, data: Message) {
        let chunk_size = self.config().chunk_size;

        let writes: Vec<(Vec3<i32>, u32)> = {
            let chunks = self.chunks();
            let is_within = |vx: i32, vy: i32, vz: i32| {
                chunks.is_within_world(&ChunkUtils::map_voxel_to_chunk(vx, vy, vz, chunk_size))
            };

            if let Some(bulk) = data.bulk_update {
                let lengths = [
                    bulk.vx.len(),
                    bulk.vy.len(),
                    bulk.vz.len(),
                    bulk.voxels.len(),
                ];
                if lengths.iter().any(|length| *length != lengths[0]) {
                    warn!(
                        "Ignoring malformed bulk voxel update from {client_id}: \
                         vx/vy/vz/voxel lengths were {:?}",
                        lengths
                    );
                    return;
                }

                bulk.vx
                    .into_iter()
                    .zip(bulk.vy)
                    .zip(bulk.vz)
                    .zip(bulk.voxels)
                    .filter(|(((vx, vy), vz), _)| is_within(*vx, *vy, *vz))
                    .map(|(((vx, vy), vz), voxel)| (Vec3(vx, vy, vz), voxel))
                    .collect()
            } else {
                data.updates
                    .into_iter()
                    .filter(|update| is_within(update.vx, update.vy, update.vz))
                    .map(|update| (Vec3(update.vx, update.vy, update.vz), update.voxel))
                    .collect()
            }
        };

        // The game may refuse or prepare for some writes first (see
        // `set_raw_update_guard`).
        let guard = self
            .ecs()
            .try_fetch::<super::handles::RawUpdateGuard>()
            .map(|guard| guard.0.clone());
        let writes = match guard {
            Some(guard) if !writes.is_empty() => guard(self, client_id, writes),
            _ => writes,
        };

        let mut chunks = self.chunks_mut();
        for (voxel, raw) in writes {
            chunks.update_voxel(&voxel, raw);
        }
    }

    /// Handler for `Method` type messages.
    pub(super) fn on_method(&mut self, client_id: &str, data: Message) {
        if let Some(method) = data.method {
            self.dispatch_method(client_id, &method.name, &method.payload);
        }
    }

    /// Handler for `Event` type messages.
    pub(super) fn on_event(&mut self, client_id: &str, data: Message) {
        let client_ent = self.clients().get(client_id).map(|c| c.entity.to_owned());
        let is_transport = self.read_resource::<Transports>().contains_key(client_id);

        data.events.into_iter().for_each(|event| {
            let key = event.name.to_lowercase();
            if let Some(handle) = self.event_handles.get(&key).cloned() {
                handle(self, client_id, &event.payload);
                return;
            }

            if key == VOXELIZE_BUILTIN_RELAY_EVENT && !is_transport {
                if let Some(relayed) = self.relay_request(client_id, &event.payload) {
                    self.events_mut().dispatch(relayed);
                }
                return;
            }

            if !is_transport && !self.is_relayed_client_event(&key) {
                warn!(
                    "[event-relay] refused {} from {} in world {}: clients may only relay {:?}; nothing sent",
                    event.name,
                    client_id,
                    self.name,
                    self.relayed_client_events()
                );
                return;
            }

            let location = client_ent.and_then(|ent| {
                self.read_component::<CurrentChunkComp>()
                    .get(ent)
                    .map(|c| c.coords.clone())
            });

            let mut event_builder = if key == VOXELIZE_BUILTIN_SOUND_EFFECT_EVENT {
                let Ok(payload) = serde_json::from_str::<SoundEffectEvent>(&event.payload) else {
                    return;
                };
                Event::sound_effect(payload.source_client_id(client_id))
                    .filter(ClientFilter::Exclude(vec![client_id.to_owned()]))
            } else if is_transport {
                Event::new(&event.name).payload(event.payload)
            } else if key == VOXELIZE_BUILTIN_ARM_SWING_EVENT {
                Event::new(&key).payload(client_id.to_owned())
            } else {
                // The sender drew its own copy; peers get this one.
                Event::new(&key)
                    .payload(event.payload)
                    .filter(ClientFilter::Exclude(vec![client_id.to_owned()]))
            };
            if let Some(loc) = location {
                event_builder = event_builder.location(loc);
            }
            self.events_mut().dispatch(event_builder.build());
        });
    }

    /// Handler for `Chat` type messages. Commands go to the command handler
    /// and are never logged; every other line is public, so it joins the
    /// world's chat history (stamped with its position) before it is
    /// broadcast.
    pub(super) fn on_chat(&mut self, id: &str, mut data: Message) {
        if let Some(chat) = data.chat.clone() {
            let sender = chat.sender.clone();
            let body = chat.body.clone();

            info!("{}: {}", sender, body);

            let command_symbol = self.config().command_symbol.to_owned();

            if body.starts_with(&command_symbol) {
                if let Some(handle) = self.command_handle.to_owned() {
                    handle(self, id, body.strip_prefix(&command_symbol).unwrap());
                } else {
                    warn!("Clients are sending commands, but no command handler set.");
                }
            } else {
                // The game may read, rewrite or drop the line first (see
                // `set_chat_guard`).
                let guard = self
                    .ecs()
                    .try_fetch::<super::handles::ChatGuard>()
                    .map(|guard| guard.0.clone());
                if let (Some(guard), Some(chat)) = (guard, data.chat.as_mut()) {
                    if !guard(self, id, chat) {
                        return;
                    }
                }
                if let Some(chat) = data.chat.as_mut() {
                    self.log_inbound_chat(id, chat);
                }
                self.broadcast(data, ClientFilter::All);
            }
        }
    }

    pub(super) fn generate_init_message(
        &self,
        id: &str,
        saved_position: Option<[f32; 3]>,
        saved_direction: Option<[f32; 3]>,
        saved_is_flying: Option<bool>,
        saved_is_ghost: Option<bool>,
        saved_is_swimming: Option<bool>,
        is_for_transport: bool,
        known_registry_digest: Option<&str>,
    ) -> (Message, Vec<String>) {
        self.generate_timed_init_message(
            id,
            saved_position,
            saved_direction,
            saved_is_flying,
            saved_is_ghost,
            saved_is_swimming,
            is_for_transport,
            known_registry_digest,
            None,
        )
    }

    /// [`Self::generate_init_message`], with the join's `serverTiming` as the
    /// INIT's last key ([`crate::server::INIT_SERVER_TIMING_KEY`]).
    pub(super) fn generate_timed_init_message(
        &self,
        id: &str,
        saved_position: Option<[f32; 3]>,
        saved_direction: Option<[f32; 3]>,
        saved_is_flying: Option<bool>,
        saved_is_ghost: Option<bool>,
        saved_is_swimming: Option<bool>,
        is_for_transport: bool,
        known_registry_digest: Option<&str>,
        server_timing: Option<&crate::server::InitServerTiming>,
    ) -> (Message, Vec<String>) {
        let config = (*self.config()).to_owned();
        let mut json = HashMap::new();

        json.insert("id".to_owned(), json!(id));
        json.insert("options".to_owned(), json!(config));
        json.insert(
            "stats".to_owned(),
            json!(self.read_resource::<Stats>().get_stats()),
        );

        if let Some(pos) = saved_position {
            json.insert("savedPosition".to_owned(), json!(pos));
        }
        if let Some(dir) = saved_direction {
            json.insert("savedDirection".to_owned(), json!(dir));
        }
        if let Some(is_flying) = saved_is_flying {
            json.insert("savedIsFlying".to_owned(), json!(is_flying));
        }
        if let Some(is_ghost) = saved_is_ghost {
            json.insert("savedIsGhost".to_owned(), json!(is_ghost));
        }
        if let Some(is_swimming) = saved_is_swimming {
            json.insert("savedIsSwimming".to_owned(), json!(is_swimming));
        }

        if let Some(items) = &self.items {
            json.insert("items".to_owned(), items.to_client_json());
        }

        for (key, value) in &self.extra_init_data {
            json.insert(key.clone(), value.clone());
        }

        let portals = self.portals();
        if !portals.is_empty() {
            json.insert(PORTALS_INIT_KEY.to_owned(), json!(portals));
        }

        // The chat said before this client arrived, in the same message as
        // everything else it joins with: it lands ahead of any live line.
        if !is_for_transport {
            if let Some(history) = self.chat_history_for_init() {
                json.insert(CHAT_HISTORY_INIT_KEY.to_owned(), history);
            }
        }

        /* ------------------------ Loading other the clients ----------------------- */
        let ids = self.read_component::<IDComp>();
        let flags = self.read_component::<ClientFlag>();
        let names = self.read_component::<NameComp>();
        let metadatas = self.read_component::<MetadataComp>();

        let mut peers = vec![];

        for (pid, name, metadata, _) in (&ids, &names, &metadatas, &flags).join() {
            peers.push(PeerProtocol {
                id: pid.0.to_owned(),
                username: name.0.to_owned(),
                // Not `to_string`: a peer who moved last tick has a cleared
                // scratch map until the next tick fills it again.
                metadata: metadata.latest_json(),
            })
        }

        /* -------------------------- Loading entities -------------------------- */
        // Clients only receive block entities up front; positioned entities
        // stream in through the per-client interest sets in the entities-sending
        // system. Transports observe the whole world, so they get everything.
        let etypes = self.read_component::<ETypeComp>();
        let metadatas = self.read_component::<MetadataComp>();

        let mut entities = vec![];
        let mut entity_ids = vec![];

        for (id, etype, metadata) in (&ids, &etypes, &metadatas).join() {
            let is_block_entity = etype.0.starts_with("block::");

            if !is_block_entity && (!is_for_transport || metadata.is_empty()) {
                continue;
            }

            let j_str = metadata.to_string();

            entity_ids.push(id.0.to_owned());
            entities.push(EntityProtocol {
                operation: EntityOperation::Update,
                id: id.0.to_owned(),
                r#type: etype.0.to_owned(),
                metadata: Some(j_str),
                motion: None,
            });
        }

        drop(ids);
        drop(etypes);
        drop(metadatas);

        // The block registry is the bulk of INIT. A client whose JOIN named
        // this exact registry already holds it: say so instead of sending it.
        // Everyone else (old clients, transports, a stale or absent digest)
        // gets it in full, with the digest to name it by next time.
        let registry = self.init_registry();
        let payload = if !is_for_transport && registry.is_known_by(known_registry_digest) {
            json.insert(INIT_REGISTRY_DIGEST_KEY.to_owned(), json!(registry.digest));
            json.insert(INIT_REGISTRY_CACHED_KEY.to_owned(), json!(true));
            if let Some(timing) = server_timing {
                json.insert(
                    crate::server::INIT_SERVER_TIMING_KEY.to_owned(),
                    timing.to_value(),
                );
            }
            serde_json::to_string(&json)
        } else {
            json.insert(
                INIT_REGISTRY_LENGTH_KEY.to_owned(),
                json!(registry.utf16_len),
            );
            serde_json::to_string(&InitPayload {
                blocks: &registry.blocks,
                registry_digest: &registry.digest,
                rest: &json,
                server_timing,
            })
        }
        .expect("the INIT payload serializes");

        (
            Message::new(&MessageType::Init)
                .world_name(&self.name)
                .json(&payload)
                .peers(&peers)
                .entities(&entities)
                .build(),
            entity_ids,
        )
    }
}

/// The INIT JSON object: the cached, pre-serialized block registry spliced in
/// next to the per-join fields, without re-parsing or re-walking it. Field
/// order is part of the wire contract: the text always starts `{"blocks":`,
/// the registry text follows ([`INIT_REGISTRY_LENGTH_KEY`] says how long),
/// and `,"registryDigest":"<digest>"` comes right after it, so a client can
/// cut the registry text out and know the cut is exact.
#[derive(Serialize)]
struct InitPayload<'a> {
    blocks: &'a RawValue,
    #[serde(rename = "registryDigest")]
    registry_digest: &'a str,
    #[serde(flatten)]
    rest: &'a HashMap<String, Value>,
    /// Last, so its `buildMs` is taken after the registry text is written.
    #[serde(rename = "serverTiming", skip_serializing_if = "Option::is_none")]
    server_timing: Option<&'a crate::server::InitServerTiming>,
}
