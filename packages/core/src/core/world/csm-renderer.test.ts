import {
  BoxGeometry,
  type Camera,
  Group,
  InstancedMesh,
  Material,
  Matrix4,
  Mesh,
  MeshBasicNodeMaterial,
  NodeMaterial,
  Object3D,
  PerspectiveCamera,
  RenderTarget,
  Scene,
  Vector3,
  WebGPURenderer,
} from "three/webgpu";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CSMRenderer, shadowReachOf } from "./csm-renderer";
import { GpuTerrainBucket, GpuTerrainCulls } from "./gpu-terrain-bucket";
import type { NearShadowGrace } from "./outer-shadows";
import {
  BorrowedCasterScene,
  isMarkedNeverCaster,
  isNonCasterEffect,
  markNeverCaster,
} from "./shadow-casters";

function required<T>(value: T | null): T {
  if (value === null) throw new Error("Missing shadow resource");
  return value;
}

const SUN = new Vector3(-0.4, -1, 0.3).normalize();

type DrawCounter = { count: number; renderer: WebGPURenderer };

const makeRenderer = (): DrawCounter => {
  const counter = { count: 0 };
  const stub = {
    setRenderTarget: () => undefined,
    clear: () => undefined,
    render: () => {
      counter.count += 1;
    },
  };
  return {
    get count() {
      return counter.count;
    },
    renderer: stub as Partial<WebGPURenderer> as WebGPURenderer,
  } as DrawCounter & { readonly count: number };
};

const makeCamera = (position: Vector3, lookAt: Vector3) => {
  const camera = new PerspectiveCamera(75, 16 / 9, 0.1, 1000);
  camera.position.copy(position);
  camera.lookAt(lookAt);
  camera.updateMatrixWorld();
  return camera;
};

const drain = (
  csm: CSMRenderer,
  scene: Scene,
  counter: DrawCounter,
  slackMs = 0,
) => {
  // One far cascade lands per frame, so a fresh renderer needs a few frames
  // before every map has been drawn once and the flags are quiet.
  const camera = makeCamera(new Vector3(0, 40, 0), new Vector3(10, 40, 0));
  for (let i = 0; i < 8; i++) {
    csm.update(camera, SUN, camera.position);
    csm.render(counter.renderer, scene, [], 32, [], undefined, slackMs);
  }
};

describe("CSMRenderer redraw policy", () => {
  it("omits only visible leaves in an opaque pass and restores them before warmup", () => {
    const leaf = new Mesh(),
      parent = new Group(),
      dormant = new Mesh();
    parent.add(new Mesh());
    dormant.visible = false;
    const scene = new Scene();
    scene.add(leaf, parent, dormant);
    const csm = new CSMRenderer({
      forEachEmptyCaster: (_camera, omit) => {
        omit(leaf);
        omit(leaf);
        omit(parent);
        omit(dormant);
      },
    });
    const { renderer } = makeRenderer();
    const camera = makeCamera(new Vector3(0, 40, 0), new Vector3(10, 40, 0));
    const draw = () => {
      csm.update(camera, SUN, camera.position);
      csm.markAllCascadesForRender();
      csm.render(renderer, scene);
    };
    const visible: boolean[] = [];
    renderer.render = () => {
      expect(parent.visible).toBe(true);
      expect(dormant.visible).toBe(false);
      visible.push(leaf.visible);
    };
    draw();
    expect(visible.length).toBeGreaterThan(0);
    expect(visible.every((v) => !v)).toBe(true);
    expect(leaf.visible).toBe(true);
    visible.length = 0;
    csm.forceRender();
    draw();
    expect(visible.length).toBeGreaterThan(0);
    expect(visible.every(Boolean)).toBe(true);
    renderer.render = () => {
      throw new Error("draw failed");
    };
    expect(draw).toThrow("draw failed");
    expect(leaf.visible).toBe(true);
    expect(dormant.visible).toBe(false);
  });

  it("can sample a moving rig without walking the listener", () => {
    const rig = new Group();
    const camera = new PerspectiveCamera();
    const child = new Object3D();
    const walk = vi.spyOn(child, "updateMatrixWorld");
    rig.add(camera);
    camera.add(child);
    rig.position.x = 30;
    camera.position.x = 2;
    new CSMRenderer({ updateCameraChildrenOnCull: false }).update(camera, SUN);
    expect(walk).not.toHaveBeenCalled();
    expect(camera.matrixWorldInverse.elements[12]).toBe(-32);
    new CSMRenderer().update(camera, SUN);
    expect(walk).toHaveBeenCalledOnce();
  });

  it("does not redraw any cascade for camera rotation alone", () => {
    const csm = new CSMRenderer();
    const scene = new Scene();
    const counter = makeRenderer();
    drain(csm, scene, counter);
    const before = counter.count;

    const position = new Vector3(0, 40, 0);
    for (let frame = 0; frame < 30; frame++) {
      const angle = (frame / 30) * Math.PI * 2;
      const camera = makeCamera(
        position,
        new Vector3(Math.cos(angle) * 10, 40, Math.sin(angle) * 10),
      );
      csm.update(camera, SUN, position);
      csm.render(counter.renderer, scene);
    }

    expect(counter.count).toBe(before);
  });

  it("does not redraw for sub-texel player movement", () => {
    const csm = new CSMRenderer();
    const scene = new Scene();
    const counter = makeRenderer();
    drain(csm, scene, counter);
    const before = counter.count;

    for (let frame = 0; frame < 10; frame++) {
      const position = new Vector3(0.0002 * frame, 40, 0);
      const camera = makeCamera(position, new Vector3(10, 40, 0));
      csm.update(camera, SUN, position);
      csm.render(counter.renderer, scene);
    }

    expect(counter.count).toBe(before);
  });

  it("redraws when the player moves far enough to shift the snapped fit", () => {
    const csm = new CSMRenderer();
    const scene = new Scene();
    const counter = makeRenderer();
    drain(csm, scene, counter);
    const before = counter.count;

    const position = new Vector3(8, 40, 0);
    const camera = makeCamera(position, new Vector3(18, 40, 0));
    csm.update(camera, SUN, position);
    csm.render(counter.renderer, scene);

    expect(counter.count).toBeGreaterThan(before);
  });

  it("redraws the near cascade on every frame of a walk, so the walker's own shadow keeps up", () => {
    // The player's body casts into the near cascade through the scene pass,
    // and a shadow in a map moves only when the map is drawn again. A fit
    // held still across a walk (to save redrawing the terrain) left the
    // walker's shadow where it was until the next step of the fit. Anything
    // that holds a fit must still draw what moves every frame.
    const csm = new CSMRenderer();
    const scene = new Scene();
    const counter = makeRenderer();
    drain(csm, scene, counter);
    const before = csm.getDebugState().cascadeDrawCounts[0];

    const FRAMES = 120;
    const BLOCKS_PER_FRAME = 4.3 / 60;
    for (let frame = 1; frame <= FRAMES; frame++) {
      const position = new Vector3(frame * BLOCKS_PER_FRAME, 40, 0);
      const camera = makeCamera(
        position,
        position.clone().setX(position.x + 10),
      );
      csm.update(camera, SUN, position, 1, 1 / 60);
      csm.render(counter.renderer, scene);
    }

    expect(csm.getDebugState().cascadeDrawCounts[0] - before).toBe(FRAMES);
  });

  it("redraws every cascade after an accepted light step", () => {
    const csm = new CSMRenderer();
    const scene = new Scene();
    const counter = makeRenderer();
    drain(csm, scene, counter);
    const before = counter.count;

    const movedSun = new Vector3(-0.3, -1, 0.4).normalize();
    const position = new Vector3(0, 40, 0);
    for (let frame = 0; frame < 6; frame++) {
      const camera = makeCamera(position, new Vector3(10, 40, 0));
      csm.update(camera, movedSun, position);
      csm.render(counter.renderer, scene);
    }

    // Three cascades, at most one far map per frame: all of them land
    // within the window, none more than once.
    expect(counter.count).toBe(before + 3);
  });

  it("still honors explicit content marks while perfectly still", () => {
    const csm = new CSMRenderer();
    const scene = new Scene();
    const counter = makeRenderer();
    drain(csm, scene, counter);
    const before = counter.count;

    csm.markAllCascadesForRender();
    const position = new Vector3(0, 40, 0);
    for (let frame = 0; frame < 6; frame++) {
      const camera = makeCamera(position, new Vector3(10, 40, 0));
      csm.update(camera, SUN, position);
      csm.render(counter.renderer, scene);
    }

    expect(counter.count).toBe(before + 3);
  });

  it("keeps a deferred far cascade owed until it lands", () => {
    const csm = new CSMRenderer();
    const scene = new Scene();
    const counter = makeRenderer();
    drain(csm, scene, counter);

    // A big jump moves every cascade's fit at once; the one-far-per-frame
    // cap must spread the maps across frames without dropping any.
    const position = new Vector3(500, 40, 500);
    const perFrame: number[] = [];
    for (let frame = 0; frame < 4; frame++) {
      const start = counter.count;
      const camera = makeCamera(position, new Vector3(510, 40, 500));
      csm.update(camera, SUN, position);
      csm.render(counter.renderer, scene);
      perFrame.push(counter.count - start);
    }

    expect(perFrame[0]).toBe(2);
    expect(perFrame[1]).toBe(1);
    expect(perFrame[2]).toBe(0);
    expect(perFrame[3]).toBe(0);
  });
});

