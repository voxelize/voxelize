//! Wide blocks: blocks whose boxes take up a voxel or more beyond their own.
//!
//! A block lives in one voxel, but its boxes may be larger than that voxel:
//! a wall screen three and a half voxels wide hangs on one. Two things have
//! to hold for such a block ([`Block::is_wide`](crate::Block::is_wide)) that
//! the voxel grid does not give for free.
//!
//! **It is solid everywhere.** A body's sweep reads the voxels it passes
//! through and one more on every side, so a box that reaches one voxel past
//! its own is found as it is. One that reaches further is not: the body is
//! then standing in voxels that hold air, two or more away from the voxel
//! that holds the block. [`WideBlocks`] names the far voxels every wide
//! block's boxes enter, and the sweep asks it which blocks reach into the
//! voxels a body passes through. A registry with no wide block never builds
//! it, and a world that holds none costs a sweep one emptiness check.
//!
//! **It shares its space with nothing.** The voxels its boxes enter belong
//! to other blocks, so at the update intake ([`refuse_blocked_wide_updates`])
//! a write that places or turns a wide block is refused when its boxes
//! would overlap a solid box of a block already standing, and a write that
//! places any other solid block is refused when it would overlap a standing
//! wide block's boxes. [`WideBlocks`] names every voxel a wide block's boxes
//! enter for the second half, so a plain write costs one lookup.
//!
//! It is derived from the chunks, never written beside them: each tick
//! [`WideBlocks::refresh`] rescans exactly the chunks whose voxels changed
//! since it last looked (a new voxel array, or a bumped
//! [`Chunk::write_epoch`](crate::Chunk::write_epoch)), so no write path can
//! leave it stale and a new one needs no hook.

use hashbrown::HashMap;
use log::warn;

use crate::{Block, BlockUtils, Chunk, Registry, Vec2, Vec3, VoxelAccess, AABB};

/// Slack on a box bound when deciding which voxels it enters, so a box
/// that ends exactly on a voxel face does not enter the next voxel.
const FACE_EPSILON: f32 = 1e-3;

/// How far past its own voxel a sweep already finds a block's boxes.
pub const SWEEP_REACH: i32 = 1;

/// A wide block as the index hands it out: its voxel, and the raw word the
/// voxel held when the chunk was last scanned.
pub type WideBlock = (Vec3<i32>, u32);

/// The voxels the boxes of `block`, turned as `raw` says and standing at
/// `voxel`, enter more than [`SWEEP_REACH`] voxels away from it.
pub fn far_voxels(block: &Block, raw: u32, voxel: &Vec3<i32>) -> Vec<Vec3<i32>> {
    let rotation = block.rotation_of(raw);
    let mut cells: Vec<Vec3<i32>> = Vec::new();
    for aabb in block.solid_aabbs() {
        let mut turned = rotation.rotate_aabb(&aabb, true, true);
        turned.translate(voxel.0 as f32, voxel.1 as f32, voxel.2 as f32);
        let from = |min: f32| (min + FACE_EPSILON).floor() as i32;
        let to = |max: f32| (max - FACE_EPSILON).floor() as i32;
        for x in from(turned.min_x)..=to(turned.max_x) {
            for y in from(turned.min_y)..=to(turned.max_y) {
                for z in from(turned.min_z)..=to(turned.max_z) {
                    let away = (x - voxel.0)
                        .abs()
                        .max((y - voxel.1).abs())
                        .max((z - voxel.2).abs());
                    let cell = Vec3(x, y, z);
                    if away > SWEEP_REACH && !cells.contains(&cell) {
                        cells.push(cell);
                    }
                }
            }
        }
    }
    cells
}

/// The voxels other than its own that the boxes `block` shows a player
/// enter, turned as `raw` says and standing at `voxel`: the space a wide
/// block holds beyond the voxel it lives in.
pub fn covered_voxels(block: &Block, raw: u32, voxel: &Vec3<i32>) -> Vec<Vec3<i32>> {
    if block.is_passable || block.is_fluid || block.is_empty {
        return Vec::new();
    }
    let rotation = block.rotation_of(raw);
    let mut cells: Vec<Vec3<i32>> = Vec::new();
    for aabb in &block.aabbs {
        let mut turned = rotation.rotate_aabb(aabb, true, true);
        turned.translate(voxel.0 as f32, voxel.1 as f32, voxel.2 as f32);
        let from = |min: f32| (min + FACE_EPSILON).floor() as i32;
        let to = |max: f32| (max - FACE_EPSILON).floor() as i32;
        for x in from(turned.min_x)..=to(turned.max_x) {
            for y in from(turned.min_y)..=to(turned.max_y) {
                for z in from(turned.min_z)..=to(turned.max_z) {
                    let cell = Vec3(x, y, z);
                    if cell != *voxel && !cells.contains(&cell) {
                        cells.push(cell);
                    }
                }
            }
        }
    }
    cells
}

/// Whether any of `aabbs`, in a block's own frame, reaches a whole voxel or
/// more past the unit voxel on any axis: what makes a block wide.
pub fn spans_other_voxels(aabbs: &[AABB]) -> bool {
    let low = -1.0 + FACE_EPSILON;
    let high = 2.0 - FACE_EPSILON;
    aabbs.iter().any(|aabb| {
        aabb.min_x < low
            || aabb.min_y < low
            || aabb.min_z < low
            || aabb.max_x > high
            || aabb.max_y > high
            || aabb.max_z > high
    })
}

