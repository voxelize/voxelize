use voxelize_core::{
    BlockFace, BlockRotation, BlockRule, BlockRuleLogic, LightUtils, VoxelAccess, AABB, UV,
};

use super::*;

pub(super) fn has_diagonal_faces(block: &Block) -> bool {
    block.faces.iter().any(|f| f.dir == [0, 0, 0])
}

#[inline]
pub(super) fn diagonal_face_offsets(vx: i32, vy: i32, vz: i32) -> (f32, f32) {
    let h = (vx as u32).wrapping_mul(73856093)
        ^ (vy as u32).wrapping_mul(19349663)
        ^ (vz as u32).wrapping_mul(83492791);
    let h = h.wrapping_mul(2654435761);
    let ox = ((h >> 24) & 0xFF) as f32 / 255.0 * 0.04;
    let oz = ((h >> 16) & 0xFF) as f32 / 255.0 * 0.04;
    (ox, oz)
}

#[inline]
pub(super) fn plant_position_jitter(vx: i32, vy: i32, vz: i32) -> (f32, f32) {
    let h = (vx as u32).wrapping_mul(73856093)
        ^ (vy as u32).wrapping_mul(19349663)
        ^ (vz as u32).wrapping_mul(83492791);
    let h = h.wrapping_mul(2654435761);
    let ox = ((h >> 24) & 0xFF) as f32 / 255.0 * 0.2 - 0.1;
    let oz = ((h >> 16) & 0xFF) as f32 / 255.0 * 0.2 - 0.1;
    (ox, oz)
}

pub(super) fn can_greedy_mesh_block(block: &Block, rotation: &BlockRotation) -> bool {
    !block.is_fluid
        && !block.rotatable
        && !block.y_rotatable
        && !block.is_animated
        && block.dynamic_patterns.is_none()
        && block.connected.is_none()
        && block.branch.is_none()
        && !block.branch_shell
        && matches!(rotation, BlockRotation::PY(r) if *r == 0.0)
        && block.is_full_cube()
        && block.faces.iter().all(|face| !face.isolated)
        && !has_diagonal_faces(block)
}

/// Whether a block is a cutout mass: a see-through cube with a
/// `standalone_face_depth`, like a canopy of leaves. The client draws it
/// single-sided, so the two faces back to back between its voxels never
/// fight over one depth; to keep its surface visible from inside the mass
/// (through a hedge's front, out of a canopy's edge), the greedy mesher also
/// lays an inward copy of every face it turns to empty space.
pub(super) fn is_cutout_mass(block: &Block) -> bool {
    block.is_see_through
        && !block.is_fluid
        && !block.is_plant
        && block.transparent_standalone
        && block.standalone_face_depth > 0
        && block.is_full_cube()
        && block.faces.len() == CARDINAL_DIRECTIONS.len()
        && CARDINAL_DIRECTIONS
            .iter()
            .all(|dir| block.faces.iter().any(|face| face.dir == *dir))
        && block
            .faces
            .iter()
            .all(|face| !face.independent && !face.isolated)
}

const CARDINAL_DIRECTIONS: [[i32; 3]; 6] = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
];

/// Whether a face between two voxels of one standalone block lies within the
/// block's `standalone_face_depth` of either side of the mass, along the
/// face's axis: the run of the block in front of the face (from the
/// neighbour, along `dir`) or behind it (from this voxel, against `dir`) ends
/// within that many voxels. Space the access does not hold ends a run.
pub(super) fn is_standalone_face_within_depth<S: VoxelAccess>(
    vx: i32,
    vy: i32,
    vz: i32,
    dir: [i32; 3],
    voxel_id: u32,
    depth: u32,
    space: &S,
) -> bool {
    if depth == 0 {
        return true;
    }
    let run_ends_within = |sx: i32, sy: i32, sz: i32, step: [i32; 3]| {
        (1..=depth as i32).any(|i| {
            let (x, y, z) = (sx + step[0] * i, sy + step[1] * i, sz + step[2] * i);
            !space.contains(x, y, z) || space.get_voxel(x, y, z) != voxel_id
        })
    };
    run_ends_within(vx + dir[0], vy + dir[1], vz + dir[2], dir)
        || run_ends_within(vx, vy, vz, [-dir[0], -dir[1], -dir[2]])
}

pub(super) fn should_render_face<S: VoxelAccess>(
    vx: i32,
    vy: i32,
    vz: i32,
    voxel_id: u32,
    dir: [i32; 3],
    block: &Block,
    space: &S,
    registry: &Registry,
    see_through: bool,
    is_fluid: bool,
) -> bool {
    let nvx = vx + dir[0];
    let nvy = vy + dir[1];
    let nvz = vz + dir[2];

    let neighbor_id = space.get_voxel(nvx, nvy, nvz);
    let n_is_void = !space.contains(nvx, nvy, nvz);

    if !n_is_void && !registry.has_type(neighbor_id) {
        // An unknown decoration cannot prove that it covers this face.
        // Hiding its neighbors turns a registry mismatch into holes through
        // otherwise valid terrain, rather than just a missing decoration.
        return true;
    }

    let n_block_type = match registry.get_block_by_id(neighbor_id) {
        Some(b) => b,
        None => return n_is_void,
    };

    if is_hollow_shell(n_block_type, [nvx, nvy, nvz], space, registry) {
        return true;
    }

    let is_opaque = block.is_opaque;
    let is_see_through = block.is_see_through;

    if is_fluid && block.is_waterlogging_fluid && space.get_voxel_waterlogged(nvx, nvy, nvz) {
        return false;
    }

    if is_fluid && n_block_type.occludes_fluid {
        return false;
    }

    // An opaque neighbour hides the face only where its own faces cover the
    // side the two share: a slope, a slab or a skin laid over a step leaves
    // the rest of it open, and nothing else would draw it there.
    if dir != [0, 0, 0]
        && !n_is_void
        && n_block_type.is_opaque
        && !n_block_type.is_fluid
        && !hides_side(
            n_block_type,
            [nvx, nvy, nvz],
            [-dir[0], -dir[1], -dir[2]],
            None,
            space,
            registry,
        )
    {
        return true;
    }

    (n_is_void || n_block_type.is_empty)
        // An opaque fluid still has a lowered, sloped surface. It cannot
        // cover a whole neighbouring stone face (lava leaves an air strip).
        || (!is_fluid && n_block_type.is_fluid)
        || (see_through
            && !is_opaque
            && !n_block_type.is_opaque
            && ((is_see_through
                && neighbor_id == voxel_id
                && n_block_type.transparent_standalone
                && is_standalone_face_within_depth(
                    vx,
                    vy,
                    vz,
                    dir,
                    voxel_id,
                    block.standalone_face_depth,
                    space,
                ))
                || (neighbor_id != voxel_id && (is_see_through || n_block_type.is_see_through))
                || ({
                    if is_see_through && !is_opaque && n_block_type.is_opaque {
                        let self_bounding = AABB::union_all(&block.aabbs);
                        let mut n_bounding = AABB::union_all(&n_block_type.aabbs);
                        n_bounding.translate(dir[0] as f32, dir[1] as f32, dir[2] as f32);
                        !(self_bounding.intersects(&n_bounding)
                            || self_bounding.touches(&n_bounding))
                    } else {
                        false
                    }
                })))
        || (!see_through && (!is_opaque || !n_block_type.is_opaque))
        // An opaque see-through block (lava) shows through whatever does
        // not hide it, like any opaque block: lava under water, behind glass.
        || (see_through && is_opaque && !n_block_type.is_opaque)
        // A fluid's lowered surface stays open under a solid block, unless
        // still fluid is sealed against it and fills its voxel.
        || (is_fluid
            && n_block_type.is_opaque
            && !n_block_type.is_fluid
            && !has_fluid_above(vx, vy, vz, voxel_id, block.is_waterlogging_fluid, space)
            && (!n_block_type.is_full_cube()
                || (dir == [0, 1, 0]
                    && !is_sealed_under_ceiling(
                        vx,
                        vy,
                        vz,
                        voxel_id,
                        block.is_waterlogging_fluid,
                        space,
                        registry,
                    ))))
}

