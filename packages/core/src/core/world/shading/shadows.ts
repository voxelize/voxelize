import {
  abs,
  clamp,
  dFdx,
  dFdy,
  dot,
  float,
  floor,
  Fn,
  fract,
  int,
  ivec2,
  If,
  length,
  Loop,
  mat3,
  max,
  min,
  mix,
  select,
  smoothstep,
  vec2,
  vec3,
  vec4,
} from "three/tsl";
import type { Node } from "three/webgpu";

import type { ShaderLightingUniforms, TextureInput } from "./chunk-uniforms";
import { clipDepthTo01, ndcToTargetUv } from "./conventions";
import { greedyFaceUv } from "./face-uv";
import { glassTransmittance } from "./glass";
import {
  LATTICE_BEHIND_BLOCKS,
  LATTICE_FADE_TEXELS_PER_PIXEL,
  LATTICE_HOLE_ALPHA,
  LATTICE_LUMA,
  LATTICE_PLANE_STRIDE,
} from "./translucent-lattice";
import type {
  FloatNode,
  Mat4Node,
  UVec2Node,
  Vec2Node,
  Vec3Node,
  Vec4Node,
} from "./types";

/**
 * `Loop` with a named counter (three passes it to the body under its name,
 * so nested loops keep apart); r187's typings omit `name`.
 */
const namedLoop = Loop as unknown as <N extends string>(
  params: {
    start: Node<"int">;
    end: Node<"int">;
    type: "int";
    condition: "<" | "<=";
    name: N;
  },
  body: (inputs: Record<N, Node<"int">>) => void,
) => void;

const RECEIVER_PLANE_EPSILON = 0.000001;
/** Width of the fade at each cascade's map edge, in map uv. */
const EDGE_FADE = 0.08;
/** Share of each split over which a cascade hands over to the next. */
const CASCADE_BLEND = 0.1;

type CascadeCoord = {
  /** Map uv (xy) and receiver depth (z), both 0..1. */
  coord: Vec3Node;
  /** Receiver-plane depth slope per unit of map uv. */
  plane: Vec2Node;
};

/**
 * A fragment's position in one cascade's map, and how its depth changes
 * across the map's texels. Derivatives are taken here, at the top of the
 * fragment, in uniform control flow: the cascades are picked per fragment.
 */
function cascadeCoord(
  shadowMatrix: Mat4Node,
  worldPosition: Vec3Node,
  normal: Vec3Node,
  normalBias: FloatNode,
): CascadeCoord {
  const offset = worldPosition.add(normal.mul(normalBias));
  const clip = shadowMatrix.mul(vec4(offset, 1));
  const ndc = clip.xyz.div(clip.w);
  const coord = vec3(ndcToTargetUv(ndc.xy), clipDepthTo01(ndc.z)).toVar();
  const dx = dFdx(coord);
  const dy = dFdy(coord);
  const determinant = dx.x.mul(dy.y).sub(dx.y.mul(dy.x));
  const plane = select(
    abs(determinant).lessThan(RECEIVER_PLANE_EPSILON),
    vec2(0),
    vec2(
      dy.y.mul(dx.z).sub(dx.y.mul(dy.z)),
      dx.x.mul(dy.z).sub(dy.x.mul(dx.z)),
    ).div(determinant),
  ).toVar();
  return { coord, plane };
}

const edgeFade = (coord: Vec3Node): FloatNode =>
  smoothstep(0, EDGE_FADE, coord.x)
    .mul(smoothstep(0, EDGE_FADE, coord.x.oneMinus()))
    .mul(smoothstep(0, EDGE_FADE, coord.y))
    .mul(smoothstep(0, EDGE_FADE, coord.y.oneMinus()));

const isOutside = (coord: Vec3Node) =>
  coord.x
    .lessThan(0)
    .or(coord.x.greaterThan(1))
    .or(coord.y.lessThan(0))
    .or(coord.y.greaterThan(1))
    .or(coord.z.lessThan(0))
    .or(coord.z.greaterThan(1));

