/**
 * Look thumbnails (U7): "your scene, under each look", 160 x 90.
 *
 * The scheduler is plain logic with injected effects so it can be tested with
 * a fake render hook: requests are served one at a time, each started from an
 * idle callback, results are cached under a key made of the look, the scene's
 * document revision and the feature mode, and `cancel()` (the panel closing)
 * drops everything queued. A newer `request` supersedes the queue, so a scene
 * edit does not render thumbnails that are already stale.
 *
 * `createRenderThumbnailer` binds it to the app's final-render slot and the
 * transient look override (`render/lookOverride.ts`): one batch holds the slot
 * and the override owner for its whole length and clears them in `finally`.
 */
import { setLookOverride } from '@/render/lookOverride';
import { currentFeatures, currentRenderMode } from '@/render/features';
import { getRenderHook, acquireFinalRenderSlot, whenRenderInputsSettled } from '@/app/renderHook';
import { getTerrainRuntime } from '@/scene/terrainRuntime';
import type { LookPreset } from '@/scene/lookPresets';
import { useSceneStore } from '@/scene/store';

export const THUMBNAIL_WIDTH = 160;
export const THUMBNAIL_HEIGHT = 90;

export interface ThumbnailEffects {
  /** Render one look; null when nothing could be drawn. */
  render: (look: LookPreset) => Promise<string | null>;
  /** The part of the cache key that follows the scene (revision, mode). */
  sceneKey: () => string;
  /** Run `task` when the browser is idle; returns the cancel function. */
  idle: (task: () => void) => () => void;
  /** Called around a run of renders (take and release the shared resources). */
  begin?: () => Promise<void>;
  end?: () => void;
}

export interface Thumbnailer {
  /** The cached thumbnail (a data URL) for `look` in the current scene. */
  get(look: LookPreset): string | undefined;
  /** Queue the looks that have no fresh thumbnail, superseding earlier requests. */
  request(looks: readonly LookPreset[]): void;
  /** Drop the queue and stop after the render in flight. */
  cancel(): void;
  /** Subscribe to new thumbnails; returns the unsubscribe function. */
  subscribe(listener: () => void): () => void;
  /** Resolves when the queue is empty (for tests). */
  settled(): Promise<void>;
}

const lookKey = (look: LookPreset): string => `${look.id}|${JSON.stringify(look)}`;

export function createThumbnailer(effects: ThumbnailEffects): Thumbnailer {
  const cache = new Map<string, string>();
  const listeners = new Set<() => void>();
  let queue: LookPreset[] = [];
  let running = false;
  let cancelIdle: (() => void) | null = null;
  let wakeIdle: (() => void) | null = null;
  let done: Promise<void> = Promise.resolve();
  let generation = 0;

  const keyOf = (look: LookPreset): string => `${lookKey(look)}|${effects.sceneKey()}`;
  /** Stop waiting for an idle slot (the loop then sees the new generation). */
  const interruptIdle = (): void => {
    cancelIdle?.();
    cancelIdle = null;
    wakeIdle?.();
    wakeIdle = null;
  };
  const emit = (): void => {
    for (const listener of listeners) listener();
  };

  const runBatch = async (batch: number): Promise<void> => {
    try {
      await effects.begin?.();
      while (batch === generation && queue.length > 0) {
        await new Promise<void>((resolve) => {
          wakeIdle = resolve;
          cancelIdle = effects.idle(() => {
            cancelIdle = null;
            wakeIdle = null;
            resolve();
          });
        });
        if (batch !== generation) break;
        const look = queue.shift();
        if (!look) break;
        const key = keyOf(look);
        if (cache.has(key)) continue;
        let url: string | null = null;
        try {
          url = await effects.render(look);
        } catch {
          url = null;
        }
        // The scene moved on while this one rendered: do not cache it.
        if (url && batch === generation && key === keyOf(look)) {
          cache.set(key, url);
          emit();
        }
      }
    } finally {
      effects.end?.();
      running = false;
      // A request that arrived while the old batch wound down starts its own.
      if (queue.length > 0 && !running) start();
    }
  };

  const start = (): void => {
    if (running) return;
    running = true;
    done = runBatch(generation);
  };

  return {
    get: (look) => cache.get(keyOf(look)),
    request(looks) {
      generation += 1;
      interruptIdle();
      queue = looks.filter((look) => !cache.has(keyOf(look)));
      if (queue.length === 0) return;
      // The batch in flight (if any) notices the new generation and ends; its
      // `finally` starts the new one.
      if (!running) start();
    },
    cancel() {
      generation += 1;
      queue = [];
      interruptIdle();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    settled: async () => {
      for (;;) {
        const current = done;
        await current;
        if (!running && current === done) return;
      }
    },
  };
}

/** A browser-idle scheduler with a timeout fallback. */
export function browserIdle(task: () => void): () => void {
  const idle = (globalThis as { requestIdleCallback?: typeof requestIdleCallback })
    .requestIdleCallback;
  if (idle) {
    const handle = idle(() => task(), { timeout: 400 });
    return () => globalThis.cancelIdleCallback?.(handle);
  }
  const handle = setTimeout(task, 16);
  return () => clearTimeout(handle);
}

/** The cache-key part that follows the scene: scene revisions and the render mode. */
export function appSceneKey(): string {
  const { revisions } = useSceneStore.getState();
  const grid = getTerrainRuntime().grid ? 1 : 0;
  return [
    revisions.settings,
    revisions.colours,
    revisions.terrain,
    revisions.objects,
    revisions.trees,
    grid,
    currentRenderMode(),
  ].join('.');
}

/** True when there is a landscape to draw the thumbnails from. */
export function hasThumbnailScene(): boolean {
  return getTerrainRuntime().grid !== null;
}

/** The thumbnailer bound to the app's renderer. */
export function createRenderThumbnailer(): Thumbnailer {
  const owner = {};
  let release: (() => void) | null = null;
  return createThumbnailer({
    sceneKey: appSceneKey,
    idle: browserIdle,
    async begin() {
      release = await acquireFinalRenderSlot();
    },
    end() {
      setLookOverride(null, owner);
      release?.();
      release = null;
    },
    async render(look) {
      const hook = getRenderHook();
      if (!hook || !hasThumbnailScene()) return null;
      // Replacing the override within one batch avoids a derive back to the
      // document's own look between two thumbnails.
      setLookOverride({ ...look }, owner);
      await whenRenderInputsSettled();
      const frame = await hook({
        width: THUMBNAIL_WIDTH,
        height: THUMBNAIL_HEIGHT,
        final: false,
        mode: currentRenderMode(),
        features: currentFeatures(),
        supersample: 1,
      });
      return frame?.dataUrl ?? null;
    },
  });
}
