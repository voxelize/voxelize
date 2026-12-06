//! Closing the T-junctions greedy meshing leaves, so terrain is watertight.
//!
//! A greedy sweep merges each plane's faces into rectangles on its own, so
//! two rectangles meeting along an edge rarely end at the same places on it:
//! one row merged into a long quad lies beside a row merged into short ones,
//! and the short ones' corners lie inside the long one's edge. In exact
//! arithmetic that is a closed surface; on a GPU the long edge and the
//! short edges are rasterized separately from vertices snapped to the
//! subpixel grid, and the point where they meet is not on the long edge any
//! more. A sliver opens between them, and wherever a pixel's centre falls in
//! it the background shows through as a single pixel. The same happens
//! between two meshes (two chunks, or two sections of one), where each side
//! merges its own faces without seeing the other's.
//!
//! The fix splits a quad's edges at every vertex lying inside them, so each
//! edge two faces share is drawn as the same segments from both sides:
//!
//! - **Inside a mesh** a quad is split at the mesh's own vertices that lie
//!   on its edges (from any face: a neighbour in its plane, a wall meeting
//!   it at a fold, a block drawn on its own).
//! - **Where a mesh ends** it cannot see its neighbour's vertices, so both
//!   sides assume all of them: an edge lying in one of the section's six
//!   sides is split at every whole block where a voxel beyond the side,
//!   touching that point, may draw (a neighbour's vertex can only be where
//!   one of its voxels has a face). Both neighbours ask the same of each
//!   other, so the line they share carries the same vertices from both
//!   sides; where the far side is air the edge stays whole.
//!
//! Splitting a quad's edge adds no vertex anywhere else: the quad is drawn
//! as triangles between the points on its own outline (two chains from one
//! corner to the opposite one, zipped together), so the split never spreads
//! to the quad beside it, and every position in the mesh is one it already
//! had. The triangles are paired back into quads in the mesher's layout
//! (four vertices, indices `0 1 2 2 1 3`), since a client reads a quad's
//! light twist off that layout (`quad-light.ts`).
//!
//! The look does not change. Faces merge only where their corners agree, and
//! a corner's light and occlusion are read off the voxels round that corner
//! alone, so a merged quad's corners are equal along every direction it was
//! merged in: its light varies at most across one axis, linearly, and any
//! triangle with its corners on the quad's outline draws exactly what the
//! quad drew. A pair of triangles that would carry a light twist (two
//! corners on one side, two on the other, not in the arrangement the
//! twist's diagonal reads as flat) is drawn as two quads of one triangle
//! each, the second triangle of each folded onto a corner (zero area, never
//! rasterized). A quad whose corners do not hold to that (a face from
//! another path that happens to carry the greedy bit) is left as it was.

use super::{GeometryProtocol, FLUID_BIT, GREEDY_BIT};

/// The light channels of a packed vertex word (sun, red, green, blue), the
/// part a quad's twist is computed from.
const LIGHT_MASK: i32 = 0xFFFF;

/// The whole-block points of a section's box `[0, extent]` that are a vertex
/// of anything meshed in it.
struct Pins {
    size: [usize; 3],
    /// One byte a point (a byte is written without reading it first).
    cells: Vec<u8>,
}

impl Pins {
    fn new(extent: [i32; 3]) -> Self {
        let size = extent.map(|e| e.max(0) as usize + 1);
        Self {
            size,
            cells: vec![0; size[0] * size[1] * size[2]],
        }
    }

    /// Every vertex of `positions` (three floats each) on a whole block.
    fn add_all(&mut self, positions: &[f32]) {
        let [sx, sy, sz] = self.size.map(|s| s as u32);
        for p in positions.chunks_exact(3) {
            let (x, y, z) = (p[0] as i32, p[1] as i32, p[2] as i32);
            // Non-short-circuit: one branch a vertex, not six.
            let is_pin = (x as f32 == p[0])
                & (y as f32 == p[1])
                & (z as f32 == p[2])
                & ((x as u32) < sx)
                & ((y as u32) < sy)
                & ((z as u32) < sz);
            if is_pin {
                let i = ((x as u32 * sy + y as u32) * sz + z as u32) as usize;
                self.cells[i] = 1;
            }
        }
    }

