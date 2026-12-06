use serde::{Deserialize, Serialize};

const UP: [f32; 3] = [0.0, 1.0, 0.0];

/// A portal's opening: an upright rectangle standing on `center`, facing
/// along the horizontal `normal`. The side the normal points to is the
/// front; a body walks in from either side, and out of the same side of the
/// other end. `width` runs across the frame and `height` up it, both
/// centred on `center`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortalFrame {
    pub center: [f32; 3],
    pub normal: [f32; 3],
    pub width: f32,
    pub height: f32,
}

/// Where a body is and which way it looks (or moves), on one side of a
/// portal.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortalPose {
    pub position: [f32; 3],
    pub direction: [f32; 3],
}

impl PortalFrame {
    /// A frame centred on `center`, facing the horizontal direction
    /// `facing` (`[x, z]`, any length).
    pub fn new(center: [f32; 3], facing: [f32; 2], width: f32, height: f32) -> Self {
        let length = (facing[0] * facing[0] + facing[1] * facing[1]).sqrt();
        let normal = if length > 0.0 {
            [facing[0] / length, 0.0, facing[1] / length]
        } else {
            [0.0, 0.0, 0.0]
        };
        Self {
            center,
            normal,
            width,
            height,
        }
    }

    /// Why this frame cannot be a portal, if it cannot.
    pub fn defect(&self) -> Option<String> {
        let finite = self
            .center
            .iter()
            .chain(self.normal.iter())
            .all(|v| v.is_finite());
        if !finite || !self.width.is_finite() || !self.height.is_finite() {
            return Some(format!("its numbers are not all finite: {:?}", self));
        }
        if self.width <= 0.0 || self.height <= 0.0 {
            return Some(format!(
                "it has no area ({} wide, {} high)",
                self.width, self.height
            ));
        }
        let length = dot(self.normal, self.normal).sqrt();
        if (length - 1.0).abs() > 1e-3 || self.normal[1].abs() > 1e-3 {
            return Some(format!(
                "its normal {:?} is not a horizontal unit vector",
                self.normal
            ));
        }
        None
    }

    /// The frame's width direction: the normal turned a quarter about up.
    pub fn right(&self) -> [f32; 3] {
        [self.normal[2], 0.0, -self.normal[0]]
    }

    /// `point` in the frame's own axes: across, up, and out of the front.
    pub fn local_point(&self, point: [f32; 3]) -> [f32; 3] {
        self.local_vector(sub(point, self.center))
    }

    /// `vector` in the frame's own axes.
    pub fn local_vector(&self, vector: [f32; 3]) -> [f32; 3] {
        [
            dot(vector, self.right()),
            vector[1],
            dot(vector, self.normal),
        ]
    }

    /// The point that stands to `to` as `point` stands to this frame, seen
    /// through it: in front of this frame is behind `to`, so a body walking
    /// into the front of this frame walks out of the front of `to`, and one
    /// walking into its back out of the back.
    pub fn transform_point_to(&self, to: &PortalFrame, point: [f32; 3]) -> [f32; 3] {
        add(
            to.center,
            self.transform_vector_to(to, sub(point, self.center)),
        )
    }

    /// A direction or velocity carried through the frame to `to`.
    pub fn transform_vector_to(&self, to: &PortalFrame, vector: [f32; 3]) -> [f32; 3] {
        let [x, y, z] = self.local_vector(vector);
        add(
            add(scale(to.right(), -x), scale(UP, y)),
            scale(to.normal, -z),
        )
    }

    /// A pose carried through the frame to `to`.
    pub fn transform_pose_to(&self, to: &PortalFrame, pose: &PortalPose) -> PortalPose {
        PortalPose {
            position: self.transform_point_to(to, pose.position),
            direction: self.transform_vector_to(to, pose.direction),
        }
    }

    /// Whether a step from `from` to `to` passes through the opening, from
    /// either side. A step that ends on the frame's plane has passed; one
    /// that leaves from it has not.
    pub fn segment_crosses(&self, from: [f32; 3], to: [f32; 3]) -> bool {
        let a = self.local_point(from);
        let b = self.local_point(to);
        if !((a[2] > 0.0 && b[2] <= 0.0) || (a[2] < 0.0 && b[2] >= 0.0)) {
            return false;
        }
        let t = a[2] / (a[2] - b[2]);
        let x = a[0] + (b[0] - a[0]) * t;
        let y = a[1] + (b[1] - a[1]) * t;
        x.abs() <= self.width / 2.0 && y.abs() <= self.height / 2.0
    }

