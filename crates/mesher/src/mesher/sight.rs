//! What a section's cells mean to a line of sight: which of them shut out
//! what lies behind them, and where the section's own shapes are. A client
//! that follows lines of sight through the loaded world reads both, to leave
//! out sections nothing of which can be seen.

use super::types::{GeometryProtocol, F_SOLID};
use super::window::Window;
use voxelize_core::VoxelAccess;

/// Blocks a side of a cell of [`SectionSight::footprint`].
pub const FOOTPRINT_CELL: i32 = 4;

/// How far a vertex may stray from where it was meshed, in blocks: foliage
/// sways and water rolls in the shader that draws them.
const STRAY: f32 = 0.25;

/// What a section tells whoever follows lines of sight through it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SectionSight {
    /// Which cells shut out whatever lies behind them, a bit each, by the
    /// rule its faces are culled by (`F_SOLID`): a slope, a pane or a skin
    /// over a step is not one of them. Column by column along y, x first and
    /// then z, each column in words of its own with its lowest cell in the
    /// lowest bit: `solids[(x * size_z + z) * words + y / 32] >> (y % 32) & 1`,
    /// where `words` is `size_y` over 32, rounded up. Empty when no cell is
    /// solid.
    pub solids: Vec<u32>,
    /// Which cells of [`FOOTPRINT_CELL`] blocks its geometry lies in, packed
    /// the same way, over the section and one cell more on every side: a
    /// block can be drawn wider than the voxel it stands in. Empty when the
    /// geometry reaches further than that, or there is none.
    pub footprint: Vec<u32>,
}

pub(super) fn window_solids<S: VoxelAccess>(
    min: &[i32; 3],
    max: &[i32; 3],
    window: &Window<S>,
) -> Vec<u32> {
    let size_x = (max[0] - min[0]).max(0) as usize;
    let size_y = (max[1] - min[1]).max(0) as usize;
    let size_z = (max[2] - min[2]).max(0) as usize;
    let words = size_y.div_ceil(32);
    let mut solids = vec![0u32; size_x * size_z * words];
    let mut has_any = false;
    for x in 0..size_x {
        for y in 0..size_y {
            let row = window.index_inside(min[0] + x as i32, min[1] + y as i32, min[2]);
            for z in 0..size_z {
                if window.flags[row + z] & F_SOLID != 0 {
                    solids[(x * size_z + z) * words + y / 32] |= 1 << (y % 32);
                    has_any = true;
                }
            }
        }
    }
    if has_any {
        solids
    } else {
        Vec::new()
    }
}

/// The cells `geometries` (their positions counted from the section's
/// corner) lie in; see [`SectionSight::footprint`]. A triangle marks every
/// cell its box touches.
pub(super) fn footprint(geometries: &[GeometryProtocol], size: [i32; 3]) -> Vec<u32> {
    let cells = size.map(|blocks| (blocks.max(0) as usize).div_ceil(FOOTPRINT_CELL as usize) + 2);
    let words = cells[1].div_ceil(32);
    let mut marks = vec![0u32; cells[0] * cells[2] * words];
    let mut has_any = false;
    for geometry in geometries {
        let positions = &geometry.positions;
        for triangle in geometry.indices.chunks_exact(3) {
            let mut low = [0usize; 3];
            let mut high = [0usize; 3];
            for axis in 0..3 {
                let at = |corner: usize| positions[triangle[corner] as usize * 3 + axis];
                let (a, b, c) = (at(0), at(1), at(2));
                let first = ((a.min(b).min(c) - STRAY) / FOOTPRINT_CELL as f32).floor() as i32 + 1;
                let last = ((a.max(b).max(c) + STRAY) / FOOTPRINT_CELL as f32).floor() as i32 + 1;
                if first < 0 || last >= cells[axis] as i32 {
                    return Vec::new();
                }
                low[axis] = first as usize;
                high[axis] = last as usize;
            }
            has_any = true;
            for x in low[0]..=high[0] {
                for z in low[2]..=high[2] {
                    for y in low[1]..=high[1] {
                        marks[(x * cells[2] + z) * words + y / 32] |= 1 << (y % 32);
                    }
                }
            }
        }
    }
    if has_any {
        marks
    } else {
        Vec::new()
    }
}
