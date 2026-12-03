import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import styled from 'styled-components';

import { letterboxedFrame } from '@/app/layout/viewportFrame';
import { cancelFinalRender, setRenderHook } from '@/app/renderHook';
import { isTestMode } from '@/app/testMode';
import { advanceWavePhase } from '@/scene/waterField';
import { currentFeatures, currentRenderMode } from '@/render/features';
import { frameFromRgba } from '@/render/final';
import { bindPreviewSuspension } from '@/render/previewSuspend';
import {
  axesFromKeys,
  cameraFrame,
  dollyPatch,
  flyPatch,
  lookPatch,
  pixelRay,
  Preview,
  type PreviewStats,
} from '@/render';
import { applyTargetPosition, viewDistance } from '@/scene/derived';
import type { SceneSettings } from '@/scene/schema.gen';
import { elevationAt } from '@/scene/terrainSampling';
import { getTerrainRuntime } from '@/scene/terrainRuntime';
import { selectSettings, useSceneStore } from '@/scene/store';
import { useUiStore } from '@/scene/uiState';

/**
 * The viewport's outer box. The canvas inside it is *letterboxed* to the final
 * render's aspect ratio (see `viewportFrame.ts`), so the wrap shows the
 * surround colour in the letterbox bars and centers the render frame.
 */
const Wrap = styled.div`
  position: relative;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: ${({ theme }) => theme.app.viewportSurround};
  border: 1px solid ${({ theme }) => theme.app.viewportBorder};
  overflow: hidden;
`;

/**
 * The render canvas. Its CSS size is set inline to the letterboxed frame, so
 * the drawing buffer (canvas size × dpr × adaptive scale, read from this
 * element's rect in `render/preview.ts`) is exactly the final render's frame,
 * up to scale.
 */
const Canvas = styled.canvas`
  display: block;
  touch-action: none;
  outline: none;
`;

const Overlay = styled.div`
  position: absolute;
  top: 6px;
  left: 8px;
  display: flex;
  gap: 10px;
  font-family: ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace;
  font-size: 11px;
  color: #9aa39d;
  pointer-events: none;
  text-shadow: 0 1px 0 rgba(0, 0, 0, 0.6);
`;

const Hint = styled.div`
  position: absolute;
  bottom: 6px;
  left: 8px;
  font-size: 11px;
  color: #8f9891;
  pointer-events: none;
  text-shadow: 0 1px 0 rgba(0, 0, 0, 0.6);
`;

const ErrorNote = styled.div`
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  text-align: center;
  font-size: 12px;
  color: ${({ theme }) => theme.app.textMuted};
`;

export interface ViewportSize {
  /** CSS pixels. */
  width: number;
  height: number;
  /** Device pixel ratio actually used for the backing store (capped at 3). */
  dpr: number;
}

export interface ViewportProps {
  onSizeChange?: (size: ViewportSize) => void;
}

/** Keys the viewport owns; ignored while a text field has focus. */
const FLY_KEYS = new Set(['w', 'a', 's', 'd', 'q', 'e']);

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

/**
 * Keep the camera 1 m above the terrain after a navigation move (a preview
 * convenience, not a scene rule: the renderer lets the camera go underground,
 * so typed values, loaded scenes, scripts and undo are never clamped).
 */
function keepAboveGround(settings: SceneSettings) {
  const runtime = getTerrainRuntime();
  const grid = runtime.grid;
  // A locked Z is read-only (camera.md "Locks").
  if (!grid || settings.camera_locks[2]) return;
  // The derived grid's own cell size, so a resized landscape samples the same
  // cells the renderer draws (terrain.md rule 8), and the render-time vertical
  // scale, so the ground is the surface the mesh draws (T17).
  const ground = elevationAt(
    grid,
    settings.camera_position[0],
    settings.camera_position[1],
    runtime.spacingX,
    runtime.spacingY,
    settings.vertical_scale,
  );
  if (settings.camera_position[2] < ground + 1) settings.camera_position[2] = ground + 1;
}

/**
 * Whether the viewport's canvas is on screen: `ViewportHost` keeps the
 * component mounted for the whole page, but its host leaves the document when
 * no layout slot shows it (the session is closed, or the narrow layout's
 * drawer holding it is shut). Keyboard flight only acts on a shown viewport.
 */
