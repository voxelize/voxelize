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
//!   stained|stained of different colours): exactly one face, the lower
//!   id's, whichever side it is on. Two coplanar faces would fight over one
//!   depth where their solid texels (lead lines) write it.
//! - **A see-through solid beside a pane** (ice, which dims the light, and
//!   glass|stained): exactly one face, the solid's. The client draws a solid
//!   as a volume from its front faces alone (writing no depth), so the face
//!   it gave way to a pane's lower id took its whole front off on that side:
//!   ice roofed with glass drew nothing of itself from above.
//! - **A cutout mass beside a double-sided block** (leaves|glass): the mass's
//!   face (single-sided, its texels cut out) and not the pane's; beside a
//!   see-through solid (leaves|ice) both, back to back: each draws only the
//!   side facing out of it, so they never meet.
//! - **Water beside a see-through solid**: the solid's face toward the water
//!   stays; the water's face against it is the window face the water shader
//!   fades head-on (`is_fluid_pane`), unless the solid occludes fluid (ice),
//!   which takes the water's face away.
//! - **An opaque block beside any of them**: the opaque face stays; the
//!   see-through face flush against it goes, and so does the water's.

use super::*;
use voxelize_core::{BlockFace, CornerData, VoxelAccess, UV};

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
        light_attenuation: 0,
        is_plant: false,
        smooth_light: false,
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
/// solid that dims the light through it and seals water, as a game's ice
/// may), and leaves (a cutout mass).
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
                light_attenuation: 2,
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
    let is_pane = |id| matches!(id, GLASS | RUBY | AZURE);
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
        // The solid's face, the mass's too: each faces out of its own block.
        (LEAVES, ICE) | (ICE, LEAVES) => (1, 1),
        (LEAVES, _) => (1, 0),
        (_, LEAVES) => (0, 1),
        // A see-through solid keeps its face against a pane, whatever the ids.
        (ICE, _) if is_pane(b) => (1, 0),
        (_, ICE) if is_pane(a) => (0, 1),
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

/// Quads of `id` lying flat on the world plane `y = plane` in `geometries`
/// (chunk 0's, whose min is the origin).
fn quads_at_y(geometries: &[GeometryProtocol], id: u32, plane: f32) -> usize {
    geometries
        .iter()
        .filter(|geometry| geometry.voxel == id)
        .map(|geometry| {
            geometry
                .indices
                .chunks_exact(6)
                .filter(|quad| {
                    quad.iter().all(|&index| {
                        (geometry.positions[index as usize * 3 + 1] - plane).abs() < 0.01
                    })
                })
                .count()
        })
        .sum()
}

#[test]
fn a_see_through_solid_roofed_with_a_pane_or_leaves_keeps_its_top_face() {
    // Ice under a cap of glass (a consumer roofed its ice with glass so it
    // would not thaw), of ruby glass and of leaves. The client draws ice as
    // a volume from its front faces alone: seen from above, its top face is
    // all of it there is. Given way to glass's lower id, the ice drew
    // nothing seen from above, the glass's frame lines alone.
    let registry = transparent_registry();
    for (cap, name) in [(GLASS, "glass"), (RUBY, "ruby glass"), (LEAVES, "leaves")] {
        for (ice_y, chunk_x) in [(3, 3), (3, SIZE as i32 - 1)] {
            let voxels = [([chunk_x, ice_y, 3], ICE), ([chunk_x, ice_y + 1, 3], cap)];
            let geometries = mesh_chunk_of(0, &voxels, &registry);
            let plane = (ice_y + 1) as f32;
            assert_eq!(
                quads_at_y(&geometries, ICE, plane),
                1,
                "ice under {name} at x {chunk_x}: its top face"
            );
            // A pane's face on the plane gives way to the solid's; a cutout
            // mass keeps its own, turned away from the ice.
            let want = if cap == LEAVES { 1 } else { 0 };
            assert_eq!(
                quads_at_y(&geometries, cap, plane),
                want,
                "{name} over ice at x {chunk_x}: its face on their plane"
            );
        }
    }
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

/// A space whose sunlight falls off along x (15 at x <= 0, one level less a
/// block east), so a water surface across it is lit unevenly.
struct GradedLight<'a> {
    voxels: &'a [([i32; 3], u32)],
}