describe("CSMRenderer outer shadow refresh", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const fixture = (enabled = true, initialSlackMs = 0) => {
    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const csm = new CSMRenderer({
      outerShadowRefresh: enabled
        ? [
            { intervalMs: 32, maxTravel: 2 },
            { intervalMs: 80, maxTravel: 5 },
          ]
        : undefined,
    });
    const counter = makeRenderer();
    const scene = new Scene();
    drain(csm, scene, counter, initialSlackMs);
    const initial = csm.getDebugState().cascadeDrawCounts;
    expect(initial.every((count) => count > 0)).toBe(true);
    const actors: Object3D[] = [];
    const pools: Group[] = [];
    const bounds: null[] = [];
    const draw = (
      ms: number,
      x = 0,
      sun = SUN,
      slackMs = initialSlackMs,
      grace?: NearShadowGrace,
      renderDelayMs = 0,
    ) => {
      now = 1000 + ms;
      const p = new Vector3(x, 40, 0);
      csm.update(makeCamera(p, new Vector3(x + 10, 40, 0)), sun, p);
      now += renderDelayMs;
      csm.render(
        counter.renderer,
        scene,
        actors,
        32,
        pools,
        bounds,
        slackMs,
        grace,
      );
      return csm
        .getDebugState()
        .cascadeDrawCounts.map((n, i) => n - initial[i]);
    };
    return { csm, draw, actors, pools, bounds };
  };

  it("counts a delay between update and render against near shadow grace", () => {
    const { csm, draw } = fixture();
    const grace = { intervalMs: 14, maxTravel: 0.5 };
    // The map was young at update, but 26 ms old by the time of use.
    expect(draw(6, 0.25, SUN, 0, grace, 20)).toEqual([1, 0, 0]);
    // The replacement is just 1 ms old even though updates were 21 ms apart.
    csm.markAllCascadesForRender("terrain");
    expect(draw(27, 0.25, SUN, 0, grace)).toEqual([1, 0, 0]);
    expect(draw(28, 0.25, SUN, 0, grace)).toEqual([2, 0, 0]);
  });

  it.each(["default", "opt-in", "forced", "immediate", "travel", "age"])(
    "holds the nearest fit only for a permitted far pass (%s)",
    (mode) => {
      const { csm, draw } = fixture();
      const grace = { intervalMs: 14, maxTravel: 0.5 };
      const rule = mode === "default" ? grace : { ...grace, allowFarOnly: true };
      csm.markAllCascadesForRender("terrain");
      expect(draw(73, 0.25)).toEqual([1, 1, 0]);
      const near = csm.getCascadeMatrix(0)!.clone();
      csm.markAllCascadesForRender(mode === "immediate" ? "immediate" : "terrain");
      if (mode === "forced") csm.forceRender();
      const x = mode === "travel" ? 0.75 : 0.5;
      const at = mode === "age" ? 87 : 80;
      const held = mode === "opt-in";
      expect(draw(at, x, SUN, 0, rule)).toEqual([held ? 1 : 2, 1, 1]);
      expect(csm.getCascadeMatrix(0)!.equals(near)).toBe(held);
      if (held) {
        expect(draw(at + 1, x, SUN, 0, rule)).toEqual([2, 1, 1]);
        expect(csm.getCascadeMatrix(0)!.equals(near)).toBe(false);
      }
    },
  );

  it("omits actor traversal and pool culling for the far-only pass", () => {
    const { csm, draw, actors, pools, bounds } = fixture();
    const grace = { intervalMs: 14, maxTravel: 0.5, allowFarOnly: true };
    csm.markAllCascadesForRender("terrain");
    expect(draw(73, 0.25)).toEqual([1, 1, 0]);
    const actor = new Group();
    actor.userData.castsShadow = false;
    const visit = vi.spyOn(actor, "traverse");
    let reads = 0;
    Object.defineProperty(bounds, 0, {
      get: () => {
        reads++;
        return null;
      },
    });
    actors.push(actor);
    pools.push(new Group());
    expect(draw(80, 0.5, SUN, 0, grace)).toEqual([1, 1, 1]);
    expect(visit).not.toHaveBeenCalled();
    expect(reads).toBe(0);
    expect(actor.visible && pools[0].visible).toBe(true);
    expect(draw(81, 0.5, SUN, 0, grace)).toEqual([2, 1, 1]);
    expect(visit).toHaveBeenCalled();
    expect(reads).toBe(1);
  });

  it("keeps both draws pending when the ledger denies a far-only pass", () => {
    const { csm, draw } = fixture();
    const grace = { intervalMs: 14, maxTravel: 0.5, allowFarOnly: true };
    csm.markAllCascadesForRender("terrain");
    expect(draw(73, 0.25)).toEqual([1, 1, 0]);
    const charges: string[] = [];
    let grant = false;
    csm.attachShadowLedger({
      chargeCsmNear: () => charges.push("near"),
      requestCsmFar: () => {
        charges.push("far");
        return grant;
      },
    });
    csm.markAllCascadesForRender("terrain");
    expect(draw(80, 0.5, SUN, 0, grace)).toEqual([1, 1, 0]);
    expect(charges).toEqual(["far"]);
    grant = true;
    expect(draw(81, 0.5, SUN, 0, grace)).toEqual([2, 1, 1]);
    expect(charges).toEqual(["far", "near", "far"]);
  });

  it("keeps the last near map and projection paired for at most one busy pass", () => {
    const { csm, draw } = fixture();
    const busy = (ms: number, x: number) =>
      draw(ms, x, SUN, 0, { intervalMs: 14, maxTravel: 0.5 });
    const map = required(csm.getCascadeMatrix(0)).clone();
    expect(busy(6, 0.25)).toEqual([0, 0, 0]);
    expect(required(csm.getCascadeMatrix(0)).equals(map)).toBe(true);
    expect(busy(10, 0.25)).toEqual([1, 0, 0]);
    expect(required(csm.getCascadeMatrix(0)).equals(map)).toBe(false);
    csm.markAllCascadesForRender("terrain");
    expect(busy(12, 0.25)).toEqual([1, 0, 0]);
    expect(draw(13, 0.25)).toEqual([2, 0, 0]);
    expect(busy(18, 0.75)).toEqual([3, 0, 0]);
    expect(busy(32, 0.85)).toEqual([4, 1, 0]);
    expect(busy(46, 0.95)).toEqual([5, 1, 0]);
  });

  it("honours warmup, shared passes, immediate requests and bad limits", () => {
    const { csm, draw } = fixture();
    const busy = (ms: number, x: number, maxTravel = 1, intervalMs = 14) =>
      draw(ms, x, SUN, 0, { intervalMs, maxTravel });
    expect(busy(1, 0.1, -1)).toEqual([1, 0, 0]);
    expect(busy(2, 0.2, Infinity)).toEqual([2, 0, 0]);
    expect(busy(3, 0.3, 1, NaN)).toEqual([3, 0, 0]);
    expect(busy(4, 0.4, 1, Infinity)).toEqual([4, 0, 0]);
    csm.forceRender();
    expect(busy(6, 0.5)).toEqual([5, 1, 0]);
    csm.markAllCascadesForRender();
    expect(busy(8, 0.5)).toEqual([6, 1, 1]);
    expect(busy(9, 0.6)).toEqual([7, 2, 1]);
    csm.markAllCascadesDirty();
    expect(busy(11, 0.6)).toEqual([8, 2, 2]);
  });

  it("can force terrain work on a busy stationary frame", () => {
    const { csm, draw } = fixture(true);
    const rule = { intervalMs: 15, maxTravel: 1 };
    // A stationary frame needs no draw at the resolved fit.
    expect(draw(3, 0, SUN, 0, rule)).toEqual([0, 0, 0]);
    csm.markAllCascadesForRender("terrain");
    csm.forceRender();
    expect(draw(5, 0, SUN, 0, rule)).toEqual([1, 1, 0]);
  });

  it("counts travel and elapsed time from the last granted draw", () => {
    const { csm, draw } = fixture();
    let granted = false;
    csm.attachShadowLedger({
      chargeCsmNear: () => {},
      requestCsmFar: () => granted,
    });
    const previous = required(csm.getCascadeMatrix(1)).clone();
    expect(draw(4, 1)).toEqual([1, 0, 0]);
    expect(draw(8, 2)).toEqual([2, 0, 0]);
    expect(required(csm.getCascadeMatrix(1)).equals(previous)).toBe(true);
    granted = true;
    expect(draw(12, 2)).toEqual([2, 1, 0]);
    expect(required(csm.getCascadeMatrix(1)).equals(previous)).toBe(false);
    expect(draw(43, 3)).toEqual([3, 1, 0]);
    expect(draw(44, 3)).toEqual([3, 2, 0]);
    expect(draw(80, 3)).toEqual([3, 2, 1]);
  });

  it("adds slack only on the requesting frame and keeps the original anchor", () => {
    const { csm, draw } = fixture();
    csm.markAllCascadesForRender("terrain");
    expect(draw(32, 0, SUN, 12)).toEqual([1, 0, 0]);
    expect(draw(43, 0, SUN, 12)).toEqual([1, 0, 0]);
    expect(draw(44, 0, SUN, 12)).toEqual([1, 1, 0]);
    csm.markAllCascadesForRender("terrain");
    expect(draw(76, 0, SUN, 12)).toEqual([2, 1, 0]);
    expect(draw(77)).toEqual([2, 2, 0]);
    expect(draw(80)).toEqual([2, 2, 1]);
  });

  it("bounds continuous slack independently for each scheduled map", () => {
    const { csm, draw } = fixture(true, 1000);
    csm.markAllCascadesForRender("terrain");
    expect(draw(63)).toEqual([1, 0, 0]);
    expect(draw(64)).toEqual([1, 1, 0]);
    expect(draw(159)).toEqual([1, 1, 0]);
    expect(draw(160)).toEqual([1, 1, 1]);
  });

  it.each([-1, NaN, Infinity, -Infinity, 0])(
    "keeps the normal interval for slack %s",
    (slack) => {
      const { csm, draw } = fixture();
      csm.markAllCascadesForRender("terrain");
      expect(draw(31, 0, SUN, slack)).toEqual([1, 0, 0]);
      expect(draw(32, 0, SUN, slack)).toEqual([1, 1, 0]);
    },
  );

  it("does not introduce pacing on an unconfigured renderer", () => {
    const { csm, draw } = fixture(false);
    csm.markAllCascadesForRender("terrain");
    expect(draw(1, 0, SUN, 12)).toEqual([1, 1, 0]);
    expect(draw(2, 0, SUN, 12)).toEqual([1, 1, 1]);
  });

  it.each([0, 12])(
    "alternates outer grants at the travel limit with %s ms slack",
    (slack) => {
      const { csm, draw } = fixture(true, slack);
      for (let i = 1; i <= 8; i++) {
        csm.markAllCascadesForRender("terrain");
        expect(draw(i * 8, i * 5)).toEqual([
          i,
          Math.ceil(i / 2),
          Math.floor(i / 2),
        ]);
      }
    },
  );

  it("coalesces terrain and finishes both pending maps after stopping", () => {
    const { csm, draw } = fixture();
    for (let i = 1; i <= 3; i++) {
      csm.markAllCascadesForRender("terrain");
      expect(draw(i * 8)).toEqual([i, 0, 0]);
    }
    expect(draw(32)).toEqual([3, 1, 0]);
    expect(draw(80)).toEqual([3, 1, 1]);
    expect(draw(160)).toEqual([3, 1, 1]);
  });

  it("bypasses the wait for warmup, explicit marks and a settled sun", () => {
    const { csm, draw } = fixture(true, 12);
    csm.markAllCascadesForRender("terrain");
    csm.forceRender();
    const warm = draw(1);
    expect(warm[1] + warm[2]).toBe(1);
    csm.forceRender();
    expect(draw(2)).toEqual([1, 1, 1]);
    csm.markAllCascadesForRender();
    draw(3);
    expect(draw(4)).toEqual([2, 2, 2]);
    const moved = new Vector3(-0.3, -1, 0.4).normalize();
    draw(5, 0, moved);
    draw(6, 0, moved);
    expect(draw(7, 0, moved)).toEqual([3, 3, 3]);
  });

  it.each([true, false])("refreshes moving casters with pacing=%s", (on) => {
    const { csm, draw } = fixture(on);
    for (let i = 0; i < 3; i++) csm.markCascadesForEntityRender();
    expect(draw(8)).toEqual([1, 0, 0]);
    expect(draw(80)).toEqual([1, on ? 1 : 0, 0]);
  });
});

