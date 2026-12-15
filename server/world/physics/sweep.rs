use crate::{BlockUtils, CollisionSlab, Registry, Vec3, VoxelAccess, SWEEP_REACH};

use super::aabb::AABB;

// Crossing a face counts only if we enter the other two intervals.
// Tangency to a corner, or sliding exactly along a floor, stays clear.
fn crosses(t: f32, delta: f32, min: f32, max: f32, tolerance: f32) -> bool {
    let p = t * delta;
    if delta > 0. {
        p >= min && p < max - tolerance
    } else if delta < 0. {
        p > min + tolerance && p <= max
    } else {
        min < 0. && max > 0.
    }
}

#[derive(Debug)]
struct SweepResults {
    h: f32,
    nx: f32,
    ny: f32,
    nz: f32,
    push_out: f32,
}

// At large coordinates adding the ordinary seam can round straight back
// into a wall. Cover the rounding of both the impact and the following
// tangential move. Keep the vertical clearance independent of world XZ.
const SEAM: f32 = 1e-4;

fn horizontal_seam(target: &AABB) -> f32 {
    let reach = target
        .min_x
        .abs()
        .max(target.max_x.abs())
        .max(target.min_z.abs())
        .max(target.max_z.abs());
    SEAM.max(2. * f32::EPSILON * reach)
}

impl SweepResults {
    fn angled(&self) -> bool {
        self.nx != 0. && self.nz != 0.
    }

    fn precedes(&self, current: &Self) -> bool {
        // At a square support flush with a slanted face, prefer the face
        // even if the two entry times differ by a few rounding bits.
        if self.angled() != current.angled()
            && self.h < 1.
            && current.h < 1.
            && self.ny == 0.
            && current.ny == 0.
            && (self.h - current.h).abs() <= 8. * f32::EPSILON
        {
            return self.angled();
        }
        self.h < current.h
    }
}

fn sweep_aabb(target: &AABB, other: &AABB, vector: &Vec3<f32>, seam: f32) -> SweepResults {
    let &Vec3(dx, dy, dz) = vector;
    let (min_x, max_x) = (other.min_x - target.max_x, other.max_x - target.min_x);
    let (min_y, max_y) = (other.min_y - target.max_y, other.max_y - target.min_y);
    let (min_z, max_z) = (other.min_z - target.max_z, other.max_z - target.min_z);
    let mut h = 1.0;
    let (mut nx, mut ny, mut nz) = (0., 0., 0.);

    // Only the leading face on each moving axis can be an entry.
    if dx != 0. {
        let t = if dx > 0. { min_x } else { max_x } / dx;
        if t >= 0.
            && t < h
            && crosses(t, dy, min_y, max_y, SEAM)
            && crosses(t, dz, min_z, max_z, seam)
        {
            h = t;
            nx = -dx.signum();
        }
    }
    if dy != 0. {
        let t = if dy > 0. { min_y } else { max_y } / dy;
        if t >= 0.
            && t < h
            && crosses(t, dx, min_x, max_x, seam)
            && crosses(t, dz, min_z, max_z, seam)
        {
            h = t;
            nx = 0.;
            ny = -dy.signum();
        }
    }
    if dz != 0. {
        let t = if dz > 0. { min_z } else { max_z } / dz;
        if t >= 0.
            && t < h
            && crosses(t, dx, min_x, max_x, seam)
            && crosses(t, dy, min_y, max_y, SEAM)
        {
            h = t;
            nx = 0.;
            ny = 0.;
            nz = -dz.signum();
        }
    }

    // A slanted contact can have pushed us a seam into an adjoining
    // square wall. Keep that wall solid without trapping a body moving out.
    let mut push_out = 0.;
    if h == 1. && target.intersects(other) {
        for (depth, speed, normal) in [
            (-min_x, dx, [-1., 0., 0.]),
            (max_x, -dx, [1., 0., 0.]),
            (-min_z, dz, [0., 0., -1.]),
            (max_z, -dz, [0., 0., 1.]),
        ] {
            if speed > 0. && depth <= seam && (h > 0. || depth < push_out) {
                h = 0.;
                [nx, ny, nz] = normal;
                push_out = depth;
            }
        }
    }
    SweepResults {
        h,
        nx,
        ny,
        nz,
        push_out,
    }
}

