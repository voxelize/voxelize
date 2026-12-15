//! Opt-in world-space road planning. Plan once from the same terrain
//! sampler for all chunks. Material selection belongs to the caller.
use std::cmp::Reverse;
use std::collections::{BTreeMap, BinaryHeap, HashMap};

type Point = [i32; 2];
type Cell = [i32; 3];
const DIRS: [Point; 4] = [[1, 0], [0, 1], [-1, 0], [0, -1]];

/// Nearest Voronoi cell and Euclidean distances in world blocks.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RoadCell {
    pub id: u64,
    pub f1: f64,
    pub f2: f64,
}

impl RoadCell {
    /// Small near cell boundaries. Threshold this for a connected street
    /// network at district scale or for grout at paving scale.
    pub fn edge(self) -> f64 {
        self.f2 - self.f1
    }

    /// A cardinal, fixed-width street network in half-open world XZ bounds.
    /// Every edge shared by two different districts contributes both of its
    /// corner vertices. This follows the zeroes of F2 - F1 without leaving
    /// diagonal gaps or widening the road between nearby sites.
    ///
    /// Use small regions or individual chunks. The scan includes the halo
    /// needed for the given width and uses only one previous row of sites.
    /// The caller supplies grades, materials and any protected-lot policy.
    pub fn streets(
        seed: u64,
        size: u16,
        width: u8,
        min: Point,
        max: Point,
    ) -> Result<Vec<Point>, RoadError> {
        if !(1..=32).contains(&width)
            || size == 0
            || min
                .iter()
                .chain(max.iter())
                .any(|c| c.unsigned_abs() > 500_000_000)
            || min[0] >= max[0]
            || min[1] >= max[1]
        {
            return Err(RoadError::Invalid);
        }
        let w = i32::from(width);
        let lo = -(w - 1) / 2;
        let hi = w / 2;
        let x0 = min[0] - hi;
        let z0 = min[1] - hi;
        let x1 = max[0] - lo;
        let z1 = max[1] - lo;
        if i64::from(x1 - x0 + 1) * i64::from(z1 - z0 + 1) > 1_048_576 {
            return Err(RoadError::Budget);
        }
        let owner = |x, z| Self::sample(seed, size, x, z).id;
        let mut prior: Vec<_> = (z0 - 1..z1).map(|z| owner(x0 - 1, z)).collect();
        let mut last_x = vec![x0 - w; prior.len() - 1];
        let mut out = Vec::new();
        for x in x0..x1 {
            let mut left = owner(x, z0 - 1);
            let mut diag = std::mem::replace(&mut prior[0], left);
            let mut last_z = z0 - w;
            for (i, z) in (z0..z1).enumerate() {
                let site = owner(x, z);
                let above = std::mem::replace(&mut prior[i + 1], site);
                if site != left || site != above || site != diag {
                    last_x[i] = x;
                }
                // Separable square brush. Each boundary only needs one
                // visit, even when several districts meet in a junction.
                if x - last_x[i] < w {
                    last_z = z;
                }
                if z - last_z < w && x + lo >= min[0] && z + lo >= min[1] {
                    out.push([x + lo, z + lo]);
                }
                diag = above;
                left = site;
            }
        }
        Ok(out)
    }

