import { Fn, renderGroup, vec3, vec4 } from "three/tsl";
import {
  AdditiveBlending,
  type Camera,
  CustomBlending,
  DepthTexture,
  DoubleSide,
  FloatType,
  HalfFloatType,
  type Material,
  Mesh,
  MeshBasicNodeMaterial,
  MultiplyBlending,
  type Object3D,
  OneFactor,
  OneMinusSrcAlphaFactor,
  OrthographicCamera,
  PerspectiveCamera,
  PlaneGeometry,
  type Renderer,
  RenderTarget,
  Scene,
  SrcAlphaFactor,
  type Texture,
  WGSLNodeBuilder,
} from "three/webgpu";
import { describe, expect, it, vi } from "vitest";

import { isVeil, veilWeight } from "./oit-covering";
import {
  blendedKindOf,
  defaultOrderIndependentTransparencyOptions,
  OIT_AFTER_RENDER_ORDER,
  OIT_BLENDED_RENDER_ORDER,
  OIT_CLOSE_RENDER_ORDER,
  OIT_DEPTH_WRITING_RENDER_ORDER,
  OIT_OPEN_RENDER_ORDER,
  OIT_PHASE_ALL,
  OIT_PHASE_BEHIND,
  OIT_PHASE_FRONT,
  OIT_PHASE_IDLE,
  OIT_SPLIT_RENDER_ORDER,
  ORDER_INDEPENDENT_KEY,
  OrderIndependentTransparency,
} from "./order-independent-transparency";

const blended = (
  options: ConstructorParameters<typeof MeshBasicNodeMaterial>[0] = {},
) =>
  new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    ...options,
  });

describe("blendedKindOf", () => {
  it("accumulates normal blending, straight or premultiplied", () => {
    expect(blendedKindOf(blended())).toBe("straight");
    expect(blendedKindOf(blended({ premultipliedAlpha: true }))).toBe(
      "premultiplied",
    );
  });

  it("reads custom blending that equals normal blending", () => {
    const custom = (blendSrc: number) =>
      blended({
        blending: CustomBlending,
        blendSrc: blendSrc as typeof OneFactor,
        blendDst: OneMinusSrcAlphaFactor,
      });
    expect(blendedKindOf(custom(SrcAlphaFactor))).toBe("straight");
    expect(blendedKindOf(custom(OneFactor))).toBe("premultiplied");
  });

  it("leaves out what cannot accumulate", () => {
    expect(blendedKindOf(blended({ blending: AdditiveBlending }))).toBeNull();
    expect(blendedKindOf(blended({ blending: MultiplyBlending }))).toBeNull();
    expect(blendedKindOf(blended({ depthWrite: true }))).toBeNull();
    expect(blendedKindOf(blended({ colorWrite: false }))).toBeNull();
    expect(blendedKindOf(new MeshBasicNodeMaterial())).toBeNull();
    // A `fragmentNode` material gets no render-target outputs from three.
    const ownFragment = blended();
    ownFragment.fragmentNode = vec4(1);
    expect(blendedKindOf(ownFragment)).toBeNull();
    const optedOut = blended();
    optedOut.userData[ORDER_INDEPENDENT_KEY] = false;
    expect(blendedKindOf(optedOut)).toBeNull();
  });
});

type Draw = {
  object: Object3D;
  material: Material;
  singlePass?: boolean;
  target: RenderTarget | null;
  mrt: unknown;
  phase: number;
};

type RenderObjectFunction = NonNullable<
  ReturnType<Renderer["getRenderObjectFunction"]>
>;

/**
 * Just what the pass asks of a renderer, resolving `render` the way three
 * does: every visible mesh of the rendered root goes through the render
 * object function when one is set (three's own `renderObject` otherwise),
 * a double-sided transparent one twice (back faces, then front).
 */
function fakeRenderer(oit: () => OrderIndependentTransparency) {
  let target: RenderTarget | null = null;
  let renderObjectFunction: RenderObjectFunction | null = null;
  let mrt: unknown = null;
  const draws: Draw[] = [];
  const renderer = {
    autoClear: true,
    logarithmicDepthBuffer: false,
    reversedDepthBuffer: false,
    setRenderTarget: (next: RenderTarget | null) => {
      target = next;
    },
    getRenderTarget: () => target,
    getRenderObjectFunction: () => renderObjectFunction,
    setRenderObjectFunction: (next: RenderObjectFunction | null) => {
      renderObjectFunction = next;
    },
    setMRT: (next: unknown) => {
      mrt = next;
    },
    getMRT: () => mrt,
    getClearColor: <T>(color: T) => color,
    getClearAlpha: () => 1,
    setClearColor: () => undefined,
    clear: () => undefined,
    renderObject: (
      object: Object3D,
      _scene: Scene,
      _camera: Camera,
      _geometry: unknown,
      material: Material,
    ) => {
      draws.push({
        object,
        material,
        singlePass: material.forceSinglePass,
        target,
        mrt,
        phase: oit().uniforms.phase.value,
      });
    },
    render: (root: Object3D, camera: Camera) => {
      const scene = root as Scene;
      root.traverseVisible((object) => {
        const mesh = object as Mesh;
        if (!mesh.isMesh) return;
        const material = mesh.material as Material;
        const passes =
          material.transparent && material.side === DoubleSide ? 2 : 1;
        for (let i = 0; i < passes; i++) {
          const call = (renderObjectFunction ??
            renderer.renderObject) as unknown as (...args: unknown[]) => void;
          call.call(
            renderer,
            mesh,
            scene,
            camera,
            mesh.geometry,
            material,
            null,
            null,
            null,
            null,
          );
        }
      });
    },
  };
  return {
    renderer: renderer as unknown as Renderer,
    draws,
    renderObjectFunction: () => renderObjectFunction,
    mrt: () => mrt,
  };
}

function sceneTarget(width = 64, height = 32) {
  return new RenderTarget(width, height, {
    depthTexture: new DepthTexture(width, height, FloatType),
  });
}

