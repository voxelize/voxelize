import { SIGHT_CELL, sightCellWords } from "./sight-walk";
import type { SightChange, SightJob, SightReply } from "./workers/sight-worker";

/**
 * How far past the block the eye is in an answer still holds, in blocks. The
 * eye takes this long to leave it after crossing into the next block, which
 * is the time the next answer has to arrive in.
 */
const MARGIN = 0.25;
const HALF = 0.5 + MARGIN;

/** Answers kept, by the block they are for: a few rooms' worth of steps. */
const ANSWERS_KEPT = 128;

/** Jobs ask for blocks this many ahead of a moving eye. */
const BLOCKS_AHEAD = 3;

/** Slower than this, in blocks a second, an eye is standing. */
const STANDING = 0.5;

/**
 * An eye that has stood for `STOOD_MS` is looked out of once more, from no
 * further than `CLOSE` blocks round it: from there up to a third less is in
 * sight than from anywhere in its block.
 */
const CLOSE = 0.2;
const STOOD_MS = 250;
const CLOSE_KEY = "close";

/**
 * A walk answers nothing past this many visits (some 40 ms of a fast core):
 * a view that open hides little.
 */
const MAX_VISITS = 700_000;

/** What a section's mesh says about lines of sight; both arrays as the
 * mesher packs them (`SectionSight` in `crates/mesher`). */
export type SectionSight = {
  /** A bit per block that shuts out what is behind it; empty for none. */
  solids: Uint32Array;
  /** A bit per cell of four blocks its shapes lie in; empty if not known. */
  footprint: Uint32Array;
};

/** What an all-air section says. */
export const OPEN_SIGHT: SectionSight = {
  solids: new Uint32Array(0),
  footprint: new Uint32Array(0),
};

type Point = { x: number; y: number; z: number };

/** What the worker is asked, and what its answer is kept by. */
type Question = { key: string; centre: [number, number, number]; half: number };

type Answer = {
  key: string;
  /** The middle of the cube it was walked out of. */
  centre: [number, number, number];
  /** Null where the walk had none: everything counts as in sight. */
  cells: Uint32Array | null;
  originX: number;
  originZ: number;
  width: number;
  height: number;
  depth: number;
  /** Walls were added since: still right, but shows more than it must. */
  isLoose: boolean;
  /** Chunks that left since, as `cx|cz`: it has the walls they had. */
  gone: Set<string>;
};

type Section = {
  /** What the worker is told is solid. */
  solids: Uint32Array | null;
  /** What becomes solid later, and when. */
  next: { solids: Uint32Array; at: number } | null;
};

export type SightFieldOptions = {
  chunkSize: number;
  maxHeight: number;
  subChunks: number;
  /**
   * Milliseconds a new wall is ignored for, while what was built is still
   * appearing on screen.
   */
  settleMs: number;
  /** Runs one job on the worker; null when the worker was lost. */
  ask: (job: SightJob) => Promise<SightReply | null>;
};

/**
 * Which parts of the world can be seen from where the eye is.
 *
 * It holds what every loaded section reports as solid and has a worker walk
 * the lines of sight ({@link SightWalk}) out of the block the eye is in,
 * which leaves out what is behind walls, floors and corners, whichever way
 * the camera turns. Answers are kept by block; an eye that stands still is
 * looked out of once more, from closer. Without an answer for where the eye
 * is, everything counts as in sight, so nothing is ever missing: at worst a
 * little too much is drawn for a moment.
 */
