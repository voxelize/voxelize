import {
  BoxGeometry,
  ConstNode,
  MathNode,
  Mesh,
  MeshBasicNodeMaterial,
  PerspectiveCamera,
  Scene,
  Vector3,
  WebGPURenderer,
} from "three/webgpu";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { Clouds } from "./clouds";
import { CSMRenderer } from "./csm-renderer";
import { isMarkedNeverCaster, markNeverCaster } from "./shadow-casters";
import { Sky } from "./sky";
import { VolumetricClouds } from "./volumetric-clouds";

vi.mock("./workers/clouds-worker.ts?worker&inline", () => ({
  default: class {},
}));
vi.mock("./workers/volumetric-clouds-worker.ts?worker&inline", () => ({
  default: class {},
}));
vi.mock("../../libs/worker-pool", () => ({
  WorkerPool: class {
    addJob() {}
    terminate() {}
  },
}));

const previousDocument = Object.getOwnPropertyDescriptor(
  globalThis,
  "document",
);

beforeAll(() => {
  const context = new Proxy(
    {},
    { get: (_target, key) => (key === "canvas" ? undefined : () => ({})) },
  );
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      createElement: () => ({ width: 0, height: 0, getContext: () => context }),
    },
  });
});

afterAll(() => {
  if (previousDocument) {
    Object.defineProperty(globalThis, "document", previousDocument);
  } else {
    Reflect.deleteProperty(globalThis, "document");
  }
});

const SUN = new Vector3(-0.6, 0.7, 0.3).normalize();

/** Which of `watched` each depth pass of one shadow frame could see. */
function visibleDuringDepthPasses(
  scene: Scene,
  watched: Record<string, { visible: boolean }>,
) {
  const csm = new CSMRenderer({ entityShadowFrameInterval: 1 });
  const seen: Record<string, boolean[]> = {};
  for (const name of Object.keys(watched)) seen[name] = [];
  const stub = {
    setRenderTarget: () => undefined,
    clear: () => undefined,
    render: () => {
      for (const [name, object] of Object.entries(watched)) {
        seen[name].push(object.visible);
      }
    },
  } as Partial<WebGPURenderer> as WebGPURenderer;

  // A flier at the owner's TV1 pose: the deck sits inside the far cascade.
  const position = new Vector3(0.5, 150, 16.5);
  const camera = new PerspectiveCamera(70, 16 / 10, 0.1, 2000);
  camera.position.copy(position);
  camera.lookAt(651.5, 170, -530.5);
  camera.updateMatrixWorld();
  csm.update(camera, SUN, position);
  csm.hideNonCasters(scene);
  try {
    csm.render(stub, scene);
  } finally {
    csm.restoreNonCasters();
  }
  return seen;
}