/// Continuous separating-axis test for a moving AABB against an upright
/// rectangular prism. Both share the Y axis, leaving five distinct axes.
/// Keep coordinates relative to the voxel so distant slabs keep their width.
/// Negative entry means the body was already inside at the start.
fn slab_entry(
    target: &AABB,
    slab: &CollisionSlab,
    pos: &Vec3<i32>,
    velocity: &Vec3<f32>,
    seam: f32,
) -> Option<SweepResults> {
    let [ax, az] = slab.start;
    let [bx, bz] = slab.end;
    let length = (bx - ax).hypot(bz - az);
    if length <= f32::EPSILON {
        return None;
    }
    let (ux, uz) = ((bx - ax) / length, (bz - az) / length);
    let (half, width) = (length * 0.5, slab.half_width);
    let (hx, hy, hz) = (
        target.width() * 0.5,
        target.height() * 0.5,
        target.depth() * 0.5,
    );
    let x = (target.min_x - pos.0 as f32) + hx - (ax + bx) * 0.5;
    let y = (target.min_y - pos.1 as f32) + hy - (slab.min_y + slab.max_y) * 0.5;
    let z = (target.min_z - pos.2 as f32) + hz - (az + bz) * 0.5;
    let mut hit = SweepResults {
        h: f32::NEG_INFINITY,
        nx: 0.,
        ny: 0.,
        nz: 0.,
        push_out: 0.,
    };
    let mut exit = 1_f32;
    let mut grazing = None;
    // The side wins at a shared edge so a join between collinear pieces
    // cannot turn a glancing contact into a stop on a square end.
    for ([nx, ny, nz], radius) in [
        ([-uz, 0., ux], width),
        ([ux, 0., uz], half),
        ([1., 0., 0.], ux.abs() * half + uz.abs() * width),
        ([0., 1., 0.], (slab.max_y - slab.min_y) * 0.5),
        ([0., 0., 1.], uz.abs() * half + ux.abs() * width),
    ] {
        let reach = radius + nx.abs() * hx + ny.abs() * hy + nz.abs() * hz;
        let distance = nx * x + ny * y + nz * z;
        let speed = nx * velocity.0 + ny * velocity.1 + nz * velocity.2;
        if speed.abs() < f32::EPSILON {
            if distance.abs() >= reach - f32::EPSILON {
                return None;
            }
            // X and Z may have different precision. A sequence of perfectly
            // tangential moves can round toward the face by one bit every
            // frame. Recover the gap before reaching the next joint.
            if nx != 0.
                && nz != 0.
                && (velocity.0 != 0. || velocity.2 != 0.)
                && reach - distance.abs() <= seam
            {
                grazing = Some(SweepResults {
                    h: 0.,
                    nx: nx * distance.signum(),
                    ny: 0.,
                    nz: nz * distance.signum(),
                    push_out: reach - distance.abs(),
                });
            }
            continue;
        }
        let sign = -speed.signum();
        let near = (sign * reach - distance) / speed;
        let far = (-sign * reach - distance) / speed;
        if (near - hit.h) * speed.abs() > 8. * f32::EPSILON {
            hit = SweepResults {
                h: near,
                nx: nx * sign,
                ny: ny * sign,
                nz: nz * sign,
                push_out: 0.,
            };
        }
        exit = exit.min(far);
        if hit.h >= exit || exit <= 0. {
            return None;
        }
    }
    if let Some(mut graze) = grazing {
        graze.h = hit.h.max(0.);
        return Some(graze);
    }
    Some(hit)
}

impl CollisionSlab {
    /// Does this voxel-local slab at `pos` overlap a world-space box?
    /// Merely touching at a face or edge leaves the box clear.
    pub(super) fn intersects_at(&self, pos: &Vec3<i32>, target: &AABB) -> bool {
        slab_entry(target, self, pos, &Vec3::default(), 0.).is_some()
    }
}