describe("CSMRenderer texel snapping", () => {
  it("keeps the shadow grid locked to the world as the camera moves", () => {
    // The light-space cascade centre snaps to the texel grid, so the grid
    // only ever shifts by whole texels: a fixed world point stays at the same
    // place within its shadow-map texel as the player walks. Snapping in the
    // wrong basis lets that place crawl, which shimmers shadow edges.
    const csm = new CSMRenderer();
    const scene = new Scene();
    const counter = makeRenderer();
    // Let the accepted light direction settle before measuring, so only the
    // player's movement moves the fit.
    drain(csm, scene, counter);
    const size = (required(csm.getShadowMap(0)).image as { width: number })
      .width;
    const point = new Vector3(3.7, 40, -2.1);

    const texel = (x: number): [number, number] => {
      const position = new Vector3(x, 40, 0);
      csm.update(
        makeCamera(position, new Vector3(x + 10, 40, 0)),
        SUN,
        position,
      );
      csm.render(counter.renderer, scene);
      const ndc = point.clone().applyMatrix4(required(csm.getCascadeMatrix(0)));
      return [(ndc.x * 0.5 + 0.5) * size, (ndc.y * 0.5 + 0.5) * size];
    };

    const base = texel(0);
    // A walk of a few texels per step: the point's texel coordinate shifts by
    // whole texels every step, never a drifting fraction.
    for (let step = 1; step <= 8; step++) {
      const [tx, ty] = texel(step * 0.37);
      const dx = tx - base[0];
      const dy = ty - base[1];
      expect(Math.abs(dx - Math.round(dx))).toBeLessThan(1e-3);
      expect(Math.abs(dy - Math.round(dy))).toBeLessThan(1e-3);
    }
  });
});

describe("CSMRenderer forced renders", () => {
  it("draws faded shadows only when forced, refitted to the light as it stands", () => {
    const csm = new CSMRenderer();
    const scene = new Scene();
    const counter = makeRenderer();
    const position = new Vector3(0, 40, 0);
    const camera = makeCamera(position, new Vector3(10, 40, 0));
    // A join at dusk: the shadows have faded and the light has moved on
    // from where the cascades were first fitted.
    const duskSun = new Vector3(0.6, -0.4, 0.2).normalize();
    for (let frame = 0; frame < 6; frame++) {
      csm.update(camera, duskSun, position, 0.05);
      csm.render(counter.renderer, scene);
    }
    expect(counter.count).toBe(0);
    expect(csm.lightLagRadians).toBeGreaterThan(0.01);

    for (let frame = 0; frame < 6; frame++) {
      csm.update(camera, duskSun, position, 0.05);
      csm.forceRender();
      csm.render(counter.renderer, scene);
    }
    expect(counter.count).toBe(3);
    expect(csm.lightLagRadians).toBe(0);

    // The force lasts one pass: owed draws wait again while faded.
    csm.markAllCascadesForRender();
    csm.update(camera, duskSun, position, 0.05);
    csm.render(counter.renderer, scene);
    expect(counter.count).toBe(3);
  });
});

describe("CSMRenderer light tracking", () => {
  // A twenty-minute day, held high enough that the sun is never clamped:
  // the direction turns at its fastest, about 0.005 rad/s.
  const DAY_SECONDS = 1200;
  const sunAt = (seconds: number) => {
    const angle = 0.8 + (seconds / DAY_SECONDS) * Math.PI * 2;
    return new Vector3(Math.cos(angle), Math.sin(angle), 0.3).normalize();
  };

  // A cascade's clip depth climbs away from the light, so the depth row of
  // its matrix points back down the light it was drawn with.
  const drawnLight = (csm: CSMRenderer, cascade: number) => {
    const e = (csm.getCascadeMatrix(cascade) as Matrix4).elements;
    return new Vector3(e[2], e[6], e[10]).normalize().negate();
  };

  // One accepted step (a 0.01 chord) plus a couple of frames of drift.
  const STEP_TOLERANCE = 0.0125;

  const position = new Vector3(0, 40, 0);
  const camera = makeCamera(position, new Vector3(10, 40, 0));

  /** Worst angle between any cascade's map and the live sun, per frame. */
  const followDay = (
    csm: CSMRenderer,
    frames: { worldSeconds: number; cascadeSeconds?: number }[],
  ) => {
    const scene = new Scene();
    const counter = makeRenderer();
    let seconds = 0;
    let worst = 0;
    for (const frame of frames) {
      seconds += frame.worldSeconds;
      const sun = sunAt(seconds);
      csm.update(camera, sun, position, 1, frame.cascadeSeconds);
      csm.render(counter.renderer, scene);
      // The first maps land over the opening frames.
      if (seconds < 1) continue;
      for (let cascade = 0; cascade < csm.numCascades; cascade++) {
        worst = Math.max(worst, drawnLight(csm, cascade).angleTo(sun));
      }
    }
    return worst;
  };

  const steadyFrames = (fps: number, seconds: number) =>
    Array.from({ length: Math.round(fps * seconds) }, () => ({
      worldSeconds: 1 / fps,
      cascadeSeconds: 1 / fps,
    }));

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([30, 60, 120])(
    "keeps every cascade on the sun through a day's drift at %i fps",
    (fps) => {
      const worst = followDay(new CSMRenderer(), steadyFrames(fps, 120));
      expect(worst).toBeLessThan(STEP_TOLERANCE);
    },
  );

  it("shrugs off jitter between the world clock and the cascade update", () => {
    // The clock advances by the world's frame delta; the cascades measure
    // theirs between their own calls, a couple of milliseconds either side.
    const frames = Array.from({ length: 120 * 120 }, (_, i) => ({
      worldSeconds: 1 / 120,
      cascadeSeconds: 1 / 120 + (i % 2 === 0 ? 0.002 : -0.002),
    }));
    expect(followDay(new CSMRenderer(), frames)).toBeLessThan(STEP_TOLERANCE);
  });

  it("measures its own frame time when the caller passes none", () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (now += 1000 / 30));
    const frames = Array.from({ length: 30 * 120 }, () => ({
      worldSeconds: 1 / 30,
    }));
    expect(followDay(new CSMRenderer(), frames)).toBeLessThan(STEP_TOLERANCE);
  });

  it.each([30, 60, 120])(
    "leaves a fast swing for the first calm frame at %i fps",
    (fps) => {
      const csm = new CSMRenderer();
      const scene = new Scene();
      const counter = makeRenderer();
      const frameSeconds = 1 / fps;
      const light = sunAt(0);
      for (let frame = 0; frame < 8; frame++) {
        csm.update(camera, light, position, 1, frameSeconds);
        csm.render(counter.renderer, scene);
      }
      const drawsBefore = counter.count;

      // The dusk handoff's pace, twenty times the day's drift, for two
      // seconds: no map is redrawn to chase it.
      const axis = new Vector3(0, 0, 1);
      for (let frame = 0; frame < fps * 2; frame++) {
        light.applyAxisAngle(axis, 0.1 * frameSeconds);
        csm.update(camera, light, position, 1, frameSeconds);
        csm.render(counter.renderer, scene);
      }
      expect(counter.count).toBe(drawsBefore);
      expect(csm.lightLagRadians).toBeGreaterThan(0.15);

      // The first calm frame takes the settled light, and every map follows.
      for (let frame = 0; frame < 4; frame++) {
        csm.update(camera, light, position, 1, frameSeconds);
        csm.render(counter.renderer, scene);
      }
      expect(csm.lightLagRadians).toBeCloseTo(0, 6);
      expect(counter.count).toBe(drawsBefore + 3);
      for (let cascade = 0; cascade < csm.numCascades; cascade++) {
        expect(drawnLight(csm, cascade).angleTo(light)).toBeLessThan(1e-4);
      }
    },
  );
});