impl VoxelAccess for GradedLight<'_> {
    fn get_voxel(&self, vx: i32, vy: i32, vz: i32) -> u32 {
        self.voxels
            .iter()
            .find(|(p, _)| *p == [vx, vy, vz])
            .map_or(AIR, |(_, id)| *id)
    }
    fn get_raw_voxel(&self, vx: i32, vy: i32, vz: i32) -> u32 {
        self.get_voxel(vx, vy, vz)
    }
    fn get_voxel_rotation(&self, _vx: i32, _vy: i32, _vz: i32) -> voxelize_core::BlockRotation {
        voxelize_core::BlockRotation::default()
    }
    fn get_voxel_stage(&self, _vx: i32, _vy: i32, _vz: i32) -> u32 {
        0
    }
    fn get_voxel_waterlogged(&self, _vx: i32, _vy: i32, _vz: i32) -> bool {
        false
    }
    fn get_voxel_fluid_level(&self, _vx: i32, _vy: i32, _vz: i32) -> u32 {
        0
    }
    fn get_sunlight(&self, vx: i32, _vy: i32, _vz: i32) -> u32 {
        (15 - vx.max(0)).clamp(0, 15) as u32
    }
    fn get_torch_light(&self, _vx: i32, _vy: i32, _vz: i32, _c: voxelize_core::LightColor) -> u32 {
        0
    }
    fn get_all_lights(&self, vx: i32, vy: i32, vz: i32) -> (u32, u32, u32, u32) {
        (self.get_sunlight(vx, vy, vz), 0, 0, 0)
    }
    fn get_max_height(&self, _vx: i32, _vz: i32) -> u32 {
        0
    }
    fn contains(&self, vx: i32, vy: i32, vz: i32) -> bool {
        (-4..12).contains(&vx) && (-4..8).contains(&vy) && (-4..8).contains(&vz)
    }
}

