import { Matrix4 } from "three/webgpu";

import type { Coords3 } from "../../types";

/**
 * A portal's opening: an upright rectangle standing on `center`, facing
 * along the horizontal unit `normal`. The side the normal points to is the
 * front; a body walks in from either side, and out of the same side of the
 * other end. `width` runs across the frame and `height` up it, both centred
 * on `center`. The same shape the server's `PortalFrame` serializes to.
 */
export type PortalFrame = {
  center: Coords3;
  normal: Coords3;
  width: number;
  height: number;
};

/**
 * One end of a portal, as the world it stands in lists it in its INIT: the
 * frame here, and the world and frame it opens onto.
 */
export type Portal = {
  id: string;
  frame: PortalFrame;
  targetWorld: string;
  targetFrame: PortalFrame;
};

const isSameCoords = (a: Coords3, b: Coords3) =>
  a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

const isSameFrame = (a: PortalFrame, b: PortalFrame) =>
  a.width === b.width &&
  a.height === b.height &&
  isSameCoords(a.center, b.center) &&
  isSameCoords(a.normal, b.normal);

/**
 * Whether two ends are one: the same id, frame, world and far frame. A
 * portal moved under its own id is not the same end.
 */
export function isSamePortal(a: Portal, b: Portal) {
  return (
    a.id === b.id &&
    a.targetWorld === b.targetWorld &&
    isSameFrame(a.frame, b.frame) &&
    isSameFrame(a.targetFrame, b.targetFrame)
  );
}

const dot = (a: Coords3, b: Coords3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

const sub = (a: Coords3, b: Coords3): Coords3 => [
  a[0] - b[0],
  a[1] - b[1],
  a[2] - b[2],
];

/** The frame's width direction: the normal turned a quarter about up. */
export function frameRight(frame: PortalFrame): Coords3 {
  return [frame.normal[2], 0, -frame.normal[0]];
}

/** `vector` in the frame's own axes: across, up, and out of the front. */
export function frameLocalVector(frame: PortalFrame, vector: Coords3): Coords3 {
  return [dot(vector, frameRight(frame)), vector[1], dot(vector, frame.normal)];
}

/** `point` in the frame's own axes. */
export function frameLocalPoint(frame: PortalFrame, point: Coords3): Coords3 {
  return frameLocalVector(frame, sub(point, frame.center));
}

/** A direction or velocity carried through `from` to `to`. */
export function transformVectorThrough(
  from: PortalFrame,
  to: PortalFrame,
  vector: Coords3,
): Coords3 {
  const [x, y, z] = frameLocalVector(from, vector);
  const [rx, , rz] = frameRight(to);
  const [nx, , nz] = to.normal;
  return [-x * rx - z * nx, y, -x * rz - z * nz];
}

/**
 * The point that stands to `to` as `point` stands to `from`, seen through
 * it: in front of `from` is behind `to`, so a body walking into the front
 * of `from` walks out of the front of `to`, and one walking into its back
 * out of the back.
 */
export function transformPointThrough(
  from: PortalFrame,
  to: PortalFrame,
  point: Coords3,
): Coords3 {
  const [x, y, z] = transformVectorThrough(from, to, sub(point, from.center));
  return [to.center[0] + x, to.center[1] + y, to.center[2] + z];
}

/** The two sides of a frame: the one its normal points to, and the other. */
export type FrameSide = "front" | "back";

/** Which side of `frame` `point` stands on, or null on its plane. */
export function sideOf(frame: PortalFrame, point: Coords3): FrameSide | null {
  const z = frameLocalPoint(frame, point)[2];
  return z > 0 ? "front" : z < 0 ? "back" : null;
}

/**
 * Whether a step from `from` to `to` passes through the opening, from
 * either side. A step that ends on the frame's plane has passed; one that
 * leaves from it has not.
 */
export function segmentCrosses(
  frame: PortalFrame,
  from: Coords3,
  to: Coords3,
): boolean {
  const a = frameLocalPoint(frame, from);
  const b = frameLocalPoint(frame, to);
  if (!((a[2] > 0 && b[2] <= 0) || (a[2] < 0 && b[2] >= 0))) return false;
  const t = a[2] / (a[2] - b[2]);
  const x = a[0] + (b[0] - a[0]) * t;
  const y = a[1] + (b[1] - a[1]) * t;
  return Math.abs(x) <= frame.width / 2 && Math.abs(y) <= frame.height / 2;
}

/** How far `point` is from the nearest point of the opening. */
export function distanceToFrame(frame: PortalFrame, point: Coords3): number {
  const [x, y, z] = frameLocalPoint(frame, point);
  const dx = Math.max(0, Math.abs(x) - frame.width / 2);
  const dy = Math.max(0, Math.abs(y) - frame.height / 2);
  return Math.sqrt(dx * dx + dy * dy + z * z);
}

/**
 * The frame's axes and centre as a matrix, local to world: local x runs
 * across the opening, y up it and z out of its front.
 */
export function frameMatrix(
  frame: PortalFrame,
  target = new Matrix4(),
): Matrix4 {
  const [rx, ry, rz] = frameRight(frame);
  const [nx, ny, nz] = frame.normal;
  const [cx, cy, cz] = frame.center;
  return target.set(rx, 0, nx, cx, ry, 1, ny, cy, rz, 0, nz, cz, 0, 0, 0, 1);
}

const scratch = new Matrix4();
const halfTurn = new Matrix4().makeRotationY(Math.PI);

/**
 * The matrix that carries anything on `from`'s side into `to`'s world, as
 * {@link transformPointThrough} does a point: a camera's world matrix
 * multiplied by it is the camera that sees through the opening.
 */
export function throughMatrix(
  from: PortalFrame,
  to: PortalFrame,
  target = new Matrix4(),
): Matrix4 {
  frameMatrix(to, target).multiply(halfTurn);
  return target.multiply(frameMatrix(from, scratch).invert());
}
