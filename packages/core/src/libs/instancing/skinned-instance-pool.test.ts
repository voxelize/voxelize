import assert from "node:assert/strict";

import * as THREE from "three/webgpu";
import { describe, it, vi } from "vitest";

import { markShadowView } from "../../core/world/shadow-casters";

import { BoneTextureManager } from "./bone-texture-manager";
import { defineSkinnedFamily } from "./define-skinned-family";
import { InstancedEntityRoster } from "./instanced-entity-roster";
import { InstancedEntity } from "./instanced-entity";
import {
  ownedTextureSource,
  SkinnedFamilyConfig,
  SkinnedInstancePool,
} from "./skinned-instance-pool";
import { buildSkinnedPartsGeometry, SkinnedPart } from "./skinned-parts";

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Missing test fixture");
  return value;
}

const PARTS: SkinnedPart[] = [
  { bone: 0, size: [0.6, 0.4, 0.8], at: [0, 0.5, 0] },
  { bone: 1, size: [0.3, 0.3, 0.3], at: [0, 0.8, 0.5], pivot: [0, 0.7, 0.35] },
  { bone: 2, size: [0.1, 0.3, 0.1], at: [0, 0.15, 0], pivot: [0, 0.3, 0] },
];

function testConfig(
  overrides: Partial<SkinnedFamilyConfig<"a" | "b">> = {},
): SkinnedFamilyConfig<"a" | "b"> {
  return {
    family: "walker",
    variants: ["a", "b"],
    boneCount: 3,
    partCount: PARTS.length,
    hasBabies: true,
    buildGeometry: () => buildSkinnedPartsGeometry(PARTS),
    buildTexture: () => new THREE.Texture(),
    textureSource: ownedTextureSource,
    ...overrides,
  };
}

describe("buildSkinnedPartsGeometry", () => {
  it("writes bone, pivot and atlas row on every vertex", () => {
    const geometry = buildSkinnedPartsGeometry(PARTS);
    const skin = geometry.getAttribute("skinIndex");
    const weight = geometry.getAttribute("skinWeight");
    const pivot = geometry.getAttribute("pivotOffset");
    const part = geometry.getAttribute("partIndex");
    const position = geometry.getAttribute("position");
    assert.equal(skin.count, position.count);
    for (let v = 0; v < position.count; v++) {
      const row = part.getX(v);
      assert.equal(skin.getX(v), PARTS[row].bone);
      assert.equal(weight.getX(v), 1);
      const expected = PARTS[row].pivot ?? [0, 0, 0];
      assert.deepEqual(
        [pivot.getX(v), pivot.getY(v), pivot.getZ(v)].map((n) =>
          Number(n.toFixed(5)),
        ),
        [...expected],
      );
    }
  });

  it("refuses an empty body", () => {
    assert.throws(() => buildSkinnedPartsGeometry([]), /at least one part/);
  });
});

