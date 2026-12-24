import { BackSide } from "three/webgpu";
import { describe, expect, it } from "vitest";

import {
  ChunkMaterial,
  type ChunkShadingInputs,
} from "./shading/chunk-material";

// Shading inputs are only read when a program builds.
const world = { id: 1 } as unknown as ChunkShadingInputs;
const otherWorld = { id: 2 } as unknown as ChunkShadingInputs;

const quantized = (material: ChunkMaterial) => {
  material.positionUnits = 512;
  return material;
};

// A depth pass that overrides the material (the sun's cascades, the local
// lights' shadow faces) keeps only a caster's `positionNode`.
describe("chunk caster displacement", () => {
  it("gives every swaying variant a position for the depth passes, shared per variant", () => {
    const a = quantized(new ChunkMaterial(world, { kind: "cutout" }));
    const b = quantized(new ChunkMaterial(world, { kind: "cutout" }));
    expect(a.positionNode).toBeTruthy();
    // One node, so one depth graph for every material of the variant.
    expect(b.positionNode).toBe(a.positionNode);

    const swaying = quantized(
      new ChunkMaterial(world, { kind: "seeThrough", sway: { speed: 2 } }),
    );
    expect(swaying.positionNode).toBeTruthy();
    expect(swaying.positionNode).not.toBe(a.positionNode);
  });

  it("shares one program and one caster position across sways, each draw reading its own", () => {
    // A fixed sway is values read per draw, not constants: blocks that differ
    // only in their sway build one program.
    const slow = quantized(
      new ChunkMaterial(world, {
        kind: "seeThrough",
        sway: { speed: 0.5, amplitude: 0.05, rooted: true },
      }),
    );
    const fast = quantized(
      new ChunkMaterial(world, {
        kind: "seeThrough",
        sway: { speed: 3, amplitude: 0.2, scale: 2, isCrossShaded: true },
      }),
    );
    expect(fast.variantKey).toBe(slow.variantKey);
    expect(fast.positionNode).toBe(slow.positionNode);
    expect(slow._swayMotion.toArray()).toEqual([0.5, 0.05, 1, 1]);
    expect(fast._swayMotion.toArray()).toEqual([3, 0.4, 1, 0]);
    expect([slow._swayCrossShading, fast._swayCrossShading]).toEqual([0, 1]);
    // Still apart from a material that does not sway.
    const still = quantized(new ChunkMaterial(world, { kind: "seeThrough" }));
    expect(still.variantKey).not.toBe(slow.variantKey);
    // A fork keeps its source's sway; a variant change replaces the vector
    // (a narrow refresh compares it by identity).
    expect(slow.fork()._swayMotion.toArray()).toEqual([0.5, 0.05, 1, 1]);
    const before = slow._swayMotion;
    slow.setVariant({ sway: { speed: 1 } });
    expect(slow._swayMotion).not.toBe(before);
    expect(slow._swayMotion.x).toBe(1);
  });

  it("hands each GPU-drawn material a node of its own, the same on every read", () => {
    // Its `positionNode` is read into the program key whenever three keys
    // the material: a node made per read gave every GPU-drawn material a
    // program rebuilt on every rekeying. And the node reads its own bucket's
    // section records: a node shared between buckets shared one program and
    // its bindings, and every bucket of a kind drew its sections at the
    // first one's origins.
    const gpu = (material: ChunkMaterial) => {
      material.drawsGpuSections = true;
      return quantized(material);
    };
    const a = gpu(new ChunkMaterial(world, { kind: "cutout" }));
    const b = gpu(new ChunkMaterial(world, { kind: "cutout" }));
    expect(a.positionNode).toBeTruthy();
    expect(a.positionNode).toBe(a.positionNode);
    expect(a.customProgramCacheKey()).toBe(a.customProgramCacheKey());
    expect(b.positionNode).not.toBe(a.positionNode);
    expect(b.customProgramCacheKey()).not.toBe(a.customProgramCacheKey());
    // A fork (a bucket's material) makes its own, not its source's.
    const fork = gpu(a.fork());
    expect(fork.positionNode).not.toBe(a.positionNode);
    // Still apart from a material drawn by a region arena.
    const arena = quantized(new ChunkMaterial(world, { kind: "cutout" }));
    expect(arena.positionNode).not.toBe(a.positionNode);
  });

  it("keeps a GPU-drawn material's program when it takes its base's values again", () => {
    // A bucket's material copies its base after each change to it, and water
    // turns with the camera: a new node per copy built the water's graph
    // again at every crossing of the surface, some 75 ms each.
    const base = quantized(new ChunkMaterial(world, { kind: "fluid" }));
    const drawn = base.fork();
    drawn.drawsGpuSections = true;
    const node = drawn.positionNode;
    const key = drawn.customProgramCacheKey();
    expect(node).toBeTruthy();
    base.side = BackSide;
    drawn.copy(base);
    drawn.drawsGpuSections = true;
    expect(drawn.side).toBe(BackSide);
    expect(drawn.positionNode).toBe(node);
    expect(drawn.customProgramCacheKey()).toBe(key);
    // Another format is another program.
    base.positionUnits = 256;
    drawn.copy(base);
    drawn.drawsGpuSections = true;
    expect(drawn.positionNode).not.toBe(node);
  });

  it("keys the node by world and position format", () => {
    const quant = quantized(new ChunkMaterial(world, { kind: "cutout" }));
    const float = new ChunkMaterial(world, { kind: "cutout" });
    const elsewhere = quantized(
      new ChunkMaterial(otherWorld, { kind: "cutout" }),
    );
    expect(float.positionNode).not.toBe(quant.positionNode);
    expect(elsewhere.positionNode).not.toBe(quant.positionNode);
  });

  it("leaves still, depth-only and hook-displaced materials at rest", () => {
    expect(
      new ChunkMaterial(world, { kind: "opaque" }).positionNode,
    ).toBeNull();
    expect(
      new ChunkMaterial(world, { kind: "cutout", depthOnly: true })
        .positionNode,
    ).toBeNull();
    const hooked = new ChunkMaterial(world, {
      kind: "cutout",
      hooks: { key: "bob", displace: () => null as never },
    } as never);
    expect(hooked.positionNode).toBeNull();
  });

  it("follows a variant change and ignores writes", () => {
    const material = quantized(new ChunkMaterial(world, { kind: "opaque" }));
    expect(material.positionNode).toBeNull();
    material.setVariant({ kind: "cutout" });
    const node = material.positionNode;
    expect(node).toBeTruthy();
    // A write (NodeMaterial.copy assigns it) changes nothing.
    material.positionNode = null;
    expect(material.positionNode).toBe(node);
  });
});
