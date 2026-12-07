import { describe, expect, it } from "vitest";

import { glassTransmittanceCpu, meanGlassTransmittance } from "./glass";

/** RGBA8 pixels from [r, g, b, a] texels. */
const pixels = (texels: number[][]) => Uint8ClampedArray.from(texels.flat());

describe("the sun's caster of a see-through face (castsMean)", () => {
  // A stained lattice: green cells between lead nodes, as a 16x16 stained
  // glass texture draws them, and a hole.
  const green = [40, 190, 60, 150];
  const lead = [12, 12, 12, 255];
  const hole = [0, 0, 0, 0];

  it("folds the lead lattice into the face's mean instead of casting it as a pattern", () => {
    const cell = glassTransmittanceCpu(
      [0.021, 0.514, 0.045],
      150 / 255,
    );
    // A cell lets green through, lead nothing.
    expect(cell[1]).toBeGreaterThan(cell[0]);
    expect(glassTransmittanceCpu([0.004, 0.004, 0.004], 1)).toEqual([0, 0, 0]);
    const mean = meanGlassTransmittance(pixels([green, green, green, lead]), 0.1);
    expect(mean).not.toBeNull();
    // Three cells and a lead node: three quarters of a cell's light.
    const single = meanGlassTransmittance(pixels([green]), 0.1)!;
    for (let c = 0; c < 3; c++) {
      expect(mean![c]).toBeCloseTo(single[c] * 0.75, 6);
    }
    // Still green: the face's colour survives the averaging.
    expect(mean![1]).toBeGreaterThan(mean![0]);
    expect(mean![1]).toBeGreaterThan(mean![2]);
  });

  it("counts a hole as clear: the caster lets the mean through over the whole face, holes too", () => {
    // A frame of lead round a hole: the caster covers both, so the hole's
    // full light is part of what the face lets through on average.
    const mean = meanGlassTransmittance(pixels([lead, hole, hole, hole]), 0.1)!;
    for (let c = 0; c < 3; c++) expect(mean[c]).toBeCloseTo(0.75, 9);
    expect(meanGlassTransmittance(pixels([hole, hole]), 0.1)).toEqual([1, 1, 1]);
    expect(meanGlassTransmittance(pixels([]), 0.1)).toBeNull();
  });

  it("leaves a framed block's holes out: joined glass draws its frame alone, and casts it as drawn", () => {
    // A connected block's faces are its frame's quads: the holes between
    // them are no geometry, so they take no share of the mean (a joined
    // wall's outline keeps its darkness instead of fading to the clear
    // inside's light).
    const framed = meanGlassTransmittance(pixels([lead, hole, hole, hole]), 0.1, false)!;
    expect(framed).toEqual(meanGlassTransmittance(pixels([lead]), 0.1, false));
    expect(meanGlassTransmittance(pixels([hole, hole]), 0.1, false)).toBeNull();
  });

  it("is the same whatever order the texels come in: no texel-scale pattern is left to alias", () => {
    const a = meanGlassTransmittance(pixels([green, lead, green, lead]), 0.1)!;
    const b = meanGlassTransmittance(pixels([lead, lead, green, green]), 0.1)!;
    for (let c = 0; c < 3; c++) expect(a[c]).toBeCloseTo(b[c], 9);
  });
});