/// Whether two boxes share space, not merely a face.
fn overlap(a: &AABB, b: &AABB) -> bool {
    a.min_x < b.max_x - FACE_EPSILON
        && a.max_x > b.min_x + FACE_EPSILON
        && a.min_y < b.max_y - FACE_EPSILON
        && a.max_y > b.min_y + FACE_EPSILON
        && a.min_z < b.max_z - FACE_EPSILON
        && a.max_z > b.min_z + FACE_EPSILON
}

/// The boxes `block` shows a player, turned as `raw` says, standing at
/// `voxel`. None for a block bodies pass through.
fn standing_boxes(
    block: &Block,
    raw: u32,
    voxel: &Vec3<i32>,
    space: &dyn VoxelAccess,
    registry: &Registry,
) -> Vec<AABB> {
    if block.is_passable || block.is_fluid || block.is_empty {
        return Vec::new();
    }
    let rotation = block.rotation_of(raw);
    block
        .get_declared_aabbs(voxel, space, registry)
        .iter()
        .map(|aabb| {
            let mut turned = rotation.rotate_aabb(aabb, true, true);
            turned.translate(voxel.0 as f32, voxel.1 as f32, voxel.2 as f32);
            turned
        })
        .collect()
}

/// The voxel of a block standing in the way of the wide block `raw` placed
/// at `voxel`, if any: one whose solid boxes its boxes would overlap.
///
/// `planned` holds the words a batch is about to write, which stand in for
/// the world's where they differ, so a batch that clears a wall and hangs a
/// screen in its place fits. Touching is not overlapping: a screen hangs
/// flush against the wall behind it and stands on the floor.
pub fn wide_block_blocker(
    space: &dyn VoxelAccess,
    registry: &Registry,
    planned: &HashMap<Vec3<i32>, u32>,
    voxel: &Vec3<i32>,
    raw: u32,
) -> Option<Vec3<i32>> {
    let block = registry.get_block_by_id(BlockUtils::extract_id(raw));
    let rotation = block.rotation_of(raw);
    let word_at = |at: &Vec3<i32>| {
        planned
            .get(at)
            .copied()
            .unwrap_or_else(|| space.get_raw_voxel(at.0, at.1, at.2))
    };
    let in_the_way = |at: &Vec3<i32>, placed: &AABB| {
        if at == voxel {
            return false;
        }
        let word = word_at(at);
        let other = registry.get_block_by_id(BlockUtils::extract_id(word));
        standing_boxes(other, word, at, space, registry)
            .iter()
            .any(|standing| overlap(placed, standing))
    };

    for aabb in &block.aabbs {
        let mut placed = rotation.rotate_aabb(aabb, true, true);
        placed.translate(voxel.0 as f32, voxel.1 as f32, voxel.2 as f32);
        let from = |min: f32| (min + FACE_EPSILON).floor() as i32;
        let to = |max: f32| (max - FACE_EPSILON).floor() as i32;
        for x in from(placed.min_x)..=to(placed.max_x) {
            for y in from(placed.min_y)..=to(placed.max_y) {
                for z in from(placed.min_z)..=to(placed.max_z) {
                    // Wide blocks reaching in from further than the
                    // neighbourhood read below.
                    for (owner, _) in space.wide_blocks_reaching(x, y, z) {
                        if in_the_way(owner, &placed) {
                            return Some(owner.to_owned());
                        }
                    }
                }
            }
        }
        // Every voxel its box enters, and one more on every side: a block
        // there can reach into the box from its own voxel.
        let reach = SWEEP_REACH;
        for x in from(placed.min_x) - reach..=to(placed.max_x) + reach {
            for y in from(placed.min_y) - reach..=to(placed.max_y) + reach {
                for z in from(placed.min_z) - reach..=to(placed.max_z) + reach {
                    let at = Vec3(x, y, z);
                    if in_the_way(&at, &placed) {
                        return Some(at);
                    }
                }
            }
        }
    }
    None
}

/// The voxel of a wide block standing in the way of the block `raw` placed
/// at `voxel`, if any: one whose boxes the placed block's solid boxes would
/// overlap. `planned` stands in for the world as in [`wide_block_blocker`],
/// so a batch that takes the wide block down frees its space.
pub fn wide_block_in_the_way(
    space: &dyn VoxelAccess,
    registry: &Registry,
    planned: &HashMap<Vec3<i32>, u32>,
    voxel: &Vec3<i32>,
    raw: u32,
) -> Option<Vec3<i32>> {
    let covering = space.wide_blocks_covering(voxel.0, voxel.1, voxel.2);
    if covering.is_empty() {
        return None;
    }
    let block = registry.get_block_by_id(BlockUtils::extract_id(raw));
    if block.is_passable || block.is_fluid || block.is_empty {
        return None;
    }
    let rotation = block.rotation_of(raw);
    let placed: Vec<AABB> = block
        .aabbs
        .iter()
        .map(|aabb| {
            let mut turned = rotation.rotate_aabb(aabb, true, true);
            turned.translate(voxel.0 as f32, voxel.1 as f32, voxel.2 as f32);
            turned
        })
        .collect();
    for (owner, _) in covering {
        // The voxel as the batch leaves it: the index is a tick behind.
        let word = planned
            .get(owner)
            .copied()
            .unwrap_or_else(|| space.get_raw_voxel(owner.0, owner.1, owner.2));
        let wide = registry.get_block_by_id(BlockUtils::extract_id(word));
        if !wide.is_wide() {
            continue;
        }
        let standing = standing_boxes(wide, word, owner, space, registry);
        if placed
            .iter()
            .any(|placed| standing.iter().any(|standing| overlap(placed, standing)))
        {
            return Some(owner.to_owned());
        }
    }
    None
}

