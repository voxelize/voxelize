import { AABB } from "@voxelize/aabb";
import { raycast } from "@voxelize/raycast";

import { Collider } from "./collider";
import { RigidBody } from "./rigid-body";
import { sweep, sweepAABB, sweepWithNormal } from "./sweep";

function approxEquals(a: number, b: number) {
  return Math.abs(a - b) < 1e-5;
}

/** Remove only motion into the face. Keep vertical motion and the tangent. */
function slideAlongFace(v: number[], nx: number, nz: number) {
  const into = Math.min(0, nx * v[0] + nz * v[2]);
  v[0] -= nx * into;
  v[2] -= nz * into;
}

type Slide = {
  velocity: number[];
  normal: [number, number] | null;
};

/**
 * Numeric slop granted on top of `stepHeight` when deciding whether an
 * obstruction is climbable. Bodies rest an epsilon above surfaces, so a
 * step exactly `stepHeight` tall measures a hair over it.
 */
const STEP_HEIGHT_SLOP = 1e-3;

/**
 * How far a box lifted onto a ledge is nudged into the face that stopped
 * it, to ask whether the lift freed it. Far wider than the seam a sweep
 * leaves between a box and what it hit, far thinner than any tread.
 */
const LEDGE_NUDGE = 1e-3;

/**
 * The side, in blocks, of the column cells colliders are indexed under.
 */
const COLLIDER_CELL_SIZE = 8;

function colliderCell(v: number) {
  return Math.floor(v / COLLIDER_CELL_SIZE);
}

/**
 * Throws unless `aabb` can be a collider's box. One with an infinite bound
 * would be indexed under endless cells, and an inverted or flat one is not
 * solid.
 */
function assertColliderBox(aabb: AABB) {
  const { minX, minY, minZ, maxX, maxY, maxZ } = aabb;
  if (aabb.slab) {
    const { start, end, halfWidth } = aabb.slab;
    const length = Math.hypot(end[0] - start[0], end[1] - start[1]);
    if (
      !(
        length > 0 &&
        Number.isFinite(length) &&
        halfWidth > 0 &&
        Number.isFinite(halfWidth)
      )
    ) {
      throw new Error("Invalid slab length or width.");
    }
  }
  const bounds = [minX, minY, minZ, maxX, maxY, maxZ];
  if (
    bounds.every(Number.isFinite) &&
    minX < maxX &&
    minY < maxY &&
    minZ < maxZ
  ) {
    return;
  }
  throw new Error(
    `A collider box needs finite bounds and min < max on every axis, got [minX, minY, minZ, maxX, maxY, maxZ] = [${bounds.join(", ")}].`,
  );
}

export type BodyOptions = {
  aabb: AABB;
  mass: number;
  friction: number;
  restitution: number;
  gravityMultiplier: number;
  onStep: (newAABB: AABB, resting: number[]) => void;
  onCollide: (impacts?: number[]) => void;
  /** Limit motion before the sweep. See {@link RigidBody.constrainVelocity}. */
  constrainVelocity?: RigidBody["constrainVelocity"];
  stepHeight: number;
  /**
   * Along-face to into-face motion ratio above which contact with an
   * obstruction counts as grazing: the body slides along it instead of
   * auto-stepping onto it. `4` skips approaches shallower than ~14°, so
   * brushing a ledge while walking past it does not pop the body onto it.
   * `0` disables the check and any blocked contact attempts a step.
   */
  stepGrazeRatio: number;
};

export type EngineOptions = {
  gravity: number[];
  minBounceImpulse: number;
  airDrag: number;
  fluidDrag: number;
  fluidDensity: number;
};

/**
 * The first voxel a box would touch travelling along a vector.
 */
export type SweepHit = {
  /** Distance travelled before contact. */
  distance: number;
  /** Axis of the face hit: 0 = x, 1 = y, 2 = z. */
  axis: number;
  /** Sign of travel along that axis at contact. */
  dir: number;
  /** Voxel coordinates of the block hit. */
  voxel: number[];
  /**
   * World-space top of the tallest collision box in that voxel, or of the
   * voxel's barrier when that stands higher (see {@link Engine.voxelTop}).
   */
  top: number;
  /**
   * World-space plane the swept box's feet have to reach to carry on past
   * that voxel: a stair's tread when met from the front, `top` when nothing
   * lower frees the box (see {@link Engine.ledgeTop}). Equal to `top` for a
   * floor or ceiling hit.
   */
  ledge: number;
};

export class Engine {
  public bodies: RigidBody[] = [];

  public static EPSILON = 1e-10;

  /**
   * Colliders by the column cells they reach into, `cx` then `cz`. Numbers,
   * not string keys: every voxel a sweep or a raycast visits is looked up
   * here.
   */
  private colliderCells = new Map<number, Map<number, Set<Collider>>>();

  constructor(
    private getVoxelAABBs: (vx: number, vy: number, vz: number) => AABB[],
    private testFluid: (vx: number, vy: number, vz: number) => boolean,
    private getClimbableAABBs: (vx: number, vy: number, vz: number) => AABB[],
    private getVoxelStage: (vx: number, vy: number, vz: number) => number,
    private getFluidFlowForce: (vx: number, vy: number, vz: number) => number,
    public options: EngineOptions,
    /**
     * World-space top of a voxel's barrier: how high other bodies (a
     * server's simulated ones) find it standing, above the boxes
     * `getVoxelAABBs` gives these. `-Infinity` where the voxel has none.
     * These bodies never collide with it; only {@link Engine.voxelTop}
     * reads it.
     */
    private getBarrierTop: (
      vx: number,
      vy: number,
      vz: number,
    ) => number = () => -Infinity,
  ) {}

