//! A face is hidden only by what its neighbour draws over it.
//!
//! A block is opaque unless a side of it is declared transparent, so a block
//! built as a slope, a slab or a skin laid over a terrace step is opaque by
//! default while it leaves part of its cell open. Culling trusted the flag:
//! a sand face pressed against such a block was dropped whole, and the part
//! of it the block's shape leaves open was drawn by neither voxel. From
//! above, carved terraces showed the sky (or the far layer's sea) through
//! triangles above every slope; at a waterline, water dropped its side
//! against the slope and read as see-through. These scenes are meshed the
//! way a client meshes a section, across a chunk line and a section line,
//! and every face a voxel leaves open is required to be drawn.

use voxelize_core::{BlockFace, BlockRotation, BlockUtils, CornerData, LightUtils, AABB, UV};

use super::*;

const CHUNK: i32 = 8;
const HEIGHT: i32 = 16;
const SECTION: i32 = 8;

const AIR: u32 = 0;
const SAND: u32 = 1;
const WATER: u32 = 2;
/// A leaning skin: an opaque wedge laid against a step, rising toward +x
/// upright and turned about the vertical to face its step, with the default
/// whole-cell box. Turning keeps it off the greedy path, so it draws its
/// slope.
const SKIN: u32 = 3;

fn face(name: &str, dir: [i32; 3], pos: [[f32; 3]; 4]) -> BlockFace {
    BlockFace {
        name: name.to_string(),
        name_lower: name.to_string(),
        dir,
        corners: pos.map(|pos| CornerData {
            pos,
            uv: [pos[0], pos[2]],
        }),
        range: UV {
            start_u: 0.0,
            end_u: 1.0,
            start_v: 0.0,
            end_v: 1.0,
        },
        ..Default::default()
    }
}

/// The six faces of a cube, with the corners a server block gets.
fn cube_faces() -> Vec<BlockFace> {
    vec![
        face(
            "px",
            [1, 0, 0],
            [
                [1.0, 1.0, 1.0],
                [1.0, 0.0, 1.0],
                [1.0, 1.0, 0.0],
                [1.0, 0.0, 0.0],
            ],
        ),
        face(
            "nx",
            [-1, 0, 0],
            [
                [0.0, 1.0, 0.0],
                [0.0, 0.0, 0.0],
                [0.0, 1.0, 1.0],
                [0.0, 0.0, 1.0],
            ],
        ),
        face(
            "py",
            [0, 1, 0],
            [
                [0.0, 1.0, 1.0],
                [1.0, 1.0, 1.0],
                [0.0, 1.0, 0.0],
                [1.0, 1.0, 0.0],
            ],
        ),
        face(
            "ny",
            [0, -1, 0],
            [
                [1.0, 0.0, 1.0],
                [0.0, 0.0, 1.0],
                [1.0, 0.0, 0.0],
                [0.0, 0.0, 0.0],
            ],
        ),
        face(
            "pz",
            [0, 0, 1],
            [
                [0.0, 0.0, 1.0],
                [1.0, 0.0, 1.0],
                [0.0, 1.0, 1.0],
                [1.0, 1.0, 1.0],
            ],
        ),
        face(
            "nz",
            [0, 0, -1],
            [
                [1.0, 0.0, 0.0],
                [0.0, 0.0, 0.0],
                [1.0, 1.0, 0.0],
                [0.0, 1.0, 0.0],
            ],
        ),
    ]
}

