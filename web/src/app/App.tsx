import isPropValid from '@emotion/is-prop-valid';
import { useCallback, useEffect, useMemo, useState } from 'react';
import styled, { StyleSheetManager, ThemeProvider } from 'styled-components';

import { getAnimationRun, subscribeAnimationRun } from '@/app/animationRun';
import { BinaryElevationDialog } from '@/app/BinaryElevationDialog';
import { ClosedScreen } from '@/app/ClosedScreen';
import { CommandPalette } from '@/app/CommandPalette';
import { Gallery } from '@/app/gallery/Gallery';
import { HelpDialogs, type HelpDialogId } from '@/app/HelpDialogs';
import { imageFormatFromName } from '@/app/helpFacts';
import type { PaletteHost } from '@/app/paletteEntries';
import { focusParamWhenReady } from '@/app/paletteFocus';
import { useGridCapOffer } from '@/app/gridCapOffer';
import { ImageWindow } from '@/app/ImageWindow';
import { RenderProgressDialog } from '@/app/RenderProgress';
import { RunScriptDialog } from '@/app/RunScriptDialog';
import { SceneSession } from '@/app/SceneSession';
import { ScriptPauseDialog } from '@/app/ScriptPauseDialog';
import { getFeatureSettings } from '@/app/featureSettings';
import { HeightImportDialog } from '@/app/HeightImportDialog';
import { OnlineTilesDialog } from '@/app/OnlineTilesDialog';
import { SettingsDialog } from '@/app/SettingsDialog';
import { templateProblem } from '@/io/onlineTiles';
import { UnsavedChangesDialog } from '@/app/UnsavedChangesDialog';
import { markTestBridgeReady } from '@/app/testMode';
import { useBeforeUnloadPrompt } from '@/app/useBeforeUnloadPrompt';
import { useGlobalShortcuts } from '@/app/useGlobalShortcuts';
import { renderShareAction } from '@/app/shareImage';
import { pushToast } from '@/app/ui/toasts';
import { GlobalStyle } from '@/app/GlobalStyle';
import { QuickToolbar } from '@/app/layout/QuickToolbar';
import { LeftColumn } from '@/app/layout/LeftColumn';
import { ActionButton, MenuBar } from '@/app/layout/MenuBar';
import { RightColumn } from '@/app/layout/RightColumn';
import { cycleScreenId } from '@/app/layout/screenCycle';
import { StatusBar } from '@/app/layout/StatusBar';
import { TopoMap } from '@/app/layout/TopoMap';
import { Viewport, type ViewportSize } from '@/app/layout/Viewport';
import { ViewportHost, ViewportSlot } from '@/app/layout/ViewportHost';
import { themes } from '@/app/theme';
import { useBackEntry } from '@/app/backStack';
import { toggleFullscreen } from '@/app/fullscreen';
import { PhoneShell, TabletShell, disarmMapTools, useMapToolArmed } from '@/app/layout/TouchShell';
import { DensityProvider, LayoutModeContext, stackCss, Toaster } from '@/app/ui';
import { densityForMode, useLayoutMode } from '@/app/useLayoutMode';
import { useHashRoute } from '@/app/useHashRoute';
import { useKernel } from '@/app/useKernel';
import { useMediaQuery } from '@/app/useMediaQuery';
import { useSceneFile } from '@/app/useSceneFile';
import { useThemeMode } from '@/app/useThemeMode';
import { defaultScreenId, isGroupedScreen, screenGroups, type ScreenId } from '@/screens';
import { registerTrackPaletteProvider } from '@/screens/animation/paletteProvider';
import { LooksPanel } from '@/screens/looks/LooksPanel';
import { MaterialsPanel } from '@/screens/materials/MaterialEditor';
import { MaterialToolbarFrame } from '@/screens/materials/MaterialToolbar';
import { toggleToolbar } from '@/app/materialToolbarPrefs';
import { useLooksUi } from '@/app/looks';
import { useRenderQueueUi } from '@/app/renderQueue';
import { RenderQueuePanel } from '@/screens/RenderQueuePanel';
import { useMaterialUi } from '@/scene/materialUiState';
import {
  cancelFinalRender,
  finalRenderCancelled,
  renderFinal,
  useFinalRenderBusy,
} from '@/app/renderHook';
import { saveFile, withExtension } from '@/io/fileAccess';
import { encodeExrHalf, encodePng16 } from '@/io/hdrEncode';
import { displayRow16 } from '@/render/displayFrame';
import type { FloatFrame } from '@/render/floatFrame';
import { openImageFile } from '@/io/imageFile';
import { encodeBmp24, encodeTga24 } from '@/io/imageEncode';
import { dataUrlBytes, dataUrlToRgba, pngDataUrlToJpeg } from '@/render/final';
import { getAtmosphereAssets, subscribeAtmosphereAssets } from '@/scene/atmosphereAssets';
import { exportGroundColoursTga } from '@/scene/groundColours';
import { applyQualityPreset, qualityPreset } from '@/scene/qualityPresets';
import { useSceneStore } from '@/scene/store';
import { recallView, saveCurrentView } from '@/scene/views';
import { cancelTerrainGeneration, exportTerrain } from '@/scene/terrainRuntime';
import { useUiStore } from '@/scene/uiState';

const Shell = styled.div`
  ${stackCss}
  height: 100%;
  background: ${({ theme }) => theme.material};
`;

