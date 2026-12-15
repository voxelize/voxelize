use crossbeam_channel::Receiver;
use hashbrown::HashMap;
use log::info;
use nalgebra::Vector3;
use rapier3d::{
    geometry::DefaultBroadPhase,
    prelude::{
        vector, ActiveEvents, BroadPhase, CCDSolver, ChannelEventCollector, ColliderBuilder,
        ColliderHandle, ColliderSet, CollisionEvent, ImpulseJointSet, IntegrationParameters,
        IslandManager, MultibodyJointSet, NarrowPhase, PhysicsHooks, PhysicsPipeline,
        RigidBody as RapierBody, RigidBodyBuilder as RapierBodyBuilder,
        RigidBodyHandle as RapierBodyHandle, RigidBodySet as RapierBodySet,
    },
};
use specs::Entity;

use crate::{approx_equals, perf_toggle, BlockRotation, PerfToggle, Vec3, VoxelAccess};

use super::{registry::Registry, WorldConfig};

mod aabb;
mod raycast;
mod rigidbody;
mod sweep;

pub use aabb::*;
pub use raycast::*;
pub use rigidbody::*;
pub use sweep::*;

struct Slide {
    velocity: Vec3<f32>,
    normal: [f32; 2],
}

pub struct Physics {
    body_set: RapierBodySet,
    collider_set: ColliderSet,
    pipeline: PhysicsPipeline,
    integration_options: IntegrationParameters,
    island_manager: IslandManager,
    broad_phase: DefaultBroadPhase,
    narrow_phase: NarrowPhase,
    impulse_joint_set: ImpulseJointSet,
    multibody_joint_set: MultibodyJointSet,
    ccd_solver: CCDSolver,
    collision_recv: Receiver<CollisionEvent>,
    event_handler: ChannelEventCollector,
    gravity: Vector3<f32>,
    pub entity_to_handlers: HashMap<Entity, (ColliderHandle, RapierBodyHandle)>,
}

impl Physics {
    pub fn new() -> Self {
        let (collision_send, collision_recv) = crossbeam_channel::unbounded();
        let (contact_force_send, _) = crossbeam_channel::unbounded();
        let event_handler = ChannelEventCollector::new(collision_send, contact_force_send);

        Self {
            collision_recv,
            body_set: RapierBodySet::default(),
            broad_phase: DefaultBroadPhase::new(),
            ccd_solver: CCDSolver::default(),
            collider_set: ColliderSet::default(),
            impulse_joint_set: ImpulseJointSet::default(),
            integration_options: IntegrationParameters::default(),
            island_manager: IslandManager::default(),
            multibody_joint_set: MultibodyJointSet::default(),
            narrow_phase: NarrowPhase::default(),
            pipeline: PhysicsPipeline::default(),
            event_handler,
            gravity: vector![0.0, 0.0, 0.0],
            entity_to_handlers: HashMap::new(),
        }
    }

    pub fn step(&mut self, dt: f32) -> Vec<CollisionEvent> {
        self.integration_options.dt = dt;

        let physics_hooks = ();

        self.pipeline.step(
            &self.gravity,
            &self.integration_options,
            &mut self.island_manager,
            &mut self.broad_phase,
            &mut self.narrow_phase,
            &mut self.body_set,
            &mut self.collider_set,
            &mut self.impulse_joint_set,
            &mut self.multibody_joint_set,
            &mut self.ccd_solver,
            None,
            &physics_hooks,
            &self.event_handler,
        );

        let mut collisions = vec![];

        while let Ok(collision_event) = self.collision_recv.try_recv() {
            // Handle the collision event.
            collisions.push(collision_event);
        }

        collisions
    }

    pub fn register(&mut self, body: &RigidBody) -> (RapierBodyHandle, ColliderHandle) {
        let Vec3(px, py, pz) = body.get_position();

        let rapier_body = RapierBodyBuilder::dynamic()
            .additional_mass(body.mass)
            .translation(vector![px, py, pz])
            .gravity_scale(0.0)
            // This Rapier body resolves entity overlap only. The separate
            // voxel body retains its full vertical motion and collision.
            .enabled_translations(true, !body.horizontal_repulsion, true)
            .lock_rotations()
            .build();
        let mut collider = ColliderBuilder::capsule_y(
            body.aabb.height() / 2.0,
            (body.aabb.width() / 2.0).min(body.aabb.depth() / 2.0),
        )
        .build();

        collider.set_active_events(ActiveEvents::COLLISION_EVENTS);

        let body_handle = self.body_set.insert(rapier_body);
        let collider_handle =
            self.collider_set
                .insert_with_parent(collider, body_handle.clone(), &mut self.body_set);

        (body_handle, collider_handle)
    }

    pub fn unregister(&mut self, body_handle: &RapierBodyHandle, collider_handle: &ColliderHandle) {
        self.collider_set.remove(
            collider_handle.to_owned(),
            &mut self.island_manager,
            &mut self.body_set,
            false,
        );
        self.body_set.remove(
            body_handle.to_owned(),
            &mut self.island_manager,
            &mut self.collider_set,
            &mut self.impulse_joint_set,
            &mut self.multibody_joint_set,
            true,
        );
    }

    pub fn get(&self, body_handle: &RapierBodyHandle) -> &RapierBody {
        &self.body_set[body_handle.to_owned()]
    }

    pub fn get_mut(&mut self, body_handle: &RapierBodyHandle) -> &mut RapierBody {
        &mut self.body_set[body_handle.to_owned()]
    }

    /// Turn a body's contact collider on or off without unregistering it. A
    /// disabled collider takes part in no contact this step — the body is
    /// neither shoved nor shoves — and re-enabling it is one flag, so a
    /// perched insect can sit out repulsion for the length of its perch and
    /// rejoin the moment it lifts off. No-op when already in that state.
    pub fn set_collider_enabled(&mut self, collider_handle: &ColliderHandle, enabled: bool) {
        if let Some(collider) = self.collider_set.get_mut(collider_handle.to_owned()) {
            if collider.is_enabled() != enabled {
                collider.set_enabled(enabled);
            }
        }
    }

    /// Teleport a body to `position`, at rest. A body that actually moves is
    /// woken: rapier sleeps a body held at rest, and wakes one for a move
    /// only once its collider already touches something, so a sleeping body
    /// moved into another and held there would never be pushed apart.
    pub fn move_rapier_body(&mut self, body_handle: &RapierBodyHandle, position: &Vec3<f32>) {
        let body = self.get_mut(body_handle);
        let &Vec3(px, py, pz) = position;
        let target = vector![px, py, pz];
        let is_moved = (body.translation() - target).norm_squared() > 1e-8;

        body.set_translation(target, is_moved);
        body.set_linvel(vector![0.0, 0.0, 0.0], false);
        body.set_angvel(vector![0.0, 0.0, 0.0], false);
        body.reset_forces(false);
        body.reset_torques(false);
    }

    /// Visit the world-space top of each solid volume overlapping a box,
    /// using the same turned shapes, barriers and reach as a moving body.
    pub fn visit_solid_tops(
        space: &dyn VoxelAccess,
        registry: &Registry,
        bounds: &AABB,
        mut visit: impl FnMut(f32),
    ) {
        visit_sweep_shapes(
            space,
            registry,
            bounds,
            &Vec3::default(),
            |pos, boxes, slabs| {
                for solid in boxes {
                    if solid.intersects(bounds) {
                        visit(solid.max_y);
                    }
                }
                for slab in slabs {
                    if slab.intersects_at(pos, bounds) {
                        visit(pos.1 as f32 + slab.max_y);
                    }
                }
            },
        );
    }

    /// Lift a body's box clear of any solid volumes it overlaps, once, on
    /// its first physics tick against ready terrain. Swept-AABB collision
    /// only stops a body entering a face from outside, so a body that starts
    /// overlapping a solid tunnels through it and rests buried one layer
    /// down. Spawn-time placement already lifts against loaded terrain, but
    /// revived entities are placed while their chunks are still generating —
    /// and a save written under older, smaller body dimensions can bake in a
    /// center that the current taller box overlaps the floor with. Running
    /// the same lift on the first ready tick makes dimension changes
    /// revive-safe.
    pub fn validate_placement(
        body: &mut RigidBody,
        space: &dyn VoxelAccess,
        registry: &Registry,
        config: &WorldConfig,
    ) {
        body.is_placement_validated = true;

        let mut test = body.aabb.clone();
        // The same seam epsilon the sweep leaves between a resting body and
        // the face it rests on.
        let seam = 1e-4_f32;
        let mut lifted = false;
        // Each pass lifts past at least one solid volume, so the world
        // height bounds the number of passes for any burial depth.
        let max_passes = config.max_height as usize;

        for _ in 0..max_passes {
            let mut highest_solid_top: Option<f32> = None;

            Self::visit_solid_tops(space, registry, &test, |top| {
                highest_solid_top = Some(highest_solid_top.map_or(top, |high| high.max(top)));
            });

            match highest_solid_top {
                None => break,
                Some(top) => {
                    test.translate(0.0, top + seam - test.min_y, 0.0);
                    lifted = true;
                }
            }
        }

        if lifted {
            body.aabb = test;
            body.velocity.set(0.0, 0.0, 0.0);
            body.mark_active();
        }
    }

