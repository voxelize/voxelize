use std::sync::Arc;

mod lighting;

use crate::{ndarray, BlockUtils, ChunkUtils, LightUtils, Ndarray, Vec2, Vec3};
use hashbrown::{HashMap, HashSet};

use super::{
    access::VoxelAccess,
    block::{BlockRotation, PY_ROTATION},
    chunks::Chunks,
};

/// What kind of data does this space have/need?
#[derive(Default)]
pub struct SpaceData {
    pub needs_lights: bool,
    pub needs_voxels: bool,
    pub needs_height_maps: bool,
}

/// Parameters of constructing a Space data structure.
#[derive(Default, Clone)]
pub struct SpaceOptions {
    /// By how many blocks does the space extend from the center chunk.
    pub margin: usize,

    /// The horizontal dimension of each chunk.
    pub chunk_size: usize,

    /// The number of sub-chunks of each chunk.
    pub sub_chunks: usize,

    /// Maximum height of the chunk/space.
    pub max_height: usize,

    /// Maximum light of the voxelize world.
    pub max_light_level: u32,
}

/// A data structure used in Voxelize to access voxel data of multiple chunks at
/// the same time. Centered with one chunk, a Space allows developers to know what's
/// around a chunk.
///
/// Construct a space by calling `chunks.make_space`.
#[derive(Default, Clone)]
pub struct Space {
    /// Chunk coordinate of the center chunk of the space.
    pub coords: Vec2<i32>,

    /// Width of the space.
    pub width: usize,

    /// Shape of the space.
    pub shape: Vec3<usize>,

    /// Minimum voxel coordinate of the space.
    pub min: Vec3<i32>,

    /// Parameters to construct the space.
    pub options: SpaceOptions,

    /// A set of sub-chunks that have been updated.
    pub updated_levels: HashSet<u32>,

    /// A map of voxels, chunk coordinates -> n-dims array of voxels (Arc for cheap cloning).
    voxels: HashMap<Vec2<i32>, Arc<Ndarray<u32>>>,

    /// A map of lights, chunk coordinates -> n-dims array of lights (owned for mutation during light propagation).
    lights: HashMap<Vec2<i32>, Ndarray<u32>>,

    /// A map of height maps, chunk coordinates -> n-dims array of height maps (Arc for cheap cloning).
    height_maps: HashMap<Vec2<i32>, Arc<Ndarray<u32>>>,
}

impl Space {
    /// Converts a voxel position to a chunk coordinate and a chunk local coordinate.
    fn to_local(&self, vx: i32, vy: i32, vz: i32) -> (Vec2<i32>, Vec3<usize>) {
        let SpaceOptions { chunk_size, .. } = self.options;

        let coords = ChunkUtils::map_voxel_to_chunk(vx, vy, vz, chunk_size);
        let local = ChunkUtils::map_voxel_to_chunk_local(vx, vy, vz, chunk_size);

        (coords, local)
    }
}

/// A data structure to build a space.
pub struct SpaceBuilder<'a> {
    pub chunks: &'a Chunks,
    pub coords: Vec2<i32>,
    pub options: SpaceOptions,

    pub needs_voxels: bool,
    pub needs_lights: bool,
    pub needs_height_maps: bool,

    pub strict: bool,
}

impl SpaceBuilder<'_> {
    /// Set this space to load in voxel data.
    pub fn needs_voxels(mut self) -> Self {
        self.needs_voxels = true;
        self
    }

    /// Set this space to load in lighting data.
    pub fn needs_lights(mut self) -> Self {
        self.needs_lights = true;
        self
    }

    /// Set this space to load in height map data.
    pub fn needs_height_maps(mut self) -> Self {
        self.needs_height_maps = true;
        self
    }

    /// Set this space to load in all voxel, lighting, and height map data.
    pub fn needs_all(mut self) -> Self {
        self.needs_voxels = true;
        self.needs_lights = true;
        self.needs_height_maps = true;
        self
    }

    /// Sets if this space is strict. If strict, space panics if one of the chunks DNE.
    pub fn strict(mut self) -> Self {
        self.strict = true;
        self
    }

    /// Create a `Space` instance with the instructed data loaded in.
    pub fn build(self) -> Space {
        let SpaceOptions {
            margin,
            chunk_size,
            max_height,
            ..
        } = self.options;

        let Vec2(cx, cz) = self.coords;

        if margin == 0 {
            panic!("Margin of 0 on Space is wasteful.");
        }

        let width = chunk_size + margin * 2;

        // Serial on purpose: this runs on the world thread, once per chunk
        // that needs a space, over nine neighbors. A parallel iterator here
        // put a rayon barrier (and a wait for the pool) into the tick for
        // every such chunk.
        let mut voxels = HashMap::new();
        let mut lights = HashMap::new();
        let mut height_maps = HashMap::new();

        for n_coords in self.chunks.light_traversed_chunks(&self.coords) {
            if !self.chunks.is_within_world(&n_coords) {
                continue;
            }

            let Some(chunk) = self.chunks.raw(&n_coords) else {
                if self.strict {
                    panic!("Space incomplete in strict mode: {:?}", n_coords);
                }
                continue;
            };

            if self.needs_voxels {
                voxels.insert(n_coords.clone(), Arc::clone(&chunk.voxels));
            }

            let chunk_lights = if self.needs_lights {
                (*chunk.lights).clone()
            } else {
                ndarray(&chunk.lights.shape, 0)
            };
            lights.insert(n_coords.clone(), chunk_lights);

            if self.needs_height_maps {
                height_maps.insert(n_coords, Arc::clone(&chunk.height_map));
            }
        }

        let min = Vec3(
            cx * chunk_size as i32 - margin as i32,
            0,
            cz * chunk_size as i32 - margin as i32,
        );

        let shape = Vec3(width, max_height, width);

        Space {
            coords: self.coords,
            options: self.options,

            width,
            shape,
            min,

            voxels,
            lights,
            height_maps,

            ..Default::default()
        }
    }
}

