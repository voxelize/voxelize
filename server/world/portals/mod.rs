//! Portals: a frame in one world that opens onto a frame in another.
//!
//! A game links two frames with [`crate::Server::add_portal`] (or the
//! [`crate::AddPortal`] message once the server runs) and unlinks them with
//! [`crate::Server::remove_portal`]. Each world then holds its own end
//! ([`Portal`]), lists it in every INIT and pushes [`PORTALS_CHANGED`] when
//! its ends change, so its clients can draw the opening. Seeing through is
//! an observer: a second socket that joins the far world at the far frame
//! (`role: "observer"` in its JOIN) and receives what someone standing
//! there would, without being a player there. Walking through is the
//! [`PORTAL_CROSS_METHOD`] call: the world checks the body is at the frame,
//! asks the game's [`PortalGuard`], carries its pose through, and leaves the
//! pose for the far world to place the player at when it joins.

mod frame;
#[cfg(test)]
mod tests;

use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use hashbrown::HashMap;
use log::warn;
use serde::{Deserialize, Serialize};
use serde_json::json;
use specs::{Builder, Component, DenseVecStorage, Entity, Join, WorldExt};

pub use frame::{PortalFrame, PortalPose};

use super::World;
use crate::{
    AddrComp, ChunkRequestsComp, ChunkUtils, ClientFilter, ClientFlag, CurrentChunkComp,
    DirectionComp, IDComp, Message, MessageType, MetadataComp, MethodProtocol, PositionComp,
    RigidBodyComp, Vec2, Vec3, WsSender,
};

/// Method a player calls with `{"portal": "<id>"}` as its body passes
/// through that portal's frame. Answered with [`PORTAL_CROSSED_REPLY`], or
/// a `vox-builtin:method-rejected` naming why the crossing was refused.
pub const PORTAL_CROSS_METHOD: &str = "vox-builtin:portal-cross";

/// Reply to an accepted crossing: `{"portal", "world", "position",
/// "direction"}`, the world to join next and the pose to stand at there.
pub const PORTAL_CROSSED_REPLY: &str = "vox-builtin:portal-crossed";

/// INIT key listing the world's portal ends, when it has any.
pub const PORTALS_INIT_KEY: &str = "portals";

/// Pushed to every member of a world when a portal end there is added or
/// removed: `{"portals": [...]}`, the whole list as INIT carries it.
pub const PORTALS_CHANGED: &str = "vox-builtin:portals-changed";

/// How long an accepted crossing waits for its player to join the far world.
const ARRIVAL_TTL: Duration = Duration::from_secs(30);

/// The name an observer goes by inside the world it watches: never a
/// player's id, so the observer and the player behind it can both be there.
pub(crate) fn observer_member_id(client_id: &str) -> String {
    format!("observer:{client_id}")
}

/// One end of a portal being linked: the world it stands in and its frame.
#[derive(Clone, Debug)]
pub struct PortalEnd {
    pub world: String,
    pub frame: PortalFrame,
}

impl PortalEnd {
    pub fn new(world: &str, frame: PortalFrame) -> Self {
        Self {
            world: world.to_owned(),
            frame,
        }
    }
}

/// One world's end of a portal, as that world and its clients see it.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Portal {
    pub id: String,
    pub frame: PortalFrame,
    pub target_world: String,
    pub target_frame: PortalFrame,
}

/// The game's say over each crossing, asked once the engine has found the
/// player at the frame: `Err` refuses it, and its text is the reason the
/// player is told. Installed with `ServerBuilder::portal_guard`, it guards
/// every portal of every world the server runs.
///
/// ```no_run
/// # use std::sync::Arc;
/// # use voxelize::Server;
/// let server = Server::new()
///     .portal_guard(Arc::new(|_world, client_id, portal| {
///         if portal.id == "vault" && client_id != "keeper" {
///             return Err("the vault opens for its keeper only".to_owned());
///         }
///         Ok(())
///     }))
///     .build();
/// ```
pub type PortalGuard = Arc<dyn Fn(&mut World, &str, &Portal) -> Result<(), String> + Send + Sync>;