  addBody = (options: Partial<BodyOptions>) => {
    const defaultOptions = {
      aabb: new AABB(0, 0, 0, 1, 1, 1),
      mass: 1,
      friction: 1,
      restitution: 0,
      gravityMultiplier: 1,
      stepHeight: 0.0,
      stepGrazeRatio: 4.0,
    };

    const {
      aabb,
      mass,
      friction,
      restitution,
      gravityMultiplier,
      stepHeight,
      stepGrazeRatio,
      constrainVelocity,
      onStep,
      onCollide,
    } = {
      ...defaultOptions,
      ...options,
    };

    const b = new RigidBody(
      aabb,
      mass,
      friction,
      restitution,
      gravityMultiplier,
      stepHeight,
      onStep,
      onCollide,
    );
    b.stepGrazeRatio = stepGrazeRatio;
    b.constrainVelocity = constrainVelocity;
    this.bodies.push(b);
    return b;
  };

  removeBody = (body: RigidBody) => {
    const i = this.bodies.indexOf(body);
    if (i < 0) return undefined;
    this.bodies.splice(i, 1);
  };

  /**
   * Add solid boxes, in world space, that bodies collide with exactly as
   * they collide with blocks: a body stops at a face, stands on a top and
   * steps up a low ledge, and the engine's probes (auto-step, look-ahead
   * sweeps, ledge raycasts, sleep checks) all see them. A collider that
   * moves or appears around a body doesn't push it out; the body walks out
   * of it freely, as out of a block placed around it.
   *
   * @example
   * ```ts
   * import { AABB } from "@voxelize/aabb";
   *
   * // A 2x3x2 crate standing at the origin, solid to the player.
   * const crate = world.physics.addCollider([new AABB(0, 0, 0, 2, 3, 2)]);
   *
   * // Move it, or take it away.
   * world.physics.updateCollider(crate, [new AABB(4, 0, 0, 6, 3, 2)]);
   * world.physics.removeCollider(crate);
   * ```
   */
  addCollider = (aabbs: readonly AABB[]) => {
    const collider = new Collider();
    this.updateCollider(collider, aabbs);
    return collider;
  };

  /**
   * Replace a collider's boxes (world space, copied), e.g. to move it, or to
   * put back one taken out by {@link Engine.removeCollider}. Throws, leaving
   * the collider as it was, on a box without finite bounds and a positive
   * size on every axis.
   */
  updateCollider = (collider: Collider, aabbs: readonly AABB[]) => {
    for (const aabb of aabbs) assertColliderBox(aabb);
    this.unindexCollider(collider);
    collider.aabbs = aabbs.map((aabb) => aabb.clone());
    this.indexCollider(collider);
  };

  /**
   * Take a collider out, so bodies pass where it stood.
   */
  removeCollider = (collider: Collider) => {
    this.unindexCollider(collider);
    collider.aabbs = [];
  };

  private indexCollider = (collider: Collider) => {
    const cells: number[] = [];
    for (const aabb of collider.aabbs) {
      const maxCx = colliderCell(aabb.maxX);
      const maxCz = colliderCell(aabb.maxZ);
      for (let cx = colliderCell(aabb.minX); cx <= maxCx; cx++) {
        let column = this.colliderCells.get(cx);
        if (!column) {
          column = new Map();
          this.colliderCells.set(cx, column);
        }
        for (let cz = colliderCell(aabb.minZ); cz <= maxCz; cz++) {
          let colliders = column.get(cz);
          if (!colliders) {
            colliders = new Set();
            column.set(cz, colliders);
          }
          if (colliders.has(collider)) continue;
          colliders.add(collider);
          cells.push(cx, cz);
        }
      }
    }
    collider.cells = cells;
  };

  private unindexCollider = (collider: Collider) => {
    const { cells } = collider;
    for (let i = 0; i < cells.length; i += 2) {
      const column = this.colliderCells.get(cells[i]);
      const colliders = column?.get(cells[i + 1]);
      if (!column || !colliders) continue;
      colliders.delete(collider);
      if (colliders.size > 0) continue;
      column.delete(cells[i + 1]);
      if (column.size === 0) this.colliderCells.delete(cells[i]);
    }
    collider.cells = [];
  };

  /**
   * The solid boxes in a voxel: the block's own, and those of any collider
   * reaching into it. Every sweep, step, sleep check and ledge raycast goes
   * through here, so colliders are solid to all of them.
   */
  private getVoxel = (vx: number, vy: number, vz: number) => {
    const voxels = this.getVoxelAABBs(vx, vy, vz);
    if (this.colliderCells.size === 0) return voxels;

    const colliders = this.colliderCells
      .get(colliderCell(vx))
      ?.get(colliderCell(vz));
    if (!colliders) return voxels;

    // A probe may ask with a fractional coordinate (the cliff check does);
    // it names the voxel it falls in, as it does for the block's boxes.
    const x = Math.floor(vx);
    const y = Math.floor(vy);
    const z = Math.floor(vz);

    let boxes: AABB[] | null = null;
    for (const collider of colliders) {
      for (const aabb of collider.aabbs) {
        if (
          aabb.maxX <= x ||
          aabb.minX >= x + 1 ||
          aabb.maxY <= y ||
          aabb.minY >= y + 1 ||
          aabb.maxZ <= z ||
          aabb.minZ >= z + 1
        ) {
          continue;
        }
        // Copy before adding: the voxel callback may hand out a cached array.
        if (!boxes) boxes = voxels.slice();
        boxes.push(aabb);
      }
    }

    return boxes ?? voxels;
  };

