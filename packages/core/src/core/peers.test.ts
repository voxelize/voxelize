import { Object3D } from "three/webgpu";
import { describe, expect, it } from "vitest";

import { Peers } from "./peers";

type Msg = Parameters<Peers<Object3D>["onMessage"]>[0];

const join = (id: string): Msg => ({ type: "JOIN", text: id }) as Msg;
const leave = (id: string): Msg => ({ type: "LEAVE", text: id }) as Msg;
const init = (id: string): Msg => ({ type: "INIT", json: { id } }) as Msg;

const makePeers = () => {
  const peers = new Peers<Object3D>(new Object3D());
  peers.createPeer = (id: string) => {
    const avatar = new Object3D();
    avatar.name = id;
    return avatar;
  };
  const message = (msg: Msg) => peers.onMessage(msg, { username: "tester" });
  return { peers, message };
};

describe("Peers.collectShadowCasters", () => {
  it("returns the own avatar and every remote avatar's render root", () => {
    const { peers, message } = makePeers();
    const own = new Object3D();
    peers.setOwnPeer(own);
    message(init("me"));
    message(join("remote-a"));
    message(join("remote-b"));

    const out = peers.collectShadowCasters([]);
    expect(out).toContain(own);
    expect(out.map((o) => o.name)).toEqual(
      expect.arrayContaining(["remote-a", "remote-b"]),
    );
    expect(out).toHaveLength(3);
    // The roots handed out are the same objects parented into the scene
    // graph (the peers group), so hiding them during a cached world render
    // hides the actual rendered avatars.
    expect(peers.getPeerById("remote-a")?.parent).toBe(peers);
  });

  it("skips hidden avatars (first person, invisible peers)", () => {
    const { peers, message } = makePeers();
    const own = new Object3D();
    own.visible = false; // first person: own body not rendered
    peers.setOwnPeer(own);
    message(join("remote-a"));
    const remoteA = peers.getPeerById("remote-a");
    expect(remoteA).toBeDefined();
    if (remoteA) remoteA.visible = false;
    message(join("remote-b"));

    const out = peers.collectShadowCasters([]);
    expect(out.map((o) => o.name)).toEqual(["remote-b"]);
  });

  it("skips every avatar when the peers group itself is hidden", () => {
    // The documented way to hide multiplayer is toggling the Peers GROUP.
    // The shadow passes reparent collected roots out of the group, so a
    // group-hidden avatar must be filtered here — its own visible flag is
    // still true.
    const { peers, message } = makePeers();
    const own = new Object3D();
    peers.setOwnPeer(own);
    message(join("remote-a"));
    expect(peers.collectShadowCasters([])).toHaveLength(2);

    peers.visible = false;
    expect(peers.collectShadowCasters([])).toEqual([]);

    peers.visible = true;
    expect(peers.collectShadowCasters([])).toHaveLength(2);
  });

  it("tracks join, leave, and reconnect churn the same frame", () => {
    const { peers, message } = makePeers();
    message(init("me"));
    message(join("a"));
    message(join("b"));
    const originalA = peers.getPeerById("a") as Object3D;
    expect(peers.collectShadowCasters([])).toHaveLength(2);

    // Leave: the avatar drops out of the caster set and the scene graph
    // immediately — nothing left to bake or shadow.
    message(leave("a"));
    let out = peers.collectShadowCasters([]);
    expect(out.map((o) => o.name)).toEqual(["b"]);
    expect(originalA.parent).toBeNull();

    // Reconnect: a JOIN with the same id creates a fresh avatar; the old
    // render root never resurrects into the caster set.
    message(join("a"));
    out = peers.collectShadowCasters([]);
    expect(out).toHaveLength(2);
    expect(out).not.toContain(originalA);

    // Full disconnect: every remote leaves; only the own avatar remains.
    const own = new Object3D();
    peers.setOwnPeer(own);
    message(leave("a"));
    message(leave("b"));
    out = peers.collectShadowCasters([]);
    expect(out).toEqual([own]);
  });

  it("survives a world switch: every remote drops, fresh peers rebuild", () => {
    // Switching worlds (or reconnecting) tears every remote peer down via
    // LEAVE and repopulates from the new world's JOINs. The caster set
    // must never resurrect an old world's avatar — its baked-stamp risk
    // and its live shadow both belong to the torn-down render root.
    const { peers, message } = makePeers();
    const own = new Object3D();
    peers.setOwnPeer(own);
    message(init("me"));
    message(join("old-world-a"));
    message(join("old-world-b"));
    const oldRoots = peers.collectShadowCasters([]);
    expect(oldRoots).toHaveLength(3);

    message(leave("old-world-a"));
    message(leave("old-world-b"));
    expect(peers.collectShadowCasters([])).toEqual([own]);

    message(join("new-world-a"));
    const fresh = peers.collectShadowCasters([]);
    expect(fresh).toHaveLength(2);
    for (const root of fresh) {
      if (root !== own) {
        expect(oldRoots).not.toContain(root);
        expect(root.name).toBe("new-world-a");
      }
    }
  });

  it("collects hundreds of peers within a bounded per-frame budget", () => {
    // The collection is a per-frame hot-path helper: one linear map walk
    // appending into a caller-owned scratch array, no allocation. Bound it
    // loosely enough for CI noise, tightly enough that an accidental
    // O(n²) or per-call allocation storm fails.
    const { peers, message } = makePeers();
    peers.setOwnPeer(new Object3D());
    for (let n = 0; n < 256; n++) message(join(`peer-${n}`));

    const scratch: Object3D[] = [];
    const start = performance.now();
    for (let frame = 0; frame < 1000; frame++) {
      scratch.length = 0;
      peers.collectShadowCasters(scratch);
    }
    const elapsed = performance.now() - start;
    expect(scratch).toHaveLength(257);
    // 1,000 frames × 257 roots; generous CI bound (~0.25 ms/frame).
    expect(elapsed).toBeLessThan(250);
  });

  it("never lists the client's own peer twice and ignores its own JOIN", () => {
    const { peers, message } = makePeers();
    const own = new Object3D();
    peers.setOwnPeer(own);
    message(init("me"));
    message(join("me")); // servers echo the client's own join
    expect(peers.collectShadowCasters([])).toEqual([own]);
  });

  it("appends into the caller's scratch array without clearing it", () => {
    const { peers, message } = makePeers();
    message(join("a"));
    const pig = new Object3D();
    const out: Object3D[] = [pig];
    const returned = peers.collectShadowCasters(out);
    expect(returned).toBe(out);
    expect(out[0]).toBe(pig);
    expect(out).toHaveLength(2);
  });
});