describe("SkinnedInstancePool", () => {
  it("lets slot changes control both variant and group visibility", () => {
    const roster = new InstancedEntityRoster();
    const pool = roster.register(new SkinnedInstancePool(testConfig(), 2), null);
    const tick = () => roster.update(1 / 120, {} as THREE.Renderer);
    try {
      assert.equal(pool.managesInstanceVisibility, false);
      const a = pool.allocate("a");
      const b = pool.allocate("b", true);
      const meshes = pool.listVariantMeshes();
      const adult = meshes.get(pool.getInstanceType(a)!)!;
      const baby = meshes.get(pool.getInstanceType(b)!)!;
      pool.free(a);
      // An ordinary pool waits for the frame walk.
      assert.ok(adult.visible);
      pool.managesInstanceVisibility = true;
      assert.ok(!adult.visible && baby.visible && pool.visible);
      assert.ok(pool.warmNextVariant());
      for (const mesh of pool.listVariantMeshes().values()) {
        assert.equal(mesh.visible, mesh === baby);
      }

      const first = pool.allocate("a");
      const second = pool.allocate("a");
      pool.free(first);
      pool.free(b);
      assert.ok(adult.visible && !baby.visible && pool.visible);
      pool.free(second);
      assert.ok(!adult.visible && !pool.visible);
      const count = adult.count;
      let reads = 0;
      Object.defineProperty(adult, "count", {
        configurable: true,
        get() {
          reads++;
          return count;
        },
      });
      tick();
      assert.equal(reads, 0);
      pool.managesInstanceVisibility = false;
      assert.ok(pool.visible && adult.visible);
      tick();
      assert.equal(reads, 1);
      assert.ok(!adult.visible && pool.visible);
    } finally {
      roster.dispose();
    }
  });

  it("rests only empty variants after the initial and final upload", () => {
    const pool = new SkinnedInstancePool(testConfig(), 2);
    const upload = vi.spyOn(BoneTextureManager.prototype, "upload");
    const tick = (expected: number) => {
      upload.mockClear();
      pool.update(1 / 120, {} as THREE.Renderer);
      assert.equal(upload.mock.calls.length, expected);
    };
    try {
      assert.equal(pool.sleepEmptyVariants, false);
      pool.warmNextVariant();
      tick(1);
      tick(1);
      pool.sleepEmptyVariants = true;
      tick(1);
      tick(0);
      for (let i = 0; i < 3; i++) assert.ok(pool.warmNextVariant());
      tick(3);
      tick(0);
      const first = pool.allocate("a");
      const second = pool.allocate("a");
      const third = pool.allocate("b", true);
      pool.markHit(first);
      tick(2);
      const mesh = pool.listVariantMeshes().get("a")!;
      const hit = mesh.geometry.getAttribute("instanceHitEffect");
      assert.ok(hit.getX(0) > 0);
      pool.free(first);
      pool.free(third);
      tick(2);
      tick(1);
      assert.equal(hit.getX(0), 0);
      pool.free(second);
      tick(1);
      tick(0);
      const next = pool.allocate("a");
      pool.setBoneMatrix(next, 0, new THREE.Matrix4().makeTranslation(1, 2, 3));
      tick(1);
      pool.sleepEmptyVariants = false;
      tick(4);
    } finally {
      upload.mockRestore();
      pool.dispose();
    }
  });

  it("flushes a reset while invisible and shows the next occupant on wake", () => {
    const pool = new SkinnedInstancePool(testConfig(), 1);
    const old = Object.getOwnPropertyDescriptor(globalThis, "document");
    const tab = { hidden: false };
    const writes: Uint16Array[] = [];
    const renderer = {
      backend: {
        isWebGPUBackend: true,
        get: () => ({ texture: {} }),
        device: {
          queue: {
            writeTexture: (_: unknown, data: Uint16Array) =>
              writes.push(data.slice()),
          },
        },
      },
    } as unknown as THREE.Renderer;
    try {
      Object.defineProperty(globalThis, "document", {
        value: tab,
        configurable: true,
      });
      pool.sleepEmptyVariants = true;
      pool.managesInstanceVisibility = true;
      const slot = pool.allocate("a");
      const mesh = pool.listVariantMeshes().get("a")!;
      pool.setBoneMatrix(slot, 0, new THREE.Matrix4().makeTranslation(2, 0, 0));
      pool.update(0, renderer);
      tab.hidden = true;
      pool.free(slot);
      assert.ok(!pool.visible && !mesh.visible);
      pool.update(0, renderer);
      assert.equal(writes.length, 1);
      assert.notEqual(writes[0][12], 0);
      tab.hidden = false;
      pool.update(0, renderer);
      pool.update(0, renderer);
      assert.equal(writes.length, 2);
      assert.equal(writes[1][12], 0);
      const next = pool.allocate("a");
      assert.ok(pool.visible && mesh.visible);
      pool.setBoneMatrix(next, 0, new THREE.Matrix4().makeTranslation(3, 0, 0));
      pool.update(0, renderer);
      assert.equal(writes.length, 3);
      assert.notEqual(writes[2][12], 0);
      assert.notEqual(writes[2][12], writes[0][12]);
    } finally {
      if (old) Object.defineProperty(globalThis, "document", old);
      else Reflect.deleteProperty(globalThis, "document");
      pool.dispose();
    }
  });

  it("allocates per variant, reuses freed slots, and refuses unknowns", () => {
    const pool = new SkinnedInstancePool(testConfig(), 2);
    const first = pool.allocate("a");
    const second = pool.allocate("a");
    assert.notEqual(first, -1);
    assert.notEqual(second, -1);
    assert.equal(pool.allocate("a"), -1, "a full variant has no slot");
    assert.notEqual(pool.allocate("b"), -1, "variants have their own slots");
    assert.equal(pool.allocate("c" as "a"), -1, "unknown variants never bake");
    assert.equal(pool.getActiveCount(), 3);

    pool.free(first);
    assert.equal(pool.getActiveCount(), 2);
    assert.notEqual(pool.allocate("a"), -1, "a freed slot is reused");
    pool.dispose();
  });

  it("serves the adult body to babies of a family without babies", () => {
    const pool = new SkinnedInstancePool(testConfig({ hasBabies: false }), 4);
    const slot = pool.allocate("a", true);
    assert.equal(pool.getInstanceType(slot), "a");
    assert.equal(pool.warmableVariantCount(), 2);
    pool.dispose();
  });

  it("takes a pose as matrices or as one flat array", () => {
    const pose = [0.2, 0.9, -1.4].map((angle) =>
      new THREE.Matrix4().makeRotationX(angle).setPosition(0, angle, 1),
    );
    const flat = Float32Array.from(pose.flatMap((bone) => bone.elements));
    const [matrices, numbers] = [false, true].map((isFlat) => {
      const pool = new SkinnedInstancePool(testConfig(), 4);
      const first = pool.allocate("a");
      const second = pool.allocate("a");
      if (isFlat) pool.setBones(second, flat);
      else pool.setBoneMatrices(second, pose);
      pool.free(first);
      pool.setBones(first, flat); // a freed slot poses nobody
      const { boneManager } = pool["variantPools"].get("a")!;
      const { data } = boneManager.getTexture().image;
      pool.dispose();
      return data;
    });
    assert.deepEqual(numbers, matrices);
  });

  it("warms every adult and baby variant, in roster order", () => {
    const pool = new SkinnedInstancePool(testConfig(), 4);
    const keys: string[] = [];
    for (;;) {
      const key = pool.peekNextVariantKey();
      if (!pool.warmNextVariant()) break;
      keys.push(required(key));
    }
    assert.equal(keys.length, pool.warmableVariantCount());
    assert.equal(new Set(keys).size, keys.length);
    assert.equal(pool.peekNextVariantKey(), null);
    pool.dispose();
  });

  it("measures the rig and merges family facts over it", () => {
    const pool = new SkinnedInstancePool(
      testConfig({ rigInfo: () => ({ tail: 2 }) }),
      2,
    );
    const info = pool.getRigInfo("a") as unknown as {
      boneCount: number;
      meshTop: number;
      tail: number;
    };
    assert.equal(info.boneCount, 3);
    assert.ok(Math.abs(info.meshTop - 0.95) < 1e-6);
    assert.equal(info.tail, 2);
    pool.dispose();
  });

  it("measures how far a body reaches, at the scale of the root it was given", () => {
    const pool = new SkinnedInstancePool(testConfig(), 2);
    // The head's far top corner: (0.15, 0.95, 0.65).
    const reach = Math.hypot(0.15, 0.95, 0.65);
    assert.ok(Math.abs((pool.getRigInfo("a")?.reach ?? 0) - reach) < 1e-6);

    const slot = pool.allocate("a");
    const root = new THREE.Matrix4().compose(
      new THREE.Vector3(40, 3, -12),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(0.4, 1.1, -0.2)),
      new THREE.Vector3(3, 3, 3),
    );
    pool.setInstanceMatrix(slot, root);
    assert.ok(Math.abs(pool.getInstanceReach(slot) - reach * 3) < 1e-4);

    pool.setInstanceMatrix(slot, new THREE.Matrix4().makeScale(0, 0, 0));
    assert.equal(
      pool.getInstanceReach(slot),
      0,
      "a hidden body reaches nowhere",
    );
    pool.free(slot);
    assert.equal(pool.getInstanceReach(slot), 0, "a freed slot draws nothing");
    pool.dispose();
  });

  it("draws a variant only where somebody of it is in the picture", () => {
    const roster = new InstancedEntityRoster();
    const pool = roster.register(
      new SkinnedInstancePool(testConfig({ hasBabies: false }), 4),
      null,
    );
    const place = (variant: "a" | "b", x: number, z: number, scale = 1) => {
      const slot = pool.allocate(variant);
      const matrix = new THREE.Matrix4().makeScale(scale, scale, scale);
      pool.setInstanceMatrix(slot, matrix.setPosition(x, 0, z));
      return slot;
    };
    place("a", 0, -20);
    const behind = place("b", 0, 20);
    const meshes = [...pool.listVariantMeshes().values()];
    const seenBy = ({ layers }: THREE.Camera) =>
      meshes
        .filter((mesh) => mesh.layers.test(layers))
        .map(({ name }) => name.slice(-1))
        .join("");
    let hasWall = false;
    const sight = { isBoxInSight: () => !hasWall };
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 500);
    const look = (yaw: number) => {
      camera.rotation.y = yaw;
      camera.updateMatrixWorld();
      roster.cullTo(camera, sight);
      return seenBy(camera);
    };

    // Both at first, so that both programs are built.
    for (let n = 0; n < 120; n++) assert.equal(look(0), "ab");
    assert.equal(look(0), "a");
    assert.equal(look(Math.PI), "b");
    assert.equal(seenBy(markShadowView(new THREE.OrthographicCamera())), "ab");
    // Neither in front nor behind.
    assert.equal(look(Math.PI / 2), "");

    // Anybody brings the whole variant in, unless hidden or gone again.
    const second = place("b", 3, -20);
    assert.equal(look(0), "ab");
    pool.free(second);
    assert.equal(look(0), "a");
    place("b", 3, -20, 0);
    assert.equal(look(0), "a");
    // A limb that reaches in from behind counts, however short at rest.
    const limb = new THREE.Matrix4();
    pool.setBoneMatrix(behind, 1, limb.setPosition(0, 0, -17));
    assert.equal(look(0), "a");
    pool.setBoneMatrix(behind, 1, limb.setPosition(0, 0, -21));
    assert.equal(look(0), "ab");
    pool.setBoneMatrix(behind, 1, limb.makeScale(1, 1, 200));
    assert.equal(look(0), "ab");
    pool.setBoneMatrix(behind, 1, limb.identity());
    assert.equal(look(0), "a");
    // Half the view is 11.5 blocks wide out there: a body past the edge
    // still reaches in when it is large enough.
    const giant = place("b", 16, -20, 1);
    assert.equal(look(0), "a");
    const matrix = new THREE.Matrix4().makeScale(5, 5, 5);
    pool.setInstanceMatrix(giant, matrix.setPosition(16, 0, -20));
    assert.equal(look(0), "ab");
    hasWall = true;
    assert.equal(look(0), "");
    roster.cullTo(camera);
    assert.equal(seenBy(camera), "ab");
    roster.dispose();
  });

  it("seeds and toggles the emissive attribute", () => {
    const pool = new SkinnedInstancePool(
      testConfig({ emissive: (variant) => (variant === "a" ? 1 : 0) }),
      2,
    );
    const slot = pool.allocate("a");
    const mesh = required(pool.listVariantMeshes().get("a"));
    const attr = mesh.geometry.getAttribute("instanceEmissive");
    assert.equal(attr.getX(0), 1);
    pool.setEmissive(slot, 0);
    assert.equal(attr.getX(0), 0);
    pool.dispose();
  });

  it("decays overlapping hits, clears reused slots and uploads bones between hits", () => {
    const pool = new SkinnedInstancePool(
      testConfig({ hitEffectIntensity: 0.75 }),
      2,
    );
    pool.allocate("a");
    const a = pool.allocate("a");
    const b = pool.allocate("b");
    const meshes = pool.listVariantMeshes();
    const hits = (key: string) => {
      const mesh = meshes.get(key);
      assert.ok(mesh);
      return mesh.geometry.getAttribute("instanceHitEffect");
    };
    const writeTexture = vi.fn();
    const renderer = {
      backend: {
        isWebGPUBackend: true,
        device: { queue: { writeTexture } },
        get: () => ({ texture: {} }),
      },
    } as unknown as THREE.Renderer;
    const clock = vi.spyOn(performance, "now").mockReturnValue(100);
    const frame = (time: number, first: number, second: number) => {
      clock.mockReturnValue(time);
      pool.update(0, renderer);
      assert.equal(hits("a").getX(0), 0);
      assert.equal(hits("a").getX(1), first);
      assert.equal(hits("b").getX(0), second);
    };
    try {
      frame(100, 0, 0);
      pool.markHit(a);
      frame(100, 0.75, 0);
      frame(200, 0.5, 0);
      pool.markHit(b);
      frame(300, 0.25, 0.5);
      pool.markHit(a);
      frame(400, 0.5, 0.25);
      pool.free(a);
      pool.allocate("a");
      frame(450, 0, 0.125);
      frame(500, 0, 0);
      writeTexture.mockClear();
      pool.setBoneMatrix(b, 1, new THREE.Matrix4().makeRotationX(1));
      frame(600, 0, 0);
      assert.equal(writeTexture.mock.calls.length, 1);
      pool.markHit(b);
      frame(750, 0, 0.375);
      frame(1000, 0, 0);
    } finally {
      clock.mockRestore();
      pool.dispose();
    }
  });

  it("tints one individual and hands the next body in its slot the paint", () => {
    const pool = new SkinnedInstancePool(testConfig(), 2);
    const first = pool.allocate("a");
    pool.allocate("a");
    const tint = required(
      pool.listVariantMeshes().get("a"),
    ).geometry.getAttribute("instanceTint");
    assert.deepEqual(
      readTint(tint, 0),
      [1, 1, 1],
      "the paint as baked by default",
    );
    assert.deepEqual(readTint(tint, 1), [1, 1, 1]);

    pool.setInstanceTint(first, 0.75, 0.5, 0.25);
    assert.deepEqual(readTint(tint, 0), [0.75, 0.5, 0.25]);
    assert.deepEqual(readTint(tint, 1), [1, 1, 1], "only that individual");

    pool.free(first);
    assert.deepEqual(readTint(tint, 0), [1, 1, 1], "a freed slot forgets it");
    pool.allocate("a");
    assert.deepEqual(
      readTint(tint, 0),
      [1, 1, 1],
      "the next animal there is its own",
    );
    pool.dispose();
  });
});

