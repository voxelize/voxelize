//! Removal and reflood against a from-scratch relight. A BFS light field is a
//! pure function of the blocks and their emitters, so after any edit every
//! voxel must read exactly what flooding the finished world from nothing
//! gives. These mirror the client's `light-seams.test.ts` so the two light
//! engines stay in step.

use std::collections::VecDeque;

use super::*;
use crate::{
    Block, BlockConditionalPart, BlockDynamicPattern, BlockRule, BlockRuleLogic, BlockSimpleRule,
    Chunk,
    ChunkOptions, Chunks, Registry, Vec2, Vec3, VoxelAccess, WorldConfig,
};

const AIR: u32 = 0;
const STONE: u32 = 1;
const TORCH: u32 = 2;
const DIM_LAMP: u32 = 3;
const SWITCH_LAMP: u32 = 4;
const WARM_LAMP: u32 = 5;
const STAGED_WIRE: u32 = 6;
const AMBER_PANE: u32 = 7;
const AZURE_PANE: u32 = 8;
const WHITE_LAMP: u32 = 9;

const TORCH_LEVEL: u32 = 15;
const DIM_LEVEL: u32 = 6;

const FLOOR_Y: i32 = 4;
const Y: i32 = FLOOR_Y + 1;
const MAX_HEIGHT: usize = 16;
const MIN_CHUNK: [i32; 2] = [-3, -2];
const MAX_CHUNK: [i32; 2] = [3, 2];

const COLORS: [LightColor; 3] = [RED, GREEN, BLUE];

fn lamp(name: &str, id: u32, r: u32, g: u32, b: u32) -> Block {
    Block::new(name)
        .id(id)
        .is_passable(true)
        .is_transparent(true)
        .red_light_level(r)
        .green_light_level(g)
        .blue_light_level(b)
        .build()
}

/// Lit at stage 1, dark otherwise: a lamp its owner switches.
fn switch_lamp() -> Block {
    let part = |rule: BlockRule, level: u32| BlockConditionalPart {
        rule,
        is_transparent: [true; 6],
        red_light_level: Some(level),
        green_light_level: Some(level),
        blue_light_level: Some(level),
        ..Default::default()
    };
    Block::new("Switch Lamp")
        .id(SWITCH_LAMP)
        .is_passable(true)
        .is_transparent(true)
        .dynamic_patterns(&[BlockDynamicPattern {
            parts: vec![
                part(
                    BlockRule::Simple(BlockSimpleRule {
                        offset: Vec3(0, 0, 0),
                        id: None,
                        rotation: None,
                        stage: Some(1),
                    }),
                    TORCH_LEVEL,
                ),
                part(BlockRule::None, 0),
            ],
        }])
        .build()
}

/// Glows by its stage, the way a powered wire does: a dark part, then one
/// part per stage guarded on that stage and on nothing sitting on top of it.
fn staged_wire() -> Block {
    let stage_rule = |stage: u32| {
        BlockRule::Simple(BlockSimpleRule {
            offset: Vec3(0, 0, 0),
            id: None,
            rotation: None,
            stage: Some(stage),
        })
    };
    let uncovered = BlockRule::Combination {
        logic: BlockRuleLogic::Not,
        rules: vec![BlockRule::Simple(BlockSimpleRule {
            offset: Vec3(0, 1, 0),
            id: Some(STONE),
            rotation: None,
            stage: None,
        })],
    };
    let mut parts = vec![BlockConditionalPart {
        rule: stage_rule(0),
        is_transparent: [true; 6],
        ..Default::default()
    }];
    parts.extend((1..=15).map(|stage| BlockConditionalPart {
        rule: BlockRule::Combination {
            logic: BlockRuleLogic::And,
            rules: vec![stage_rule(stage), uncovered.clone()],
        },
        is_transparent: [true; 6],
        red_light_level: Some(stage),
        green_light_level: Some(stage / 2),
        blue_light_level: Some(1),
        ..Default::default()
    }));
    Block::new("Staged Wire")
        .id(STAGED_WIRE)
        .is_passable(true)
        .is_transparent(true)
        .dynamic_patterns(&[BlockDynamicPattern { parts }])
        .build()
}

