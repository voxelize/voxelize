import type * as THREE from "three/webgpu";

/// How far a baked skinned mesh's farthest rest-pose vertex stands from the
/// entity origin, in mesh units (size 1): a wing tip, a fluke, the end of a
/// tail. A sphere of this radius about the origin holds the body however it
/// is turned, so it bounds what an instance draws for the off-screen test:
/// a whale's flukes are still posed every frame while only they are in
/// view. 0 for an empty mesh.
export function measureMeshReach(geometry: THREE.BufferGeometry): number {
  const position = geometry.getAttribute("position");
  if (!position || position.count === 0) return 0;
  let farthestSq = 0;
  for (let v = 0; v < position.count; v++) {
    const x = position.getX(v);
    const y = position.getY(v);
    const z = position.getZ(v);
    const distanceSq = x * x + y * y + z * z;
    if (distanceSq > farthestSq) farthestSq = distanceSq;
  }
  return Math.sqrt(farthestSq);
}

/// What bounds a skinned mesh in any pose: for each bone, how far its pivot
/// stands from the entity origin and how far its farthest vertex from that
/// pivot, in mesh units, two floats a bone
/// (`BoneTextureManager.poseReach`).
export function measureLimbs(
  geometry: THREE.BufferGeometry,
  boneCount: number,
): Float32Array {
  const limbs = new Float32Array(boneCount * 2);
  const position = geometry.getAttribute("position");
  const pivot = geometry.getAttribute("pivotOffset");
  const bones = geometry.getAttribute("skinIndex");
  const weights = geometry.getAttribute("skinWeight");
  if (!position || !pivot || !bones || !weights) return limbs;
  for (let v = 0; v < position.count; v++) {
    const x = pivot.getX(v);
    const y = pivot.getY(v);
    const z = pivot.getZ(v);
    const toPivot = Math.hypot(x, y, z);
    const toVertex = Math.hypot(
      position.getX(v) - x,
      position.getY(v) - y,
      position.getZ(v) - z,
    );
    for (let n = 0; n < bones.itemSize; n++) {
      if (weights.getComponent(v, n) === 0) continue;
      const limb = bones.getComponent(v, n) * 2;
      limbs[limb] = Math.max(limbs[limb], toPivot);
      limbs[limb + 1] = Math.max(limbs[limb + 1], toVertex);
    }
  }
  return limbs;
}