    #[inline(always)]
    fn has(&self, p: [i32; 3]) -> bool {
        if (0..3).any(|a| p[a] < 0 || p[a] as usize >= self.size[a]) {
            return false;
        }
        let i = (p[0] as usize * self.size[1] + p[1] as usize) * self.size[2] + p[2] as usize;
        self.cells[i] != 0
    }
}

/// A position that lies exactly on a whole block, as one.
#[inline(always)]
fn lattice(x: f32, y: f32, z: f32) -> Option<[i32; 3]> {
    let (ix, iy, iz) = (x as i32, y as i32, z as i32);
    (ix as f32 == x && iy as f32 == y && iz as f32 == z).then_some([ix, iy, iz])
}

/// One point on a quad's outline: where it is in the quad's plane and what
/// its vertex carries.
#[derive(Clone, Copy)]
struct Point {
    /// Along the plane's first and second axes.
    at: [i32; 2],
    /// In the section.
    position: [i32; 3],
    uv: [f32; 2],
    light: i32,
}

/// Twice the signed area of a triangle in the quad's plane.
#[inline(always)]
fn turn(a: &Point, b: &Point, c: &Point) -> i64 {
    let (ax, ay) = (a.at[0] as i64, a.at[1] as i64);
    (b.at[0] as i64 - ax) * (c.at[1] as i64 - ay) - (b.at[1] as i64 - ay) * (c.at[0] as i64 - ax)
}