  update = (dt: number) => {
    const noGravity = approxEquals(
      0,
      this.options.gravity[0] ** 2 +
        this.options.gravity[1] ** 2 +
        this.options.gravity[2] ** 2,
    );
    this.bodies.forEach((b) => this.iterateBody(b, dt, noGravity));
  };

  iterateBody = (body: RigidBody, dt: number, noGravity: boolean) => {
    const oldResting = [...body.resting];

    // treat bodies with <= mass as static
    if (body.mass <= 0) {
      body.velocity = [0, 0, 0];
      body.forces = [0, 0, 0];
      body.impulses = [0, 0, 0];
      return;
    }

    // skip bodies if static or no velocity/forces/impulses
    const localNoGrav = noGravity || body.gravityMultiplier === 0;
    if (this.isBodyAsleep(body, dt, localNoGrav)) return;
    body.sleepFrameCount--;

    // check if under water, if so apply buoyancy and drag forces
    this.applyFluidForces(body);

    // check if on climbable block, if so reduce gravity
    this.applyClimbableForces(body);

    // semi-implicit Euler integration

    // a = f/m + gravity*gravityMultiplier
    // zero gravity when on climbable - controls handle vertical movement
    const effectiveGravityMult = body.onClimbable ? 0 : body.gravityMultiplier;
    const a = [
      body.forces[0] / body.mass +
        this.options.gravity[0] * effectiveGravityMult,
      body.forces[1] / body.mass +
        this.options.gravity[1] * effectiveGravityMult,
      body.forces[2] / body.mass +
        this.options.gravity[2] * effectiveGravityMult,
    ];

    // dv = i/m + a*dt
    // v1 = v0 + dv
    const dv = [
      body.impulses[0] / body.mass + a[0] * dt,
      body.impulses[1] / body.mass + a[1] * dt,
      body.impulses[2] / body.mass + a[2] * dt,
    ];
    body.velocity = [
      body.velocity[0] + dv[0],
      body.velocity[1] + dv[1],
      body.velocity[2] + dv[2],
    ];

    // apply friction based on change in velocity this frame
    if (body.friction) {
      this.applyFrictionByAxis(0, body, dv);
      this.applyFrictionByAxis(1, body, dv);
      this.applyFrictionByAxis(2, body, dv);
    }

    // linear air or fluid friction - effectively v *= drag
    // body settings override global settings
    let drag = body.airDrag >= 0 ? body.airDrag : this.options.airDrag;
    if (body.inFluid) {
      drag = body.fluidDrag >= 0 ? body.fluidDrag : this.options.fluidDrag;
      drag *= body.fluidDragMultiplier;
      drag *= 1 - (1 - body.ratioInFluid) ** 2;
    }
    const mult = Math.max(1 - (drag * dt) / body.mass, 0);
    body.velocity = [
      body.velocity[0] * mult,
      body.velocity[1] * mult,
      body.velocity[2] * mult,
    ];
    body.constrainVelocity?.(body, dt);

    // x1-x0 = v1*dt
    const dx = [
      body.velocity[0] * dt,
      body.velocity[1] * dt,
      body.velocity[2] * dt,
    ];

    // clear forces and impulses for next timestep
    body.forces = [0, 0, 0];
    body.impulses = [0, 0, 0];

    // cache old position for use in autostepping
    const tmpBox: AABB = body.aabb.clone();

    // sweeps aabb along dx and accounts for collisions
    let slide = this.resolveCollisions(
      body.aabb,
      dx,
      body.resting,
      [],
      body.velocity,
    );

    if (body.stepHeight > 0) {
      const step = this.tryAutoStepping(body, tmpBox.clone(), dx);
      if (step !== undefined) slide = step;
    }

    // Collision impacts. b.resting shows which axes had collisions:
    const impacts = [0, 0, 0];
    const previous = body.angledContact;
    body.angledContact = slide?.normal ?? null;
    const changedFace =
      previous && body.angledContact
        ? !approxEquals(previous[0], body.angledContact[0]) ||
          !approxEquals(previous[1], body.angledContact[1])
        : previous !== body.angledContact;

    for (let i = 0; i < 3; ++i) {
      if (body.resting[i] || (i !== 1 && slide)) {
        const after = i !== 1 && slide ? slide.velocity[i] : 0;
        // Both signs can stay set while the body hits a new wall.
        if (!oldResting[i] || (i !== 1 && changedFace))
          impacts[i] = after - body.velocity[i];
        body.velocity[i] = after;
      }
    }

    this.tryCliffHanging(body, tmpBox, dx);

    const mag = Math.sqrt(impacts[0] ** 2 + impacts[1] ** 2 + impacts[2] ** 2);
    if (mag > 0.001) {
      // epsilon
      // send collision event - allows client to optionally change
      // body's restitution depending on what terrain it hit
      // event argument is impulse J = m * dv
      impacts[0] = impacts[0] * body.mass;
      impacts[1] = impacts[1] * body.mass;
      impacts[2] = impacts[2] * body.mass;

      if (body.onCollide) body.onCollide(impacts);

      // bounce depending on restitution and minBounceImpulse
      if (body.restitution > 0 && mag > this.options.minBounceImpulse) {
        impacts[0] = impacts[0] * body.restitution;
        impacts[1] = impacts[1] * body.restitution;
        impacts[2] = impacts[2] * body.restitution;
        body.applyImpulse(impacts);
      }
    }

    // sleep check
    const vsq =
      body.velocity[0] ** 2 + body.velocity[1] ** 2 + body.velocity[2] ** 2;
    if (vsq > 1e-5) body.markActive();
  };