    /// How far `point` is from the nearest point of the opening.
    pub fn distance_to(&self, point: [f32; 3]) -> f32 {
        let [x, y, z] = self.local_point(point);
        let dx = x.abs() - self.width / 2.0;
        let dy = y.abs() - self.height / 2.0;
        let dx = dx.max(0.0);
        let dy = dy.max(0.0);
        (dx * dx + dy * dy + z * z).sqrt()
    }
}

fn dot(a: [f32; 3], b: [f32; 3]) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

fn add(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

fn sub(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

fn scale(a: [f32; 3], s: f32) -> [f32; 3] {
    [a[0] * s, a[1] * s, a[2] * s]
}

#[cfg(test)]
mod tests {
    use hashbrown::HashMap;
    use serde::Deserialize;

    use super::*;

    #[derive(Deserialize)]
    struct Fixtures {
        frames: HashMap<String, PortalFrame>,
        transforms: Vec<TransformCase>,
        crossings: Vec<CrossingCase>,
        distances: Vec<DistanceCase>,
    }

    #[derive(Deserialize)]
    struct TransformCase {
        name: String,
        from: String,
        to: String,
        position: [f32; 3],
        direction: [f32; 3],
        velocity: [f32; 3],
        expected: Expected,
    }

    #[derive(Deserialize)]
    struct Expected {
        position: [f32; 3],
        direction: [f32; 3],
        velocity: [f32; 3],
    }

    #[derive(Deserialize)]
    struct CrossingCase {
        name: String,
        frame: String,
        from: [f32; 3],
        to: [f32; 3],
        crosses: bool,
    }

    #[derive(Deserialize)]
    struct DistanceCase {
        name: String,
        frame: String,
        position: [f32; 3],
        distance: f32,
    }

    fn fixtures() -> Fixtures {
        serde_json::from_str(include_str!("fixtures.json")).expect("the fixtures parse")
    }

    fn assert_close(name: &str, what: &str, actual: [f32; 3], expected: [f32; 3]) {
        let off = sub(actual, expected);
        assert!(
            dot(off, off).sqrt() < 1e-4,
            "{name}: {what} came out {actual:?}, expected {expected:?}"
        );
    }

    #[test]
    fn every_fixture_frame_is_a_valid_portal() {
        for (name, frame) in fixtures().frames {
            assert_eq!(frame.defect(), None, "frame {name}");
        }
    }

    #[test]
    fn a_pose_carries_through_to_the_fixture_answers() {
        let fixtures = fixtures();
        for case in &fixtures.transforms {
            let from = &fixtures.frames[&case.from];
            let to = &fixtures.frames[&case.to];
            let pose = from.transform_pose_to(
                to,
                &PortalPose {
                    position: case.position,
                    direction: case.direction,
                },
            );
            assert_close(
                &case.name,
                "position",
                pose.position,
                case.expected.position,
            );
            assert_close(
                &case.name,
                "direction",
                pose.direction,
                case.expected.direction,
            );
            assert_close(
                &case.name,
                "velocity",
                from.transform_vector_to(to, case.velocity),
                case.expected.velocity,
            );
        }
    }

    #[test]
    fn going_there_and_back_returns_to_the_start() {
        let fixtures = fixtures();
        for case in &fixtures.transforms {
            let from = &fixtures.frames[&case.from];
            let to = &fixtures.frames[&case.to];
            let there = from.transform_point_to(to, case.position);
            let back = to.transform_point_to(from, there);
            assert_close(&case.name, "round trip", back, case.position);
        }
    }

    #[test]
    fn a_step_crosses_only_through_the_opening() {
        let fixtures = fixtures();
        for case in &fixtures.crossings {
            let frame = &fixtures.frames[&case.frame];
            assert_eq!(
                frame.segment_crosses(case.from, case.to),
                case.crosses,
                "{}",
                case.name
            );
        }
    }

    #[test]
    fn distance_is_measured_to_the_nearest_point_of_the_opening() {
        let fixtures = fixtures();
        for case in &fixtures.distances {
            let frame = &fixtures.frames[&case.frame];
            let distance = frame.distance_to(case.position);
            assert!(
                (distance - case.distance).abs() < 1e-4,
                "{}: came out {}, expected {}",
                case.name,
                distance,
                case.distance
            );
        }
    }

    #[test]
    fn a_frame_without_area_or_facing_says_why() {
        let flat = PortalFrame::new([0.0, 0.0, 0.0], [0.0, 1.0], 0.0, 3.0);
        assert!(flat.defect().unwrap().contains("no area"));
        let blind = PortalFrame::new([0.0, 0.0, 0.0], [0.0, 0.0], 2.0, 3.0);
        assert!(blind.defect().unwrap().contains("normal"));
    }
}
