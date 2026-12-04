import {
  abs,
  cameraPosition,
  clamp,
  floor,
  max,
  min,
  mix,
  modelWorldMatrixInverse,
  mx_noise_float,
  positionLocal,
  pow,
  screenUV,
  texture,
  uniform,
  vec2,
  vec3,
  vec4,
} from "three/tsl";
import {
  BackSide,
  Box3,
  BoxGeometry,
  Color,
  type ColorRepresentation,
  DepthTexture,
  FloatType,
  Frustum,
  Matrix4,
  Mesh,
  MeshBasicNodeMaterial,
  PerspectiveCamera,
  Plane,
  RenderTarget,
  SRGBColorSpace,
  Vector2,
  Vector3,
  Vector4,
  WebGPUCoordinateSystem,
  type Renderer,
} from "three/webgpu";

import { frameNow } from "../../libs/frame-clock";
import type { Coords3 } from "../../types";
import type { World } from "../world";
import { exemptFromLightCones } from "../world/light-cones";
import type { FloatNode, Vec2Node, Vec4Node } from "../world/shading/types";

import { frameMatrix, sideOf, throughMatrix, type Portal } from "./frame";

/**
 * How deep the opening reaches past its frame's plane, on the side away
 * from the eye. The opening is a box open on that plane, drawn from the
 * inside: whatever the eye sees through the frame lands on it, right up to
 * the frame's edges from any angle. An eye about to cross is closer to the
 * frame than its camera's near plane; this deep, the box's far faces stay
 * beyond that plane (0.1 at a 90 degree field of view reaches about 0.21
 * into the corners) until the eye is through.
 */
const OPENING_DEPTH = 0.3;

/** Stands the opening on the other side of its frame's plane. */
const turnedAround = new Matrix4().makeRotationY(Math.PI);

/**
 * Where the eye's line through each fragment of the opening meets the
 * frame's plane, in the frame's unit square: inside it within 0.5 of the
 * centre on both axes.
 */
const onFramePlane = (): Vec2Node => {
  const eye = modelWorldMatrixInverse.mul(vec4(cameraPosition, 1)).xyz;
  return mix(eye, positionLocal, eye.z.div(eye.z.sub(positionLocal.z))).xy;
};

/**
 * A thin film stretched across the opening: a swirl drifting over the
 * frame, brightest at its rim, laid over the far world so the window reads
 * as a surface to step through rather than a hole.
 */
export type PortalFilm = {
  /** Its colour. The swirl runs from a dark shade of it to a pale one. */
  color: ColorRepresentation;
  /** How much of the far world it hides where it is thickest: 0 is clear, 1 opaque. */
  opacity: number;
  /** Its pixels per block, as the blocks' textures are drawn. */
  texelsPerBlock: number;
};

/** A violet film at the blocks' usual 16 texels per block. */
export const DEFAULT_PORTAL_FILM: PortalFilm = {
  color: "#8a3cff",
  opacity: 0.55,
  texelsPerBlock: 16,
};

/** How far in from the frame's edges, in blocks, the rim brightens the film. */
const FILM_RIM = 0.4;

/**
 * The far world's colour seen through `film`. The opening's faces lie past
 * the frame, so the film is drawn at `onPlane` ({@link onFramePlane}): it
 * stays flat on the frame from any angle. `size` is the frame's width and
 * height in blocks.
 */
const filmOver = (
  far: Vec4Node,
  film: PortalFilm,
  onPlane: Vec2Node,
  size: Vec2Node,
  seconds: FloatNode,
): Vec4Node => {
  const texel = floor(onPlane.mul(size).mul(film.texelsPerBlock))
    .add(0.5)
    .div(film.texelsPerBlock);

  const t = seconds.mul(0.35);
  const drift = texel.mul(0.6).add(vec2(0, t));
  const warp = vec2(
    mx_noise_float(vec3(drift, t)),
    mx_noise_float(vec3(drift.add(19.7), t)),
  );
  const streaks = pow(
    abs(mx_noise_float(vec3(texel.add(warp.mul(1.4)), t.mul(1.6)))).oneMinus(),
    4,
  );
  const edge = vec2(0.5).sub(abs(onPlane)).mul(size);
  const rim = clamp(min(edge.x, edge.y).div(FILM_RIM), 0, 1).oneMinus();
  const glow = max(streaks, rim.mul(rim));

  const color = uniform(new Color(film.color));
  const shade = mix(color.mul(0.5), mix(color.mul(1.5), vec3(1), 0.3), glow);
  const amount = mix(0.6, 1, glow).mul(film.opacity);
  return vec4(mix(far.rgb, shade, amount), 1);
};

