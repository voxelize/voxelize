import { MessageProtocol, protocol } from "@voxelize/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fakes = vi.hoisted(() => {
  const INIT = 1;
  const REFUSAL = 253;
  const GARBLED = 254;
  const POISON = 255;

  /**
   * Decodes a two-byte packet `[kind, value]` into a message whose `text` is
   * the value. A worker can be dead from the start, like one the renderer
   * killed for memory, or die on the poison packet: a dead worker swallows
   * every job and never raises an event, which is how a killed worker looks.
   * A garbled packet comes back as a null slot, as the real worker answers a
   * packet that will not decode.
   */
  class FakeDecodeWorker extends EventTarget {
    static spawned: FakeDecodeWorker[] = [];

    isDead = false;

    isTerminated = false;

    constructor(readonly workerOptions?: WorkerOptions) {
      super();
      FakeDecodeWorker.spawned.push(this);
    }

    postMessage(message: unknown, options?: StructuredSerializeOptions): void {
      // A dead worker also takes ownership of every transferred buffer.
      const data = structuredClone(message, options);
      const job = (data as { buffers?: ArrayBuffer[] }).buffers ?? data;
      const buffers = (Array.isArray(job) ? job : [job]) as ArrayBuffer[];
      if (buffers.some((buffer) => new Uint8Array(buffer)[0] === POISON)) {
        this.isDead = true;
      }
      if (this.isDead || this.isTerminated) return;
      const messages = buffers.map((buffer) => {
        const [kind, value] = new Uint8Array(buffer);
        if (kind === GARBLED) return null;
        if (kind === REFUSAL) return { type: "ERROR", text: String(value) };
        return kind === INIT
          ? { type: "INIT", json: { id: "client" }, text: String(value) }
          : { type: "EVENT", text: String(value) };
      });
      queueMicrotask(() =>
        this.dispatchEvent(new MessageEvent("message", { data: messages })),
      );
    }

    terminate(): void {
      this.isTerminated = true;
    }
  }

  return { FakeDecodeWorker, GARBLED, INIT, POISON, REFUSAL };
});

vi.mock("./workers/decode-worker.ts?worker&inline", () => ({
  default: fakes.FakeDecodeWorker,
}));
vi.mock("../../libs/setWorkerInterval", () => ({
  setWorkerInterval: () => () => undefined,
}));

import { Network } from "./index";
import { decodeMessages } from "./workers/decode-utils";

const { FakeDecodeWorker, GARBLED, INIT, POISON, REFUSAL } = fakes;
const EVENT = 0;

type NetworkInternals = {
  enqueuePacket: (buffer: ArrayBuffer) => void;
  decodePriority: (buffer: ArrayBuffer) => void;
  waitingForInit: boolean;
};

const internals = (network: Network) => network as unknown as NetworkInternals;

const packet = (kind: number, value: number) =>
  new Uint8Array([kind, value]).buffer;

/** A connected network whose four decode workers and priority worker are fakes. */
const connectedNetwork = (
  options: ConstructorParameters<typeof Network>[0],
) => {
  const network = new Network({
    maxDecodeWorkers: 4,
    maxPacketsPerDecodeJob: 2,
    decodeJobTimeoutMs: 1000,
    ...options,
  });
  network.connected = true;
  const received: string[] = [];
  network.register({
    onMessage: (message: MessageProtocol) => {
      received.push(String(message.text));
    },
  });
  return { network, received };
};

const receive = (network: Network, ...packets: ArrayBuffer[]) => {
  for (const buffer of packets) internals(network).enqueuePacket(buffer);
  network.sync();
};

