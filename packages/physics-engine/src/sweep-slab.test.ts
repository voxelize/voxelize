import { AABB } from "@voxelize/aabb";
import { describe, expect, it } from "vitest";

import { Engine, sweep } from ".";

function slab(
  start: [number, number],
  end: [number, number],
  halfWidth: number,
  height = 1,
) {
  const box = new AABB(
    Math.min(start[0], end[0]) - halfWidth,
    1,
    Math.min(start[1], end[1]) - halfWidth,
    Math.max(start[0], end[0]) + halfWidth,
    1 + height,
    Math.max(start[1], end[1]) + halfWidth,
  );
  return Object.assign(box, { slab: { start, end, halfWidth } });
}

function bodyAt(x: number, z: number, y = 1 + Engine.EPSILON) {
  return new AABB(x - 0.3, y, z - 0.3, x + 0.3, y + 1.8, z + 0.3);
}

function scene(
  geometry: (x: number, z: number) => AABB[],
  barrier = -Infinity,
  ground: (x: number, z: number) => boolean = () => true,
) {
  return new Engine(
    (x, y, z) => {
      if (y === 0 && ground(x, z)) return [new AABB(x, 0, z, x + 1, 1, z + 1)];
      return y === 1 ? geometry(x, z) : [];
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
    () => barrier,
  );
}

// Each cell supplies two half spans and a square support. The corners of
// the support are flush with the two long sides of the angled spans.
function run(slope: number) {
  const r = 0.125;
  // Registry data rounds to f32, so the support can stand very slightly proud.
  const halfWidth = Math.fround(r * Math.SQRT2);
  return scene((x, z) => {
    const cx = x + 0.5;
    const cz = slope * cx;
    if (z !== Math.floor(cz)) return [];
    return [
      new AABB(cx - r, 1, cz - r, cx + r, 2, cz + r),
      slab([cx, cz], [x, x * slope], halfWidth),
      slab([cx, cz], [x + 1, (x + 1) * slope], halfWidth),
    ];
  }, 2.5);
}

describe("swept upright slabs", () => {
  it("keeps the tangent on exact corner hits at a joint", () => {
    const engine = scene(() => []);
    for (let quadrant = 0; quadrant < 4; ++quadrant) {
      const angle = ((quadrant + 0.5) * Math.PI) / 2;
      const nx = Math.cos(angle);
      const nz = Math.sin(angle);
      const pieces = [
        slab([5 * nz, -5 * nx], [0, 0], 0.1),
        slab([-5 * nz, 5 * nx], [0, 0], 0.1),
      ];
      for (const sign of [-1, 1]) {
        const d = sign * (0.3 * (Math.abs(nx) + Math.abs(nz)) + 0.1);
        const offset = d + sign * 0.25;
        const box = bodyAt(offset * nx + nz / 2, offset * nz - nx / 2);
        const v = [-0.5 * sign * nx - nz, 0, -0.5 * sign * nz + nx];
        engine.processCollisions(box, v, [], pieces);
        const x = box.minX + 0.3;
        const z = box.minZ + 0.3;
        expect(nx * x + nz * z).toBeCloseTo(d, 6);
        expect(nx * z - nz * x).toBeCloseTo(0.5, 6);
      }
    }
  });

  it("slides under single-axis input across joints and supports from both sides", () => {
    for (const slope of [-1, 1]) {
      const engine = run(slope);
      for (const sign of [-1, 1]) {
        const body = engine.addBody({
          aabb: bodyAt(-0.5 * sign, 0.5 * sign * slope),
          stepHeight: 0.6,
          friction: 0,
        });
        for (let i = 0; i < 100; i++) {
          body.velocity = [sign * 6, 0, 0];
          engine.update(1 / 60);
          const [x, y, z] = body.getPosition();
          expect(y).toBeCloseTo(1.9, 7);
          if (i < 1) continue;
          expect(x + slope * z).toBeCloseTo(sign * (i + 1) * 0.1, 7);
          expect(x - slope * z).toBeCloseTo(-sign * 0.85, 6);
          expect(body.velocity[0]).toBeCloseTo(sign * 3, 7);
          expect(body.velocity[2]).toBeCloseTo(sign * slope * 3, 7);
        }
        engine.removeBody(body);
      }
    }
  });

  it("reports the normal impulse once and releases the contact on retreat", () => {
    const engine = run(1);
    const impacts: number[][] = [];
    const body = engine.addBody({
      aabb: bodyAt(-0.5, 0.5),
      gravityMultiplier: 0,
      friction: 0.25,
      onCollide: (impact) => {
        if (impact) impacts.push(impact);
      },
    });
    body.velocity = [6, 0, 0];
    engine.update(0.05);
    expect(impacts[0][0]).toBeCloseTo(-3, 7);
    expect(impacts[0][2]).toBeCloseTo(3, 7);
    body.applyImpulse([2, 1, 0]);
    engine.update(0.05);
    expect(impacts).toHaveLength(1);
    // The normal impulse removes 1 from X and adds 1 to Z. Friction
    // reduces each tangent component once, leaving the jump untouched.
    expect(body.velocity[0]).toBeCloseTo(3.75, 7);
    expect(body.velocity[1]).toBeCloseTo(1, 7);
    expect(body.velocity[2]).toBeCloseTo(3.75, 7);
    body.velocity = [-4, 0, 0];
    engine.update(0.05);
    expect(body.atRestX).toBe(0);
    expect(body.atRestZ).toBe(0);
    expect(body.velocity[0]).toBeCloseTo(-4, 7);
  });

  it("blocks fast crossings at and between seams from both sides", () => {
    for (const slope of [-1, 1]) {
      const engine = run(slope);
      for (const sign of [-1, 1]) {
        for (let i = 0; i <= 20; i++) {
          const t = i / 20;
          const box = bodyAt(t - sign, (t + sign) * slope);
          const delta = [sign * 3, 0, -sign * slope * 3];
          expect(engine.isSweepClear(box, delta)).toBe(false);
          engine.processCollisions(box, delta, [0, 0, 0]);
          const x = box.minX + 0.3;
          const z = box.minZ + 0.3;
          expect(x - slope * z).toBeCloseTo(-sign * 0.85, 6);
          expect(x + slope * z).toBeCloseTo(2 * t, 7);
        }
      }
    }
  });

  it("projects onto a non-45-degree face and stops at a second, square obstacle", () => {
    const engine = scene(() => []);
    engine.addCollider([slab([-2, -1], [6, 3], 0.1)]);
    const body = engine.addBody({ aabb: bodyAt(0, 1), friction: 0 });
    body.velocity = [5, 0, 0];
    engine.update(0.5);
    expect(body.velocity[0]).toBeCloseTo(4, 7);
    expect(body.velocity[2]).toBeCloseTo(2, 7);
    engine.addCollider([new AABB(3, 1, -1, 4, 3, 5)]);
    body.velocity = [5, 0, 0];
    engine.update(0.5);
    expect(body.aabb.maxX).toBeCloseTo(3, 7);
    expect(body.velocity[0]).toBe(0);
  });

  it("respects the finite ends, top and underside, leaving bounding-box corners open", () => {
    const engine = scene(() => []);
    engine.addCollider([slab([0, 0], [2, 2], 0.1)]);
    expect(engine.isSweepClear(bodyAt(0, 2), [0.5, 0, 0])).toBe(true);
    expect(engine.isSweepClear(bodyAt(3, 1), [0, 0, 2])).toBe(true);
    expect(engine.isSweepClear(bodyAt(3, 3), [-2, 0, -2])).toBe(false);
    expect(engine.isSweepClear(bodyAt(0, 2, 3), [0, -1.25, 0])).toBe(true);
    const falling = bodyAt(1, 1, 3);
    engine.processCollisions(falling, [0, -2, 0], [0, 0, 0]);
    expect(falling.minY).toBeCloseTo(2, 7);
    expect(engine.isSweepClear(falling, [0.5, 0, 0.5])).toBe(true);
    const rising = new AABB(0.8, 3, 0.8, 1.2, 3.5, 1.2);
    engine.addCollider([slab([0, 0], [2, 2], 0.1).translate([0, 3, 0])]);
    engine.processCollisions(rising, [0, 2, 0], [0, 0, 0]);
    expect(rising.maxY).toBeCloseTo(4, 7);
  });

  it("allows automatic steps over low angled ledges unless a barrier forbids them", () => {
    for (const barrier of [-Infinity, 2.5]) {
      const engine = scene(() => [], barrier);
      engine.addCollider([slab([-2, -2], [2, 2], 0.2, 0.5)]);
      const body = engine.addBody({ aabb: bodyAt(-0.5, 0.5), stepHeight: 0.6 });
      body.velocity = [3, 0, -3];
      engine.update(1 / 20);
      expect(body.aabb.minY).toBeCloseTo(barrier > 0 ? 1 : 1.5, 7);
    }
  });

  it("slides along a low angled ledge when grazing it", () => {
    const engine = scene(() => []);
    engine.addCollider([slab([-2, -2], [2, 2], 0.2, 0.5)]);
    const body = engine.addBody({
      aabb: bodyAt(-0.45, 0.45),
      stepHeight: 0.6,
      friction: 0,
    });
    body.velocity = [6, 0, 5.5];
    engine.update(1 / 20);
    expect(body.aabb.minY).toBeCloseTo(1, 7);
    expect(body.velocity[0]).toBeCloseTo(5.75, 7);
    expect(body.velocity[2]).toBeCloseTo(5.75, 7);
  });

  it("cannot slip through a wall when its corner and a slope are hit together", () => {
    const side = slab([-5, 5], [5, -5], 0.2 / Math.SQRT2);
    const wall = new AABB(1, 1, -5, 2, 3, 5);
    for (const shapes of [
      [side, wall],
      [wall, side],
    ]) {
      const engine = scene(() => []);
      engine.addCollider(shapes);
      for (const x of [0.7, 0.7 - 1e-8, 0.7 + 1e-8]) {
        const body = engine.addBody({
          aabb: bodyAt(x, 1),
          gravityMultiplier: 0,
        });
        body.velocity = [0, 0.7, -3];
        engine.update(1);
        expect(body.aabb.maxX).toBeCloseTo(1, 8);
        expect(body.getPosition()[2]).toBeCloseTo(0.1, 7);
        expect(body.aabb.minY).toBeCloseTo(1.7, 7);
        expect(body.velocity).toEqual([0, 0.7, 0]);
        body.velocity = [-1, 0, 2];
        engine.update(0.1);
        expect(body.getPosition()[0]).toBeCloseTo(0.6, 7);
        expect(body.getPosition()[2]).toBeCloseTo(0.3, 7);
        engine.removeBody(body);
      }
    }
  });

  it("stops between two oblique sides without consuming vertical motion", () => {
    const engine = scene(() => []);
    engine.addCollider([
      slab([-2, 2], [2, -2], 0.2 / Math.SQRT2),
      slab([-2, 6], [2, -2], 0.2 / Math.sqrt(5)),
    ]);
    const body = engine.addBody({
      aabb: bodyAt(-0.5, 1.5),
      gravityMultiplier: 0,
    });
    body.velocity = [4, 0.7, -5];
    engine.update(1);
    const [x, y, z] = body.getPosition();
    expect(x).toBeCloseTo(0.1, 6);
    expect(z).toBeCloseTo(0.7, 6);
    expect(y).toBeCloseTo(2.6, 7);
    expect(body.velocity).toEqual([0, 0.7, 0]);
  });

  it("can leave a finite slab, then slide along a different wall and report its impact", () => {
    const engine = scene(() => []);
    engine.addCollider([
      slab([-2, -2], [0.5, 0.5], 0.2 / Math.SQRT2),
      new AABB(-5, 1, 2, 5, 3, 3),
    ]);
    for (const ticks of [[1], [0.1, 0.9]]) {
      const impacts: number[][] = [];
      const body = engine.addBody({
        aabb: bodyAt(-0.5, 0.5),
        gravityMultiplier: 0,
        onCollide: (impact) => {
          if (impact) impacts.push(impact);
        },
      });
      body.velocity = [5, 0, 0];
      for (const dt of ticks) engine.update(dt);
      expect(body.getPosition()[0]).toBeCloseTo(2.1, 6);
      expect(body.aabb.maxZ).toBeCloseTo(2, 7);
      expect(body.velocity[0]).toBeCloseTo(2.5, 7);
      expect(body.velocity[2]).toBe(0);
      if (ticks.length === 2) expect(impacts[1][2]).toBeCloseTo(-2.5, 7);
      engine.removeBody(body);
    }
  });

  it("accepts near-flush starts but lets a body placed inside walk out freely", () => {
    const engine = run(1);
    for (const direction of [-1, 1]) {
      const x = direction * 8192;
      const box = bodyAt(x, x + 0.85 - 1e-6);
      const tangent = [direction * 2, 0, direction * 2];
      expect(engine.isSweepClear(box, tangent)).toBe(true);
      expect(engine.isSweepClear(box, [1e-4, 0, 0])).toBe(false);
      const inside = bodyAt(x, x);
      expect(engine.isSweepClear(inside, [direction, 0, -direction])).toBe(
        true,
      );
    }
  });

  it("keeps an end-cap hit and its axis intact across reused voxel boxes", () => {
    const box = slab([0, 0], [2, 2], 0.1);
    const body = bodyAt(3, 3);
    let hit = false;
    sweep(
      (x, y, z) => {
        if (x === 1 && y === 1 && z === 1) return [box];
        if (x === 2 && y === 1 && z === 1) box.translate([10, 0, 0]);
        return [];
      },
      body,
      [-2, 0, -2],
      (distance, axis, dir, _leftover, voxel, obstacle) => {
        hit = true;
        expect(distance).toBeCloseTo(0.7 * Math.SQRT2, 7);
        expect([axis, dir]).toEqual([0, -1]);
        expect(voxel).toEqual([1, 1, 1]);
        expect(obstacle?.slab?.end).toEqual([2, 2]);
        return true;
      },
      false,
    );
    expect(hit).toBe(true);
    expect(body.minX).toBe(2.7);
  });

  it("uses the new wall after climbing and respects a low ceiling", () => {
    const low = slab([-3, -3], [3, 3], 0.2, 0.5);
    const tall = slab([-3, 4.2], [3, -1.8], 0.1);
    for (const roof of [false, true]) {
      const engine = scene(() => []);
      engine.addCollider([low, tall]);
      if (roof) engine.addCollider([new AABB(-1, 3.1, -1, 1, 4, 1)]);
      const body = engine.addBody({ aabb: bodyAt(-0.5, 0.5), stepHeight: 0.6 });
      body.velocity = [10, 0, -1];
      engine.update(0.1);
      expect(body.aabb.minY).toBeCloseTo(roof ? 1 : 1.5, 7);
      if (!roof) {
        expect(body.velocity[0]).toBeCloseTo(5.5, 7);
        expect(body.velocity[2]).toBeCloseTo(-5.5, 7);
      }
    }
  });

  it("lands without a phantom rise after clearing the whole ledge", () => {
    const engine = scene(() => []);
    engine.addCollider([slab([-3, -3], [3, 3], 0.2, 0.5)]);
    const body = engine.addBody({ aabb: bodyAt(-0.5, 0.5), stepHeight: 0.6 });
    body.velocity = [30, 0, 0];
    engine.update(0.1);
    expect(body.getPosition()[0]).toBeCloseTo(2.5, 7);
    expect(body.aabb.minY).toBeCloseTo(1, 7);
  });

  it("reports a barrier between a low side and a taller box sharing its voxel", () => {
    const shapes = [
      slab([0.1, 0.1], [0.9, 0.9], 0.1, 0.5),
      new AABB(0.7, 1, 0, 1, 2, 0.3),
    ];
    const engine = scene((x, z) => (x === 0 && z === 0 ? shapes : []), 1.75);
    const probe = engine.sweepObstruction(bodyAt(-0.1, 0.9), [1, 0, 0]);
    expect(probe?.top).toBe(2);
    expect(probe?.ledge).toBe(1.75);
  });

  it("rejects invalid slab dimensions without losing the previous collider", () => {
    const engine = scene(() => []);
    const item = engine.addCollider([slab([0, 0], [2, 2], 0.1)]);
    for (const width of [0, -0.1, Infinity, NaN]) {
      const bad = slab([0, 0], [2, 2], 0.1);
      bad.slab.halfWidth = width;
      expect(() => engine.updateCollider(item, [bad])).toThrow();
    }
    expect(() =>
      engine.updateCollider(item, [slab([0, 0], [0, 0], 0.1)]),
    ).toThrow();
    expect(engine.isSweepClear(bodyAt(0, 1), [2, 0, 0])).toBe(false);
  });
});

describe("crouch at a drop", () => {
  it("follows an angled top and stops at its finite end", () => {
    const engine = scene(
      () => [],
      -Infinity,
      () => false,
    );
    engine.addCollider([slab([-4, -4], [4, 4], 0.1).translate([0, -1, 0])]);
    const body = engine.addBody({ aabb: bodyAt(0, 0), friction: 0 });
    body.isCliffHanging = true;
    expect(engine.isDangerousDrop([0, 1, 0], 0.5)).toBe(false);
    expect(engine.isDangerousDrop([1, 1, 0], 0.5)).toBe(true);
    for (let i = 0; i < 220; ++i) {
      const [x, , z] = body.getPosition();
      body.velocity = [3, 0, 0];
      body.markActive();
      engine.update(1 / 60);
      const [nextX, y, nextZ] = body.getPosition();
      expect(Math.hypot(nextX - x, nextZ - z)).toBeLessThan(0.05001);
      expect(y).toBeCloseTo(1.9, 7);
      if (i === 59) {
        expect(nextX + nextZ).toBeCloseTo(3, 6);
        expect(body.velocity[0]).toBeCloseTo(1.5, 7);
        expect(body.velocity[2]).toBeCloseTo(1.5, 7);
      }
    }
    expect(body.getPosition()[0]).toBeCloseTo(4.17, 2);
    expect(body.velocity).toEqual([0, 0, 0]);
  });

  it("clips travel redirected onto an unrequested axis at the lip", () => {
    const engine = scene(
      () => [],
      -Infinity,
      (_x, z) => z < 1,
    );
    engine.addCollider([slab([-4, -4], [4, 4], 0.2 / Math.SQRT2)]);
    const body = engine.addBody({
      aabb: bodyAt(-0.5, 0.5),
      friction: 0,
      stepHeight: 0.6,
    });
    body.isCliffHanging = true;
    for (let i = 0; i < 60; ++i) {
      body.velocity = [3, 0, 0];
      body.markActive();
      engine.update(1 / 60);
    }
    const [x, y, z] = body.getPosition();
    expect(x).toBeCloseTo(0.3, 4);
    expect(y).toBeCloseTo(1.9, 7);
    expect(z).toBeCloseTo(1.1, 4);
    expect(body.velocity).toEqual([0, 0, 0]);
    body.isCliffHanging = false;
    for (let i = 0; i < 30; ++i) {
      body.velocity = [3, 0, 0];
      body.markActive();
      engine.update(1 / 60);
    }
    expect(body.aabb.minY).toBeLessThan(1);
  });

  it("keeps the tangent of a square edge and lets a crouching body land from the air", () => {
    const engine = scene(
      () => [],
      -Infinity,
      (_x, z) => z < 1,
    );
    const grounded = engine.addBody({ aabb: bodyAt(0, 0.5), friction: 0 });
    grounded.isCliffHanging = true;
    grounded.velocity = [5, 0, 5];
    engine.update(0.2);
    expect(grounded.getPosition()[0]).toBeCloseTo(1, 7);
    expect(grounded.getPosition()[2]).toBeCloseTo(1.1, 4);
    expect(grounded.velocity).toEqual([5, 0, 0]);
    const airborne = engine.addBody({ aabb: bodyAt(0, 1.5, 2), friction: 0 });
    airborne.isCliffHanging = true;
    airborne.velocity = [0, 0, -5];
    engine.update(0.2);
    expect(airborne.getPosition()[2]).toBeCloseTo(0.5, 7);
    expect(airborne.aabb.minY).toBeCloseTo(1, 7);
  });
});