export class SightField {
  private readonly sections = new Map<string, Section>();
  private readonly settling = new Set<string>();
  private changes: SightChange[] = [];
  private readonly answers = new Map<string, Answer>();
  private current: Answer | null = null;
  private order = 0;
  private isAsking = false;
  /** Something opened since the worker was asked: its answer may miss it. */
  private hasOpenedSince = false;
  /** Chunks that left since the worker was asked, as `cx|cz`. */
  private goneSince = new Set<string>();
  private now = 0;
  private restUntil = 0;
  private lastEye: (Point & { at: number }) | null = null;
  private readonly velocity = { x: 0, y: 0, z: 0 };
  /** Since when the eye has been standing, or null while it moves. */
  private stoodSince: number | null = null;
  /** Counts the changes of what is in sight, for whoever keeps a result. */
  revision = 0;
  readonly stats = { asked: 0, found: 0, dropped: 0, lastMs: 0 };

  constructor(private readonly options: SightFieldOptions) {}

  /**
   * What a section reports as solid once its mesh is on screen; null for
   * nothing, or for not known. An opening counts at once, a new wall after
   * `settleMs`.
   */
  setSolids(
    cx: number,
    cz: number,
    level: number,
    solids: Uint32Array | null,
    now: number,
  ) {
    this.forgetWallsFromBefore(cx, cz);
    const name = `${cx}|${cz}|${level}`;
    const wanted = solids && solids.length > 0 ? solids : null;
    let section = this.sections.get(name);
    if (!section) {
      if (!wanted) return;
      section = { solids: null, next: null };
      this.sections.set(name, section);
    }
    const before = section.solids;
    // Of what counted as solid, only what still is.
    let isClosed = wanted !== null && !before;
    if (before) {
      const kept = new Uint32Array(before.length);
      let isOpened = false;
      for (let n = 0; n < before.length; n++) {
        const bits = wanted ? wanted[n] : 0;
        kept[n] = before[n] & bits;
        if (kept[n] !== before[n]) isOpened = true;
        if (kept[n] !== bits) isClosed = true;
      }
      if (isOpened) {
        this.hasOpenedSince = true;
        this.dropAnswersThatSaw(cx, cz, level, before, kept);
        section.solids = kept;
        this.tell(cx, cz, level, kept);
      }
    }
    if (isClosed && wanted) {
      section.next = { solids: wanted, at: now + this.options.settleMs };
      this.settling.add(name);
    } else {
      section.next = null;
      this.settling.delete(name);
    }
  }

  /**
   * A chunk that is no longer loaded. The answers stay: what it hid is
   * further out than the chunk itself. They go when it comes back, because
   * it may come back with other blocks.
   */
  removeChunk(cx: number, cz: number) {
    let isHeld = false;
    let hadWalls = false;
    for (let level = 0; level < this.options.subChunks; level++) {
      const name = `${cx}|${cz}|${level}`;
      const section = this.sections.get(name);
      if (!section) continue;
      isHeld = true;
      if (section.solids) hadWalls = true;
      this.sections.delete(name);
      this.settling.delete(name);
    }
    if (isHeld) this.changes.push({ cx, cz, isRemoved: true });
    if (!hadWalls) return;
    const chunk = `${cx}|${cz}`;
    this.goneSince.add(chunk);
    for (const answer of this.answers.values()) answer.gone.add(chunk);
  }

  private forgetWallsFromBefore(cx: number, cz: number) {
    const chunk = `${cx}|${cz}`;
    if (this.goneSince.has(chunk)) this.hasOpenedSince = true;
    for (const [key, answer] of this.answers) {
      if (answer.gone.has(chunk)) this.drop(key, answer);
    }
  }

  private drop(key: string, answer: Answer) {
    this.answers.delete(key);
    if (answer === this.current) this.take(null);
    this.stats.dropped++;
  }

  /**
   * Once a frame, with where the camera is and the box its near plane lies
   * in (`nearPlaneBox`): takes the answer that covers the eye and asks for
   * the ones that will be needed next. A camera whose near plane is in a
   * solid block looks through it, so everything is in sight then.
   */
  update(eye: Point, now: number, near?: { min: Point; max: Point }) {
    this.now = now;
    this.settle(now);
    this.measureSpeed(eye, now);
    const answer = this.answerFor(eye);
    this.take(near && this.isAnySolidIn(near.min, near.max) ? null : answer);
    if (this.isAsking) return;
    // The worker rests as long as it worked, so that it never fills a core,
    // but not while the eye is somewhere nothing is known about.
    if (answer && now < this.restUntil) return;
    const next = this.nextToAsk(eye);
    if (next) void this.ask(next);
  }

