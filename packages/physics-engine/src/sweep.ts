import { AABB, CollisionSlab } from "@voxelize/aabb";

import { Engine } from ".";

type Hit = { h: number; nx: number; ny: number; nz: number; depth: number };

/** The last `sweepAABB` answer: read before the next call. */
const hit: Hit = { h: 1, nx: 0, ny: 0, nz: 0, depth: 0 };
const miss: Hit = { h: 1, nx: 0, ny: 0, nz: 0, depth: 0 };

// Block dimensions arrive as f32. An exactly flush support can protrude
// through a slant by a few billionths after conversion into world space.
const SLAB_EPSILON = 2 ** -23;
const CONTACT_TOLERANCE = 2e-6;

// Pushing a box off one face may put it a fraction of a voxel inside a
// second face. Catch that contact immediately, regardless of movement
// speed. Bodies placed inside a solid still get to walk out freely.
function entryTime(gap: number, speed: number) {
  if (gap < 0 && gap >= -CONTACT_TOLERANCE) return 0;
  return gap / speed;
}

// Merely brushing a corner at the instant of leaving its other face is
// not an impact. This includes square supports flush with a slanted side.
function overlapsAt(time: number, speed: number, min: number, max: number) {
  const p = time * speed;
  if (speed > 0) return p >= min && p < max - CONTACT_TOLERANCE;
  if (speed < 0) return p > min + CONTACT_TOLERANCE && p <= max;
  return min < 0 && max > 0;
}

function comesFirst(next: Hit, current: Hit, distance: number) {
  // A square corner flush with a slant should never catch a sliding body.
  // Their contact times can differ in the last few binary digits.
  if (
    next.h < 1 &&
    current.h < 1 &&
    !next.ny &&
    !current.ny &&
    Math.abs(next.h - current.h) * distance <= SLAB_EPSILON
  ) {
    const angled = !!(next.nx && next.nz);
    if (angled !== !!(current.nx && current.nz)) return angled;
  }
  return next.h < current.h;
}

/**
 * Sweep an upright box against a finite upright slab. The footprints
 * overlap only while their projections overlap on both pairs of horizontal
 * axes. Intersect those four time intervals with the vertical interval.
 * The last plane entered supplies the contact normal, including at an end.
 */
function sweepSlab(
  self: AABB,
  other: AABB,
  slab: CollisionSlab,
  vector: number[],
): Hit {
  const dx = slab.end[0] - slab.start[0];
  const dz = slab.end[1] - slab.start[1];
  const length = Math.sqrt(dx * dx + dz * dz);
  if (
    !(length > 0 && Number.isFinite(length)) ||
    !(slab.halfWidth > 0 && Number.isFinite(slab.halfWidth))
  )
    return miss;
  const tx = dx / length;
  const tz = dz / length;
  const x = self.minX - slab.start[0] + (self.width - dx) / 2;
  const y = self.minY - other.minY + (self.height - other.height) / 2;
  const z = self.minZ - slab.start[1] + (self.depth - dz) / 2;

  let enter = -Infinity;
  let exit = 1;
  // The broad side wins a tie with an end at the seam of two slabs.
  for (let i = 0; i < 5; i++) {
    let nx = 0;
    let ny = 0;
    let nz = 0;
    let extent: number;
    if (i === 0) {
      nx = -tz;
      nz = tx;
      extent = slab.halfWidth;
    } else if (i === 1) {
      nx = tx;
      nz = tz;
      extent = length / 2;
    } else if (i === 2) {
      nx = 1;
      extent = Math.abs(dx) / 2 + Math.abs(tz) * slab.halfWidth;
    } else if (i === 3) {
      ny = 1;
      extent = other.height / 2;
    } else {
      nz = 1;
      extent = Math.abs(dz) / 2 + Math.abs(tx) * slab.halfWidth;
    }
    const radius =
      extent +
      (Math.abs(nx) * self.width +
        ny * self.height +
        Math.abs(nz) * self.depth) /
        2;
    const offset = nx * x + ny * y + nz * z;
    const speed = nx * vector[0] + ny * vector[1] + nz * vector[2];
    if (Math.abs(speed) < Engine.EPSILON) {
      // Motion parallel to a touching face is free, including the top.
      if (Math.abs(offset) >= radius - CONTACT_TOLERANCE) return miss;
      continue;
    }
    const sign = speed < 0 ? 1 : -1;
    const gap = sign * offset - radius;
    const near = entryTime(gap, Math.abs(speed));
    const far = (-sign * radius - offset) / speed;
    if (near > enter) {
      // At the joint of collinear pieces a corner and the broad side
      // can have the same entry time to within floating-point roundoff.
      // Keep the side's normal, but still intersect the time intervals.
      const tied =
        enter >= 0 &&
        !ny &&
        hit.nx &&
        hit.nz &&
        (near - enter) * Math.max(Math.abs(vector[0]), Math.abs(vector[2])) <=
          Engine.EPSILON;
      enter = near;
      if (!tied) {
        hit.depth = Math.max(0, -gap);
        hit.nx = sign * nx;
        hit.ny = sign * ny;
        hit.nz = sign * nz;
      }
    }
    exit = Math.min(exit, far);
    if (enter >= exit || exit <= 0) return miss;
  }
  if (enter < 0) return miss;
  hit.h = enter;
  return hit;
}