  tryCliffHanging: (body: RigidBody, oldBox: AABB, dx: number[]) => boolean = (
    body,
    oldBox,
  ) => {
    if (!body.isCliffHanging || body.resting[1] >= 0) return false;
    // Landing and stepping have already chosen their new support level.
    // The path in the air before landing did not need ground underneath.
    if (!approxEquals(body.aabb.minY, oldBox.minY)) return false;

    // A wall can turn a pure X input into XZ travel. Use the actual path
    // after collision and stepping, then trim only the unsupported part.
    const box = body.aabb;
    const dx = box.minX - oldBox.minX;
    const dz = box.minZ - oldBox.minZ;
    const distance = Math.max(Math.abs(dx), Math.abs(dz));
    if (distance < Engine.EPSILON) return false;
    const drop = (body.stepHeight || 0.5) + 0.1;
    const inset = Math.min(0.2, oldBox.width * 0.4, oldBox.depth * 0.4);
    const feet = new AABB(
      oldBox.minX + inset,
      box.minY - drop,
      oldBox.minZ + inset,
      oldBox.maxX - inset,
      box.minY,
      oldBox.maxZ - inset,
    );
    // Don't skip a gap on a long tick. At walking speed this is one test.
    const steps = Math.ceil(distance / 0.2);
    for (let i = 0; i < steps; ++i) {
      feet.translate([dx / steps, 0, dz / steps]);
      const edge = this.supportEdge(feet, dx / steps, dz / steps);
      if (edge === "supported") continue;
      if (!edge) {
        // Already overhanging when crouch began. A full footprint still
        // allows returning to solid ground without snapping the body.
        if (feet.width < oldBox.width - Engine.EPSILON) {
          feet.minX -= inset;
          feet.maxX += inset;
          feet.minZ -= inset;
          feet.maxZ += inset;
          if (this.supportEdge(feet, 0, 0) === "supported") continue;
        }
        box.translate([-dx, 0, -dz]);
        body.velocity[0] = body.velocity[2] = 0;
        return true;
      }
      const { nx, nz, h } = edge;
      const outward = dx * nx + dz * nz;
      const fraction = Math.max(0, (i + 1 - h) / steps - 1e-5 / outward);
      const excess = (1 - fraction) * outward;
      const motion = [dx - excess * nx, 0, dz - excess * nz];
      feet.translate([
        motion[0] - (dx * (i + 1)) / steps,
        0,
        motion[2] - (dz * (i + 1)) / steps,
      ]);
      if (
        this.supportEdge(feet, 0, 0) === "supported" &&
        this.isSweepClear(oldBox, motion)
      ) {
        // The edge can itself run at an angle. Slide along it while the
        // path remains clear and there's still something underfoot.
        box.translate([-excess * nx, 0, -excess * nz]);
        slideAlongFace(body.velocity, -nx, -nz);
      } else {
        // The tangent runs into a wall or beyond a finite end.
        box.translate([dx * (fraction - 1), 0, dz * (fraction - 1)]);
        body.velocity[0] = body.velocity[2] = 0;
      }
      return true;
    }
    return false;
  };

  // If the inset feet have left their support, sweeping them back gives its
  // edge and its outward normal, even on a thin, angled or split surface.
  private supportEdge(feet: AABB, dx: number, dz: number) {
    const hx = feet.width / 2;
    const hz = feet.depth / 2;
    const x = feet.minX + hx;
    const z = feet.minZ + hz;
    const reverse = [-dx, 0, -dz];
    let edge: { h: number; nx: number; nz: number } | undefined;
    for (
      let vx = Math.floor(feet.minX) - 1;
      vx <= Math.floor(feet.maxX) + 1;
      ++vx
    ) {
      for (
        let vz = Math.floor(feet.minZ) - 1;
        vz <= Math.floor(feet.maxZ) + 1;
        ++vz
      ) {
        for (
          let vy = Math.floor(feet.minY) - 1;
          vy <= Math.floor(feet.maxY);
          ++vy
        ) {
          for (const floor of this.getVoxel(vx, vy, vz)) {
            if (
              floor.maxY < feet.minY ||
              floor.maxY > feet.maxY + Engine.EPSILON
            )
              continue;
            if (floor.intersectsFootprint(x, z, hx, hz))
              return "supported" as const;
            if (!floor.intersectsFootprint(x - dx, z - dz, hx, hz)) continue;
            const hit = sweepAABB(feet, floor, reverse);
            if (hit.h < (edge?.h ?? 1))
              edge = { h: hit.h, nx: hit.nx, nz: hit.nz };
          }
        }
      }
    }
    return edge;
  }

  private cliffAxis(box: AABB, y: number, axis: number, positive: boolean) {
    const feet = box.clone();
    feet.minY = y - 1e-4;
    feet.maxY = y;
    const step = positive ? 1 : -1;
    feet.translateAxis(axis, step);
    const edge = this.supportEdge(
      feet,
      axis === 0 ? step : 0,
      axis === 2 ? step : 0,
    );
    if (!edge || edge === "supported") return null;
    return (
      (positive ? box.getMin(axis) : box.getMax(axis)) + step * (1 - edge.h)
    );
  }

  findCliffX = (box: AABB, footY: number, isPx: boolean) =>
    this.cliffAxis(box, footY, 0, isPx);

  findCliffVz = (box: AABB, footY: number, isPz: boolean) =>
    this.cliffAxis(box, footY, 2, isPz);

