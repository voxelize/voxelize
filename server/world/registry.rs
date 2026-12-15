use std::sync::Arc;

use hashbrown::{HashMap, HashSet};
use log::info;
use serde::{Deserialize, Serialize};

use crate::{BlockFace, BlockUtils, Vec3, VoxelAccess, VoxelUpdate};

use super::voxels::{assert_coupled_blocks_consistent, Block};

/// Serializable struct representing a UV coordinate.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UV {
    /// Starting u-coordinate.
    pub start_u: f32,

    /// Ending u-coordinate.
    pub end_u: f32,

    /// Starting v-coordinate.
    pub start_v: f32,

    /// Ending v-coordinate.
    pub end_v: f32,
}

impl Default for UV {
    fn default() -> Self {
        Self {
            start_u: 0.0,
            end_u: 1.0,
            start_v: 0.0,
            end_v: 1.0,
        }
    }
}

/// Compact per-block facts consulted for every voxel in the lighting hot
/// paths. Indexed by block ID so `Lights` can skip the full `Block` hashmap
/// lookup, rotation decode, and dynamic-pattern probing for the overwhelming
/// majority of voxels. Values mirror `Block` exactly; blocks that need the
/// slow path (dynamic light patterns, rotatable transparency) are flagged.
#[derive(Debug, Clone, Copy, Default)]
pub struct LightPassInfo {
    pub is_opaque: bool,
    pub is_transparent: [bool; 6],
    pub light_attenuation: u8,
    /// Torch-light levels taken off red, green and blue on entering the
    /// block ([`Block::light_filter`]).
    pub light_filter: [u8; 3],
    pub emits_torch_light: bool,
    pub red_light_level: u32,
    pub green_light_level: u32,
    pub blue_light_level: u32,
    /// Transparency depends on the stored rotation, so the rotation must be
    /// decoded per voxel.
    pub is_rotation_dependent: bool,
    /// Light levels come from dynamic patterns, so the full block query must
    /// run per voxel.
    pub has_dynamic_light: bool,
}

/// A collection of blocks to use in a Voxelize server. One server has one
/// registry and one registry only. Once a registry is added to a server, it cannot be changed.
#[derive(Default, Clone)]
pub struct Registry {
    /// Block records, name -> Block.
    pub blocks_by_name: HashMap<String, Block>,

    /// Block records, id -> Block.
    pub blocks_by_id: HashMap<u32, Block>,

    /// List of textures that this registry has. Textures are then applied onto block sides.
    pub textures: HashSet<(u32, usize, bool)>,

    /// Light-pass lookup table indexed by block ID, maintained by
    /// `record_block` so it is always in sync with `blocks_by_id`.
    pub light_pass_lut: Arc<Vec<LightPassInfo>>,

    /// Map of ID -> name.
    name_map: HashMap<u32, String>,

    /// Map of name -> ID.
    type_map: HashMap<String, u32>,

    /// The block waterlogged voxels are filled with, claimed by whichever
    /// block sets `is_waterlogging_fluid`.
    waterlogging_fluid_id: Option<u32>,

    /// Whether any registered block declares `coupled_parts`, so the update
    /// intake can skip the coupled-unit pass entirely for registries that
    /// have none.
    has_coupled_blocks: bool,

    /// The ids of the blocks whose boxes take up a voxel or more beyond
    /// their own ([`Block::is_wide`]), in ascending order.
    wide_block_ids: Vec<u32>,

    /// The registry as the mesher reads it (`mesher_registry`), made on
    /// first use and shared by every clone. Anything that changes a block
    /// takes a fresh cell (`forget_mesher_registry`), so two registries that
    /// hold the same cell hold the same blocks.
    mesher_registry: Arc<std::sync::OnceLock<Arc<voxelize_mesher::Registry>>>,
}

