use super::CellField;

impl CellField {
    /// A road along the edges of the Voronoi cells. The dual grid marks
    /// a vertex when the four cells meeting it have different owners.
    /// This keeps the centreline connected through diagonal boundaries,
    /// where thresholding the gap alone can leave holes. Widen it by a
    /// square footprint with the same positive bias as a [super::Route].
    ///
    /// Query in world coordinates. Work is constant away from cell edges.
    /// The gap is 2-Lipschitz, so a distant point cannot change owner
    /// anywhere inside the footprint. Use [Self::sample] for surfacing.
    pub fn road(self, x: i32, z: i32, width: u8) -> bool {
        if width == 0 {
            return false;
        }
        let lo = i32::from(width) / 2;
        let hi = (i32::from(width) - 1) / 2;
        let centre = self.sample(x, z);
        if centre.edge > 2. * std::f64::consts::SQRT_2 * f64::from(lo + 1) {
            return false;
        }
        for dz in -lo - 1..=hi {
            for dx in -lo - 1..=hi {
                if (dx != 0 || dz != 0)
                    && self.sample(x.saturating_add(dx), z.saturating_add(dz)).id != centre.id
                {
                    return true;
                }
            }
        }
        false
    }
}