/// Why two frames could not be linked, or a link could not be removed.
#[derive(Debug, PartialEq)]
pub enum PortalError {
    DuplicateId {
        portal: String,
    },
    UnknownPortal {
        portal: String,
        linked: Vec<String>,
    },
    UnknownWorld {
        portal: String,
        world: String,
    },
    SameWorld {
        portal: String,
        world: String,
    },
    BadFrame {
        portal: String,
        world: String,
        reason: String,
    },
    MismatchedWorlds {
        portal: String,
        worlds: [String; 2],
    },
}

impl std::fmt::Display for PortalError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::DuplicateId { portal } => write!(
                f,
                "portal \"{portal}\" is already linked; give each portal its own id, or remove \
                 it first to move it"
            ),
            Self::UnknownPortal { portal, linked } => write!(
                f,
                "no portal \"{portal}\" is linked on this server; its portals are {linked:?}"
            ),
            Self::UnknownWorld { portal, world } => write!(
                f,
                "portal \"{portal}\" names world \"{world}\", which this server does not have; \
                 add the world before linking the portal"
            ),
            Self::SameWorld { portal, world } => write!(
                f,
                "portal \"{portal}\" has both ends in world \"{world}\"; a portal joins two worlds"
            ),
            Self::BadFrame {
                portal,
                world,
                reason,
            } => write!(
                f,
                "portal \"{portal}\" cannot open in world \"{world}\": its frame {reason}"
            ),
            Self::MismatchedWorlds { portal, worlds } => write!(
                f,
                "portal \"{portal}\" joins \"{}\" and \"{}\", whose chunks are not the same shape \
                 (chunk size, sub chunks, max height); a client crosses between worlds it draws \
                 with one set of chunk buffers",
                worlds[0], worlds[1]
            ),
        }
    }
}

impl std::error::Error for PortalError {}

/// An accepted crossing, waiting for its player to join the far world.
struct Arrival {
    portal: String,
    pose: PortalPose,
    accepted_at: Instant,
}

#[derive(Default)]
struct Directory {
    ends: HashMap<String, Vec<Portal>>,
    arrivals: HashMap<(String, String), Arrival>,
    guard: Option<PortalGuard>,
}

/// Every portal on the server, the crossings on their way and the game's
/// guard over them, shared by the server and all of its worlds.
#[derive(Clone, Default)]
pub struct PortalDirectory(Arc<RwLock<Directory>>);

impl PortalDirectory {
    pub(crate) fn has_id(&self, id: &str) -> bool {
        self.0
            .read()
            .unwrap()
            .ends
            .values()
            .flatten()
            .any(|portal| portal.id == id)
    }