impl Registry {
    /// Create a registry instance. By default, the "Air" block is registered at ID of 0.
    pub fn new() -> Self {
        let air = Block::new("Air")
            .is_empty(true)
            .is_passable(true)
            .is_x_transparent(true)
            .is_y_transparent(true)
            .is_z_transparent(true)
            .aabbs(&[])
            .build();

        let mut instance = Self::default();
        instance.record_block(&air);

        instance
    }

    /// Give air a ticker and an updater: what an emptied voxel does next.
    ///
    /// The updater must not write a neighbor back as it reads it to "wake"
    /// it. The engine already asks the ticker of every active block beside a
    /// committed write, and a write equal to what stands is skipped when it
    /// commits, so such a write wakes nothing. Planned from the world as it
    /// stood, it can only undo a newer write to that neighbor, or take the
    /// neighbor's own proposal out of the tick's plan, where the first
    /// proposal for a voxel is the one kept.
    pub fn register_air_active_fn<
        F1: Fn(Vec3<i32>, &dyn VoxelAccess, &Registry) -> u64 + 'static + Send + Sync,
        F2: Fn(Vec3<i32>, &dyn VoxelAccess, &Registry) -> Vec<VoxelUpdate> + 'static + Send + Sync,
    >(
        &mut self,
        active_ticker: F1,
        active_updater: F2,
    ) {
        let mut air = self.blocks_by_id.remove(&0).unwrap();

        air.active_ticker = Some(Arc::new(active_ticker));
        air.active_updater = Some(Arc::new(active_updater));
        air.is_active = true;

        self.record_block(&air);
    }

    /// Drops the mesher's copy of the blocks; the next mesh builds one from
    /// the blocks as they now are.
    fn forget_mesher_registry(&mut self) {
        self.mesher_registry = Arc::default();
    }

    /// Whether `other` holds the same blocks as this registry: it is a clone
    /// of it (or it of this), with no block recorded on either since.
    pub fn has_same_blocks_as(&self, other: &Registry) -> bool {
        Arc::ptr_eq(&self.mesher_registry, &other.mesher_registry)
    }

