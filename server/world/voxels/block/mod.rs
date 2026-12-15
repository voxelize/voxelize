#[cfg(test)]
mod branch_parity_tests;
mod builder;
#[cfg(test)]
mod connected_parity_tests;
mod coupled;
mod faces;
mod overrides;
mod rules;
#[cfg(test)]
mod stage_faces_parity_tests;
#[cfg(test)]
mod tufts_parity_tests;

use std::{f32, marker::Sync, sync::Arc};

use serde::{Deserialize, Serialize};

use crate::{BlockUtils, LightColor, Registry, Vec3, VoxelAccess, VoxelUpdate, AABB};

pub use builder::*;
pub use coupled::*;
pub use faces::*;
pub use overrides::*;
pub use rules::*;

pub use voxelize_core::{
    BlockRotation, CornerData, NX_ROTATION, NY_ROTATION, NZ_ROTATION, PX_ROTATION, PY_ROTATION,
    PZ_ROTATION, ROTATION_BYTE_MASK, ROTATION_MASK, STAGE_MASK, Y_ROTATION_MASK, Y_ROT_SEGMENTS,
};
pub use voxelize_mesher::{
    branch_cell, BranchBeyond, BranchBlocks, BranchCell, BranchKind, BranchLayout, BranchPart, BranchPartKind,
    BranchSeat, BranchShape, BranchSide, BranchSocket, ConnectedFrame, WideBranchBits,
    WideBranchSection, WideCell,
};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Block {
    /// ID of the block.
    pub id: u32,

    /// Name of the block.
    pub name: String,

    /// Whether or not the block is rotatable.
    pub rotatable: bool,

    /// Whether or not can the block rotate on the y-axis relative to it's overall rotation.
    pub y_rotatable: bool,

    pub y_rotatable_segments: YRotatableSegments,

    /// Is the block empty space?
    pub is_empty: bool,

    /// Is the block a fluid?
    pub is_fluid: bool,

    /// The force applied to entities in this fluid, pushing them in the flow direction.
    pub fluid_flow_force: f32,

    /// Multiplier applied to entity ground friction while standing on this block.
    /// 1.0 is normal grip; lower values are slipperier.
    #[serde(default = "default_ground_friction_multiplier")]
    pub ground_friction_multiplier: f32,

    /// Multiplier applied to an entity's swim speed while this block is the
    /// fluid at its feet. 1.0 is normal swim speed; lower values are thicker
    /// / more viscous (e.g. lava). Read client-side by the local player's
    /// swim controls, the same extension point as `ground_friction_multiplier`.
    #[serde(default = "default_swim_speed_multiplier")]
    pub swim_speed_multiplier: f32,

    /// Can this block hold the world's waterlogging fluid alongside itself?
    ///
    /// This is a capability, not a state: whether a given voxel actually holds
    /// water, and how much, lives in that voxel's own packed word. The fluid
    /// keeps its level in a field of its own, so a block is free to be both
    /// waterloggable and stateful.
    pub is_waterloggable: bool,

    /// Is this the fluid that waterlogging fills voxels with? Exactly one
    /// block in a registry may claim this.
    pub is_waterlogging_fluid: bool,

    /// Does the block emit light?
    pub is_light: bool,

    /// Can this block be passed through?
    pub is_passable: bool,

    /// Can entities climb this block?
    pub is_climbable: bool,

    /// Is the block opaque?
    pub is_opaque: bool,

    /// Red-light level of the block.
    pub red_light_level: u32,

    /// Green-light level of the block.
    pub green_light_level: u32,

    /// Blue-light level of the block.
    pub blue_light_level: u32,

    /// Do faces of this transparent block need to be rendered?
    pub transparent_standalone: bool,

    /// With `transparent_standalone`, how many voxels in from either side of
    /// a mass of this block the faces between its voxels are still meshed
    /// (along each face's axis); 0 meshes every layer. A depth also makes a
    /// see-through cube a cutout mass: drawn single-sided, with inward copies
    /// of its surface.
    pub standalone_face_depth: u32,

    /// The faces that this block has to render.
    pub faces: Vec<BlockFace>,

    /// Bounding boxes of this block.
    pub aabbs: Vec<AABB>,

    /// How high, in blocks above its voxel's floor, the bodies the server
    /// simulates find this block standing: every box [`Block::get_aabbs`]
    /// returns keeps its footprint and floor and has its top raised to this.
    /// The declared boxes stay what a client's own body collides with, what
    /// picking and the highlight follow, and what particles land on, so a
    /// fence can be one block tall to the eye and to a player's jump while
    /// nothing the server walks can hop it. A client reads it only to keep
    /// automatic moves (auto-jump, auto-step) from carrying its body over.
    /// Heights are in the block's own frame, before its rotation: meant for
    /// blocks that stand upright. Declared with
    /// [`BlockBuilder::barrier_height`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub barrier_height: Option<f32>,

    /// Is the block overall see-through? Opacity equals 0.1 or something?
    pub is_see_through: bool,

    /// Does this block prevent fluids from rendering faces against it?
    pub occludes_fluid: bool,

    pub is_plant: bool,

    /// A see-through block whose faces take light averaged at each corner,
    /// as an opaque block's do, instead of its own voxel's light on every
    /// corner (the mesher's `smooth_light`): a lake, a sheet of ice or a
    /// canopy lit continuously instead of block by block. Off by default.
    #[serde(default)]
    pub smooth_light: bool,

    /// Groups this block into vertical stacks with any block sharing the same
    /// non-zero value, so the mesher can tell a vertex where it sits in the
    /// run. Zero means the block never stacks.
    pub stack_group: u16,

    /// Meshed as its own geometry per voxel, never merged into the chunk's
    /// shared buffers, so the client can move that voxel's faces on their own
    /// — a door leaf swinging on its hinge, a trapdoor lifting, a lever
    /// tilting. The block's state (its `stage`, its rotation) stays the only
    /// authority; this flag only keeps the geometry addressable so a state
    /// change can be shown as a motion instead of a cut. The client declares
    /// the motion itself (`World.blockAnimations`).
    #[serde(default)]
    pub is_animated: bool,

    /// Whether this block's geometry is drawn into the sun's shadow maps.
    /// `None` leaves it to the client's rule of thumb — solids and
    /// light-attenuating cutouts (leaves) cast, fluids and clear see-through
    /// blocks (glass, barriers) do not — which gets a solid-looking
    /// see-through block wrong: a door is a plank slab, not a pane. Set it
    /// where the rule of thumb is wrong.
    #[serde(default)]
    pub casts_shadow: Option<bool>,

    /// Declares whether this block auto-clears when its support is removed.
    /// Wired through [`BlockBuilder::requires_support`] into `active_fn`.
    #[serde(default)]
    pub requires_support: SupportRequirement,

    /// The other voxels of the multi-voxel unit this block is one part of —
    /// a door's other leaf, a tall flower's other half — each as an offset
    /// from this voxel and the id it must hold. Empty for an ordinary block.
    /// Every part of a unit lists every other part, so the unit can be
    /// read whole from any of its voxels. Declared with
    /// [`BlockBuilder::coupled_with`]; the engine keeps units whole at update
    /// intake (see the `coupled` module).
    #[serde(default)]
    pub coupled_parts: Vec<CoupledPart>,

    /// Whether this part is its unit's anchor: the part that is placed,
    /// picked and dropped, that materialises the other parts when written,
    /// and whose rotation and stage the other parts mirror. Exactly one part
    /// of a unit is the anchor.
    #[serde(default)]
    pub is_coupled_anchor: bool,

    /// Is this block transparent from looking from all 6 sides?
    /// The order is: px, py, pz, nx, ny, nz.
    pub is_transparent: [bool; 6],

    /// Optical density for Beer-Lambert light transmission through this block.
    /// `0` keeps normal air rules. `1` is leaves-scale. `2` is water-scale.
    /// Transmission per unit is ≈ e^(-0.143) (222/256).
    #[serde(default)]
    pub light_attenuation: u8,

    /// Coloured-light filter: block-light levels taken off each torch-light
    /// channel (red, green, blue) on entering this block, on top of the
    /// usual step. A stained pane removes the channels it does not pass, so a
    /// torch behind amber glass lights the far side amber, and light through
    /// amber then azure keeps only green (a level taken off is a factor of
    /// light let through, so filters in a row multiply). Sunlight, one
    /// channel, is untouched. `[0, 0, 0]` (the default) filters nothing.
    #[serde(default)]
    pub light_filter: [u8; 3],

    pub is_entity: bool,

    pub default_entity_json: Option<String>,

    /// Whether or not this block has dynamic aabb and face generation. This is
    /// automatically generated by the engine, and if `true`, client-side code
    /// should also have a corresponding dynamic function.
    pub is_dynamic: bool,

    pub dynamic_patterns: Option<Vec<BlockDynamicPattern>>,

    /// Joins this block's faces with coplanar faces of neighbours sharing the
    /// frame, so the frame in its texture border outlines the joined sheet
    /// instead of every block. Declared with [`BlockBuilder::connected_frame`].
    #[serde(default)]
    pub connected: Option<ConnectedFrame>,

    /// Draws every voxel of this block as a branch of the radius its stage
    /// holds, joined to its neighbours; collision and picking follow the
    /// drawn shape ([`Block::branch_layout_at`]). Declared with
    /// [`BlockBuilder::branch`].
    #[serde(default)]
    pub branch: Option<BranchShape>,

    /// The branches this block takes without being one. Declared with
    /// [`BlockBuilder::branch_socket`].
    #[serde(default)]
    pub branch_sockets: Vec<BranchSocket>,

    /// Draws every voxel of this block as a cell of a wide branch section:
    /// its slice of the tube of the core its raw bits point at
    /// ([`WideBranchBits::shell_offset`]), wearing that core's faces. A shell
    /// whose core is gone draws and collides as nothing. Declared with
    /// [`BlockBuilder::branch_shell`].
    #[serde(default)]
    pub branch_shell: bool,

    /// Raw bits 16–23 of this block's voxels hold state the block keeps for
    /// itself, not a rotation: every path that would decode them as one reads
    /// the identity rotation instead ([`Block::rotation_of`]), and the update
    /// intake writes them as they come. Declared with
    /// [`BlockBuilder::rotation_bits_are_state`].
    #[serde(default)]
    pub rotation_bits_are_state: bool,

    /// The faces a voxel of this block wears instead of `faces` while its
    /// stage holds any of the mask's bits. Declared with
    /// [`BlockBuilder::stage_faces`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage_faces: Option<StageFaces>,

    /// Loose quads a voxel of this block wears over its cube where it meets
    /// the open air. Declared with [`BlockBuilder::tufts`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tufts: Option<Tufts>,

    /// Dynamic aabb and face generation function. Defaults to `None`.
    #[serde(skip)]
    pub dynamic_fn: Option<
        Arc<
            dyn Fn(Vec3<i32>, &dyn VoxelAccess, &Registry) -> (Vec<BlockFace>, Vec<AABB>, [bool; 6])
                + Send
                + Sync,
        >,
    >,

    #[serde(skip)]
    pub active_updater: Option<
        Arc<dyn Fn(Vec3<i32>, &dyn VoxelAccess, &Registry) -> Vec<VoxelUpdate> + Send + Sync>,
    >,

    #[serde(skip)]
    pub active_ticker:
        Option<Arc<dyn Fn(Vec3<i32>, &dyn VoxelAccess, &Registry) -> u64 + Send + Sync>>,

    pub is_active: bool,

    /// Each wake of this block that comes due is handed to the game
    /// ([`crate::Chunks::take_handed_wakes`]) rather than run through an
    /// updater. Declared with [`BlockBuilder::hand_off_wakes`].
    #[serde(skip)]
    pub hands_off_wakes: bool,

    /// When true, the subchunk random-tick sampler may invoke this block's
    /// `active_updater` (scheduled via `mark_voxel_active` at the current
    /// tick). Default false -- copper/fluids stay neighbor/scheduled only;
    /// plant growth opts in explicitly.
    #[serde(default)]
    pub is_random_tickable: bool,
}