describe("the cloud deck in the main view", () => {
  it.each([{ count: 0 }, { width: 0 }])(
    "keeps an empty grid idle through travel and reseeding with %o",
    async (options) => {
      const deck = new Clouds({ ...options, seed: 1 });
      try {
        expect(deck["pool"]).toBeUndefined();
        await deck.setSeed(2);
        deck.update(new Vector3(0, 0, 0));
        deck.update(new Vector3(-100, 0, 100), 3600);
        await deck.reset();
        expect(deck.isInitialized).toBe(true);
        expect(deck.locatedCell).toEqual([0, 0]);
        expect(deck.position.toArray()).toEqual([0, 0, 0]);
        expect(deck.children).toHaveLength(0);
        expect(deck.meshes).toHaveLength(0);
        expect(deck["pool"]).toBeUndefined();
      } finally {
        deck.dispose();
      }
    },
  );

  it("still generates a nonempty grid when faded out", async () => {
    const deck = new Clouds({ count: 1, width: 1, alpha: 0 });
    try {
      // The stub worker accepts the job without returning a mesh.
      await vi.waitFor(() => expect(deck["pool"]).toBeDefined());
    } finally {
      deck.dispose();
    }
  });

  it("retunes voxel edges and skylight without replacing the noise field", () => {
    const mesh = new Clouds();
    const deck = new VolumetricClouds({}, mesh.shared);
    const { edgeOpacity, shadowSkyMix } = deck["uniforms"];
    const generation = deck["generation"];
    expect(edgeOpacity.value).toBe(0.8);
    expect(shadowSkyMix.value).toBe(0.12);
    deck.configure({ edgeOpacity: 0.4, shadowSkyMix: 0.7 });
    expect(edgeOpacity.value).toBe(0.4);
    expect(shadowSkyMix.value).toBe(0.7);
    deck.configure({ edgeOpacity: -1, shadowSkyMix: 2 });
    expect(edgeOpacity.value).toBe(0);
    expect(shadowSkyMix.value).toBe(1);
    deck.configure({ edgeOpacity: NaN, shadowSkyMix: Infinity });
    expect(edgeOpacity.value).toBe(0.8);
    expect(shadowSkyMix.value).toBe(0.12);
    expect(deck["generation"]).toBe(generation);
    deck.dispose();
    mesh.dispose();
  });

  it("lets a flier widen the near fade without changing the default bank", () => {
    // Read the actual shader edges so this also catches an option that
    // gets stored on the deck but never reaches the material.
    function fades(deck: Clouds) {
      const edges: unknown[][] = [];
      deck.material.outputNode?.traverse((node) => {
        if (
          node instanceof MathNode &&
          node.method === "smoothstep" &&
          node.aNode instanceof ConstNode &&
          node.bNode instanceof ConstNode
        ) {
          edges.push([node.aNode.value, node.bNode.value]);
        }
      });
      return edges;
    }
    const wide = new Clouds({
      billows: true,
      billowProfile: "cumulus",
      billowFadeIn: [6, 42],
    });
    const standard = new Clouds({ billows: true });
    expect(fades(wide)).toContainEqual([6, 42]);
    expect(fades(wide)).toContainEqual([0.12, 0.52]);
    expect(fades(standard)).not.toContainEqual([0.12, 0.52]);
    expect(fades(standard)).toContainEqual([0, 8]);
    expect(wide.material.depthWrite).toBe(false);
    expect(wide.options.alpha).toBe(standard.options.alpha);
    wide.dispose();
    standard.dispose();
  });

  it("rejects ambiguous and nonfinite fade distances", () => {
    const invalid: [number, number][] = [
      [-1, 8],
      [6, 6],
      [9, 2],
      [NaN, 8],
      [0, Infinity],
    ];
    for (const billowFadeIn of invalid) {
      expect(() => new Clouds({ billows: true, billowFadeIn })).toThrow(
        /billowFadeIn.*0 <= start < end/,
      );
    }
  });

  it("lets blended surfaces show through billows without changing the default deck", () => {
    const classic = new Clouds();
    const banks = new Clouds({ billows: true });
    expect(classic.material.depthWrite).toBe(true);
    expect(banks.material.transparent).toBe(true);
    expect(banks.material.depthTest).toBe(true);
    expect(banks.material.depthWrite).toBe(false);
  });
});

describe("the sky and the cloud deck in the sun's shadow maps", () => {
  it("are marked never-casters by their own constructors", () => {
    expect(isMarkedNeverCaster(new Sky())).toBe(true);
    expect(isMarkedNeverCaster(new Clouds())).toBe(true);
    expect(isMarkedNeverCaster(new Mesh())).toBe(false);
  });

  it("sit out of every depth pass while the ground still casts", () => {
    {
      const scene = new Scene();
      const sky = new Sky();
      const clouds = new Clouds();
      clouds.position.y = 300;
      const ground = new Mesh(new BoxGeometry(), new MeshBasicNodeMaterial());
      ground.position.y = 70;
      scene.add(ground, sky, clouds);

      const seen = visibleDuringDepthPasses(scene, { sky, clouds, ground });

      expect(seen.ground.length).toBeGreaterThan(0);
      expect(seen.ground.every(Boolean)).toBe(true);
      expect(seen.clouds.some(Boolean)).toBe(false);
      expect(seen.sky.some(Boolean)).toBe(false);
      expect(clouds.visible && sky.visible && ground.visible).toBe(true);
    }
  });

  it("leaves an unmarked group that reaches the cascade drawn, as the deck was", () => {
    const scene = new Scene();
    const deck = new Mesh(new BoxGeometry(), new MeshBasicNodeMaterial());
    deck.position.y = 300;
    const marked = new Mesh(new BoxGeometry(), new MeshBasicNodeMaterial());
    markNeverCaster(marked);
    scene.add(deck, marked);

    const seen = visibleDuringDepthPasses(scene, { deck, marked });
    expect(seen.deck.every(Boolean)).toBe(true);
    expect(seen.marked.some(Boolean)).toBe(false);
  });
});