impl VoxelAccess for Space {
    /// Get the raw voxel data at the voxel position. Zero is returned if chunk doesn't exist.
    /// Panics if space does not contain voxel data.
    fn get_raw_voxel(&self, vx: i32, vy: i32, vz: i32) -> u32 {
        if self.voxels.is_empty() {
            panic!("Space does not contain voxel data.");
        }

        let (coords, Vec3(lx, ly, lz)) = self.to_local(vx, vy, vz);

        if let Some(voxels) = self.voxels.get(&coords) {
            if !voxels.contains(&[lx, ly, lz]) {
                return 0;
            }

            return voxels[&[lx, ly, lz]];
        }

        0
    }

    /// Get the voxel type at the voxel position. Zero is returned if chunk doesn't exist.
    /// Panics if space does not contain voxel data.
    fn get_voxel(&self, vx: i32, vy: i32, vz: i32) -> u32 {
        if !self.contains(vx, vy, vz) {
            return 0;
        }

        BlockUtils::extract_id(self.get_raw_voxel(vx, vy, vz))
    }

    /// Get the voxel rotation at the voxel position. Zero is returned if chunk doesn't exist.
    /// Panics if space does not contain voxel data.
    fn get_voxel_rotation(&self, vx: i32, vy: i32, vz: i32) -> BlockRotation {
        if !self.contains(vx, vy, vz) {
            return BlockRotation::encode(PY_ROTATION, 0);
        }

        BlockUtils::extract_rotation(self.get_raw_voxel(vx, vy, vz))
    }

    /// Get the voxel stage at the voxel position. Zero is returned if chunk doesn't exist.
    /// Panics if space does not contain voxel data.
    fn get_voxel_stage(&self, vx: i32, vy: i32, vz: i32) -> u32 {
        if !self.contains(vx, vy, vz) {
            return 0;
        }

        BlockUtils::extract_stage(self.get_raw_voxel(vx, vy, vz))
    }

    /// Get the raw light level at the voxel position. Zero is returned if chunk doesn't exist.
    /// Panics if space does not contain lighting data.
    fn get_raw_light(&self, vx: i32, vy: i32, vz: i32) -> u32 {
        if self.lights.is_empty() {
            panic!("Space does not contain light data.");
        }

        if vy > 0 && vy as usize >= self.options.max_height {
            return LightUtils::insert_sunlight(0, self.options.max_light_level);
        } else if vy < 0 {
            return 0;
        }

        let (coords, Vec3(lx, ly, lz)) = self.to_local(vx, vy, vz);

        if let Some(lights) = self.lights.get(&coords) {
            if !lights.contains(&[lx, ly, lz]) {
                return 0;
            }

            return lights[&[lx, ly, lz]];
        }

        0
    }

    /// Set the raw light level at the voxel position. Returns false if chunk doesn't exist.
    #[inline]
    fn set_raw_light(&mut self, vx: i32, vy: i32, vz: i32, level: u32) -> bool {
        if self.lights.is_empty() {
            panic!("Space does not contain light data.");
        }

        if !self.contains(vx, vy, vz) {
            return false;
        }

        let (coords, Vec3(lx, ly, lz)) = self.to_local(vx, vy, vz);

        if let Some(lights) = self.lights.get_mut(&coords) {
            let chunk_level =
                vy as u32 / (self.options.max_height / self.options.sub_chunks) as u32;
            self.updated_levels.insert(chunk_level);

            lights[&[lx, ly, lz]] = level;
            return true;
        }

        false
    }

