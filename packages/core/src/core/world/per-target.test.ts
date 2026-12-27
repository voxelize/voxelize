import { RenderTarget } from "three/webgpu";
import { describe, expect, it, vi } from "vitest";

import { PerTarget } from "./per-target";

function store() {
  const released: string[] = [];
  const kept = new PerTarget<string>((item) => released.push(item));
  return { kept, released };
}

describe("PerTarget", () => {
  it("keeps one item for each target, and one for the canvas", () => {
    const { kept, released } = store();
    const main = new RenderTarget(64, 36);
    const mirror = new RenderTarget(12, 16);
    expect(kept.set(main, "main")).toBe("main");
    kept.set(mirror, "mirror");
    kept.set(null, "canvas");
    expect(kept.get(main)).toBe("main");
    expect(kept.get(mirror)).toBe("mirror");
    expect(kept.get(null)).toBe("canvas");
    expect(kept.get(new RenderTarget(64, 36))).toBeUndefined();
    expect(released).toEqual([]);
  });

  it("lets an item go with its target, and with its target's size", () => {
    const { kept, released } = store();
    const main = new RenderTarget(64, 36);
    const mirror = new RenderTarget(12, 16);
    kept.set(main, "large");
    kept.set(mirror, "mirror");
    main.setSize(32, 18);
    expect(released).toEqual(["large"]);
    expect(kept.get(main)).toBeUndefined();
    expect(kept.get(mirror)).toBe("mirror");
    // Nothing is left to go a second time.
    main.dispose();
    expect(released).toEqual(["large"]);

    kept.set(main, "small");
    main.dispose();
    expect(released).toEqual(["large", "small"]);
    expect(kept.get(mirror)).toBe("mirror");
  });

  it("lets go of what a target had when it gets something else", () => {
    const { kept, released } = store();
    const main = new RenderTarget(64, 36);
    kept.set(main, "first");
    kept.set(main, "second");
    kept.set(null, "canvas");
    kept.set(null, "larger canvas");
    expect(released).toEqual(["first", "canvas"]);
    main.dispose();
    expect(released).toEqual(["first", "canvas", "second"]);
  });

  it("lets go of everything in the end, once", () => {
    const { kept, released } = store();
    const main = new RenderTarget(64, 36);
    const hears = vi.spyOn(main, "addEventListener");
    kept.set(main, "main");
    kept.set(new RenderTarget(12, 16), "mirror");
    kept.set(null, "canvas");
    kept.dispose();
    expect(released).toEqual(["main", "mirror", "canvas"]);
    // A target that lives on holds on to nothing of a world that is gone.
    expect(hears).toHaveBeenCalledTimes(1);
    expect(main.hasEventListener("dispose", hears.mock.calls[0][1])).toBe(
      false,
    );
    main.dispose();
    kept.dispose();
    expect(released).toHaveLength(3);
  });
});
