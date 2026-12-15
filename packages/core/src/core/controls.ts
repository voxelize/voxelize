import { EventEmitter } from "events";

import { AABB } from "@voxelize/aabb";
import { Engine, RigidBody } from "@voxelize/physics-engine";
import { MessageProtocol } from "@voxelize/protocol";
import {
  Timer,
  Euler,
  Group,
  PerspectiveCamera,
  Quaternion,
  Vector3,
} from "three/webgpu";

import { Arm, Character } from "../libs";
import { frameNow, frameStep } from "../libs/frame-clock";
import { Coords3 } from "../types";
import { ChunkUtils } from "../utils";

import { findLedgeTop, planAutoJump } from "./auto-jump";
import { installAutomationPointerLock } from "./automation-pointer-lock";
import { Inputs } from "./inputs";
import { NetIntercept } from "./network";
import { StepEyeSmoother } from "./step-smoothing";
import { World } from "./world";

const PI_2 = Math.PI / 2;
const emptyQ = new Quaternion();
/**
 * How much of a thick fluid's slowness (1 - its `swimSpeedMultiplier`) it
 * takes from a body's lift: in one at 0.4 a swimmer keeps 88% of the lift
 * that would carry it, and sinks slowly instead of hanging in place.
 */
const THICK_FLUID_SINK_SHARE = 0.2;
/** A wading body feels a thick fluid fully from this depth (of its height). */
const THICK_FLUID_FULL_WADE_RATIO = 1 / 3;

type SwimState = "upright" | "swimming" | "idleStanding";

function rotateY(a: number[], b: number[], c: number) {
  const bx = b[0];
  const bz = b[2];

  // translate point to the origin
  const px = a[0] - bx;
  const pz = a[2] - bz;

  const sc = Math.sin(c);
  const cc = Math.cos(c);

  // perform rotation and translate to correct position
  const out = [0, 0, 0];
  out[0] = bx + pz * sc + px * cc;
  out[1] = a[1];
  out[2] = bz + pz * cc - px * sc;

  return out;
}

/**
 * The state of which a Voxelize {@link Controls} is in.
 */
export type RigidControlState = {
  /**
   * In radians, the heading y-rotation of the client. Defaults to `0`.
   */
  heading: number;

  /**
   * Whether if the client is running. Defaults to `false`.
   */
  running: boolean;

  /**
   * Whether if the client is attempting to jump, if the jump key is pressed. Defaults to `false`.
   */
  jumping: boolean;

  /**
   * Whether if the client is attempting to sprint, if the sprint key is pressed. Defaults to `false`.
   */
  sprinting: boolean;

  /**
   * Whether if the client is attempting to crouch, if the crouch key is pressed. Defaults to `false`.
   */
  crouching: boolean;

  /**
   * How many times has the client jumped. Defaults to `0`.
   */
  jumpCount: number;

  /**
   * Whether or not is the client jumping, in the air. Defaults to `false`.
   */
  isJumping: boolean;

  /**
   * Seconds left of the current jump's push, while its key is held. Defaults
   * to `0`.
   */
  currentJumpTime: number;
};

const defaultControlState: RigidControlState = {
  heading: 0,
  running: false,
  jumping: false,
  sprinting: false,
  crouching: false,

  jumpCount: 0,
  isJumping: false,
  currentJumpTime: 0,
};

/**
 * Parameters to initialize the Voxelize {@link Controls}.
 */
export type RigidControlsOptions = {
  /**
   * The mouse sensitivity. Defaults to `100`.
   */
  sensitivity: number;

  /**
   * Minimum polar angle that camera can look down to. Defaults to `Math.PI * 0.01`.
   */
  minPolarAngle: number;

  /**
   * Maximum polar angle that camera can look up to. Defaults to `Math.PI * 0.99`
   */
  maxPolarAngle: number;

  /**
   * Initial position of the client. Defaults to `(0, 80, 10)`.
   */
  initialPosition: Coords3;

  initialDirection: Coords3;

  /**
   * The interpolation factor of the client's rotation. Defaults to `0.9`.
   */
  rotationLerp: number;

  /**
   * The strongest upward impulse a held jump key gives in fluid: what one
   * frame at `referenceFrameRate` may add, scaled by frame time at any other
   * rate. Treading water spends it swimming up at the swim speed and holding
   * the body at `fluidTreadEyeHeight`. Defaults to `0.3`.
   */
  fluidPushForce: number;

  /**
   * Height of the eyes over a fluid's surface where a body treading it, its
   * jump key held, comes to rest. Defaults to `0.25`.
   */
  fluidTreadEyeHeight: number;

  /**
   * A body treading fluid with its head out that presses into a bank no
   * taller than `fluidExitMaxHeight` over the surface climbs out: launched
   * so its feet peak this far over the bank's top. `0` turns the climb off.
   * Defaults to `0.3`.
   */
  fluidExitClearance: number;

  /**
   * Tallest bank, over a fluid's surface, a body treading it climbs out
   * onto. Defaults to `1.2`.
   */
  fluidExitMaxHeight: number;

  /**
   * Target speed while swimming. Defaults to `4.5`.
   */
  swimSpeed: number;

  /**
   * Force applied while swimming. Defaults to `28`.
   */
  swimForce: number;

  /**
   * Friction while swimming and moving. Defaults to `0.05`.
   */
  swimFriction: number;

  /**
   * Minimum ratio of the body submerged before swimming mechanics activate.
   * Defaults to `0.95`.
   */
  swimSubmersionRatio: number;

  /**
   * Collision height while swimming. Defaults to `0.4`.
   */
  swimBodyHeight: number;

  /**
   * Lerp factor for the swim hitbox height transition, per frame at
   * `referenceFrameRate`. Defaults to `0.08`.
   */
  swimAABBLerp: number;

  /**
   * Time without swim movement input before returning to an upright pose.
   * Defaults to `3000`.
   */
  swimIdleStandDelay: number;

  /**
   * Frames to keep the swim AABB after restoring a saved swimming session.
   * Defaults to `2`.
   */
  swimRestoreGraceFrames: number;

  /**
   * The interpolation factor of the client's position. Defaults to `1.0`.
   */
  positionLerp: number;

  /**
   * How long, in milliseconds, the eye takes to close 95% of a one-block
   * auto-step; smaller steps settle proportionally faster (a half slab in
   * half the time). The body itself climbs the step in a single physics
   * tick; this eases only the eye (and what follows it: the streamed
   * position, the third-person character) up after it on a critically
   * damped spring, so the rise is an S-curve with no pop and no overshoot at
   * any frame rate. `0` snaps the eye with the body. Defaults to `250`.
   */
  stepSmoothTime: number;

  /**
   * Height, in blocks, the eye always keeps above the top of a step it just
   * climbed while it eases up after the body. Caps how far the eye may trail
   * when a staircase stacks steps faster than they settle, so the camera
   * never sinks into the tread it stands on. Defaults to `0.25`.
   */
  stepEyeClearance: number;

  /**
   * Along-face to into-face motion ratio above which contact with a ledge is
   * a graze that slides along it rather than an approach that steps onto it.
   * `4` ignores approaches shallower than ~14°, so brushing a block while
   * walking past does not pop the client onto it. `0` steps on any blocked
   * contact. Defaults to `4`.
   */
  stepGrazeRatio: number;

  /**
   * The width of the client's avatar. Defaults to `0.8` blocks.
   */
  bodyWidth: number;

  /**
   * The height of the client's avatar. Defaults to `1.55` blocks.
   */
  bodyHeight: number;

  /**
   * The depth of the client's avatar. Defaults to `0.8` blocks.
   */
  bodyDepth: number;

  /**
   * The ratio to `bodyHeight` at which the camera is placed from the ground. Defaults at `0.9193548387096774`.
   */
  eyeHeight: number;

  /**
   * The maximum level of speed of a client. Default is `6` .
   */
  maxSpeed: number;
  /** Server-provided temporary effects; applies only to ordinary ground walking. */
  statusSpeedFactor: number;
  /** Server-provided temporary effects; applies only to swimming. */
  statusSwimFactor: number;

  /**
   * The level of force of which the client can move at. Default is `30`.
   */
  moveForce: number;

  /**
   * How fast, per second, a client's velocity settles onto the one its input
   * asks for, once it is close enough that the movement force no longer caps
   * the change. Default is `240`.
   */
  responsiveness: number;

  /**
   * Default running friction of a client. Defaults to `0.1`.
   */
  runningFriction: number;

  /**
   * Default standing friction of a client. Defaults to `4`.
   */
  standingFriction: number;

  /**
   * The level of speed at which a client flies at. Defaults to `40`.
   */
  flySpeed: number;

  /**
   * The level of force at which a client flies at. Defaults to `80`.
   */
  flyForce: number;

  /**
   * The vertical impulse a held fly-up or fly-down key gives: what one frame
   * at `referenceFrameRate` adds, scaled by frame time at any other rate.
   * Defaults to `2.5`.
   */
  flyImpulse: number;

  /**
   * The inertia of a client when they're flying. Defaults to `6`.
   */
  flyInertia: number;

  /**
   * How much the camera pitch steers fly movement, from `0` (movement stays
   * horizontal) to `1` (movement follows the full look vector, elytra-style).
   * Defaults to `0`.
   */
  flyPitchSteering: number;

  /**
   * Extra speed multiplier granted at a straight-down dive when pitch
   * steering is active. `1.2` means a vertical dive flies at `2.2x` the base
   * fly speed. Scales quadratically with dive steepness. Defaults to `0`.
   */
  flyDiveSpeedBoost: number;

  /**
   * Fraction of fly speed lost at a straight-up climb when pitch steering is
   * active, trading speed for altitude. Defaults to `0`.
   */
  flyClimbSpeedPenalty: number;

  /**
   * The factor to the movement speed when sprint is applied. Defaults to `1.4`.
   */
  sprintFactor: number;

  /**
   * The factor to the movement speed when crouch is applied. Defaults to `0.6`.
   */
  crouchFactor: number;

  /**
   * Sprint factor would be on always. Defaults to `false`.
   */
  alwaysSprint: boolean;

  /**
   * The factor applied to the movements of the client in air, such as while half-jump. Defaults to `0.7`.
   */
  airMoveMult: number;

  /**
   * The level of impulse at which the client jumps upwards. Defaults to `8`.
   */
  jumpImpulse: number;

  /**
   * The upward force a held jump key adds for the first `jumpTime` of a
   * jump, so holding it lifts the jump a little higher than the impulse
   * alone. Defaults to `3.5`.
   */
  jumpForce: number;

  /**
   * How long, in milliseconds, a held jump key keeps pushing (`jumpForce`)
   * after the jump starts. Defaults to `50`ms.
   */
  jumpTime: number;

  /**
   * How many times can a client jump in the air. Defaults to `0`.
   */
  airJumps: number;

  /**
   * How tall a client can step up. Defaults to `0.5`.
   */
  stepHeight: number;

  /**
   * Jump automatically at a ledge too tall to step onto but low enough for
   * a jump to clear, the way voxel games with an auto-jump option do. The
   * jump is a real one through the normal jump path, started ahead of the
   * ledge so the feet pass its top on the way up instead of bumping the face
   * first. Off while crouching, swimming, climbing, flying, or walking
   * backwards. Defaults to `true`.
   */
  autoJump: boolean;

  /**
   * Seconds of travel scanned ahead for a jumpable ledge. The jump fires as
   * soon as a ledge enters this window, so it must exceed the time the jump
   * takes to rise past the tallest auto-jumpable ledge (about 0.24 s for 1.2
   * blocks at the default impulse and gravity). Defaults to `0.3`.
   */
  autoJumpLookahead: number;

  /**
   * Minimum scan distance in blocks, so a client standing against a ledge
   * still hops the moment it starts walking into it. Defaults to `0.2`.
   */
  autoJumpMinLookahead: number;

  /**
   * Tallest rise auto-jump attempts, in blocks. Kept under what the jump
   * actually clears (the apex from `jumpImpulse` against gravity, 1.29 at
   * the defaults) so the landing has margin. Defaults to `1.2`.
   */
  autoJumpMaxHeight: number;

  /**
   * Cosine between the look direction and the travel direction below which
   * auto-jump stays off, so walking backwards into a ledge never hops onto
   * it blind. Pure strafing (cosine 0) still hops. Defaults to `-0.15`.
   */
  autoJumpFacingDot: number;

  /**
   * Milliseconds after an automatic jump before another may fire.
   * Defaults to `100`.
   */
  autoJumpCooldown: number;

  /**
   * The height of the client's avatar when crouching. Defaults to `bodyHeight * 0.83`.
   */
  crouchBodyHeight: number;

  restoreFootSnapEpsilon: number;

  /**
   * The frame rate, in frames per second, that the per-frame tunables
   * (`flyImpulse`, `fluidPushForce`, `swimAABBLerp`, the ladder's easing)
   * were tuned at.
   * Each frame applies them scaled by how many of these frames it lasted,
   * so a held key climbs, swims or flies the same distance per second at
   * any frame rate, and exactly as tuned at this one. Defaults to `120`.
   */
  referenceFrameRate: number;
};

