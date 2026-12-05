import { describe, expect, it } from "vitest";

import type { Block } from "./block";
import {
  applyBlockOverrides,
  type BlockOverride,
  blockOverridesKey,
  readBlockOverrides,
} from "./block-overrides";

const block = (id: number, name: string, props: Record<string, unknown> = {}) =>
  ({
    id,
    name,
    isOpaque: true,
    isSeeThrough: false,
    isTransparent: [false, false, false, false, false, false],
    transparentStandalone: false,
    lightAttenuation: 0,
    ...props,
  }) as unknown as Block;

const registryOf = (blocks: Block[]) => ({
  blocksByName: new Map(blocks.map((b) => [b.name.toLowerCase(), b])),
  blocksById: new Map(blocks.map((b) => [b.id, b])),
});

describe("block overrides", () => {
  it("replaces the named blocks with changed copies and leaves the originals alone", () => {
    const ice = block(6, "Ice");
    const glass = block(2, "Glass", {
      isOpaque: false,
      isSeeThrough: true,
      connected: { key: 2, frameTexels: 1, clearInterior: true },
    });
    const registry = registryOf([ice, glass]);
    const overrides: BlockOverride[] = [
      {
        name: "ice",
        isSeeThrough: true,
        isOpaque: false,
        isTransparent: [true, true, true, true, true, true],
        lightAttenuation: 1,
      },
      { name: "Glass", connectedClearInterior: false, lightFilter: [0, 6, 6] },
    ];
    const { changed, unknown } = applyBlockOverrides(registry, overrides);
    expect(changed.sort()).toEqual([2, 6]);
    expect(unknown).toEqual([]);

    const nextIce = registry.blocksById.get(6)!;
    expect(nextIce).not.toBe(ice);
    expect(registry.blocksByName.get("ice")).toBe(nextIce);
    expect(nextIce.isSeeThrough && !nextIce.isOpaque).toBe(true);
    expect(nextIce.lightAttenuation).toBe(1);
    // The registry's own object (shared with a preload or a cache) is untouched.
    expect(ice.isOpaque).toBe(true);
    expect(ice.isSeeThrough).toBe(false);

    const nextGlass = registry.blocksById.get(2)! as Block & {
      connected: { clearInterior: boolean; key: number };
    };
    expect(nextGlass.connected.clearInterior).toBe(false);
    expect(nextGlass.connected.key).toBe(2);
    expect(nextGlass.lightFilter).toEqual([0, 6, 6]);
    expect((glass as unknown as { connected: { clearInterior: boolean } }).connected.clearInterior).toBe(true);
  });

  it("reports a name the registry does not hold and changes nothing for it", () => {
    const registry = registryOf([block(1, "Stone")]);
    const { changed, unknown } = applyBlockOverrides(registry, [
      { name: "Nothing", isSeeThrough: true },
    ]);
    expect(changed).toEqual([]);
    expect(unknown).toEqual(["Nothing"]);
    expect(registry.blocksById.get(1)!.isSeeThrough).toBe(false);
  });

  it("reads the INIT's list, dropping what is malformed", () => {
    expect(readBlockOverrides(undefined)).toEqual([]);
    expect(readBlockOverrides({})).toEqual([]);
    expect(
      readBlockOverrides([{ name: "Ice", isSeeThrough: true }, 7, { nope: 1 }]),
    ).toEqual([{ name: "Ice", isSeeThrough: true }]);
  });

  it("compares two lists by content, whatever their order and the names' case", () => {
    const a: BlockOverride[] = [
      { name: "Ice", isSeeThrough: true },
      { name: "Glass", connectedClearInterior: false },
    ];
    const b: BlockOverride[] = [
      { connectedClearInterior: false, name: "glass" },
      { isSeeThrough: true, name: "ICE" },
    ];
    expect(blockOverridesKey(a)).toBe(blockOverridesKey(b));
    expect(blockOverridesKey(a)).not.toBe(
      blockOverridesKey([{ name: "Ice", isSeeThrough: false }]),
    );
    expect(blockOverridesKey([])).toBe(blockOverridesKey([]));
  });
});
