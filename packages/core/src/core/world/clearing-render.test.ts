import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { DepthTexture, type Renderer, RenderTarget } from "three/webgpu";
import { describe, expect, it } from "vitest";

import { keepBorrowedDepth } from "./clearing-render";

function clearingRenderer() {
  let bound: RenderTarget | null = null;
  const clears: { target: RenderTarget | null; clears: unknown[] }[] = [];
  const renderer = {
    getRenderTarget: () => bound,
    setRenderTarget: (next: RenderTarget | null) => {
      bound = next;
    },
    clear: (...args: unknown[]) => {
      clears.push({ target: bound, clears: args });
    },
  };
  return { renderer: renderer as unknown as Renderer, clears };
}

describe("keepBorrowedDepth", () => {
  it("clears a new borrower's colour alone, once, and puts the bound target back", () => {
    const { renderer, clears } = clearingRenderer();
    const scene = new RenderTarget(8, 8, {
      depthTexture: new DepthTexture(8, 8),
    });
    const borrower = new RenderTarget(8, 8);
    borrower.depthTexture = scene.depthTexture;
    renderer.setRenderTarget(scene);

    keepBorrowedDepth(renderer, borrower);
    keepBorrowedDepth(renderer, borrower);
    expect(clears).toEqual([
      { target: borrower, clears: [true, false, false] },
    ]);
    expect(renderer.getRenderTarget()).toBe(scene);
  });

  it("clears again once the borrower was freed (a resize, a dispose): three has forgotten it", () => {
    const { renderer, clears } = clearingRenderer();
    const borrower = new RenderTarget(8, 8);
    keepBorrowedDepth(renderer, borrower);
    borrower.setSize(16, 16);
    keepBorrowedDepth(renderer, borrower);
    keepBorrowedDepth(renderer, borrower);
    expect(clears).toHaveLength(2);
  });
});

/**
 * Every place the engine hands one target's depth texture to another. A
 * new one fails here until it is listed with how its first render leaves
 * that depth alone: `keepBorrowedDepth` before each render into it, or a
 * first render before the depth's owner draws.
 */
const BORROWERS: Record<string, string[]> = {
  "packages/core/src/core/world/order-independent-transparency.ts": [
    "accumulation.depthTexture = depthTexture; // readyAccumulation: its first render comes before the scene's",
    "layer.depthTexture = depthTexture; // keepBorrowedDepth in drawTransmittance",
  ],
};

const REPO = path.resolve(__dirname, "../../../../..");
const SOURCE_ROOTS = ["packages/core/src", "packages/postprocessing/src"];
/** An existing texture assigned as a target's depth: not `null`, not a new one. */
const BORROW =
  /^(?!\s*(?:\*|\/\/)).*[\w\])]\.depthTexture\s*=\s*(?![\s=]|null\b|new\b)/;

function sourceFiles(dir: string): string[] {
  return readdirSync(path.join(REPO, dir), { withFileTypes: true }).flatMap(
    (entry) => {
      const relative = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) return sourceFiles(relative);
      return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)
        ? [relative]
        : [];
    },
  );
}

describe("targets that borrow a depth texture", () => {
  it("are all listed with how their first render keeps that depth", () => {
    const found: Record<string, string[]> = {};
    for (const file of SOURCE_ROOTS.flatMap(sourceFiles)) {
      const lines = readFileSync(path.join(REPO, file), "utf8")
        .split("\n")
        .filter((line) => BORROW.test(line))
        .map((line) => line.trim());
      if (lines.length > 0) found[file] = lines;
    }
    const listed = Object.fromEntries(
      Object.entries(BORROWERS).map(([file, lines]) => [
        file,
        lines.map((line) => line.split(" // ")[0]),
      ]),
    );
    expect(found).toEqual(listed);
  });
});