/// Whether the client draws a block's chunk faces from both sides: every
/// see-through material except a fluid and a cutout mass, which it draws
/// single-sided (`chunk-materials.ts`).
pub(super) fn is_drawn_double_sided(block: &Block) -> bool {
    block.is_see_through && !block.is_fluid && !is_cutout_mass(block)
}

/// Whether a block is a see-through solid, not a pane: drawn double-sided
/// and dimming the light through it (`light_attenuation`), as ice is. The
/// client draws such a block as a volume (`GlassOptics.volume`, a block that
/// dims the light drawing with a material of its own): from its front faces
/// alone, its path through the solid starting at them, and writing no depth.
pub(super) fn is_see_through_solid(block: &Block) -> bool {
    is_drawn_double_sided(block) && block.light_attenuation > 0
}

/// The rectangle a face covers on its cell's boundary toward `dir`, as
/// `[u0, v0, u1, v1]` in the two axes across that plane (ascending), after
/// the voxel's rotation; `None` for a face that is not an axis-aligned
/// rectangle lying on that boundary.
pub(super) fn boundary_rect(
    face: &BlockFace,
    dir: [i32; 3],
    rotation: &BlockRotation,
    rotates: bool,
    y_rotatable: bool,
) -> Option<[f32; 4]> {
    side_outline(face, dir, rotation, rotates, y_rotatable)
        .and_then(|outline| outline_rect(&outline))
}

/// What is left of `rect` once `cover` is cut out of it.
fn rect_minus(rect: [f32; 4], cover: [f32; 4]) -> Vec<[f32; 4]> {
    const EPS: f32 = 0.001;
    let [u0, v0, u1, v1] = rect;
    let [c0, d0, c1, d1] = cover;
    if c0 >= u1 - EPS || c1 <= u0 + EPS || d0 >= v1 - EPS || d1 <= v0 + EPS {
        return vec![rect];
    }
    let mut left = Vec::new();
    if c0 > u0 + EPS {
        left.push([u0, v0, c0, v1]);
    }
    if c1 < u1 - EPS {
        left.push([c1, v0, u1, v1]);
    }
    let (inner0, inner1) = (u0.max(c0), u1.min(c1));
    if d0 > v0 + EPS {
        left.push([inner0, v0, inner1, d0]);
    }
    if d1 < v1 - EPS {
        left.push([inner0, d1, inner1, v1]);
    }
    left
}

/// A cell's side, as the rectangle `boundary_rect` lays a face on it in.
const WHOLE_SIDE: [f32; 4] = [0.0, 0.0, 1.0, 1.0];

/// A face lying flat on a side of its cell: its four corners in that side's
/// plane, on the two axes across it (`boundary_rect`'s), in the order the
/// mesher draws them (triangles 0-1-2 and 2-1-3, or 0-1-3 and 3-2-0).
type SideOutline = [[f32; 2]; 4];

/// The outline of `face` on its cell's side toward `dir`, after the voxel's
/// rotation; `None` for a face that does not lie flat on that side.
pub(super) fn side_outline(
    face: &BlockFace,
    dir: [i32; 3],
    rotation: &BlockRotation,
    rotates: bool,
    y_rotatable: bool,
) -> Option<SideOutline> {
    let axis = (0..3).find(|&axis| dir[axis] != 0)?;
    let boundary = if dir[axis] > 0 { 1.0 } else { 0.0 };
    let [u, v] = match axis {
        0 => [1, 2],
        1 => [0, 2],
        _ => [0, 1],
    };
    let mut outline = [[0.0f32; 2]; 4];
    for (corner, point) in face.corners.iter().zip(outline.iter_mut()) {
        let mut pos = corner.pos;
        if rotates {
            rotation.rotate_node(&mut pos, y_rotatable, true);
        }
        if (pos[axis] - boundary).abs() >= 0.001 {
            return None;
        }
        *point = [pos[u], pos[v]];
    }
    Some(outline)
}

/// The outlines of the faces `faces` of `block`, on a voxel turned by
/// `rotation`, lay flat on the cell's side toward `toward`. A face
/// `world_space` is laid as it stands, unturned.
fn outlines_on_side<'a>(
    faces: impl IntoIterator<Item = (&'a BlockFace, bool)>,
    block: &Block,
    toward: [i32; 3],
    rotation: &BlockRotation,
) -> Vec<SideOutline> {
    faces
        .into_iter()
        .filter_map(|(face, world_space)| {
            let rotates = (block.rotatable || block.y_rotatable) && !world_space;
            let mut face_dir = face.dir.map(|v| v as f32);
            if rotates {
                rotation.rotate_direction(&mut face_dir, block.y_rotatable);
            }
            if face_dir.map(|v| v.round() as i32) != toward {
                return None;
            }
            side_outline(face, toward, rotation, rotates, block.y_rotatable)
        })
        .collect()
}

/// The rectangle an outline spans when it is one: each corner on its own
/// corner of its bounding box. A triangle drawn as a quad with one corner
/// repeated is not.
fn outline_rect(outline: &SideOutline) -> Option<[f32; 4]> {
    let rect = outline.iter().fold(
        [f32::MAX, f32::MAX, f32::MIN, f32::MIN],
        |[u0, v0, u1, v1], [pu, pv]| [u0.min(*pu), v0.min(*pv), u1.max(*pu), v1.max(*pv)],
    );
    let corner_of = |value: f32, lo: f32, hi: f32| {
        if (value - lo).abs() < 0.001 {
            Some(0)
        } else if (value - hi).abs() < 0.001 {
            Some(1)
        } else {
            None
        }
    };
    let mut corners_met = 0u8;
    for [pu, pv] in outline {
        match (
            corner_of(*pu, rect[0], rect[2]),
            corner_of(*pv, rect[1], rect[3]),
        ) {
            (Some(i), Some(j)) => corners_met |= 1 << (i * 2 + j),
            _ => return None,
        }
    }
    (rect[2] - rect[0] > 0.001 && rect[3] - rect[1] > 0.001 && corners_met == 0b1111)
        .then_some(rect)
}

/// Whether the rectangles among `outlines` cover the whole side between them.
fn outlines_cover_side(outlines: &[SideOutline]) -> bool {
    let mut open = vec![WHOLE_SIDE];
    for cover in outlines.iter().filter_map(outline_rect) {
        open = open
            .into_iter()
            .flat_map(|part| rect_minus(part, cover))
            .collect();
        if open.is_empty() {
            return true;
        }
    }
    false
}

/// Whether a point lies inside what an outline draws whichever diagonal the
/// mesher splits it along (`quad_flips`): within triangles 0-1-2 or 2-1-3,
/// and within 0-1-3 or 3-2-0. A convex quad is the same either way; a
/// triangle drawn with a corner repeated is its one real triangle.
fn outline_contains(outline: &SideOutline, point: [f32; 2]) -> bool {
    const EPS: f32 = 1e-3;
    let in_triangle = |a: [f32; 2], b: [f32; 2], c: [f32; 2]| {
        let side = |p: [f32; 2], q: [f32; 2]| {
            (q[0] - p[0]) * (point[1] - p[1]) - (q[1] - p[1]) * (point[0] - p[0])
        };
        let area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
        if area.abs() < 1e-6 {
            return false;
        }
        let sign = area.signum();
        side(a, b) * sign >= -EPS && side(b, c) * sign >= -EPS && side(c, a) * sign >= -EPS
    };
    let [a, b, c, d] = *outline;
    (in_triangle(a, b, c) || in_triangle(c, b, d)) && (in_triangle(a, b, d) || in_triangle(d, c, a))
}

