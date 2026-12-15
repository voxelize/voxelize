/** Weight at a grid vertex in array coordinates, before mesh translation. */
export function cornerWeight(
  data: Uint8Array,
  stride: readonly number[],
  min: readonly number[],
  max: readonly number[],
  x: number,
  y: number,
  z: number,
): number {
  // Clip each axis before flattening. Otherwise the byte before the
  // first column can be the last byte of an unrelated row.
  const x0 = Math.max(x - 1, min[0]);
  const y0 = Math.max(y - 1, min[1]);
  const z0 = Math.max(z - 1, min[2]);
  const x1 = Math.min(x + 1, max[0]);
  const y1 = Math.min(y + 1, max[1]);
  const z1 = Math.min(z + 1, max[2]);
  let total = 0;
  for (let i = x0; i < x1; i++) {
    for (let j = y0; j < y1; j++) {
      const row = i * stride[0] + j * stride[1];
      for (let k = z0; k < z1; k++) {
        total += data[row + k * stride[2]];
      }
    }
  }
  return Math.min(1, total / (4 * 255));
}