type DrawnMesh = { object: Object3D; material: Material };
type RenderCall = { target: RenderTarget | null; drawn: DrawnMesh[] };

// A renderer stub that resolves each render call the way three does: walk
// the visible graph from the rendered root and, for a Scene root, replace
// every overridable material with the scene's override material.
const makeRecordingRenderer = () => {
  let target: RenderTarget | null = null;
  const calls: RenderCall[] = [];
  const stub = {
    setRenderTarget: (next: RenderTarget | null) => {
      target = next;
    },
    clear: () => undefined,
    render: (root: Object3D) => {
      const override = (root as Scene).isScene
        ? (root as Scene).overrideMaterial
        : null;
      const drawn: DrawnMesh[] = [];
      const visit = (object: Object3D) => {
        if (!object.visible) return;
        const { material } = object as Mesh;
        if ((object as Mesh).isMesh && material && !Array.isArray(material)) {
          drawn.push({
            object,
            material: override && material.allowOverride ? override : material,
          });
        }
        for (const child of object.children) visit(child);
      };
      visit(root);
      calls.push({ target, drawn });
    },
  };
  return {
    renderer: stub as Partial<WebGPURenderer> as WebGPURenderer,
    calls,
  };
};

const makeCasterScene = () => {
  const scene = new Scene();
  const terrain = new Mesh(new BoxGeometry(), new MeshBasicNodeMaterial());
  scene.add(terrain);

  const entities = new Group();
  scene.add(entities);
  const nearEntity = new Group();
  nearEntity.position.set(2, 40, 1);
  const nearBody = new Mesh(new BoxGeometry(), new MeshBasicNodeMaterial());
  nearEntity.add(nearBody);
  const farEntity = new Group();
  farEntity.position.set(45, 40, 0);
  const farBody = new Mesh(new BoxGeometry(), new MeshBasicNodeMaterial());
  farEntity.add(farBody);
  entities.add(nearEntity, farEntity);

  const poolRoot = new Group();
  scene.add(poolRoot);
  const pool = new Group();
  poolRoot.add(pool);
  const creatures = new InstancedMesh(
    new BoxGeometry(),
    new MeshBasicNodeMaterial(),
    4,
  );
  creatures.count = 1;
  creatures.setMatrixAt(0, new Matrix4().makeTranslation(3, 40, -2));
  const skinnedDepth = new NodeMaterial();
  creatures.customDepthMaterial = skinnedDepth;
  pool.add(creatures);

  const rain = new Mesh(
    new BoxGeometry(),
    new MeshBasicNodeMaterial({ transparent: true, depthWrite: false }),
  );
  scene.add(rain);

  return {
    scene,
    terrain,
    entities,
    nearEntity,
    nearBody,
    farEntity,
    farBody,
    poolRoot,
    pool,
    creatures,
    skinnedDepth,
    rain,
  };
};

const drawsOf = (calls: RenderCall[], object: Object3D) =>
  calls.flatMap((call) => call.drawn.filter((d) => d.object === object));

const cascadeCalls = (csm: CSMRenderer, calls: RenderCall[], cascade: number) =>
  calls.filter(
    (call) => call.target?.depthTexture === csm.getShadowMap(cascade),
  );

const renderShadowFrame = (
  csm: CSMRenderer,
  fixture: ReturnType<typeof makeCasterScene>,
  renderer: WebGPURenderer,
) => {
  const position = new Vector3(0, 40, 0);
  const camera = makeCamera(position, new Vector3(10, 40, 0));
  csm.update(camera, SUN, position);
  csm.markCascadesForEntityRender();
  csm.hideNonCasters(fixture.scene);
  try {
    csm.render(
      renderer,
      fixture.scene,
      [fixture.nearEntity, fixture.farEntity],
      32,
      [fixture.pool],
    );
  } finally {
    csm.restoreNonCasters();
  }
};

describe("CSMRenderer cascade depth range", () => {
  it("keeps ground far up-sun of a deep player inside every cascade", () => {
    const csm = new CSMRenderer();
    const scene = new Scene();
    const counter = makeRenderer();
    const towardSun = new Vector3(0.4, 1, 0.3).normalize();
    const player = new Vector3(0, -100, 0);
    const camera = makeCamera(player, new Vector3(10, -100, 0));
    for (let i = 0; i < 8; i++) {
      csm.update(camera, towardSun, player);
      csm.render(counter.renderer, scene);
    }

    // The surface over a 100-block shaft, along the sun ray to the player:
    // it shades the shaft's floor, so it has to draw into the near map.
    const surface = player
      .clone()
      .addScaledVector(towardSun, 100 / towardSun.y);
    for (let i = 0; i < 3; i++) {
      const ndc = surface
        .clone()
        .applyMatrix4(required(csm.getCascadeMatrix(i)));
      expect(ndc.z).toBeGreaterThan(-1);
      expect(ndc.z).toBeLessThan(1);
      const receiver = player
        .clone()
        .applyMatrix4(required(csm.getCascadeMatrix(i)));
      expect(receiver.z).toBeGreaterThan(-1);
      expect(receiver.z).toBeLessThan(1);
    }
  });
});

describe("CSMRenderer dynamic casters", () => {
  it("draws each near caster once per near cascade, pools posed", () => {
    const csm = new CSMRenderer({ entityShadowFrameInterval: 1 });
    const fixture = makeCasterScene();
    csm.addShadowExclusion(fixture.poolRoot);
    const recording = makeRecordingRenderer();

    let moves = 0;
    const count = () => (moves += 1);
    fixture.entities.addEventListener("childadded", count);
    fixture.entities.addEventListener("childremoved", count);

    renderShadowFrame(csm, fixture, recording.renderer);

    // The first frame draws the near cascade and the first far one.
    for (const cascade of [0, 1]) {
      const calls = cascadeCalls(csm, recording.calls, cascade);
      expect(drawsOf(calls, fixture.terrain)).toHaveLength(1);
      const near = drawsOf(calls, fixture.nearBody);
      expect(near).toHaveLength(1);
      expect(near[0].material).toBe(csm.casterDepthMaterial);
      const creatures = drawsOf(calls, fixture.creatures);
      expect(creatures).toHaveLength(1);
      expect(creatures[0].material).toBe(fixture.skinnedDepth);
      expect(drawsOf(calls, fixture.rain)).toHaveLength(0);
    }
    // Beyond the entity shadow distance: left to the scene pass as before.
    expect(
      drawsOf(cascadeCalls(csm, recording.calls, 0), fixture.farBody),
    ).toHaveLength(1);

    expect(moves).toBe(0);
    expect(fixture.nearEntity.parent).toBe(fixture.entities);
    expect(fixture.creatures.material).toBeInstanceOf(MeshBasicNodeMaterial);
    expect(fixture.skinnedDepth.allowOverride).toBe(true);
    expect(fixture.poolRoot.visible).toBe(true);
    expect(fixture.pool.visible).toBe(true);
    expect(fixture.nearEntity.visible).toBe(true);
    expect(fixture.rain.visible).toBe(true);
  });

  it("draws a caster with a reach from as far as its body reaches", () => {
    // Its origin is past the entity shadow distance; its body is not.
    const far = (reach?: number) => {
      const csm = new CSMRenderer({ entityShadowFrameInterval: 1 });
      const fixture = makeCasterScene();
      csm.addShadowExclusion(fixture.poolRoot);
      if (reach !== undefined) fixture.farEntity.userData.shadowReach = reach;
      const recording = makeRecordingRenderer();
      renderShadowFrame(csm, fixture, recording.renderer);
      // Drawn once either way: with the terrain in the scene pass, or
      // without it among the moving casters.
      const drew = cascadeCalls(csm, recording.calls, 0).filter((call) =>
        call.drawn.some((d) => d.object === fixture.farBody),
      );
      expect(drew).toHaveLength(1);
      return !drew[0].drawn.some((d) => d.object === fixture.terrain);
    };
    // A body thirty blocks long, forty-five off: a moving caster.
    expect(far(30)).toBe(true);
    // Too short to reach, and with none: the scene pass's, as before.
    expect(far(5)).toBe(false);
    expect(far()).toBe(false);
    expect(shadowReachOf(new Group())).toBe(0);
  });

  it("never draws a pool with the generic depth material", () => {
    const csm = new CSMRenderer({ entityShadowFrameInterval: 1 });
    const fixture = makeCasterScene();
    csm.addShadowExclusion(fixture.poolRoot);
    const recording = makeRecordingRenderer();

    // No near caster: the frame loop passes no entities and no pools.
    const position = new Vector3(0, 40, 0);
    const camera = makeCamera(position, new Vector3(10, 40, 0));
    for (let frame = 0; frame < 4; frame++) {
      csm.update(camera, SUN, position);
      csm.hideNonCasters(fixture.scene);
      csm.render(recording.renderer, fixture.scene, [], 32, []);
      csm.restoreNonCasters();
    }

    // Every cascade was drawn, and no creature landed in any of them in
    // its bind pose (nor posed: nobody is near enough to cast).
    for (const cascade of [0, 1, 2]) {
      expect(
        cascadeCalls(csm, recording.calls, cascade).length,
      ).toBeGreaterThan(0);
    }
    expect(drawsOf(recording.calls, fixture.creatures)).toHaveLength(0);
  });
});