  isRaycastEmpty = (voxel: number[], direction: number[]) => {
    const result = raycast(this.getVoxel, voxel, direction, Engine.EPSILON * 3);
    return !result;
  };

  isDangerousDrop = (position: number[], stepHeight: number): boolean => {
    const checkDistance = stepHeight + 0.1;
    const result = raycast(this.getVoxel, position, [0, -1, 0], checkDistance);
    return !result;
  };

  isEmpty = (voxel: number[]) => {
    const result = this.getVoxel(voxel[0], voxel[1], voxel[2]);
    return result.length === 0;
  };

  /**
   * The height of the fluid's surface over the column `applyFluidForces`
   * reads for `box` (the one under its minimum corner), climbing the fluid
   * from its feet: `null` when its feet are not in fluid, `Infinity` when
   * the fluid still goes on `reach` blocks above its top.
   */
  fluidSurfaceOver = (box: AABB, reach: number): number | null => {
    const cx = Math.floor(box.minX);
    const cz = Math.floor(box.minZ);
    let cy = Math.floor(box.minY);
    if (!this.testFluid(cx, cy, cz)) return null;
    const limit = box.maxY + reach;
    while (this.testFluid(cx, cy + 1, cz)) {
      cy++;
      if (cy >= limit) return Infinity;
    }
    return cy + 1;
  };

  applyFluidForces = (body: RigidBody) => {
    const box = body.aabb;
    const cx = Math.floor(box.minX);
    const cz = Math.floor(box.minZ);
    const y0 = Math.floor(box.minY);
    const y1 = Math.floor(box.maxY);

    const feetInFluid = this.testFluid(cx, y0, cz);
    const headInFluid = this.testFluid(cx, y1, cz);

    if (!feetInFluid && !headInFluid) {
      body.inFluid = false;
      body.ratioInFluid = 0;
      return;
    }

    let ratioInFluid: number;

    if (feetInFluid) {
      let submerged = 1;
      let cy = y0 + 1;
      while (cy <= y1 && this.testFluid(cx, cy, cz)) {
        submerged++;
        cy++;
      }
      const fluidLevel = y0 + submerged;
      const heightInFluid = fluidLevel - box.minY;
      ratioInFluid = heightInFluid / (box.maxY - box.minY);
      if (ratioInFluid > 1) ratioInFluid = 1;
    } else {
      let submergedFromTop = 1;
      let cy = y1 - 1;
      while (cy >= y0 && this.testFluid(cx, cy, cz)) {
        submergedFromTop++;
        cy--;
      }
      const fluidBottom = y1 - submergedFromTop + 1;
      const heightInFluid = box.maxY - fluidBottom;
      ratioInFluid = heightInFluid / (box.maxY - box.minY);
      if (ratioInFluid > 1) ratioInFluid = 1;
      if (ratioInFluid < 0) ratioInFluid = 0;
    }

    body.inFluid = true;
    body.ratioInFluid = ratioInFluid;

    // Buoyancy is gravity's counterpart, so it scales with the same
    // multiplier: a body flying under zero gravity hangs where it is
    // instead of being shoved to the surface.
    const effectiveGravityMult = body.onClimbable ? 0 : body.gravityMultiplier;

    if (body.isSwimming) {
      const neutralBuoyancyY =
        -body.mass *
        this.options.gravity[1] *
        effectiveGravityMult *
        ratioInFluid *
        body.fluidBuoyancyMultiplier;
      body.applyForce([0, neutralBuoyancyY, 0]);
    } else {
      const vol =
        (box.maxX - box.minX) * (box.maxY - box.minY) * (box.maxZ - box.minZ);
      const displaced = vol * ratioInFluid;
      const scale =
        -this.options.fluidDensity *
        displaced *
        effectiveGravityMult *
        body.fluidBuoyancyMultiplier;
      const f = [
        this.options.gravity[0] * scale,
        this.options.gravity[1] * scale,
        this.options.gravity[2] * scale,
      ];
      body.applyForce(f);
    }

    const fluidFlowForce = this.getFluidFlowForce(cx, y0, cz);
    if (fluidFlowForce > 0) {
      const currentStage = this.getVoxelStage(cx, y0, cz);
      let flowDirX = 0;
      let flowDirZ = 0;

      const neighbors = [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ];

      for (const [dx, dz] of neighbors) {
        const nx = cx + dx;
        const nz = cz + dz;
        if (this.testFluid(nx, y0, nz)) {
          const neighborStage = this.getVoxelStage(nx, y0, nz);
          if (neighborStage > currentStage) {
            flowDirX += dx;
            flowDirZ += dz;
          }
        }
      }

      const flowLen = Math.sqrt(flowDirX * flowDirX + flowDirZ * flowDirZ);
      if (flowLen > 0) {
        flowDirX /= flowLen;
        flowDirZ /= flowLen;
        const effectiveRatio = Math.max(ratioInFluid, 0.3);
        const forceMag = fluidFlowForce * effectiveRatio;
        body.applyForce([flowDirX * forceMag, 0, flowDirZ * forceMag]);
      }
    }
  };