/// Drop every write of a batch that would put a wide block and another
/// solid block in the same space: a wide block placed or turned into a
/// standing block's boxes, or a block placed into a standing wide block's.
/// The rest of the batch passes through in order. Refused writes are
/// reported once per block, with a count and the first voxel.
pub fn refuse_blocked_wide_updates<L: Copy>(
    space: &dyn VoxelAccess,
    registry: &Registry,
    updates: Vec<(Vec3<i32>, u32, L)>,
) -> Vec<(Vec3<i32>, u32, L)> {
    let wide_ids = registry.wide_block_ids();
    let is_wide = |raw: u32| wide_ids.binary_search(&BlockUtils::extract_id(raw)).is_ok();
    let is_covered = |voxel: &Vec3<i32>, raw: u32| {
        BlockUtils::extract_id(raw) != 0
            && !space
                .wide_blocks_covering(voxel.0, voxel.1, voxel.2)
                .is_empty()
    };
    if wide_ids.is_empty()
        || !updates
            .iter()
            .any(|(voxel, raw, _)| is_wide(*raw) || is_covered(voxel, *raw))
    {
        return updates;
    }

    // Last write to a voxel wins, matching commit order.
    let mut last: HashMap<Vec3<i32>, u32> = HashMap::with_capacity(updates.len());
    for (voxel, raw, _) in &updates {
        last.insert(voxel.clone(), *raw);
    }
    // The batch as it will stand. A wide block not judged yet is not
    // standing yet: of two that would overlap, the earlier one stays.
    let mut planned: HashMap<Vec3<i32>, u32> = last
        .iter()
        .map(|(voxel, raw)| (voxel.clone(), if is_wide(*raw) { 0 } else { *raw }))
        .collect();

    let mut refused: HashMap<u32, (usize, Vec3<i32>, Vec3<i32>)> = HashMap::new();
    let mut kept = Vec::with_capacity(updates.len());
    for (voxel, raw, lane) in updates {
        if is_wide(raw) && last.get(&voxel) == Some(&raw) {
            let current = space.get_raw_voxel(voxel.0, voxel.1, voxel.2);
            let id = BlockUtils::extract_id(raw);
            let moves = BlockUtils::extract_id(current) != id
                || BlockUtils::extract_rotation(current) != BlockUtils::extract_rotation(raw);
            if moves {
                if let Some(blocker) = wide_block_blocker(space, registry, &planned, &voxel, raw) {
                    // The voxel keeps what it holds, for the writes after it.
                    planned.insert(voxel.clone(), current);
                    refused
                        .entry(id)
                        .or_insert((0, voxel.clone(), blocker))
                        .0 += 1;
                    continue;
                }
            }
            planned.insert(voxel.clone(), raw);
        } else if is_covered(&voxel, raw) && last.get(&voxel) == Some(&raw) {
            let current = space.get_raw_voxel(voxel.0, voxel.1, voxel.2);
            let moves = BlockUtils::extract_id(current) != BlockUtils::extract_id(raw)
                || BlockUtils::extract_rotation(current) != BlockUtils::extract_rotation(raw);
            if moves {
                if let Some(blocker) =
                    wide_block_in_the_way(space, registry, &planned, &voxel, raw)
                {
                    planned.insert(voxel.clone(), current);
                    refused
                        .entry(BlockUtils::extract_id(raw))
                        .or_insert((0, voxel.clone(), blocker))
                        .0 += 1;
                    continue;
                }
            }
        }
        kept.push((voxel, raw, lane));
    }

    for (id, (count, first, blocker)) in refused {
        warn!(
            "Dropped {count} write(s) of block {} (id {id}): its boxes overlap the block at {:?}; first at {:?}",
            registry.get_block_by_id(id).name,
            blocker,
            first
        );
    }
    kept
}

/// What a chunk was when it was last scanned: the address of its voxel
/// array and its write epoch. Either moving means its voxels may have.
type ChunkStamp = (usize, u64);

fn stamp_of(chunk: &Chunk) -> ChunkStamp {
    (
        std::sync::Arc::as_ptr(&chunk.voxels) as usize,
        chunk.write_epoch,
    )
}

#[derive(Default)]
pub struct WideBlocks {
    /// Every live chunk as it was last scanned.
    stamps: HashMap<Vec2<i32>, ChunkStamp>,
    /// The wide blocks each chunk holds, for chunks that hold any.
    held: HashMap<Vec2<i32>, Vec<WideBlock>>,
    /// Far voxel -> the wide blocks whose boxes enter it.
    reached: HashMap<Vec3<i32>, Vec<WideBlock>>,
    /// Voxel -> the wide blocks, standing elsewhere, whose boxes enter it.
    covered: HashMap<Vec3<i32>, Vec<WideBlock>>,
}

impl WideBlocks {
    /// Whether no wide block reaches anywhere: the sweep's whole cost in a
    /// world without one.
    pub fn is_empty(&self) -> bool {
        self.reached.is_empty()
    }

    /// The wide blocks whose boxes enter the voxel at `(vx, vy, vz)` from
    /// more than [`SWEEP_REACH`] voxels away.
    pub fn reaching(&self, vx: i32, vy: i32, vz: i32) -> &[WideBlock] {
        self.reached
            .get(&Vec3(vx, vy, vz))
            .map_or(&[], |blocks| blocks.as_slice())
    }