fn registry() -> Registry {
    let mut registry = Registry::new();
    registry.register_block(&Block::new("Stone").id(STONE).build());
    registry.register_block(&lamp(
        "Torch",
        TORCH,
        TORCH_LEVEL,
        TORCH_LEVEL - 1,
        TORCH_LEVEL - 4,
    ));
    registry.register_block(&lamp("Dim Lamp", DIM_LAMP, DIM_LEVEL, DIM_LEVEL, DIM_LEVEL));
    registry.register_block(&switch_lamp());
    registry.register_block(&lamp("Warm Lamp", WARM_LAMP, 12, 7, 2));
    registry.register_block(&staged_wire());
    registry.register_block(&pane("Amber Pane", AMBER_PANE, [0, 2, 8]));
    registry.register_block(&pane("Azure Pane", AZURE_PANE, [8, 3, 0]));
    registry.register_block(&lamp("White Lamp", WHITE_LAMP, 15, 15, 15));
    registry
}

/// A see-through pane that takes `filter` levels off red, green and blue.
fn pane(name: &str, id: u32, filter: [u8; 3]) -> Block {
    Block::new(name)
        .id(id)
        .is_transparent(true)
        .is_see_through(true)
        .light_filter(filter)
        .build()
}

fn config() -> WorldConfig {
    WorldConfig::new()
        .chunk_size(16)
        .max_height(MAX_HEIGHT)
        .sub_chunks(2)
        .max_light_level(15)
        .min_chunk(MIN_CHUNK)
        .max_chunk(MAX_CHUNK)
        .build()
}

struct World {
    chunks: Chunks,
    registry: Registry,
    config: WorldConfig,
}

impl World {
    /// A slab of chunks: a stone floor, air above, no sunlight.
    fn new() -> Self {
        let config = config();
        let mut chunks = Chunks::new(&config);
        for cx in MIN_CHUNK[0]..=MAX_CHUNK[0] {
            for cz in MIN_CHUNK[1]..=MAX_CHUNK[1] {
                let mut chunk = Chunk::new(
                    "light-test",
                    cx,
                    cz,
                    &ChunkOptions {
                        size: 16,
                        max_height: MAX_HEIGHT,
                        sub_chunks: 2,
                    },
                );
                for x in 0..16 {
                    for z in 0..16 {
                        chunk.set_voxel(cx * 16 + x, FLOOR_Y, cz * 16 + z, STONE);
                    }
                }
                chunks.add(chunk);
            }
        }
        Self {
            chunks,
            registry: registry(),
            config,
        }
    }

    fn emission(&self, id: u32, pos: [i32; 3], color: &LightColor) -> u32 {
        self.registry.get_block_by_id(id).get_torch_light_level_at(
            &Vec3(pos[0], pos[1], pos[2]),
            &self.chunks,
            color,
        )
    }

    fn light(&self, pos: [i32; 3], color: &LightColor) -> u32 {
        self.chunks.get_torch_light(pos[0], pos[1], pos[2], color)
    }

    /// One batch of edits, lit the way `process_pending_updates` lights it:
    /// removals for every lit cell that changed, then floods from the new
    /// emitters and from the neighbours of any cell that opened up.
    fn edit(&mut self, edits: &[([i32; 3], u32, u32)]) {
        let mut removals: Vec<Vec<Vec3<i32>>> = vec![vec![]; 3];
        let mut opened = vec![];
        for &([x, y, z], id, stage) in edits {
            let was_opaque = self
                .registry
                .get_block_by_id(self.chunks.get_voxel(x, y, z))
                .is_opaque;
            for (index, color) in COLORS.iter().enumerate() {
                if self.chunks.get_torch_light(x, y, z, color) > 0 {
                    removals[index].push(Vec3(x, y, z));
                }
            }
            self.chunks.set_voxel(x, y, z, id);
            self.chunks.set_voxel_stage(x, y, z, stage);
            if was_opaque && !self.registry.get_block_by_id(id).is_opaque {
                opened.push([x, y, z]);
            }
        }

        for (index, color) in COLORS.iter().enumerate() {
            Lights::remove_lights(
                &mut self.chunks,
                &removals[index],
                color,
                &self.config,
                &self.registry,
            );
        }

        for color in COLORS.iter() {
            let mut queue = VecDeque::new();
            for &([x, y, z], id, _) in edits {
                let level = self.emission(id, [x, y, z], color);
                if level > 0 {
                    if self.chunks.get_torch_light(x, y, z, color) < level {
                        self.chunks.set_torch_light(x, y, z, level, color);
                    }
                    queue.push_back(LightNode {
                        voxel: [x, y, z],
                        level,
                    });
                }
            }
            for &[x, y, z] in &opened {
                for [ox, oy, oz] in VOXEL_NEIGHBORS {
                    let n = [x + ox, y + oy, z + oz];
                    let level = self.light(n, color);
                    if level > 0 {
                        queue.push_back(LightNode { voxel: n, level });
                    }
                }
            }
            Lights::flood_light(
                &mut self.chunks,
                queue,
                color,
                &self.registry,
                &self.config,
                None,
                None,
            );
        }
    }

