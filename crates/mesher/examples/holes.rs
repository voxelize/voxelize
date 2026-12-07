//! Holes in the ground, meshed and looked at.
//!
//! Two fixture scenes are built from voxels the way a client meshes them
//! (each chunk's sections through `mesh_chunk_with_registry_chunks`, from
//! the nine chunks round it): sand dunes cut by a worm's trench with
//! terraced walls, and a beach stepping down to the sea. Both lay the ground
//! as a game lays soft ground, with an opaque leaning skin (a wedge, turned
//! to face its step) against every step one block high; the beach's water
//! stands against the skins' open sides.
//!
//! ```text
//! cargo run --release -p voxelize-mesher --example holes -- probe
//! cargo run --release -p voxelize-mesher --example holes -- capture <dune|beach> <out.ppm>
//! ```
//!
//! `probe` requires every part of a face that a neighbour leaves open to be
//! drawn and prints what is not: sand faces beside skins, and water sides
//! against them. `capture` rasterizes the meshes on the CPU (back faces
//! culled, as the GPU does), so a face the mesher dropped shows what lies
//! behind it: the sky, or the far sea under the world. It writes a binary
//! PPM at 1200x780, the same camera for a given scene every time, so an
//! image from one build of the mesher can be set beside another's.

use std::collections::HashMap;
use std::io::Write;

use voxelize_mesher::{
    mesh_chunk_with_registry_chunks, Block, BlockFace, BlockRotation, BlockUtils, ChunkData,
    CornerData, LightUtils, MeshConfig, Registry, AABB, UV,
};

const CHUNK: i32 = 16;
const HEIGHT: i32 = 64;
const SUB_CHUNKS: i32 = 4;
const SECTION: i32 = HEIGHT / SUB_CHUNKS;

const AIR: u32 = 0;
const SAND: u32 = 1;
const STONE: u32 = 2;
const WATER: u32 = 3;
/// A leaning skin: an opaque wedge laid against a step, rising toward +x
/// upright and turned about the vertical to face its step. Opaque because
/// no side of it is declared transparent (the block builder's default),
/// with the default whole-cell box; turning keeps it off the greedy path,
/// so it draws its slope.
const SKIN: u32 = 4;

/* ---------------------------------------------------------------------- */
/*                                 blocks                                  */
/* ---------------------------------------------------------------------- */

fn face(name: &str, dir: [i32; 3], pos: [[f32; 3]; 4]) -> BlockFace {
    BlockFace {
        name: name.to_string(),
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
        name_lower: String::new(),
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
        faces: cube_faces(),
        aabbs: vec![AABB::create(0.0, 0.0, 0.0, 1.0, 1.0, 1.0)],
        dynamic_patterns: None,
        connected: None,
        branch: None,
        branch_sockets: vec![],
        branch_shell: false,
        stage_faces: None,
        tufts: None,
    }
}

fn registry() -> Registry {
    let blocks = vec![
        Block {
            is_empty: true,
            faces: vec![],
            aabbs: vec![],
            ..block(AIR, "Air")
        },
        Block {
            is_opaque: true,
            ..block(SAND, "Sand")
        },
        Block {
            is_opaque: true,
            ..block(STONE, "Stone")
        },
        Block {
            is_fluid: true,
            is_waterlogging_fluid: true,
            is_see_through: true,
            is_transparent: [true; 6],
            ..block(WATER, "Water")
        },
        Block {
            is_opaque: true,
            y_rotatable: true,
            faces: wedge_faces(),
            ..block(SKIN, "Skin")
        },
    ];
    let mut registry = Registry::new(blocks.into_iter().map(|b| (b.id, b)).collect());
    registry.build_cache();
    registry
}

fn is_solid_id(id: u32) -> bool {
    id == SAND || id == STONE || id == SKIN
}

/// Where the high side of a skin turned by `rotation` faces.
fn skin_high_side(rotation: &BlockRotation) -> [f32; 3] {
    let mut dir = [1.0, 0.0, 0.0];
    rotation.rotate_direction(&mut dir, true);
    dir
}

/// A skin rising toward `(dx, dz)`, as its raw voxel.
fn skin_toward(dx: i32, dz: i32) -> u32 {
    (0..4)
        .map(|quarters| BlockRotation::PY(quarters as f32 * std::f32::consts::FRAC_PI_2))
        .find_map(|rotation| {
            let high = skin_high_side(&rotation);
            (high[0].round() as i32 == dx && high[2].round() as i32 == dz)
                .then(|| BlockUtils::insert_rotation(SKIN, &rotation))
        })
        .expect("a quarter turn faces every side")
}