    /// Generate the UV coordinates of the blocks. Call this before the server starts!
    ///
    /// Also the registry's last chance to refuse a mis-declared block set:
    /// coupled units are checked here so a one-sided or anchorless pair
    /// fails the server at startup rather than a player in the world.
    pub fn generate(&mut self) {
        assert_coupled_blocks_consistent(self);
        // The face ranges written below are what the mesher reads.
        self.forget_mesher_registry();

        // Slots are handed out in block-id order, faces in declared order and
        // groups by first use, so every process lays out the same atlas. The
        // ranges ship in INIT, and a reconnecting client compares them against
        // the ones it already drew its atlas with.
        let mut all_blocks = self.blocks_by_id.values_mut().collect::<Vec<_>>();
        all_blocks.sort_unstable_by_key(|block| block.id);

        let mut texture_groups: Vec<String> = Vec::new();
        let mut seen_groups: HashSet<String> = HashSet::new();
        let mut ungrouped_faces = 0;

        for block in all_blocks.iter() {
            let stage_faces = block
                .stage_faces
                .iter()
                .flat_map(|stage| stage.faces.iter());
            let tufts = block
                .tufts
                .iter()
                .flat_map(|tufts| tufts.faces.iter().chain(tufts.stage_faces.iter()));
            for face in block.faces.iter().chain(stage_faces).chain(tufts) {
                if face.independent || face.isolated {
                    continue;
                }

                if let Some(group) = &face.texture_group {
                    if seen_groups.insert(group.clone()) {
                        texture_groups.push(group.clone());
                    }
                } else {
                    ungrouped_faces += 1;
                }
            }
        }

        let total_slots = texture_groups.len() + ungrouped_faces;

        if total_slots == 0 {
            return;
        }

        let mut count_per_side = 1.0;
        let sqrt = (total_slots as f32).sqrt().ceil();
        while count_per_side < sqrt {
            count_per_side *= 2.0;
        }

        let count_per_side = count_per_side as usize;
        let offset = 1.0 / (count_per_side as f32 * 4.0);

        let mut group_uvs: HashMap<String, UV> = HashMap::new();
        let mut row = 0;
        let mut col = 0;

        let mut allocate_slot = || {
            if col >= count_per_side {
                col = 0;
                row += 1;
            }

            let start_x = col as f32;
            let start_y = row as f32;

            let start_u = start_x / count_per_side as f32 + offset;
            let end_u = (start_x + 1.0) / count_per_side as f32 - offset;
            let start_v = start_y / count_per_side as f32 + offset;
            let end_v = (start_y + 1.0) / count_per_side as f32 - offset;

            col += 1;

            UV {
                start_u,
                end_u,
                start_v,
                end_v,
            }
        };

        for group in &texture_groups {
            group_uvs.insert(group.clone(), allocate_slot());
        }

        for block in all_blocks {
            let stage_faces = block
                .stage_faces
                .iter_mut()
                .flat_map(|stage| stage.faces.iter_mut());
            let tufts = block
                .tufts
                .iter_mut()
                .flat_map(|tufts| tufts.faces.iter_mut().chain(tufts.stage_faces.iter_mut()));
            for face in block.faces.iter_mut().chain(stage_faces).chain(tufts) {
                if face.independent || face.isolated {
                    continue;
                }

                if let Some(group) = &face.texture_group {
                    if let Some(uv) = group_uvs.get(group) {
                        face.range = uv.clone();
                    }
                } else {
                    face.range = allocate_slot();
                }
            }

            if let Some(dynamic_patterns) = block.dynamic_patterns.as_mut() {
                for pattern in dynamic_patterns {
                    for part in &mut pattern.parts {
                        for face in &mut part.faces {
                            let existing = block.faces.iter().find(|f| f.name == face.name);
                            if let Some(e) = existing {
                                face.range = e.range.clone();
                                face.texture_group = e.texture_group.clone();
                            }
                        }
                    }
                }
            }
        }

        self.blocks_by_id.values().for_each(|block| {
            let block_by_name = self
                .blocks_by_name
                .get_mut(&block.name.to_lowercase())
                .unwrap();
            block_by_name.faces = block.faces.clone();
            block_by_name.stage_faces = block.stage_faces.clone();
            block_by_name.tufts = block.tufts.clone();
            block_by_name.dynamic_patterns = block.dynamic_patterns.clone();
        });
    }

    #[inline]
    pub fn light_pass_info(&self, id: u32) -> LightPassInfo {
        // Fast light-pass facts for a block ID. Unknown IDs resolve to air
        // (index 0), mirroring `get_block_by_id`'s fallback.
        self.light_pass_lut
            .get(id as usize)
            .or_else(|| self.light_pass_lut.first())
            .copied()
            .unwrap_or_default()
    }

    /// Register multiple blocks into this world. The block ID's are assigned to the length of the blocks at registration.
    pub fn register_blocks(&mut self, blocks: &[Block]) {
        blocks.into_iter().for_each(|block| {
            self.register_block(block);
        });
    }