  /** Counts everything as in sight until the next {@link update}. */
  pause() {
    this.take(null);
  }

  private take(answer: Answer | null) {
    if (answer === this.current) return;
    this.current = answer;
    this.revision++;
  }

  private isAnySolidIn(min: Point, max: Point) {
    for (let x = Math.floor(min.x); x <= Math.floor(max.x); x++) {
      for (let y = Math.floor(min.y); y <= Math.floor(max.y); y++) {
        for (let z = Math.floor(min.z); z <= Math.floor(max.z); z++) {
          if (this.isSolidAt(x, y, z)) return true;
        }
      }
    }
    return false;
  }

  private isSolidAt(x: number, y: number, z: number): boolean {
    const { chunkSize, maxHeight, subChunks } = this.options;
    const rows = maxHeight / subChunks;
    const cx = Math.floor(x / chunkSize);
    const cz = Math.floor(z / chunkSize);
    const level = Math.floor(y / rows);
    const solids = this.sections.get(`${cx}|${cz}|${level}`)?.solids;
    if (!solids) return false;
    const words = Math.ceil(rows / 32);
    const row = y - level * rows;
    const column = (x - cx * chunkSize) * chunkSize + z - cz * chunkSize;
    return ((solids[column * words + (row >> 5)] >>> (row & 31)) & 1) === 1;
  }

  /** Whether an answer covers the eye: without one everything is in sight. */
  get hasAnswer(): boolean {
    return this.current?.cells != null;
  }

  /**
   * Whether any part of a box, in world blocks, can be seen from where the
   * eye is, whichever way it looks. True where that is not known.
   */
  isBoxInSight(
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
  ): boolean {
    const answer = this.current;
    const cells = answer?.cells;
    if (!answer || !cells) return true;
    const x0 = Math.floor((minX - answer.originX) / SIGHT_CELL);
    const x1 = Math.floor((maxX - answer.originX) / SIGHT_CELL);
    const z0 = Math.floor((minZ - answer.originZ) / SIGHT_CELL);
    const z1 = Math.floor((maxZ - answer.originZ) / SIGHT_CELL);
    const y0 = Math.floor(minY / SIGHT_CELL);
    const y1 = Math.floor(maxY / SIGHT_CELL);
    const wide = answer.width / SIGHT_CELL;
    const high = answer.height / SIGHT_CELL;
    const deep = answer.depth / SIGHT_CELL;
    // Outside the loaded world nothing is known.
    if (x0 < 0 || y0 < 0 || z0 < 0 || x1 >= wide || y1 >= high || z1 >= deep) {
      return true;
    }
    const words = sightCellWords(answer.height);
    for (let x = x0; x <= x1; x++) {
      for (let z = z0; z <= z1; z++) {
        const column = (x * deep + z) * words;
        for (let word = y0 >> 5; word <= y1 >> 5; word++) {
          const from = Math.max(y0 - word * 32, 0);
          const to = Math.min(y1 - word * 32, 31);
          const mask = (0xffffffff >>> (31 - to + from)) << from;
          if ((cells[column + word] & mask) !== 0) return true;
        }
      }
    }
    return false;
  }