impl Block {
    pub fn new(name: &str) -> BlockBuilder {
        BlockBuilder::new(name)
    }

    pub fn has_torch_light(&self) -> bool {
        self.red_light_level > 0 || self.green_light_level > 0 || self.blue_light_level > 0
    }

    /// Check if block emits light at a specific position (considering dynamic patterns)
    pub fn is_light_at(&self, pos: &Vec3<i32>, space: &dyn VoxelAccess) -> bool {
        // Check dynamic patterns first
        if let Some(dynamic_patterns) = &self.dynamic_patterns {
            let stage = space.get_voxel_stage(pos.0, pos.1, pos.2);
            for pattern in dynamic_patterns {
                for part in &pattern.parts {
                    // Only a part that defines a light level can answer, and
                    // one guarded on another stage cannot match.
                    if part.red_light_level.is_none()
                        && part.green_light_level.is_none()
                        && part.blue_light_level.is_none()
                    {
                        continue;
                    }
                    if !Self::stage_may_match(&part.rule, stage) {
                        continue;
                    }
                    if self.matches_part(part, pos, space) {
                        return part.red_light_level.unwrap_or(0) > 0
                            || part.green_light_level.unwrap_or(0) > 0
                            || part.blue_light_level.unwrap_or(0) > 0;
                    }
                }
            }
        }

        // Fall back to static check
        self.is_light
    }

