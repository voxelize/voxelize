type BillowGrid = {
  min: number[];
  max: number[];
  stride: number[];
  noiseScale: number;
  threshold: number;
  billowProfile?: "layered" | "cumulus";
};

type Field = { simplex2(x: number, z: number): number };

/** A meshed cloud bank. The worker samples absolute columns, including
 * the neighbouring cells' margins. A byte is zero for air and otherwise
 * the column's optical weight, which the mesher carries to each face.
 * Two independent height ranges keep the cost of noise independent of
 * the vertical resolution. */
export function fillCloudBillows(
  data: Uint8Array,
  noise: Field,
  grid: BillowGrid,
) {
  const { min, max, stride, noiseScale, threshold } = grid;
  const height = max[1] - min[1];
  data.fill(0); // The same buffer may have held a different cell.
  if (grid.billowProfile === "cumulus") {
    return fillCumulus(data, noise, grid);
  }
  for (let x = min[0]; x < max[0]; x++) {
    for (let z = min[2]; z < max[2]; z++) {
      const base = (x - min[0]) * stride[0] + (z - min[2]) * stride[2];
      const u = x * noiseScale;
      const v = z * noiseScale;
      // Stretch the long banks across the wind. Bend the smaller puffs
      // around them, so the edge never cuts straight through a billow.
      const wind = noise.simplex2(u * 0.36, v * 0.47);
      const swell = noise.simplex2(u * 0.77 + 17, v + wind * 0.3);
      const lobe = noise.simplex2(u * 1.7 - wind * 0.4, v * 1.9 + 59);
      const mass = wind * 0.53 + swell * 0.37 + lobe * 0.2 - threshold;
      const level = 0.34 + wind * 0.07;
      let roof = 0;
      if (mass > 0) {
        // The first steps rise quickly, then roll over a rounded top.
        // Thin edges catch light but allow the lower sky to show through.
        const t = Math.min(1, mass * 1.25);
        const dome = t * (2 - t);
        const bottom = Math.floor(height * (level - 0.21 * dome));
        roof = Math.ceil(height * (level + (0.46 + lobe * 0.075) * dome));
        const density = Math.round(255 * (0.16 + 0.84 * dome));
        for (let y = bottom; y < roof; y++) {
          data[base + y * stride[1]] = density;
        }
      }

      // Long, shallow shreds above the bank, catching light even where
      // they stand over open sky. Leave an air gap under the thin layer.
      if (height < 8) continue;
      const wisp = noise.simplex2(u * 0.57 + 13, v * 1.66 + 0.18 * swell);
      const veil = wisp - 0.65 - threshold * 0.4;
      if (veil <= 0) continue;
      const floor = Math.floor(height * (0.75 + 0.1 * swell));
      if (floor <= roof + 1) continue;
      const depth = Math.ceil(Math.min(1, veil * 2.5) * height * 0.11);
      const weight = Math.round(255 * Math.min(0.48, veil * 1.25 + 0.08));
      for (let y = floor; y < floor + depth; y++) {
        data[base + y * stride[1]] = weight;
      }
    }
  }
}

// Roll a lobe over each positive patch. The perimeter is thin and
// translucent, the interior nearly solid. The same envelope extends
// above and below the condensation level at different rates.
function dome(mass: number) {
  const t = Math.min(1, mass * 1.6);
  return t * (2 - t);
}

/** Two overlapping banks. A crown can overshoot the edge of its base,
 * meet another tower, or hang clear of the layer below. Both heights
 * share four samples per column, regardless of vertical resolution. */
function fillCumulus(
  data: Uint8Array,
  noise: Field,
  { min, max, stride, noiseScale, threshold }: BillowGrid,
) {
  const height = max[1] - min[1];
  for (let x = min[0]; x < max[0]; x++) {
    for (let z = min[2]; z < max[2]; z++) {
      const base = (x - min[0]) * stride[0] + (z - min[2]) * stride[2];
      const u = x * noiseScale;
      const v = z * noiseScale;
      const wind = noise.simplex2(u * 0.36, v * 0.47);
      const swell = noise.simplex2(u * 0.77 + 17, v + wind * 0.3);
      const curl = noise.simplex2(u * 1.42 - swell * 0.32, v * 1.6 + 59);
      const streak = noise.simplex2(u * 0.52 + 13, v * 1.8 + 0.23 * swell);
      const cover = 0.55 * wind + 0.32 * swell - threshold;
      const bank = cover + 0.1 * curl + 0.14 * streak;
      if (bank > 0) {
        const lift = dome(bank);
        const level = 0.3 + wind * 0.04 + streak * 0.06;
        const bottom = Math.floor(height * (level - lift * 0.19));
        const roof = Math.ceil(height * (level + lift * 0.22));
        const density = Math.round(255 * (0.08 + 0.92 * lift));
        for (let y = bottom; y < roof; y++) {
          data[base + y * stride[1]] = density;
        }
      }

      // Independent shoulders throw deep shadows between neighbouring
      // domes. Keep the denser of the two where they meet.
      const crown = cover + 0.29 * curl - 0.15;
      if (crown <= 0) continue;
      const lift = dome(crown);
      const level = 0.56 + 0.1 * swell + 0.04 * streak;
      const bottom = Math.floor(height * (level - 0.23 * lift));
      const roof = Math.ceil(height * (level + 0.3 * lift));
      const density = Math.round(255 * (0.04 + 0.96 * lift));
      for (let y = bottom; y < roof; y++) {
        const i = base + y * stride[1];
        data[i] = Math.max(data[i], density);
      }
    }
  }
}