function harness(
  separatorDepth: DepthTexture | null = null,
  gpuSectionCullLimit?: number,
  singlePassGpuLayers?: boolean,
  cullOpaqueGpuTerrain?: boolean,
) {
  const scene = new Scene();
  const opened: RenderTarget[] = [];
  const beforeComposite = vi.fn();
  const oit: OrderIndependentTransparency = new OrderIndependentTransparency(
    scene,
    {
      ...defaultOrderIndependentTransparencyOptions,
      gpuSectionCullLimit,
      singlePassGpuLayers,
      cullOpaqueGpuTerrain,
    },
    {
      onOpen: (_renderer, target) => opened.push(target),
      beforeComposite,
      separator: { depth: () => separatorDepth, bias: 0.02 },
    },
  );
  const camera = new PerspectiveCamera(70, 2, 0.5, 400);
  const fake = fakeRenderer(() => oit);
  const item = (material: Material, renderOrder = 0) => {
    const mesh = new Mesh(new PlaneGeometry(), material);
    mesh.renderOrder = renderOrder;
    scene.add(mesh);
    return mesh;
  };
  return { oit, scene, camera, fake, item, opened, beforeComposite };
}

/** A scene of one of each: opaque ground, a cutout, glass and a spark. */
function populated(separatorDepth: DepthTexture | null = null) {
  const h = harness(separatorDepth);
  const ground = h.item(new MeshBasicNodeMaterial());
  const cutout = h.item(new MeshBasicNodeMaterial({ transparent: true }));
  const glassMaterial = blended();
  const glass = h.item(glassMaterial);
  const sparkMaterial = blended({ blending: AdditiveBlending });
  const spark = h.item(sparkMaterial);
  return { ...h, ground, cutout, glass, glassMaterial, spark, sparkMaterial };
}

const silence = () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
};

describe("OrderIndependentTransparency bands", () => {
  it("places the scene's transparent items by what they write", () => {
    const { oit, item } = harness();
    const glass = blended();
    const cutout = new MeshBasicNodeMaterial({ transparent: true });
    const spark = blended({ blending: AdditiveBlending });

    expect(oit.bandOf(item(glass, 100001), glass)).toBe(
      OIT_BLENDED_RENDER_ORDER,
    );
    expect(oit.bandOf(item(cutout, 99999), cutout)).toBe(
      OIT_DEPTH_WRITING_RENDER_ORDER,
    );
    expect(oit.bandOf(item(spark), spark)).toBe(OIT_AFTER_RENDER_ORDER);
    expect(oit.bandOf(item(glass, -1), glass)).toBeUndefined();
    expect(
      oit.bandOf(item(glass, OIT_CLOSE_RENDER_ORDER), glass),
    ).toBeUndefined();
    expect(oit.bandOf(item(glass), undefined)).toBeUndefined();
  });

  it("leaves items of other scenes to their own order", () => {
    const { oit } = harness();
    const material = blended();
    const elsewhere = new Mesh(new PlaneGeometry(), material);
    new Scene().add(elsewhere);
    expect(oit.bandOf(elsewhere, material)).toBeUndefined();
  });

  it("orders the bands open, depth writers before it, after-band past close", () => {
    expect(OIT_DEPTH_WRITING_RENDER_ORDER).toBeGreaterThan(-1);
    expect(OIT_DEPTH_WRITING_RENDER_ORDER).toBeLessThan(OIT_OPEN_RENDER_ORDER);
    expect(OIT_OPEN_RENDER_ORDER).toBeLessThan(OIT_BLENDED_RENDER_ORDER);
    expect(OIT_BLENDED_RENDER_ORDER).toBeLessThan(OIT_SPLIT_RENDER_ORDER);
    expect(OIT_SPLIT_RENDER_ORDER).toBeLessThan(OIT_CLOSE_RENDER_ORDER);
    expect(OIT_CLOSE_RENDER_ORDER).toBeLessThan(OIT_AFTER_RENDER_ORDER);
    expect(OIT_AFTER_RENDER_ORDER).toBeLessThan(1e6);
  });
});

describe("a veil in front of a denser layer", () => {
  /** How much white is left of `puffs` white veils over a dark layer. */
  const whiteOver = (
    behind: number,
    puffs: number[],
    weigh: (alpha: number) => number,
  ) => {
    let sum = 0;
    let weight = behind * behind;
    let through = 1 - behind;
    for (const alpha of puffs) {
      sum += alpha * weigh(alpha);
      weight += alpha * weigh(alpha);
      through *= 1 - alpha;
    }
    return (sum / weight) * (1 - through);
  };
  const drawnLast = (puffs: number[]) =>
    1 - puffs.reduce((through, alpha) => through * (1 - alpha), 1);

  it("hides about what it would drawn last, where its alpha hid half of that", () => {
    // Over a solid layer it is exact.
    for (const alpha of [0.1, 0.42, 0.8])
      expect(whiteOver(1, [alpha], veilWeight)).toBeCloseTo(alpha, 9);
    // Water is not solid, and puffs overlap.
    for (const water of [0.5, 0.62, 0.8])
      for (const puffs of [[0.42], [0.42, 0.42], [0.42, 0.3, 0.42, 0.2]]) {
        const right = drawnLast(puffs);
        const off = Math.abs(whiteOver(water, puffs, veilWeight) - right);
        const plainOff = right - whiteOver(water, puffs, (alpha) => alpha);
        expect(off).toBeLessThan(0.12);
        expect(plainOff).toBeGreaterThan(off);
        if (water > 0.6) expect(plainOff).toBeGreaterThan(right * 0.35);
      }
    // As solid as it gets, it weighs what the sums can hold.
    expect(veilWeight(1)).toBe(64);
  });

  it("is a material that says so, by the key other packages write it under", () => {
    expect(isVeil({ userData: { oitVeil: true } })).toBe(true);
    for (const material of [null, {}, { userData: {} }])
      expect(isVeil(material)).toBe(false);
  });

  it("weighs so in the program the accumulation builds for it, and no other does", () => {
    const { oit } = harness();
    const encoder = oit.accumulationPass(sceneTarget()).mrt as unknown as {
      get(name: string): ReturnType<typeof vec4>;
    };
    const weightCode = (material: Material) => {
      const Builder = WGSLNodeBuilder as unknown as new (
        object: null,
        renderer: object,
      ) => {
        shaderStage: string;
        material: Material;
        context: Record<string, unknown>;
        buildFunctionCode(node: unknown): string;
      };
      const builder = new Builder(null, {
        backend: {},
        hasFeature: () => false,
        getRenderTarget: () => null,
        getOutputRenderTarget: () => null,
        debug: { diagnostics: { keywords: false } },
      });
      builder.shaderStage = "fragment";
      builder.material = material;
      builder.context.setupPositionView = () => vec3(0, 0, -9);
      const probe = Fn(() => encoder.get("weight")).setLayout({
        name: "weightProbe",
        type: "vec4",
        inputs: [],
      }) as unknown as { shaderNode: unknown };
      return builder.buildFunctionCode(probe.shaderNode);
    };
    const veil = blended();
    veil.userData.oitVeil = true;
    // `veilWeight`: 1 over what the veil lets through, 64 at the most.
    const rule =
      "( 1.0 / max( ( 1.0 - clamp( Output.w, 0.0, 1.0 ) ), 0.015625 ) )";
    expect(weightCode(veil)).toContain(rule);
    expect(weightCode(blended())).not.toContain("1.0 /");
  });
});

