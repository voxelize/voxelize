import { AABB } from "@voxelize/aabb";

// massive thanks to https://github.com/andyhall/voxel-physics-engine/blob/master/src/rigidBody.js

class RigidBody {
  public airDrag: number;
  public fluidDrag: number;

  public resting = [0, 0, 0];
  /** @internal Outward XZ normal when both resting signs refer to one plane. */
  public angledContact: [number, number] | null = null;
  public velocity = [0, 0, 0];
  public inFluid = false;
  public ratioInFluid = 0;
  public onClimbable = false;
  public climbableAbove = false;
  public forces = [0, 0, 0];
  public impulses = [0, 0, 0];
  public sleepFrameCount = 10 | 0;
  public isCliffHanging = false;

  public isSwimming = false;

  /**
   * Scales the fluid drag (`fluidDrag`, or the world's) while the body is in
   * fluid, so a thick fluid holds it back harder than water does. 1 leaves
   * the drag as it is.
   */
  public fluidDragMultiplier = 1;

  /**
   * Scales the lift fluid gives the body. Under 1 it sinks slowly even in
   * the swim pose, where the lift otherwise carries its whole weight.
   */
  public fluidBuoyancyMultiplier = 1;

  /**
   * Along-face to into-face motion ratio above which a blocked contact is
   * grazing and slides along the obstruction instead of auto-stepping.
   * `0` disables the check. See `BodyOptions.stepGrazeRatio`.
   */
  public stepGrazeRatio = 0;

  /**
   * Optional velocity limit for this body. Called once per active step
   * after forces, impulses, friction and drag, before the collision sweep.
   * `dt` is the step duration in seconds and can be zero. Change only
   * `body.velocity` in place. The sweep resolves the resulting movement
   * against solids as usual. Clear the hook to restore free movement.
   *
   * @example
   * ```ts
   * // Limit forward motion to two blocks even after a long pause.
   * body.constrainVelocity = ({ velocity }, dt) => {
   *   if (velocity[2] * dt > 2) velocity[2] = 2 / dt;
   * };
   * ```
   */
  public constrainVelocity?: (body: RigidBody, dt: number) => void;

  constructor(
    public aabb: AABB,
    public mass: number,
    public friction: number,
    public restitution: number,
    public gravityMultiplier: number,
    public stepHeight: number,
    public onStep?: (newAABB: AABB, resting: number[]) => void,
    public onCollide?: (impacts?: number[]) => void,
  ) {
    this.airDrag = -1;
    this.fluidDrag = -1;
  }

  setPosition = (p: number[]) => {
    this.aabb.setPosition([
      p[0] - this.aabb.width / 2,
      p[1] - this.aabb.height / 2,
      p[2] - this.aabb.depth / 2,
    ]);

    this.markActive();
  };

  getPosition = () => {
    return [
      this.aabb.minX + this.aabb.width / 2,
      this.aabb.minY + this.aabb.height / 2,
      this.aabb.minZ + this.aabb.depth / 2,
    ];
  };

  applyForce = (f: number[]) => {
    this.forces[0] += f[0];
    this.forces[1] += f[1];
    this.forces[2] += f[2];
    this.markActive();
  };

  applyImpulse = (i: number[]) => {
    this.impulses[0] += i[0];
    this.impulses[1] += i[1];
    this.impulses[2] += i[2];
    this.markActive();
  };

  markActive = () => {
    this.sleepFrameCount = 10 | 0;
  };

  get atRestX() {
    return this.resting[0];
  }

  get atRestY() {
    return this.resting[1];
  }

  get atRestZ() {
    return this.resting[2];
  }
}

export { RigidBody };