    /// Register a block into this world. The block ID is assigned to the length of the blocks registered.
    pub fn register_block(&mut self, block: &Block) {
        for pattern in block.dynamic_patterns.iter().flatten() {
            for part in &pattern.parts {
                if let Some(slab) = part.collision_slab {
                    slab.validate(
                        &block.name,
                        part.world_space || block.rotation_bits_are_state,
                    );
                    assert!(
                        !part.aabbs.is_empty()
                            && part.aabbs.iter().all(|b| {
                                [(b.min_x, b.max_x), (b.min_y, b.max_y), (b.min_z, b.max_z)]
                                    .into_iter()
                                    .all(|(lo, hi)| lo.is_finite() && hi.is_finite() && lo < hi)
                            }),
                        "block {}: collision slab {slab:?} needs valid fallback boxes for picking and side rotations",
                        block.name
                    );
                    assert!(
                        !block
                            .barrier_height
                            .is_some_and(|h| h > 1. + crate::SWEEP_REACH as f32),
                        "block {}: collision slab barrier exceeds sweep reach",
                        block.name
                    );
                }
            }
        }
        let mut block = block.to_owned();

        if block.id == 0 {
            let mut next_available = 1;

            loop {
                if self.blocks_by_id.contains_key(&next_available) {
                    next_available += 1;
                } else {
                    break;
                }
            }

            block.id = next_available;
        }

        if self.blocks_by_id.contains_key(&block.id) {
            panic!("Duplicated key: {}-{}", block.name, block.id);
        }
        if let Some(existing) = self.blocks_by_name.get(&block.name.to_lowercase()) {
            panic!(
                "Duplicated block name: {} (ids {} and {}); the name-keyed client registry would lose one block",
                block.name, existing.id, block.id
            );
        }

        self.record_block(&block);
    }

    /// Applies a world's block overrides ([`BlockOverride`]) to this copy of
    /// the registry: each named block is changed and recorded again, so the
    /// light table and the mesher's copy follow. Fails, changing nothing, on
    /// a name the registry does not hold.
    pub fn apply_overrides(&mut self, overrides: &[super::voxels::BlockOverride]) -> Result<(), String> {
        let mut changed = Vec::with_capacity(overrides.len());
        for entry in overrides {
            let Some(block) = self.try_get_block_by_name(&entry.name) else {
                return Err(format!("block override names an unknown block: {}", entry.name));
            };
            let mut block = block.clone();
            entry.apply_to(&mut block);
            changed.push(block);
        }
        for block in changed {
            self.record_block(&block);
        }
        Ok(())
    }

    /// Get a block reference by block name. Panics on unknown names, so it is
    /// only suitable for world-build/terrain paths where a typo should fail
    /// fast. Runtime paths fed by client input (method handlers, commands)
    /// must use `try_get_block_by_name` and log-and-continue instead.
    pub fn get_block_by_name(&self, name: &str) -> &Block {
        self.blocks_by_name.get(&name.to_lowercase()).unwrap_or_else(|| {
            panic!("Block name not found: {name} (use try_get_block_by_name for client-supplied names)")
        })
    }

    /// Non-panicking variant of `get_block_by_name` for paths where an
    /// unknown name is recoverable.
    pub fn try_get_block_by_name(&self, name: &str) -> Option<&Block> {
        self.blocks_by_name.get(&name.to_lowercase())
    }

    /// Get a block reference by block ID. Returns Air if block ID not found.
    pub fn get_block_by_id(&self, id: u32) -> &Block {
        self.blocks_by_id
            .get(&id)
            .unwrap_or_else(|| self.blocks_by_id.get(&0).expect("Air block must exist"))
    }

    /// Get a block id by block name. Panics on unknown names; see
    /// `get_block_by_name` for when that is acceptable.
    pub fn get_id_by_name(&self, name: &str) -> u32 {
        *self.type_map.get(&name.to_lowercase()).unwrap_or_else(|| {
            panic!(
                "Block name not found: {name} (use try_get_id_by_name for client-supplied names)"
            )
        })
    }

    /// Non-panicking variant of `get_id_by_name` for paths where an unknown
    /// name is recoverable.
    pub fn try_get_id_by_name(&self, name: &str) -> Option<u32> {
        self.type_map.get(&name.to_lowercase()).copied()
    }

    /// Get block fluidity by id.
    pub fn get_fluiditiy_by_id(&self, id: u32) -> bool {
        self.get_block_by_id(id).is_fluid
    }

    /// Get block fluidity by name.
    pub fn get_fluiditiy_by_name(&self, name: &str) -> bool {
        self.get_block_by_name(name).is_fluid
    }

    /// Get block opacity by id.
    pub fn get_opacity_by_id(&self, id: u32) -> bool {
        self.get_block_by_id(id).is_opaque
    }

