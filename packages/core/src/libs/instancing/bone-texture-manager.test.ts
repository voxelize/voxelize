import assert from "node:assert/strict";

import * as THREE from "three/webgpu";
import { describe, it, vi } from "vitest";

import { BoneTextureManager } from "./bone-texture-manager";

/// The slot-by-slot identity write the constructor used to do, kept as the
/// reference the fast fill must match byte for byte.
function referenceIdentityData(
  manager: BoneTextureManager,
  maxInstances: number,
  bonesPerInstance: number,
): Uint16Array {
  const data = new Uint16Array(manager.getWidth() * manager.getHeight() * 4);
  const identity = new THREE.Matrix4().elements;
  for (let slot = 0; slot < maxInstances * bonesPerInstance; slot++) {
    for (let i = 0; i < 16; i++) {
      data[slot * 16 + i] = THREE.DataUtils.toHalfFloat(identity[i]);
    }
  }
  return data;
}

function dirtyRange(manager: BoneTextureManager): [number, number] {
  const internals = manager as unknown as {
    dirtyMinPixel: number;
    dirtyMaxPixel: number;
  };
  return [internals.dirtyMinPixel, internals.dirtyMaxPixel];
}

describe("BoneTextureManager", () => {
  it("clips a pose to its changed pixels and keeps a wrapped pose in one write", () => {
    const manager = new BoneTextureManager(1024, 2);
    const texture = manager.getTexture();
    const width = manager.getWidth();
    const writeTexture = vi.fn();
    const gpuTexture = {};
    const renderer = {
      backend: {
        isWebGPUBackend: true,
        device: { queue: { writeTexture } },
        get: () => ({ texture: gpuTexture }),
      },
    } as unknown as THREE.Renderer;
    manager.upload(renderer);
    const matrix = new THREE.Matrix4().makeRotationX(1);
    const row = width / 8; // two bones of four texels per slot
    for (const [first, last, x, y, w, h] of [
      [0, 0, 0, 0, 8, 1],
      [row - 1, row - 1, width - 8, 0, 8, 1],
      [row + 3, row + 5, 24, 1, 24, 1],
      [row - 1, row, 0, 0, width, 2],
    ]) {
      writeTexture.mockClear();
      manager.setBoneMatrix(first, 0, matrix);
      manager.setBoneMatrix(last, 1, matrix);
      manager.upload(renderer);
      manager.upload(renderer); // clean
      assert.equal(writeTexture.mock.calls.length, 1);
      const [destination, pixels, layout, size] = writeTexture.mock.calls[0];
      assert.deepEqual(destination, { texture: gpuTexture, origin: { x, y } });
      assert.equal(pixels, texture.image.data);
      assert.deepEqual(layout, {
        offset: (y * width + x) * 8,
        bytesPerRow: width * 8,
        rowsPerImage: h,
      });
      assert.deepEqual(size, { width: w, height: h });
    }
  });

  it("holds hidden edits until visible and requests a full bind without a GPU copy", () => {
    const manager = new BoneTextureManager(4, 3);
    const texture = manager.getTexture();
    const renderer = { backend: {} } as THREE.Renderer;
    manager.upload(renderer);
    const version = texture.version;
    manager.setBoneMatrix(1, 2, new THREE.Matrix4().makeRotationY(1));
    vi.stubGlobal("document", { hidden: true });
    try {
      manager.upload(renderer);
      assert.equal(texture.version, version);
      assert.deepEqual(dirtyRange(manager), [20, 23]);
    } finally {
      vi.unstubAllGlobals();
    }
    manager.upload(renderer);
    assert.equal(texture.version, version + 1);
    assert.deepEqual(dirtyRange(manager), [Infinity, -1]);
  });

  it("starts every bone slot at identity, and nothing past them", () => {
    for (const [maxInstances, bones] of [
      [1, 1],
      [1, 3],
      [3, 1],
      [7, 5],
      [1000, 194],
      [1000, 10],
      [300, 7],
    ]) {
      const manager = new BoneTextureManager(maxInstances, bones);
      const data = manager.getTexture().image.data as Uint16Array;
      const expected = referenceIdentityData(manager, maxInstances, bones);
      assert.equal(data.length, expected.length);
      assert.ok(
        Buffer.from(data.buffer).equals(Buffer.from(expected.buffer)),
        `${maxInstances}x${bones}: bone texture differs from slot-by-slot identity`,
      );
      assert.deepEqual(dirtyRange(manager), [0, maxInstances * bones * 4 - 1]);
    }
  });

  it("resets a slot to identity when it is allocated and freed", () => {
    const manager = new BoneTextureManager(4, 3);
    const data = manager.getTexture().image.data as Uint16Array;
    const pristine = data.slice();
    const slot = manager.allocate();
    const moved = new THREE.Matrix4().makeTranslation(1, 2, 3);
    for (let bone = 0; bone < 3; bone++) {
      manager.setBoneMatrix(slot, bone, moved);
    }
    assert.ok(!Buffer.from(data.buffer).equals(Buffer.from(pristine.buffer)));
    manager.free(slot);
    assert.ok(Buffer.from(data.buffer).equals(Buffer.from(pristine.buffer)));
    manager.allocate();
    assert.ok(Buffer.from(data.buffer).equals(Buffer.from(pristine.buffer)));
  });
  it("writes a bone as the half floats three would, natively", () => {
    const manager = new BoneTextureManager(2, 3);
    const data = manager.getTexture().image.data as Uint16Array;
    const slot = manager.allocate();
    const matrix = new THREE.Matrix4().compose(
      new THREE.Vector3(1.37, -0.002, 2049.5),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(0.3, -1.1, 2.4)),
      new THREE.Vector3(0.75, 1.25, 1e-5),
    );
    manager.setBoneMatrix(slot, 2, matrix);
    const offset = (slot * 3 + 2) * 16;
    for (let i = 0; i < 16; i++) {
      const written = THREE.DataUtils.fromHalfFloat(data[offset + i]);
      const reference = THREE.DataUtils.fromHalfFloat(
        THREE.DataUtils.toHalfFloat(matrix.elements[i]),
      );
      // Native conversion rounds to nearest; three's truncates. Either is
      // within one half-float step of the value.
      const step = Math.max(Math.abs(reference) * 2 ** -10, 2 ** -24);
      assert.ok(
        Math.abs(written - matrix.elements[i]) <= step,
        `element ${i}: ${written} vs ${matrix.elements[i]}`,
      );
      assert.ok(Math.abs(written - reference) <= step);
    }
  });

  it("writes a whole pose from one flat array, as bone by bone would", () => {
    const pose = Array.from({ length: 3 }, (_, bone) =>
      new THREE.Matrix4()
        .makeRotationFromEuler(new THREE.Euler(bone * 0.7, -0.3, 1.1))
        .setPosition(bone, -0.25, 7),
    );
    const flat = Float32Array.from(pose.flatMap((bone) => bone.elements));
    // Two of the three bones: the last keeps what it had.
    for (const count of [3, 2]) {
      const one = new BoneTextureManager(4, 3);
      const all = new BoneTextureManager(4, 3);
      const renderer = { backend: {} } as THREE.Renderer;
      one.upload(renderer);
      all.upload(renderer);
      for (let bone = 0; bone < count; bone++) {
        one.setBoneMatrix(2, bone, pose[bone]);
      }
      all.setBones(2, flat.subarray(0, count * 16));
      assert.deepEqual(
        all.getTexture().image.data,
        one.getTexture().image.data,
      );
      assert.deepEqual(dirtyRange(all), [24, 24 + count * 4 - 1]);
      assert.deepEqual(dirtyRange(all), dirtyRange(one));
    }
  });

  it("refuses a flat pose that does not fit the skeleton", () => {
    const manager = new BoneTextureManager(4, 3);
    const before = (manager.getTexture().image.data as Uint16Array).slice();
    for (const length of [4 * 16, 24]) {
      assert.throws(
        () => manager.setBones(0, new Float32Array(length)),
        /16 numbers for each of up to 3 bones/,
      );
    }
    manager.setBones(9, new Float32Array(3 * 16)); // no such instance
    manager.setBones(0, new Float32Array(0));
    assert.deepEqual(manager.getTexture().image.data, before);
  });
});
