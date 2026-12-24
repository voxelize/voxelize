import { SIGHT_CELL, type SightGrid } from "./sight-walk";

/**
 * Open cells laid round the loaded chunks, in blocks: what stands at their
 * edge is drawn up to a cell past them, and is seen there or is not.
 */
const RIM = SIGHT_CELL;

/**
 * What is solid in the loaded chunks, section by section, as the one grid a
 * {@link SightWalk} reads. Kept by the sight worker and fed only with what
 * changed since its last job.
 */
export class SightStore {
  /** Per chunk, a column of `height / 32` words for each x and z. */
  private readonly chunks = new Map<
    string,
    { cx: number; cz: number; columns: Uint32Array }
  >();
  private grid: SightGrid | null = null;
  private isLaidOut = false;

  constructor(
    private readonly chunkSize: number,
    private readonly height: number,
    private readonly levels: number,
  ) {}

  /** A section's solids as the mesher reports them, or null for none. */
  setSection(
    cx: number,
    cz: number,
    level: number,
    solids: Uint32Array | null,
  ) {
    const name = `${cx}|${cz}`;
    const words = this.height >> 5;
    let chunk = this.chunks.get(name);
    if (!chunk) {
      chunk = {
        cx,
        cz,
        columns: new Uint32Array(this.chunkSize ** 2 * words),
      };
      this.chunks.set(name, chunk);
      if (!this.isWithinGrid(cx, cz)) this.isLaidOut = false;
    }
    const rows = this.height / this.levels;
    const from = rows * level;
    const sectionWords = Math.ceil(rows / 32);
    for (let column = 0; column < this.chunkSize ** 2; column++) {
      for (let word = 0; word < sectionWords; word++) {
        const at = column * words + ((from + word * 32) >> 5);
        const bits = solids ? solids[column * sectionWords + word] : 0;
        // Sections less than a word tall share one.
        const mask = rows >= 32 ? 0xffffffff : ((1 << rows) - 1) << (from & 31);
        chunk.columns[at] =
          (chunk.columns[at] & ~mask) | ((bits << (from & 31)) & mask);
      }
    }
    if (this.isLaidOut) this.copyIntoGrid(chunk);
  }

  removeChunk(cx: number, cz: number) {
    if (this.chunks.delete(`${cx}|${cz}`)) this.isLaidOut = false;
  }

  /** The grid over every chunk held and a rim round them, or null without
   * one. */
  layOut(): SightGrid | null {
    if (this.isLaidOut) return this.grid;
    if (this.chunks.size === 0) return (this.grid = null);
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const { cx, cz } of this.chunks.values()) {
      minX = Math.min(minX, cx);
      maxX = Math.max(maxX, cx);
      minZ = Math.min(minZ, cz);
      maxZ = Math.max(maxZ, cz);
    }
    const width = (maxX - minX + 1) * this.chunkSize + 2 * RIM;
    const depth = (maxZ - minZ + 1) * this.chunkSize + 2 * RIM;
    this.grid = {
      originX: minX * this.chunkSize - RIM,
      originZ: minZ * this.chunkSize - RIM,
      width,
      height: this.height,
      depth,
      solids: new Uint32Array(width * depth * (this.height >> 5)),
    };
    for (const chunk of this.chunks.values()) this.copyIntoGrid(chunk);
    this.isLaidOut = true;
    return this.grid;
  }

  private isWithinGrid(cx: number, cz: number) {
    const { grid, chunkSize } = this;
    if (!grid) return false;
    const x = cx * chunkSize - grid.originX;
    const z = cz * chunkSize - grid.originZ;
    return (
      x >= 0 &&
      z >= 0 &&
      x + chunkSize <= grid.width &&
      z + chunkSize <= grid.depth
    );
  }

  private copyIntoGrid(chunk: {
    cx: number;
    cz: number;
    columns: Uint32Array;
  }) {
    const grid = this.grid as SightGrid;
    const words = this.height >> 5;
    const row = this.chunkSize * words;
    const x = chunk.cx * this.chunkSize - grid.originX;
    const z = chunk.cz * this.chunkSize - grid.originZ;
    for (let dx = 0; dx < this.chunkSize; dx++) {
      grid.solids.set(
        chunk.columns.subarray(dx * row, (dx + 1) * row),
        ((x + dx) * grid.depth + z) * words,
      );
    }
  }
}