const defaultOptions: RigidControlsOptions = {
  sensitivity: 100,
  minPolarAngle: Math.PI * 0.01,
  maxPolarAngle: Math.PI * 0.99,
  initialPosition: [0, 80, 10],
  initialDirection: [0, 0, 0],
  rotationLerp: 0.9,
  positionLerp: 1.0,
  stepSmoothTime: 250,
  stepEyeClearance: 0.25,
  stepGrazeRatio: 4,

  bodyWidth: 0.8,
  bodyHeight: 1.55,
  bodyDepth: 0.8,
  eyeHeight: 0.9193548387096774,

  maxSpeed: 6,
  statusSpeedFactor: 1,
  statusSwimFactor: 1,
  moveForce: 30,
  responsiveness: 240,
  runningFriction: 0.1,
  standingFriction: 4,

  flySpeed: 40,
  flyForce: 80,
  flyImpulse: 2.5,
  flyInertia: 6,
  flyPitchSteering: 0,
  flyDiveSpeedBoost: 0,
  flyClimbSpeedPenalty: 0,

  sprintFactor: 1.4,
  crouchFactor: 0.45,
  alwaysSprint: false,
  airMoveMult: 0.7,
  fluidPushForce: 0.3,
  fluidTreadEyeHeight: 0.25,
  fluidExitClearance: 0.3,
  fluidExitMaxHeight: 1.2,
  swimSpeed: 4.5,
  swimForce: 28,
  swimFriction: 0.05,
  swimSubmersionRatio: 0.95,
  swimBodyHeight: 0.4,
  swimAABBLerp: 0.08,
  swimIdleStandDelay: 3000,
  swimRestoreGraceFrames: 2,
  jumpImpulse: 8,
  jumpForce: 3.5,
  jumpTime: 50,
  airJumps: 0,

  stepHeight: 0.5,

  autoJump: true,
  autoJumpLookahead: 0.3,
  autoJumpMinLookahead: 0.2,
  autoJumpMaxHeight: 1.2,
  autoJumpFacingDot: -0.15,
  autoJumpCooldown: 100,

  crouchBodyHeight: 1.29,
  restoreFootSnapEpsilon: 1e-4,
  referenceFrameRate: 120,
};

/**
 * Inspired by THREE.JS's PointerLockControls, a rigid body based first person controls.
 *
 * ## Example
 * ```ts
 * // Create the controls.
 * const controls = new RigidControls(
 *   camera,
 *   renderer.domElement,
 *   world
 * );
 *
 * // Printing the voxel that the client is in.
 * console.log(controls.voxel);
 *
 * // Call the controls update function in the render loop.
 * controls.update();
 * ```
 *
 * @noInheritDoc
 * @category Core
 */
export class RigidControls extends EventEmitter implements NetIntercept {
  /**
   * Parameters to initialize the Voxelize controls.
   */
  public options: RigidControlsOptions;

  /**
   * Reference linking to the Voxelize camera instance.
   */
  public camera: PerspectiveCamera;

  /**
   * Reference linking to the Voxelize {@link Inputs} instance. You can link an inputs manager by calling
   * {@link RigidControls.connect}, which registers the keyboard inputs for the controls.
   */
  public inputs?: Inputs;

  /**
   * Reference linking to the Voxelize world instance.
   */
  public world: World;

  /**
   * A potential link to a {@link Character} instance. This can be added by
   * calling {@link RigidControls.attachCharacter} to add a mesh for 2nd and 3rd person
   * view.
   */
  public character?: Character;

  /**
   * A potential link to a {@link Arm} instance. This can be added by
   * calling {@link RigidControls.attachArm} to add a mesh for the first person
   * view.
   */
  public arm?: Arm;

  /**
   * The DOM element that pointerlock controls are applied to.
   */
  public domElement: HTMLElement;

  /**
   * A THREE.JS object, parent to the camera for pointerlock controls.
   */
  public object = new Group();

  /**
   * The state of the control, indicating things like whether or not the client is running.
   */
  public state: RigidControlState;

  /**
   * Flag indicating whether pointerlock controls have control over the cursor.
   */
  public isLocked = false;

  /**
   * The physical rigid body of the client, dimensions described by:
   * - `options.bodyWidth`
   * - `options.bodyHeight`
   * - `options.bodyDepth`
   */
  public body: RigidBody;

  /**
   * How many times these controls have been teleported. A reader that follows
   * the body frame by frame (a fall meter, a trail) starts over when it
   * changes: the body did not travel the distance a teleport moves it.
   */
  public teleportCount = 0;

  /**
   * Whether or not the client has certain movement potentials. For example, if the forward
   * key is pressed, then "front" would be `true`. Vice versa for "back".
   */
  public movements = {
    up: false,
    down: false,
    left: false,
    right: false,
    front: false,
    back: false,
    sprint: false,
  };

  /**
   * The callback to locking the pointer.
   */
  private lockCallback: () => void;

  /**
   * The callback to unlocking the pointer.
   */
  private unlockCallback: () => void;

  /**
   * Whether Escape is physically down. The browser drops pointer lock on
   * Escape, so a lock that lands while it is held (Escape closing a UI layer
   * and asking for the lock back) is lost on the same press.
   */
  private isEscapeHeld = false;

  /**
   * A lock asked for while Escape was held, requested on its release.
   */
  private deferredLock: { callback?: () => void; fallback: number } | null =
    null;

  /**
   * An internal euler for sharing rotation calculations.
   */
  private euler = new Euler(0, 0, 0, "YXZ");

  /** Target orientation before the camera's rotation interpolation. */
  protected readonly quaternion = new Quaternion();

  /**
   * An internal vector for sharing position calculations.
   */
  private vector = new Vector3();

  private _lookDirection = new Vector3();

  private _rightDirection = new Vector3();

  private _swimMoveScratch = new Vector3();

  private _wasSwimming = false;

  private _swimState: SwimState = "upright";

  private _swimIdleStartedAt = -1;

  private _swimAABBBlend = 0;

  /** How hard treading pushed last frame, in blocks per second squared. */
  private _treadPush = 0;

  /**
   * The new position of the controls. This is used to lerp the position of the controls.
   */
  private newPosition = new Vector3();

  /**
   * `newPosition` with the auto-step eye offset applied: the point the
   * camera group actually lerps toward each frame.
   */
  private eyeTarget = new Vector3();

  /**
   * Eases the eye up after the rigid body auto-steps. Physics climbs a step
   * in one tick; this carries the camera (and everything anchored to it)
   * after it on a critically damped spring instead of popping.
   */
  private stepSmoother = new StepEyeSmoother();

  /**
   * Seconds left before auto-jump may fire again.
   */
  private _autoJumpCooldownLeft = 0;

  /**
   * Whether or not is the first movement back on lock. This is because Chrome has a bug where
   * movementX and movementY becomes 60+ on the first movement back.
   */
  private justUnlocked = false;

  private _crouching = false;

  private _smoothedBodyHeight = -1;

  private _swimRestoreGraceFrames = 0;

  /**
   * An internal clock instance for calculating delta time.
   */
  private timer = new Timer();

  /**
   * A list of packets that will be sent to the server.
   *
   * @hidden
   */
  public packets: MessageProtocol<any, any, any, any>[] = [];

  /**
   * The client's own peer ID. This is set when the client first connects to the server.
   */
  public ownID = "";