    /// The wide blocks standing in other voxels whose boxes enter the
    /// voxel at `(vx, vy, vz)`: what a block placed there has to fit beside.
    pub fn covering(&self, vx: i32, vy: i32, vz: i32) -> &[WideBlock] {
        if self.covered.is_empty() {
            return &[];
        }
        self.covered
            .get(&Vec3(vx, vy, vz))
            .map_or(&[], |blocks| blocks.as_slice())
    }

    /// How many chunks the last [`Self::refresh`] had to scan.
    pub fn chunks_holding(&self) -> usize {
        self.held.len()
    }

    /// Bring the index up to the chunks as they stand: scan the ones whose
    /// voxels changed since the last call, and forget the ones that left.
    /// Returns how many chunks were scanned.
    pub fn refresh(&mut self, chunks: &HashMap<Vec2<i32>, Chunk>, registry: &Registry) -> usize {
        let wide_ids = registry.wide_block_ids();
        if wide_ids.is_empty() {
            return 0;
        }

        if self.stamps.len() > chunks.len() || self.stamps.keys().any(|c| !chunks.contains_key(c))
        {
            let gone: Vec<Vec2<i32>> = self
                .stamps
                .keys()
                .filter(|coords| !chunks.contains_key(*coords))
                .cloned()
                .collect();
            for coords in gone {
                self.stamps.remove(&coords);
                self.release(&coords, registry);
            }
        }

        let mut scanned = 0;
        for (coords, chunk) in chunks {
            let stamp = stamp_of(chunk);
            if self.stamps.get(coords) == Some(&stamp) {
                continue;
            }
            self.stamps.insert(coords.to_owned(), stamp);
            scanned += 1;

            let found = scan_chunk(chunk, wide_ids);
            if self.held.get(coords).map_or(found.is_empty(), |held| *held == found) {
                continue;
            }
            self.release(coords, registry);
            for (voxel, raw) in &found {
                let block = registry.get_block_by_id(BlockUtils::extract_id(*raw));
                for cell in far_voxels(block, *raw, voxel) {
                    self.reached
                        .entry(cell)
                        .or_default()
                        .push((voxel.to_owned(), *raw));
                }
                for cell in covered_voxels(block, *raw, voxel) {
                    self.covered
                        .entry(cell)
                        .or_default()
                        .push((voxel.to_owned(), *raw));
                }
            }
            if !found.is_empty() {
                self.held.insert(coords.to_owned(), found);
            }
        }
        scanned
    }

    /// The chunk at `coords` was put in or taken out whole: read it afresh
    /// at the next [`Self::refresh`], whatever its stamp says. A chunk that
    /// leaves and comes back between two refreshes can land on the same
    /// allocation with the same epoch.
    pub fn forget(&mut self, coords: &Vec2<i32>) {
        self.stamps.remove(coords);
    }

    /// Take everything the chunk at `coords` held out of the index.
    fn release(&mut self, coords: &Vec2<i32>, registry: &Registry) {
        let Some(held) = self.held.remove(coords) else {
            return;
        };
        for (voxel, raw) in held {
            let block = registry.get_block_by_id(BlockUtils::extract_id(raw));
            for cell in far_voxels(block, raw, &voxel) {
                let emptied = self.reached.get_mut(&cell).is_some_and(|blocks| {
                    blocks.retain(|(owner, _)| *owner != voxel);
                    blocks.is_empty()
                });
                if emptied {
                    self.reached.remove(&cell);
                }
            }
            for cell in covered_voxels(block, raw, &voxel) {
                let emptied = self.covered.get_mut(&cell).is_some_and(|blocks| {
                    blocks.retain(|(owner, _)| *owner != voxel);
                    blocks.is_empty()
                });
                if emptied {
                    self.covered.remove(&cell);
                }
            }
        }
    }
}

