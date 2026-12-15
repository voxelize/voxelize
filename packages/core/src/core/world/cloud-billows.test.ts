// @ts-ignore noisejs ships without declarations
import { Noise } from "noisejs";
import { describe, expect, it } from "vitest";

import { fillCloudBillows } from "./cloud-billows";

function cell(
  x: number,
  z: number,
  seed = 17,
  threshold = -0.2,
  height = 18,
  billowProfile?: "layered" | "cumulus",
) {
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
    billowProfile,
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
  for (const profile of ["layered", "cumulus"] as const) {
    it(`matches both ${profile} margins across the origin`, () => {
      const a = cell(-15, -15, 17, -0.2, 18, profile);
      const east = cell(13, -15, 17, -0.2, 18, profile);
      const south = cell(-15, 13, 17, -0.2, 18, profile);
      for (let i = 0; i < 30; i++) {
        for (let j = 0; j < 2; j++) {
          expect(a.column(28 + j, i)).toEqual(east.column(j, i));
          expect(a.column(i, 28 + j)).toEqual(south.column(i, j));
        }
      }
    });
  }

  it("opts into overhanging crowns with open air under their base", () => {
    const build = (profile?: "layered" | "cumulus") =>
      cell(-15, -15, 17, -0.06, 18, profile);
    expect(build().data).toEqual(build("layered").data);
    const { column } = build("cumulus");
    let towers = 0;
    let ledges = 0;
    let gaps = 0;
    for (let x = 0; x < 30; x++) {
      for (let z = 0; z < 30; z++) {
        const cells = column(x, z);
        if (!cells.some(Boolean)) gaps++;
        if (
          cells.some(
            (v, y) =>
              v && y && !cells[y - 1] && cells.slice(0, y).some(Boolean),
          )
        ) {
          ledges++;
        }
        if (cells.filter((v) => v > 175).length >= 10) towers++;
      }
    }
    expect(towers).toBeGreaterThan(0);
    expect(ledges).toBeGreaterThan(0);
    expect(gaps).toBeGreaterThan(0);
  });

  it("bounds cumulus noise work by area even with many vertical cells", () => {
    for (const height of [1, 18, 120]) {
      let calls = 0;
      const base = new Noise(165);
      const data = new Uint8Array(3 * height * 4);
      fillCloudBillows(
        data,
        {
          simplex2(x, z) {
            calls++;
            return base.simplex2(x, z);
          },
        },
        {
          min: [-2, 0, -1],
          max: [1, height, 3],
          noiseScale: 0.05,
          stride: [height * 4, 4, 1],
          threshold: -0.2,
          billowProfile: "cumulus",
        },
      );
      expect(calls).toBe(4 * 3 * 4);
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