/**
 * How far along `vector` `self` travels before it meets `other` (1: not at
 * all), and the face it meets, left in {@link hit}.
 */
export function sweepAABB(self: AABB, other: AABB, vector: number[]): Hit {
  if (other.slab) return sweepSlab(self, other, other.slab, vector);
  const mx = other.minX - self.maxX;
  const my = other.minY - self.maxY;
  const mz = other.minZ - self.maxZ;
  const mhx = self.width + other.width;
  const mhy = self.height + other.height;
  const mhz = self.depth + other.depth;

  const dx = vector[0];
  const dy = vector[1];
  const dz = vector[2];

  hit.h = 1;
  hit.nx = hit.ny = hit.nz = hit.depth = 0;
  // Only the face opposing motion on each axis can be entered.
  if (dx !== 0) {
    const gap = dx > 0 ? mx : -(mx + mhx);
    const h = entryTime(gap, Math.abs(dx));
    if (
      h >= 0 &&
      h < hit.h &&
      overlapsAt(h, dy, my, my + mhy) &&
      overlapsAt(h, dz, mz, mz + mhz)
    ) {
      hit.h = h;
      hit.nx = -Math.sign(dx);
      hit.depth = Math.max(0, -gap);
    }
  }
  if (dy !== 0) {
    const gap = dy > 0 ? my : -(my + mhy);
    const h = entryTime(gap, Math.abs(dy));
    if (
      h >= 0 &&
      h < hit.h &&
      overlapsAt(h, dx, mx, mx + mhx) &&
      overlapsAt(h, dz, mz, mz + mhz)
    ) {
      hit.h = h;
      hit.nx = 0;
      hit.ny = -Math.sign(dy);
      hit.depth = Math.max(0, -gap);
    }
  }
  if (dz !== 0) {
    const gap = dz > 0 ? mz : -(mz + mhz);
    const h = entryTime(gap, Math.abs(dz));
    if (
      h >= 0 &&
      h < hit.h &&
      overlapsAt(h, dx, mx, mx + mhx) &&
      overlapsAt(h, dy, my, my + mhy)
    ) {
      hit.h = h;
      hit.nx = hit.ny = 0;
      hit.nz = -Math.sign(dz);
      hit.depth = Math.max(0, -gap);
    }
  }
  return hit;
}

export function sweep(
  getVoxels: (vx: number, vy: number, vz: number) => AABB[],
  box: AABB,
  velocity: number[],
  callback: (
    dist: number,
    axis: number,
    dir: number,
    leftover: number[],
    voxel?: number[],
    aabb?: AABB,
  ) => boolean,
  translate = true,
  maxIterations = 100,
  extras: AABB[] = [],
) {
  sweepWithNormal(
    getVoxels,
    box,
    velocity,
    callback,
    translate,
    maxIterations,
    extras,
  );
}

