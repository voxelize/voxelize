import { AABB } from "@voxelize/aabb";
import { describe, expect, it, vi } from "vitest";

import { Engine, RigidBody, sweep } from ".";

const BODY_WIDTH = 0.8;
const BODY_HEIGHT = 1.55;
const BODY_DEPTH = 0.8;
const MAX_SPEED = 6;
const MOVE_FORCE = 30;
const RESPONSIVENESS = 240;
const AIR_MOVE_MULTIPLIER = 0.7;
const RUNNING_FRICTION = 0.1;
const DELTA_TIME = 1 / 60;
const SIMULATION_FRAMES = 240;
const WALL_HEADING = (15 * Math.PI) / 180;
const WALL_X = 3;
const START_X = 2.6;
const FLOOR_Y = 0;
const BODY_MIN_Y = 1;
const WORLD_MIN = -20;
const WORLD_MAX = 80;
const STEP_HEIGHT = 0.5;
const POSITION_EPSILON = 1e-9;
const WATER_SURFACE_Y = 40;
const SUBMERGED_MIN_Y = 20;
const BUOYANT_FLUID_DENSITY = 2;
const BUOYANCY_FRAMES = 60;

function rotateY(vector: number[], radians: number) {
  const x = vector[0];
  const z = vector[2];
  const sin = Math.sin(radians);
  const cos = Math.cos(radians);

  return [z * sin + x * cos, vector[1], z * cos - x * sin];
}

type VoxelSource = (vx: number, vy: number, vz: number) => AABB[];

function createWorldEngine(getVoxel: VoxelSource) {
  return new Engine(
    getVoxel,
    () => false,
    () => [],
    () => 0,
    () => 0,
    {
      gravity: [0, -28, 0],
      minBounceImpulse: 0,
      airDrag: 0,
      fluidDrag: 0,
      fluidDensity: 1,
    },
  );
}

function inWorld(vx: number, vz: number) {
  return (
    vx >= WORLD_MIN && vx <= WORLD_MAX && vz >= WORLD_MIN && vz <= WORLD_MAX
  );
}

function fullBlock(vx: number, vy: number, vz: number) {
  return new AABB(vx, vy, vz, vx + 1, vy + 1, vz + 1);
}

function createEngine() {
  return createWorldEngine((vx, vy, vz) => {
    const boxes: AABB[] = [];

    if (vy === FLOOR_Y && inWorld(vx, vz)) {
      boxes.push(fullBlock(vx, vy, vz));
    }

    if (
      vx === WALL_X &&
      vy >= BODY_MIN_Y &&
      vy <= BODY_MIN_Y + 3 &&
      vz >= WORLD_MIN &&
      vz <= WORLD_MAX
    ) {
      boxes.push(fullBlock(vx, vy, vz));
    }

    return boxes;
  });
}

/**
 * Flat floor with a raised plateau starting at `x = WALL_X`. The plateau's
 * top sits `plateauHeight` blocks above the floor, and an optional thin
 * ceiling plate hangs over it (a world-space box inside the voxel above the
 * standing body) to prove the rise is measured, not assumed.
 */
function createPlateauEngine(plateauHeight: number, ceilingBottom?: number) {
  return createWorldEngine((vx, vy, vz) => {
    const boxes: AABB[] = [];
    if (!inWorld(vx, vz)) return boxes;

    if (vy === FLOOR_Y) boxes.push(fullBlock(vx, vy, vz));

    if (vx >= WALL_X) {
      const plateauTop = FLOOR_Y + 1 + plateauHeight;
      if (vy >= FLOOR_Y + 1 && vy < plateauTop) {
        boxes.push(
          new AABB(vx, vy, vz, vx + 1, Math.min(vy + 1, plateauTop), vz + 1),
        );
      }
    }

    if (ceilingBottom !== undefined && vy === Math.floor(ceilingBottom)) {
      boxes.push(
        new AABB(vx, ceilingBottom, vz, vx + 1, ceilingBottom + 0.2, vz + 1),
      );
    }

    return boxes;
  });
}

