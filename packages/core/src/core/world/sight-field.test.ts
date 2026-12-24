import { describe, expect, it } from "vitest";

import { SightField } from "./sight-field";
import { SightStore } from "./sight-store";
import { SightJobs, type SightJob } from "./workers/sight-worker";

const SIZE = 16;
const HEIGHT = 64;
const LEVELS = 2;
const ROWS = HEIGHT / LEVELS;

type IsSolid = (x: number, y: number, z: number) => boolean;

/** A section's solids, packed as the mesher packs them. */
function solidsOf(cx: number, cz: number, level: number, isSolid: IsSolid) {
  const solids = new Uint32Array(SIZE * SIZE);
  for (let x = 0; x < SIZE; x++) {
    for (let z = 0; z < SIZE; z++) {
      for (let y = 0; y < ROWS; y++) {
        if (isSolid(cx * SIZE + x, level * ROWS + y, cz * SIZE + z)) {
          solids[x * SIZE + z] |= 1 << y;
        }
      }
    }
  }
  return solids;
}

/** Two rooms side by side in solid ground, three chunks by two around 0. */
function twoRooms(x: number, y: number, z: number) {
  const isInside = y >= 8 && y <= 13 && z >= 4 && z <= 11;
  return !(isInside && ((x >= -14 && x <= -2) || (x >= 4 && x <= 14)));
}

