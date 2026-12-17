/**
 * Test-mode bridge: the page-side API the parity harness drives
 * (the browser smoke suite), and the only place that knows how to turn a the render fixtures
 * case into a rendered frame.
 *
 * Enabled in development only, and only when the URL asks for it
 * (`/?test=1`), so a normal `npm run dev` session is untouched. The harness
 * then works exactly like the renderer's script runner:
 *
 *   await page.goto('/?test=1');
 *   await page.evaluate(() => window.__VISTASCAPE_TEST__.runScript(text, { job }));
 *
 * `runScript` rewrites the case's install paths (`scene/script/paths.ts`),
 * resolves `{install}` to the dev route, loads the scene through the same
 * code path as File ▶ Open, waits for the terrain grid, and hands `Render` to
 * whatever the renderer registered with `setRenderHook`. With no renderer
 * registered, `Render` reports a warning and `lastFrame()` is null.
 */
import type { AnimationFormat } from '@/io/animationWriters';
import {
  animationFormatSupport,
  createAnimationExport,
  isAnimationExportError,
} from '@/render/animationExport';
import { expandAnimationFrames } from '@/render/animationLoop';
import {
  allEnhancedToggles,
  currentFeatures,
  currentRenderMode,
  setFeatureOverrides,
  type FeatureFlags,
} from '@/render/features';
import type { QualityTier } from '@/render/gpu/device';
import { setFinalTileOverride } from '@/render/renderer';
import { setSkyTierOverride } from '@/render/sky';
import { CLOUD_PREVIEW_PLANS, setCloudPlanOverride } from '@/render/volumetricClouds';
import { resetAtmosphereAssets } from '@/scene/atmosphereAssets';
import { cloudScriptHooks } from '@/scene/cloudPattern';
import { resetColorMaps, whenColorMapsSettled } from '@/scene/colorMaps';
import { imageScriptHooks, resetImageAssets, whenImageAssetsSettled } from '@/scene/imageAssets';
import {
  getTextureAssets,
  resetTextureAssets,
  whenTextureAssetsSettled,
  type TextureAssets,
} from '@/scene/textureAssets';
import { resetOceanField } from '@/scene/oceanField';
import { resetWaveField, whenWaveFieldSettled } from '@/scene/waterField';
import {
  getTerrainAnalysis,
  resetTerrainAnalysis,
  setAnalysisView,
  whenTerrainAnalysisSettled,
} from '@/scene/terrainAnalysis';
import type { AnalysisView } from '@/render/terrainAux';
import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import { runScript, type ScriptHook, type ScriptMessage } from '@/scene/script/interpreter';
import { useMaterialUi } from '@/scene/materialUiState';
import { useSceneStore } from '@/scene/store';
import {
  getTerrainRuntime,
  refreshTerrain,
  resetTerrainRuntime,
  terrainScriptHooks,
  whenTerrainSettled,
  type TerrainRuntimeState,
} from '@/scene/terrainRuntime';

import {
  getRenderHook,
  setRenderHook,
  whenRenderInputsSettled,
  type RenderHook,
} from './renderHook';
import { setFeatureSettings } from './featureSettings';
import { setQueueOutputFactory } from './renderQueue';
import { createDirectoryFrameOutput } from '@/io/scriptOutput';
import { readSceneDocument } from './useSceneFile';

import type { RenderedFrame } from '@/render/final';

export type { RenderedFrame };

export interface TestRunResult {
  messages: ScriptMessage[];
  commands: number;
  frames: number;
  errors: number;
  warnings: number;
  stopped: boolean;
  /** `<base>NNNNN.<ext>` names AutoSave wrote (none: no `output` passed). */
  savedFrames: string[];
  /** The frame `Render` produced, if a renderer is registered. */
  frame: RenderedFrame | null;
}