    /// How the branch voxel at `pos` is put together: its radius, what each
    /// side joins and the boxes it is drawn and collides as. `None` for a
    /// block that is not a branch, and for a shell with no core.
    pub fn branch_layout_at(
        &self,
        pos: &Vec3<i32>,
        space: &dyn VoxelAccess,
        registry: &Registry,
    ) -> Option<BranchLayout> {
        if self.branch.is_none() && !self.branch_shell {
            return None;
        }
        let &Vec3(vx, vy, vz) = pos;
        let raw_at = |x: i32, y: i32, z: i32| space.get_raw_voxel(x, y, z);
        voxelize_mesher::branch_layout_at([vx, vy, vz], &raw_at, registry).map(|(layout, _)| layout)
    }

    /// Boxes in the block's own frame, each raised to [`Block::barrier_height`]
    /// when the block has one. For movement use [`Block::get_sweep_aabbs`]
    /// so parts with angled collision contribute their exact surface.
    pub fn get_aabbs(
        &self,
        pos: &Vec3<i32>,
        space: &dyn VoxelAccess,
        registry: &Registry,
    ) -> Vec<AABB> {
        let mut aabbs = self.get_declared_aabbs(pos, space, registry);
        if let Some(height) = self.barrier_height {
            for aabb in &mut aabbs {
                aabb.max_y = aabb.max_y.max(height);
            }
        }
        aabbs
    }

