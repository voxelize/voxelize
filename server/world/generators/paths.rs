//! Opt-in, world-space footprints for linear voxel structures. Route once
//! from the same two anchors on every worker. Only the final writes clip
//! to a chunk. Nothing registers a stage or reserves block IDs.
mod cells;
mod network;
mod stamp;
pub use cells::{CellField, CellSample};
pub use stamp::{Part, Piers, Profile, Tile};

/// Axis along which cross-sections are taken.
#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub enum Axis {
    X,
    Z,
}

impl Axis {
    fn project(self, x: i32, z: i32) -> (i32, i32) {
        match self {
            Self::X => (x, z),
            Self::Z => (z, x),
        }
    }
}

/// Shape of the route between two deck anchors, inclusive.
#[derive(Clone, Copy, Debug, Default)]
pub enum Alignment {
    /// Follow the chord, including the last voxel at both ends.
    #[default]
    Straight,
    /// Two right-angle turns at mid-span. Reserve `landing` straight
    /// sections at each end, including the anchor (minimum one). An
    /// offset crossing needs `width` more sections between the landings.
    Elbow { along: Axis, landing: u8 },
    /// Bend laterally by at most `amplitude` voxels. The disturbance
    /// tapers to zero at each anchor.
    Winding { cells: CellField, amplitude: u8 },
}

#[derive(Clone, Copy, Debug)]
pub struct RouteOptions {
    /// Number of *clear* floor tiles. Even widths extend one tile farther
    /// toward the positive cross axis. Adjacent sections share at least
    /// this many lanes. Trim and rails go outside the connecting pavement.
    pub width: u8,
    pub alignment: Alignment,
}

impl Default for RouteOptions {
    fn default() -> Self {
        Self {
            width: 1,
            alignment: Alignment::Straight,
        }
    }
}

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub enum RouteError {
    ZeroWidth,
    NoRun,
    TooSteep,
    /// A full-width bend cannot fit. Shorten the landings, move the
    /// anchors farther apart along the route axis or request fewer lanes.
    NoTurnSpace,
    OutOfRange,
}

/// The inclusive, clear deck interval at a station along a route.
#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub struct Section {
    pub low: i32,
    pub high: i32,
    pub height: i32,
    /// Centreline before the connecting pavement is added at a turn.
    pub centre: i32,
}

/// Allocation-free plan. Swapping the endpoints leaves every tile identical,
/// including side bias on a two-wide walk and the phase of periodic patterns.
#[derive(Debug, Clone, Copy)]
pub struct Route {
    axis: Axis,
    start: i32,
    end: i32,
    from: i32,
    to: i32,
    base: i32,
    rise: i32,
    width: i32,
    alignment: Alignment,
}

impl Route {
    /// A one-wide direct connection, with at most one block of rise per step.
    pub fn new(a: [i32; 3], b: [i32; 3]) -> Result<Self, RouteError> {
        Self::between(a, b, RouteOptions::default())
    }