  applyClimbableForces = (body: RigidBody) => {
    const box = body.aabb;
    const minVx = Math.floor(box.minX);
    const maxVx = Math.floor(box.maxX);
    const minVy = Math.floor(box.minY);
    const maxVy = Math.floor(box.maxY);
    const minVz = Math.floor(box.minZ);
    const maxVz = Math.floor(box.maxZ);

    let intersectsClimbable = false;

    for (let vx = minVx; vx <= maxVx && !intersectsClimbable; vx++) {
      for (let vy = minVy; vy <= maxVy && !intersectsClimbable; vy++) {
        for (let vz = minVz; vz <= maxVz && !intersectsClimbable; vz++) {
          const climbableAABBs = this.getClimbableAABBs(vx, vy, vz);
          for (const climbableAABB of climbableAABBs) {
            if (box.intersects(climbableAABB)) {
              intersectsClimbable = true;
              break;
            }
          }
        }
      }
    }

    body.onClimbable = intersectsClimbable;

    let hasClimbableAtFeet = false;
    if (intersectsClimbable) {
      const feetY = Math.floor(box.minY + 0.1);
      for (let vx = minVx; vx <= maxVx && !hasClimbableAtFeet; vx++) {
        for (let vz = minVz; vz <= maxVz && !hasClimbableAtFeet; vz++) {
          const climbableAABBs = this.getClimbableAABBs(vx, feetY, vz);
          if (climbableAABBs.length > 0) {
            hasClimbableAtFeet = true;
          }
        }
      }
    }
    body.climbableAbove = hasClimbableAtFeet;
  };

  applyFrictionByAxis = (axis: number, body: RigidBody, dvel: number[]) => {
    // One oblique contact reports both horizontal signs. Apply its friction
    // once along the horizontal tangent, leaving jump speed unchanged.
    if (axis !== 1 && body.angledContact) {
      if (axis === 2) return;
      const [nx, nz] = body.angledContact;
      const inward = -(dvel[0] * nx + dvel[2] * nz);
      if (inward <= 0) return;
      const tangent = body.velocity[2] * nx - body.velocity[0] * nz;
      const drag =
        Math.sign(tangent) *
        Math.min(Math.abs(tangent), inward * body.friction);
      body.velocity[0] += nz * drag;
      body.velocity[2] -= nx * drag;
      return;
    }
    // friction applies only if moving into a touched surface
    const restDir = body.resting[axis];
    const vNormal = dvel[axis];
    if (restDir === 0) return;
    if (restDir * vNormal <= 0) return;

    // current vel lateral to friction axis
    const lateralVel = [...body.velocity];
    lateralVel[axis] = 0;
    const vCurr = Math.sqrt(
      lateralVel[0] ** 2 + lateralVel[1] ** 2 + lateralVel[2] ** 2,
    );
    if (approxEquals(vCurr, 0)) return;

    // treat current change in velocity as the result of a pseudoforce
    //        Fpseudo = m*dv/dt
    // Base friction force on normal component of the pseudoforce
    //        Ff = u * Fnormal
    //        Ff = u * m * dvnormal / dt
    // change in velocity due to friction force
    //        dvF = dt * Ff / m
    //            = dt * (u * m * dvnormal / dt) / m
    //            = u * dvnormal
    const dvMax = Math.abs(body.friction * vNormal);

    // decrease lateral vel by dvMax (or clamp to zero)
    const scalar = vCurr > dvMax ? (vCurr - dvMax) / vCurr : 0;

    // For horizontal wall collisions (X or Z axis), only apply friction to horizontal movement
    // Don't reduce Y velocity when sliding against walls - this allows proper jumping
    if (axis === 0) {
      // X collision: only reduce Z velocity, not Y
      body.velocity[2] *= scalar;
    } else if (axis === 2) {
      // Z collision: only reduce X velocity, not Y
      body.velocity[0] *= scalar;
    } else {
      // Y collision (floor/ceiling): reduce both X and Z
      body.velocity[0] *= scalar;
      body.velocity[2] *= scalar;
    }
  };

  /**
   * World-space top of the tallest collision box in a voxel, raised to its
   * barrier when that stands higher, or `-Infinity` when the voxel has no
   * box. Automatic moves plan with this (auto-step, auto-jump, a swim exit),
   * so they never carry a body over a barrier it could only clear with a
   * jump it chose to make.
   */
  voxelTop = (voxel: number[]): number => {
    let top = -Infinity;
    for (const a of this.getVoxel(voxel[0], voxel[1], voxel[2])) {
      if (a.maxY > top) top = a.maxY;
    }
    if (top === -Infinity) return top;
    return Math.max(top, this.getBarrierTop(voxel[0], voxel[1], voxel[2]));
  };

  /**
   * World-space plane the feet of `box` have to reach to carry on past the
   * `voxel` it is pressed against on `axis`, travelling `dir` along it.
   *
   * A voxel is not always one box: a stair is a low tread in front of a
   * taller back. Met from the front the tread is all there is to climb; met
   * from the side or the back it is the whole block. So this is the lowest
   * box top in the voxel that frees the box once it is lifted there, and
   * the voxel's tallest (see {@link voxelTop}) when none does. A barrier is
   * never ducked: a voxel whose barrier stands over its boxes answers with
   * the barrier. Auto-stepping and auto-jump both measure a rise with this,
   * so what one refuses as too tall is exactly what the other takes.
   */
  ledgeTop = (
    box: AABB,
    voxel: number[],
    axis: number,
    dir: number,
  ): number => {
    const boxes = this.getVoxel(voxel[0], voxel[1], voxel[2]);

    let tallest = -Infinity;
    for (const a of boxes) {
      if (a.maxY > tallest) tallest = a.maxY;
    }
    if (tallest === -Infinity) return tallest;

    const barrier = this.getBarrierTop(voxel[0], voxel[1], voxel[2]);
    if (barrier > tallest) return barrier;
    if (boxes.length < 2) return tallest;

    const nudge = [0, 0, 0];
    nudge[axis] = dir * LEDGE_NUDGE;

    // Lowest top first, each one the next above the last tried.
    let tried = box.minY;
    for (;;) {
      let next = tallest;
      for (const a of boxes) {
        if (a.maxY > tried && a.maxY < next) next = a.maxY;
      }
      if (next >= tallest) return tallest;

      const lifted = box
        .clone()
        .translate([0, next - box.minY + Engine.EPSILON, 0]);
      if (this.isSweepClear(lifted, nudge)) return Math.max(next, barrier);
      tried = next;
    }
  };

