import { AABB } from "@voxelize/aabb";
import { Collider, Engine as PhysicsEngine } from "@voxelize/physics-engine";
import { EntityMotionProtocol, MessageProtocol } from "@voxelize/protocol";
import {
  BoxGeometry,
  Group,
  Mesh,
  MeshBasicNodeMaterial,
  PerspectiveCamera,
  Sprite,
  SpriteNodeMaterial,
  Vector3,
} from "three/webgpu";
import { describe, expect, it, vi } from "vitest";

import { SpriteText } from "../libs/sprite-text";

import { Entities, Entity, ON_REQUEST_METADATA_METHOD } from "./entities";

type ProbeData = {
  position: [number, number, number];
  direction?: [number, number, number];
  rigidBody?: { isInFluid: boolean; fluidRatio: number };
  target?: { targetType?: string; position?: [number, number, number] | null };
  name?: string;
};

class ProbeEntity extends Entity<ProbeData> {
  public createCount = 0;
  public updateCount = 0;
  public deleteCount = 0;
  public snapCount = 0;

  onCreate = () => {
    this.createCount += 1;
  };

  onUpdate = () => {
    this.updateCount += 1;
  };

  onDelete = () => {
    this.deleteCount += 1;
  };

  snapToTarget = () => {
    this.snapCount += 1;
  };
}

function makeEntities(): Entities {
  const entities = new Entities();
  entities.setClass("probe", ProbeEntity);
  return entities;
}

function entityMessage(
  operation: "CREATE" | "UPDATE" | "DELETE" | "OUT_OF_RANGE",
  id: string,
  metadata: Partial<ProbeData> | null = { position: [0, 0, 0] },
  options: {
    motion?: EntityMotionProtocol;
    tick?: number;
    type?: string;
  } = {},
): MessageProtocol {
  return {
    type: "ENTITY",
    tick: options.tick,
    entities: [
      {
        operation,
        id,
        type: options.type ?? "probe",
        metadata,
        motion: options.motion,
      },
    ],
  } as MessageProtocol;
}

function initMessage(): MessageProtocol {
  return { type: "INIT", json: {} } as MessageProtocol;
}

describe("Entities interest lifecycle", () => {
  it("creates on CREATE and releases on OUT_OF_RANGE through onDelete", () => {
    const entities = makeEntities();

    entities.onMessage(entityMessage("CREATE", "a"));
    const probe = entities.getEntityById("a") as ProbeEntity;
    expect(probe.createCount).toBe(1);

    entities.onMessage(entityMessage("OUT_OF_RANGE", "a", null));
    expect(entities.getEntityById("a")).toBeUndefined();
    expect(probe.deleteCount).toBe(1);
  });

  it("lets the renderer go of everything under a released entity", () => {
    // three's WebGPU renderer frees a drawable's render state only on the
    // drawable's (or its material's) dispose event; an entity's meshes
    // often wear shared materials no one disposes, and a drawn name tag
    // kept the entity alive. Release fires it for the whole tree and frees
    // the labels, whatever the entity's own onDelete did.
    const entities = makeEntities();
    entities.onMessage(entityMessage("CREATE", "a"));
    const probe = entities.getEntityById("a") as ProbeEntity;
    const shared = new MeshBasicNodeMaterial();
    let sharedFreed = false;
    shared.addEventListener("dispose", () => {
      sharedFreed = true;
    });
    const body = new Mesh(new BoxGeometry(), shared);
    probe.add(body);
    // A label without a canvas (no DOM here): a sprite of SpriteText's kind.
    const tag = new Sprite(new SpriteNodeMaterial()) as SpriteText;
    Object.setPrototypeOf(tag, SpriteText.prototype);
    probe.add(tag);
    let bodyReleased = false;
    (body as unknown as Group).addEventListener("dispose" as never, () => {
      bodyReleased = true;
    });
    let tagFreed = false;
    tag.material.addEventListener("dispose", () => {
      tagFreed = true;
    });

    entities.onMessage(entityMessage("OUT_OF_RANGE", "a", null));

    expect(bodyReleased).toBe(true);
    expect(tagFreed).toBe(true);
    expect(sharedFreed).toBe(false);
  });

  it("resyncs an existing entity when the server re-creates it", () => {
    const entities = makeEntities();

    entities.onMessage(entityMessage("CREATE", "a"));
    const probe = entities.getEntityById("a") as ProbeEntity;

    entities.onMessage(entityMessage("CREATE", "a"));
    expect(entities.getEntityById("a")).toBe(probe);
    expect(probe.createCount).toBe(1);
    expect(probe.updateCount).toBe(1);
    expect(probe.snapCount).toBe(1);
  });

  it("treats metadata-less updates as keep-alives, never creating", () => {
    const entities = makeEntities();

    entities.onMessage(entityMessage("UPDATE", "ghost", null));
    expect(entities.getEntityById("ghost")).toBeUndefined();
  });

  it("releases every tracked entity when a new session INIT arrives", () => {
    const entities = makeEntities();

    entities.onMessage(entityMessage("CREATE", "a"));
    entities.onMessage(entityMessage("CREATE", "b"));
    const probeA = entities.getEntityById("a") as ProbeEntity;
    const probeB = entities.getEntityById("b") as ProbeEntity;

    entities.onMessage(initMessage());

    expect(entities.map.size).toBe(0);
    expect(probeA.deleteCount).toBe(1);
    expect(probeB.deleteCount).toBe(1);
  });

  it("streams a fresh session cleanly after an INIT resync", () => {
    const entities = makeEntities();

    entities.onMessage(entityMessage("CREATE", "a"));
    entities.onMessage(initMessage());
    entities.onMessage(entityMessage("CREATE", "a"));

    const probe = entities.getEntityById("a") as ProbeEntity;
    expect(probe.createCount).toBe(1);
    expect(entities.map.size).toBe(1);
  });
});