  /**
   * This is the identifier that is used to bind the rigid controls' keyboard inputs
   * when {@link RigidControls.connect} is called.
   */
  public static readonly INPUT_IDENTIFIER = "voxelize-rigid-controls";

  /**
   * Construct a Voxelize rigid body based first person controls. This adds a rigid body
   * to the world's physics engine, and applies movement to the camera.
   *
   * @param camera The camera to apply the controls to.
   * @param domElement The DOM element to apply the controls to.
   * @param world The world to apply the controls to.
   * @param options The options to initialize the controls with.
   */
  constructor(
    camera: PerspectiveCamera,
    domElement: HTMLElement,
    world: World,
    options: Partial<RigidControlsOptions> = {},
  ) {
    super();

    if (!camera) {
      throw new Error("RigidControls: Camera is required.");
    }

    if (!domElement) {
      throw new Error("RigidControls: DOM Element is required.");
    }

    if (!world) {
      throw new Error("RigidControls: World is required.");
    }

    installAutomationPointerLock(domElement.ownerDocument);

    this.camera = camera;
    this.world = world;
    this.domElement = domElement;
    this.state = { ...defaultControlState };

    const { bodyWidth, bodyHeight, bodyDepth } = (this.options = {
      ...defaultOptions,
      ...options,
    });

    this.object.add(this.camera);
    this.world.add(this.object);

    this.body = world.physics.addBody({
      aabb: new AABB(0, 0, 0, bodyWidth, bodyHeight, bodyDepth),
      onStep: (newAABB) => {
        // The body commits the climb now, in one tick, so collision and the
        // authoritative position are right immediately; the eye is told how
        // far it now trails and glides up over the following frames.
        this.stepSmoother.noteStep(newAABB.minY - this.body.aabb.minY);
        this.body.aabb = newAABB.clone();
      },
      stepHeight: this.options.stepHeight,
      stepGrazeRatio: this.options.stepGrazeRatio,
    });

    this._smoothedBodyHeight = bodyHeight;
    this.reset();
  }

  onMessage = (
    message: MessageProtocol<any, any, any, [number, number, number]>,
  ) => {
    switch (message.type) {
      case "INIT": {
        const { id } = message.json;
        this.ownID = id;
        break;
      }
      case "EVENT": {
        const { events } = message;

        for (const event of events) {
          switch (event.name.toLowerCase()) {
            case "vox-builtin:position": {
              this.body.setPosition(event.payload);
              this.body.velocity = [0, 0, 0];
              this.stepSmoother.reset();
              break;
            }

            case "vox-builtin:force": {
              const [x, y, z] = event.payload;
              this.body.applyForce([x, y, z]);
              break;
            }

            case "vox-builtin:impulse": {
              const [x, y, z] = event.payload;
              this.body.applyImpulse([x, y, z]);
              break;
            }
          }
        }

        break;
      }
    }
  };

  /**
   * An event handler for when the pointerlock is locked/unlocked.
   * The events supported so far are:
   * - `lock`: When the pointerlock is locked.
   * - `unlock`: When the pointerlock is unlocked.
   *
   * @param event The event name, either `lock` or `unlock`.
   * @param listener The listener to call when the event is emitted.
   * @returns The controls instance for chaining.
   */
  on(event: "lock" | "unlock", listener: () => void) {
    return super.on(event, listener);
  }

  /**
   * Update for the camera of the game. This should be called in the game update loop.
   * What this does is that it updates the rigid body, and then interpolates the camera's position and rotation
   * to the new position and rotation. If a character is attached, then the character is also updated.
   * If the arm is attached, then the arm is also updated.
   */
  update = () => {
    // Normalize the delta
    this.timer.update(frameNow());
    const delta = frameStep(this.timer.getDelta(), 0.1);

    this.object.quaternion.slerp(this.quaternion, this.options.rotationLerp);

    // The frame drawn now shows the body as the previous frame's physics
    // step left it: one step behind, the minimum for a body integrated
    // after the camera is posed. Deriving the anchor at the end of this
    // method (before `world.update` integrates) and consuming it next frame
    // made it two.
    this.updateEyeAnchor();

    // Only the vertical axis eases over a step; X/Z stay 1:1 with the body
    // so a step never costs horizontal responsiveness.
    this.stepSmoother.advance(delta, this.options.stepSmoothTime / 1000);
    this.eyeTarget.copy(this.newPosition);
    this.eyeTarget.y += this.stepSmoother.offset;
    this.object.position.lerp(this.eyeTarget, this.options.positionLerp);

    if (this.character) {
      const {
        x: dx,
        y: dy,
        z: dz,
      } = new Vector3(0, 0, -1)
        .applyQuaternion(this.object.getWorldQuaternion(emptyQ))
        .normalize();

      const cameraPosition = this.object.position.toArray();

      this.character.setSwimming(this.isSwimPoseActive);
      this.character.set(cameraPosition, [dx, dy, dz]);
      this.character.setCrouching(this._crouching);
      this.character.update();
    }

    if (this.arm) this.arm.update();

    this.moveRigidBody();
    this.updateRigidBody(delta);
  };

  /**
   * Sets up all event listeners for controls, including:
   * - Mouse move event
   * - Pointer-lock events
   * - Canvas click event
   * - Key up/down events
   * - Control lock/unlock events
   *
   * This function returns a function that can be called to disconnect the controls.
   * Keep in mind that if {@link Inputs.remap} is used to remap any controls, they will
   * not be unbound when the returned function is called.
   *
   * @options inputs {@link Inputs} instance to bind the controls to.
   * @options namespace The namespace to bind the controls to.
   */
  connect = (inputs: Inputs, namespace = "*") => {
    const unbinds = [];
    const mouseMoveHandler = (event: MouseEvent) => this.onMouseMove(event);
    const pointerLockChangeHandler = (e: Event) => {
      e.preventDefault();
      this.onPointerlockChange();
    };
    const pointerLockErrorHandler = this.onPointerlockError;
    const documentClickHandler = this.onDocumentClick;
    const escapeHandler = this.onEscapeKey;
    const escapeResetHandler = this.onEscapeReset;
    const view = this.domElement.ownerDocument.defaultView;

    this.domElement.addEventListener("mousemove", mouseMoveHandler);
    // Capture on the window, ahead of any page handler that closes a layer
    // on this Escape and asks for the lock back.
    view?.addEventListener("keydown", escapeHandler, true);
    view?.addEventListener("keyup", escapeHandler, true);
    view?.addEventListener("blur", escapeResetHandler);
    this.domElement.ownerDocument.addEventListener(
      "pointerlockchange",
      pointerLockChangeHandler,
    );
    this.domElement.ownerDocument.addEventListener(
      "pointerlockerror",
      pointerLockErrorHandler,
    );
    this.domElement.addEventListener("click", documentClickHandler);

    unbinds.push(() => {
      this.domElement.removeEventListener("mousemove", mouseMoveHandler);
      this.domElement.ownerDocument.removeEventListener(
        "pointerlockchange",
        pointerLockChangeHandler,
      );
      this.domElement.ownerDocument.removeEventListener(
        "pointerlockerror",
        pointerLockErrorHandler,
      );
      this.domElement.removeEventListener("click", documentClickHandler);
      view?.removeEventListener("keydown", escapeHandler, true);
      view?.removeEventListener("keyup", escapeHandler, true);
      view?.removeEventListener("blur", escapeResetHandler);
      this.cancelDeferredLock();
    });

    const keyMappings = {
      KeyW: "front",
      KeyA: "left",
      KeyS: "back",
      KeyD: "right",
      Space: "up",
      ShiftLeft: "down",
      KeyR: "sprint",
    };

    Object.entries(keyMappings).forEach(([code, movement]) => {
      unbinds.push(
        inputs.bind(
          code,
          () => {
            if (!this.isLocked) return;
            this.movements[movement] = true;
          },
          namespace,
          {
            identifier: RigidControls.INPUT_IDENTIFIER,
            occasion: "keydown",
            checkType: "code",
          },
        ),
      );

      unbinds.push(
        inputs.bind(
          code,
          () => {
            if (!this.isLocked) return;
            this.movements[movement] = false;
          },
          namespace,
          {
            identifier: RigidControls.INPUT_IDENTIFIER,
            occasion: "keyup",
            checkType: "code",
          },
        ),
      );
    });

    this.inputs = inputs;

    return () => {
      unbinds.forEach((unbind) => {
        try {
          unbind();
        } catch (e) {
          /// Ignore
        }
      });
    };
  };

  /**
   * Get the direction that the client is looking at.
   */
  getDirection = () => {
    return new Vector3(0, 0, -1)
      .applyQuaternion(this.object.quaternion)
      .normalize();
  };

  /**
   * Lock the cursor to the game, calling `requestPointerLock` on the dom element.
   * Needs to be called within a DOM event listener callback!
   *
   * @param callback - Callback to be run once done.
   */
  lock = (callback?: () => void) => {
    // Escape still down: the browser would drop a lock granted now on this
    // same press, so wait for the key to come up. The fallback covers a
    // release the page never sees.
    if (this.isEscapeHeld) {
      this.cancelDeferredLock();
      this.deferredLock = {
        callback,
        fallback: window.setTimeout(this.flushDeferredLock, 1000),
      };
      return;
    }
    this.cancelDeferredLock();

    // Refused requests (the browser's cooldown right after an exit) also
    // fire `pointerlockerror`, which is where they are reported.
    const request = this.domElement.requestPointerLock() as unknown;
    if (request instanceof Promise) request.catch(() => {});

    if (callback) {
      this.lockCallback = callback;
    }
  };

  /**
   * Take over a pointer lock the document already holds on this element, as
   * when a page swaps one world's controls for another's on the same canvas
   * and the lock outlives the swap: no `pointerlockchange` fires for it, so
   * without this the new controls think they are unlocked. Returns whether
   * the element holds the lock.
   */
  adoptPointerLock = () => {
    if (this.domElement.ownerDocument.pointerLockElement !== this.domElement) {
      return false;
    }
    if (!this.isLocked) this.onPointerlockChange();
    return true;
  };

  /**
   * Unlock the cursor from the game, calling `exitPointerLock` on the HTML document.
   * Needs to be called within a DOM event listener callback!
   *
   * @param callback - Callback to be run once done.
   */
  unlock = (callback?: () => void) => {
    this.cancelDeferredLock();
    this.domElement.ownerDocument.exitPointerLock();

    if (callback) {
      this.unlockCallback = callback;
    }
  };