#[cfg(test)]
thread_local! {
    /// Leaves meshes as the sweep drew them, for tests that compare.
    pub(super) static SKIP: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// What a sweep notes for the split while it meshes: the greedy quads that
/// could need splitting. A section without any (every face a block square,
/// or none opaque) costs the split nothing.
pub(super) struct Seams {
    extent: [i32; 3],
    /// A geometry's place among the buckets and a quad's among its quads.
    candidates: Vec<(usize, usize)>,
}

impl Seams {
    /// For a meshed box `extent` in size: positions run from zero to it.
    pub(super) fn new(extent: [i32; 3]) -> Self {
        Self {
            extent,
            candidates: Vec::new(),
        }
    }

    /// The `quad`th quad of the geometry at `slot`: an opaque greedy quad
    /// longer than a block (a block-sized one has no point inside an edge).
    #[inline]
    pub(super) fn candidate(&mut self, slot: usize, quad: usize) {
        self.candidates.push((slot, quad));
    }

    /// Splits every candidate quad of `geometries` at the vertices lying
    /// inside its edges (see the module notes).
    /// `may_draw` says whether a voxel outside the box (in its coordinates)
    /// may have a face: a neighbour's mesh can only meet this one at a voxel
    /// that does.
    pub(super) fn close(
        self,
        geometries: &mut [GeometryProtocol],
        may_draw: impl Fn([i32; 3]) -> bool,
    ) {
        #[cfg(test)]
        if SKIP.with(|skip| skip.get()) {
            return;
        }
        if self.candidates.is_empty() {
            return;
        }
        let mut pins = Pins::new(self.extent);
        for geometry in geometries.iter() {
            pins.add_all(&geometry.positions);
        }
        let mut outline: Vec<Point> = Vec::new();
        let mut triangles: Vec<[Point; 3]> = Vec::new();
        for (g, q) in self.candidates {
            let geometry = &mut geometries[g];
            let quad: [i32; 6] = geometry.indices[q * 6..q * 6 + 6].try_into().unwrap();
            if split_quad(
                geometry,
                &quad,
                &pins,
                self.extent,
                &may_draw,
                &mut outline,
                &mut triangles,
            ) {
                write_triangles(geometry, q, &triangles);
            }
        }
    }
}

/// The quad at `quad` (six indices) as triangles over every point on its
/// outline, into `triangles`, if any vertex lies inside one of its edges and
/// the quad is one this may split. `outline` is scratch.
fn split_quad(
    geometry: &GeometryProtocol,
    quad: &[i32; 6],
    pins: &Pins,
    extent: [i32; 3],
    may_draw: &impl Fn([i32; 3]) -> bool,
    outline: &mut Vec<Point>,
    triangles: &mut Vec<[Point; 3]>,
) -> bool {
    let n = quad[0];
    let vertex_count = (geometry.positions.len() / 3) as i32;
    if n < 0 || quad[1] != n + 1 || n + 3 >= vertex_count {
        return false;
    }
    // The mesher's two layouts: split along 1-2, or along 0-3.
    let first = if quad[2..] == [n + 2, n + 2, n + 1, n + 3] {
        [n, n + 1, n + 2]
    } else if quad[2..] == [n + 3, n + 3, n + 2, n] {
        [n, n + 1, n + 3]
    } else {
        return false;
    };
    let base = n as usize;
    let light = |k: usize| geometry.lights[base + k];
    if (0..4).any(|k| light(k) & GREEDY_BIT == 0 || light(k) & FLUID_BIT != 0) {
        return false;
    }

    // Four corners on whole blocks, on one axis plane, making a rectangle.
    let mut corners = [[0i32; 3]; 4];
    for (k, corner) in corners.iter_mut().enumerate() {
        let p = &geometry.positions[(base + k) * 3..(base + k) * 3 + 3];
        let Some(p) = lattice(p[0], p[1], p[2]) else {
            return false;
        };
        *corner = p;
    }
    let Some(normal) = (0..3).find(|&a| corners.iter().all(|c| c[a] == corners[0][a])) else {
        return false;
    };
    let (a1, a2) = match normal {
        0 => (1, 2),
        1 => (0, 2),
        _ => (0, 1),
    };
    let lo = [
        corners.iter().map(|c| c[a1]).min().unwrap(),
        corners.iter().map(|c| c[a2]).min().unwrap(),
    ];
    let hi = [
        corners.iter().map(|c| c[a1]).max().unwrap(),
        corners.iter().map(|c| c[a2]).max().unwrap(),
    ];
    if lo[0] == hi[0] || lo[1] == hi[1] {
        return false;
    }
    // Which vertex sits at each corner, counter-clockwise in (a1, a2) from
    // the low one: A (lo, lo), B (hi, lo), C (hi, hi), D (lo, hi).
    let mut at_corner = [usize::MAX; 4];
    for (k, c) in corners.iter().enumerate() {
        let slot = match (
            c[a1] == lo[0],
            c[a1] == hi[0],
            c[a2] == lo[1],
            c[a2] == hi[1],
        ) {
            (true, _, true, _) => 0,
            (_, true, true, _) => 1,
            (_, true, _, true) => 2,
            (true, _, _, true) => 3,
            _ => return false,
        };
        if at_corner[slot] != usize::MAX {
            return false;
        }
        at_corner[slot] = k;
    }

    let plane = corners[0][normal];
    let point3 = |u: i32, v: i32| {
        let mut p = [0i32; 3];
        p[normal] = plane;
        p[a1] = u;
        p[a2] = v;
        p
    };
    // A point on the box's side is where a neighbour's mesh may have a
    // vertex this one cannot see: wherever a voxel beyond the side touching
    // the point may draw. Both neighbours ask the same of the other, so
    // each splits at every vertex the other could have there.
    let beyond_draws = |p: [i32; 3]| {
        if (0..3).all(|a| p[a] != 0 && p[a] != extent[a]) {
            return false;
        }
        (0..8).any(|corner: usize| {
            let v = [0, 1, 2].map(|a| p[a] - ((corner >> a) & 1) as i32);
            (0..3).any(|a| v[a] < 0 || v[a] >= extent[a]) && may_draw(v)
        })
    };

    // The four edges A-B, B-C, C-D, D-A: their ends as corner slots, and
    // whether a point along them is pinned.
    let edges: [(usize, usize); 4] = [(0, 1), (1, 2), (2, 3), (3, 0)];
    let corner_at = |slot: usize| match slot {
        0 => [lo[0], lo[1]],
        1 => [hi[0], lo[1]],
        2 => [hi[0], hi[1]],
        _ => [lo[0], hi[1]],
    };
    let pinned = |p: [i32; 2]| {
        let p = point3(p[0], p[1]);
        pins.has(p) || beyond_draws(p)
    };

    // A merged quad's light varies across one axis at most: its words agree
    // along A-B and D-C, or along A-D and B-C. A quad that does not is left
    // alone.
    let word = |slot: usize| light(at_corner[slot]);
    let along_first = word(0) == word(1) && word(3) == word(2);
    let along_second = word(0) == word(3) && word(1) == word(2);
    if !along_first && !along_second {
        return false;
    }

    let uv_of = |k: usize| {
        [
            geometry.uvs[(base + k) * 2],
            geometry.uvs[(base + k) * 2 + 1],
        ]
    };
    let corner_point = |slot: usize| {
        let at = corner_at(slot);
        Point {
            at,
            position: point3(at[0], at[1]),
            uv: uv_of(at_corner[slot]),
            light: word(slot),
        }
    };

    outline.clear();
    let mut extra = false;
    for (edge, &(from, to)) in edges.iter().enumerate() {
        let start = corner_point(from);
        let end = corner_point(to);
        outline.push(start);
        let (axis, length) = if edge % 2 == 0 {
            (0, hi[0] - lo[0])
        } else {
            (1, hi[1] - lo[1])
        };
        let step = (end.at[axis] - start.at[axis]).signum();
        let mut found = false;
        for t in 1..length {
            let mut at = start.at;
            at[axis] += step * t;
            if !pinned(at) {
                continue;
            }
            if start.light != end.light {
                // The light runs along this edge: nothing to split it with.
                return false;
            }
            let s = t as f32 / length as f32;
            outline.push(Point {
                at,
                position: point3(at[0], at[1]),
                uv: [
                    start.uv[0] + (end.uv[0] - start.uv[0]) * s,
                    start.uv[1] + (end.uv[1] - start.uv[1]) * s,
                ],
                light: start.light,
            });
            found = true;
        }
        extra |= found;
    }
    if !extra {
        return false;
    }

    // The winding the quad's own triangles have in (a1, a2).
    let position = |index: i32| {
        let k = (index - n) as usize;
        Point {
            at: [corners[k][a1], corners[k][a2]],
            position: corners[k],
            uv: [0.0; 2],
            light: 0,
        }
    };
    let winding = turn(
        &position(first[0]),
        &position(first[1]),
        &position(first[2]),
    )
    .signum();

    // Two chains round the outline from D to B: D, A, B one way and D, C, B
    // the other. Zipped together they make a fan of triangles across the
    // quad, each with two neighbouring points of one chain and one of the
    // other, none of them flat.
    let corner_index = |slot: usize| {
        outline
            .iter()
            .position(|p| p.at == corner_at(slot))
            .unwrap()
    };
    let (b, d) = (corner_index(1), corner_index(3));
    let count = outline.len();
    let chain = |step: usize| {
        let mut chain = vec![d];
        let mut i = d;
        while i != b {
            i = (i + step) % count;
            chain.push(i);
        }
        chain
    };
    // D .. A .. B forward round the outline, D .. C .. B backward.
    let one = chain(1);
    let other = chain(count - 1);

    // How far along its chain a point is, as a share of the chain's length:
    // the zip advances whichever chain is behind, so triangles stay broad.
    let length_of = |chain: &[usize]| -> Vec<f64> {
        let mut run = vec![0.0];
        for pair in chain.windows(2) {
            let (p, q) = (outline[pair[0]].at, outline[pair[1]].at);
            let step = ((q[0] - p[0]).abs() + (q[1] - p[1]).abs()) as f64;
            run.push(run.last().unwrap() + step);
        }
        let total = *run.last().unwrap();
        run.iter().map(|r| r / total).collect()
    };
    let share_one = length_of(&one);
    let share_other = length_of(&other);

    triangles.clear();
    let mut push = |p: usize, q: usize, r: usize| {
        let (p, mut q, mut r) = (outline[p], outline[q], outline[r]);
        if turn(&p, &q, &r).signum() != winding {
            std::mem::swap(&mut q, &mut r);
        }
        triangles.push([p, q, r]);
    };
    let (last_one, last_other) = (one.len() - 2, other.len() - 2);
    push(d, one[1], other[1]);
    let (mut i, mut j) = (1, 1);
    while i < last_one || j < last_other {
        let advance_one =
            j == last_other || (i < last_one && share_one[i + 1] <= share_other[j + 1]);
        if advance_one {
            push(one[i], one[i + 1], other[j]);
            i += 1;
        } else {
            push(one[i], other[j], other[j + 1]);
            j += 1;
        }
    }
    push(one[i], b, other[j]);
    true
}

/// Writes `triangles` (wound as the quad was) over the `q`th quad of
/// `geometry` as quads in the mesher's layout: the first in that quad's own
/// four vertices and six indices, the rest after the geometry's last, so
/// nothing already written moves. Two triangles sharing an edge make one
/// quad where that adds no light twist; a triangle on its own is a quad
/// whose second triangle has no area.
fn write_triangles(geometry: &mut GeometryProtocol, q: usize, triangles: &[[Point; 3]]) {
    let n = geometry.indices[q * 6];
    let mut k = 0;
    let mut first = true;
    while k < triangles.len() {
        let (corners, is_pair) = match triangles
            .get(k + 1)
            .and_then(|next| pair(&triangles[k], next))
        {
            Some(quad) => {
                k += 2;
                (quad, true)
            }
            None => {
                k += 1;
                (single(&triangles[k - 1]), false)
            }
        };
        let s = if first {
            n
        } else {
            let s = (geometry.positions.len() / 3) as i32;
            geometry.positions.extend_from_slice(&[0.0; 12]);
            geometry.uvs.extend_from_slice(&[0.0; 8]);
            geometry.lights.extend_from_slice(&[0; 4]);
            s
        };
        for (slot, point) in corners.iter().enumerate() {
            let v = s as usize + slot;
            geometry.positions[v * 3..v * 3 + 3].copy_from_slice(&point.position.map(|c| c as f32));
            geometry.uvs[v * 2..v * 2 + 2].copy_from_slice(&point.uv);
            geometry.lights[v] = point.light;
        }
        let indices = if is_pair {
            [s, s + 1, s + 2, s + 2, s + 1, s + 3]
        } else {
            [s, s + 1, s + 3, s + 3, s + 2, s]
        };
        if first {
            geometry.indices[q * 6..q * 6 + 6].copy_from_slice(&indices);
            first = false;
        } else {
            geometry.indices.extend_from_slice(&indices);
        }
    }
}

/// Two triangles of the zip that share an edge, as one quad `0 1 2 2 1 3`
/// (the shared edge 1-2), if its light twist is flat.
fn pair(first: &[Point; 3], second: &[Point; 3]) -> Option<[Point; 4]> {
    // The edge they share, and each one's other point.
    for x in 0..3 {
        let (y, z) = (first[(x + 1) % 3], first[(x + 2) % 3]);
        let shares = |p: &Point| p.at == y.at || p.at == z.at;
        let others: Vec<&Point> = second.iter().filter(|p| !shares(p)).collect();
        if others.len() != 1
            || !second.iter().any(|p| p.at == y.at)
            || !second.iter().any(|p| p.at == z.at)
        {
            continue;
        }
        let w = *others[0];
        // (x, y, z) keeps the first triangle's winding; (z, y, w) is then
        // the second's.
        let quad = [first[x], y, z, w];
        return channels_flat(&quad).then_some(quad);
    }
    None
}

/// Whether a quad `0 1 2 3` has no twist in any light channel: corners 0
/// and 3 sum to what 1 and 2 do.
fn channels_flat(quad: &[Point; 4]) -> bool {
    [0, 4, 8, 12].iter().all(|&shift| {
        let c = |k: usize| (quad[k].light >> shift) & 0xF;
        c(0) + c(3) == c(1) + c(2)
    })
}

/// One triangle as a quad `0 1 3 3 2 0`: the triangle `3 2 0`, wound as
/// given, with corners 0 and 2 alike in light so the quad has no twist, and
/// corner 1 on corner 3 so `0 1 3` has no area.
fn single(triangle: &[Point; 3]) -> [Point; 4] {
    let same = |p: &Point, q: &Point| p.light & LIGHT_MASK == q.light & LIGHT_MASK;
    // The odd one out goes to slot 3; the triangle (odd, next, after) keeps
    // the winding, so slots 3 2 0 read odd, next, after.
    let odd = (0..3)
        .find(|&k| same(&triangle[(k + 1) % 3], &triangle[(k + 2) % 3]))
        .unwrap_or(0);
    let (p, q, r) = (
        triangle[odd],
        triangle[(odd + 1) % 3],
        triangle[(odd + 2) % 3],
    );
    [r, p, q, p]
}
