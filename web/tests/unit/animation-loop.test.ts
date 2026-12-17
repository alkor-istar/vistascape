/**
 * The animation frame loop (M10 step 5, docs/architecture.md rule 11).
 *
 * The renderer is a fake hook registered through `setRenderHook`, so the tests
 * observe exactly what the loop asks the viewport for: one call per frame, the
 * run's size/supersample, and the transient camera override in force (which is
 * what the real hook's `Preview.syncScene` reads). The derived-input waits are
 * replaced with counters, so the settle order before every frame is visible and
 * the real registries/worker never run.
 *
 * Rule 5 is delegated: the fake hook plays the registered viewport hook's part
 * and calls `advanceWavePhase()` itself, so the call count proves the loop does
 * not advance the phase a second time.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { finalRenderBusy, setRenderHook } from '@/app/renderHook';
import {
  createAnimationRun,
  expandAnimationFrames,
  MAX_ANIMATION_FRAMES,
  renderAnimationFrames,
  type AnimationProgress,
  type AnimationRunOptions,
} from '@/render/animationLoop';
import type * as AtmosphereAssetsModule from '@/scene/atmosphereAssets';
import type * as ColorMapsModule from '@/scene/colorMaps';
import type * as ImageAssetsModule from '@/scene/imageAssets';
import type * as TerrainRuntimeModule from '@/scene/terrainRuntime';
import type * as TextureAssetsModule from '@/scene/textureAssets';
import type * as WaterFieldModule from '@/scene/waterField';

import type { RenderedFrame } from '@/render/final';
import {
  getPreviewCameraOverride,
  setPreviewCameraOverride,
  withPreviewCameraOverride,
  type PreviewCameraOverride,
} from '@/render/previewCamera';
import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import { getTrackOverride } from '@/render/trackOverride';
import { createPathNode } from '@/scene/path';
import { PATH_POINT_STRIDE, pathFrameCamera, type PathPoint } from '@/scene/pathGeometry';
import { setPathExpansionKernel } from '@/scene/pathRuntime';
import { useSceneStore } from '@/scene/store';
import { advanceWavePhase } from '@/scene/waterField';

const log = vi.hoisted(() => ({
  events: [] as string[],
  advanceWavePhase: vi.fn(),
  mapOverrides: [] as unknown[],
}));

/** The mocked rule-5 advance the fake viewport hook calls. */
const advance = vi.mocked(advanceWavePhase);

vi.mock('@/scene/terrainRuntime', async (importOriginal) => {
  const actual = await importOriginal<typeof TerrainRuntimeModule>();
  return {
    ...actual,
    whenTerrainSettled: async () => {
      log.events.push('terrain');
    },
  };
});

vi.mock('@/scene/colorMaps', async (importOriginal) => {
  const actual = await importOriginal<typeof ColorMapsModule>();
  return {
    ...actual,
    whenColorMapsSettled: async () => {
      log.events.push('colours');
    },
    setColorMapsOverride: (next: ColorMapsModule.ColorMapsOverride | null, owner: object) => {
      log.mapOverrides.push(next);
      actual.setColorMapsOverride(next, owner);
    },
  };
});

vi.mock('@/scene/waterField', async (importOriginal) => {
  const actual = await importOriginal<typeof WaterFieldModule>();
  return {
    ...actual,
    whenWaveFieldSettled: async () => {
      log.events.push('wave');
    },
    advanceWavePhase: log.advanceWavePhase,
  };
});

vi.mock('@/scene/atmosphereAssets', async (importOriginal) => {
  const actual = await importOriginal<typeof AtmosphereAssetsModule>();
  return {
    ...actual,
    whenAtmosphereAssetsSettled: async () => {
      log.events.push('atmosphere');
    },
  };
});