  /**
   * {@link isBoxInSight} for a section, by the cells its shapes lie in
   * (`footprint`, as its mesh reports them: a cell more than the section on
   * every side). True where it reported none.
   */
  isSectionInSight(
    cx: number,
    cz: number,
    level: number,
    footprint: Uint32Array | null | undefined,
  ): boolean {
    const answer = this.current;
    const cells = answer?.cells;
    if (!answer || !cells || !footprint?.length) return true;
    const { chunkSize, maxHeight, subChunks } = this.options;
    const across = chunkSize / SIGHT_CELL + 2;
    const rows = maxHeight / subChunks / SIGHT_CELL;
    const firstX = (cx * chunkSize - answer.originX) / SIGHT_CELL - 1;
    const firstZ = (cz * chunkSize - answer.originZ) / SIGHT_CELL - 1;
    const firstY = level * rows - 1;
    const wide = answer.width / SIGHT_CELL;
    const high = answer.height / SIGHT_CELL;
    const deep = answer.depth / SIGHT_CELL;
    const words = sightCellWords(answer.height);
    const ownWords = Math.ceil((rows + 2) / 32);
    for (let dx = 0; dx < across; dx++) {
      for (let dz = 0; dz < across; dz++) {
        for (let word = 0; word < ownWords; word++) {
          let own = footprint[(dx * across + dz) * ownWords + word];
          if (own === 0) continue;
          const x = firstX + dx;
          const z = firstZ + dz;
          // A shape past everything that is loaded.
          if (x < 0 || z < 0 || x >= wide || z >= deep) return true;
          let from = firstY + word * 32;
          // What pokes out under the world's floor or over its top goes by
          // the cell it comes out of: every block on the floor does.
          if (from < 0) {
            own = (own >>> -from) | (own & ((1 << -from) - 1) ? 1 : 0);
            from = 0;
          }
          const room = high - from;
          if (room < 32 && own >>> Math.max(room, 0) !== 0) {
            if (room <= 0) {
              own = 1;
              from = high - 1;
            } else {
              own = (own & ((1 << room) - 1)) | (1 << (room - 1));
            }
          }
          const column = (x * deep + z) * words;
          // The answer's 32 cells from `from` up, which can lie across two
          // of its words.
          const at = from >> 5;
          const shift = from & 31;
          const low = cells[column + at] >>> shift;
          const next =
            shift > 0 && at + 1 < words
              ? cells[column + at + 1] << (32 - shift)
              : 0;
          if ((own & (low | next)) !== 0) return true;
        }
      }
    }
    return false;
  }

  clear() {
    this.sections.clear();
    this.settling.clear();
    this.answers.clear();
    this.changes = [];
    this.current = null;
    this.order = 0;
    this.restUntil = 0;
    this.lastEye = null;
    this.stoodSince = null;
    this.revision++;
  }

  private tell(
    cx: number,
    cz: number,
    level: number,
    solids: Uint32Array | null,
  ) {
    this.changes.push({ cx, cz, level, solids });
  }

  /** Walls that have stood long enough to be on screen count from now on. */
  private settle(now: number) {
    if (this.settling.size === 0) return;
    let isAny = false;
    for (const name of this.settling) {
      const section = this.sections.get(name);
      if (!section?.next) {
        this.settling.delete(name);
        continue;
      }
      if (now < section.next.at) continue;
      const [cx, cz, level] = name.split("|").map(Number);
      section.solids = section.next.solids;
      section.next = null;
      this.settling.delete(name);
      this.tell(cx, cz, level, section.solids);
      isAny = true;
    }
    if (isAny)
      for (const answer of this.answers.values()) answer.isLoose = true;
  }