/**
 * One cascade's visibility at a fragment: 1 lit, 0 in shadow. `soft` takes
 * a 5x5 tent-weighted PCF; otherwise the 5-tap cross, for surfaces whose
 * own motion (waves) or layering (panes, leaves) would swallow the
 * difference. Each tap compares the receiver's depth carried along its
 * plane to the tap, so a slope does not self-shadow across the kernel.
 */
function sampleCascade(
  map: TextureInput,
  { coord, plane }: CascadeCoord,
  bias: FloatNode,
  soft: boolean,
): FloatNode {
  const texel = vec2(1).div(vec2(map.size(int(0)) as unknown as UVec2Node));
  const tapAt = (step: Vec2Node): FloatNode => {
    const offset = texel.mul(step);
    const receiver = coord.z.add(dot(plane, offset));
    const depth = map.sample(coord.xy.add(offset)).r;
    return select(receiver.sub(bias).greaterThan(depth), 0, 1);
  };
  const tap = (x: number, y: number) => tapAt(vec2(x, y));
  let shadow: FloatNode;
  if (soft) {
    // A loop, not 25 copies of the tap: the GPU compiler unrolls it, and the
    // shader stays small enough to build and compile quickly. Tent weights
    // (3 - |x|)(3 - |y|) sum to 81 over the 5x5.
    const sum = float(0).toVar();
    namedLoop(
      {
        start: int(-2),
        end: int(2),
        type: "int",
        condition: "<=",
        name: "pcfX",
      },
      ({ pcfX }) => {
        namedLoop(
          {
            start: int(-2),
            end: int(2),
            type: "int",
            condition: "<=",
            name: "pcfY",
          },
          ({ pcfY }) => {
            const weight = float(
              int(3)
                .sub(abs(pcfX))
                .mul(int(3).sub(abs(pcfY))),
            );
            sum.addAssign(tapAt(vec2(float(pcfX), float(pcfY))).mul(weight));
          },
        );
      },
    );
    shadow = sum.div(81);
  } else {
    shadow = tap(0, 0)
      .add(tap(-1, -1))
      .add(tap(1, -1))
      .add(tap(-1, 1))
      .add(tap(1, 1))
      .div(5);
  }
  return select(isOutside(coord), 1, mix(1, shadow, edgeFade(coord)));
}

export type SunShadowOptions = {
  /**
   * The 5-tap cross in the near cascades too, for surfaces whose own
   * motion or layering swallows soft shadow detail (water, panes, leaves).
   */
  isFast: boolean;
};

/**
 * The sun's cascaded shadow over one world's uniforms. `visibility` is 1
 * where the sun reaches the fragment and 0 under a caster, faded by
 * `shadowStrength`, with the cascades blended over the last tenth of each
 * split and the far one fading out to lit.
 */