/// Whether a point of a cell (in the cell's own frame) is inside the solid
/// the voxel `raw` stands for there.
fn is_inside(raw: u32, point: [f32; 3]) -> bool {
    match raw & 0xFFFF {
        SAND | STONE => true,
        SKIN => {
            let high = skin_high_side(&BlockUtils::extract_rotation(raw));
            let along = (point[0] - 0.5) * high[0] + (point[2] - 0.5) * high[2] + 0.5;
            point[1] <= along + 1e-4
        }
        _ => false,
    }
}

/* ---------------------------------------------------------------------- */
/*                                 scenes                                  */
/* ---------------------------------------------------------------------- */

fn hash3(x: i32, y: i32, z: i32, seed: u32) -> u32 {
    let mut h = (x as u32).wrapping_mul(0x9E37_79B1)
        ^ (y as u32).wrapping_mul(0x85EB_CA77)
        ^ (z as u32).wrapping_mul(0xC2B2_AE3D)
        ^ seed.wrapping_mul(0x27D4_EB2F);
    h ^= h >> 15;
    h = h.wrapping_mul(0x2C1B_3C6D);
    h ^= h >> 12;
    h = h.wrapping_mul(0x297A_2D39);
    h ^ (h >> 15)
}

fn unit(x: i32, z: i32, seed: u32) -> f32 {
    (hash3(x, 0, z, seed) & 0xFFFF) as f32 / 65535.0
}

/// Value noise over a lattice `cell` blocks wide, in 0..1.
fn smooth2(x: f32, z: f32, cell: f32, seed: u32) -> f32 {
    let (gx, gz) = ((x / cell).floor(), (z / cell).floor());
    let (fx, fz) = (x / cell - gx, z / cell - gz);
    let (sx, sz) = (fx * fx * (3.0 - 2.0 * fx), fz * fz * (3.0 - 2.0 * fz));
    let at = |ix: f32, iz: f32| unit(ix as i32, iz as i32, seed);
    let a = at(gx, gz) + (at(gx + 1.0, gz) - at(gx, gz)) * sx;
    let b = at(gx, gz + 1.0) + (at(gx + 1.0, gz + 1.0) - at(gx, gz + 1.0)) * sx;
    a + (b - a) * sz
}

#[derive(Clone, Copy, PartialEq)]
enum Scene {
    Dune,
    Beach,
}

const SEA_LEVEL: i32 = 16;

impl Scene {
    /// Chunks the scene spans along x and z.
    fn span(self) -> i32 {
        match self {
            Scene::Dune => 12,
            Scene::Beach => 9,
        }
    }

    fn parse(name: &str) -> Option<Self> {
        match name {
            "dune" => Some(Self::Dune),
            "beach" => Some(Self::Beach),
            _ => None,
        }
    }

    /// The first cell above the ground of a column.
    fn top(self, x: i32, z: i32) -> i32 {
        let (fx, fz) = (x as f32, z as f32);
        match self {
            Scene::Dune => {
                // Rolling dunes, terraced a block at a time.
                let ground = 24.0 + smooth2(fx, fz, 28.0, 1) * 14.0 + smooth2(fx, fz, 9.0, 2) * 4.0;
                // A worm's trench meandering across the scene, its walls
                // stepped down a block for every block in from its rim.
                let path = 64.0 + 22.0 * (fx * 0.045).sin() + 6.0 * (fx * 0.13 + 1.0).sin();
                let reach = (fz - path).abs();
                let floor = 13.0 + smooth2(fx, fz, 6.0, 3) * 2.0;
                let carved = floor + (reach - 3.0).max(0.0) * 1.0;
                ground.min(carved).floor() as i32
            }
            Scene::Beach => {
                // A beach stepping down toward +x into the sea, with a
                // sandbar and rises behind.
                let shore = 72.0 + 10.0 * (fz * 0.05).sin();
                let fall = (shore - fx) * 0.16;
                let dunes = smooth2(fx, fz, 14.0, 7) * 4.0 + smooth2(fx, fz, 5.0, 8) * 1.5;
                let bar = 3.5 * (-((fx - 100.0) / 6.0).powi(2)).exp();
                (SEA_LEVEL as f32 + fall + dunes - 1.0 + bar)
                    .clamp(6.0, 40.0)
                    .floor() as i32
            }
        }
    }

