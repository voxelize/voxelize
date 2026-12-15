use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::{BlockUtils, LightColor, LightUtils, Registry, Vec3, VoxelAccess, VoxelUpdate, AABB};

use super::{BlockFace, BlockRotation};

#[derive(Debug, Clone)]
pub struct Neighbors {
    pub center: Vec3<i32>,
    data: [[u32; 2]; 27],
}

impl Neighbors {
    #[inline]
    fn offset_to_index(x: i32, y: i32, z: i32) -> usize {
        // Mirrors crates/mesher NeighborCache::offset_to_index: face dirs on
        // custom blocks (authored or rotation-derived) can step outside the
        // cached 3x3x3 neighborhood; clamp instead of indexing out of
        // bounds.
        let x = x.clamp(-1, 1);
        let y = y.clamp(-1, 1);
        let z = z.clamp(-1, 1);
        ((x + 1) + (y + 1) * 3 + (z + 1) * 9) as usize
    }

    pub fn populate(center: Vec3<i32>, space: &dyn VoxelAccess) -> Self {
        let mut data = [[0u32; 2]; 27];
        let Vec3(vx, vy, vz) = center;

        for x in -1..=1 {
            for y in -1..=1 {
                for z in -1..=1 {
                    let idx = Self::offset_to_index(x, y, z);
                    data[idx][0] = space.get_raw_voxel(vx + x, vy + y, vz + z);
                    data[idx][1] = space.get_raw_light(vx + x, vy + y, vz + z);
                }
            }
        }

        Self { data, center }
    }

    #[inline]
    fn get_data(&self, offset: &Vec3<i32>) -> [u32; 2] {
        let idx = Self::offset_to_index(offset.0, offset.1, offset.2);
        self.data[idx]
    }

    pub fn get_voxel(&self, offset: &Vec3<i32>) -> u32 {
        BlockUtils::extract_id(self.get_data(offset)[0])
    }

    pub fn get_rotation(&self, offset: &Vec3<i32>) -> BlockRotation {
        BlockUtils::extract_rotation(self.get_data(offset)[0])
    }

    pub fn get_stage(&self, offset: &Vec3<i32>) -> u32 {
        BlockUtils::extract_stage(self.get_data(offset)[0])
    }

    pub fn get_sunlight(&self, offset: &Vec3<i32>) -> u32 {
        LightUtils::extract_sunlight(self.get_data(offset)[1])
    }