    /// Collision shapes for server body movement in the voxel at `pos`.
    /// Both boxes and slabs are already turned, in voxel-local coordinates.
    /// Only the voxel translation remains.
    pub fn get_sweep_aabbs(
        &self,
        pos: &Vec3<i32>,
        space: &dyn VoxelAccess,
        registry: &Registry,
    ) -> (Vec<AABB>, Vec<CollisionSlab>) {
        self.get_sweep_aabbs_for_raw(
            pos,
            space,
            registry,
            space.get_raw_voxel(pos.0, pos.1, pos.2),
        )
    }

    /// [`Block::get_sweep_aabbs`] when the sweep has already read this voxel.
    #[inline]
    pub fn get_sweep_aabbs_for_raw(
        &self,
        pos: &Vec3<i32>,
        space: &dyn VoxelAccess,
        registry: &Registry,
        raw: u32,
    ) -> (Vec<AABB>, Vec<CollisionSlab>) {
        // Per-part passability is a player movement setting. Server bodies
        // use the whole block's passability and its barrier height.
        if self.is_fluid || self.is_empty || self.is_passable {
            return (Vec::new(), Vec::new());
        }
        let rotation = self.rotation_of(raw);
        let mut slabs = Vec::new();
        let mut boxes = self.resolve_boxes(pos, space, registry, Some((&rotation, &mut slabs)));
        if let Some(height) = self.barrier_height {
            for aabb in &mut boxes {
                aabb.max_y = aabb.max_y.max(height);
            }
            for slab in &mut slabs {
                slab.max_y = slab.max_y.max(height);
            }
        }
        (boxes, slabs)
    }

    /// The block's own boxes as a simulated body meets them wherever it
    /// stands, before any neighbour has a say: its static boxes, raised to
    /// [`Block::barrier_height`]. None for a block bodies pass through.
    pub fn solid_aabbs(&self) -> Vec<AABB> {
        if self.is_passable || self.is_fluid || self.is_empty {
            return Vec::new();
        }
        let mut aabbs = self.aabbs.clone();
        if let Some(height) = self.barrier_height {
            for aabb in &mut aabbs {
                aabb.max_y = aabb.max_y.max(height);
            }
        }
        aabbs
    }

    /// Whether the block's solid boxes take up a voxel or more beyond its
    /// own. The world keeps such a block solid wherever it reaches
    /// ([`WideBlocks`](crate::WideBlocks)) and lets it be placed only where
    /// its boxes fit ([`refuse_blocked_wide_updates`](crate::refuse_blocked_wide_updates)).
    pub fn is_wide(&self) -> bool {
        crate::spans_other_voxels(&self.solid_aabbs())
    }