    /// Every linked portal's id, sorted, each once.
    pub(crate) fn ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self
            .0
            .read()
            .unwrap()
            .ends
            .values()
            .flatten()
            .map(|portal| portal.id.clone())
            .collect();
        ids.sort();
        ids.dedup();
        ids
    }

    /// Links two ends both ways. The caller has checked them.
    pub(crate) fn link(&self, id: &str, a: PortalEnd, b: PortalEnd) {
        let mut directory = self.0.write().unwrap();
        for (here, there) in [(&a, &b), (&b, &a)] {
            directory
                .ends
                .entry(here.world.clone())
                .or_default()
                .push(Portal {
                    id: id.to_owned(),
                    frame: here.frame.clone(),
                    target_world: there.world.clone(),
                    target_frame: there.frame.clone(),
                });
        }
    }

    /// Removes both ends of `id`, returning the worlds they stood in.
    pub(crate) fn unlink(&self, id: &str) -> Vec<String> {
        let mut directory = self.0.write().unwrap();
        let mut worlds = vec![];
        directory.ends.retain(|world, portals| {
            let count = portals.len();
            portals.retain(|portal| portal.id != id);
            if portals.len() != count {
                worlds.push(world.clone());
            }
            !portals.is_empty()
        });
        worlds
    }

    pub(crate) fn set_guard(&self, guard: PortalGuard) {
        self.0.write().unwrap().guard = Some(guard);
    }

    fn guard(&self) -> Option<PortalGuard> {
        self.0.read().unwrap().guard.clone()
    }

    /// The portal ends standing in `world`.
    pub fn portals_in(&self, world: &str) -> Vec<Portal> {
        self.0
            .read()
            .unwrap()
            .ends
            .get(world)
            .cloned()
            .unwrap_or_default()
    }

    /// `world`'s end of the portal `id`.
    pub fn portal(&self, world: &str, id: &str) -> Option<Portal> {
        self.0
            .read()
            .unwrap()
            .ends
            .get(world)?
            .iter()
            .find(|portal| portal.id == id)
            .cloned()
    }

    /// Leaves `pose` for `client_id` to be placed at when it joins `world`.
    /// Crossings older than [`ARRIVAL_TTL`] whose player never came are
    /// given up here, each with a warning.
    fn expect_arrival(&self, world: &str, client_id: &str, portal: &str, pose: PortalPose) {
        let mut directory = self.0.write().unwrap();
        directory.arrivals.retain(|(world, client), arrival| {
            let is_live = arrival.accepted_at.elapsed() < ARRIVAL_TTL;
            if !is_live {
                warn!(
                    "[portals] {client} crossed portal {} {:?} ago and never joined {world}; \
                     its arrival pose {:?} is dropped",
                    arrival.portal,
                    arrival.accepted_at.elapsed(),
                    arrival.pose.position
                );
            }
            is_live
        });
        directory.arrivals.insert(
            (world.to_owned(), client_id.to_owned()),
            Arrival {
                portal: portal.to_owned(),
                pose,
                accepted_at: Instant::now(),
            },
        );
    }

    /// The pose a crossing left for `client_id` in `world`, taken once.
    fn take_arrival(&self, world: &str, client_id: &str) -> Option<(String, PortalPose)> {
        let arrival = self
            .0
            .write()
            .unwrap()
            .arrivals
            .remove(&(world.to_owned(), client_id.to_owned()))?;
        if arrival.accepted_at.elapsed() >= ARRIVAL_TTL {
            warn!(
                "[portals] {client_id} joined {world} {:?} after crossing portal {}, past the \
                 {:?} an arrival waits; it joins where the world would put it anyway",
                arrival.accepted_at.elapsed(),
                arrival.portal,
                ARRIVAL_TTL
            );
            return None;
        }
        Some((arrival.portal, arrival.pose))
    }
}

/// What makes a world member an observer: the portal it watches through.
/// An observer stands still at its end of that portal, receives what a
/// player standing there would, and is never a peer.
#[derive(Component, Debug, Clone)]
#[storage(DenseVecStorage)]
pub struct ObserverComp {
    pub portal: String,
}

#[derive(Deserialize)]
struct PortalCrossRequest {
    portal: String,
}

impl World {
    /// The portal ends standing in this world.
    pub fn portals(&self) -> Vec<Portal> {
        self.portal_directory().portals_in(&self.name)
    }

    pub(crate) fn portal_directory(&self) -> PortalDirectory {
        PortalDirectory::clone(&self.read_resource::<PortalDirectory>())
    }

    pub(crate) fn share_portal_directory(&mut self, directory: &PortalDirectory) {
        self.ecs_mut().insert(directory.clone());
    }

    /// Whether the member `id` watches this world through a portal.
    pub fn is_observer(&self, id: &str) -> bool {
        let Some(entity) = self.clients().get(id).map(|client| client.entity) else {
            return false;
        };
        self.read_component::<ObserverComp>().contains(entity)
    }

    /// The chunk an observer's frame stands in, if `entity` is an observer:
    /// the centre of everything it may load.
    pub(crate) fn observer_anchor_chunk(&self, entity: Entity) -> Option<Vec2<i32>> {
        if !self.read_component::<ObserverComp>().contains(entity) {
            return None;
        }
        let position = self.read_component::<PositionComp>().get(entity)?.0.clone();
        Some(ChunkUtils::map_voxel_to_chunk(
            position.0.floor() as i32,
            position.1.floor() as i32,
            position.2.floor() as i32,
            self.config().chunk_size,
        ))
    }