function createBody(
  engine: Engine,
  stepHeight: number,
  startX = START_X,
  stepGrazeRatio?: number,
) {
  const body = engine.addBody({
    aabb: new AABB(
      startX - BODY_WIDTH / 2,
      BODY_MIN_Y,
      -BODY_DEPTH / 2,
      startX + BODY_WIDTH / 2,
      BODY_MIN_Y + BODY_HEIGHT,
      BODY_DEPTH / 2,
    ),
    stepHeight,
    ...(stepGrazeRatio === undefined ? {} : { stepGrazeRatio }),
  });

  body.onStep = (newAABB) => {
    body.aabb = newAABB.clone();
  };

  return body;
}

function applyMovement(body: RigidBody, heading = WALL_HEADING) {
  const targetVelocity = rotateY([0, 0, MAX_SPEED], heading);
  const push = [
    targetVelocity[0] - body.velocity[0],
    0,
    targetVelocity[2] - body.velocity[2],
  ];
  const pushLength = Math.sqrt(push[0] ** 2 + push[2] ** 2);

  if (pushLength > 0) {
    push[0] /= pushLength;
    push[2] /= pushLength;

    let canPush = MOVE_FORCE;
    if (body.atRestY >= 0) {
      canPush *= AIR_MOVE_MULTIPLIER;
    }

    const pushAmount = RESPONSIVENESS * pushLength;
    if (canPush > pushAmount) {
      canPush = pushAmount;
    }

    body.applyForce([push[0] * canPush, 0, push[2] * canPush]);
  }

  body.friction = RUNNING_FRICTION;
}

function simulateWallSlide(stepHeight: number) {
  const engine = createEngine();
  const body = createBody(engine, stepHeight);

  for (let frame = 0; frame < SIMULATION_FRAMES; frame++) {
    applyMovement(body);
    engine.update(DELTA_TIME);
  }

  return body.getPosition();
}

function simulateSubmerged(gravityMultiplier: number) {
  const engine = new Engine(
    () => [],
    (_vx, vy) => vy < WATER_SURFACE_Y,
    () => [],
    () => 0,
    () => 0,
    {
      gravity: [0, -28, 0],
      minBounceImpulse: 0,
      airDrag: 0,
      fluidDrag: 0,
      fluidDensity: BUOYANT_FLUID_DENSITY,
    },
  );

  const body = engine.addBody({
    aabb: new AABB(
      -BODY_WIDTH / 2,
      SUBMERGED_MIN_Y,
      -BODY_DEPTH / 2,
      BODY_WIDTH / 2,
      SUBMERGED_MIN_Y + BODY_HEIGHT,
      BODY_DEPTH / 2,
    ),
    gravityMultiplier,
  });

  for (let frame = 0; frame < BUOYANCY_FRAMES; frame++) {
    // Stand in for the controls driving the body every frame, so the
    // engine never parks it as asleep.
    body.markActive();
    engine.update(DELTA_TIME);
  }

  return body.getPosition()[1];
}

const STEP_START_X = 2;
const STEP_FRAMES = 120;
const HEADING_PLUS_X = Math.PI / 2;
const GRAZE_HEADING = (5 * Math.PI) / 180;
const FULL_STEP_HEIGHT = 1;
const HALF_STEP_HEIGHT = 0.5;
const LOW_CEILING_BOTTOM = 3.3;

function simulatePlateauApproach({
  plateauHeight,
  stepHeight,
  heading,
  ceilingBottom,
  stepGrazeRatio,
}: {
  plateauHeight: number;
  stepHeight: number;
  heading: number;
  ceilingBottom?: number;
  stepGrazeRatio?: number;
}) {
  const engine = createPlateauEngine(plateauHeight, ceilingBottom);
  const body = createBody(engine, stepHeight, STEP_START_X, stepGrazeRatio);
  const rises: number[] = [];

  body.onStep = (newAABB) => {
    rises.push(newAABB.minY - body.aabb.minY);
    body.aabb = newAABB.clone();
  };

  for (let frame = 0; frame < STEP_FRAMES; frame++) {
    applyMovement(body, heading);
    engine.update(DELTA_TIME);
  }

  return { body, rises };
}