    fn voxels(&self) -> impl Iterator<Item = [i32; 3]> {
        let (x0, x1) = (MIN_CHUNK[0] * 16, (MAX_CHUNK[0] + 1) * 16);
        let (z0, z1) = (MIN_CHUNK[1] * 16, (MAX_CHUNK[1] + 1) * 16);
        (x0..x1).flat_map(move |x| {
            (0..MAX_HEIGHT as i32).flat_map(move |y| (z0..z1).map(move |z| [x, y, z]))
        })
    }

    /// The same blocks, lit from nothing but their emitters.
    fn relit_from_scratch(&self) -> World {
        let mut fresh = World::new();
        for pos in self.voxels() {
            let [x, y, z] = pos;
            let id = self.chunks.get_voxel(x, y, z);
            if id != AIR || fresh.chunks.get_voxel(x, y, z) != AIR {
                fresh.chunks.set_voxel(x, y, z, id);
                fresh
                    .chunks
                    .set_voxel_stage(x, y, z, self.chunks.get_voxel_stage(x, y, z));
            }
        }
        for color in COLORS.iter() {
            let mut queue = VecDeque::new();
            for pos in fresh.voxels().collect::<Vec<_>>() {
                let [x, y, z] = pos;
                let level = fresh.emission(fresh.chunks.get_voxel(x, y, z), pos, color);
                if level > 0 {
                    fresh.chunks.set_torch_light(x, y, z, level, color);
                    queue.push_back(LightNode { voxel: pos, level });
                }
            }
            Lights::flood_light(
                &mut fresh.chunks,
                queue,
                color,
                &fresh.registry,
                &fresh.config,
                None,
                None,
            );
        }
        fresh
    }

    fn seams(&self) -> Vec<String> {
        let truth = self.relit_from_scratch();
        let mut seams = vec![];
        for pos in self.voxels() {
            for color in COLORS.iter() {
                let (got, want) = (self.light(pos, color), truth.light(pos, color));
                if got != want {
                    seams.push(format!("{color:?} {pos:?} {got}≠{want}"));
                }
            }
        }
        seams
    }
}

/// Lights one chunk the way a Load pass does: from a space built around it
/// with voxels and height maps in and lights out, then installs the result
/// as the chunk's lights.
fn load_light(world: &mut World, cx: i32, cz: i32) {
    for chunk in world.chunks.map.values_mut() {
        chunk.calculate_max_height(&world.registry);
    }
    let coords = Vec2(cx, cz);
    let mut space = world
        .chunks
        .make_space(&coords, world.config.max_light_level as usize)
        .needs_height_maps()
        .needs_voxels()
        .strict()
        .build();
    Lights::light_fresh_chunk(&mut space, &world.registry, &world.config);
    let lights = space.get_lights(cx, cz).unwrap().clone();
    world.chunks.map.get_mut(&coords).unwrap().lights = std::sync::Arc::new(lights);
}

fn assert_no_seams(world: &World) {
    let seams = world.seams();
    assert!(
        seams.is_empty(),
        "{} voxel(s) off a from-scratch relight, first: {:?}",
        seams.len(),
        &seams[..seams.len().min(6)]
    );
}

