import { Fn, frontFacing, select, vec3 } from "three/tsl";
import {
  BackSide,
  DoubleSide,
  FrontSide,
  MeshBasicNodeMaterial,
  type Node,
  type Side,
  WGSLNodeBuilder,
} from "three/webgpu";
import { describe, expect, it } from "vitest";

import { outwardFacing } from "./outward-face";

const SIDES: Side[] = [FrontSide, BackSide, DoubleSide];

/** The code of a pixel that is white where `isOutward` holds. */
function codeOf(isOutward: Node<"bool">, side: Side) {
  const Builder = WGSLNodeBuilder as unknown as new (
    object: null,
    renderer: object,
  ) => {
    shaderStage: string;
    material: MeshBasicNodeMaterial;
    buildFunctionCode(node: unknown): string;
  };
  const builder = new Builder(null, {
    backend: {},
    hasFeature: () => false,
    debug: { diagnostics: { keywords: false } },
  });
  builder.shaderStage = "fragment";
  builder.material = new MeshBasicNodeMaterial({ side });
  const pixel = Fn(() => select(isOutward, vec3(1), vec3(0))).setLayout({
    name: "pixel",
    type: "vec3",
    inputs: [],
  }) as unknown as { shaderNode: unknown };
  return builder.buildFunctionCode(pixel.shaderNode);
}

/** The value it reads off the material, as a draw updates it. */
function drawnSide() {
  let found: unknown;
  outwardFacing.traverse((node) => {
    if ("isUniformNode" in node) found = node;
  });
  return found as {
    value: number;
    readsMaterialProperty: string;
    update(frame: object): void;
  };
}

describe("the outward face of a material drawn from several sides", () => {
  it("is one program for every side, where three writes one for the back", () => {
    const programs = SIDES.map((side) => codeOf(outwardFacing, side));
    expect(programs[0]).toMatch(/isFront/);
    expect(new Set(programs).size).toBe(1);
    expect(new Set(SIDES.map((side) => codeOf(frontFacing, side))).size).toBe(
      2,
    );
  });

  it("reads the side it draws before each draw", () => {
    const side = drawnSide();
    expect(side.readsMaterialProperty).toBe("side");
    const read = (material: object | null) => {
      side.update({ material });
      return side.value;
    };
    // The GPU calls the faces of a back-side pipeline front.
    expect(SIDES.map((drawn) => read({ side: drawn }))).toEqual([0, 1, 0]);
    expect(read(null)).toBe(0);
  });
});