  /**
   * Teleport this rigid controls to a new voxel coordinate.
   *
   * @param vx The x voxel coordinate to teleport to.
   * @param vy The y voxel coordinate to teleport to.
   * @param vz The z voxel coordinate to teleport to.
   */
  teleport = (vx: number, vy: number, vz: number) => {
    const { bodyHeight, eyeHeight } = this.options;
    this.newPosition.set(vx + 0.5, vy + bodyHeight * eyeHeight + 1, vz + 0.5);
    this.stepSmoother.reset();
    this.teleportCount += 1;

    if (this.body) {
      this.body.resting = [0, 0, 0];
      this.body.velocity = [0, 0, 0];
      this.body.forces = [0, 0, 0];
      this.body.impulses = [0, 0, 0];
      this.body.resting = [0, 0, 0];
      this.body.setPosition([vx + 0.5, vy + bodyHeight / 2 + 1, vz + 0.5]);
    }
  };

  /**
   * Teleport the rigid controls to the top of this voxel column.
   */
  teleportToTop = (vx?: number, vz?: number, yOffset = 0) => {
    if (vx === undefined || vz === undefined) {
      const { x, z } = this.object.position;
      const maxHeight = this.world.getMaxHeightAt(x, z);
      this.teleport(Math.floor(x), maxHeight + yOffset, Math.floor(z));
      return;
    }

    const [cx, cz] = ChunkUtils.mapVoxelToChunk(
      [vx, 0, vz],
      this.world.options.chunkSize,
    );
    const chunk = this.world.getChunkByCoords(cx, cz);
    const teleport = () => {
      const maxHeight = this.world.getMaxHeightAt(vx, vz);
      this.teleport(Math.floor(vx), maxHeight + yOffset, Math.floor(vz));
    };
    if (chunk?.isReady) {
      teleport();
    } else {
      this.world.addChunkInitListener([cx, cz], teleport);
    }
  };

  /**
   * Make the client look at a coordinate.
   *
   * @param x X-coordinate to look at.
   * @param y Y-coordinate to look at.
   * @param z Z-coordinate to look at.
   */
  lookAt = (x: number, y: number, z: number) => {
    const vec = this.object.position
      .clone()
      .add(this.object.position.clone().sub(new Vector3(x, y, z)));
    this.object.lookAt(vec);
  };

  setDirection = (dx: number, dy: number, dz: number) => {
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (len === 0) return;
    dx /= len;
    dy /= len;
    dz /= len;

    const pitch = Math.asin(Math.max(-1, Math.min(1, dy)));
    const yaw = Math.atan2(-dx, -dz);

    this.euler.set(pitch, yaw, 0, "YXZ");
    this.quaternion.setFromEuler(this.euler);
    this.object.quaternion.copy(this.quaternion);
  };

  teleportToExact = (x: number, y: number, z: number) => {
    this.newPosition.set(x, y, z);
    this.object.position.set(x, y, z);
    if (this.world.options.streamCorridor?.prefetchExactMoves) {
      this.world.prefetchPosition(this.newPosition);
    }
    this.stepSmoother.reset();
    this.teleportCount += 1;

    if (this.body) {
      const { eyeHeight, bodyHeight, restoreFootSnapEpsilon } = this.options;
      const effectiveHeight =
        this._smoothedBodyHeight < 0 ? bodyHeight : this._smoothedBodyHeight;
      let bodyY = y - effectiveHeight * (eyeHeight - 0.5);
      const footY = bodyY - effectiveHeight / 2;
      const terrainX = Math.floor(x);
      const terrainZ = Math.floor(z);
      const terrainFloorY = Math.floor(footY - Engine.EPSILON);
      const snappedFootY = Math.round(footY);
      const isNearSnappedFoot =
        Math.abs(snappedFootY - footY) <= restoreFootSnapEpsilon;
      const supportAABBs = this.world.getBlockAABBsAt(
        terrainX,
        terrainFloorY,
        terrainZ,
      );
      const hasSnappedFootSupport = supportAABBs.some(
        (aabb) =>
          Math.abs(terrainFloorY + aabb.maxY - snappedFootY) <=
          restoreFootSnapEpsilon,
      );
      const isSnappingFoot =
        isNearSnappedFoot && footY < snappedFootY && hasSnappedFootSupport;
      if (isSnappingFoot) {
        const snappedRestingFootY = snappedFootY + Engine.EPSILON;
        bodyY += snappedRestingFootY - footY;
      }
      this.body.resting = [0, 0, 0];
      this.body.velocity = [0, 0, 0];
      this.body.forces = [0, 0, 0];
      this.body.impulses = [0, 0, 0];
      this.body.setPosition([x, bodyY, z]);
    }
  };

  /**
   * Snap the smoothed body height (the crouch-transition ease) straight to
   * its target and re-derive the eye anchor from the rigid body now. Call
   * this after re-anchoring the body instantaneously — e.g. attaching to a
   * mount — where easing the eye toward the new height would misplace
   * everything derived from the anchor (mount attachment, streamed
   * position) for the duration of the ease.
   */
  snapBodyHeight = () => {
    if (!this.body) return;

    const targetHeight = this._crouching
      ? this.options.crouchBodyHeight
      : this.options.bodyHeight;
    this._smoothedBodyHeight = targetHeight;

    const [x, y, z] = this.body.getPosition();
    const { eyeHeight } = this.options;
    this.newPosition.set(x, y + targetHeight * (eyeHeight - 0.5), z);
    this.stepSmoother.reset();
    this.object.position.copy(this.newPosition);
  };

  /**
   * Reset all of the control's movements.
   */
  resetMovements = () => {
    this.movements = {
      sprint: false,
      front: false,
      back: false,
      left: false,
      right: false,
      down: false,
      up: false,
    };
  };

  /**
   * Toggle ghost mode. Ghost mode is when a client can fly through blocks.
   */
  toggleGhostMode = () => {
    const { aabb } = this.body;
    const [px, py, pz] = this.body.getPosition();
    const { bodyWidth, bodyHeight, bodyDepth, crouchBodyHeight } = this.options;

    if (this._crouching) {
      const heightDiff = bodyHeight - crouchBodyHeight;
      aabb.maxY += heightDiff;
    }
    this._crouching = false;

    if (this.ghostMode) {
      aabb.minX = px - bodyWidth / 2;
      aabb.minY = py - bodyHeight / 2;
      aabb.minZ = pz - bodyDepth / 2;
      aabb.maxX = aabb.minX + bodyWidth;
      aabb.maxY = aabb.minY + bodyHeight;
      aabb.maxZ = aabb.minZ + bodyDepth;
      this.body.gravityMultiplier = 1;
    } else {
      const avgX = (aabb.minX + aabb.maxX) / 2;
      const avgY = (aabb.minY + aabb.maxY) / 2;
      const avgZ = (aabb.minZ + aabb.maxZ) / 2;
      aabb.minX = avgX + 1;
      aabb.maxX = avgX - 1;
      aabb.minY = avgY + 1;
      aabb.maxY = avgY - 1;
      aabb.minZ = avgZ + 1;
      aabb.maxZ = avgZ - 1;
      this.body.gravityMultiplier = 0;
    }
  };

  /**
   * Toggle fly mode. Fly mode is like ghost mode, but the client can't fly through blocks.
   */
  toggleFly = () => {
    if (!this.ghostMode) {
      const isFlying = this.body.gravityMultiplier === 0;

      if (!isFlying) {
        this.body.applyImpulse([0, 8, 0]);
      }

      setTimeout(() => {
        this.body.gravityMultiplier = isFlying ? 1 : 0;
      }, 100);
    }
  };

  /**
   * Reset the controls instance. This will reset the camera's position and rotation, and reset all movements.
   */
  reset = () => {
    this.teleport(...this.options.initialPosition);

    this.quaternion.setFromUnitVectors(
      new Vector3(0, 0, -1),
      new Vector3(
        this.options.initialDirection[0],
        this.options.initialDirection[1],
        this.options.initialDirection[2],
      ).normalize(),
    );

    this.object.rotation.set(0, 0, 0);

    this.resetMovements();
  };

  /**
   * Move the client forward/backward by a certain distance.
   *
   * @param distance - Distance to move forward by.
   */
  moveForward = (distance: number) => {
    // move forward parallel to the xz-plane
    // assumes camera.up is y-up

    this.vector.setFromMatrixColumn(this.object.matrix, 0);

    this.vector.crossVectors(this.object.up, this.vector);

    this.object.position.addScaledVector(this.vector, distance);
  };

  /**
   * Move the client left/right by a certain distance.
   *
   * @param distance - Distance to move left/right by.
   */
  moveRight = (distance: number) => {
    this.vector.setFromMatrixColumn(this.object.matrix, 0);

    this.object.position.addScaledVector(this.vector, distance);
  };

  /**
   * Attach a {@link Character} to this controls instance. This can be seen in 2nd/3rd person mode.
   *
   * The character's height drives the collision height and eye level so the
   * camera sits where the model's eyes are. Width and depth deliberately stay
   * at `options.bodyWidth`/`options.bodyDepth`: the visual model is wider
   * than the hull should be (a model-width hull could not fit through an
   * open door's leaf gap), and a collision hull narrower than the body is
   * the norm players expect.
   *
   * @param character The {@link Character} to attach to this controls instance.
   * @param newLerpFactor The position lerp factor to use for the character.
   *   `1` pins the body to the eye, which is what the controls' own body
   *   wants: its pose is local and known every frame, not a network sample.
   * @param newRotationLerpFactor The rotation lerp factor for the character's
   *   head and body; left as the character's own setting when omitted.
   */
  attachCharacter = (
    character: Character,
    newLerpFactor = 1,
    newRotationLerpFactor?: number,
  ) => {
    if (!(character instanceof Character)) {
      console.warn("Character not attached: not a default character.");
      return;
    }

    character.options.positionLerp = newLerpFactor;
    if (newRotationLerpFactor !== undefined) {
      character.options.rotationLerp = newRotationLerpFactor;
    }

    const crouchRatio = this.options.crouchBodyHeight / this.options.bodyHeight;

    this.options.bodyHeight = character.totalHeight;
    this.options.eyeHeight = character.eyeHeight / character.totalHeight;
    this.options.crouchBodyHeight = character.totalHeight * crouchRatio;

    this.body.aabb.maxY = this.body.aabb.minY + this.options.bodyHeight;

    this._smoothedBodyHeight = this.options.bodyHeight;
    this._crouching = false;
    this.character = character;
  };