export function viewportShown(canvas: HTMLCanvasElement | null): boolean {
  return canvas !== null && canvas.isConnected;
}

/**
 * The 3D viewport: the live preview.
 *
 * The canvas is letterboxed to the image size's aspect ratio (the wrap's
 * surround shows in the bars), so the preview shows exactly the frame the
 * final render will produce and overlay placement lines up with it.
 *
 * Navigation: right-drag looks, WASD/QE fly, wheel moves
 * along the view, Shift is faster. Every move goes through the store, so the
 * Camera screen's fields follow live and undo works. With a placement mode
 * armed, a left click in the preview moves the *target* along the clicked ray
 * at the stored distance (camera.md "Place camera / Place target").
 */
export function Viewport({ onSizeChange }: ViewportProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [stats, setStats] = useState<PreviewStats | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The wrap's CSS size and dpr; the render frame is derived from these. */
  const [wrap, setWrap] = useState({ width: 0, height: 0, dpr: 1 });
  const [imageWidth, imageHeight] = useSceneStore(selectSettings).image_size;

  const setFps = useUiStore((state) => state.setFps);
  const setReduced = useUiStore((state) => state.setReducedResolution);

  // --- renderer lifecycle ---------------------------------------------------
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const preview = new Preview({
      canvas,
      onStats: (next) => {
        setStats(next);
        setFps(next.fps);
        setReduced(next.scale < 1);
      },
      onError: setError,
    });
    if (preview.renderer && isTestMode()) {
      // Test seam: the browser smoke suite can force the tiled final-render
      // path at small sizes.
      (globalThis as unknown as Record<string, unknown>).__RENDERER__ = preview.renderer;
    }
    if (!preview.renderer) {
      setError('WebGL2 is not available in this browser — the preview cannot draw.');
      return () => preview.dispose();
    }
    // The loop is bound to the preview suspension instead of being started
    // directly. An animation export stops it for the length of the run
    // (no rAF churn, no draw from a scene/camera push) and restarts it with one
    // catch-up frame when the run clears the suspension. The render hook below
    // is *not* gated, so the export's own frames and a still Render draw
    // normally.
    const unbindSuspend = bindPreviewSuspension(preview);

    // The Render button, File ▸ Run Script and the parity harness all render
    // through the same renderer.
    setRenderHook(
      async ({
        width,
        height,
        supersample,
        ditherSeed,
        onProgress,
        isCancelled,
        mode: requestedMode,
        features: requestedFeatures,
      }) => {
        preview.syncScene();
        const renderer = preview.renderer;
        if (!renderer) return null;
        // File ▸ Settings ▸ Enhanced decides the mode and its feature flags. The
        // still Render button, scripts and the animation loop all come through
        // here; the caller may pass them explicitly, otherwise read the live
        // switch. Classic (the default) leaves every pixel unchanged.
        const mode = requestedMode ?? currentRenderMode();
        const features = requestedFeatures ?? currentFeatures();
        // The async form yields between tiles, so the progress bar paints and a
        // cancel (Esc / right click) lands while a large render is running.
        const frame = await renderer.renderImageAsync(width, height, mode, {
          supersample,
          ditherSeed,
          onProgress,
          isCancelled,
          features,
        });
        if (!frame || frame.cancelled) return null;
        // Rule 5: every completed render advances the wave phase by one frame.
        // Preview frames do not, so a still render is reproducible.
        advanceWavePhase();
        return frameFromRgba(frame.rgba, frame.width, frame.height);
      },
    );

    return () => {
      unbindSuspend();
      setRenderHook(null);
      preview.dispose();
    };
  }, [setFps, setReduced]);

  // --- size reporting -------------------------------------------------------
  // The wrap is measured (not the canvas): the canvas's own CSS size is the
  // letterboxed frame derived from the wrap and the image size, so measuring
  // it would feed the frame back into itself.
  const measure = useCallback(() => {
    const el = wrapRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const dpr = Math.min(globalThis.devicePixelRatio || 1, 3);
    setWrap((current) => {
      const next = {
        width: Math.max(1, Math.round(rect.width)),
        height: Math.max(1, Math.round(rect.height)),
        dpr,
      };
      return current.width === next.width &&
        current.height === next.height &&
        current.dpr === next.dpr
        ? current
        : next;
    });
  }, []);

  useEffect(() => {
    measure();
    const el = wrapRef.current;
    const observer =
      typeof globalThis.ResizeObserver === 'function'
        ? new globalThis.ResizeObserver(measure)
        : null;
    if (el) observer?.observe(el);
    globalThis.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      globalThis.removeEventListener('resize', measure);
    };
  }, [measure]);

  // The frame follows the image size as well: re-measure when it changes.
  useEffect(() => {
    measure();
  }, [measure, imageWidth, imageHeight]);

  /** The render frame: the largest image-aspect rect fitting the wrap. */
  const frame = useMemo(
    () => letterboxedFrame(wrap.width, wrap.height, imageWidth, imageHeight),
    [wrap.width, wrap.height, imageWidth, imageHeight],
  );
  /** What the preview actually draws and what the status bar reports. */
  const size = useMemo<ViewportSize>(
    () => ({ width: frame.width, height: frame.height, dpr: wrap.dpr }),
    [frame, wrap.dpr],
  );

  useEffect(() => {
    onSizeChange?.(size);
  }, [size, onSizeChange]);

  // --- navigation: right-drag look -----------------------------------------
  const lookRef = useRef<{ x: number; y: number } | null>(null);

  const onPointerDown = useCallback((event: React.PointerEvent<HTMLCanvasElement>) => {
    if (event.button === 2) {
      lookRef.current = { x: event.clientX, y: event.clientY };
      event.currentTarget.setPointerCapture(event.pointerId);
      event.preventDefault();
      return;
    }
    if (event.button !== 0) return;
    // Left click with a placement mode armed: move the target along the ray.
    // The Move tool is a topo-map drag (there is nothing to select in the 3D
    // view), so it leaves the viewport to navigation.
    const placement = useUiStore.getState().placement;
    if (placement === 'none' || placement === 'move') return;
    const canvas = event.currentTarget;
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(globalThis.devicePixelRatio || 1, 3);
    const width = Math.max(1, Math.round(rect.width * dpr));
    const height = Math.max(1, Math.round(rect.height * dpr));
    const x = (event.clientX - rect.left) * dpr;
    const y = (event.clientY - rect.top) * dpr;
    const settings = useSceneStore.getState().document.settings;
    const frame = cameraFrame(settings.camera_position, settings.target_position, settings.bank);
    const ray = pixelRay(
      x,
      y,
      settings.camera_position,
      frame,
      Math.max(1e-6, settings.focal_length),
      width,
      height,
    );
    const distance = viewDistance(settings.camera_position, settings.target_position);
    const target: [number, number, number] = [
      Math.round((settings.camera_position[0] + ray.direction[0] * distance) * 100) / 100,
      Math.round((settings.camera_position[1] + ray.direction[1] * distance) * 100) / 100,
      Math.round((settings.camera_position[2] + ray.direction[2] * distance) * 100) / 100,
    ];
    useSceneStore.getState().update((draft) => {
      Object.assign(draft.settings, applyTargetPosition(draft.settings, target));
    });
  }, []);

  const onPointerMove = useCallback((event: React.PointerEvent<HTMLCanvasElement>) => {
    const last = lookRef.current;
    if (!last) return;
    const dx = event.clientX - last.x;
    const dy = event.clientY - last.y;
    lookRef.current = { x: event.clientX, y: event.clientY };
    if (dx === 0 && dy === 0) return;
    useSceneStore.getState().update(
      (draft) => {
        Object.assign(draft.settings, lookPatch(draft.settings, dx, dy));
      },
      { coalesce: 'viewport-look' },
    );
  }, []);

  const endLook = useCallback((event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!lookRef.current) return;
    lookRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }, []);

  // --- navigation: wheel dolly ---------------------------------------------
  // A native listener: React's `onWheel` is passive, so its preventDefault
  // would be ignored and the page would scroll along with the dolly.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (event: WheelEvent) => {
      const notches = -event.deltaY / 100;
      if (notches === 0) return;
      event.preventDefault();
      useSceneStore.getState().update(
        (draft) => {
          const patch = dollyPatch(draft.settings, notches);
          if (!patch) return;
          Object.assign(draft.settings, patch);
          keepAboveGround(draft.settings);
        },
        { coalesce: 'viewport-dolly' },
      );
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, []);

  // --- navigation: WASD/QE flight ------------------------------------------
  useEffect(() => {
    const keys = new Set<string>();
    let frame = 0;
    let last = 0;

    const step = (now: number) => {
      const seconds = last ? (now - last) / 1000 : 0;
      last = now;
      // The view went away mid-flight (Exit, drawer closed): stop flying.
      if (!viewportShown(canvasRef.current)) {
        keys.clear();
        frame = 0;
        return;
      }
      const axes = axesFromKeys(keys);
      if (axes.right || axes.forward || axes.up) {
        const fast = keys.has('shift');
        useSceneStore.getState().update(
          (draft) => {
            const patch = flyPatch(draft.settings, axes, seconds, fast);
            if (!patch) return;
            Object.assign(draft.settings, patch);
            keepAboveGround(draft.settings);
          },
          { coalesce: 'viewport-fly' },
        );
      }
      frame = requestAnimationFrame(step);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      // The viewport stays mounted (in `ViewportHost`'s portal) when no slot
      // shows it: after File ▸ Exit, or in the narrow layout with its drawer
      // closed. A canvas out of the document must not fly the camera.
      if (!viewportShown(canvasRef.current)) return;
      if (isTypingTarget(event.target)) return;
      // Browser/app shortcuts (Ctrl+S, Cmd+Z…) are not flight, and macOS never
      // sends the keyup for a key released while Cmd is down.
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      // A modal dialog owns the keyboard.
      if (document.querySelector('[role="dialog"]')) return;
      const key = event.key.toLowerCase();
      if (key === 'shift') keys.add('shift');
      if (!FLY_KEYS.has(key)) return;
      event.preventDefault();
      if (keys.size === 0 || !frame) {
        last = 0;
        frame = requestAnimationFrame(step);
      }
      keys.add(key);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase();
      keys.delete(key);
      if (key === 'shift') keys.delete('shift');
      if (keys.size === 0 && frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
    };
    const onBlur = () => {
      keys.clear();
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
    };

    globalThis.addEventListener('keydown', onKeyDown);
    globalThis.addEventListener('keyup', onKeyUp);
    globalThis.addEventListener('blur', onBlur);
    return () => {
      globalThis.removeEventListener('keydown', onKeyDown);
      globalThis.removeEventListener('keyup', onKeyUp);
      globalThis.removeEventListener('blur', onBlur);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  const placement = useUiStore((state) => state.placement);

  return (
    <Wrap ref={wrapRef} data-testid="viewport">
      <Canvas
        ref={canvasRef}
        style={{ width: frame.width, height: frame.height }}
        aria-label="3D preview"
        role="img"
        tabIndex={0}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endLook}
        onPointerCancel={endLook}
        onContextMenu={(event) => {
          // The renderer aborts a running render with the right mouse button
          // (render.md); outside a render the flag is cleared on the next one.
          event.preventDefault();
          cancelFinalRender();
        }}
      />
      <Overlay aria-hidden>
        <span>{stats ? `${stats.fps.toFixed(0)} fps` : 'preview'}</span>
        <span>
          {size.width}×{size.height}
          {stats && stats.scale < 1 ? ` @ ${Math.round(stats.scale * 100)}%` : ''}
        </span>
        <span>
          render {imageWidth}×{imageHeight}
        </span>
        {stats ? <span>{Math.round(stats.triangles / 1000)}k tris</span> : null}
      </Overlay>
      <Hint aria-hidden>
        {placement === 'none' || placement === 'move'
          ? 'right-drag look · WASD/QE fly · wheel move · shift fast'
          : `click to place ${placement}`}
      </Hint>
      {error ? <ErrorNote>{error}</ErrorNote> : null}
    </Wrap>
  );
}