    /// Get block opacity by name.
    pub fn get_opacity_by_name(&self, name: &str) -> bool {
        self.get_block_by_name(name).is_opaque
    }

    /// Get block emptiness by id.
    pub fn get_emptiness_by_id(&self, id: u32) -> bool {
        self.get_block_by_id(id).is_empty
    }

    /// Get block emptiness by name.
    pub fn get_emptiness_by_name(&self, name: &str) -> bool {
        self.get_block_by_name(name).is_empty
    }

    /// Get block faces by id.
    pub fn get_faces_by_id(&self, id: u32) -> &Vec<BlockFace> {
        &self.get_block_by_id(id).faces
    }

    /// Get block faces by name.
    pub fn get_faces_by_name(&self, name: &str) -> &Vec<BlockFace> {
        &self.get_block_by_name(name).faces
    }

    /// Check if block is air by id.
    pub fn is_air(&self, id: u32) -> bool {
        self.get_block_by_id(id).name == "Air"
    }

    /// Check if block is fluid by id.
    pub fn is_fluid(&self, id: u32) -> bool {
        self.get_block_by_id(id).is_fluid
    }

    /// Check if block can hold the waterlogging fluid alongside itself by id.
    pub fn is_waterloggable(&self, id: u32) -> bool {
        self.get_block_by_id(id).is_waterloggable
    }

    /// Whether this voxel can hold the waterlogging fluid alongside itself:
    /// its block can, and a branch voxel's wood leaves it room at its stage
    /// ([`BranchShape::holds_water`]).
    pub fn is_waterloggable_voxel(&self, raw: u32) -> bool {
        let block = self.get_block_by_id(BlockUtils::extract_id(raw));
        block.is_waterloggable
            && block
                .branch
                .as_ref()
                .is_none_or(|shape| shape.holds_water(BlockUtils::extract_stage(raw)))
    }

    /// Whether `raw` holds water its own voxel has no room for: a waterlogged
    /// branch of a waterloggable block at a stage that fills the voxel.
    pub fn is_overfull_waterlog(&self, raw: u32) -> bool {
        BlockUtils::extract_waterlogged(raw)
            && self.is_waterloggable(BlockUtils::extract_id(raw))
            && !self.is_waterloggable_voxel(raw)
    }

    /// The block waterlogging fills voxels with, or `None` in a registry that
    /// never declared one — in which case nothing ever waterlogs.
    pub fn waterlogging_fluid(&self) -> Option<&Block> {
        let id = self.waterlogging_fluid_id?;
        self.blocks_by_id.get(&id)
    }

    /// The id of the block waterlogging fills voxels with.
    pub fn waterlogging_fluid_id(&self) -> Option<u32> {
        self.waterlogging_fluid_id
    }

    /// Build waterlogging rules from registered blocks, or `None` when no
    /// waterlogging fluid is declared.
    pub fn waterlogging_rules(&self) -> Option<super::voxels::WaterloggingRules> {
        let fluid_id = self.waterlogging_fluid_id()?;
        let waterloggable_ids = self
            .blocks_by_id
            .values()
            .filter(|block| block.is_waterloggable)
            .map(|block| block.id)
            .collect();
        Some(super::voxels::WaterloggingRules {
            fluid_id,
            waterloggable_ids,
        })
    }

    /// The ids of the wide blocks ([`Block::is_wide`]), ascending. Empty
    /// for most registries, and then nothing about wide blocks costs
    /// anything.
    pub fn wide_block_ids(&self) -> &[u32] {
        &self.wide_block_ids
    }

    /// Whether any registered block is part of a coupled unit.
    pub fn has_coupled_blocks(&self) -> bool {
        self.has_coupled_blocks
    }