    fn voxel(self, x: i32, y: i32, z: i32) -> u32 {
        if !(0..HEIGHT).contains(&y) {
            return AIR;
        }
        let t = self.top(x, z);
        if y < t {
            return if y < t - 5 { STONE } else { SAND };
        }
        if self == Scene::Beach {
            // Sea stacks off the shore.
            let stacks = [(108, 40, 5.0, 34), (118, 86, 4.0, 28), (96, 112, 3.0, 24)];
            for (sx, sz, radius, height) in stacks {
                let (dx, dz) = ((x - sx) as f32, (z - sz) as f32);
                let wobble = 0.8 * (y as f32 * 0.7 + sx as f32).sin();
                if dx * dx + dz * dz <= (radius + wobble).powi(2) && y < height {
                    return STONE;
                }
            }
        }
        if y == t {
            for (dx, dz) in [(1, 0), (-1, 0), (0, 1), (0, -1)] {
                if self.top(x + dx, z + dz) == t + 1 {
                    return skin_toward(dx, dz);
                }
            }
        }
        if self == Scene::Beach && y < SEA_LEVEL {
            return WATER;
        }
        AIR
    }
}

/* ---------------------------------------------------------------------- */
/*                                meshing                                  */
/* ---------------------------------------------------------------------- */

fn chunk_data(scene: Scene, cx: i32, cz: i32) -> ChunkData {
    let len = (CHUNK * HEIGHT * CHUNK) as usize;
    let mut voxels = vec![0u32; len];
    let mut lights = vec![0u32; len];
    for lx in 0..CHUNK {
        for lz in 0..CHUNK {
            let (x, z) = (cx * CHUNK + lx, cz * CHUNK + lz);
            // Sunlight down each column until the first solid block, dimmer
            // under water.
            let mut sun = 15u32;
            for ly in (0..HEIGHT).rev() {
                let raw = scene.voxel(x, ly, z);
                let at = (lx * HEIGHT * CHUNK + ly * CHUNK + lz) as usize;
                voxels[at] = raw;
                let id = raw & 0xFFFF;
                if is_solid_id(id) {
                    sun = 0;
                } else if id == WATER {
                    sun = sun.saturating_sub(1).max(10);
                }
                lights[at] = LightUtils::insert_sunlight(0, if is_solid_id(id) { 0 } else { sun });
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

/// A drawn triangle in world coordinates: its corners, the light word of
/// each, and the block it belongs to.
#[derive(Clone, Copy)]
struct Triangle {
    corners: [[f32; 3]; 3],
    lights: [i32; 3],
    voxel: u32,
}

/// Every section of every chunk of a scene, meshed as a client meshes it.
/// Chunks past the scene's edge are not there (`None`), so its rim is
/// walled the way a client walls the edge of what it has loaded.
fn mesh_scene(scene: Scene) -> Vec<Triangle> {
    let registry = registry();
    let mut cache: HashMap<(i32, i32), ChunkData> = HashMap::new();
    let mut triangles = Vec::new();
    let span = scene.span();
    for cz in 0..span {
        for cx in 0..span {
            let mut around = Vec::with_capacity(9);
            for dz in -1..=1 {
                for dx in -1..=1 {
                    let (nx, nz) = (cx + dx, cz + dz);
                    if !(0..span).contains(&nx) || !(0..span).contains(&nz) {
                        around.push(None);
                        continue;
                    }
                    let data = cache
                        .entry((nx, nz))
                        .or_insert_with(|| chunk_data(scene, nx, nz));
                    around.push(Some(ChunkData {
                        voxels: data.voxels.clone(),
                        lights: data.lights.clone(),
                        shape: data.shape,
                        min: data.min,
                    }));
                }
            }
            for level in 0..SUB_CHUNKS {
                let min = [cx * CHUNK, level * SECTION, cz * CHUNK];
                let max = [min[0] + CHUNK, min[1] + SECTION, min[2] + CHUNK];
                let output = mesh_chunk_with_registry_chunks(
                    &around,
                    min,
                    max,
                    MeshConfig { chunk_size: CHUNK },
                    &registry,
                );
                for geometry in &output.geometries {
                    let at = |index: i32| {
                        let i = index as usize * 3;
                        [0, 1, 2].map(|axis| geometry.positions[i + axis] + min[axis] as f32)
                    };
                    for t in geometry.indices.chunks_exact(3) {
                        triangles.push(Triangle {
                            corners: [at(t[0]), at(t[1]), at(t[2])],
                            lights: [0, 1, 2].map(|k| geometry.lights[t[k] as usize]),
                            voxel: geometry.voxel,
                        });
                    }
                }
            }
        }
    }
    triangles
}

/* ---------------------------------------------------------------------- */
/*                                 probe                                   */
/* ---------------------------------------------------------------------- */

fn sub(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

fn cross(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

fn dot(a: [f32; 3], b: [f32; 3]) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

fn normalize(a: [f32; 3]) -> [f32; 3] {
    let len = dot(a, a).sqrt().max(1e-12);
    [a[0] / len, a[1] / len, a[2] / len]
}

/// The triangles lying flat on an axis plane, by (axis, plane x 16, the
/// sign they face along it).
fn plane_index(triangles: &[Triangle]) -> HashMap<(usize, i32, i32), Vec<Triangle>> {
    let mut index: HashMap<(usize, i32, i32), Vec<Triangle>> = HashMap::new();
    for triangle in triangles {
        let [a, b, c] = triangle.corners;
        let normal = cross(sub(b, a), sub(c, a));
        let length = dot(normal, normal).sqrt();
        if length < 1e-6 {
            continue;
        }
        let axis = (0..3)
            .max_by(|&p, &q| normal[p].abs().total_cmp(&normal[q].abs()))
            .unwrap();
        if normal[axis].abs() / length < 0.999 {
            continue;
        }
        if (b[axis] - a[axis]).abs() > 1e-3 || (c[axis] - a[axis]).abs() > 1e-3 {
            continue;
        }
        let key = (
            axis,
            (a[axis] * 16.0).round() as i32,
            normal[axis].signum() as i32,
        );
        index.entry(key).or_default().push(*triangle);
    }
    index
}

/// Whether a triangle holds the point `(u, v)` of its plane.
fn holds(triangle: &Triangle, [u, v]: [usize; 2], point: [f32; 2]) -> bool {
    let [a, b, c] = triangle.corners;
    let side = |p: [f32; 3], q: [f32; 3]| {
        (q[u] - p[u]) * (point[1] - p[v]) - (q[v] - p[v]) * (point[0] - p[u])
    };
    let (d1, d2, d3) = (side(a, b), side(b, c), side(c, a));
    let has_negative = d1 < -1e-5 || d2 < -1e-5 || d3 < -1e-5;
    let has_positive = d1 > 1e-5 || d2 > 1e-5 || d3 > 1e-5;
    !(has_negative && has_positive)
}

/// Every face of a sand or stone voxel, and every side of a water voxel
/// against a skin, sampled where its neighbour leaves it open: the faces
/// with a sample no triangle of the right block draws, facing out.
fn probe(scene: Scene, triangles: &[Triangle]) -> (usize, usize, usize, usize) {
    let index = plane_index(triangles);
    let samples = [0.1f32, 0.3, 0.5, 0.7, 0.9];
    let (mut sand_faces, mut sand_holes, mut water_sides, mut water_holes) = (0, 0, 0, 0);
    let area = 0..scene.span() * CHUNK;
    for x in area.clone() {
        for y in 0..HEIGHT {
            for z in area.clone() {
                let id = scene.voxel(x, y, z) & 0xFFFF;
                let is_water = id == WATER;
                if !(id == SAND || id == STONE || is_water) {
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
                    let beyond = [x + dir[0], y + dir[1], z + dir[2]];
                    if beyond[1] < 0 || !area.contains(&beyond[0]) || !area.contains(&beyond[2]) {
                        continue;
                    }
                    let raw = scene.voxel(beyond[0], beyond[1], beyond[2]);
                    if is_water && (raw & 0xFFFF != SKIN || dir[1] != 0) {
                        continue;
                    }
                    let axis = (0..3).find(|&a| dir[a] != 0).unwrap();
                    let plane = [x, y, z][axis] + (dir[axis] > 0) as i32;
                    let uv = match axis {
                        0 => [2, 1],
                        1 => [0, 2],
                        _ => [0, 1],
                    };
                    // Water stands under its lowered surface.
                    let heights: &[f32] = if is_water && scene.voxel(x, y + 1, z) & 0xFFFF != WATER
                    {
                        &[0.1, 0.3]
                    } else {
                        &samples
                    };
                    let drawn_by = |voxel: u32| {
                        if is_water {
                            voxel == WATER
                        } else {
                            voxel != WATER
                        }
                    };
                    let candidates = index.get(&(axis, plane * 16, dir[axis]));
                    let mut is_hole = false;
                    let mut is_open = false;
                    for su in samples {
                        for &sv in if uv[1] == 1 { heights } else { &samples } {
                            let mut point = [x as f32, y as f32, z as f32];
                            point[axis] = plane as f32;
                            point[uv[0]] += su;
                            point[uv[1]] += sv;
                            let mut local = [0, 1, 2].map(|a| point[a] - beyond[a] as f32);
                            local[axis] += dir[axis] as f32 * 0.01;
                            if is_inside(raw, local) {
                                continue;
                            }
                            is_open = true;
                            let is_drawn = candidates.is_some_and(|list| {
                                list.iter().any(|t| {
                                    drawn_by(t.voxel) && holds(t, uv, [point[uv[0]], point[uv[1]]])
                                })
                            });
                            is_hole |= !is_drawn;
                        }
                    }
                    if !is_open {
                        continue;
                    }
                    if is_water {
                        water_sides += 1;
                        water_holes += is_hole as usize;
                    } else {
                        sand_faces += 1;
                        sand_holes += is_hole as usize;
                    }
                }
            }
        }
    }
    (sand_faces, sand_holes, water_sides, water_holes)
}

/* ---------------------------------------------------------------------- */
/*                                capture                                  */
/* ---------------------------------------------------------------------- */

const WIDTH: usize = 1200;
const HEIGHT_PX: usize = 780;
/// Samples per pixel along each axis.
const SUPERSAMPLE: usize = 2;

struct Look {
    eye: [f32; 3],
    target: [f32; 3],
    fov_y_degrees: f32,
    sun: [f32; 3],
    sun_color: [f32; 3],
    ambient: [f32; 3],
    sky_zenith: [f32; 3],
    sky_horizon: [f32; 3],
    far_sea: [f32; 3],
    /// The height of the far layer's sea, which lies under the whole world.
    far_sea_y: f32,
    fog: [f32; 3],
    fog_density: f32,
    water: [f32; 3],
}

impl Scene {
    fn look(self) -> Look {
        match self {
            // Aerial, over terraced dunes toward the trench's terraced wall,
            // in a hazy, dusty light.
            Scene::Dune => Look {
                eye: [40.0, 20.0, 24.0],
                target: [60.0, 0.0, 62.0],
                fov_y_degrees: 60.0,
                sun: normalize([-0.45, 0.62, 0.64]),
                sun_color: [1.05, 0.93, 0.78],
                ambient: [0.46, 0.42, 0.42],
                sky_zenith: [0.62, 0.62, 0.70],
                sky_horizon: [0.93, 0.83, 0.76],
                far_sea: [0.33, 0.56, 0.80],
                far_sea_y: 2.0,
                fog: [0.90, 0.80, 0.72],
                fog_density: 0.0085,
                water: [0.18, 0.36, 0.48],
            },
            // Over the shallows, up the stepped beach toward the sun
            // setting behind it, the lagoon's edge to the left.
            Scene::Beach => Look {
                eye: [88.0, 6.0, 46.0],
                target: [70.0, -3.0, 66.0],
                fov_y_degrees: 58.0,
                sun: normalize([-0.85, 0.2, 0.12]),
                sun_color: [1.3, 0.85, 0.55],
                ambient: [0.66, 0.54, 0.52],
                sky_zenith: [0.52, 0.48, 0.66],
                sky_horizon: [1.0, 0.70, 0.52],
                far_sea: [0.42, 0.44, 0.58],
                far_sea_y: SEA_LEVEL as f32 - 0.15,
                fog: [0.98, 0.74, 0.60],
                fog_density: 0.0052,
                water: [0.20, 0.24, 0.38],
            },
        }
    }
}

struct Camera {
    eye: [f32; 3],
    forward: [f32; 3],
    right: [f32; 3],
    up: [f32; 3],
    tan_half: f32,
    aspect: f32,
    width: f32,
    height: f32,
}

const NEAR: f32 = 0.05;

impl Camera {
    fn new(look: &Look, width: usize, height: usize) -> Self {
        let forward = normalize(sub(look.target, look.eye));
        let right = normalize(cross(forward, [0.0, 1.0, 0.0]));
        let up = cross(right, forward);
        Self {
            eye: look.eye,
            forward,
            right,
            up,
            tan_half: (look.fov_y_degrees.to_radians() * 0.5).tan(),
            aspect: width as f32 / height as f32,
            width: width as f32,
            height: height as f32,
        }
    }

    /// A world point in the camera's frame: across, up, and depth ahead.
    fn view(&self, p: [f32; 3]) -> [f32; 3] {
        let d = sub(p, self.eye);
        [dot(d, self.right), dot(d, self.up), dot(d, self.forward)]
    }

    /// A point of the camera's frame on the screen, in pixels.
    fn screen(&self, v: [f32; 3]) -> [f32; 2] {
        [
            (v[0] / (v[2] * self.tan_half * self.aspect) * 0.5 + 0.5) * self.width,
            (0.5 - v[1] / (v[2] * self.tan_half) * 0.5) * self.height,
        ]
    }

    /// The direction a pixel looks along.
    fn ray(&self, px: f32, py: f32) -> [f32; 3] {
        let sx = (px / self.width * 2.0 - 1.0) * self.tan_half * self.aspect;
        let sy = (1.0 - py / self.height * 2.0) * self.tan_half;
        normalize([
            self.forward[0] + self.right[0] * sx + self.up[0] * sy,
            self.forward[1] + self.right[1] * sx + self.up[1] * sy,
            self.forward[2] + self.right[2] * sx + self.up[2] * sy,
        ])
    }
}

fn mix(a: [f32; 3], b: [f32; 3], t: f32) -> [f32; 3] {
    [0, 1, 2].map(|i| a[i] + (b[i] - a[i]) * t)
}

fn scale(a: [f32; 3], s: f32) -> [f32; 3] {
    a.map(|c| c * s)
}

fn background(look: &Look, eye: [f32; 3], ray: [f32; 3]) -> [f32; 3] {
    let glow = dot(ray, look.sun).max(0.0).powf(24.0);
    let sky = mix(look.sky_horizon, look.sky_zenith, ray[1].max(0.0).sqrt());
    let color = if ray[1] < 0.0 && eye[1] > look.far_sea_y {
        // The far layer's sea, under everything, hazed by its distance.
        let distance = (eye[1] - look.far_sea_y) / -ray[1];
        mix(
            look.far_sea,
            look.fog,
            1.0 - (-distance * look.fog_density).exp(),
        )
    } else {
        sky
    };
    mix(color, [1.0, 0.95, 0.85], glow * 0.8)
}

/// A sixteen-texel tile of sand or stone at a point of a face: texels
/// picked by the point's place on the face's plane, rippled.
fn texel(voxel: u32, world: [f32; 3], normal: [f32; 3]) -> [f32; 3] {
    let axis = (0..3)
        .max_by(|&p, &q| normal[p].abs().total_cmp(&normal[q].abs()))
        .unwrap();
    let (u, v) = match axis {
        0 => (world[2], world[1]),
        1 => (world[0], world[2]),
        _ => (world[0], world[1]),
    };
    let (tu, tv) = ((u * 16.0).floor() as i32, (v * 16.0).floor() as i32);
    let noise = (hash3(tu, tv, axis as i32, voxel) & 0xFF) as f32 / 255.0;
    match voxel {
        STONE => scale([0.52, 0.47, 0.44], 0.85 + 0.25 * noise),
        _ => {
            let ripple = ((tu as f32 * 0.55 + tv as f32 * 1.7).sin() * 0.5 + 0.5) * 0.12;
            scale([0.86, 0.69, 0.45], 0.86 + 0.16 * noise - ripple)
        }
    }
}

struct Frame {
    width: usize,
    height: usize,
    color: Vec<[f32; 3]>,
    depth: Vec<f32>,
}

/// A triangle in the camera's frame, clipped to the near plane, as the
/// fan it leaves: each corner with its world position and light word.
fn clip_near(camera: &Camera, triangle: &Triangle) -> Vec<([f32; 3], [f32; 3], [f32; 2])> {
    let corners: Vec<([f32; 3], [f32; 3], [f32; 2])> = (0..3)
        .map(|k| {
            let light = triangle.lights[k];
            let ao = [0.52, 0.68, 0.84, 1.0][((light >> 16) & 3) as usize];
            let sun = ((light >> 12) & 0xF) as f32 / 15.0;
            (
                camera.view(triangle.corners[k]),
                triangle.corners[k],
                [ao, sun],
            )
        })
        .collect();
    let mut out = Vec::with_capacity(4);
    for k in 0..3 {
        let (a, b) = (corners[k], corners[(k + 1) % 3]);
        let (a_in, b_in) = (a.0[2] >= NEAR, b.0[2] >= NEAR);
        if a_in {
            out.push(a);
        }
        if a_in != b_in {
            let t = (NEAR - a.0[2]) / (b.0[2] - a.0[2]);
            out.push((
                mix(a.0, b.0, t),
                mix(a.1, b.1, t),
                [
                    a.2[0] + (b.2[0] - a.2[0]) * t,
                    a.2[1] + (b.2[1] - a.2[1]) * t,
                ],
            ));
        }
    }
    out
}

/// Draws a triangle into `frame`, calling `shade` for every sample nearer
/// than what is there. `blend` keeps the depth and mixes the colour in by
/// the alpha `shade` returns; otherwise the sample replaces what was there.
fn raster(
    frame: &mut Frame,
    camera: &Camera,
    triangle: &Triangle,
    blend: bool,
    shade: &dyn Fn([f32; 3], [f32; 2], f32) -> ([f32; 3], f32),
) {
    let polygon = clip_near(camera, triangle);
    if polygon.len() < 3 {
        return;
    }
    for k in 1..polygon.len() - 1 {
        let tri = [polygon[0], polygon[k], polygon[k + 1]];
        let s = tri.map(|c| camera.screen(c.0));
        let area =
            (s[1][0] - s[0][0]) * (s[2][1] - s[0][1]) - (s[1][1] - s[0][1]) * (s[2][0] - s[0][0]);
        if area.abs() < 1e-9 {
            continue;
        }
        let min_x = s
            .iter()
            .map(|p| p[0])
            .fold(f32::MAX, f32::min)
            .max(0.0)
            .floor() as usize;
        let max_x = s
            .iter()
            .map(|p| p[0])
            .fold(f32::MIN, f32::max)
            .min(frame.width as f32 - 1.0)
            .ceil() as usize;
        let min_y = s
            .iter()
            .map(|p| p[1])
            .fold(f32::MAX, f32::min)
            .max(0.0)
            .floor() as usize;
        let max_y = s
            .iter()
            .map(|p| p[1])
            .fold(f32::MIN, f32::max)
            .min(frame.height as f32 - 1.0)
            .ceil() as usize;
        if min_x > max_x || min_y > max_y {
            continue;
        }
        let inverse_z = tri.map(|c| 1.0 / c.0[2]);
        for py in min_y..=max_y {
            for px in min_x..=max_x {
                let p = [px as f32 + 0.5, py as f32 + 0.5];
                let edge = |a: [f32; 2], b: [f32; 2]| {
                    (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])
                };
                let w = [
                    edge(s[1], s[2]) / area,
                    edge(s[2], s[0]) / area,
                    edge(s[0], s[1]) / area,
                ];
                if w.iter().any(|&weight| weight < 0.0) {
                    continue;
                }
                let one_over_z = w[0] * inverse_z[0] + w[1] * inverse_z[1] + w[2] * inverse_z[2];
                let depth = 1.0 / one_over_z;
                let at = py * frame.width + px;
                if depth >= frame.depth[at] {
                    continue;
                }
                // Perspective-correct weights.
                let pw = [0, 1, 2].map(|k| w[k] * inverse_z[k] * depth);
                let world =
                    [0, 1, 2].map(|axis| (0..3).map(|k| pw[k] * tri[k].1[axis]).sum::<f32>());
                let light = [0, 1].map(|i| (0..3).map(|k| pw[k] * tri[k].2[i]).sum::<f32>());
                let (color, alpha) = shade(world, light, depth);
                if blend {
                    frame.color[at] = mix(frame.color[at], color, alpha);
                } else {
                    frame.color[at] = color;
                    frame.depth[at] = depth;
                }
            }
        }
    }
}

fn capture(scene: Scene, triangles: &[Triangle], out: &str, pose: Option<[f32; 7]>) {
    let mut look = scene.look();
    if let Some([ex, ey, ez, tx, ty, tz, fov]) = pose {
        look.eye = [ex, ey, ez];
        look.target = [tx, ty, tz];
        look.fov_y_degrees = fov;
    }
    // The eye's height is over the ground beneath it.
    look.eye[1] += scene.top(look.eye[0] as i32, look.eye[2] as i32) as f32;
    look.target[1] += scene.top(look.target[0] as i32, look.target[2] as i32) as f32;
    let (width, height) = (WIDTH * SUPERSAMPLE, HEIGHT_PX * SUPERSAMPLE);
    let camera = Camera::new(&look, width, height);
    let mut frame = Frame {
        width,
        height,
        color: vec![[0.0; 3]; width * height],
        depth: vec![f32::INFINITY; width * height],
    };
    for py in 0..height {
        for px in 0..width {
            frame.color[py * width + px] = background(
                &look,
                camera.eye,
                camera.ray(px as f32 + 0.5, py as f32 + 0.5),
            );
        }
    }
    let fogged = |color: [f32; 3], distance: f32| {
        mix(color, look.fog, 1.0 - (-distance * look.fog_density).exp())
    };
    // Is the triangle's front toward the eye? Back faces are culled, as on
    // the GPU: a face the mesher dropped shows what lies behind it.
    let faces_eye = |triangle: &Triangle| {
        let [a, b, c] = triangle.corners;
        let normal = cross(sub(b, a), sub(c, a));
        dot(normal, normal) > 1e-12 && dot(normal, sub(camera.eye, a)) > 0.0
    };
    for triangle in triangles
        .iter()
        .filter(|t| t.voxel != WATER && faces_eye(t))
    {
        let [a, b, c] = triangle.corners;
        let normal = normalize(cross(sub(b, a), sub(c, a)));
        let voxel = triangle.voxel;
        let shade = |world: [f32; 3], [ao, sun]: [f32; 2], depth: f32| {
            let base = texel(if voxel == STONE { STONE } else { SAND }, world, normal);
            let diffuse = dot(normal, look.sun).max(0.0) * sun;
            let sky = 0.45 + 0.55 * normal[1].max(0.0);
            let light = [0, 1, 2]
                .map(|i| look.ambient[i] * sky * (0.35 + 0.65 * sun) + look.sun_color[i] * diffuse);
            let lit = [0, 1, 2].map(|i| base[i] * light[i] * ao);
            (fogged(lit, depth), 1.0)
        };
        raster(&mut frame, &camera, triangle, false, &shade);
    }
    // Water, back to front over the ground, without writing depth.
    let mut water: Vec<&Triangle> = triangles
        .iter()
        .filter(|t| t.voxel == WATER && faces_eye(t))
        .collect();
    water.sort_by(|p, q| {
        let depth = |t: &Triangle| {
            camera.view(t.corners[0])[2]
                + camera.view(t.corners[1])[2]
                + camera.view(t.corners[2])[2]
        };
        depth(q).total_cmp(&depth(p))
    });
    for triangle in water {
        let [a, b, c] = triangle.corners;
        let normal = normalize(cross(sub(b, a), sub(c, a)));
        let shade = |world: [f32; 3], [_, sun]: [f32; 2], depth: f32| {
            let view = normalize(sub(world, camera.eye));
            let fresnel = (1.0 - dot(normal, scale(view, -1.0)).abs()).powf(4.0);
            let reflected = background(&look, camera.eye, [view[0], view[1].abs(), view[2]]);
            let lit = mix(
                scale(look.water, 0.55 + 0.45 * sun),
                reflected,
                0.18 + 0.7 * fresnel,
            );
            (fogged(lit, depth), 0.62)
        };
        raster(&mut frame, &camera, triangle, true, &shade);
    }

    // Down to the output size, box-filtered, with a filmic curve.
    let mut bytes = Vec::with_capacity(WIDTH * HEIGHT_PX * 3);
    for y in 0..HEIGHT_PX {
        for x in 0..WIDTH {
            let mut sum = [0.0f32; 3];
            for sy in 0..SUPERSAMPLE {
                for sx in 0..SUPERSAMPLE {
                    let c = frame.color[(y * SUPERSAMPLE + sy) * width + x * SUPERSAMPLE + sx];
                    for i in 0..3 {
                        sum[i] += c[i];
                    }
                }
            }
            for channel in sum {
                let linear = channel / (SUPERSAMPLE * SUPERSAMPLE) as f32;
                let mapped = 1.0 - (-linear * 1.6).exp();
                bytes.push((mapped.powf(1.0 / 1.1).clamp(0.0, 1.0) * 255.0).round() as u8);
            }
        }
    }
    let mut file = std::fs::File::create(out).expect("the output file can be made");
    write!(file, "P6\n{} {}\n255\n", WIDTH, HEIGHT_PX).unwrap();
    file.write_all(&bytes).unwrap();
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("probe") => {
            for scene in [Scene::Dune, Scene::Beach] {
                let triangles = mesh_scene(scene);
                let (sand_faces, sand_holes, water_sides, water_holes) = probe(scene, &triangles);
                println!(
                    "{}: {} triangles; {sand_holes} of {sand_faces} open ground faces with a hole; {water_holes} of {water_sides} water sides against a skin with a hole",
                    if scene == Scene::Dune { "dune" } else { "beach" },
                    triangles.len(),
                );
            }
        }
        Some("capture") => {
            let scene = args
                .get(1)
                .and_then(|name| Scene::parse(name))
                .expect("capture <dune|beach> <out.ppm>");
            let out = args.get(2).expect("capture <dune|beach> <out.ppm>");
            // An optional pose: eye x, height over the ground, z; target x,
            // height over the ground, z; vertical field of view.
            let pose: Option<[f32; 7]> = (args.len() >= 10).then(|| {
                let mut pose = [0.0f32; 7];
                for (i, value) in args[3..10].iter().enumerate() {
                    pose[i] = value.parse().expect("a pose is seven numbers");
                }
                pose
            });
            let triangles = mesh_scene(scene);
            capture(scene, &triangles, out, pose);
            println!("wrote {out} ({} triangles)", triangles.len());
        }
        _ => eprintln!("usage: holes probe | holes capture <dune|beach> <out.ppm>"),
    }
}
