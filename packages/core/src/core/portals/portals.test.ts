import type { MessageProtocol } from "@voxelize/protocol";
import {
  PerspectiveCamera,
  Vector2,
  Vector3,
  type Renderer,
} from "three/webgpu";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Coords2, Coords3 } from "../../types";
import { METHOD_REJECTED_REPLY } from "../method";

import { sideOf, transformPointThrough, type Portal } from "./frame";

import {
  PORTALS_CHANGED,
  PORTAL_CROSSED_REPLY,
  PORTAL_CROSS_METHOD,
  Portals,
  type PortalsOptions,
  type PortalsParams,
} from ".";

const { sockets, FakeNetwork } = vi.hoisted(() => {
  /** Every far socket made, in order: what it joined and how. */
  const sockets: FakeNetwork[] = [];

  class FakeNetwork {
    clientInfo = { id: "", username: "" };
    joined = false;
    joins: { world: string; observe?: string }[] = [];
    connect = vi.fn(async () => this);
    register = vi.fn();
    disconnect = vi.fn();
    leave = vi.fn(() => {
      this.joined = false;
    });
    join = vi.fn(async (world: string, options: { observe?: string } = {}) => {
      this.joined = true;
      this.joins.push({ world, ...options });
      return this;
    });
    constructor() {
      sockets.push(this);
    }
  }

  return { sockets, FakeNetwork };
});

vi.mock("../network", () => ({ Network: FakeNetwork }));

const gate: Portal = {
  id: "gate",
  frame: { center: [0, 66, 0], normal: [0, 0, 1], width: 2, height: 3 },
  targetWorld: "there",
  targetFrame: { center: [40, 80, 8], normal: [1, 0, 0], width: 2, height: 3 },
};
const back: Portal = {
  id: "gate",
  frame: gate.targetFrame,
  targetWorld: "here",
  targetFrame: gate.frame,
};

const fakeWorld = () => ({
  isInitialized: false,
  options: { chunkSize: 16 },
  add: vi.fn(),
  initialize: vi.fn(async function (this: { isInitialized: boolean }) {
    this.isInitialized = true;
  }),
  leaveWorld: vi.fn(),
  update: vi.fn(),
  updateShaderLighting: vi.fn(),
  renderFrame: vi.fn(),
  renderRadius: 4,
  groundStandIn: null as unknown,
  isAreaMeshed: vi.fn(() => true),
  isChunkMeshed: vi.fn<[cx: number, cz: number], boolean>(() => true),
  meshedChunks: vi.fn((): Coords2[] => []),
  meshGeneration: 0,
  dispose: vi.fn(),
});

const renderer = {
  getDrawingBufferSize: (size: Vector2) => size.set(64, 32),
  getRenderTarget: () => null,
  getMRT: () => null,
  setRenderTarget: vi.fn(),
  setMRT: vi.fn(),
  setTransparentSort: vi.fn(),
} as unknown as Renderer;

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const setup = (options: Partial<PortalsOptions> = {}) => {
  const eye = new Vector3(0, 66, 30);
  const world = { ...fakeWorld(), isInitialized: true };
  /** Every far world made, in order: the window's first, then the way back. */
  const fars: ReturnType<typeof fakeWorld>[] = [];
  const network = {
    world: "here",
    clientInfo: { id: "me", username: "me" },
    connection: { serverURL: "ws://server", options: {} },
    join: vi.fn(async (name: string) => {
      network.world = name;
      return network;
    }),
  };
  const controls = {
    object: { position: eye },
    body: {
      velocity: [0, 0, -4],
      position: [0, 65, 30] as Coords3,
      getPosition() {
        return this.position;
      },
      setPosition: vi.fn(function (
        this: { position: Coords3 },
        position: Coords3,
      ) {
        this.position = position;
      }),
    },
    getDirection: () => new Vector3(0, 0, -1),
    setDirection: vi.fn(),
    teleportToExact: vi.fn((x: number, y: number, z: number) =>
      eye.set(x, y, z),
    ),
  };
  const portals = new Portals({
    world,
    network,
    controls,
    camera: new PerspectiveCamera(),
    createWorld: () => {
      const far = fakeWorld();
      fars.push(far);
      return far;
    },
    options: { openDistance: 16, closeDistance: 24, ...options },
  } as unknown as PortalsParams);
  const init = (list: Portal[]) =>
    portals.onMessage({
      type: "INIT",
      json: { id: "me", portals: list },
    } as MessageProtocol);
  const reply = (name: string, payload: object) =>
    portals.onMessage({
      type: "METHOD",
      method: { name, payload: JSON.stringify(payload) },
    } as MessageProtocol);
  const walkTo = async (z: number) => {
    eye.setZ(z);
    portals.update();
    await settle();
  };
  return { portals, eye, world, fars, network, controls, init, reply, walkTo };
};