    fn fill_sunlight_column(
        &mut self,
        vx: i32,
        vz: i32,
        y_from: i32,
        y_to: i32,
        level: u32,
    ) -> bool {
        // Bulk sunlight write for one column: resolves the chunk and base
        // index once, then strides down the light array. Identical writes to
        // the per-voxel default, minus the per-voxel chunk lookups.
        if self.lights.is_empty() {
            panic!("Space does not contain light data.");
        }

        let max_height = self.options.max_height as i32;
        let y_from = y_from.max(0);
        let y_to = y_to.min(max_height - 1);
        if y_from > y_to {
            return true;
        }

        if !self.contains(vx, y_from, vz) {
            return false;
        }

        let (coords, Vec3(lx, _, lz)) = self.to_local(vx, 0, vz);

        let Some(lights) = self.lights.get_mut(&coords) else {
            return false;
        };

        let base = lights.index(&[lx, y_from as usize, lz]);
        let stride_y = lights.stride[1];
        for step in 0..=(y_to - y_from) as usize {
            let value = &mut lights.data[base + step * stride_y];
            *value = LightUtils::insert_sunlight(*value, level);
        }

        let blocks_per_level = (self.options.max_height / self.options.sub_chunks) as i32;
        for chunk_level in (y_from / blocks_per_level)..=(y_to / blocks_per_level) {
            self.updated_levels.insert(chunk_level as u32);
        }

        true
    }

    /// Get the sunlight level at the voxel position. Zero is returned if chunk doesn't exist.
    fn get_sunlight(&self, vx: i32, vy: i32, vz: i32) -> u32 {
        if !self.contains(vx, vy, vz) {
            return if vy < 0 {
                0
            } else {
                self.options.max_light_level
            };
        }

        LightUtils::extract_sunlight(self.get_raw_light(vx, vy, vz))
    }

    /// Get the max height at the voxel column. Zero is returned if column doesn't exist.
    fn get_max_height(&self, vx: i32, vz: i32) -> u32 {
        if self.height_maps.is_empty() {
            panic!("Space does not contain height map data.");
        }

        if !self.contains(vx, 0, vz) {
            return 0;
        }

        let (coords, Vec3(lx, _, lz)) = self.to_local(vx, 0, vz);

        if let Some(height_map) = self.height_maps.get(&coords) {
            if !height_map.contains(&[lx, lz]) {
                return 0;
            }
            let index = height_map.index(&[lx, lz]);
            if let Some(&height) = height_map.data.get(index) {
                return height;
            }
        }

        0
    }

    /// Get a reference of lighting n-dimensional array.
    fn get_lights(&self, cx: i32, cz: i32) -> Option<&Ndarray<u32>> {
        self.lights.get(&Vec2(cx, cz))
    }

    /// Check if space contains this coordinate
    fn contains(&self, vx: i32, vy: i32, vz: i32) -> bool {
        let (coords, _) = self.to_local(vx, vy, vz);

        vy >= 0
            && vy < self.options.max_height as i32
            && (self.lights.contains_key(&coords)
                || self.voxels.contains_key(&coords)
                || self.height_maps.contains_key(&coords))
    }
}

impl voxelize_core::VoxelAccess for Space {
    fn get_voxel(&self, vx: i32, vy: i32, vz: i32) -> u32 {
        VoxelAccess::get_voxel(self, vx, vy, vz)
    }

    fn get_raw_voxel(&self, vx: i32, vy: i32, vz: i32) -> u32 {
        VoxelAccess::get_raw_voxel(self, vx, vy, vz)
    }

    fn get_voxel_rotation(&self, vx: i32, vy: i32, vz: i32) -> BlockRotation {
        VoxelAccess::get_voxel_rotation(self, vx, vy, vz)
    }

    fn get_voxel_stage(&self, vx: i32, vy: i32, vz: i32) -> u32 {
        VoxelAccess::get_voxel_stage(self, vx, vy, vz)
    }

    fn get_voxel_waterlogged(&self, vx: i32, vy: i32, vz: i32) -> bool {
        VoxelAccess::get_voxel_waterlogged(self, vx, vy, vz)
    }

    fn get_voxel_fluid_level(&self, vx: i32, vy: i32, vz: i32) -> u32 {
        VoxelAccess::get_voxel_fluid_level(self, vx, vy, vz)
    }

    fn get_sunlight(&self, vx: i32, vy: i32, vz: i32) -> u32 {
        VoxelAccess::get_sunlight(self, vx, vy, vz)
    }