export function sunShadow(u: ShaderLightingUniforms) {
  return ({
    worldPosition,
    normal,
    viewDepth,
    sunExposure,
    ndotl,
    options,
  }: {
    worldPosition: Vec3Node;
    normal: Vec3Node;
    viewDepth: FloatNode;
    /** The voxel's sunlight, 0..1: an unlit cave takes the shadow outright. */
    sunExposure: FloatNode;
    /** The shading light's incidence (a cross plant passes its fixed 0.5). */
    ndotl: FloatNode;
    options: SunShadowOptions;
  }): FloatNode => {
    const cascades = [
      cascadeCoord(u.shadowMatrix0, worldPosition, normal, u.shadowNormalBias),
      cascadeCoord(u.shadowMatrix1, worldPosition, normal, u.shadowNormalBias),
      cascadeCoord(u.shadowMatrix2, worldPosition, normal, u.shadowNormalBias),
    ];
    return Fn(() => {
      const unlit = mix(1, 0, u.shadowStrength);
      const visibility = float(1).toVar();
      If(ndotl.lessThanEqual(0), () => {
        visibility.assign(unlit);
      })
        .ElseIf(u.shadowStrength.lessThan(0.01), () => {
          visibility.assign(1);
        })
        .ElseIf(sunExposure.lessThan(0.05), () => {
          visibility.assign(unlit);
        })
        .Else(() => {
          const slopeBias = max(
            u.shadowSlopeBiasScale.mul(ndotl.oneMinus()),
            u.shadowSlopeBiasMin,
          );
          const topFace = smoothstep(0.5, 0.95, normal.y);
          const sideFace = smoothstep(
            0.5,
            0.95,
            max(abs(normal.x), abs(normal.z)),
          );
          const receiverScale = mix(
            mix(1, u.shadowSideFaceBiasScale, sideFace),
            u.shadowTopFaceBiasScale,
            topFace,
          );
          const bias = (scale: number) =>
            u.shadowBias.add(slopeBias.mul(scale)).mul(receiverScale);
          const soft = !options.isFast;
          const cascade = (index: number, scale: number, isSoft: boolean) =>
            sampleCascade(
              [u.shadowMap0, u.shadowMap1, u.shadowMap2][index],
              cascades[index],
              bias(scale),
              isSoft,
            );
          // Each band hands over to the next over its last tenth.
          const handover = (split: FloatNode) => {
            const start = split.mul(1 - CASCADE_BLEND);
            return viewDepth.sub(start).div(split.sub(start)).max(0);
          };

          If(viewDepth.lessThan(u.cascadeSplit0), () => {
            const t = handover(u.cascadeSplit0);
            const shadow0 = cascade(0, 1, soft).toVar();
            If(t.greaterThan(0), () => {
              shadow0.assign(mix(shadow0, cascade(1, 1.5, soft), t));
            });
            visibility.assign(mix(1, shadow0, u.shadowStrength));
          })
            .ElseIf(viewDepth.lessThan(u.cascadeSplit1), () => {
              const t = handover(u.cascadeSplit1);
              const shadow1 = cascade(1, 1.5, soft).toVar();
              If(t.greaterThan(0), () => {
                shadow1.assign(mix(shadow1, cascade(2, 2, false), t));
              });
              visibility.assign(mix(1, shadow1, u.shadowStrength));
            })
            .ElseIf(viewDepth.lessThan(u.cascadeSplit2), () => {
              const t = handover(u.cascadeSplit2);
              const shadow2 = mix(cascade(2, 2, false), 1, t);
              visibility.assign(mix(1, shadow2, u.shadowStrength));
            });
        });
      return visibility;
    })() as FloatNode;
  };
}

/**
 * How far behind a translucent caster (in each near cascade's depth) a
 * receiver must lie to take its tint: the layer keeps depth in half float,
 * a few times coarser than the depth map, so its bias is its own.
 */
export const TRANSLUCENT_BIAS = [0.0015, 0.0025] as const;

/** A tap's offset in the translucent layer, in its texels (a 2x2 box). */
const TRANSLUCENT_TAPS: readonly [number, number][] = [
  [-0.5, -0.5],
  [0.5, -0.5],
  [-0.5, 0.5],
  [0.5, 0.5],
];

/**
 * What a receiver needs to take a see-through face's own texel from the
 * layer's lattice half (`translucent-lattice.ts`).
 */
export type SunLatticeInputs = {
  /** The receiver's block atlas (its own map: the world's shared atlas). */
  atlas: { sample(uv: Vec2Node): { level(level: FloatNode): Vec4Node } } & {
    size(level: Node<"int">): Node;
  };
  /** The atlas's cells a side (`ChunkUniforms.atlasSize`). */
  atlasCells: FloatNode;
  /** 1 when the receiver's map is that atlas, else 0 (it keeps the mean). */
  isOn: FloatNode;
  /**
   * How the fragment's world position moves per screen pixel, along x and
   * y: taken in uniform control flow (derivatives), for the fade into the
   * face's mean where its texels shrink below two pixels.
   */
  footprintX: Vec3Node;
  footprintY: Vec3Node;
};

/** The lattice half's candidate texels round a receiver: its 2x2 footprint. */
const LATTICE_TAPS: readonly [number, number][] = [
  [0, 0],
  [1, 0],
  [0, 1],
  [1, 1],
];