describe("OrderIndependentTransparency adoption", () => {
  it("decides once per material, and never changes it", () => {
    const { oit } = harness();
    const material = blended();
    const version = material.version;
    expect(oit.adopt(material)).toBe(true);
    expect(oit.adopt(material)).toBe(true);
    expect(oit.adoptBeforeCompile(material)).toBe(true);
    expect(oit.stats.adopted).toBe(1);
    expect(material.version).toBe(version);
    expect(material.fragmentNode).toBeNull();
  });

  it("counts what cannot accumulate, except additive light", () => {
    const { oit } = harness();
    expect(oit.adopt(blended({ blending: MultiplyBlending }))).toBe(false);
    expect(oit.adopt(blended({ blending: AdditiveBlending }))).toBe(false);
    expect(oit.stats.drawnAfter).toEqual(["MeshBasicNodeMaterial"]);
  });
});

describe("OrderIndependentTransparency render", () => {
  it("only lets warmup skip the main chunk pipeline for a known accumulation view", () => {
    const { oit, camera, fake } = harness();
    const target = sceneTarget();
    const pass = () => oit.accumulationPass(target, fake.renderer, camera);
    expect(oit.accumulationPass(target).coversBlendedChunks).toBe(false);
    expect(pass().coversBlendedChunks).toBe(true);
    Object.assign(camera, { isArrayCamera: true });
    expect(pass().coversBlendedChunks).toBe(false);
    Object.assign(camera, { isArrayCamera: false });
    Object.assign(fake.renderer, { reversedDepthBuffer: true });
    expect(pass().coversBlendedChunks).toBe(false);
    Object.assign(fake.renderer, {
      reversedDepthBuffer: false,
      logarithmicDepthBuffer: true,
    });
    expect(pass().coversBlendedChunks).toBe(false);
    Object.assign(fake.renderer, {
      logarithmicDepthBuffer: false,
      xr: { isPresenting: true },
    });
    expect(pass().coversBlendedChunks).toBe(false);
  });

  it("skips empty terrain before cutouts and both replays, then draws it on re-entry", () => {
    const { oit, scene, camera, fake, item } = harness(
      new DepthTexture(64, 32),
      8,
    );
    const target = sceneTarget();
    const renderer = fake.renderer;
    Object.assign(renderer, { coordinateSystem: camera.coordinateSystem });
    const cutout = item(blended({ depthWrite: true }));
    const glass = item(blended({ side: DoubleSide }));
    const ground = item(new MeshBasicNodeMaterial());
    const pane = item(blended());
    const hasDrawnSection = vi.fn(() => false);
    for (const mesh of [cutout, glass, ground])
      mesh.userData.gpuTerrain = { hasDrawnSection };
    const count = (mesh: Mesh) =>
      fake.draws.filter((d) => d.object === mesh).length;
    oit.render(renderer, scene, camera, target);
    expect([count(ground), count(cutout), count(glass), count(pane)]).toEqual([
      1, 0, 0, 2,
    ]);
    expect(hasDrawnSection).toHaveBeenCalledWith(
      camera,
      camera.projectionMatrix,
      8,
    );
    camera.position.x = 12;
    camera.updateMatrixWorld();
    hasDrawnSection.mockReturnValue(true);
    oit.render(renderer, scene, camera, target);
    expect(hasDrawnSection).toHaveBeenLastCalledWith(
      camera,
      camera.projectionMatrix.clone().multiply(camera.matrixWorldInverse),
      8,
    );
    expect([count(ground), count(cutout), count(glass), count(pane)]).toEqual([
      2, 1, 2, 4,
    ]);
  });

  it("opts solid buckets into the same live test only on a bounded view", () => {
    for (const limit of [0, 3]) {
      const { oit, scene, camera, fake, item } = harness(
        null,
        limit,
        false,
        true,
      );
      Object.assign(fake.renderer, {
        coordinateSystem: camera.coordinateSystem,
      });
      const target = sceneTarget();
      const solid = item(new MeshBasicNodeMaterial());
      const prop = item(new MeshBasicNodeMaterial());
      const hasDrawnSection = vi.fn(() => false);
      solid.userData.gpuTerrain = { hasDrawnSection };
      const count = (mesh: Mesh) =>
        fake.draws.filter((d) => d.object === mesh).length;
      oit.render(fake.renderer, scene, camera, target);
      expect(hasDrawnSection).toHaveBeenCalledTimes(limit ? 1 : 0);
      expect(count(solid)).toBe(limit ? 0 : 1);
      expect(count(prop)).toBe(1);
      hasDrawnSection.mockReturnValue(true);
      camera.position.z += 4;
      camera.updateMatrixWorld();
      oit.render(fake.renderer, scene, camera, target);
      expect(count(solid)).toBe(limit ? 1 : 2);
      expect(count(prop)).toBe(2);
    }
  });

  it("retains terrain preparation on the canvas and sorted fallback paths", () => {
    const { oit, camera, fake } = harness(null, 21);
    Object.assign(fake.renderer, { coordinateSystem: camera.coordinateSystem });
    const target = sceneTarget();
    expect(oit.terrainCullLimit(fake.renderer, camera, target)).toBe(21);
    expect(oit.terrainCullLimit(fake.renderer, camera, null)).toBe(0);
    target.samples = 4;
    expect(oit.terrainCullLimit(fake.renderer, camera, target)).toBe(0);
    Object.assign(fake.renderer, { logarithmicDepthBuffer: true });
    expect(oit.terrainCullLimit(fake.renderer, camera, sceneTarget())).toBe(0);
  });

  it("keeps ordinary submission by default and for views the renderer can replace", () => {
    for (const kind of ["off", "array", "xr", "projection"]) {
      const { oit, scene, camera, fake, item } = harness(
        null,
        kind === "off" ? undefined : 64,
      );
      Object.assign(fake.renderer, {
        coordinateSystem: kind === "projection" ? -1 : camera.coordinateSystem,
        xr: { isPresenting: kind === "xr" },
      });
      Object.assign(camera, { isArrayCamera: kind === "array" });
      const glass = item(blended());
      const hasDrawnSection = vi.fn(() => false);
      glass.userData.gpuTerrain = { hasDrawnSection };
      expect(oit.terrainCullLimit(fake.renderer, camera, sceneTarget())).toBe(
        0,
      );
      oit.render(fake.renderer, scene, camera, sceneTarget());
      expect(hasDrawnSection).not.toHaveBeenCalled();
      expect(fake.draws.some((d) => d.object === glass)).toBe(true);
    }
    for (const limit of [NaN, -1, Infinity, 0.5]) {
      expect(() => harness(null, limit)).toThrow(/gpuSectionCullLimit/);
    }
  });

  it("keeps the blended band out of the scene pass and accumulates it against the scene's depth", () => {
    const { oit, scene, camera, fake, opened, ground, cutout, glass, spark } =
      populated();
    const target = sceneTarget();
    oit.render(fake.renderer, scene, camera, target);

    const drawsOf = (object: Object3D) =>
      fake.draws.filter((draw) => draw.object === object);
    // The scene pass draws everything but the blended and after bands.
    for (const object of [ground, cutout]) {
      expect(drawsOf(object)).toHaveLength(1);
      expect(drawsOf(object)[0].target).toBe(target);
      expect(drawsOf(object)[0].mrt).toBeNull();
    }
    // The glass accumulates once, into a target sharing the scene's depth,
    // through the encoder's outputs.
    const [accumulated] = drawsOf(glass);
    expect(drawsOf(glass)).toHaveLength(1);
    const accumulation = accumulated.target as RenderTarget;
    expect(accumulation).not.toBe(target);
    expect(accumulation.textures).toHaveLength(2);
    expect(accumulation.depthTexture).toBe(target.depthTexture);
    expect(accumulated.mrt).toBe(oit.accumulationPass(target).mrt);
    expect(accumulated.phase).toBe(OIT_PHASE_ALL);
    // Additive light draws after, over the scene, without the outputs.
    expect(drawsOf(spark)).toHaveLength(1);
    expect(drawsOf(spark)[0].target).toBe(target);
    expect(drawsOf(spark)[0].mrt).toBeNull();
    expect(fake.draws.indexOf(drawsOf(spark)[0])).toBeGreaterThan(
      fake.draws.indexOf(accumulated),
    );
    expect(opened).toEqual([target]);
    expect(oit.stats.opened).toBe(1);
    expect(oit.isOpen).toBe(false);
  });

  it("composites the accumulation over the scene target", () => {
    const { oit, scene, camera, fake, beforeComposite } = populated();
    const target = sceneTarget();
    oit.render(fake.renderer, scene, camera, target);
    const composite = fake.draws.filter(
      (draw) => draw.material.name === "OrderIndependent.composite",
    );
    expect(composite).toHaveLength(1);
    expect(composite[0].target).toBe(target);
    expect(beforeComposite).toHaveBeenCalledTimes(1);
  });

  it("hands the renderer back as it found it, and lets go of the kept draws", () => {
    const { oit, scene, camera, fake, glass } = populated();
    const target = sceneTarget();
    oit.render(fake.renderer, scene, camera, target);
    expect(fake.renderObjectFunction()).toBeNull();
    expect(fake.mrt()).toBeNull();
    expect(fake.renderer.autoClear).toBe(true);
    expect(fake.renderer.getRenderTarget()).toBe(target);
    const kept = (oit as unknown as { blended: { object: Object3D }[] })
      .blended;
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.some((draw) => draw.object === glass)).toBe(false);
  });

  it("accumulates a double-sided item once a pass", () => {
    const { oit, scene, camera, fake, item } = harness();
    const pane = item(blended({ side: DoubleSide }));
    oit.render(fake.renderer, scene, camera, sceneTarget());
    expect(fake.draws.filter((draw) => draw.object === pane)).toHaveLength(1);
  });

  it("joins both sides only inside an opted-in layer on each side of water", () => {
    for (const enabled of [undefined, true]) {
      const { oit, scene, camera, fake, item } = harness(
        new DepthTexture(64, 32),
        undefined,
        enabled,
      );
      const layer = (options = {}) =>
        item(
          Object.assign(blended({ side: DoubleSide }), {
            drawsGpuSections: true,
            isSideAgnosticProgram: true,
            ...options,
          }),
        );
      const pane = layer();
      const others = [
        layer({ depthWrite: true }),
        layer({ stencilWrite: true }),
        layer({ drawsGpuSections: false }),
        layer({ isSideAgnosticProgram: false }),
        layer({ blending: AdditiveBlending }),
      ];
      oit.render(fake.renderer, scene, camera, sceneTarget());
      const passes = (o: Object3D) =>
        fake.draws.filter((d) => d.object === o).map((d) => d.singlePass);
      expect(passes(pane)).toEqual([!!enabled, !!enabled]);
      expect(pane.material.forceSinglePass).toBe(false);
      for (const object of others) {
        expect(passes(object).length).toBeGreaterThan(0);
        expect(passes(object)).not.toContain(true);
      }
    }
  });

  it("restores the pass count if the renderer fails in a layer", () => {
    const { oit, scene, camera, fake, item } = harness(null, undefined, true);
    const pane = item(
      Object.assign(blended({ side: DoubleSide }), {
        drawsGpuSections: true,
        isSideAgnosticProgram: true,
      }),
    );
    const draw = fake.renderer.renderObject;
    fake.renderer.renderObject = (...args) => {
      if (args[0] === pane && pane.material.forceSinglePass)
        throw new Error("layer failed");
      return draw.apply(fake.renderer, args);
    };
    expect(() =>
      oit.render(fake.renderer, scene, camera, sceneTarget()),
    ).toThrow("layer failed");
    expect(pane.material.forceSinglePass).toBe(false);
  });

  it("keeps the scene's depth texture when the accumulation is rebuilt", () => {
    const { oit, scene, camera, fake } = populated();
    const target = sceneTarget();
    const depthTexture = target.depthTexture as DepthTexture;
    const dispose = vi.spyOn(depthTexture, "dispose");
    oit.render(fake.renderer, scene, camera, target);
    const first = oit.accumulationPass(target).target;
    target.setSize(128, 64);
    oit.render(fake.renderer, scene, camera, target);
    const second = oit.accumulationPass(target).target;
    expect(second).not.toBe(first);
    expect(second.width).toBe(128);
    expect(second.depthTexture).toBe(depthTexture);
    oit.dispose();
    expect(dispose).not.toHaveBeenCalled();
  });

  it("gives a new accumulation its first render before the scene draws", () => {
    // three clears a target's depth the first time it renders into it with
    // the depth auto-clear off, and the accumulation's depth is the
    // scene's: first rendered into after the scene, the clear wiped the
    // scene's depth and the blended layers drew over what stood in front.
    const { oit, scene, camera, fake } = populated();
    const target = sceneTarget();
    const renders: {
      target: RenderTarget | null;
      clearsDepth: boolean;
      draws: number;
    }[] = [];
    const render = fake.renderer.render.bind(fake.renderer);
    fake.renderer.render = ((root: Object3D, renderCamera: Camera) => {
      const { autoClear, autoClearDepth } = fake.renderer as unknown as {
        autoClear: boolean;
        autoClearDepth?: boolean;
      };
      const entry = {
        target: fake.renderer.getRenderTarget(),
        clearsDepth: autoClear && autoClearDepth !== false,
        draws: fake.draws.length,
      };
      renders.push(entry);
      render(root as Scene, renderCamera);
      entry.draws = fake.draws.length - entry.draws;
    }) as typeof fake.renderer.render;
    const frame = () => {
      renders.length = 0;
      oit.render(fake.renderer, scene, camera, target);
      const accumulation = oit.accumulationPass(target).target;
      const sceneAt = renders.findIndex((entry) => entry.target === target);
      return {
        accumulation,
        before: renders.slice(0, sceneAt),
        after: renders
          .slice(sceneAt + 1)
          .filter((entry) => entry.target === accumulation),
      };
    };

    const first = frame();
    expect(first.before).toEqual([
      { target: first.accumulation, clearsDepth: true, draws: 0 },
    ]);
    // Once the scene has drawn, nothing clears the depth they share.
    expect(first.after.length).toBeGreaterThan(0);
    expect(first.after.every((entry) => !entry.clearsDepth)).toBe(true);

    // The same target again: no pass but the frame's own.
    const second = frame();
    expect(second.accumulation).toBe(first.accumulation);
    expect(second.before).toEqual([]);

    // A new size is a new accumulation, and a first render again.
    target.setSize(128, 64);
    const resized = frame();
    expect(resized.accumulation).not.toBe(first.accumulation);
    expect(resized.before).toEqual([
      { target: resized.accumulation, clearsDepth: true, draws: 0 },
    ]);
    expect(resized.after.every((entry) => !entry.clearsDepth)).toBe(true);
    expect(fake.renderObjectFunction()).toBeNull();
    expect(fake.mrt()).toBeNull();
    expect(fake.renderer.getRenderTarget()).toBe(target);
  });

  it("keeps the layers of a second view in the frame", () => {
    // A mirror or a screen in the world is a second view, drawn each frame
    // before the main one. With one accumulation between them, both were
    // made again every frame, each with its clearing render.
    const { oit, scene, camera, fake } = populated();
    const main = sceneTarget();
    const mirror = sceneTarget(24, 40);
    const beyond = new PerspectiveCamera(40, 0.6, 0.5, 60);
    const layerOf = (target: RenderTarget) =>
      oit.accumulationPass(target).target;
    // The targets whose depth a render clears: a new layer's first.
    const clearing: (RenderTarget | null)[] = [];
    const render = fake.renderer.render.bind(fake.renderer);
    fake.renderer.render = ((root: Object3D, view: Camera) => {
      const { autoClear, autoClearDepth } = fake.renderer as unknown as {
        autoClear: boolean;
        autoClearDepth?: boolean;
      };
      if (autoClear && autoClearDepth !== false)
        clearing.push(fake.renderer.getRenderTarget());
      render(root as Scene, view);
    }) as typeof fake.renderer.render;
    const frame = () => {
      oit.render(fake.renderer, scene, beyond, mirror);
      oit.render(fake.renderer, scene, camera, main);
      return [layerOf(mirror), layerOf(main)];
    };

    const [inMirror, inMain] = frame();
    expect(inMirror).not.toBe(inMain);
    expect([inMirror.width, inMirror.height]).toEqual([24, 40]);
    expect(inMirror.depthTexture).toBe(mirror.depthTexture);
    expect(inMain.depthTexture).toBe(main.depthTexture);
    expect(clearing).toContain(inMirror);
    expect(clearing).toContain(inMain);

    clearing.length = 0;
    expect(frame()).toEqual([inMirror, inMain]);
    expect(layerOf(mirror)).toBe(inMirror);
    expect(layerOf(main)).toBe(inMain);
    expect(clearing).not.toContain(inMirror);
    expect(clearing).not.toContain(inMain);

    // A view that is put away takes its own layers along, no other's, and
    // never the depth they borrow.
    const depth = vi.spyOn(mirror.depthTexture as DepthTexture, "dispose");
    const gone = vi.fn();
    const kept = vi.fn();
    inMirror.addEventListener("dispose", gone);
    inMain.addEventListener("dispose", kept);
    mirror.dispose();
    expect(gone).toHaveBeenCalledTimes(1);
    expect(depth).not.toHaveBeenCalled();
    expect(kept).not.toHaveBeenCalled();
    oit.render(fake.renderer, scene, camera, main);
    expect(layerOf(main)).toBe(inMain);
    oit.dispose();
    expect(kept).toHaveBeenCalledTimes(1);
  });

  it("draws in list order, and says why once, when it cannot accumulate", () => {
    silence();
    const cases: [string, RenderTarget, Camera][] = [];
    const noDepth = new RenderTarget(4, 4);
    cases.push(["no-depth-texture", noDepth, new PerspectiveCamera()]);
    const multisampled = sceneTarget();
    multisampled.samples = 4;
    cases.push(["multisampled", multisampled, new PerspectiveCamera()]);
    cases.push(["not-perspective", sceneTarget(), new OrthographicCamera()]);
    for (const [reason, target, camera] of cases) {
      const { oit, scene, fake, glass } = populated();
      expect(
        oit.accumulationPass(target, fake.renderer, camera).coversBlendedChunks,
      ).toBe(false);
      oit.render(fake.renderer, scene, camera, target);
      oit.render(fake.renderer, scene, camera, target);
      expect(oit.stats.skipped).toEqual({ [reason]: 2 });
      expect(oit.stats.opened).toBe(0);
      // Drawn normally, straight into the scene's target.
      const drawn = fake.draws.filter((draw) => draw.object === glass);
      expect(drawn).toHaveLength(2);
      expect(drawn.every((draw) => draw.target === target)).toBe(true);
    }
    const special = populated();
    (
      special.fake.renderer as unknown as { logarithmicDepthBuffer: boolean }
    ).logarithmicDepthBuffer = true;
    special.oit.render(
      special.fake.renderer,
      special.scene,
      special.camera,
      sceneTarget(),
    );
    expect(special.oit.stats.skipped).toEqual({ "special-depth": 1 });
    expect(console.error).toHaveBeenCalledTimes(4);
    vi.restoreAllMocks();
  });

  it("opens nothing for a frame without blended layers", () => {
    const { oit, scene, camera, fake, item } = harness();
    item(new MeshBasicNodeMaterial());
    oit.render(fake.renderer, scene, camera, sceneTarget());
    expect(oit.stats.opened).toBe(0);
    expect(fake.draws.every((draw) => draw.mrt === null)).toBe(true);
  });

  it("accumulates what lies behind the water before the rest, with it", () => {
    const depth = new DepthTexture(64, 32, FloatType);
    const { oit, scene, camera, fake, opened, glass, item } = populated(depth);
    const waterMaterial = blended();
    waterMaterial.userData.isFluid = true;
    const water = item(waterMaterial);
    const target = sceneTarget();
    oit.render(fake.renderer, scene, camera, target);

    expect(oit.uniforms.separatorDepth.value).toBe(depth);
    const phases = (object: Object3D) =>
      fake.draws
        .filter((draw) => draw.object === object)
        .map((draw) => draw.phase);
    expect(phases(glass)).toEqual([OIT_PHASE_BEHIND, OIT_PHASE_FRONT]);
    expect(phases(water)).toEqual([OIT_PHASE_BEHIND, OIT_PHASE_FRONT]);
    // The scene is handed over again once what lies behind is in it.
    expect(opened).toEqual([target, target]);
    // And the phase is idle for every other render: below every pass's,
    // so a fragment can tell it is not accumulating.
    expect(oit.uniforms.phase.value).toBe(OIT_PHASE_IDLE);
  });

  it("keeps the pass-wide values in the render's shared group, moved on per phase", () => {
    const depth = new DepthTexture(64, 32, FloatType);
    const { oit, scene, camera, fake, item } = populated(depth);
    const waterMaterial = blended();
    waterMaterial.userData.isFluid = true;
    item(waterMaterial);
    for (const node of [
      oit.uniforms.phase,
      oit.uniforms.weight,
      oit.uniforms.weightRange,
      oit.uniforms.separatorBias,
    ]) {
      // In an object's own group, each blended draw rewrote its buffer
      // whenever the phase moved: twice a frame per draw.
      expect(node.groupNode).toBe(renderGroup);
    }
    const before = renderGroup.version;
    oit.render(fake.renderer, scene, camera, sceneTarget());
    // Behind, front, and back to all.
    expect(renderGroup.version - before).toBe(3);
  });
});