/// A wedge rising toward +x: a whole bottom and back, a slope across the
/// cell, and a triangle at each end (a quad with one corner repeated).
fn wedge_faces() -> Vec<BlockFace> {
    vec![
        face(
            "bottom",
            [0, -1, 0],
            [
                [1.0, 0.0, 1.0],
                [0.0, 0.0, 1.0],
                [1.0, 0.0, 0.0],
                [0.0, 0.0, 0.0],
            ],
        ),
        face(
            "back",
            [1, 0, 0],
            [
                [1.0, 1.0, 1.0],
                [1.0, 0.0, 1.0],
                [1.0, 1.0, 0.0],
                [1.0, 0.0, 0.0],
            ],
        ),
        face(
            "slope",
            [0, 1, 0],
            [
                [0.0, 0.0, 1.0],
                [1.0, 1.0, 1.0],
                [0.0, 0.0, 0.0],
                [1.0, 1.0, 0.0],
            ],
        ),
        face(
            "end_pz",
            [0, 0, 1],
            [
                [0.0, 0.0, 1.0],
                [1.0, 0.0, 1.0],
                [0.0, 0.0, 1.0],
                [1.0, 1.0, 1.0],
            ],
        ),
        face(
            "end_nz",
            [0, 0, -1],
            [
                [1.0, 0.0, 0.0],
                [0.0, 0.0, 0.0],
                [1.0, 1.0, 0.0],
                [0.0, 0.0, 0.0],
            ],
        ),
    ]
}

fn block(id: u32, name: &str) -> Block {
    Block {
        id,
        name: name.to_string(),
        name_lower: name.to_lowercase(),
        rotatable: false,
        y_rotatable: false,
        is_empty: false,
        is_fluid: false,
        is_waterloggable: false,
        is_waterlogging_fluid: false,
        is_opaque: false,
        is_see_through: false,
        is_transparent: [false; 6],
        transparent_standalone: false,
        standalone_face_depth: 0,
        occludes_fluid: false,
        light_attenuation: 0,
        smooth_light: false,
        is_plant: false,
        stack_group: 0,
        is_animated: false,
        faces: vec![],
        aabbs: vec![AABB::create(0.0, 0.0, 0.0, 1.0, 1.0, 1.0)],
        dynamic_patterns: None,
        connected: None,
        branch: None,
        branch_shell: false,
        branch_sockets: vec![],
        stage_faces: None,
        tufts: None,
    }
}

fn registry() -> Registry {
    let mut registry = Registry::new(vec![
        (
            AIR,
            Block {
                is_empty: true,
                aabbs: vec![],
                ..block(AIR, "Air")
            },
        ),
        (
            SAND,
            Block {
                is_opaque: true,
                faces: cube_faces(),
                ..block(SAND, "Sand")
            },
        ),
        (
            WATER,
            Block {
                is_fluid: true,
                is_waterlogging_fluid: true,
                is_see_through: true,
                is_transparent: [true; 6],
                faces: cube_faces(),
                ..block(WATER, "Water")
            },
        ),
        (
            SKIN,
            // Opaque only because no side of it is declared transparent.
            Block {
                is_opaque: true,
                y_rotatable: true,
                faces: wedge_faces(),
                ..block(SKIN, "Skin")
            },
        ),
    ]);
    registry.build_cache();
    registry
}

/// A skin rising toward `(dx, dz)`, as its raw voxel.
fn skin_toward(dx: i32, dz: i32) -> u32 {
    (0..4)
        .map(|quarters| BlockRotation::PY(quarters as f32 * std::f32::consts::FRAC_PI_2))
        .find_map(|rotation| {
            let mut high = [1.0, 0.0, 0.0];
            rotation.rotate_direction(&mut high, true);
            (high[0].round() as i32 == dx && high[2].round() as i32 == dz)
                .then(|| BlockUtils::insert_rotation(SKIN, &rotation))
        })
        .expect("a quarter turn faces every side")
}

/// Whether a point of a cell (in the cell's own frame) is inside the solid
/// the voxel `raw` stands for there.
fn is_inside(raw: u32, point: [f32; 3]) -> bool {
    match raw & 0xFFFF {
        SAND => true,
        SKIN => {
            let mut high = [1.0, 0.0, 0.0];
            BlockUtils::extract_rotation(raw).rotate_direction(&mut high, true);
            let along = (point[0] - 0.5) * high[0] + (point[2] - 0.5) * high[2] + 0.5;
            point[1] <= along + 1e-4
        }
        _ => false,
    }
}

