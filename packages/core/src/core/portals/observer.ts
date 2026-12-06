import type { MessageProtocol } from "@voxelize/protocol";
import { Vector3, type Camera } from "three/webgpu";

import type { Coords3 } from "../../types";
import { Network } from "../network";
import type { VoiceChat } from "../voice";
import type { World } from "../world";

import type { FrameSide, PortalFrame } from "./frame";

/** A world seen through a portal, on a socket of its own. */
export type FarWorld = { world: World; network: Network };

/** What a game adds to a far world, returned from its `setup`. */
export type FarWorldHooks = {
  /** Called once a frame while the far world is watching, after it updates. */
  update?: () => void;
  /**
   * Where the player with this id stands in the far world, for placing their
   * voice. Defaults to the `position` of their peer metadata.
   */
  positionOf?: (id: string) => Coords3 | null | undefined;
};

/** Adds the game's own parts to a far world, once, before it is first drawn. */
export type FarWorldSetup = (
  far: FarWorld,
) => Promise<FarWorldHooks | void> | FarWorldHooks | void;

/** A world, and the portal whose end in it is watched from. */
export type Watch = { world: string; portal: string };

const isSameWatch = (a: Watch | null, b: Watch | null) =>
  a === b || (!!a && !!b && a.world === b.world && a.portal === b.portal);

const isCoords3 = (value: unknown): value is Coords3 =>
  Array.isArray(value) &&
  value.length === 3 &&
  value.every((n) => typeof n === "number");

const centerScratch = new Vector3();
const noFacing = new Vector3();

/**
 * A socket of this client that joins a world as an observer of one portal's
 * end, and the `World` drawing what the server sends it: the chunks, peers
 * and voices around that end.
 */
export class PortalObserver implements FarWorld {
  /** What it watches, once that world's INIT is in. */
  watching: Watch | null = null;

  hooks: FarWorldHooks = {};

  /**
   * Its world's `meshGeneration` when `Portals` last drew it, seen or not,
   * as a window shows it from each side of the portal.
   */
  drawnGeneration: Record<FrameSide, number | null> = {
    front: null,
    back: null,
  };

  private wanted: Watch | null = null;
  private settling: Promise<void> | null = null;
  private hasWorld = false;
  private readonly peerPositions = new Map<string, Coords3>();

  private constructor(
    readonly world: World,
    readonly network: Network,
    /** The voices it is sent, heard through the portal; `null` without voice chat. */
    readonly voices: VoiceChat | null,
    private readonly setup: FarWorldSetup | undefined,
  ) {
    network.register(world, { onMessage: this.trackPeer });
    if (voices) network.register(voices);
  }

  /** Connects a new observer as the client `main` is connected as. */
  static async connect(
    main: Network,
    world: World,
    voice: VoiceChat | undefined,
    setup: FarWorldSetup | undefined,
  ) {
    const { connection } = main;
    if (!connection || !main.clientInfo.id) {
      throw new Error(
        "[portals] A far world connects as this client: join a world on the main network first.",
      );
    }
    const network = new Network();
    network.clientInfo.id = main.clientInfo.id;
    network.clientInfo.username = main.clientInfo.username;
    const observer = new PortalObserver(
      world,
      network,
      voice?.createListener() ?? null,
      setup,
    );
    await network.connect(connection.serverURL, connection.options);
    return observer;
  }

  /**
   * Watches `target`, or nothing with `null`. Calls made while it is still
   * switching settle on the last one; resolves once it watches that.
   */
  watch(target: Watch | null): Promise<void> {
    this.wanted = target;
    this.settling ??= this.settle().finally(() => {
      this.settling = null;
    });
    return this.settling;
  }

  /**
   * Steps the far world once, from its end of the portal, `frame`, facing
   * no way in particular: a window shows it from either side, so it asks
   * for the chunks nearest the frame first.
   */
  update(frame: PortalFrame, camera?: Camera) {
    if (!this.watching) return;
    this.world.update(centerScratch.fromArray(frame.center), noFacing, camera);
    this.hooks.update?.();
  }

  /** Where the player with `id` stands in this far world, if it knows. */
  positionOf(id: string) {
    const { positionOf } = this.hooks;
    return positionOf ? positionOf(id) : this.peerPositions.get(id);
  }

  dispose() {
    this.network.disconnect();
    this.voices?.dispose();
    this.world.dispose();
  }

  private async settle() {
    while (!isSameWatch(this.watching, this.wanted)) {
      await this.switchTo(this.wanted);
    }
  }

  private async switchTo(target: Watch | null) {
    this.watching = null;
    this.peerPositions.clear();
    if (this.network.joined) this.network.leave();
    if (this.hasWorld) this.world.leaveWorld();
    this.hasWorld = false;
    if (!target) return;

    await this.network.join(target.world, { observe: target.portal });
    if (!this.world.isInitialized) {
      await this.world.initialize();
      this.hooks = (await this.setup?.(this)) || {};
    }
    // The server sends an observer nothing further out than this.
    const { portalObserverRadius } = this.world.options as {
      portalObserverRadius?: number;
    };
    if (portalObserverRadius) this.world.renderRadius = portalObserverRadius;
    this.hasWorld = true;
    this.watching = target;
  }

  private trackPeer = (message: MessageProtocol) => {
    if (message.type === "LEAVE" && message.text)
      this.peerPositions.delete(message.text);
    for (const peer of message.peers ?? []) {
      const position = (peer.metadata as { position?: unknown } | undefined)
        ?.position;
      if (isCoords3(position)) this.peerPositions.set(peer.id, position);
    }
  };
}