describe("CSMRenderer never-casters", () => {
  it("hides a never-caster from every depth pass", () => {
    {
      const csm = new CSMRenderer({ entityShadowFrameInterval: 1 });
      const scene = new Scene();
      const ground = new Mesh(new BoxGeometry(), new MeshBasicNodeMaterial());
      const farLayer = new Group();
      const farTile = new Mesh(new BoxGeometry(), new MeshBasicNodeMaterial());
      farLayer.add(farTile);
      scene.add(ground, farLayer);
      csm.addNeverCaster(farLayer);

      const seen: boolean[] = [];
      const stub = {
        setRenderTarget: () => undefined,
        clear: () => undefined,
        render: () => {
          seen.push(farLayer.visible);
        },
      } as Partial<WebGPURenderer> as WebGPURenderer;
      const position = new Vector3(0, 40, 0);
      const camera = makeCamera(position, new Vector3(10, 40, 0));
      csm.update(camera, SUN, position);
      csm.hideNonCasters(scene);
      try {
        csm.render(stub, scene);
      } finally {
        csm.restoreNonCasters();
      }

      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((visible) => !visible)).toBe(true);
      expect(farLayer.visible).toBe(true);
      expect(ground.visible).toBe(true);
    }
  });

  it("keeps never-casters out of a pass the host never bracketed", () => {
    const csm = new CSMRenderer({ entityShadowFrameInterval: 1 });
    const scene = new Scene();
    const ground = new Mesh(new BoxGeometry(), new MeshBasicNodeMaterial());
    const farLayer = new Group();
    farLayer.add(new Mesh(new BoxGeometry(), new MeshBasicNodeMaterial()));
    const deck = new Group();
    deck.add(new Mesh(new BoxGeometry(), new MeshBasicNodeMaterial()));
    markNeverCaster(deck);
    scene.add(ground, farLayer, deck);
    csm.addNeverCaster(farLayer);

    const seen: { far: boolean; deck: boolean; ground: boolean }[] = [];
    const stub = {
      setRenderTarget: () => undefined,
      clear: () => undefined,
      render: () => {
        seen.push({
          far: farLayer.visible,
          deck: deck.visible,
          ground: ground.visible,
        });
      },
    } as Partial<WebGPURenderer> as WebGPURenderer;
    const position = new Vector3(0, 40, 0);
    const camera = makeCamera(position, new Vector3(10, 40, 0));
    csm.update(camera, SUN, position);
    csm.render(stub, scene);

    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => !s.far && !s.deck && s.ground)).toBe(true);
    expect(farLayer.visible && deck.visible && ground.visible).toBe(true);
  });
});

describe("isMarkedNeverCaster", () => {
  it("reads the mark by the key other packages write it under", () => {
    // `@voxelize/particles` marks its shadowless layers without importing this.
    const effects = new Group();
    expect(isMarkedNeverCaster(effects)).toBe(false);
    effects.userData.isNeverCaster = true;
    expect(isMarkedNeverCaster(effects)).toBe(true);
  });
});

describe("isNonCasterEffect", () => {
  it("flags transparent, depth-less effects only", () => {
    const effect = new Mesh(
      new BoxGeometry(),
      new MeshBasicNodeMaterial({ transparent: true, depthWrite: false }),
    );
    const solid = new Mesh(new BoxGeometry(), new MeshBasicNodeMaterial());
    const optedIn = new Mesh(
      new BoxGeometry(),
      new MeshBasicNodeMaterial({ transparent: true, depthWrite: false }),
    );
    (optedIn.material as Material).userData.castsShadow = true;
    const mixed = new Mesh(new BoxGeometry(), [
      new MeshBasicNodeMaterial({ transparent: true, depthWrite: false }),
      new MeshBasicNodeMaterial(),
    ]);

    expect(isNonCasterEffect(effect)).toBe(true);
    expect(isNonCasterEffect(solid)).toBe(false);
    expect(isNonCasterEffect(optedIn)).toBe(false);
    expect(isNonCasterEffect(mixed)).toBe(false);
    expect(isNonCasterEffect(new Group())).toBe(false);
  });
});

describe("BorrowedCasterScene", () => {
  it("draws casters where they live, with the override, and hands them back", () => {
    const world = new Scene();
    const parent = new Group();
    parent.position.set(10, 0, 0);
    world.add(parent);
    const body = new Mesh(new BoxGeometry(), new MeshBasicNodeMaterial());
    parent.add(body);
    const posed = new Mesh(new BoxGeometry(), new NodeMaterial());
    posed.material.allowOverride = false;
    world.add(posed);

    const { renderer, calls } = makeRecordingRenderer();
    const batch = new BorrowedCasterScene();
    const override = new NodeMaterial();
    const listened: string[] = [];
    parent.addEventListener("childremoved", () => listened.push("removed"));
    batch.render(renderer, new PerspectiveCamera(), [body, posed], override);

    expect(calls).toHaveLength(1);
    expect(calls[0].drawn.map((d) => d.object)).toEqual([body, posed]);
    expect(calls[0].drawn[0].material).toBe(override);
    expect(calls[0].drawn[1].material).toBe(posed.material);
    expect(body.parent).toBe(parent);
    expect(posed.parent).toBe(world);
    expect(listened).toEqual([]);
    expect(batch.scene.children).toEqual([]);
    expect(batch.scene.overrideMaterial).toBeNull();
  });

  // three's pmndrs-era renderer ran with autoClear off for good; ours keeps
  // three's default (on), and a render that clears would leave a near
  // cascade holding the borrowed casters alone, without the static world
  // the scene pass drew before them.
  it("draws into the target as it is, never clearing it", () => {
    const seen: boolean[] = [];
    const renderer = {
      autoClear: true,
      render() {
        seen.push(this.autoClear);
      },
    } as unknown as WebGPURenderer;
    const caster = new Mesh(new BoxGeometry(), new MeshBasicNodeMaterial());
    new BorrowedCasterScene().render(
      renderer,
      new PerspectiveCamera(),
      [caster],
      null,
    );
    expect(seen).toEqual([false]);
    expect(renderer.autoClear).toBe(true);
  });

  it("refreshes world matrices from the real parent only when asked", () => {
    const world = new Scene();
    const parent = new Group();
    parent.position.set(10, 0, 0);
    world.add(parent);
    world.updateMatrixWorld();
    const caster = new Object3D();
    parent.add(caster);
    caster.position.set(0, 5, 0);

    const { renderer } = makeRecordingRenderer();
    const batch = new BorrowedCasterScene();
    const eye = new PerspectiveCamera();
    const at = new Vector3();

    batch.render(renderer, eye, [caster], null);
    expect(at.setFromMatrixPosition(caster.matrixWorld).y).toBe(0);

    batch.render(renderer, eye, [caster], null, true);
    at.setFromMatrixPosition(caster.matrixWorld);
    expect([at.x, at.y, at.z]).toEqual([10, 5, 0]);
  });
});