  /**
   * Attach a {@link Arm} to this controls instance. This can be seen in 1st person mode.
   *
   * @param arm The {@link Arm} to attach to this controls instance.
   */
  attachArm = (arm: Arm) => {
    this.arm = arm;
    arm.getWorldPosition = (position: Vector3) => {
      position.copy(this.object.position);
      return position;
    };
    arm.emitSwingEvent = () => {
      this.character.playArmSwingAnimation();
      this.packets.push({
        type: "EVENT",
        events: [
          {
            name: "vox-builtin:arm-swing",
            payload: this.ownID,
          },
        ],
      });
    };
  };

  /**
   * Whether if the client is in ghost mode. Ghost mode means client can fly through blocks.
   */
  get ghostMode() {
    return this.body.aabb.width <= 0;
  }

  /**
   * Whether if the client is in fly mode. Fly mode means client can fly but not through blocks.
   */
  get flyMode() {
    return this.body.gravityMultiplier === 0 && !this.ghostMode;
  }

  get isSwimming() {
    return this._swimState === "swimming";
  }

  get isSwimmingIdleStanding() {
    return this._swimState === "idleStanding";
  }

  get isSwimPoseActive() {
    return this._swimState === "swimming";
  }

  restoreSwimming = () => {
    if (this.ghostMode || this.flyMode) return;

    this._swimState = "swimming";
    this._swimRestoreGraceFrames = this.options.swimRestoreGraceFrames;
    this.body.isSwimming = true;
    this.updateSwimAABB();
  };

  get isCrouching() {
    return this._crouching;
  }

  /**
   * The voxel coordinates that the client is at. This is where the bottom of the client's body is located,
   * floored to the voxel coordinate.
   */
  get voxel() {
    const [x, y, z] = this.body.getPosition();

    return ChunkUtils.mapWorldToVoxel([
      x,
      y - this.options.bodyHeight * 0.5,
      z,
    ]);
  }

  /**
   * The 3D world coordinates that the client is at. This is where the bottom of the client's body is located.
   */
  get position() {
    const position = new Vector3(...this.body.getPosition());
    position.y -= this.options.bodyHeight * 0.5;
    return position;
  }

  /**
   * The chunk that the client is situated in.
   */
  get chunk() {
    return ChunkUtils.mapVoxelToChunk(this.voxel, this.world.options.chunkSize);
  }

  /**
   * Move the client's rigid body according to the current movement state.
   */
  private moveRigidBody = () => {
    const { object, state } = this;

    const { sprint, right, left, up, down, front, back } = this.movements;

    const fb = front ? (back ? 0 : 1) : back ? -1 : 0;
    const rl = left ? (right ? 0 : 1) : right ? -1 : 0;

    const vec = new Vector3();

    // get the frontwards-backwards direction vectors
    vec.setFromMatrixColumn(object.matrix, 0);
    vec.crossVectors(object.up, vec);
    const { x: forwardX, z: forwardZ } = vec;

    // get the side-ways vectors
    vec.setFromMatrixColumn(object.matrix, 0);
    const { x: sideX, z: sideZ } = vec;

    const totalX = forwardX + sideX;
    const totalZ = forwardZ + sideZ;

    let angle = Math.atan2(totalX, totalZ);

    if ((fb | rl) === 0) {
      state.running = false;

      if (state.sprinting) {
        this.movements.sprint = false;
        state.sprinting = false;
      }
    } else {
      state.running = true;
      if (fb) {
        if (fb === -1) angle += Math.PI;
        if (rl) {
          angle += (Math.PI / 4) * fb * rl;
        }
      } else {
        angle += (rl * Math.PI) / 2;
      }
      // not sure why add Math.PI / 4, but it was always off by that.
      state.heading = angle + Math.PI / 4;
    }

    // set jump as true, and brain will handle the jumping
    // state.jumping = up ? (down ? false : true) : down ? false : false;
    state.jumping = up;

    // crouch to true, so far used for flying
    state.crouching = down;

    // apply sprint state change
    state.sprinting = this.options.alwaysSprint ? true : sprint;

    // means landed, no more fly
    if (!this.ghostMode) {
      if (this.body.gravityMultiplier === 0 && this.body.atRestY === -1) {
        this.body.gravityMultiplier = 1;
      }
    }

    this.body.isCliffHanging = state.crouching;
  };

  private getGroundFrictionMultiplier = (): number => {
    if (this.body.atRestY >= 0) {
      return 1;
    }

    const { aabb } = this.body;
    const vx = Math.floor(aabb.minX + aabb.width / 2);
    const vz = Math.floor(aabb.minZ + aabb.depth / 2);
    const vy = Math.floor(aabb.minY - 0.001);

    const block = this.world.getBlockAt(vx, vy, vz);
    if (!block) {
      return 1;
    }

    return block.groundFrictionMultiplier > 0
      ? block.groundFrictionMultiplier
      : 1;
  };

  /**
   * Reads `swimSpeedMultiplier` off the fluid block the body is in (at its
   * center, or at its feet when it wades), so a viscous fluid slows it
   * without either side of the engine boundary knowing the other's name for
   * it (this is the same extension point as `getGroundFrictionMultiplier`).
   * 1 is water; under 1 the fluid is thicker, and holds a body back in
   * every way, not only at the swim stroke (`applyFluidThickness`).
   */
  private getSwimSpeedMultiplier = (): number => {
    const { aabb } = this.body;
    const vx = Math.floor(aabb.minX + aabb.width / 2);
    const vz = Math.floor(aabb.minZ + aabb.depth / 2);

    for (const vy of [
      Math.floor(aabb.minY + aabb.height / 2),
      Math.floor(aabb.minY + 0.01),
    ]) {
      const block = this.world.getBlockAt(vx, vy, vz);
      if (block?.isFluid) {
        return block.swimSpeedMultiplier > 0 ? block.swimSpeedMultiplier : 1;
      }
    }

    return 1;
  };

  /**
   * A thick fluid holds a body back everywhere in it: drag grows as the
   * fluid's swim speed shrinks, and it takes a share of the lift, so a
   * swimmer sinks slowly instead of hanging in place. The physics step and
   * `treadFluid` both read these off the body. Water leaves both at 1.
   */
  private applyFluidThickness = () => {
    const multiplier = this.body.inFluid ? this.getSwimSpeedMultiplier() : 1;
    this.body.fluidDragMultiplier = 1 / multiplier;
    this.body.fluidBuoyancyMultiplier =
      1 - (1 - multiplier) * THICK_FLUID_SINK_SHARE;
    return multiplier;
  };

  /**
   * Footing in fluid: water lifts a wading body off its feet (a tenth of the
   * friction, so the current can push it); a thick fluid grips it, and the
   * thicker the fluid the less it slides.
   */
  private fluidFrictionMultiplier = (fluidSpeedMultiplier: number) =>
    this.body.inFluid ? 0.1 + 0.9 * (1 - fluidSpeedMultiplier) : 1;

  private isSubmergedForSwimming = (): boolean => {
    return (
      this.body.gravityMultiplier > 0 &&
      (this._swimRestoreGraceFrames > 0 ||
        (this.body.inFluid &&
          this.body.ratioInFluid >= this.options.swimSubmersionRatio)) &&
      !this.body.onClimbable
    );
  };

  private hasSwimMovementInput = (): boolean => {
    const { front, back, left, right, up, down } = this.movements;
    return front || back || left || right || up || down || this.state.jumping;
  };

  /** Upward speed a held jump key swims at, in fluid. */
  private treadRiseSpeed = () => {
    const { swimSpeed, statusSwimFactor, sprintFactor } = this.options;
    const speed = swimSpeed * this.getSwimSpeedMultiplier() * statusSwimFactor;
    return this.state.sprinting ? speed * sprintFactor : speed;
  };

  /**
   * How far the feet sit below where a body treading fluid comes to rest,
   * standing, eyes `fluidTreadEyeHeight` over the surface (`surface`).
   */
  private treadGap = (surface: number) => {
    const { fluidTreadEyeHeight, bodyHeight, eyeHeight } = this.options;
    return (
      surface +
      fluidTreadEyeHeight -
      bodyHeight * eyeHeight -
      this.body.aabb.minY
    );
  };

  /**
   * A swimmer holding the jump key stands up into treading once it has
   * swum up to where treading holds it, rather than surfacing in the pose.
   */
  private hasSwumUpToTread = (dt: number) => {
    if (!this.state.jumping) return false;
    const surface = this.world.physics.fluidSurfaceOver(
      this.body.aabb,
      this.options.bodyHeight,
    );
    if (surface === null || surface === Infinity) return false;
    return this.treadGap(surface) <= this.treadRiseSpeed() * dt;
  };

  /**
   * Whether the swim hitbox has room over it to grow back to the height the
   * body stands at. The physics sweep cannot see a box the body already
   * overlaps, so standing up into a ceiling would carry it through.
   */
  private hasRoomToStand = () => {
    const { aabb } = this.body;
    const standing = this.state.crouching
      ? this.options.crouchBodyHeight
      : this.options.bodyHeight;
    const grow = standing - aabb.height;
    if (grow <= 0) return true;
    return this.world.physics.isSweepClear(aabb, [0, grow, 0]);
  };

  private updateSwimState = (dt: number): SwimState => {
    // Under a ceiling too low to stand in, the body keeps its swim pose.
    if (this._swimState === "swimming" && !this.hasRoomToStand()) {
      this._swimIdleStartedAt = -1;
      return this._swimState;
    }

    if (
      !this.isSubmergedForSwimming() ||
      this.state.crouching ||
      this.hasSwumUpToTread(dt)
    ) {
      this._swimState = "upright";
      this._swimIdleStartedAt = -1;
      return this._swimState;
    }

    if (this.state.sprinting) {
      this._swimState = "swimming";
      this._swimIdleStartedAt = -1;
      return this._swimState;
    }

    const hasSwimMovementInput =
      this.hasSwimMovementInput() || this.state.running;

    if (this._swimState !== "swimming") {
      if (this._swimState === "idleStanding" && hasSwimMovementInput) {
        this._swimState = "upright";
      }

      this._swimIdleStartedAt = -1;
      return this._swimState;
    }

    if (hasSwimMovementInput) {
      this._swimIdleStartedAt = -1;
      return this._swimState;
    }

    if (this._swimIdleStartedAt < 0) {
      this._swimIdleStartedAt = performance.now();
      return this._swimState;
    }

    const swimIdleDuration = performance.now() - this._swimIdleStartedAt;
    if (swimIdleDuration >= this.options.swimIdleStandDelay) {
      this._swimState = "idleStanding";
      this._swimIdleStartedAt = -1;
    }

    return this._swimState;
  };