    /// The boxes the block declares for the voxel at `pos` (its branch
    /// layout, its matched dynamic parts or its static boxes), before
    /// [`Block::barrier_height`] raises them, as used for voxel picking.
    pub fn get_declared_aabbs(
        &self,
        pos: &Vec3<i32>,
        space: &dyn VoxelAccess,
        registry: &Registry,
    ) -> Vec<AABB> {
        self.resolve_boxes(pos, space, registry, None)
    }

    fn resolve_boxes(
        &self,
        pos: &Vec3<i32>,
        space: &dyn VoxelAccess,
        registry: &Registry,
        mut sweep: Option<(&BlockRotation, &mut Vec<CollisionSlab>)>,
    ) -> Vec<AABB> {
        let mut boxes = if self.branch.is_some() || self.branch_shell {
            self.branch_layout_at(pos, space, registry)
                .map_or_else(Vec::new, |layout| layout.aabbs())
        } else if self.is_dynamic {
            if let Some(dynamic_patterns) = &self.dynamic_patterns {
                // Select the same first nonempty pattern for picks and
                // sweeps, without cloning the faces during a physics step.
                let mut boxes = Vec::new();
                for pattern in dynamic_patterns {
                    for part in &pattern.parts {
                        if part.aabbs.is_empty() || !self.matches_part(part, pos, space) {
                            continue;
                        }
                        if let Some((rotation, slabs)) = sweep.as_mut() {
                            if let Some(slab) = part.collision_slab {
                                let turned = if part.world_space {
                                    Some(slab)
                                } else {
                                    slab.turned(rotation)
                                };
                                if let Some(slab) = turned {
                                    slabs.push(slab);
                                    continue;
                                }
                            }
                            if !part.world_space && **rotation != BlockRotation::default() {
                                boxes.extend(
                                    part.aabbs
                                        .iter()
                                        .map(|b| rotation.rotate_aabb(b, true, true)),
                                );
                                continue;
                            }
                        }
                        boxes.extend_from_slice(&part.aabbs);
                    }
                    if !boxes.is_empty() || sweep.as_ref().is_some_and(|(_, s)| !s.is_empty()) {
                        return boxes;
                    }
                }
                self.aabbs.clone()
            } else {
                (self.dynamic_fn.as_ref().unwrap())(pos.to_owned(), space, registry).1
            }
        } else {
            self.aabbs.clone()
        };
        if let Some((rotation, _)) = sweep {
            if *rotation != BlockRotation::default() {
                for b in &mut boxes {
                    *b = rotation.rotate_aabb(b, true, true);
                }
            }
        }
        boxes
    }

    pub fn get_faces(
        &self,
        pos: &Vec3<i32>,
        space: &dyn VoxelAccess,
        registry: &Registry,
    ) -> Vec<BlockFace> {
        if self.branch.is_some() || self.branch_shell {
            // The mesher lays a branch out from its neighbours; the faces
            // here are the textures it wears.
            return self.faces.clone();
        }
        if self.is_dynamic {
            if let Some(dynamic_patterns) = &self.dynamic_patterns {
                for pattern in dynamic_patterns {
                    let (faces, _, __) = self.evaluate_dynamic_pattern(pattern, pos, space);
                    if faces.len() > 0 {
                        return faces.to_owned();
                    }
                }
                return self.faces.clone();
            }

            (self.dynamic_fn.as_ref().unwrap())(pos.to_owned(), space, registry).0
        } else {
            self.faces.clone()
        }
    }

    pub fn get_torch_light_level(&self, color: &LightColor) -> u32 {
        match *color {
            LightColor::Red => self.red_light_level,
            LightColor::Green => self.green_light_level,
            LightColor::Blue => self.blue_light_level,
            LightColor::Sunlight => 0,
        }
    }