/**
 * The share of the sun's light (rgb) that reaches a fragment through the
 * see-through casters between it and the sun: a stained pane's hue, a frame
 * line's grey, 1 where nothing translucent stands in the way. Read from the
 * near cascades' translucent layer (`CSMRenderer.setTranslucentCasters`:
 * one texture, the cascades side by side, rgb the light let through and a
 * the caster's depth), a 2x2 box so a pane's edge is not a stair of texels.
 * Past the near cascades, and while `translucentShadowStrength` is 0, it is
 * 1 and reads nothing. Opaque casters are `sunShadow`'s: the two multiply.
 *
 * The light half holds each face's mean (no pattern finer than a face: a
 * lattice cast texel by texel into it aliased, and crawled as every redraw
 * re-sampled it). With `lattice` and the layer's lattice half, a receiver
 * in a face's light then takes that face's own texel: it crosses its sun
 * ray with the nearest see-through face's plane (from the half's texels
 * round it, the one whose block holds the crossing) and reads the texel the
 * face draws there from the atlas, at the texture's own resolution. The
 * lattice is as sharp as the texture and lies where the face's texels cast
 * it whatever the layer's texels, so a redraw for the same sun leaves it
 * exactly where it was. It scales the light by the texel's luminance over
 * the face's mean, fading into the mean where the face's texels shrink
 * below two screen pixels.
 */
export function sunTransmittance(u: ShaderLightingUniforms) {
  return ({
    worldPosition,
    normal,
    viewDepth,
    lattice,
  }: {
    worldPosition: Vec3Node;
    normal: Vec3Node;
    viewDepth: FloatNode;
    lattice?: SunLatticeInputs;
  }): Vec3Node =>
    Fn(() => {
      const tint = vec3(1).toVar("sunTransmittance");
      If(u.translucentShadowStrength.greaterThan(0.001), () => {
        const atlas = u.translucentShadowAtlas;
        const through = (matrix: Mat4Node, layer: 0 | 1, bias: FloatNode) => {
          const offset = worldPosition.add(normal.mul(u.shadowNormalBias));
          const clip = matrix.mul(vec4(offset, 1));
          const ndc = clip.xyz.div(clip.w);
          const uv = ndcToTargetUv(ndc.xy);
          const depth = clipDepthTo01(ndc.z);
          const size = vec2(atlas.size(int(0)) as unknown as UVec2Node);
          const layers = u.translucentShadowLayers;
          // One cascade's texel, in the cascade's own uv.
          const texel = vec2(layers, 1).div(size);
          const sum = vec3(0).toVar();
          for (const [x, y] of TRANSLUCENT_TAPS) {
            const at = clamp(
              uv.add(texel.mul(vec2(x, y))),
              texel,
              vec2(1).sub(texel),
            );
            const atlasUv = vec2(at.x.add(layer).div(layers), at.y);
            // Level 0, explicitly: these reads sit in branches on the
            // fragment (its cascade, whether it is lit), where an implicit
            // derivative is not allowed.
            const caster = atlas.sample(atlasUv).level(float(0));
            const isBehind = depth.sub(bias).greaterThan(caster.a);
            sum.addAssign(select(isBehind, caster.rgb, vec3(1)));
          }
          const inside = uv.x
            .greaterThanEqual(0)
            .and(uv.x.lessThanEqual(1))
            .and(uv.y.greaterThanEqual(0))
            .and(uv.y.lessThanEqual(1));
          const light = select(
            inside,
            sum.div(TRANSLUCENT_TAPS.length),
            vec3(1),
          ).toVar();
          if (lattice) {
            const isTinted = inside.and(
              min(light.x, min(light.y, light.z)).lessThan(0.9999),
            );
            If(
              isTinted
                .and(u.translucentLatticeOn.greaterThan(0.5))
                .and(lattice.isOn.greaterThan(0.5)),
              () => {
                light.assign(
                  clamp(
                    light.mul(
                      latticeFactor(u, lattice, offset, uv, size.y, layer),
                    ),
                    0,
                    1,
                  ),
                );
              },
            );
          }
          return light;
        };
        If(viewDepth.lessThan(u.cascadeSplit0), () => {
          tint.assign(through(u.shadowMatrix0, 0, float(TRANSLUCENT_BIAS[0])));
        }).ElseIf(viewDepth.lessThan(u.cascadeSplit1), () => {
          tint.assign(through(u.shadowMatrix1, 1, float(TRANSLUCENT_BIAS[1])));
        });
        tint.assign(mix(vec3(1), tint, u.translucentShadowStrength));
      });
      return tint;
    })() as unknown as Vec3Node;
}

