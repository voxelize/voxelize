import { ChunkSharedPool } from "../../libs/chunk-shared-pool";

import { type Block } from "./block";
import {
  isMainThreadSortedBlock,
  type TransparencyFlags,
} from "./vertex-quantization";

type PlainAABB = {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
};

export class Registry {
  public blocksByName: Map<string, Block> = new Map();

  public blocksById: Map<number, Block> = new Map();

  public nameMap: Map<string, number> = new Map();

  public idMap: Map<number, string> = new Map();

  /**
   * @hidden
   */
  constructor() {
    // DO NOTHING
  }

  /**
   * The whole registry as one JSON string, blocks written once, by id
   * (`blocksByName` is rebuilt from `nameMap`): a dump for tools and benches,
   * read back by {@link Registry.deserialize}. The workers of a page take
   * {@link Registry.encodeForMeshing} and {@link Registry.serializeForLight}.
   */
  serialize(): string {
    return this.serializeBlocks(plainBlock);
  }

  /**
   * The registry as the light workers read it, for
   * {@link Registry.deserialize}: every block without its faces and boxes,
   * and of its patterns only the parts that shine, since light passes over
   * all others. What is left is a small part of a registry of modelled
   * blocks, and each light worker holds its own copy for good.
   */
  serializeForLight(): string {
    return this.serializeBlocks(litBlock);
  }

  /** The registry as the mesh workers read it (see {@link MeshRegistry}). */
  encodeForMeshing(): MeshRegistry {
    return encodeMeshRegistry(this.plainBlocks());
  }

  private *plainBlocks() {
    for (const [id, block] of this.blocksById) {
      yield [id, plainBlock(block)] as const;
    }
  }

  private serializeBlocks(write: (block: Block) => object): string {
    return JSON.stringify({
      version: SERIALIZED_REGISTRY_VERSION,
      blocksById: Array.from(this.blocksById, ([id, block]) => [
        id,
        write(block),
      ]),
      nameMap: Array.from(this.nameMap.entries()),
      idMap: Array.from(this.idMap.entries()),
    });
  }

  /** Reads back what {@link Registry.serialize} wrote. */
  static deserialize(data: string): Registry {
    const parsed: SerializedRegistry = JSON.parse(data);
    if (parsed.version !== SERIALIZED_REGISTRY_VERSION) {
      throw new Error(
        `registry payload version ${String(parsed.version)} does not match ` +
          `${SERIALIZED_REGISTRY_VERSION}; the worker bundle and the main ` +
          "bundle are out of step",
      );
    }
    const registry = new Registry();
    registry.blocksById = new Map(parsed.blocksById);
    registry.nameMap = new Map(parsed.nameMap);
    registry.idMap = new Map(parsed.idMap);
    for (const [name, id] of parsed.nameMap) {
      const block = registry.blocksById.get(id);
      if (block === undefined) {
        throw new Error(
          `registry payload names block ${id} ("${name}") that it does not carry`,
        );
      }
      registry.blocksByName.set(name, block);
    }
    return registry;
  }
}

/**
 * Bumped whenever the shape `serialize` writes changes, so a worker built
 * from an older bundle fails loudly instead of meshing with half a registry.
 */
const SERIALIZED_REGISTRY_VERSION = 2;

type SerializedRegistry = {
  version: number;
  blocksById: [number, Block][];
  nameMap: [string, number][];
  idMap: [number, string][];
};

const plainBoxes = (boxes: Block["aabbs"]): PlainAABB[] =>
  boxes.map(({ minX, minY, minZ, maxX, maxY, maxZ }) => ({
    minX,
    minY,
    minZ,
    maxX,
    maxY,
    maxZ,
  }));

/** A block as JSON can carry it: its data, without what only the page uses. */
function plainBlock(block: Block) {
  /* eslint-disable @typescript-eslint/no-unused-vars */
  const {
    dynamicFn,
    aabbs,
    dynamicPatterns,
    independentFaces,
    isolatedFaces,
    ...rest
  } = block;
  /* eslint-enable @typescript-eslint/no-unused-vars */
  return {
    ...rest,
    aabbs: plainBoxes(aabbs),
    dynamicPatterns: dynamicPatterns?.map((pattern) => ({
      parts: pattern.parts.map((part) => ({
        ...part,
        aabbs: plainBoxes(part.aabbs),
      })),
    })),
  };
}

/** What light asks of a block (see {@link Registry.serializeForLight}). */
function litBlock(block: Block) {
  const shining = (block.dynamicPatterns ?? [])
    .map(({ parts }) => ({
      parts: parts
        .filter(
          (part) =>
            typeof part.redLightLevel === "number" ||
            typeof part.greenLightLevel === "number" ||
            typeof part.blueLightLevel === "number",
        )
        .map((part) => ({ ...part, faces: [], aabbs: [] })),
    }))
    .filter(({ parts }) => parts.length > 0);
  return {
    ...plainBlock({ ...block, aabbs: [], dynamicPatterns: undefined }),
    faces: [],
    stageFaces: undefined,
    tufts: undefined,
    dynamicPatterns: shining,
  };
}

/**
 * A block registry as the wasm mesher reads it (`read_registry_blocks`): the
 * UTF-8 text of JSON arrays of `[id, block]`, each of them whole.
 *
 * It travels as bytes because every mesh worker of a page needs all of it at
 * the same moment, and a page and its workers share one limit of JavaScript
 * heap (4 GB in Chrome). Parsed into script objects, a registry of 85 MB
 * took 285 MB in each worker, and eight of them starting together ran the
 * page out of memory. Bytes lie outside that heap; on a cross-origin
 * isolated page every worker reads the same ones, and the mesher copies one
 * piece at a time.
 */
export type MeshRegistry = {
  pieces: Uint8Array[];
  /**
   * The blocks whose geometry stays in float attributes, because the main
   * thread sorts it (`isMainThreadSortedBlock`).
   */
  floatBlocks: number[];
};

/** What {@link encodeMeshRegistry} itself asks of a block. */
type MeshedBlock = Omit<TransparencyFlags, "lightAttenuation"> &
  Partial<TransparencyFlags>;

/** Text a piece of a {@link MeshRegistry} gathers before the next begins. */
const MESH_REGISTRY_PIECE_LENGTH = 1 << 20;

/** Writes `blocks`, by id, for the mesh workers. */
export function encodeMeshRegistry(
  blocks: Iterable<readonly [number, MeshedBlock]>,
): MeshRegistry {
  const encoder = new TextEncoder();
  const isShared = ChunkSharedPool.isSharedArrayBufferAvailable();
  const pieces: Uint8Array[] = [];
  const floatBlocks: number[] = [];
  let texts: string[] = [];
  let length = 0;

  const closePiece = () => {
    if (texts.length === 0) return;
    const bytes = encoder.encode(`[${texts.join(",")}]`);
    if (isShared) {
      const shared = new Uint8Array(new SharedArrayBuffer(bytes.length));
      shared.set(bytes);
      pieces.push(shared);
    } else {
      pieces.push(bytes);
    }
    texts = [];
    length = 0;
  };

  for (const [id, block] of blocks) {
    const { lightAttenuation = 0 } = block;
    if (isMainThreadSortedBlock({ ...block, lightAttenuation })) {
      floatBlocks.push(id);
    }
    const text = JSON.stringify([id, block]);
    texts.push(text);
    length += text.length;
    if (length >= MESH_REGISTRY_PIECE_LENGTH) closePiece();
  }
  closePiece();

  return { pieces, floatBlocks };
}
