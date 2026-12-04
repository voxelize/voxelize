//! `Chunks::update_passing_voxels`: a write the world need not keep (a mark
//! a game lays and takes back on its own) lands and is sent like any write,
//! but in a world that does not save it leaves a clean chunk clean, so the
//! chunk stays free to be evicted. Through `update_voxels` the same write
//! holds the chunk in memory for the life of the world.

use std::time::{Duration, Instant};

use crate::world::generators::FlatlandStage;
use crate::{Block, Registry, Vec2, Vec3, VoxelAccess, World, WorldConfig};

const STONE: u32 = 5;
const MARK: u32 = 6;

fn registry() -> Registry {
    let mut registry = Registry::new();
    registry.register_block(&Block::new("Stone").id(STONE).build());
    registry.register_block(&Block::new("Mark").id(MARK).build());
    registry
}

/// Ready chunks round the origin in a world that does not save.
fn world(name: &str) -> World {
    let config = WorldConfig::new()
        .saving(false)
        .min_chunk([-4, -4])
        .max_chunk([4, 4])
        .build();
    let mut world = World::new(name, &config);
    world.ecs_mut().insert(registry());
    world.pipeline_mut().add_stage(FlatlandStage::new());
    world.prepare();
    for x in -1..=1 {
        for z in -1..=1 {
            world.pipeline_mut().add_chunk(&Vec2(x, z), false);
        }
    }
    let deadline = Instant::now() + Duration::from_secs(60);
    while !world.chunks().is_update_footprint_ready(&Vec2(0, 0)) {
        world.tick();
        assert!(Instant::now() < deadline, "the chunks never got ready");
        std::thread::sleep(Duration::from_millis(1));
    }
    world
}

fn settle(world: &mut World) {
    let deadline = Instant::now() + Duration::from_secs(60);
    while world.chunks().pending_updates_count() > 0 {
        world.tick();
        assert!(Instant::now() < deadline, "the writes never all landed");
    }
}

#[test]
fn a_passing_mark_lands_and_leaves_an_unsaved_chunk_clean() {
    actix::System::new().block_on(async {
        let mut world = world("passing-writes-clean");
        assert!(!world.chunks().is_chunk_save_dirty(&Vec2(0, 0)));

        // Laid, and taken back: both land, and the chunk stays clean.
        world.chunks_mut().update_passing_voxels(&[(Vec3(3, 3, 3), MARK)]);
        settle(&mut world);
        assert_eq!(world.chunks().get_voxel(3, 3, 3), MARK);
        assert!(!world.chunks().is_chunk_save_dirty(&Vec2(0, 0)));

        world.chunks_mut().update_passing_voxels(&[(Vec3(3, 3, 3), 0)]);
        settle(&mut world);
        assert_eq!(world.chunks().get_voxel(3, 3, 3), 0);
        assert!(!world.chunks().is_chunk_save_dirty(&Vec2(0, 0)));

        // The same write on the kept lane dirties it, and a passing mark
        // laid afterwards leaves it dirty. (Every write stays in the one
        // chunk whose ring is resident: a write beside an unloaded chunk
        // waits parked.)
        world.chunks_mut().update_voxels(&[(Vec3(5, 3, 5), MARK)]);
        settle(&mut world);
        assert!(world.chunks().is_chunk_save_dirty(&Vec2(0, 0)));
        world.chunks_mut().update_passing_voxels(&[(Vec3(6, 3, 6), MARK)]);
        settle(&mut world);
        assert_eq!(world.chunks().get_voxel(6, 3, 6), MARK);
        assert!(world.chunks().is_chunk_save_dirty(&Vec2(0, 0)));
    });
}

#[test]
fn a_kept_write_over_a_passing_one_wins_and_dirties_the_chunk() {
    actix::System::new().block_on(async {
        let mut world = world("passing-writes-superseded");
        world.chunks_mut().update_passing_voxels(&[(Vec3(3, 3, 3), MARK)]);
        world.chunks_mut().update_voxels(&[(Vec3(3, 3, 3), STONE)]);
        settle(&mut world);
        assert_eq!(world.chunks().get_voxel(3, 3, 3), STONE);
        assert!(world.chunks().is_chunk_save_dirty(&Vec2(0, 0)));
    });
}
