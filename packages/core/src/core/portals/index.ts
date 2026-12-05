import type { MessageProtocol } from "@voxelize/protocol";
import {
  Matrix4,
  PerspectiveCamera,
  Vector3,
  type RenderTarget,
  type Renderer,
} from "three/webgpu";

import type { Coords2, Coords3 } from "../../types";
import { ChunkUtils } from "../../utils";
import type { RigidControls } from "../controls";
import { METHOD_REJECTED_REPLY } from "../method";
import type { NetIntercept, Network } from "../network";
import type { VoiceChat, VoiceListener } from "../voice";
import type { World } from "../world";

import {
  distanceToFrame,
  isSamePortal,
  segmentCrosses,
  sideOf,
  throughMatrix,
  transformPointThrough,
  transformVectorThrough,
  type FrameSide,
  type Portal,
  type PortalFrame,
} from "./frame";
import { PortalObserver, type FarWorldSetup, type Watch } from "./observer";
import { carryCamera, PortalView } from "./view";

export * from "./frame";
export type { FarWorld, FarWorldHooks, FarWorldSetup } from "./observer";
export * from "./view";

/** The method a player's socket calls to walk through a portal. */
export const PORTAL_CROSS_METHOD = "vox-builtin:portal-cross";

/** The server's answer to {@link PORTAL_CROSS_METHOD} when it lets the player through. */
export const PORTAL_CROSSED_REPLY = "vox-builtin:portal-crossed";

/** Sent by the server when a portal end in the player's world is added or removed: `{ portals }`. */
export const PORTALS_CHANGED = "vox-builtin:portals-changed";

export type PortalsOptions = {
  /** Within this many blocks of a portal, the world behind it is joined and drawn. */
  openDistance: number;
  /**
   * Past this many blocks it is let go. Further than {@link openDistance},
   * so a player standing at the edge does not join and leave it each step.
   */
  closeDistance: number;
  /**
   * The far world's drawing size, as a fraction of the screen's: 1 is as
   * sharp as the world around it; less draws fewer pixels and looks blurred.
   */
  resolutionScale: number;
  /**
   * How long a crossing waits for the server's answer, and then for the
   * world crossed into to be drawn around the player.
   */
  handoffTimeoutMs: number;
  /**
   * Near a portal, also watch this side of it on a second far world, so
   * that once the player is through, the window back already shows the
   * world they left instead of loading it again. Near a portal the client
   * then loads this side twice; without it, looking back after a crossing
   * shows that world fill in.
   */
  keepWayBack: boolean;
};

const DEFAULT_OPTIONS: PortalsOptions = {
  openDistance: 16,
  closeDistance: 24,
  resolutionScale: 1,
  handoffTimeoutMs: 10_000,
  keepWayBack: true,
};

export type PortalsParams = {
  /** The world the player is in, and its network, controls and camera. */
  world: World;
  network: Network;
  controls: RigidControls;
  camera: PerspectiveCamera;
  /**
   * Makes a world drawn through portals: a `World` with the same blocks,
   * usually the game's own world options. Called once for the far world,
   * and once more for the way back with `keepWayBack`.
   */
  createWorld: () => World;
  /**
   * Adds the game's own parts to a far world (block textures, peers,
   * entities, registered on its network), once each: after it has joined
   * its first world and initialized, and before it is first drawn.
   */
  setup?: FarWorldSetup;
  /** The player's voice chat; voices beyond a portal are heard through it. */
  voice?: VoiceChat;
  options?: Partial<PortalsOptions>;
};

/**
 * A crossing of `portal`, from the step through it: the far world behind it
 * stands in for the world crossed into (`standIn`), with the window back in
 * it when the way back was ready to turn around to (`turned`).
 */
type Crossing = {
  portal: Portal;
  standIn: PortalObserver | null;
  turned: boolean;
  since: number;
};

/**
 * Where a crossing is: waiting for the server to let the player through
 * (the stand-in seen from where they will be), then waiting for the world
 * crossed into to draw every chunk the stand-in drew of the same place
 * (`awaiting`), so that handing the screen back changes nothing in it.
 */
type Handoff =
  | (Crossing & { phase: "asking"; fromEye: Coords3 })
  | (Crossing & { phase: "arriving"; hasInit: boolean; awaiting: Coords2[] });

type CrossedReply = { portal: string; world: string };

type Side = "ahead" | "behind";

const FRAME_SIDES: FrameSide[] = ["front", "back"];