    fn get_torch_light(&self, vx: i32, vy: i32, vz: i32, color: voxelize_core::LightColor) -> u32 {
        match color {
            voxelize_core::LightColor::Red => VoxelAccess::get_red_light(self, vx, vy, vz),
            voxelize_core::LightColor::Green => VoxelAccess::get_green_light(self, vx, vy, vz),
            voxelize_core::LightColor::Blue => VoxelAccess::get_blue_light(self, vx, vy, vz),
            voxelize_core::LightColor::Sunlight => VoxelAccess::get_sunlight(self, vx, vy, vz),
        }
    }

    fn get_all_lights(&self, vx: i32, vy: i32, vz: i32) -> (u32, u32, u32, u32) {
        let raw = VoxelAccess::get_raw_light(self, vx, vy, vz);
        LightUtils::extract_all(raw)
    }

    fn get_max_height(&self, vx: i32, vz: i32) -> u32 {
        VoxelAccess::get_max_height(self, vx, vz)
    }

    fn contains(&self, vx: i32, vy: i32, vz: i32) -> bool {
        VoxelAccess::contains(self, vx, vy, vz)
    }

    /// Every getter above is `BlockUtils`' decoding of the raw word.
    fn decodes_raw_voxels(&self) -> bool {
        true
    }

    /// A row along z lies together in a chunk's arrays, so it is read with
    /// one chunk lookup per chunk it crosses instead of two per cell: the
    /// mesher reads a whole section and its margin this way before it meshes.
    fn read_row(
        &self,
        vx: i32,
        vy: i32,
        vz: i32,
        voxels: &mut [u32],
        lights: &mut [u16],
        present: &mut [bool],
    ) {
        let len = voxels.len();
        // What the getters above answer, cell by cell. A cell the space does
        // not hold is air, as `get_voxel` has it, without asking for voxel
        // data the space may have been built without; light is asked for
        // wherever there is light data, and for any voxel that is not air:
        // meshing one in a space built without lights fails as it always has.
        let cell_by_cell =
            |from: usize, voxels: &mut [u32], lights: &mut [u16], present: &mut [bool]| {
                for i in from..voxels.len() {
                    let z = vz + i as i32;
                    present[i] = VoxelAccess::contains(self, vx, vy, z);
                    voxels[i] = if present[i] {
                        VoxelAccess::get_raw_voxel(self, vx, vy, z)
                    } else {
                        0
                    };
                    lights[i] = if self.lights.is_empty() && voxels[i] == 0 {
                        0
                    } else {
                        (VoxelAccess::get_raw_light(self, vx, vy, z) & 0xFFFF) as u16
                    };
                }
            };
        // Outside the height the arrays cover, and for a space built
        // without voxels or lights, ask cell by cell.
        let size = self.options.chunk_size as i32;
        if vy < 0
            || vy >= self.options.max_height as i32
            || size <= 0
            || self.voxels.is_empty()
            || self.lights.is_empty()
        {
            cell_by_cell(0, voxels, lights, present);
            return;
        }

        let mut done = 0;
        while done < len {
            let z = vz + done as i32;
            let (coords, Vec3(lx, ly, lz)) = self.to_local(vx, vy, z);
            let run = (size as usize - lz).min(len - done);
            let voxel_chunk = self.voxels.get(&coords);
            let light_chunk = self.lights.get(&coords);
            // A row is together only in an array whose last axis is z.
            let row_of = |array: &Ndarray<u32>| -> Option<std::ops::Range<usize>> {
                if array.stride.last() != Some(&1) || !array.contains(&[lx, ly, lz + run - 1]) {
                    return None;
                }
                let start = array.index(&[lx, ly, lz]);
                (start + run <= array.data.len()).then_some(start..start + run)
            };
            let voxel_row = voxel_chunk.map(|array| (array, row_of(array)));
            let light_row = light_chunk.map(|array| (array, row_of(array)));
            match (voxel_row, light_row) {
                (Some((_, None)), _) | (_, Some((_, None))) => {
                    cell_by_cell(done, &mut voxels[..done + run], lights, present);
                }
                (voxel_row, light_row) => {
                    match voxel_row {
                        Some((array, Some(row))) => {
                            voxels[done..done + run].copy_from_slice(&array.data[row])
                        }
                        _ => voxels[done..done + run].fill(0),
                    }
                    match light_row {
                        Some((array, Some(row))) => {
                            for (out, light) in lights[done..done + run].iter_mut().zip(&array.data[row])
                            {
                                *out = (*light & 0xFFFF) as u16;
                            }
                        }
                        _ => lights[done..done + run].fill(0),
                    }
                    present[done..done + run].fill(
                        voxel_chunk.is_some()
                            || light_chunk.is_some()
                            || self.height_maps.contains_key(&coords),
                    );
                }
            }
            done += run;
        }
    }
}