  private restoreAxisAlignedAABB = (preserveMinY = false) => {
    const [cx, cy, cz] = this.body.getPosition();
    const { bodyWidth, bodyDepth } = this.options;
    const height = this._crouching
      ? this.options.crouchBodyHeight
      : this.options.bodyHeight;
    const { aabb } = this.body;
    const minY = preserveMinY ? aabb.minY : cy - height / 2;

    aabb.minX = cx - bodyWidth / 2;
    aabb.minY = minY;
    aabb.minZ = cz - bodyDepth / 2;
    aabb.maxX = cx + bodyWidth / 2;
    aabb.maxY = minY + height;
    aabb.maxZ = cz + bodyDepth / 2;
  };

  private updateSwimAABB = (frames = 1) => {
    const swimAABBTarget = this.isSwimPoseActive ? 1 : 0;
    this._swimAABBBlend +=
      (swimAABBTarget - this._swimAABBBlend) *
      (1 - (1 - this.options.swimAABBLerp) ** frames);

    if (this._swimAABBBlend < 0.001) {
      this._swimAABBBlend = 0;
    } else if (this._swimAABBBlend > 0.999) {
      this._swimAABBBlend = 1;
    }

    if (this._swimAABBBlend === 0) {
      if (this._wasSwimming) {
        this.restoreAxisAlignedAABB(true);
      }
      this._wasSwimming = false;
      return;
    }

    this._wasSwimming = true;

    const { bodyWidth, bodyDepth, bodyHeight, swimBodyHeight } = this.options;
    const [cx, , cz] = this.body.getPosition();
    const { aabb } = this.body;
    let height =
      bodyHeight + (swimBodyHeight - bodyHeight) * this._swimAABBBlend;
    const minY = aabb.minY;

    // Growing into a ceiling would leave the top inside it, where the sweep
    // no longer stops the body: grow only as far as the room over it.
    const grow = height - aabb.height;
    if (grow > 0) {
      const hit = this.world.physics.sweepObstruction(aabb, [0, grow, 0]);
      if (hit) {
        height = aabb.height + Math.max(hit.distance - Engine.EPSILON, 0);
        this._swimAABBBlend = Math.min(
          Math.max((bodyHeight - height) / (bodyHeight - swimBodyHeight), 0),
          1,
        );
      }
    }

    aabb.minX = cx - bodyWidth / 2;
    aabb.minY = minY;
    aabb.minZ = cz - bodyDepth / 2;
    aabb.maxX = cx + bodyWidth / 2;
    aabb.maxY = minY + height;
    aabb.maxZ = cz + bodyDepth / 2;

    if (this._swimRestoreGraceFrames > 0) {
      this._swimRestoreGraceFrames -= 1;
    }
  };

  /**
   * The force that closes `gap`, the speed still missing toward a movement
   * target, at `responsiveness` per second over a frame of `dt` seconds:
   * the exact one-frame step of that approach. `responsiveness * gap` is
   * only its short-frame limit; applied as is, it overshoots the target once
   * a frame lasts longer than `1 / responsiveness`, and past twice that the
   * speed swings above and below the target every frame, as far as the
   * movement force allows.
   */
  private approachForce = (gap: number, dt: number) => {
    const { responsiveness } = this.options;
    const { mass } = this.body;
    if (dt <= 0) return responsiveness * gap;
    return (gap * mass * (1 - Math.exp((-responsiveness * dt) / mass))) / dt;
  };

  /**
   * The top of the bank the body presses into, if one stands no higher
   * than `maxTop`, with room to rise `apexAbove` over it and stand on it.
   */
  private bankTopAhead = (maxTop: number, apexAbove: number) => {
    const { aabb, resting } = this.body;
    let lowest: number | null = null;
    for (const axis of [0, 2]) {
      const dir = resting[axis];
      if (dir === 0) continue;
      const top = findLedgeTop(
        this.world.physics,
        aabb,
        axis === 0 ? [dir, 0] : [0, dir],
        maxTop,
        apexAbove,
      );
      if (top !== null && (lowest === null || top < lowest)) lowest = top;
    }
    return lowest;
  };

  /**
   * A held jump key in fluid treads it: the body swims up at its swim speed
   * and stops with its eyes `fluidTreadEyeHeight` over the surface, braking
   * no harder than gravity stops it once the stroke eases off, so it
   * surfaces without leaping clear and never cuts a jump short. With its
   * head out and pressing into a bank it can climb, it is launched instead,
   * on the arc that peaks `fluidExitClearance` over the bank's top.
   *
   * The push is solved for the speed the body should average over this
   * frame, through the gravity, buoyancy and drag the physics step is about
   * to apply, so the body treads the same path at any frame rate; a launch
   * averaged over the frame carries on exactly under the step's integration
   * once the body leaves the fluid.
   */
  private treadFluid = (dt: number) => {
    const {
      fluidPushForce,
      fluidExitClearance,
      fluidExitMaxHeight,
      referenceFrameRate,
    } = this.options;
    const { body } = this;
    const { physics } = this.world;
    const { aabb, mass } = body;
    const lastPush = this._treadPush;
    this._treadPush = 0;
    const gravity = -physics.options.gravity[1] * body.gravityMultiplier;
    if (dt <= 0 || gravity <= 0 || body.onClimbable) return;

    const height = aabb.height;
    const stroke = fluidPushForce * referenceFrameRate;
    const lift = body.fluidBuoyancyMultiplier;
    const uprightBuoyancy =
      (physics.options.fluidDensity *
        aabb.width *
        height *
        aabb.depth *
        gravity *
        lift) /
      mass;
    // Gravity stops a rising upright body at least this hard once the stroke
    // eases off, and the stroke stops a sinking one at least this hard.
    const braking = Math.min(gravity - uprightBuoyancy, stroke - gravity);
    const riseSpeed = this.treadRiseSpeed();

    const brakingDistance = braking > 0 ? riseSpeed ** 2 / (2 * braking) : 0;
    const surface = physics.fluidSurfaceOver(aabb, brakingDistance);
    if (surface === null) return;

    const ratio = Math.min(Math.max((surface - aabb.minY) / height, 0), 1);
    const buoyancy =
      (body.isSwimming ? gravity * lift : uprightBuoyancy) * ratio;
    const fluidDrag =
      (body.fluidDrag >= 0 ? body.fluidDrag : physics.options.fluidDrag) *
      body.fluidDragMultiplier;
    const kept = 1 - (fluidDrag * (1 - (1 - ratio) ** 2) * dt) / mass;
    if (kept <= 0) return;
    const unpushed =
      body.velocity[1] +
      body.impulses[1] / mass +
      (body.forces[1] / mass + buoyancy - gravity) * dt;
    const pushFor = (averageSpeed: number) => averageSpeed / kept - unpushed;

    if (fluidExitClearance > 0 && ratio < 1) {
      const top = this.bankTopAhead(
        surface + fluidExitMaxHeight,
        fluidExitClearance,
      );
      if (top !== null) {
        const rise = Math.max(top + fluidExitClearance - aabb.minY, 0);
        const push = pushFor(
          Math.sqrt(2 * gravity * rise) - (gravity * dt) / 2,
        );
        if (push > 0) body.applyImpulse([0, push * mass, 0]);
        return;
      }
    }

    const below = this.treadGap(surface);
    const speed = Math.min(
      riseSpeed,
      Math.abs(below) / dt,
      braking > 0 ? Math.sqrt(2 * braking * Math.abs(below)) : riseSpeed,
    );
    // Neutrally buoyant in the swim pose, nothing else slows a rising body.
    let push = Math.max(
      pushFor(Math.sign(below) * speed),
      body.isSwimming ? -stroke * dt : 0,
    );
    if (push >= stroke * dt) {
      // The step moves the body at the speed it ends the frame with, so a
      // stroke that strengthens all at once would run the whole climb half
      // a frame early: its first frame averages it with last frame's push.
      push = lastPush < stroke ? ((lastPush + stroke) * dt) / 2 : stroke * dt;
      this._treadPush = stroke;
    } else {
      this._treadPush = push / dt;
    }
    if (push !== 0) body.applyImpulse([0, push * mass, 0]);
  };

  private applySwimmingMovement = (dt: number) => {
    const { swimSpeed, swimForce, sprintFactor, crouchFactor, swimFriction } =
      this.options;

    this._lookDirection.set(0, 0, -1);
    this._lookDirection.applyQuaternion(this.object.quaternion).normalize();

    this._rightDirection.set(1, 0, 0);
    this._rightDirection.applyQuaternion(this.object.quaternion).normalize();

    const { front, back, left, right } = this.movements;
    const fb = front ? (back ? 0 : 1) : back ? -1 : 0;
    const side = right ? (left ? 0 : 1) : left ? -1 : 0;

    this.state.isJumping = false;

    if (this.state.running && (fb !== 0 || side !== 0)) {
      let speed =
        swimSpeed *
        this.getSwimSpeedMultiplier() *
        this.options.statusSwimFactor;
      if (this.state.sprinting) speed *= sprintFactor;
      if (this.state.crouching) speed *= crouchFactor;

      this._swimMoveScratch
        .copy(this._lookDirection)
        .multiplyScalar(fb)
        .addScaledVector(this._rightDirection, side);

      if (this._swimMoveScratch.lengthSq() > 0) {
        this._swimMoveScratch.normalize().multiplyScalar(speed);

        const push = [
          this._swimMoveScratch.x - this.body.velocity[0],
          this._swimMoveScratch.y - this.body.velocity[1],
          this._swimMoveScratch.z - this.body.velocity[2],
        ];
        const pushLen = Math.sqrt(push[0] ** 2 + push[1] ** 2 + push[2] ** 2);

        if (pushLen > 0) {
          push[0] /= pushLen;
          push[1] /= pushLen;
          push[2] /= pushLen;

          let canPush = swimForce;
          const pushAmt = this.approachForce(pushLen, dt);
          if (canPush > pushAmt) canPush = pushAmt;

          this.body.applyForce([
            push[0] * canPush,
            push[1] * canPush,
            push[2] * canPush,
          ]);
        }
      }

      this.body.friction = swimFriction;
    } else {
      this.body.friction = swimFriction * 2;
    }
  };