const eyeScratch = new Vector3();
const forwardScratch = new Vector3();
const upScratch = new Vector3();

/**
 * See-through portals between worlds of one server. The server places and
 * removes them (`Server::add_portal`, `Server::remove_portal`); each world
 * lists its own ends in its INIT and sends {@link PORTALS_CHANGED} when they
 * change, and a window onto a removed portal closes.
 * Near a portal, a second socket of this client joins the world behind it
 * as an observer and a second `World` draws it into the portal's opening;
 * walking through asks the server, which moves the player's own socket
 * over, and the far world covers the screen until the world crossed into
 * is drawn. Players beyond a portal are seen through it and their voices
 * heard through it. With `keepWayBack`, a third socket watches this side
 * of the portal, and the two trade places on a crossing, so neither world
 * loads again.
 *
 * Register it on the network before joining, call {@link prepare} while
 * loading, {@link update} once a frame after the world updates, and draw
 * with {@link renderFrame} in place of `world.renderFrame`.
 *
 * @example
 * ```ts
 * const portals = new Portals({
 *   world, network, controls, camera,
 *   createWorld: () => new World(worldOptions),
 * });
 * network.register(portals);
 * await network.join("meadow");
 * await world.initialize();
 * await portals.prepare();
 *
 * // each frame
 * world.update(controls.object.position, direction);
 * portals.update();
 * composer.addPass(new ScenePass((r, target) => portals.renderFrame(r, camera, target)));
 * ```
 */
export class Portals implements NetIntercept {
  packets: MessageProtocol[] = [];

  /** The portal ends standing in the world the player is in, as the server last listed them. */
  list: Portal[] = [];

  /** The window: the far world's camera, its drawing and the opening it is painted on. */
  readonly view: PortalView;

  /** Called when the server has let the player through `portal`. */
  onCross?: (portal: Portal) => void;

  readonly stats = {
    /** Frames the far world was drawn in a portal's opening. */
    framesDrawn: 0,
    /** Crossings the server let through. */
    crossings: 0,
    /** Crossings it refused or never answered. */
    refusals: 0,
  };

  private readonly options: PortalsOptions;

  /** Watches the world behind the portal shown: what the window draws. */
  private ahead: PortalObserver | null = null;
  /** With `keepWayBack`, watches this side of it: the way back once through. */
  private behind: PortalObserver | null = null;
  private readonly connecting = new Map<Side, Promise<PortalObserver>>();

  /** The portal whose far side the window shows, once its INIT is in. */
  private shown: Portal | null = null;
  /** Set while the window's far world joins or lets go of a world. */
  private isShowing = false;
  private hasWarnedOfLateBuild = false;

  private handoff: Handoff | null = null;
  private lastEye: Coords3 | null = null;

  /** Before the server lets the player through, their camera carried through the portal. */
  private readonly carried = new PerspectiveCamera();
  private readonly carriedThrough = new Matrix4();

  /** Where a far world not shown this frame is drawn from (see {@link drawUnseen}). */
  private readonly unseenCamera = new PerspectiveCamera();
  /** Set while {@link prepare} waits for the far worlds to be drawn. */
  private onPrepared: (() => void) | null = null;

  constructor(private readonly params: PortalsParams) {
    const options = { ...DEFAULT_OPTIONS, ...params.options };
    if (!(options.closeDistance > options.openDistance)) {
      throw new Error(
        `[portals] closeDistance (${options.closeDistance}) must be greater than openDistance ` +
          `(${options.openDistance}), or a player at the edge joins and leaves the far world each step.`,
      );
    }
    this.options = options;
    this.view = new PortalView(options.resolutionScale);
    params.world.add(this.view.opening);
  }

  /**
   * The world seen through the window, once built: its `World`, its socket,
   * and the voices heard through it (with a `voice` given).
   */
  get farWorld(): PortalObserver | null {
    return this.ahead;
  }

