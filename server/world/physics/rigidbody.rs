use crate::{Vec3, AABB};

/// A one-shot modifier for a body's contact response, consumed by the next
/// physics tick like `forces` and `impulses`: game systems set it before
/// physics runs, integration applies it to any impact that tick, and it is
/// cleared whether or not a contact happened — a stale response is
/// unrepresentable. Powers soft surfaces (deadened rims, mud, gel pads)
/// without the engine learning what any of those are.
#[derive(Clone, Debug)]
pub struct ContactResponse {
    /// Replaces the body's own `restitution` for impacts this tick.
    pub restitution: f32,
    /// Fraction (0..1) of the velocity parallel to the hit face removed on
    /// impact: 0 keeps the full slide, 1 stops dead along the face.
    pub tangential_damp: f32,
    /// Only impacts at or below this speed are modified; harder hits keep
    /// the body's own response. `None` modifies every impact.
    pub max_impact_speed: Option<f32>,
}

/// A physical body in the Voxelize world.
#[derive(Default, Clone)]
pub struct RigidBody {
    /// If `body.collision` is true that tick, means there's a collision detected.
    pub collision: Option<[f32; 3]>,

    /// One-shot contact response for this tick's impacts, set through
    /// [`RigidBody::set_contact_response`] and consumed by
    /// `Physics::iterate_body` alongside forces and impulses.
    pub contact_response: Option<ContactResponse>,

    /// If the body stepped upwards that tick.
    pub stepped: bool,

    /// The amount of drag this body has in air.
    pub air_drag: f32,
    /// The amount of drag this body has in fluid.
    pub fluid_drag: f32,

    /// A vector representing which axis is the body resting against something.
    pub resting: Vec3<i32>,

    /// Outward XZ normal of the wall after an angled slide. The two
    /// resting signs alone cannot describe its tangent.
    pub resting_normal: Option<[f32; 2]>,

    /// Whether or not this body is in fluid.
    pub in_fluid: bool,

    /// Ratio of body this body is in fluid.
    pub ratio_in_fluid: f32,

    /// Whether or not this body is on a climbable block.
    pub on_climbable: bool,

    /// Velocity vector of the rigid body.
    pub velocity: Vec3<f32>,

    /// Forces vector of the rigid body.
    pub forces: Vec3<f32>,

    /// Impulses vector of the rigid body.
    pub impulses: Vec3<f32>,

    /// Counts how many frames this rigid body is static.
    pub sleep_frame_count: i32,

    /// AABB of this rigid body, describing its collision box.
    pub aabb: AABB,

    /// Mass of this rigid body.
    pub mass: f32,

    /// Friction of this rigid body.
    pub friction: f32,

    /// Restitution of this rigid body.
    pub restitution: f32,

    /// Gravity Multiplier of this rigid body. Set to 0 to fly.
    pub gravity_multiplier: f32,

    /// Whether this rigid body was last reported as swimming.
    pub is_swimming: bool,

    pub is_swim_pose_active: bool,

    /// Whether or not this rigid body auto-steps up blocks.
    pub auto_step: bool,

    /// How far the body's visual prow (snout, bill, rostrum) reaches ahead
    /// of its center, beyond the collision box. A swept AABB can neither
    /// rotate with the body nor grow to hold a life-sized snout without
    /// wrecking navigation, so bodies that declare a prow get a speed
    /// governor instead: horizontal velocity toward a solid inside this
    /// reach is shed before integration, so the prow glides to a stop at
    /// the obstacle face instead of clipping through it. Zero (the
    /// default) opts out entirely.
    pub prow_clearance: f32,

    /// Whether this body's placement has been checked against loaded terrain
    /// (see `Physics::validate_placement`). False on every fresh body:
    /// revived entities are placed before their chunks generate, so overlap
    /// with solids can only be resolved on the first ready physics tick.
    pub is_placement_validated: bool,

    /// Whether this body is pinned in place. A frozen body skips physics
    /// integration entirely — gravity, drag, fluids, forces, and impulses
    /// cannot move it, and per-tick force/impulse accumulators are discarded
    /// so nothing double-applies when it unfreezes. Velocity is preserved as
    /// the captured motion state the body resumes from.
    pub is_frozen: bool,

    /// Whether this body sits out the entity-to-entity repulsion for now:
    /// its collider is disabled in the contact step, so it neither shoves
    /// nor is shoved by other bodies, while voxel collision is untouched.
    /// For a body deliberately overlapping another — an insect perched on a
    /// creature's hand or head — which the repulsion would otherwise push
    /// off the perch every tick. Off by default; the behavior that puts a
    /// body on another sets it, and clears it when the body leaves.
    pub is_repulsion_exempt: bool,

    /// Constrain entity contact separation to the horizontal plane. Ground
    /// creatures use this so crowds make room sideways instead of launching
    /// smaller creatures upward. Voxel physics, gravity and jumps still act
    /// in three dimensions. Set before registering this body with Physics.
    pub horizontal_repulsion: bool,
}

impl RigidBody {
    /// Instantiate a new RigidBody using the Builder's pattern.
    pub fn new(aabb: &AABB) -> RigidBodyBuilder {
        RigidBodyBuilder::new(aabb)
    }

    /// Setter for rigid body's position, which is the center of the rigid body.
    pub fn set_position(&mut self, px: f32, py: f32, pz: f32) {
        let [offset_w, offset_h, offset_d] = self.aabb_offset();

        self.aabb
            .set_position(px - offset_w, py - offset_h, pz - offset_d);
        self.mark_active()
    }