fn sweep_slab(
    target: &AABB,
    slab: &CollisionSlab,
    pos: &Vec3<i32>,
    velocity: &Vec3<f32>,
    seam: f32,
) -> Option<SweepResults> {
    let mut hit = slab_entry(target, slab, pos, velocity, seam)?;
    if hit.h < 0. {
        // Compare distance, not time. A tiny initial penetration can
        // correspond to a long negative time under a glancing approach.
        hit.push_out = hit.h * (hit.nx * velocity.0 + hit.ny * velocity.1 + hit.nz * velocity.2);
        if !hit.push_out.is_finite() || hit.push_out > if hit.ny == 0. { seam } else { SEAM } {
            return None;
        }
        hit.h = 0.;
    }
    Some(hit)
}

/// Sweeps `target` along `velocity`, invoking `callback` at the first
/// collision. The callback's last argument is the world-space top (`max_y`)
/// of the box actually hit, so auto-stepping rises to that box rather than to
/// the tallest box sharing the voxel. The axis reported for an oblique
/// contact is the axis contributing most to the impact.
pub fn sweep(
    space: &dyn VoxelAccess,
    registry: &Registry,
    target: &mut AABB,
    velocity: &Vec3<f32>,
    callback: &mut dyn FnMut(f32, usize, i32, &mut [f32; 3], f32) -> bool,
    translate: bool,
    max_iterations: usize,
) {
    sweep_normals(
        space,
        registry,
        target,
        velocity,
        &mut |distance, axis, normal, leftover, top| {
            callback(distance, axis, -normal[axis].signum() as i32, leftover, top)
        },
        translate,
        max_iterations,
    );
}

pub(super) fn sweep_normals(
    space: &dyn VoxelAccess,
    registry: &Registry,
    target: &mut AABB,
    velocity: &Vec3<f32>,
    callback: &mut dyn FnMut(f32, usize, [f32; 3], &mut [f32; 3], f32) -> bool,
    translate: bool,
    max_iterations: usize,
) {
    if max_iterations == 0 {
        return;
    }

    let &Vec3(vx, vy, vz) = velocity;
    let mag = (vx * vx + vy * vy + vz * vz).sqrt();

    let mut closest = SweepResults {
        h: 1.0,
        nx: 0.0,
        ny: 0.0,
        nz: 0.0,
        push_out: 0.,
    };
    let seam = horizontal_seam(target);
    // World-space top of the box `closest` was found against: the box the
    // body actually collided with, not the tallest box in its voxel.
    let mut closest_top = f32::NEG_INFINITY;

    visit_sweep_shapes(space, registry, target, velocity, |pos, boxes, slabs| {
        for solid in boxes {
            let result = sweep_aabb(target, solid, velocity, seam);
            if result.precedes(&closest) {
                closest = result;
                closest_top = solid.max_y;
            }
        }
        for slab in slabs {
            if let Some(hit) = sweep_slab(target, slab, pos, velocity, seam) {
                if hit.precedes(&closest) {
                    closest = hit;
                    closest_top = pos.1 as f32 + slab.max_y;
                }
            }
        }
    });

    // We move the entity slightly away from the block in order to miss seams.
    let epsilon = closest.push_out + if closest.ny == 0. { seam } else { SEAM };
    let dx = closest.h * vx + epsilon * closest.nx;
    let dy = closest.h * vy + epsilon * closest.ny;
    let dz = closest.h * vz + epsilon * closest.nz;

    if translate {
        target.translate(dx, dy, dz);
    }

    // No collision
    if closest.h == 1.0 {
        return;
    }

    let normal = [closest.nx, closest.ny, closest.nz];
    let axis = if closest.ny != 0. {
        1
    } else if (closest.nx * vx).abs() >= (closest.nz * vz).abs() {
        0
    } else {
        2
    };
    let mut leftover = [
        (1.0 - closest.h) * vx,
        (1.0 - closest.h) * vy,
        (1.0 - closest.h) * vz,
    ];

    // A rounding correction parallel to a face is not a wall impact.
    let graze = closest.angled() && (vx * closest.nx + vz * closest.nz).abs() < f32::EPSILON;
    if graze {
        if !translate {
            return;
        }
    } else if callback(mag * closest.h, axis, normal, &mut leftover, closest_top) {
        return;
    }

    // More to go
    if leftover[0] * leftover[0] + leftover[1] * leftover[1] + leftover[2] * leftover[2] != 0.0 {
        sweep_normals(
            space,
            registry,
            target,
            &Vec3::from(&leftover),
            callback,
            translate,
            max_iterations - 1,
        );
    }
}