    /// Keep a body inside a bounded world's horizontal extent
    /// (`min_chunk`..=`max_chunk`), as if the edge were a wall. Beyond the
    /// edge there is no terrain and no chunk that will ever be ready, so a
    /// body that crosses it is never integrated again: it hangs where it
    /// stopped for the life of the world. Returns whether the body was moved.
    pub fn keep_within_world(body: &mut RigidBody, config: &WorldConfig) -> bool {
        let chunk_size = config.chunk_size as f32;
        let min_x = config.min_chunk[0] as f32 * chunk_size;
        let min_z = config.min_chunk[1] as f32 * chunk_size;
        let max_x = (config.max_chunk[0] as f32 + 1.0) * chunk_size;
        let max_z = (config.max_chunk[1] as f32 + 1.0) * chunk_size;

        // How far one axis has to shift to sit inside `min..max`; a body
        // wider than the world is left alone.
        let shift = |lo: f32, hi: f32, min: f32, max: f32| {
            if hi - lo > max - min {
                0.0
            } else if lo < min {
                min - lo
            } else if hi > max {
                max - hi
            } else {
                0.0
            }
        };
        let dx = shift(body.aabb.min_x, body.aabb.max_x, min_x, max_x);
        let dz = shift(body.aabb.min_z, body.aabb.max_z, min_z, max_z);
        if dx == 0.0 && dz == 0.0 {
            return false;
        }

        body.aabb.translate(dx, 0.0, dz);
        // Motion into the wall ends at it; motion along it carries on.
        if dx * body.velocity.0 < 0.0 {
            body.velocity.0 = 0.0;
        }
        if dz * body.velocity.2 < 0.0 {
            body.velocity.2 = 0.0;
        }
        body.mark_active();
        true
    }

    pub fn iterate_body(
        body: &mut RigidBody,
        dt: f32,
        space: &dyn VoxelAccess,
        registry: &Registry,
        config: &WorldConfig,
    ) {
        if approx_equals(dt, 0.0) {
            return;
        }

        let gravity_mag_sq =
            config.gravity[0].powf(2.0) + config.gravity[1].powf(2.0) + config.gravity[2].powf(2.0);
        let no_gravity = approx_equals(0.0, gravity_mag_sq);

        // Reset the flags.
        body.collision = None;
        body.stepped = false;

        // One-shot contact response: taken now so it is consumed this tick
        // on every path (frozen, static, asleep, or integrated), exactly
        // like forces and impulses — a stale response can never survive to
        // a later impact.
        let contact_response = body.contact_response.take();

        // A frozen body is pinned in place: discard the tick's accumulated
        // forces and impulses (so nothing double-applies when it unfreezes)
        // and skip integration entirely. Velocity is deliberately preserved —
        // it is the captured motion state an unfreeze resumes from.
        if body.is_frozen {
            body.forces.set(0.0, 0.0, 0.0);
            body.impulses.set(0.0, 0.0, 0.0);
            return;
        }

        // treat bodies with <= 0 mass as static
        if body.mass <= 0.0 {
            body.velocity.set(0.0, 0.0, 0.0);
            body.forces.set(0.0, 0.0, 0.0);
            body.impulses.set(0.0, 0.0, 0.0);
            return;
        }

        // skip bodies if static or no velocity/forces/impulses
        let local_no_grav = no_gravity || approx_equals(body.gravity_multiplier, 0.0);
        let is_body_asleep =
            Physics::is_body_asleep(space, registry, config, body, dt, local_no_grav);
        if is_body_asleep {
            return;
        }
        body.sleep_frame_count -= 1;

        let old_resting = body.resting.clone();

        // Check if under water, if so apply buoyancy and drag forces
        Physics::apply_fluid_forces(space, registry, config, body);

        // Check if on climbable block
        Physics::apply_climbable_forces(space, registry, body);

        // semi-implicit Euler integration

        // a = f/m + gravity * gravity_multiplier
        // zero gravity when on climbable - controls handle vertical movement
        let effective_gravity_mult = if body.on_climbable {
            0.0
        } else {
            body.gravity_multiplier
        };
        let a = body
            .forces
            .scale(1.0 / body.mass)
            .scale_and_add(&Vec3::from(&config.gravity), effective_gravity_mult);

        // dv = i/m + a*dt
        // v1 = v0 + dv
        let dv = body.impulses.scale(1.0 / body.mass);
        let dv = dv.scale_and_add(&a, dt);
        body.velocity = body.velocity.add(&dv);

        // apply friction based on change in velocity this frame
        if !approx_equals(body.friction, 0.0) {
            Physics::apply_friction_by_axis(0, body, &dv);
            Physics::apply_friction_by_axis(1, body, &dv);
            Physics::apply_friction_by_axis(2, body, &dv);
        }

        // linear air or fluid friction - effectively v *= drag;
        // body settings override global settings
        let mut drag = if body.air_drag >= 0.0 {
            body.air_drag
        } else {
            config.air_drag
        };
        if body.in_fluid {
            drag = if body.fluid_drag >= 0.0 {
                body.fluid_drag
            } else {
                config.fluid_drag
            };
            drag *= 1.0 - (1.0 - body.ratio_in_fluid).powi(2);
        }
        let mult = (1.0 - (drag * dt) / body.mass).max(0.0);
        body.velocity = body.velocity.scale(mult);

        Physics::apply_prow_standoff(space, registry, body);

        // x1-x0 = v1*dt
        let dx = body.velocity.scale(dt);

        // clear forces and impulses for next timestep
        body.forces.set(0.0, 0.0, 0.0);
        body.impulses.set(0.0, 0.0, 0.0);

        // cache old position for use in autostepping
        let tmp_box = if body.auto_step {
            Some(body.aabb.clone())
        } else {
            None
        };

        // sweeps aabb along dx and accounts for collisions
        let mut slide = Physics::process_collisions(
            space,
            registry,
            &mut body.aabb,
            &dx,
            &mut body.resting,
            &body.velocity,
        );

        // if autostep, and on ground, run collisions again with stepped up aabb
        if body.auto_step {
            let mut tmp_box = tmp_box.unwrap();
            // `gravity_mag_sq` is already computed above for every tick
            // (the `no_gravity` check); passing it through costs nothing
            // extra here; the `.sqrt()` a hop needs is taken lazily, only
            // on the tick a hop actually launches.
            Physics::try_auto_stepping(
                space,
                registry,
                body,
                &mut tmp_box,
                &dx,
                gravity_mag_sq,
                drag / body.mass,
                dt,
                &mut slide,
            );
        }

        let mut impacts: Vec3<f32> = Vec3::default();

        // A tilted wall sets both horizontal signs but only cancels speed
        // into the wall. The impulse (including bounce) follows that normal.
        let old_normal = body.resting_normal;
        body.resting_normal = slide.as_ref().map(|s| s.normal);
        let changed_wall = match (old_normal, body.resting_normal) {
            (None, None) => false,
            (Some([x, z]), Some([nx, nz])) => x * nx + z * nz < 1. - 8. * f32::EPSILON,
            // A slide can end against an ordinary axis-aligned face.
            // Continuing into that same face is still one contact.
            (Some([x, z]), None) | (None, Some([x, z])) => x != 0. && z != 0.,
        };
        for i in 0..3 {
            if body.resting[i] != 0 {
                let after = slide.as_ref().map_or(0., |s| s.velocity[i]);
                // A new face is a new impact even when an earlier slanted
                // contact already set the same horizontal resting signs.
                if old_resting[i] != body.resting[i] || (i != 1 && changed_wall) {
                    impacts[i] = after - body.velocity[i];
                }
                body.velocity[i] = after;
            }
        }

        let mag = impacts.len();
        if mag > 0.001 {
            // epsilon
            // send collision event - allow player to optionally change
            // body's restitution depending on what terrain it hit
            // event argument is impulse J = m * dv
            impacts = impacts.scale(body.mass);
            body.collision = Some(impacts.clone().to_arr());

            // A gated contact response only modifies impacts at or below
            // its speed threshold (`mag` is the velocity change, i.e. the
            // impact speed); harder hits keep the body's own response.
            let response = contact_response
                .filter(|response| response.max_impact_speed.map_or(true, |gate| mag <= gate));

            // bounce depending on restitution and min_bounce_impulse; a
            // one-shot contact response overrides the body's restitution
            // for this hit.
            let restitution = response
                .as_ref()
                .map_or(body.restitution, |response| response.restitution);
            if restitution > 0.0 && mag > config.min_bounce_impulse {
                impacts = impacts.scale(restitution);
                body.apply_impulse(impacts.0, impacts.1, impacts.2);
            }

            // Only the tangential velocity remains after projection.
            if let Some(response) = response {
                let keep = (1.0 - response.tangential_damp).clamp(0.0, 1.0);
                for i in 0..3 {
                    body.velocity[i] *= keep;
                }
            }
        }

        // sleep check
        let vsq = body.velocity.len().powi(2);
        if vsq > 1e-5 {
            body.mark_active()
        }
    }