/**
 * `camera` carried through a portal by its `through` matrix
 * ({@link throughMatrix}), into `out`: where it would be on the other side,
 * seeing the same way.
 */
export function carryCamera(
  camera: PerspectiveCamera,
  through: Matrix4,
  out: PerspectiveCamera,
) {
  out.copy(camera, false);
  out.matrixWorld.multiplyMatrices(through, camera.matrixWorld);
  out.matrixWorld.decompose(out.position, out.quaternion, out.scale);
  out.matrixWorldInverse.copy(out.matrixWorld).invert();
  out.projectionMatrix.copy(camera.projectionMatrix);
  out.projectionMatrixInverse.copy(camera.projectionMatrixInverse);
  out.coordinateSystem = camera.coordinateSystem;
  return out;
}

const viewFrustum = new Frustum();
const viewProjection = new Matrix4();
const eye = new Vector3();
const farPlane = new Plane();
const farNormal = new Vector3();
const farCenter = new Vector3();
const clipPlane = new Vector4();
const q = new Vector4();
const drawingSize = new Vector2();

/**
 * One portal's window: the opening drawn in the near world, showing the far
 * world from where the camera would see it through the frame, from either
 * side. Each frame it places a camera in the far world (the real one
 * carried through the portal, its near plane laid on the far frame so
 * nothing between the two shows), draws the far world into a target a
 * fraction of the screen's size, and paints the opening with that target in
 * screen space.
 */
export class PortalView {
  /** The opening, a box standing in the near world's scene. */
  readonly opening: Mesh;

  /** The far world's camera this frame. */
  readonly camera = new PerspectiveCamera();

  /** Where the far world is drawn. */
  readonly target: RenderTarget;

  private portal: Portal | null = null;

  private readonly through = new Matrix4();
  /** The opening as seen from in front of its frame: reaching behind it. */
  private readonly placement = new Matrix4();
  /** Everything the opening covers, standing on either side of its frame. */
  private readonly bounds = new Box3();

  private readonly frameSize = uniform(new Vector2(1, 1));
  private readonly seconds = uniform(0);

  /**
   * @param resolutionScale The far world's drawing size, as a fraction of the screen's.
   * @param film The film across the opening, or null for a clear window.
   */
  constructor(
    private readonly resolutionScale: number,
    film: PortalFilm | null = DEFAULT_PORTAL_FILM,
  ) {
    const depthTexture = new DepthTexture(1, 1);
    depthTexture.type = FloatType;
    this.target = new RenderTarget(1, 1, {
      colorSpace: SRGBColorSpace,
      depthBuffer: true,
      depthTexture,
      generateMipmaps: false,
    });
    this.target.texture.name = "PortalView.far";

    const material = new MeshBasicNodeMaterial();
    material.name = "PortalView.opening";
    const far = texture(this.target.texture, screenUV);
    const onPlane = onFramePlane();
    material.colorNode = film
      ? filmOver(far, film, onPlane, this.frameSize, this.seconds)
      : far;
    // The box reaches past the frame's plane, where the frame's own blocks
    // may not cover it: what the eye sees of it outside the opening is
    // dropped.
    material.maskNode = max(abs(onPlane.x), abs(onPlane.y)).lessThanEqual(0.5);
    material.toneMapped = false;
    material.fog = false;
    material.side = BackSide;
    // The opening's faces lie on block faces (its floor on the ground under
    // the frame); where they meet the world past the frame, it must win.
    material.polygonOffset = true;
    material.polygonOffsetFactor = -1;
    material.polygonOffsetUnits = -1;
    this.opening = new Mesh(
      new BoxGeometry(1, 1, 1).translate(0, 0, -0.5),
      material,
    );
    this.opening.name = "PortalView.opening";
    this.opening.matrixAutoUpdate = false;
    this.opening.visible = false;
    exemptFromLightCones(
      this.opening,
      "a window onto another world, drawn as it is lit there",
    );
  }

  /** The portal this view looks through; null hides the opening. */
  setPortal(portal: Portal | null) {
    this.portal = portal;
    this.opening.visible = false;
    if (!portal) return;
    const { frame, targetFrame } = portal;
    throughMatrix(frame, targetFrame, this.through);
    this.frameSize.value.set(frame.width, frame.height);
    frameMatrix(frame, this.placement).multiply(
      new Matrix4().makeScale(frame.width, frame.height, OPENING_DEPTH),
    );
    this.opening.matrix.copy(this.placement);
    this.opening.matrixWorldNeedsUpdate = true;
    this.bounds
      .set(new Vector3(-0.5, -0.5, -1), new Vector3(0.5, 0.5, 1))
      .applyMatrix4(this.placement);
  }

