import { MessageProtocol, protocol } from "@voxelize/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fakes = vi.hoisted(() => {
  /**
   * A decode worker that answers on the next microtask with what a real one
   * hands back: the message type by name and the JSON parsed.
   */
  class EchoDecodeWorker extends EventTarget {
    static decode: (buffer: ArrayBuffer) => unknown = () => null;

    postMessage(data: unknown): void {
      if (!Array.isArray(data)) return;
      const messages = (data as ArrayBuffer[]).map(EchoDecodeWorker.decode);
      queueMicrotask(() =>
        this.dispatchEvent(new MessageEvent("message", { data: messages })),
      );
    }

    terminate(): void {}
  }

  class FakeSocket {
    static OPEN = 1;
    static opened: FakeSocket[] = [];
    readyState = 0;
    binaryType = "blob";
    sent: unknown[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(readonly url: string) {
      FakeSocket.opened.push(this);
    }
    send(data: unknown) {
      this.sent.push(data);
    }
    close() {}
    open() {
      this.readyState = FakeSocket.OPEN;
      this.onopen?.();
    }
  }

  return { EchoDecodeWorker, FakeSocket };
});

vi.mock("./workers/decode-worker.ts?worker&inline", () => ({
  default: fakes.EchoDecodeWorker,
}));
vi.mock("../../libs/setWorkerInterval", () => ({
  setWorkerInterval: () => () => undefined,
}));

import { Network } from "./index";

const { EchoDecodeWorker, FakeSocket } = fakes;

const Type = protocol.Message.Type;

const wire = (
  type: protocol.Message.Type,
  fields: { text?: string; json?: object },
) =>
  Uint8Array.from(
    protocol.Message.encode(
      protocol.Message.create({
        type,
        text: fields.text,
        json: fields.json ? JSON.stringify(fields.json) : undefined,
      }),
    ).finish(),
  ).buffer;

EchoDecodeWorker.decode = (buffer) => {
  const message = protocol.Message.decode(new Uint8Array(buffer));
  return {
    type: Type[message.type],
    text: message.text,
    json: message.json ? JSON.parse(message.json) : undefined,
  };
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("Network world switch", () => {
  beforeEach(() => {
    FakeSocket.opened = [];
    vi.stubGlobal("window", { navigator: { hardwareConcurrency: 2 } });
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("hands the next world nothing the world it left sent before its INIT", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const network = new Network();
    const connecting = network.connect("http://localhost:4000");
    await vi.waitFor(() => expect(FakeSocket.opened).toHaveLength(1));
    const [socket] = FakeSocket.opened;
    socket.open();
    await connecting;

    const received: MessageProtocol[] = [];
    network.register({ onMessage: (message) => void received.push(message) });
    const arrive = (buffer: ArrayBuffer) =>
      socket.onmessage?.({ data: buffer });

    void network.join("meadow");
    arrive(wire(Type.INIT, { json: { id: "me" } }));
    await settle();

    // Queued for the next sync when the switch happens.
    arrive(wire(Type.EVENT, { text: "meadow:queued" }));
    void network.join("canyon");
    // Sent before the server saw the LEAVE, still on their way.
    arrive(wire(Type.EVENT, { text: "meadow:in-flight" }));
    arrive(wire(Type.EVENT, { text: "meadow:in-flight-too" }));
    arrive(wire(Type.INIT, { json: { id: "me" } }));
    arrive(wire(Type.EVENT, { text: "canyon:first" }));
    await settle();

    expect(received.map((message) => message.type)).toEqual(["INIT", "INIT"]);
    const queued = (network as unknown as { packetQueue: ArrayBuffer[] })
      .packetQueue;
    expect(
      queued.map(
        (buffer) => protocol.Message.decode(new Uint8Array(buffer)).text,
      ),
    ).toEqual(["canyon:first"]);
    expect(info).toHaveBeenCalledWith(
      expect.stringContaining(
        "Dropped 3 packet(s) world meadow sent before it was left, on joining canyon",
      ),
    );
  });
});
