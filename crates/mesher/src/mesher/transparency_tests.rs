//! The face matrix between every pair of transparent kinds: which faces a
//! pair keeps on the plane they share, inside a chunk and across a chunk
//! border (where each side is meshed by its own chunk with the other as a
//! neighbour, as the server meshes a new chunk and as a client remeshes one
//! after an edit). The client remeshes through the wasm build of this same
//! crate, so these rules are both meshers' (mesher-parity); what the worker
//! hands the crate is pinned by `mesh-worker-registry.test.ts`.
//!
//! The rules the matrix pins, kind by kind:
//! - **Same kind** (glass|glass, stained|stained of one colour, ice|ice,
//!   water|water): nothing on the shared plane. A cutout mass (leaves) keeps
//!   both faces within its standalone depth, back to back and single-sided.
//! - **Two different double-sided see-through blocks** (glass|stained,
//!   stained|stained of different colours, glass|ice): exactly one face, the
//!   lower id's, whichever side it is on. Two coplanar faces would fight over
//!   one depth where their solid texels (lead lines) write it.
//! - **A cutout mass beside a double-sided block** (leaves|glass): the mass's
//!   face (single-sided, its texels cut out) and not the pane's.
//! - **Water beside a see-through solid**: the solid's face toward the water
//!   stays; the water's face against it is the window face the water shader
//!   fades head-on (`is_fluid_pane`), unless the solid occludes fluid (ice),
//!   which takes the water's face away.
//! - **An opaque block beside any of them**: the opaque face stays; the
//!   see-through face flush against it goes, and so does the water's.

use super::*;
use voxelize_core::{BlockFace, CornerData, UV};

const AIR: u32 = 0;
const STONE: u32 = 1;
const GLASS: u32 = 2;
const RUBY: u32 = 3;
const AZURE: u32 = 4;
const WATER: u32 = 5;
const ICE: u32 = 6;
const LEAVES: u32 = 7;

const KINDS: [(u32, &str); 7] = [
    (STONE, "stone"),
    (GLASS, "glass"),
    (RUBY, "ruby"),
    (AZURE, "azure"),
    (WATER, "water"),
    (ICE, "ice"),
    (LEAVES, "leaves"),
];

fn cube_faces() -> Vec<BlockFace> {
    let face = |name: &str, dir: [i32; 3], corners: [[f32; 3]; 4]| BlockFace {
        name: name.to_owned(),
        name_lower: name.to_lowercase(),
        independent: false,
        isolated: false,
        texture_group: None,
        dir,
        corners: corners.map(|pos| CornerData { pos, uv: [0.0, 0.0] }),
        range: UV::default(),
        ..Default::default()
    };
    vec![
        face("px", [1, 0, 0], [[1., 1., 1.], [1., 0., 1.], [1., 1., 0.], [1., 0., 0.]]),
        face("nx", [-1, 0, 0], [[0., 1., 0.], [0., 0., 0.], [0., 1., 1.], [0., 0., 1.]]),
        face("py", [0, 1, 0], [[0., 1., 1.], [1., 1., 1.], [0., 1., 0.], [1., 1., 0.]]),
        face("ny", [0, -1, 0], [[1., 0., 1.], [0., 0., 1.], [1., 0., 0.], [0., 0., 0.]]),
        face("pz", [0, 0, 1], [[0., 0., 1.], [1., 0., 1.], [0., 1., 1.], [1., 1., 1.]]),
        face("nz", [0, 0, -1], [[1., 0., 0.], [0., 0., 0.], [1., 1., 0.], [0., 1., 0.]]),
    ]
}

fn block(id: u32, name: &str) -> Block {
    Block {
        id,
        name: name.to_owned(),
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
        is_plant: false,
        stack_group: 0,
        is_animated: false,
        faces: cube_faces(),
        aabbs: vec![voxelize_core::AABB {
            min_x: 0.0,
            min_y: 0.0,
            min_z: 0.0,
            max_x: 1.0,
            max_y: 1.0,
            max_z: 1.0,
        }],
        dynamic_patterns: None,
        connected: None,
        branch: None,
        branch_shell: false,
        branch_sockets: vec![],
        stage_faces: None,
        tufts: None,
    }
}