  /**
   * Builds the far worlds, joins the worlds on both sides of the nearest
   * portal and draws each once with the land at its end, so the first
   * portal opens and is crossed without a hitch. Await it while loading,
   * after the world's INIT, drawing frames through {@link renderFrame}
   * meanwhile: the far worlds are drawn in them.
   */
  async prepare() {
    const nearest = this.nearest(Number.POSITIVE_INFINITY);
    if (!nearest) return;
    await Promise.all([this.show(nearest), this.keepWayBack(nearest)]);
    if (!this.shown) return;
    const { handoffTimeoutMs } = this.options;
    await new Promise<void>((resolve) => {
      const prepared = () => {
        clearTimeout(timeout);
        this.onPrepared = null;
        resolve();
      };
      const timeout = setTimeout(() => {
        console.warn(
          `[portals] ${handoffTimeoutMs}ms into prepare(), the worlds on both sides of portal ` +
            `"${nearest.id}" are not yet drawn with the land at it; draw frames through ` +
            "renderFrame while it runs. Their first sight in play will stall while they build.",
        );
        prepared();
      }, handoffTimeoutMs);
      this.onPrepared = prepared;
    });
  }

  /** Once a frame, after the world updates. */
  update() {
    const eye = this.params.controls.object.position.toArray() as Coords3;

    if (this.handoff) {
      this.updateHandoff(this.handoff, eye);
    } else {
      const { lastEye } = this;
      const crossed =
        lastEye &&
        this.list.find((portal) => segmentCrosses(portal.frame, lastEye, eye));
      if (lastEye && crossed) {
        this.ask(crossed, lastEye);
      } else {
        this.updateShown(eye);
      }
    }
    this.lastEye = this.params.controls.object.position.toArray() as Coords3;

    this.updateFar();
  }

  /**
   * Draws the frame: the far world into the opening of the portal it is
   * seen through, then the world. Mid-crossing, the far world stands in for
   * the world crossed into until that is drawn.
   */
  renderFrame(
    renderer: Renderer,
    camera: PerspectiveCamera,
    target: RenderTarget | null,
  ) {
    const { ahead, behind, shown, handoff, view } = this;
    const standIn = handoff?.standIn;
    const world = standIn?.world ?? this.params.world;
    if (standIn) camera = this.standInCamera(handoff);

    if (view.opening.parent !== world) world.add(view.opening);
    const windowed = ahead && shown && view.isSeenFrom(camera) ? ahead : null;
    const seenSide =
      windowed && shown
        ? sideOf(
            shown.frame,
            camera.getWorldPosition(eyeScratch).toArray() as Coords3,
          )
        : null;
    if (shown && !handoff) {
      if (behind) this.drawUnseen(renderer, behind, shown.frame);
      if (ahead) this.drawUnseen(renderer, ahead, shown.targetFrame, seenSide);
    }
    if (windowed) {
      view.placeCamera(camera, renderer);
      view.render(renderer, windowed.world);
      if (seenSide)
        windowed.drawnGeneration[seenSide] = windowed.world.meshGeneration;
      this.stats.framesDrawn += 1;
    } else {
      view.hide();
    }
    world.renderFrame(renderer, camera, target);
    if (this.onPrepared && this.isPrepared()) this.onPrepared();
  }

  onMessage = (message: MessageProtocol) => {
    switch (message.type) {
      case "INIT": {
        const json = message.json as { portals?: Portal[] } | undefined;
        this.list = json?.portals ?? [];
        if (this.handoff?.phase === "arriving") this.handoff.hasInit = true;
        break;
      }
      case "METHOD": {
        const { name, payload } = message.method ?? {};
        if (name === PORTALS_CHANGED) {
          const json = JSON.parse(payload ?? "{}") as { portals?: Portal[] };
          this.list = json.portals ?? [];
        } else if (name === PORTAL_CROSSED_REPLY) {
          this.onCrossed(JSON.parse(payload ?? "{}") as CrossedReply);
        } else if (name === METHOD_REJECTED_REPLY) {
          const reply = JSON.parse(payload ?? "{}") as {
            method?: string;
            reason?: string;
          };
          if (reply.method === PORTAL_CROSS_METHOD)
            this.refuse(reply.reason ?? "no reason given");
        }
        break;
      }
    }
  };

  dispose() {
    if (this.handoff?.phase === "arriving")
      this.params.world.groundStandIn = null;
    this.view.dispose();
    this.ahead?.dispose();
    this.behind?.dispose();
    this.ahead = null;
    this.behind = null;
  }