type World = dyn Fn(i32, i32, i32) -> u32;

/// A dune terrace stepped across the chunk line at x = 0, its top row just
/// under the section line at y = 8, with a skin against every step one
/// block high: the higher terrace (x < 0) stops at y 8, the lower (x >= 0)
/// at y 7, except where the higher one runs on past the chunk line
/// (z >= 5). Water stands at y 7 against the skins' open sides (x >= 1).
fn terraces(x: i32, y: i32, z: i32) -> u32 {
    let top = |x: i32, z: i32| if x < 0 || z >= 5 { 8 } else { 7 };
    if !(0..HEIGHT).contains(&y) {
        return AIR;
    }
    let t = top(x, z);
    if y < t {
        return SAND;
    }
    if y == t {
        for (dx, dz) in [(-1, 0), (1, 0), (0, -1), (0, 1)] {
            if top(x + dx, z + dz) == t + 1 {
                return skin_toward(dx, dz);
            }
        }
        if x >= 1 && z < 5 {
            return WATER;
        }
    }
    AIR
}

fn chunk_at(world: &World, cx: i32, cz: i32) -> ChunkData {
    let len = (CHUNK * HEIGHT * CHUNK) as usize;
    let mut voxels = vec![0u32; len];
    let mut lights = vec![0u32; len];
    for lx in 0..CHUNK {
        for ly in 0..HEIGHT {
            for lz in 0..CHUNK {
                let at = (lx * HEIGHT * CHUNK + ly * CHUNK + lz) as usize;
                voxels[at] = world(cx * CHUNK + lx, ly, cz * CHUNK + lz);
                lights[at] = LightUtils::insert_sunlight(0, 15);
            }
        }
    }
    ChunkData {
        voxels,
        lights,
        shape: [CHUNK as usize, HEIGHT as usize, CHUNK as usize],
        min: [cx * CHUNK, 0, cz * CHUNK],
    }
}

/// A drawn triangle, in world coordinates, with the block it belongs to.
struct Triangle {
    corners: [[f32; 3]; 3],
    voxel: u32,
}

/// Every section of chunk `(cx, cz)`, meshed the way a client meshes one,
/// from the nine chunks round it.
fn mesh_chunk_sections(world: &World, cx: i32, cz: i32) -> Vec<Triangle> {
    mesh_chunk_sections_with(world, &registry(), cx, cz)
}

fn mesh_chunk_sections_with(world: &World, registry: &Registry, cx: i32, cz: i32) -> Vec<Triangle> {
    let mut chunks = Vec::with_capacity(9);
    for dz in -1..=1 {
        for dx in -1..=1 {
            chunks.push(Some(chunk_at(world, cx + dx, cz + dz)));
        }
    }
    let mut triangles = vec![];
    for level in 0..HEIGHT / SECTION {
        let min = [cx * CHUNK, level * SECTION, cz * CHUNK];
        let max = [min[0] + CHUNK, min[1] + SECTION, min[2] + CHUNK];
        let output = mesh_chunk_with_registry_chunks(
            &chunks,
            min,
            max,
            MeshConfig { chunk_size: CHUNK },
            registry,
        );
        for geometry in &output.geometries {
            let at = |index: i32| {
                let i = index as usize * 3;
                [0, 1, 2].map(|axis| geometry.positions[i + axis] + min[axis] as f32)
            };
            for triangle in geometry.indices.chunks_exact(3) {
                triangles.push(Triangle {
                    corners: [at(triangle[0]), at(triangle[1]), at(triangle[2])],
                    voxel: geometry.voxel,
                });
            }
        }
    }
    triangles
}

