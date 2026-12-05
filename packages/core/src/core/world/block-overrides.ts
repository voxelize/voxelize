import type { Block } from "./block";

/**
 * A change one world makes to a block of the server's registry, for itself
 * alone (`World::set_block_overrides` on the server, `BlockOverride`): ice a
 * player can see into, a joined glass wall that draws its panes, stained
 * glass that colours torchlight. The server meshes and lights that world
 * with the changed blocks and its INIT carries the list (`blockOverrides`);
 * the client applies the same list to its copy of the registry before its
 * materials and its mesh and light workers read a block, so a local remesh
 * agrees with the server's mesh. A field left out keeps the block's value.
 */
export type BlockOverride = {
  /** The block's registry name (any case). */
  name: string;
  isSeeThrough?: boolean;
  isOpaque?: boolean;
  /** px, py, pz, nx, ny, nz. */
  isTransparent?: [boolean, boolean, boolean, boolean, boolean, boolean];
  transparentStandalone?: boolean;
  lightAttenuation?: number;
  /** Torch-light levels taken off red, green and blue on entering. */
  lightFilter?: [number, number, number];
  occludesFluid?: boolean;
  /** Faces lit continuously, averaged at each corner (`smooth_light`). */
  smoothLight?: boolean;
  /** For a connected block: whether a joined face's clear interior is left undrawn. */
  connectedClearInterior?: boolean;
  /**
   * For a connected block with a clear interior: a clear texel `[u, v]` of
   * its texture; the joined faces' clear inside draws as quads sampling only
   * it (a surface for the glass shading, no repeated glints).
   */
  connectedClearTexel?: [number, number];
};

/** INIT key the server writes a world's overrides under. */
export const BLOCK_OVERRIDES_INIT_KEY = "blockOverrides";

/** The overrides an INIT carries, or none; anything malformed is dropped. */
export function readBlockOverrides(value: unknown): BlockOverride[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is BlockOverride =>
      !!entry &&
      typeof entry === "object" &&
      typeof (entry as { name?: unknown }).name === "string",
  );
}

/** A canonical text of a list, to compare two lists by content. */
export function blockOverridesKey(overrides: readonly BlockOverride[]): string {
  const fields = (entry: BlockOverride) =>
    Object.keys(entry)
      .sort()
      .map((key) => [
        key,
        key === "name"
          ? entry.name.toLowerCase()
          : (entry as Record<string, unknown>)[key],
      ]);
  return JSON.stringify(
    [...overrides]
      .map(fields)
      .sort((a, b) => String(a[0]?.[1]).localeCompare(String(b[0]?.[1]))),
  );
}

/**
 * The block an override makes of `block`: a copy (the registry's own
 * objects may be shared with a preloaded or cached registry, which must not
 * change), with the override's fields written over it.
 */
export function overriddenBlock(block: Block, entry: BlockOverride): Block {
  const next = { ...block } as Block & {
    connected?: { clearInterior?: boolean } | null;
  };
  if (entry.isSeeThrough !== undefined) next.isSeeThrough = entry.isSeeThrough;
  if (entry.isOpaque !== undefined) next.isOpaque = entry.isOpaque;
  if (entry.isTransparent !== undefined) {
    next.isTransparent = [...entry.isTransparent] as Block["isTransparent"];
  }
  if (entry.transparentStandalone !== undefined) {
    next.transparentStandalone = entry.transparentStandalone;
  }
  if (entry.lightAttenuation !== undefined) {
    next.lightAttenuation = entry.lightAttenuation;
  }
  if (entry.lightFilter !== undefined) {
    next.lightFilter = [...entry.lightFilter] as [number, number, number];
  }
  if (entry.occludesFluid !== undefined) {
    (next as { occludesFluid?: boolean }).occludesFluid = entry.occludesFluid;
  }
  if (entry.smoothLight !== undefined) {
    (next as { smoothLight?: boolean }).smoothLight = entry.smoothLight;
  }
  const connected = (block as { connected?: { clearInterior?: boolean } | null })
    .connected;
  if (entry.connectedClearInterior !== undefined && connected) {
    next.connected = { ...connected, clearInterior: entry.connectedClearInterior };
  }
  if (entry.connectedClearTexel !== undefined && connected) {
    next.connected = {
      ...(next.connected ?? connected),
      clearTexel: [...entry.connectedClearTexel],
    } as typeof connected;
  }
  return next;
}

/**
 * Applies `overrides` to a registry's maps in place of the named blocks
 * (each replaced by its overridden copy under its id and its name). Returns
 * the ids it changed; a name the registry does not hold is reported, not
 * thrown, so one stale entry does not stop a world from loading.
 */
export function applyBlockOverrides(
  registry: {
    blocksByName: Map<string, Block>;
    blocksById: Map<number, Block>;
  },
  overrides: readonly BlockOverride[],
): { changed: number[]; unknown: string[] } {
  const changed: number[] = [];
  const unknown: string[] = [];
  for (const entry of overrides) {
    const key = entry.name.toLowerCase();
    const block = registry.blocksByName.get(key);
    if (!block) {
      unknown.push(entry.name);
      continue;
    }
    const next = overriddenBlock(block, entry);
    registry.blocksByName.set(key, next);
    registry.blocksById.set(next.id, next);
    changed.push(next.id);
  }
  return { changed, unknown };
}
