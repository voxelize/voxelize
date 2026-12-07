/**
 * Per-vertex normals for indexed chunk geometry: each vertex takes the last
 * of its triangles' flat normals where they agree, as every face of a voxel
 * (a flat quad) gives, bit for bit as before (signed zeros too); where they
 * disagree (a quad bent along its diagonal: a water surface sloping to one
 * corner), their sum over its length. A vertex used to keep the last
 * triangle's normal there as well, so the two halves of a bent quad shaded
 * differently and a fall's sloped corners drew lighter triangles. The mesher's packing (`pack.rs`, `vertex_normals`) is
 * its twin, to the bit. Chunk quads never share vertices across faces.
 * Dependency-free so a worker can import it alone.
 */
export function computeNormalsFromBuffers(
  positions: ArrayLike<number>,
  indices: ArrayLike<number>,
): Float32Array {
  const count = Math.floor(positions.length / 3);
  // Doubles, as the mesher's packing sums them, rounded to floats at the end.
  const first = new Float64Array(count * 3);
  const last = new Float64Array(count * 3);
  const sum = new Float64Array(count * 3);
  // 0: no triangle yet, 1: all agree so far, 2: they disagree.
  const state = new Uint8Array(count);
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const ia = indices[i] * 3;
    const ib = indices[i + 1] * 3;
    const ic = indices[i + 2] * 3;
    const e1x = positions[ib] - positions[ia];
    const e1y = positions[ib + 1] - positions[ia + 1];
    const e1z = positions[ib + 2] - positions[ia + 2];
    const e2x = positions[ic] - positions[ia];
    const e2y = positions[ic + 1] - positions[ia + 1];
    const e2z = positions[ic + 2] - positions[ia + 2];
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (len > 0) {
      nx /= len;
      ny /= len;
      nz /= len;
    }
    for (const base of [ia, ib, ic]) {
      const vertex = base / 3;
      if (state[vertex] === 0) {
        first[base] = nx;
        first[base + 1] = ny;
        first[base + 2] = nz;
        state[vertex] = 1;
      } else if (
        state[vertex] === 1 &&
        // Numerically: two coplanar triangles can differ only in a zero's
        // sign.
        (first[base] !== nx || first[base + 1] !== ny || first[base + 2] !== nz)
      ) {
        state[vertex] = 2;
      }
      last[base] = nx;
      last[base + 1] = ny;
      last[base + 2] = nz;
      sum[base] += nx;
      sum[base + 1] += ny;
      sum[base + 2] += nz;
    }
  }
  const normals = new Float32Array(positions.length);
  for (let vertex = 0; vertex < count; vertex++) {
    const base = vertex * 3;
    if (state[vertex] === 0) continue;
    if (state[vertex] === 1) {
      normals[base] = last[base];
      normals[base + 1] = last[base + 1];
      normals[base + 2] = last[base + 2];
      continue;
    }
    const x = sum[base];
    const y = sum[base + 1];
    const z = sum[base + 2];
    const len = Math.sqrt(x * x + y * y + z * z);
    if (len > 0) {
      normals[base] = x / len;
      normals[base + 1] = y / len;
      normals[base + 2] = z / len;
    } else {
      normals[base] = last[base];
      normals[base + 1] = last[base + 1];
      normals[base + 2] = last[base + 2];
    }
  }
  return normals;
}