function readTint(
  attribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
  index: number,
): number[] {
  return [attribute.getX(index), attribute.getY(index), attribute.getZ(index)];
}

describe("InstancedEntity", () => {
  class Probe extends InstancedEntity<
    { position: [number, number, number]; size?: number; variant?: string },
    "a" | "b"
  > {
    tint: readonly [number, number, number] | null = null;
    protected animate(): void {}
    protected instanceTint() {
      return this.tint;
    }
  }

  it("wears its own tint in every slot it takes", () => {
    const pool = new SkinnedInstancePool(testConfig(), 2);
    const probe = new Probe("p", pool);
    probe.tint = [0.75, 0.5, 0.25];
    probe.onCreate({ position: [0, 0, 0], variant: "a" });
    const tintOf = (variant: string) =>
      required(pool.listVariantMeshes().get(variant)).geometry.getAttribute(
        "instanceTint",
      );
    assert.deepEqual(readTint(tintOf("a"), 0), [0.75, 0.5, 0.25]);

    // A variant change moves the body to another pool; the tint goes with it.
    probe.onUpdate({ position: [0, 0, 0], variant: "b" });
    assert.deepEqual(readTint(tintOf("b"), 0), [0.75, 0.5, 0.25]);
    assert.deepEqual(readTint(tintOf("a"), 0), [1, 1, 1]);
    probe.onDelete();
    assert.deepEqual(readTint(tintOf("b"), 0), [1, 1, 1]);
    pool.dispose();
  });

  it("bounds itself for the off-screen test by its body at its size", () => {
    const pool = new SkinnedInstancePool(testConfig(), 2);
    const reach = Math.hypot(0.15, 0.95, 0.65);
    const probe = new Probe("p", pool);
    assert.equal(probe.offscreenRadius, undefined, "no body, no bound");

    probe.onCreate({ position: [10, 0, 10], size: 6 });
    assert.ok(Math.abs((probe.offscreenRadius ?? 0) - reach * 6) < 1e-6);

    probe.onUpdate({ position: [10, 0, 10], size: 9 });
    assert.ok(Math.abs((probe.offscreenRadius ?? 0) - reach * 9) < 1e-6);

    // A small body keeps the default: its shadow and name still need room.
    probe.onUpdate({ position: [10, 0, 10], size: 1 });
    assert.equal(probe.offscreenRadius, 2);

    probe.onDelete();
    assert.equal(probe.offscreenRadius, undefined);
    pool.dispose();
  });
});

describe("defineSkinnedFamily", () => {
  it("compiles named bones into a pool config", () => {
    const family = defineSkinnedFamily({
      type: "critter",
      variants: ["sand", "moss"],
      bones: ["body", "head"],
      parts: () => [
        { bone: "body", size: [0.5, 0.4, 0.7], at: [0, 0.45, 0] },
        { bone: "head", size: [0.3, 0.3, 0.3], at: [0, 0.7, 0.4] },
      ],
    });
    assert.deepEqual(family.bone, { body: 0, head: 1 });
    assert.equal(family.config.boneCount, 2);
    assert.equal(family.config.partCount, 2);
    assert.equal(family.config.family, "critter");
    const geometry = family.config.buildGeometry("moss", false);
    assert.equal(geometry.getAttribute("skinIndex").getX(0), 0);
  });

  it("names the missing bone when a part points at one", () => {
    assert.throws(
      () =>
        defineSkinnedFamily({
          type: "broken",
          variants: ["only"],
          bones: ["body"],
          parts: () => [
            { bone: "tail" as "body", size: [1, 1, 1], at: [0, 0.5, 0] },
          ],
        }),
      /bone "tail", which is not in bones \[body\]/,
    );
  });
});
