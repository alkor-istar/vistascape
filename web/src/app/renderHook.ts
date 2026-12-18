/**
 * The final-render registry: the viewport owns the WebGL2 renderer and
 * registers its final-render path here on mount; the Render button, File ▸
 * Run Script and the parity bridge (`testMode.ts`) render through it.
 *
 * Only one final render may run at a time: two would share the renderer's
 * single `RenderTarget`, the preview camera override and the global cancel
 * flag (RV6). `acquireFinalRenderSlot` is the exclusive lock every entry point
 * takes — `renderFinal` for a still or a script's `Render`, and the animation
 * loop for a whole export.
 */
import { useSyncExternalStore } from 'react';

import { announceLongJob } from '@/kernel/jobEvents';
import { holdWakeLock } from '@/app/wakeLock';
import { pushToast } from '@/app/ui/toasts';
import { contextLossCount } from '@/render/gpu/tierRuntime';
import { currentFeatures, currentRenderMode, type FeatureFlags } from '@/render/features';
import type { RenderedFrame } from '@/render/final';
import type { RenderMode } from '@/render/renderer';
import { whenAtmosphereAssetsSettled } from '@/scene/atmosphereAssets';
import { whenColorMapsSettled } from '@/scene/colorMaps';
import { whenImageAssetsSettled } from '@/scene/imageAssets';
import { useSceneStore } from '@/scene/store';
import { whenTerrainSettled } from '@/scene/terrainRuntime';
import { syncTerrainAnalysis, whenTerrainAnalysisSettled } from '@/scene/terrainAnalysis';
import { whenTextureAssetsSettled } from '@/scene/textureAssets';
import { syncTextureRelief, whenTextureReliefSettled } from '@/scene/textureRelief';
import { whenOceanFieldSettled } from '@/scene/oceanField';
import { whenRegisteredRenderInputsSettled } from '@/scene/renderInputWaits';
import { whenWaveFieldSettled } from '@/scene/waterField';

/** What to render and how the caller follows a long render. */
export interface RenderHookOptions {
  width: number;
  height: number;
  /** True for the final render, false for a preview-sized one. */
  final: boolean;
  /**
   * Classic/Enhanced for this render. Callers resolve it from the File ▸
   * Settings switch; a hook that receives none falls back to the live setting.
   */
  mode?: RenderMode;
  /** The Enhanced feature flags that go with `mode` (all off for Classic). */
  features?: FeatureFlags;
  /** Supersampling factor (1 off, 2 or 4); defaults to 1. */
  supersample?: number;
  /**
   * Per-frame dither seed (the animation frame index). Omitted for stills, so
   * a still render is reproducible.
   */
  ditherSeed?: number;
  /**
   * The tree wind's time in seconds (Enhanced `treeWind`). Omitted (0) for
   * stills; the animation loop advances it one frame interval per frame.
   */
  windTime?: number;
  /** Called after each tile with `done / total`, then once with 1. */
  onProgress?: (fraction: number) => void;
  /** Checked before each tile; true stops the render. */
  isCancelled?: () => boolean;
  /**
   * Keep the HDR float frame on the result (`RenderedFrame.float`) for the
   * 16-bit PNG / EXR export. Ignored unless the render takes the float path.
   */
  keepFloat?: boolean;
}

/**
 * What the viewport registers: render the current document at `size` and
 * return the frame. Returning null means the renderer could not draw (or the
 * render was cancelled).
 */
export type RenderHook = (options: RenderHookOptions) => Promise<RenderedFrame | null>;

let renderHook: RenderHook | null = null;

/**
 * Set by Esc / right-click while a final render runs. The renderer polls it
 * between tiles; `renderFinal` clears it before starting.
 */
let cancelRequested = false;

/** Ask the running final render to stop after its current tile. */
export function cancelFinalRender(): void {
  cancelRequested = true;
}

/**
 * Clear a stale cancel request. A caller that takes the slot itself (the render
 * queue) calls it after `acquireFinalRenderSlot`, as `renderFinal` does.
 */
export function resetFinalRenderCancel(): void {
  cancelRequested = false;
}

/** True when the current (or last) final render was cancelled. */
export function finalRenderCancelled(): boolean {
  return cancelRequested;
}

/**
 * Register the renderer's final-render path (the viewport calls this on
 * mount). `null` unregisters it, which is what the harness's failure mode
 * reports as "no renderer registered".
 */
export function setRenderHook(hook: RenderHook | null): void {
  renderHook = hook;
}

/** True while any final render holds the exclusive slot (export, script, still). */
let slotHeld = false;
/** Render calls waiting for the slot; resolved together when it frees. */
let slotWaiters: Array<() => void> = [];
const busyListeners = new Set<() => void>();

/** True while a final render (a still, a script's `Render` or an export) runs. */
export function finalRenderBusy(): boolean {
  return slotHeld;
}

/** Observe `finalRenderBusy`; the returned function unsubscribes. */
export function subscribeFinalRenderBusy(listener: () => void): () => void {
  busyListeners.add(listener);
  return () => {
    busyListeners.delete(listener);
  };
}

function notifyBusy(): void {
  for (const listener of busyListeners) listener();
}

export interface AcquireSlotOptions {
  /** Hold a Screen Wake Lock while the slot is held (still renders and exports). */
  wakeLock?: boolean;
}