    /// Adds an observer at this world's end of `portal`: a member that
    /// receives chunks, peers, entities and voices around the frame. The
    /// server has checked the portal stands here.
    pub(crate) fn add_observer(
        &mut self,
        member_id: &str,
        client_id: &str,
        sender: &WsSender,
        portal: &str,
        registry_digest: Option<&str>,
    ) {
        let Some(end) = self.portal_directory().portal(&self.name, portal) else {
            warn!(
                "[portals] {client_id} asked to observe {} through portal {portal}, which does \
                 not stand there; nothing joined",
                self.name
            );
            return;
        };
        let [x, y, z] = end.frame.center;
        let [nx, ny, nz] = end.frame.normal;

        let existing = self.clients().get(member_id).map(|client| client.entity);
        let entity = match existing {
            Some(entity) => {
                if let Some(addr) = self.write_component::<AddrComp>().get_mut(entity) {
                    *addr = AddrComp::new(sender);
                }
                entity
            }
            None => self
                .ecs_mut()
                .create_entity()
                .with(IDComp::new(member_id))
                .with(AddrComp::new(sender))
                .with(ChunkRequestsComp::default())
                .with(CurrentChunkComp::default())
                .with(MetadataComp::default())
                .with(PositionComp::new(x, y, z))
                .with(DirectionComp::new(nx, ny, nz))
                .build(),
        };
        let _ = self.write_component::<ObserverComp>().insert(
            entity,
            ObserverComp {
                portal: portal.to_owned(),
            },
        );

        self.bookkeeping_mut().remove_client(member_id);
        self.write_resource::<crate::ReplicatedStateBuffer>()
            .remove_client(member_id);
        // Every peer is re-announced so the observer sees the ones standing
        // still too.
        {
            let flags = self.ecs().read_storage::<ClientFlag>();
            let mut metadatas = self.ecs().write_storage::<MetadataComp>();
            for (metadata, _) in (&mut metadatas, &flags).join() {
                metadata.mark_dirty();
            }
        }

        let (init_message, init_entity_ids) = self.generate_init_message(
            client_id,
            None,
            None,
            None,
            None,
            None,
            false,
            registry_digest,
        );

        self.clients_mut().insert(
            member_id.to_owned(),
            crate::Client {
                id: member_id.to_owned(),
                entity,
                username: String::new(),
                sender: sender.clone(),
                motion_protocol: crate::MotionProtocol::default(),
            },
        );
        self.entity_ids_mut()
            .insert(member_id.to_owned(), entity.id());
        {
            let tick = self.read_resource::<crate::Stats>().tick;
            let mut bookkeeping = self.bookkeeping_mut();
            for entity_id in init_entity_ids {
                bookkeeping.interests.track(member_id, &entity_id, tick);
            }
        }
        sender.send_init(crate::encode_message(&init_message));
        log::info!(
            "{client_id} observes world {} through portal {portal}",
            self.name
        );
    }

    /// Removes an observer: no LEAVE goes out, since no client ever saw it
    /// as a peer.
    pub(crate) fn remove_observer(&mut self, member_id: &str) {
        let Some(client) = self.clients_mut().remove(member_id) else {
            return;
        };
        self.entity_ids_mut().remove(member_id);
        self.chunk_interest_mut().remove_client(member_id);
        self.bookkeeping_mut().remove_client(member_id);
        self.inbound_state.remove_client(member_id);
        self.write_resource::<crate::VoiceRoom>()
            .remove_client(member_id);
        self.write_resource::<crate::ReplicatedStateBuffer>()
            .remove_client(member_id);
        if let Err(error) = self.ecs().entities().delete(client.entity) {
            warn!("[portals] could not delete observer {member_id}: {error:?}");
        }
        self.ecs_mut().maintain();
        log::info!("{member_id} stopped observing world {}", self.name);
    }

    /// Catches this world up with its portal ends: lets go of the observers
    /// watching through an end in `removed` (by id, since a portal moved
    /// under the same id is a removal and a new link), then sends every
    /// member the ends now standing here as [`PORTALS_CHANGED`].
    pub(crate) fn refresh_portals(&mut self, removed: &[String]) {
        let stranded: Vec<String> = {
            let observers = self.read_component::<ObserverComp>();
            self.clients()
                .iter()
                .filter(|(_, client)| {
                    observers
                        .get(client.entity)
                        .is_some_and(|observer| removed.contains(&observer.portal))
                })
                .map(|(member_id, _)| member_id.clone())
                .collect()
        };
        for member_id in stranded {
            self.remove_observer(&member_id);
        }
        let payload = json!({ PORTALS_INIT_KEY: self.portals() });
        self.broadcast(
            Message::new(&MessageType::Method)
                .method(MethodProtocol {
                    name: PORTALS_CHANGED.to_owned(),
                    payload: payload.to_string(),
                })
                .build(),
            ClientFilter::All,
        );
    }