/// Whether some triangle of a block in `drawn_by` lies flat on the plane
/// `axis = plane`, faces along `sign`, and holds `point`.
fn is_drawn(
    triangles: &[Triangle],
    drawn_by: &[u32],
    axis: usize,
    plane: f32,
    sign: i32,
    point: [f32; 3],
) -> bool {
    let [u, v] = match axis {
        0 => [2, 1],
        1 => [0, 2],
        _ => [0, 1],
    };
    triangles.iter().any(|triangle| {
        if !drawn_by.contains(&triangle.voxel) {
            return false;
        }
        let [a, b, c] = triangle.corners;
        if [a, b, c].iter().any(|p| (p[axis] - plane).abs() > 0.01) {
            return false;
        }
        let edge = |p: [f32; 3], q: [f32; 3]| [q[0] - p[0], q[1] - p[1], q[2] - p[2]];
        let (e1, e2) = (edge(a, b), edge(a, c));
        let normal = [
            e1[1] * e2[2] - e1[2] * e2[1],
            e1[2] * e2[0] - e1[0] * e2[2],
            e1[0] * e2[1] - e1[1] * e2[0],
        ];
        if normal[axis] * sign as f32 <= 1e-6 {
            return false;
        }
        let side = |p: [f32; 3], q: [f32; 3]| {
            (q[u] - p[u]) * (point[v] - p[v]) - (q[v] - p[v]) * (point[u] - p[u])
        };
        let (d1, d2, d3) = (side(a, b), side(b, c), side(c, a));
        let has_negative = d1 < -1e-5 || d2 < -1e-5 || d3 < -1e-5;
        let has_positive = d1 > 1e-5 || d2 > 1e-5 || d3 > 1e-5;
        !(has_negative && has_positive)
    })
}

/// Every part of a side of a voxel of `drawn_by`'s blocks in chunk
/// `(cx, cz)` that the voxel beyond it leaves open, below `height` of the
/// side, sampled on a grid: the ones no triangle draws, as
/// `(voxel, direction, sample)`.
fn open_parts_undrawn(
    world: &World,
    triangles: &[Triangle],
    owner: u32,
    drawn_by: &[u32],
    (cx, cz): (i32, i32),
    height: f32,
) -> Vec<([i32; 3], [i32; 3], [f32; 2])> {
    let mut undrawn = vec![];
    let samples = [0.1f32, 0.3, 0.5, 0.7, 0.9];
    for x in cx * CHUNK..(cx + 1) * CHUNK {
        for y in 0..HEIGHT {
            for z in cz * CHUNK..(cz + 1) * CHUNK {
                if world(x, y, z) & 0xFFFF != owner {
                    continue;
                }
                for dir in VOXEL_NEIGHBORS {
                    let beyond = [x + dir[0], y + dir[1], z + dir[2]];
                    if beyond[1] < 0 {
                        continue;
                    }
                    let raw = world(beyond[0], beyond[1], beyond[2]);
                    // Water beside water is one body; sand is what water
                    // rests against and draws nothing on.
                    if owner == WATER && raw & 0xFFFF != SKIN {
                        continue;
                    }
                    let axis = (0..3).find(|&axis| dir[axis] != 0).unwrap();
                    let plane = ([x, y, z][axis] + (dir[axis] > 0) as i32) as f32;
                    let [u, v] = match axis {
                        0 => [2, 1],
                        1 => [0, 2],
                        _ => [0, 1],
                    };
                    for su in samples {
                        for sv in samples {
                            if v == 1 && sv > height {
                                continue;
                            }
                            let mut point = [x as f32, y as f32, z as f32];
                            point[axis] = plane;
                            point[u] += su;
                            point[v] += sv;
                            let mut local = [0, 1, 2].map(|a| point[a] - beyond[a] as f32);
                            local[axis] += dir[axis] as f32 * 0.01;
                            if is_inside(raw, local) {
                                continue;
                            }
                            if !is_drawn(triangles, drawn_by, axis, plane, dir[axis], point) {
                                undrawn.push(([x, y, z], dir, [su, sv]));
                            }
                        }
                    }
                }
            }
        }
    }
    undrawn
}