    /// Instantaneously displace a rigid body by `delta`, stopping at the first
    /// voxel AABB collision (full body sweep via [`sweep`]). Updates
    /// `body.resting` and removes velocity into contacted surfaces.
    ///
    /// Use this for AI lunges / dashes / forced moves that must not teleport
    /// through walls. Prefer it over `RigidBody::set_position` for any gameplay
    /// translation that should respect voxel collision. Normal locomotion still
    /// goes through [`Physics::iterate_body`] (forces / impulses / gravity).
    ///
    /// Returns the actual world-space displacement applied (may be shorter than
    /// `delta` when a wall was hit).
    pub fn displace_body(
        body: &mut RigidBody,
        delta: &Vec3<f32>,
        space: &dyn VoxelAccess,
        registry: &Registry,
    ) -> Vec3<f32> {
        let before = body.get_position();
        let mut resting = Vec3::default();
        let slide = Physics::process_collisions(
            space,
            registry,
            &mut body.aabb,
            delta,
            &mut resting,
            &body.velocity,
        );
        body.resting = resting;
        body.resting_normal = slide.as_ref().map(|s| s.normal);
        for i in 0..3 {
            if body.resting[i] != 0 {
                body.velocity[i] = slide.as_ref().map_or(0., |s| s.velocity[i]);
            }
        }
        body.mark_active();
        let after = body.get_position();
        Vec3(after.0 - before.0, after.1 - before.1, after.2 - before.2)
    }

    pub fn is_body_asleep(
        space: &dyn VoxelAccess,
        registry: &Registry,
        config: &WorldConfig,
        body: &mut RigidBody,
        dt: f32,
        no_gravity: bool,
    ) -> bool {
        if body.sleep_frame_count > 0 {
            return false;
        }

        // without gravity bodies stay asleep until a force/impulse wakes them up
        if no_gravity {
            return true;
        }

        // otherwise check body is resting against something
        // i.e. sweep along by distance d = 1/2 g*t^2
        // and check there's still collision
        let g_mult = 0.5 * dt * dt * body.gravity_multiplier;

        let sleep_vec = Vec3(
            config.gravity[0] * g_mult,
            config.gravity[1] * g_mult,
            config.gravity[2] * g_mult,
        );

        let mut is_resting = false;

        sweep(
            space,
            registry,
            &mut body.aabb,
            &sleep_vec,
            &mut |_, _, _, _, _| {
                is_resting = true;
                true
            },
            false,
            10,
        );

        is_resting
    }

    fn apply_fluid_forces(
        space: &dyn VoxelAccess,
        registry: &Registry,
        config: &WorldConfig,
        body: &mut RigidBody,
    ) {
        let aabb = &body.aabb;
        let center_x = ((aabb.min_x + aabb.max_x) / 2.0).floor() as i32;
        let center_z = ((aabb.min_z + aabb.max_z) / 2.0).floor() as i32;
        let y0 = (aabb.min_y + 0.01).floor() as i32;
        let y1 = aabb.max_y.floor() as i32;

        let test_fluid = |vx: i32, vy: i32, vz: i32| -> bool {
            if space.get_voxel_waterlogged(vx, vy, vz) {
                return true;
            }
            let id = space.get_voxel(vx, vy, vz);
            let block = registry.get_block_by_id(id);
            block.is_fluid
        };

        let y0 = if test_fluid(center_x, y0, center_z) {
            y0
        } else if y0 < y1 && test_fluid(center_x, y0 + 1, center_z) {
            y0 + 1
        } else {
            body.in_fluid = false;
            body.ratio_in_fluid = 0.0;
            return;
        };

        body.in_fluid = true;

        let mut submerged = 1;
        let mut cy = y0 + 1;

        while cy <= y1 && test_fluid(center_x, cy, center_z) {
            submerged += 1;
            cy += 1;
        }

        let fluid_level = y0 + submerged;
        let height_in_fluid = fluid_level as f32 - aabb.min_y;
        let mut ratio_in_fluid = height_in_fluid / (aabb.max_y - aabb.min_y);
        if ratio_in_fluid > 1.0 {
            ratio_in_fluid = 1.0;
        }

        body.ratio_in_fluid = ratio_in_fluid;

        let vol = aabb.width() * aabb.height() * aabb.depth();
        let displaced = vol * ratio_in_fluid;

        // buoyant force = -gravity * fluid_density * volume_displaced
        let scalar = config.fluid_density * displaced * body.gravity_multiplier;

        body.apply_force(
            -config.gravity[0] * scalar,
            -config.gravity[1] * scalar,
            -config.gravity[2] * scalar,
        );

        let fluid_id = space.get_voxel(center_x, y0, center_z);
        let fluid_block = registry.get_block_by_id(fluid_id);
        let fluid_flow_force = fluid_block.fluid_flow_force;

        if fluid_flow_force > 0.0 {
            let current_stage = space.get_voxel_stage(center_x, y0, center_z);
            let mut flow_dir_x = 0.0_f32;
            let mut flow_dir_z = 0.0_f32;

            let neighbors: [(i32, i32); 4] = [(1, 0), (-1, 0), (0, 1), (0, -1)];

            for (dx, dz) in neighbors {
                let nx = center_x + dx;
                let nz = center_z + dz;
                if test_fluid(nx, y0, nz) {
                    let neighbor_stage = space.get_voxel_stage(nx, y0, nz);
                    if neighbor_stage > current_stage {
                        flow_dir_x += dx as f32;
                        flow_dir_z += dz as f32;
                    }
                }
            }

            let flow_len = (flow_dir_x * flow_dir_x + flow_dir_z * flow_dir_z).sqrt();
            if flow_len > 0.0 {
                flow_dir_x /= flow_len;
                flow_dir_z /= flow_len;
                let effective_ratio = ratio_in_fluid.max(0.3);
                let force_mag = fluid_flow_force * effective_ratio;
                body.apply_force(flow_dir_x * force_mag, 0.0, flow_dir_z * force_mag);
            }
        }
    }

    fn apply_climbable_forces(space: &dyn VoxelAccess, registry: &Registry, body: &mut RigidBody) {
        let aabb = &body.aabb;
        let min_vx = aabb.min_x.floor() as i32;
        let max_vx = aabb.max_x.floor() as i32;
        let min_vy = aabb.min_y.floor() as i32;
        let max_vy = aabb.max_y.floor() as i32;
        let min_vz = aabb.min_z.floor() as i32;
        let max_vz = aabb.max_z.floor() as i32;

        let mut intersects_climbable = false;

        'outer: for vx in min_vx..=max_vx {
            for vy in min_vy..=max_vy {
                for vz in min_vz..=max_vz {
                    let id = space.get_voxel(vx, vy, vz);
                    let block = registry.get_block_by_id(id);

                    if !block.is_climbable {
                        continue;
                    }

                    let rotation: BlockRotation =
                        block.rotation_of(space.get_raw_voxel(vx, vy, vz));
                    for block_aabb in &block.aabbs {
                        let mut rotated = rotation.rotate_aabb(block_aabb, true, false);
                        rotated.translate(vx as f32, vy as f32, vz as f32);
                        if aabb.intersects(&rotated) {
                            intersects_climbable = true;
                            break 'outer;
                        }
                    }
                }
            }
        }

