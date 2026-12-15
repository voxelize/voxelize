//! Optional example. Construct once per region, then stamp during generation.
use voxelize::{Chunk, RoadCell, RoadError, RoadOptions, RoadPart, RoadPlan, VoxelAccess};

pub fn crossing(protected: impl FnMut([i32; 3]) -> bool) -> Result<RoadPlan, RoadError> {
    RoadPlan::between(
        &[[-28, 64, 12], [4, 67, 12], [4, 67, -13]],
        RoadOptions {
            width: 2,
            rail_height: 1,
            support_every: 6,
            support_depth: 12,
            ..Default::default()
        },
        protected,
    )
}

pub fn stamp(chunk: &mut Chunk, plan: &RoadPlan, masonry: [u32; 4]) {
    let lo = [chunk.min.0, chunk.min.2];
    let hi = [chunk.max.0, chunk.max.2];
    for tile in plan.within(lo, hi) {
        let [x, y, z] = tile.at;
        let joint = RoadCell::sample(37, 4, x, z).edge() < 0.45;
        let material = match tile.part {
            RoadPart::Rail => masonry[0],
            RoadPart::Support => masonry[1],
            _ if joint || (tile.step + tile.lane.unsigned_abs() as usize) % 6 == 0 => masonry[2],
            _ => masonry[3],
        };
        chunk.set_voxel(x, y, z, material);
    }
}