/// The faces `block` wears at `at` that lie flat on its cell's side toward
/// `toward`: turned by its rotation there, picked by its stage or by its
/// dynamic pattern there.
fn worn_outlines_on_side<S: VoxelAccess>(
    block: &Block,
    at: [i32; 3],
    toward: [i32; 3],
    rotation: &BlockRotation,
    space: &S,
) -> Vec<SideOutline> {
    if block.dynamic_patterns.is_some() {
        let faces = get_dynamic_faces(block, at, space, rotation);
        return outlines_on_side(
            faces.iter().map(|(face, world_space)| (face, *world_space)),
            block,
            toward,
            rotation,
        );
    }
    let stage = if block.stage_faces.is_some() {
        space.get_voxel_stage(at[0], at[1], at[2])
    } else {
        0
    };
    outlines_on_side(
        block.faces_at(stage).iter().map(|face| (face, false)),
        block,
        toward,
        rotation,
    )
}

/// Whether every voxel of `block` hides any face pressed against any of its
/// six sides (`F_SOLID`): it is opaque and not a fluid, its shape does not
/// come from its surroundings (dynamic patterns, branches) or move with an
/// animation, and its own faces, and its stage faces too, cover each side
/// of its cell whole. A block that turns keeps this only on a voxel left on
/// the quarter grid, which the window sees to.
///
/// `is_opaque` alone is not this. A block is opaque unless a side of it is
/// declared transparent, which a block built as a slope, a slab or a skin
/// laid over a step need not declare; trusting it hid every face pressed
/// against such a block, and the part of that face its shape leaves open
/// was drawn by neither voxel: a hole into the ground.
pub(super) fn covers_every_side(block: &Block) -> bool {
    if !block.is_opaque
        || block.is_fluid
        || block.is_animated
        || block.dynamic_patterns.is_some()
        || block.branch.is_some()
        || block.branch_shell
    {
        return false;
    }
    let upright = BlockRotation::PY(0.0);
    let looks =
        || std::iter::once(&block.faces).chain(block.stage_faces.iter().map(|stage| &stage.faces));
    // The greedy path lays a whole square on every side a block has a face
    // toward, whatever that face's corners say: that is what it covers (a
    // voxel of it turned off upright is drawn face by face, and the window
    // takes the bit off it).
    if can_greedy_mesh_block(block, &upright) {
        return looks().all(|faces| {
            CARDINAL_DIRECTIONS
                .iter()
                .all(|side| faces.iter().any(|face| face.dir == *side))
        });
    }
    looks().all(|faces| faces_cover_every_side(faces, block, false))
}

/// Whether `faces` of `block`, laid as they stand, cover all six sides of
/// the cell between them.
fn faces_cover_every_side(faces: &[BlockFace], block: &Block, world_space: bool) -> bool {
    let upright = BlockRotation::PY(0.0);
    CARDINAL_DIRECTIONS.iter().all(|&side| {
        outlines_cover_side(&outlines_on_side(
            faces.iter().map(|face| (face, world_space)),
            block,
            side,
            &upright,
        ))
    })
}

/// For an opaque block whose faces come from its dynamic patterns (and so
/// is never `F_SOLID` as a block), which outcomes cover all six sides: each
/// part's faces on their own, and the block's own faces. `None` for any
/// other block. A voxel's faces are every part that matches it in the first
/// pattern any part matches, or its own faces (`get_dynamic_faces`).
pub(super) fn shaped_cover(block: &Block) -> Option<ShapedCover> {
    let patterns = block.dynamic_patterns.as_ref()?;
    if !block.is_opaque
        || block.is_fluid
        || block.is_animated
        || block.branch.is_some()
        || block.branch_shell
    {
        return None;
    }
    Some(ShapedCover {
        parts: patterns
            .iter()
            .map(|pattern| {
                pattern
                    .parts
                    .iter()
                    .map(|part| faces_cover_every_side(&part.faces, block, part.world_space))
                    .collect()
            })
            .collect(),
        own: faces_cover_every_side(&block.faces, block, false),
        is_staged: patterns
            .iter()
            .flat_map(|pattern| &pattern.parts)
            .any(|part| self_stage_guard(&part.rule).is_some()),
    })
}

/// Whether the voxel of an `F_SHAPED` block at `at` covers all six sides
/// of its cell: a part that covers them matches there, or none matches and
/// its own faces do, the way `get_dynamic_faces` picks them, without
/// building a face. A voxel turned off the quarter grid covers none.
pub(super) fn shaped_covers_every_side<S: VoxelAccess>(
    block: &Block,
    cover: &ShapedCover,
    at: [i32; 3],
    space: &S,
) -> bool {
    // Read only what the rules read: a block that does not turn ignores its
    // voxel's rotation, and only a staged part reads the stage.
    let rotation = if block.rotatable || block.y_rotatable {
        let rotation = space.get_voxel_rotation(at[0], at[1], at[2]);
        if !is_on_quarter_grid(&rotation) {
            return false;
        }
        rotation
    } else {
        BlockRotation::PY(0.0)
    };
    let Some(patterns) = &block.dynamic_patterns else {
        return cover.own;
    };
    let stage = if cover.is_staged {
        space.get_voxel_stage(at[0], at[1], at[2])
    } else {
        0
    };
    for (pattern, covers) in patterns.iter().zip(&cover.parts) {
        let mut any_matched = false;
        for (part, &part_covers) in pattern.parts.iter().zip(covers) {
            if self_stage_guard(&part.rule).is_some_and(|guard| guard != stage) {
                continue;
            }
            if evaluate_block_rule(
                &part.rule,
                at,
                space,
                &rotation,
                block.y_rotatable,
                part.world_space,
            ) {
                if part_covers {
                    return true;
                }
                any_matched = true;
            }
        }
        if any_matched {
            return false;
        }
    }
    cover.own
}

/// Whether a voxel's rotation leaves its faces on the cell's sides: a turn
/// about the vertical by whole quarters (the six axes are all quarters).
pub(super) fn is_on_quarter_grid(rotation: &BlockRotation) -> bool {
    let angle = match rotation {
        BlockRotation::PX(angle)
        | BlockRotation::NX(angle)
        | BlockRotation::PY(angle)
        | BlockRotation::NY(angle)
        | BlockRotation::PZ(angle)
        | BlockRotation::NZ(angle) => *angle,
    };
    let quarters = angle / std::f32::consts::FRAC_PI_2;
    (quarters - quarters.round()).abs() < 1e-3
}

/// Whether `block`, standing at `at`, hides a whole face pressed against its
/// side toward `toward`: it is opaque, not a fluid, and the faces it wears
/// at that voxel (turned by its rotation, picked by its stage or by its
/// dynamic pattern there) cover that side whole. An opaque block that
/// leaves part of the side open, a slope or a skin laid over a step, hides
/// none of the face: the part it does cover is behind its own faces anyway,
/// and a face pressed against another from the other side is never seen
/// through it.
///
/// With `outline`, the face is that outline on the side rather than all of
/// it, and is hidden too by one face of the block that holds the whole of
/// it: two slopes side by side, each end pressed to the other's.
///
/// A branch and a wide trunk's shell keep the rule they had
/// (`is_hollow_shell` says when a shell shows what is behind it).
pub(super) fn hides_side<S: VoxelAccess>(
    block: &Block,
    at: [i32; 3],
    toward: [i32; 3],
    outline: Option<&SideOutline>,
    space: &S,
    registry: &Registry,
) -> bool {
    if !block.is_opaque || block.is_fluid {
        return false;
    }
    if block.branch.is_some() || block.branch_shell {
        return true;
    }
    if block.is_animated {
        return false;
    }
    let rotation = space.get_voxel_rotation(at[0], at[1], at[2]);
    // A block that covers all six sides covers this one, on a voxel left on
    // the quarter grid and drawn the way the bit was worked out for (the
    // window's rule, `Window::new`).
    if let Some(tables) = registry.tables() {
        let bits = tables.flags_of(block.id);
        if bits & F_SOLID != 0
            && (bits & F_TURNS == 0 || is_on_quarter_grid(&rotation))
            && (bits & F_GREEDY == 0 || matches!(rotation, BlockRotation::PY(r) if r == 0.0))
        {
            return true;
        }
        // A dynamic block's voxel that matches a part covering every side.
        if bits & F_SHAPED != 0
            && tables
                .shaped_cover(block.id)
                .is_some_and(|cover| shaped_covers_every_side(block, cover, at, space))
        {
            return true;
        }
    }
    // Drawn on the greedy path, it lays a whole square on every side it has
    // a face toward.
    if can_greedy_mesh_block(block, &rotation) {
        let stage = if block.stage_faces.is_some() {
            space.get_voxel_stage(at[0], at[1], at[2])
        } else {
            0
        };
        return block.faces_at(stage).iter().any(|face| face.dir == toward);
    }
    let covers = worn_outlines_on_side(block, at, toward, &rotation, space);
    outlines_cover_side(&covers)
        || outline.is_some_and(|outline| {
            covers
                .iter()
                .any(|cover| outline.iter().all(|&point| outline_contains(cover, point)))
        })
}