describe("Entities compact motion path", () => {
  it("folds a motion payload into the accumulated metadata", () => {
    const entities = makeEntities();
    entities.onMessage(
      entityMessage("CREATE", "a", {
        position: [0, 0, 0],
        name: "keeper",
        target: { targetType: "Players", position: [1, 1, 1] },
      }),
    );

    entities.onMessage(
      entityMessage("UPDATE", "a", null, {
        motion: {
          position: [5, 6, 7],
          direction: [0, 0, 1],
          rigidBody: { isInFluid: true, fluidRatio: 0.5 },
          targetPosition: [9, 9, 9],
        },
      }),
    );

    const probe = entities.getEntityById("a") as ProbeEntity;
    expect(probe.updateCount).toBe(1);
    expect(probe.metadata).toMatchObject({
      position: [5, 6, 7],
      direction: [0, 0, 1],
      rigidBody: { isInFluid: true, fluidRatio: 0.5 },
      name: "keeper",
      target: { targetType: "Players", position: [9, 9, 9] },
    });
  });

  it("merges partial metadata updates instead of replacing", () => {
    const entities = makeEntities();
    entities.onMessage(
      entityMessage("CREATE", "a", { position: [1, 2, 3], name: "keeper" }),
    );

    // A compact metadata-lane update carries only the non-motion keys.
    entities.onMessage(entityMessage("UPDATE", "a", { name: "renamed" }));

    const probe = entities.getEntityById("a") as ProbeEntity;
    expect(probe.metadata).toMatchObject({
      position: [1, 2, 3],
      name: "renamed",
    });
  });

  it("deep-merges target so metadata-lane updates keep the motion-maintained position", () => {
    const entities = makeEntities();
    entities.onMessage(
      entityMessage("CREATE", "a", {
        position: [0, 0, 0],
        target: { targetType: "Players", position: [1, 1, 1] },
      }),
    );

    // Motion maintains the target position...
    entities.onMessage(
      entityMessage("UPDATE", "a", null, {
        motion: { position: [2, 2, 2], targetPosition: [7, 7, 7] },
      }),
    );

    // ...then a metadata-lane update arrives with target identity only (the
    // compact server strips target.position). It must not drop the
    // motion-maintained position.
    entities.onMessage(
      entityMessage("UPDATE", "a", {
        target: { targetType: "Entities" },
      }),
    );

    const probe = entities.getEntityById("a") as ProbeEntity;
    expect(probe.metadata?.target).toMatchObject({
      targetType: "Entities",
      position: [7, 7, 7],
    });

    // An explicit incoming position (legacy full snapshot shape) still wins.
    entities.onMessage(
      entityMessage("UPDATE", "a", {
        target: { targetType: "Entities", position: [9, 9, 9] },
      }),
    );
    expect(probe.metadata?.target).toMatchObject({ position: [9, 9, 9] });
  });

  it("nulls the target position when motion reports the target lost", () => {
    const entities = makeEntities();
    entities.onMessage(
      entityMessage("CREATE", "a", {
        position: [0, 0, 0],
        target: { targetType: "Players", position: [1, 1, 1] },
      }),
    );

    entities.onMessage(
      entityMessage("UPDATE", "a", null, { motion: { position: [2, 2, 2] } }),
    );

    const probe = entities.getEntityById("a") as ProbeEntity;
    expect(probe.metadata?.target).toMatchObject({
      targetType: "Players",
      position: null,
    });
  });

  it("does not construct entities from motion-only updates", () => {
    const entities = makeEntities();

    entities.onMessage(
      entityMessage("UPDATE", "ghost", null, {
        motion: { position: [1, 2, 3] },
      }),
    );

    expect(entities.getEntityById("ghost")).toBeUndefined();
  });
});

