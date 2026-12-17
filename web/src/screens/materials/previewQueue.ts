/**
 * The Materials panel's swatch scheduler.
 *
 * Swatches are drawn by the live renderer (`renderer.renderMaterialPatches`),
 * which shares the GL context with the preview. This queue keeps that cheap:
 * at most one patch per idle slice, most recently requested first, and a
 * patch is redrawn only when its stamp (the slot's colour and texture, the
 * lighting inputs, the Enhanced switches, Classic or Enhanced) changed.
 *
 * Everything the queue touches outside itself is injected, so the unit tests
 * drive it with a fake renderer and a manual scheduler.
 */
import { getActivePreview } from '@/render/activePreview';
import type { MaterialPatch } from '@/render/materialPatch';
import type { SceneDocument } from '@/scene/document';

export type PatchMode = 'classic' | 'enhanced';

/** The swatch edge in pixels. */
export const PATCH_SIZE = 96;

export interface PreviewQueueDeps {
  /** Draw the slots, or null when the renderer is not ready (the queue retries later). */
  render(slots: readonly number[], size: number, mode: PatchMode): MaterialPatch[] | null;
  /** Turn RGBA pixels into a drawable image. */
  toBitmap(patch: MaterialPatch): Promise<ImageBitmap | null>;
  /** Run `task` in the next idle slice; returns a cancel function. */
  schedule(task: () => void): () => void;
}

interface Entry {
  stamp: string;
  bitmap: ImageBitmap | null;
}

interface Pending {
  slot: number;
  mode: PatchMode;
  stamp: string;
}

const keyOf = (slot: number, mode: PatchMode) => `${mode}:${slot}`;

export class PreviewQueue {
  private readonly deps: PreviewQueueDeps;
  private readonly entries = new Map<string, Entry>();
  /** Most recently requested last. */
  private pending: Pending[] = [];
  private readonly listeners = new Set<() => void>();
  private cancel: (() => void) | null = null;
  private disposed = false;
  private version = 0;
  /** Patches drawn so far (read by the tests). */
  rendered = 0;

  constructor(deps: PreviewQueueDeps) {
    this.deps = deps;
  }

  /** Bumped whenever a bitmap lands; the component's external-store snapshot. */
  getVersion = (): number => this.version;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** The bitmap for a slot, or null while it has not been drawn (or only a stale one exists). */
  get(slot: number, mode: PatchMode): ImageBitmap | null {
    return this.entries.get(keyOf(slot, mode))?.bitmap ?? null;
  }

  /**
   * Ask for a slot's patch at `stamp`. A fresh patch is a no-op; a missing or
   * stale one is queued (the stale bitmap stays visible until the new one lands).
   */
  request(slot: number, mode: PatchMode, stamp: string): void {
    if (this.disposed) return;
    const key = keyOf(slot, mode);
    if (this.entries.get(key)?.stamp === stamp) return;
    this.pending = this.pending.filter((item) => keyOf(item.slot, item.mode) !== key);
    this.pending.push({ slot, mode, stamp });
    this.arm();
  }

  /** Forget every patch (the scene was replaced). */
  invalidateAll(): void {
    for (const entry of this.entries.values()) entry.bitmap?.close?.();
    this.entries.clear();
    this.pending = [];
  }

  /** Retry queued requests (the renderer may be ready now). */
  nudge(): void {
    this.arm();
  }

  pendingCount(): number {
    return this.pending.length;
  }

  dispose(): void {
    this.disposed = true;
    this.cancel?.();
    this.cancel = null;
    this.invalidateAll();
    this.listeners.clear();
  }

  private arm(): void {
    if (this.cancel || this.pending.length === 0 || this.disposed) return;
    this.cancel = this.deps.schedule(() => {
      this.cancel = null;
      void this.step();
    });
  }

  /** Draw one patch (the newest request), then re-arm for the rest. */
  private async step(): Promise<void> {
    const next = this.pending.pop();
    if (!next || this.disposed) return;
    let patches: MaterialPatch[] | null;
    try {
      patches = this.deps.render([next.slot], PATCH_SIZE, next.mode);
    } catch {
      // A driver or shader failure: show the flat colour for this stamp, do not retry in a loop.
      patches = [];
    }
    if (!patches) {
      // The renderer is not ready: keep the request and try again later.
      // `nudge` (or the next request) re-arms it; no busy loop while the preview is absent.
      this.pending.unshift(next);
      return;
    }
    this.rendered += 1;
    const patch = patches.find((item) => item.slot === next.slot);
    const bitmap = patch ? await this.deps.toBitmap(patch) : null;
    if (this.disposed) {
      bitmap?.close?.();
      return;
    }
    const key = keyOf(next.slot, next.mode);
    this.entries.get(key)?.bitmap?.close?.();
    this.entries.set(key, { stamp: next.stamp, bitmap });
    this.version += 1;
    for (const listener of this.listeners) listener();
    this.arm();
  }
}

/** Fields of the scene that change every patch's lighting. */
const LIGHT_SLOTS = [0x19, 0x1a, 0x20, 0x21, 0x4d, 0x4e] as const;

/**
 * The stamp of one slot's patch: its colour and texture, the lighting inputs
 * (sun, contrast, exposure, haze and the light/sky slot colours) and the
 * Enhanced switches. Equal stamps draw equal patches.
 */
export function patchStamp(document: SceneDocument, slot: number, features: string): string {
  const settings = document.settings;
  const entry = document.colours.slots[slot];
  const texture = document.textures.find((item) => item.slot === slot);
  const light = LIGHT_SLOTS.map((id) => (document.colours.slots[id]?.rgb ?? []).join(',')).join(
    '|',
  );
  return [
    (entry?.rgb ?? []).join(','),
    texture ? `${texture.name}/${texture.blobId ?? ''}/${texture.width}x${texture.height}` : '-',
    settings.sun_azimuth,
    settings.sun_declination,
    settings.contrast,
    settings.exposure,
    settings.auto_exposure,
    settings.haze,
    light,
    features,
  ].join(';');
}

/** The queue the panel uses: the active preview's renderer, drawn in idle slices. */
function defaultDeps(): PreviewQueueDeps {
  return {
    render(slots, size, mode) {
      const preview = getActivePreview();
      const renderer = preview?.renderer;
      if (!preview || !renderer?.available) return null;
      // The renderer holds the scene of the last frame; push any newer edit first.
      preview.syncScene();
      return renderer.renderMaterialPatches(slots, size, mode === 'enhanced');
    },
    async toBitmap(patch) {
      if (typeof createImageBitmap !== 'function' || typeof ImageData === 'undefined') return null;
      try {
        const pixels = new Uint8ClampedArray(patch.rgba);
        return await createImageBitmap(new ImageData(pixels, patch.size, patch.size));
      } catch {
        return null;
      }
    },
    schedule(task) {
      const idle = (globalThis as { requestIdleCallback?: typeof requestIdleCallback })
        .requestIdleCallback;
      if (typeof idle === 'function') {
        const handle = idle(task, { timeout: 250 });
        return () => cancelIdleCallback(handle);
      }
      const handle = setTimeout(task, 16);
      return () => clearTimeout(handle);
    },
  };
}

let shared: PreviewQueue | null = null;

export function getPreviewQueue(): PreviewQueue {
  shared ??= new PreviewQueue(defaultDeps());
  return shared;
}