describe("Network decode recovery", () => {
  let errors: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { navigator: { hardwareConcurrency: 4 } });
    FakeDecodeWorker.spawned = [];
    errors = [];
    vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      errors.push(parts.map(String).join(" "));
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("decodes a dead worker's packets again on a fresh worker, still in order", async () => {
    const { network, received } = connectedNetwork({});
    const [firstWorker] = FakeDecodeWorker.spawned;
    firstWorker.isDead = true;

    receive(network, packet(EVENT, 1), packet(EVENT, 2));
    receive(network, packet(EVENT, 3), packet(EVENT, 4));
    await vi.advanceTimersByTimeAsync(0);
    // The second job is decoded, but its messages wait for the first's.
    expect(received).toEqual([]);

    await vi.advanceTimersByTimeAsync(1000);

    expect(received).toEqual(["1", "2", "3", "4"]);
    expect(firstWorker.isTerminated).toBe(true);
    expect(errors.some((line) => line.includes("Decoding them again"))).toBe(
      true,
    );
  });

  it("clones a single registry for retries and omits ambiguous registries", async () => {
    const posted = vi.spyOn(FakeDecodeWorker.prototype, "postMessage");
    const { network, received } = connectedNetwork({});
    const index = { ids: Uint16Array.of(9), revision: 42, volume: 512 };
    network.register({ getVoxelScanIndex: () => index });
    FakeDecodeWorker.spawned[0].isDead = true;

    receive(network, packet(EVENT, 1));
    await vi.advanceTimersByTimeAsync(1000);
    expect(received).toEqual(["1"]);
    expect(posted).toHaveBeenCalledTimes(2);
    for (const [job] of posted.mock.calls) {
      expect(job).toMatchObject({ voxelScanIndex: index });
    }
    expect(index.ids[0]).toBe(9);

    network.register({
      getVoxelScanIndex: () => ({ ...index, revision: 43 }),
    });
    receive(network, packet(EVENT, 2));
    await vi.advanceTimersByTimeAsync(0);
    expect(received).toEqual(["1", "2"]);
    expect(Array.isArray(posted.mock.calls[2][0])).toBe(true);
  });

  it("expands transferred poses in order across a retry", async () => {
    const { network } = connectedNetwork({ transferMotionBatches: true });
    const seen: MessageProtocol[] = [];
    network.register({ onMessage: (message) => seen.push(message) });
    const first = FakeDecodeWorker.spawned[0];
    first.isDead = true;
    const posted = vi
      .spyOn(FakeDecodeWorker.prototype, "postMessage")
      .mockImplementation(function (this: typeof first, job, options) {
        const data = structuredClone(job, options) as {
          buffers: ArrayBuffer[];
          transferMotionBatches: boolean;
        };
        if (this.isDead) return;
        const transfer: ArrayBuffer[] = [];
        const slots = decodeMessages(
          data.buffers,
          transfer,
          undefined,
          undefined,
          data.transferMotionBatches,
        );
        expect(transfer).toHaveLength(1);
        const response = structuredClone(slots, { transfer });
        queueMicrotask(() =>
          this.dispatchEvent(new MessageEvent("message", { data: response })),
        );
      });
    const { Entity, Message } = protocol;
    const encode = (tick: number) =>
      Uint8Array.from(
        Message.encode(
          Message.create({
            type: Message.Type.ENTITY,
            tick,
            entities: Array.from({ length: 8 }, (_, i) => ({
              operation: Entity.Operation.UPDATE,
              id: String(i),
              type: "walker",
              motion: Uint8Array.of(
                1, 0, 0, i * 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
              ),
            })),
          }),
        ).finish(),
      ).buffer;
    receive(network, encode(11));
    receive(network, encode(12));
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(posted).toHaveBeenCalledTimes(3);
    expect(seen.map((message) => message.tick)).toEqual([11, 12]);
    for (const message of seen) {
      expect(message).not.toHaveProperty("motionBatch");
      expect(message.entities?.[7].motion?.position).toEqual([7, 0, 0]);
    }
  });

  it("gives up loudly on packets that kill every worker, and moves on", async () => {
    const { network, received } = connectedNetwork({ maxDecodeAttempts: 2 });

    receive(network, packet(POISON, 0), packet(EVENT, 7));
    receive(network, packet(EVENT, 8), packet(EVENT, 9));
    await vi.advanceTimersByTimeAsync(2000);

    expect(received).toEqual(["8", "9"]);
    expect(network.droppedPacketCount).toBe(2);
    expect(
      errors.some((line) =>
        line.includes("Gave up decoding 2 packet(s) after 2 failed attempt(s)"),
      ),
    ).toBe(true);
  });

  it("drops only a packet that will not decode; the rest of its job still arrives", async () => {
    const { network, received } = connectedNetwork({});

    receive(network, packet(EVENT, 1), packet(GARBLED, 0));
    receive(network, packet(EVENT, 3), packet(EVENT, 4));
    await vi.advanceTimersByTimeAsync(0);

    expect(received).toEqual(["1", "3", "4"]);
    expect(network.droppedPacketCount).toBe(1);
    expect(
      errors.some((line) =>
        line.includes("1 inbound packet(s) would not decode and were dropped"),
      ),
    ).toBe(true);
    expect(errors.some((line) => line.includes("Decoding them again"))).toBe(
      false,
    );
  });

  it("replaces a dead priority worker so a rejoin's INIT still lands", async () => {
    const { network, received } = connectedNetwork({});
    const priorityWorker = FakeDecodeWorker.spawned.at(-1);
    if (!priorityWorker) throw new Error("no priority worker was spawned");
    priorityWorker.isDead = true;
    internals(network).waitingForInit = true;

    internals(network).decodePriority(packet(INIT, 5));
    await vi.advanceTimersByTimeAsync(0);
    expect(network.isJoinPending).toBe(true);

    await vi.advanceTimersByTimeAsync(1000);

    expect(network.isJoinPending).toBe(false);
    expect(network.joinGeneration).toBe(1);
    expect(received).toEqual(["5"]);
    expect(priorityWorker.isTerminated).toBe(true);
  });

  it("keeps a join refusal whose socket closed before it was decoded", async () => {
    const { network } = connectedNetwork({});
    const reasons: string[] = [];
    network.onDisconnect = () => reasons.push(network.disconnectReason);
    internals(network).waitingForInit = true;

    internals(network).decodePriority(packet(REFUSAL, 9));
    network.connected = false;
    await vi.advanceTimersByTimeAsync(0);

    expect(reasons).toEqual(["9"]);
    expect(network.isJoinPending).toBe(false);
    // Torn down, so the reconnect loop has nothing left to retry.
    expect(network.serverUrl).toBeNull();
  });
});
