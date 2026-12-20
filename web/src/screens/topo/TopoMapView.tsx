/**
 * The topographic map canvas (docs/user-guide.md): the landscape drawn
 * north-up as a hypsometric image with a hillshade, the camera / target / view
 * cone markers on top, zoom and pan, the bounding-box overlay, the cursor
 * readout and click placement.
 *
 * The panel (`app/layout/TopoMap.tsx`) and the Topo screen both host this
 * component, so the map exists once per host and always shows the same view
 * state as the scene.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  ArrowLeftRight,
  Crosshair,
  Focus,
  MoreHorizontal,
  Move,
  SearchX,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import styled from 'styled-components';

import { createGestureRecognizer } from '@/app/gestures';
import { Button, pushToast, useDensity } from '@/app/ui';
import { fovDegreesFromFactor } from '@/render/camera';
import {
  getPreviewCameraOverride,
  shownCamera,
  subscribePreviewCameraOverride,
} from '@/render/previewCamera';
import { headingPitchFrom } from '@/scene/derived';
import { isModelType, terrainOrigin } from '@/scene/document';
import { usePathExpansion } from '@/scene/pathRuntime';
import { houseCode } from '@/scene/houseLayer';
import { useSceneStore } from '@/scene/store';
import { addBrushCell, beginBrushStroke, endBrushStroke } from '@/scene/terrainBrush';
import { elevationAt } from '@/scene/terrainSampling';
import { useTerrainRuntime } from '@/scene/terrainRuntime';
import { useUiStore } from '@/scene/uiState';

import { isTypingTarget } from '../shared';
import { MAP_BACKGROUND, drawTopoMap } from './drawMap';
import { buildMapImage } from './hypsometric';
import {
  ZOOM_STEP,
  centreView,
  fitView,
  imageRectFor,
  nearestMapMarker,
  panBy,
  pinchView,
  pixelsPerMetre,
  worldAtPixel,
  worldRectFor,
  zoomAt,
  type CanvasSize,
  type MapView,
  type WorldRect,
} from './mapView';
import {
  cancelLandscapePlacement,
  placementCellRect,
  resolveLandscapePlacement,
  snapPlacementOrigin,
  useLandscapePlacementRequest,
} from './manualPlacement';
import { addPathNodeAt, movePathNode, nearestPathNodeIndex, removePathNodeAt } from './pathTools';
import { applyPlacement, cellUnder, houseAt, moveSelectedObject } from './placement';
import { WaterToolPrompts } from './WaterToolPrompts';

const Wrap = styled.div<{ $armed: boolean; $dragging: boolean }>`
  position: relative;
  flex: 1 1 auto;
  min-height: 120px;
  min-width: 0;
  overflow: hidden;
  background: ${MAP_BACKGROUND};
  border: 1px solid ${({ theme }) => theme.app.viewportBorder};
  cursor: ${({ $armed, $dragging }) => ($armed ? 'crosshair' : $dragging ? 'grabbing' : 'grab')};
`;

const Canvas = styled.canvas<{ $pixelated: boolean }>`
  display: block;
  width: 100%;
  height: 100%;
  touch-action: none;
  image-rendering: ${({ $pixelated }) => ($pixelated ? 'pixelated' : 'auto')};
`;

/** The north arrow shown for a georeferenced DEM (the map is always north-up). */
const NorthArrow = styled.div`
  position: absolute;
  top: 6px;
  right: 6px;
  display: flex;
  flex-direction: column;
  align-items: center;
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
  color: #ffd9a0;
  text-shadow: 0 0 2px rgba(16, 20, 15, 0.9);
  pointer-events: none;
`;

/** The view before there is a grid to fit (nothing is drawn). */
const IDLE_VIEW: MapView = { zoom: 1, centerX: 0, centerY: 0 };

const ZoomRow = styled.div`
  position: absolute;
  top: 6px;
  left: 6px;
  display: flex;
  flex-wrap: wrap;
  max-width: calc(100% - 12px);
  gap: 3px;
`;

const Empty = styled.div`
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 12px;
  text-align: center;
  font-size: 12px;
  color: ${({ theme }) => theme.app.textMuted};
  pointer-events: none;
`;

/** The path tools' inline hint (never a modal: fewer than 4 nodes is legal). */
const PathNote = styled.div`
  position: absolute;
  left: 6px;
  bottom: 6px;
  padding: 3px 6px;
  font-size: 11px;
  color: ${({ theme }) => theme.app.textMuted};
  background: rgba(16, 20, 15, 0.78);
  border: 1px solid rgba(190, 200, 190, 0.28);
  pointer-events: none;
`;

/** The manual-placement hint (T2): click a tile, or cancel. */
const PlacementNote = styled.div`
  position: absolute;
  left: 6px;
  bottom: 6px;
  right: 6px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 3px 6px;
  font-size: 11px;
  color: #ffd9a0;
  background: rgba(16, 20, 15, 0.86);
  border: 1px solid rgba(255, 181, 71, 0.5);
`;

/** The world radius an ~8 px click maps to at the current zoom. */
const PATH_HIT_RADIUS_PX = 8;
/** A fingertip is bigger than a mouse pointer: the hit radius at touch density. */
const TOUCH_HIT_RADIUS_PX = 24;