describe("Engine", () => {
  it("resolves contact and checks sleep without cloning either box", () => {
    const floor = fullBlock(0, 0, 0);
    const engine = createWorldEngine((x, y, z) =>
      x === 0 && y === 0 && z === 0 ? [floor] : [],
    );
    const body = engine.addBody({ aabb: fullBlock(0, 1, 0) });
    const floorCopies = vi.spyOn(floor, "clone");
    const bodyCopies = vi.spyOn(body.aabb, "clone");
    engine.iterateBody(body, DELTA_TIME, false);
    expect(body.resting[1]).toBe(-1);
    body.sleepFrameCount = 0;
    expect(engine.isBodyAsleep(body, DELTA_TIME, false)).toBe(true);
    expect(bodyCopies).not.toHaveBeenCalled();
    expect(floorCopies).not.toHaveBeenCalled();
  });

  it("keeps a separate public sweep snapshot for each contact", () => {
    const floor = fullBlock(0, 0, 0);
    const wall = fullBlock(2, 1, 0);
    const contacts: AABB[] = [];
    sweep(
      (x, y, z) => {
        if (x === 0 && y === 0 && z === 0) return [floor];
        if (x === 2 && y === 1 && z === 0) return [wall];
        return [];
      },
      fullBlock(0, 1, 0),
      [2, -0.25, 0],
      (_, axis, _dir, remaining, _voxel, obstacle) => {
        if (obstacle) contacts.push(obstacle);
        remaining[axis] = 0;
        return false;
      },
    );
    floor.translate([10, 10, 10]);
    wall.translate([10, 10, 10]);
    expect(contacts.map((box) => [box.minX, box.minY])).toEqual([
      [0, 0],
      [2, 1],
    ]);
  });

  it("limits the integrated velocity of one body before its sweep", () => {
    const engine = createWorldEngine(() => []);
    engine.options.airDrag = 0.5;
    const limited = engine.addBody({
      gravityMultiplier: 0,
      constrainVelocity: (body, dt) => {
        expect(dt).toBe(0.5);
        expect(body.velocity[0]).toBe(7.5);
        body.velocity[0] = 1 / dt;
      },
    });
    const free = engine.addBody({ gravityMultiplier: 0 });
    for (const body of [limited, free]) {
      body.velocity[0] = 6;
      body.applyImpulse([2, 0, 0]);
      body.applyForce([4, 0, 0]);
    }
    engine.update(0.5);
    expect(limited.aabb.minX).toBeCloseTo(1);
    expect(free.aabb.minX).toBeCloseTo(3.75);

    limited.constrainVelocity = undefined;
    engine.update(0.5);
    expect(limited.aabb.minX).toBeCloseTo(1.75);
  });

  it("does not add extra wall-slide movement through auto-step", () => {
    const withoutAutoStep = simulateWallSlide(0);
    const withAutoStep = simulateWallSlide(STEP_HEIGHT);

    expect(withAutoStep[2]).toBeLessThanOrEqual(
      withoutAutoStep[2] + POSITION_EPSILON,
    );
  });

  describe("auto-stepping", () => {
    it.each([
      { grounded: true, rise: 0.5, climbs: true },
      { grounded: false, rise: 0.5, climbs: false },
      { grounded: true, rise: 1, climbs: false },
    ])(
      "handles a wet bank with footing=$grounded and rise=$rise",
      ({ grounded, rise, climbs }) => {
        const shelfTop = 1.5;
        const engine = new Engine(
          (x, y, z) => {
            if (y === 1 && (x >= WALL_X || grounded)) {
              return [
                new AABB(
                  x,
                  y,
                  z,
                  x + 1,
                  x >= WALL_X ? shelfTop + rise : shelfTop,
                  z + 1,
                ),
              ];
            }
            return [];
          },
          (x, y) => x < WALL_X && y === 1,
          () => [],
          () => 0,
          () => 0,
          {
            gravity: [0, -28, 0],
            minBounceImpulse: 0,
            airDrag: 0,
            fluidDrag: 0,
            fluidDensity: 1,
          },
        );
        const body = createBody(engine, 0.6, STEP_START_X);
        body.aabb.translate([0, 0.5, 0]);
        if (!grounded) body.gravityMultiplier = 0;
        let stepped = false;
        let wasWet = false;
        body.onStep = (box) => {
          stepped = true;
          body.aabb = box.clone();
        };
        for (let frame = 0; frame < STEP_FRAMES; frame++) {
          applyMovement(body, HEADING_PLUS_X);
          engine.update(DELTA_TIME);
          wasWet ||= body.inFluid;
        }
        expect(wasWet).toBe(true);
        expect(stepped).toBe(climbs);
        if (climbs) {
          expect(body.aabb.minX).toBeGreaterThan(WALL_X + 1);
          expect(body.aabb.minY).toBeCloseTo(shelfTop + rise);
        } else {
          expect(body.aabb.maxX).toBeLessThanOrEqual(WALL_X + POSITION_EPSILON);
          expect(body.aabb.minY).toBeCloseTo(shelfTop);
        }
      },
    );

    it("climbs a full-block step in one tick and keeps its stride", () => {
      const { body, rises } = simulatePlateauApproach({
        plateauHeight: FULL_STEP_HEIGHT,
        stepHeight: FULL_STEP_HEIGHT,
        heading: HEADING_PLUS_X,
      });

      expect(rises).toHaveLength(1);
      expect(rises[0]).toBeCloseTo(FULL_STEP_HEIGHT, 6);
      expect(body.aabb.minY).toBeCloseTo(BODY_MIN_Y + FULL_STEP_HEIGHT, 6);
      // Well past the riser: the step did not eat the horizontal motion.
      expect(body.aabb.minX).toBeGreaterThan(WALL_X + 1);
      expect(body.velocity[0]).toBeGreaterThan(MAX_SPEED * 0.9);
    });

    it("neither climbs nor reports a step at a wall taller than stepHeight", () => {
      const { body, rises } = simulatePlateauApproach({
        plateauHeight: 2,
        stepHeight: FULL_STEP_HEIGHT,
        heading: HEADING_PLUS_X,
      });

      expect(rises).toHaveLength(0);
      expect(body.aabb.minY).toBeCloseTo(BODY_MIN_Y, 6);
      expect(body.aabb.maxX).toBeLessThanOrEqual(WALL_X + POSITION_EPSILON);
      expect(body.aabb.maxX).toBeGreaterThan(WALL_X - 1e-3);
    });

    it("rises only as far as the obstruction's top, so a half step fits under a low ceiling", () => {
      // A full-height trial rise would put the head through the ceiling
      // plate; measuring the ledge's actual top keeps the half step legal.
      const { body, rises } = simulatePlateauApproach({
        plateauHeight: HALF_STEP_HEIGHT,
        stepHeight: FULL_STEP_HEIGHT,
        heading: HEADING_PLUS_X,
        ceilingBottom: LOW_CEILING_BOTTOM,
      });

      expect(rises).toHaveLength(1);
      expect(rises[0]).toBeCloseTo(HALF_STEP_HEIGHT, 6);
      expect(body.aabb.minY).toBeCloseTo(BODY_MIN_Y + HALF_STEP_HEIGHT, 6);
      expect(body.aabb.minX).toBeGreaterThan(WALL_X + 1);
    });

    it("slides along a ledge it merely grazes instead of popping onto it", () => {
      const grazing = simulatePlateauApproach({
        plateauHeight: FULL_STEP_HEIGHT,
        stepHeight: FULL_STEP_HEIGHT,
        heading: GRAZE_HEADING,
      });

      expect(grazing.rises).toHaveLength(0);
      expect(grazing.body.aabb.minY).toBeCloseTo(BODY_MIN_Y, 6);
      expect(grazing.body.aabb.maxX).toBeLessThanOrEqual(
        WALL_X + POSITION_EPSILON,
      );
      expect(grazing.body.aabb.minZ).toBeGreaterThan(1);

      const committed = simulatePlateauApproach({
        plateauHeight: FULL_STEP_HEIGHT,
        stepHeight: FULL_STEP_HEIGHT,
        heading: GRAZE_HEADING,
        stepGrazeRatio: 0,
      });

      expect(committed.rises).toHaveLength(1);
      expect(committed.body.aabb.minY).toBeCloseTo(
        BODY_MIN_Y + FULL_STEP_HEIGHT,
        6,
      );
    });

    it("steps onto the box it hits, not the tallest sharing the voxel", () => {
      // A low tread and a tall post occupy one voxel; a slim body meets only
      // the tread, the post standing beside it clear of the body's depth —
      // a stile beside a fence post. Rising to the tallest box in the voxel
      // (the post) would refuse a step the body could take.
      const treadTop = BODY_MIN_Y + HALF_STEP_HEIGHT;
      const engine = createWorldEngine((vx, vy, vz) => {
        const boxes: AABB[] = [];
        if (vy === FLOOR_Y && inWorld(vx, vz))
          boxes.push(fullBlock(vx, vy, vz));
        if (vx === WALL_X && vy === BODY_MIN_Y && vz === 0) {
          boxes.push(
            new AABB(WALL_X, BODY_MIN_Y, 0, WALL_X + 1, treadTop, 0.5),
          );
          boxes.push(
            new AABB(WALL_X, BODY_MIN_Y, 0.5, WALL_X + 1, BODY_MIN_Y + 3, 1),
          );
        }
        return boxes;
      });

      const slim = 0.4;
      const body = engine.addBody({
        aabb: new AABB(
          STEP_START_X - slim / 2,
          BODY_MIN_Y,
          0.25 - slim / 2,
          STEP_START_X + slim / 2,
          BODY_MIN_Y + BODY_HEIGHT,
          0.25 + slim / 2,
        ),
        stepHeight: STEP_HEIGHT,
      });
      let highestStep = -Infinity;
      body.onStep = (newAABB) => {
        highestStep = Math.max(highestStep, newAABB.minY);
        body.aabb = newAABB.clone();
      };

      for (let frame = 0; frame < STEP_FRAMES; frame++) {
        applyMovement(body, HEADING_PLUS_X);
        engine.update(DELTA_TIME);
      }

      expect(highestStep).toBeCloseTo(treadTop, 6);
    });
  });

  describe("barriers", () => {
    const BARRIER_HEIGHT = 1.5;

    /**
     * Flat floor with a one-block hurdle across `x = WALL_X` whose barrier
     * stands `BARRIER_HEIGHT` above its floor: the bodies here collide with
     * the block itself, and the barrier is what other bodies would meet.
     */
    function createHurdleEngine() {
      const isHurdle = (vx: number, vy: number) =>
        vx === WALL_X && vy === BODY_MIN_Y;
      return new Engine(
        (vx, vy, vz) => {
          const boxes: AABB[] = [];
          if (!inWorld(vx, vz)) return boxes;
          if (vy === FLOOR_Y || isHurdle(vx, vy)) {
            boxes.push(fullBlock(vx, vy, vz));
          }
          return boxes;
        },
        () => false,
        () => [],
        () => 0,
        () => 0,
        {
          gravity: [0, -28, 0],
          minBounceImpulse: 0,
          airDrag: 0,
          fluidDrag: 0,
          fluidDensity: 1,
        },
        (vx, vy) => (isHurdle(vx, vy) ? vy + BARRIER_HEIGHT : -Infinity),
      );
    }

    it("reports a barrier as the obstruction's top without colliding with it", () => {
      const engine = createHurdleEngine();
      const box = new AABB(
        STEP_START_X - BODY_WIDTH / 2,
        BODY_MIN_Y + 1e-4,
        -BODY_DEPTH / 2,
        STEP_START_X + BODY_WIDTH / 2,
        BODY_MIN_Y + BODY_HEIGHT,
        BODY_DEPTH / 2,
      );

      const hit = engine.sweepObstruction(box, [2, 0, 0]);
      expect(hit?.voxel.slice(0, 2)).toEqual([WALL_X, BODY_MIN_Y]);
      expect(hit?.top).toBeCloseTo(BODY_MIN_Y + BARRIER_HEIGHT, 9);

      // Lifted past the block but not the barrier, the body passes over.
      const lifted = box.clone().translate([0, FULL_STEP_HEIGHT + 0.01, 0]);
      expect(engine.isSweepClear(lifted, [3, 0, 0])).toBe(true);
    });

    it("never auto-steps over a barrier its step would clear the block of", () => {
      const engine = createHurdleEngine();
      const body = createBody(engine, FULL_STEP_HEIGHT, STEP_START_X);
      const rises: number[] = [];
      body.onStep = (newAABB) => {
        rises.push(newAABB.minY - body.aabb.minY);
        body.aabb = newAABB.clone();
      };

      for (let frame = 0; frame < STEP_FRAMES; frame++) {
        applyMovement(body, HEADING_PLUS_X);
        engine.update(DELTA_TIME);
      }

      expect(rises).toHaveLength(0);
      expect(body.aabb.minY).toBeCloseTo(BODY_MIN_Y, 6);
      expect(body.aabb.maxX).toBeLessThanOrEqual(WALL_X + POSITION_EPSILON);
    });
  });

  describe("colliders", () => {
    const floorOnly: VoxelSource = (vx, vy, vz) =>
      vy === FLOOR_Y && inWorld(vx, vz) ? [fullBlock(vx, vy, vz)] : [];

    /** A wall across the way of a body heading +x, its near face at `x`. */
    const wallAt = (x: number) =>
      new AABB(x, BODY_MIN_Y, -5, x + 1, BODY_MIN_Y + 3, 5);

    const boundsOf = (aabb: AABB) => [
      aabb.minX,
      aabb.minY,
      aabb.minZ,
      aabb.maxX,
      aabb.maxY,
      aabb.maxZ,
    ];

    function walk(
      engine: Engine,
      body: RigidBody,
      heading = HEADING_PLUS_X,
      frames = STEP_FRAMES,
    ) {
      for (let frame = 0; frame < frames; frame++) {
        applyMovement(body, heading);
        engine.update(DELTA_TIME);
      }
    }

    it("stops a body at a collider's face", () => {
      const engine = createWorldEngine(floorOnly);
      engine.addCollider([wallAt(WALL_X)]);
      const body = createBody(engine, 0, STEP_START_X);

      walk(engine, body);

      expect(body.aabb.maxX).toBeLessThanOrEqual(WALL_X + POSITION_EPSILON);
      expect(body.aabb.maxX).toBeGreaterThan(WALL_X - 1e-3);
      expect(body.atRestX).toBe(1);
    });

    it("holds a body up on a collider's top", () => {
      const engine = createWorldEngine(floorOnly);
      engine.addCollider([new AABB(-1, BODY_MIN_Y, -1, 1, BODY_MIN_Y + 1, 1)]);
      const body = createBody(engine, 0, 0);
      body.aabb.translate([0, 2, 0]);

      for (let frame = 0; frame < STEP_FRAMES; frame++) {
        engine.update(DELTA_TIME);
      }

      expect(body.aabb.minY).toBeCloseTo(BODY_MIN_Y + 1, 6);
      expect(body.atRestY).toBe(-1);
    });

    it("lets a body a collider appears around walk out of it", () => {
      const engine = createWorldEngine(floorOnly);
      const body = createBody(engine, 0, 0);
      engine.addCollider([new AABB(-1, BODY_MIN_Y, -1, 1, BODY_MIN_Y + 2, 1)]);

      walk(engine, body);

      expect(body.aabb.minX).toBeGreaterThan(1);
    });

    it.each([
      { rise: HALF_STEP_HEIGHT, climbs: true },
      { rise: FULL_STEP_HEIGHT, climbs: false },
    ])(
      "steps up a collider's ledge of $rise only within stepHeight",
      ({ rise, climbs }) => {
        const engine = createWorldEngine(floorOnly);
        const top = BODY_MIN_Y + rise;
        engine.addCollider([
          new AABB(WALL_X, BODY_MIN_Y, -5, WORLD_MAX, top, 5),
        ]);
        const body = createBody(engine, STEP_HEIGHT, STEP_START_X);

        walk(engine, body);

        if (climbs) {
          expect(body.aabb.minX).toBeGreaterThan(WALL_X);
          expect(body.aabb.minY).toBeCloseTo(top, 6);
        } else {
          expect(body.aabb.maxX).toBeLessThanOrEqual(WALL_X + POSITION_EPSILON);
          expect(body.aabb.minY).toBeCloseTo(BODY_MIN_Y, 6);
        }
      },
    );

    it("shows a collider to look-ahead probes, with its top", () => {
      const engine = createWorldEngine(floorOnly);
      const top = BODY_MIN_Y + 1.25;
      engine.addCollider([
        new AABB(WALL_X, BODY_MIN_Y, -5, WALL_X + 1, top, 5),
      ]);
      const box = new AABB(
        STEP_START_X - BODY_WIDTH / 2,
        BODY_MIN_Y + 1e-4,
        -BODY_DEPTH / 2,
        STEP_START_X + BODY_WIDTH / 2,
        BODY_MIN_Y + BODY_HEIGHT,
        BODY_DEPTH / 2,
      );

      const hit = engine.sweepObstruction(box, [2, 0, 0]);
      expect(hit?.voxel.slice(0, 2)).toEqual([WALL_X, BODY_MIN_Y]);
      expect(hit?.top).toBeCloseTo(top, 9);

      const lifted = box.clone().translate([0, top - BODY_MIN_Y, 0]);
      expect(engine.isSweepClear(lifted, [3, 0, 0])).toBe(true);
    });

    it("is solid on both sides of an index cell it straddles, below zero too", () => {
      const engine = createWorldEngine(floorOnly);
      // x -10..-6 reaches across the cell edge at -8.
      engine.addCollider([
        new AABB(-10, BODY_MIN_Y, -5, -6, BODY_MIN_Y + 3, 5),
      ]);
      const fromEast = createBody(engine, 0, -3);
      const fromWest = createBody(engine, 0, -13);

      walk(engine, fromEast, -HEADING_PLUS_X);
      walk(engine, fromWest);

      expect(fromEast.aabb.minX).toBeGreaterThanOrEqual(-6 - POSITION_EPSILON);
      expect(fromEast.aabb.minX).toBeLessThan(-6 + 1e-3);
      expect(fromWest.aabb.maxX).toBeLessThanOrEqual(-10 + POSITION_EPSILON);
      expect(fromWest.aabb.maxX).toBeGreaterThan(-10 - 1e-3);
    });

    it("frees the way when a collider is removed, and blocks it where it is put back", () => {
      const engine = createWorldEngine(floorOnly);
      const wall = engine.addCollider([wallAt(WALL_X)]);
      engine.removeCollider(wall);
      const body = createBody(engine, 0, STEP_START_X);

      walk(engine, body, HEADING_PLUS_X, 60);
      expect(body.aabb.minX).toBeGreaterThan(WALL_X + 1);

      const farWallX = 12;
      engine.updateCollider(wall, [wallAt(farWallX)]);
      walk(engine, body);
      expect(body.aabb.maxX).toBeLessThanOrEqual(farWallX + POSITION_EPSILON);
      expect(body.aabb.maxX).toBeGreaterThan(farWallX - 1e-3);
    });

    it("refuses a box that cannot be solid, and keeps the collider as it was", () => {
      const engine = createWorldEngine(floorOnly);
      const wall = engine.addCollider([wallAt(WALL_X)]);

      expect(() =>
        engine.addCollider([new AABB(0, 0, 0, Infinity, 1, 1)]),
      ).toThrow(/finite bounds/);
      expect(() =>
        engine.updateCollider(wall, [new AABB(0, 1, 0, 1, 1, 1)]),
      ).toThrow(/min < max/);
      expect(wall.aabbs.map(boundsOf)).toEqual([boundsOf(wallAt(WALL_X))]);

      const body = createBody(engine, 0, STEP_START_X);
      walk(engine, body);
      expect(body.aabb.maxX).toBeLessThanOrEqual(WALL_X + POSITION_EPSILON);
    });

    it("never adds a collider's box to an array the voxel callback hands out", () => {
      const noBoxes: AABB[] = [];
      const engine = createWorldEngine((vx, vy, vz) =>
        vy === FLOOR_Y && inWorld(vx, vz) ? [fullBlock(vx, vy, vz)] : noBoxes,
      );
      engine.addCollider([wallAt(WALL_X)]);
      const body = createBody(engine, 0, STEP_START_X);

      walk(engine, body);

      expect(body.atRestX).toBe(1);
      expect(noBoxes).toHaveLength(0);
    });
  });

  it("holds a zero-gravity body in place underwater", () => {
    const startY = SUBMERGED_MIN_Y + BODY_HEIGHT / 2;

    expect(simulateSubmerged(1)).toBeGreaterThan(startY);
    expect(simulateSubmerged(0)).toBeCloseTo(startY);
  });

  it("finds the fluid's surface over a body, as far up as asked", () => {
    const engine = new Engine(
      () => [],
      (_vx, vy) => vy < WATER_SURFACE_Y,
      () => [],
      () => 0,
      () => 0,
      {
        gravity: [0, -28, 0],
        minBounceImpulse: 0,
        airDrag: 0,
        fluidDrag: 0,
        fluidDensity: BUOYANT_FLUID_DENSITY,
      },
    );
    const box = (minY: number) =>
      new AABB(
        -BODY_WIDTH / 2,
        minY,
        -BODY_DEPTH / 2,
        BODY_WIDTH / 2,
        minY + BODY_HEIGHT,
        BODY_DEPTH / 2,
      );

    // Head out, head under but within reach, and further down than that.
    expect(engine.fluidSurfaceOver(box(WATER_SURFACE_Y - 0.5), 0)).toBe(
      WATER_SURFACE_Y,
    );
    expect(engine.fluidSurfaceOver(box(WATER_SURFACE_Y - 3), 2)).toBe(
      WATER_SURFACE_Y,
    );
    expect(engine.fluidSurfaceOver(box(WATER_SURFACE_Y - 6), 2)).toBe(Infinity);
    expect(engine.fluidSurfaceOver(box(WATER_SURFACE_Y + 0.2), 2)).toBeNull();
  });

  it("is done with a voxel's boxes before it asks about the next voxel", () => {
    // A world may answer every voxel with one list and the same boxes,
    // rewritten for each call (the client's does, so a sweep allocates
    // nothing). A step up onto a plateau under a ceiling plate exercises
    // the sweeps, the cliff and step probes and the raycasts: the body must
    // end where it does when every answer is a list of its own.
    const plateau = (vx: number, vy: number, vz: number): number[][] => {
      const boxes: number[][] = [];
      if (!inWorld(vx, vz)) return boxes;
      if (vy === FLOOR_Y) boxes.push([vx, vy, vz, vx + 1, vy + 1, vz + 1]);
      if (vx >= WALL_X && vy === FLOOR_Y + 1) {
        boxes.push([vx, vy, vz, vx + 1, vy + 0.5, vz + 1]);
      }
      if (vy === 4) boxes.push([vx, 4.2, vz, vx + 1, 4.4, vz + 1]);
      return boxes;
    };
    const fresh: VoxelSource = (vx, vy, vz) =>
      plateau(vx, vy, vz).map(
        ([a, b, c, d, e, f]) => new AABB(a, b, c, d, e, f),
      );
    const pool: AABB[] = [];
    const list: AABB[] = [];
    const reused: VoxelSource = (vx, vy, vz) => {
      const boxes = plateau(vx, vy, vz);
      list.length = boxes.length;
      boxes.forEach(([a, b, c, d, e, f], i) => {
        const box = (pool[i] ??= new AABB(0, 0, 0, 0, 0, 0));
        box.minX = a;
        box.minY = b;
        box.minZ = c;
        box.maxX = d;
        box.maxY = e;
        box.maxZ = f;
        list[i] = box;
      });
      return list;
    };
    const run = (getVoxel: VoxelSource) => {
      const engine = createWorldEngine(getVoxel);
      const body = createBody(engine, STEP_HEIGHT);
      body.onStep = (newAABB) => {
        body.aabb = newAABB.clone();
      };
      const path: number[][] = [];
      for (let frame = 0; frame < SIMULATION_FRAMES; frame++) {
        applyMovement(body, Math.PI / 2);
        engine.update(DELTA_TIME);
        if (frame % 20 === 0) path.push(body.getPosition());
      }
      path.push(body.getPosition());
      return path;
    };
    const expected = run(fresh);
    // It climbed the plateau: the path means something.
    expect(expected[expected.length - 1][0]).toBeGreaterThan(WALL_X + 1);
    expect(expected[expected.length - 1][1]).toBeGreaterThan(BODY_MIN_Y + 0.4);
    expect(run(reused)).toEqual(expected);
  });
});