describe("Entities resilience with consumers that destructure metadata", () => {
  // Production entity classes destructure/iterate metadata fields directly
  // (`const [x, y, z] = data.position`), so handing them metadata missing
  // those keys throws "x is not iterable" — the live staging breakage.
  class DestructuringEntity extends Entity<ProbeData> {
    public applied: [number, number, number][] = [];

    onCreate = (data: ProbeData) => {
      const [x, y, z] = data.position;
      this.applied.push([x, y, z]);
    };

    onUpdate = (data: ProbeData) => {
      const [x, y, z] = data.position;
      this.applied.push([x, y, z]);
    };
  }

  class ThrowingEntity extends Entity<ProbeData> {
    onCreate = () => {
      // A game-code bug: always throws on apply.
      throw new Error("boom");
    };

    onUpdate = () => {
      throw new Error("boom");
    };
  }

  function makeDestructuringEntities(): Entities {
    const entities = new Entities();
    entities.setClass("probe", ProbeEntity);
    entities.setClass("walker", DestructuringEntity);
    entities.setClass("buggy", ThrowingEntity);
    return entities;
  }

  it("never constructs an entity from a partial metadata-lane update", () => {
    const entities = makeDestructuringEntities();

    // A compact metadata-lane payload (position stripped server-side)
    // arrives for an entity whose CREATE this client never processed.
    expect(() =>
      entities.onMessage({
        type: "ENTITY",
        entities: [
          {
            operation: "UPDATE",
            id: "ghost",
            type: "walker",
            metadata: { name: "partial-only" },
          },
        ],
      } as MessageProtocol),
    ).not.toThrow();

    expect(entities.getEntityById("ghost")).toBeUndefined();

    // A full snapshot (carries position) still heals against old servers.
    entities.onMessage({
      type: "ENTITY",
      entities: [
        {
          operation: "UPDATE",
          id: "ghost",
          type: "walker",
          metadata: { position: [1, 2, 3] },
        },
      ],
    } as MessageProtocol);
    const healed = entities.getEntityById("ghost") as DestructuringEntity;
    expect(healed).toBeDefined();
    expect(healed.applied).toContainEqual([1, 2, 3]);
  });

  it("isolates a throwing entity so the rest of the batch still applies", () => {
    const entities = makeDestructuringEntities();
    entities.onMessage(
      entityMessage("CREATE", "healthy", { position: [0, 0, 0] }),
    );

    // One message carrying a poisoned entity first, then a healthy update:
    // the poison must not abort the batch (or escape the interceptor and
    // stall everything queued behind the message).
    expect(() =>
      entities.onMessage({
        type: "ENTITY",
        entities: [
          {
            operation: "CREATE",
            id: "bad",
            type: "buggy",
            metadata: { position: [1, 1, 1] },
          },
          {
            operation: "UPDATE",
            id: "healthy",
            type: "probe",
            metadata: { position: [9, 9, 9] },
          },
        ],
      } as MessageProtocol),
    ).not.toThrow();

    const healthy = entities.getEntityById("healthy") as ProbeEntity;
    expect(healthy.updateCount).toBe(1);
    expect(healthy.metadata?.position).toEqual([9, 9, 9]);
  });

  it("degrades an update whose motion failed to decode without ever losing position", () => {
    const entities = makeDestructuringEntities();
    entities.onMessage(
      entityMessage(
        "CREATE",
        "a",
        { position: [1, 2, 3], name: "keeper" },
        { type: "walker" },
      ),
    );
    const walker = entities.getEntityById("a") as DestructuringEntity;

    // The decode worker strips undecodable motion, so the update arrives
    // with neither metadata nor motion: a keep-alive. Nothing applies.
    expect(() =>
      entities.onMessage(
        entityMessage("UPDATE", "a", null, { type: "walker" }),
      ),
    ).not.toThrow();
    expect(walker.applied).toEqual([[1, 2, 3]]);

    // Same stripping with partial metadata attached: the merge keeps the
    // accumulated position; the consumer never sees an undefined position.
    entities.onMessage(
      entityMessage("UPDATE", "a", { name: "renamed" }, { type: "walker" }),
    );
    expect(walker.applied).toEqual([
      [1, 2, 3],
      [1, 2, 3],
    ]);
    expect(walker.metadata).toMatchObject({
      position: [1, 2, 3],
      name: "renamed",
    });
  });

  it("keeps iterable metadata fields iterable through merges and motion", () => {
    const entities = makeDestructuringEntities();
    entities.onMessage({
      type: "ENTITY",
      entities: [
        {
          operation: "CREATE",
          id: "a",
          type: "walker",
          metadata: {
            position: [1, 2, 3],
            path: {
              nodes: [
                [1, 1, 1],
                [2, 2, 2],
              ],
            },
          },
        },
      ],
    } as MessageProtocol);

    // Partial metadata update, then a motion-only update.
    entities.onMessage(entityMessage("UPDATE", "a", { name: "renamed" }));
    entities.onMessage(
      entityMessage("UPDATE", "a", null, { motion: { position: [4, 5, 6] } }),
    );

    const walker = entities.getEntityById("a") as DestructuringEntity;
    const metadata = walker.metadata as unknown as {
      position: number[];
      path: { nodes: number[][] };
    };
    expect(Array.isArray(metadata.position)).toBe(true);
    expect(metadata.position).toEqual([4, 5, 6]);
    expect(metadata.path.nodes).toEqual([
      [1, 1, 1],
      [2, 2, 2],
    ]);
    expect(walker.applied).toContainEqual([4, 5, 6]);
  });
});