        body.on_climbable = intersects_climbable;
    }

    /// The speed governor for bodies with a declared prow (see
    /// [`RigidBody::prow_clearance`]). One ray from the body's center along
    /// its horizontal velocity, against the same AABBs the sweep collides
    /// with (`trace_solids`): a face ahead sheds horizontal speed as the
    /// prow closes on it, reaching a dead stop exactly when the prow
    /// touches the face. A grazing course hits far along the ray (or not
    /// at all) and keeps its speed, so cruising parallel to a wall — or
    /// through the open water beside a waterlogged housing — stays free;
    /// only motion that would carry the prow into the obstacle is shed.
    ///
    /// The zero sits at the prow's reach, not at the body's center, and
    /// releases quadratically over one further prow-length of approach: a
    /// brake that only completes at the center lets a patient drive creep
    /// the snout asymptotically through the pane, shedding a fraction of an
    /// ever-smaller speed each tick while the nose sits in the glass.
    ///
    /// Horizontal only: vertical motion belongs to gravity, buoyancy, and
    /// the ground-contact rules, and shedding it here would fight all
    /// three.
    fn apply_prow_standoff(space: &dyn VoxelAccess, registry: &Registry, body: &mut RigidBody) {
        let prow = body.prow_clearance;
        if prow <= 0.0 {
            return;
        }

        let vx = body.velocity.0;
        let vz = body.velocity.2;
        let speed = (vx * vx + vz * vz).sqrt();
        if approx_equals(speed, 0.0) {
            return;
        }

        let position = body.get_position();
        let direction = Vec3(vx / speed, 0.0, vz / speed);

        let Some(dist) = trace_solids(space, registry, &position, &direction, prow * 2.0) else {
            return;
        };

        let release = ((dist - prow) / prow).clamp(0.0, 1.0);
        let keep = release * release;
        body.velocity.0 *= keep;
        body.velocity.2 *= keep;
    }

    fn apply_friction_by_axis(axis: usize, body: &mut RigidBody, dvel: &Vec3<f32>) {
        let fluid_friction_mult = if body.in_fluid { 0.1 } else { 1.0 };
        if axis != 1 {
            if let Some([nx, nz]) = body.resting_normal {
                // Apply wall friction once, only to horizontal tangent
                // speed. The normal force cannot consume a jump.
                let pressure = -(nx * dvel.0 + nz * dvel.2);
                if axis == 0 && pressure > 0. {
                    let max = (body.friction * fluid_friction_mult * pressure).abs();
                    let tangent = nx * body.velocity.2 - nz * body.velocity.0;
                    let drop = tangent.clamp(-max, max);
                    body.velocity.0 += nz * drop;
                    body.velocity.2 -= nx * drop;
                }
                return;
            }
        }
        // friction applies only if moving into a touched surface
        let rest_dir = body.resting[axis];
        let v_normal = dvel[axis];
        if rest_dir == 0 || rest_dir as f32 * v_normal <= 0.0 {
            return;
        }

        // current vel lateral to friction axis
        let mut lateral_vel = body.velocity.clone();
        lateral_vel[axis] = 0.0;
        let v_curr = lateral_vel.len();
        if approx_equals(v_curr, 0.0) {
            return;
        }

        // treat current change in velocity as the result of a pseudoforce
        //        Fpseudo = m*dv/dt
        // Base friction force on normal component of the pseudoforce
        //        Ff = u * Fnormal
        //        Ff = u * m * dvnormal / dt
        // change in velocity due to friction force
        //        dvF = dt * Ff / m
        //            = dt * (u * m * dvnormal / dt) / m
        //            = u * dvnormal
        // reduce friction when in fluid to allow water current to push
        let dv_max = (body.friction * fluid_friction_mult * v_normal).abs();

        // decrease lateral vel by dv_max (or clamp to zero)
        let scalar = if v_curr > dv_max {
            (v_curr - dv_max) / v_curr
        } else {
            0.0
        };

        // For horizontal wall collisions (X or Z axis), only apply friction to horizontal movement
        // Don't reduce Y velocity when sliding against walls - this allows proper jumping
        if axis == 0 {
            // X collision: only reduce Z velocity, not Y
            body.velocity[2] *= scalar;
        } else if axis == 2 {
            // Z collision: only reduce X velocity, not Y
            body.velocity[0] *= scalar;
        } else {
            // Y collision (floor/ceiling): reduce both X and Z
            body.velocity[0] *= scalar;
            body.velocity[2] *= scalar;
        }
    }

    fn process_collisions(
        space: &dyn VoxelAccess,
        registry: &Registry,
        aabb: &mut AABB,
        delta: &Vec3<f32>,
        resting: &mut Vec3<i32>,
        velocity: &Vec3<f32>,
    ) -> Option<Slide> {
        resting.set(0, 0, 0);
        // The intended displacement may differ from velocity (e.g. a
        // forced move). Project each through the same sequence of contacts.
        let mut projected = Vec3(velocity.0, 0., velocity.2);
        let mut angled = false;
        let mut previous = [0., 0.];
        let mut earlier = [0., 0.];
        sweep_normals(
            space,
            registry,
            aabb,
            delta,
            &mut |_, axis, normal, vec, _| {
                let [nx, _, nz] = normal;
                // In an acute corner the two planes keep projecting motion
                // back into each other. Only lock when we actually return
                // to the first face: a finite piece may have ended already.
                // Leave the vertical sweep free to fall, climb or jump.
                if axis != 1 {
                    if nx * earlier[0] + nz * earlier[1] > 1. - 8. * f32::EPSILON
                        && nx * previous[0] + nz * previous[1] < 0.
                    {
                        vec[0] = 0.;
                        vec[2] = 0.;
                        projected.0 = 0.;
                        projected.2 = 0.;
                        return false;
                    }
                    earlier = previous;
                    previous = [nx, nz];
                }
                if nx != 0. && nz != 0. {
                    angled = true;
                    resting[0] = -nx.signum() as i32;
                    resting[2] = -nz.signum() as i32;
                    let project = |x: f32, z: f32| {
                        let into = (nx * x + nz * z).min(0.) / (nx * nx + nz * nz);
                        (x - nx * into, z - nz * into)
                    };
                    (vec[0], vec[2]) = project(vec[0], vec[2]);
                    (projected.0, projected.2) = project(projected.0, projected.2);
                } else {
                    resting[axis] = -normal[axis].signum() as i32;
                    vec[axis] = 0.;
                    projected[axis] = 0.;
                }
                false
            },
            true,
            10,
        );
        angled.then_some(Slide {
            velocity: projected,
            normal: previous,
        })
    }

    fn try_auto_stepping(
        space: &dyn VoxelAccess,
        registry: &Registry,
        body: &mut RigidBody,
        old_aabb: &mut AABB,
        dx: &Vec3<f32>,
        gravity_mag_sq: f32,
        drag_per_second: f32,
        dt: f32,
        slide: &mut Option<Slide>,
    ) {
        // Grounded and swimming bodies step; an airborne one does not (see
        // below), so a climb is always an arc the body flies itself.

        // A body already rising under its own velocity — mid-arc from a
        // ledge hop launched below, or any other upward jump — is left
        // alone. Gravity-driven integration is already carrying it up;
        // running the trial below again here would either relaunch a
        // second hop mid-air, or, once it has risen enough to have
        // headroom, instant-teleport the rest of the climb — quietly
        // reintroducing the very teleport the hop exists to avoid.
        if body.velocity[1] > 1e-4 {
            return;
        }

        // direction movement was blocked before trying a step
        let x_blocked = body.resting[0] != 0;
        let z_blocked = body.resting[2] != 0;
        if !(x_blocked || z_blocked) {
            return;
        }

        // continue auto-stepping only if headed sufficiently into obstruction
        let ratio = (dx[0] / dx[2]).abs();
        let cutoff = 4.0;
        if !x_blocked && ratio > cutoff || !z_blocked && ratio < 1.0 / cutoff {
            return;
        }

        // original target position before being obstructed
        let target_pos = [
            old_aabb.min_x + dx.0,
            old_aabb.min_y + dx.1,
            old_aabb.min_z + dx.2,
        ];

        // All trial sweeps run on `old_aabb` (a scratch copy); `body.aabb`
        // stays at its post-collision position unless the step commits.

        // move towards the target until the first x/z collision, keeping the
        // top of the box actually hit so the step rises to it rather than to
        // the tallest box sharing its voxel (a low stile or slab beside a
        // tall post of the same block must still be steppable).
        let mut obstruction_top = f32::NEG_INFINITY;
        sweep(
            space,
            registry,
            old_aabb,
            dx,
            &mut |_, axis, _, vec, top| {
                if axis == 1 {
                    vec[axis] = 0.0;
                    return false;
                }
                obstruction_top = top;
                true
            },
            true,
            10,
        );

        // Nothing on the horizontal axes to step onto (the block came from a
        // probe the re-sweep cannot see): leave the body where it is.
        if !obstruction_top.is_finite() {
            return;
        }

        let y = old_aabb.min_y;
        // The epsilon lifts the body a hair over the step's top plane so the
        // slide-over below does not graze it as a collision.
        let y_dist = obstruction_top - y + 1e-3;
        // The obstruction stands at or below the feet (its top reaches no
        // higher than where the body already is): there is nothing to climb.
        if y_dist <= 1e-3 {
            return;
        }
        let up_vec = Vec3(0.0, y_dist, 0.0);
        let mut is_blocked_above = false;

        sweep(
            space,
            registry,
            old_aabb,
            &up_vec,
            &mut |_, _, _, _, _| {
                is_blocked_above = true;
                true
            },
            true,
            10,
        );

        if is_blocked_above {
            return;
        }

        // now move in x/z however far was left over before hitting the obstruction
        let mut leftover = Vec3(
            target_pos[0] - old_aabb.min_x,
            target_pos[1] - old_aabb.min_y,
            target_pos[2] - old_aabb.min_z,
        );
        leftover[1] = 0.0;
        let mut tmp_resting = Vec3::default();
        let step_slide = Physics::process_collisions(
            space,
            registry,
            old_aabb,
            &leftover,
            &mut tmp_resting,
            &body.velocity,
        );

        // bail unless the step made it past the obstruction on a blocked axis,
        // so a failed trial cannot lift the body straight up against a wall
        let is_x_moved = x_blocked && !approx_equals(old_aabb.min_x, body.aabb.min_x);
        let is_z_moved = z_blocked && !approx_equals(old_aabb.min_z, body.aabb.min_z);
        if !is_x_moved && !is_z_moved {
            return;
        }

        // stepping must end at or above the current position
        if old_aabb.min_y < body.aabb.min_y {
            return;
        }

        // Engine-generic hop: a grounded body under real gravity is launched
        // upward instead of having its AABB teleported onto the ledge in one
        // tick. `v = sqrt(2*g*h)` (plus a small margin) is exactly the
        // takeoff speed a projectile needs to rise `h` blocks against
        // gravity `g`, so normal gravity-driven integration carries the body
        // up and over across several ticks — an actual jump arc, not a lift.
        // Horizontal resting is cleared from the trial sweep above (like the
        // instant step does) so the body's horizontal intent survives the
        // tick instead of stopping dead against the ledge face.
        //
        // A swimmer pressed against a bank gets the same arc. Only a
        // zero-gravity world keeps the instant step, and so does a
        // ceiling-limited step too tight to bother hopping (`step_height`
        // collapses to ~0 once `old_aabb`'s trial sweep above already found
        // the headroom).
        let step_height = old_aabb.min_y - body.aabb.min_y;
        let grounded = body.resting[1] < 0;
        let hop_mode = perf_toggle(PerfToggle::LedgeHopStep);
        // An airborne body out of the water never steps: the trial above
        // targets the obstruction's top over its current feet, so a body
        // that jumped ~1.3 blocks and pressed into a two-high wall was
        // teleported the rest of the way onto it — a snap that read as a
        // two-block jump. A walker in the air climbs only what its own
        // jump carries it over; a swimmer gets the same arc as the ground.
        if hop_mode && !grounded && !body.in_fluid && step_height > 1e-4 && gravity_mag_sq > 1e-4 {
            return;
        }
        *slide = step_slide;
        if (grounded || body.in_fluid) && step_height > 1e-4 && gravity_mag_sq > 1e-4 && hop_mode {
            const HOP_HEIGHT_MARGIN: f32 = 0.1;
            let gravity_mag = gravity_mag_sq.sqrt();
            body.velocity[1] = hop_launch_speed(
                step_height + HOP_HEIGHT_MARGIN,
                gravity_mag,
                drag_per_second,
                dt,
            );
            body.resting[0] = tmp_resting[0];
            body.resting[1] = 0;
            body.resting[2] = tmp_resting[2];
            body.stepped = true;
            return;
        }

        // done, old_aabb is now at the target auto-stepped position
        body.aabb.copy(old_aabb);
        body.resting[0] = tmp_resting[0];
        body.resting[2] = tmp_resting[2];
        body.stepped = true;
    }
}