  /**
   * Whether the body should jump now at a ledge ahead of it. The geometry
   * decision lives in {@link planAutoJump}; this gathers the state the
   * decision needs and applies the input-side gates (moving, not crouching,
   * facing roughly where it travels, grounded with gravity on).
   */
  private shouldAutoJump = (onGround: boolean): boolean => {
    const {
      autoJump,
      autoJumpLookahead,
      autoJumpMinLookahead,
      autoJumpMaxHeight,
      autoJumpFacingDot,
      autoJumpCooldown,
      jumpImpulse,
      stepHeight,
      stepGrazeRatio,
    } = this.options;

    if (!autoJump || !onGround || this._autoJumpCooldownLeft > 0) return false;
    if (!this.state.running || this.state.crouching || this.state.isJumping) {
      return false;
    }
    if (
      this.ghostMode ||
      this.body.gravityMultiplier <= 0 ||
      jumpImpulse <= 0
    ) {
      return false;
    }
    // Wading on a bed counts as the ground; swimming does not.
    if (this.body.onClimbable || this.body.isSwimming) return false;

    // What the jump can actually clear, from the same impulse and gravity
    // the jump itself will use.
    const gravityY = Math.abs(this.world.options.gravity?.[1] ?? 0);
    if (gravityY <= 0) return false;
    const launchSpeed = jumpImpulse / this.body.mass;
    const apex =
      (launchSpeed * launchSpeed) /
      (2 * gravityY * this.body.gravityMultiplier);

    // Travel direction: the body's own motion, or the input heading once
    // the motion is too small to trust (standing against the ledge).
    const [vx, , vz] = this.body.velocity;
    const speed = Math.hypot(vx, vz);
    const lookahead = Math.max(speed * autoJumpLookahead, autoJumpMinLookahead);
    let dx: number;
    let dz: number;
    if (speed * autoJumpLookahead >= autoJumpMinLookahead) {
      dx = vx / speed;
      dz = vz / speed;
    } else {
      dx = Math.sin(this.state.heading);
      dz = Math.cos(this.state.heading);
    }

    // Never hop onto something behind the player.
    this._lookDirection.set(0, 0, -1).applyQuaternion(this.object.quaternion);
    const lookLength = Math.hypot(this._lookDirection.x, this._lookDirection.z);
    if (lookLength > 0) {
      const facing =
        (this._lookDirection.x * dx + this._lookDirection.z * dz) / lookLength;
      if (facing < autoJumpFacingDot) return false;
    }

    const plan = planAutoJump(this.world.physics, this.body.aabb, [dx, dz], {
      lookahead,
      minHeight: stepHeight,
      maxHeight: Math.min(autoJumpMaxHeight, apex),
      apexHeight: apex,
      grazeRatio: stepGrazeRatio,
    });
    if (!plan) return false;

    this._autoJumpCooldownLeft = autoJumpCooldown / 1000;
    return true;
  };

  /**
   * Update the rigid body by the physics engine.
   */
  private updateRigidBody = (dt: number) => {
    const {
      airJumps,
      jumpForce,
      jumpTime,
      jumpImpulse,
      maxSpeed,
      sprintFactor,
      crouchFactor,
      moveForce,
      airMoveMult,
      runningFriction,
      standingFriction,
      flyInertia,
      flyImpulse,
      flyForce,
      flySpeed,
      flyPitchSteering,
      flyDiveSpeedBoost,
      flyClimbSpeedPenalty,
      referenceFrameRate,
    } = this.options;

    // A held key pushes for as long as it is held, not once per frame drawn:
    // per-frame tunables scale by how many reference frames this one lasted.
    const frames = dt * referenceFrameRate;

    const fluidSpeedMultiplier = this.applyFluidThickness();

    if (this.body.gravityMultiplier) {
      const isSwimming = this.updateSwimState(dt) === "swimming";
      this.body.isSwimming = isSwimming;

      // ladder climbing
      if (this.body.onClimbable) {
        const climbSpeed = 4.5;
        const slowDescentSpeed = 2.0;
        const ladderDamping = 0.8;
        const verticalSmoothing = 0.25;

        const pressingIntoLadder =
          this.body.resting[0] !== 0 || this.body.resting[2] !== 0;

        let targetVelocityY: number;
        if (this.state.jumping) {
          targetVelocityY = climbSpeed;
        } else if (pressingIntoLadder && this.body.climbableAbove) {
          targetVelocityY = climbSpeed;
        } else if (this.state.crouching || pressingIntoLadder) {
          targetVelocityY = 0;
        } else {
          targetVelocityY = -slowDescentSpeed;
        }

        const velocityY =
          this.body.velocity[1] +
          (targetVelocityY - this.body.velocity[1]) *
            (1 - (1 - verticalSmoothing) ** frames);
        // A force wakes a resting body and a velocity written onto it does
        // not: asleep on the floor at a ladder's foot, it would never climb.
        if (velocityY !== this.body.velocity[1]) this.body.markActive();
        this.body.velocity[1] = velocityY;

        if (!this.state.running) {
          const damping = ladderDamping ** frames;
          this.body.velocity[0] *= damping;
          this.body.velocity[2] *= damping;
        }
      }

      if (isSwimming) {
        this.applySwimmingMovement(dt);
      } else {
        // jumping
        const onGround = this.body.atRestY < 0;
        const groundFrictionMult = onGround
          ? this.getGroundFrictionMultiplier()
          : 1;
        const canjump = onGround || this.state.jumpCount < airJumps;
        if (onGround) {
          this.state.isJumping = false;
          this.state.jumpCount = 0;
        }

        // a ledge ahead that is too tall to step but low enough to clear
        // presses jump for the player, the same jump they would have made
        this._autoJumpCooldownLeft = Math.max(
          0,
          this._autoJumpCooldownLeft - dt,
        );
        const isAutoJumping =
          !this.state.jumping && this.shouldAutoJump(onGround);

        // process jump input (skip if on climbable - handled above)
        if ((this.state.jumping || isAutoJumping) && !this.body.onClimbable) {
          if (this.state.isJumping && this.state.currentJumpTime > 0) {
            // continue previous jump
            let jf = jumpForce;
            if (this.state.currentJumpTime < dt)
              jf *= this.state.currentJumpTime / dt;
            this.body.applyForce([0, jf, 0]);
            this.state.currentJumpTime -= dt;
          } else if (
            !this.state.isJumping &&
            canjump &&
            // with its head under, a held key swims it up (`treadFluid`)
            (isAutoJumping || !this.body.inFluid || this.body.ratioInFluid < 1)
          ) {
            // start new jump
            this.state.isJumping = true;
            if (!onGround) this.state.jumpCount++;
            this.state.currentJumpTime = jumpTime / 1000;
            this.body.applyImpulse([0, jumpImpulse, 0]);
            // clear downward velocity on airjump
            if (!onGround && this.body.velocity[1] < 0)
              this.body.velocity[1] = 0;
          }
        } else if (!this.body.onClimbable) {
          this.state.isJumping = false;
        }

        // apply movement forces if entity is moving, otherwise just friction
        let m = [0, 0, 0];
        let push = [0, 0, 0];
        if (this.state.running) {
          let speed =
            maxSpeed *
            (this.body.gravityMultiplier === 0
              ? 1
              : this.options.statusSpeedFactor);
          // wading a thick fluid is slow, the deeper the slower
          if (this.body.inFluid && fluidSpeedMultiplier < 1) {
            const depth = Math.min(
              this.body.ratioInFluid / THICK_FLUID_FULL_WADE_RATIO,
              1,
            );
            speed *= 1 - (1 - fluidSpeedMultiplier) * depth;
          }
          // todo: add crouch/sprint modifiers if needed
          if (this.state.sprinting) speed *= sprintFactor;
          if (this.state.crouching && this.body.resting[1] === -1)
            speed *= crouchFactor;
          m[2] = speed;

          // rotate move vector to entity's heading

          m = rotateY(m, [0, 0, 0], this.state.heading);

          // push vector to achieve desired speed & dir
          // following code to adjust 2D velocity to desired amount is patterned on Quake:
          // https://github.com/id-Software/Quake-III-Arena/blob/master/code/game/bg_pmove.c#L275
          push = [
            m[0] - this.body.velocity[0],
            m[1] - this.body.velocity[1],
            m[2] - this.body.velocity[2],
          ];
          push[1] = 0;
          const pushLen = Math.sqrt(push[0] ** 2 + push[1] ** 2 + push[2] ** 2);

          // Guard against a zero-length vector which would result in NaN / Infinity
          if (pushLen > 0) {
            push[0] /= pushLen;
            push[1] /= pushLen;
            push[2] /= pushLen;

            // No need to normalise the Y-component – it is always zero for planar movement

            // pushing force vector
            let canPush = moveForce;
            if (!onGround) canPush *= airMoveMult;

            // apply final force
            const pushAmt = this.approachForce(pushLen, dt);
            if (canPush > pushAmt) canPush = pushAmt;

            push[0] *= canPush;
            push[1] *= canPush;
            push[2] *= canPush;

            this.body.applyForce(push);
          }

          // different friction when not moving
          // idea from Sonic: http://info.sonicretro.org/SPG:Running
          // reduce friction when in fluid to allow water current to push
          const fluidFrictionMult =
            this.fluidFrictionMultiplier(fluidSpeedMultiplier);
          this.body.friction =
            runningFriction * fluidFrictionMult * groundFrictionMult;
        } else {
          const fluidFrictionMult =
            this.fluidFrictionMultiplier(fluidSpeedMultiplier);
          this.body.friction =
            standingFriction * fluidFrictionMult * groundFrictionMult;
        }
      }

      if (this.state.jumping) this.treadFluid(dt);
      else this._treadPush = 0;
    } else {
      this._swimState = "upright";
      this._swimIdleStartedAt = -1;
      this.body.isSwimming = false;
      this.body.velocity[0] -= this.body.velocity[0] * flyInertia * dt;
      this.body.velocity[1] -= this.body.velocity[1] * flyInertia * dt;
      this.body.velocity[2] -= this.body.velocity[2] * flyInertia * dt;

      const thrust = flyImpulse * frames;
      if (this.state.jumping) {
        this.body.applyImpulse([0, thrust, 0]);
      }

      if (this.state.crouching) {
        this.body.applyImpulse([0, -thrust, 0]);
      }

      // apply movement forces if entity is moving, otherwise just friction
      let m = [0, 0, 0];
      let push = [0, 0, 0];
      if (this.state.running) {
        let speed = flySpeed;
        // todo: add crouch/sprint modifiers if needed
        if (this.state.sprinting) speed *= sprintFactor;
        if (this.state.crouching) speed *= crouchFactor;

        // Pitch steering tilts the movement target along the camera pitch,
        // weighted by how much of the input points forward, so a look-down
        // dive trades altitude for speed and a climb bleeds it (elytra-like).
        // Backward input mirrors the tilt, keeping the target on the input
        // direction's side of the horizon.
        let tiltSin = 0;
        if (flyPitchSteering > 0) {
          const { front, back, left, right } = this.movements;
          const fb = front ? (back ? 0 : 1) : back ? -1 : 0;
          const rl = left ? (right ? 0 : 1) : right ? -1 : 0;
          const forwardWeight = fb === 0 ? 0 : fb / Math.hypot(fb, rl);

          if (forwardWeight !== 0) {
            this._lookDirection.set(0, 0, -1);
            this._lookDirection.applyQuaternion(this.object.quaternion);
            const pitch = Math.asin(
              Math.max(-1, Math.min(1, this._lookDirection.y)),
            );
            tiltSin = Math.sin(pitch * flyPitchSteering * forwardWeight);

            const diveness = Math.max(0, -tiltSin);
            const climbness = Math.max(0, tiltSin);
            speed *= Math.max(
              0,
              1 +
                flyDiveSpeedBoost * diveness * diveness -
                flyClimbSpeedPenalty * climbness,
            );
          }
        }

        m[1] = speed * tiltSin;
        m[2] = speed * Math.sqrt(1 - tiltSin * tiltSin);

        // rotate move vector to entity's heading
        m = rotateY(m, [0, 0, 0], this.state.heading);

        // push vector to achieve desired speed & dir
        // following code to adjust 2D velocity to desired amount is patterned on Quake:
        // https://github.com/id-Software/Quake-III-Arena/blob/master/code/game/bg_pmove.c#L275
        push = [
          m[0] - this.body.velocity[0],
          m[1] - this.body.velocity[1],
          m[2] - this.body.velocity[2],
        ];

        // Vertical steering engages with the tilt: level flight keeps the
        // vertical axis fully on the jump/crouch impulses, steep pitches
        // pull the velocity onto the look vector.
        push[1] *= Math.abs(tiltSin);
        const pushLen = Math.sqrt(push[0] ** 2 + push[1] ** 2 + push[2] ** 2);

        // Guard against a zero-length vector which would result in NaN / Infinity
        if (pushLen > 0) {
          push[0] /= pushLen;
          push[1] /= pushLen;
          push[2] /= pushLen;

          // pushing force vector
          let canPush = flyForce;

          // apply final force
          const pushAmt = this.approachForce(pushLen, dt);
          if (canPush > pushAmt) canPush = pushAmt;

          push[0] *= canPush;
          push[1] *= canPush;
          push[2] *= canPush;

          this.body.applyForce(push);
        }

        // different friction when not moving
        // idea from Sonic: http://info.sonicretro.org/SPG:Running
        // reduce friction when in fluid to allow water current to push
        const fluidFrictionMultFly = this.body.inFluid ? 0.1 : 1.0;
        this.body.friction = runningFriction * fluidFrictionMultFly;
      } else {
        const fluidFrictionMultFly = this.body.inFluid ? 0.1 : 1.0;
        this.body.friction = standingFriction * fluidFrictionMultFly;
      }
    }

    this.updateCrouchAABB();
    this.updateSwimAABB(frames);
  };