beforeEach(() => {
  sockets.length = 0;
});

describe("Portals opening and closing", () => {
  it("joins the far world within the open distance and lets it go only past the close one", async () => {
    const { init, walkTo, fars } = setup({ keepWayBack: false });
    init([gate]);

    await walkTo(30);
    expect(sockets).toHaveLength(0);

    await walkTo(10);
    const [socket] = sockets;
    const [far] = fars;
    expect(socket.clientInfo.id).toBe("me");
    expect(socket.joins).toEqual([{ world: "there", observe: "gate" }]);
    expect(far.initialize).toHaveBeenCalledTimes(1);

    // Between the two distances it stays: no join and leave each step.
    await walkTo(20);
    expect(socket.leave).not.toHaveBeenCalled();

    await walkTo(25);
    expect(socket.leave).toHaveBeenCalledTimes(1);
    expect(far.leaveWorld).toHaveBeenCalledTimes(1);

    // Back in reach: the same far world joins again, it is not built twice.
    await walkTo(10);
    expect(sockets).toHaveLength(1);
    expect(socket.joins).toHaveLength(2);
    expect(far.initialize).toHaveBeenCalledTimes(1);
  });

  it("keeps the way back: a second far world watches this side of the portal, opened and let go with the first", async () => {
    const { init, walkTo } = setup();
    init([gate]);

    await walkTo(10);
    const [ahead, behind] = sockets;
    expect(ahead.joins).toEqual([{ world: "there", observe: "gate" }]);
    expect(behind.joins).toEqual([{ world: "here", observe: "gate" }]);

    await walkTo(25);
    expect(ahead.leave).toHaveBeenCalledTimes(1);
    expect(behind.leave).toHaveBeenCalledTimes(1);
  });

  it("closes the window when the server removes its portal, and reopens it when it is added back", async () => {
    const { init, reply, walkTo } = setup({ keepWayBack: false });
    init([gate]);
    await walkTo(10);
    const [socket] = sockets;

    reply(PORTALS_CHANGED, { portals: [] });
    await walkTo(10);
    expect(socket.leave).toHaveBeenCalledTimes(1);

    reply(PORTALS_CHANGED, { portals: [gate] });
    await walkTo(10);
    expect(socket.joins).toEqual([
      { world: "there", observe: "gate" },
      { world: "there", observe: "gate" },
    ]);
  });

  it("follows a portal moved under its own id to its new far side", async () => {
    const { init, reply, walkTo } = setup({ keepWayBack: false });
    init([gate]);
    await walkTo(10);
    const [socket] = sockets;
    const moved: Portal = { ...gate, targetWorld: "elsewhere" };

    reply(PORTALS_CHANGED, { portals: [moved] });
    await walkTo(10);
    expect(socket.leave).toHaveBeenCalledTimes(1);
    await walkTo(10);
    expect(socket.joins.at(-1)).toEqual({
      world: "elsewhere",
      observe: "gate",
    });
  });

  it("refuses a close distance that is not past the open one", () => {
    expect(
      () =>
        new Portals({
          world: fakeWorld(),
          options: { openDistance: 16, closeDistance: 16 },
        } as unknown as PortalsParams),
    ).toThrow(/closeDistance \(16\) must be greater than openDistance \(16\)/);
  });
});

