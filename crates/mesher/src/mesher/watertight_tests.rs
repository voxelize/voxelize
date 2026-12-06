//! Watertight terrain: where two faces meet along an edge, each has a vertex
//! wherever the other does. A vertex lying strictly inside another face's
//! edge (a T-junction) leaves the rasterizer a sliver along that edge that
//! neither face covers, and the background shows through it as single
//! pixels: on a chunk's edge (two meshes) and between two rows a greedy
//! sweep merged differently (one mesh).

use super::*;

use voxelize_core::{BlockFace, BlockRotation, LightColor, VoxelAccess};

const AIR: u32 = 0;
const SAND: u32 = 1;
const CHUNK: i32 = 16;
const SECTION: i32 = 8;

fn faces() -> Vec<BlockFace> {
    [
        ("px", [1, 0, 0]),
        ("nx", [-1, 0, 0]),
        ("py", [0, 1, 0]),
        ("ny", [0, -1, 0]),
        ("pz", [0, 0, 1]),
        ("nz", [0, 0, -1]),
    ]
    .into_iter()
    .map(|(name, dir)| BlockFace {
        name: name.to_string(),
        name_lower: name.to_string(),
        dir,
        ..Default::default()
    })
    .collect()
}

/// Blocks read the way a registry arrives, so fields added to `Block` later
/// with a default do not touch this file.
fn block(id: u32, name: &str, is_empty: bool, is_opaque: bool) -> Block {
    let mut block: Block = serde_json::from_value(serde_json::json!({
        "id": id,
        "name": name,
        "rotatable": false,
        "yRotatable": false,
        "isEmpty": is_empty,
        "isFluid": false,
        "isOpaque": is_opaque,
        "isSeeThrough": false,
        "isTransparent": [false, false, false, false, false, false],
        "transparentStandalone": false,
        "faces": [],
        "aabbs": if is_empty {
            serde_json::json!([])
        } else {
            serde_json::json!([{
                "minX": 0.0, "minY": 0.0, "minZ": 0.0,
                "maxX": 1.0, "maxY": 1.0, "maxZ": 1.0
            }])
        },
        "dynamicPatterns": null,
    }))
    .expect("a block as a registry sends it");
    block.name_lower = name.to_lowercase();
    block
}

fn registry() -> Registry {
    let air = block(AIR, "Air", true, false);
    let sand = Block {
        faces: faces(),
        ..block(SAND, "Sand", false, true)
    };
    let mut registry = Registry::new(vec![(AIR, air), (SAND, sand)]);
    registry.build_cache();
    registry
}

/// Sand up to a height per column, sunlit above it, with a red torch's
/// light falling off round one point so faces differ in light as well as in
/// occlusion.
struct Terrain {
    height: fn(i32, i32) -> i32,
}

impl Terrain {
    fn is_sand(&self, x: i32, y: i32, z: i32) -> bool {
        y >= 0 && y < (self.height)(x, z)
    }

    fn red(&self, x: i32, y: i32, z: i32) -> u32 {
        let distance = (x - 20).abs() + (y - 12).abs() + (z - 12).abs();
        (14 - distance).clamp(0, 14) as u32
    }
}

impl VoxelAccess for Terrain {
    fn get_voxel(&self, vx: i32, vy: i32, vz: i32) -> u32 {
        if self.is_sand(vx, vy, vz) {
            SAND
        } else {
            AIR
        }
    }

    fn get_raw_voxel(&self, vx: i32, vy: i32, vz: i32) -> u32 {
        self.get_voxel(vx, vy, vz)
    }

