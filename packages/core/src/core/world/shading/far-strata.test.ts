import { float, Fn, vec3 } from "three/tsl";
import { WGSLNodeBuilder } from "three/webgpu";
import { describe, expect, it } from "vitest";

import { farStrataShade, resolveFarStrata } from "./far-strata";

describe("distant cliff beds", () => {
  it("omits the shader path unless the world asks for visible layers", () => {
    expect(resolveFarStrata()).toBeUndefined();
    expect(resolveFarStrata(false)).toBeUndefined();
    expect(resolveFarStrata({ contrast: 0 })).toBeUndefined();
  });

  it("keeps the thickness in whole blocks when only the period changes", () => {
    expect(resolveFarStrata(true)).toEqual({
      period: 24,
      thickness: 5,
      contrast: 0.2,
      rise: [1 / 16, -1 / 32],
    });
    expect(resolveFarStrata({ period: 2 })?.thickness).toBe(1);
    expect(resolveFarStrata({ period: 30 })?.thickness).toBe(6);
  });

  it("rejects fractional beds, invisible gaps and invalid shading inputs", () => {
    for (const period of [0, 1, 7.2, Infinity])
      expect(() => resolveFarStrata({ period })).toThrow(/period/);
    for (const thickness of [0, 1.5, 24, 100])
      expect(() => resolveFarStrata({ thickness })).toThrow(/thickness/);
    for (const contrast of [NaN, -0.01, 1.1])
      expect(() => resolveFarStrata({ contrast })).toThrow(/contrast/);
    expect(() => resolveFarStrata({ rise: [0, Infinity] })).toThrow(/rise/);
  });

  it("compiles stepped world-space layers without a new texture lookup", () => {
    const settings = resolveFarStrata({
      period: 20,
      thickness: 4,
      rise: [0.125, 0],
    })!;
    const read = Fn(() =>
      farStrataShade(vec3(30, -23, 50), vec3(1, 0, 0), float(1), settings),
    ).setLayout({ name: "readStrata", type: "float", inputs: [] });
    const Builder = WGSLNodeBuilder as unknown as new (
      object: null,
      renderer: object,
    ) => { buildFunctionCode(shaderNode: unknown): string };
    const builder = new Builder(null, {
      debug: { diagnostics: { keywords: false } },
    });
    const code = builder.buildFunctionCode(
      (read as unknown as { shaderNode: unknown }).shaderNode,
    );
    expect(code).toContain("floor(");
    expect(code).toContain("fract(");
    expect(code).toContain("smoothstep(");
    expect(code).not.toContain("texture");
  });
});
