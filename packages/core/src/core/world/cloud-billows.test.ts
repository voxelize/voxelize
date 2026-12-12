// @ts-ignore noisejs ships without declarations
import { Noise } from "noisejs";
import { describe, expect, it } from "vitest";

import { fillCloudBillows } from "./cloud-billows";

function cell(x: number, z: number, seed = 17, threshold = -0.2, height = 18) {
  const side = 30;
  const stride = [side * height, side, 1];
  const data = new Uint8Array(side * height * side);
  data.fill(255); // An old cell's contents must not survive a grid shift.
  fillCloudBillows(data, new Noise(seed), {
    min: [x, 0, z],
    max: [x + side, height, z + side],
    stride,
    noiseScale: 0.065,
    threshold,
  });
  return {
    data,
    column: (u: number, v: number) =>
      Array.from(
        { length: height },
        (_, y) => data[u * stride[0] + v + y * side],
      ),
  };
}

describe("billowing cloud cells", () => {
  it("matches both margins exactly on either side of the origin", () => {
    const a = cell(-15, -15);
    const east = cell(13, -15);
    const south = cell(-15, 13);
    for (let i = 0; i < 30; i++) {
      for (let j = 0; j < 2; j++) {
        expect(a.column(28 + j, i)).toEqual(east.column(j, i));
        expect(a.column(i, 28 + j)).toEqual(south.column(i, j));
      }
    }
  });

  it("keeps open air, wisps, translucent edges and tall dense cores", () => {
    const { column } = cell(0, 0);
    const peaks = new Set<number>();
    let gaps = 0,
      wisps = 0,
      thin = 0,
      dense = 0;
    for (let x = 0; x < 30; x++) {
      for (let z = 0; z < 30; z++) {
        const cells = column(x, z);
        if (!cells.some(Boolean)) {
          gaps++;
          continue;
        }
        if (cells.some((v) => v > 0 && v < 100)) thin++;
        if (cells.some((v) => v > 200)) dense++;
        if (cells.filter((v, y) => v && !cells[y - 1]).length > 1) wisps++;
        peaks.add(cells.length - cells.reverse().findIndex(Boolean));
      }
    }
    expect(gaps).toBeGreaterThan(0);
    expect(wisps).toBeGreaterThan(0);
    expect(thin).toBeGreaterThan(0);
    expect(dense).toBeGreaterThan(0);
    expect(peaks.size).toBeGreaterThan(6);
  });

  it("respects the seed and cover threshold even on shallow decks", () => {
    const a = cell(0, 0, 13, -0.25, 3).data;
    const b = cell(0, 0, 13, 0.25, 3).data;
    expect(a.every((v, i) => v >= b[i])).toBe(true);
    expect(a.some((v, i) => v > b[i])).toBe(true);
    expect(a).not.toEqual(cell(0, 0, 17, -0.25, 3).data);
  });
});