vi.mock('@/scene/textureAssets', async (importOriginal) => {
  const actual = await importOriginal<typeof TextureAssetsModule>();
  return {
    ...actual,
    whenTextureAssetsSettled: async () => {
      log.events.push('textures');
    },
  };
});

vi.mock('@/scene/imageAssets', async (importOriginal) => {
  const actual = await importOriginal<typeof ImageAssetsModule>();
  return {
    ...actual,
    whenImageAssetsSettled: async () => {
      log.events.push('images');
    },
  };
});

/** Four expanded points with distinct cameras (one per frame). */
function pathPoint(index: number): PathPoint {
  return {
    x: index * 10,
    y: 5,
    z: 100 + index,
    bank: index + 1,
    heading: 90 + index,
    pitch: index,
    targetX: 0,
    targetY: 0,
    targetZ: 0,
    hasTarget: false,
    segment: 0,
  };
}

const POINTS: readonly PathPoint[] = [0, 1, 2, 3].map(pathPoint);

/** A synthetic final render (the loop never inspects the pixels). */
function rendered(index: number): RenderedFrame {
  return { width: 2, height: 2, dataUrl: `data:image/png;base64,frame-${index}` };
}

function baseOptions(overrides: Partial<AnimationRunOptions> = {}): AnimationRunOptions {
  return {
    points: POINTS,
    width: 320,
    height: 200,
    supersample: 2,
    frameRate: 24,
    onFrame: () => {},
    ...overrides,
  };
}

interface HookCall {
  width: number;
  height: number;
  supersample: number | undefined;
  ditherSeed?: number | undefined;
  final: boolean;
  override: PreviewCameraOverride | null;
  isCancelled: (() => boolean) | undefined;
}

/** Register a hook that records the call and returns `rendered(calls.length - 1)`. */
function recordCalls(): HookCall[] {
  const calls: HookCall[] = [];
  setRenderHook(async (options) => {
    calls.push({
      width: options.width,
      height: options.height,
      supersample: options.supersample,
      ditherSeed: options.ditherSeed,
      final: options.final,
      override: getPreviewCameraOverride(),
      isCancelled: options.isCancelled,
    });
    return rendered(calls.length - 1);
  });
  return calls;
}

/** Four control nodes (the minimum a path needs to expand). */
function fourNodes() {
  return [
    createPathNode(0, 0, 0, 3000),
    createPathNode(30, 0, 100, 3000),
    createPathNode(60, 0, 200, 3000),
    createPathNode(90, 0, 300, 3000),
  ];
}

/** Encode points as the kernel's 12-float stride. */
function encodePoints(points: readonly PathPoint[]): Float32Array {
  const floats = new Float32Array(points.length * PATH_POINT_STRIDE);
  points.forEach((point, index) => {
    floats.set(
      [
        point.x,
        point.y,
        point.z,
        point.bank,
        point.heading,
        point.pitch,
        point.targetX,
        point.targetY,
        point.targetZ,
        point.hasTarget ? 1 : 0,
        point.segment,
        0,
      ],
      index * PATH_POINT_STRIDE,
    );
  });
  return floats;
}

beforeEach(() => {
  setRenderHook(null);
  setPreviewCameraOverride(null);
  setPathExpansionKernel(null);
  log.events.length = 0;
  log.advanceWavePhase.mockClear();
  log.mapOverrides.length = 0;
});

afterEach(() => {
  setRenderHook(null);
  setPreviewCameraOverride(null);
  setPathExpansionKernel(null);
});