    /// Places a player who crossed into this world at the pose the crossing
    /// carried through, before its INIT is built.
    pub(crate) fn place_portal_arrival(&mut self, client_id: &str, entity: Entity) {
        let Some((portal, pose)) = self.portal_directory().take_arrival(&self.name, client_id)
        else {
            return;
        };
        let [x, y, z] = pose.position;
        let [dx, dy, dz] = pose.direction;
        if let Some(position) = self.write_component::<PositionComp>().get_mut(entity) {
            position.0 = Vec3(x, y, z);
        }
        if let Some(direction) = self.write_component::<DirectionComp>().get_mut(entity) {
            direction.0 = Vec3(dx, dy, dz);
        }
        if let Some(body) = self.write_component::<RigidBodyComp>().get_mut(entity) {
            body.0.set_position(x, y, z);
        }
        log::info!(
            "{client_id} arrived in {} through portal {portal} at {:?}",
            self.name,
            pose.position
        );
    }

    /// Handles [`PORTAL_CROSS_METHOD`].
    pub(crate) fn cross_portal(&mut self, client_id: &str, payload: &str) {
        let Ok(request) = serde_json::from_str::<PortalCrossRequest>(payload) else {
            return self.reject_method(
                client_id,
                PORTAL_CROSS_METHOD,
                "payload must be {\"portal\": \"<portal id>\"}",
            );
        };
        let Some(portal) = self.portal_directory().portal(&self.name, &request.portal) else {
            let ids: Vec<String> = self.portals().into_iter().map(|portal| portal.id).collect();
            return self.reject_method(
                client_id,
                PORTAL_CROSS_METHOD,
                &format!(
                    "no portal \"{}\" stands in this world; its portals are {:?}",
                    request.portal, ids
                ),
            );
        };
        if self.is_observer(client_id) {
            return self.reject_method(
                client_id,
                PORTAL_CROSS_METHOD,
                "an observer only watches; the player's own socket crosses",
            );
        }
        let Some(entity) = self.clients().get(client_id).map(|client| client.entity) else {
            return self.reject_method(
                client_id,
                PORTAL_CROSS_METHOD,
                "only a player in this world can cross its portals",
            );
        };
        let pose = {
            let positions = self.read_component::<PositionComp>();
            let directions = self.read_component::<DirectionComp>();
            positions
                .get(entity)
                .zip(directions.get(entity))
                .map(|(position, direction)| (position.0.to_arr(), direction.0.to_arr()))
        };
        let Some((position, direction)) = pose else {
            return self.reject_method(
                client_id,
                PORTAL_CROSS_METHOD,
                "this player has no pose in the world yet",
            );
        };

        let tolerance = self.config().portal_cross_tolerance;
        let distance = portal.frame.distance_to(position);
        if distance > tolerance {
            return self.reject_method(
                client_id,
                PORTAL_CROSS_METHOD,
                &format!(
                    "not at portal \"{}\": {:.1} blocks away, and a crossing is accepted within \
                     {:.1}",
                    portal.id, distance, tolerance
                ),
            );
        }
        if let Some(guard) = self.portal_directory().guard() {
            if let Err(reason) = guard(self, client_id, &portal) {
                return self.reject_method(client_id, PORTAL_CROSS_METHOD, &reason);
            }
        }

        let exit = portal.frame.transform_pose_to(
            &portal.target_frame,
            &PortalPose {
                position,
                direction,
            },
        );
        self.portal_directory().expect_arrival(
            &portal.target_world,
            client_id,
            &portal.id,
            exit.clone(),
        );
        self.reply_to_method(
            client_id,
            PORTAL_CROSSED_REPLY,
            json!({
                "portal": portal.id,
                "world": portal.target_world,
                "position": exit.position,
                "direction": exit.direction,
            }),
        );
    }
}