#[test]
fn sand_draws_every_part_of_a_face_that_a_terrace_skin_leaves_open() {
    // Both chunks the step runs between: each draws its own side of it.
    for chunk in [(0, 0), (-1, 0)] {
        let triangles = mesh_chunk_sections(&terraces, chunk.0, chunk.1);
        let undrawn = open_parts_undrawn(&terraces, &triangles, SAND, &[SAND], chunk, 1.0);
        assert!(
            undrawn.is_empty(),
            "chunk {chunk:?}: {} open samples of sand faces are not drawn, e.g. {:?}",
            undrawn.len(),
            &undrawn[..undrawn.len().min(4)]
        );
    }
}

#[test]
fn water_keeps_its_side_against_a_skin_at_the_waterline() {
    let triangles = mesh_chunk_sections(&terraces, 0, 0);
    // Under the water's lowered surface, which sinks toward a dry corner.
    let undrawn = open_parts_undrawn(&terraces, &triangles, WATER, &[WATER], (0, 0), 0.3);
    assert!(
        undrawn.is_empty(),
        "{} open samples of water sides against skins are not drawn, e.g. {:?}",
        undrawn.len(),
        &undrawn[..undrawn.len().min(4)]
    );
}

#[test]
fn a_skin_still_hides_what_its_whole_faces_cover() {
    // The back of a skin is whole against its step and its bottom whole on
    // the terrace under it: neither face behind them is drawn, from either
    // chunk, and the ends of two skins in a row hide each other.
    let here = mesh_chunk_sections(&terraces, 0, 0);
    let behind = mesh_chunk_sections(&terraces, -1, 0);
    for z in 0..5 {
        let middle = z as f32 + 0.5;
        assert!(
            !is_drawn(&here, &[SKIN], 0, 0.0, -1, [0.0, 7.5, middle]),
            "the skin at z {z} draws its back against the step"
        );
        assert!(
            !is_drawn(&behind, &[SAND], 0, 0.0, 1, [0.0, 7.5, middle]),
            "the step at z {z} draws its face behind the skin's back"
        );
        assert!(
            !is_drawn(&here, &[SAND], 1, 7.0, 1, [0.5, 7.0, middle]),
            "the sand under the skin at z {z} draws its top"
        );
    }
    for z in 0..4 {
        // A point inside both wedges, on the plane their ends share.
        let point = [0.25, 7.25, (z + 1) as f32];
        for sign in [1, -1] {
            assert!(
                !is_drawn(&here, &[SKIN], 2, (z + 1) as f32, sign, point),
                "skins at z {z} and {} draw the ends they press together",
                z + 1
            );
        }
    }
}

#[test]
fn a_triangle_drawn_as_a_quad_covers_no_rectangle() {
    let wedge = wedge_faces();
    let end = wedge.iter().find(|face| face.name == "end_pz").unwrap();
    let upright = BlockRotation::PY(0.0);
    assert_eq!(boundary_rect(end, [0, 0, 1], &upright, false, false), None);
    let back = wedge.iter().find(|face| face.name == "back").unwrap();
    assert_eq!(
        boundary_rect(back, [1, 0, 0], &upright, false, false),
        Some([0.0, 0.0, 1.0, 1.0])
    );
}

#[test]
fn only_a_block_that_covers_its_six_sides_is_solid() {
    let registry = registry();
    let tables = BlockTables::build(&registry);
    assert_ne!(
        tables.flags_of(SAND) & F_SOLID,
        0,
        "a sand cube hides its neighbours"
    );
    assert_eq!(
        tables.flags_of(SKIN) & F_SOLID,
        0,
        "a skin leaves part of its cell open"
    );
    assert_eq!(
        tables.flags_of(WATER) & F_SOLID,
        0,
        "a fluid's surface is lowered"
    );
    assert_eq!(tables.flags_of(AIR) & F_SOLID, 0);
}