    /// The anchor of the coupled unit `id` belongs to — the part that is
    /// placed, picked and dropped. A block that is not coupled, or is the
    /// anchor itself, resolves to its own id, so drop and item paths can
    /// call this for every block.
    pub fn coupled_anchor_id(&self, id: u32) -> u32 {
        let block = self.get_block_by_id(id);
        if block.is_coupled_anchor {
            return id;
        }
        block
            .coupled_parts
            .iter()
            .map(|part| part.id)
            .find(|part_id| self.get_block_by_id(*part_id).is_coupled_anchor)
            .unwrap_or(id)
    }

    /// Get type map of all blocks.
    pub fn get_type_map(&self, blocks: &[&str]) -> HashMap<String, u32> {
        let mut type_map = HashMap::new();

        for block in blocks {
            let &id = self
                .type_map
                .get(&block.to_lowercase())
                .unwrap_or_else(|| panic!("Block name not found: {}", block));

            type_map.insert((*block).to_owned(), id);
        }

        type_map
    }

    /// Logic for checking max height, returning true if id counts as valid max height.
    pub fn check_height(&self, id: u32) -> bool {
        id != 0
    }

    /// Check if registry contains type.
    pub fn has_type(&self, id: u32) -> bool {
        self.blocks_by_id.contains_key(&id)
    }

    /// Get UV map by block.
    pub fn get_uv_map(&self, block: &Block) -> HashMap<String, UV> {
        let mut uv_map = HashMap::new();

        for source in block.faces.iter() {
            let uv = source.range.to_owned();
            uv_map.insert(source.name.to_owned(), uv);
        }

        uv_map
    }

    /// Record a block into the registry, adding this block into appropriate maps.
    fn record_block(&mut self, block: &Block) {
        let Block {
            id, name, faces, ..
        } = block;

        let lower_name = name.to_lowercase();

        self.forget_mesher_registry();
        self.blocks_by_name.remove(&lower_name);
        self.blocks_by_id.remove(id);

        self.blocks_by_name
            .insert(lower_name.clone(), block.clone());
        self.blocks_by_id.insert(*id, block.clone());
        self.name_map.insert(*id, lower_name.clone());
        self.type_map.insert(lower_name.clone(), *id);

        if block.is_waterlogging_fluid {
            if let Some(claimed) = self.waterlogging_fluid_id {
                assert_eq!(
                    claimed,
                    *id,
                    "two blocks claim to be the waterlogging fluid: {} and {name}",
                    self.name_map.get(&claimed).map_or("?", |n| n.as_str()),
                );
            }
            self.waterlogging_fluid_id = Some(*id);
        } else if self.waterlogging_fluid_id == Some(*id) {
            self.waterlogging_fluid_id = None;
        }

        if !block.coupled_parts.is_empty() {
            self.has_coupled_blocks = true;
        }

        self.wide_block_ids.retain(|wide| wide != id);
        if block.is_wide() {
            self.wide_block_ids.push(*id);
            self.wide_block_ids.sort_unstable();
        }

        for (idx, side) in faces.iter().enumerate() {
            self.textures.insert((*id, idx, side.independent));
        }

        self.record_light_pass_info(block);
    }

    fn record_light_pass_info(&mut self, block: &Block) {
        let has_dynamic_light = block.dynamic_patterns.as_ref().is_some_and(|patterns| {
            patterns.iter().any(|pattern| {
                pattern.parts.iter().any(|part| {
                    part.red_light_level.is_some()
                        || part.green_light_level.is_some()
                        || part.blue_light_level.is_some()
                })
            })
        });

        let info = LightPassInfo {
            is_opaque: block.is_opaque,
            is_transparent: block.is_transparent,
            light_attenuation: block.light_attenuation,
            light_filter: block.light_filter,
            emits_torch_light: block.is_light
                || block.red_light_level > 0
                || block.green_light_level > 0
                || block.blue_light_level > 0
                || has_dynamic_light,
            red_light_level: block.red_light_level,
            green_light_level: block.green_light_level,
            blue_light_level: block.blue_light_level,
            is_rotation_dependent: block.rotatable || block.y_rotatable,
            has_dynamic_light,
        };

        let lut = Arc::make_mut(&mut self.light_pass_lut);
        if lut.len() <= block.id as usize {
            lut.resize(block.id as usize + 1, LightPassInfo::default());
        }
        lut[block.id as usize] = info;
    }

