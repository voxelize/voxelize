import { describe, expect, it } from "vitest";

import { forwardDraws } from "./forward-draws";
import {
  ChunkMaterial,
  type ChunkShadingInputs,
} from "./shading/chunk-material";

// Shading inputs are only read when a program builds.
const world = { id: 1 } as unknown as ChunkShadingInputs;

// A double-sided see-through draw is two passes, back faces then front, and
// a material whose program never reads its side builds once for both.
describe("chunk material sides", () => {
  it("keeps fixed edges distinct and shares them with forks", () => {
    const live = new ChunkMaterial(world, { kind: "opaque" });
    const fixed = new ChunkMaterial(
      { ...world, hardSeam: true },
      { kind: "opaque" },
    );
    expect(fixed.customProgramCacheKey()).not.toBe(
      live.customProgramCacheKey(),
    );
    expect(fixed.fork().customProgramCacheKey()).toBe(
      fixed.customProgramCacheKey(),
    );
  });

  it("says every kind but the fluid builds one program for all sides", () => {
    for (const kind of ["opaque", "cutout", "seeThrough"] as const) {
      expect(new ChunkMaterial(world, { kind }).isSideAgnosticProgram).toBe(
        true,
      );
    }
    // In air only the water's outward face draws (`frontFacing`).
    expect(
      new ChunkMaterial(world, { kind: "fluid" }).isSideAgnosticProgram,
    ).toBe(false);
  });

  // three keys a material's graph by its enumerable properties. How many
  // passes a see-through draw takes shapes no program, so a fork that
  // differs from its source by that alone shares its source's build.
  it("keeps forceSinglePass out of the properties three keys a graph by", () => {
    const material = new ChunkMaterial(world, { kind: "seeThrough" });
    expect(material.forceSinglePass).toBe(false);
    expect(Object.keys(material)).not.toContain("forceSinglePass");
    material.forceSinglePass = true;
    expect(material.forceSinglePass).toBe(true);
    expect(Object.keys(material)).not.toContain("forceSinglePass");
  });

  it("keeps forwarded draw hooks live without splitting a shader graph", () => {
    const material = new ChunkMaterial(world, { kind: "opaque" });
    const fork = material.fork();
    forwardDraws(fork, material);
    expect(fork.onBeforeRender).not.toBe(material.onBeforeRender);
    expect(fork.clone).not.toBe(material.clone);
    expect(Object.keys(fork)).toEqual(Object.keys(material));
    expect(fork.customProgramCacheKey()).toBe(material.customProgramCacheKey());
  });

  it("carries forceSinglePass to a fork", () => {
    const material = new ChunkMaterial(world, { kind: "seeThrough" });
    material.forceSinglePass = true;
    const fork = material.fork();
    expect(fork.forceSinglePass).toBe(true);
    expect(Object.keys(fork)).not.toContain("forceSinglePass");
    fork.forceSinglePass = false;
    expect(material.forceSinglePass).toBe(true);
  });

  it("draws see-through blocks in one pass where the world asks for it", () => {
    const once = { ...world, singlePassSeeThrough: true };
    for (const kind of ["cutout", "seeThrough"] as const) {
      const material = new ChunkMaterial(once, { kind });
      expect(material.forceSinglePass).toBe(true);
      expect(material.fork().forceSinglePass).toBe(true);
      expect(Object.keys(material)).toEqual(
        Object.keys(new ChunkMaterial(world, { kind })),
      );
    }
    // The fluid's program reads which side it draws.
    expect(new ChunkMaterial(once, { kind: "fluid" }).forceSinglePass).toBe(
      false,
    );
  });

  it("follows the kind a material is rebuilt for", () => {
    const material = new ChunkMaterial(world, { kind: "seeThrough" });
    material.setVariant({ kind: "fluid" });
    expect(material.isSideAgnosticProgram).toBe(false);
    material.setVariant({ kind: "cutout" });
    expect(material.isSideAgnosticProgram).toBe(true);
  });
});