/**
 * One candidate for a sun ray crossing. Columns carry the crossing, face
 * normal and (score, atlas row, unused). An explicit layout lets three
 * build this function once across the four taps, both cascades and all
 * receiver programs. Keep every world input and the texture load outside.
 */
const latticeTap = /*@__PURE__*/ Fn(
  ([face, texelAt, position, uv, at, rows, origin, sunward, axisU, axisV]: [
    Vec4Node,
    Vec2Node,
    Vec3Node,
    Vec2Node,
    Vec2Node,
    FloatNode,
    Vec3Node,
    Vec3Node,
    Vec3Node,
    Vec3Node,
  ]) => {
    const packed = floor(face.z.add(0.5));
    const code = floor(packed.div(LATTICE_PLANE_STRIDE));
    const row = packed.sub(code.mul(LATTICE_PLANE_STRIDE));
    const axisIndex = floor(code.sub(1).mul(0.5));
    const sign = float(1).sub(code.sub(1).sub(axisIndex.mul(2)).mul(2));
    const mask = vec3(
      select(axisIndex.lessThan(0.5), 1, 0),
      select(axisIndex.greaterThan(0.5).and(axisIndex.lessThan(1.5)), 1, 0),
      select(axisIndex.greaterThan(1.5), 1, 0),
    );
    const faceNormal = mask.mul(sign);
    const plane = face.x.add(dot(mask, origin));
    const toward = dot(mask, sunward);
    const isFace = code
      .greaterThan(0.5)
      .and(code.lessThan(6.5))
      .and(abs(toward).greaterThan(0.02));
    const safeToward = select(abs(toward).greaterThan(0.02), toward, float(1));
    const along = plane.sub(dot(mask, position)).div(safeToward);
    const crossing = position.add(sunward.mul(along));
    // Where the sun ray through this texel's centre crossed the face: its
    // block, in the plane, is the face's.
    const centre = texelAt.add(0.5).div(rows);
    const centrePoint = position
      .add(axisU.mul(centre.x.sub(uv.x)))
      .add(axisV.mul(centre.y.sub(uv.y)));
    const centreAlong = plane.sub(dot(mask, centrePoint)).div(safeToward);
    const centreCrossing = centrePoint.add(sunward.mul(centreAlong));
    const isSameBlock = dot(
      abs(floor(crossing).sub(floor(centreCrossing))),
      vec3(1).sub(mask),
    ).lessThan(0.5);
    const score = select(
      isFace.and(along.greaterThan(LATTICE_BEHIND_BLOCKS)),
      select(isSameBlock, float(3), float(1)),
      float(0),
    ).sub(length(at.sub(texelAt.add(0.5))).mul(0.1));
    return mat3(crossing, faceNormal, vec3(score, row, 0));
  },
  {
    face: "vec4",
    texelAt: "vec2",
    position: "vec3",
    uv: "vec2",
    at: "vec2",
    rows: "float",
    origin: "vec3",
    sunward: "vec3",
    axisU: "vec3",
    axisV: "vec3",
    return: "mat3",
  },
);

/**
 * How much of a face's mean light a receiver at `position` (cascade uv
 * `uv`) takes through that face's own texel: the texel's transmittance's
 * luminance over the face's mean's, 1 where no face of the lattice half
 * filters it. The face is the nearest the sun among the half's 2x2 texels
 * round the receiver whose plane its sun ray crosses toward the sun, the
 * one whose block (in the plane) holds the crossing first: where two faces
 * meet, each side reads its own.
 */