  /** Whether `camera` can see the opening, from either side of the frame. */
  isSeenFrom(camera: PerspectiveCamera): boolean {
    if (!this.portal) return false;
    viewProjection.multiplyMatrices(
      camera.projectionMatrix,
      camera.matrixWorldInverse,
    );
    viewFrustum.setFromProjectionMatrix(
      viewProjection,
      camera.coordinateSystem,
    );
    return viewFrustum.intersectsBox(this.bounds);
  }

  /**
   * Places {@link camera} where `camera` would be on the far side, and
   * stands the opening on the side of the frame away from `camera`. The far
   * camera's near plane lies on the far frame (Lengyel's oblique clip, as
   * three's `ReflectorNode` does it), so what stands between it and its
   * frame does not show: looking into the front of the frame shows what is
   * in front of the far one, and into its back what is behind it.
   */
  placeCamera(camera: PerspectiveCamera, renderer: Renderer) {
    const { portal } = this;
    if (!portal) return;
    const far = carryCamera(camera, this.through, this.camera);

    camera.getWorldPosition(eye);
    const side = sideOf(portal.frame, eye.toArray() as Coords3);
    this.opening.matrix.copy(this.placement);
    if (side === "back") this.opening.matrix.multiply(turnedAround);
    this.opening.updateMatrixWorld(true);
    if (!side) return;

    const { targetFrame } = portal;
    farNormal.fromArray(targetFrame.normal);
    if (side === "back") farNormal.negate();
    farCenter.fromArray(targetFrame.center);
    farPlane.setFromNormalAndCoplanarPoint(farNormal, farCenter);
    farPlane.applyMatrix4(far.matrixWorldInverse);
    clipPlane.set(
      farPlane.normal.x,
      farPlane.normal.y,
      farPlane.normal.z,
      farPlane.constant,
    );

    const e = far.projectionMatrix.elements;
    q.x = (Math.sign(clipPlane.x) + e[8]) / e[0];
    q.y = (Math.sign(clipPlane.y) + e[9]) / e[5];
    q.z = -1;
    q.w = (1 + e[10]) / e[14];
    clipPlane.multiplyScalar(1 / clipPlane.dot(q));
    e[2] = clipPlane.x;
    e[6] = clipPlane.y;
    e[10] =
      renderer.coordinateSystem === WebGPUCoordinateSystem
        ? clipPlane.z
        : clipPlane.z + 1;
    e[14] = clipPlane.w;
    far.projectionMatrixInverse.copy(far.projectionMatrix).invert();
  }

  /**
   * Draws `far` into {@link target} from `camera` ({@link camera} placed by
   * {@link placeCamera} unless given), leaving the renderer's target,
   * outputs, clearing and sort as they were.
   */
  render(
    renderer: Renderer,
    far: World,
    camera: PerspectiveCamera = this.camera,
  ) {
    renderer.getDrawingBufferSize(drawingSize);
    const width = Math.max(1, Math.round(drawingSize.x * this.resolutionScale));
    const height = Math.max(
      1,
      Math.round(drawingSize.y * this.resolutionScale),
    );
    if (this.target.width !== width || this.target.height !== height) {
      this.target.setSize(width, height);
    }

    const sorting = renderer as unknown as { _transparentSort: unknown };
    const previous = {
      target: renderer.getRenderTarget(),
      mrt: renderer.getMRT(),
      autoClear: renderer.autoClear,
      transparentSort: sorting._transparentSort,
    };
    this.seconds.value = frameNow() / 1000;
    this.opening.visible = false;
    renderer.setMRT(null);
    renderer.autoClear = true;
    try {
      far.renderFrame(renderer, camera, this.target);
    } finally {
      renderer.setRenderTarget(previous.target);
      renderer.setMRT(previous.mrt);
      renderer.autoClear = previous.autoClear;
      renderer.setTransparentSort(previous.transparentSort as never);
      this.opening.visible = true;
    }
  }

  /** Hides the opening for a frame it is not drawn in. */
  hide() {
    this.opening.visible = false;
  }

  dispose() {
    this.opening.removeFromParent();
    this.opening.geometry.dispose();
    (this.opening.material as MeshBasicNodeMaterial).dispose();
    this.target.depthTexture?.dispose();
    this.target.dispose();
  }
}