/** The armed brush's footprint, drawn at the cursor (the renderer's diamond). */
const BrushRing = styled.div`
  position: absolute;
  border: 1px dashed rgba(255, 220, 120, 0.9);
  border-radius: 50%;
  pointer-events: none;
  mix-blend-mode: difference;
`;

/** A cell rectangle (`placementCellRect`) as the world rect its cells cover. */
function cellsToWorld(
  cells: { col: number; row: number; width: number; height: number },
  spacing: number,
): WorldRect {
  return {
    minX: cells.col * spacing,
    minY: cells.row * spacing,
    maxX: (cells.col + cells.width) * spacing,
    maxY: (cells.row + cells.height) * spacing,
  };
}

function releasePointer(event: React.PointerEvent<HTMLCanvasElement>): void {
  if (event.currentTarget.hasPointerCapture(event.pointerId)) {
    event.currentTarget.releasePointerCapture(event.pointerId);
  }
}

/** What the pointer tools need from an event (a real one or a recogniser's). */
interface ToolPointer {
  pointerId: number;
  currentTarget: HTMLCanvasElement;
}

/** The zoom step of a double-tap. */
const DOUBLE_TAP_ZOOM = 2;

export interface TopoMapViewProps {
  className?: string;
  /** When given, the toolbar shows a button that swaps the map with the 3D viewport. */
  onSwap?: () => void;
  /** True when the map is in the centre workspace (viewport in the sidebar). */
  swapped?: boolean;
}