  /**
   * The first voxel `box` would touch travelling along `vector`, or `null`
   * when the path is clear. `box` is not moved. Look-ahead probes (auto-jump
   * scanning for a ledge before the body reaches it) build on this.
   */
  sweepObstruction = (box: AABB, vector: number[]): SweepHit | null => {
    let hit: SweepHit | null = null;

    // The copy travels to the point of contact, where the ledge is measured.
    const swept = box.clone();
    sweep(this.getVoxel, swept, vector, (dist, axis, dir, _leftover, voxel) => {
      if (voxel && voxel.length === 3) {
        const top = this.voxelTop(voxel);
        hit = {
          distance: dist,
          axis,
          dir,
          voxel,
          top,
          ledge: axis === 1 ? top : this.ledgeTop(swept, voxel, axis, dir),
        };
      }
      return true;
    });

    return hit;
  };

  /**
   * Whether `box` can travel the whole of `vector` without touching a voxel.
   * `box` is not moved.
   */
  isSweepClear = (box: AABB, vector: number[]): boolean => {
    let clear = true;

    sweep(
      this.getVoxel,
      box.clone(),
      vector,
      () => {
        clear = false;
        return true;
      },
      false,
    );

    return clear;
  };

  processCollisions = (
    box: AABB,
    velocity: number[],
    resting: number[],
    extras: AABB[] = [],
  ) => {
    this.resolveCollisions(box, velocity, resting, extras);
  };

  private resolveCollisions = (
    box: AABB,
    velocity: number[],
    resting: number[],
    extras: AABB[],
    bodyVelocity?: number[],
  ): Slide | null => {
    resting[0] = 0;
    resting[1] = 0;
    resting[2] = 0;

    // The velocity at the end of the sweep must follow the same sequence
    // of contact planes as the remaining displacement. The axis-only path
    // already gets this from resting[] and needs no extra copy.
    let slide: Slide | null = null;
    let lastX = 0,
      lastZ = 0,
      priorX = 0,
      priorZ = 0;
    sweepWithNormal(
      this.getVoxel,
      box,
      velocity,
      function (_, axis, dir, vec, _voxel, _box, nx, nz, padding) {
        if (axis === 1) {
          resting[axis] = dir;
          vec[axis] = 0;
          return false;
        }
        // A -> B -> A confirms an inside corner. Two contacts alone
        // could just be a second obstacle beyond the end of a short slab.
        // Repeated projections would consume the iteration budget and
        // also drop the rest of the body's vertical motion.
        if (
          nx * priorX + nz * priorZ > 1 - Engine.EPSILON &&
          nx * lastX + nz * lastZ < 0
        ) {
          // Stay on the new plane. Its outward nudge would put the body
          // just inside the previous wall at an acute angle.
          box.translate([-nx * padding, 0, -nz * padding]);
          resting[0] = -Math.sign(Math.abs(nx) > Math.abs(lastX) ? nx : lastX);
          resting[2] = -Math.sign(Math.abs(nz) > Math.abs(lastZ) ? nz : lastZ);
          vec[0] = vec[2] = 0;
          if (slide) {
            slide.velocity[0] = slide.velocity[2] = 0;
            slide.normal = null;
          }
          return false;
        }
        priorX = lastX;
        priorZ = lastZ;
        lastX = nx;
        lastZ = nz;
        if (nx && nz) {
          slideAlongFace(vec, nx, nz);
          if (bodyVelocity) {
            if (!slide) {
              slide = {
                velocity: [
                  resting[0] ? 0 : bodyVelocity[0],
                  0,
                  resting[2] ? 0 : bodyVelocity[2],
                ],
                normal: null,
              };
            }
            slideAlongFace(slide.velocity, nx, nz);
            slide.normal = [nx, nz];
          }
          resting[0] = -Math.sign(nx);
          resting[2] = -Math.sign(nz);
        } else {
          resting[axis] = dir;
          vec[axis] = 0;
          if (slide) {
            slide.velocity[axis] = 0;
            slide.normal = null;
            resting[2 - axis] = 0;
          }
        }
        return false;
      },
      true,
      100,
      extras,
    );
    return slide;
  };