    /// Get torch light level considering dynamic patterns (if any)
    pub fn get_torch_light_level_at(
        &self,
        pos: &Vec3<i32>,
        space: &dyn VoxelAccess,
        color: &LightColor,
    ) -> u32 {
        // Check if we have dynamic patterns with light levels. A part answers
        // only if it defines this colour, so the others are passed over
        // before their rule is read, and so is every part guarded on a stage
        // the voxel is not at: a staged emitter (a wire glowing by its power)
        // carries a part per stage, nearly all of which could never match.
        if let Some(dynamic_patterns) = &self.dynamic_patterns {
            let stage = space.get_voxel_stage(pos.0, pos.1, pos.2);
            for pattern in dynamic_patterns {
                for part in &pattern.parts {
                    let level = match *color {
                        LightColor::Red => part.red_light_level,
                        LightColor::Green => part.green_light_level,
                        LightColor::Blue => part.blue_light_level,
                        LightColor::Sunlight => None,
                    };
                    let Some(level) = level else {
                        continue;
                    };
                    if Self::stage_may_match(&part.rule, stage)
                        && self.matches_part(part, pos, space)
                    {
                        return level;
                    }
                }
            }
        }

        // Fall back to static light levels
        self.get_torch_light_level(color)
    }

    pub fn get_rotated_transparency(&self, rotation: &BlockRotation) -> [bool; 6] {
        rotation.rotate_transparency(self.is_transparent)
    }

    /// The rotation a voxel of this block holding `raw` is drawn and collides
    /// at: the identity for a block whose rotation bits are state.
    pub fn rotation_of(&self, raw: u32) -> BlockRotation {
        if self.rotation_bits_are_state {
            BlockRotation::default()
        } else {
            BlockUtils::extract_rotation(raw)
        }
    }

    /// Evaluate the dynamic pattern and return the combined faces and AABBs based on the rules.
    fn evaluate_dynamic_pattern(
        &self,
        pattern: &BlockDynamicPattern,
        pos: &Vec3<i32>,
        space: &dyn VoxelAccess,
    ) -> (Vec<BlockFace>, Vec<AABB>, [bool; 6]) {
        let mut combined_faces = Vec::new();
        let mut combined_aabbs = Vec::new();
        let mut combined_transparency = [false; 6];

        for part in &pattern.parts {
            if self.matches_part(part, pos, space) {
                combined_faces.extend(part.faces.clone());
                combined_aabbs.extend(part.aabbs.clone());
                for (i, &is_transparent) in part.is_transparent.iter().enumerate() {
                    combined_transparency[i] = combined_transparency[i] || is_transparent;
                }
            }
        }

        (combined_faces, combined_aabbs, combined_transparency)
    }

    /// The stage `rule` requires of the voxel it is evaluated at, if it
    /// requires one: a simple rule at offset zero naming a stage, alone or
    /// inside an `And`. Reading it costs no voxel lookup.
    fn self_stage_guard(rule: &BlockRule) -> Option<u32> {
        match rule {
            BlockRule::Simple(simple_rule) if simple_rule.offset == Vec3(0, 0, 0) => {
                simple_rule.stage
            }
            BlockRule::Combination {
                logic: BlockRuleLogic::And,
                rules,
            } => rules.iter().find_map(Self::self_stage_guard),
            _ => None,
        }
    }

    /// False only when `rule` cannot match a voxel at `stage`.
    fn stage_may_match(rule: &BlockRule, stage: u32) -> bool {
        Self::self_stage_guard(rule).map_or(true, |guard| guard == stage)
    }

    fn matches_part(
        &self,
        part: &BlockConditionalPart,
        pos: &Vec3<i32>,
        space: &dyn VoxelAccess,
    ) -> bool {
        if matches!(part.rule, BlockRule::None) {
            return true;
        }
        // Keep rotated slabs on exactly the neighbours the mesher tests.
        // Existing parts without a slab retain their rule convention.
        let yaw = if self.y_rotatable && !part.world_space && part.collision_slab.is_some() {
            match self.rotation_of(space.get_raw_voxel(pos.0, pos.1, pos.2)) {
                BlockRotation::PX(a)
                | BlockRotation::NX(a)
                | BlockRotation::PY(a)
                | BlockRotation::NY(a)
                | BlockRotation::PZ(a)
                | BlockRotation::NZ(a) => a,
            }
        } else {
            0.
        };
        Self::evaluate_rule(&part.rule, pos, space, yaw)
    }

