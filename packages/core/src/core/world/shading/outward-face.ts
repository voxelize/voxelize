import { uniform } from "three/tsl";
import { BackSide, Node, type NodeBuilder } from "three/webgpu";

import { markMaterialPropertyRead } from "./draw-refresh";

/**
 * Whether the GPU calls a triangle front facing, as the GPU says it.
 * three's own `frontFacing` writes the material's side into the program (a
 * back-side material reads the word `false`), so a material drawn from
 * several sides has a program for each of them.
 */
class ReportedFacingNode extends Node<"bool"> {
  static get type() {
    return "ReportedFacingNode";
  }

  constructor() {
    super("bool");
  }

  /** A builtin, not a value: never kept in a variable. */
  isCacheable() {
    return false;
  }

  generate(builder: NodeBuilder) {
    return (
      builder as NodeBuilder & { getFrontFacing(): string }
    ).getFrontFacing();
  }
}

/** 1 while the material draws its back faces, read off it before each draw. */
const drawsBackFaces = /*@__PURE__*/ (() => {
  const isBack = uniform(0).onObjectUpdate(({ material }) =>
    material?.side === BackSide ? 1 : 0,
  );
  markMaterialPropertyRead(isBack, "side");
  return isBack;
})();

/**
 * Whether a pixel shows the outward side of its face, for a program that
 * serves every side of its material (`isSideAgnosticProgram`). A pipeline
 * for back faces turns the winding over, so there the GPU calls them front.
 */
export const outwardFacing = /*@__PURE__*/ (
  new ReportedFacingNode() as unknown as {
    and(other: unknown): Node<"bool">;
  }
).and(drawsBackFaces.lessThan(0.5));