    fn get_voxel_rotation(&self, _vx: i32, _vy: i32, _vz: i32) -> BlockRotation {
        BlockRotation::default()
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

    fn get_sunlight(&self, vx: i32, vy: i32, vz: i32) -> u32 {
        if self.is_sand(vx, vy, vz) {
            0
        } else {
            15
        }
    }

    fn get_torch_light(&self, vx: i32, vy: i32, vz: i32, color: LightColor) -> u32 {
        match color {
            LightColor::Red if !self.is_sand(vx, vy, vz) => self.red(vx, vy, vz),
            _ => 0,
        }
    }

    fn get_all_lights(&self, vx: i32, vy: i32, vz: i32) -> (u32, u32, u32, u32) {
        let red = self.get_torch_light(vx, vy, vz, LightColor::Red);
        (self.get_sunlight(vx, vy, vz), red, 0, 0)
    }

    fn get_max_height(&self, vx: i32, vz: i32) -> u32 {
        ((self.height)(vx, vz) - 1).max(0) as u32
    }

    fn contains(&self, vx: i32, vy: i32, vz: i32) -> bool {
        (-64..96).contains(&vx) && (-64..96).contains(&vy) && (-64..96).contains(&vz)
    }
}

/// Dunes: ridges at a slant to both axes, so the sand steps in runs of
/// different lengths on either side of every chunk line and crosses the
/// line between two sections.
fn dunes(x: i32, z: i32) -> i32 {
    let (x, z) = (x as f64, z as f64);
    let ridge = 2.6 * (x * 0.31 + z * 0.17).sin() + 1.7 * (z * 0.43 - x * 0.12).cos();
    8 + ridge.round() as i32
}

/// A flat floor with lone mounds on either side of the chunk line at x = 16,
/// none on it: each side's greedy rows end on that line where its own
/// mounds broke them, as the reported edge did (one side's tops ending at
/// z = 18, 19, 21, 24, the other's at 18, 19, 20, 25).
fn mounds(x: i32, z: i32) -> i32 {
    const AT: [(i32, i32); 8] = [
        (9, 2),
        (12, 5),
        (6, 9),
        (13, 13),
        (21, 3),
        (25, 7),
        (19, 10),
        (28, 14),
    ];
    if AT.iter().any(|&(mx, mz)| mx == x.rem_euclid(32) && mz == z.rem_euclid(16)) {
        6
    } else {
        5
    }
}

/// One meshed section: its triangles in world coordinates.
struct Section {
    min: [i32; 3],
    triangles: Vec<[[f64; 3]; 3]>,
}

fn mesh(terrain: &Terrain, registry: &Registry, min: [i32; 3]) -> Section {
    let max = [min[0] + CHUNK, min[1] + SECTION, min[2] + CHUNK];
    let mut triangles = Vec::new();
    for geometry in mesh_space_greedy(&min, &max, terrain, registry) {
        let at = |index: i32| {
            let i = index as usize * 3;
            [
                geometry.positions[i] as f64 + min[0] as f64,
                geometry.positions[i + 1] as f64 + min[1] as f64,
                geometry.positions[i + 2] as f64 + min[2] as f64,
            ]
        };
        for triangle in geometry.indices.chunks_exact(3) {
            triangles.push([at(triangle[0]), at(triangle[1]), at(triangle[2])]);
        }
    }
    Section { min, triangles }
}

fn sections(terrain: &Terrain, registry: &Registry) -> Vec<Section> {
    let mut sections = Vec::new();
    for cx in 0..2 {
        for cz in 0..2 {
            for sy in 0..2 {
                sections.push(mesh(
                    terrain,
                    registry,
                    [cx * CHUNK, sy * SECTION, cz * CHUNK],
                ));
            }
        }
    }
    sections
}

fn sub(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

fn dot(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

/// Whether `p` lies on the segment `a`-`b` and is neither end of it.
fn strictly_inside(p: [f64; 3], a: [f64; 3], b: [f64; 3]) -> bool {
    let ab = sub(b, a);
    let ap = sub(p, a);
    let cross = [
        ab[1] * ap[2] - ab[2] * ap[1],
        ab[2] * ap[0] - ab[0] * ap[2],
        ab[0] * ap[1] - ab[1] * ap[0],
    ];
    let along = dot(ap, ab);
    cross.iter().all(|c| c.abs() < 1e-9) && along > 1e-9 && along < dot(ab, ab) - 1e-9
}

/// Every vertex of `from` that lies strictly inside an edge of `into`, with
/// that edge.
fn t_junctions(from: &Section, into: &Section) -> Vec<([f64; 3], [f64; 3], [f64; 3])> {
    let mut vertices: Vec<[f64; 3]> = from.triangles.iter().flatten().copied().collect();
    vertices.sort_by(|a, b| a.partial_cmp(b).unwrap());
    vertices.dedup();
    let mut found = Vec::new();
    for triangle in &into.triangles {
        for k in 0..3 {
            let (a, b) = (triangle[k], triangle[(k + 1) % 3]);
            for &p in &vertices {
                if strictly_inside(p, a, b) {
                    found.push((p, a, b));
                }
            }
        }
    }
    found.sort_by(|x, y| x.partial_cmp(y).unwrap());
    found.dedup();
    found
}

fn touch(a: &Section, b: &Section) -> bool {
    let gap = |axis: usize, size: i32| (a.min[axis] - b.min[axis]).abs() == size;
    let same = |axis: usize| a.min[axis] == b.min[axis];
    (gap(0, CHUNK) && same(1) && same(2))
        || (gap(1, SECTION) && same(0) && same(2))
        || (gap(2, CHUNK) && same(0) && same(1))
}

fn report(found: &[([f64; 3], [f64; 3], [f64; 3])]) -> String {
    found
        .iter()
        .take(8)
        .map(|(p, a, b)| format!("{p:?} inside {a:?}-{b:?}"))
        .collect::<Vec<_>>()
        .join("\n  ")
}

fn assert_chunk_edges_watertight(height: fn(i32, i32) -> i32) {
    let registry = registry();
    let terrain = Terrain { height };
    let sections = sections(&terrain, &registry);
    assert!(sections.iter().any(|s| !s.triangles.is_empty()));
    let mut total = 0;
    let mut first = Vec::new();
    for a in &sections {
        for b in &sections {
            if !touch(a, b) {
                continue;
            }
            let found = t_junctions(a, b);
            if !found.is_empty() && first.is_empty() {
                first = found.clone();
                eprintln!("section {:?} into section {:?}:", a.min, b.min);
            }
            total += found.len();
        }
    }
    assert_eq!(
        total,
        0,
        "{total} vertices of one section lie inside an edge of its neighbour's mesh:\n  {}",
        report(&first)
    );
}

fn assert_sections_watertight(height: fn(i32, i32) -> i32) {
    let registry = registry();
    let terrain = Terrain { height };
    let sections = sections(&terrain, &registry);
    let mut total = 0;
    let mut first = Vec::new();
    for section in &sections {
        let found = t_junctions(section, section);
        if !found.is_empty() && first.is_empty() {
            first = found.clone();
            eprintln!("inside section {:?}:", section.min);
        }
        total += found.len();
    }
    assert_eq!(
        total,
        0,
        "{total} vertices lie inside an edge of their own section's mesh:\n  {}",
        report(&first)
    );
}

#[test]
#[ignore = "fails until the mesher closes its T-junctions (next commit)"]
fn dunes_meet_their_neighbour_chunks_without_t_junctions() {
    assert_chunk_edges_watertight(dunes);
}

#[test]
#[ignore = "fails until the mesher closes its T-junctions (next commit)"]
fn rows_merged_apart_meet_across_the_chunk_line_without_t_junctions() {
    assert_chunk_edges_watertight(mounds);
}

#[test]
#[ignore = "fails until the mesher closes its T-junctions (next commit)"]
fn greedy_rows_inside_a_section_meet_without_t_junctions() {
    assert_sections_watertight(dunes);
    assert_sections_watertight(mounds);
}