/// Ground that leans where it meets the air above and toward -x, and is a
/// cube elsewhere: a dynamic pattern, so whether a voxel of it is solid is
/// its own question.
fn soft_registry() -> Registry {
    let air_at = |offset: [i32; 3]| {
        voxelize_core::BlockRule::Simple(voxelize_core::BlockSimpleRule {
            offset,
            id: Some(AIR),
            rotation: None,
            stage: None,
        })
    };
    let mut registry = Registry::new(vec![
        (
            AIR,
            Block {
                is_empty: true,
                aabbs: vec![],
                ..block(AIR, "Air")
            },
        ),
        (
            SAND,
            Block {
                is_opaque: true,
                faces: cube_faces(),
                dynamic_patterns: Some(vec![voxelize_core::BlockDynamicPattern {
                    parts: vec![voxelize_core::BlockConditionalPart {
                        rule: voxelize_core::BlockRule::Combination {
                            logic: voxelize_core::BlockRuleLogic::And,
                            rules: vec![air_at([0, 1, 0]), air_at([-1, 0, 0])],
                        },
                        faces: wedge_faces(),
                        aabbs: vec![],
                        is_transparent: [false; 6],
                        world_space: false,
                    }],
                }]),
                ..block(SAND, "Soft sand")
            },
        ),
    ]);
    registry.build_cache();
    registry
}

#[test]
fn a_dynamic_voxel_is_solid_where_it_wears_a_cube_and_open_where_it_leans() {
    // A 4x2x4 mass with one more column at x = -1, z = 3: the top row at
    // x = 0 meets air above and toward -x and leans, except at z = 3, where
    // the extra column stands toward -x and the voxel wears the cube.
    // Everything below the top wears the cube. The window decides it voxel
    // by voxel, so the bulk of such ground is buried like a cube's.
    let mass = |x: i32, y: i32, z: i32| {
        let is_mass = (0..4).contains(&x) && (0..4).contains(&z);
        let is_column = x == -1 && z == 3;
        u32::from((is_mass || is_column) && (0..2).contains(&y))
    };
    let registry = soft_registry();
    let chunks: Vec<Option<ChunkData>> = (-1..=1)
        .flat_map(|dz| (-1..=1).map(move |dx| (dx, dz)))
        .map(|(dx, dz)| Some(chunk_at(&mass, dx, dz)))
        .collect();
    let space = VoxelSpace::new(&chunks, CHUNK, [0, 0]);
    let tables = BlockTables::build(&registry);
    assert_ne!(tables.flags_of(SAND) & F_SHAPED, 0);
    assert_eq!(tables.flags_of(SAND) & F_SOLID, 0);
    let window = Window::new(&space, &[0, 0, 0], &[4, 2, 4], &tables, &registry);
    let is_solid =
        |x: i32, y: i32, z: i32| window.flags[window.index_inside(x, y, z)] & F_SOLID != 0;
    for z in 0..3 {
        assert!(!is_solid(0, 1, z), "the leaning top at z {z} is not solid");
    }
    assert!(is_solid(0, 1, 3), "the top beside the column wears a cube");
    for z in 0..4 {
        assert!(
            is_solid(1, 1, z),
            "the top behind the lean at z {z} wears a cube"
        );
        assert!(is_solid(0, 0, z), "the bottom at z {z} wears a cube");
    }

    // What a section reports of itself is the same answer, packed.
    let (min, max) = ([0, 0, 0], [4, 40, 4]);
    let (geometries, connectivity, sight) = mesh_section_with_sight(&min, &max, &space, &registry);
    let solids = &sight.solids;
    let (plain, plain_connectivity) = mesh_section(&min, &max, &space, &registry);
    assert_eq!(geometries.len(), plain.len());
    assert_eq!(connectivity, plain_connectivity);
    let words = 2;
    assert_eq!(solids.len(), 4 * 4 * words);
    for x in 0..4 {
        for z in 0..4 {
            let column = (x * 4 + z) as usize * words;
            let expected = u32::from(is_solid(x, 0, z)) | u32::from(is_solid(x, 1, z)) << 1;
            assert_eq!(solids[column], expected, "column {x} {z}");
            assert_eq!(solids[column + 1], 0, "nothing above y 32 at {x} {z}");
        }
    }
    // Its shapes are in the lowest cell and, at its rims, the cells round it.
    let (cells_y, cells_z, words) = (40 / 4 + 2, 4 / 4 + 2, 1);
    assert_eq!(sight.footprint.len(), 3 * cells_z * words);
    for (at, column) in sight.footprint.iter().enumerate() {
        assert_eq!(column & !0b11, 0, "nothing stands above y 4: column {at}");
    }
    assert_eq!(sight.footprint[cells_z + 1], 0b11, "the middle column");
    assert!(cells_y <= 32);
    let (_, _, open) = mesh_section_with_sight(&[0, 4, 0], &[4, 8, 4], &space, &registry);
    assert_eq!(open, SectionSight::default(), "air shuts nothing out");

    // The cube at (0, 1, 3) has the leaning voxel's end pressed to its -z
    // side: above the slope that side is open, and the cube draws it.
    let triangles = mesh_chunk_sections_with(&mass, &registry, 0, 0);
    assert!(
        is_drawn(&triangles, &[SAND], 2, 3.0, -1, [0.25, 1.75, 3.0]),
        "the side above the slope's end is not drawn"
    );
    // Where the slope's end covers it, nothing more is needed; the lean's
    // whole back still hides the cube behind it.
    assert!(
        !is_drawn(&triangles, &[SAND], 0, 1.0, -1, [1.0, 1.5, 1.5]),
        "a face is drawn against the lean's whole back"
    );
}

