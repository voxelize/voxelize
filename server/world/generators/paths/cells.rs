use super::super::TreeRng;

// Fixed-point voxel coordinates keep comparisons exact at cell seams, even
// at opposite ends of the i32 domain. Only the final distances use floats.
const SCALE: i64 = 1 << 16;
const STEP: u64 = 0x9e37_79b9_7f4a_7c15;

/// A stateless, seeded 2D Worley field. Each square contains one jittered
/// site. Low values of [`CellSample::edge`] trace connected Voronoi borders.
/// The default uses seed zero and a 64-voxel spacing.
#[derive(Clone, Copy, Debug)]
pub struct CellField {
    seed: u64,
    size: i64,
}

/// The two closest sites' distance gap and the nearest site's identity.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CellSample {
    /// F2 minus F1 in voxels. Zero on a bisector, increasing inland.
    /// This is a noise value, not the perpendicular distance to the border.
    pub edge: f64,
    /// Stable hash of the owner site. The smaller hash wins an exact tie.
    pub id: u64,
    /// Vector from the sample to the owner site in voxels, ordered X, Z.
    pub offset: [f64; 2],
}

impl Default for CellField {
    fn default() -> Self {
        Self::new(0, 64)
    }
}

impl CellField {
    /// Create a field with one site per square of side `size` voxels.
    /// A size of zero selects the minimum spacing of one voxel.
    pub const fn new(seed: u64, size: u32) -> Self {
        Self {
            seed,
            size: if size == 0 { 1 } else { size as i64 },
        }
    }

    /// Sample at world coordinates, including negative coordinates.
    /// The search always visits nine sites and allocates no memory.
    pub fn sample(self, x: i32, z: i32) -> CellSample {
        let x = i64::from(x);
        let z = i64::from(z);
        let cx = x.div_euclid(self.size);
        let cz = z.div_euclid(self.size);
        let mut nearest = Nearest::new();

        // Sites stay in [3/16, 13/16] of each cell. Let m be the distance
        // to the closest side in cell units (0..=1/2). Our own site and
        // the one across that side both have squared distance at most
        // (13/16 + m)^2 + (13/16 - m)^2. Every site outside this 3x3 is
        // at least 19/16 + m away, strictly farther than both candidates.
        for iz in cz - 1..=cz + 1 {
            let dz = (iz * self.size - z) * SCALE;
            for ix in cx - 1..=cx + 1 {
                let dx = (ix * self.size - x) * SCALE;
                let (id, sx, sz) = self.site(ix, iz);
                nearest.consider(id, dx + sx, dz + sz);
            }
        }
        nearest.sample()
    }

    /// Smooth signed variation in [-1, 1] along a route. Multiply by the
    /// desired lateral amplitude in voxels. At each knot compare F2 - F1
    /// one cell either side of the X axis, bending toward the closer border.
    /// The knots are `size` voxels apart and the first two derivatives
    /// vanish at every junction.
    pub fn bend(self, along: i32) -> f64 {
        let along = i64::from(along);
        let knot = along.div_euclid(self.size);
        let t = (along - knot * self.size) as f64 / self.size as f64;
        let w = t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
        let a = self.knot_value(knot);
        if t == 0.0 {
            return a;
        }
        (a + (self.knot_value(knot + 1) - a) * w).clamp(-1.0, 1.0)
    }

    fn knot_value(self, knot: i64) -> f64 {
        let left = self.corner_gap(knot, -1);
        let right = self.corner_gap(knot, 1);
        // Dampen the response when both sides almost touch a border.
        (left - right) / (left + right + self.size as f64 / 16.0)
    }

    fn corner_gap(self, cx: i64, cz: i64) -> f64 {
        // Exactly at a grid corner the four incident sites are within
        // sqrt(2) * 13/16 cells. All others are at least 19/16 away.
        // Stay in cell coordinates so knots outside i32 never wrap.
        let mut nearest = Nearest::new();
        for iz in -1..=0 {
            for ix in -1..=0 {
                let (id, sx, sz) = self.site(cx + ix, cz + iz);
                nearest.consider(id, sx + ix * self.size * SCALE, sz + iz * self.size * SCALE);
            }
        }
        nearest.sample().edge
    }

    #[inline]
    fn site(self, x: i64, z: i64) -> (u64, i64, i64) {
        let key = self
            .seed
            .wrapping_add(STEP)
            .wrapping_add((x as u64).wrapping_mul(0xbf58_476d_1ce4_e5b9))
            .wrapping_add((z as u64).wrapping_mul(0x94d0_49bb_1331_11eb));
        let id = TreeRng::scramble(key);
        // 8192 equiprobable positions per axis across 5/8 of the cell.
        let jitter = |bits: u64| (3 * SCALE / 16 + 5 * (bits & 8191) as i64) * self.size;
        (id, jitter(id), jitter(id >> 32))
    }
}

struct Nearest {
    first: (i128, u64),
    second: i128,
    offset: [i64; 2],
}

impl Nearest {
    fn new() -> Self {
        Self {
            first: (i128::MAX, u64::MAX),
            second: i128::MAX,
            offset: [0; 2],
        }
    }