export function TopoMapView({ className, onSwap, swapped = false }: TopoMapViewProps) {
  const session = useTerrainRuntime();
  const touchDensity = useDensity() === 'touch';
  // Map tools: shown by default, collapsed by default on touch devices.
  const [toolsOpen, setToolsOpen] = useState(!touchDensity);
  const grid = session.grid;
  const spacing = session.spacing;

  const placement = useUiStore((state) => state.placement);
  const togglePlacement = useUiStore((state) => state.togglePlacement);
  const setTopoCursor = useUiStore((state) => state.setTopoCursor);
  const selection = useUiStore((state) => state.selection);
  const objects = useSceneStore((state) => state.document.objects);
  const houses = useMemo(
    () => objects.filter((object) => houseCode(object.type) !== null || isModelType(object.type)),
    [objects],
  );
  const markerSelection = useUiStore((state) => state.markerSelection);
  const setMarkerSelection = useUiStore((state) => state.setMarkerSelection);
  const pathTool = useUiStore((state) => state.pathTool);
  const brush = useUiStore((state) => state.brush);
  const selectedPathNode = useUiStore((state) => state.selectedPathNode);
  const setSelectedPathNode = useUiStore((state) => state.setSelectedPathNode);
  const path = usePathExpansion();
  const landscapePlacement = useLandscapePlacementRequest();
  /**
   * The tile origin the pointer is over while the picker waits for a click.
   * Keyed on the request so a new picker starts without a hovered tile
   * (no effect: the stale entry simply stops matching).
   */
  const [hovered, setHovered] = useState<{
    request: NonNullable<typeof landscapePlacement>;
    origin: [number, number];
  } | null>(null);
  const placementOrigin = hovered && hovered.request === landscapePlacement ? hovered.origin : null;

  const documentCamera = useSceneStore((state) => state.document.settings.camera_position);
  const documentTarget = useSceneStore((state) => state.document.settings.target_position);
  /**
   * A scrubbed path frame (the Path screen's slider or altitude display) moves
   * the preview camera without editing the document; the map's camera marker,
   * target and view cone follow it the same way, so the two views agree.
   */
  const cameraOverride = useSyncExternalStore(
    subscribePreviewCameraOverride,
    getPreviewCameraOverride,
    getPreviewCameraOverride,
  );
  const { camera, target } = useMemo(
    () =>
      shownCamera(
        useSceneStore.getState().document,
        cameraOverride,
        documentCamera,
        documentTarget,
      ),
    [cameraOverride, documentCamera, documentTarget],
  );
  const focalLength = useSceneStore((state) => state.document.settings.focal_length);
  const bbox = useSceneStore((state) => state.document.settings.bbox);
  const sunAzimuth = useSceneStore((state) => state.document.settings.sun_azimuth);
  const sunDeclination = useSceneStore((state) => state.document.settings.sun_declination);
  const verticalScale = useSceneStore((state) => state.document.settings.vertical_scale);
  const pathNodes = useSceneStore((state) => state.document.path.nodes);
  const colourSlots = useSceneStore((state) => state.document.colours.slots);
  const terrain = useSceneStore((state) => state.document.terrain);
  const northUp = useSceneStore((state) => state.document.geo?.northUp === true);
  const paints = useSceneStore((state) => state.document.paints);
  const waterSlots = session.waterSlots;

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState<CanvasSize & { dpr: number }>({ width: 0, height: 0, dpr: 1 });
  const [view, setView] = useState<{ rect: WorldRect | null; view: MapView } | null>(null);
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  /**
   * The road drag: the pointer it belongs to and the cell it painted last. A
   * drag places one cell per pointer *event* (objects.md rule 1 — a 6-event drag
   * left 6 cells), and a motion that stays inside the last cell is a no-op.
   */
  const paintRef = useRef<{ pointerId: number; cell: [number, number] } | null>(null);
  /** The path-node drag: the pointer it belongs to and the node it moves. */
  const pathDragRef = useRef<{ pointerId: number; index: number } | null>(null);
  /**
   * The Move tool's drag: the pointer it belongs to and the marker it moves.
   * The click that starts it also selects the marker (`markerSelection`), so
   * a click without a move is a selection only.
   */
  const objectDragRef = useRef<{ pointerId: number; key: string } | null>(null);
  const markerDragRef = useRef<{ pointerId: number; marker: 'camera' | 'target' } | null>(null);
  /** The brush stroke's pointer (T10); the stroke itself lives in the helper. */
  const brushDragRef = useRef<number | null>(null);
  /** Where the brush footprint ring sits while the brush hovers the map. */
  const [brushPoint, setBrushPoint] = useState<{ x: number; y: number } | null>(null);

  const gridWidth = grid?.width ?? 0;
  const gridHeight = grid?.height ?? 0;

  const rect = useMemo<WorldRect | null>(
    () => (gridWidth > 0 && gridHeight > 0 ? worldRectFor(gridWidth, gridHeight, spacing) : null),
    [gridWidth, gridHeight, spacing],
  );
  const imageRect = useMemo(() => (rect ? imageRectFor(rect, spacing) : null), [rect, spacing]);

  // The picker's overlay: the tile the hovered point would take (T2). The tile
  // is the file's w−2 × h−2 working region snapped to a tile origin, so the
  // preview shows exactly what the click will place, not the raw cell.
  const placementOverlay = useMemo(() => {
    if (!landscapePlacement || !placementOrigin) return null;
    const cells = placementCellRect(
      placementOrigin,
      landscapePlacement.tile,
      landscapePlacement.grid,
    );
    return {
      rect: cellsToWorld(cells, spacing),
      label: `place ${cells.width} × ${cells.height} at ${cells.col}, ${cells.row}`,
    };
  }, [landscapePlacement, placementOrigin, spacing]);

  // The region a smaller landscape was baked into (T2): outlined while the
  // document still says so, so the import stays visible after the picker.
  const placedRegion = useMemo(() => {
    const source = terrain.source;
    if (!rect || source.kind !== 'imported') return null;
    const [ox, oy] = terrainOrigin(terrain);
    if (ox === 0 && oy === 0) return null;
    const cells = placementCellRect(
      [ox, oy],
      [source.width - 2, source.height - 2],
      [gridWidth, gridHeight],
    );
    return { rect: cellsToWorld(cells, spacing) };
  }, [terrain, rect, gridWidth, gridHeight, spacing]);

  // The zoom/pan belongs to the grid it was made for: a new landscape (a
  // different `rect`) starts fitted again, while a terrain edit keeps the view
  // the user chose — `rect` is memoised on the grid's dimensions and spacing,
  // not on the grid object, which changes on every derivation.
  const fitted = useMemo(() => (rect ? fitView(rect) : IDLE_VIEW), [rect]);
  const activeView = view && view.rect === rect ? view.view : fitted;
  const applyView = useCallback(
    (update: (current: MapView) => MapView) => {
      setView((current) => ({
        rect,
        view: update(current && current.rect === rect ? current.view : fitted),
      }));
    },
    [rect, fitted],
  );

  // Keep the backing store in step with the element's CSS size and the device
  // pixel ratio (the same contract as the 3D viewport).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const measure = () => {
      const bounds = canvas.getBoundingClientRect();
      const dpr = Math.min(globalThis.devicePixelRatio || 1, 3);
      setSize((current) => {
        const next = {
          width: Math.max(1, Math.round(bounds.width)),
          height: Math.max(1, Math.round(bounds.height)),
          dpr,
        };
        return current.width === next.width &&
          current.height === next.height &&
          current.dpr === next.dpr
          ? current
          : next;
      });
    };
    measure();
    const observer =
      typeof globalThis.ResizeObserver === 'function'
        ? new globalThis.ResizeObserver(measure)
        : null;
    observer?.observe(canvas);
    globalThis.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      globalThis.removeEventListener('resize', measure);
    };
  }, []);

  // The shaded image is the expensive part: rebuild it only when the terrain,
  // its water, the light or the render-time vertical scale changes. The runtime
  // hands out a new grid object for every derivation, so the grid's identity is
  // the terrain-revision signal; the water slots and the scene's colour slots
  // are the water-overlay signals.
  const image = useMemo(() => {
    if (!grid) return null;
    return buildMapImage(grid, {
      spacing,
      min: session.minElevation,
      max: session.maxElevation,
      verticalScale,
      azimuth: sunAzimuth,
      declination: sunDeclination,
      waterSlots,
      paints,
      colourSlots,
    });
  }, [
    grid,
    spacing,
    session.minElevation,
    session.maxElevation,
    verticalScale,
    sunAzimuth,
    sunDeclination,
    waterSlots,
    paints,
    colourSlots,
  ]);

  const imageCanvas = useMemo(() => {
    if (!image) return null;
    const canvas = globalThis.document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d');
    if (!context) return null;
    context.putImageData(new ImageData(image.data, image.width, image.height), 0, 0);
    return canvas;
  }, [image]);

  const magnified = useMemo(() => {
    if (!rect || size.width === 0 || size.height === 0) return false;
    return pixelsPerMetre(activeView, size, rect) * spacing >= 1;
  }, [rect, size, activeView, spacing]);

  // The cone follows the camera→target vector, not the stored `heading`, so it
  // stays correct after a raw field edit or a `.V4S` import.
  const heading = useMemo(() => headingPitchFrom(camera, target).heading, [camera, target]);
  const fov = useMemo(() => fovDegreesFromFactor(focalLength), [focalLength]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || size.width === 0 || size.height === 0) return;
    const dpr = Math.min(globalThis.devicePixelRatio || 1, 3);
    const deviceWidth = Math.max(1, Math.round(size.width * dpr));
    const deviceHeight = Math.max(1, Math.round(size.height * dpr));
    if (canvas.width !== deviceWidth) canvas.width = deviceWidth;
    if (canvas.height !== deviceHeight) canvas.height = deviceHeight;

    const context = canvas.getContext('2d');
    if (!context) return;
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (!rect || !imageRect) {
      context.fillStyle = MAP_BACKGROUND;
      context.fillRect(0, 0, size.width, size.height);
      return;
    }
    drawTopoMap(context, {
      size,
      view: activeView,
      rect,
      image: imageCanvas,
      imageRect,
      magnified,
      camera,
      target,
      heading,
      fov,
      bbox,
      spacing,
      selection,
      houses,
      path: path.points,
      pathNodes,
      selectedPathNode,
      // The ring is only drawn while the Move tool is armed.
      markerSelection: placement === 'move' ? markerSelection : null,
      placement: placementOverlay,
      placedRegion,
    });
  }, [
    size,
    activeView,
    rect,
    imageRect,
    imageCanvas,
    magnified,
    camera,
    target,
    heading,
    fov,
    bbox,
    spacing,
    selection,
    houses,
    path.points,
    pathNodes,
    selectedPathNode,
    placement,
    markerSelection,
    placementOverlay,
    placedRegion,
  ]);

  // Wheel zoom needs a non-passive listener to keep the page from scrolling
  // (React attaches `onWheel` passively).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !rect) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const bounds = canvas.getBoundingClientRect();
      const anchor = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
      const factor = event.deltaY < 0 ? 1.25 : 1 / 1.25;
      applyView((current) => zoomAt(current, size, rect, factor, anchor));
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [rect, size, applyView]);

  // The readout belongs to this map: drop it when the map goes away.
  useEffect(() => () => setTopoCursor(null), [setTopoCursor]);

  const pointerPosition = useCallback((event: React.PointerEvent<HTMLCanvasElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
  }, []);

  const elevationUnder = useCallback(
    (point: { x: number; y: number }) =>
      grid ? elevationAt(grid, point.x, point.y, spacing, spacing, verticalScale) : 0,
    [grid, spacing, verticalScale],
  );

  const zoomFromCentre = useCallback(
    (factor: number) => {
      if (!rect) return;
      applyView((current) =>
        zoomAt(current, size, rect, factor, { x: size.width / 2, y: size.height / 2 }),
      );
    },
    [rect, size, applyView],
  );

  /** Scroll the map so the camera sits at its centre (the renderer's C). */
  const centreOnCamera = useCallback(() => {
    if (!rect) return;
    applyView((current) => centreView(current, rect, camera[0], camera[1]));
  }, [rect, applyView, camera]);

  /** Scroll the map so the target sits at its centre (the renderer's T). */
  const centreOnTarget = useCallback(() => {
    if (!rect) return;
    applyView((current) => centreView(current, rect, target[0], target[1]));
  }, [rect, applyView, target]);

  // C / T re-centre the map (manual 1009, S10). A local shortcut: a field, a
  // dialog or a menu keeps the key, and each host of the map (the persistent
  // panel and the Topo screen) re-centres its own copy.
  useEffect(() => {
    if (!rect) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      if (isTypingTarget(event.target)) return;
      if (
        globalThis.document.querySelector('[role="dialog"], [aria-modal="true"], [role="menu"]')
      ) {
        return;
      }
      const key = event.key.toLowerCase();
      if (key === 'c') centreOnCamera();
      else if (key === 't') centreOnTarget();
    };
    globalThis.addEventListener('keydown', onKeyDown);
    return () => globalThis.removeEventListener('keydown', onKeyDown);
  }, [rect, centreOnCamera, centreOnTarget]);

  /**
   * The tile origin the pointer is over (T2): the world point's cell, snapped
   * to the picker's tile grid. Null when the point is off the map.
   */
  const landscapeOriginAt = useCallback(
    (point: { x: number; y: number }): [number, number] | null => {
      if (!landscapePlacement || !rect) return null;
      const world = worldAtPixel(activeView, size, rect, point.x, point.y);
      if (!world) return null;
      const cell: [number, number] = [Math.trunc(world.x / spacing), Math.trunc(world.y / spacing)];
      return snapPlacementOrigin(cell, landscapePlacement.tile, landscapePlacement.grid);
    },
    [landscapePlacement, rect, activeView, size, spacing],
  );

  const armed =
    placement !== 'none' || pathTool !== 'none' || brush !== 'none' || landscapePlacement !== null;

  /**
   * The map marker under a pointer point (the Move tool's click-select): the
   * nearer of the camera square and the target cross, within the same ~8 px
   * radius the path nodes use.
   */
  const markerAt = useCallback(
    (point: { x: number; y: number }): 'camera' | 'target' | null => {
      if (!rect) return null;
      return nearestMapMarker(
        activeView,
        size,
        rect,
        { x: camera[0], y: camera[1] },
        { x: target[0], y: target[1] },
        point.x,
        point.y,
        touchDensity ? TOUCH_HIT_RADIUS_PX : PATH_HIT_RADIUS_PX,
      );
    },
    [rect, activeView, size, camera, target, touchDensity],
  );

  /** The grid cell a pointer is over: the brush's contact point (T10). */
  const brushCellAt = useCallback(
    (point: { x: number; y: number }): { col: number; row: number } | null => {
      if (!rect) return null;
      const world = worldAtPixel(activeView, size, rect, point.x, point.y);
      if (!world) return null;
      const cell = cellUnder(world);
      return cell ? { col: cell[0], row: cell[1] } : null;
    },
    [rect, activeView, size],
  );

  /**
   * The brush footprint in canvas pixels: the renderer's diamond is
   * `|dx| + |dy| ≤ 2` cells (D7 §5), so the ring is drawn at 2.5 cells — just
   * outside the effected cells.
   */
  const brushRadius = useMemo(() => {
    if (!rect || brush === 'none') return 0;
    return Math.max(6, 2.5 * spacing * pixelsPerMetre(activeView, size, rect));
  }, [rect, brush, spacing, activeView, size]);

  /**
   * Escape disarms the brush from anywhere (the renderer's map modes end with
   * Esc; only the water tools and this one have a cancel). A dialog or a text
   * field owns the key while it has focus.
   */
  useEffect(() => {
    if (brush === 'none') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (isTypingTarget(event.target)) return;
      if (globalThis.document.querySelector('[role="dialog"]')) return;
      event.preventDefault();
      endBrushStroke();
      useUiStore.getState().setBrush('none');
    };
    globalThis.addEventListener('keydown', onKeyDown);
    return () => globalThis.removeEventListener('keydown', onKeyDown);
  }, [brush]);

  // A brush stroke that is still open when the map goes away (a view swap, a
  // screen change) is committed: the user's drag stays one history step.
  useEffect(() => () => endBrushStroke(), []);

  /** Start a map pan (the pointer-down tail shared by the pan and path-miss cases). */
  const startPan = (event: ToolPointer, point: { x: number; y: number }) => {
    dragRef.current = { pointerId: event.pointerId, x: point.x, y: point.y };
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
  };

  // --- pointer tools ---------------------------------------------------------
  // Mouse and pen call these directly from the pointer events; touch calls them
  // through the gesture recogniser below (one finger = the tool, two = view).
  const toolDown = (event: ToolPointer, point: { x: number; y: number }) => {
    if (!rect || !grid) return;
    if (landscapePlacement) {
      // The picker owns the click while a smaller landscape waits for a
      // corner: one click places it (and never pans), Escape cancels.
      const origin = landscapeOriginAt(point);
      if (origin) resolveLandscapePlacement(origin);
      return;
    }
    if (brush !== 'none') {
      // A sculpting brush is a map mode (T10): it takes the click and the
      // drag, never pans, and stays armed until disarmed.
      const cell = brushCellAt(point);
      if (!cell) return;
      beginBrushStroke(brush);
      addBrushCell(brush, cell);
      brushDragRef.current = event.pointerId;
      event.currentTarget.setPointerCapture(event.pointerId);
      return;
    }
    if (pathTool !== 'none') {
      // A path tool takes the click before any placement or pan. The map
      // still pans when no path tool is armed (and when a path tool misses
      // a node), so the map never becomes a dead surface.
      const world = worldAtPixel(activeView, size, rect, point.x, point.y);
      if (world) {
        if (pathTool === 'add') {
          addPathNodeAt(world);
          return;
        }
        const scale = pixelsPerMetre(activeView, size, rect);
        const hit = nearestPathNodeIndex(
          world,
          (touchDensity ? TOUCH_HIT_RADIUS_PX : PATH_HIT_RADIUS_PX) / scale,
        );
        if (hit !== null) {
          setSelectedPathNode(hit);
          if (pathTool === 'remove') {
            removePathNodeAt(hit);
            return;
          }
          pathDragRef.current = { pointerId: event.pointerId, index: hit };
          event.currentTarget.setPointerCapture(event.pointerId);
          return;
        }
      }
      startPan(event, point);
      return;
    }
    if (placement === 'move') {
      // The Move tool: a click on a marker selects it (and a drag moves
      // it); a click elsewhere drops the selection and pans. The drag
      // goes through `applyPlacement`, so the lock semantics and the
      // re-derived heading/pitch are the placement's, and the coalesce
      // key keeps the whole drag one undo step.
      const hit = markerAt(point);
      if (hit) {
        setMarkerSelection(hit);
        markerDragRef.current = { pointerId: event.pointerId, marker: hit };
        event.currentTarget.setPointerCapture(event.pointerId);
      } else {
        setMarkerSelection(null);
        const world = worldAtPixel(activeView, size, rect, point.x, point.y);
        const cell = world ? cellUnder(world) : null;
        if (cell && houseAt(cell)) {
          // A house under the pointer: select it and drag it cell by cell.
          useUiStore.getState().setSelection({ cell, kind: 'object' });
          objectDragRef.current = { pointerId: event.pointerId, key: `${cell[0]},${cell[1]}` };
          event.currentTarget.setPointerCapture(event.pointerId);
        } else {
          useUiStore.getState().clearSelection();
          startPan(event, point);
        }
      }
      return;
    }
    if (placement !== 'none') {
      // A placement click never disarms the mode (camera.md); the water
      // tools disarm themselves (applyWaterClick).
      const world = worldAtPixel(activeView, size, rect, point.x, point.y);
      if (!world) return;
      const cell = cellUnder(world);
      applyPlacement(placement, world, elevationUnder(world));
      // The Road tool also paints while the pointer is held down; every
      // other tool is one cell per click, and an armed map never pans.
      if (placement === 'road' && cell) {
        paintRef.current = { pointerId: event.pointerId, cell };
        event.currentTarget.setPointerCapture(event.pointerId);
      }
      return;
    }
    startPan(event, point);
  };

  const toolMove = (event: ToolPointer, point: { x: number; y: number }) => {
    if (!rect || !grid) return;
    const world = worldAtPixel(activeView, size, rect, point.x, point.y);
    setTopoCursor(world ? { x: world.x, y: world.y, elevation: elevationUnder(world) } : null);
    if (landscapePlacement) {
      const origin = landscapeOriginAt(point);
      // Same tile → same state, so the map is not redrawn per pointer move.
      setHovered((current) =>
        !origin
          ? null
          : current?.request === landscapePlacement &&
              current.origin[0] === origin[0] &&
              current.origin[1] === origin[1]
            ? current
            : { request: landscapePlacement, origin },
      );
      return;
    }
    if (brush !== 'none') {
      setBrushPoint(point);
      if (brushDragRef.current === event.pointerId) {
        const cell = brushCellAt(point);
        if (cell) addBrushCell(brush, cell);
      }
      return;
    }
    const markerDrag = markerDragRef.current;
    if (markerDrag && markerDrag.pointerId === event.pointerId) {
      // The Move tool's drag: re-place the marker exactly as a placement
      // click would (the elevation samplers and the axis locks apply),
      // coalesced so the whole drag is one undo step.
      if (world) {
        applyPlacement(markerDrag.marker, world, elevationUnder(world), {
          coalesce: `map-marker:${markerDrag.marker}`,
        });
      }
      return;
    }
    const objectDrag = objectDragRef.current;
    if (objectDrag && objectDrag.pointerId === event.pointerId) {
      const cell = world ? cellUnder(world) : null;
      if (cell) moveSelectedObject(cell, { coalesce: `object-move:${objectDrag.key}` });
      return;
    }
    const pathDrag = pathDragRef.current;
    if (pathDrag && pathDrag.pointerId === event.pointerId) {
      // The move re-places z from the terrain; a hand-set
      // altitude is the Path screen's Node Z field, not this drag.
      if (world) movePathNode(pathDrag.index, world.x, world.y);
      return;
    }
    const paint = paintRef.current;
    if (paint && paint.pointerId === event.pointerId) {
      if (!world) return;
      const cell = cellUnder(world);
      if (!cell || (cell[0] === paint.cell[0] && cell[1] === paint.cell[1])) return;
      paint.cell = cell;
      applyPlacement('road', world, elevationUnder(world));
      return;
    }
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const deltaX = point.x - drag.x;
    const deltaY = point.y - drag.y;
    drag.x = point.x;
    drag.y = point.y;
    if (deltaX !== 0 || deltaY !== 0) {
      applyView((current) => panBy(current, size, rect, deltaX, deltaY));
    }
  };

  /** Finish the tool drag of this pointer; false when it had none. */
  const toolUp = (event: ToolPointer): boolean => {
    if (brushDragRef.current === event.pointerId) {
      brushDragRef.current = null;
      endBrushStroke();
    } else if (markerDragRef.current?.pointerId === event.pointerId) {
      markerDragRef.current = null;
    } else if (objectDragRef.current?.pointerId === event.pointerId) {
      objectDragRef.current = null;
    } else if (pathDragRef.current?.pointerId === event.pointerId) {
      pathDragRef.current = null;
    } else if (paintRef.current?.pointerId === event.pointerId) {
      paintRef.current = null;
    } else if (dragRef.current?.pointerId === event.pointerId) {
      dragRef.current = null;
      setDragging(false);
    } else {
      return false;
    }
    return true;
  };

  const toolCancel = () => {
    dragRef.current = null;
    paintRef.current = null;
    pathDragRef.current = null;
    markerDragRef.current = null;
    objectDragRef.current = null;
    brushDragRef.current = null;
    endBrushStroke();
    setBrushPoint(null);
    setDragging(false);
  };

  // --- touch (Android plan §4.6) ----------------------------------------------
  // One finger: pan when no tool is armed, else the armed tool (it starts once
  // the finger moves past the slop, or on release as a click, so a pinch never
  // leaves a stray dab). Two fingers always pinch-zoom and pan; a double-tap
  // zooms in. Pen is not touch: it takes the tool path directly.
  const touchPrimary = useRef(-1);
  // A held finger is still a tool press: no long-press, a generous tap. Only
  // the Move tool (the select tool) with nothing else armed turns a held
  // finger into "select / show info" (§4.6), so every armed tool keeps its
  // click on release.
  const longPressSelect =
    placement === 'move' && brush === 'none' && pathTool === 'none' && !landscapePlacement;
  const touch = useMemo(
    () =>
      createGestureRecognizer(
        {},
        { dragSlop: 6, longPressMs: longPressSelect ? 500 : 60_000, tapMs: 60_000 },
      ),
    [longPressSelect],
  );
  useEffect(() => {
    const toolPointer = (): ToolPointer | null => {
      const canvas = canvasRef.current;
      return canvas ? { pointerId: touchPrimary.current, currentTarget: canvas } : null;
    };
    const local = (client: { x: number; y: number }) => {
      const bounds = canvasRef.current?.getBoundingClientRect();
      return bounds
        ? { x: client.x - bounds.left, y: client.y - bounds.top }
        : { x: client.x, y: client.y };
    };
    /** A tap is a click: press and release at one point. */
    const click = (client: { x: number; y: number }) => {
      const pointer = toolPointer();
      if (!pointer) return;
      toolDown(pointer, local(client));
      toolUp(pointer);
    };
    const toolArmed =
      brush !== 'none' ||
      pathTool !== 'none' ||
      placement !== 'none' ||
      landscapePlacement !== null;
    touch.setHandlers({
      onDragStart: (origin) => {
        const pointer = toolPointer();
        if (pointer) toolDown(pointer, local(origin));
      },
      onDrag: (point) => {
        const pointer = toolPointer();
        if (pointer) toolMove(pointer, local(point));
      },
      onDragEnd: (_point, reason) => {
        const pointer = toolPointer();
        if (!pointer) return;
        if (reason === 'up') toolUp(pointer);
        else toolCancel();
      },
      onTap: click,
      onLongPress: (point) => {
        if (!longPressSelect) return;
        const hit = markerAt(local(point));
        if (!hit) return;
        toolCancel();
        setMarkerSelection(hit);
        const position = hit === 'camera' ? camera : target;
        pushToast({
          tone: 'info',
          message: `${hit === 'camera' ? 'Camera' : 'Target'} selected: x ${position[0].toFixed(
            0,
          )} m, y ${position[1].toFixed(0)} m, height ${position[2].toFixed(0)} m. Drag to move it.`,
        });
      },
      onDoubleTap: (point) => {
        if (toolArmed) {
          click(point);
          return;
        }
        if (!rect) return;
        applyView((current) => zoomAt(current, size, rect, DOUBLE_TAP_ZOOM, local(point)));
      },
      onPinchStart: () => toolCancel(),
      onPinch: ({ ratio, midpoint, dx, dy }) => {
        if (!rect) return;
        applyView((current) => pinchView(current, size, rect, ratio, local(midpoint), dx, dy));
      },
    });
  });

  return (
    <Wrap className={className} data-testid="topo" $armed={armed} $dragging={dragging}>
      <Canvas
        ref={canvasRef}
        data-testid="topo-map"
        data-zoom={activeView.zoom.toFixed(3)}
        role="img"
        aria-label="Topographic map of the landscape with the camera and target markers"
        $pixelated={magnified}
        onPointerDown={(event) => {
          if (!rect || !grid) return;
          const firstFinger = touch.activeCount === 0;
          if (touch.pointerDown(event)) {
            // Touch goes through the gesture recogniser (§4.6): the tool starts
            // on the first drag or tap, two fingers always navigate.
            event.currentTarget.setPointerCapture(event.pointerId);
            if (firstFinger) touchPrimary.current = event.pointerId;
            return;
          }
          toolDown(event, pointerPosition(event));
        }}
        onPointerMove={(event) => {
          if (!rect || !grid) return;
          if (touch.pointerMove(event)) return;
          toolMove(event, pointerPosition(event));
        }}
        onPointerUp={(event) => {
          if (touch.pointerUp(event)) {
            releasePointer(event);
            return;
          }
          if (toolUp(event)) releasePointer(event);
        }}
        onPointerCancel={(event) => {
          if (touch.pointerCancel(event)) {
            releasePointer(event);
            return;
          }
          toolCancel();
        }}
        onPointerLeave={() => {
          // A captured drag keeps reporting outside the canvas; only a plain
          // hover leaving the map clears the readout.
          if (
            !dragRef.current &&
            !pathDragRef.current &&
            !markerDragRef.current &&
            !objectDragRef.current
          ) {
            setTopoCursor(null);
          }
          setBrushPoint(null);
          setHovered(null);
        }}
      />

      {grid ? null : (
        <Empty data-testid="topo-empty">
          {session.status === 'generating'
            ? 'Generating the landscape…'
            : 'No landscape yet — press Randomize.'}
        </Empty>
      )}

      {northUp ? (
        <NorthArrow data-testid="topo-north" role="img" aria-label="North is up">
          <span aria-hidden>▲</span>
          <span aria-hidden>N</span>
        </NorthArrow>
      ) : null}

      <ZoomRow role="group" aria-label="Map view">
        <Button
          type="button"
          size="sm"
          square
          active={toolsOpen}
          title="Map tools"
          aria-label="Map tools"
          aria-expanded={toolsOpen}
          onClick={() => setToolsOpen((value) => !value)}
        >
          <MoreHorizontal size={16} aria-hidden />
        </Button>
        {toolsOpen ? (
          <>
            <Button
              type="button"
              size="sm"
              square
              aria-label="Zoom in"
              disabled={!rect}
              onClick={() => zoomFromCentre(ZOOM_STEP)}
            >
              <ZoomIn size={16} aria-hidden />
            </Button>
            <Button
              type="button"
              size="sm"
              square
              aria-label="Zoom out"
              disabled={!rect}
              onClick={() => zoomFromCentre(1 / ZOOM_STEP)}
            >
              <ZoomOut size={16} aria-hidden />
            </Button>
            <Button
              type="button"
              size="sm"
              square
              aria-label="Reset zoom"
              disabled={!rect}
              onClick={() => setView(null)}
            >
              <SearchX size={16} aria-hidden />
            </Button>
            <Button
              type="button"
              size="sm"
              square
              aria-label="Centre on camera"
              title="Centre on camera (C)"
              disabled={!rect}
              onClick={centreOnCamera}
            >
              <Focus size={16} aria-hidden />
            </Button>
            {touchDensity ? (
              <Button
                type="button"
                size="sm"
                square
                aria-label="Centre on target"
                disabled={!rect}
                onClick={centreOnTarget}
              >
                <Crosshair size={16} aria-hidden />
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              square
              aria-label="Move camera and target"
              title="Move camera and target: click a marker to select it, then drag it"
              active={placement === 'move'}
              aria-pressed={placement === 'move'}
              disabled={!rect}
              onClick={() => togglePlacement('move')}
            >
              <Move size={16} aria-hidden />
            </Button>
            {onSwap ? (
              <Button
                type="button"
                size="sm"
                square
                aria-label="Swap views"
                aria-pressed={swapped}
                title={
                  swapped
                    ? 'Put the topographic map back in the sidebar and the 3D viewport in the centre'
                    : 'Put the 3D viewport in the sidebar and the topographic map in the centre'
                }
                onClick={onSwap}
              >
                <ArrowLeftRight size={16} aria-hidden />
              </Button>
            ) : null}
          </>
        ) : null}
      </ZoomRow>
      {brush !== 'none' && brushPoint && brushRadius > 0 ? (
        <BrushRing
          data-testid="topo-brush-ring"
          style={{
            left: brushPoint.x - brushRadius,
            top: brushPoint.y - brushRadius,
            width: brushRadius * 2,
            height: brushRadius * 2,
          }}
        />
      ) : null}
      {brush !== 'none' ? (
        <PathNote data-testid="topo-brush-note">
          {`${brush[0]?.toUpperCase()}${brush.slice(1)} brush: ${
            touchDensity
              ? 'touch or drag the map. Pick the brush again to disarm.'
              : 'click or drag the map. Esc disarms.'
          }`}
        </PathNote>
      ) : null}
      {placement === 'move' ? (
        <PathNote data-testid="topo-move-note">
          {touchDensity
            ? 'Move tool: touch and drag a marker or house to move it; hold it to select. Tap the Move button to disarm.'
            : 'Move tool: click a marker or house to select it, drag to move it. M disarms.'}
        </PathNote>
      ) : null}
      {pathTool !== 'none' && pathNodes.length < 4 ? (
        <PathNote data-testid="topo-path-note">
          {pathNodes.length === 0
            ? 'Click the map to add path nodes.'
            : `${pathNodes.length} of 4 nodes — the path expands from the 4th.`}
        </PathNote>
      ) : null}
      {landscapePlacement ? (
        <PlacementNote data-testid="topo-placement-note">
          <span>
            Place {landscapePlacement.fileName} ({landscapePlacement.tile.join(' × ')}): click a
            tile — its south-west corner is the click. Esc cancels.
          </span>
          <Button
            type="button"
            size="sm"
            data-testid="topo-placement-cancel"
            onClick={() => cancelLandscapePlacement()}
          >
            Cancel
          </Button>
        </PlacementNote>
      ) : null}
      <WaterToolPrompts />
    </Wrap>
  );
}