fn see_through(id: u32, name: &str) -> Block {
    Block {
        is_see_through: true,
        is_transparent: [true; 6],
        ..block(id, name)
    }
}

/// Stone, three panes (clear, ruby, azure), water, ice (a see-through
/// solid that seals water as Town's ice does), and leaves (a cutout mass).
fn transparent_registry() -> Registry {
    let mut registry = Registry::new(vec![
        (
            AIR,
            Block {
                is_empty: true,
                aabbs: vec![],
                faces: vec![],
                ..block(AIR, "Air")
            },
        ),
        (
            STONE,
            Block {
                is_opaque: true,
                ..block(STONE, "Stone")
            },
        ),
        (GLASS, see_through(GLASS, "Glass")),
        (RUBY, see_through(RUBY, "Ruby Glass")),
        (AZURE, see_through(AZURE, "Azure Glass")),
        (
            WATER,
            Block {
                is_fluid: true,
                is_waterlogging_fluid: true,
                ..see_through(WATER, "Water")
            },
        ),
        (
            ICE,
            Block {
                occludes_fluid: true,
                ..see_through(ICE, "Ice")
            },
        ),
        (
            LEAVES,
            Block {
                transparent_standalone: true,
                standalone_face_depth: 1,
                ..see_through(LEAVES, "Leaves")
            },
        ),
    ]);
    registry.build_cache();
    registry
}

/// What the pair `(a, b)` keeps on the plane between them: (quads of `a`,
/// quads of `b`). See the module docs for the rules.
fn expected(a: u32, b: u32) -> (usize, usize) {
    let is_pane = |id| matches!(id, GLASS | RUBY | AZURE | ICE);
    match (a, b) {
        // Both faces, back to back (both counts are of the one id).
        (LEAVES, LEAVES) => (2, 2),
        _ if a == b => (0, 0),
        (STONE, _) => (1, 0),
        (_, STONE) => (0, 1),
        (WATER, ICE) => (0, 1),
        (ICE, WATER) => (1, 0),
        (WATER, _) => (1, 1),
        (_, WATER) => (1, 1),
        (LEAVES, _) => (1, 0),
        (_, LEAVES) => (0, 1),
        _ if is_pane(a) && is_pane(b) => {
            if a < b {
                (1, 0)
            } else {
                (0, 1)
            }
        }
        _ => unreachable!("every pair is named above"),
    }
}

/// Quads of `id` lying flat on the world plane `x = plane` in `geometries`
/// meshed from `min`.
fn quads_at_x(geometries: &[GeometryProtocol], min: [i32; 3], id: u32, plane: f32) -> usize {
    geometries
        .iter()
        .filter(|geometry| geometry.voxel == id)
        .map(|geometry| {
            geometry
                .indices
                .chunks_exact(6)
                .filter(|quad| {
                    quad.iter().all(|&index| {
                        let x = geometry.positions[index as usize * 3] + min[0] as f32;
                        (x - plane).abs() < 0.01
                    })
                })
                .count()
        })
        .sum()
}

const SIZE: usize = 8;

/// A chunk of `SIZE` cubed at chunk coordinates `(cx, 0)` holding `voxels`
/// (world positions).
fn chunk(cx: i32, voxels: &[([i32; 3], u32)]) -> ChunkData {
    let mut data = vec![0u32; SIZE * SIZE * SIZE];
    let min = [cx * SIZE as i32, 0, 0];
    for &([x, y, z], id) in voxels {
        let lx = x - min[0];
        if !(0..SIZE as i32).contains(&lx) {
            continue;
        }
        data[lx as usize * SIZE * SIZE + y as usize * SIZE + z as usize] = id;
    }
    ChunkData {
        voxels: data,
        lights: vec![15 << 12; SIZE * SIZE * SIZE],
        shape: [SIZE, SIZE, SIZE],
        min,
    }
}

