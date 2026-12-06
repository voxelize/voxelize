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
    red: fn(i32, i32, i32) -> u32,
}

impl Terrain {
    fn is_sand(&self, x: i32, y: i32, z: i32) -> bool {
        y >= 0 && y < (self.height)(x, z)
    }

    fn red(&self, x: i32, y: i32, z: i32) -> u32 {
        (self.red)(x, y, z)
    }
}

/// A red torch's light falling off round one point.
fn torch(x: i32, y: i32, z: i32) -> u32 {
    let distance = (x - 20).abs() + (y - 12).abs() + (z - 12).abs();
    (14 - distance).clamp(0, 14) as u32
}

/// Red light rising along z alone: a row of tops merged along x is lit
/// brighter on one side than the other, so splitting it must keep that
/// slope (and add no twist to it).
fn ramp(_x: i32, _y: i32, z: i32) -> u32 {
    z.rem_euclid(16) as u32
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

/// Ridges at a slant to both axes, so the sand steps in runs of
/// different lengths on either side of every chunk line and crosses the
/// line between two sections.
fn ridges(x: i32, z: i32) -> i32 {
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
    if AT
        .iter()
        .any(|&(mx, mz)| mx == x.rem_euclid(32) && mz == z.rem_euclid(16))
    {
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

fn assert_chunk_edges_watertight(height: fn(i32, i32) -> i32, red: fn(i32, i32, i32) -> u32) {
    let registry = registry();
    let terrain = Terrain { height, red };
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

fn assert_sections_watertight(height: fn(i32, i32) -> i32, red: fn(i32, i32, i32) -> u32) {
    let registry = registry();
    let terrain = Terrain { height, red };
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
fn ridges_meet_their_neighbour_chunks_without_t_junctions() {
    assert_chunk_edges_watertight(ridges, torch);
}

#[test]
fn rows_merged_apart_meet_across_the_chunk_line_without_t_junctions() {
    assert_chunk_edges_watertight(mounds, torch);
    assert_chunk_edges_watertight(mounds, ramp);
}

#[test]
fn greedy_rows_inside_a_section_meet_without_t_junctions() {
    assert_sections_watertight(ridges, torch);
    assert_sections_watertight(mounds, torch);
    assert_sections_watertight(mounds, ramp);
}

/// What the shader draws at one point of a face: the four light channels
/// (with the quad's twist taken out, as `quad-light.ts` does) and the
/// occlusion, interpolated over the one triangle that covers the point.
#[derive(Debug, Clone, Copy)]
struct Shade {
    light: [f64; 4],
    ao: f64,
}

/// The faces of a section's mesh facing `dir` that cover `point` (on a face
/// plane, in section coordinates), each as it is shaded there.
fn shade_at(geometries: &[GeometryProtocol], dir: [i32; 3], point: [f64; 3]) -> Vec<Shade> {
    let axis = dir.iter().position(|&d| d != 0).unwrap();
    let (a1, a2) = match axis {
        0 => (1, 2),
        1 => (0, 2),
        _ => (0, 1),
    };
    let mut found = Vec::new();
    for geometry in geometries {
        let position = |i: i32| {
            let i = i as usize * 3;
            [
                geometry.positions[i] as f64,
                geometry.positions[i + 1] as f64,
                geometry.positions[i + 2] as f64,
            ]
        };
        for quad in geometry.indices.chunks_exact(6) {
            let triangles = [[quad[0], quad[1], quad[2]], [quad[3], quad[4], quad[5]]];
            // The diagonal the two triangles share, and the two other corners.
            let diagonal: Vec<i32> = triangles[0]
                .iter()
                .copied()
                .filter(|v| triangles[1].contains(v))
                .collect();
            for triangle in triangles {
                let [p, q, r] = triangle.map(position);
                if [p, q, r]
                    .iter()
                    .any(|v| (v[axis] - point[axis]).abs() > 1e-6)
                {
                    continue;
                }
                let e1 = sub(q, p);
                let e2 = sub(r, p);
                let normal = [
                    e1[1] * e2[2] - e1[2] * e2[1],
                    e1[2] * e2[0] - e1[0] * e2[2],
                    e1[0] * e2[1] - e1[1] * e2[0],
                ];
                if normal[axis].abs() < 1e-9 || normal[axis].signum() != dir[axis] as f64 {
                    continue;
                }
                let area = normal[axis];
                // Barycentric weights in the plane.
                let w = |a: [f64; 3], b: [f64; 3]| {
                    ((b[a1] - a[a1]) * (point[a2] - a[a2]) - (b[a2] - a[a2]) * (point[a1] - a[a1]))
                        * if axis == 1 { -1.0 } else { 1.0 }
                };
                let weights = [w(q, r) / area, w(r, p) / area, w(p, q) / area];
                if weights.iter().any(|&x| x < -1e-9) {
                    continue;
                }
                let word = |v: i32| geometry.lights[v as usize];
                let channel = |v: i32, shift: i32| ((word(v) >> shift) & 0xF) as f64;
                let weight_of = |v: i32| {
                    triangle
                        .iter()
                        .position(|&t| t == v)
                        .map_or(0.0, |k| weights[k])
                };
                let mut light = [0.0; 4];
                for (c, shift) in [12, 8, 4, 0].into_iter().enumerate() {
                    let linear: f64 = (0..3)
                        .map(|k| weights[k] * channel(triangle[k], shift))
                        .sum();
                    let twist = if diagonal.len() == 2 {
                        let others: Vec<i32> = quad
                            .iter()
                            .copied()
                            .filter(|v| !diagonal.contains(v))
                            .collect::<std::collections::BTreeSet<_>>()
                            .into_iter()
                            .collect();
                        if others.len() == 2 {
                            (channel(diagonal[0], shift) + channel(diagonal[1], shift)
                                - channel(others[0], shift)
                                - channel(others[1], shift))
                                * weight_of(diagonal[0])
                                * weight_of(diagonal[1])
                        } else {
                            0.0
                        }
                    } else {
                        0.0
                    };
                    light[c] = linear - twist;
                }
                let ao = (0..3)
                    .map(|k| weights[k] * ((word(triangle[k]) >> AO_SHIFT) & 0x3) as f64)
                    .sum();
                found.push(Shade { light, ao });
            }
        }
    }
    found
}

/// Every exposed face of the terrain, as its voxel and direction.
fn exposed_faces(terrain: &Terrain, min: [i32; 3]) -> Vec<([i32; 3], [i32; 3])> {
    let mut faces = Vec::new();
    for x in min[0]..min[0] + CHUNK {
        for y in min[1]..min[1] + SECTION {
            for z in min[2]..min[2] + CHUNK {
                if !terrain.is_sand(x, y, z) {
                    continue;
                }
                for dir in [
                    [1, 0, 0],
                    [-1, 0, 0],
                    [0, 1, 0],
                    [0, -1, 0],
                    [0, 0, 1],
                    [0, 0, -1],
                ] {
                    if !terrain.is_sand(x + dir[0], y + dir[1], z + dir[2]) {
                        faces.push(([x, y, z], dir));
                    }
                }
            }
        }
    }
    faces
}

fn assert_drawn_alike(height: fn(i32, i32) -> i32, red: fn(i32, i32, i32) -> u32) {
    let registry = registry();
    let terrain = Terrain { height, red };
    // Points inside a face away from any edge a mesh could have.
    const SAMPLES: [[f64; 2]; 4] = [
        [0.3137, 0.4719],
        [0.7291, 0.2063],
        [0.5843, 0.8117],
        [0.1171, 0.9353],
    ];
    let mut compared = 0;
    let mut grew = (0, 0);
    for cx in 0..2 {
        for cz in 0..2 {
            for sy in 0..2 {
                let min = [cx * CHUNK, sy * SECTION, cz * CHUNK];
                let max = [min[0] + CHUNK, min[1] + SECTION, min[2] + CHUNK];
                super::watertight::SKIP.with(|skip| skip.set(true));
                let before = mesh_space_greedy(&min, &max, &terrain, &registry);
                super::watertight::SKIP.with(|skip| skip.set(false));
                let after = mesh_space_greedy(&min, &max, &terrain, &registry);
                let triangles =
                    |g: &[GeometryProtocol]| g.iter().map(|g| g.indices.len() / 3).sum::<usize>();
                grew.0 += triangles(&before);
                grew.1 += triangles(&after);
                for (voxel, dir) in exposed_faces(&terrain, min) {
                    let axis = dir.iter().position(|&d| d != 0).unwrap();
                    let (a1, a2) = match axis {
                        0 => (1, 2),
                        1 => (0, 2),
                        _ => (0, 1),
                    };
                    for sample in SAMPLES {
                        let mut point = [0.0; 3];
                        point[axis] = (voxel[axis] - min[axis]) as f64
                            + if dir[axis] > 0 { 1.0 } else { 0.0 };
                        point[a1] = (voxel[a1] - min[a1]) as f64 + sample[0];
                        point[a2] = (voxel[a2] - min[a2]) as f64 + sample[1];
                        let was = shade_at(&before, dir, point);
                        let now = shade_at(&after, dir, point);
                        assert_eq!(
                            was.len(),
                            1,
                            "before: {voxel:?} {dir:?} covered {} times",
                            was.len()
                        );
                        assert_eq!(
                            now.len(),
                            1,
                            "after: {voxel:?} {dir:?} covered {} times",
                            now.len()
                        );
                        let (was, now) = (was[0], now[0]);
                        for c in 0..4 {
                            assert!(
                                (was.light[c] - now.light[c]).abs() < 1e-6,
                                "light at {point:?} facing {dir:?} moved: {was:?} -> {now:?}"
                            );
                        }
                        assert!(
                            (was.ao - now.ao).abs() < 1e-6,
                            "occlusion at {point:?} facing {dir:?} moved: {was:?} -> {now:?}"
                        );
                        compared += 1;
                    }
                }
            }
        }
    }
    assert!(compared > 1000);
    eprintln!("triangles: {} before, {} after", grew.0, grew.1);
}

#[test]
fn closing_the_mesh_draws_every_face_as_before() {
    assert_drawn_alike(ridges, torch);
    assert_drawn_alike(mounds, torch);
    assert_drawn_alike(mounds, ramp);
}