describe("Peers LEAVE", () => {
  it("hands onPeerLeave the peer it removes, and undefined for one it never created", () => {
    const { peers, message } = makePeers();
    message(init("me"));
    const left: [string, Object3D | undefined][] = [];
    peers.onPeerLeave = (id, peer) => left.push([id, peer]);
    message(join("a"));
    const a = peers.getPeerById("a");
    message(leave("a"));
    // A leave whose join this client never handled: nothing to clean up,
    // but the id still reaches the game (pending join lines are keyed by it).
    message(leave("ghost"));
    expect(left).toEqual([
      ["a", a],
      ["ghost", undefined],
    ]);
    expect(peers.getPeerById("a")).toBeUndefined();
  });

  it("lets go of everyone the INIT of the next world does not list", () => {
    // Nobody sends this client a LEAVE for the peers of a world it left:
    // the INIT of the world it joined is the only word that they are gone.
    const { peers, message } = makePeers();
    const left: string[] = [];
    peers.onPeerLeave = (id) => left.push(id);
    message(init("me"));
    message(join("stays"));
    message(join("gone"));
    const stays = peers.getPeerById("stays");

    message({
      type: "INIT",
      json: { id: "me" },
      peers: [{ id: "stays", username: "stays", metadata: {} }],
    } as unknown as Msg);

    expect(left).toEqual(["gone"]);
    expect(peers.getPeerById("gone")).toBeUndefined();
    expect(peers.getPeerById("stays")).toBe(stays);
  });
});

describe("Peers out-of-order packets", () => {
  const update = (id: string, at: number, tick?: number): Msg =>
    ({
      type: "PEER",
      tick,
      peers: [{ id, username: id, metadata: { position: [at, 0, 0] } }],
    }) as unknown as Msg;

  const tracked = () => {
    const { peers, message } = makePeers();
    const seen: number[] = [];
    peers.onPeerUpdate = (_peer, metadata) => {
      seen.push((metadata as { position: number[] }).position[0]);
    };
    message(init("me"));
    return { message, seen };
  };

  // The report this guards: a friend stopped at the water, and a packet
  // from a step earlier landed after the one that had them standing there.
  it("drops a peer packet older than the newest one applied", () => {
    const { message, seen } = tracked();
    message(update("friend", 1, 10));
    message(update("friend", 3, 12));
    message(update("friend", 2, 11));
    expect(seen).toEqual([1, 3]);

    // The socket's repeat of a still peer's last snapshot carries a newer
    // tick and the same pose: it applies, and changes nothing.
    message(update("friend", 3, 20));
    expect(seen).toEqual([1, 3, 3]);
  });

  it("orders each peer on its own, and unstamped packets always apply", () => {
    const { message, seen } = tracked();
    message(update("a", 1, 50));
    message(update("b", 2, 10));
    message(update("a", 3));
    expect(seen).toEqual([1, 2, 3]);
  });

  it("starts over with a new session or a peer who came back", () => {
    const { message, seen } = tracked();
    message(update("friend", 1, 900));
    // A restarted server counts its ticks from the start again.
    message(init("me"));
    message(update("friend", 2, 5));
    message(leave("friend"));
    message(update("friend", 3, 1));
    expect(seen).toEqual([1, 2, 3]);
  });
});