/** Internal variant. Public callbacks retain their axis and direction. */
export function sweepWithNormal(
  getVoxels: (vx: number, vy: number, vz: number) => AABB[],
  box: AABB,
  velocity: number[],
  callback: (
    dist: number,
    axis: number,
    dir: number,
    leftover: number[],
    voxel: number[],
    aabb: AABB | undefined,
    nx: number,
    nz: number,
    padding: number,
  ) => boolean,
  translate = true,
  maxIterations = 100,
  extras: AABB[] = [],
) {
  if (maxIterations <= 0) return;

  const [vx, vy, vz] = velocity;
  const mag = Math.sqrt(vx * vx + vy * vy + vz * vz);

  // Calculate the broadphase of the box
  const minX = Math.floor(vx > 0 ? box.minX : box.minX + vx) - 1;
  const minY = Math.floor(vy > 0 ? box.minY : box.minY + vy) - 1;
  const minZ = Math.floor(vz > 0 ? box.minZ : box.minZ + vz) - 1;
  const maxX = Math.floor(vx > 0 ? box.maxX + vx : box.maxX) + 1;
  const maxY = Math.floor(vy > 0 ? box.maxY + vy : box.maxY) + 1;
  const maxZ = Math.floor(vz > 0 ? box.maxZ + vz : box.maxZ) + 1;

  let voxel: number[] = [];
  // Its own, since a sweep runs again for what is left over: the nearest
  // hit so far, copied out of `sweepAABB`'s shared answer.
  const closest: Hit = { h: 1, nx: 0, ny: 0, nz: 0, depth: 0 };
  // The box `closest` was found against: the box the sweep actually collided
  // with, for a callback that wants more than the voxel it stands in. A copy,
  // since a voxel's boxes are only the sweep's to read until it asks about
  // the next voxel.
  let hitBox: AABB | null = null;
  const take = (collision: Hit, against: AABB) => {
    closest.h = collision.h;
    closest.nx = collision.nx;
    closest.ny = collision.ny;
    closest.nz = collision.nz;
    closest.depth = collision.depth;
    if (!hitBox || against.slab) {
      hitBox = against.clone();
      return;
    }
    hitBox.minX = against.minX;
    hitBox.minY = against.minY;
    hitBox.minZ = against.minZ;
    hitBox.maxX = against.maxX;
    hitBox.maxY = against.maxY;
    hitBox.maxZ = against.maxZ;
    hitBox.slab = undefined;
  };

  for (const e of extras) {
    const collision = sweepAABB(box, e, velocity);
    if (comesFirst(collision, closest, mag)) {
      take(collision, e);
      voxel = [];
    }
  }

  for (let vx = minX; vx <= maxX; vx++) {
    for (let vz = minZ; vz <= maxZ; vz++) {
      for (let vy = minY; vy <= maxY; vy++) {
        const AABBs = getVoxels(vx, vy, vz);

        for (const aabb of AABBs) {
          const collision = sweepAABB(box, aabb, velocity);

          // Check if this collision is closer than the closest so far.
          if (comesFirst(collision, closest, mag)) {
            take(collision, aabb);
            voxel = [vx, vy, vz];
          }
        }
      }
    }
  }

  // Update the entity's position
  // We move the entity slightly away from the block in order to miss seams.
  const padding = closest.nx && closest.nz ? SLAB_EPSILON : Engine.EPSILON;
  const slop = closest.depth + padding;
  const dx = closest.h * vx + slop * closest.nx;
  const dy = closest.h * vy + slop * closest.ny;
  const dz = closest.h * vz + slop * closest.nz;

  if (translate) {
    box.translate([dx, dy, dz]);
  }

  // No collision
  if (closest.h === 1) return;

  // Keep the legacy axis and travel sign meaningful on an oblique face.
  // Summing components would cancel for one of the two diagonals.
  const axis =
    closest.ny !== 0
      ? 1
      : Math.abs(closest.nx * vx) >= Math.abs(closest.nz * vz)
        ? 0
        : 2;
  const dir = -Math.sign(
    axis === 0 ? closest.nx : axis === 1 ? closest.ny : closest.nz,
  );
  const leftover = [
    (1 - closest.h) * vx,
    (1 - closest.h) * vy,
    (1 - closest.h) * vz,
  ];

  // Bail out on truthy response
  if (
    dir !== 0 &&
    callback(
      mag * closest.h,
      axis,
      dir,
      leftover,
      voxel,
      hitBox ?? undefined,
      closest.nx,
      closest.nz,
      padding,
    )
  ) {
    return;
  }

  // Continue to handle
  if (leftover[0] ** 2 + leftover[1] ** 2 + leftover[2] ** 2 != 0.0) {
    sweepWithNormal(
      getVoxels,
      box,
      leftover,
      callback,
      translate,
      maxIterations - 1,
      extras,
    );
  }
}