    /// Plan in world coordinates [x, deck height, z]. No chunk reads.
    ///
    /// An offset [`Alignment::Elbow`] returns [`RouteError::NoTurnSpace`]
    /// if there are fewer stations than the two landings plus the width.
    /// For example, two lanes and two landings of three need eight stations.
    ///
    /// ```
    /// use voxelize::paths::{Alignment, Axis, Route, RouteError, RouteOptions};
    /// let options = RouteOptions {
    ///     width: 2,
    ///     alignment: Alignment::Elbow { along: Axis::X, landing: 3 },
    /// };
    /// let start = [0, 4, 0];
    /// assert!(matches!(Route::between(start, [6, 4, 9], options),
    ///                  Err(RouteError::NoTurnSpace)));
    /// let walk = Route::between(start, [7, 4, 9], options).unwrap();
    /// assert_eq!(walk.stations().count(), 8);
    /// ```
    pub fn between(a: [i32; 3], b: [i32; 3], options: RouteOptions) -> Result<Self, RouteError> {
        let width = i32::from(options.width);
        if width == 0 {
            return Err(RouteError::ZeroWidth);
        }
        let axis = match options.alignment {
            Alignment::Elbow { along, .. } => along,
            _ if a[0].abs_diff(b[0]) >= a[2].abs_diff(b[2]) => Axis::X,
            _ => Axis::Z,
        };
        let (u, v) = axis.project(a[0], a[2]);
        let (p, q) = axis.project(b[0], b[2]);
        let ((start, from, base), (end, to, top)) = if u <= p {
            ((u, v, a[1]), (p, q, b[1]))
        } else {
            ((p, q, b[1]), (u, v, a[1]))
        };
        let run = end.checked_sub(start).ok_or(RouteError::OutOfRange)?;
        if run == 0 {
            return Err(RouteError::NoRun);
        }
        if top.abs_diff(base) > run as u32 {
            return Err(RouteError::TooSteep);
        }
        if let Alignment::Elbow { landing, .. } = options.alignment {
            // The run excludes the first station. Check space before
            // clipping, so every worker makes the same routing decision.
            let minimum_run = 2 * i32::from(landing.max(1)) + width - 1;
            if from != to && run < minimum_run {
                return Err(RouteError::NoTurnSpace);
            }
        }
        // Leave space for one guard strip, lateral motion and the deck.
        let margin = 1
            + width / 2
            + match options.alignment {
                Alignment::Winding { amplitude, .. } => i32::from(amplitude),
                _ => 0,
            };
        if from.min(to) < i32::MIN + margin
            || from.max(to) > i32::MAX - margin
            || from.abs_diff(to) > (i32::MAX - 2 * margin) as u32
        {
            return Err(RouteError::OutOfRange);
        }
        Ok(Self {
            axis,
            start,
            end,
            from,
            to,
            base,
            rise: top - base,
            width,
            alignment: options.alignment,
        })
    }

    pub fn axis(&self) -> Axis {
        self.axis
    }

    pub fn stations(&self) -> std::ops::RangeInclusive<i32> {
        self.start..=self.end
    }

    /// Convert a station and a cross coordinate to [x, z].
    pub fn point(&self, station: i32, across: i32) -> [i32; 2] {
        self.axis.project(station, across).into()
    }

    /// Integer rounding independent of which end is uphill.
    fn scale(&self, distance: i32, delta: i32) -> i32 {
        let length = i64::from(self.end - self.start);
        ((i64::from(distance) * i64::from(delta) + length / 2).div_euclid(length)) as i32
    }

    fn centre(&self, distance: i32) -> i32 {
        let straight = self.from + self.scale(distance, self.to - self.from);
        if let Alignment::Winding { cells, amplitude } = self.alignment {
            let run = self.end - self.start;
            // Keep the last pair of stations on the chord at each
            // approach. A wandering return must not widen the doorway.
            let steps = distance.min(run - distance);
            let fade = f64::from((steps - 1).max(0)) / f64::from(amplitude.max(1));
            let offset = cells.bend(self.start + distance) * f64::from(amplitude);
            return straight + (fade.min(1.) * offset).round() as i32;
        }
        straight
    }

    /// Query one cross-section in constant time, without walking the
    /// centreline from its origin. Useful for agents sharing a deck.
    pub fn section(&self, station: i32) -> Option<Section> {
        if !self.stations().contains(&station) {
            return None;
        }
        let d = station - self.start;
        let run = self.end - self.start;
        let height = self.base + self.scale(d, self.rise);
        let left = (self.width - 1) / 2;
        let right = self.width / 2;
        if let Alignment::Elbow { .. } = self.alignment {
            let middle = run / 2;
            let centre = if d <= middle { self.from } else { self.to };
            let turn = d >= middle - left && d <= middle + right;
            let (a, b) = if turn {
                (self.from.min(self.to), self.from.max(self.to))
            } else {
                (centre, centre)
            };
            return Some(Section {
                low: a - left,
                high: b + right,
                height,
                centre,
            });
        }

        let centre = self.centre(d);
        let mut low = centre - left;
        let mut high = centre + right;
        // Sweep the whole strip into the new row. Connecting only the two
        // nearest tiles pinches a two-lane bend into one usable crossing.
        // Always use the previous row in canonical order, including when
        // the bend starts in the neighbouring chunk.
        if d > 0 && (self.from != self.to || matches!(self.alignment, Alignment::Winding { .. })) {
            let previous = self.centre(d - 1);
            low = low.min(previous - left);
            high = high.max(previous + right);
        }
        Some(Section {
            low,
            high,
            height,
            centre,
        })
    }
}

#[cfg(test)]
mod tests;