/// Meshes chunk `center` (0 or 1) of a world of two chunks side by side
/// along x, each meshed with the other as its neighbour.
fn mesh_chunk_of(center: i32, voxels: &[([i32; 3], u32)], registry: &Registry) -> Vec<GeometryProtocol> {
    let mut chunks: Vec<Option<ChunkData>> = (0..9).map(|_| None).collect();
    // Index (dz + 1) * 3 + (dx + 1) around the centre.
    chunks[4] = Some(chunk(center, voxels));
    let other = 1 - center;
    let dx = other - center;
    chunks[(3 + dx + 1) as usize] = Some(chunk(other, voxels));
    let min = [center * SIZE as i32, 0, 0];
    let max = [min[0] + SIZE as i32, SIZE as i32, SIZE as i32];
    mesh_chunk_with_registry_chunks(
        &chunks,
        min,
        max,
        MeshConfig {
            chunk_size: SIZE as i32,
        },
        registry,
    )
    .geometries
}

/// The pair's kept faces with `a` at `x = at` and `b` at `x = at + 1`, the
/// shared plane `x = at + 1`, meshing both chunks and summing.
fn kept(a: u32, b: u32, at: i32, registry: &Registry) -> (usize, usize) {
    let voxels = [([at, 3, 3], a), ([at + 1, 3, 3], b)];
    let plane = (at + 1) as f32;
    let mut counts = (0, 0);
    for center in 0..2 {
        let geometries = mesh_chunk_of(center, &voxels, registry);
        let min = [center * SIZE as i32, 0, 0];
        counts.0 += quads_at_x(&geometries, min, a, plane);
        counts.1 += quads_at_x(&geometries, min, b, plane);
    }
    counts
}

#[test]
fn every_pair_of_transparent_kinds_keeps_exactly_its_visible_faces() {
    let registry = transparent_registry();
    let mut failures = Vec::new();
    for (a, a_name) in KINDS {
        for (b, b_name) in KINDS {
            let want = expected(a, b);
            // Inside one chunk.
            let inside = kept(a, b, 3, &registry);
            if inside != want {
                failures.push(format!("{a_name}|{b_name} inside a chunk: {inside:?}, want {want:?}"));
            }
            // Across the border between chunk 0 and chunk 1 (x = 7 | 8).
            let border = kept(a, b, SIZE as i32 - 1, &registry);
            if border != want {
                failures.push(format!("{a_name}|{b_name} across a chunk border: {border:?}, want {want:?}"));
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
fn a_pair_never_draws_two_faces_of_one_material_on_one_plane() {
    // No pair doubles a face: at most one quad per block on the shared plane.
    let registry = transparent_registry();
    for (a, _) in KINDS {
        for (b, _) in KINDS {
            for at in [3, SIZE as i32 - 1] {
                let (ka, kb) = kept(a, b, at, &registry);
                if a == b {
                    // One block on both sides: a cutout mass keeps its two
                    // single-sided faces back to back; nothing else keeps any.
                    let want = if a == LEAVES { 2 } else { 0 };
                    assert_eq!(ka, want, "{a}|{b} at {at}");
                } else {
                    assert!(ka <= 1 && kb <= 1, "{a}|{b} at {at}: {ka}, {kb}");
                }
            }
        }
    }
}

#[test]
fn a_lone_transparent_block_draws_all_six_faces_and_a_chunk_edge_changes_nothing() {
    let registry = transparent_registry();
    for (id, name) in KINDS {
        if id == WATER {
            continue; // a lone water voxel lowers its surface; covered elsewhere
        }
        for at in [3, SIZE as i32 - 1, SIZE as i32] {
            let voxels = [([at, 3, 3], id)];
            let mut quads = 0;
            for center in 0..2 {
                let geometries = mesh_chunk_of(center, &voxels, &registry);
                quads += geometries
                    .iter()
                    .filter(|geometry| geometry.voxel == id)
                    .map(|geometry| geometry.indices.len() / 6)
                    .sum::<usize>();
            }
            // A cutout mass also lays an inward copy of each face it turns to
            // the air (see `a_cutout_mass_lays_inward_copies_of_its_surface`).
            let want = if id == LEAVES { 12 } else { 6 };
            assert_eq!(quads, want, "{name} at x = {at}");
        }
    }
}