describe('animation frame loop', () => {
  it('renders one hook call per point with the run size, the point camera and polygon size 1', async () => {
    const before = useSceneStore.getState();
    const calls = recordCalls();
    const produced: {
      index: number;
      dataUrl: string;
      meta: { point: number; total: number; frameRate: number };
    }[] = [];

    const run = createAnimationRun(
      baseOptions({
        startFrame: 1,
        endFrame: 3,
        onFrame: (frame, index, meta) => {
          produced.push({ index, dataUrl: frame.dataUrl, meta });
        },
      }),
    );
    const result = await run.promise;

    expect(result).toMatchObject({
      frames: 3,
      total: 3,
      cancelled: false,
      error: null,
      frameRate: 24,
    });
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call).toMatchObject({ width: 320, height: 200, supersample: 2, final: true });
    }
    // Rule 11: the transient override is each point's camera, with the forced
    // polygon size; the document is never written.
    expect(calls.map((call) => call.override)).toEqual(
      POINTS.slice(1).map((point) => ({ ...pathFrameCamera(point), polygonSize: 1 })),
    );
    expect(produced.map((entry) => entry.dataUrl)).toEqual([
      rendered(0).dataUrl,
      rendered(1).dataUrl,
      rendered(2).dataUrl,
    ]);
    expect(produced.map((entry) => entry.index)).toEqual([0, 1, 2]);
    expect(produced.map((entry) => entry.meta.point)).toEqual([1, 2, 3]);
    expect(produced.map((entry) => entry.meta.total)).toEqual([3, 3, 3]);
    expect(produced.map((entry) => entry.meta.frameRate)).toEqual([24, 24, 24]);

    // The override is cleared when the run ends.
    expect(getPreviewCameraOverride()).toBeNull();

    // Camera application without history: no revision, undo entry or document.
    const after = useSceneStore.getState();
    expect(after.revision).toBe(before.revision);
    expect(after.past).toHaveLength(before.past.length);
    expect(after.document).toBe(before.document);
  });

  it('seeds the dither from the frame index reproducibly', async () => {
    // A still render uses seed 0; each animation frame passes its point index
    // (decision 9), so frame N always gets the same noise and consecutive
    // frames differ. `render-dither.test.ts` checks the pixels for a seed.
    const calls = recordCalls();
    await createAnimationRun(baseOptions({ startFrame: 1, endFrame: 3 })).promise;
    expect(calls.map((call) => call.ditherSeed)).toEqual([1, 2, 3]);

    calls.length = 0;
    await createAnimationRun(baseOptions({ startFrame: 1, endFrame: 3 })).promise;
    expect(calls.map((call) => call.ditherSeed)).toEqual([1, 2, 3]);
  });

  it('waits for terrain, colours, waves and the asset caches before every frame', async () => {
    setRenderHook(async () => {
      log.events.push('render');
      return rendered(0);
    });

    const result = await renderAnimationFrames(baseOptions({ count: 2, supersample: 1 }));

    expect(result.frames).toBe(2);
    const frameEvents = [
      'terrain',
      'colours',
      'wave',
      'atmosphere',
      'textures',
      'images',
      'render',
    ];
    expect(log.events).toEqual([...frameEvents, ...frameEvents]);
  });

  it('leaves the wave-phase advance to the registered viewport hook', async () => {
    setRenderHook(async () => {
      // What Viewport.tsx's hook does after a completed render (rule 5).
      advanceWavePhase();
      return rendered(0);
    });
    await renderAnimationFrames(baseOptions());
    expect(advance).toHaveBeenCalledTimes(POINTS.length);

    advance.mockClear();
    setRenderHook(async () => rendered(0));
    await renderAnimationFrames(baseOptions());
    // The loop itself never advances it: no double speed.
    expect(advance).not.toHaveBeenCalled();
  });

  it('awaits onFrame and then onFrameReady for each frame', async () => {
    const order: string[] = [];
    setRenderHook(async () => rendered(0));

    const result = await renderAnimationFrames(
      baseOptions({
        count: 2,
        onFrame: async (_frame, index) => {
          await Promise.resolve();
          order.push(`frame ${index}`);
        },
        onFrameReady: (_frame, index) => {
          order.push(`ready ${index}`);
        },
      }),
    );

    expect(result.frames).toBe(2);
    expect(order).toEqual(['frame 0', 'ready 0', 'frame 1', 'ready 1']);
  });

  it('pauses only between frames and resumes', async () => {
    const calls: number[] = [];
    setRenderHook(async () => {
      calls.push(calls.length);
      return rendered(calls.length - 1);
    });
    let signalFirstFrame: () => void = () => {};
    const firstFrame = new Promise<void>((resolve) => {
      signalFirstFrame = resolve;
    });
    const run = createAnimationRun(
      baseOptions({
        onFrame: (_frame, index) => {
          if (index === 0) {
            // Pausing inside the frame callback must let that frame finish and
            // hold the *next* one.
            run.pause();
            signalFirstFrame();
          }
        },
      }),
    );

    await firstFrame;
    // A real delay gives the loop every chance to start another frame; the
    // pause must hold it.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls).toHaveLength(1);
    expect(run.progress.frame).toBe(1);

    run.resume();
    const result = await run.promise;
    expect(result.frames).toBe(POINTS.length);
    expect(calls).toHaveLength(POINTS.length);
  });

  it('cancels the current frame between tiles, stops the loop and clears the override', async () => {
    const calls: HookCall[] = [];
    let releaseSecond: () => void = () => {};
    const secondHeld = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let signalSecond: () => void = () => {};
    const secondEntered = new Promise<void>((resolve) => {
      signalSecond = resolve;
    });
    setRenderHook(async (options) => {
      calls.push({
        width: options.width,
        height: options.height,
        supersample: options.supersample,
        final: options.final,
        override: getPreviewCameraOverride(),
        isCancelled: options.isCancelled,
      });
      if (calls.length === 2) {
        signalSecond();
        await secondHeld;
        // What the real renderer does between tiles.
        if (options.isCancelled?.()) return null;
      }
      return rendered(calls.length - 1);
    });

    const produced: number[] = [];
    const run = createAnimationRun(
      baseOptions({
        onFrame: (_frame, index) => {
          produced.push(index);
        },
      }),
    );

    await secondEntered;
    run.cancel();
    expect(calls[1]!.isCancelled?.()).toBe(true);
    releaseSecond();

    const result = await run.promise;
    expect(result.cancelled).toBe(true);
    expect(result.frames).toBe(1);
    expect(result.error).toBeNull();
    expect(produced).toEqual([0]);
    expect(calls).toHaveLength(2);
    expect(getPreviewCameraOverride()).toBeNull();
  });

  it('reports a renderer that returns no frame', async () => {
    setRenderHook(async () => null);
    const result = await renderAnimationFrames(baseOptions());
    expect(result).toMatchObject({ frames: 0, total: 4, cancelled: false });
    expect(result.error).toMatch(/returned no frame/);
    expect(getPreviewCameraOverride()).toBeNull();
  });

  it('reports a missing renderer without touching the camera', async () => {
    setRenderHook(null);
    const result = await renderAnimationFrames(baseOptions());
    expect(result.frames).toBe(0);
    expect(result.error).toMatch(/no renderer/);
    expect(getPreviewCameraOverride()).toBeNull();
  });

  it('clears the override when the render hook throws', async () => {
    setRenderHook(async () => {
      throw new Error('shader failed');
    });
    const run = createAnimationRun(baseOptions());
    await expect(run.promise).rejects.toThrow('shader failed');
    expect(run.done).toBe(true);
    expect(getPreviewCameraOverride()).toBeNull();
  });

  it('reports monotonic progress, elapsed time and ETA from completed frames', async () => {
    let clock = 0;
    setRenderHook(async () => {
      clock += 100;
      return rendered(0);
    });
    const snapshots: AnimationProgress[] = [];

    const result = await renderAnimationFrames(
      baseOptions({
        now: () => clock,
        onProgress: (progress) => snapshots.push(progress),
      }),
    );

    expect(result.elapsedMs).toBe(400);
    expect(snapshots.map((snapshot) => snapshot.frame)).toEqual([1, 2, 3, 4]);
    expect(snapshots.map((snapshot) => Math.round(snapshot.fps))).toEqual([10, 10, 10, 10]);
    expect(snapshots.map((snapshot) => snapshot.etaMs)).toEqual([300, 200, 100, 0]);
    for (const snapshot of snapshots) {
      expect(snapshot.total).toBe(4);
      expect(Number.isFinite(snapshot.etaMs)).toBe(true);
      expect(snapshot.elapsedMs).toBeGreaterThanOrEqual(0);
    }
    for (let index = 1; index < snapshots.length; index += 1) {
      expect(snapshots[index]!.frame).toBeGreaterThan(snapshots[index - 1]!.frame);
      expect(snapshots[index]!.elapsedMs).toBeGreaterThan(snapshots[index - 1]!.elapsedMs);
      expect(snapshots[index]!.etaMs).toBeLessThanOrEqual(snapshots[index - 1]!.etaMs);
    }
    expect(result).toMatchObject({ frames: 4, total: 4, cancelled: false, error: null });
  });

  it('clamps startFrame/endFrame/count to the point list', async () => {
    setRenderHook(async () => rendered(0));

    // Before the first and past the last point: the whole path.
    let result = await renderAnimationFrames(baseOptions({ startFrame: -5, endFrame: 99 }));
    expect(result).toMatchObject({ frames: 4, total: 4, error: null });

    // `count` overrides `endFrame`.
    result = await renderAnimationFrames(baseOptions({ startFrame: 1, count: 2 }));
    expect(result).toMatchObject({ frames: 2, total: 2 });

    // A start past the end clamps to the last point (one frame).
    result = await renderAnimationFrames(baseOptions({ startFrame: 30 }));
    expect(result).toMatchObject({ frames: 1, total: 1 });

    // A reversed range is empty, not an exception.
    result = await renderAnimationFrames(baseOptions({ startFrame: 2, endFrame: 1 }));
    expect(result).toMatchObject({ frames: 0, total: 0, cancelled: false });
    expect(result.error).toMatch(/empty/);
  });

  it('caps a run at the renderer 9999 frames', async () => {
    setRenderHook(async () => rendered(0));
    const many = Array.from({ length: MAX_ANIMATION_FRAMES + 20 }, (_value, index) =>
      pathPoint(index),
    );

    const run = createAnimationRun(baseOptions({ points: many, count: many.length }));
    expect(run.progress.total).toBe(MAX_ANIMATION_FRAMES);
    run.cancel();
    const result = await run.promise;

    expect(result.total).toBe(MAX_ANIMATION_FRAMES);
    expect(result.warning).toMatch(/9999 frames/);
    expect(result.cancelled).toBe(true);
  });

  it('stops cleanly with no frames, without calling the renderer', async () => {
    setRenderHook(async () => {
      throw new Error('the renderer must not be called');
    });

    const noPoints = await renderAnimationFrames(baseOptions({ points: [] }));
    expect(noPoints).toMatchObject({ frames: 0, total: 0, cancelled: false });
    expect(noPoints.error).toMatch(/no animation frames/);

    const emptyCount = await renderAnimationFrames(baseOptions({ count: 0 }));
    expect(emptyCount).toMatchObject({ frames: 0, total: 0 });
    expect(emptyCount.error).toMatch(/empty/);
  });

  it('rejects a zero frame size cleanly', async () => {
    setRenderHook(async () => rendered(0));
    const result = await renderAnimationFrames(baseOptions({ width: 0 }));
    expect(result.frames).toBe(0);
    expect(result.error).toMatch(/size must be positive/);
  });

  it('expands a document path through the kernel', async () => {
    const document = createDefaultDocument();
    document.path.nodes = fourNodes();
    setPathExpansionKernel({
      async expandPath(request) {
        expect(request.nodes).toHaveLength(4);
        expect(request.cellX).toBe(30);
        return encodePoints(POINTS);
      },
    });

    const points = await expandAnimationFrames(document, null, 30);
    expect(points).toHaveLength(POINTS.length);
    expect(points[1]).toEqual(POINTS[1]);
  });

  it('holds the final-render slot for the whole run (RV6)', async () => {
    recordCalls();
    const run = createAnimationRun(baseOptions());
    // The loop takes the slot before its first await, so a still Render or a
    // script `Render` started now queues instead of interleaving tiles.
    expect(finalRenderBusy()).toBe(true);
    await run.promise;
    expect(finalRenderBusy()).toBe(false);
  });
});