function latticeFactor(
  u: ShaderLightingUniforms,
  lattice: SunLatticeInputs,
  position: Vec3Node,
  uv: Vec2Node,
  rows: FloatNode,
  cascade: 0 | 1,
): FloatNode {
  return Fn(() => {
    const atlas = u.translucentShadowAtlas;
    const sunward =
      cascade === 0
        ? u.translucentLatticeSunward0
        : u.translucentLatticeSunward1;
    const axisU =
      cascade === 0 ? u.translucentLatticeAxisU0 : u.translucentLatticeAxisU1;
    const axisV =
      cascade === 0 ? u.translucentLatticeAxisV0 : u.translucentLatticeAxisV1;
    const origin = u.translucentLatticeOrigin;
    // The lattice halves follow the light halves: cascade i's sits at
    // region layers / 2 + i.
    const firstColumn = u.translucentShadowLayers
      .mul(0.5)
      .add(cascade)
      .mul(rows);
    const at = uv.mul(rows);
    const base = floor(at.sub(0.5));
    const best = float(-1).toVar();
    const bestCell = vec3(0).toVar();
    const bestCrossing = vec3(0).toVar();
    const bestNormal = vec3(0).toVar();
    for (const [dx, dy] of LATTICE_TAPS) {
      const texelAt = clamp(base.add(vec2(dx, dy)), vec2(0), vec2(rows.sub(1)));
      const face = atlas.load(
        ivec2(int(texelAt.x.add(firstColumn)), int(texelAt.y)),
      ) as unknown as Vec4Node;
      const tap = latticeTap(
        face,
        texelAt,
        position,
        uv,
        at,
        rows,
        origin,
        sunward,
        axisU,
        axisV,
      ).toVar() as unknown as { element(i: number): Vec3Node };
      const score = tap.element(2).x;
      If(score.greaterThan(best), () => {
        best.assign(score);
        bestCell.assign(vec3(floor(face.y.add(0.5)), tap.element(2).y, face.w));
        bestCrossing.assign(tap.element(0));
        bestNormal.assign(tap.element(1));
      });
    }
    const factor = float(1).toVar();
    If(best.greaterThan(0.5), () => {
      // The texel the face draws at the crossing (the chunk shading's
      // `innerMin + greedyFaceUv * innerSize`).
      const inCell = greedyFaceUv(bestNormal, fract(bestCrossing));
      const atlasUv = bestCell.xy
        .add(0.25)
        .add(inCell.mul(0.5))
        .div(lattice.atlasCells);
      const texel = lattice.atlas.sample(atlasUv).level(float(0));
      const transmitted = select(
        texel.a.lessThan(LATTICE_HOLE_ALPHA),
        vec3(1),
        glassTransmittance(texel.rgb, texel.a),
      );
      const ratio = dot(transmitted, vec3(...LATTICE_LUMA)).div(
        max(bestCell.z, 0.001),
      );
      // The face's texels per screen pixel: the pixel's footprint carried
      // along the sun onto the face's plane, in texels.
      const towardFace = dot(bestNormal, sunward);
      const onFace = (step: Vec3Node) =>
        length(step.sub(sunward.mul(dot(bestNormal, step).div(towardFace))));
      const atlasPixels = vec2(
        lattice.atlas.size(int(0)) as unknown as UVec2Node,
      ).x;
      const texelsPerBlock = atlasPixels.div(lattice.atlasCells).mul(0.5);
      const perPixel = max(
        onFace(lattice.footprintX),
        onFace(lattice.footprintY),
      ).mul(texelsPerBlock);
      const keep = smoothstep(
        LATTICE_FADE_TEXELS_PER_PIXEL[0],
        LATTICE_FADE_TEXELS_PER_PIXEL[1],
        perPixel,
      ).oneMinus();
      factor.assign(mix(1, ratio, keep));
    });
    return factor;
  })() as unknown as FloatNode;
}