/// Share the padded broad phase between placement and movement. Slabs
/// and raised barriers may reach into cells alongside the owning voxel.
pub(super) fn visit_sweep_shapes(
    space: &dyn VoxelAccess,
    registry: &Registry,
    target: &AABB,
    velocity: &Vec3<f32>,
    mut visit: impl FnMut(&Vec3<i32>, &[AABB], &[CollisionSlab]),
) {
    let bounds = |min: f32, max: f32, delta: f32| {
        (
            (min + delta.min(0.)).floor() as i32,
            (max + delta.max(0.)).floor() as i32,
        )
    };
    let (min_x, max_x) = bounds(target.min_x, target.max_x, velocity.0);
    let (min_y, max_y) = bounds(target.min_y, target.max_y, velocity.1);
    let (min_z, max_z) = bounds(target.min_z, target.max_z, velocity.2);

    let mut test_voxel = |pos: &Vec3<i32>| {
        let raw = space.get_raw_voxel(pos.0, pos.1, pos.2);
        let block = registry.get_block_by_id(BlockUtils::extract_id(raw));
        let (mut boxes, slabs) = block.get_sweep_aabbs_for_raw(pos, space, registry, raw);
        for solid in &mut boxes {
            solid.translate(pos.0 as f32, pos.1 as f32, pos.2 as f32);
        }
        visit(pos, &boxes, &slabs);
    };
    let padded =
        |min: i32, max: i32| min.saturating_sub(SWEEP_REACH)..=max.saturating_add(SWEEP_REACH);
    for vx in padded(min_x, max_x) {
        for vz in padded(min_z, max_z) {
            for vy in padded(min_y, max_y) {
                test_voxel(&Vec3(vx, vy, vz));
            }
        }
    }

    // Query the far owner again in case the wide-block index is stale.
    if space.has_wide_blocks() {
        let mut tested: Vec<Vec3<i32>> = Vec::new();
        for vx in min_x..=max_x {
            for vz in min_z..=max_z {
                for vy in min_y..=max_y {
                    for (owner, _) in space.wide_blocks_reaching(vx, vy, vz) {
                        if !tested.contains(owner) {
                            tested.push(owner.to_owned());
                            test_voxel(owner);
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        Block, BlockConditionalPart, BlockDynamicPattern, Chunk, ChunkOptions, Physics, RigidBody,
        WorldConfig,
    };

    fn line(slope: i32, x0: i32, z0: i32) -> (Chunk, Registry) {
        let mut registry = Registry::new();
        // Two inclined spans meet in a square support. Its corners lie
        // exactly on their outer faces.
        let mut parts = vec![BlockConditionalPart {
            aabbs: vec![AABB::create(0.375, 0., 0.375, 0.625, 1., 0.625)],
            ..Default::default()
        }];
        for x in [0., 1.] {
            parts.push(BlockConditionalPart {
                // Deliberately conservative fallback: sweeping it would
                // close the triangular spaces and catch seams.
                aabbs: vec![AABB::create(0., 0., 0., 1., 1., 1.)],
                collision_slab: Some(CollisionSlab {
                    start: [0.5, 0.5],
                    end: [x, if slope > 0 { x } else { 1. - x }],
                    half_width: 0.125 * std::f32::consts::SQRT_2,
                    min_y: 0.,
                    max_y: 1.,
                }),
                ..Default::default()
            });
        }
        registry.register_block(
            &Block::new("Slant")
                .id(1)
                .dynamic_patterns(&[BlockDynamicPattern { parts }])
                .build(),
        );
        registry.register_block(&Block::new("Wall").id(2).build());
        let mut chunk = Chunk::new(
            "slant",
            x0 / 16,
            z0 / 16,
            &ChunkOptions {
                size: 16,
                max_height: 32,
                sub_chunks: 2,
            },
        );
        for i in -6..=6 {
            chunk.set_voxel(x0 + 8 + i, 2, z0 + 8 + i * slope, 1);
        }
        (chunk, registry)
    }

    fn body_at(x: f32, z: f32) -> RigidBody {
        let mut body =
            RigidBody::new(&AABB::new().scale_x(0.6).scale_y(1.8).scale_z(0.6).build()).build();
        body.set_position(x, 2.91, z);
        body
    }

    #[test]
    fn across_diagonal_is_blocked_but_axis_input_slides_along_it() {
        for slope in [-1, 1] {
            let (chunk, registry) = line(slope, 0, 0);
            let s = slope as f32;
            for sign in [-1., 1.] {
                for i in 0..=20 {
                    let t = i as f32 / 20.;
                    let mut body = body_at(8.5 + t - sign, 8.5 + s * (t + sign));
                    body.velocity = Vec3(2. * sign, 0., -2. * sign * s);
                    Physics::displace_body(
                        &mut body,
                        &Vec3(2. * sign, 0., -2. * sign * s),
                        &chunk,
                        &registry,
                    );
                    let Vec3(x, _, z) = body.get_position();
                    let clearance = ((z - 8.5) * s - (x - 8.5)) * sign;
                    assert!((clearance - 0.85).abs() < 0.001);
                    assert!(((x - 8.5) + s * (z - 8.5) - 2. * t).abs() < 0.001);
                    assert!(body.velocity.0.abs() + body.velocity.2.abs() < 0.001);
                }
                let mut body = body_at(8.5 - sign, 8.5);
                body.velocity = Vec3(sign, 0., 0.);
                for _ in 0..80 {
                    Physics::displace_body(&mut body, &Vec3(0.1 * sign, 0., 0.), &chunk, &registry);
                }
                let Vec3(x, _, z) = body.get_position();
                assert!((x - 8.5) * sign > 3., "stalled between segments: {x}");
                assert!((z - 8.5) * s * sign > 3.8, "lost tangential motion: {z}");
                assert!((body.velocity.0 - 0.5 * sign).abs() < 0.001);
                assert!((body.velocity.2 - 0.5 * sign * s).abs() < 0.001);
            }
        }
    }

    #[test]
    fn axis_push_stays_outside_a_distant_diagonal() {
        // Mixed magnitudes exercise different rounding on the two axes.
        // The last case also grazes a flush corner exactly mid-slide.
        for (ox, oz, slope, sign, phase, step) in [
            (992, -1008, 1, 1., 0., 0.1),
            (2048, 0, -1, -1., 0.4, 0.1),
            (-8192, 0, 1, 1., 0., 0.14),
            (8192, -8192, -1, 1., 0.4, 0.221),
        ] {
            let (chunk, registry) = line(slope, ox, oz);
            let (cx, cz) = (ox as f32 + 8.5, oz as f32 + 8.5);
            let s = slope as f32;
            let mut body = body_at(cx - sign + phase, cz + s * phase);
            for i in 0..(7. / step) as usize {
                body.velocity = Vec3(sign, 0., 0.);
                Physics::displace_body(&mut body, &Vec3(step * sign, 0., 0.), &chunk, &registry);
                let Vec3(x, _, z) = body.get_position();
                let gap = ((z - cz) * s - (x - cx)) * sign;
                assert!(gap >= 0.846, "crossed diagonal at {x}, {z}");
                if i > 2 {
                    assert!(
                        (body.velocity.0 - 0.5 * sign).abs() < 0.001,
                        "snag at {x}, {z}"
                    );
                }
            }
            assert!(((body.get_position().2 - cz) * s - phase) * sign > 3.1);
        }
    }

    #[test]
    fn tangent_motion_keeps_speed_across_many_joins() {
        for (ox, oz) in [(0, 0), (992, 0), (8192, -8192), (-8192, 0)] {
            let (chunk, registry) = line(-1, ox, oz);
            let (cx, cz) = (ox as f32 + 8.5, oz as f32 + 8.5);
            let mut body = body_at(cx + 0.45 - 1e-6, cz + 0.4);
            body.velocity = Vec3(-1., 0., 1.);
            for _ in 0..80 {
                Physics::displace_body(&mut body, &Vec3(-0.05, 0., 0.05), &chunk, &registry);
                assert_eq!(body.velocity, Vec3(-1., 0., 1.));
                assert_eq!(body.resting, Vec3(0, 0, 0));
            }
            let Vec3(x, _, z) = body.get_position();
            assert!((x - cx + 3.55).abs() < 0.05 && (z - cz - 4.4).abs() < 0.05);
        }
    }

    #[test]
    fn obtuse_turn_keeps_the_new_tangent() {
        let (mut chunk, registry) = line(1, 0, 0);
        for z in 10..13 {
            chunk.set_voxel(10, 2, z, 2);
        }
        let mut body = body_at(7.5, 8.5);
        body.velocity = Vec3(5., 0., 0.);
        Physics::displace_body(&mut body, &Vec3(5., 0., 0.), &chunk, &registry);
        let Vec3(x, _, z) = body.get_position();
        assert!(
            (x - 9.7).abs() < 0.001 && (z - 10.925).abs() < 0.001,
            "{x} {z}"
        );
        assert!(body.velocity.0 == 0. && (body.velocity.2 - 2.5).abs() < 0.001);

        body.air_drag = 0.;
        body.gravity_multiplier = 0.;
        body.velocity = Vec3(1., 0., 0.);
        Physics::iterate_body(
            &mut body,
            0.1,
            &chunk,
            &registry,
            &WorldConfig::new().build(),
        );
        assert_eq!(body.collision, None, "the same wall cannot hit twice");
    }

    #[test]
    fn acute_corner_stops_horizontal_motion_without_consuming_a_jump() {
        let (mut chunk, registry) = line(1, 0, 0);
        for x in 1..10 {
            chunk.set_voxel(x, 2, 10, 2);
        }
        for delta in [
            Vec3(5., 0.7, 0.),
            Vec3(2.7, 0.7, 2.4),
            Vec3(2.7, 0.7, 2.40001),
        ] {
            let mut body = body_at(7.5, 8.5);
            body.velocity = delta.clone();
            Physics::displace_body(&mut body, &delta, &chunk, &registry);
            let Vec3(x, y, z) = body.get_position();
            assert!(
                (x - 8.85).abs() < 0.001 && (z - 9.7).abs() < 0.001,
                "{x} {z}"
            );
            assert!((y - 3.61).abs() < 0.001, "lost vertical displacement {y}");
            assert_eq!(body.velocity, Vec3(0., 0.7, 0.));
        }

        // End the first wall before the second. There is no corner now.
        for i in 9..=14 {
            chunk.set_voxel(i, 2, i, 0);
        }
        let mut body = body_at(7.5, 8.5);
        body.velocity = Vec3(7., 0., 0.);
        Physics::displace_body(&mut body, &Vec3(7., 0., 0.), &chunk, &registry);
        assert!(body.get_position().0 > 11.);
        assert!((body.velocity.0 - 3.5).abs() < 0.001);
    }

    #[test]
    fn slight_overlap_recovers_inward_and_leaves_outward_motion_free() {
        let (chunk, registry) = line(1, 0, 0);
        for sign in [-1., 1.] {
            let mut body = body_at(8., 8.85 - 1e-5);
            body.velocity = Vec3(sign, 0., 0.);
            Physics::displace_body(&mut body, &Vec3(sign, 0., 0.), &chunk, &registry);
            let Vec3(x, _, z) = body.get_position();
            if sign < 0. {
                assert!((x - 7.).abs() < 0.001 && (z - 8.85).abs() < 0.001);
            } else {
                assert!((x - 8.5).abs() < 0.001 && (z - 9.35).abs() < 0.001);
            }
        }
    }

    #[test]
    fn fast_rectangular_bodies_hit_an_arbitrary_angle_at_the_projected_radius() {
        let slab = CollisionSlab {
            start: [0., 0.],
            end: [1., 0.5],
            half_width: 0.1,
            min_y: 0.,
            max_y: 1.,
        };
        let (nx, nz) = (-1. / 5_f32.sqrt(), 2. / 5_f32.sqrt());
        let (x, z) = (0.5 + 3. * nx, 0.25 + 3. * nz);
        for (hx, hz) in [(0.01, 0.02), (0.32, 0.1), (0.75, 0.5)] {
            let bounds = AABB::create(x - hx, 0., z - hz, x + hx, 1., z + hz);
            let delta = Vec3(-100. * nx, 0., -100. * nz);
            let hit = sweep_slab(&bounds, &slab, &Vec3::default(), &delta, SEAM).unwrap();
            let radius = 0.1 + hx * nx.abs() + hz * nz.abs();
            assert!((100. * hit.h - (3. - radius)).abs() < 0.0001);
            assert!((hit.nx - nx).abs() + (hit.nz - nz).abs() < 0.0001);
        }
    }

    #[test]
    fn integrated_velocity_and_impact_follow_the_contact_plane() {
        let (mut chunk, registry) = line(1, 0, 0);
        let config = WorldConfig::new().build();
        let mut body = body_at(7.5, 8.5);
        body.air_drag = 0.;
        body.gravity_multiplier = 0.;
        body.velocity = Vec3(4., 1., 0.);
        Physics::iterate_body(&mut body, 0.1, &chunk, &registry, &config);
        assert_eq!(body.resting, Vec3(1, 0, -1));
        assert!((body.velocity.0 - 2.).abs() < 0.001);
        assert!((body.velocity.2 - 2.).abs() < 0.001);
        assert_eq!(body.velocity.1, 1.);
        let [x, y, z] = body.collision.unwrap();
        assert!((x + z).abs() < 0.001 && x < 0. && y == 0.);

        body.friction = 0.25;
        body.apply_impulse(2., 0., -2.);
        Physics::iterate_body(&mut body, 0.1, &chunk, &registry, &config);
        assert!((body.velocity.0 - 1.5).abs() < 0.001);
        assert!((body.velocity.2 - 1.5).abs() < 0.001);
        assert_eq!(body.velocity.1, 1.);

        // The prior diagonal already set the X resting sign. A different
        // wall still generates a new impact when we reach it.
        chunk.set_voxel(9, 2, 9, 2);
        body.velocity = Vec3(9., 0., 9.);
        Physics::iterate_body(&mut body, 0.1, &chunk, &registry, &config);
        assert_eq!(body.collision, Some([-9., 0., 0.]));
    }

    #[test]
    fn placement_lifts_only_bodies_inside_the_slab() {
        let (mut chunk, registry) = line(1, 0, 0);
        let config = WorldConfig::new().build();
        for (x, z, expected) in [(8., 8.7, 3.), (8.05, 8.95, 2.01)] {
            let mut body = body_at(x, z);
            Physics::validate_placement(&mut body, &chunk, &registry, &config);
            assert!((body.aabb.min_y - expected).abs() < 0.001);
        }
        chunk.set_voxel(8, 2, 8, 0);
        let bounds = AABB::create(8.01, 2.1, 7.9, 8.05, 2.9, 7.98);
        let mut tops = Vec::new();
        Physics::visit_solid_tops(&chunk, &registry, &bounds, |h| tops.push(h));
        assert_eq!(tops, [3.], "the slab reaches into the neighboring cell");
    }

    #[test]
    fn ray_hits_the_face_but_misses_the_open_corner() {
        let (chunk, registry) = line(1, 0, 0);
        let origin = Vec3(8.05, 2.5, 8.95);
        let dir = Vec3(1., 0., 0.);
        let ray = |d| crate::trace_solids(&chunk, &registry, &origin, &dir, d);
        assert_eq!(ray(0.5), None);
        assert!((ray(1.).unwrap() - 0.65).abs() < 0.001);
    }

    #[test]
    fn horizontal_top_and_open_corners_are_respected() {
        let (chunk, registry) = line(1, 0, 0);
        for (x, z, expected) in [(8.5, 8.5, 3.), (8.05, 8.95, 1.)] {
            let mut body = body_at(x, z);
            body.set_position(x, 4.9, z);
            Physics::displace_body(&mut body, &Vec3(0., -3., 0.), &chunk, &registry);
            assert!((body.aabb.min_y - expected).abs() < 0.001);
        }
    }
}