describe("Portals drawing the far worlds it does not show", () => {
  // From the origin, the frame at z = 0 is edge-on: the window is not seen.
  const camera = new PerspectiveCamera();

  it("draws each one unseen when its land changes, as a window shows it from each side, a side a frame", async () => {
    const { portals, init, walkTo, fars } = setup();
    init([gate]);
    await walkTo(10);
    const [ahead, behind] = fars;
    const seenFrom = new Map<unknown, number[][][]>(
      fars.map((far) => [far, []]),
    );
    for (const far of fars) {
      far.renderFrame.mockImplementation(
        (_r: unknown, from: PerspectiveCamera) =>
          seenFrom.get(far)!.push([
            from.position.toArray(),
            from
              .getWorldDirection(new Vector3())
              .toArray()
              .map((n) => Math.round(n * 1e6) / 1e6 + 0),
          ]),
      );
    }

    portals.renderFrame(renderer, camera, null);
    portals.renderFrame(renderer, camera, null);
    // From behind its end looking out of the front, then the other way.
    expect(seenFrom.get(ahead)).toEqual([
      [
        [39, 80, 8],
        [1, 0, 0],
      ],
      [
        [41, 80, 8],
        [-1, 0, 0],
      ],
    ]);
    expect(seenFrom.get(behind)).toEqual([
      [
        [0, 66, -1],
        [0, 0, 1],
      ],
      [
        [0, 66, 1],
        [0, 0, -1],
      ],
    ]);

    // Land that has not changed is not drawn again.
    portals.renderFrame(renderer, camera, null);
    expect(ahead.renderFrame).toHaveBeenCalledTimes(2);
    expect(behind.renderFrame).toHaveBeenCalledTimes(2);

    behind.meshGeneration += 1;
    portals.renderFrame(renderer, camera, null);
    portals.renderFrame(renderer, camera, null);
    portals.renderFrame(renderer, camera, null);
    expect(ahead.renderFrame).toHaveBeenCalledTimes(2);
    expect(behind.renderFrame).toHaveBeenCalledTimes(4);
  });

  it("draws the window's world unseen only from the side the window does not show", async () => {
    const { portals, init, walkTo, fars } = setup();
    init([gate]);
    await walkTo(10);
    const [ahead] = fars;
    const fromFront = new PerspectiveCamera();
    fromFront.position.set(0, 66, 6);
    fromFront.lookAt(0, 66, 0);
    fromFront.updateMatrixWorld();

    portals.renderFrame(renderer, fromFront, null);
    portals.renderFrame(renderer, fromFront, null);
    // The window draws it from the front each frame; unseen, only the back once.
    expect(ahead.renderFrame).toHaveBeenCalledTimes(3);
    expect(ahead.renderFrame.mock.calls[0][1]).not.toBe(portals.view.camera);
    expect(ahead.renderFrame.mock.calls[1][1]).toBe(portals.view.camera);
    expect(ahead.renderFrame.mock.calls[2][1]).toBe(portals.view.camera);
  });

  it("prepare waits until both are drawn with the land at their ends", async () => {
    const { portals, init, fars } = setup();
    init([gate]);
    let isPrepared = false;
    const preparing = portals.prepare().then(() => {
      isPrepared = true;
    });
    await settle();
    const [, behind] = fars;

    behind.isAreaMeshed.mockReturnValue(false);
    portals.renderFrame(renderer, camera, null);
    await settle();
    expect(isPrepared).toBe(false);

    behind.isAreaMeshed.mockReturnValue(true);
    behind.meshGeneration += 1;
    portals.renderFrame(renderer, camera, null);
    await settle();
    expect(isPrepared).toBe(false);

    portals.renderFrame(renderer, camera, null);
    await preparing;
    expect(behind.renderFrame).toHaveBeenCalledTimes(3);
  });

  it("prepare warns and stops waiting when no frame draws them", async () => {
    const { portals, init } = setup({ handoffTimeoutMs: 10 });
    init([gate]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await portals.prepare();

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("draw frames through renderFrame"),
    );
    warn.mockRestore();
  });
});

