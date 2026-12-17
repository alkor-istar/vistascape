import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import styled from 'styled-components';

import { letterboxedFrame } from '@/app/layout/viewportFrame';
import { cancelFinalRender, setRenderHook } from '@/app/renderHook';
import { handlePreviewPick } from '@/app/materialPicking';
import { isTestMode } from '@/app/testMode';
import { advanceWavePhase } from '@/scene/waterField';
import { currentFeatures, currentRenderMode } from '@/render/features';
import { finalTileSize } from '@/render/renderer';
import { frameFromRgba } from '@/render/final';
import { setActivePreview } from '@/render/activePreview';
import { bindPreviewSuspension } from '@/render/previewSuspend';
import { useMaterialUi } from '@/scene/materialUiState';
import {
  axesFromKeys,
  cameraFrame,
  dollyPatch,
  dollyToPointPatch,
  flyPatch,
  focusPatch,
  frameAllPatch,
  lookPatch,
  orbitPatch,
  panPatch,
  pickTerrain,
  pixelRay,
  Preview,
  setPreviewCameraOverride,
  setPreviewLightOverride,
  type PreviewStats,
} from '@/render';
import { ViewportTools } from '@/app/layout/ViewportTools';
import { placementArmed, resolveGesture } from '@/app/layout/viewportGestures';
import { applyTargetPosition, headingPitchFrom, sunFromRay, viewDistance } from '@/scene/derived';
import { recallView, VIEW_RECALL_SLOTS } from '@/scene/views';
import type { SceneSettings } from '@/scene/schema.gen';
import { elevationAt } from '@/scene/terrainSampling';
import type { Vec3 } from '@/render/camera';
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