describe("Entities out-of-order state protection", () => {
  it("reports the tick of the newest state it applied for an entity", () => {
    const entities = makeEntities();
    expect(entities.appliedTick("a")).toBeUndefined();
    entities.onMessage(
      entityMessage("CREATE", "a", { position: [0, 0, 0] }, { tick: 5 }),
    );
    expect(entities.appliedTick("a")).toBe(5);
    entities.onMessage(
      entityMessage("UPDATE", "a", { position: [1, 0, 0] }, { tick: 9 }),
    );
    // A late, older frame is dropped and never lowers the reported tick.
    entities.onMessage(
      entityMessage("UPDATE", "a", { position: [2, 0, 0] }, { tick: 7 }),
    );
    expect(entities.appliedTick("a")).toBe(9);
    expect(entities.appliedTick("b")).toBeUndefined();
  });

  it("never rewinds an entity to an older tick's state", () => {
    const entities = makeEntities();
    entities.onMessage(entityMessage("CREATE", "a", { position: [0, 0, 0] }));

    entities.onMessage(
      entityMessage("UPDATE", "a", { position: [10, 0, 0] }, { tick: 20 }),
    );
    entities.onMessage(
      entityMessage("UPDATE", "a", { position: [5, 0, 0] }, { tick: 10 }),
    );

    const probe = entities.getEntityById("a") as ProbeEntity;
    expect(probe.metadata?.position).toEqual([10, 0, 0]);
    expect(probe.updateCount).toBe(1);
  });

  it("blocks a stale update from resurrecting a released entity", () => {
    const entities = makeEntities();
    entities.onMessage(
      entityMessage("CREATE", "a", { position: [0, 0, 0] }, { tick: 1 }),
    );
    entities.onMessage(entityMessage("OUT_OF_RANGE", "a", null, { tick: 30 }));

    // A state frame captured before the release arrives late.
    entities.onMessage(
      entityMessage("UPDATE", "a", { position: [5, 0, 0] }, { tick: 20 }),
    );
    expect(entities.getEntityById("a")).toBeUndefined();

    // A genuine re-enter (newer tick) still streams.
    entities.onMessage(
      entityMessage("CREATE", "a", { position: [7, 0, 0] }, { tick: 40 }),
    );
    expect(entities.getEntityById("a")).toBeDefined();
  });

  it("applies a CREATE snapshot even when a newer partial UPDATE raced ahead", () => {
    const entities = makeEntities();

    // An unordered transport delivers a metadata-bearing UPDATE before the
    // reliable CREATE it causally follows.
    entities.onMessage(
      entityMessage("UPDATE", "a", { position: [5, 0, 0] }, { tick: 12 }),
    );
    const probe = entities.getEntityById("a") as ProbeEntity;
    expect(probe).toBeDefined();
    expect(probe.metadata?.name).toBeUndefined();

    // The CREATE (older tick, complete snapshot) must still apply — skipping
    // it would leave the entity permanently missing CREATE-only keys.
    entities.onMessage(
      entityMessage(
        "CREATE",
        "a",
        { position: [4, 0, 0], name: "keeper" },
        { tick: 10 },
      ),
    );
    expect(probe.metadata).toMatchObject({
      position: [4, 0, 0],
      name: "keeper",
    });
    expect(probe.snapCount).toBe(1);

    // The watermark did not regress: state older than the raced-ahead
    // UPDATE stays blocked, newer state applies.
    entities.onMessage(
      entityMessage("UPDATE", "a", { position: [1, 1, 1] }, { tick: 11 }),
    );
    expect(probe.metadata?.position).toEqual([4, 0, 0]);
    entities.onMessage(
      entityMessage("UPDATE", "a", { position: [6, 0, 0] }, { tick: 13 }),
    );
    expect(probe.metadata?.position).toEqual([6, 0, 0]);
  });

  it("keeps the release watermark monotonic so late lifecycle ticks cannot reopen resurrection", () => {
    const entities = makeEntities();
    entities.onMessage(
      entityMessage("CREATE", "a", { position: [0, 0, 0] }, { tick: 1 }),
    );

    // Fresh state applied from the unordered lane...
    entities.onMessage(
      entityMessage("UPDATE", "a", { position: [5, 0, 0] }, { tick: 20 }),
    );

    // ...then the reliable release arrives stamped at an OLDER tick. It must
    // not lower the watermark below the already-applied state.
    entities.onMessage(entityMessage("OUT_OF_RANGE", "a", null, { tick: 18 }));
    expect(entities.getEntityById("a")).toBeUndefined();

    // An in-between stale UPDATE (tick 19) would have resurrected the
    // entity if the watermark had regressed to 18.
    entities.onMessage(
      entityMessage("UPDATE", "a", { position: [9, 9, 9] }, { tick: 19 }),
    );
    expect(entities.getEntityById("a")).toBeUndefined();

    // A genuine re-enter still streams.
    entities.onMessage(
      entityMessage("CREATE", "a", { position: [7, 0, 0] }, { tick: 25 }),
    );
    expect(entities.getEntityById("a")).toBeDefined();
  });
});

describe("Entities motion and state ordered apart", () => {
  const motionAt = (x: number): EntityMotionProtocol =>
    ({ position: [x, 0, 0] }) as EntityMotionProtocol;

  const created = () => {
    const entities = makeEntities();
    entities.onMessage(
      entityMessage(
        "CREATE",
        "a",
        { position: [0, 0, 0], name: "first" },
        { tick: 1 },
      ),
    );
    return { entities, probe: entities.getEntityById("a") as ProbeEntity };
  };

  // The report this guards: a server repeats an entity's last state on the
  // reliable lane once it goes quiet; with one watermark for both lanes a
  // newer motion sample that landed first made that repeat "stale", and
  // the state it existed to deliver was thrown away.
  it("takes a state repeat that a newer motion sample overtook", () => {
    const { entities, probe } = created();
    entities.onMessage(
      entityMessage("UPDATE", "a", null, { tick: 20, motion: motionAt(9) }),
    );
    entities.onMessage(
      entityMessage("UPDATE", "a", { name: "renamed" }, { tick: 15 }),
    );
    expect(probe.metadata).toMatchObject({
      position: [9, 0, 0],
      name: "renamed",
    });
  });

  it("keeps a resting pose that lands after a newer state-only update", () => {
    const { entities, probe } = created();
    entities.onMessage(
      entityMessage("UPDATE", "a", { name: "renamed" }, { tick: 30 }),
    );
    entities.onMessage(
      entityMessage("UPDATE", "a", null, { tick: 25, motion: motionAt(4) }),
    );
    expect(probe.metadata).toMatchObject({
      position: [4, 0, 0],
      name: "renamed",
    });
    // Each lane still refuses what is older than its own newest.
    entities.onMessage(
      entityMessage("UPDATE", "a", { name: "older" }, { tick: 29 }),
    );
    entities.onMessage(
      entityMessage("UPDATE", "a", null, { tick: 24, motion: motionAt(1) }),
    );
    expect(probe.metadata).toMatchObject({
      position: [4, 0, 0],
      name: "renamed",
    });
    expect(probe.updateCount).toBe(2);
  });

  it("takes only the fresh lane of a payload that carries both", () => {
    const { entities, probe } = created();
    entities.onMessage(
      entityMessage("UPDATE", "a", null, { tick: 20, motion: motionAt(9) }),
    );
    // A full snapshot from before that motion: its pose is old news, its
    // state is not.
    entities.onMessage(
      entityMessage(
        "UPDATE",
        "a",
        { position: [1, 0, 0], name: "renamed" },
        { tick: 15 },
      ),
    );
    expect(probe.metadata).toMatchObject({
      position: [9, 0, 0],
      name: "renamed",
    });

    // And the other way round: state already newer, the pose still wanted.
    entities.onMessage(
      entityMessage("UPDATE", "a", { name: "newest" }, { tick: 40 }),
    );
    entities.onMessage(
      entityMessage(
        "UPDATE",
        "a",
        { name: "stale" },
        { tick: 35, motion: motionAt(12) },
      ),
    );
    expect(probe.metadata).toMatchObject({
      position: [12, 0, 0],
      name: "newest",
    });
  });

  it("lets nothing older than a release through on either lane", () => {
    const { entities } = created();
    entities.onMessage(entityMessage("OUT_OF_RANGE", "a", null, { tick: 30 }));
    entities.onMessage(
      entityMessage("UPDATE", "a", { name: "late" }, { tick: 20 }),
    );
    entities.onMessage(
      entityMessage(
        "UPDATE",
        "a",
        { position: [5, 0, 0], name: "late" },
        { tick: 25 },
      ),
    );
    expect(entities.getEntityById("a")).toBeUndefined();
    expect(entities.appliedTick("a")).toBe(30);
  });
});