  /**
   * Lift a grounded body onto the obstruction that just blocked its X/Z
   * motion, when that obstruction is no taller than `body.stepHeight`.
   *
   * The trial runs on `oldBox`, a scratch copy of the pre-move box: sweep to
   * the obstruction, rise to its top, replay the leftover X/Z motion up
   * there, and drop back onto whatever is underneath. `body.aabb` stays at
   * its post-collision position unless the step commits, and a committed
   * step is reported through `onStep` (or applied directly without one).
   */
  tryAutoStepping = (body: RigidBody, oldBox: AABB, dx: number[]) => {
    // Wading on solid footing still permits a normal step. The grounding
    // check below prevents swimming bodies from climbing an underwater wall.
    if (body.resting[1] >= 0) return;

    // direction movement was blocked before trying a step
    const xBlocked = body.resting[0] !== 0;
    const zBlocked = body.resting[2] !== 0;
    if (!(xBlocked || zBlocked)) return;

    // grazing contact slides along the obstruction instead of stepping onto
    // it: brushing a ledge while walking past must not pop the body up
    if (body.stepGrazeRatio > 0) {
      const ratio = Math.abs(dx[0] / dx[2]);
      if (
        (!xBlocked && ratio > body.stepGrazeRatio) ||
        (!zBlocked && ratio < 1 / body.stepGrazeRatio)
      ) {
        return;
      }
    }

    // original target position before being obstructed
    const targetPos = [
      oldBox.minX + dx[0],
      oldBox.minY + dx[1],
      oldBox.minZ + dx[2],
    ];

    let voxel: number[] = [];
    let hitAxis = 0;
    let hitDir = 0;

    // move towards the target until the first X/Z collision, keeping the
    // face that stopped the body
    sweepWithNormal(
      this.getVoxel,
      oldBox,
      dx,
      function (_, axis, dir, vec, vox, _box, nx, nz) {
        if (axis === 1) {
          vec[axis] = 0;
          return false;
        }
        // Both horizontal resting flags are set for one oblique face. Its
        // grazing test is against the face's tangent, not a world axis.
        if (
          nx &&
          nz &&
          body.stepGrazeRatio > 0 &&
          Math.abs(nx * dx[2] - nz * dx[0]) >
            body.stepGrazeRatio * Math.abs(nx * dx[0] + nz * dx[2])
        )
          return true;
        voxel = vox;
        hitAxis = axis;
        hitDir = dir;
        return true;
      },
    );

    // the blocking came from something the re-sweep cannot see (a
    // cliff-hang wall, for one), so there is nothing to step onto
    if (voxel.length !== 3) return;

    const y = body.aabb.minY;

    // getVoxel hands back world-space boxes, so the top of the ledge the
    // body is against is the exact plane the feet have to reach: a stair's
    // tread from the front, never the taller back behind it, and a low
    // stile or slab beside a tall post of the same block. The voxel's
    // barrier still caps automatic moves.
    const obstructionTop = Math.max(
      this.ledgeTop(oldBox, voxel, hitAxis, hitDir),
      this.getBarrierTop(voxel[0], voxel[1], voxel[2]),
    );
    if (obstructionTop === -Infinity) return;

    const yDist = obstructionTop - y + Engine.EPSILON;
    if (yDist <= Engine.EPSILON) return;
    if (yDist > body.stepHeight + STEP_HEIGHT_SLOP) return;

    const upVec = [0, yDist, 0];
    let collided = false;

    // sweep up, bailing on any obstruction
    sweep(this.getVoxel, oldBox, upVec, function () {
      collided = true;
      return true;
    });
    if (collided) {
      // could't move upwards
      return;
    }

    // now move in X/Z however far was left over before hitting the obstruction
    const leftover = [
      targetPos[0] - oldBox.minX,
      targetPos[1] - oldBox.minY,
      targetPos[2] - oldBox.minZ,
    ];
    leftover[1] = 0;
    const tmpResting = [0, 0, 0];
    const slide = this.resolveCollisions(
      oldBox,
      leftover,
      tmpResting,
      [],
      body.velocity,
    );

    // bail unless the raised body actually got past the obstruction on a
    // blocked axis: a wall taller than the step must not report a step at
    // all, let alone lift the body against it
    const xMoved = xBlocked && !approxEquals(oldBox.minX, body.aabb.minX);
    const zMoved = zBlocked && !approxEquals(oldBox.minZ, body.aabb.minZ);
    if (!xMoved && !zMoved) return;

    // A fast body can clear the entire ledge. Apply the full drop when
    // there is no surface, too, so the body never hangs in the air.
    sweep(this.getVoxel, oldBox, [0, -yDist, 0], () => true);

    // done - oldBox is now at the target autostepped position

    // if the new position is below the old position, then the new position is invalid
    // since we trying to step upwards
    if (oldBox.minY < y - Engine.EPSILON) {
      return;
    }

    body.resting[0] = tmpResting[0];
    body.resting[2] = tmpResting[2];

    if (body.onStep && oldBox.minY > y + Engine.EPSILON)
      body.onStep(oldBox, tmpResting);
    else body.aabb = oldBox.clone();
    return slide;
  };

  isBodyAsleep = (body: RigidBody, dt: number, noGravity: boolean) => {
    if (body.sleepFrameCount > 0) return false;

    // without gravity bodies stay asleep until a force/impulse wakes them up
    if (noGravity) return true;

    // otherwise check body is resting against something
    // i.e. sweep along by distance d = 1/2 g*t^2
    // and check there's still a collision
    let isResting = false;
    const gMult = 0.5 * dt * dt * body.gravityMultiplier;
    const sleepVec = [
      this.options.gravity[0] * gMult,
      this.options.gravity[1] * gMult,
      this.options.gravity[2] * gMult,
    ];

    sweep(
      this.getVoxel,
      body.aabb,
      sleepVec,
      function () {
        isResting = true;
        return true;
      },
      false,
    );

    return isResting;
  };

  teleport = (body: RigidBody, position: number[], duration: number) => {
    const frames = 1000;

    const old = body.getPosition();
    const dx = (position[0] - old[0]) / frames;
    const dy = (position[1] - old[1]) / frames;
    const dz = (position[2] - old[2]) / frames;

    setInterval(() => {
      body.aabb.translate([dx, dy, dz]);
    }, duration / frames);
  };
}

export * from "./collider";
export * from "./rigid-body";
export { sweep } from "./sweep";