#[test]
fn indexed_fresh_light_preserves_whole_ring_levels_and_loaded_light() {
    let mut world = World::new();
    assert!(!world.config.indexed_light_propagation);
    let mut indexed = world.config.clone();
    indexed.indexed_light_propagation = true;
    for x in -36..=19 {
        for z in -22..=5 {
            if (x + 3 * z) % 11 != 0 {
                world.chunks.set_voxel(x, Y + 4, z, STONE);
            }
        }
    }
    for (x, z, id) in [
        (-32, -6, WHITE_LAMP),
        (-31, -6, AMBER_PANE),
        (-18, -1, TORCH),
        (-17, -1, AZURE_PANE),
        (-1, 0, SWITCH_LAMP),
        (0, 0, WARM_LAMP),
        (7, 3, DIM_LAMP),
    ] {
        world.chunks.set_voxel(x, Y, z, id);
    }
    world.chunks.set_voxel_stage(-1, Y, 0, 1);
    for chunk in world.chunks.map.values_mut() {
        chunk.calculate_max_height(&world.registry);
    }
    // Both sides of zero, negative local offsets, and an incomplete
    // neighbourhood at the world corner where the fast path steps aside.
    for (cx, cz, full) in [(-1, -1, true), (0, 0, true), (-3, -2, false)] {
        let mut expected = world
            .chunks
            .make_space(&Vec2(cx, cz), 15)
            .needs_voxels()
            .needs_height_maps()
            .strict()
            .build();
        expected.set_raw_light(cx * 16 + 1, 1, cz * 16 + 1, 0x5678);
        expected.updated_levels.clear();
        let mut actual = expected.clone();
        assert_eq!(actual.lighting_window().is_some(), full);
        Lights::light_fresh_chunk(&mut expected, &world.registry, &world.config);
        Lights::light_fresh_chunk(&mut actual, &world.registry, &indexed);
        assert_eq!(actual.updated_levels, expected.updated_levels);
        for x in cx - 1..=cx + 1 {
            for z in cz - 1..=cz + 1 {
                assert_eq!(
                    actual.get_lights(x, z).map(|v| &v.data),
                    expected.get_lights(x, z).map(|v| &v.data),
                    "at {x}, {z}"
                );
            }
        }
    }
}

#[test]
fn indexed_frontier_clips_each_edge_and_preserves_unit_sunlight() {
    let mut world = World::new();
    for x in -10..=10 {
        for z in -12..=12 {
            if x * z != 0 {
                world.chunks.set_voxel(x, Y + 4, z, STONE);
            }
        }
    }
    for x in [-2, 1] {
        for z in [-2, 1] {
            world.chunks.set_voxel(x, Y, z, WHITE_LAMP);
            world.chunks.set_voxel(x + 1, Y, z, AZURE_PANE);
            world.chunks.set_voxel(x, Y, z + 1, AMBER_PANE);
        }
    }
    for chunk in world.chunks.map.values_mut() {
        chunk.calculate_max_height(&world.registry);
    }
    // Clip even when a complete window is available beyond the limits.
    for (min, max, level) in [
        ([0, -1], [1, 0], 15),
        ([-1, 0], [0, 1], 15),
        ([-1, -1], [1, 1], 1),
    ] {
        let mut config = world.config.clone();
        config.min_chunk = min;
        config.max_chunk = max;
        config.max_light_level = level;
        let mut expected = world
            .chunks
            .make_space(&Vec2(0, 0), 15)
            .needs_voxels()
            .needs_height_maps()
            .strict()
            .build();
        let mut actual = expected.clone();
        assert!(actual.lighting_window().is_some());
        Lights::light_fresh_chunk(&mut expected, &world.registry, &config);
        config.indexed_light_propagation = true;
        Lights::light_fresh_chunk(&mut actual, &world.registry, &config);
        assert_eq!(actual.updated_levels, expected.updated_levels);
        for x in -1..=1 {
            for z in -1..=1 {
                assert_eq!(
                    actual.get_lights(x, z).unwrap().data,
                    expected.get_lights(x, z).unwrap().data,
                    "at {x}, {z} with limits {min:?}..{max:?} and level {level}"
                );
            }
        }
    }
}

#[test]
fn breaking_one_of_two_torches_17_apart_leaves_the_other_whole() {
    let mut world = World::new();
    world.edit(&[([-1, Y, 0], TORCH, 0)]);
    world.edit(&[([16, Y, 0], TORCH, 0)]);
    assert_no_seams(&world);

    world.edit(&[([16, Y, 0], AIR, 0)]);
    assert_no_seams(&world);
    assert_eq!(world.light([1, Y, 0], &RED), TORCH_LEVEL - 2);
}