    /// Stable at negative coordinates. Sites occupy the middle half of
    /// each cell, so a site two cells away cannot be among the nearest two.
    pub fn sample(seed: u64, size: u16, x: i32, z: i32) -> Self {
        let s = i64::from(size.max(1));
        let (x, z) = (i64::from(x), i64::from(z));
        let mut out = Self {
            id: 0,
            f1: f64::INFINITY,
            f2: f64::INFINITY,
        };
        for i in -1..=1 {
            for j in -1..=1 {
                let a = x.div_euclid(s) + i;
                let b = z.div_euclid(s) + j;
                // SplitMix64 finalizer on the signed cell key.
                let mut h = seed
                    ^ (a as u64).wrapping_mul(0x9e3779b97f4a7c15)
                    ^ (b as u64).wrapping_mul(0xd1b54a32d192ed03).rotate_left(29);
                h = (h ^ (h >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
                h = (h ^ (h >> 27)).wrapping_mul(0x94d049bb133111eb);
                h ^= h >> 31;
                let offset = |bits: u64| (0.25 + (bits & 65535) as f64 / 131072.) * s as f64;
                let dx = (a * s - x) as f64 + offset(h);
                let dz = (b * s - z) as f64 + offset(h >> 16);
                let d = dx * dx + dz * dz;
                if d < out.f1 {
                    out.f2 = out.f1;
                    out.f1 = d;
                    out.id = h;
                } else if d < out.f2 {
                    out.f2 = d;
                }
            }
        }
        out.f1 = out.f1.sqrt();
        out.f2 = out.f2.sqrt();
        out
    }
}

/// Width counts walkable lanes. Even widths extend toward positive X/Z.
/// Rails sit outside that width. Supports stop at occupied terrain.
#[derive(Clone, Copy, Debug)]
pub struct RoadOptions {
    pub width: u8,
    pub headroom: u8,
    pub rail_height: u8,
    pub support_every: u16,
    pub support_depth: u8,
    pub seed: u64,
    /// World blocks per routing cell. Paving can sample a separate scale.
    pub cell_size: u16,
    /// Extra cost across cell interiors. Zero disables noise entirely.
    pub winding: u8,
    /// Upper bound on expanded centerline nodes across all legs.
    pub budget: usize,
}

impl Default for RoadOptions {
    fn default() -> Self {
        Self {
            width: 1,
            headroom: 2,
            rail_height: 0,
            support_every: 0,
            support_depth: 0,
            seed: 0,
            cell_size: 16,
            winding: 0,
            budget: 8192,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RoadPart {
    Deck,
    Trim,
    Rail,
    Support,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RoadVoxel {
    pub at: Cell,
    pub part: RoadPart,
    /// Distance along the route and signed cross-section offset on X or Z.
    pub step: usize,
    pub lane: i32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RoadError {
    Invalid,
    Grade,
    Blocked,
    Budget,
}

/// Sorted by X/Z so each chunk can visit just its own columns.
#[derive(Debug)]
pub struct RoadPlan {
    pub centerline: Vec<Cell>,
    voxels: Vec<RoadVoxel>,
}

fn distance([x, z]: Point, [u, v]: Point) -> u32 {
    x.abs_diff(u) + z.abs_diff(v)
}

fn add([x, z]: Point, [u, v]: Point) -> Point {
    [x + u, z + v]
}

#[derive(Clone, Copy)]
struct Leg {
    start: Point,
    end: Point,
    y: i32,
    rise: i32,
    length: i64,
}

impl Leg {
    // Project onto the anchor rectangle. A cardinal step changes progress
    // by at most one, even across the inside of a bend or on a detour.
    fn cell(self, p: Point) -> Cell {
        let [x, z] = p;
        let run = |i: usize| {
            (p[i] - self.start[i])
                .clamp(
                    (self.end[i] - self.start[i]).min(0),
                    (self.end[i] - self.start[i]).max(0),
                )
                .abs()
        };
        let along = i64::from(run(0) + run(1));
        let up = (along * i64::from(self.rise.abs()) + self.length / 2) / self.length;
        [x, self.y + self.rise.signum() * up as i32, z]
    }

    fn route(
        self,
        opt: RoadOptions,
        budget: &mut usize,
        free: &mut impl FnMut(Point) -> bool,
    ) -> Result<Vec<Point>, RoadError> {
        let mut frontier = BinaryHeap::new();
        let mut visited = HashMap::new();
        let mut allowed = HashMap::new();
        let push = |p, g: u64, parent, frontier: &mut BinaryHeap<_>| {
            let h = distance(p, self.end) as u64 * 10;
            frontier.push(Reverse((g + h, h, p, parent)));
        };
        push(self.start, 0, self.start, &mut frontier);
        // Key order is the tie breaker. No hash table traversal affects the path.
        let mut best = HashMap::from([(self.start, 0)]);
        while let Some(Reverse((cost, h, p, prev))) = frontier.pop() {
            let g = cost - h;
            if best[&p] != g || visited.contains_key(&p) {
                continue;
            }
            *budget = budget.checked_sub(1).ok_or(RoadError::Budget)?;
            visited.insert(p, prev);
            if p == self.end {
                let mut out = vec![p];
                let mut at = p;
                while at != self.start {
                    at = visited[&at];
                    out.push(at);
                }
                out.reverse();
                return Ok(out);
            }
            for d in DIRS {
                let q = add(p, d);
                if visited.contains_key(&q) || !*allowed.entry(q).or_insert_with(|| free(q)) {
                    continue;
                }
                let turn = u64::from(prev != p && add(prev, d) != p) * 5;
                let noise = if opt.winding == 0 {
                    0
                } else {
                    let size = opt.cell_size.max(1);
                    let w = RoadCell::sample(opt.seed, size, q[0], q[1]);
                    (w.edge() * f64::from(opt.winding) / f64::from(size)).round() as u64
                };
                let next = g + 10 + turn + noise;
                if best.get(&q).is_none_or(|&old| next < old) {
                    best.insert(q, next);
                    push(q, next, p, &mut frontier);
                }
            }
        }
        Err(RoadError::Blocked)
    }
}

impl RoadPlan {
    // Two separately graded flights can meet at a double step inside a
    // bend. Keep the center and both doorways locked. First bound each
    // lane by the lowest locked height plus walking distance, then lift
    // low spots to the highest remaining height minus walking distance.
    // Both envelopes change by at most one per edge. Walking the deck
    // graph prevents a switchback from grading across empty space.
    fn grade_bend(
        deck: &mut BTreeMap<Point, RoadVoxel>,
        locked: impl Fn(Point, &RoadVoxel) -> bool,
        headroom: u8,
        blocked: &mut impl FnMut(Cell) -> bool,
    ) -> Result<(), RoadError> {
        let mut limits = HashMap::new();
        let mut rising = BinaryHeap::new();
        for (&p, v) in deck.iter() {
            if locked(p, v) {
                limits.insert(p, v.at[1]);
                rising.push(Reverse((v.at[1], p)));
            }
        }
        while let Some(Reverse((y, p))) = rising.pop() {
            for d in DIRS {
                let q = add(p, d);
                if !deck.contains_key(&q) {
                    continue;
                }
                // Every edge costs one, so the first neighbor to reach
                // an unlocked point gives its tightest upper limit.
                match limits.entry(q) {
                    std::collections::hash_map::Entry::Vacant(slot) => {
                        slot.insert(y + 1);
                        rising.push(Reverse((y + 1, q)));
                    }
                    std::collections::hash_map::Entry::Occupied(slot) if *slot.get() > y + 1 => {
                        return Err(RoadError::Grade);
                    }
                    _ => {}
                }
            }
        }
        let mut falling = BinaryHeap::new();
        for (&p, v) in deck.iter() {
            let y = limits.get_mut(&p).ok_or(RoadError::Grade)?;
            *y = (*y).min(v.at[1]);
            falling.push((*y, p));
        }
        while let Some((y, p)) = falling.pop() {
            if limits[&p] != y {
                continue;
            }
            for d in DIRS {
                let q = add(p, d);
                if let Some(h) = limits.get_mut(&q) {
                    if *h < y - 1 {
                        *h = y - 1;
                        falling.push((*h, q));
                    }
                }
            }
        }
        for (&[x, z], tile) in deck.iter_mut() {
            let y = limits[&[x, z]];
            if y != tile.at[1] {
                if (0..=headroom).any(|up| blocked([x, y + i32::from(up), z])) {
                    return Err(RoadError::Blocked);
                }
                tile.at[1] = y;
            }
        }
        Ok(())
    }

    /// Plan a complete path between ordered deck anchors. `blocked` must
    /// consistently report protected terrain in world coordinates. The
    /// planner tests the full brush and headroom, including at elbows.
    /// A failure returns no partial writes. Never call per frame.
    pub fn between(
        anchors: &[Cell],
        opt: RoadOptions,
        mut blocked: impl FnMut(Cell) -> bool,
    ) -> Result<Self, RoadError> {
        if anchors.len() < 2
            || !(1..=32).contains(&opt.width)
            || opt.budget > 1_000_000
            || anchors
                .iter()
                .flatten()
                .any(|v| v.unsigned_abs() > 500_000_000)
        {
            return Err(RoadError::Invalid);
        }
        let lo = -(i32::from(opt.width) - 1) / 2;
        let hi = i32::from(opt.width) / 2;
        let mut budget = opt.budget;
        let mut centerline = Vec::new();
        let mut deck = BTreeMap::<Point, RoadVoxel>::new();
        for (k, pair) in anchors.windows(2).enumerate() {
            let [x, y, z] = pair[0];
            let [u, t, v] = pair[1];
            let length = distance([x, z], [u, v]) as i64;
            if length == 0 || i64::from(y.abs_diff(t)) > length {
                return Err(RoadError::Grade);
            }
            let leg = Leg {
                start: [x, z],
                end: [u, v],
                y,
                rise: t - y,
                length,
            };
            let radius = i32::from(opt.rail_height > 0);
            // For axial doors trim only the outside caps. Intermediate
            // anchors keep the full square miter shared by the two legs.
            let in_span = |p: Point| {
                if x != u && z != v {
                    return true;
                }
                let a = usize::from(x == u);
                let sign = (leg.end[a] - leg.start[a]).signum();
                (k != 0 || (p[a] - leg.start[a]) * sign >= 0)
                    && (k + 2 != anchors.len() || (leg.end[a] - p[a]) * sign >= 0)
            };
            let mut clearance = HashMap::new();
            let mut free = |p: Point| {
                if !in_span(p) {
                    return false;
                }
                (lo - radius..=hi + radius).all(|a| {
                    (lo - radius..=hi + radius).all(|b| {
                        if radius > 0 && (a < lo || a > hi) && (b < lo || b > hi) {
                            return true;
                        }
                        let q = add(p, [a, b]);
                        !in_span(q)
                            || *clearance.entry(q).or_insert_with(|| {
                                let [x, y, z] = leg.cell(q);
                                (0..=opt.headroom.max(opt.rail_height))
                                    .all(|up| !blocked([x, y + i32::from(up), z]))
                            })
                    })
                })
            };
            if !free(leg.start) || !free(leg.end) {
                return Err(RoadError::Blocked);
            }
            // No frontier for the common straight, unobstructed span.
            let path = if (x == u || z == v)
                && opt.winding == 0
                && length < budget as i64
                && (1..length as i32)
                    .all(|i| free([x + i * (u - x).signum(), z + i * (v - z).signum()]))
            {
                budget -= length as usize + 1;
                (0..=length as i32)
                    .map(|i| [x + i * (u - x).signum(), z + i * (v - z).signum()])
                    .collect()
            } else {
                leg.route(opt, &mut budget, &mut free)?
            };
            let start = centerline.len().saturating_sub(1);
            for (i, &p) in path.iter().enumerate() {
                if i != 0 || k == 0 {
                    centerline.push(leg.cell(p));
                }
                let horizontal = path[if i == 0 { 1 } else { i - 1 }][0] != p[0];
                for dx in lo..=hi {
                    for dz in lo..=hi {
                        let q = add(p, [dx, dz]);
                        if !in_span(q) {
                            continue;
                        }
                        // Trim diagonal routes at their actual doorway tangents too.
                        let behind = |a: Point, b: Point| {
                            (q[0] - a[0]) * (b[0] - a[0]) + (q[1] - a[1]) * (b[1] - a[1]) < 0
                        };
                        let n = path.len();
                        if (k == 0 && i < opt.width as usize && behind(path[0], path[1]))
                            || (k + 2 == anchors.len()
                                && n - i <= opt.width as usize
                                && behind(path[n - 1], path[n - 2]))
                        {
                            continue;
                        }
                        let at = leg.cell(q);
                        if let Some(old) = deck.get(&q) {
                            let line = centerline[old.step];
                            if distance(q, [line[0], line[2]]) <= distance(q, p) {
                                continue;
                            }
                        }
                        deck.insert(
                            q,
                            RoadVoxel {
                                at,
                                step: start + i,
                                lane: if horizontal { dz } else { dx },
                                part: RoadPart::Deck,
                            },
                        );
                    }
                }
            }
        }
        // This planner emits a single grade per column. A loop cannot
        // silently replace an earlier tread with an overpass.
        for &[x, y, z] in &centerline {
            if deck.get(&[x, z]).is_none_or(|v| v.at[1] != y) {
                return Err(RoadError::Grade);
            }
        }
        let last = centerline.len() - 1;
        // Both slopes and rails use the actual door tangents, including
        // entrances that turn immediately after the first step.
        let cap = |q: Point, offset: i32| {
            [
                (centerline[0], centerline[1]),
                (centerline[last], centerline[last - 1]),
            ]
            .into_iter()
            .any(|(a, b)| {
                if a[0] == b[0] {
                    q[1] == a[2] + offset * (a[2] - b[2]) && (lo..=hi).contains(&(q[0] - a[0]))
                } else {
                    q[0] == a[0] + offset * (a[0] - b[0]) && (lo..=hi).contains(&(q[1] - a[2]))
                }
            })
        };
        if anchors.len() > 2
            && opt.width > 1
            && deck.iter().any(|(&p, tile)| {
                DIRS[..2].iter().any(|&d| {
                    deck.get(&add(p, d))
                        .is_some_and(|v| tile.at[1].abs_diff(v.at[1]) > 1)
                })
            })
        {
            Self::grade_bend(
                &mut deck,
                |p, v| {
                    let [x, _, z] = centerline[v.step];
                    p == [x, z] || cap(p, 0)
                },
                opt.headroom,
                &mut blocked,
            )?;
        }
        let mut rails = BTreeMap::new();
        let mut voxels = Vec::with_capacity(deck.len());
        for (&p, &tile) in &deck {
            let mut tile = tile;
            let [x, y, z] = tile.at;
            for d in DIRS {
                let q = add(p, d);
                if let Some(other) = deck.get(&q) {
                    if y.abs_diff(other.at[1]) > 1 {
                        return Err(RoadError::Grade);
                    }
                    continue;
                }
                if cap(q, 1) {
                    continue;
                }
                tile.part = RoadPart::Trim;
                if opt.rail_height > 0 {
                    // The inside post of a rising corner can touch both
                    // the lower and the upper flight. Guard both edges.
                    let (_, low, high) = rails.entry(q).or_insert((tile, y, y));
                    *low = (*low).min(y);
                    *high = (*high).max(y);
                }
            }
            voxels.push(tile);
            if opt.support_every != 0 && tile.step % usize::from(opt.support_every) == 0 {
                for down in 1..=opt.support_depth {
                    let at = [x, y - i32::from(down), z];
                    if blocked(at) {
                        break;
                    }
                    voxels.push(RoadVoxel {
                        at,
                        part: RoadPart::Support,
                        ..tile
                    });
                }
            }
        }
        for ([x, z], (tile, low, high)) in rails {
            for y in low..=high + i32::from(opt.rail_height) {
                let at = [x, y, z];
                if blocked(at) {
                    return Err(RoadError::Blocked);
                }
                voxels.push(RoadVoxel {
                    at,
                    part: RoadPart::Rail,
                    ..tile
                });
            }
        }
        voxels.sort_unstable_by_key(|v| [v.at[0], v.at[2], v.at[1]]);
        Ok(Self { centerline, voxels })
    }

    pub fn voxels(&self) -> &[RoadVoxel] {
        &self.voxels
    }

    /// Look up the walkable surface when grading terrain or placing props.
    pub fn surface(&self, x: i32, z: i32) -> Option<&RoadVoxel> {
        let first = self.voxels.partition_point(|v| [v.at[0], v.at[2]] < [x, z]);
        self.voxels[first..]
            .iter()
            .take_while(|v| [v.at[0], v.at[2]] == [x, z])
            .find(|v| matches!(v.part, RoadPart::Deck | RoadPart::Trim))
    }

    /// Half-open world XZ bounds, including negative chunks.
    pub fn within(&self, min: Point, max: Point) -> impl Iterator<Item = &RoadVoxel> {
        let first = self.voxels.partition_point(|v| v.at[0] < min[0]);
        self.voxels[first..]
            .iter()
            .take_while(move |v| v.at[0] < max[0])
            .filter(move |v| v.at[2] >= min[1] && v.at[2] < max[1])
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    #[test]
    fn district_roads_join_at_corners_and_keep_the_same_width_across_four_chunks() {
        let roads = |w, min, max| RoadCell::streets(43, 7, w, min, max).unwrap();
        let centerlines: BTreeSet<_> = roads(1, [-18, -18], [18, 18]).into_iter().collect();
        assert!(centerlines.len() > 100);
        for &p in &centerlines {
            if p.iter().all(|v| v.abs() < 16) {
                assert!(
                    DIRS.iter()
                        .filter(|&&d| centerlines.contains(&add(p, d)))
                        .count()
                        >= 2
                );
            }
        }
        for w in 1..=3 {
            let whole = roads(w, [-16, -16], [16, 16]);
            let mut split = vec![];
            for x in [-16, 0] {
                for z in [-16, 0] {
                    split.extend(roads(w, [x, z], [x + 16, z + 16]));
                }
            }
            split.sort_unstable();
            assert_eq!(whole, split);
            let mut brushed = BTreeSet::new();
            let offsets = -(i32::from(w) - 1) / 2..=i32::from(w) / 2;
            for &p in &centerlines {
                for u in offsets.clone() {
                    for v in offsets.clone() {
                        let q = add(p, [u, v]);
                        if q.iter().all(|c| (-16..16).contains(c)) {
                            brushed.insert(q);
                        }
                    }
                }
            }
            assert_eq!(whole, brushed.into_iter().collect::<Vec<_>>());
        }
        assert_eq!(
            RoadCell::streets(3, 8, 1, [-5000, 0], [1, 5000]),
            Err(RoadError::Budget)
        );
    }

    #[test]
    fn lanes_have_flush_ends_and_a_square_miter_in_both_directions() {
        for width in 1..=3 {
            let o = RoadOptions {
                width,
                ..Default::default()
            };
            let w = width as usize;
            let coords = |anchors: &[Cell]| {
                RoadPlan::between(anchors, o, |_| false)
                    .unwrap()
                    .voxels
                    .into_iter()
                    .map(|v| v.at)
                    .collect::<BTreeSet<_>>()
            };
            let mut anchors = [[-20, 5, -16], [-12, 5, -16], [-12, 5, -1]];
            let straight = coords(&anchors[..2]);
            assert_eq!(straight.len(), 9 * w);
            assert!(straight
                .iter()
                .all(|&[x, _, z]| (-20..=-12).contains(&x) && z + 16 <= 1));
            let elbow = coords(&anchors);
            anchors.reverse();
            assert_eq!(elbow, coords(&anchors));
            assert!(!elbow.contains(&[-14, 5, -14]));
            assert_eq!(elbow.iter().filter(|p| p[2] == -4).count(), w);
            assert!(straight.is_subset(&elbow));
        }
    }

    #[test]
    fn stairs_supports_and_railings_leave_doorways_and_stop_at_ground() {
        let opt = RoadOptions {
            width: 2,
            rail_height: 1,
            support_every: 3,
            support_depth: 20,
            ..Default::default()
        };
        let plan = RoadPlan::between(&[[0, 10, -1], [0, 16, 8]], opt, |p| p[1] < 8).unwrap();
        for pair in plan.centerline.windows(2) {
            assert!(pair[0][1].abs_diff(pair[1][1]) <= 1);
        }
        let unique = plan.voxels().iter().map(|v| v.at).collect::<BTreeSet<_>>();
        assert_eq!(unique.len(), plan.voxels().len());
        assert!(unique
            .iter()
            .all(|&[_, y, z]| y >= 8 && (-1..=8).contains(&z)));
        assert_eq!(
            plan.voxels
                .iter()
                .filter(|v| v.part == RoadPart::Rail)
                .count(),
            40
        );
        assert!(unique.contains(&[1, 8, 5]));
        assert_eq!(
            RoadPlan::between(&[[0, 1, 0], [1, 5, 0]], opt, |_| false).unwrap_err(),
            RoadError::Grade
        );
    }

    #[test]
    fn wide_inside_steps_blend_between_fixed_doors_and_recheck_the_ceiling() {
        let anchors = [[0, 0, 0], [-6, 5, 0], [-6, 8, 6]];
        for width in [2, 3] {
            let opt = RoadOptions {
                width,
                ..Default::default()
            };
            let plan = RoadPlan::between(&anchors, opt, |_| false).unwrap();
            for i in 0..=6 {
                assert_eq!(plan.surface(-i, 1).unwrap().at[1], i);
            }
            assert_eq!(plan.surface(-5, 6).unwrap().at[1], 8);
            assert_eq!(
                RoadPlan::between(&anchors, opt, |p| p == [-4, 6, 1]).unwrap_err(),
                RoadError::Blocked
            );
            let steep = [[0, 0, 0], [-4, 4, 0], [-4, 6, 4]];
            assert_eq!(
                RoadPlan::between(&steep, opt, |_| false).unwrap_err(),
                RoadError::Grade
            );
        }
    }

    #[test]
    fn a_rising_elbow_has_one_continuous_post_beside_both_stairs() {
        let opt = RoadOptions {
            rail_height: 1,
            ..Default::default()
        };
        let steps = [[0, 0, 0], [2, 2, 0], [2, 4, 2]];
        let plan = RoadPlan::between(&steps, opt, |_| false).unwrap();
        let post = plan
            .voxels
            .iter()
            .filter(|v| v.part == RoadPart::Rail && v.at[0] == 1 && v.at[2] == 1)
            .map(|v| v.at[1])
            .collect::<Vec<_>>();
        assert_eq!(post, [1, 2, 3, 4]);
        let loopback = [[0, 0, 0], [1, 1, 0], [0, 1, 0]];
        assert_eq!(
            RoadPlan::between(&loopback, opt, |_| false).unwrap_err(),
            RoadError::Grade
        );
    }

    #[test]
    fn opposite_districts_have_independent_sites() {
        assert_ne!(
            RoadCell::sample(7, 20, 30, 30).id,
            RoadCell::sample(7, 20, -10, -10).id
        );
    }

    #[test]
    fn detours_protect_the_outer_lane_and_head_clearance() {
        let anchors = [[-8, 2, 0], [8, 2, 0]];
        let opt = RoadOptions {
            width: 3,
            ..Default::default()
        };
        let plan = RoadPlan::between(&anchors, opt, |p| p == [0, 4, 1]).unwrap();
        assert!(plan.centerline.iter().any(|p| p[2] != 0));
        assert!(!plan.voxels.iter().any(|v| v.at == [0, 2, 1]));
        assert_eq!(
            RoadPlan::between(&anchors, opt, |p| p == [-8, 4, 1]).unwrap_err(),
            RoadError::Blocked
        );
        assert_eq!(
            RoadPlan::between(&anchors, RoadOptions { budget: 8, ..opt }, |_| false).unwrap_err(),
            RoadError::Budget
        );
    }

    #[test]
    fn winding_and_cobble_ids_match_across_negative_chunk_seams() {
        let route = |seed| {
            RoadPlan::between(
                &[[-34, 2, -6], [22, 2, -6]],
                RoadOptions {
                    width: 2,
                    winding: 120,
                    cell_size: 9,
                    seed,
                    ..Default::default()
                },
                |_| false,
            )
            .unwrap()
        };
        let plan = route(51);
        assert!(plan.centerline.len() > 57);
        assert_ne!(plan.centerline, route(52).centerline);
        let tile = |v: &RoadVoxel| (v.at, RoadCell::sample(92, 4, v.at[0], v.at[2]));
        let mut split = Vec::new();
        for x in (-3..2).rev() {
            for z in -2..2 {
                split.extend(
                    route(51)
                        .within([16 * x, 16 * z], [16 * x + 16, 16 * z + 16])
                        .map(tile),
                );
            }
        }
        split.sort_by_key(|v| v.0);
        assert_eq!(split, plan.voxels().iter().map(tile).collect::<Vec<_>>());
        assert!(split.iter().any(|v| v.1.edge() < 0.4));
        assert!(split.iter().any(|v| v.1.edge() > 2.));
    }
}