    fn evaluate_rule(rule: &BlockRule, pos: &Vec3<i32>, space: &dyn VoxelAccess, yaw: f32) -> bool {
        match rule {
            BlockRule::None => true,
            BlockRule::Simple(simple_rule) => {
                let Vec3(x, y, z) = simple_rule.offset;
                let (x, z) = if yaw != 0. && (x != 0 || z != 0) {
                    // Mirrors voxelize_mesher::rotate_offset_y.
                    let (sin, cos) = yaw.sin_cos();
                    (
                        (x as f32 * cos - z as f32 * sin).round() as i32,
                        (x as f32 * sin + z as f32 * cos).round() as i32,
                    )
                } else {
                    (x, z)
                };
                let (vx, vy, vz) = (x + pos.0, y + pos.1, z + pos.2);

                let id_match = simple_rule.id.map_or(true, |rule_id| {
                    let id = space.get_voxel(vx, vy, vz);
                    id == rule_id
                });

                let rotation_match = simple_rule.rotation.as_ref().map_or(true, |rule_rotation| {
                    let rotation = space.get_voxel_rotation(vx, vy, vz);
                    rotation == *rule_rotation
                });

                let stage_match = simple_rule.stage.map_or(true, |rule_stage| {
                    let stage = space.get_voxel_stage(vx, vy, vz);
                    stage == rule_stage
                });

                id_match && rotation_match && stage_match
            }
            BlockRule::Combination { logic, rules } => {
                match logic {
                    BlockRuleLogic::And => rules
                        .iter()
                        .all(|rule| Self::evaluate_rule(rule, pos, space, yaw)),
                    BlockRuleLogic::Or => rules
                        .iter()
                        .any(|rule| Self::evaluate_rule(rule, pos, space, yaw)),
                    BlockRuleLogic::Not => !rules
                        .iter()
                        .any(|rule| Self::evaluate_rule(rule, pos, space, yaw)),
                    // Extend with other logic types as needed
                }
            }
        }
    }

    pub fn to_mesher_block(&self) -> voxelize_mesher::Block {
        voxelize_mesher::Block {
            id: self.id,
            name: self.name.clone(),
            name_lower: self.name.to_lowercase(),
            rotatable: self.rotatable,
            y_rotatable: self.y_rotatable,
            is_empty: self.is_empty,
            is_fluid: self.is_fluid,
            is_waterloggable: self.is_waterloggable,
            is_waterlogging_fluid: self.is_waterlogging_fluid,
            is_opaque: self.is_opaque,
            is_see_through: self.is_see_through,
            is_transparent: self.is_transparent,
            transparent_standalone: self.transparent_standalone,
            standalone_face_depth: self.standalone_face_depth,
            occludes_fluid: self.occludes_fluid,
            light_attenuation: self.light_attenuation,
            is_plant: self.is_plant,
            smooth_light: self.smooth_light,
            stack_group: self.stack_group,
            is_animated: self.is_animated,
            faces: self.faces.iter().map(|f| f.to_mesher_face()).collect(),
            aabbs: self.aabbs.clone(),
            dynamic_patterns: self
                .dynamic_patterns
                .as_ref()
                .map(|patterns| patterns.iter().map(|p| p.to_mesher_pattern()).collect()),
            connected: self.connected.clone(),
            branch: self.branch.clone(),
            branch_sockets: self.branch_sockets.clone(),
            branch_shell: self.branch_shell,
            stage_faces: self
                .stage_faces
                .as_ref()
                .map(|alternate| voxelize_mesher::StageFaces {
                    mask: alternate.mask,
                    faces: alternate.faces.iter().map(|f| f.to_mesher_face()).collect(),
                }),
            tufts: self.tufts.as_ref().map(|tufts| voxelize_mesher::Tufts {
                faces: tufts.faces.iter().map(|f| f.to_mesher_face()).collect(),
                stage_faces: tufts
                    .stage_faces
                    .iter()
                    .map(|f| f.to_mesher_face())
                    .collect(),
                jitter: tufts.jitter,
                tilt: tufts.tilt,
            }),
        }
    }

    /// The faces a voxel of this block at `stage` wears: its stage faces
    /// while the stage holds any of their bits, its own otherwise.
    pub fn faces_at(&self, stage: u32) -> &[BlockFace] {
        match &self.stage_faces {
            Some(alternate) if stage & alternate.mask != 0 => &alternate.faces,
            _ => &self.faces,
        }
    }
}