    /// Set the position of the rigid body, which is the center of the rigid body.
    pub fn set_voxel_position(&mut self, vx: i32, vy: i32, vz: i32) {
        self.aabb.set_position(vx as f32, vy as f32, vz as f32);
        self.mark_active();
    }

    /// Get the position of the rigid body, which is the center of the rigid body.
    pub fn get_position(&self) -> Vec3<f32> {
        let [offset_w, offset_h, offset_d] = self.aabb_offset();
        Vec3(
            self.aabb.min_x + offset_w,
            self.aabb.min_y + offset_h,
            self.aabb.min_z + offset_d,
        )
    }

    /// Get the voxel position of the rigid body.
    pub fn get_voxel_position(&self) -> Vec3<i32> {
        let [offset_w, _, offset_d] = self.aabb_offset();
        Vec3(
            (self.aabb.min_x + offset_w).floor() as i32,
            (self.aabb.min_y).floor() as i32,
            (self.aabb.min_z + offset_d).floor() as i32,
        )
    }

    /// Adds a vector to rigid body's internal force, which gets processed every tick.
    pub fn apply_force(&mut self, fx: f32, fy: f32, fz: f32) {
        self.forces[0] += fx;
        self.forces[1] += fy;
        self.forces[2] += fz;
        self.mark_active();
    }

    /// Adds a vector to rigid body's internal impulse, which gets processed every tick.
    pub fn apply_impulse(&mut self, ix: f32, iy: f32, iz: f32) {
        self.impulses[0] += ix;
        self.impulses[1] += iy;
        self.impulses[2] += iz;
        self.mark_active();
    }

    /// Sets the one-shot [`ContactResponse`] for this tick's impacts. Like
    /// forces and impulses, it is consumed by the next physics tick whether
    /// or not a contact happens, so callers re-set it each tick while their
    /// condition holds.
    pub fn set_contact_response(&mut self, response: ContactResponse) {
        self.contact_response = Some(response);
    }

    /// Get x-axis of the resting vector of a rigid body. A resting
    /// vector indicates whether a body is resting or not.
    pub fn at_rest_x(&self) -> i32 {
        self.resting[0]
    }

    /// Get y-axis of the resting vector of a rigid body. A resting
    /// vector indicates whether a body is resting or not.
    pub fn at_rest_y(&self) -> i32 {
        self.resting[1]
    }

    /// Get z-axis of the resting vector of a rigid body. A resting
    /// vector indicates whether a body is resting or not.
    pub fn at_rest_z(&self) -> i32 {
        self.resting[2]
    }

    /// Mark rigid body as active in the physical world.
    pub fn mark_active(&mut self) {
        self.sleep_frame_count = 10;
    }

    /// Compute the offset from the minimum coordinates to the bottom center.
    fn aabb_offset(&self) -> [f32; 3] {
        [
            self.aabb.width() / 2.0,
            self.aabb.height() / 2.0,
            self.aabb.depth() / 2.0,
        ]
    }
}

/// Builder pattern for RigidBody.
#[derive(Default)]
pub struct RigidBodyBuilder {
    aabb: AABB,
    mass: f32,
    friction: f32,
    restitution: f32,
    gravity_multiplier: f32,
    auto_step: bool,
    prow_clearance: f32,
    horizontal_repulsion: bool,
}

impl RigidBodyBuilder {
    /// Create a new RigidBody with the builder pattern.
    pub fn new(aabb: &AABB) -> Self {
        Self {
            aabb: aabb.to_owned(),

            mass: 1.0,
            friction: 1.0,
            gravity_multiplier: 1.0,
            auto_step: false,

            ..Default::default()
        }
    }

    /// Configure the mass of this rigid body. Default is 1.0.
    pub fn mass(mut self, mass: f32) -> Self {
        self.mass = mass;
        self
    }

    /// Configure the friction of this rigid body. Default is 1.0.
    pub fn friction(mut self, friction: f32) -> Self {
        self.friction = friction;
        self
    }

    pub fn restitution(mut self, restitution: f32) -> Self {
        self.restitution = restitution;
        self
    }

    pub fn gravity_multiplier(mut self, gravity_multiplier: f32) -> Self {
        self.gravity_multiplier = gravity_multiplier;
        self
    }

    pub fn auto_step(mut self, auto_step: bool) -> Self {
        self.auto_step = auto_step;
        self
    }

    /// Configure how far the body's visual prow reaches ahead of its
    /// center (see [`RigidBody::prow_clearance`]). Default is 0.0: no
    /// governor.
    pub fn prow_clearance(mut self, prow_clearance: f32) -> Self {
        self.prow_clearance = prow_clearance;
        self
    }

    pub fn horizontal_repulsion(mut self, horizontal_repulsion: bool) -> Self {
        self.horizontal_repulsion = horizontal_repulsion;
        self
    }

    pub fn build(self) -> RigidBody {
        RigidBody {
            collision: None,
            contact_response: None,
            stepped: false,

            air_drag: -1.0,
            fluid_drag: -1.0,

            resting: Vec3::default(),
            resting_normal: None,
            velocity: Vec3::default(),
            in_fluid: false,
            ratio_in_fluid: 0.0,
            on_climbable: false,
            forces: Vec3::default(),
            impulses: Vec3::default(),
            sleep_frame_count: 10 | 0,

            aabb: self.aabb,
            mass: self.mass,
            friction: self.friction,
            restitution: self.restitution,
            gravity_multiplier: self.gravity_multiplier,
            is_swimming: false,
            is_swim_pose_active: false,
            auto_step: self.auto_step,
            prow_clearance: self.prow_clearance,
            is_placement_validated: false,
            is_frozen: false,
            is_repulsion_exempt: false,
            horizontal_repulsion: self.horizontal_repulsion,
        }
    }
}