    /// The blocks as the mesher reads them, with its lookup tables built.
    ///
    /// Converting the registry copies every block, face and pattern, a few
    /// milliseconds for a game's worth of blocks, and the chunk mesher used
    /// to do it once per chunk: for an ordinary chunk that was as much work
    /// as meshing it. A registry does not change once its world runs, so the
    /// conversion is kept and handed out.
    pub fn mesher_registry(&self) -> Arc<voxelize_mesher::Registry> {
        Arc::clone(self.mesher_registry.get_or_init(|| {
            let mut registry = self.to_mesher_registry();
            registry.build_cache();
            Arc::new(registry)
        }))
    }

    pub fn to_mesher_registry(&self) -> voxelize_mesher::Registry {
        let blocks_by_id: Vec<(u32, voxelize_mesher::Block)> = self
            .blocks_by_id
            .iter()
            .map(|(id, block)| (*id, block.to_mesher_block()))
            .collect();

        voxelize_mesher::Registry::new(blocks_by_id)
    }
}

#[cfg(test)]
mod atlas_layout_tests {
    use super::*;
    use crate::BlockFaces;

    const SHARED_GROUP: &str = "shared";
    const GROUPED_IDS: [u32; 2] = [7, 31];
    const BLOCK_COUNT: u32 = 40;

    fn blocks() -> Vec<Block> {
        (1..=BLOCK_COUNT)
            .map(|id| {
                let faces = if GROUPED_IDS.contains(&id) {
                    BlockFaces::six_faces().texture_group(SHARED_GROUP).build()
                } else {
                    BlockFaces::six_faces().build()
                };
                Block::new(&format!("Block {id}"))
                    .id(id)
                    .faces(&faces)
                    .build()
            })
            .collect()
    }

    fn generated(reverse: bool) -> Registry {
        let mut blocks = blocks();
        if reverse {
            blocks.reverse();
        }
        let mut registry = Registry::new();
        registry.register_blocks(&blocks);
        registry.generate();
        registry
    }

    fn layout(registry: &Registry) -> Vec<(u32, String, UV)> {
        let mut ids = registry.blocks_by_id.keys().copied().collect::<Vec<_>>();
        ids.sort_unstable();
        ids.into_iter()
            .flat_map(|id| {
                let block = registry.get_block_by_id(id);
                block
                    .faces
                    .iter()
                    .map(move |face| (id, face.name.clone(), face.range.clone()))
            })
            .collect()
    }

    #[test]
    fn two_generations_lay_out_the_same_atlas() {
        let first = generated(false);
        let second = generated(true);
        assert_eq!(layout(&first), layout(&second));

        for block in first.blocks_by_name.values() {
            let by_id = first.get_block_by_id(block.id);
            for (named, keyed) in block.faces.iter().zip(by_id.faces.iter()) {
                assert_eq!(named.range, keyed.range, "{} {}", block.name, named.name);
            }
        }
    }

    #[test]
    fn groups_come_first_then_faces_in_block_id_order() {
        let registry = generated(true);
        let slot = |uv: &UV| (uv.start_v.to_bits(), uv.start_u.to_bits());
        let faces = layout(&registry);
        let first_slot = faces.iter().map(|(_, _, uv)| slot(uv)).min().unwrap();
        let mut previous = first_slot;

        for (id, face, range) in faces {
            if GROUPED_IDS.contains(&id) {
                assert_eq!(slot(&range), first_slot, "block {id} {face} left its group");
                continue;
            }
            let current = slot(&range);
            assert!(
                current > previous,
                "block {id} {face} was allocated out of order"
            );
            previous = current;
        }
    }
}