    #[inline]
    fn consider(&mut self, id: u64, dx: i64, dz: i64) {
        // At maximum spacing a component takes up to 49 bits before squaring.
        let squared = i128::from(dx).pow(2) + i128::from(dz).pow(2);
        if (squared, id) < self.first {
            self.second = self.first.0;
            self.first = (squared, id);
            self.offset = [dx, dz];
        } else if squared < self.second {
            self.second = squared;
        }
    }

    fn sample(self) -> CellSample {
        let (first, id) = self.first;
        // Rationalize F2 - F1 to preserve small gaps near a tie. Distinct
        // cells cannot share a site, so at least one distance is positive.
        let sum = (self.second as f64).sqrt() + (first as f64).sqrt();
        CellSample {
            edge: (self.second - first) as f64 / (sum * SCALE as f64),
            id,
            offset: self.offset.map(|v| v as f64 / SCALE as f64),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn brute(field: CellField, x: i32, z: i32) -> CellSample {
        let x = i64::from(x);
        let z = i64::from(z);
        let cx = x.div_euclid(field.size);
        let cz = z.div_euclid(field.size);
        let mut sites = Vec::new();
        for ix in cx - 4..=cx + 4 {
            for iz in cz - 4..=cz + 4 {
                let (id, sx, sz) = field.site(ix, iz);
                let dx = ix * field.size * SCALE + sx - x * SCALE;
                let dz = iz * field.size * SCALE + sz - z * SCALE;
                let d2 = i128::from(dx).pow(2) + i128::from(dz).pow(2);
                sites.push((d2, id, dx, dz));
            }
        }
        sites.sort_unstable();
        let (first, id, dx, dz) = sites[0];
        CellSample {
            edge: ((sites[1].0 as f64).sqrt() - (first as f64).sqrt()) / SCALE as f64,
            id,
            offset: [dx as f64 / SCALE as f64, dz as f64 / SCALE as f64],
        }
    }

    #[test]
    fn bounded_search_matches_a_sorted_nine_by_nine_window() {
        for size in [1, 7, 64, 257, u32::MAX] {
            for seed in [0, STEP, u64::MAX] {
                let field = CellField::new(seed, size);
                let s = i32::try_from(size).unwrap_or(i32::MAX - 1);
                let points = [
                    i32::MIN,
                    -s - 1,
                    -s,
                    -s + 1,
                    -s / 2,
                    -1,
                    0,
                    1,
                    s / 2,
                    s - 1,
                    s,
                    s + 1,
                    i32::MAX,
                ];
                for x in points {
                    for z in points {
                        let got = field.sample(x, z);
                        let expected = brute(field, x, z);
                        assert_eq!(got.id, expected.id);
                        assert_eq!(got.offset, expected.offset);
                        assert!(got.edge >= 0.0);
                        assert!((got.edge - expected.edge).abs() < f64::from(size) * 1e-12);
                    }
                }
            }
        }
    }

    #[test]
    fn exact_ties_are_independent_of_visit_order() {
        for order in [[8, 3, 5], [3, 5, 8], [5, 8, 3]] {
            let mut nearest = Nearest::new();
            for id in order {
                let (dx, dz) = match id {
                    3 => (3, -4),
                    5 => (-5, 0),
                    _ => (0, 5),
                };
                nearest.consider(id, dx * SCALE, dz * SCALE);
            }
            let got = nearest.sample();
            assert_eq!(got.edge, 0.0);
            assert_eq!(got.id, 3);
            assert_eq!(got.offset, [3.0, -4.0]);
        }
    }

    #[test]
    fn default_and_zero_spacing_are_defined() {
        let at = |field: CellField| (field.sample(-17, 56), field.bend(-23));
        assert_eq!(at(CellField::default()), at(CellField::new(0, 64)));
        assert_eq!(at(CellField::new(2, 0)), at(CellField::new(2, 1)));
        assert_ne!(at(CellField::new(2, 1)), at(CellField::new(3, 1)));
    }

    #[test]
    fn bends_follow_the_difference_between_voronoi_borders() {
        for size in [1, 7, 64, 257] {
            let field = CellField::new(STEP, size as u32);
            for knot in -12..=12 {
                let x = knot * size;
                let left = field.sample(x, -size).edge;
                let right = field.sample(x, size).edge;
                let expected = (left - right) / (left + right + f64::from(size) / 16.0);
                assert_eq!(field.bend(x), expected);
            }
        }
    }

    #[test]
    fn bends_are_bounded_and_smooth_across_negative_knots() {
        let field = CellField::default();
        assert_ne!(field.bend(-64), field.bend(0));
        for along in -512..=512 {
            let value = field.bend(along);
            assert!((-1.0..=1.0).contains(&value));
            // Quintic interpolation peaks at 1.875 times the secant slope.
            let delta = (field.bend(along + 1) - value).abs();
            assert!(delta <= 3.75 / 64.0);
            if along % 64 == 0 {
                assert!(delta < 0.0001);
                assert!((field.bend(along - 1) - value).abs() < 0.0001);
            }
        }
        for size in [0, 1, u32::MAX] {
            let field = CellField::new(u64::MAX, size);
            for along in [i32::MIN, i32::MAX] {
                assert!((-1.0..=1.0).contains(&field.bend(along)));
            }
        }
    }
}