/// The sunlight packed on the up faces of `id`'s geometry, per quad.
fn up_face_sunlight(geometries: &[GeometryProtocol], id: u32) -> Vec<Vec<u32>> {
    geometries
        .iter()
        .filter(|g| g.voxel == id)
        .flat_map(|g| {
            g.indices
                .chunks_exact(6)
                .filter_map(|quad| {
                    let ys: Vec<f32> = quad.iter().map(|&i| g.positions[i as usize * 3 + 1]).collect();
                    let flat = ys.iter().all(|y| (y - ys[0]).abs() < 1e-3);
                    let corners: Vec<u32> = quad
                        .iter()
                        .map(|&i| voxelize_core::LightUtils::extract_sunlight(g.lights[i as usize] as u32))
                        .collect();
                    flat.then_some(corners)
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

#[test]
fn smooth_light_lights_a_see_through_sheet_at_its_corners_not_block_by_block() {
    // A row of ice (a see-through solid) on stone, open above, under light
    // that falls off eastward.
    let mut voxels = vec![];
    for x in 0..6 {
        voxels.push(([x, 0, 0], STONE));
        voxels.push(([x, 1, 0], ICE));
    }
    let space = GradedLight { voxels: &voxels };
    let flat = mesh_space_greedy(&[-2, -2, -2], &[10, 6, 6], &space, &transparent_registry());
    // Flat (the default): every corner of a block's face takes that block's
    // own light, so neighbouring faces meet at a step.
    for corners in up_face_sunlight(&flat, ICE) {
        assert!(corners.iter().all(|&c| c == corners[0]), "flat: {corners:?}");
    }
    let mut registry = transparent_registry();
    for (_, block) in registry.blocks_by_id.iter_mut() {
        block.smooth_light = block.id == ICE;
    }
    registry.build_cache();
    let smooth = mesh_space_greedy(&[-2, -2, -2], &[10, 6, 6], &space, &registry);
    let quads = up_face_sunlight(&smooth, ICE);
    assert!(!quads.is_empty());
    // Smooth: the corners average the voxels around them, so a face's east
    // and west corners differ where the light falls off.
    assert!(
        quads.iter().any(|corners| corners.iter().any(|&c| c != corners[0])),
        "smooth: {quads:?}"
    );
}

/// The area of the quads of `id` lying flat on the world plane
/// `axis = plane` (0 x, 1 y, 2 z) in `geometries` meshed from `min`, and the
/// lowest and highest y any of those quads reaches.
fn area_on_plane(
    geometries: &[GeometryProtocol],
    min: [i32; 3],
    id: u32,
    axis: usize,
    plane: f32,
) -> (f32, f32, f32) {
    let mut area = 0.0;
    let (mut low, mut high) = (f32::MAX, f32::MIN);
    for geometry in geometries.iter().filter(|geometry| geometry.voxel == id) {
        for quad in geometry.indices.chunks_exact(6) {
            let points: Vec<[f32; 3]> = quad
                .iter()
                .map(|&index| {
                    let at = index as usize * 3;
                    [
                        geometry.positions[at] + min[0] as f32,
                        geometry.positions[at + 1] + min[1] as f32,
                        geometry.positions[at + 2] + min[2] as f32,
                    ]
                })
                .collect();
            if !points.iter().all(|point| (point[axis] - plane).abs() < 0.01) {
                continue;
            }
            let extent = |a: usize| {
                let lo = points.iter().map(|point| point[a]).fold(f32::MAX, f32::min);
                let hi = points.iter().map(|point| point[a]).fold(f32::MIN, f32::max);
                hi - lo
            };
            let [u, v] = match axis {
                0 => [1, 2],
                1 => [0, 2],
                _ => [0, 1],
            };
            // The six indices are one quad's two triangles: its rectangle.
            area += extent(u) * extent(v);
            for point in &points {
                low = low.min(point[1]);
                high = high.max(point[1]);
            }
        }
    }
    (area, low, high)
}

#[test]
fn a_sheet_of_ice_on_water_is_sealed_at_its_lip() {
    // A pond a block deep under a layer that is ice over x 1..=3 and open
    // water over x 4..=5 (z 2..=4): the review's ice-water lip. Every face
    // between the two kinds is the ice's (water's faces against a block that
    // occludes fluid go), and nothing is missing: the ice's underside over
    // the water, its full-height side at the lip down to the water under it,
    // and the open water's surface meeting that side below the ice's top.
    let registry = transparent_registry();
    let mut voxels = Vec::new();
    for z in 2..=4 {
        for x in 1..=5 {
            voxels.push(([x, 2, z], WATER));
            voxels.push(([x, 3, z], if x <= 3 { ICE } else { WATER }));
        }
    }
    let geometries = mesh_chunk_of(0, &voxels, &registry);
    let min = [0, 0, 0];

    // The ice's underside over the water: all nine blocks of it.
    let (under, _, _) = area_on_plane(&geometries, min, ICE, 1, 3.0);
    assert!((under - 9.0).abs() < 0.01, "ice underside area {under}");
    // The water under the ice draws no top face (the ice's underside is it),
    // and no face of the water lies on the lip's plane.
    let (water_top_under_ice, _, _) = area_on_plane(&geometries, min, WATER, 1, 3.0);
    assert!(water_top_under_ice < 0.01, "water top under the ice: {water_top_under_ice}");
    let (water_lip, _, _) = area_on_plane(&geometries, min, WATER, 0, 4.0);
    assert!(water_lip < 0.01, "water face on the lip plane: {water_lip}");

    // The ice's side at the lip: three blocks, the whole block tall (y 3..4),
    // so whatever height the open water's edge stands at, the ice's face is
    // behind it: no slit between the water's surface and the ice.
    let (lip, low, high) = area_on_plane(&geometries, min, ICE, 0, 4.0);
    assert!((lip - 3.0).abs() < 0.01, "ice lip area {lip}");
    assert!((low - 3.0).abs() < 0.01 && (high - 4.0).abs() < 0.01, "ice lip spans {low}..{high}");

    // The open water's surface: drawn, below the ice's top, above its base.
    let surface: Vec<f32> = geometries
        .iter()
        .filter(|geometry| geometry.voxel == WATER)
        .flat_map(|geometry| {
            geometry
                .positions
                .chunks_exact(3)
                .filter(|point| point[0] + min[0] as f32 >= 4.0 - 0.01 && point[1] > 3.5)
                .map(|point| point[1])
                .collect::<Vec<_>>()
        })
        .collect();
    assert!(!surface.is_empty(), "the open water draws its surface");
    assert!(
        surface.iter().all(|&y| y > 3.5 && y <= 4.0 + 0.01),
        "the open water's surface stands within the ice's side: {surface:?}"
    );
}
