//! Two worlds joined by one portal, made to be told apart at a glance: a
//! flat sand plain at noon, and green hills at a sunset that never ends.
//! The player spawns facing the frame (examples/client/src/portals.ts).
//!
//! The surface is at a known height in both, so each frame stands on the
//! ground and a player walks out of the far one onto it.
//!
//! Two actions change the gate while the server runs, sent by any client
//! (`network.action("portal-test:toggle")`): `portal-test:toggle` removes the
//! portal or links it again, and `portal-test:seal` has the server's portal
//! guard turn crossings away or let them through again.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use log::{info, warn};
use voxelize::{
    Chunk, ChunkStage, PortalEnd, PortalError, PortalFrame, PortalGuard, Resources, Server, Space,
    Vec3, VoxelAccess, World, WorldConfig,
};

pub const NEAR_WORLD: &str = "portal-near";
pub const FAR_WORLD: &str = "portal-far";
pub const PORTAL_ID: &str = "portal-test-gate";

/// The first block above the ground, in both worlds.
const SURFACE: i32 = 64;
const TIME_PER_DAY: u64 = 24000;

/// The block row both frames' obsidian stands in.
const FRAME_ROW: i32 = -8;

/// Both frames: three blocks wide and four tall, standing on the ground
/// eight blocks in front of spawn, their plane through the middle of the
/// obsidian so the frame looks alike from both sides. The near one faces
/// the spawn (+z); the far one faces away from it (-z), so a player walking
/// forward through the near frame keeps walking forward out of the far one,
/// from either side.
fn frame(normal_z: f32) -> PortalFrame {
    PortalFrame::new(
        [0.5, SURFACE as f32 + 2.0, FRAME_ROW as f32 + 0.5],
        [0.0, normal_z],
        3.0,
        4.0,
    )
}

/// Links the two worlds. Both must have been added to `server` already.
pub fn add_portal_test_gate(server: &mut Server) -> Result<(), PortalError> {
    server.add_portal(
        PORTAL_ID,
        PortalEnd::new(NEAR_WORLD, frame(1.0)),
        PortalEnd::new(FAR_WORLD, frame(-1.0)),
    )
}

/// Whether the gate turns crossings away, flipped by `portal-test:seal`.
#[derive(Clone, Default)]
pub struct GateSeal(Arc<AtomicBool>);

impl GateSeal {
    /// The server's portal guard: every crossing goes through unless the
    /// gate is sealed.
    pub fn guard(&self) -> PortalGuard {
        let is_sealed = Arc::clone(&self.0);
        Arc::new(move |_, _, portal| {
            if portal.id == PORTAL_ID && is_sealed.load(Ordering::Relaxed) {
                return Err("the gate is sealed; portal-test:seal opens it".to_owned());
            }
            Ok(())
        })
    }
}

/// Registers the actions that change the gate while the server runs.
pub fn add_portal_test_actions(server: &mut Server, seal: &GateSeal) {
    server.set_action_handle("portal-test:toggle", |_, server| {
        if server.remove_portal(PORTAL_ID).is_ok() {
            return;
        }
        if let Err(error) = add_portal_test_gate(server) {
            warn!("[portal-test] the gate could not link again: {error}");
        }
    });
    let is_sealed = Arc::clone(&seal.0);
    server.set_action_handle("portal-test:seal", move |_, _| {
        let was_sealed = is_sealed.fetch_xor(true, Ordering::Relaxed);
        info!(
            "[portal-test] the gate is {}",
            if was_sealed { "open" } else { "sealed" }
        );
    });
}

pub fn setup_portal_near_world() -> World {
    let config = config(TIME_PER_DAY as f32 / 2.0);
    let mut world = World::new(NEAR_WORLD, &config);
    world.pipeline_mut().add_stage(PortalTestStage {
        ground: "Sand",
        under: "Stone",
        has_hills: false,
        // A red path from spawn to the frame, the frame in obsidian, and an
        // orange tower behind it that the opening hides.
        markers: [
            line([0, SURFACE - 1, -7], [0, SURFACE - 1, 0], "Red Concrete"),
            frame_border(),
            line([0, SURFACE, -14], [0, SURFACE + 9, -14], "Orange Concrete"),
        ]
        .concat(),
    });
    world
}

pub fn setup_portal_far_world() -> World {
    let config = config(TIME_PER_DAY as f32 * 0.73);
    let mut world = World::new(FAR_WORLD, &config);
    world.pipeline_mut().add_stage(PortalTestStage {
        ground: "Grass Block",
        under: "Dirt",
        has_hills: true,
        // A blue path out of the frame, the frame in obsidian, and a yellow
        // tower down the path to look at through the near frame.
        markers: [
            line([0, SURFACE - 1, -20], [0, SURFACE - 1, -9], "Blue Concrete"),
            frame_border(),
            line([0, SURFACE, -22], [0, SURFACE + 11, -22], "Yellow Concrete"),
        ]
        .concat(),
    });
    world
}