/// What is left of a see-through face drawn from both sides, lying on its
/// cell's boundary toward `dir` over `rect`, once the faces its neighbour
/// draws back across that boundary are cut out of it; `None` where they
/// cover none of it, or where it does not give way to them.
///
/// Drawn as well, the covered part fights the neighbour's face over one
/// depth: chunk positions are quantized far coarser than the see-through
/// inset, so the pair lands on one plane, and both show from this side
/// because this face's back is drawn. The neighbour's face is the surface
/// either side sees there, so this one gives way: a sheet laid on a trunk,
/// a mat on a slab, a door swung flat against a hedge. An opaque neighbour
/// already hides a flush face; this is the same rule for a neighbour that
/// covers it only with its faces, and only as far as they reach.
///
/// Where the neighbour's face is see-through too, exactly one of the two
/// gives way, so the plane is never left bare: a single-sided cutout mass
/// keeps its face, then an animated block (its faces swing with it, and one
/// missing would show the whole way), then the lower block id, then, between
/// two voxels of one block, the face toward the positive axis.
pub(super) fn uncovered_by_neighbor_faces<S: VoxelAccess>(
    voxel: [i32; 3],
    voxel_id: u32,
    block: &Block,
    dir: [i32; 3],
    rect: [f32; 4],
    space: &S,
    registry: &Registry,
) -> Option<Vec<[f32; 4]>> {
    if !is_drawn_double_sided(block) {
        return None;
    }
    let at = [voxel[0] + dir[0], voxel[1] + dir[1], voxel[2] + dir[2]];
    if !space.contains(at[0], at[1], at[2]) {
        return None;
    }
    let neighbor_id = space.get_voxel(at[0], at[1], at[2]);
    let neighbor = registry.get_block_by_id(neighbor_id)?;
    if neighbor.is_empty || neighbor.is_fluid || neighbor.is_opaque {
        return None;
    }
    // A see-through solid keeps its face against a neighbour that is not
    // one (a pane, a cutout mass): it is drawn from its front faces alone, so
    // the face it gave way to theirs took its whole front off on that side.
    // Ice roofed with glass (glass's lower id kept the shared face) drew
    // nothing of itself seen from above, the glass's frame lines alone. Its
    // face writes no depth, so no coplanar face fights it, and a pane's own
    // face there gives way to it (below).
    if is_see_through_solid(block) && !is_see_through_solid(neighbor) {
        return None;
    }
    if is_drawn_double_sided(neighbor) {
        let gives_way = match (block.is_animated, neighbor.is_animated) {
            (true, false) => false,
            (false, true) => true,
            _ if is_see_through_solid(neighbor) && !is_see_through_solid(block) => true,
            _ if neighbor_id == voxel_id => dir[0] + dir[1] + dir[2] < 0,
            _ => voxel_id > neighbor_id,
        };
        if !gives_way {
            return None;
        }
    }

    let back = [-dir[0], -dir[1], -dir[2]];
    let rotation = space.get_voxel_rotation(at[0], at[1], at[2]);
    let owned: Vec<(BlockFace, bool)>;
    let faces: Vec<(&BlockFace, bool)> = if neighbor.branch.is_some() || neighbor.branch_shell {
        owned = branch_faces(at, space, registry);
        owned.iter().map(|(face, world)| (face, *world)).collect()
    } else if neighbor.dynamic_patterns.is_some() {
        owned = get_dynamic_faces(neighbor, at, space, &rotation);
        owned.iter().map(|(face, world)| (face, *world)).collect()
    } else {
        neighbor.faces.iter().map(|face| (face, false)).collect()
    };
    let mut open = vec![rect];
    let mut is_covered = false;
    for (face, world_space) in faces {
        let rotates = (neighbor.rotatable || neighbor.y_rotatable) && !world_space;
        let mut face_dir = face.dir.map(|v| v as f32);
        if rotates {
            rotation.rotate_direction(&mut face_dir, neighbor.y_rotatable);
        }
        if face_dir.map(|v| v.round() as i32) != back {
            continue;
        }
        let Some(cover) = boundary_rect(face, back, &rotation, rotates, neighbor.y_rotatable)
        else {
            continue;
        };
        let mut left = Vec::with_capacity(open.len());
        for part in open {
            let rest = rect_minus(part, cover);
            is_covered |= rest.as_slice() != [part];
            left.extend(rest);
        }
        open = left;
        if open.is_empty() {
            break;
        }
    }
    is_covered.then_some(open)
}