#[test]
fn a_dim_lamp_beside_a_bright_one_keeps_shining_when_the_bright_one_goes() {
    // The dim lamp stores the torch's light, brighter than its own; the
    // removal front zeroes it like any cell and must light it again.
    let mut world = World::new();
    world.edit(&[([15, Y, 15], DIM_LAMP, 0)]);
    world.edit(&[([16, Y, 15], TORCH, 0)]);
    assert_eq!(world.light([15, Y, 15], &RED), TORCH_LEVEL - 1);

    world.edit(&[([16, Y, 15], AIR, 0)]);
    assert_eq!(world.light([15, Y, 15], &RED), DIM_LEVEL);
    assert_eq!(world.light([17, Y, 15], &RED), DIM_LEVEL - 2);
    assert_no_seams(&world);
}

#[test]
fn a_row_of_switched_lamps_goes_dark_together_and_one_at_a_time() {
    let row: Vec<[i32; 3]> = (-2..=2).map(|x| [x, Y, -1]).collect();
    let set = |stage: u32| -> Vec<([i32; 3], u32, u32)> {
        row.iter().map(|&pos| (pos, SWITCH_LAMP, stage)).collect()
    };
    let mut world = World::new();
    world.edit(&set(1));
    assert_no_seams(&world);

    world.edit(&[(row[2], SWITCH_LAMP, 0)]);
    assert_no_seams(&world);
    world.edit(&[(row[0], SWITCH_LAMP, 0)]);
    assert_no_seams(&world);

    world.edit(&set(1));
    assert_no_seams(&world);
    world.edit(&set(0));
    assert_no_seams(&world);
    assert_eq!(world.light([0, Y, -1], &RED), 0);
}

#[test]
fn a_staged_emitter_glows_by_its_stage_and_relights_like_a_fresh_flood() {
    // A powered line across a chunk border, lit and released one wire a
    // step the way a signal runs along it.
    let line: Vec<[i32; 3]> = (-7..=7).map(|x| [x, Y, 3]).collect();
    let mut world = World::new();
    for (index, &pos) in line.iter().enumerate() {
        world.edit(&[(pos, STAGED_WIRE, 15 - index as u32)]);
        assert_no_seams(&world);
    }
    for stage in 0..=15 {
        world.chunks.set_voxel_stage(0, Y, 3, stage);
        assert_eq!(world.emission(STAGED_WIRE, [0, Y, 3], &RED), stage);
        assert_eq!(world.emission(STAGED_WIRE, [0, Y, 3], &GREEN), stage / 2);
        assert_eq!(world.emission(STAGED_WIRE, [0, Y, 3], &BLUE), (stage > 0) as u32);
        assert_eq!(
            world.registry.get_block_by_id(STAGED_WIRE).is_light_at(&Vec3(0, Y, 3), &world.chunks),
            stage > 0
        );
    }
    world.chunks.set_voxel_stage(0, Y, 3, 8);
    world.chunks.set_voxel(0, Y + 1, 3, STONE);
    assert_eq!(world.emission(STAGED_WIRE, [0, Y, 3], &RED), 0, "covered, no part matches");
    world.chunks.set_voxel(0, Y + 1, 3, AIR);
    world.edit(&[([0, Y, 3], STAGED_WIRE, 8)]);
    for &pos in &line {
        world.edit(&[(pos, STAGED_WIRE, 0)]);
        assert_no_seams(&world);
    }
    assert_eq!(world.light([0, Y, 3], &RED), 0);
}

#[test]
fn random_torch_and_stone_edits_across_chunk_borders_never_leave_a_seam() {
    let mut seed: u64 = 0x5eed;
    let mut random = move || {
        seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        ((seed >> 33) as f64) / ((1u64 << 31) as f64)
    };
    let ids = [TORCH, TORCH, WARM_LAMP, DIM_LAMP, STONE, STONE, AIR, AIR];

    let mut world = World::new();
    for step in 0..30 {
        let pos = [
            (random() * 40.0) as i32 - 20,
            Y + (random() * 3.0) as i32,
            (random() * 24.0) as i32 - 12,
        ];
        let id = ids[(random() * ids.len() as f64) as usize % ids.len()];
        world.edit(&[(pos, id, 0)]);
        let seams = world.seams();
        assert!(
            seams.is_empty(),
            "step {step}: {id} at {pos:?}, {} voxel(s) off, first: {:?}",
            seams.len(),
            &seams[..seams.len().min(4)]
        );
    }
}