const PickHint = styled.div`
  position: absolute;
  top: 24px;
  left: 8px;
  padding: 2px 6px;
  font-size: 11px;
  color: #fff;
  background: rgba(0, 0, 0, 0.6);
  pointer-events: none;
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

/** The canvas's drawing-buffer size and the pointer's position in it. */
function canvasPoint(canvas: HTMLCanvasElement, clientX: number, clientY: number) {
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(globalThis.devicePixelRatio || 1, 3);
  return {
    x: (clientX - rect.left) * dpr,
    y: (clientY - rect.top) * dpr,
    width: Math.max(1, Math.round(rect.width * dpr)),
    height: Math.max(1, Math.round(rect.height * dpr)),
    cssWidth: Math.max(1, rect.width),
    cssHeight: Math.max(1, rect.height),
  };
}

/** The view ray through a client position. */
function rayAtClient(canvas: HTMLCanvasElement, clientX: number, clientY: number) {
  const point = canvasPoint(canvas, clientX, clientY);
  const settings = useSceneStore.getState().document.settings;
  const frame = cameraFrame(settings.camera_position, settings.target_position, settings.bank);
  return pixelRay(
    point.x,
    point.y,
    settings.camera_position,
    frame,
    Math.max(1e-6, settings.focal_length),
    point.width,
    point.height,
  );
}

/** The terrain point under a client position, or null on a miss. */
function pickAtClient(canvas: HTMLCanvasElement, clientX: number, clientY: number): Vec3 | null {
  const runtime = getTerrainRuntime();
  if (!runtime.grid) return null;
  const settings = useSceneStore.getState().document.settings;
  const hit = pickTerrain(
    rayAtClient(canvas, clientX, clientY),
    runtime.grid,
    runtime.spacingX,
    runtime.spacingY,
    settings.vertical_scale,
  );
  return hit ? hit.point : null;
}

/** Write a navigation patch through the store (one coalesced undo step per drag). */
function commitNavigation(
  build: (settings: SceneSettings) => Partial<SceneSettings> | null,
  coalesce: string,
) {
  useSceneStore.getState().update(
    (draft) => {
      const patch = build(draft.settings);
      // A degenerate camera (camera == target) has no view frame: leave it alone.
      if (
        !patch ||
        !Object.values(patch)
          .flat()
          .every((v) => typeof v !== 'number' || Number.isFinite(v))
      )
        return;
      Object.assign(draft.settings, patch);
      keepAboveGround(draft.settings);
    },
    { coalesce },
  );
}

/** Animation length of a focus move, ms. */
const FOCUS_MS = 220;

/**
 * Move to a focus patch with a short transient camera override, then commit
 * once (so the whole focus is one undo step and the document never holds an
 * in-between frame).
 */
function animateFocus(
  patch: Partial<SceneSettings> & { camera_position: [number, number, number] },
) {
  const commit = () => {
    setPreviewCameraOverride(null);
    commitNavigation(() => patch, 'viewport-focus-' + Date.now());
  };
  const state = useSceneStore.getState();
  const settings = state.document.settings;
  const reduced =
    typeof globalThis.matchMedia === 'function' &&
    globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches;
  // The Path screen owns the override while a frame is scrubbed.
  if (
    reduced ||
    useUiStore.getState().pathFrame !== null ||
    typeof requestAnimationFrame !== 'function'
  ) {
    commit();
    return;
  }
  const from = [...settings.camera_position] as Vec3;
  const to = patch.camera_position;
  const aim = headingPitchFrom(to, (patch.target_position ?? settings.target_position) as Vec3);
  const start = performance.now();
  const step = (now: number) => {
    const t = Math.min(1, (now - start) / FOCUS_MS);
    const e = t * t * (3 - 2 * t);
    if (t >= 1) {
      commit();
      return;
    }
    setPreviewCameraOverride({
      position: [
        from[0] + (to[0] - from[0]) * e,
        from[1] + (to[1] - from[1]) * e,
        from[2] + (to[2] - from[2]) * e,
      ],
      bank: settings.bank,
      heading: settings.heading + (aim.heading - settings.heading) * e,
      pitch: settings.pitch + (aim.pitch - settings.pitch) * e,
    });
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/** Frame the whole terrain (the `F` key and the tool strip). */
function frameAll() {
  const runtime = getTerrainRuntime();
  if (!runtime.grid) return;
  const scale = useSceneStore.getState().document.settings.vertical_scale;
  const extent = {
    width: runtime.grid.width * runtime.spacingX,
    depth: runtime.grid.height * runtime.spacingY,
    minZ: runtime.minElevation * scale,
    maxZ: runtime.maxElevation * scale,
  };
  commitNavigation((settings) => frameAllPatch(settings, extent), 'viewport-frame-' + Date.now());
}

export interface ViewportSize {
  /** CSS pixels. */
  width: number;
  height: number;
  /** Device pixel ratio actually used for the backing store (capped at 3). */
  dpr: number;
}

export interface ViewportProps {
  onSizeChange?: (size: ViewportSize) => void;
  /** Swap the viewport with the topographic map. */
  onSwap?: () => void;
  swapped?: boolean;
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
 * Navigation: left-drag orbits (or the Sun/Fly tool), shift- or middle-drag pans, right-drag looks, WASD/QE fly, wheel dollies toward the cursor (see `viewportGestures.ts`)
 * along the view, Shift is faster. Every move goes through the store, so the
 * Camera screen's fields follow live and undo works. With a placement mode
 * armed, a left click in the preview moves the *target* along the clicked ray
 * at the stored distance (camera.md "Place camera / Place target").
 */
export function Viewport({ onSizeChange, onSwap, swapped }: ViewportProps) {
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
    setActivePreview(preview);

    // The Render button, File ▸ Run Script and the parity harness all render
    // through the same renderer.
    setRenderHook(
      async ({
        width,
        height,
        supersample,
        ditherSeed,
        windTime,
        onProgress,
        isCancelled,
        mode: requestedMode,
        features: requestedFeatures,
        keepFloat,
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
          windTime,
          onProgress,
          isCancelled,
          features,
          tileSize: finalTileSize(),
          keepFloat,
        });
        if (!frame || frame.cancelled) return null;
        // Rule 5: every completed render advances the wave phase by one frame.
        // Preview frames do not, so a still render is reproducible.
        advanceWavePhase();
        const result = frameFromRgba(frame.rgba, frame.width, frame.height);
        if (frame.float) result.float = frame.float;
        return result;
      },
    );

    return () => {
      unbindSuspend();
      setRenderHook(null);
      setActivePreview(null);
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

  // --- navigation: pointer gestures ------------------------------------------
  // Which gesture wins is `resolveGesture` (viewportGestures.ts). Every drag
  // reuses one coalesce key, so it is one undo step; the sun drag goes through
  // the transient light override and commits once on release.
  const dragRef = useRef<{
    mode: 'look' | 'pan' | 'orbit' | 'sun';
    x: number;
    y: number;
    moved: boolean;
    light?: { azimuth: number; declination: number };
  } | null>(null);
  const sunKeyRef = useRef(false);
  /** Active touch pointers, for the two-finger pinch/pan. */
  const touchesRef = useRef(new Map<number, { x: number; y: number }>());
  const pinchRef = useRef<{ distance: number; x: number; y: number } | null>(null);
  const longPressRef = useRef<{ timer: number; x: number; y: number } | null>(null);

  const clearLongPress = useCallback(() => {
    if (longPressRef.current) globalThis.clearTimeout(longPressRef.current.timer);
    longPressRef.current = null;
  }, []);

  const focusAt = useCallback((canvas: HTMLCanvasElement, x: number, y: number, close: boolean) => {
    const point = pickAtClient(canvas, x, y);
    if (!point) return;
    const settings = useSceneStore.getState().document.settings;
    animateFocus(focusPatch(settings, point, close));
  }, []);

  const onPointerDown = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      const canvas = event.currentTarget;
      const ui = useUiStore.getState();
      // The Materials panel's slot pick / eyedropper takes the next primary click.
      if (
        event.button === 0 &&
        handlePreviewPick(useMaterialUi.getState().pickMode, event, canvas)
      ) {
        event.preventDefault();
        return;
      }
      if (event.pointerType === 'touch') {
        touchesRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
        canvas.setPointerCapture(event.pointerId);
        if (touchesRef.current.size === 2) {
          // A second finger turns the orbit into a pinch/pan.
          clearLongPress();
          dragRef.current = null;
          const [a, b] = [...touchesRef.current.values()] as [
            { x: number; y: number },
            { x: number; y: number },
          ];
          pinchRef.current = {
            distance: Math.hypot(a.x - b.x, a.y - b.y),
            x: (a.x + b.x) / 2,
            y: (a.y + b.y) / 2,
          };
          return;
        }
      }
      const gesture = resolveGesture({
        button: event.button,
        shiftKey: event.shiftKey,
        placement: ui.placement,
        tool: ui.viewportTool,
        sunKeyHeld: sunKeyRef.current,
      });
      if (gesture === 'none') return;
      if (gesture === 'place') {
        // Left click with a placement mode armed: move the target along the ray
        // at the stored distance (camera.md "Place camera / Place target").
        const settings = useSceneStore.getState().document.settings;
        const ray = rayAtClient(canvas, event.clientX, event.clientY);
        const distance = viewDistance(settings.camera_position, settings.target_position);
        const target: [number, number, number] = [
          Math.round((settings.camera_position[0] + ray.direction[0] * distance) * 100) / 100,
          Math.round((settings.camera_position[1] + ray.direction[1] * distance) * 100) / 100,
          Math.round((settings.camera_position[2] + ray.direction[2] * distance) * 100) / 100,
        ];
        useSceneStore.getState().update((draft) => {
          Object.assign(draft.settings, applyTargetPosition(draft.settings, target));
        });
        return;
      }
      dragRef.current = { mode: gesture, x: event.clientX, y: event.clientY, moved: false };
      canvas.setPointerCapture(event.pointerId);
      event.preventDefault();
      if (event.pointerType === 'touch' && gesture === 'orbit') {
        // Long-press focuses the terrain under the finger.
        const { clientX, clientY } = event;
        longPressRef.current = {
          x: clientX,
          y: clientY,
          timer: window.setTimeout(() => {
            longPressRef.current = null;
            dragRef.current = null;
            focusAt(canvas, clientX, clientY, false);
          }, 600),
        };
      }
    },
    [clearLongPress, focusAt],
  );

  const onPointerMove = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      const canvas = event.currentTarget;
      if (touchesRef.current.has(event.pointerId)) {
        touchesRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
        const pinch = pinchRef.current;
        if (pinch && touchesRef.current.size >= 2) {
          const [a, b] = [...touchesRef.current.values()] as [
            { x: number; y: number },
            { x: number; y: number },
          ];
          const distance = Math.hypot(a.x - b.x, a.y - b.y);
          const mx = (a.x + b.x) / 2;
          const my = (a.y + b.y) / 2;
          const point = canvasPoint(canvas, mx, my);
          const notches = (distance - pinch.distance) / 40;
          const dx = mx - pinch.x;
          const dy = my - pinch.y;
          pinchRef.current = { distance, x: mx, y: my };
          commitNavigation((settings) => {
            let patch = Object.assign(
              {},
              panPatch(settings, dx, dy, point.cssWidth, point.cssHeight),
            ) as Partial<SceneSettings>;
            if (notches !== 0) {
              const next = { ...settings, ...patch } as SceneSettings;
              const dolly = dollyPatch(next, notches);
              if (dolly) patch = { ...patch, ...dolly };
            }
            return patch;
          }, 'viewport-pinch');
          return;
        }
      }
      const drag = dragRef.current;
      if (!drag) return;
      const dx = event.clientX - drag.x;
      const dy = event.clientY - drag.y;
      if (drag.mode !== 'sun' && dx === 0 && dy === 0) return;
      if (longPressRef.current) {
        // A real drag cancels the long-press.
        if (
          Math.hypot(
            event.clientX - longPressRef.current.x,
            event.clientY - longPressRef.current.y,
          ) > 6
        ) {
          clearLongPress();
        }
      }
      drag.x = event.clientX;
      drag.y = event.clientY;
      drag.moved = true;
      if (drag.mode === 'look') {
        commitNavigation((settings) => lookPatch(settings, dx, dy), 'viewport-look');
      } else if (drag.mode === 'orbit') {
        commitNavigation((settings) => orbitPatch(settings, dx, dy), 'viewport-orbit');
      } else if (drag.mode === 'pan') {
        const size = canvasPoint(canvas, event.clientX, event.clientY);
        commitNavigation(
          (settings) => panPatch(settings, dx, dy, size.cssWidth, size.cssHeight),
          'viewport-pan',
        );
      } else {
        const ray = rayAtClient(canvas, event.clientX, event.clientY);
        const current = useSceneStore.getState().document.settings;
        const sun = sunFromRay(ray.direction, current.sun_azimuth);
        const light = {
          azimuth: Math.round(sun.azimuth * 10) / 10,
          declination: Math.round(sun.declination * 10) / 10,
        };
        drag.light = light;
        setPreviewLightOverride({ ...light });
      }
    },
    [clearLongPress],
  );

  const endDrag = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      const canvas = event.currentTarget;
      clearLongPress();
      if (touchesRef.current.delete(event.pointerId) && touchesRef.current.size < 2) {
        pinchRef.current = null;
      }
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
      const drag = dragRef.current;
      if (!drag) return;
      dragRef.current = null;
      if (drag.mode === 'sun') {
        const light = drag.light;
        if (light) {
          // One commit (and one Classic shade-map rebuild) per sun drag.
          useSceneStore.getState().update(
            (draft) => {
              draft.settings.sun_azimuth = light.azimuth;
              draft.settings.sun_declination = light.declination;
            },
            { coalesce: 'sun-drag' },
          );
        }
        setPreviewLightOverride(null);
      }
    },
    [clearLongPress],
  );

  const onDoubleClick = useCallback(
    (event: React.MouseEvent<HTMLCanvasElement>) => {
      if (placementArmed(useUiStore.getState().placement)) return;
      focusAt(event.currentTarget, event.clientX, event.clientY, event.altKey);
    },
    [focusAt],
  );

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
      // Toward the terrain under the cursor; along the view on a miss.
      const point = pickAtClient(canvas, event.clientX, event.clientY);
      commitNavigation(
        (settings) =>
          (point ? dollyToPointPatch(settings, notches, point) : null) ??
          dollyPatch(settings, notches),
        'viewport-dolly',
      );
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, []);

  // --- keys: F frames the terrain, L holds the Sun tool, Ctrl+Shift+1..9 recall
  useEffect(() => {
    const usable = (event: KeyboardEvent) =>
      viewportShown(canvasRef.current) &&
      !isTypingTarget(event.target) &&
      !document.querySelector('[role="dialog"]');
    const onKeyDown = (event: KeyboardEvent) => {
      if (!usable(event)) return;
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey) {
        const digit = /^Digit([1-9])$/.exec(event.code);
        if (digit && Number(digit[1]) <= VIEW_RECALL_SLOTS) {
          if (recallView(Number(digit[1]) - 1)) event.preventDefault();
        }
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === 'f' && !event.repeat) frameAll();
      if (key === 'l') sunKeyRef.current = true;
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === 'l') sunKeyRef.current = false;
    };
    const onBlur = () => {
      sunKeyRef.current = false;
    };
    globalThis.addEventListener('keydown', onKeyDown);
    globalThis.addEventListener('keyup', onKeyUp);
    globalThis.addEventListener('blur', onBlur);
    return () => {
      globalThis.removeEventListener('keydown', onKeyDown);
      globalThis.removeEventListener('keyup', onKeyUp);
      globalThis.removeEventListener('blur', onBlur);
    };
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

  const pickMode = useMaterialUi((state) => state.pickMode);

  const focusCentre = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    focusAt(canvas, rect.left + rect.width / 2, rect.top + rect.height / 2, false);
  }, [focusAt]);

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
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={onDoubleClick}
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
      {pickMode ? (
        <PickHint aria-hidden>
          {pickMode === 'slot'
            ? 'click to pick the material slot under the cursor'
            : 'click to pick a colour from the preview'}
        </PickHint>
      ) : null}
      <ViewportTools
        frame={frame}
        onFrameAll={frameAll}
        onFocusCentre={focusCentre}
        onSwap={onSwap}
        swapped={swapped}
      />
      {error ? <ErrorNote>{error}</ErrorNote> : null}
    </Wrap>
  );
}