describe("OrderIndependentTransparency glass layer", () => {
  /** A scene with two panes and a cloud of smoke, the panes forked. */
  function glassScene() {
    const scene = new Scene();
    const layers: (Texture | null)[] = [];
    const paneA = blended();
    const paneB = blended();
    const smoke = blended();
    const forks = new Map<Material, Material>([
      [paneA, new MeshBasicNodeMaterial({ name: "pane A fork" })],
      [paneB, new MeshBasicNodeMaterial({ name: "pane B fork" })],
    ]);
    const oit: OrderIndependentTransparency = new OrderIndependentTransparency(
      scene,
      defaultOrderIndependentTransparencyOptions,
      {
        transmittanceOf: (material) => forks.get(material) ?? null,
        onTransmittance: (layer) => layers.push(layer),
      },
    );
    const fake = fakeRenderer(() => oit);
    for (const material of [paneA, paneB, smoke]) {
      scene.add(new Mesh(new PlaneGeometry(), material));
    }
    return { oit, scene, fake, layers, forks, paneA, paneB, smoke };
  }

  it("draws the panes' forks, before the accumulation, into a layer on the scene's depth", () => {
    const { oit, scene, fake, layers, forks } = glassScene();
    const camera = new PerspectiveCamera(70, 2, 0.5, 400);
    const target = sceneTarget();
    oit.render(fake.renderer, scene, camera, target);

    const forked = fake.draws.filter((draw) =>
      [...forks.values()].includes(draw.material),
    );
    // Each pane once, with its fork, nothing else in that layer.
    expect(forked).toHaveLength(2);
    const layer = forked[0].target as RenderTarget;
    expect(forked.every((draw) => draw.target === layer)).toBe(true);
    expect(fake.draws.filter((draw) => draw.target === layer)).toHaveLength(2);
    expect(layer.texture.name).toBe("glass-transmittance");
    expect(layer.depthTexture).toBe(target.depthTexture);
    expect(forked[0].mrt).toBeNull();
    // Before anything accumulates, which reads it.
    const firstAccumulated = fake.draws.findIndex(
      (draw) => draw.phase === OIT_PHASE_ALL,
    );
    expect(firstAccumulated).toBeGreaterThan(fake.draws.indexOf(forked[1]));
    expect(layers).toEqual([layer.texture]);
  });

  it("keeps the scene's depth through a new layer's first render, at every size", () => {
    // The layer's depth is the scene's, and the scene has drawn by the time
    // the layer does: three's first-render depth clear there wiped it, and
    // glass and water covered the ground in front of them for a frame at
    // every new size.
    const { oit, scene, fake } = glassScene();
    const camera = new PerspectiveCamera(70, 2, 0.5, 400);
    const target = sceneTarget();
    const clears: {
      target: RenderTarget | null;
      clears: unknown[];
      drawnInto: number;
    }[] = [];
    const isLayer = (candidate: RenderTarget | null) =>
      candidate?.texture?.name === "glass-transmittance";
    fake.renderer.clear = ((...args: unknown[]) => {
      const bound = fake.renderer.getRenderTarget();
      clears.push({
        target: bound,
        clears: args,
        drawnInto: fake.draws.filter((draw) => draw.target === bound).length,
      });
    }) as typeof fake.renderer.clear;

    oit.render(fake.renderer, scene, camera, target);
    expect(clears).toHaveLength(1);
    // Colour alone, on the layer, before anything drew into it.
    expect(isLayer(clears[0].target)).toBe(true);
    expect(clears[0].clears).toEqual([true, false, false]);
    expect(clears[0].drawnInto).toBe(0);
    expect(fake.renderer.getRenderTarget()).toBe(target);

    // The same layer again: nothing more.
    oit.render(fake.renderer, scene, camera, target);
    expect(clears).toHaveLength(1);

    // A new size is a new layer, and its first render again.
    target.setSize(128, 64);
    oit.render(fake.renderer, scene, camera, target);
    expect(clears).toHaveLength(2);
    expect(isLayer(clears[1].target)).toBe(true);
    expect(clears[1].target).not.toBe(clears[0].target);
    expect(clears[1].clears).toEqual([true, false, false]);
    expect(clears[1].drawnInto).toBe(0);
  });

  it("retires the glass layer across a resize with no visible panes", () => {
    const { oit, scene, fake, layers, paneA, paneB } = glassScene();
    const camera = new PerspectiveCamera(70, 2, 0.5, 400);
    const target = sceneTarget();
    const { width, height, depthTexture } = target;
    const draw = (visible: boolean) => {
      for (const child of scene.children) {
        const { material } = child as Mesh;
        if (material === paneA || material === paneB) child.visible = visible;
      }
      oit.render(fake.renderer, scene, camera, target);
      return layers.at(-1);
    };

    const first = draw(true);
    expect(first).toBeTruthy();
    expect(draw(false)).toBeNull();
    expect(draw(true)).toBe(first);

    // The depth object survives setSize, but its GPU attachment does not.
    target.setSize(32, 64);
    expect(draw(false)).toBeNull();
    target.setSize(width, height);
    expect(target.depthTexture).toBe(depthTexture);
    const next = draw(true);
    expect(next).toBeTruthy();
    expect(next).not.toBe(first);
    expect(draw(true)).toBe(next);
  });

  it("keeps a glass layer for each view in the frame", () => {
    const { oit, scene, fake, layers } = glassScene();
    const camera = new PerspectiveCamera(70, 2, 0.5, 400);
    const main = sceneTarget();
    const mirror = sceneTarget(24, 40);
    const frame = () => {
      layers.length = 0;
      oit.render(fake.renderer, scene, camera, mirror);
      oit.render(fake.renderer, scene, camera, main);
      return [...layers];
    };
    const first = frame();
    expect(first).toHaveLength(2);
    expect(first[0]).not.toBe(first[1]);
    // The main view draws last, so what reads the layer after the frame
    // reads the main view's.
    expect(frame()).toEqual(first);
    mirror.setSize(48, 80);
    const second = frame();
    expect(second[0]).not.toBe(first[0]);
    expect(second[1]).toBe(first[1]);
  });

  it("draws no layer, and says so, in a frame without panes", () => {
    const { oit, scene, fake, layers, paneA, paneB } = glassScene();
    paneA.visible = false;
    paneB.visible = false;
    for (const child of scene.children) {
      const mesh = child as Mesh;
      if (mesh.material === paneA || mesh.material === paneB)
        mesh.visible = false;
    }
    const camera = new PerspectiveCamera(70, 2, 0.5, 400);
    oit.render(fake.renderer, scene, camera, sceneTarget());
    expect(
      fake.draws.some(
        (draw) =>
          (draw.target as RenderTarget | null)?.texture?.name ===
          "glass-transmittance",
      ),
    ).toBe(false);
    expect(layers).toEqual([null]);
  });
});