describe("Entities released watermark retention", () => {
  const watermarkCount = (entities: Entities): number =>
    (entities as unknown as { lastAppliedTick: Map<string, number> })
      .lastAppliedTick.size;

  it("forgets a released entity's watermark once the retention window has passed", () => {
    const entities = new Entities({ releasedTickRetentionSeconds: 30 });
    entities.setClass("probe", ProbeEntity);
    const nowSpy = vi.spyOn(performance, "now");
    try {
      nowSpy.mockReturnValue(0);
      // A shoal streams past: every fish leaves a watermark behind.
      for (let i = 0; i < 50; i++) {
        entities.onMessage(
          entityMessage(
            "CREATE",
            `fish-${i}`,
            { position: [i, 0, 0] },
            {
              tick: 1,
            },
          ),
        );
        entities.onMessage(
          entityMessage("OUT_OF_RANGE", `fish-${i}`, null, { tick: 2 }),
        );
      }
      // A lifecycle event for an entity never constructed here also leaves
      // one, and has no release to hang the expiry on.
      entities.onMessage(
        entityMessage("OUT_OF_RANGE", "never-seen", null, { tick: 2 }),
      );
      expect(watermarkCount(entities)).toBe(51);

      // Inside the window the watermarks hold and still block stale state.
      nowSpy.mockReturnValue(10_000);
      entities.update();
      expect(watermarkCount(entities)).toBe(51);
      entities.onMessage(
        entityMessage("UPDATE", "fish-3", { position: [9, 9, 9] }, { tick: 1 }),
      );
      expect(entities.getEntityById("fish-3")).toBeUndefined();

      // Past it they are gone; the map is bounded by what is live.
      nowSpy.mockReturnValue(31_000);
      entities.update();
      expect(watermarkCount(entities)).toBe(0);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("keeps the watermark of an entity that streamed back in", () => {
    const entities = new Entities({ releasedTickRetentionSeconds: 30 });
    entities.setClass("probe", ProbeEntity);
    const nowSpy = vi.spyOn(performance, "now");
    try {
      nowSpy.mockReturnValue(0);
      entities.onMessage(
        entityMessage("CREATE", "a", { position: [0, 0, 0] }, { tick: 1 }),
      );
      entities.onMessage(entityMessage("OUT_OF_RANGE", "a", null, { tick: 2 }));
      nowSpy.mockReturnValue(5_000);
      entities.onMessage(
        entityMessage("CREATE", "a", { position: [1, 0, 0] }, { tick: 3 }),
      );

      // The re-entered entity is live: its watermark must outlive the
      // window that would have expired the released one.
      nowSpy.mockReturnValue(60_000);
      entities.update();
      expect(watermarkCount(entities)).toBe(1);
      expect(entities.getEntityById("a")).toBeDefined();
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe("Entities server-frozen entities", () => {
  class FrameProbe extends Entity<ProbeData & { frozen?: boolean }> {
    public frames = 0;
    public frozenFrames = 0;
    public snaps = 0;
    onCreate = () => {};
    onUpdate = () => {};
    onDelete = () => {};
    update = () => {
      this.frames += 1;
    };
    updateFrozen = () => {
      this.frozenFrames += 1;
    };
    snapToTarget = () => {
      this.snaps += 1;
    };
  }

  it("holds a frozen entity's pose but keeps its world-driven refresh running", () => {
    const entities = new Entities();
    entities.setClass("probe", FrameProbe);
    entities.onMessage(
      entityMessage("CREATE", "a", {
        position: [0, 0, 0],
        frozen: true,
      } as Partial<ProbeData>),
    );
    const probe = entities.getEntityById("a") as unknown as FrameProbe;

    entities.update();
    entities.update();
    expect(probe.frames).toBe(0);
    expect(probe.frozenFrames).toBe(2);
    expect(probe.snaps).toBe(2);

    entities.onMessage(
      entityMessage("UPDATE", "a", {
        position: [0, 0, 0],
        frozen: false,
      } as Partial<ProbeData>),
    );
    entities.update();
    expect(probe.frames).toBe(1);
    expect(probe.frozenFrames).toBe(2);
  });
});

describe("Entities off-screen updates", () => {
  class FrameProbe extends Entity<ProbeData> {
    public frames = 0;
    onCreate = () => {};
    onUpdate = () => {};
    onDelete = () => {};
    update = () => {
      this.frames += 1;
    };
  }

  const place = (entities: Entities, id: string, z: number) => {
    entities.onMessage(entityMessage("CREATE", id, { position: [0, 0, z] }));
    const probe = entities.getEntityById(id) as unknown as FrameProbe;
    probe.position.set(0, 0, z);
    return probe;
  };

  it("updates what the camera sees or stands near every frame, the rest in turn", () => {
    const entities = new Entities({ offscreenUpdateInterval: 4 });
    entities.setClass("probe", FrameProbe);
    // Looking down -z from the origin.
    const camera = new PerspectiveCamera(70, 1, 0.1, 500);
    camera.updateMatrixWorld();
    const ahead = place(entities, "ahead", -40);
    const behind = place(entities, "behind", 40);
    const near = place(entities, "near", 6);
    const pinned = place(entities, "pinned", 60);
    pinned.offscreenUpdateInterval = 1;

    const cameraPos = new Vector3();
    for (let i = 0; i < 12; i++) entities.update(cameraPos, 1000, camera);

    expect(ahead.frames).toBe(12);
    expect(near.frames).toBe(12);
    expect(pinned.frames).toBe(12);
    expect(behind.frames).toBe(3);
    // Without the camera nothing is skipped.
    entities.update(cameraPos, 1000);
    expect(behind.frames).toBe(4);
  });

  it("counts what stands behind a wall as out of view, however near it is", () => {
    let wallAt = -10;
    const asked: number[][] = [];
    const entities = new Entities({
      offscreenUpdateInterval: 4,
      isInSight: (min, max) => {
        asked.push([...min, ...max]);
        return max[2] > wallAt;
      },
    });
    entities.setClass("probe", FrameProbe);
    const camera = new PerspectiveCamera(70, 1, 0.1, 500);
    camera.updateMatrixWorld();
    const before = place(entities, "before", -6);
    // Straight ahead and close, but past the wall.
    const past = place(entities, "past", -13);
    // Its body reaches back through the wall's plane: some of it is seen.
    const long = place(entities, "long", -14);
    long.offscreenRadius = 5;
    const pinned = place(entities, "pinned", -20);
    pinned.offscreenUpdateInterval = 1;

    const cameraPos = new Vector3();
    for (let i = 0; i < 12; i++) entities.update(cameraPos, 1000, camera);
    expect(before.frames).toBe(12);
    expect(long.frames).toBe(12);
    expect(pinned.frames).toBe(12);
    expect(past.frames).toBe(3);
    expect(asked).toContainEqual([-2, -2, -15, 2, 2, -11]);
    // The wall opens: posed in the very next frame, and in every one after.
    wallAt = -100;
    for (let i = 0; i < 4; i++) entities.update(cameraPos, 1000, camera);
    expect(past.frames).toBe(7);
  });

  it("judges an entity that poses a child, its group left at the origin, by where the server put it", () => {
    const entities = new Entities({ offscreenUpdateInterval: 4 });
    entities.setClass("probe", FrameProbe);
    // Far from the world origin, looking down -z: the origin is off screen.
    const camera = new PerspectiveCamera(70, 1, 0.1, 500);
    camera.position.set(200, 0, 0);
    camera.updateMatrixWorld();
    const replicate = (id: string, z: number) => {
      entities.onMessage(
        entityMessage("CREATE", id, { position: [200, 0, z] }),
      );
      return entities.getEntityById(id) as unknown as FrameProbe;
    };
    const ahead = replicate("ahead", -40);
    const near = replicate("near", 6);
    const behind = replicate("behind", 40);
    expect(ahead.position.toArray()).toEqual([0, 0, 0]);

    const cameraPos = camera.position.clone();
    for (let i = 0; i < 12; i++) entities.update(cameraPos, 1000, camera);

    expect(ahead.frames).toBe(12);
    expect(near.frames).toBe(12);
    expect(behind.frames).toBe(3);
  });

  it("bounds a long body by what a game says it draws, asked on its turn", () => {
    const reaches = new Map<string, number>([["whale", 30]]);
    let asks = 0;
    const entities = new Entities({
      offscreenUpdateInterval: 4,
      offscreenRadiusOf: (entity) => {
        asks += 1;
        return reaches.get(entity.entId);
      },
    });
    entities.setClass("probe", FrameProbe);
    // Looking down -z from the origin, 70 degrees wide: at z = -40 the view
    // ends 28 blocks to the side.
    const camera = new PerspectiveCamera(70, 1, 0.1, 500);
    camera.updateMatrixWorld();
    const side = (id: string) => {
      entities.onMessage(
        entityMessage("CREATE", id, { position: [55, 0, -40] }),
      );
      const probe = entities.getEntityById(id) as unknown as FrameProbe;
      probe.position.set(55, 0, -40);
      return probe;
    };
    // Both stand 27 blocks past the edge of the view; the whale's flukes
    // reach back into it.
    const whale = side("whale");
    const minnow = side("minnow");
    const named = side("named");
    named.offscreenRadius = 30;

    const cameraPos = new Vector3();
    for (let i = 0; i < 12; i++) entities.update(cameraPos, 1000, camera);

    expect(whale.frames).toBe(12);
    expect(named.frames).toBe(12);
    expect(minnow.frames).toBe(3);
    // Once when first met, then on each entity's turn: never every frame,
    // and never for an entity that names its own radius.
    expect(asks).toBe(2 + 3 + 3);

    // The body shrinks (a calf takes its place): bounded anew by its turn.
    reaches.set("whale", 1);
    for (let i = 0; i < 12; i++) entities.update(cameraPos, 1000, camera);
    expect(whale.frames).toBe(12 + 3 + 3);
  });

  it("hides by distance from where the server put an entity whose group stays at the origin", () => {
    class Hideable extends FrameProbe {
      public hidden: boolean | null = null;
      setHidden = (hidden: boolean) => {
        this.hidden = hidden;
      };
    }
    const entities = new Entities();
    entities.setClass("probe", Hideable);
    entities.onMessage(
      entityMessage("CREATE", "close", { position: [200, 0, -10] }),
    );
    entities.onMessage(
      entityMessage("CREATE", "far", { position: [200, 0, -400] }),
    );
    const close = entities.getEntityById("close") as unknown as Hideable;
    const far = entities.getEntityById("far") as unknown as Hideable;

    entities.update(new Vector3(200, 0, 0), 64);

    expect(close.hidden).toBe(false);
    expect(close.frames).toBe(1);
    expect(far.hidden).toBe(true);
    expect(far.frames).toBe(0);
  });
});

describe("Entity scene walk", () => {
  it("places an entity only while something under it draws", () => {
    const entity = new Entity("a");
    const tag = new Group();
    tag.visible = false;
    entity.add(tag);
    entity.position.set(3, 4, 5);
    entity.updateMatrixWorld();
    expect(entity.matrixWorld.elements[12]).toBe(0);
    // Asked for directly, it is where it stands.
    expect(entity.getWorldPosition(new Vector3()).toArray()).toEqual([3, 4, 5]);
    entity.position.set(6, 7, 8);
    tag.visible = true;
    entity.updateMatrixWorld();
    expect(entity.matrixWorld.elements[12]).toBe(6);
    expect(tag.matrixWorld.elements[13]).toBe(7);
  });
});

describe("Entities on-request metadata", () => {
  const requests = (entities: Entities) =>
    entities.packets.map((packet) => ({
      name: packet.method?.name,
      payload: JSON.parse(packet.method?.payload ?? "null"),
    }));

  it("asks once per change, and again on a fresh session while wanted", () => {
    const entities = new Entities();
    entities.setOnRequestMetadata(false);
    expect(entities.packets).toHaveLength(0);

    entities.setOnRequestMetadata(true);
    entities.setOnRequestMetadata(true);
    expect(requests(entities)).toEqual([
      { name: ON_REQUEST_METADATA_METHOD, payload: { on: true } },
    ]);

    // A reconnect is a new server session that has forgotten the ask.
    entities.packets.length = 0;
    entities.onMessage({ type: "INIT" } as MessageProtocol);
    expect(requests(entities)).toEqual([
      { name: ON_REQUEST_METADATA_METHOD, payload: { on: true } },
    ]);

    entities.packets.length = 0;
    entities.setOnRequestMetadata(false);
    entities.onMessage({ type: "INIT" } as MessageProtocol);
    expect(requests(entities)).toEqual([
      { name: ON_REQUEST_METADATA_METHOD, payload: { on: false } },
    ]);
  });
});

describe("Entities metadata a server repeats", () => {
  type CreatureData = ProbeData & {
    wander?: { state: { kind: string; since: number }; home: number[] };
    herd?: { id: string; members: string[] };
  };

  class CreatureEntity extends Entity<CreatureData> {}

  function makeCreatures(): Entities {
    const entities = new Entities();
    entities.setClass("creature", CreatureEntity);
    return entities;
  }

  const whole = (since: number, members: string[] = ["a", "b"]) => ({
    wander: { state: { kind: "Wandering", since }, home: [4, 60, -2] },
    herd: { id: "h1", members },
    name: "Doe",
  });

  function createCreature(entities: Entities): CreatureEntity {
    entities.onMessage(
      entityMessage(
        "CREATE",
        "c1",
        { position: [0, 0, 0], ...whole(10) } as Partial<ProbeData>,
        { type: "creature" },
      ),
    );
    return entities.map.get("c1") as CreatureEntity;
  }

  const update = (entities: Entities, metadata: object) =>
    entities.onMessage(
      entityMessage("UPDATE", "c1", metadata as Partial<ProbeData>, {
        type: "creature",
      }),
    );

  it("keeps the value it holds when the same one arrives again", () => {
    const entities = makeCreatures();
    const creature = createCreature(entities);
    const held = creature.metadata!;

    // One key changed, so the server sent the creature's whole metadata.
    update(entities, whole(25));

    const merged = creature.metadata!;
    expect(merged.wander).toEqual(whole(25).wander);
    expect(merged.wander).not.toBe(held.wander);
    // What did not change is the very value that was here already.
    expect(merged.herd).toBe(held.herd);
    expect(merged.name).toBe("Doe");
    expect(merged.position).toBe(held.position);
  });

  it("takes a value that differs anywhere inside it", () => {
    const entities = makeCreatures();
    const creature = createCreature(entities);
    const held = creature.metadata!;

    update(entities, whole(10, ["a", "b", "c"]));
    expect(creature.metadata!.herd).toEqual({
      id: "h1",
      members: ["a", "b", "c"],
    });
    expect(creature.metadata!.herd).not.toBe(held.herd);
    expect(creature.metadata!.wander).toBe(held.wander);

    // Fewer keys is a difference too, and so is an array against an object.
    update(entities, { wander: { state: { kind: "Wandering", since: 10 } } });
    expect(creature.metadata!.wander).toEqual({
      state: { kind: "Wandering", since: 10 },
    });
    update(entities, { herd: ["a", "b", "c"] });
    expect(creature.metadata!.herd).toEqual(["a", "b", "c"]);
    update(entities, { herd: null });
    expect(creature.metadata!.herd).toBeNull();
  });

  it("still hands every update a metadata object of its own", () => {
    const entities = makeCreatures();
    const creature = createCreature(entities);
    const held = creature.metadata!;
    update(entities, whole(10));
    expect(creature.metadata).not.toBe(held);
    expect(creature.metadata).toEqual(held);
  });

  it("keeps a target whose identity arrives unchanged, with its position", () => {
    const entities = makeCreatures();
    const creature = createCreature(entities);
    update(entities, { target: { targetType: "Player", id: "p1" } });
    entities.onMessage(
      entityMessage("UPDATE", "c1", null, {
        type: "creature",
        motion: { position: [1, 0, 0], targetPosition: [9, 9, 9] },
      }),
    );
    const tracked = creature.metadata!.target;
    expect(tracked).toEqual({
      targetType: "Player",
      id: "p1",
      position: [9, 9, 9],
    });

    // The metadata lane repeats the identity: nothing about it changed.
    update(entities, { target: { targetType: "Player", id: "p1" } });
    expect(creature.metadata!.target).toBe(tracked);

    // A new identity lays over the held target and keeps its position.
    update(entities, { target: { targetType: "Entity", id: "e7" } });
    expect(creature.metadata!.target).toEqual({
      targetType: "Entity",
      id: "e7",
      position: [9, 9, 9],
    });
  });
});

describe("Entities replicated colliders", () => {
  function physicsEngine(
    getVoxel: (vx: number, vy: number, vz: number) => AABB[] = () => [],
  ) {
    return new PhysicsEngine(
      getVoxel,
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
    );
  }

  function solidEntities(physics: PhysicsEngine) {
    const entities = new Entities({ physics });
    entities.setClass("probe", ProbeEntity);
    return entities;
  }

  const boundsOf = (aabbs: readonly AABB[]) =>
    aabbs.map((aabb) => [
      aabb.minX,
      aabb.minY,
      aabb.minZ,
      aabb.maxX,
      aabb.maxY,
      aabb.maxZ,
    ]);

  const solid = (
    position: [number, number, number],
    colliders: unknown[],
  ): Partial<ProbeData> => ({ position, colliders }) as Partial<ProbeData>;

  it("places an entity's colliders at its position, moves them with it and drops them on release", () => {
    const physics = physicsEngine();
    const added = vi.spyOn(physics, "addCollider");
    const updated = vi.spyOn(physics, "updateCollider");
    const entities = solidEntities(physics);
    const boxes = [[-1, 0, -1, 1, 2, 1]];

    entities.onMessage(entityMessage("CREATE", "a", solid([10, 5, -3], boxes)));
    expect(added).toHaveBeenCalledTimes(1);
    const collider = added.mock.results[0].value as Collider;
    expect(boundsOf(collider.aabbs)).toEqual([[9, 5, -4, 11, 7, -2]]);

    updated.mockClear();
    entities.onMessage(
      entityMessage("UPDATE", "a", null, { motion: { position: [12, 5, -3] } }),
    );
    expect(updated).toHaveBeenCalledTimes(1);
    expect(boundsOf(collider.aabbs)).toEqual([[11, 5, -4, 13, 7, -2]]);

    // Standing still, and the same boxes resent beside another key, move
    // nothing.
    entities.onMessage(
      entityMessage("UPDATE", "a", null, { motion: { position: [12, 5, -3] } }),
    );
    entities.onMessage(
      entityMessage("UPDATE", "a", {
        name: "renamed",
        colliders: [[-1, 0, -1, 1, 2, 1]],
      } as Partial<ProbeData>),
    );
    expect(updated).toHaveBeenCalledTimes(1);

    entities.onMessage(entityMessage("OUT_OF_RANGE", "a", null));
    expect(collider.aabbs).toEqual([]);
    expect(added).toHaveBeenCalledTimes(1);
  });

  it("drops an entity's colliders when the server empties them, and on a new session", () => {
    const physics = physicsEngine();
    const removed = vi.spyOn(physics, "removeCollider");
    const entities = solidEntities(physics);

    entities.onMessage(
      entityMessage("CREATE", "a", solid([0, 0, 0], [[0, 0, 0, 1, 2, 0.2]])),
    );
    entities.onMessage(
      entityMessage("UPDATE", "a", { colliders: [] } as Partial<ProbeData>),
    );
    expect(removed).toHaveBeenCalledTimes(1);

    entities.onMessage(
      entityMessage("CREATE", "b", solid([0, 0, 0], [[0, 0, 0, 1, 1, 1]])),
    );
    entities.onMessage(initMessage());
    expect(removed).toHaveBeenCalledTimes(2);
  });

  it("stops a body at an entity's colliders, wherever the entity goes", () => {
    const physics = physicsEngine((vx, vy, vz) =>
      vy === 0 ? [new AABB(vx, vy, vz, vx + 1, vy + 1, vz + 1)] : [],
    );
    const entities = solidEntities(physics);
    entities.onMessage(
      entityMessage(
        "CREATE",
        "a",
        solid([4, 1, 0], [[-0.5, 0, -2, 0.5, 2, 2]]),
      ),
    );
    const body = physics.addBody({
      aabb: new AABB(-0.4, 1, -0.4, 0.4, 2.8, 0.4),
    });
    const walk = () => {
      for (let frame = 0; frame < 60; frame++) {
        body.velocity[0] = 4;
        body.markActive();
        physics.update(1 / 60);
      }
    };

    walk();
    expect(body.aabb.maxX).toBeLessThanOrEqual(3.5);
    expect(body.aabb.maxX).toBeGreaterThan(3.49);

    entities.onMessage(
      entityMessage("UPDATE", "a", null, { motion: { position: [20, 1, 0] } }),
    );
    walk();
    expect(body.aabb.minX).toBeGreaterThan(4.5);
    expect(body.aabb.maxX).toBeLessThanOrEqual(19.5);
  });

  it("leaves out a box the engine would refuse, and says so once per type", () => {
    const physics = physicsEngine();
    const added = vi.spyOn(physics, "addCollider");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const entities = solidEntities(physics);
    const boxes = [[0, 0, 0, 1, 1, 1], [1, 1, 1, 0, 0, 0], [0, 0, 0, 1], "box"];

    entities.onMessage(entityMessage("CREATE", "a", solid([0, 0, 0], boxes)));
    entities.onMessage(entityMessage("CREATE", "b", solid([0, 0, 0], boxes)));

    const collider = added.mock.results[0].value as Collider;
    expect(boundsOf(collider.aabbs)).toEqual([[0, 0, 0, 1, 1, 1]]);
    expect(entities.getEntityById("a")).toBeDefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('"probe"');
    warn.mockRestore();
  });

  it("leaves entities without colliders, and every entity without an engine, alone", () => {
    const physics = physicsEngine();
    const added = vi.spyOn(physics, "addCollider");
    const entities = solidEntities(physics);
    entities.onMessage(entityMessage("CREATE", "a"));
    expect(added).not.toHaveBeenCalled();

    const headless = makeEntities();
    headless.onMessage(
      entityMessage("CREATE", "b", solid([0, 0, 0], [[0, 0, 0, 1, 1, 1]])),
    );
    expect(headless.getEntityById("b")).toBeDefined();
  });
});
