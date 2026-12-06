//! Linking and unlinking portals, before the server starts and while it
//! runs (see `world::portals`).

use actix::{Context, Handler, Message as ActixMessage, MessageResult};
use log::info;

use super::Server;
use crate::world::{PortalEnd, PortalError, PortalsChanged};

/// [`Server::add_portal`] on a running server.
///
/// ```no_run
/// # use voxelize::{AddPortal, PortalEnd, PortalFrame, Server};
/// # async fn link(server: actix::Addr<Server>) {
/// server
///     .send(AddPortal {
///         id: "instance-door".to_owned(),
///         a: PortalEnd::new("meadow", PortalFrame::new([0.5, 66.0, 4.0], [0.0, -1.0], 3.0, 4.0)),
///         b: PortalEnd::new("instance-7", PortalFrame::new([0.5, 40.0, 0.0], [1.0, 0.0], 3.0, 4.0)),
///     })
///     .await
///     .expect("the server is running")
///     .expect("the door links");
/// # }
/// ```
#[derive(ActixMessage)]
#[rtype(result = "Result<(), PortalError>")]
pub struct AddPortal {
    pub id: String,
    pub a: PortalEnd,
    pub b: PortalEnd,
}

/// [`Server::remove_portal`] on a running server.
#[derive(ActixMessage)]
#[rtype(result = "Result<(), PortalError>")]
pub struct RemovePortal {
    pub id: String,
}

impl Handler<AddPortal> for Server {
    type Result = MessageResult<AddPortal>;

    fn handle(&mut self, msg: AddPortal, _: &mut Context<Self>) -> Self::Result {
        MessageResult(self.add_portal(&msg.id, msg.a, msg.b))
    }
}

impl Handler<RemovePortal> for Server {
    type Result = MessageResult<RemovePortal>;

    fn handle(&mut self, msg: RemovePortal, _: &mut Context<Self>) -> Self::Result {
        MessageResult(self.remove_portal(&msg.id))
    }
}

impl Server {
    /// Links a frame in one world to a frame in another, both ways: a
    /// player on either side of either frame sees the other world through
    /// it and walks out of the same side of the other frame by walking into
    /// this one. Both worlds must be added first and cut their chunks the
    /// same way. The players in both worlds are told at once; on a running
    /// server, send [`AddPortal`].
    ///
    /// ```no_run
    /// # use voxelize::{PortalEnd, PortalFrame, Server};
    /// # let mut server = Server::new().build();
    /// server
    ///     .add_portal(
    ///         "gate",
    ///         PortalEnd::new("meadow", PortalFrame::new([0.5, 66.5, 4.0], [0.0, -1.0], 3.0, 4.0)),
    ///         PortalEnd::new("canyon", PortalFrame::new([10.5, 80.5, 0.0], [1.0, 0.0], 3.0, 4.0)),
    ///     )
    ///     .expect("the gate links");
    /// ```
    pub fn add_portal(&mut self, id: &str, a: PortalEnd, b: PortalEnd) -> Result<(), PortalError> {
        if self.portal_directory.has_id(id) {
            return Err(PortalError::DuplicateId {
                portal: id.to_owned(),
            });
        }
        for end in [&a, &b] {
            if !self.worlds.contains_key(&end.world) {
                return Err(PortalError::UnknownWorld {
                    portal: id.to_owned(),
                    world: end.world.clone(),
                });
            }
            if let Some(reason) = end.frame.defect() {
                return Err(PortalError::BadFrame {
                    portal: id.to_owned(),
                    world: end.world.clone(),
                    reason,
                });
            }
        }
        if a.world == b.world {
            return Err(PortalError::SameWorld {
                portal: id.to_owned(),
                world: a.world.clone(),
            });
        }
        let is_same_shape = match (
            self.world_entries.get(&a.world),
            self.world_entries.get(&b.world),
        ) {
            (Some(ea), Some(eb)) => ea
                .config_fingerprint
                .has_chunk_shape_of(&eb.config_fingerprint),
            _ => false,
        };
        if !is_same_shape {
            return Err(PortalError::MismatchedWorlds {
                portal: id.to_owned(),
                worlds: [a.world.clone(), b.world.clone()],
            });
        }
        info!("Portal {} links {} and {}", id, a.world, b.world);
        let worlds = [a.world.clone(), b.world.clone()];
        self.portal_directory.link(id, a, b);
        self.announce_portals(&worlds, &[]);
        Ok(())
    }

    /// Unlinks both ends of the portal `id`. Players in both worlds are
    /// told, and whoever watched through it is let go; a crossing already
    /// accepted still lands. To move a portal, remove it and add it again.
    /// On a running server, send [`RemovePortal`].
    pub fn remove_portal(&mut self, id: &str) -> Result<(), PortalError> {
        let worlds = self.portal_directory.unlink(id);
        if worlds.is_empty() {
            return Err(PortalError::UnknownPortal {
                portal: id.to_owned(),
                linked: self.portal_directory.ids(),
            });
        }
        info!("Portal {} between {} is removed", id, worlds.join(" and "));
        self.announce_portals(&worlds, &[id.to_owned()]);
        Ok(())
    }

    /// Removes every portal with an end in `world`, which is going away.
    pub(crate) fn remove_portals_of(&mut self, world: &str) {
        for portal in self.portal_directory.portals_in(world) {
            info!(
                "Portal {} led from {} to {}, which is going away; it is removed",
                portal.id, portal.target_world, world
            );
            let worlds = self.portal_directory.unlink(&portal.id);
            self.announce_portals(&worlds, &[portal.id]);
        }
    }

    fn announce_portals(&self, worlds: &[String], removed: &[String]) {
        for world in worlds {
            if let Some(addr) = self.worlds.get(world) {
                addr.do_send(PortalsChanged {
                    removed: removed.to_vec(),
                });
            }
        }
    }
}
