//! Short-lived view for the initial lighting pass. The nine columns share
//! one layout. Their buffers stay in the Space, including every neighbour
//! later read by the mesher. Never borrow the live world's chunks here.
use super::*;

struct Column<'a> {
    voxels: &'a [u32],
    heights: &'a [u32],
    lights: &'a mut Ndarray<u32>,
}

struct LightingWindow<'a> {
    columns: [Column<'a>; 9],
    x0: i32,
    z0: i32,
    width: usize,
    shift: u32,
    height: usize,
    max_light: u32,
    level_height: usize,
    touched: Vec<bool>,
    updated: &'a mut HashSet<u32>,
}

impl Space {
    /// The common one-ring layout. Fall back at world edges, on sparse
    /// windows and where the normal f32 coordinate map could lose a bit.
    pub(crate) fn lighting_window(&mut self) -> Option<impl VoxelAccess + '_> {
        let size = self.options.chunk_size;
        let height = self.options.max_height;
        let levels = self.options.sub_chunks;
        let Vec2(cx, cz) = self.coords;
        if !size.is_power_of_two()
            || size > (1 << 23)
            || (cx.unsigned_abs().max(cz.unsigned_abs()) as u64 + 2) * size as u64 > (1 << 24)
            || levels == 0
            || height < levels
            || height % levels != 0
            || self.lights.len() != 9
        {
            return None;
        }
        let x0 = cx - 1;
        let z0 = cz - 1;
        let mut columns: [Option<Column>; 9] = Default::default();
        for (pos, lights) in &mut self.lights {
            let voxels = self.voxels.get(pos)?;
            let heights = self.height_maps.get(pos)?;
            let x = (pos.0 - x0) as usize;
            let z = (pos.1 - z0) as usize;
            if x >= 3
                || z >= 3
                || lights.shape != [size, height, size]
                || lights.stride != [height * size, size, 1]
                || voxels.shape != lights.shape
                || voxels.stride != lights.stride
                || heights.shape != [size, size]
                || heights.stride != [size, 1]
            {
                return None;
            }
            columns[x * 3 + z] = Some(Column {
                voxels: &voxels.data,
                heights: &heights.data,
                lights,
            });
        }

        Some(LightingWindow {
            // Nine distinct map keys in a 3×3 square fill it completely.
            columns: columns.map(Option::unwrap),
            x0,
            z0,
            width: 3 * size,
            shift: size.trailing_zeros(),
            height,
            max_light: self.options.max_light_level,
            level_height: height / levels,
            touched: vec![false; levels],
            updated: &mut self.updated_levels,
        })
    }
}

impl LightingWindow<'_> {
    /// Convert to unsigned offsets only after translating the window.
    /// This also covers negative coordinates on either side of zero.
    #[inline]
    fn locate(&self, x: i32, y: i32, z: i32) -> Option<(usize, usize)> {
        let x = x.wrapping_sub(self.x0 << self.shift) as usize;
        let z = z.wrapping_sub(self.z0 << self.shift) as usize;
        if x >= self.width || z >= self.width || y as usize >= self.height {
            return None;
        }
        let column = (x >> self.shift) * 3 + (z >> self.shift);
        let mask = (1 << self.shift) - 1;
        let offset = (((x & mask) * self.height + y as usize) << self.shift) + (z & mask);
        Some((column, offset))
    }
}

impl Drop for LightingWindow<'_> {
    fn drop(&mut self) {
        // No consumer can see the Space until the pass has finished.
        for (i, touched) in self.touched.iter().enumerate() {
            if *touched {
                self.updated.insert(i as u32);
            }
        }
    }
}

impl VoxelAccess for LightingWindow<'_> {
    #[inline]
    fn contains(&self, x: i32, y: i32, z: i32) -> bool {
        self.locate(x, y, z).is_some()
    }

    #[inline]
    fn get_raw_voxel(&self, x: i32, y: i32, z: i32) -> u32 {
        self.locate(x, y, z)
            .map_or(0, |(c, i)| self.columns[c].voxels[i])
    }

    fn get_voxel_rotation(&self, x: i32, y: i32, z: i32) -> BlockRotation {
        self.locate(x, y, z).map_or_else(
            || BlockRotation::encode(PY_ROTATION, 0),
            |(c, i)| BlockUtils::extract_rotation(self.columns[c].voxels[i]),
        )
    }

    #[inline]
    fn get_raw_light(&self, x: i32, y: i32, z: i32) -> u32 {
        if y >= self.height as i32 {
            return LightUtils::insert_sunlight(0, self.max_light);
        }
        self.locate(x, y, z)
            .map_or(0, |(c, i)| self.columns[c].lights.data[i])
    }

    #[inline]
    fn get_sunlight(&self, x: i32, y: i32, z: i32) -> u32 {
        match self.locate(x, y, z) {
            Some((c, i)) => LightUtils::extract_sunlight(self.columns[c].lights.data[i]),
            None if y < 0 => 0,
            None => self.max_light,
        }
    }

    #[inline]
    fn set_raw_light(&mut self, x: i32, y: i32, z: i32, value: u32) -> bool {
        let Some((c, i)) = self.locate(x, y, z) else {
            return false;
        };
        self.columns[c].lights.data[i] = value;
        self.touched[y as usize / self.level_height] = true;
        true
    }

    fn get_max_height(&self, x: i32, z: i32) -> u32 {
        let Some((c, _)) = self.locate(x, 0, z) else {
            return 0;
        };
        let mask = (1 << self.shift) - 1;
        self.columns[c].heights[((x as usize & mask) << self.shift) + (z as usize & mask)]
    }

    fn get_lights(&self, cx: i32, cz: i32) -> Option<&Ndarray<u32>> {
        let dx = cx.wrapping_sub(self.x0) as usize;
        let dz = cz.wrapping_sub(self.z0) as usize;
        (dx < 3 && dz < 3).then(|| &*self.columns[dx * 3 + dz].lights)
    }
}