    pub fn get_torch_light(&self, offset: &Vec3<i32>, color: &LightColor) -> u32 {
        let light = self.get_data(offset)[1];
        match *color {
            LightColor::Red => LightUtils::extract_red_light(light),
            LightColor::Green => LightUtils::extract_green_light(light),
            LightColor::Blue => LightUtils::extract_blue_light(light),
            LightColor::Sunlight => panic!("Getting torch light of Sunlight!"),
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockSimpleRule {
    pub offset: Vec3<i32>,
    pub id: Option<u32>,
    pub rotation: Option<BlockRotation>,
    pub stage: Option<u32>,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum BlockRule {
    #[default]
    None,
    Simple(BlockSimpleRule),
    Combination {
        logic: BlockRuleLogic,
        rules: Vec<BlockRule>,
    },
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BlockRuleLogic {
    And,
    Or,
    Not,
    // Extend with other logic types as needed
}

/// Upright rectangular prism for body sweeps. `start` and `end` are
/// the centers of its two ends in local XZ coordinates. `half_width`
/// is measured perpendicular to that line, in voxel units.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollisionSlab {
    pub start: [f32; 2],
    pub end: [f32; 2],
    pub half_width: f32,
    pub min_y: f32,
    pub max_y: f32,
}

impl CollisionSlab {
    pub(crate) fn validate(&self, name: &str, fixed: bool) {
        let length = (self.end[0] - self.start[0]).hypot(self.end[1] - self.start[1]);
        assert!(
            length.is_finite()
                && length > f32::EPSILON
                && self.half_width.is_finite()
                && self.half_width > 0.
                && self.min_y.is_finite()
                && self.max_y.is_finite()
                && self.min_y < self.max_y,
            "block {name}: invalid collision slab {self:?}, use distinct finite XZ endpoints, positive half-width and increasing finite Y bounds"
        );
        // The sweep searches one cell beyond the body's path. Test the
        // actual corners, so a slab reaching the last supported cell isn't
        // refused for its width parallel to that cell's edge.
        let reach = crate::SWEEP_REACH as f32;
        let turns = if fixed { 1 } else { super::Y_ROT_SEGMENTS };
        let in_range = (0..turns).all(|yaw| {
            let slab = self.turned(&BlockRotation::encode(0, yaw)).unwrap();
            let dx = slab.end[0] - slab.start[0];
            let dz = slab.end[1] - slab.start[1];
            let scale = slab.half_width / dx.hypot(dz);
            let pad = [dz.abs() * scale, dx.abs() * scale];
            [slab.start, slab.end]
                .into_iter()
                .all(|point| (0..2).all(|i| (point[i] - 0.5).abs() + pad[i] <= 0.5 + reach + 1e-6))
        });
        assert!(
            in_range && self.min_y >= -reach && self.max_y <= 1. + reach,
            "block {name}: collision slab {self:?} exceeds sweep reach, split it across cells"
        );
    }

    /// Side-mounted geometry uses the part's ordinary fallback boxes.
    pub(super) fn turned(self, rotation: &BlockRotation) -> Option<Self> {
        if !matches!(rotation, BlockRotation::PY(_) | BlockRotation::NY(_)) {
            return None;
        }
        // Use the same plane for both endpoints: the f32 sine of a half
        // turn isn't zero. Height must never tip a horizontal segment.
        let mut start = [self.start[0], 0., self.start[1]];
        let mut end = [self.end[0], 0., self.end[1]];
        rotation.rotate_node(&mut start, true, true);
        rotation.rotate_node(&mut end, true, true);
        let (min_y, max_y) = if matches!(rotation, BlockRotation::NY(_)) {
            (1. - self.max_y, 1. - self.min_y)
        } else {
            (self.min_y, self.max_y)
        };
        Some(Self {
            start: [start[0], start[2]],
            end: [end[0], end[2]],
            min_y,
            max_y,
            ..self
        })
    }
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BlockConditionalPart {
    #[serde(default)]
    pub rule: BlockRule,
    #[serde(default)]
    pub faces: Vec<BlockFace>,
    #[serde(default)]
    pub aabbs: Vec<AABB>,
    /// Replaces this part's boxes during upright movement sweeps only.
    /// Keep boxes for picking, placement and side-mounted rotations.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collision_slab: Option<CollisionSlab>,
    #[serde(default)]
    pub is_transparent: [bool; 6],
    #[serde(default)]
    pub is_passable: Option<bool>,
    #[serde(default)]
    pub red_light_level: Option<u32>,
    #[serde(default)]
    pub green_light_level: Option<u32>,
    #[serde(default)]
    pub blue_light_level: Option<u32>,
    #[serde(default)]
    pub world_space: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockDynamicPattern {
    pub parts: Vec<BlockConditionalPart>,
}

#[cfg(test)]
mod slab_tests {
    use super::*;
    use crate::Block;

    struct Cell(BlockRotation);
    impl VoxelAccess for Cell {
        fn get_raw_voxel(&self, _: i32, _: i32, _: i32) -> u32 {
            BlockUtils::insert_rotation(1, &self.0)
        }
    }

    const SLAB: CollisionSlab = CollisionSlab {
        start: [0., 0.],
        end: [1., 1.],
        half_width: 0.1,
        min_y: 0.,
        max_y: 1.,
    };

    #[test]
    fn sweep_replaces_only_the_tagged_part_and_keeps_its_pick_boxes() {
        let part = BlockConditionalPart {
            aabbs: vec![AABB::new().build()],
            ..Default::default()
        };
        let pattern = BlockDynamicPattern {
            parts: vec![
                part.clone(),
                BlockConditionalPart {
                    collision_slab: Some(SLAB),
                    ..part
                },
            ],
        };
        let wire = serde_json::to_value(&pattern).unwrap();
        assert!(wire["parts"][0].get("collisionSlab").is_none());
        assert_eq!(wire["parts"][1]["collisionSlab"]["end"][0], 1.);
        let block = Block::new("Divider")
            .id(1)
            .dynamic_patterns(&[pattern])
            .barrier_height(1.5)
            .build();
        let mut registry = Registry::new();
        registry.register_block(&block);
        let p = Vec3(3, 2, 1);
        let space = Cell(BlockRotation::encode(0, 4));
        let (boxes, slabs) = block.get_sweep_aabbs(&p, &space, &registry);
        assert_eq!((boxes.len(), slabs.len()), (1, 1));
        assert_eq!(slabs[0].max_y, 1.5);
        assert_eq!(boxes[0].max_y, 1.5);
        assert!((slabs[0].start[0] + slabs[0].start[1] - 1.).abs() < 1e-5);
        assert_eq!(block.get_declared_aabbs(&p, &space, &registry).len(), 2);
        let side = Cell(BlockRotation::PX(0.));
        let (boxes, slabs) = block.get_sweep_aabbs(&p, &side, &registry);
        assert_eq!((boxes.len(), slabs.len()), (2, 0));
    }

    #[test]
    fn world_parts_stay_fixed_beside_a_turned_slab() {
        let local = AABB::create(0.1, 0., 0.6, 0.2, 0.75, 0.9);
        let bounds = |b: &AABB| [b.min_x, b.min_y, b.min_z, b.max_x, b.max_y, b.max_z];
        let fixed = BlockConditionalPart {
            world_space: true,
            aabbs: vec![local.clone()],
            ..Default::default()
        };
        let slab = CollisionSlab {
            min_y: 0.125,
            max_y: 0.75,
            ..SLAB
        };
        let block = Block::new("Divider")
            .id(1)
            .rotatable(true)
            .y_rotatable(true)
            .dynamic_patterns(&[BlockDynamicPattern {
                parts: vec![
                    fixed.clone(),
                    BlockConditionalPart {
                        collision_slab: Some(slab),
                        ..fixed.clone()
                    },
                    BlockConditionalPart {
                        collision_slab: Some(slab),
                        world_space: false,
                        ..fixed
                    },
                ],
            }])
            .build();
        let registry = Registry::new();
        let p = Vec3(3, 2, 1);
        for axis in 0..6 {
            for yaw in 0..crate::Y_ROT_SEGMENTS {
                let space = Cell(BlockRotation::encode(axis, yaw));
                let (boxes, slabs) = block.get_sweep_aabbs(&p, &space, &registry);
                assert_eq!(bounds(&boxes[0]), bounds(&local));
                assert_eq!(slabs[0], slab);
                if axis <= 1 {
                    assert_eq!((boxes.len(), slabs.len()), (1, 2));
                    assert_eq!(slabs[1].min_y, if axis == 0 { 0.125 } else { 0.25 });
                    assert_eq!(slabs[1].max_y, if axis == 0 { 0.75 } else { 0.875 });
                } else {
                    assert_eq!((boxes.len(), slabs.len()), (2, 1));
                    assert_eq!(
                        bounds(&boxes[1]),
                        bounds(&space.0.rotate_aabb(&local, true, true))
                    );
                }
            }
        }
    }

    #[test]
    fn reach_uses_real_corners_and_fixed_parts_do_not_turn() {
        CollisionSlab {
            start: [-1., 0.5],
            end: [2., 0.5],
            ..SLAB
        }
        .validate("Divider", false);
        CollisionSlab {
            start: [-0.9, -0.9],
            end: [1.9, 1.9],
            ..SLAB
        }
        .validate("Divider", true);
    }

    #[test]
    #[should_panic(expected = "valid fallback boxes")]
    fn a_slab_requires_a_pickable_fallback() {
        Registry::new().register_block(
            &Block::new("Divider")
                .dynamic_patterns(&[BlockDynamicPattern {
                    parts: vec![BlockConditionalPart {
                        aabbs: vec![AABB::empty()],
                        collision_slab: Some(SLAB),
                        ..Default::default()
                    }],
                }])
                .build(),
        );
    }

    #[test]
    #[should_panic(expected = "exceeds sweep reach")]
    fn a_turn_must_not_take_a_slab_outside_the_sweep() {
        CollisionSlab {
            start: [-0.9, -0.9],
            end: [1.9, 1.9],
            ..SLAB
        }
        .validate("Divider", false);
    }

    #[test]
    #[should_panic(expected = "distinct finite XZ endpoints")]
    fn a_zero_length_slab_is_invalid() {
        CollisionSlab {
            end: SLAB.start,
            ..SLAB
        }
        .validate("Divider", false);
    }
}

impl BlockDynamicPattern {
    pub fn to_mesher_pattern(&self) -> voxelize_mesher::BlockDynamicPattern {
        voxelize_mesher::BlockDynamicPattern {
            parts: self.parts.iter().map(|p| p.to_mesher_part()).collect(),
        }
    }
}

impl BlockConditionalPart {
    pub fn to_mesher_part(&self) -> voxelize_mesher::BlockConditionalPart {
        voxelize_mesher::BlockConditionalPart {
            rule: self.rule.to_mesher_rule(),
            faces: self.faces.iter().map(|f| f.to_mesher_face()).collect(),
            aabbs: self.aabbs.clone(),
            is_transparent: self.is_transparent,
            world_space: self.world_space,
        }
    }
}

impl BlockRule {
    pub fn to_mesher_rule(&self) -> voxelize_mesher::BlockRule {
        match self {
            BlockRule::None => voxelize_mesher::BlockRule::None,
            BlockRule::Simple(simple) => {
                voxelize_mesher::BlockRule::Simple(voxelize_mesher::BlockSimpleRule {
                    offset: [simple.offset.0, simple.offset.1, simple.offset.2],
                    id: simple.id,
                    rotation: simple.rotation.as_ref().map(|r| {
                        let (rot, y_rot) = BlockRotation::decode(r);
                        voxelize_mesher::BlockRotation::encode(rot, y_rot)
                    }),
                    stage: simple.stage,
                })
            }
            BlockRule::Combination { logic, rules } => voxelize_mesher::BlockRule::Combination {
                logic: match logic {
                    BlockRuleLogic::And => voxelize_mesher::BlockRuleLogic::And,
                    BlockRuleLogic::Or => voxelize_mesher::BlockRuleLogic::Or,
                    BlockRuleLogic::Not => voxelize_mesher::BlockRuleLogic::Not,
                },
                rules: rules.iter().map(|r| r.to_mesher_rule()).collect(),
            },
        }
    }
}

/// Serializable struct representing block data.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum SupportRequirement {
    /// No automatic support checks.
    #[default]
    None,
    /// Cleared (set to air) if the voxel immediately below is empty, passable, or fluid.
    /// Classic plant / carpet / snow-layer behavior. Uses the existing `active_fn`
    /// neighbor-activation path in `ChunkUpdatingSystem`.
    SolidBelow,
    /// Cleared (set to air) when the voxel this block is mounted on stops being
    /// solid. The mount direction is derived from the block's own rotation:
    /// PY/NY hang on the voxel below, PX on the voxel at -x, NX at +x, PZ at
    /// -z, and NZ at +z (matching how placement encodes the clicked face
    /// normal). Torches and other wall-mountable blocks use this.
    Attached,
}

/// Shared support test used by [`SupportRequirement`] variants and game code.
pub fn voxel_has_solid_support_toward(
    pos: &Vec3<i32>,
    offset: &Vec3<i32>,
    space: &dyn VoxelAccess,
    registry: &Registry,
) -> bool {
    let support_id = space.get_voxel(pos.0 + offset.0, pos.1 + offset.1, pos.2 + offset.2);
    if registry.is_air(support_id) {
        return false;
    }
    let support = registry.get_block_by_id(support_id);
    !(support.is_empty || support.is_passable || support.is_fluid)
}

/// Shared support test used by [`SupportRequirement::SolidBelow`] and game code.
pub fn voxel_has_solid_support_below(
    pos: &Vec3<i32>,
    space: &dyn VoxelAccess,
    registry: &Registry,
) -> bool {
    voxel_has_solid_support_toward(pos, &Vec3(0, -1, 0), space, registry)
}

/// The voxel offset a rotation-mounted block leans on, matching the rotation
/// that placement derives from the clicked face normal: a block placed against
/// the +x face of a wall carries `PX`, so its support sits at -x.
pub fn attachment_support_offset(rotation: &BlockRotation) -> Vec3<i32> {
    match rotation {
        BlockRotation::PX(_) => Vec3(-1, 0, 0),
        BlockRotation::NX(_) => Vec3(1, 0, 0),
        BlockRotation::PZ(_) => Vec3(0, 0, -1),
        BlockRotation::NZ(_) => Vec3(0, 0, 1),
        BlockRotation::PY(_) | BlockRotation::NY(_) => Vec3(0, -1, 0),
    }
}

pub(super) fn solid_below_support_fns() -> (
    Arc<dyn Fn(Vec3<i32>, &dyn VoxelAccess, &Registry) -> u64 + Send + Sync>,
    Arc<dyn Fn(Vec3<i32>, &dyn VoxelAccess, &Registry) -> Vec<VoxelUpdate> + Send + Sync>,
) {
    let ticker =
        Arc::new(|_pos: Vec3<i32>, _space: &dyn VoxelAccess, _reg: &Registry| -> u64 { 1 });
    let updater = Arc::new(
        |pos: Vec3<i32>, space: &dyn VoxelAccess, reg: &Registry| -> Vec<VoxelUpdate> {
            if voxel_has_solid_support_below(&pos, space, reg) {
                Vec::new()
            } else {
                vec![(pos, 0)]
            }
        },
    );
    (ticker, updater)
}

pub(super) fn attached_support_fns() -> (
    Arc<dyn Fn(Vec3<i32>, &dyn VoxelAccess, &Registry) -> u64 + Send + Sync>,
    Arc<dyn Fn(Vec3<i32>, &dyn VoxelAccess, &Registry) -> Vec<VoxelUpdate> + Send + Sync>,
) {
    let ticker =
        Arc::new(|_pos: Vec3<i32>, _space: &dyn VoxelAccess, _reg: &Registry| -> u64 { 1 });
    let updater = Arc::new(
        |pos: Vec3<i32>, space: &dyn VoxelAccess, reg: &Registry| -> Vec<VoxelUpdate> {
            let rotation = space.get_voxel_rotation(pos.0, pos.1, pos.2);
            let offset = attachment_support_offset(&rotation);
            if voxel_has_solid_support_toward(&pos, &offset, space, reg) {
                Vec::new()
            } else {
                vec![(pos, 0)]
            }
        },
    );
    (ticker, updater)
}