const Grid = styled.main<{ $narrow: boolean }>`
  /* The positioned container of the Materials panel (a non-modal FloatingPanel). */
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  display: grid;
  grid-template-columns: ${({ $narrow }) =>
    $narrow ? 'minmax(0, 1fr)' : '360px minmax(0, 1fr) 320px'};
  grid-template-rows: minmax(0, 1fr);
  gap: 6px;
  padding: 6px;
`;

const SidebarColumn = styled.div`
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  min-height: 0;
`;

const DrawerOverlay = styled.div`
  position: fixed;
  inset: 0;
  z-index: 800;
  display: flex;
  background: ${({ theme }) => theme.app.overlay};
`;

const DrawerPanel = styled.div<{ $side: 'left' | 'right' }>`
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: min(360px, 88vw);
  height: 100%;
  padding: 6px;
  background: ${({ theme }) => theme.material};
  margin-left: ${({ $side }) => ($side === 'right' ? 'auto' : '0')};
  overflow: auto;
`;

const DrawerHead = styled.div`
  display: flex;
  justify-content: flex-end;
`;

const defaultGroup = screenGroups[0]!;

/** The image the Image window shows (a render or an Image ▸ Load). */
interface ResultImage {
  width: number;
  height: number;
  dataUrl: string;
  /** Top-down RGBA rows when the producer had them (a final render). */
  rgba?: Uint8Array;
  /** The linear HDR frame of an Enhanced HDR render (16-bit PNG and EXR saves). */
  float?: FloatFrame;
  /** PNG for a final render; the loaded file's format otherwise. */
  format: string;
  /** "Final render" or the loaded file's name (Help ▸ About Image). */
  source: string;
}

/**
 * Why the 16-bit PNG / OpenEXR saves are unavailable for `image`, or null when
 * the picture carries the Enhanced HDR frame.
 */
function hdrUnavailableReason(image: ResultImage | null): string | null {
  if (image?.float) return null;
  return 'Needs a render made with Enhanced on and the HDR pipeline active (File ▸ Settings…, then Render).';
}

/** The `accept` filter of each Image ▸ Load item. */
const IMAGE_LOAD_ACCEPT: Record<string, string> = {
  'image-load-pcx': '.pcx',
  'image-load-bmp': '.bmp',
  'image-load-jpg': '.jpg,.jpeg',
  'image-load-targa': '.tga',
};

// The Escape owner rule lives with the shortcut registry (S2); re-exported here
// because the Escape tests import it from `App`.
export { escapeOwnedElsewhere } from '@/app/shortcuts';

/**
 * App shell: menu bar, three-column workspace, status bar (port-plan §6).
 * `/#/gallery` (dev only) shows the wrapper-component gallery.
 */