  /** Answers that looked at a cell with a block that is no longer solid. */
  private dropAnswersThatSaw(
    cx: number,
    cz: number,
    level: number,
    before: Uint32Array,
    after: Uint32Array,
  ) {
    if (this.answers.size === 0) return;
    const { chunkSize, maxHeight, subChunks } = this.options;
    const rows = maxHeight / subChunks;
    const words = Math.ceil(rows / 32);
    const opened = new Set<number>();
    for (let n = 0; n < before.length; n++) {
      let gone = before[n] & ~after[n];
      if (gone === 0) continue;
      const column = Math.floor(n / words);
      const x = cx * chunkSize + Math.floor(column / chunkSize);
      const z = cz * chunkSize + (column % chunkSize);
      while (gone !== 0) {
        const bit = 31 - Math.clz32(gone & -gone);
        gone &= gone - 1;
        const y = level * rows + (n % words) * 32 + bit;
        // One number per cell: the section's own cells are few.
        opened.add(
          (Math.floor(x / SIGHT_CELL) -
            Math.floor((cx * chunkSize) / SIGHT_CELL)) *
            0x1000000 +
            (Math.floor(z / SIGHT_CELL) -
              Math.floor((cz * chunkSize) / SIGHT_CELL)) *
              0x10000 +
            Math.floor(y / SIGHT_CELL),
        );
      }
    }
    for (const [key, answer] of this.answers) {
      if (!answer.cells) continue;
      const words4 = sightCellWords(answer.height);
      const deep = answer.depth / SIGHT_CELL;
      for (const cell of opened) {
        const x =
          (cx * chunkSize - answer.originX) / SIGHT_CELL +
          Math.floor(cell / 0x1000000);
        const z =
          (cz * chunkSize - answer.originZ) / SIGHT_CELL +
          (Math.floor(cell / 0x10000) % 0x100);
        const y = cell % 0x10000;
        // A chunk the answer never knew was open to it, so nothing opened.
        if (x < 0 || z < 0 || x >= answer.width / SIGHT_CELL || z >= deep) {
          continue;
        }
        if (
          ((answer.cells[(x * deep + z) * words4 + (y >> 5)] >>> (y & 31)) &
            1) ===
          1
        ) {
          this.drop(key, answer);
          break;
        }
      }
    }
  }

  private measureSpeed(eye: Point, now: number) {
    const last = this.lastEye;
    if (last && now > last.at) {
      const seconds = (now - last.at) / 1000;
      // A jump across the map is no speed.
      const isJump =
        Math.abs(eye.x - last.x) +
          Math.abs(eye.y - last.y) +
          Math.abs(eye.z - last.z) >
        4;
      const follow = isJump ? 1 : Math.min(1, seconds / 0.15);
      for (const axis of ["x", "y", "z"] as const) {
        const speed = isJump ? 0 : (eye[axis] - last[axis]) / seconds;
        this.velocity[axis] += (speed - this.velocity[axis]) * follow;
      }
    }
    this.lastEye = { x: eye.x, y: eye.y, z: eye.z, at: now };
    if (this.speed > STANDING) this.stoodSince = null;
    else this.stoodSince ??= now;
  }

  private get speed() {
    const { x, y, z } = this.velocity;
    return Math.hypot(x, y, z);
  }

  /** The close look, where it was taken from about here. */
  private closeAt(eye: Point): Answer | null {
    const close = this.answers.get(CLOSE_KEY);
    if (!close) return null;
    const [x, y, z] = close.centre;
    return Math.abs(eye.x - x) <= CLOSE &&
      Math.abs(eye.y - y) <= CLOSE &&
      Math.abs(eye.z - z) <= CLOSE
      ? close
      : null;
  }

  /** The kept answer that covers the eye: the close one, its own block's, or
   * one beside it whose margin still holds the eye. */
  private answerFor(eye: Point): Answer | null {
    const close = this.closeAt(eye);
    if (close?.cells) return close;
    const own = this.answers.get(keyAt(eye.x, eye.y, eye.z));
    if (own) {
      // Used last, dropped last.
      this.answers.delete(own.key);
      this.answers.set(own.key, own);
      return own;
    }
    for (let corner = 0; corner < 8; corner++) {
      const beside = this.answers.get(
        keyAt(
          eye.x + (corner & 1 ? MARGIN : -MARGIN),
          eye.y + (corner & 2 ? MARGIN : -MARGIN),
          eye.z + (corner & 4 ? MARGIN : -MARGIN),
        ),
      );
      if (beside) return beside;
    }
    return null;
  }