#[test]
fn sunlight_under_a_roof_on_a_shared_border_agrees_from_both_chunks_load_passes() {
    // A roofed hall straddles the x=15|16 border between chunks (0,0) and
    // (1,0), sealed except for a doorway on its z=0 side at x 8..=14, where
    // the full-sun columns at z=-1 shine in sideways. Lit chunk by chunk,
    // (1,0)'s pass saw those sun columns and the shaded doorway in two
    // different sweeps and never seeded the doorway, so its half of the
    // hall came out black while (0,0) lit its half from the same doorway.
    let mut world = World::new();
    let roof_y = FLOOR_Y + 5;
    for x in 8..=24 {
        for z in 0..=12 {
            world.chunks.set_voxel(x, roof_y, z, STONE);
        }
    }
    for y in Y..roof_y {
        for z in 0..=12 {
            world.chunks.set_voxel(7, y, z, STONE);
            world.chunks.set_voxel(25, y, z, STONE);
        }
        for x in 8..=24 {
            world.chunks.set_voxel(x, y, 13, STONE);
        }
        for x in 15..=24 {
            world.chunks.set_voxel(x, y, 0, STONE);
        }
    }

    load_light(&mut world, 0, 0);
    load_light(&mut world, 1, 0);

    // Sun enters the doorway at level 14 and loses one per step:
    // (14,0)=14, (14,1)=13, (15,1)=12, (16,1)=11.
    assert_eq!(world.chunks.get_sunlight(14, Y + 1, 0), 14);
    assert_eq!(world.chunks.get_sunlight(15, Y + 1, 1), 12);
    assert_eq!(
        world.chunks.get_sunlight(16, Y + 1, 1),
        11,
        "chunk (1,0) must light its half of the hall from the doorway in (0,0)"
    );
    for y in Y..roof_y {
        for z in 1..=12 {
            let (a, b) = (
                world.chunks.get_sunlight(15, y, z),
                world.chunks.get_sunlight(16, y, z),
            );
            assert!(
                a.abs_diff(b) <= 1,
                "sunlight seam at y={y} z={z}: {a} vs {b}"
            );
        }
    }
}

#[test]
fn light_flooding_into_a_chunk_moves_its_write_epoch() {
    // The mesher lights a clone taken at dispatch; the generating system
    // compares the clone's epoch with the live chunk's when the result
    // lands, and relights instead of renewing when they differ. So a flood
    // from a neighbour's edit across the border must move the epoch of the
    // chunk it reaches, and only that chunk's.
    let mut world = World::new();
    let dispatched = world.chunks.raw(&Vec2(0, 0)).unwrap().clone();
    let far = world.chunks.raw(&Vec2(-3, -2)).unwrap().write_epoch;

    world.edit(&[([16, Y, 8], TORCH, 0)]);

    assert!(world.light([15, Y, 8], &RED) > 0);
    assert_ne!(
        world.chunks.raw(&Vec2(0, 0)).unwrap().write_epoch,
        dispatched.write_epoch,
        "light written over the border must be visible as a write"
    );
    assert_eq!(world.chunks.raw(&Vec2(-3, -2)).unwrap().write_epoch, far);
}

#[test]
fn every_test_chunk_is_loaded() {
    let world = World::new();
    for cx in MIN_CHUNK[0]..=MAX_CHUNK[0] {
        for cz in MIN_CHUNK[1]..=MAX_CHUNK[1] {
            assert!(world.chunks.raw(&Vec2(cx, cz)).is_some());
        }
    }
}


/// A stone wall across the whole test world at `x`, but for the cells in
/// `windows` (filled with the given blocks): light from one side reaches the
/// other only through them.
fn wall_with_windows(x: i32, windows: &[([i32; 3], u32)]) -> Vec<([i32; 3], u32, u32)> {
    let mut edits = Vec::new();
    for y in Y..MAX_HEIGHT as i32 {
        for z in MIN_CHUNK[1] * 16..(MAX_CHUNK[1] + 1) * 16 {
            if windows.iter().any(|(pos, _)| *pos == [x, y, z]) {
                continue;
            }
            edits.push(([x, y, z], STONE, 0));
        }
    }
    for &(pos, id) in windows {
        edits.push((pos, id, 0));
    }
    edits
}

