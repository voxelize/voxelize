use super::{Route, Section};
use crate::{Chunk, VoxelAccess};

/// Posts under the two outside deck lanes (one under a single-width path).
/// Each stops at the first occupied voxel or after `depth` blocks.
#[derive(Clone, Copy, Debug)]
pub struct Piers {
    /// Spacing in stations, starting at the first anchor. Zero disables.
    pub every: u16,
    pub depth: u16,
}

/// Extra structure outside the walkable lanes. Default is just the deck.
#[derive(Clone, Copy, Debug, Default)]
pub struct Profile {
    pub trim: bool,
    /// Height above the highest adjoining tread. Non-zero inserts trim,
    /// including the return edges around corners on a slope.
    pub rail_height: u8,
    pub piers: Option<Piers>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Part {
    Deck,
    Trim,
    Rail,
    Support,
}

/// One real voxel, suitable for a material selector or a custom stage.
/// Station is a world coordinate. Distance is measured from the end with
/// lower station. Lanes count from the lower cross coordinate.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Tile {
    pub at: [i32; 3],
    pub part: Part,
    pub station: i32,
    pub distance: i32,
    pub lane: i32,
    pub section: Section,
}

impl Tile {
    /// Interlaced runs of `repeat` voxels with alternating over/under rows.
    pub fn weave(&self, repeat: u8) -> bool {
        let period = i32::from(repeat.max(1));
        (self.distance / period ^ self.lane.div_euclid(period)) & 1 != 0
    }
}

impl Route {
    /// First obstruction above the floor, in canonical order. Use a
    /// deterministic terrain sampler covering the *whole* route for an
    /// all-or-nothing decision, before clipping to individual chunks.
    pub fn obstruction(
        &self,
        clearance: u8,
        mut occupied: impl FnMut([i32; 3]) -> bool,
    ) -> Option<[i32; 3]> {
        for u in self.stations() {
            let s = self.section(u)?;
            for v in s.low..=s.high {
                let [x, z] = self.point(u, v);
                for i in 1..=i32::from(clearance) {
                    let Some(y) = s.height.checked_add(i) else {
                        return Some([x, i32::MAX, z]);
                    };
                    if occupied([x, y, z]) {
                        return Some([x, y, z]);
                    }
                }
            }
        }
        None
    }

    /// Visit the footprint inside inclusive [x,z] bounds. Returning false
    /// at an occupied support voxel stops only that post. Stations just
    /// outside the clip are evaluated for trim, never written.
    pub fn visit(
        &self,
        min: [i32; 2],
        max: [i32; 2],
        profile: Profile,
        mut place: impl FnMut(Tile) -> bool,
    ) {
        let (u0, v0) = self.axis.project(min[0], min[1]);
        let (u1, v1) = self.axis.project(max[0], max[1]);
        let start = u0.max(self.start);
        let end = u1.min(self.end);
        if start > end || v0 > v1 {
            return;
        }
        let mut current = self.section(start).unwrap();
        let mut previous = self.section(start.saturating_sub(1)).unwrap_or(current);
        for u in start..=end {
            let next = self.section(u.saturating_add(1)).unwrap_or(current);
            let (a, b) = if profile.trim || profile.rail_height > 0 {
                (
                    current.low.min(previous.low).min(next.low) - 1,
                    current.high.max(previous.high).max(next.high) + 1,
                )
            } else {
                (current.low, current.high)
            };
            for v in a.max(v0)..=b.min(v1) {
                let [x, z] = self.point(u, v);
                let distance = u - self.start;
                let mut emit = |dy, part| {
                    let Some(y) = current.height.checked_add(dy) else {
                        return false;
                    };
                    place(Tile {
                        at: [x, y, z],
                        part,
                        station: u,
                        distance,
                        lane: v - current.low,
                        section: current,
                    })
                };
                if (current.low..=current.high).contains(&v) {
                    emit(0, Part::Deck);
                    if let Some(piers) = profile.piers {
                        let pier_lane = if self.width == 1 {
                            v == current.centre
                        } else {
                            v == current.low || v == current.high
                        };
                        if piers.every > 0 && distance % i32::from(piers.every) == 0 && pier_lane {
                            for i in 1..=i32::from(piers.depth) {
                                if !emit(-i, Part::Support) {
                                    break;
                                }
                            }
                        }
                    }
                } else {
                    emit(0, Part::Trim);
                    if profile.rail_height == 0 {
                        continue;
                    }
                    // A return borders a deck in the next or previous
                    // station. Their heights differ by at most one.
                    let step = [previous, next]
                        .iter()
                        .any(|s| s.height > current.height && (s.low..=s.high).contains(&v));
                    for i in 1..=i32::from(profile.rail_height) + i32::from(step) {
                        emit(i, Part::Rail);
                    }
                }
            }
            previous = current;
            current = next;
        }
    }

    /// Stamp only air in this chunk, preserving terrain and player builds.
    /// The material callback returns packed raw voxels, or zero to omit a
    /// piece. Returns the number of writes. For surface replacement or
    /// world-specific rules use [Self::visit] with your own writer.
    pub fn stamp(
        &self,
        chunk: &mut Chunk,
        profile: Profile,
        mut material: impl FnMut(Tile) -> u32,
    ) -> usize {
        let min = [chunk.min.0, chunk.min.2];
        let max = [chunk.max.0 - 1, chunk.max.2 - 1];
        let mut writes = 0;
        self.visit(min, max, profile, |tile| {
            let [x, y, z] = tile.at;
            if !chunk.contains(x, y, z) || chunk.get_raw_voxel(x, y, z) != 0 {
                return false;
            }
            let raw = material(tile);
            if raw != 0 && chunk.set_raw_voxel(x, y, z, raw) {
                writes += 1;
            }
            true
        });
        writes
    }
}