describe("OrderIndependentTransparency volume pass", () => {
  /** A scene with an ice block and a pane, both glass: only the ice is a volume. */
  function volumeScene() {
    const scene = new Scene();
    const drawn: boolean[] = [];
    const ice = blended();
    const pane = blended();
    const iceLayerFork = new MeshBasicNodeMaterial({ name: "ice layer" });
    const paneLayerFork = new MeshBasicNodeMaterial({ name: "pane layer" });
    const thicknessFork = new MeshBasicNodeMaterial({ name: "ice thickness" });
    const layerForks = new Map<Material, Material>([
      [ice, iceLayerFork],
      [pane, paneLayerFork],
    ]);
    const oit: OrderIndependentTransparency = new OrderIndependentTransparency(
      scene,
      defaultOrderIndependentTransparencyOptions,
      {
        transmittanceOf: (material) => layerForks.get(material) ?? null,
        onTransmittance: () => undefined,
        volumeThicknessOf: (material) =>
          material === ice ? thicknessFork : null,
        onVolumeThickness: (isDrawn) => drawn.push(isDrawn),
      },
    );
    const fake = fakeRenderer(() => oit);
    const meshes = [ice, pane].map((material) => {
      const mesh = new Mesh(new PlaneGeometry(), material);
      scene.add(mesh);
      return mesh;
    });
    return { oit, scene, fake, drawn, ice, pane, meshes, thicknessFork };
  }

  it("adds the volumes' thickness forks into the glass layer, after the panes' transmittance, before the accumulation", () => {
    const { oit, scene, fake, drawn, ice, pane, thicknessFork } = volumeScene();
    const camera = new PerspectiveCamera(70, 2, 0.5, 400);
    const target = sceneTarget();
    expect(oit.accumulationPass(target).volumeThickness).toBeNull();
    const warm = oit.accumulationPass(
      target,
      fake.renderer,
      camera,
    ).volumeThickness;
    expect(warm?.materialFor(ice)).toBe(thicknessFork);
    expect(warm?.materialFor(pane)).toBeNull();
    const pass = warm?.pass();
    expect(pass?.mrt).toBeNull();
    oit.render(fake.renderer, scene, camera, target);

    const thick = fake.draws.filter((draw) => draw.material === thicknessFork);
    // The ice once; the pane is no volume.
    expect(thick).toHaveLength(1);
    const layer = thick[0].target as RenderTarget;
    expect(layer).toBe(pass?.target);
    // Into the glass layer itself (no texture of its own), on the scene's
    // depth, after the transmittance drew there.
    expect(layer.texture.name).toBe("glass-transmittance");
    expect(layer.depthTexture).toBe(target.depthTexture);
    expect(layer.texture.type).toBe(HalfFloatType);
    const lastTransmittance = fake.draws.reduce(
      (last, draw, index) =>
        draw.target === layer && draw.material !== thicknessFork ? index : last,
      -1,
    );
    expect(fake.draws.indexOf(thick[0])).toBeGreaterThan(lastTransmittance);
    const firstAccumulated = fake.draws.findIndex(
      (draw) => draw.phase === OIT_PHASE_ALL,
    );
    expect(firstAccumulated).toBeGreaterThan(fake.draws.indexOf(thick[0]));
    expect(drawn).toEqual([true]);
    oit.dispose();
  });

  it("draws the glass layer for volumes alone, with no pane in view (a volume draws no transmittance)", () => {
    const scene = new Scene();
    const drawn: boolean[] = [];
    const layers: (unknown | null)[] = [];
    const ice = blended();
    const thicknessFork = new MeshBasicNodeMaterial({ name: "ice thickness" });
    const oit: OrderIndependentTransparency = new OrderIndependentTransparency(
      scene,
      defaultOrderIndependentTransparencyOptions,
      {
        // A solid's own faces take no share of the layer.
        transmittanceOf: () => null,
        onTransmittance: (layer) => layers.push(layer),
        volumeThicknessOf: (material) =>
          material === ice ? thicknessFork : null,
        onVolumeThickness: (isDrawn) => drawn.push(isDrawn),
      },
    );
    const fake = fakeRenderer(() => oit);
    scene.add(new Mesh(new PlaneGeometry(), ice));
    oit.render(
      fake.renderer,
      scene,
      new PerspectiveCamera(70, 2, 0.5, 400),
      sceneTarget(),
    );
    expect(
      fake.draws.filter((draw) => draw.material === thicknessFork),
    ).toHaveLength(1);
    expect(drawn).toEqual([true]);
    expect(layers).toHaveLength(1);
    expect(layers[0]).not.toBeNull();
    oit.dispose();
  });

  it("adds nothing, and says so, in a frame without volumes", () => {
    const { oit, scene, fake, drawn, meshes } = volumeScene();
    meshes[0].visible = false;
    const camera = new PerspectiveCamera(70, 2, 0.5, 400);
    oit.render(fake.renderer, scene, camera, sceneTarget());
    expect(drawn).toEqual([false]);
  });
});