/// Loose quads drawn over a cube where it meets the open air, mirroring the
/// mesher's `Tufts`: `faces` in the voxel's frame (corners may reach past the
/// cell), `stage_faces` worn instead while the stage picks the block's stage
/// faces (empty keeps `faces`), the largest per-axis nudge in blocks and the
/// largest lean from upright in radians.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tufts {
    pub faces: Vec<BlockFace>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub stage_faces: Vec<BlockFace>,
    pub jitter: f32,
    #[serde(default)]
    pub tilt: f32,
}

/// Faces a block wears in place of its own on a voxel whose stage holds any
/// of `mask`'s bits: the same cube in another look, as a canopy in flower
/// wears its blossoms over its leaves. Each face stands in for the block's
/// face toward the same side.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StageFaces {
    pub mask: u32,
    pub faces: Vec<BlockFace>,
}

#[derive(Clone, Serialize, Deserialize)]
pub enum YRotatableSegments {
    All,
    Eight,
    Four,
}

impl Default for YRotatableSegments {
    fn default() -> Self {
        Self::All
    }
}

fn default_ground_friction_multiplier() -> f32 {
    1.0
}

fn default_swim_speed_multiplier() -> f32 {
    1.0
}

impl BranchBlocks for Registry {
    fn branch_shape(&self, id: u32) -> Option<&BranchShape> {
        self.get_block_by_id(id).branch.as_ref()
    }

    fn branch_sockets(&self, id: u32) -> &[BranchSocket] {
        &self.get_block_by_id(id).branch_sockets
    }

    fn is_branch_shell(&self, id: u32) -> bool {
        self.get_block_by_id(id).branch_shell
    }
}

#[cfg(test)]
mod barrier_tests {
    use super::*;
    use crate::{Chunk, ChunkOptions};

    fn hurdles() -> [Block; 2] {
        let slab = AABB::create(0.0, 0.0, 0.375, 1.0, 1.0, 0.625);
        let patterned = Block::new("Hurdle")
            .id(9002)
            .dynamic_patterns(&[BlockDynamicPattern {
                parts: vec![BlockConditionalPart {
                    aabbs: vec![slab],
                    ..Default::default()
                }],
            }])
            .barrier_height(1.5)
            .build();
        let plain = Block::new("Low Hurdle")
            .id(9003)
            .aabbs(&[
                AABB::create(0.0, 0.0, 0.0, 1.0, 0.5, 1.0),
                AABB::create(0.25, 0.0, 0.25, 0.75, 2.0, 0.75),
            ])
            .barrier_height(1.5)
            .build();
        [patterned, plain]
    }

    #[test]
    fn a_barrier_raises_what_server_bodies_collide_with_and_keeps_the_declared_boxes() {
        let registry = Registry::new();
        let space = Chunk::new(
            "barrier",
            0,
            0,
            &ChunkOptions {
                size: 16,
                max_height: 16,
                sub_chunks: 1,
            },
        );
        let at = Vec3(1, 1, 1);
        for block in hurdles() {
            let declared = block.get_declared_aabbs(&at, &space, &registry);
            let collided = block.get_aabbs(&at, &space, &registry);
            assert!(!declared.is_empty(), "{}", block.name);
            assert_eq!(declared.len(), collided.len(), "{}", block.name);
            for (declared, collided) in declared.iter().zip(&collided) {
                assert_eq!(
                    collided.max_y,
                    declared.max_y.max(1.5),
                    "{}: a box rises to the barrier and a taller one keeps its top",
                    block.name
                );
                assert_eq!(
                    [
                        collided.min_x,
                        collided.min_y,
                        collided.min_z,
                        collided.max_x,
                        collided.max_z
                    ],
                    [
                        declared.min_x,
                        declared.min_y,
                        declared.min_z,
                        declared.max_x,
                        declared.max_z
                    ],
                    "{}: only the top moves",
                    block.name
                );
            }
        }
    }

    #[test]
    fn only_a_block_with_a_barrier_sends_one_to_clients() {
        let [hurdle, _] = hurdles();
        let open = Block::new("Crate").id(9004).build();
        assert_eq!(serde_json::to_value(&hurdle).unwrap()["barrierHeight"], 1.5);
        assert!(serde_json::to_value(&open)
            .unwrap()
            .get("barrierHeight")
            .is_none());
    }

    #[test]
    #[should_panic(expected = "turned onto its side")]
    fn a_block_that_can_lie_on_its_side_cannot_carry_a_barrier() {
        Block::new("Hurdle")
            .id(9002)
            .rotatable(true)
            .barrier_height(1.5)
            .build();
    }
}