/// Takeoff speed that lifts a body `apex` blocks under `gravity` and the
/// linear drag it is in, integrated the way `iterate_body` steps it. Without
/// drag it is `sqrt(2*g*h)`; in water that same launch falls a quarter
/// short, and a wader bobbed under the bank lip forever.
fn hop_launch_speed(apex: f32, gravity: f32, drag_per_second: f32, dt: f32) -> f32 {
    let free = (2.0 * gravity * apex).sqrt();
    let dt = dt.clamp(1.0 / 240.0, 0.05);
    let keep = (1.0 - drag_per_second * dt).max(0.0);
    if drag_per_second <= 1e-4 || keep <= 0.0 {
        return free;
    }
    let apex_of = |v0: f32| {
        let (mut v, mut y) = (v0, 0.0);
        for _ in 0..1000 {
            v = (v - gravity * dt) * keep;
            if v <= 0.0 {
                break;
            }
            y += v * dt;
        }
        y
    };
    let (mut lo, mut hi) = (free, free * 4.0);
    if apex_of(hi) < apex {
        return hi;
    }
    for _ in 0..24 {
        let mid = 0.5 * (lo + hi);
        if apex_of(mid) < apex {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    hi
}

/// Serializes the tests that flip the process-wide
/// `PerfToggle::LedgeHopStep`: `cargo test` runs test functions in parallel,
/// and one test's toggle flipped mid-run made another flaky.
#[cfg(test)]
static LEDGE_HOP_TOGGLE: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(test)]
fn hold_ledge_hop_toggle() -> std::sync::MutexGuard<'static, ()> {
    LEDGE_HOP_TOGGLE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod world_edge_tests {
    use super::*;

    /// A world of chunks -2..=2, 16 blocks each: x and z run -32..48.
    fn bounded() -> WorldConfig {
        WorldConfig::new()
            .min_chunk([-2, -2])
            .max_chunk([2, 2])
            .build()
    }

    fn body_at(x: f32, z: f32) -> RigidBody {
        let aabb = AABB::new().scale_x(2.0).scale_y(1.0).scale_z(2.0).build();
        let mut body = RigidBody::new(&aabb).build();
        body.set_position(x, 5.0, z);
        body
    }

    #[test]
    fn a_body_inside_the_world_is_left_alone() {
        let config = bounded();
        let mut body = body_at(-30.0, 46.0);
        body.velocity.set(-3.0, 0.0, 3.0);
        let before = body.get_position();

        assert!(!Physics::keep_within_world(&mut body, &config));
        assert_eq!(body.get_position(), before);
        assert_eq!(body.velocity, Vec3(-3.0, 0.0, 3.0));
    }

    #[test]
    fn a_body_past_the_edge_is_stood_whole_inside_it() {
        let config = bounded();
        let mut body = body_at(-35.0, 60.0);
        let y = body.get_position().1;

        assert!(Physics::keep_within_world(&mut body, &config));
        assert_eq!(body.aabb.min_x, -32.0);
        assert_eq!(body.aabb.max_z, 48.0);
        assert_eq!(body.get_position().1, y, "the edge never lifts or drops a body");
        assert!(!Physics::keep_within_world(&mut body, &config), "once is enough");
    }

    #[test]
    fn motion_into_the_edge_stops_and_motion_along_it_carries_on() {
        let config = bounded();
        let mut body = body_at(-32.5, 0.0);
        body.velocity.set(-4.0, 1.0, 2.0);

        assert!(Physics::keep_within_world(&mut body, &config));
        assert_eq!(body.velocity, Vec3(0.0, 1.0, 2.0));
    }

    #[test]
    fn a_world_with_no_edge_holds_nothing_back() {
        let config = WorldConfig::new().build();
        let mut body = body_at(-4.0e6, 9.0e6);

        assert!(!Physics::keep_within_world(&mut body, &config));
    }
}

#[cfg(test)]
mod sleeping_tests {
    use super::*;

    #[test]
    fn a_body_moved_into_another_is_pushed_apart_after_both_fell_asleep() {
        let mut physics = Physics::new();
        let aabb = AABB::new().scale_x(0.8).scale_y(1.8).scale_z(0.8).build();
        let mut walker = RigidBody::new(&aabb).build();
        walker.set_position(0.0, 1.0, 0.0);
        let mut post = RigidBody::new(&aabb).build();
        post.set_position(5.0, 1.0, 0.0);
        let (walker, _) = physics.register(&walker);
        let (post, _) = physics.register(&post);

        // Teleported in place tick after tick, at rest, as the physics
        // system moves every interactor: rapier puts both to sleep.
        for _ in 0..300 {
            physics.move_rapier_body(&walker, &Vec3(0.0, 1.0, 0.0));
            physics.move_rapier_body(&post, &Vec3(5.0, 1.0, 0.0));
            physics.step(1.0 / 60.0);
        }
        assert!(physics.get(&walker).is_sleeping());
        assert!(physics.get(&post).is_sleeping());

        // One move into the post, then held there tick after tick. Rapier
        // wakes a body for a move only once its collider already touches
        // something, so unless the move itself wakes it, nothing ever does.
        let into = Vec3(4.7, 1.0, 0.0);
        let mut pushed = 0.0f32;
        for _ in 0..30 {
            physics.move_rapier_body(&walker, &into);
            physics.move_rapier_body(&post, &Vec3(5.0, 1.0, 0.0));
            physics.step(1.0 / 60.0);
            pushed = pushed.max((physics.get(&walker).translation().x - into.0).abs());
        }

        assert!(
            pushed > 1e-4,
            "the overlap the move made must be pushed apart, the walker never left {}",
            into.0
        );
    }

    #[test]
    fn a_body_teleported_where_it_already_is_stays_asleep() {
        let mut physics = Physics::new();
        let aabb = AABB::new().scale_x(0.8).scale_y(1.8).scale_z(0.8).build();
        let mut walker = RigidBody::new(&aabb).build();
        walker.set_position(0.0, 1.0, 0.0);
        let (walker, _) = physics.register(&walker);

        for _ in 0..300 {
            physics.move_rapier_body(&walker, &Vec3(0.0, 1.0, 0.0));
            physics.step(1.0 / 60.0);
        }

        assert!(physics.get(&walker).is_sleeping());
    }
}

#[cfg(test)]
mod displace_body_tests {
    use super::*;
    use crate::{Block, Chunk, ChunkOptions, Registry};

    fn solid_floor_chunk(floor_y: i32) -> (Chunk, Registry) {
        let mut registry = Registry::new();
        registry.register_block(&Block::new("Stone").id(5).build());
        let opts = ChunkOptions {
            size: 16,
            max_height: 64,
            sub_chunks: 4,
        };
        let mut chunk = Chunk::new("displace", 0, 0, &opts);
        for x in 0..16 {
            for z in 0..16 {
                chunk.set_voxel(x, floor_y, z, 5);
            }
        }
        // Vertical wall at x=12, y=floor+1..floor+3
        for y in (floor_y + 1)..=(floor_y + 3) {
            for z in 0..16 {
                chunk.set_voxel(12, y, z, 5);
            }
        }
        (chunk, registry)
    }

    #[test]
    fn displace_body_stops_before_voxel_wall() {
        let floor_y = 10;
        let (chunk, registry) = solid_floor_chunk(floor_y);
        let aabb = AABB::new().scale_x(0.7).scale_y(1.0).scale_z(0.7).build();
        let mut body = RigidBody::new(&aabb).build();
        // Hover clear of the floor slab so only the vertical wall can stop us.
        // Wall occupies voxel x=12 → solid AABB [12,13); half-width 0.35 →
        // center must stay < 12.0 - 0.35 = 11.65.
        body.set_position(8.5, floor_y as f32 + 2.5, 8.5);

        let moved = Physics::displace_body(&mut body, &Vec3(6.0, 0.0, 0.0), &chunk, &registry);
        let pos = body.get_position();
        assert!(
            moved.0 > 1.0,
            "should move toward the wall, moved={moved:?}"
        );
        assert!(
            moved.0 < 6.0 - 0.01,
            "must not complete full 6u teleport through wall, moved={moved:?}"
        );
        assert!(
            pos.0 < 12.0 - 0.3,
            "body center must stay west of wall face, pos={pos:?}"
        );
        assert_eq!(body.resting[0], 1, "should rest against +X wall");
    }

    #[test]
    fn displace_body_open_air_applies_full_delta() {
        let floor_y = 10;
        let (chunk, registry) = solid_floor_chunk(floor_y);
        let aabb = AABB::new().scale_x(0.5).scale_y(0.8).scale_z(0.5).build();
        let mut body = RigidBody::new(&aabb).build();
        body.set_position(4.0, floor_y as f32 + 2.5, 4.0);

        let moved = Physics::displace_body(&mut body, &Vec3(1.5, 0.0, 0.0), &chunk, &registry);
        assert!(
            (moved.0 - 1.5).abs() < 0.02,
            "open path should apply full delta, moved={moved:?}"
        );
        assert_eq!(body.resting[0], 0);
    }
}

#[cfg(test)]
mod prow_standoff_tests {
    use super::*;
    use crate::{Block, Chunk, ChunkOptions, Registry};

    // A wall column at x=12 (y 11..=13, all z), nothing else solid at body
    // height — the same shape displace_body_tests build, minus the floor so
    // only the wall can influence the probe.
    fn walled_chunk() -> (Chunk, Registry) {
        let mut registry = Registry::new();
        registry.register_block(&Block::new("Stone").id(5).build());
        let opts = ChunkOptions {
            size: 16,
            max_height: 64,
            sub_chunks: 4,
        };
        let mut chunk = Chunk::new("prow", 0, 0, &opts);
        for y in 11..=13 {
            for z in 0..16 {
                chunk.set_voxel(12, y, z, 5);
            }
        }
        (chunk, registry)
    }

    fn prow_body(prow: f32, x: f32, velocity: Vec3<f32>) -> RigidBody {
        let aabb = AABB::new().scale_x(0.5).scale_y(0.5).scale_z(0.5).build();
        let mut body = RigidBody::new(&aabb).prow_clearance(prow).build();
        body.set_position(x, 12.5, 8.0);
        body.velocity = velocity;
        body
    }

    #[test]
    fn prow_inside_reach_stops_dead() {
        // Wall face plane at x=12; center at 10.5 puts the ray hit 1.5 away,
        // inside the 2.0 prow. The zero must sit here, at the prow's reach:
        // a brake that only completes at the center lets a patient drive
        // creep the snout through the pane.
        let (chunk, registry) = walled_chunk();
        let mut body = prow_body(2.0, 10.5, Vec3(1.0, 0.0, 0.0));
        Physics::apply_prow_standoff(&chunk, &registry, &mut body);
        assert_eq!(
            body.velocity.0, 0.0,
            "speed toward a face already inside the prow's reach must be fully shed"
        );
    }

    #[test]
    fn prow_in_release_band_sheds_quadratically() {
        // Center at 9.0: the hit is 3.0 out, halfway through the release
        // band (prow 2.0 .. 2x prow 4.0), so keep = 0.5^2.
        let (chunk, registry) = walled_chunk();
        let mut body = prow_body(2.0, 9.0, Vec3(1.0, 0.0, 0.0));
        Physics::apply_prow_standoff(&chunk, &registry, &mut body);
        assert!(
            (body.velocity.0 - 0.25).abs() < 1e-4,
            "halfway through the release band keeps 25% of speed, kept={}",
            body.velocity.0
        );
    }

    #[test]
    fn prow_ignores_walls_beyond_release_band_and_parallel_courses() {
        let (chunk, registry) = walled_chunk();

        // 7.0 blocks out is past the 4.0 trace: full speed.
        let mut far = prow_body(2.0, 5.0, Vec3(1.0, 0.0, 0.0));
        Physics::apply_prow_standoff(&chunk, &registry, &mut far);
        assert_eq!(
            far.velocity.0, 1.0,
            "a face beyond the release band is ignored"
        );

        // Cruising parallel to the wall, one block off it: the ray along
        // velocity never meets the wall, so the flank pass stays free.
        let mut parallel = prow_body(2.0, 10.5, Vec3(0.0, 0.0, 1.0));
        Physics::apply_prow_standoff(&chunk, &registry, &mut parallel);
        assert_eq!(
            parallel.velocity.2, 1.0,
            "parallel cruising beside a wall must not be braked"
        );

        // No declared prow opts out entirely.
        let mut plain = prow_body(0.0, 10.5, Vec3(1.0, 0.0, 0.0));
        Physics::apply_prow_standoff(&chunk, &registry, &mut plain);
        assert_eq!(plain.velocity.0, 1.0, "prow_clearance 0 is a no-op");
    }
}

#[cfg(test)]
mod contact_response_tests {
    use super::*;
    use crate::{Block, Chunk, ChunkOptions, Registry, WorldConfig};

    // A flat stone floor at y=10; everything above is open air.
    fn floored_chunk() -> (Chunk, Registry) {
        let mut registry = Registry::new();
        registry.register_block(&Block::new("Stone").id(5).build());
        let opts = ChunkOptions {
            size: 16,
            max_height: 64,
            sub_chunks: 4,
        };
        let mut chunk = Chunk::new("contact", 0, 0, &opts);
        for x in 0..16 {
            for z in 0..16 {
                chunk.set_voxel(x, 10, z, 5);
            }
        }
        (chunk, registry)
    }

    // A lively ball dropped from above the floor, frictionless so the
    // tangential axis isolates the response's damp from contact friction.
    fn bouncy_ball(horizontal_speed: f32) -> RigidBody {
        let aabb = AABB::new().scale_x(0.5).scale_y(0.5).scale_z(0.5).build();
        let mut body = RigidBody::new(&aabb)
            .restitution(0.72)
            .friction(0.0)
            .build();
        body.air_drag = 0.0;
        body.set_position(8.0, 14.0, 8.0);
        body.velocity = Vec3(horizontal_speed, 0.0, 0.0);
        body
    }

    // Re-sets the response every tick (exactly how a game system uses the
    // one-shot) and integrates until the floor impact lands.
    fn step_to_impact(
        body: &mut RigidBody,
        chunk: &Chunk,
        registry: &Registry,
        config: &WorldConfig,
        response: Option<&ContactResponse>,
    ) {
        for _ in 0..600 {
            if let Some(response) = response {
                body.set_contact_response(response.clone());
            }
            Physics::iterate_body(body, 1.0 / 60.0, chunk, registry, config);
            if body.collision.is_some() {
                return;
            }
        }
        panic!("ball never hit the floor");
    }

    #[test]
    fn response_deadens_bounce_and_damps_tangential_velocity() {
        let (chunk, registry) = floored_chunk();
        let config = WorldConfig::new().build();

        let mut plain = bouncy_ball(3.0);
        step_to_impact(&mut plain, &chunk, &registry, &config, None);
        let plain_bounce = plain.impulses.1;
        assert!(
            plain_bounce > 1.0,
            "a lively ball must carry a pending bounce impulse, got {plain_bounce}"
        );
        assert!(
            plain.velocity.0 > 2.5,
            "without a response the frictionless slide keeps its speed, got {}",
            plain.velocity.0
        );

        let response = ContactResponse {
            restitution: 0.05,
            tangential_damp: 1.0,
            max_impact_speed: None,
        };
        let mut soft = bouncy_ball(3.0);
        step_to_impact(&mut soft, &chunk, &registry, &config, Some(&response));
        assert!(
            soft.impulses.1 < plain_bounce * 0.15,
            "the response's restitution must replace the body's for this hit: soft {} vs plain {plain_bounce}",
            soft.impulses.1
        );
        assert!(
            soft.velocity.0.abs() < 1e-4,
            "full tangential damp stops the slide dead, got {}",
            soft.velocity.0
        );
    }

    #[test]
    fn speed_gate_passes_hard_impacts_through() {
        let (chunk, registry) = floored_chunk();
        let config = WorldConfig::new().build();

        // The drop lands well above 0.5 blocks/s, so the gated response
        // must not touch the impact at all.
        let response = ContactResponse {
            restitution: 0.0,
            tangential_damp: 1.0,
            max_impact_speed: Some(0.5),
        };
        let mut gated = bouncy_ball(3.0);
        step_to_impact(&mut gated, &chunk, &registry, &config, Some(&response));
        assert!(
            gated.impulses.1 > 1.0,
            "an impact above the gate keeps the body's own bounce, got {}",
            gated.impulses.1
        );
        assert!(
            gated.velocity.0 > 2.5,
            "an impact above the gate keeps its slide, got {}",
            gated.velocity.0
        );
    }

    #[test]
    fn response_is_consumed_every_tick_even_without_contact() {
        let (chunk, registry) = floored_chunk();
        let config = WorldConfig::new().build();

        let mut body = bouncy_ball(0.0);
        body.set_contact_response(ContactResponse {
            restitution: 0.0,
            tangential_damp: 1.0,
            max_impact_speed: None,
        });
        // One mid-air tick: no contact happens, the response must be gone.
        Physics::iterate_body(&mut body, 1.0 / 60.0, &chunk, &registry, &config);
        assert!(body.collision.is_none(), "the first tick is still airborne");
        assert!(
            body.contact_response.is_none(),
            "a contact response is one-shot: consumed whether or not a contact happened"
        );
    }
}

#[cfg(test)]
mod ledge_hop_tests {
    use super::*;
    use crate::{set_perf_toggle, Block, Chunk, ChunkOptions, Registry, WorldConfig};

    // A 1-block ledge: a stone floor at floor_y everywhere, plus an extra
    // layer at floor_y + 1 for x >= 12 — the walkable surface steps from
    // floor_y + 1 (west) to floor_y + 2 (east), the auto-step's one-block
    // case. Open air above, so headroom is never the limiting factor.
    fn ledge_chunk(floor_y: i32) -> (Chunk, Registry) {
        let mut registry = Registry::new();
        registry.register_block(&Block::new("Stone").id(5).build());
        let opts = ChunkOptions {
            size: 16,
            max_height: 64,
            sub_chunks: 4,
        };
        let mut chunk = Chunk::new("ledge", 0, 0, &opts);
        for x in 0..16 {
            for z in 0..16 {
                chunk.set_voxel(x, floor_y, z, 5);
                if x >= 12 {
                    chunk.set_voxel(x, floor_y + 1, z, 5);
                }
            }
        }
        (chunk, registry)
    }

    // Standing on the lower floor, a bit west of the ledge face at x=12,
    // driven east — auto-stepping on, frictionless so the horizontal drive
    // below is the only thing setting velocity.x.
    fn walking_body(floor_y: i32) -> RigidBody {
        let aabb = AABB::new().scale_x(0.6).scale_y(1.8).scale_z(0.6).build();
        let mut body = RigidBody::new(&aabb).auto_step(true).friction(0.0).build();
        body.air_drag = 0.0;
        body.set_position(11.0, floor_y as f32 + 1.0 + 0.9, 8.5);
        body.velocity = Vec3(2.0, 0.0, 0.0);
        body
    }

    // `PerfToggle::LedgeHopStep` is a process-wide atomic shared by every
    // test in this binary, and `cargo test` runs test *functions* in
    // parallel by default. Both halves of the A/B live in one test function,
    // and every test that flips the toggle holds `LEDGE_HOP_TOGGLE` (the
    // auto-step test sets it off while it runs).
    #[test]
    fn ledge_hop_toggle_changes_the_climb_from_a_hop_to_an_instant_step() {
        let _toggle = super::hold_ledge_hop_toggle();
        let floor_y = 10;
        let config = WorldConfig::new().build();

        // Hop mode (default: on) rises gradually and ends on top.
        {
            let (chunk, registry) = ledge_chunk(floor_y);
            let mut body = walking_body(floor_y);

            let mut stepped_tick_lift: Option<f32> = None;
            let mut landed = false;
            for _ in 0..300 {
                // A driven creature reapplies its forward intent every tick,
                // exactly like a brain holding `running = true`.
                body.velocity.0 = 2.0;
                let y_before = body.aabb.min_y;
                Physics::iterate_body(&mut body, 1.0 / 60.0, &chunk, &registry, &config);
                if body.stepped && stepped_tick_lift.is_none() {
                    stepped_tick_lift = Some(body.aabb.min_y - y_before);
                }
                if body.at_rest_y() < 0 && body.aabb.min_y > floor_y as f32 + 1.5 {
                    landed = true;
                    break;
                }
            }

            let lift = stepped_tick_lift.expect("the ledge must still trigger an auto-step");
            assert!(
                lift < 0.3,
                "a hop rises gradually — the triggering tick must not itself cover \
                 the ledge height, got a {lift} rise"
            );
            assert!(landed, "the body must come to rest within the test window");
            assert!(
                body.aabb.min_y > floor_y as f32 + 1.9,
                "the body must end resting on top of the ledge, min_y={}",
                body.aabb.min_y
            );
        }

        // A jump into a two-high wall never lands on it: the airborne
        // body is not stepped the rest of the way up (it was once
        // teleported from ~1.3 blocks onto the 2-block top in one tick).
        {
            let (mut chunk, registry) = ledge_chunk(floor_y);
            for x in 12..16 {
                for z in 0..16 {
                    chunk.set_voxel(x, floor_y + 2, z, 5);
                }
            }
            let mut body = walking_body(floor_y);
            body.velocity.0 = 2.0;
            for _ in 0..30 {
                Physics::iterate_body(&mut body, 1.0 / 60.0, &chunk, &registry, &config);
            }
            // Pressed into the wall on the ground: jump ~1.3 blocks.
            body.velocity.1 = (2.0 * 24.8_f32 * 1.3).sqrt();
            let mut highest = body.aabb.min_y;
            for _ in 0..240 {
                body.velocity.0 = 2.0;
                let y_before = body.aabb.min_y;
                Physics::iterate_body(&mut body, 1.0 / 60.0, &chunk, &registry, &config);
                assert!(
                    body.aabb.min_y - y_before < 0.5,
                    "no tick may snap the body upward, rose {}",
                    body.aabb.min_y - y_before
                );
                highest = highest.max(body.aabb.min_y);
            }
            assert!(
                highest < floor_y as f32 + 1.0 + 1.6,
                "a ~1.3 jump must not end on a 2-high wall, peaked at {}",
                highest - (floor_y as f32 + 1.0)
            );
        }

        // Toggled off: the old instant step, a full block in one tick.
        set_perf_toggle("ledgeHopStep", false).ok();
        let result = std::panic::catch_unwind(|| {
            let (chunk, registry) = ledge_chunk(floor_y);
            let mut body = walking_body(floor_y);

            let mut stepped_tick_lift: Option<f32> = None;
            for _ in 0..120 {
                body.velocity.0 = 2.0;
                let y_before = body.aabb.min_y;
                Physics::iterate_body(&mut body, 1.0 / 60.0, &chunk, &registry, &config);
                if body.stepped {
                    stepped_tick_lift = Some(body.aabb.min_y - y_before);
                    break;
                }
            }

            let lift =
                stepped_tick_lift.expect("the old instant step must still fire when toggled off");
            assert!(
                lift > 0.9,
                "toggled off, the ledge must still teleport the full block height \
                 in one tick, got {lift}"
            );
        });
        // Restore the default before propagating any failure, so a panic
        // here can't leak the toggle's off state into the rest of the suite.
        set_perf_toggle("ledgeHopStep", true).ok();
        result.unwrap();
    }

    /// `Physics::iterate_body`'s per-tick cost, A/B in one process: a field
    /// of 20 auto-stepping bodies walking into the same ledge (the busiest
    /// path: every body still mid-hop or approaching it) with
    /// `PerfToggle::LedgeHopStep` on (the real jump arc) versus off (the old
    /// instant step), three interleaved pairs. Timed on this thread's CPU
    /// clock like the other tick-cost proofs, so a busy
    /// host's descheduling does not count; run by hand on a quiet machine
    /// for the wall-clock load figure to mean anything. The toggle is a
    /// process-wide atomic (see the test above), so both halves of every
    /// pair run in this one test function, never split across parallel
    /// tests.
    ///   pnpm cargo:test --bin main -- ledge_hop_step_tick_cost --ignored --nocapture
    #[test]
    #[ignore = "timing proof; run by hand on a quiet machine"]
    fn ledge_hop_step_tick_cost_on_vs_off() {
        let _toggle = super::hold_ledge_hop_toggle();
        const BODIES: usize = 20;
        const TICKS: usize = 200;
        let floor_y = 10;
        let config = WorldConfig::new().build();

        fn window(floor_y: i32, config: &WorldConfig, hop: bool) -> Vec<f64> {
            set_perf_toggle("ledgeHopStep", hop).ok();
            let (chunk, registry) = ledge_chunk(floor_y);
            let mut bodies: Vec<_> = (0..BODIES)
                .map(|i| {
                    let mut b = walking_body(floor_y);
                    // Spread across z so BODIES independent bodies approach
                    // and climb the same ledge face without ever sharing a
                    // position (iterate_body never sees other bodies).
                    b.set_position(11.0, floor_y as f32 + 1.0 + 0.9, 1.0 + i as f32 * 0.7);
                    b
                })
                .collect();
            let mut ms = Vec::with_capacity(TICKS);
            for _ in 0..TICKS {
                let started = crate::thread_cpu_time().unwrap();
                for body in bodies.iter_mut() {
                    // A driven creature reapplies its forward intent every
                    // tick, exactly like a brain holding `running = true`.
                    body.velocity.0 = 2.0;
                    Physics::iterate_body(body, 1.0 / 60.0, &chunk, &registry, config);
                }
                let spent = crate::thread_cpu_time().unwrap() - started;
                ms.push(spent.as_secs_f64() * 1000.0);
            }
            ms
        }
        fn stats(ms: &mut [f64]) -> (f64, f64, f64) {
            ms.sort_by(|a, b| a.total_cmp(b));
            let at = |q: f64| ms[((ms.len() - 1) as f64 * q).round() as usize];
            (ms.iter().sum::<f64>() / ms.len() as f64, at(0.95), at(0.99))
        }
        let (mut off, mut on) = (Vec::new(), Vec::new());
        for pair in 0..3 {
            let (mut a, mut b) = (
                window(floor_y, &config, false),
                window(floor_y, &config, true),
            );
            let (sa, sb) = (stats(&mut a.clone()), stats(&mut b.clone()));
            println!(
                "pair {pair}: instant-step mean {:.4} p95 {:.4} p99 {:.4} | hop mean {:.4} p95 {:.4} p99 {:.4} ms",
                sa.0, sa.1, sa.2, sb.0, sb.1, sb.2
            );
            off.append(&mut a);
            on.append(&mut b);
        }
        // Restore the default the whole rest of the suite expects.
        set_perf_toggle("ledgeHopStep", true).ok();
        let (a, b) = (stats(&mut off), stats(&mut on));
        println!(
            "Physics::iterate_body CPU per tick, {BODIES} bodies on one ledge, 3 x {TICKS} ticks:\n  \
             instant step (toggle off): mean {:.4} p95 {:.4} p99 {:.4} ms\n  \
             hop arc (toggle on):       mean {:.4} p95 {:.4} p99 {:.4} ms\n  \
             delta:                     mean {:+.4} p95 {:+.4} p99 {:+.4} ms",
            a.0, a.1, a.2, b.0, b.1, b.2, b.0 - a.0, b.1 - a.1, b.2 - a.2
        );
    }
}

#[cfg(test)]
mod auto_step_hit_box_tests {
    use super::*;
    use crate::{set_perf_toggle, Block, Chunk, ChunkOptions, Registry, WorldConfig};

    // A stone floor at `floor_y`, with one "Step" block at (12, floor_y + 1, 0)
    // whose two collision boxes share that voxel: a low tread across its front
    // half (z 0..0.5, 0.4 tall) and a tall post in its back half (z 0.5..1,
    // 2.5 tall). A body walking in along the tread's half meets only the
    // tread; the post stands beside it, clear of the body's depth.
    fn stepped_block_chunk(floor_y: i32) -> (Chunk, Registry) {
        let mut registry = Registry::new();
        registry.register_block(&Block::new("Stone").id(5).build());
        registry.register_block(
            &Block::new("Step")
                .id(6)
                .aabbs(&[
                    AABB::new().scale_y(0.4).scale_z(0.5).build(),
                    AABB::new().scale_y(2.5).scale_z(0.5).offset_z(0.5).build(),
                ])
                .build(),
        );
        let opts = ChunkOptions {
            size: 16,
            max_height: 64,
            sub_chunks: 4,
        };
        let mut chunk = Chunk::new("stepped", 0, 0, &opts);
        for x in 0..16 {
            for z in 0..16 {
                chunk.set_voxel(x, floor_y, z, 5);
            }
        }
        chunk.set_voxel(12, floor_y + 1, 0, 6);
        (chunk, registry)
    }

    // A slim body standing on the floor in the tread's half (z 0.05..0.45),
    // west of the step block, driven east into it. Frictionless so the drive
    // is the only thing setting velocity.x.
    fn walking_body(floor_y: i32) -> RigidBody {
        let aabb = AABB::new().scale_x(0.4).scale_y(1.0).scale_z(0.4).build();
        let mut body = RigidBody::new(&aabb).auto_step(true).friction(0.0).build();
        body.air_drag = 0.0;
        body.set_position(10.5, floor_y as f32 + 1.0 + 0.5, 0.25);
        body.velocity = Vec3(2.0, 0.0, 0.0);
        body
    }

    #[test]
    fn auto_step_rises_to_the_box_it_hits_not_the_tallest_in_the_voxel() {
        let _toggle = super::hold_ledge_hop_toggle();
        let floor_y = 10;
        let config = WorldConfig::new().build();
        // The instant step lands the body exactly on the box it met, so its
        // height reads the fix directly. `PerfToggle::LedgeHopStep` is a
        // process-wide atomic shared across this binary's parallel tests;
        // restore it before propagating any failure.
        set_perf_toggle("ledgeHopStep", false).ok();
        let result = std::panic::catch_unwind(|| {
            let (chunk, registry) = stepped_block_chunk(floor_y);
            let mut body = walking_body(floor_y);

            let mut stepped_min_y: Option<f32> = None;
            for _ in 0..120 {
                body.velocity.0 = 2.0;
                Physics::iterate_body(&mut body, 1.0 / 60.0, &chunk, &registry, &config);
                if body.stepped && stepped_min_y.is_none() {
                    stepped_min_y = Some(body.aabb.min_y);
                }
            }

            let min_y = stepped_min_y.expect(
                "the body must step onto the tread it meets, not refuse at the post's height",
            );
            // The tread tops out 0.4 over the floor's walking plane. The step
            // rises to it, never to the whole block the tall post reaches.
            assert!(
                (min_y - (floor_y as f32 + 1.4)).abs() < 0.05,
                "stepped to min_y={min_y}, expected the tread at {}",
                floor_y as f32 + 1.4
            );
            assert!(
                body.aabb.min_x > 12.0,
                "the body must cross onto the step, min_x={}",
                body.aabb.min_x
            );
        });
        set_perf_toggle("ledgeHopStep", true).ok();
        result.unwrap();
    }
}