function field(settleMs = 0) {
  const jobs = new SightJobs();
  const asked: SightJob[] = [];
  let answerNow: (() => void) | null = null;
  const sight = new SightField({
    chunkSize: SIZE,
    maxHeight: HEIGHT,
    subChunks: LEVELS,
    settleMs,
    ask: (job) => {
      asked.push(structuredClone(job));
      return new Promise((resolve) => {
        answerNow = () => resolve(jobs.run(job));
      });
    },
  });
  let now = 1000;
  const frame = async (eye: [number, number, number], ms = 16) => {
    now += ms;
    sight.update({ x: eye[0], y: eye[1], z: eye[2] }, now);
    const answer = answerNow;
    answerNow = null;
    if (!answer) return;
    answer();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const load = (isSolid: IsSolid) => {
    for (let cx = -1; cx <= 1; cx++) {
      for (let cz = -1; cz <= 1; cz++) {
        for (let level = 0; level < LEVELS; level++) {
          sight.setSolids(cx, cz, level, solidsOf(cx, cz, level, isSolid), now);
        }
      }
    }
  };
  /** Frames until nothing is left to ask. */
  const rest = async (eye: [number, number, number]) => {
    for (let n = 0; n < 12; n++) {
      await frame(eye, 500);
      await new Promise((resolve) => setTimeout(resolve, 3));
    }
  };
  const sees = (x: number, y: number, z: number) =>
    sight.isBoxInSight(x + 0.1, y + 0.1, z + 0.1, x + 0.9, y + 0.9, z + 0.9);
  return { sight, asked, frame, load, rest, sees, at: () => now };
}

describe("SightField", () => {
  it("hides the next room, and shows everything until it knows", async () => {
    const { sight, frame, load, sees } = field();
    load(twoRooms);
    const eye: [number, number, number] = [-8.3, 9.3, 7.3];
    expect(sees(8, 9, 8)).toBe(true);
    await frame(eye);
    // Asked, and the answer counts from the next frame on.
    await frame(eye);
    expect(sight.hasAnswer).toBe(true);
    expect(sees(-12, 9, 5)).toBe(true);
    expect(sees(8, 9, 8)).toBe(false);
    expect(sees(8, 40, 8)).toBe(false);
    // Outside the loaded world nothing is known to be hidden.
    expect(sees(400, 9, 8)).toBe(true);
    expect(sees(8, 90, 8)).toBe(true);
  });

  it("finds a section by where its shapes are", async () => {
    const { sight, frame, load } = field();
    load(twoRooms);
    // Four cells a side and eight up, and one more all round.
    const across = SIZE / 4 + 2;
    const shapeAt = (x: number, y: number, z: number) => {
      const footprint = new Uint32Array(across * across);
      footprint[(x + 1) * across + z + 1] = 1 << (y + 1);
      return footprint;
    };
    // Not known yet, and later: a section that said nothing is always drawn.
    expect(sight.isSectionInSight(0, 0, 0, shapeAt(2, 2, 1))).toBe(true);
    const eye: [number, number, number] = [-8.5, 9.3, 7.5];
    await frame(eye);
    await frame(eye);
    expect(sight.isSectionInSight(0, 0, 0, undefined)).toBe(true);
    expect(sight.isSectionInSight(0, 0, 0, new Uint32Array(0))).toBe(true);
    // The room next door.
    expect(sight.isSectionInSight(0, 0, 0, shapeAt(2, 2, 1))).toBe(false);
    // A shape of the same section that reaches back into the eye's room.
    expect(sight.isSectionInSight(0, 0, 0, shapeAt(-1, 2, 1))).toBe(true);
    // The eye's own room, and the ground far below and above it.
    expect(sight.isSectionInSight(-1, 0, 0, shapeAt(1, 2, 1))).toBe(true);
    expect(sight.isSectionInSight(-1, 0, 0, shapeAt(1, 0, 1))).toBe(false);
    expect(sight.isSectionInSight(-1, 0, 1, shapeAt(1, 3, 1))).toBe(false);
    // The upper section's lowest shapes hang into the room from its rim.
    expect(sight.isSectionInSight(-1, 0, 1, shapeAt(1, -1, 1))).toBe(false);
    // Past the loaded chunks nothing is known.
    expect(sight.isSectionInSight(2, 0, 0, shapeAt(1, 2, 1))).toBe(true);
  });

  it("hides what stands on the world's floor and at the edge of the loaded chunks", async () => {
    const { sight, frame, load } = field();
    load(twoRooms);
    const across = SIZE / 4 + 2;
    const shapeAt = (...at: [number, number, number][]) => {
      const footprint = new Uint32Array(across * across);
      for (const [x, y, z] of at) {
        footprint[(x + 1) * across + z + 1] |= 1 << (y + 1);
      }
      return footprint;
    };
    const eye: [number, number, number] = [-8.5, 9.3, 7.5];
    await frame(eye);
    await frame(eye);
    // A block's report takes in the cell its face stops short of: under the
    // floor, past the last chunk, over the top.
    const ground = shapeAt([1, 0, 1], [1, -1, 1]);
    expect(sight.isSectionInSight(0, 0, 0, ground)).toBe(false);
    const edge = shapeAt([3, 2, 1], [4, 2, 1]);
    expect(sight.isSectionInSight(1, 0, 0, edge)).toBe(false);
    const corner = shapeAt([0, 2, 0], [-1, 2, -1]);
    expect(sight.isSectionInSight(-1, -1, 0, corner)).toBe(false);
    const top = shapeAt([1, 7, 1], [1, 8, 1]);
    expect(sight.isSectionInSight(0, 0, 1, top)).toBe(false);
    // The same where the ground is open: a shaft right through the world.
    const isShaft: IsSolid = (x, y, z) =>
      twoRooms(x, y, z) && !(x >= -10 && x <= -7 && z >= 5 && z <= 8);
    load(isShaft);
    for (let n = 0; n < 4; n++) await frame(eye, 500);
    expect(sight.hasAnswer).toBe(true);
    expect(sight.isSectionInSight(-1, 0, 0, shapeAt([1, -1, 1]))).toBe(true);
    expect(sight.isSectionInSight(-1, 0, 1, shapeAt([1, 8, 1]))).toBe(true);
    expect(sight.isSectionInSight(-1, 0, 0, shapeAt([3, -1, 3]))).toBe(false);
  });

  it("agrees with a look at every cell, across the words of tall worlds", async () => {
    // 256 blocks high in 4 sections: 16 cells each, in answers of two words.
    const size = 16;
    const jobs = new SightJobs();
    let given: Uint32Array | null = null;
    const sight = new SightField({
      chunkSize: size,
      maxHeight: 256,
      subChunks: 4,
      settleMs: 0,
      ask: async (job) => {
        const reply = jobs.run(job);
        given = reply.cells;
        return reply;
      },
    });
    const isSolid: IsSolid = (x, y, z) =>
      Math.imul(x * 31 + y * 17 + z * 7, 0x9e3779b1) >>> 28 < 5;
    for (let level = 0; level < 4; level++) {
      const solids = new Uint32Array(size * size * 2);
      for (let x = 0; x < size; x++) {
        for (let z = 0; z < size; z++) {
          for (let y = 0; y < 64; y++) {
            if (!isSolid(x, level * 64 + y, z)) continue;
            solids[(x * size + z) * 2 + (y >> 5)] |= 1 << (y & 31);
          }
        }
      }
      sight.setSolids(0, 0, level, solids, 0);
    }
    for (const eyeY of [40.5, 126.5, 200.5]) {
      sight.update({ x: 8.5, y: eyeY, z: 8.5 }, eyeY * 1000);
      await new Promise((resolve) => setTimeout(resolve, 0));
      sight.update({ x: 8.5, y: eyeY, z: 8.5 }, eyeY * 1000 + 1);
      expect(given).not.toBeNull();
      const cells = given as unknown as Uint32Array;
      // The one chunk and a cell all round it, as a footprint has it too.
      const isReached = (x: number, y: number, z: number) =>
        ((cells[((x + 1) * 6 + z + 1) * 2 + (y >> 5)] >>> (y & 31)) & 1) === 1;
      const inside = (y: number) => Math.min(Math.max(y, 0), 63);
      for (let level = 0; level < 4; level++) {
        for (let x = -1; x <= 4; x++) {
          for (let z = -1; z <= 4; z++) {
            for (let y = -1; y <= 16; y++) {
              const footprint = new Uint32Array(36);
              footprint[(x + 1) * 6 + z + 1] = 1 << (y + 1);
              const answer = sight.isSectionInSight(0, 0, level, footprint);
              if (answer !== isReached(x, inside(level * 16 + y), z)) {
                expect({ eyeY, level, x, y, z, answer }).toBe("the same");
              }
            }
          }
        }
      }
    }
    expect(sight.stats.found).toBe(3);
  });

  it("keeps an answer a little past its block, then takes the next", async () => {
    const { sight, asked, frame, load, rest } = field();
    load(twoRooms);
    await rest([-8.5, 9.3, 7.5]);
    const known = asked.length;
    // Its own block, the very spot once it stands, and the four blocks
    // beside it for the first step.
    expect(asked.map((job) => job.centre.join(","))).toEqual([
      "-8.5,9.5,7.5",
      "-8.5,9.3,7.5",
      "-7.5,9.5,7.5",
      "-9.5,9.5,7.5",
      "-8.5,9.5,8.5",
      "-8.5,9.5,6.5",
    ]);
    // Everything went with the first job, and nothing after it.
    expect(asked[0].changes).toHaveLength(9 * LEVELS);
    expect(asked[1].changes).toHaveLength(0);
    // Up over the answers' blocks: 0.2 past the top the own one still holds.
    await frame([-8.5, 10.2, 7.5]);
    expect(sight.hasAnswer).toBe(true);
    expect(asked).toHaveLength(known + 1);
    expect(asked[known].centre).toEqual([-8.5, 10.5, 7.5]);
  });

  it("looks again from closer once the eye stands", async () => {
    const { sight, asked, frame, load, rest, sees, at } = field();
    // A doorway five blocks deep, looked at from well beside it.
    const isDoor: IsSolid = (x, y, z) =>
      twoRooms(x, y, z) && !(x >= -1 && x <= 3 && y <= 10 && y >= 8 && z === 7);
    load(isDoor);
    const eye: [number, number, number] = [-8.5, 9.3, 10.9];
    await frame(eye);
    await frame(eye);
    // From all over the eye's block a line may get through it.
    expect(sees(5, 9, 7)).toBe(true);
    await rest(eye);
    expect(sees(5, 9, 7)).toBe(false);
    expect(asked[1]).toMatchObject({ centre: eye, half: 0.2 });
    // A nod keeps it, a step does not.
    await frame([-8.5, 9.2, 10.75]);
    expect(sees(5, 9, 7)).toBe(false);
    await frame([-8.5, 9.3, 10.6]);
    expect(sight.hasAnswer).toBe(true);
    expect(sees(5, 9, 7)).toBe(true);
    // It goes like any other answer where something opens that it looked at,
    // and comes back once it is asked for again.
    await rest(eye);
    expect(sees(5, 9, 7)).toBe(false);
    const isWide: IsSolid = (x, y, z) =>
      isDoor(x, y, z) && !(x >= -1 && x <= 3 && y <= 10 && y >= 8 && z === 8);
    sight.setSolids(-1, 0, 0, solidsOf(-1, 0, 0, isWide), at());
    sight.setSolids(0, 0, 0, solidsOf(0, 0, 0, isWide), at());
    expect(sight.hasAnswer).toBe(false);
    await rest(eye);
    expect(sight.hasAnswer).toBe(true);
    expect(sees(5, 9, 7)).toBe(true);
  });

  it("goes by the block where the close look has no answer", async () => {
    const { sight, asked, load, rest, sees } = field();
    load(twoRooms);
    const eye: [number, number, number] = [-8.5, 9.3, 7.5];
    // As a walk that grew too long: the worker has nothing to say.
    const { ask } = sight["options"];
    sight["options"].ask = async (job) => {
      const reply = await ask(job);
      return job.half === 0.2 && reply ? { ...reply, cells: null } : reply;
    };
    await rest(eye);
    expect(asked.filter((job) => job.half === 0.2)).toHaveLength(1);
    expect(sight.hasAnswer).toBe(true);
    expect(sees(8, 9, 8)).toBe(false);
  });

  it("asks ahead of a moving eye and has the answer when it gets there", async () => {
    const { sight, frame, load } = field();
    load(twoRooms);
    const without: number[] = [];
    // 5 blocks a second along the room, 60 frames a second. The answers
    // here come within the frame they are asked in.
    for (let n = 0; n < 130; n++) {
      await frame([-13.5 + n * (5 / 60), 9.3, 7.5]);
      await new Promise((resolve) => setTimeout(resolve, 4));
      if (n > 3 && !sight.hasAnswer) without.push(n);
    }
    expect(without).toEqual([]);
  });

  it("shows what is behind a wall in the frame the wall opens", async () => {
    const { sight, asked, frame, load, rest, sees, at } = field();
    load(twoRooms);
    const eye: [number, number, number] = [-8.5, 9.3, 7.5];
    await rest(eye);
    expect(sees(8, 9, 7)).toBe(false);
    const before = sight.revision;
    // A doorway in both walls between the rooms.
    const isDoor: IsSolid = (x, y, z) =>
      twoRooms(x, y, z) && !(x >= -1 && x <= 3 && y <= 10 && y >= 8 && z === 7);
    sight.setSolids(-1, 0, 0, solidsOf(-1, 0, 0, isDoor), at());
    sight.setSolids(0, 0, 0, solidsOf(0, 0, 0, isDoor), at());
    expect(sight.hasAnswer).toBe(false);
    expect(sees(8, 9, 7)).toBe(true);
    expect(sight.revision).toBeGreaterThan(before);
    await rest(eye);
    expect(sight.hasAnswer).toBe(true);
    // Into the other room, and no further.
    expect(sees(12, 9, 7)).toBe(true);
    expect(sees(20, 9, 7)).toBe(false);
    expect(sees(8, 40, 8)).toBe(false);
    // Only what changed was sent.
    const later = asked.filter((job) => job.changes.length > 0).slice(1);
    expect(later.map((job) => job.changes.length)).toEqual([2]);
  });

  it("keeps an answer when something opens where it did not look", async () => {
    const { sight, load, rest, at } = field();
    load(twoRooms);
    await rest([-8.5, 9.3, 7.5]);
    const isHole: IsSolid = (x, y, z) =>
      twoRooms(x, y, z) && !(x === 8 && y > 40 && z === 8);
    sight.setSolids(0, 0, 1, solidsOf(0, 0, 1, isHole), at());
    expect(sight.hasAnswer).toBe(true);
  });

  it("keeps its answers when a chunk leaves, until it comes back", async () => {
    const { sight, asked, load, rest, sees, at } = field();
    const isDoor: IsSolid = (x, y, z) =>
      twoRooms(x, y, z) && !(x >= -1 && x <= 3 && y <= 10 && y >= 8 && z === 7);
    load(isDoor);
    const eye: [number, number, number] = [-8.5, 9.3, 7.5];
    await rest(eye);
    // Through the door to the far wall of the next room, and no further.
    expect(sees(12, 9, 7)).toBe(true);
    expect(sees(20, 9, 7)).toBe(false);
    const { found } = sight.stats;
    // The next room's chunk is unloaded behind a walking player.
    sight.removeChunk(0, 0);
    expect(sight.hasAnswer).toBe(true);
    expect(sees(20, 9, 7)).toBe(false);
    await rest(eye);
    expect(sight.stats).toMatchObject({ found, dropped: 0 });
    // It comes back without that wall, and with another section first.
    const isHall: IsSolid = (x, y, z) =>
      isDoor(x, y, z) &&
      !(x >= 4 && x <= 22 && y >= 8 && y <= 13 && z >= 4 && z <= 11);
    sight.setSolids(0, 0, 1, null, at());
    expect(sight.hasAnswer).toBe(false);
    expect(sees(20, 9, 7)).toBe(true);
    for (const cx of [0, 1]) {
      sight.setSolids(cx, 0, 0, solidsOf(cx, 0, 0, isHall), at());
    }
    await rest(eye);
    expect(sight.hasAnswer).toBe(true);
    expect(sees(20, 9, 7)).toBe(true);
    expect(sees(28, 9, 7)).toBe(false);
    // The worker heard of all of it.
    expect(asked.flatMap(({ changes }) => changes)).toContainEqual({
      cx: 0,
      cz: 0,
      isRemoved: true,
    });
  });

  it("keeps the answer under way when a chunk leaves, unless it is back before it", async () => {
    const { sight, asked, frame, load, at } = field();
    load(twoRooms);
    const eye: [number, number, number] = [-8.5, 9.3, 7.5];
    // Asked, and answered in the next frame.
    sight.update({ x: eye[0], y: eye[1], z: eye[2] }, at());
    sight.removeChunk(1, 1);
    await frame(eye);
    await frame(eye);
    expect(sight.hasAnswer).toBe(true);
    // As good as any: what comes next is the first step, not the same again.
    await frame(eye, 200);
    expect(asked[1].centre).toEqual([-7.5, 9.5, 7.5]);
    // Answered for a world in which the chunk was another.
    sight.clear();
    load(twoRooms);
    sight.update({ x: eye[0], y: eye[1], z: eye[2] }, at());
    sight.removeChunk(1, 1);
    sight.setSolids(1, 1, 0, null, at());
    const { found } = sight.stats;
    await frame(eye);
    expect(sight.stats.found).toBe(found);
    await frame(eye);
    await frame(eye);
    expect(sight.hasAnswer).toBe(true);
  });

  it("rests as long as it worked, but not while the eye waits for an answer", async () => {
    const { sight, asked, frame, load } = field();
    load(twoRooms);
    const { ask } = sight["options"];
    sight["options"].ask = async (job) => {
      const reply = await ask(job);
      return reply && { ...reply, ms: 90 };
    };
    const eye: [number, number, number] = [-8.5, 9.3, 7.5];
    await frame(eye);
    expect(asked).toHaveLength(1);
    // 90 ms of rest: a step to the side is asked for after them.
    for (let n = 0; n < 5; n++) await frame(eye);
    expect(asked).toHaveLength(1);
    await frame(eye);
    expect(asked).toHaveLength(2);
    // Somewhere else, with nothing known about it.
    await frame([8.5, 9.3, 7.5]);
    expect(sight.hasAnswer).toBe(false);
    expect(asked).toHaveLength(3);
    expect(asked[2].centre).toEqual([8.5, 9.5, 7.5]);
  });

  it("lets a new wall hide nothing until it has settled", async () => {
    const { sight, frame, load, rest, sees } = field(1500);
    load(twoRooms);
    const eye: [number, number, number] = [-8.5, 9.3, 7.5];
    await frame(eye);
    await frame(eye);
    // Nothing is known to be solid yet.
    expect(sees(8, 9, 8)).toBe(true);
    await rest(eye);
    expect(sight.hasAnswer).toBe(true);
    expect(sees(8, 9, 8)).toBe(false);
  });

  it("hides nothing while the near plane is in a solid block", async () => {
    const { sight, load, rest, sees, at } = field();
    load(twoRooms);
    // The room ends at x -14; a block's width of near plane from its wall.
    const eye = { x: -13.7, y: 9.3, z: 7.5 };
    await rest([eye.x, eye.y, eye.z]);
    const near = (reach: number) => ({
      min: { x: eye.x - reach, y: eye.y - 0.1, z: eye.z - 0.1 },
      max: { x: eye.x + 0.05, y: eye.y + 0.1, z: eye.z + 0.1 },
    });
    sight.update(eye, at() + 16, near(0.29));
    expect(sees(8, 9, 8)).toBe(false);
    const { revision } = sight;
    sight.update(eye, at() + 32, near(0.31));
    expect(sight.hasAnswer).toBe(false);
    expect(sees(8, 9, 8)).toBe(true);
    expect(sight.revision).toBe(revision + 1);
    sight.update(eye, at() + 48, near(0.29));
    expect(sees(8, 9, 8)).toBe(false);
    sight.pause();
    expect(sees(8, 9, 8)).toBe(true);
  });

  it("starts over with a worker that was lost, and with another world", async () => {
    const { sight, asked, frame, load, sees } = field();
    load(twoRooms);
    const eye: [number, number, number] = [-8.5, 9.3, 7.5];
    await frame(eye);
    await frame(eye);
    expect(sees(8, 9, 8)).toBe(false);
    sight.clear();
    expect(sight.hasAnswer).toBe(false);
    expect(sees(8, 9, 8)).toBe(true);
    load(twoRooms);
    asked.length = 0;
    await frame(eye);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await frame(eye);
    expect(asked[0].order).toBe(0);
    expect(asked[0].changes).toHaveLength(9 * LEVELS);
    expect(sees(8, 9, 8)).toBe(false);
    // A replaced worker answers that it is behind; the next job brings all.
    const lost = new SightJobs().run({ ...asked[0], order: 5, changes: [] });
    expect(lost.isBehind).toBe(true);
    expect(lost.cells).toBeNull();
  });
});

describe("SightStore", () => {
  it("lays sections out as one grid and follows chunks that come and go", () => {
    const store = new SightStore(16, 64, 4);
    expect(store.layOut()).toBeNull();
    // Sections of 16 rows share a word in pairs.
    const rows = new Uint32Array(256);
    rows[3 * 16 + 5] = 0b1001;
    store.setSection(-1, 2, 1, rows);
    // Four open blocks are laid round the chunks.
    const word = (x: number, z: number, n: number) =>
      store.layOut()?.solids[((x + 4) * 24 + z + 4) * 2 + n];
    expect(store.layOut()).toMatchObject({
      originX: -20,
      originZ: 28,
      width: 24,
      depth: 24,
    });
    expect(word(3, 5, 0)).toBe((0b1001 << 16) >>> 0);
    // The chunks beside the rim are not in the grid yet.
    store.setSection(1, 2, 3, rows);
    expect(store.layOut()).toMatchObject({
      originX: -20,
      originZ: 28,
      width: 56,
      depth: 24,
    });
    expect(word(32 + 3, 5, 1)).toBe((0b1001 << 16) >>> 0);
    // The chunk between them was never heard of: open.
    expect(word(16 + 3, 5, 0)).toBe(0);
    store.setSection(-1, 2, 1, null);
    expect(word(3, 5, 0)).toBe(0);
    store.setSection(0, 2, 1, rows);
    expect(word(16 + 3, 5, 0)).toBe((0b1001 << 16) >>> 0);
    store.setSection(2, 2, 1, rows);
    expect(store.layOut()).toMatchObject({ width: 72 });
    store.setSection(-2, 2, 1, rows);
    expect(store.layOut()).toMatchObject({ originX: -36, width: 88 });
    for (const cx of [-2, -1, 0, 2]) store.removeChunk(cx, 2);
    expect(store.layOut()).toMatchObject({ originX: 12, width: 24 });
  });
});