describe('preview camera override polygon size', () => {
  it('applies the forced polygon size to the drawn scene only', () => {
    const document = createDefaultDocument();
    document.settings.polygon_size = 4;

    const overridden = withPreviewCameraOverride(document, {
      ...pathFrameCamera(POINTS[0]!),
      polygonSize: 1,
    });
    expect(overridden.settings.polygon_size).toBe(1);
    expect(overridden.settings.camera_position).toEqual([0, 5, 100]);
    // The document itself is shared and untouched.
    expect(document.settings.polygon_size).toBe(4);

    // Without the field the document's own polygon size survives.
    const plain = withPreviewCameraOverride(document, pathFrameCamera(POINTS[0]!));
    expect(plain.settings.polygon_size).toBe(4);
  });
});

describe('keyframe tracks (U8)', () => {
  function documentWithTracks(...ids: string[]): SceneDocument {
    const document = createDefaultDocument();
    document.animation = {
      tracks: ids.map((id) => ({
        id,
        target: { kind: 'setting', id },
        keys: [
          { frame: 0, value: 0, ease: 'linear' },
          { frame: 3, value: 30, ease: 'linear' },
        ],
        enabled: true,
      })),
    };
    return document;
  }

  it('frame N sees the track value and the overlay is gone after the run', async () => {
    const seen: (number | undefined)[] = [];
    setRenderHook(async () => {
      seen.push(getTrackOverride()?.settings.haze as number | undefined);
      return rendered(seen.length - 1);
    });
    const document = documentWithTracks('haze');
    const run = createAnimationRun(baseOptions({ document, startFrame: 1, endFrame: 3 }));
    await run.promise;
    expect(seen).toEqual([10, 20, 30]);
    expect(getTrackOverride()).toBeNull();
    // The store is untouched.
    expect(useSceneStore.getState().document.animation).toBeUndefined();
  });

  it('a run without tracks installs no overlay and makes only the polygon-size override', async () => {
    const seen: unknown[] = [];
    setRenderHook(async () => {
      seen.push(getTrackOverride());
      return rendered(0);
    });
    await createAnimationRun(baseOptions({ document: createDefaultDocument() })).promise;
    expect(seen.every((value) => value === null)).toBe(true);
    // Set once, cleared once.
    expect(log.mapOverrides).toHaveLength(2);
  });

  it('uniform tracks make no map override; kernel tracks make exactly one per frame', async () => {
    setRenderHook(async () => rendered(0));
    await createAnimationRun(baseOptions({ document: documentWithTracks('haze') })).promise;
    const uniformOverrides = log.mapOverrides.filter(
      (entry) => entry && (entry as { settings?: object }).settings,
    );
    expect(uniformOverrides).toHaveLength(0);

    log.mapOverrides.length = 0;
    const calls = recordCalls();
    await createAnimationRun(baseOptions({ document: documentWithTracks('snow_line') })).promise;
    const kernel = log.mapOverrides.filter(
      (entry) => entry && (entry as { settings?: object }).settings,
    ) as { settings: { snow_line: number } }[];
    expect(calls).toHaveLength(4);
    expect(kernel.map((entry) => entry.settings.snow_line)).toEqual([0, 10, 20, 30]);
  });
});