/// The part of `face` over `part` of the rectangle `rect` it covers on its
/// cell's boundary toward `dir`, laid in the cell's own frame (already
/// rotated, so drawn as world-space) with its texture coordinates carried
/// across, so it draws exactly what that part of the whole face drew.
pub(super) fn face_piece(
    face: &BlockFace,
    dir: [i32; 3],
    rotation: &BlockRotation,
    rotates: bool,
    y_rotatable: bool,
    rect: [f32; 4],
    part: [f32; 4],
) -> BlockFace {
    let axis = (0..3).find(|&axis| dir[axis] != 0).unwrap_or(0);
    let [u, v] = match axis {
        0 => [1, 2],
        1 => [0, 2],
        _ => [0, 1],
    };
    let points: Vec<[f32; 3]> = face
        .corners
        .iter()
        .map(|corner| {
            let mut pos = corner.pos;
            if rotates {
                rotation.rotate_node(&mut pos, y_rotatable, true);
            }
            pos
        })
        .collect();
    let is_low = |value: f32, lo: f32| (value - lo).abs() < 0.001;
    // The texture coordinate at each corner of `rect`, low or high on u
    // then on v; a rectangle's coordinates are affine across it.
    let mut rim = [[[0.0f32; 2]; 2]; 2];
    for (corner, pos) in face.corners.iter().zip(&points) {
        let i = usize::from(!is_low(pos[u], rect[0]));
        let j = usize::from(!is_low(pos[v], rect[1]));
        rim[i][j] = corner.uv;
    }
    let lerp =
        |a: [f32; 2], b: [f32; 2], t: f32| [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    let mut piece = face.clone();
    piece.dir = dir;
    for (corner, pos) in piece.corners.iter_mut().zip(points) {
        let at_u = if is_low(pos[u], rect[0]) {
            part[0]
        } else {
            part[2]
        };
        let at_v = if is_low(pos[v], rect[1]) {
            part[1]
        } else {
            part[3]
        };
        let fu = (at_u - rect[0]) / (rect[2] - rect[0]);
        let fv = (at_v - rect[1]) / (rect[3] - rect[1]);
        let mut placed = pos;
        placed[u] = at_u;
        placed[v] = at_v;
        corner.pos = placed;
        corner.uv = lerp(
            lerp(rim[0][0], rim[1][0], fu),
            lerp(rim[0][1], rim[1][1], fu),
            fv,
        );
    }
    piece
}

pub(super) fn rotate_offset_y(offset: &mut [f32; 3], rotation: &BlockRotation) {
    let rot = match rotation {
        BlockRotation::PX(rot) => *rot,
        BlockRotation::NX(rot) => *rot,
        BlockRotation::PY(rot) => *rot,
        BlockRotation::NY(rot) => *rot,
        BlockRotation::PZ(rot) => *rot,
        BlockRotation::NZ(rot) => *rot,
    };

    if rot.abs() > f32::EPSILON {
        let cos_rot = rot.cos();
        let sin_rot = rot.sin();
        let x = offset[0];
        let z = offset[2];
        offset[0] = x * cos_rot - z * sin_rot;
        offset[2] = x * sin_rot + z * cos_rot;
    }
}

/// The stage `rule` requires of the voxel it is evaluated at, if it requires
/// one: a simple rule at offset zero naming a stage, alone or inside an
/// `And`. Rotation leaves a zero offset where it is.
pub(super) fn self_stage_guard(rule: &BlockRule) -> Option<u32> {
    match rule {
        BlockRule::Simple(simple) if simple.offset == [0, 0, 0] => simple.stage,
        BlockRule::Combination {
            logic: BlockRuleLogic::And,
            rules,
        } => rules.iter().find_map(self_stage_guard),
        _ => None,
    }
}

pub(super) fn evaluate_block_rule<S: VoxelAccess>(
    rule: &BlockRule,
    pos: [i32; 3],
    space: &S,
    rotation: &BlockRotation,
    y_rotatable: bool,
    world_space: bool,
) -> bool {
    match rule {
        BlockRule::None => true,
        BlockRule::Simple(simple) => {
            let mut offset = [
                simple.offset[0] as f32,
                simple.offset[1] as f32,
                simple.offset[2] as f32,
            ];

            if y_rotatable && !world_space {
                rotate_offset_y(&mut offset, rotation);
            }

            let check_pos = [
                pos[0] + offset[0].round() as i32,
                pos[1] + offset[1].round() as i32,
                pos[2] + offset[2].round() as i32,
            ];

            // Only the fields the rule names are read, and the first that
            // differs settles it: each read is a voxel lookup.
            if let Some(expected_id) = simple.id {
                if space.get_voxel(check_pos[0], check_pos[1], check_pos[2]) != expected_id {
                    return false;
                }
            }
            if let Some(expected_rotation) = &simple.rotation {
                if space.get_voxel_rotation(check_pos[0], check_pos[1], check_pos[2])
                    != *expected_rotation
                {
                    return false;
                }
            }
            if let Some(expected_stage) = simple.stage {
                if space.get_voxel_stage(check_pos[0], check_pos[1], check_pos[2]) != expected_stage
                {
                    return false;
                }
            }
            true
        }
        BlockRule::Combination { logic, rules } => match logic {
            BlockRuleLogic::And => rules
                .iter()
                .all(|r| evaluate_block_rule(r, pos, space, rotation, y_rotatable, world_space)),
            BlockRuleLogic::Or => rules
                .iter()
                .any(|r| evaluate_block_rule(r, pos, space, rotation, y_rotatable, world_space)),
            BlockRuleLogic::Not => {
                if let Some(first) = rules.first() {
                    !evaluate_block_rule(first, pos, space, rotation, y_rotatable, world_space)
                } else {
                    true
                }
            }
        },
    }
}

pub(super) fn get_dynamic_faces<S: VoxelAccess>(
    block: &Block,
    pos: [i32; 3],
    space: &S,
    rotation: &BlockRotation,
) -> Vec<(BlockFace, bool)> {
    if let Some(dynamic_patterns) = &block.dynamic_patterns {
        // A part guarded on a stage this voxel is not at cannot match, so it
        // is passed over without reading its rule: a staged block (a wire
        // drawn by its power) carries a part per stage.
        let stage = space.get_voxel_stage(pos[0], pos[1], pos[2]);
        for pattern in dynamic_patterns {
            let mut matched_faces: Vec<(BlockFace, bool)> = Vec::new();
            let mut any_matched = false;

            for part in &pattern.parts {
                if self_stage_guard(&part.rule).is_some_and(|guard| guard != stage) {
                    continue;
                }
                let rule_result = evaluate_block_rule(
                    &part.rule,
                    pos,
                    space,
                    rotation,
                    block.y_rotatable,
                    part.world_space,
                );
                if rule_result {
                    any_matched = true;
                    matched_faces.extend(part.faces.iter().cloned().map(|f| (f, part.world_space)));
                }
            }

            if any_matched {
                return matched_faces;
            }
        }
    }

    block.faces.iter().cloned().map(|f| (f, false)).collect()
}

/// How far below its cell's floor a stacking plant is rooted: the floor of
/// its hitbox when that is sunk, else zero.
///
/// A plant growing on a block shorter than its cell (a sunk garden bed)
/// carries its geometry down to that block's top, so its faces run from
/// below the cell floor to short of the ceiling. Measured from the cell
/// floor, the root and the tip of such a face land on the same fraction of
/// a cell and the whole plant slides instead of bending. The run is
/// measured from the root instead; the shader is told the same offset (the
/// `rootY` of the block's sway profile).
pub(super) fn stack_root_y(block_aabb: &AABB) -> f32 {
    block_aabb.min_y.min(0.0)
}

/// Where this voxel sits in the vertical run of blocks sharing its stack
/// group, as `(index from the bottom, length of the run)`.
///
/// The walk is bounded by the width of the packed field, so a run taller than
/// the field can hold reports a truncated window rather than scanning a
/// column of unbounded height. A plant's window is anchored at its root,
/// which is the end its shading is measured from; fluids measure from the
/// other end and get their own walk in `fluid::fluid_column_position`.
fn stack_position<S: VoxelAccess>(
    vx: i32,
    vy: i32,
    vz: i32,
    group: u16,
    registry: &Registry,
    space: &S,
) -> (u32, u32) {
    let shares_group = |y: i32| {
        registry
            .get_block_by_id(space.get_voxel(vx, y, vz))
            .map(|b| b.stack_group == group)
            .unwrap_or(false)
    };

    let mut below = 0u32;
    while below + 1 < STACK_MAX && shares_group(vy - below as i32 - 1) {
        below += 1;
    }

    let mut above = 0u32;
    while below + above + 1 < STACK_MAX && shares_group(vy + above as i32 + 1) {
        above += 1;
    }

    (below, below + above + 1)
}

/// The side (-1 or 1 per axis) of a face's corner whose neighbours give it
/// its occlusion and light. Along the face's normal it is the side the face
/// is turned to, wherever in its cell the face lies; across the face, the
/// side of the block's bounds the corner sits on. A face on its block's
/// bounds (a cube's, a slab's) reads the same cells either way. One inside
/// its cell (a wide trunk's bark drawn in its shell cells, a leaning drift)
/// read, by its position alone, the cells behind it whenever it faced the
/// low side: a trunk's bark turned west or north took the opaque inner
/// shell behind it for occlusion and drew dark from the level where the
/// trunk steps out wider down.
pub(super) fn corner_side(dir: [i32; 3], pos: [f32; 3], block_aabb: &AABB) -> [i32; 3] {
    let mins = [block_aabb.min_x, block_aabb.min_y, block_aabb.min_z];
    let mut side = [0i32; 3];
    for axis in 0..3 {
        side[axis] = if dir[axis] != 0 {
            dir[axis].signum()
        } else if pos[axis] <= mins[axis] + 0.01 {
            -1
        } else {
            1
        };
    }
    side
}

/// [`process_face_in`] with the face's texture range looked up by its name.
#[cfg(test)]
pub(super) fn process_face<S: VoxelAccess>(
    vx: i32,
    vy: i32,
    vz: i32,
    voxel_id: u32,
    rotation: &BlockRotation,
    face: &BlockFace,
    block: &Block,
    uv_map: &hashbrown::HashMap<String, UV>,
    registry: &Registry,
    space: &S,
    neighbors: &NeighborCache,
    see_through: bool,
    is_fluid: bool,
    positions: &mut Vec<f32>,
    indices: &mut Vec<i32>,
    uvs: &mut Vec<f32>,
    lights: &mut Vec<i32>,
    min: &[i32; 3],
    world_space: bool,
) {
    let uv_range = uv_map.get(&face.name).cloned().unwrap_or_default();
    process_face_in(
        vx,
        vy,
        vz,
        voxel_id,
        rotation,
        face,
        block,
        &uv_range,
        registry,
        space,
        neighbors,
        neighbors.opaque_mask(registry),
        neighbors.solid_mask(registry),
        see_through,
        is_fluid,
        positions,
        indices,
        uvs,
        lights,
        min,
        world_space,
    );
}

/// Draws one face of the voxel at `(vx, vy, vz)` into the buffers, unless
/// its neighbour covers it: `uv_range` is the face's tile in the atlas,
/// `opaque` the neighbourhood's `NeighborCache::opaque_mask`.
/// The diagonal a fluid's top face folds along, from its four corners'
/// heights (in index order): `Some(true)` for the 0-3 diagonal, `Some(false)`
/// for 1-2, `None` when the corners lie on one plane (either diagonal draws
/// the same surface). It folds through the corner that stands furthest from
/// the other three's mean, so a face dropping (or rising) to one corner is two
/// sloped triangles, never a level one beside a steep one.
pub(super) fn fluid_fold(heights: [f32; 4]) -> Option<bool> {
    let bend = (heights[0] + heights[3]) - (heights[1] + heights[2]);
    if bend.abs() < 1e-4 {
        return None;
    }
    let total: f32 = heights.iter().sum();
    let reach = |i: usize| (heights[i] - (total - heights[i]) / 3.0).abs();
    let odd = (0..4)
        .max_by(|&a, &b| reach(a).partial_cmp(&reach(b)).unwrap_or(std::cmp::Ordering::Equal))
        .unwrap_or(0);
    Some(odd == 0 || odd == 3)
}

pub(super) fn process_face_in<S: VoxelAccess>(
    vx: i32,
    vy: i32,
    vz: i32,
    voxel_id: u32,
    rotation: &BlockRotation,
    face: &BlockFace,
    block: &Block,
    uv_range: &UV,
    registry: &Registry,
    space: &S,
    neighbors: &NeighborCache,
    opaque: u32,
    solid: u32,
    see_through: bool,
    is_fluid: bool,
    positions: &mut Vec<f32>,
    indices: &mut Vec<i32>,
    uvs: &mut Vec<f32>,
    lights: &mut Vec<i32>,
    min: &[i32; 3],
    world_space: bool,
) {
    let [min_x, min_y, min_z] = *min;

    let is_opaque = block.is_opaque;
    let is_see_through = block.is_see_through;
    let rotatable = block.rotatable;
    let y_rotatable = block.y_rotatable;

    let mut dir = [face.dir[0] as f32, face.dir[1] as f32, face.dir[2] as f32];
    if (rotatable || y_rotatable) && !world_space {
        rotation.rotate_direction(&mut dir, y_rotatable);
    }

    let dir = [
        dir[0].round() as i32,
        dir[1].round() as i32,
        dir[2].round() as i32,
    ];

    let nvx = vx + dir[0];
    let nvy = vy + dir[1];
    let nvz = vz + dir[2];

    let neighbor_id = space.get_voxel(nvx, nvy, nvz);
    let n_is_void = !space.contains(nvx, nvy, nvz);

    if !n_is_void && !registry.has_type(neighbor_id) {
        return;
    }

    let n_block_type = match registry.get_block_by_id(neighbor_id) {
        Some(b) => b,
        None => return,
    };

    if is_fluid && block.is_waterlogging_fluid && space.get_voxel_waterlogged(nvx, nvy, nvz) {
        return;
    }

    if is_fluid && n_block_type.occludes_fluid {
        return;
    }

    let n_is_empty = n_is_void
        || n_block_type.is_empty
        || is_hollow_shell(n_block_type, [nvx, nvy, nvz], space, registry);

    // The face's outline on the side toward an opaque neighbour, when it
    // lies flat on that side: what the neighbour may cover.
    let outline = if dir != [0, 0, 0] && !n_is_empty && n_block_type.is_opaque {
        side_outline(
            face,
            dir,
            rotation,
            (rotatable || y_rotatable) && !world_space,
            y_rotatable,
        )
    } else {
        None
    };

    // A see-through block's face pointing at an opaque neighbour is hidden
    // only when it lies on the cell boundary between them. A door leaf
    // standing a sixteenth in from its jamb, a pane in the middle of its
    // cell, a fence post: their faces point at the wall without being
    // against it. Culling those drew an open door as nothing but its edges.
    let is_inset_from_opaque_neighbor =
        see_through && !is_opaque && !n_is_empty && n_block_type.is_opaque && outline.is_none();

    // An opaque neighbour hides a face only where its own faces cover the
    // side the two share (`hides_side`), and only a face lying on that side:
    // one leaning across the cell, a slope's top under an overhang, is not
    // pressed against it at all. A fluid keeps its own rules for its
    // lowered surface below.
    let is_open_beside_opaque_neighbor = dir != [0, 0, 0]
        && !n_is_empty
        && n_block_type.is_opaque
        && !n_block_type.is_fluid
        && match &outline {
            Some(outline) => {
                // The window's answer for the neighbour's own cell first:
                // most opaque neighbours are solid.
                solid & (1 << NeighborCache::offset_to_index(dir[0], dir[1], dir[2])) == 0
                    && !hides_side(
                        n_block_type,
                        [nvx, nvy, nvz],
                        [-dir[0], -dir[1], -dir[2]],
                        Some(outline),
                        space,
                        registry,
                    )
            }
            None => !is_fluid,
        };

    let should_mesh = n_is_empty
        || (!is_fluid && n_block_type.is_fluid)
        || is_inset_from_opaque_neighbor
        || is_open_beside_opaque_neighbor
        || (see_through
            && !is_opaque
            && !n_block_type.is_opaque
            && ((is_see_through
                && neighbor_id == voxel_id
                && n_block_type.transparent_standalone
                && is_standalone_face_within_depth(
                    vx,
                    vy,
                    vz,
                    dir,
                    voxel_id,
                    block.standalone_face_depth,
                    space,
                ))
                || (neighbor_id != voxel_id && (is_see_through || n_block_type.is_see_through))
                || ({
                    if is_see_through && !is_opaque && n_block_type.is_opaque {
                        let self_bounding = AABB::union_all(&block.aabbs);
                        let mut n_bounding = AABB::union_all(&n_block_type.aabbs);
                        n_bounding.translate(dir[0] as f32, dir[1] as f32, dir[2] as f32);
                        !(self_bounding.intersects(&n_bounding)
                            || self_bounding.touches(&n_bounding))
                    } else {
                        false
                    }
                })))
        || (!see_through && (!is_opaque || !n_block_type.is_opaque))
        || (see_through && is_opaque && !n_block_type.is_opaque)
        // A fluid's lowered surface stays open under a solid block, unless
        // still fluid is sealed against it and fills its voxel.
        || (is_fluid
            && n_block_type.is_opaque
            && !n_block_type.is_fluid
            && !has_fluid_above(vx, vy, vz, voxel_id, block.is_waterlogging_fluid, space)
            && (!n_block_type.is_full_cube()
                || (dir == [0, 1, 0]
                    && !is_sealed_under_ceiling(
                        vx,
                        vy,
                        vz,
                        voxel_id,
                        block.is_waterlogging_fluid,
                        space,
                        registry,
                    ))));

    if !should_mesh {
        return;
    }

    if is_see_through && !n_is_empty {
        let rotates = (rotatable || y_rotatable) && !world_space;
        if let Some(rect) = boundary_rect(face, dir, rotation, rotates, y_rotatable) {
            if let Some(open) = uncovered_by_neighbor_faces(
                [vx, vy, vz],
                voxel_id,
                block,
                dir,
                rect,
                space,
                registry,
            ) {
                // Each uncovered piece is drawn as a face of its own, laid
                // in the cell's frame already; none of it is covered again.
                for part in open {
                    let piece = face_piece(face, dir, rotation, rotates, y_rotatable, rect, part);
                    process_face_in(
                        vx,
                        vy,
                        vz,
                        voxel_id,
                        rotation,
                        &piece,
                        block,
                        uv_range,
                        registry,
                        space,
                        neighbors,
                        opaque,
                        solid,
                        see_through,
                        is_fluid,
                        positions,
                        indices,
                        uvs,
                        lights,
                        min,
                        true,
                    );
                }
                return;
            }
        }
    }

    // A face is water-exposed when water sits on either side of it: the
    // neighbour is fluid, this voxel is waterlogged, or the neighbour is. The
    // last case is what keeps the wall behind a submerged block reading as
    // underwater instead of as a dry patch cut out of the tank.
    let is_water_exposed = n_block_type.is_fluid
        || space.get_voxel_waterlogged(vx, vy, vz)
        || space.get_voxel_waterlogged(nvx, nvy, nvz);

    // A vertical fluid face is one of two different things, and only the
    // mesher can tell which. Against air it is the water's own surface — the
    // front of a spreading flow, a waterfall, the side of a leak — and must
    // draw as water. Against a see-through solid covering the whole shared
    // face it is the water pressed on a tank window (Barrier, glass), which
    // the shader fades and drops head-on so the window stays a window.
    // Without the distinction every spread edge got the window treatment and
    // its walls vanished, leaving the surface floating in unconnected sheets;
    // and a partial block (a slab beside the flow) is not a window either —
    // see `is_fluid_window`.
    let is_fluid_pane =
        is_fluid && dir[1] == 0 && !n_is_empty && is_fluid_window(n_block_type, dir);

    // Column walks only for a face that will be emitted: they are the
    // costliest thing here, and a culled face — every face of a submerged
    // water voxel — never reads them.
    //
    // Fluids report their own column instead of a stack group: what the
    // shader needs from a water fragment is how much water stands above it,
    // and that run is defined by which voxels hold the fluid, not by a
    // registry grouping.
    let fluid_column = if is_fluid {
        Some(fluid_column_position(vx, vy, vz, voxel_id, registry, space))
    } else {
        None
    };
    let fluid_stack_bits = fluid_column
        .map(|(index, count)| with_stack(0, index, count))
        .unwrap_or(0);
    let fluid_surface_above = is_fluid
        && is_fluid_filled(
            vx,
            vy,
            vz,
            voxel_id,
            block.is_waterlogging_fluid,
            space,
            registry,
        );
    let block_stack = if !is_fluid && block.stack_group != 0 {
        Some(stack_position(
            vx,
            vy,
            vz,
            block.stack_group,
            registry,
            space,
        ))
    } else {
        None
    };

    let UV {
        start_u,
        end_u,
        start_v,
        end_v,
    } = uv_range.clone();

    let ndx = (positions.len() / 3) as i32;
    let mut face_aos = [0; 4];
    let mut four_red_lights = [0; 4];
    let mut four_green_lights = [0; 4];
    let mut four_blue_lights = [0; 4];

    let block_aabb = AABB::union_all(&block.aabbs);
    let is_lit_from_center = uses_center_voxel_light(block);

    let has_multi_aabb = block.aabbs.len() > 1;
    let mut face_bbox_min = [f32::MAX; 3];
    let mut face_bbox_max = [f32::MIN; 3];
    if has_multi_aabb {
        for c in face.corners.iter() {
            for a in 0..3 {
                face_bbox_min[a] = face_bbox_min[a].min(c.pos[a]);
                face_bbox_max[a] = face_bbox_max[a].max(c.pos[a]);
            }
        }
    }

    let is_diagonal = dir == [0, 0, 0];
    let has_diagonals = is_see_through && has_diagonal_faces(block);
    let (hash_ox, _hash_oz) = if has_diagonals {
        diagonal_face_offsets(vx, vy, vz)
    } else {
        (0.0, 0.0)
    };
    let plant_jitter_y = block_stack
        .map(|(index, _)| vy - index as i32)
        .unwrap_or(vy);
    let stack_root_y = stack_root_y(&block_aabb);
    let (diag_x_offset, diag_z_offset) = if is_diagonal && block.is_plant {
        plant_position_jitter(vx, plant_jitter_y, vz)
    } else {
        (0.0, 0.0)
    };
    let face_inset = if is_opaque {
        0.0
    } else if is_fluid
        && space.get_voxel_waterlogged(vx, vy, vz)
        && waterlogged_block_meets_face(vx, vy, vz, face, dir, space, registry)
    {
        WATERLOG_FLUID_INSET
    } else if has_diagonals && !is_diagonal {
        0.0001 + hash_ox
    } else {
        0.0001
    };

    for (corner_idx, corner) in face.corners.iter().enumerate() {
        let mut pos = corner.pos;

        if (rotatable || y_rotatable) && !world_space {
            rotation.rotate_node(&mut pos, y_rotatable, true);
        }

        // A full-height face has vertices at local y=0 and y=1. `fract(y)`
        // maps both to zero in the shader, so packing only the voxel index
        // pins the entire lower half of a two-block plant. Advance the packed
        // position at the upper boundary; the shader adds the remaining
        // fractional height for partial-height faces. Heights are measured
        // from the plant's root (`stack_root_y`), which the shader subtracts
        // too before it takes the fraction.
        let stack_bits = if is_fluid {
            fluid_stack_bits
        } else if let Some((index, count)) = block_stack {
            let vertex_step = (pos[1] - stack_root_y).floor().clamp(0.0, 1.0) as u32;
            with_stack(0, index + vertex_step, count)
        } else {
            0
        };

        let pos_x = pos[0] + vx as f32;
        let pos_y = pos[1] + vy as f32;
        let pos_z = pos[2] + vz as f32;

        positions.push(pos_x - min_x as f32 - dir[0] as f32 * face_inset + diag_x_offset);
        positions.push(pos_y - min_y as f32 - dir[1] as f32 * face_inset);
        positions.push(pos_z - min_z as f32 - dir[2] as f32 * face_inset + diag_z_offset);

        uvs.push(corner.uv[0] * (end_u - start_u) + start_u);
        uvs.push(corner.uv[1] * (end_v - start_v) + start_v);

        // Which neighbours a corner reads its occlusion and light from: along
        // the face's own normal always the side it faces (`corner_side`); a
        // face inside its cell (a wide trunk's bark, a leaning drift) read
        // the cells behind it when this followed the corner's position.
        let [dx, dy, dz] = corner_side(dir, pos, &block_aabb);

        let mut b011 = !opaque_at(opaque, 0, dy, dz);
        let mut b101 = !opaque_at(opaque, dx, 0, dz);
        let mut b110 = !opaque_at(opaque, dx, dy, 0);
        let mut b111 = !opaque_at(opaque, dx, dy, dz);

        if has_multi_aabb && !is_see_through && should_apply_stair_self_ao(face.dir, corner.pos) {
            let (s011, s101, s110, s111) =
                compute_self_ao(corner.pos, face.dir, face_bbox_min, &block.aabbs);
            if s011 {
                b011 = false;
            }
            if s101 {
                b101 = false;
            }
            if s110 {
                b110 = false;
            }
            if s111 {
                b111 = false;
            }
        }

        let mut ao = if is_see_through {
            3
        } else if dir[0].abs() == 1 {
            vertex_ao(b110, b101, b111)
        } else if dir[1].abs() == 1 {
            vertex_ao(b110, b011, b111)
        } else {
            vertex_ao(b011, b101, b111)
        };

        if has_multi_aabb && !is_see_through && ao < 2 {
            ao = 2;
        }

        let (sunlight, red_light, green_light, blue_light) = if is_lit_from_center {
            neighbors.get_all_lights(0, 0, 0)
        } else {
            corner_light(dir, dx, dy, dz, neighbors, opaque)
        };

        let mut light = 0u32;
        light = LightUtils::insert_red_light(light, red_light);
        light = LightUtils::insert_green_light(light, green_light);
        light = LightUtils::insert_blue_light(light, blue_light);
        light = LightUtils::insert_sunlight(light, sunlight);
        let fluid_bit = if is_fluid { FLUID_BIT } else { 0 };
        let waves = is_fluid && dy == 1 && !fluid_surface_above;
        let wave_bit = if waves { WAVE_BIT } else { 0 };
        // A waving vertex sits on the fluid's surface, so its column count
        // is its index plus one and the count field carries the surface
        // flow at this corner instead; the index field carries the fluid
        // standing below the corner rather than below this voxel alone.
        // Both are read at the corner-grid point, so every face meeting
        // there packs the same values and the shader interpolates continuous
        // fields across the sheet — a depth per voxel drew a step in the bed
        // as a hard rectangle on the surface above it.
        let stack_bits = match fluid_column {
            Some(_) if waves => {
                let cx = vx + pos[0].round() as i32;
                let cz = vz + pos[2].round() as i32;
                let flow = surface_flow_at_corner(
                    cx,
                    vy,
                    cz,
                    voxel_id,
                    block.is_waterlogging_fluid,
                    space,
                    registry,
                );
                let depth = surface_depth_at_corner(cx, vy, cz, voxel_id, registry, space);
                with_surface_flow(0, surface_depth_code(depth), flow_code(flow))
            }
            _ => stack_bits,
        };
        let water_exposed_bit = if is_water_exposed {
            WATER_EXPOSED_BIT
        } else {
            0
        };
        let pane_bit = if is_fluid_pane { FLUID_PANE_BIT } else { 0 };
        let packed = light as i32
            | ao_or_emissive_bits(ao, face.emissive)
            | fluid_bit
            | pane_bit
            | wave_bit
            | water_exposed_bit
            | stack_bits;
        let pigment = if is_fluid {
            None
        } else {
            face_pigment(space.get_voxel_stage(vx, vy, vz), face.pigment_mask)
        };
        lights.push(if let Some(pigment) = pigment {
            with_pigment(packed, pigment)
        } else if face.stage_tint_mask != 0 && !is_fluid {
            with_stage_tint(
                packed,
                space.get_voxel_stage(vx, vy, vz) & face.stage_tint_mask,
            )
        } else if face.regional_tint && !is_fluid {
            with_stage_tint(packed, 0)
        } else {
            packed
        });

        four_red_lights[corner_idx] = red_light;
        four_green_lights[corner_idx] = green_light;
        four_blue_lights[corner_idx] = blue_light;
        face_aos[corner_idx] = ao;
    }

    let a_rt = four_red_lights[0];
    let b_rt = four_red_lights[1];
    let c_rt = four_red_lights[2];
    let d_rt = four_red_lights[3];

    let a_gt = four_green_lights[0];
    let b_gt = four_green_lights[1];
    let c_gt = four_green_lights[2];
    let d_gt = four_green_lights[3];

    let a_bt = four_blue_lights[0];
    let b_bt = four_blue_lights[1];
    let c_bt = four_blue_lights[2];
    let d_bt = four_blue_lights[3];

    let threshold = 0;

    let one_tr0 = a_rt <= threshold || b_rt <= threshold || c_rt <= threshold || d_rt <= threshold;
    let one_tg0 = a_gt <= threshold || b_gt <= threshold || c_gt <= threshold || d_gt <= threshold;
    let one_tb0 = a_bt <= threshold || b_bt <= threshold || c_bt <= threshold || d_bt <= threshold;

    let fequals = (face_aos[0] + face_aos[3]) == (face_aos[1] + face_aos[2]);
    let ozao_r = a_rt + d_rt < b_rt + c_rt && fequals;
    let ozao_g = a_gt + d_gt < b_gt + c_gt && fequals;
    let ozao_b = a_bt + d_bt < b_bt + c_bt && fequals;

    let anzp1_r = (b_rt as f32 > (a_rt + d_rt) as f32 / 2.0
        && (a_rt + d_rt) as f32 / 2.0 > c_rt as f32)
        || (c_rt as f32 > (a_rt + d_rt) as f32 / 2.0 && (a_rt + d_rt) as f32 / 2.0 > b_rt as f32);
    let anzp1_g = (b_gt as f32 > (a_gt + d_gt) as f32 / 2.0
        && (a_gt + d_gt) as f32 / 2.0 > c_gt as f32)
        || (c_gt as f32 > (a_gt + d_gt) as f32 / 2.0 && (a_gt + d_gt) as f32 / 2.0 > b_gt as f32);
    let anzp1_b = (b_bt as f32 > (a_bt + d_bt) as f32 / 2.0
        && (a_bt + d_bt) as f32 / 2.0 > c_bt as f32)
        || (c_bt as f32 > (a_bt + d_bt) as f32 / 2.0 && (a_bt + d_bt) as f32 / 2.0 > b_bt as f32);

    let anz_r = one_tr0 && anzp1_r;
    let anz_g = one_tg0 && anzp1_g;
    let anz_b = one_tb0 && anzp1_b;

    // A fluid's top face whose corners do not lie on one plane (a surface
    // dropping to one corner at a terrace's edge, or rising to one where a
    // fall meets it) folds along the diagonal through its odd corner, so both
    // its triangles slope. Folded the other way, as the light rule below
    // may pick, the odd corner sat alone in one triangle and the other was
    // level: the water shading weighs a face by its slope (a level surface
    // shows the bed, water running over an edge its own body), and every
    // sloped corner of a fall drew one lighter, level triangle.
    let fold = if is_fluid && dir == [0, 1, 0] {
        let at = ndx as usize * 3;
        fluid_fold([
            positions[at + 1],
            positions[at + 4],
            positions[at + 7],
            positions[at + 10],
        ])
    } else {
        None
    };

    indices.push(ndx);
    indices.push(ndx + 1);

    let folds_through_0_3 = fold.unwrap_or_else(|| {
        face_aos[0] + face_aos[3] > face_aos[1] + face_aos[2]
            || (ozao_r || ozao_g || ozao_b)
            || (anz_r || anz_g || anz_b)
    });
    if folds_through_0_3 {
        indices.push(ndx + 3);
        indices.push(ndx + 3);
        indices.push(ndx + 2);
        indices.push(ndx);
    } else {
        indices.push(ndx + 2);
        indices.push(ndx + 2);
        indices.push(ndx + 1);
        indices.push(ndx + 3);
    }
}

#[cfg(test)]
mod fluid_fold_tests {
    use super::fluid_fold;

    #[test]
    fn a_fluid_surface_folds_through_the_corner_it_drops_or_rises_to() {
        // Heights in corner order 0..3; 0-3 and 1-2 are the diagonals.
        // Dropping to one corner (a terrace's outer edge): the fold runs
        // through that corner, so both triangles slope down to it.
        assert_eq!(fluid_fold([0.5, 1.0, 1.0, 1.0]), Some(true));
        assert_eq!(fluid_fold([1.0, 1.0, 1.0, 0.5]), Some(true));
        assert_eq!(fluid_fold([1.0, 0.5, 1.0, 1.0]), Some(false));
        assert_eq!(fluid_fold([1.0, 1.0, 0.5, 1.0]), Some(false));
        // Rising to one corner (where a fall meets a pool): the same.
        assert_eq!(fluid_fold([1.5, 1.0, 1.0, 1.0]), Some(true));
        assert_eq!(fluid_fold([1.0, 1.5, 1.0, 1.0]), Some(false));
        // On one plane (level, or a ramp down one side): either diagonal
        // draws the same surface, so the light's rule keeps choosing.
        assert_eq!(fluid_fold([0.875, 0.875, 0.875, 0.875]), None);
        assert_eq!(fluid_fold([1.0, 1.0, 0.5, 0.5]), None);
        assert_eq!(fluid_fold([1.0, 0.5, 1.0, 0.5]), None);
    }
}