fn config(time: f32) -> WorldConfig {
    WorldConfig::new()
        .min_chunk([-6, -6])
        .max_chunk([6, 6])
        .preload(true)
        .preload_radius(2)
        .time_per_day(TIME_PER_DAY)
        .default_time(time)
        .does_tick_time(false)
        .voice_range(Some(24.0))
        // As far as the example client draws its own world, so the window
        // shows all that is there to see once the player is through.
        .portal_observer_radius(8)
        .build()
}

type Marker = ([i32; 3], &'static str);

/// Every block on the straight run from `from` to `to`, along one axis.
fn line(from: [i32; 3], to: [i32; 3], block: &'static str) -> Vec<Marker> {
    let steps = (0..3).map(|i| (to[i] - from[i]).abs()).max().unwrap_or(0);
    (0..=steps)
        .map(|step| {
            let at =
                |i: usize| from[i] + (to[i] - from[i]).signum() * step.min((to[i] - from[i]).abs());
            ([at(0), at(1), at(2)], block)
        })
        .collect()
}

/// The posts and lintel around a frame's opening.
fn frame_border() -> Vec<Marker> {
    let top = SURFACE + 4;
    let z = FRAME_ROW;
    [
        line([-2, SURFACE, z], [-2, top, z], "Obsidian"),
        line([2, SURFACE, z], [2, top, z], "Obsidian"),
        line([-1, top, z], [1, top, z], "Obsidian"),
    ]
    .concat()
}

/// The ground of both test worlds: flat at [`SURFACE`] around the frame and
/// spawn, rolling into hills further out when `has_hills`, then markers.
struct PortalTestStage {
    ground: &'static str,
    under: &'static str,
    has_hills: bool,
    markers: Vec<Marker>,
}

impl PortalTestStage {
    /// The first block above the ground at a column.
    fn surface_at(&self, x: i32, z: i32) -> i32 {
        if !self.has_hills {
            return SURFACE;
        }
        // Flat out to 6 blocks around the clearing that holds spawn, the
        // frame and the path, then rising over the next 12.
        let outside_x = (x.abs() - 10).max(0);
        let outside_z = ((z - 6).max(0)).max(-28 - z);
        let ramp = ((outside_x.max(outside_z) - 6) as f64 / 12.0).clamp(0.0, 1.0);
        let wave = 7.0 + 5.0 * (x as f64 * 0.17).sin() * (z as f64 * 0.13).cos();
        SURFACE + (ramp * wave).round() as i32
    }
}

impl ChunkStage for PortalTestStage {
    fn name(&self) -> String {
        "PortalTest".to_owned()
    }

    fn process(&self, mut chunk: Chunk, resources: Resources, _: Option<Space>) -> Chunk {
        let id = |name: &str| resources.registry.get_block_by_name(name).id;
        let (ground, under) = (id(self.ground), id(self.under));
        let Vec3(min_x, _, min_z) = chunk.min;
        let Vec3(max_x, _, max_z) = chunk.max;

        for vx in min_x..max_x {
            for vz in min_z..max_z {
                let surface = self.surface_at(vx, vz);
                for vy in 0..surface - 1 {
                    chunk.set_voxel(vx, vy, vz, under);
                }
                chunk.set_voxel(vx, surface - 1, vz, ground);
            }
        }

        for &([x, y, z], block) in &self.markers {
            if (min_x..max_x).contains(&x) && (min_z..max_z).contains(&z) {
                chunk.set_voxel(x, y, z, id(block));
            }
        }

        chunk
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_line_runs_both_ways_and_includes_both_ends() {
        let up = line([0, 1, 5], [0, 3, 5], "Stone");
        assert_eq!(
            up.iter().map(|(at, _)| *at).collect::<Vec<_>>(),
            vec![[0, 1, 5], [0, 2, 5], [0, 3, 5]]
        );
        assert_eq!(line([0, 0, 0], [0, 0, -2], "Stone").len(), 3);
    }

    #[test]
    fn the_far_world_is_flat_where_the_frame_and_path_stand() {
        let stage = PortalTestStage {
            ground: "Grass Block",
            under: "Dirt",
            has_hills: true,
            markers: vec![],
        };
        for z in -22..=4 {
            for x in -3..=3 {
                assert_eq!(stage.surface_at(x, z), SURFACE, "at ({x}, {z})");
            }
        }
        assert!(stage.surface_at(40, -40) > SURFACE);
    }
}