/// Every voxel of `chunk` that holds one of `wide_ids`, with its raw word,
/// in a fixed order. Rows above the chunk's fill watermark hold only air
/// and are not read.
fn scan_chunk(chunk: &Chunk, wide_ids: &[u32]) -> Vec<WideBlock> {
    let size = chunk.options.size;
    let max_height = chunk.options.max_height;
    let top = match chunk.top_filled_y {
        Some(top) if top < 0 => return Vec::new(),
        Some(top) => (top as usize).min(max_height - 1),
        None => max_height - 1,
    };
    let (low, high) = wide_ids
        .iter()
        .fold((u32::MAX, 0), |(low, high), id| (low.min(*id), high.max(*id)));
    let data = &chunk.voxels.data;
    let stride = &chunk.voxels.stride;
    let mut found = Vec::new();
    for x in 0..size {
        for y in 0..=top {
            let row = x * stride[0] + y * stride[1];
            for (z, raw) in data[row..row + size].iter().enumerate() {
                let id = BlockUtils::extract_id(*raw);
                if id < low || id > high || !wide_ids.contains(&id) {
                    continue;
                }
                found.push((
                    Vec3(
                        chunk.min.0 + x as i32,
                        y as i32,
                        chunk.min.2 + z as i32,
                    ),
                    *raw,
                ));
            }
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        BlockRotation, ChunkOptions, ChunkRenewal, Chunks, Physics, RigidBody, VoxelAccess,
        WorldConfig, PY_ROTATION,
    };

    const STONE: u32 = 5;
    const PANEL: u32 = 8;
    const SCREEN: u32 = 9;
    const FENCE: u32 = 10;
    const POST: u32 = 11;

    /// A wall screen 3.6 wide and 2.1 tall hung on one voxel: 1.3 past it
    /// on each side and 1.1 above the voxel over it.
    fn screen_box() -> AABB {
        AABB::new()
            .scale_x(3.6)
            .offset_x(-1.3)
            .scale_y(2.1)
            .scale_z(0.18)
            .build()
    }

    fn registry() -> Registry {
        let mut registry = Registry::new();
        registry.register_block(&Block::new("Stone").id(STONE).build());
        // Three wide and two tall: one voxel past its own, which a sweep
        // finds by itself.
        registry.register_block(
            &Block::new("Panel")
                .id(PANEL)
                .aabbs(&[AABB::new()
                    .scale_x(3.0)
                    .offset_x(-1.0)
                    .scale_y(2.0)
                    .scale_z(0.2)
                    .build()])
                .y_rotatable(true)
                .build(),
        );
        registry.register_block(
            &Block::new("Screen")
                .id(SCREEN)
                .aabbs(&[screen_box()])
                .y_rotatable(true)
                .build(),
        );
        // A quarter-voxel post at the back of its voxel, clear of a screen
        // hung at the front of the row.
        registry.register_block(
            &Block::new("Post")
                .id(POST)
                .aabbs(&[AABB::new()
                    .scale_x(0.25)
                    .scale_z(0.25)
                    .offset_z(0.75)
                    .build()])
                .build(),
        );
        registry.register_block(
            &Block::new("Fence")
                .id(FENCE)
                .aabbs(&[AABB::new().scale_x(0.25).scale_z(0.25).build()])
                .barrier_height(1.5)
                .build(),
        );
        registry
    }

    fn chunk_options() -> ChunkOptions {
        let config = WorldConfig::new().build();
        ChunkOptions {
            max_height: config.max_height,
            sub_chunks: config.sub_chunks,
            size: config.chunk_size,
        }
    }

    fn chunks_around_origin() -> Chunks {
        let mut chunks = Chunks::new(&WorldConfig::new().build());
        for cx in -1..=1 {
            for cz in -1..=1 {
                let chunk = Chunk::new("wide-test", cx, cz, &chunk_options());
                chunks.renew(chunk, ChunkRenewal::Full);
            }
        }
        chunks
    }

    fn sorted(mut cells: Vec<Vec3<i32>>) -> Vec<(i32, i32, i32)> {
        cells.sort_by_key(|c| (c.0, c.1, c.2));
        cells.into_iter().map(|c| (c.0, c.1, c.2)).collect()
    }

    #[test]
    fn a_block_is_wide_when_its_boxes_take_up_another_voxel() {
        let registry = registry();
        assert!(registry.get_block_by_id(SCREEN).is_wide());
        assert!(registry.get_block_by_id(PANEL).is_wide());
        assert!(!registry.get_block_by_id(STONE).is_wide());
        assert!(
            !registry.get_block_by_id(FENCE).is_wide(),
            "a barrier one and a half tall is an overhang, not another voxel"
        );
        assert_eq!(registry.wide_block_ids(), &[PANEL, SCREEN]);

        let passable = Block::new("Banner")
            .aabbs(&[screen_box()])
            .is_passable(true)
            .build();
        assert!(!passable.is_wide(), "nothing collides with it at all");
    }

    #[test]
    fn a_wide_block_within_the_sweeps_reach_needs_no_index() {
        let registry = registry();
        let panel = registry.get_block_by_id(PANEL);
        assert!(far_voxels(panel, PANEL, &Vec3(8, 10, 8)).is_empty());

        let mut chunks = chunks_around_origin();
        chunks.set_voxel(8, 10, 8, PANEL);
        chunks.refresh_wide_blocks(&registry);
        assert!(!chunks.has_wide_blocks(), "the sweep finds it by itself");
    }

    fn placing(chunks: &Chunks, registry: &Registry, writes: &[(i32, i32, i32, u32)]) -> Vec<(i32, i32, i32, u32)> {
        let batch = writes
            .iter()
            .map(|(x, y, z, raw)| (Vec3(*x, *y, *z), *raw, ()))
            .collect();
        refuse_blocked_wide_updates(chunks, registry, batch)
            .into_iter()
            .map(|(voxel, raw, _)| (voxel.0, voxel.1, voxel.2, raw))
            .collect()
    }

    #[test]
    fn a_wide_block_is_refused_where_its_box_meets_a_wall() {
        let registry = registry();
        let mut chunks = chunks_around_origin();
        // A floor under it and a wall behind it: both only touch its box.
        for x in 4..=12 {
            chunks.set_voxel(x, 9, 8, STONE);
            for y in 10..=13 {
                chunks.set_voxel(x, y, 7, STONE);
            }
        }
        chunks.refresh_wide_blocks(&registry);
        let screen = [(8, 10, 8, SCREEN)];
        assert_eq!(placing(&chunks, &registry, &screen), screen, "it fits");

        // One block where its far end would be, two voxels over.
        chunks.set_voxel(10, 11, 8, STONE);
        assert!(placing(&chunks, &registry, &screen).is_empty());
        // The panel, three wide, ends before that voxel.
        let panel = [(8, 10, 8, PANEL)];
        assert_eq!(placing(&chunks, &registry, &panel), panel);
        // Turned a quarter the screen runs along z instead, into the wall.
        let turned = BlockUtils::insert_rotation(SCREEN, &BlockRotation::encode(PY_ROTATION, 4));
        chunks.set_voxel(10, 11, 8, 0);
        assert!(placing(&chunks, &registry, &[(8, 10, 8, turned)]).is_empty());
    }

    #[test]
    fn a_wide_block_is_refused_where_another_wide_block_reaches() {
        let registry = registry();
        let mut chunks = chunks_around_origin();
        chunks.set_voxel(8, 10, 8, SCREEN);
        chunks.refresh_wide_blocks(&registry);

        // Two voxels up, the lower screen's top edge is in the way; its
        // voxel is further off than the neighbourhood a placement reads.
        assert!(placing(&chunks, &registry, &[(8, 12, 8, SCREEN)]).is_empty());
        assert_eq!(placing(&chunks, &registry, &[(8, 13, 8, SCREEN)]).len(), 1);
        // Side by side their boxes would overlap until four voxels apart.
        assert!(placing(&chunks, &registry, &[(11, 10, 8, SCREEN)]).is_empty());
        assert_eq!(placing(&chunks, &registry, &[(12, 10, 8, SCREEN)]).len(), 1);
        // The one standing can be turned or written again where it is.
        assert_eq!(placing(&chunks, &registry, &[(8, 10, 8, SCREEN)]).len(), 1);
    }

    #[test]
    fn a_batch_is_judged_as_it_will_stand() {
        let registry = registry();
        let mut chunks = chunks_around_origin();
        chunks.set_voxel(10, 11, 8, STONE);
        chunks.refresh_wide_blocks(&registry);

        // The same batch clears the block in the way.
        let cleared = [(10, 11, 8, 0), (8, 10, 8, SCREEN)];
        assert_eq!(placing(&chunks, &registry, &cleared), cleared);

        // The same batch builds the wall it would stand in: the wall stays,
        // the screen does not, and everything else passes untouched.
        chunks.set_voxel(10, 11, 8, 0);
        let walled = [(8, 10, 8, SCREEN), (6, 10, 8, STONE), (20, 10, 20, STONE)];
        assert_eq!(
            placing(&chunks, &registry, &walled),
            vec![(6, 10, 8, STONE), (20, 10, 20, STONE)]
        );

        // Two screens in one batch that would overlap: the first stands.
        let pair = [(8, 10, 8, SCREEN), (10, 10, 8, SCREEN)];
        assert_eq!(placing(&chunks, &registry, &pair), vec![(8, 10, 8, SCREEN)]);
    }

    #[test]
    fn a_block_is_refused_inside_a_standing_wide_block() {
        let registry = registry();
        let mut chunks = chunks_around_origin();
        chunks.set_voxel(8, 10, 8, SCREEN);
        chunks.set_voxel(8, 20, 8, PANEL);
        chunks.refresh_wide_blocks(&registry);

        // Its far end, its near side and its top edge are all taken.
        for at in [(10, 10, 8), (6, 11, 8), (9, 10, 8), (8, 12, 8), (8, 11, 8)] {
            assert!(
                placing(&chunks, &registry, &[(at.0, at.1, at.2, STONE)]).is_empty(),
                "stone at {at:?} is inside the screen"
            );
        }
        // Beside, behind, in front of and over it is free.
        for at in [(11, 10, 8), (8, 10, 7), (8, 10, 9), (8, 13, 8), (5, 10, 8)] {
            assert_eq!(
                placing(&chunks, &registry, &[(at.0, at.1, at.2, STONE)]).len(),
                1,
                "stone at {at:?} only touches the screen"
            );
        }
        // A wide block the sweep finds by itself holds its space too.
        assert!(placing(&chunks, &registry, &[(9, 21, 8, STONE)]).is_empty());
        assert_eq!(placing(&chunks, &registry, &[(10, 20, 8, STONE)]).len(), 1);
        // A slim post that stays clear of the thin screen fits beside it.
        let post = registry.get_block_by_name("Post").id;
        assert_eq!(placing(&chunks, &registry, &[(9, 10, 8, post)]).len(), 1);
    }

    #[test]
    fn breaking_and_freed_space_are_never_refused() {
        let registry = registry();
        let mut chunks = chunks_around_origin();
        chunks.set_voxel(8, 10, 8, SCREEN);
        chunks.refresh_wide_blocks(&registry);
        // Air into its frame, and the screen itself taken down.
        let air = [(10, 11, 8, 0)];
        assert_eq!(placing(&chunks, &registry, &air), air);
        // The same batch takes the screen down and builds where it was.
        let writes = [(8, 10, 8, 0), (10, 11, 8, STONE)];
        assert_eq!(placing(&chunks, &registry, &writes), writes);
        // Broken this tick, not yet out of the index: its space is free.
        chunks.set_voxel(8, 10, 8, 0);
        assert_eq!(placing(&chunks, &registry, &[(10, 11, 8, STONE)]).len(), 1);
    }

    #[test]
    fn the_far_voxels_are_the_ones_two_or_more_away() {
        let registry = registry();
        let screen = registry.get_block_by_id(SCREEN);
        let at = Vec3(8, 10, 8);
        // Its box runs x 6.7..10.3 and y 10..12.1 in the z = 8 layer: the
        // columns at x 6 and 10, and the row at y 12.
        assert_eq!(
            sorted(far_voxels(screen, SCREEN, &at)),
            vec![
                (6, 10, 8),
                (6, 11, 8),
                (6, 12, 8),
                (7, 12, 8),
                (8, 12, 8),
                (9, 12, 8),
                (10, 10, 8),
                (10, 11, 8),
                (10, 12, 8),
            ]
        );

        // Turned a quarter, it runs along z instead.
        let turned = BlockUtils::insert_rotation(SCREEN, &BlockRotation::encode(PY_ROTATION, 4));
        let cells = far_voxels(screen, turned, &at);
        assert_eq!(cells.len(), 9);
        assert!(cells.iter().all(|c| (c.0 - at.0).abs() <= 1));
        assert!(cells.iter().any(|c| (c.2 - at.2).abs() == 2));
    }

    #[test]
    fn the_index_follows_placing_turning_and_breaking() {
        let registry = registry();
        let mut chunks = chunks_around_origin();
        assert_eq!(chunks.refresh_wide_blocks(&registry), 9, "every chunk once");
        assert!(!chunks.has_wide_blocks());
        assert_eq!(chunks.refresh_wide_blocks(&registry), 0, "nothing changed");

        chunks.set_voxel(8, 10, 8, SCREEN);
        assert!(
            !chunks.has_wide_blocks(),
            "the index is brought up once a tick, not by the write"
        );
        assert_eq!(chunks.refresh_wide_blocks(&registry), 1, "only its chunk");
        assert!(chunks.has_wide_blocks());
        assert_eq!(chunks.wide_blocks_reaching(10, 11, 8).len(), 1);
        assert_eq!(chunks.wide_blocks_reaching(10, 11, 8)[0].0, Vec3(8, 10, 8));
        assert!(chunks.wide_blocks_reaching(9, 11, 8).is_empty(), "the sweep's own");
        assert!(chunks.wide_blocks_reaching(8, 10, 10).is_empty());

        chunks.set_voxel_rotation(8, 10, 8, &BlockRotation::encode(PY_ROTATION, 4));
        chunks.refresh_wide_blocks(&registry);
        assert!(chunks.wide_blocks_reaching(10, 11, 8).is_empty());
        assert!(
            !chunks.wide_blocks_reaching(8, 10, 10).is_empty()
                || !chunks.wide_blocks_reaching(8, 10, 6).is_empty()
        );

        chunks.set_voxel(8, 10, 8, 0);
        chunks.refresh_wide_blocks(&registry);
        assert!(!chunks.has_wide_blocks());
    }

    #[test]
    fn a_block_at_a_chunk_edge_reaches_into_the_next_chunk() {
        let registry = registry();
        let mut chunks = chunks_around_origin();
        chunks.set_voxel(15, 10, 8, SCREEN);
        chunks.refresh_wide_blocks(&registry);
        assert_eq!(chunks.wide_blocks_reaching(17, 10, 8).len(), 1);

        // Its chunk leaves; the voxels it reached into are let go.
        chunks.map.remove(&Vec2(0, 0));
        chunks.refresh_wide_blocks(&registry);
        assert!(!chunks.has_wide_blocks());

        // And comes back, as a chunk loaded from disk does.
        let mut chunk = Chunk::new("wide-test", 0, 0, &chunk_options());
        chunk.set_voxel(15, 10, 8, SCREEN);
        chunks.renew(chunk, ChunkRenewal::Full);
        chunks.refresh_wide_blocks(&registry);
        assert_eq!(chunks.wide_blocks_reaching(17, 10, 8).len(), 1);
    }

    #[test]
    fn a_registry_with_no_wide_block_never_scans() {
        let mut registry = Registry::new();
        registry.register_block(&Block::new("Stone").id(STONE).build());
        let mut chunks = chunks_around_origin();
        chunks.set_voxel(8, 10, 8, STONE);
        assert_eq!(chunks.refresh_wide_blocks(&registry), 0);
        assert!(!chunks.has_wide_blocks());
    }

    fn body(width: f32, height: f32) -> RigidBody {
        let aabb = AABB::new()
            .scale_x(width)
            .scale_y(height)
            .scale_z(width)
            .build();
        RigidBody::new(&aabb).build()
    }

    /// Moves `body` so its box starts at `min`.
    fn stand(body: &mut RigidBody, min: (f32, f32, f32)) {
        let dx = min.0 - body.aabb.min_x;
        let dy = min.1 - body.aabb.min_y;
        let dz = min.2 - body.aabb.min_z;
        body.aabb.translate(dx, dy, dz);
    }

    #[test]
    fn a_body_lands_on_the_top_edge_of_a_wide_block() {
        let registry = registry();
        let mut chunks = chunks_around_origin();
        chunks.set_voxel(8, 10, 8, SCREEN);

        // Before the index is brought up the block is found only from its
        // own voxel's neighbourhood: a body settling the last half voxel
        // onto its top edge, two voxels over the block, sinks into it.
        let mut early = body(0.6, 1.8);
        stand(&mut early, (9.3, 12.6, 7.8));
        let fell = Physics::displace_body(&mut early, &Vec3(0.0, -0.55, 0.0), &chunks, &registry);
        assert!(
            (fell.1 + 0.55).abs() < 0.01,
            "unindexed, it sinks past the top edge: {fell:?}"
        );

        chunks.refresh_wide_blocks(&registry);
        let mut body = body(0.6, 1.8);
        stand(&mut body, (9.3, 12.6, 7.8));
        Physics::displace_body(&mut body, &Vec3(0.0, -0.55, 0.0), &chunks, &registry);
        assert!(
            (body.aabb.min_y - 12.1).abs() < 0.01,
            "it stands on the top edge at 12.1, feet at {}",
            body.aabb.min_y
        );
        assert_eq!(body.resting[1], -1);
    }

    #[test]
    fn a_body_is_stopped_by_the_far_end_of_a_wide_block() {
        let registry = registry();
        let mut chunks = chunks_around_origin();
        chunks.set_voxel(8, 10, 8, SCREEN);
        chunks.refresh_wide_blocks(&registry);

        // A slim body wholly inside the voxel column two over from the
        // block, walking at the last 0.3 of its box.
        let mut slim = body(0.25, 0.9);
        stand(&mut slim, (10.02, 10.2, 9.5));
        Physics::displace_body(&mut slim, &Vec3(0.0, 0.0, -3.0), &chunks, &registry);
        assert!(
            (slim.aabb.min_z - 8.18).abs() < 0.01,
            "stopped at the block's face at z 8.18, at {}",
            slim.aabb.min_z
        );

        // Past the end of its box there is nothing to meet.
        let mut clear = body(0.25, 0.9);
        stand(&mut clear, (10.4, 10.2, 9.5));
        let moved = Physics::displace_body(&mut clear, &Vec3(0.0, 0.0, -3.0), &chunks, &registry);
        assert!((moved.2 + 3.0).abs() < 0.01, "walks on by: {moved:?}");
    }

    #[test]
    fn a_chunk_swapped_for_another_between_refreshes_is_read_again() {
        let registry = registry();
        let mut chunks = chunks_around_origin();
        chunks.set_voxel(8, 10, 8, SCREEN);
        chunks.refresh_wide_blocks(&registry);
        assert!(chunks.has_wide_blocks());

        // An empty chunk takes its place before the next refresh.
        chunks.renew(
            Chunk::new("wide-test", 0, 0, &chunk_options()),
            ChunkRenewal::Full,
        );
        assert_eq!(chunks.refresh_wide_blocks(&registry), 1);
        assert!(!chunks.has_wide_blocks());
    }

    /// What the index costs a tick, printed. Run with
    /// `cargo test -p voxelize --lib --release wide::tests::costs -- --ignored --nocapture`.
    #[test]
    #[ignore = "a measurement, not a check"]
    fn costs() {
        use std::time::Instant;

        const SIDE: i32 = 32;
        const FLOOR: i32 = 96;
        let build = |registry: &Registry| {
            let config = WorldConfig::new().max_height(512).build();
            let mut chunks = Chunks::new(&config);
            let options = ChunkOptions {
                max_height: 512,
                sub_chunks: config.sub_chunks,
                size: config.chunk_size,
            };
            for cx in 0..SIDE {
                for cz in 0..SIDE {
                    let mut chunk = Chunk::new("wide-cost", cx, cz, &options);
                    let size = options.size as i32;
                    for x in 0..size {
                        for z in 0..size {
                            for y in 0..FLOOR {
                                chunk.set_voxel(cx * size + x, y, cz * size + z, STONE);
                            }
                        }
                    }
                    chunks.renew(chunk, ChunkRenewal::Full);
                }
            }
            chunks.refresh_wide_blocks(registry);
            chunks
        };
        let walk = |label: &str, chunks: &Chunks, registry: &Registry, at: (f32, f32)| {
            const STEPS: usize = 400_000;
            let mut walker = body(0.6, 0.9);
            stand(&mut walker, (at.0, FLOOR as f32, at.1));
            let started = Instant::now();
            for step in 0..STEPS {
                let side = if step % 2 == 0 { 0.05 } else { -0.05 };
                Physics::displace_body(&mut walker, &Vec3(side, -0.02, -side), chunks, registry);
            }
            println!(
                "[wide] {label}: {:.0} ns a sweep",
                started.elapsed().as_nanos() as f64 / STEPS as f64
            );
        };

        let mut plain = Registry::new();
        plain.register_block(&Block::new("Stone").id(STONE).build());
        let chunks = build(&plain);
        walk("no wide block registered", &chunks, &plain, (250.3, 250.3));
        walk("no wide block registered", &chunks, &plain, (250.3, 250.3));

        let registry = registry();
        let started = Instant::now();
        let mut chunks = build(&registry);
        println!("[wide] world of {} chunks built in {:?}", SIDE * SIDE, started.elapsed());
        walk("wide block registered, none placed", &chunks, &registry, (250.3, 250.3));

        for chunk in chunks.map.values_mut() {
            chunk.write_epoch += 1;
        }
        let started = Instant::now();
        let scanned = chunks.refresh_wide_blocks(&registry);
        println!(
            "[wide] scan of every chunk (filled to y {FLOOR} of 512): {:.1} us a chunk over {scanned}",
            started.elapsed().as_micros() as f64 / scanned as f64
        );

        let started = Instant::now();
        for _ in 0..1_000 {
            chunks.refresh_wide_blocks(&registry);
        }
        println!(
            "[wide] refresh with nothing changed, {} chunks: {:.1} us a tick",
            SIDE * SIDE,
            started.elapsed().as_micros() as f64 / 1_000.0
        );

        chunks.set_voxel(40, FLOOR, 40, SCREEN);
        let started = Instant::now();
        chunks.refresh_wide_blocks(&registry);
        println!("[wide] refresh after one block placed: {:?}", started.elapsed());
        walk("one wide block placed, far away", &chunks, &registry, (250.3, 250.3));
        walk("standing against a wide block", &chunks, &registry, (41.7, 40.3));
    }

    #[test]
    fn a_wide_block_just_broken_holds_nothing() {
        let registry = registry();
        let mut chunks = chunks_around_origin();
        chunks.set_voxel(8, 10, 8, SCREEN);
        chunks.refresh_wide_blocks(&registry);
        // Broken this tick: the index still names it until the next refresh.
        chunks.set_voxel(8, 10, 8, 0);
        assert!(chunks.has_wide_blocks());

        let mut body = body(0.6, 1.8);
        stand(&mut body, (9.3, 12.6, 7.8));
        let fell = Physics::displace_body(&mut body, &Vec3(0.0, -0.55, 0.0), &chunks, &registry);
        assert!((fell.1 + 0.55).abs() < 0.01, "nothing is there: {fell:?}");
    }
}