/// A block drawn wider than its voxel marks the cells it reaches into, over
/// the section's rim as well; one that reaches further than a cell past it
/// has no footprint to go by.
#[test]
fn a_wide_shape_marks_every_cell_it_reaches_into() {
    let quad = |low: [f32; 3], high: [f32; 3]| GeometryProtocol {
        positions: vec![
            low[0], low[1], low[2], high[0], low[1], low[2], low[0], high[1], high[2], high[0],
            high[1], high[2],
        ],
        indices: vec![0, 1, 2, 2, 1, 3],
        ..Default::default()
    };
    let size = [16, 32, 16];
    let (cells_y, cells_z) = (32 / 4 + 2, 16 / 4 + 2);
    let is_marked = |marks: &[u32], x: i32, y: i32, z: i32| {
        let column = marks[((x + 1) * cells_z + z + 1) as usize];
        column >> (y + 1) & 1 == 1
    };
    // From three blocks west of the section to the middle of its second cell.
    let marks = footprint(&[quad([-3.0, 9.0, 5.0], [6.0, 14.0, 6.0])], size);
    assert_eq!(marks.len(), 6 * cells_z as usize);
    for x in -1..5 {
        for y in -1..cells_y - 1 {
            for z in -1..5 {
                let expected = (-1..=1).contains(&x) && (2..=3).contains(&y) && z == 1;
                assert_eq!(is_marked(&marks, x, y, z), expected, "cell {x} {y} {z}");
            }
        }
    }
    // A face on the plane between two cells is seen from either.
    let marks = footprint(&[quad([1.0, 8.0, 1.0], [3.0, 8.0, 3.0])], size);
    assert!(is_marked(&marks, 0, 1, 0) && is_marked(&marks, 0, 2, 0));
    assert!(!is_marked(&marks, 0, 0, 0) && !is_marked(&marks, 0, 3, 0));
    // Five blocks out is past the ring of cells.
    assert!(footprint(&[quad([-5.0, 9.0, 5.0], [6.0, 14.0, 6.0])], size).is_empty());
    assert!(footprint(&[quad([6.0, 9.0, 5.0], [6.5, 37.0, 6.0])], size).is_empty());
    assert!(footprint(&[], size).is_empty());
}