export interface TestBridge {
  /** Resolves once the app shell has mounted and the kernel answered. */
  ready: Promise<void>;
  /** Back to the compiled-in default document, with no terrain derived yet. */
  reset(): void;
  /**
   * Open scene bytes from a test fixture. `name` is only the file-name hint.
   */
  loadSceneBytes(name: string, bytes: Uint8Array): Promise<void>;
  /**
   * Run a `.SCR` case. `job` is the value `{job}` expands to (the renderer
   * writes its TGA there; the harness only needs a stable string).
   */
  runScript(text: string, options?: { job?: string }): Promise<TestRunResult>;
  /** Register the renderer — `null` unregisters it. */
  setRenderHook(hook: RenderHook | null): void;
  /**
   * Send render queue output to an in-memory folder instead of a picker or a
   * download; `queueFiles()` lists what was written (name and byte size).
   */
  collectQueueOutput(): void;
  queueFiles(): { name: string; size: number }[];
  /**
   * Flip File ▸ Settings ▸ Enhanced (and persist it) so a capture script can
   * exercise both render modes without touching localStorage. `Render` and
   * `renderAnimation` pick the switch up on their next frame.
   */
  setEnhanced(enabled: boolean): void;
  /**
   * Force individual Enhanced flags on top of the defaults (null clears), so
   * a test can render Enhanced with one feature off. Enhanced off still
   * renders Classic, whatever the overrides say.
   */
  setFeatureOverrides(overrides: Partial<FeatureFlags> | null): void;
  /** The flags the next `Render` compiles with (the switch plus the overrides). */
  featureFlags(): FeatureFlags;
  /**
   * Force the physical sky's quality tier (`null` = the device's own), so a
   * capture can exercise the low-tier per-fragment fallback on any GPU.
   */
  setSkyTier(tier: QualityTier | null): void;
  /**
   * Force the volumetric clouds' march plan to a preview tier's (`null` = the
   * normal plans), so a final render exercises the reduced buffer and the
   * depth-aware upsample.
   */
  setCloudTier(tier: QualityTier | null): void;
  /**
   * Cap the final render's tile edge (`null` = the default), so a test can
   * compare a tiled frame with a one-pass frame.
   */
  setFinalTileSize(limit: number | null): void;
  /** The last frame a `Render` command produced. */
  lastFrame(): RenderedFrame | null;
  document(): SceneDocument;
  /** The Materials selection (the slots the panel and the toolbar edit). */
  materialSelection(): number[];
  /** Wait for the bundled texture library, then report its status. */
  textures(): Promise<{ status: TextureAssets['status']; count: number; error: string | null }>;
  /**
   * Set one scene setting as a single undoable edit (for a large-render check).
   */
  setSetting(id: string, value: unknown): void;
  /** Replace the document's texture table (one undoable edit). */
  setTextures(textures: SceneDocument['textures']): void;
  terrain(): TerrainRuntimeState;
  /** Pick the preview's Analysis view (Enhanced `terrainAux`). */
  setAnalysisView(view: AnalysisView): void;
  /**
   * Wait for the terrain analysis, then summarise it: null without layers,
   * otherwise their key, layer count, byte length and deposition source.
   */
  terrainAnalysis(): Promise<{
    status: string;
    error: string | null;
    maps: { key: string; layers: number; bytes: number; deposition: string } | null;
  }>;
  /** Wait until the derived grid matches the document. */
  settled(): Promise<void>;
  /**
   * Render the document's path into one animation file (dev/test only). The
   * path is expanded through the kernel exactly like the Animation screen
   * does, then `createAnimationExport` streams each frame
   * into `format`. `count` defaults to 3 so the returned byte array stays
   * small; the size defaults to the document's `image_size`. Resolves
   * `{ error }` for an unsupported codec or an empty run — it never throws.
   */
  renderAnimation(options: TestAnimationOptions): Promise<TestAnimationResult>;
  /** What this browser's WebCodecs can encode (dev/test only). */
  animationSupport(): Promise<{ webm: boolean; mp4: boolean }>;
}

/** `renderAnimation`'s request (see `TestBridge.renderAnimation`). */
export interface TestAnimationOptions {
  format: AnimationFormat;
  /** Frames to render from the start of the path; defaults to 3. */
  count?: number;
  /** Frame width in pixels; defaults to the document's `image_size`. */
  width?: number;
  /** Frame height in pixels; defaults to the document's `image_size`. */
  height?: number;
  /** Supersampling factor; defaults to 1. */
  supersample?: number;
}