  /**
   * Re-derive the eye anchor (`newPosition`) from the rigid body as the last
   * physics step left it. Runs at the top of `update`, before the eye lerps
   * toward the anchor, so the pose drawn this frame is one physics step
   * behind the body rather than two.
   */
  private updateEyeAnchor = () => {
    const [x, y, z] = this.body.getPosition();
    const targetHeight = this._crouching
      ? this.options.crouchBodyHeight
      : this.options.bodyHeight;
    if (this._smoothedBodyHeight < 0) {
      this._smoothedBodyHeight = targetHeight;
    } else {
      this._smoothedBodyHeight +=
        (targetHeight - this._smoothedBodyHeight) * 0.25;
    }
    const { eyeHeight, stepEyeClearance } = this.options;
    this.newPosition.set(
      x,
      y + this._smoothedBodyHeight * (eyeHeight - 0.5),
      z,
    );

    // The anchor now stands on any step the body climbed since last frame.
    // Absorbing the rise here, in the same frame, is what keeps the eye from
    // dipping or popping: it holds its height and the spring carries it up
    // (the spring advances right after this, so the climb starts this frame).
    this.stepSmoother.absorbPending(
      this._smoothedBodyHeight * eyeHeight - stepEyeClearance,
    );
  };

  private updateCrouchAABB = () => {
    if (this.ghostMode) {
      this._crouching = false;
      return;
    }

    if (this.body.gravityMultiplier === 0) {
      if (this._crouching) {
        const heightDiff =
          this.options.bodyHeight - this.options.crouchBodyHeight;
        this.body.aabb.maxY += heightDiff;
        this._crouching = false;
      }
      return;
    }

    const wantsCrouch = this.state.crouching;

    if (wantsCrouch && !this._crouching) {
      const heightDiff =
        this.options.bodyHeight - this.options.crouchBodyHeight;
      this.body.aabb.maxY -= heightDiff;
      this._crouching = true;
    } else if (!wantsCrouch && this._crouching) {
      if (this.canUncrouch()) {
        const heightDiff =
          this.options.bodyHeight - this.options.crouchBodyHeight;
        this.body.aabb.maxY += heightDiff;
        this._crouching = false;
      }
    }
  };

  private canUncrouch = (): boolean => {
    const { aabb } = this.body;
    const { bodyHeight } = this.options;
    const currentHeight = aabb.maxY - aabb.minY;
    if (currentHeight >= bodyHeight) return true;

    const newMaxY = aabb.minY + bodyHeight;
    const minVx = Math.floor(aabb.minX + 0.001);
    const maxVx = Math.floor(aabb.maxX - 0.001);
    const minVz = Math.floor(aabb.minZ + 0.001);
    const maxVz = Math.floor(aabb.maxZ - 0.001);
    const startVy = Math.floor(aabb.maxY);
    const endVy = Math.floor(newMaxY - 0.001);

    for (let vy = startVy; vy <= endVy; vy++) {
      for (let vx = minVx; vx <= maxVx; vx++) {
        for (let vz = minVz; vz <= maxVz; vz++) {
          const block = this.world.getBlockAt(vx, vy, vz);
          if (block && !block.isEmpty && !block.isPassable) {
            return false;
          }
        }
      }
    }
    return true;
  };

  /**
   * The mouse move handler. This is active when the pointer is locked.
   */
  private onMouseMove = (event: MouseEvent) => {
    if (this.isLocked === false) return;

    // Skip the first movement back on lock because chrome has a bug where
    // movementX and movementY becomes 60+
    if (this.justUnlocked) {
      this.justUnlocked = false;
      return;
    }

    const movementX = event.movementX || 0;
    const movementY = event.movementY || 0;

    this.euler.setFromQuaternion(this.quaternion);

    this.euler.y -= (movementX * this.options.sensitivity * 0.002) / 100;
    this.euler.x -= (movementY * this.options.sensitivity * 0.002) / 100;

    this.euler.x = Math.max(
      PI_2 - this.options.maxPolarAngle,
      Math.min(PI_2 - this.options.minPolarAngle, this.euler.x),
    );

    this.quaternion.setFromEuler(this.euler);
  };

  /**
   * When the pointer change event is fired, this will be called.
   */
  private onPointerlockChange = () => {
    if (this.domElement.ownerDocument.pointerLockElement === this.domElement) {
      this.onLock();

      if (this.lockCallback) {
        this.lockCallback();
        this.lockCallback = undefined;
      }

      this.isLocked = true;
    } else {
      this.onUnlock();

      if (this.unlockCallback) {
        this.unlockCallback();
        this.unlockCallback = undefined;
      }

      this.isLocked = false;
    }
  };

  private onEscapeKey = (event: KeyboardEvent) => {
    if (event.code !== "Escape" && event.key !== "Escape") return;
    if (event.type === "keydown") {
      this.isEscapeHeld = true;
      return;
    }
    this.isEscapeHeld = false;
    this.flushDeferredLock();
  };

  private onEscapeReset = () => {
    this.isEscapeHeld = false;
  };

  private flushDeferredLock = () => {
    const deferred = this.deferredLock;
    if (!deferred) return;
    this.isEscapeHeld = false;
    this.cancelDeferredLock();
    this.lock(deferred.callback);
  };

  private cancelDeferredLock = () => {
    if (!this.deferredLock) return;
    window.clearTimeout(this.deferredLock.fallback);
    this.deferredLock = null;
  };

  /**
   * This happens when you try to lock the pointer too recently.
   */
  private onPointerlockError = () => {
    console.error("VOXELIZE.RigidControls: Unable to use Pointer Lock API");
  };

  /**
   * Locks the pointer.
   */
  private onDocumentClick = () => {
    if (this.isLocked) return;
    this.lock();
  };

  /**
   * When the pointer is locked, this will be called.
   */
  private onLock = () => {
    this.emit("lock");
  };

  /**
   * When the pointer is unlocked, this will be called.
   */
  private onUnlock = () => {
    this.resetMovements();
    this.emit("unlock");
    this.justUnlocked = true;
  };
}