describe("Portals crossing", () => {
  const crossed = async (options: Partial<PortalsOptions> = {}) => {
    const ctx = setup(options);
    ctx.init([gate]);
    await ctx.walkTo(0.4);
    await ctx.walkTo(-0.2);
    return ctx;
  };

  it("asks the server when the eye steps through the opening", async () => {
    const { portals } = await crossed();
    expect(portals.packets).toEqual([
      {
        type: "METHOD",
        method: {
          name: PORTAL_CROSS_METHOD,
          payload: JSON.stringify({ portal: "gate" }),
        },
      },
    ]);
  });

  it("asks when the eye steps through the back of the opening, and lands behind the far frame", async () => {
    const { portals, eye, reply, controls, init } = setup({
      keepWayBack: false,
    });
    init([gate]);
    // Round the side of the frame, not through it, then in through its back.
    const path: Coords3[] = [
      [5, 66, 30],
      [5, 66, -10],
      [0, 66, -0.4],
      [0, 66, 0.2],
    ];
    for (const at of path) {
      eye.set(...at);
      portals.update();
      await settle();
    }
    expect(portals.packets).toEqual([
      {
        type: "METHOD",
        method: {
          name: PORTAL_CROSS_METHOD,
          payload: JSON.stringify({ portal: "gate" }),
        },
      },
    ]);

    reply(PORTAL_CROSSED_REPLY, { portal: "gate", world: "there" });
    const landed = controls.teleportToExact.mock.calls[0] as Coords3;
    expect(landed).toEqual(
      transformPointThrough(gate.frame, gate.targetFrame, [0, 66, 0.2]),
    );
    expect(sideOf(gate.targetFrame, landed)).toBe("back");
  });

  it("does not ask for a step past the side of the opening", async () => {
    const { portals, eye } = setup();
    portals.onMessage({
      type: "INIT",
      json: { portals: [gate] },
    } as MessageProtocol);
    eye.set(3, 66, 0.4);
    portals.update();
    eye.set(3, 66, -0.2);
    portals.update();
    expect(portals.packets).toEqual([]);
  });

  it("swaps the sockets once let through: the player's joins the far world, the far one looks back", async () => {
    const { portals, reply, controls, world, network, init, walkTo } =
      await crossed({ keepWayBack: false });
    const crossings: string[] = [];
    portals.onCross = (portal) => crossings.push(portal.id);

    // Physics has stepped the body past the eye posed from it.
    controls.body.position = [0, 65, -0.3];
    reply(PORTAL_CROSSED_REPLY, { portal: "gate", world: "there" });
    expect(controls.teleportToExact).toHaveBeenCalledWith(
      ...transformPointThrough(gate.frame, gate.targetFrame, [0, 66, -0.2]),
    );
    expect(controls.body.setPosition).toHaveBeenLastCalledWith(
      transformPointThrough(gate.frame, gate.targetFrame, [0, 65, -0.3]),
    );
    const rounded = (v: number[]) =>
      v.map((n) => Math.round(n * 1e6) / 1e6 + 0);
    expect(rounded(controls.setDirection.mock.calls[0] as Coords3)).toEqual([
      1, 0, 0,
    ]);
    expect(rounded(controls.body.velocity)).toEqual([4, 0, 0]);
    expect(world.leaveWorld).toHaveBeenCalledTimes(1);
    expect(network.join).toHaveBeenCalledWith("there");
    expect(crossings).toEqual(["gate"]);

    // Until the world crossed into is drawn, the far world covers the screen.
    world.isAreaMeshed.mockReturnValue(false);
    init([back]);
    portals.update();
    portals.renderFrame(renderer, new PerspectiveCamera(), null);
    expect(world.renderFrame).not.toHaveBeenCalled();

    world.isAreaMeshed.mockReturnValue(true);
    await walkTo(8.4);
    expect(sockets[0].joins.at(-1)).toEqual({ world: "here", observe: "gate" });
    expect(portals.stats.crossings).toBe(1);
  });

  it("turns around once through: the way back becomes the window and nothing joins again", async () => {
    const { portals, reply, init, walkTo, world, fars } = await crossed();
    const [ahead, behind] = sockets;

    // From the step on, before the server's answer: the window already
    // looks back, and the far world stands in for the world crossed into
    // with that window in it.
    expect(portals.farWorld?.world).toBe(fars[1]);
    portals.renderFrame(renderer, new PerspectiveCamera(), null);
    expect(fars[0].add).toHaveBeenCalledWith(portals.view.opening);
    expect(fars[0].renderFrame).toHaveBeenCalledTimes(1);
    expect(world.renderFrame).not.toHaveBeenCalled();

    world.isAreaMeshed.mockReturnValue(false);
    reply(PORTAL_CROSSED_REPLY, { portal: "gate", world: "there" });
    portals.update();
    portals.renderFrame(renderer, new PerspectiveCamera(), null);
    expect(fars[0].renderFrame).toHaveBeenCalledTimes(2);
    expect(world.renderFrame).not.toHaveBeenCalled();
    // The player stands on the ground drawn while the world's own loads.
    expect(world.groundStandIn).toBe(fars[0]);

    world.isAreaMeshed.mockReturnValue(true);
    init([back]);
    await walkTo(8.4);
    portals.renderFrame(renderer, new PerspectiveCamera(), null);
    expect(world.renderFrame).toHaveBeenCalledTimes(1);
    expect(world.groundStandIn).toBeNull();
    expect(world.add).toHaveBeenLastCalledWith(portals.view.opening);

    expect(portals.farWorld?.world).toBe(fars[1]);
    expect(portals.farWorld?.watching).toEqual({
      world: "here",
      portal: "gate",
    });
    expect(ahead.joins).toEqual([{ world: "there", observe: "gate" }]);
    expect(behind.joins).toEqual([{ world: "here", observe: "gate" }]);
    expect(fars[0].leaveWorld).not.toHaveBeenCalled();
    expect(fars[1].leaveWorld).not.toHaveBeenCalled();
  });

  it("hands the screen back once the world crossed into draws all the far world drew within its reach", async () => {
    const { portals, reply, world, fars, init } = await crossed();
    const [far] = fars;
    const drawn = new Set(["2,0"]);
    world.isChunkMeshed.mockImplementation((cx, cz) =>
      drawn.has(`${cx},${cz}`),
    );
    far.meshedChunks.mockReturnValue([
      [2, 0],
      [3, 0],
      [40, 0],
    ]);

    reply(PORTAL_CROSSED_REPLY, { portal: "gate", world: "there" });
    init([back]);
    portals.update();
    portals.renderFrame(renderer, new PerspectiveCamera(), null);
    expect(world.renderFrame).not.toHaveBeenCalled();

    drawn.add("3,0");
    portals.update();
    portals.renderFrame(renderer, new PerspectiveCamera(), null);
    expect(world.renderFrame).toHaveBeenCalledTimes(1);
  });

  it("puts the player back where they stepped in from when the server refuses", async () => {
    const { portals, reply, world, eye } = await crossed();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    reply(METHOD_REJECTED_REPLY, {
      method: PORTAL_CROSS_METHOD,
      world: "here",
      reason: "not at portal",
    });

    expect(warn).toHaveBeenCalledWith(expect.stringContaining("not at portal"));
    expect(eye.toArray()).toEqual([0, 66, 0.4]);
    expect(world.leaveWorld).not.toHaveBeenCalled();
    expect(portals.stats.refusals).toBe(1);
    warn.mockRestore();
  });

  it("turns back on a refusal: the window looks through the portal again", async () => {
    const { portals, reply, world, fars } = await crossed();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(portals.farWorld?.world).toBe(fars[1]);

    reply(METHOD_REJECTED_REPLY, {
      method: PORTAL_CROSS_METHOD,
      world: "here",
      reason: "not at portal",
    });

    expect(portals.farWorld?.world).toBe(fars[0]);
    portals.renderFrame(renderer, new PerspectiveCamera(), null);
    expect(world.renderFrame).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