describe("CSMRenderer translucent caster layer", () => {
  type Draw = { target: string; object: string; material: string };
  /**
   * A renderer whose scene renders call the installed render-object
   * function for every mesh in the scene, as three's lists would.
   */
  const makeLayerRenderer = () => {
    const draws: Draw[] = [];
    let target: RenderTarget | null = null;
    let renderObjectFunction: ((...args: unknown[]) => void) | null = null;
    const stub = {
      autoClear: true,
      autoClearColor: true,
      autoClearDepth: true,
      autoClearStencil: true,
      setRenderTarget: (next: RenderTarget | null) => {
        target = next;
      },
      getRenderTarget: () => target,
      cameras: [] as unknown[],
      getClearDepth: () => 1,
      clear: () => undefined,
      getClearColor: (color: { set: (v: number) => unknown }) => color,
      getClearAlpha: () => 1,
      setClearColor: () => undefined,
      getRenderObjectFunction: () => renderObjectFunction,
      setRenderObjectFunction: (fn: ((...args: unknown[]) => void) | null) => {
        renderObjectFunction = fn;
      },
      renderObject: (
        object: Object3D,
        _s: unknown,
        _c: unknown,
        _g: unknown,
        material: Material,
      ) => {
        draws.push({
          target: target?.texture.name ?? "screen",
          object: object.name,
          material: material.name,
        });
      },
      render: (scene: Scene) => {
        const name = target?.texture.name ?? "screen";
        const renderObject = renderObjectFunction;
        if (!renderObject) {
          draws.push({ target: name, object: "scene", material: "depth" });
          return;
        }
        scene.traverse((object) => {
          const mesh = object as Mesh;
          if (!mesh.isMesh || !mesh.visible) return;
          renderObject(
            object,
            scene,
            null,
            mesh.geometry,
            mesh.material,
            null,
            null,
            null,
            "default",
          );
        });
      },
    };
    return { draws, renderer: stub as unknown as WebGPURenderer };
  };

  const pane = (name: string) => {
    const material = new MeshBasicNodeMaterial();
    material.name = `${name}-material`;
    const mesh = new Mesh(new BoxGeometry(), material);
    mesh.name = name;
    return mesh;
  };

  it("keeps both glass projections attached to their maps on a far-only draw", () => {
    let now = 1000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const csm = new CSMRenderer({
      outerShadowRefresh: [
        { intervalMs: 32, maxTravel: 2 },
        { intervalMs: 80, maxTravel: 5 },
      ],
      retainOuterTransmittance: true,
      pairTranslucentPasses: true,
    });
    try {
      const scene = new Scene();
      scene.add(pane("window"));
      const { draws, renderer } = makeLayerRenderer();
      const glass = new MeshBasicNodeMaterial();
      glass.name = "glass";
      const lattice = new MeshBasicNodeMaterial();
      lattice.name = "lattice";
      csm.setTranslucentCasters({
        materialFor: () => glass,
        latticeMaterialFor: () => lattice,
      });
      drain(csm, scene, { renderer, count: 0 });
      const grace = { intervalMs: 14, maxTravel: 0.5, allowFarOnly: true };
      const frame = (ms: number, hold = true) => {
        now = 1000 + ms;
        draws.length = 0;
        csm.markAllCascadesForRender("terrain");
        const eye = new Vector3(ms / 100, 40, 0);
        csm.update(makeCamera(eye, new Vector3(10, 40, 0)), SUN, eye);
        csm.render(renderer, scene, [], 32, [], undefined, 0, hold ? grace : undefined);
        return draws.filter((d) => d.object === "window").map((d) => d.material);
      };
      // At 32 ms the second map is due. The pair must still draw together.
      expect(frame(31, false)).toEqual(["glass", "lattice"]);
      expect(frame(32)).toEqual(["glass", "lattice", "glass", "lattice"]);
      expect(frame(73)).toEqual(["glass", "lattice", "glass", "lattice"]);
      expect(frame(80)).toEqual([]);
      expect(draws.map((d) => d.material)).toEqual(["depth"]);
      // The next near draw retains the second camera's glass.
      expect(frame(81)).toEqual(["glass", "lattice"]);
    } finally {
      clock.mockRestore();
      csm.dispose();
    }
  });

  it.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ])(
    "retains only a matching outer projection (lattice %s, paired %s)",
    (lattice, paired) => {
      const csm = new CSMRenderer({
        cascades: 2,
        retainOuterTransmittance: true,
        pairTranslucentPasses: paired,
        outerShadowRefresh: [{ intervalMs: 100000, maxTravel: 4 }],
      });
      const scene = new Scene();
      scene.add(pane("window"));
      const { renderer } = makeLayerRenderer();
      const visits: string[] = [];
      const render = renderer.render.bind(renderer);
      let interrupt = false;
      renderer.render = ((object: Scene, camera: Camera) => {
        const target = renderer.getRenderTarget();
        if (target?.texture.name === "csm-translucent") {
          const region = target.viewport.x / target.viewport.z;
          if (object === scene) {
            expect(target.viewport.z).toBe(target.height);
            expect(renderer.autoClearDepth).toBe(renderer.autoClearColor);
            visits.push((renderer.autoClearColor ? "full" : "draw") + region);
          } else {
            const mesh = object as unknown as Mesh;
            const material = mesh.material as NodeMaterial;
            // Only the paired geometry can safely draw over the whole atlas.
            const both = paired && target.width === target.height * 4;
            expect(target.viewport.z).toBe(both ? target.width : target.height);
            expect(mesh.geometry.getAttribute("position").count).toBe(
              both ? 12 : 3,
            );
            expect(renderer.getRenderObjectFunction()).toBeNull();
            expect(renderer.autoClear).toBe(false);
            expect(material.fragmentNode).toBeTruthy();
            expect(material.colorWrite && material.depthWrite).toBe(true);
            visits.push(`clear${region}`);
            if (interrupt) throw new Error("interrupted");
          }
        }
        return render(object, camera);
      }) as typeof renderer.render;
      const material = new MeshBasicNodeMaterial();
      let empty = false;
      const source = {
        materialFor: () => material,
        latticeMaterialFor: lattice ? () => material : undefined,
        selectSweepRoots: (roots: readonly Object3D[]) =>
          empty ? [] : roots.slice(),
      };
      csm.setTranslucentCasters(source);
      csm.setLightDirection(SUN);
      const frame = (x: number) => {
        visits.length = 0;
        const eye = new Vector3(x, 40, 0);
        csm.update(makeCamera(eye, new Vector3(20, 40, 0)), SUN, eye);
        csm.render(renderer, scene);
        return visits;
      };
      const full = !lattice
        ? ["full0", "draw1"]
        : paired
          ? ["full0", "draw2", "draw1", "draw3"]
          : ["full0", "draw1", "draw3", "draw2"];
      const partial = !lattice
        ? ["clear0", "draw0"]
        : paired
          ? ["clear0", "draw0", "draw2"]
          : ["clear0", "draw0", "clear2", "draw2"];
      expect(frame(0)).toEqual(["clear0", ...full]);
      const outer = required(csm.getCascadeMatrix(1)).clone();
      expect(frame(0.3)).toEqual(partial);
      // Empty selection must remove the old face rather than retain a ghost:
      // every region is still cleared, and an empty pass past the first
      // draws nothing over its clear.
      empty = true;
      const cleared = partial.filter((visit) => visit !== "draw2");
      expect(frame(0.7)).toEqual(cleared);
      expect(frame(1.1)).toEqual(cleared);
      expect(csm.getCascadeMatrix(1)).toEqual(outer);
      if (lattice) expect(csm.latticeFrame.origin.x).toBe(0);
      empty = false;
      interrupt = true;
      expect(() => frame(1.4)).toThrow("interrupted");
      expect(renderer.getRenderObjectFunction()).toBeNull();
      expect(renderer.autoClear).toBe(true);
      interrupt = false;
      expect(frame(1.7)).toEqual(["clear0", ...full]);
      csm.forceRender();
      expect(frame(1.9)).toEqual(["clear0", ...full]);
      if (lattice) expect(csm.latticeFrame.origin.x).toBe(1);
      // The second camera still has the same projection. The nearest
      // lattice can reuse the origin for two crossings, then must rebase.
      expect(frame(3.2)).toEqual(partial);
      if (lattice) expect(csm.latticeFrame.origin.x).toBe(1);
      expect(frame(4.2)).toEqual(lattice ? full : partial);
      if (lattice) expect(csm.latticeFrame.origin.x).toBe(4);
      expect(frame(6.1)).toEqual(full);
      csm.markAllCascadesForRender();
      expect(frame(6.3)).toEqual(["clear0", ...full]);
      csm.setTranslucentCasters({ ...source });
      expect(frame(6.5)).toEqual(["clear0", ...full]);
      if (lattice && paired) {
        // Switching to tint alone must replace the two-quarter geometry
        // before clearing the narrower target, and vice versa.
        csm.setTranslucentCasters({ materialFor: source.materialFor });
        expect(frame(6.7)).toEqual(["clear0", "full0", "draw1"]);
        expect(frame(6.9)).toEqual(["clear0", "draw0"]);
        csm.setTranslucentCasters(source);
        expect(frame(7.1)).toEqual(["clear0", ...full]);
        expect(frame(7.3)).toEqual(partial);
      }
      csm.dispose();
    },
  );

  it("lays the near cascades side by side in one half-size layer, and frees it", () => {
    const csm = new CSMRenderer({ shadowMapSize: 1024, farShadowMapSize: 512 });
    expect(csm.getTranslucentMap()).toBeNull();
    csm.setTranslucentCasters({ materialFor: () => null });
    const layer = csm.getTranslucentMap();
    expect(layer?.layers).toBe(2);
    const image = layer?.atlas.image as { width: number; height: number };
    expect(image.width).toBe(1024);
    expect(image.height).toBe(512);
    csm.setTranslucentCasters(null);
    expect(csm.getTranslucentMap()).toBeNull();
  });

  it("draws only the casters its source names, with their materials, when a cascade redraws", () => {
    const csm = new CSMRenderer();
    const scene = new Scene();
    const glass = pane("glass");
    const stone = pane("stone");
    scene.add(glass, stone);
    const transmittance = new MeshBasicNodeMaterial();
    transmittance.name = "transmittance";
    csm.setTranslucentCasters({
      materialFor: (object) => (object === glass ? transmittance : null),
    });
    const { draws, renderer } = makeLayerRenderer();
    const camera = makeCamera(new Vector3(0, 40, 0), new Vector3(10, 40, 0));
    for (let i = 0; i < 8; i++) {
      csm.update(camera, SUN, camera.position);
      csm.render(renderer, scene);
    }
    const layer = draws.filter((d) => d.target.startsWith("csm-translucent"));
    expect(layer.length).toBeGreaterThan(0);
    expect(
      layer.every(
        (d) => d.object === "glass" && d.material === "transmittance",
      ),
    ).toBe(true);
    // One layer, both near cascades into it.
    expect(new Set(layer.map((d) => d.target))).toEqual(
      new Set(["csm-translucent"]),
    );

    // A still frame redraws nothing, the layer included.
    draws.length = 0;
    csm.update(camera, SUN, camera.position);
    csm.render(renderer, scene);
    expect(draws).toEqual([]);
  });

  /** The scene's top-level names at each render into the translucent layer. */
  const walksOfLayer = (renderer: WebGPURenderer) => {
    const walked: string[][] = [];
    const render = renderer.render.bind(renderer);
    renderer.render = ((scene: Scene, camera: PerspectiveCamera) => {
      if (renderer.getRenderTarget()?.texture.name === "csm-translucent") {
        walked.push(scene.children.map((child) => child.name));
      }
      return render(scene, camera);
    }) as typeof renderer.render;
    return walked;
  };

  it("walks only its casters in each pass of the layer, and hands the scene back whole", () => {
    const csm = new CSMRenderer();
    const scene = new Scene();
    const glass = pane("glass");
    // A caster under a caster: the pass reaches it from its parent.
    const nested = pane("nested-glass");
    glass.add(nested);
    const hidden = pane("hidden-glass");
    hidden.visible = false;
    const group = new Group();
    group.name = "group";
    group.add(glass, pane("stone-a"));
    scene.add(group, pane("stone-b"), hidden);
    const children = [...scene.children];
    const transmittance = new MeshBasicNodeMaterial();
    transmittance.name = "transmittance";
    const lattice = new MeshBasicNodeMaterial();
    lattice.name = "lattice";
    const isGlass = (object: Object3D) => object.name.endsWith("glass");
    csm.setTranslucentCasters({
      materialFor: (object) => (isGlass(object) ? transmittance : null),
      latticeMaterialFor: (object) => (isGlass(object) ? lattice : null),
    });
    const { draws, renderer } = makeLayerRenderer();
    const walked = walksOfLayer(renderer);
    const camera = makeCamera(new Vector3(0, 40, 0), new Vector3(10, 40, 0));
    csm.update(camera, SUN, camera.position);
    csm.render(renderer, scene);

    // Two near cascades, a light half and a lattice half each: four passes,
    // none of them over the stone, the group or the hidden pane.
    expect(walked).toEqual([["glass"], ["glass"], ["glass"], ["glass"]]);
    expect(scene.children).toEqual(children);
    const layer = draws.filter((d) => d.target === "csm-translucent");
    expect(layer.map((d) => `${d.object}:${d.material}`)).toEqual([
      "glass:transmittance",
      "nested-glass:transmittance",
      "glass:transmittance",
      "nested-glass:transmittance",
      "glass:lattice",
      "nested-glass:lattice",
      "glass:lattice",
      "nested-glass:lattice",
    ]);
  });

  it("tests GPU casters per cascade, shares the list with the lattice and clears a vacated atlas", () => {
    const csm = new CSMRenderer();
    const scene = new Scene();
    const glass = pane("glass");
    const hasDrawnSection = vi.fn(
      (_camera: unknown, matrix: Matrix4) => matrix === csm.getCascadeMatrix(1),
    );
    glass.userData.gpuTerrain = { hasDrawnSection };
    scene.add(glass);
    csm.setTranslucentCasters({
      materialFor: () => glass.material,
      latticeMaterialFor: () => glass.material,
    });
    const { renderer } = makeLayerRenderer();
    const walked = walksOfLayer(renderer);
    const camera = makeCamera(new Vector3(0, 40, 0), new Vector3(10, 40, 0));
    const draw = () => {
      walked.length = 0;
      csm.markAllCascadesDirty();
      csm.update(camera, SUN, camera.position);
      csm.render(renderer, scene);
      expect(scene.children).toEqual([glass]);
    };
    draw();
    expect(hasDrawnSection).toHaveBeenCalledTimes(2);
    expect(walked).toEqual([[], ["glass"], ["glass"]]);
    hasDrawnSection.mockReturnValue(false);
    draw();
    expect(walked).toEqual([[]]);
    csm.forceRender();
    draw();
    expect(walked).toEqual([["glass"], ["glass"], ["glass"], ["glass"]]);
    glass.add(pane("independent child"));
    draw();
    expect(walked).toEqual([["glass"], ["glass"], ["glass"], ["glass"]]);
  });

  it("can reuse each cascade's terrain sweep across both regions of the atlas", () => {
    for (const paired of [false, true]) {
      const csm = new CSMRenderer(
        paired ? { pairTranslucentPasses: true } : {},
      );
      const scene = new Scene();
      const culls = new GpuTerrainCulls({ reuseSweep: true });
      const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
        vertexCapacity: 1024,
        sectionCapacity: 4,
        positionUnits: 1,
        culls,
      });
      bucket.setSectionGeometry("pane", new BoxGeometry(), 0, 40, 0);
      scene.add(bucket.mesh);
      const children = scene.children;
      const light = new MeshBasicNodeMaterial();
      light.name = "light";
      const lattice = new MeshBasicNodeMaterial();
      lattice.name = "lattice";
      const starts: number[] = [];
      const regions: number[] = [];
      const scopes: number[] = [];
      csm.setTranslucentCasters({
        materialFor: () => light,
        latticeMaterialFor: () => lattice,
        setSweepRoots: (roots) => {
          scopes.push(roots?.length ?? 0);
          culls.setSweepRoots(roots);
        },
        beginLattice: () => starts.push(regions.length),
      });
      const { draws, renderer } = makeLayerRenderer();
      const compute = vi.fn();
      Object.assign(renderer, { compute, _attributes: { update: () => {} } });
      const render = renderer.render.bind(renderer);
      renderer.render = ((scene: Scene, camera: Camera) => {
        const target = renderer.getRenderTarget();
        if (target?.texture.name === "csm-translucent") {
          expect(renderer.autoClearColor).toBe(regions.length === 0);
          expect(renderer.autoClearDepth).toBe(regions.length === 0);
          const region = target.viewport.x / target.viewport.z;
          regions.push(region);
          const matrix = new Matrix4().multiplyMatrices(
            camera.projectionMatrix,
            camera.matrixWorldInverse,
          );
          expect(matrix).toEqual(csm.getCascadeMatrix(region % 2));
          // Exercise the bucket's actual prepare and dispatch at each draw.
          bucket.cullFor(renderer, camera);
        }
        return render(scene, camera);
      }) as typeof renderer.render;
      const camera = makeCamera(new Vector3(0, 40, 0), new Vector3(10, 40, 0));
      csm.update(camera, SUN, camera.position);
      csm.render(renderer, scene);

      expect(scene.children).toBe(children);
      expect(starts).toEqual([paired ? 1 : 2]);
      expect(scopes).toEqual([1, 0]);
      expect(regions).toEqual(paired ? [0, 2, 1, 3] : [0, 1, 3, 2]);
      const layer = draws.filter((d) => d.target === "csm-translucent");
      expect(layer.map((d) => d.material)).toEqual(
        regions.map((r) => (r < 2 ? "light" : "lattice")),
      );
      expect(compute).toHaveBeenCalledTimes(paired ? 2 : 3);
      bucket.dispose();
      csm.dispose();
    }
  });

  it("clears an empty first region, draws the second and warms both", () => {
    for (const paired of [false, true]) {
      const csm = new CSMRenderer({ pairTranslucentPasses: paired });
      const culls = new GpuTerrainCulls({ reuseSweep: true });
      const bucket = new GpuTerrainBucket(new MeshBasicNodeMaterial(), {
        vertexCapacity: 1024,
        sectionCapacity: 4,
        positionUnits: 1,
        culls,
      });
      // Beyond the first near cascade but inside the second.
      bucket.setSectionGeometry("pane", new BoxGeometry(), 48, 40, 0);
      const scene = new Scene();
      scene.add(bucket.mesh);
      const children = scene.children;
      const selected: number[] = [];
      const scopes: (number | null)[] = [];
      csm.setTranslucentCasters({
        materialFor: (_, material) => material,
        latticeMaterialFor: (_, material) => material,
        selectSweepRoots: (roots, camera) => {
          const subset = culls.selectShadowRoots(roots, camera, 4);
          selected.push(subset.length);
          return subset;
        },
        setSweepRoots: (roots) => {
          scopes.push(roots?.length ?? null);
          culls.setSweepRoots(roots);
        },
      });
      const { draws, renderer } = makeLayerRenderer();
      const clears: number[] = [];
      const render = renderer.render.bind(renderer);
      renderer.render = ((scene: Scene, camera: Camera) => {
        const target = renderer.getRenderTarget();
        if (target?.texture.name === "csm-translucent") {
          expect(renderer.autoClearColor).toBe(renderer.autoClearDepth);
          if (renderer.autoClearColor) clears.push(target.viewport.x);
        }
        return render(scene, camera);
      }) as typeof renderer.render;
      const camera = makeCamera(new Vector3(0, 40, 0), new Vector3(10, 40, 0));
      const draw = () => {
        csm.update(camera, SUN, camera.position);
        csm.render(renderer, scene);
        expect(scene.children).toBe(children);
        return draws.filter((d) => d.target === "csm-translucent").length;
      };
      expect(draw()).toBe(2);
      expect(selected).toEqual(paired ? [0, 1] : [0, 1, 0]);
      expect(scopes).toEqual([...selected, null]);
      expect(clears).toEqual([0]);

      draws.length = selected.length = scopes.length = 0;
      csm.markAllCascadesDirty();
      csm.forceRender();
      expect(draw()).toBe(4);
      expect(selected).toEqual([]);
      expect(scopes).toEqual([1, null]);
      bucket.dispose();
      csm.dispose();
    }
  });

  it("clears the layer in one pass when nothing see-through is in the scene", () => {
    const csm = new CSMRenderer({ pairTranslucentPasses: true });
    const scene = new Scene();
    scene.add(pane("stone-a"), pane("stone-b"));
    const children = [...scene.children];
    const beginLattice = vi.fn();
    csm.setTranslucentCasters({
      materialFor: () => null,
      latticeMaterialFor: () => null,
      beginLattice,
    });
    const { draws, renderer } = makeLayerRenderer();
    const walked = walksOfLayer(renderer);
    const camera = makeCamera(new Vector3(0, 40, 0), new Vector3(10, 40, 0));
    csm.update(camera, SUN, camera.position);
    csm.render(renderer, scene);

    expect(walked).toEqual([[]]);
    expect(beginLattice).toHaveBeenCalledTimes(1);
    expect(scene.children).toEqual(children);
    expect(draws.filter((d) => d.target === "csm-translucent")).toEqual([]);
  });

  it("draws the lattice half after the light half, each near cascade into its own region, the frame handed over first", () => {
    const csm = new CSMRenderer({
      shadowMapSize: 1024,
      farShadowMapSize: 1024,
    });
    const scene = new Scene();
    const glass = pane("glass");
    scene.add(glass, pane("stone"));
    const transmittance = new MeshBasicNodeMaterial();
    transmittance.name = "transmittance";
    const lattice = new MeshBasicNodeMaterial();
    lattice.name = "lattice";
    const frames: {
      origin: Vector3;
      sunward: Vector3[];
      axisU: Vector3[];
      axisV: Vector3[];
    }[] = [];
    const { draws, renderer } = makeLayerRenderer();
    const regions: number[] = [];
    const cameras: Object3D[] = [];
    const render = renderer.render.bind(renderer);
    renderer.render = (root, camera) => {
      const target = renderer.getRenderTarget();
      if (target?.texture.name === "csm-translucent") {
        regions.push(target.viewport.x / target.viewport.z);
        cameras.push(camera);
      }
      render(root, camera);
    };
    const order: string[] = [];
    csm.setTranslucentCasters({
      materialFor: (object) => (object === glass ? transmittance : null),
      latticeMaterialFor: (object) => (object === glass ? lattice : null),
      beginLattice: (frame) => {
        order.push(`begin after ${draws.length}`);
        frames.push({
          origin: frame.origin.clone(),
          sunward: frame.sunward.map((v) => v.clone()),
          axisU: frame.axisU.map((v) => v.clone()),
          axisV: frame.axisV.map((v) => v.clone()),
        });
      },
    });
    // Two light regions, then two lattice regions, one texture.
    const layer = required(csm.getTranslucentMap());
    expect(layer.layers).toBe(4);
    expect(layer.hasLattice).toBe(true);
    const image = layer.atlas.image as { width: number; height: number };
    expect(image.width).toBe(4 * 512);
    expect(image.height).toBe(512);

    const position = new Vector3(3.2, 40, -1.7);
    const camera = makeCamera(position, new Vector3(13, 40, 0));
    for (let i = 0; i < 8; i++) {
      csm.update(camera, SUN, position);
      csm.render(renderer, scene);
    }
    const layerDraws = draws.filter((d) => d.target === "csm-translucent");
    const firstLattice = layerDraws.findIndex((d) => d.material === "lattice");
    expect(regions.slice(0, 4)).toEqual([0, 1, 3, 2]);
    expect(cameras[0]).not.toBe(cameras[1]);
    expect(cameras[2]).toBe(cameras[1]);
    expect(cameras[3]).toBe(cameras[0]);
    expect(firstLattice).toBeGreaterThan(0);
    // Each layer draw: the light half's casters, then the lattice half's.
    expect(
      layerDraws
        .slice(0, firstLattice)
        .every((d) => d.material === "transmittance"),
    ).toBe(true);
    expect(frames.length).toBeGreaterThan(0);

    // The frame describes the cascades the lattice was drawn with: a step
    // of axisU moves a point one whole cascade across in u, axisV in v, and
    // the sun's direction moves it nowhere in the map.
    const frame = frames[frames.length - 1];
    expect(frame.origin.toArray()).toEqual([3, 40, -2]);
    for (const index of [0, 1]) {
      const matrix = required(csm.getCascadeMatrix(index));
      const uvOf = (p: Vector3) => {
        const ndc = p.clone().applyMatrix4(matrix);
        return [ndc.x * 0.5 + 0.5, -ndc.y * 0.5 + 0.5];
      };
      const point = new Vector3(5.5, 41, -3.25);
      const [u0, v0] = uvOf(point);
      const [u1, v1] = uvOf(point.clone().add(frame.axisU[index]));
      const [u2, v2] = uvOf(point.clone().add(frame.axisV[index]));
      const [u3, v3] = uvOf(
        point.clone().addScaledVector(frame.sunward[index], 7),
      );
      expect(u1 - u0).toBeCloseTo(1, 6);
      expect(v1 - v0).toBeCloseTo(0, 6);
      expect(u2 - u0).toBeCloseTo(0, 6);
      expect(v2 - v0).toBeCloseTo(1, 6);
      expect(u3 - u0).toBeCloseTo(0, 6);
      expect(v3 - v0).toBeCloseTo(0, 6);
      // Toward the sun (the cascades' light direction points at it).
      expect(frame.sunward[index].dot(SUN.clone().normalize())).toBeGreaterThan(
        0.999,
      );
    }
  });

  it("snaps the near cascades to the layer's texel, so a walk moves the layer's grid by whole texels of its own", () => {
    const csm = new CSMRenderer();
    const scene = new Scene();
    csm.setTranslucentCasters({ materialFor: () => null });
    const { renderer } = makeLayerRenderer();
    const start = makeCamera(new Vector3(0, 40, 0), new Vector3(10, 40, 0));
    for (let i = 0; i < 8; i++) {
      csm.update(start, SUN, start.position);
      csm.render(renderer, scene);
    }
    const layerSize = (
      required(csm.getTranslucentMap()).atlas.image as { height: number }
    ).height;
    const point = new Vector3(3.7, 40, -2.1);
    const texel = (x: number): [number, number] => {
      const position = new Vector3(x, 40, 0);
      csm.update(
        makeCamera(position, new Vector3(x + 10, 40, 0)),
        SUN,
        position,
      );
      csm.render(renderer, scene);
      const ndc = point.clone().applyMatrix4(required(csm.getCascadeMatrix(0)));
      return [(ndc.x * 0.5 + 0.5) * layerSize, (ndc.y * 0.5 + 0.5) * layerSize];
    };
    const base = texel(0);
    // Steps of about a depth texel (a sixth of a layer texel): snapped to
    // the depth texel alone, the half-size layer's grid moved by half its
    // texel and re-sampled every pane edge in it.
    for (let step = 1; step <= 12; step++) {
      const [tx, ty] = texel(step * 0.13);
      expect(Math.abs(tx - base[0] - Math.round(tx - base[0]))).toBeLessThan(
        1e-3,
      );
      expect(Math.abs(ty - base[1] - Math.round(ty - base[1]))).toBeLessThan(
        1e-3,
      );
    }
  });

  it("draws the layer again as it was for the same sun and scene: the same fit and frame, to a millionth of a texel", () => {
    const csm = new CSMRenderer();
    const scene = new Scene();
    const glass = pane("glass");
    scene.add(glass);
    const material = new MeshBasicNodeMaterial();
    csm.setTranslucentCasters({
      materialFor: (object) => (object === glass ? material : null),
      latticeMaterialFor: (object) => (object === glass ? material : null),
    });
    const { renderer } = makeLayerRenderer();
    const position = new Vector3(-656.4, 89.2, 78.6);
    const camera = makeCamera(position, new Vector3(-640, 93, 79.5));
    for (let i = 0; i < 8; i++) {
      csm.update(camera, SUN, position);
      csm.render(renderer, scene);
    }
    // Where the layer's texels fall (each cascade's x and y rows: its depth
    // row places no sample) and the lattice frame.
    const snapshot = () => ({
      rows: [0, 1].flatMap((i) => {
        const e = required(csm.getCascadeMatrix(i)).elements;
        return [e[0], e[4], e[8], e[12], e[1], e[5], e[9], e[13]];
      }),
      frame: [
        ...csm.latticeFrame.origin.toArray(),
        ...csm.latticeFrame.sunward.flatMap((v) => v.toArray()),
        ...csm.latticeFrame.axisU.flatMap((v) => v.toArray()),
        ...csm.latticeFrame.axisV.flatMap((v) => v.toArray()),
      ],
    });
    const first = snapshot();
    // Drawn again where it stands: bit for bit.
    csm.markAllCascadesDirty();
    for (let i = 0; i < 4; i++) {
      csm.update(camera, SUN, position);
      csm.render(renderer, scene);
    }
    expect(snapshot()).toEqual(first);
    const drawsBefore = csm.getDebugState().cascadeDrawCounts;
    // A redraw for the same sun (an entity's shadow refresh, a chunk's
    // remesh) and a sub-texel nudge of the player: the near cascades and
    // the layer are drawn again from exactly the same fit and frame.
    csm.markAllCascadesDirty();
    const nudged = position.clone().add(new Vector3(0.004, 0, -0.003));
    for (let i = 0; i < 4; i++) {
      csm.update(makeCamera(nudged, new Vector3(-640, 93, 79.5)), SUN, nudged);
      csm.render(renderer, scene);
    }
    expect(csm.getDebugState().cascadeDrawCounts[0]).toBeGreaterThan(
      drawsBefore[0],
    );
    const after = snapshot();
    // A millionth of a texel (the layer is 1024 texels across 2 in ndc):
    // the same samples, rasterised again.
    after.rows.forEach((value, i) =>
      expect(value).toBeCloseTo(first.rows[i], 9),
    );
    after.frame.forEach((value, i) =>
      expect(value).toBeCloseTo(first.frame[i], 9),
    );
  });

  it("moves a coloured pool with the shadows: a slow sun redraws the near cascades and the layer in the same frames", () => {
    const csm = new CSMRenderer();
    const scene = new Scene();
    const glass = pane("glass");
    scene.add(glass, pane("stone"));
    const transmittance = new MeshBasicNodeMaterial();
    transmittance.name = "transmittance";
    csm.setTranslucentCasters({
      materialFor: (object) => (object === glass ? transmittance : null),
    });
    const { draws, renderer } = makeLayerRenderer();
    const camera = makeCamera(new Vector3(0, 40, 0), new Vector3(10, 40, 0));
    // A day of 1200 s (a showcase's): the sun turns 0.3 degrees a second,
    // seen at 30 frames a second.
    const perSecond = (2 * Math.PI) / 1200;
    const dt = 1 / 30;
    const sunAt = (seconds: number) => {
      const angle = Math.PI / 3 + perSecond * seconds;
      return new Vector3(Math.cos(angle), -Math.sin(angle), 0.3).normalize();
    };
    for (let i = 0; i < 8; i++) {
      csm.update(camera, sunAt(0), camera.position, 1, dt);
      csm.render(renderer, scene);
    }
    let layerFrames = 0;
    let apart = 0;
    let maxLag = 0;
    for (let frame = 1; frame <= 30 * 20; frame++) {
      draws.length = 0;
      const before = csm.getDebugState().cascadeDrawCounts;
      csm.update(camera, sunAt(frame * dt), camera.position, 1, dt);
      csm.render(renderer, scene);
      const after = csm.getDebugState().cascadeDrawCounts;
      const isNearDrawn = after[0] > before[0] || after[1] > before[1];
      const isLayerDrawn = draws.some((d) => d.target === "csm-translucent");
      if (isNearDrawn !== isLayerDrawn) apart++;
      if (isLayerDrawn) layerFrames++;
      maxLag = Math.max(maxLag, csm.getDebugState().lightLagRadians);
    }
    // The pool redraws exactly when the shadows do, never a frame apart.
    expect(apart).toBe(0);
    // 0.105 rad of sun in 20 s, a redraw per 0.01: the pool keeps moving.
    expect(layerFrames).toBeGreaterThanOrEqual(9);
    // The drawn light never trails the sun by more than that step: a pool
    // five blocks under its window is never 0.06 block from where the sun
    // puts it (under a texel of a 16-texel block).
    expect(maxLag).toBeLessThan(0.0105);
  });
});
