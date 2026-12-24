mod branch;
#[cfg(test)]
mod branch_tests;
mod connected;
#[cfg(test)]
mod connected_tests;
mod connectivity;
mod coplanar;
#[cfg(test)]
mod coverage_tests;
mod faces;
mod fluid;
mod greedy;
mod lighting;
mod pack;
mod sight;
mod space;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod transparency_tests;
mod tufts;
mod types;
mod vertex_light;
mod window;
mod watertight;
#[cfg(test)]
mod watertight_tests;

pub use branch::{
    branch_cell, branch_layout_at, BranchBeyond, BranchBlocks, BranchCell, BranchKind,
    BranchLayout, BranchPart, BranchPartKind, BranchQuad, BranchSeat, BranchShape, BranchSide,
    BranchSocket, BranchTexture, WideBranchBits, WideBranchSection, WideCell,
};
pub use connectivity::{
    compute_section_connectivity, connectivity_pair_bit, CONNECTIVITY_FACES, CONNECTIVITY_FULL,
    CONNECTIVITY_SEALED,
};
pub use greedy::{mesh_section, mesh_section_with_sight, mesh_space_greedy};
pub use pack::{
    pack_geometry, quad_light_twist, PackedGeometry, PackedIndices, PackedNormals, PackedPositions,
    PackedUvs, POSITION_BLOCK_BIAS,
};
pub use sight::{SectionSight, FOOTPRINT_CELL};
pub use tufts::TUFTS_FACE_NAME;
pub use types::*;
pub use vertex_light::*;
pub use window::WINDOW_PAD;

use branch::*;
use connected::*;
use connectivity::*;
use coplanar::*;
use faces::*;
use fluid::*;
use greedy::Buckets;
use lighting::*;
use sight::{footprint, window_solids};
use space::*;
use tufts::*;
use window::*;

pub fn mesh_chunk(mut input: MeshInput) -> MeshOutput {
    input.registry.build_cache();
    let registry = input.registry.clone();
    mesh_chunk_with_registry_chunks(&input.chunks, input.min, input.max, input.config, &registry)
}

pub fn mesh_chunk_with_registry_chunks(
    chunks: &[Option<ChunkData>],
    min: [i32; 3],
    max: [i32; 3],
    config: MeshConfig,
    registry: &Registry,
) -> MeshOutput {
    let center_chunk = chunks.get(4).and_then(|c| c.as_ref());
    if center_chunk.is_none() {
        return MeshOutput {
            geometries: vec![],
            connectivity: CONNECTIVITY_FULL,
        };
    }

    let center_chunk = center_chunk.unwrap();
    let center_coords = [
        center_chunk.min[0] / config.chunk_size,
        center_chunk.min[2] / config.chunk_size,
    ];

    if !chunk_range_has_non_empty_voxel(center_chunk, &min, &max, registry) {
        return MeshOutput {
            geometries: vec![],
            connectivity: CONNECTIVITY_FULL,
        };
    }

    let space = VoxelSpace::new(chunks, config.chunk_size, center_coords);

    let (geometries, connectivity) = mesh_section(&min, &max, &space, registry);

    MeshOutput {
        geometries,
        connectivity,
    }
}

pub fn mesh_chunk_with_registry(input: MeshInputNoRegistry, registry: &Registry) -> MeshOutput {
    mesh_chunk_with_registry_chunks(&input.chunks, input.min, input.max, input.config, registry)
}
