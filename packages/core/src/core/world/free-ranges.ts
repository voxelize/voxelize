/**
 * The free stretches of a linear arena, in whole units (a GPU terrain
 * bucket's vertices, in slot steps).
 *
 * A stretch given back merges with the free stretches on either side of
 * it, and a request is carved from the start of the smallest stretch that
 * holds it. Room freed at one size therefore serves every other size:
 * kept as whole slots that only a section of the same size could take
 * again, a traveller's bucket left a third of itself free and still grew,
 * because the sections arriving were never the size of the ones that left.
 */
export class FreeRanges {
  /** Each free stretch's size, by its start. */
  private readonly sizeAt = new Map<number, number>();
  /** Each free stretch's start, by the unit just past its end. */
  private readonly startEndingAt = new Map<number, number>();
  /** The starts of the free stretches of each size. */
  private readonly startsOfSize = new Map<number, Set<number>>();
  /** The sizes that have a free stretch, ascending. */
  private readonly sizes: number[] = [];
  private freeUnits = 0;

  /** Units free in all. */
  get total() {
    return this.freeUnits;
  }

  /** Free stretches held. */
  get count() {
    return this.sizeAt.size;
  }

  /**
   * The start of `size` units taken from the smallest free stretch that
   * holds them (the rest of it stays free), or -1 when none does.
   */
  take(size: number): number {
    const at = this.firstSizeAtLeast(size);
    if (at === this.sizes.length) return -1;
    const found = this.sizes[at];
    const start = this.startsOfSize.get(found)!.values().next().value as number;
    this.remove(start, found);
    if (found > size) this.add(start + size, found - size);
    return start;
  }

  /** Frees `[start, start + size)`, merged with its free neighbours. */
  give(start: number, size: number) {
    let mergedStart = start;
    let mergedSize = size;
    const before = this.startEndingAt.get(start);
    if (before !== undefined) {
      const beforeSize = this.sizeAt.get(before)!;
      this.remove(before, beforeSize);
      mergedStart = before;
      mergedSize += beforeSize;
    }
    const afterSize = this.sizeAt.get(start + size);
    if (afterSize !== undefined) {
      this.remove(start + size, afterSize);
      mergedSize += afterSize;
    }
    this.add(mergedStart, mergedSize);
  }

  /**
   * Takes the free stretch that ends at `end`, whole, and returns its
   * start, or -1 when what lies before `end` is in use: how an arena pulls
   * its end back over room freed there.
   */
  takeEndingAt(end: number): number {
    const start = this.startEndingAt.get(end);
    if (start === undefined) return -1;
    this.remove(start, this.sizeAt.get(start)!);
    return start;
  }

  clear() {
    this.sizeAt.clear();
    this.startEndingAt.clear();
    this.startsOfSize.clear();
    this.sizes.length = 0;
    this.freeUnits = 0;
  }

  private add(start: number, size: number) {
    this.sizeAt.set(start, size);
    this.startEndingAt.set(start + size, start);
    let starts = this.startsOfSize.get(size);
    if (!starts) {
      starts = new Set();
      this.startsOfSize.set(size, starts);
      this.sizes.splice(this.firstSizeAtLeast(size), 0, size);
    }
    starts.add(start);
    this.freeUnits += size;
  }

  private remove(start: number, size: number) {
    this.sizeAt.delete(start);
    this.startEndingAt.delete(start + size);
    const starts = this.startsOfSize.get(size)!;
    starts.delete(start);
    if (starts.size === 0) {
      this.startsOfSize.delete(size);
      this.sizes.splice(this.firstSizeAtLeast(size), 1);
    }
    this.freeUnits -= size;
  }

  /** Index of the first held size at or above `size` (the count when none). */
  private firstSizeAtLeast(size: number): number {
    let low = 0;
    let high = this.sizes.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.sizes[middle] < size) low = middle + 1;
      else high = middle;
    }
    return low;
  }
}