  /**
   * Draws `far` unseen from one side of the portal whose view of it changed
   * since it was last drawn, other than `seenSide`, the side the window
   * shows it from this frame. A far world is shown only when the window is
   * in view or a crossing turns the way back into it, and the frame that
   * first shows it from a side would otherwise build its materials and
   * upload every mesh it loaded meanwhile. A side is drawn as a window seen
   * from it shows it: for the front, from just behind its end of the
   * portal, `frame`, looking out of the front. One side a frame, so it adds
   * at most one draw to any frame.
   */
  private drawUnseen(
    renderer: Renderer,
    far: PortalObserver,
    frame: PortalFrame,
    seenSide: FrameSide | null = null,
  ) {
    const { world } = far;
    if (!far.watching) return;
    const side = FRAME_SIDES.find(
      (side) =>
        side !== seenSide && far.drawnGeneration[side] !== world.meshGeneration,
    );
    if (!side) return;
    far.drawnGeneration[side] = world.meshGeneration;

    const camera = this.unseenCamera;
    const center = eyeScratch.fromArray(frame.center);
    const toward = side === "front" ? 1 : -1;
    const [nx, ny, nz] = frame.normal.map((n) => n * toward);
    camera.copy(this.params.camera, false);
    camera.position.set(center.x - nx, center.y - ny, center.z - nz);
    camera.lookAt(center.x + nx, center.y + ny, center.z + nz);
    camera.updateMatrixWorld();
    world.updateShaderLighting(camera, center);
    this.view.render(renderer, world, camera);
  }

  /**
   * Whether each far world is drawn as its land stands now, with the land
   * at its end of the portal shown meshed: what {@link prepare} waits for.
   */
  private isPrepared() {
    const { ahead, behind, shown } = this;
    if (!shown || !ahead) return false;
    const isDrawn = (far: PortalObserver, frame: PortalFrame) => {
      const { world } = far;
      const [cx, cz] = ChunkUtils.mapVoxelToChunk(
        frame.center,
        world.options.chunkSize,
      );
      return (
        FRAME_SIDES.every(
          (side) => far.drawnGeneration[side] === world.meshGeneration,
        ) && world.isAreaMeshed(cx, cz, 1)
      );
    };
    return (
      isDrawn(ahead, shown.targetFrame) &&
      (!this.options.keepWayBack || (!!behind && isDrawn(behind, shown.frame)))
    );
  }

  /** The portal nearest `eye` within `distance` blocks of it. */
  private nearest(
    distance: number,
    eye = this.params.controls.object.position.toArray() as Coords3,
  ) {
    let nearest: Portal | null = null;
    for (const portal of this.list) {
      const d = distanceToFrame(portal.frame, eye);
      if (d <= distance) {
        nearest = portal;
        distance = d;
      }
    }
    return nearest;
  }

  private updateShown(eye: Coords3) {
    if (this.isShowing) return;
    const { shown } = this;
    if (shown) {
      const isListed = this.list.some((portal) => isSamePortal(portal, shown));
      if (
        !isListed ||
        distanceToFrame(shown.frame, eye) > this.options.closeDistance
      )
        void this.show(null);
      return;
    }
    const nearest = this.nearest(this.options.openDistance, eye);
    if (!nearest) return;
    if (!this.ahead && !this.hasWarnedOfLateBuild) {
      this.hasWarnedOfLateBuild = true;
      console.warn(
        "[portals] The far world is being built during play, which stalls frames; await " +
          "portals.prepare() while loading.",
      );
    }
    void this.show(nearest);
    void this.keepWayBack(nearest);
  }

  /** Points the window's far world at what lies behind `portal`, or lets it go. */
  private async show(portal: Portal | null) {
    if (this.isShowing) return;
    this.isShowing = true;
    // Hidden now, not after the await: this frame is drawn before it settles.
    this.shown = null;
    this.view.setPortal(null);
    try {
      const ahead = await this.observer("ahead");
      await ahead.watch(
        portal && { world: portal.targetWorld, portal: portal.id },
      );
      if (!portal) {
        await this.keepWayBack(null);
        return;
      }
      this.shown = portal;
      this.view.setPortal(portal);
    } catch (error) {
      console.error(
        `[portals] Could not show the world behind portal "${portal?.id}" (${portal?.targetWorld}):`,
        error,
      );
    } finally {
      this.isShowing = false;
    }
  }

  /** With `keepWayBack`, points the way back at this side of `portal`, or lets it go. */
  private async keepWayBack(portal: Portal | null) {
    if (!this.options.keepWayBack) return;
    const here = this.params.network.world;
    const target: Watch | null = portal && { world: here, portal: portal.id };
    try {
      const behind = target ? await this.observer("behind") : this.behind;
      await behind?.watch(target);
    } catch (error) {
      console.error(
        `[portals] Could not keep the way back through portal "${portal?.id}" (${here}); ` +
          "looking back after crossing it will show that world load:",
        error,
      );
    }
  }