  /** What to ask next: about the eye's own block, then those it moves to. */
  private nextToAsk(eye: Point): Question | null {
    if (this.sections.size === 0) return null;
    const x = Math.floor(eye.x);
    const y = Math.floor(eye.y);
    const z = Math.floor(eye.z);
    if (!this.answers.has(`${x}|${y}|${z}`)) return aboutBlock(x, y, z);
    const { velocity, speed } = this;
    if (speed > STANDING) {
      for (let ahead = 0.5; ahead <= BLOCKS_AHEAD; ahead += 0.5) {
        const next = aboutBlock(
          Math.floor(eye.x + (velocity.x / speed) * ahead),
          Math.floor(eye.y + (velocity.y / speed) * ahead),
          Math.floor(eye.z + (velocity.z / speed) * ahead),
        );
        if (!this.answers.has(next.key)) return next;
      }
      return null;
    }
    if (this.answers.get(`${x}|${y}|${z}`)?.isLoose) return aboutBlock(x, y, z);
    if (this.stoodSince !== null && this.now - this.stoodSince >= STOOD_MS) {
      const close = this.closeAt(eye);
      if (!close || close.isLoose) {
        return { key: CLOSE_KEY, centre: [eye.x, eye.y, eye.z], half: CLOSE };
      }
    }
    // Standing: the first step to any side.
    for (const [dx, dz] of SIDES) {
      if (!this.answers.has(`${x + dx}|${y}|${z + dz}`)) {
        return aboutBlock(x + dx, y, z + dz);
      }
    }
    return null;
  }

  private async ask({ key, centre, half }: Question) {
    const { chunkSize, maxHeight, subChunks } = this.options;
    const isFirst = this.order === 0;
    const changes = isFirst ? this.everySection() : this.changes;
    this.changes = [];
    this.isAsking = true;
    this.hasOpenedSince = false;
    this.goneSince = new Set();
    this.stats.asked++;
    const order = this.order++;
    let reply: SightReply | null = null;
    try {
      reply = await this.options.ask({
        chunkSize,
        maxHeight,
        subChunks,
        order,
        changes,
        centre,
        half,
        maxVisits: MAX_VISITS,
      });
    } finally {
      this.isAsking = false;
    }
    // Cleared for another world while the worker walked this one.
    if (this.order <= order) return;
    if (!reply || reply.isBehind) {
      this.order = 0;
      return;
    }
    this.stats.lastMs = reply.ms;
    this.restUntil = this.now + Math.min(reply.ms, 100);
    const answer: Answer = {
      key,
      centre,
      cells: reply.cells,
      originX: reply.originX,
      originZ: reply.originZ,
      width: reply.width,
      height: reply.height,
      depth: reply.depth,
      isLoose: this.changes.some((change) => !("isRemoved" in change)),
      gone: this.goneSince,
    };
    // Whatever opened while it walked is not in it; what closed only leaves
    // it showing more than it must.
    if (this.hasOpenedSince) return;
    this.answers.delete(key);
    this.answers.set(key, answer);
    this.stats.found++;
    if (this.answers.size > ANSWERS_KEPT) {
      const oldest = this.answers.keys().next().value as string;
      this.answers.delete(oldest);
    }
  }

  private everySection(): SightChange[] {
    const all: SightChange[] = [];
    for (const [name, { solids }] of this.sections) {
      if (!solids) continue;
      const [cx, cz, level] = name.split("|").map(Number);
      all.push({ cx, cz, level, solids });
    }
    return all;
  }
}

const SIDES = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
] as const;

/** From anywhere in a block, and a little past it. */
function aboutBlock(x: number, y: number, z: number): Question {
  return {
    key: `${x}|${y}|${z}`,
    centre: [x + 0.5, y + 0.5, z + 0.5],
    half: HALF,
  };
}

function keyAt(x: number, y: number, z: number) {
  return `${Math.floor(x)}|${Math.floor(y)}|${Math.floor(z)}`;
}