/**
 * `renderAnimation`'s answer: the file, or a message the caller can show.
 * `cameras` is the six-tuple each rendered frame's camera was set from —
 * `[x, y, z, bank, heading, pitch]`, exactly the `PathPoint` fields, so the
 * parity harness can assert the sequence's cameras against the renderer's
 * expanded path (the render fixtures) without trusting the
 * pixel comparison for it.
 */
export type TestAnimationResult =
  { bytes: number[]; fileName: string; frames: number; cameras: number[][] } | { error: string };

declare global {
  interface Window {
    __VISTASCAPE_TEST__?: TestBridge;
  }
}

let lastFrame: RenderedFrame | null = null;
let queueCollected: { name: string; size: number }[] = [];

let readyResolve: () => void = () => {};
const ready = new Promise<void>((resolve) => {
  readyResolve = resolve;
});

/** Called by the app shell once it is mounted. */
export function markTestBridgeReady(): void {
  readyResolve();
}

/** The hooks a case script can trigger; the renderer fills `Render`. */
function caseHooks(): Record<string, ScriptHook> {
  return {
    ...terrainScriptHooks(),
    ...cloudScriptHooks(),
    ...imageScriptHooks(),
    LoadLandscape: async (_args, context) => {
      context.report(
        'error',
        'LoadLandscape is not available in the browser; load the scene bytes with loadSceneBytes',
      );
    },
    Render: async (_args, context) => {
      const document = useSceneStore.getState().document;
      const [width, height] = document.settings.image_size;
      const renderHook = getRenderHook();
      if (!renderHook) {
        context.report('warning', 'Render: no renderer registered');
        return;
      }
      await whenRenderInputsSettled();
      let frame: RenderedFrame | null;
      try {
        frame = await renderHook({
          width,
          height,
          final: true,
          mode: currentRenderMode(),
          features: currentFeatures(),
        });
      } catch (error) {
        // A shader/driver failure must show up as a script warning, not as an
        // exception that aborts the case: the harness reports the message.
        context.report(
          'error',
          `Render: ${error instanceof Error ? error.message : String(error)}`,
        );
        return;
      }
      if (!frame) {
        context.report('warning', 'Render: the renderer returned no frame');
        return;
      }
      lastFrame = frame;
      // The interpreter saves it when the run has an output base (AutoSave).
      return frame;
    },
    // The renderer writes a TGA/BMP; the harness takes the frame from
    // `lastFrame()` instead, so these only need to exist.
    SaveTarga24: () => {},
    SaveBMP24: () => {},
    Exit: () => {},
  };
}

/** Open a case's scene like File ▸ Open and wait for its grid and colour maps. */
async function openCaseScene(name: string, bytes: Uint8Array): Promise<void> {
  const document = await readSceneDocument(name, bytes, useSceneStore.getState().document);
  useSceneStore.getState().replaceDocument(document, name);
  await refreshTerrain();
  await whenTerrainSettled();
  await whenColorMapsSettled();
}