fn rgb(world: &World, pos: [i32; 3]) -> [u32; 3] {
    [world.light(pos, &RED), world.light(pos, &GREEN), world.light(pos, &BLUE)]
}

#[test]
fn a_stained_pane_filters_torchlight_channel_by_channel() {
    let mut world = World::new();
    world.edit(&wall_with_windows(2, &[([2, Y, 0], AMBER_PANE)]));
    world.edit(&[([0, Y, 0], WHITE_LAMP, 0)]);
    // 15 at the lamp, a level a step; entering the amber pane takes 0, 2 and
    // 8 more off red, green and blue.
    assert_eq!(rgb(&world, [1, Y, 0]), [14, 14, 14]);
    assert_eq!(rgb(&world, [2, Y, 0]), [13, 11, 5]);
    assert_eq!(rgb(&world, [3, Y, 0]), [12, 10, 4], "amber light past the pane");
    assert_no_seams(&world);
}

#[test]
fn torchlight_through_amber_and_azure_comes_out_green_in_either_order() {
    let mut orders = Vec::new();
    for (first, second) in [(AMBER_PANE, AZURE_PANE), (AZURE_PANE, AMBER_PANE)] {
        let mut world = World::new();
        world.edit(&wall_with_windows(2, &[([2, Y, 0], first)]));
        world.edit(&wall_with_windows(3, &[([3, Y, 0], second)]));
        world.edit(&[([0, Y, 0], WHITE_LAMP, 0)]);
        let [r, g, b] = rgb(&world, [4, Y, 0]);
        assert!(g > r && g > b, "green leads past both panes: {:?}", [r, g, b]);
        assert_no_seams(&world);
        orders.push([r, g, b]);
    }
    // Levels taken off add up in any order: the same light either way.
    assert_eq!(orders[0], orders[1]);
}

#[test]
fn swapping_a_pane_for_another_colour_relights_like_a_fresh_flood() {
    let mut world = World::new();
    world.edit(&wall_with_windows(2, &[([2, Y, 0], AMBER_PANE)]));
    world.edit(&[([0, Y, 0], WHITE_LAMP, 0)]);
    world.edit(&[([2, Y, 0], AZURE_PANE, 0)]);
    assert_eq!(rgb(&world, [3, Y, 0]), [4, 9, 12], "azure light past the pane");
    assert_no_seams(&world);
    world.edit(&[([2, Y, 0], AIR, 0)]);
    assert_eq!(rgb(&world, [3, Y, 0]), [12, 12, 12]);
    assert_no_seams(&world);
}

#[test]
fn a_world_override_gives_a_block_its_filter_and_leaves_the_server_registry_alone() {
    let base = registry();
    let mut world_registry = base.clone();
    world_registry
        .apply_overrides(&[
            crate::BlockOverride::new("stone").see_through().light_filter([1, 2, 3]),
        ])
        .expect("stone is registered");
    let stone = world_registry.get_block_by_id(STONE);
    assert!(stone.is_see_through && !stone.is_opaque && stone.is_transparent == [true; 6]);
    assert_eq!(world_registry.light_pass_info(STONE).light_filter, [1, 2, 3]);
    assert!(!world_registry.light_pass_info(STONE).is_opaque);
    // The registry it was cloned from is the server's: unchanged.
    assert!(base.get_block_by_id(STONE).is_opaque);
    assert_eq!(base.light_pass_info(STONE).light_filter, [0, 0, 0]);
    // The mesher's copy follows the override.
    assert!(world_registry
        .mesher_registry()
        .get_block_by_id(STONE)
        .is_some_and(|block| block.is_see_through));
    // An unknown name changes nothing.
    let mut untouched = base.clone();
    assert!(untouched
        .apply_overrides(&[crate::BlockOverride::new("No Such Block").see_through()])
        .is_err());
    assert!(untouched.get_block_by_id(STONE).is_opaque);
}