  private observer(side: Side): Promise<PortalObserver> {
    const built = this[side];
    if (built) return Promise.resolve(built);
    let connecting = this.connecting.get(side);
    if (!connecting) {
      const { network, createWorld, voice, setup } = this.params;
      connecting = PortalObserver.connect(network, createWorld(), voice, setup)
        .then((observer) => (this[side] = observer))
        .finally(() => this.connecting.delete(side));
      this.connecting.set(side, connecting);
    }
    return connecting;
  }

  private updateFar() {
    const { ahead, behind, shown, handoff } = this;
    if (!shown) return;
    const standIn = handoff?.standIn ?? null;
    const standInCamera = handoff?.standIn ? this.standInCamera(handoff) : null;

    // Not drawn but as a stand-in, yet stepped so that it is drawn already
    // once it is the way back.
    if (standInCamera && behind === standIn) {
      behind.update(shown.frame, standInCamera);
      behind.world.updateShaderLighting(standInCamera, standInCamera.position);
    } else {
      behind?.update(shown.frame);
    }
    behind?.voices?.update(null, () => null);

    if (!ahead?.watching) return;
    const aheadCamera =
      standInCamera && ahead === standIn ? standInCamera : this.view.camera;
    ahead.update(shown.targetFrame, aheadCamera);
    ahead.world.updateShaderLighting(
      aheadCamera,
      eyeScratch.fromArray(shown.targetFrame.center),
    );
    // Mid-crossing, until it is the window back, the player's own socket
    // hears that world already.
    const isHeardDirectly = handoff?.phase === "asking" || ahead === standIn;
    ahead.voices?.update(this.listener(), (id) => {
      if (isHeardDirectly) return null;
      const position = ahead.positionOf(id);
      return position
        ? transformPointThrough(shown.targetFrame, shown.frame, position)
        : null;
    });
  }

  /**
   * What the stand-in is drawn from: the player's camera, carried through
   * the portal until the server lets them through and moves them there.
   */
  private standInCamera(handoff: Handoff): PerspectiveCamera {
    const { camera } = this.params;
    if (handoff.phase === "arriving") return camera;
    const { frame, targetFrame } = handoff.portal;
    return carryCamera(
      camera,
      throughMatrix(frame, targetFrame, this.carriedThrough),
      this.carried,
    );
  }

  private listener(): VoiceListener {
    const { camera } = this.params;
    camera.getWorldPosition(eyeScratch);
    camera.getWorldDirection(forwardScratch);
    upScratch.copy(camera.up).applyQuaternion(camera.quaternion);
    return {
      position: eyeScratch.toArray() as Coords3,
      forward: forwardScratch.toArray() as Coords3,
      up: upScratch.toArray() as Coords3,
    };
  }

  /**
   * The player has stepped through `portal`: ask the server to let them
   * through. From this frame they see the far side as if already there,
   * turned around to look back when the way back is ready.
   */
  private ask(portal: Portal, fromEye: Coords3) {
    const back: Portal = {
      id: portal.id,
      frame: portal.targetFrame,
      targetWorld: this.params.network.world,
      targetFrame: portal.frame,
    };
    const standIn = this.shown?.id === portal.id ? this.ahead : null;
    const turned = !!standIn && this.isWayBack(back);
    this.handoff = {
      phase: "asking",
      portal,
      fromEye,
      standIn,
      turned,
      since: performance.now(),
    };
    // Without the way back, the stand-in shows no window until the world
    // crossed into is drawn.
    if (turned) this.turnAround(back);
    else if (standIn) this.view.setPortal(null);
    this.packets.push({
      type: "METHOD",
      method: {
        name: PORTAL_CROSS_METHOD,
        payload: JSON.stringify({ portal: portal.id }),
      },
    });
  }