function createBridge(): TestBridge {
  return {
    ready,
    reset: () => {
      lastFrame = null;
      useSceneStore.getState().replaceDocument(createDefaultDocument());
      resetTerrainRuntime();
      resetColorMaps();
      resetTerrainAnalysis();
      resetWaveField();
      resetOceanField();
      resetAtmosphereAssets();
      resetTextureAssets();
      resetImageAssets();
    },
    loadSceneBytes: async (name, bytes) => {
      // A fresh case starts from the flat placeholder range.
      resetTerrainRuntime();
      await openCaseScene(name, bytes);
    },
    runScript: async (text, options = {}) => {
      const job = options.job ?? '/tmp/vistascape-job';
      lastFrame = null;
      const result = await runScript(text, useSceneStore, {
        hooks: caseHooks(),
        placeholders: { job },
      });
      await whenTerrainSettled();
      await whenColorMapsSettled();
      await whenWaveFieldSettled();
      await whenImageAssetsSettled();
      return { ...result, frame: lastFrame };
    },
    setRenderHook,
    collectQueueOutput: () => {
      queueCollected = [];
      setQueueOutputFactory(async () =>
        createDirectoryFrameOutput({
          name: 'memory',
          writeFile: async (name, bytes) => {
            queueCollected.push({ name, size: bytes.length });
          },
        }),
      );
    },
    queueFiles: () => queueCollected.map((file) => ({ ...file })),
    setEnhanced: (enabled) => {
      setFeatureSettings({ enhanced: enabled, toggles: enabled ? allEnhancedToggles() : {} });
    },
    setFeatureOverrides,
    featureFlags: currentFeatures,
    setSkyTier: (tier) => {
      setSkyTierOverride(tier);
    },
    setCloudTier: (tier) => {
      setCloudPlanOverride(tier ? CLOUD_PREVIEW_PLANS[tier] : null);
    },
    setFinalTileSize: (limit) => {
      setFinalTileOverride(limit);
    },
    lastFrame: () => lastFrame,
    document: () => useSceneStore.getState().document,
    materialSelection: () => [...useMaterialUi.getState().selection],
    textures: async () => {
      await whenTextureAssetsSettled();
      const state = getTextureAssets();
      return { status: state.status, count: state.textures.size, error: state.error };
    },
    setSetting: (id, value) => {
      useSceneStore.getState().update((draft) => {
        (draft.settings as unknown as Record<string, unknown>)[id] = value;
      });
    },
    setTextures: (textures) => {
      useSceneStore.getState().update((draft) => {
        draft.textures = textures;
      });
    },
    terrain: () => getTerrainRuntime(),
    setAnalysisView,
    terrainAnalysis: async () => {
      await whenTerrainAnalysisSettled();
      const state = getTerrainAnalysis();
      const maps = state.maps;
      return {
        status: state.status,
        error: state.error,
        maps: maps
          ? {
              key: maps.key,
              layers: maps.layers,
              bytes: maps.data.length,
              deposition: maps.deposition,
            }
          : null,
      };
    },
    settled: () => whenTerrainSettled(),
    renderAnimation: async (options) => {
      const document = useSceneStore.getState().document;
      const runtime = getTerrainRuntime();
      const [defaultWidth, defaultHeight] = document.settings.image_size;
      const points = await expandAnimationFrames(document, runtime.grid, runtime.spacing);
      const run = createAnimationExport({
        points,
        width: options.width ?? defaultWidth,
        height: options.height ?? defaultHeight,
        supersample: options.supersample ?? 1,
        format: options.format,
        frameRate: document.settings.frame_rate,
        count: options.count ?? 3,
      });
      const outcome = await run.promise;
      if (outcome === null) return { error: 'the animation export was cancelled' };
      if (isAnimationExportError(outcome)) return { error: outcome.error };
      // The run starts at frame 0 (the bridge does not expose startFrame), so
      // the first `frames` expanded points are the cameras it rendered.
      const cameras = points
        .slice(0, outcome.frames)
        .map((point) => [point.x, point.y, point.z, point.bank, point.heading, point.pitch]);
      return {
        // The bridge never opens a save sink, so the export is always in-memory.
        bytes: Array.from(outcome.bytes ?? new Uint8Array()),
        fileName: outcome.fileName,
        frames: outcome.frames,
        cameras,
      };
    },
    animationSupport: () => animationFormatSupport(),
  };
}

/**
 * True when the page was opened for the parity harness (`/?test=1`, dev only).
 * Autosave, the restore prompt and the startup scene are skipped in that mode:
 * the case script loads its own scene and a dialog would block it.
 */
export function isTestMode(): boolean {
  if (!import.meta.env.DEV) return false;
  if (typeof window === 'undefined') return false;
  return new URLSearchParams(window.location.search).has('test');
}

/**
 * Publish the bridge when the page asks for it. Returns true when it was
 * installed.
 */
export function installTestBridge(): boolean {
  if (!isTestMode()) return false;
  window.__VISTASCAPE_TEST__ = createBridge();
  return true;
}