export function App() {
  const route = useHashRoute();
  const themeState = useThemeMode();
  const kernel = useKernel();
  const file = useSceneFile();
  const isNarrow = useMediaQuery('(max-width: 900px)');
  // Tablet and phone replace the drawers with the touch shell (view plus the same panels);
  // desktop and the fine-pointer narrow layout keep today's shell.
  const mode = useLayoutMode();
  const touchMode = mode === 'tablet' || mode === 'phone';
  // Closing the tab with unsaved work asks first (autosave's pagehide flush is
  // the safety net, not a substitute for the prompt).
  useBeforeUnloadPrompt();
  // A loaded landscape over the device's grid cap offers a downsample (touch only).
  useGridCapOffer();

  const [drawer, setDrawer] = useState<'left' | 'right' | null>(null);
  const [screenId, setScreenId] = useState<ScreenId>(defaultScreenId);
  const [message, setMessage] = useState('Ready');
  const [viewport, setViewport] = useState<ViewportSize>({ width: 0, height: 0, dpr: 1 });
  // Swapped: the 3D viewport moves to the sidebar and the topo map to the
  // centre, so the map can be used as the working area while the render is
  // visible next to it.
  const [swapped, setSwapped] = useState(false);
  // The final render's result window, progress and busy flag.
  const [image, setImage] = useState<ResultImage | null>(null);
  const [imageOpen, setImageOpen] = useState(false);
  const hdrDisabled = hdrUnavailableReason(image);
  const hdrDisabledActions = useMemo(
    () =>
      hdrDisabled ? { 'image-save-png16': hdrDisabled, 'image-save-exr': hdrDisabled } : undefined,
    [hdrDisabled],
  );
  const [imageStatus, setImageStatus] = useState<string | null>(null);
  const [rendering, setRendering] = useState(false);
  const [renderProgress, setRenderProgress] = useState(0);
  // True while any final render runs — this button's still, a script's
  // `Render` or an animation export. Those share one renderer, so a second
  // render may not start meanwhile (RV6).
  const finalRenderBusy = useFinalRenderBusy();
  const renderBusy = rendering || finalRenderBusy;
  // Menu/palette actions that are off for now, with the reason.
  const disabledActions = useMemo(
    () => ({
      ...hdrDisabledActions,
      ...(renderBusy ? { render: 'A render is already running' } : {}),
    }),
    [hdrDisabledActions, renderBusy],
  );
  // The "Session closed" state. Closing the session swaps the workspace for
  // `ClosedScreen`; nothing unmounts, so Reopen gets the same editor (and
  // scene) back without a page reload. The exit confirmation is the shared
  // unsaved-changes dialog (`file.unsaved`).
  const [sessionClosed, setSessionClosed] = useState(false);
  // Help ▸ Hints / About … (S1); one dialog at a time.
  const [helpDialog, setHelpDialog] = useState<HelpDialogId | null>(null);
  // File ▸ Run Script…: the script picker plus the `-o` output controls (F9).
  const [runScriptOpen, setRunScriptOpen] = useState(false);
  // File ▸ Settings…: the app-level feature switches.
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [onlineTilesOpen, setOnlineTilesOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  // Window ▸ Topographic Map / 3D View / … focus request; the effect below
  // runs after the drawer (or Image window) it may ask for has mounted.
  const [focusRequest, setFocusRequest] = useState<{
    panel: 'topo' | 'view' | 'screens' | 'image';
    nonce: number;
  } | null>(null);

  // "Add key for …" commands (keyframes, U8) in the command palette.
  useEffect(() => registerTrackPaletteProvider(), []);

  // A sky/cloud asset load that fails (e.g. a missing or truncated cloud
  // pattern) is reported here rather than leaving a silently cloudless sky.
  useEffect(
    () =>
      subscribeAtmosphereAssets(() => {
        const assets = getAtmosphereAssets();
        if (assets.status === 'error') {
          setMessage(`Sky assets failed: ${assets.error ?? 'unknown error'}`);
          pushToast({
            tone: 'error',
            message: 'Sky assets failed to load',
            detail: assets.error ?? 'unknown error',
          });
        }
      }),
    [],
  );

  // File actions report through the status bar already (`SceneSession` forwards
  // `file.error`); a toast makes the failure visible when the status line is
  // scrolled out of the eye's attention. The error stays in both places until
  // the next file action.
  useEffect(() => {
    if (file.error) pushToast({ tone: 'error', message: file.error });
  }, [file.error]);

  // Animation exports outlive the Animation screen (a tab switch keeps the
  // run), so the outcome is announced here rather than only on that screen.
  // Subscribed imperatively: the run publishes progress on every frame, which
  // must not re-render the whole shell.
  useEffect(() => {
    let lastError: string | null = null;
    let lastResult: string | null = null;
    return subscribeAnimationRun(() => {
      const run = getAnimationRun();
      if (run.error && run.error !== lastError) {
        lastError = run.error;
        pushToast({ tone: 'error', message: 'Animation export failed', detail: run.error });
      } else if (!run.error) {
        lastError = null;
      }
      if (run.result && run.result !== lastResult) {
        lastResult = run.result;
        const cancelled = run.result.startsWith('Animation cancelled');
        pushToast({ tone: cancelled ? 'info' : 'success', message: run.result });
      } else if (!run.result) {
        lastResult = null;
      }
    });
  }, []);

  // The parity harness waits for this before driving the page.
  useEffect(() => {
    if (kernel.status !== 'starting') markTestBridgeReady();
  }, [kernel.status]);

  // A screen can link to another section (the Animation screen's Path hint).
  // The request is derived into the active section here and cleared by the next
  // section click — no effect, so no cascading render.
  const requestedScreen = useUiStore((state) => state.requestedScreen);
  const linkedScreen =
    requestedScreen && isGroupedScreen(requestedScreen as ScreenId)
      ? (requestedScreen as ScreenId)
      : null;
  const activeScreenId = linkedScreen ?? screenId;

  const group =
    screenGroups.find((entry) => entry.screens.includes(activeScreenId)) ?? defaultGroup;
  // Drawers only exist in the narrow layout; widening the window closes them.
  const openDrawer = isNarrow && !touchMode ? drawer : null;

  /** A section click clears a cross-screen link, so the user's choice wins. */
  const selectScreen = useCallback((next: ScreenId) => {
    useUiStore.getState().requestScreen(null);
    setScreenId(next);
  }, []);

  const handleGroupChange = useCallback(
    (groupId: string) => {
      const next = screenGroups.find((entry) => entry.id === groupId) ?? defaultGroup;
      const first = next.screens[0];
      if (first) selectScreen(first);
    },
    [selectScreen],
  );

  /** Window ▸ Next / Previous: the MDI window list as screen-section cycling. */
  const cycleScreen = useCallback(
    (step: 1 | -1) => selectScreen(cycleScreenId(activeScreenId, step)),
    [activeScreenId, selectScreen],
  );

  /**
   * Window ▸ Topographic Map / 3D View / Screen Panel / Image Window. The
   * narrow layout keeps the side columns in drawers: raise the drawer that
   * holds the requested panel first, then focus the panel's focus target (the
   * effect below, after the render that mounts it).
   */
  const focusPanel = useCallback(
    (panel: 'topo' | 'view' | 'screens' | 'image') => {
      if (panel === 'screens') {
        if (!touchMode && isNarrow) setDrawer('right');
      } else if (panel === 'topo' || panel === 'view') {
        if (touchMode) {
          // The touch layout has one centre view: bring the requested one there.
          setSwapped(panel === 'topo');
        } else {
          const inLeftDrawer = panel === (swapped ? 'view' : 'topo');
          if (isNarrow && inLeftDrawer) setDrawer('left');
        }
      } else {
        setImageOpen(true);
      }
      setFocusRequest((current) => ({ panel, nonce: (current?.nonce ?? 0) + 1 }));
    },
    [isNarrow, swapped, touchMode],
  );

  useEffect(() => {
    if (!focusRequest) return;
    const target = globalThis.document.querySelector<HTMLElement>(
      `[data-panel-focus="${focusRequest.panel}"]`,
    );
    target?.focus();
  }, [focusRequest]);

  // The final render: progress + cancel, the result in the Image
  // window, no automatic save (Save lives in that window).
  const handleRender = useCallback(() => {
    if (rendering || finalRenderBusy) return;
    void (async () => {
      setRendering(true);
      setRenderProgress(0);
      setImageStatus(null);
      setMessage('Rendering…');
      try {
        const frame = await renderFinal({
          onProgress: (fraction) => setRenderProgress(Math.round(fraction * 100)),
          keepFloat: true,
        });
        if (!frame) {
          if (finalRenderCancelled()) {
            setMessage('Render cancelled');
            pushToast({ tone: 'info', message: 'Render cancelled' });
          } else {
            setMessage('Render: the 3D view is not available');
            pushToast({
              tone: 'error',
              message: 'Render failed',
              detail: 'the 3D view is not available',
            });
          }
          return;
        }
        setImage({
          width: frame.width,
          height: frame.height,
          dataUrl: frame.dataUrl,
          rgba: frame.rgba,
          ...(frame.float ? { float: frame.float } : {}),
          format: 'PNG',
          source: 'Final render',
        });
        setImageOpen(true);
        setMessage(`Rendered ${frame.width} × ${frame.height}`);
        pushToast({
          tone: 'success',
          message: `Rendered ${frame.width} × ${frame.height}`,
          ...renderShareAction(frame.dataUrl),
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        setMessage(`Render failed: ${detail}`);
        pushToast({ tone: 'error', message: 'Render failed', detail });
      } finally {
        setRendering(false);
        setRenderProgress(0);
      }
    })();
  }, [finalRenderBusy, rendering]);

  /**
   * Save the Image window's picture. PNG/JPEG keep their encoders; BMP and
   * Targa use the 24-bit writers (F1). Shift+Save Targa asks the renderer's
   * "Use run-length compression?" question and stores the sticky answer in
   * `targa_rle`, which the `.V4S` export carries and scripted/series saves
   * follow.
   */
  const saveImage = useCallback(
    (format: 'png' | 'jpeg' | 'bmp' | 'targa', options?: { shiftKey?: boolean }) => {
      void (async () => {
        if (!image) {
          setMessage('Image: nothing rendered or loaded yet');
          return;
        }
        try {
          let targaRle = useSceneStore.getState().document.settings.targa_rle !== 0;
          if (format === 'targa' && options?.shiftKey) {
            const asked =
              typeof globalThis.confirm === 'function'
                ? globalThis.confirm('Save Targa: use run-length compression?')
                : false;
            useSceneStore.getState().update((draft) => {
              draft.settings.targa_rle = asked ? 1 : 0;
            });
            targaRle = asked;
          }
          const extension =
            format === 'png'
              ? '.png'
              : format === 'jpeg'
                ? '.jpg'
                : format === 'bmp'
                  ? '.bmp'
                  : '.tga';
          const description =
            format === 'png'
              ? 'PNG image'
              : format === 'jpeg'
                ? 'JPEG image'
                : format === 'bmp'
                  ? 'Windows BMP image'
                  : 'Targa image';
          const name = withExtension(useSceneStore.getState().fileName ?? 'render.png', extension);
          let bytes: Uint8Array;
          if (format === 'png') {
            bytes = dataUrlBytes(image.dataUrl);
          } else if (format === 'jpeg') {
            bytes = dataUrlBytes(
              await pngDataUrlToJpeg(
                image.dataUrl,
                useSceneStore.getState().document.settings.jpeg_quality,
              ),
            );
          } else {
            const rgba =
              image.rgba && image.rgba.length === image.width * image.height * 4
                ? image.rgba
                : (await dataUrlToRgba(image.dataUrl)).rgba;
            const picture = { width: image.width, height: image.height, rgba };
            bytes =
              format === 'bmp' ? encodeBmp24(picture) : encodeTga24(picture, { rle: targaRle });
          }
          const saved = await saveFile(name, bytes, extension, description);
          if (saved) {
            setMessage(`Saved ${saved}`);
            pushToast({ tone: 'success', message: `Saved ${saved}` });
          } else {
            setMessage('Save cancelled');
            pushToast({ tone: 'info', message: 'Save cancelled' });
          }
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          setMessage(`Save failed: ${detail}`);
          pushToast({ tone: 'error', message: 'Save failed', detail });
        }
      })();
    },
    [image],
  );

  /**
   * Save the HDR frame: a 16-bit display PNG (EV, bloom, tone curve, sRGB) or
   * scene-linear half OpenEXR. Needs the float frame an Enhanced HDR render keeps.
   */
  const saveHdr = useCallback(
    (format: 'png16' | 'exr') => {
      void (async () => {
        const frame = image?.float;
        if (!frame) {
          setMessage(`HDR save: ${hdrUnavailableReason(image) ?? 'no HDR frame'}`);
          return;
        }
        try {
          const extension = format === 'png16' ? '.png' : '.exr';
          const name = withExtension(useSceneStore.getState().fileName ?? 'render.png', extension);
          const bytes =
            format === 'png16'
              ? await encodePng16({
                  width: frame.width,
                  height: frame.height,
                  rows: (y, out) => displayRow16(frame, y, out),
                })
              : encodeExrHalf({
                  width: frame.width,
                  height: frame.height,
                  rgba: frame.rgba,
                  exposure: frame.exposure,
                  curve: frame.curve,
                });
          const saved = await saveFile(
            name,
            bytes,
            extension,
            format === 'png16' ? '16-bit PNG image' : 'OpenEXR image',
          );
          const message = saved ? `Saved ${saved}` : 'Save cancelled';
          setMessage(message);
          pushToast({ tone: saved ? 'success' : 'info', message });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          setMessage(`Save failed: ${detail}`);
          pushToast({ tone: 'error', message: 'Save failed', detail });
        }
      })();
    },
    [image],
  );

  /** Copy the Image window's picture to the clipboard as PNG. */
  const copyImage = useCallback(() => {
    void (async () => {
      if (!image) return;
      try {
        if (typeof ClipboardItem !== 'function' || !navigator.clipboard?.write) {
          throw new Error('the clipboard API is not available in this browser');
        }
        const blob = await (await fetch(image.dataUrl)).blob();
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        setImageStatus('copied to the clipboard');
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        setImageStatus(`copy failed: ${detail}`);
        pushToast({ tone: 'error', message: 'Copy failed', detail });
      }
    })();
  }, [image]);

  /** Image ▸ Load: open a picture into the Image window. */
  const loadImage = useCallback((actionId: string) => {
    void (async () => {
      try {
        const loaded = await openImageFile(IMAGE_LOAD_ACCEPT[actionId] ?? '.png');
        if (!loaded) return;
        setImage({
          width: loaded.width,
          height: loaded.height,
          dataUrl: loaded.dataUrl,
          format: imageFormatFromName(loaded.name),
          source: loaded.name,
        });
        setImageOpen(true);
        setImageStatus(null);
        setMessage(`Loaded ${loaded.name} (${loaded.width} × ${loaded.height})`);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        setMessage(`Load failed: ${detail}`);
        pushToast({ tone: 'error', message: 'Image load failed', detail });
      }
    })();
  }, []);

  /** Quality ▸ Low/Medium/High/Ultra/User: one undoable document update. */
  const applyQuality = useCallback((id: string) => {
    const preset = qualityPreset(id);
    if (!preset) return;
    if (preset.commands.length === 0) {
      setMessage(`${preset.script} is empty — nothing to apply`);
      return;
    }
    useSceneStore.getState().update((draft) => applyQualityPreset(draft, preset));
    setMessage(`Quality: ${preset.label}`);
  }, []);

  /**
   * Export ▸ Elevations: the result is the status line's text; a failure also
   * becomes an error toast (the export runs headless, so the status line may be
   * the only place the user would otherwise see it).
   */
  const exportElevations = useCallback(async (format: Parameters<typeof exportTerrain>[0]) => {
    const result = await exportTerrain(format);
    setMessage(result);
    if (result.startsWith('Export failed')) {
      pushToast({
        tone: 'error',
        message: 'Export failed',
        detail: result.replace(/^Export failed:\s*/, ''),
      });
    }
  }, []);

  const handleSwap = useCallback(() => setSwapped((current) => !current), []);

  /**
   * File ▸ Exit / Alt-X. Closing the *session* replaces the workspace with
   * `ClosedScreen`: the browser cannot close the tab reliably, so the screen is
   * the exit. A page the app script-opened is closed first; the screen is the
   * fallback when the browser refuses.
   */
  const closeSession = useCallback(() => {
    setSessionClosed(true);
    if (globalThis.opener) {
      try {
        globalThis.close();
      } catch {
        // Ignored: the closed screen below is the fallback.
      }
    }
  }, []);

  /**
   * An exit request: a saved scene leaves at once, unsaved work asks first
   * through the shared unsaved-changes dialog. Save and exit runs File ▸ Save
   * Landscape (the native `.vscape` download) and closes only once the scene
   * is clean, so a cancelled save leaves the dialog open; Exit without saving
   * keeps the document in memory for Reopen.
   */
  const requestExit = useCallback(() => {
    if (sessionClosed) return;
    if (!useSceneStore.getState().isDirty()) {
      closeSession();
      return;
    }
    void file.confirmUnsaved('exit').then((proceed) => {
      if (proceed) closeSession();
    });
  }, [closeSession, file, sessionClosed]);

  const reopenSession = useCallback(() => setSessionClosed(false), []);

  const handleMenuAction = useCallback(
    (id: string, modifiers?: { shiftKey?: boolean }) => {
      const actions: Record<string, () => Promise<void>> = {
        // After a reset the workspace opens on Terrain ▸ Creation, like a
        // fresh start. A cancelled New (an unsaved-changes answer) leaves the
        // current section alone because no load took place.
        'new-scene': async () => {
          const loads = useSceneStore.getState().loads;
          await file.newScene();
          if (useSceneStore.getState().loads !== loads) selectScreen(defaultScreenId);
        },
        'open-landscape': file.openLandscape,
        'open-region': file.openRegion,
        'save-landscape': file.saveLandscape,
        'save-elevations-only': file.saveElevationsOnly,
        'export-v4s': file.exportV4s,
        'load-scheme': file.loadColourScheme,
        'save-scheme': file.saveColourScheme,
        // The dialog owns the script picker and the `-o` frame output (F9).
        'run-script': async () => setRunScriptOpen(true),
        undo: async () => useSceneStore.getState().undo(),
        redo: async () => useSceneStore.getState().redo(),
        palette: async () => setPaletteOpen((open) => !open),
        // Feature switches are preferences (localStorage), not scene edits.
        settings: async () => setSettingsOpen(true),
        // File ▸ Exit: closes the session (see `requestExit`).
        exit: async () => requestExit(),
        'import-esri-ascii': async () => file.importHeightData('esri-ascii'),
        'import-usgs-ascii': async () => file.importHeightData('usgs-ascii'),
        'import-png16': async () => file.importHeightData('png16'),
        'import-geotiff': async () => file.importHeightData('geotiff'),
        'import-srtm': async () => file.importHeightData('srtm'),
        'import-terrarium': async () => file.importHeightData('terrarium'),
        'import-binary-elevations': file.importBinaryElevation,
        // File ▸ Settings ▸ Online elevation tiles can switch this off or change the source.
        'import-online-tiles': async () => {
          const settings = getFeatureSettings();
          const problem = !settings.onlineDem
            ? 'Online elevation tiles are off: enable them in File ▸ Settings first.'
            : templateProblem(settings.demTileTemplate);
          if (problem) {
            setMessage(problem);
            pushToast({ tone: 'info', message: problem });
            return;
          }
          setOnlineTilesOpen(true);
        },
        // Elevation exports of the derived grid; the result goes to the status bar.
        'export-ascii-z': async () => exportElevations('ascii-z'),
        'export-grd': async () => exportElevations('grd'),
        'export-dxf': async () => exportElevations('dxf'),
        // File ▸ Export ▸ Ground Colors ▸ Ground Colors as TGA… (F2).
        'export-ground-tga': async () => {
          try {
            const result = await exportGroundColoursTga();
            setMessage(result);
            if (result.includes('need to calculate')) {
              pushToast({ tone: 'error', message: result });
            }
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            setMessage(`Export failed: ${detail}`);
            pushToast({ tone: 'error', message: 'Ground colours export failed', detail });
          }
        },
        'image-save-png': async () => saveImage('png'),
        'image-save-png16': async () => saveHdr('png16'),
        'image-save-exr': async () => saveHdr('exr'),
        'image-save-jpeg': async () => saveImage('jpeg'),
        'image-save-bmp': async () => saveImage('bmp'),
        // Shift+Save Targa asks the RLE question (F1).
        'image-save-targa': async () => saveImage('targa', { shiftKey: modifiers?.shiftKey }),
        // The explicit variant for touch, which has no Shift.
        'image-save-targa-rle': async () => saveImage('targa', { shiftKey: true }),
        'image-load-pcx': async () => loadImage('image-load-pcx'),
        'image-load-bmp': async () => loadImage('image-load-bmp'),
        'image-load-jpg': async () => loadImage('image-load-jpg'),
        'image-load-targa': async () => loadImage('image-load-targa'),
        'quality-low': async () => applyQuality('low'),
        'quality-medium': async () => applyQuality('medium'),
        'quality-high': async () => applyQuality('high'),
        'quality-ultra': async () => applyQuality('ultra'),
        'quality-user': async () => applyQuality('user'),
        // Window menu: tabs first, then the shell's panels (S1).
        'window-next': async () => cycleScreen(1),
        'window-previous': async () => cycleScreen(-1),
        'window-focus-topo': async () => focusPanel('topo'),
        'window-focus-view': async () => focusPanel('view'),
        'window-focus-screens': async () => focusPanel('screens'),
        'window-image': async () => focusPanel('image'),
        render: async () => handleRender(),
        'swap-views': async () => handleSwap(),
        'toggle-fullscreen': async () => toggleFullscreen(),
        'window-materials': async () => useMaterialUi.getState().togglePanel(),
        'window-material-toolbar': async () => toggleToolbar(),
        'window-looks': async () => useLooksUi.getState().togglePanel(),
        'window-render-queue': async () => useRenderQueueUi.getState().toggle(),
        // Saved views (U4): `view-recall-N` jumps to the Nth view.
        'view-save': async () => {
          const view = saveCurrentView();
          pushToast({ tone: 'success', message: `Saved ${view.name}` });
        },
        ...Object.fromEntries(
          Array.from({ length: 9 }, (_, index) => [
            `view-recall-${index + 1}`,
            async () => {
              if (!recallView(index)) {
                pushToast({ tone: 'info', message: `No saved view ${index + 1}` });
              }
            },
          ]),
        ),
        'help-hints': async () => setHelpDialog('hints'),
        'help-shortcuts': async () => setHelpDialog('shortcuts'),
        'help-about-vistascape': async () => setHelpDialog('about-vistascape'),
        'help-about-landscape': async () => setHelpDialog('about-landscape'),
        'help-about-image': async () => setHelpDialog('about-image'),
      };
      const action = actions[id];
      if (action) void action();
    },
    [
      applyQuality,
      cycleScreen,
      exportElevations,
      file,
      focusPanel,
      handleRender,
      handleSwap,
      loadImage,
      requestExit,
      saveHdr,
      saveImage,
      selectScreen,
    ],
  );

  /**
   * What a palette entry can ask of the shell. `showScreen` is the Window-menu
   * path (open the section, raise the drawer in the narrow layout); a `param`
   * then focuses that setting's field once the section has rendered.
   */
  const paletteHost = useMemo<PaletteHost>(
    () => ({
      runAction: handleMenuAction,
      disabledActions,
      showScreen: (screen, options) => {
        if (screen === 'topo') focusPanel('topo');
        else if (screen === 'preview') focusPanel('view');
        else if (isGroupedScreen(screen)) {
          if (!touchMode && isNarrow) setDrawer('right');
          selectScreen(screen);
          const param = options?.param;
          if (param) {
            focusParamWhenReady(param, () =>
              globalThis.document
                .getElementById(`screen-section-${screen}`)
                ?.scrollIntoView?.({ block: 'nearest' }),
            );
          }
        }
      },
      openColourEditor: (page, slot) =>
        useMaterialUi.getState().openPanel({ page, ...(slot === undefined ? {} : { slot }) }),
      openGuide: (anchor) => {
        globalThis.open(`guide.html#${anchor}`, '_blank', 'noopener');
      },
    }),
    [disabledActions, focusPanel, handleMenuAction, isNarrow, selectScreen, touchMode],
  );

  // Global shortcuts from the registry (S2): Escape stops a running
  // generation/final render, Ctrl/Cmd+Z undoes, Ctrl/Cmd+Shift+Z or Ctrl+Y
  // redoes and Alt+X exits. Text fields keep their own undo and their own
  // Alt+X; the predicates read the live history at keydown time.
  useGlobalShortcuts(
    {
      stop: () => {
        cancelTerrainGeneration();
        cancelFinalRender();
      },
      undo: () => useSceneStore.getState().undo(),
      redo: () => useSceneStore.getState().redo(),
      exit: requestExit,
      palette: () => setPaletteOpen((open) => !open),
      'window-materials': () => useMaterialUi.getState().togglePanel(),
    },
    () => ({
      sessionClosed,
      canUndo: useSceneStore.getState().past.length > 0,
      canRedo: useSceneStore.getState().future.length > 0,
    }),
  );

  // The Android Back button closes an armed map tool or the Image window
  // before it leaves the app (dialogs and sheets register themselves).
  const mapToolArmed = useMapToolArmed();
  useBackEntry(touchMode && mapToolArmed, disarmMapTools);
  const closeImage = useCallback(() => setImageOpen(false), []);
  useBackEntry(touchMode && imageOpen, closeImage);

  useEffect(() => {
    if (!drawer) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDrawer(null);
    };
    globalThis.document.addEventListener('keydown', onKeyDown);
    return () => globalThis.document.removeEventListener('keydown', onKeyDown);
  }, [drawer]);

  // The viewport element is created once and rendered by `ViewportHost`'s
  // portal: the layout moves its host element between slots, so a swap never
  // remounts the canvas or its WebGL context. The column elements are memoized
  // too, so a status message or a render-progress tick does not re-render the
  // preview, the topo map or the active screen.
  const viewportView = useMemo(
    () => <Viewport onSizeChange={setViewport} onSwap={handleSwap} swapped={swapped} />,
    [handleSwap, swapped],
  );
  const left = useMemo(
    () => (
      <LeftColumn
        onRender={handleRender}
        renderDisabled={rendering || finalRenderBusy}
        swapped={swapped}
        onSwap={handleSwap}
      />
    ),
    [finalRenderBusy, handleRender, rendering, swapped, handleSwap],
  );
  const right = useMemo(
    () => (
      <RightColumn
        group={group}
        activeScreenId={activeScreenId}
        onGroupChange={handleGroupChange}
        onScreenChange={selectScreen}
      />
    ),
    [group, activeScreenId, handleGroupChange, selectScreen],
  );

  const themeActions = (
    <>
      {isNarrow && !touchMode ? (
        <>
          <ActionButton type="button" onClick={() => setDrawer('left')}>
            {swapped ? '3D view' : 'Topo'}
          </ActionButton>
          <ActionButton type="button" onClick={() => setDrawer('right')}>
            Screens
          </ActionButton>
        </>
      ) : null}
    </>
  );

  const isGallery = import.meta.env.DEV && route === '/gallery';

  const menuBar = (
    <MenuBar
      actions={themeActions}
      toolbar={
        <QuickToolbar
          onNewScene={() => void handleMenuAction('new-scene')}
          onSearch={() => setPaletteOpen(true)}
          onAction={handleMenuAction}
          disabledActions={disabledActions}
          onRender={handleRender}
          renderDisabled={renderBusy}
          onSwap={handleSwap}
          swapped={swapped}
        />
      }
      stacked={!isNarrow && !isGallery && !touchMode}
      touch={touchMode}
    />
  );

  const floatingPanels = (
    <>
      <MaterialsPanel />
      <LooksPanel />
      <RenderQueuePanel />
    </>
  );
  const statusBar = (
    <StatusBar
      message={message}
      progress={rendering ? renderProgress : null}
      viewport={viewport}
      kernel={kernel}
      themeMode={themeState.mode}
    />
  );
  const showTouchShell = touchMode && !isGallery;
  const touchShellProps = {
    menuBar,
    swapped,
    onSwap: handleSwap,
    screens: right,
    panels: floatingPanels,
  };

  return (
    <StyleSheetManager shouldForwardProp={(prop) => isPropValid(prop)}>
      <ThemeProvider theme={themes[themeState.mode]}>
        <DensityProvider density={densityForMode(mode)}>
          <LayoutModeContext.Provider value={mode}>
            <GlobalStyle />
            <Shell>
              {/* The single viewport lives in this portal for the whole session,
              whichever layout slot is showing it. */}
              <ViewportHost viewport={viewportView}>
                {sessionClosed ? (
                  // The session's screens, dialogs and the menu are gone; only Reopen
                  // (and the session glue, whose autosave is now off) remain.
                  <ClosedScreen onReopen={reopenSession} />
                ) : (
                  <>
                    {showTouchShell ? (
                      mode === 'phone' ? (
                        <PhoneShell {...touchShellProps} />
                      ) : (
                        <TabletShell {...touchShellProps} statusBar={statusBar} />
                      )
                    ) : (
                      <>
                        {isNarrow || isGallery ? menuBar : null}
                        {isGallery ? (
                          <Gallery />
                        ) : (
                          <Grid $narrow={isNarrow}>
                            {isNarrow ? null : (
                              <SidebarColumn>
                                {menuBar}
                                {left}
                              </SidebarColumn>
                            )}
                            {swapped ? (
                              <TopoMap onSwap={handleSwap} swapped={swapped} />
                            ) : (
                              <MaterialToolbarFrame>
                                <ViewportSlot />
                              </MaterialToolbarFrame>
                            )}
                            {isNarrow ? null : right}
                            {floatingPanels}
                          </Grid>
                        )}
                      </>
                    )}
                    {openDrawer ? (
                      <DrawerOverlay
                        onMouseDown={(event) => {
                          if (event.target === event.currentTarget) setDrawer(null);
                        }}
                      >
                        <DrawerPanel $side={openDrawer} data-testid={`drawer-${openDrawer}`}>
                          <DrawerHead>
                            <ActionButton
                              type="button"
                              onClick={() => setDrawer(null)}
                              aria-label="Close drawer"
                            >
                              ✕
                            </ActionButton>
                          </DrawerHead>
                          {openDrawer === 'left' ? left : right}
                        </DrawerPanel>
                      </DrawerOverlay>
                    ) : null}
                    <ImageWindow
                      open={imageOpen}
                      image={image}
                      status={imageStatus}
                      onClose={() => setImageOpen(false)}
                      onSavePng={() => saveImage('png')}
                      onSaveJpeg={() => saveImage('jpeg')}
                      onSaveBmp={() => saveImage('bmp')}
                      onSaveTarga={() => saveImage('targa')}
                      onSavePng16={() => saveHdr('png16')}
                      onSaveExr={() => saveHdr('exr')}
                      hdrDisabledReason={hdrDisabled}
                      onCopy={copyImage}
                    />
                    <BinaryElevationDialog
                      request={file.binaryElevation}
                      onCancel={() => file.resolveBinaryElevation(null)}
                      onAccept={(options) => file.resolveBinaryElevation(options)}
                    />
                    <RunScriptDialog
                      open={runScriptOpen}
                      onClose={() => setRunScriptOpen(false)}
                      onRun={(request) => {
                        setRunScriptOpen(false);
                        void file.runScriptFile(request);
                      }}
                    />
                    <SettingsDialog
                      open={settingsOpen}
                      onClose={() => setSettingsOpen(false)}
                      themePreference={themeState.preference}
                      onThemeChange={themeState.setPreference}
                    />
                    <HeightImportDialog
                      summary={file.heightSummary}
                      onCancel={() => file.resolveHeightSummary(false)}
                      onAccept={() => file.resolveHeightSummary(true)}
                    />
                    <OnlineTilesDialog
                      open={onlineTilesOpen}
                      template={getFeatureSettings().demTileTemplate}
                      currentSamples={useSceneStore.getState().document.settings.grid_size[0] - 1}
                      onCancel={() => setOnlineTilesOpen(false)}
                      onAccept={(request) => {
                        setOnlineTilesOpen(false);
                        void file.importOnlineTiles(request, getFeatureSettings().demTileTemplate);
                      }}
                    />
                    <CommandPalette
                      open={paletteOpen}
                      onClose={() => setPaletteOpen(false)}
                      host={paletteHost}
                    />
                    <RenderProgressDialog
                      open={rendering}
                      progress={renderProgress}
                      onCancel={cancelFinalRender}
                    />
                    {/* A script's Pause suspends the run until this answers. */}
                    <ScriptPauseDialog
                      request={file.scriptPause}
                      onAnswer={file.resolveScriptPause}
                    />
                    {/* Exit and the scene-replacing loads ask here before
                    dropping unsaved work. */}
                    <UnsavedChangesDialog request={file.unsaved} onAnswer={file.resolveUnsaved} />
                    <HelpDialogs
                      id={helpDialog}
                      onClose={() => setHelpDialog(null)}
                      image={image}
                      kernelVersion={kernel.version}
                    />
                    {showTouchShell ? null : statusBar}
                  </>
                )}
                {/* Mounted once, never unmounted: `closed` only switches the
                autosave off and clears the record, so Reopen gets the same
                session back without re-running the startup scene. */}
                <SceneSession file={file} closed={sessionClosed} onMessage={setMessage} />
                <Toaster />
              </ViewportHost>
            </Shell>
          </LayoutModeContext.Provider>
        </DensityProvider>
      </ThemeProvider>
    </StyleSheetManager>
  );
}