/**
 * Take the one final-render slot, waiting for the running render to finish.
 * Resolves to the release function; release exactly once (idempotent). The
 * lock is what keeps two renders off the shared `RenderTarget`, the shared
 * `cancelRequested` flag and the animation's camera override — see RV6.
 */
export async function acquireFinalRenderSlot(
  options: AcquireSlotOptions = {},
): Promise<() => void> {
  while (slotHeld) {
    await new Promise<void>((resolve) => slotWaiters.push(resolve));
  }
  slotHeld = true;
  notifyBusy();
  // Long renders keep the screen awake; released with the slot, in the same
  // `finally` that ends the run (feature-detected, a no-op without the API).
  const releaseWake = options.wakeLock ? holdWakeLock() : () => undefined;
  // A final render is a long job: have the autosave flush before it starts.
  if (options.wakeLock) announceLongJob();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseWake();
    slotHeld = false;
    const waiters = slotWaiters;
    slotWaiters = [];
    for (const waiter of waiters) waiter();
    notifyBusy();
  };
}

/** `finalRenderBusy` for a component (the Render buttons disable on it). */
export function useFinalRenderBusy(): boolean {
  return useSyncExternalStore(subscribeFinalRenderBusy, finalRenderBusy, finalRenderBusy);
}

export interface RenderFinalOptions {
  /** Called after each tile with `done / total`, then once with 1. */
  onProgress?: (fraction: number) => void;
  /** Keep the HDR float frame on the result (see `RenderHookOptions.keepFloat`). */
  keepFloat?: boolean;
}

/**
 * Wait until every input a final frame draws from matches the document: the
 * grid, then what is derived from it — the colour/shade/tree maps
 * and the wave field (a fresh wave edit queues a new field; rendering before it
 * lands would draw the old waves), the terrain analysis layers (terrain AO) —
 * and the decoded assets: the atmosphere
 * tables (stars, cloud colours, cloud pattern), the texture maps and the
 * background/foreground images. A load-then-render (the Render button right
 * after File ▸ Load, a script's `Render`) otherwise draws an untextured frame
 * with no clouds and no background. Cheap when nothing is pending.
 */
export async function whenRenderInputsSettled(): Promise<void> {
  await whenTerrainSettled();
  // Registered derived inputs: the Enhanced terrain analysis (terrain AO's
  // horizon bake, scene/terrainAnalysis.ts), only scheduled when asked for.
  // They settle before the colour maps: the analysis' wetness is an input of
  // the ecological tree placement (scene/treeEcology.ts).
  await whenRegisteredRenderInputsSettled();
  await whenColorMapsSettled();
  await whenWaveFieldSettled();
  await whenOceanFieldSettled();
  await whenAtmosphereAssetsSettled();
  await whenTextureAssetsSettled();
  await whenImageAssetsSettled();
  // Enhanced inputs a terrain feature reads (material splatting): the
  // analysis layers and the ground maps' relief layers. No-ops when unused;
  // the syncs pick up a feature switch made since the last document change.
  syncTerrainAnalysis();
  await whenTerrainAnalysisSettled();
  syncTextureRelief();
  await whenTextureReliefSettled();
}

/**
 * Render the current document at its image size through the registered
 * renderer, once every derived input and decoded asset matches the document
 * (`whenRenderInputsSettled`). Null when no viewport is
 * mounted (the renderer lives in it), the renderer could not draw, or the
 * render was cancelled (`finalRenderCancelled`).
 */
export async function renderFinal(options: RenderFinalOptions = {}): Promise<RenderedFrame | null> {
  if (!renderHook) return null;
  // One final render at a time (RV6): a still/script render started while an
  // animation export or another script render runs waits for it, so the two
  // never share the render target, the camera override or the cancel flag.
  const release = await acquireFinalRenderSlot({ wakeLock: true });
  const lossesAtStart = contextLossCount();
  let frame: RenderedFrame | null = null;
  try {
    // Clear after taking the slot: a cancel that arrived while this call waited
    // must not leak into the render it is about to start, and one that arrives
    // while the derived inputs settle must still stop it.
    cancelRequested = false;
    await whenRenderInputsSettled();
    const settings = useSceneStore.getState().document.settings;
    const [width, height] = settings.image_size;
    const hook = renderHook;
    if (!hook) return null;
    frame = await hook({
      width,
      height,
      final: true,
      mode: currentRenderMode(),
      features: currentFeatures(),
      supersample: settings.image_supersample,
      onProgress: options.onProgress,
      isCancelled: () => cancelRequested,
      keepFloat: options.keepFloat,
    });
    return frame;
  } finally {
    release();
    // A render that returned nothing while the GPU context was lost did not
    // fail for lack of a viewport: say so, so the user knows to run it again.
    if (!frame && !cancelRequested && contextLossCount() > lossesAtStart) {
      pushToast({ tone: 'error', message: CONTEXT_LOST_RENDER_MESSAGE });
    }
  }
}

/** Why a final render came back empty after a context loss. */
export const CONTEXT_LOST_RENDER_MESSAGE =
  'The render was interrupted because the graphics context was lost. Run it again.';

/** The registered hook (the parity bridge reports its own messages). */
export function getRenderHook(): RenderHook | null {
  return renderHook;
}