  private onCrossed(reply: CrossedReply) {
    const { handoff } = this;
    if (handoff?.phase !== "asking" || handoff.portal.id !== reply.portal) {
      console.warn(
        `[portals] The server let this player through portal "${reply.portal}" into ${reply.world}, ` +
          "but no crossing of it was waiting; ignored.",
      );
      return;
    }
    const { portal } = handoff;
    const { controls, world, network } = this.params;
    const { frame, targetFrame } = portal;

    const eye = transformPointThrough(
      frame,
      targetFrame,
      controls.object.position.toArray() as Coords3,
    );
    const direction = transformVectorThrough(
      frame,
      targetFrame,
      controls.getDirection().toArray() as Coords3,
    );
    const velocity = transformVectorThrough(
      frame,
      targetFrame,
      controls.body.velocity as Coords3,
    );
    // The eye trails the body by the step physics took since it was posed:
    // the body goes through from where it is, or that step is lost and the
    // view stands still for a frame.
    const body = transformPointThrough(
      frame,
      targetFrame,
      controls.body.getPosition() as Coords3,
    );
    controls.teleportToExact(...eye);
    controls.body.setPosition(body);
    controls.setDirection(...direction);
    controls.body.velocity = velocity;
    this.lastEye = eye;

    world.leaveWorld();
    network.join(reply.world).catch((error) => {
      console.error(
        `[portals] Joining ${reply.world} through portal "${portal.id}" failed:`,
        error,
      );
    });
    const { standIn, turned } = handoff;
    world.groundStandIn = standIn?.world ?? null;
    this.handoff = {
      phase: "arriving",
      portal,
      standIn,
      turned,
      hasInit: false,
      awaiting: standIn?.world.meshedChunks() ?? [],
      since: performance.now(),
    };
    this.stats.crossings += 1;
    this.onCross?.(portal);
  }

  private updateHandoff(handoff: Handoff, eye: Coords3) {
    const waited = performance.now() - handoff.since;
    const { handoffTimeoutMs } = this.options;

    if (handoff.phase === "asking") {
      if (waited > handoffTimeoutMs) {
        this.refuse(`the server did not answer in ${handoffTimeoutMs}ms`);
      }
      return;
    }

    const { world } = this.params;
    const [cx, cz] = ChunkUtils.mapVoxelToChunk(eye, world.options.chunkSize);
    // Past the render radius the world never loads a chunk; it is not owed.
    const reach = world.renderRadius ** 2;
    handoff.awaiting = handoff.awaiting.filter(
      ([x, z]) =>
        (x - cx) ** 2 + (z - cz) ** 2 <= reach && !world.isChunkMeshed(x, z),
    );
    const isDrawn =
      handoff.hasInit &&
      handoff.awaiting.length === 0 &&
      world.isAreaMeshed(cx, cz, 1);
    if (!isDrawn && waited <= handoffTimeoutMs) return;
    if (!isDrawn) {
      console.warn(
        `[portals] ${handoffTimeoutMs}ms after crossing portal "${handoff.portal.id}", the world around ` +
          `the player is still not drawn (${handoff.awaiting.length} of the chunks seen through it ` +
          "missing); showing it as it is.",
      );
    }
    this.handoff = null;
    world.groundStandIn = null;
    const back =
      this.list.find((portal) => portal.id === handoff.portal.id) ?? null;
    if (handoff.turned && back) {
      // The world's own INIT names this end; it replaces the one made from the other.
      this.shown = back;
      this.view.setPortal(back);
    } else {
      void this.show(back);
      void this.keepWayBack(back);
    }
  }

  /** Whether the way back already watches what lies behind `back`. */
  private isWayBack(back: Portal) {
    const watching = this.behind?.watching;
    return (
      !this.isShowing &&
      watching?.world === back.targetWorld &&
      watching.portal === back.id
    );
  }

  /**
   * Through: the way back becomes the window, and the window, which watches
   * the world the player is in now, becomes the way back. Neither loads.
   */
  private turnAround(back: Portal) {
    [this.ahead, this.behind] = [this.behind, this.ahead];
    this.shown = back;
    this.view.setPortal(back);
  }

  /** The server would not let the player through: put them back where they stepped in from. */
  private refuse(reason: string) {
    const { handoff } = this;
    if (handoff?.phase !== "asking") {
      console.warn(
        `[portals] A portal crossing was refused with none waiting: ${reason}`,
      );
      return;
    }
    console.warn(
      `[portals] Crossing portal "${handoff.portal.id}" was refused: ${reason}`,
    );
    this.params.controls.teleportToExact(...handoff.fromEye);
    this.lastEye = handoff.fromEye;
    this.handoff = null;
    if (handoff.turned) [this.ahead, this.behind] = [this.behind, this.ahead];
    if (handoff.standIn) {
      this.shown = handoff.portal;
      this.view.setPortal(handoff.portal);
    }
    this.stats.refusals += 1;
  }
}
