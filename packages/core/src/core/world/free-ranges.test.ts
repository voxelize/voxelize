import { describe, expect, it } from "vitest";

import { FreeRanges } from "./free-ranges";

describe("FreeRanges", () => {
  it("has nothing to take until something is given back", () => {
    const free = new FreeRanges();
    expect(free.take(256)).toBe(-1);
    expect(free.total).toBe(0);
    expect(free.count).toBe(0);
  });

  it("carves a request from the start of a larger stretch and keeps the rest", () => {
    const free = new FreeRanges();
    free.give(1024, 1024);
    expect(free.take(256)).toBe(1024);
    expect(free.total).toBe(768);
    expect(free.take(768)).toBe(1280);
    expect(free.total).toBe(0);
    expect(free.take(256)).toBe(-1);
  });

  it("takes from the smallest stretch that holds the request", () => {
    const free = new FreeRanges();
    free.give(0, 2048);
    free.give(4096, 512);
    free.give(8192, 1024);
    expect(free.take(768)).toBe(8192);
    expect(free.take(512)).toBe(4096);
    // What is left of the 1024 serves a small request before the 2048.
    expect(free.take(256)).toBe(8960);
    expect(free.take(256)).toBe(0);
  });

  it("merges a stretch with the free stretches on both sides of it", () => {
    const free = new FreeRanges();
    free.give(0, 256);
    free.give(512, 256);
    expect(free.count).toBe(2);
    // No stretch holds 768 until the middle comes back.
    expect(free.take(768)).toBe(-1);
    free.give(256, 256);
    expect(free.count).toBe(1);
    expect(free.total).toBe(768);
    expect(free.take(768)).toBe(0);
    expect(free.count).toBe(0);
  });

  it("serves sizes that never left: small slots freed side by side become a large one", () => {
    const free = new FreeRanges();
    for (let start = 0; start < 256 * 16; start += 256) free.give(start, 256);
    expect(free.count).toBe(1);
    expect(free.take(256 * 10)).toBe(0);
    expect(free.take(256 * 6)).toBe(256 * 10);
    expect(free.total).toBe(0);
  });

  it("gives up the stretch at an arena's end, whole", () => {
    const free = new FreeRanges();
    free.give(512, 256);
    free.give(1024, 512);
    expect(free.takeEndingAt(2048)).toBe(-1);
    expect(free.takeEndingAt(1536)).toBe(1024);
    expect(free.total).toBe(256);
    expect(free.takeEndingAt(1024)).toBe(-1);
    expect(free.takeEndingAt(768)).toBe(512);
    expect(free.count).toBe(0);
  });

  it("stays consistent over a long shuffle of takes and gives", () => {
    const free = new FreeRanges();
    const arena = 256 * 400;
    free.give(0, arena);
    const held: { start: number; size: number }[] = [];
    let seed = 12345;
    const random = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const owner = new Int32Array(arena / 256).fill(-1);
    for (let step = 0; step < 4000; step++) {
      if (held.length > 0 && random() < 0.48) {
        const [slot] = held.splice(Math.floor(random() * held.length), 1);
        owner.fill(-1, slot.start / 256, (slot.start + slot.size) / 256);
        free.give(slot.start, slot.size);
      } else {
        const size = 256 * (1 + Math.floor(random() * 12));
        const start = free.take(size);
        if (start < 0) continue;
        // Never over a stretch still held.
        for (let unit = start / 256; unit < (start + size) / 256; unit++) {
          expect(owner[unit]).toBe(-1);
          owner[unit] = step;
        }
        held.push({ start, size });
      }
      const heldUnits = held.reduce((sum, slot) => sum + slot.size, 0);
      expect(free.total).toBe(arena - heldUnits);
    }
    for (const slot of held) free.give(slot.start, slot.size);
    expect(free.count).toBe(1);
    expect(free.take(arena)).toBe(0);
  });
});
