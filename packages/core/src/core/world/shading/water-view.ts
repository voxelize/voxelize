import {
  abs,
  cameraPosition,
  cameraViewMatrix,
  dot,
  float,
  Fn,
  If,
  max,
  normalize,
  refract,
  smoothstep,
  vec2,
  vec3,
} from "three/tsl";

import type { FloatNode, Vec2Node, Vec3Node, Vec4Node } from "./types";

/**
 * How the camera's view meets the water: the split at the waterline (half
 * in, half out) and how the surface displaces what lies behind it. Shared by
 * the water's own shading, the fog every surface takes and the sky, so the
 * view agrees with itself across the line.
 */

/** The world inputs of the view split (`createWaterModelUniforms`). */
export type WaterlineInputs = {
  cameraSubmersion: FloatNode;
  /** (surface height at the camera, its slope x, slope z, lens depth). */
  cameraWaterline: Vec4Node;
  /** (live 0/1, meniscus strength, the eye's own submersion). */
  waterlineState: Vec3Node;
  /** One pixel's angle, radians. */
  waterPixelAngle: FloatNode;
};

/**
 * Which side of the water a pixel's view starts on, 0 (air) to 1 (water),
 * and where its meniscus line is, 0..1. While the split is live the view of
 * each pixel starts at its lens point, `lensDepth` along its ray from the
 * eye: below the surface there (the surface at the camera as the waves have
 * it, tilted by their slope) the pixel looks through water. The edge is a
 * pixel wide (the lens's height per pixel), so the line is clean at any
 * resolution, and it moves with the waves and the bob. Off, every pixel
 * takes the eye's own smoothed submersion: the classic switch.
 */
export function waterlineViewNode(
  u: WaterlineInputs,
  worldPosition: Vec3Node,
): { submersion: FloatNode; meniscus: FloatNode; isLive: FloatNode } {
  const isLive = u.waterlineState.x;
  // Worked out only while the split is live (a uniform branch): every
  // surface's fog reads this, and away from the surface it is the eye's.
  // Its own function, so the branch has a stack to live in wherever the
  // caller builds it: materials that fog at construction (the clouds) call
  // this outside any shader function, where a bare `If` has none.
  const view = Fn(() => {
    const submersion = float(u.cameraSubmersion).toVar();
    const meniscus = float(0).toVar();
    If(isLive.greaterThan(0.5), () => {
      const split = waterlineSplitOf(u, worldPosition);
      submersion.assign(split.submersion);
      meniscus.assign(split.meniscus);
    });
    return vec2(submersion, meniscus);
  })() as unknown as Vec2Node;
  return {
    submersion: view.x as unknown as FloatNode,
    meniscus: view.y as unknown as FloatNode,
    isLive: isLive as unknown as FloatNode,
  };
}

/** The split itself (`waterlineViewNode`), at a live waterline. */
function waterlineSplitOf(u: WaterlineInputs, worldPosition: Vec3Node) {
  const line = u.cameraWaterline;
  const ray = normalize(worldPosition.sub(cameraPosition));
  // The lens is a plane `lensDepth` in front of the eye, square to the view
  // (as a port in front of a camera is): its points' heights run straight
  // across the frame, so the waterline is a straight line.
  const view = cameraViewMatrix as unknown as {
    element(i: number): Vec4Node;
  };
  const forward = vec3(
    view.element(0).z,
    view.element(1).z,
    view.element(2).z,
  ).negate();
  const lens = cameraPosition.add(
    ray.mul(line.w.div(max(dot(ray, forward), 0.05))),
  );
  const surface = line.x.add(
    dot(line.yz, lens.xz.sub(cameraPosition.xz)),
  );
  const below = surface.sub(lens.y);
  const pixel = max(line.w.mul(u.waterPixelAngle), 1e-5);
  const split = smoothstep(pixel.negate(), pixel, below);
  const band = smoothstep(pixel.mul(2.5), pixel.mul(0.5), abs(below));
  return {
    submersion: split as unknown as FloatNode,
    meniscus: band.mul(u.waterlineState.y) as unknown as FloatNode,
  };
}

/**
 * The side of the water a pixel's view starts on, from its depth below the
 * surface at its lens point (`below`, blocks; positive under the water) and
 * a pixel's height there: the split `waterlineViewNode` takes, alone, for
 * tests.
 */
export const waterlineSplitNode = /*@__PURE__*/ Fn(
  ([below, pixel]: [FloatNode, FloatNode]) =>
    smoothstep(pixel.negate(), pixel, below),
  { below: "float", pixel: "float", return: "float" },
);

/**
 * Where the view through a rippled surface lands behind it, against where
 * it lands through a flat one, as a world offset at the depth of what lies
 * behind: the view ray bends at the surface (Snell, `ior`) and runs on until
 * it is `depthBehind` blocks past the surface plane (measured along the flat
 * normal). The image behind the water shifts by this, so the shift grows
 * with the water behind the surface and is nothing where the water meets
 * what it lies on (a shore, a rock): only what lies behind a refracting
 * surface is ever displaced, and the flat surface's own bend (apparent
 * depth), which the captured frame cannot show without tearing at every step
 * of the bed, is left out.
 */
export const waterRefractionOffsetNode = /*@__PURE__*/ Fn(
  ([incident, flatNormal, rippledNormal, eta, depthBehind]: [
    Vec3Node,
    Vec3Node,
    Vec3Node,
    FloatNode,
    FloatNode,
  ]) => {
    const flat = refract(incident, flatNormal, eta);
    const bent = refract(incident, rippledNormal, eta);
    const down = flatNormal.negate();
    const flatRun = depthBehind.div(max(dot(flat, down), 0.05));
    const bentRun = depthBehind.div(max(dot(bent, down), 0.05));
    return bent.mul(bentRun).sub(flat.mul(flatRun));
  },
  {
    incident: "vec3",
    flatNormal: "vec3",
    rippledNormal: "vec3",
    eta: "float",
    depthBehind: "float",
    return: "vec3",
  },
);

/** {@link waterRefractionOffsetNode} on the CPU (tests and tools). */
export function waterRefractionOffset(
  incident: [number, number, number],
  flatNormal: [number, number, number],
  rippledNormal: [number, number, number],
  eta: number,
  depthBehind: number,
): [number, number, number] {
  const refractCpu = (
    i: [number, number, number],
    n: [number, number, number],
  ): [number, number, number] => {
    const d = i[0] * n[0] + i[1] * n[1] + i[2] * n[2];
    const k = 1 - eta * eta * (1 - d * d);
    if (k < 0) return [0, 0, 0];
    const s = eta * d + Math.sqrt(k);
    return [eta * i[0] - s * n[0], eta * i[1] - s * n[1], eta * i[2] - s * n[2]];
  };
  const flat = refractCpu(incident, flatNormal);
  const bent = refractCpu(incident, rippledNormal);
  const down: [number, number, number] = [
    -flatNormal[0],
    -flatNormal[1],
    -flatNormal[2],
  ];
  const along = (v: [number, number, number]) =>
    Math.max(v[0] * down[0] + v[1] * down[1] + v[2] * down[2], 0.05);
  const flatRun = depthBehind / along(flat);
  const bentRun = depthBehind / along(bent);
  return [
    bent[0] * bentRun - flat[0] * flatRun,
    bent[1] * bentRun - flat[1] * flatRun,
    bent[2] * bentRun - flat[2] * flatRun,
  ];
}
