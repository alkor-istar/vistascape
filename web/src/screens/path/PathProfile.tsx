/**
 * The Path screen's altitude display: a side view of the camera path (one
 * column per frame, ±120 frames around the current one) over the terrain
 * profile under it, so a path that dips into a ridge shows at a glance.
 *
 * The geometry is the renderer's (`./profile.ts`); VistaScape adds the modern
 * interactions on top of the renderer's node drag:
 *
 *  - drag a node square up/down to change its altitude (one undo step per
 *    drag, never below the ground under the node — );
 *  - click a column to jump to that frame, drag the background to scroll the
 *    path through the box, or use the wheel / arrow keys to step frames;
 *  - `+` / `=` / `−` zoom the vertical scale (the path's zoom word, saved in
 *    the `.V4S` like the renderer's).
 *
 * The frame is `uiState.pathFrame` — the same transient state the Path
 * screen's slider writes, so the 3D preview and the topo map's camera marker
 * follow it without touching the document.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import styled from 'styled-components';

import { Button, useDensity } from '@/app/ui';
import { pathSetting, setPathSetting } from '@/scene/path';
import type { PathPoint } from '@/scene/pathGeometry';
import { terrainMaxAt } from '@/scene/pathGeometry';
import { selectPath, useSceneStore } from '@/scene/store';
import type { TerrainGrid } from '@/scene/terrain';
import { useTerrainRuntime } from '@/scene/terrainRuntime';
import { useUiStore } from '@/scene/uiState';
import { finiteVerticalScale } from '@/scene/verticalScale';

import { editPathNode } from './nodeEdits';
import {
  PROFILE_CURSOR,
  PROFILE_HEIGHT,
  PROFILE_NODE_HALF,
  PROFILE_WIDTH,
  draggedNodeZ,
  frameAtColumn,
  hitProfileNode,
  layoutProfile,
  zoomIn,
  zoomOut,
  type GroundSampler,
  type ProfileLayout,
} from './profile';

const BACKGROUND = '#0b0e0b';
const GROUND_FILL = 'rgba(200, 205, 195, 0.12)';
const GROUND_LINE = '#d9ddd5';
const PATH_CLEAR = '#4fd36b';
const PATH_COLLIDE = '#ff4d3d';
const CURSOR_LINE = 'rgba(255, 255, 255, 0.55)';
const NODE_FILL = '#ffd400';
const NODE_SELECTED = '#ff9c2e';
const NODE_OUTLINE = '#000000';

/** Pointer travel (CSS px) before a press on the background becomes a scroll. */
const DRAG_THRESHOLD = 3;

const Wrapper = styled.div`
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 6px;
  align-items: start;
  min-width: 0;
`;

const ZoomColumn = styled.div`
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-top: 18px;
`;

/** Frame steppers at touch density (they replace the arrow, PgUp/PgDn, Home/End keys). */
const StepRow = styled.div`
  grid-column: 1 / -1;
  display: flex;
  flex-wrap: wrap;
  gap: 4px;

  & > button {
    flex: 1 1 48px;
  }
`;

const Main = styled.div`
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
`;

const Readout = styled.div`
  display: flex;
  gap: 16px;
  font-family: ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace;
  font-size: 11px;
  color: ${({ theme }) => theme.canvasText};
  white-space: nowrap;
`;

const Below = styled.span`
  color: ${PATH_COLLIDE};
  font-weight: bold;
`;

const Canvas = styled.canvas<{ $cursor: string }>`
  display: block;
  width: 100%;
  aspect-ratio: ${PROFILE_WIDTH} / ${PROFILE_HEIGHT};
  background: ${BACKGROUND};
  border: 1px solid ${({ theme }) => theme.borderDark};
  cursor: ${({ $cursor }) => $cursor};
  touch-action: none;

  &:focus-visible {
    outline: 2px solid ${({ theme }) => theme.app.accent};
    outline-offset: 1px;
  }
`;

export interface PathProfileProps {
  /** The expanded path (`usePathExpansion().points`). */
  points: readonly PathPoint[];
  /** The frame shown on the cursor column (already clamped into the path). */
  frame: number;
  /** Move to a frame (the caller writes `uiState.pathFrame`). */
  onFrameChange: (frame: number) => void;
}

type Gesture =
  | {
      kind: 'node';
      pointerId: number;
      index: number;
      startZ: number;
      startRow: number;
      offset: number;
      scale: number;
      ground: number;
    }
  | {
      kind: 'scrub';
      pointerId: number;
      startX: number;
      startFrame: number;
      startColumn: number;
      moved: boolean;
    };

/** Box coordinates (the renderer's 240×112 pixels) of a pointer event. */
function boxPoint(
  canvas: HTMLCanvasElement,
  clientX: number,
  clientY: number,
): { column: number; row: number; cssX: number } {
  const rect = canvas.getBoundingClientRect();
  const width = rect.width || PROFILE_WIDTH;
  const height = rect.height || PROFILE_HEIGHT;
  const cssX = clientX - rect.left;
  return {
    column: (cssX / width) * PROFILE_WIDTH,
    row: ((clientY - rect.top) / height) * PROFILE_HEIGHT,
    cssX,
  };
}

function drawProfile(
  context: CanvasRenderingContext2D,
  layout: ProfileLayout,
  selected: number | null,
): void {
  context.fillStyle = BACKGROUND;
  context.fillRect(0, 0, PROFILE_WIDTH, PROFILE_HEIGHT);

  const { columns } = layout;
  if (columns.length > 0) {
    // Ground: a faint fill under the profile, then the line itself.
    context.beginPath();
    context.moveTo(columns[0]!.column + 0.5, PROFILE_HEIGHT);
    for (const column of columns) context.lineTo(column.column + 0.5, column.groundRow);
    context.lineTo(columns[columns.length - 1]!.column + 0.5, PROFILE_HEIGHT);
    context.closePath();
    context.fillStyle = GROUND_FILL;
    context.fill();

    context.lineWidth = 1;
    context.strokeStyle = GROUND_LINE;
    context.beginPath();
    columns.forEach((column, index) => {
      if (index === 0) context.moveTo(column.column + 0.5, column.groundRow);
      else context.lineTo(column.column + 0.5, column.groundRow);
    });
    context.stroke();

    // Path: one segment per adjacent pair, coloured the way  splits
    // it — clear when either end is above the ground.
    context.lineWidth = 1.5;
    for (let index = 1; index < columns.length; index += 1) {
      const from = columns[index - 1]!;
      const to = columns[index]!;
      if (to.frame !== from.frame + 1) continue;
      context.strokeStyle = from.clear || to.clear ? PATH_CLEAR : PATH_COLLIDE;
      context.beginPath();
      context.moveTo(from.column + 0.5, from.pathRow);
      context.lineTo(to.column + 0.5, to.pathRow);
      context.stroke();
    }
  }

  context.strokeStyle = CURSOR_LINE;
  context.lineWidth = 1;
  context.beginPath();
  context.moveTo(PROFILE_CURSOR + 0.5, 0);
  context.lineTo(PROFILE_CURSOR + 0.5, PROFILE_HEIGHT);
  context.stroke();

  const size = PROFILE_NODE_HALF * 2;
  for (const mark of layout.nodes) {
    context.fillStyle = mark.index === selected ? NODE_SELECTED : NODE_FILL;
    context.fillRect(mark.column - PROFILE_NODE_HALF, mark.row - PROFILE_NODE_HALF, size, size);
    context.strokeStyle = NODE_OUTLINE;
    context.lineWidth = 0.75;
    context.strokeRect(mark.column - PROFILE_NODE_HALF, mark.row - PROFILE_NODE_HALF, size, size);
  }
}

/** The 5-cell ground max in world metres (0 before a landscape exists). */
function groundSampler(
  grid: TerrainGrid | null,
  spacing: number,
  minElevation: number,
  verticalScale: number,
): GroundSampler {
  if (!grid) return () => 0;
  const scale = finiteVerticalScale(verticalScale);
  return (x, y) => terrainMaxAt(grid, spacing, x, y, minElevation, scale);
}

export function PathProfile({ points, frame, onFrameChange }: PathProfileProps) {
  const path = useSceneStore(selectPath);
  const verticalScale = useSceneStore((state) => state.document.settings.vertical_scale);
  const selectedNode = useUiStore((state) => state.selectedPathNode);
  const setSelectedPathNode = useUiStore((state) => state.setSelectedPathNode);
  const runtime = useTerrainRuntime();

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const gestureRef = useRef<Gesture | null>(null);
  /** The bottom altitude pinned while a node drag runs (null: anchor on the frame). */
  const [pinnedOffset, setPinnedOffset] = useState<number | null>(null);
  const [cursor, setCursor] = useState('grab');
  const [cssWidth, setCssWidth] = useState(PROFILE_WIDTH);

  const zoom = pathSetting(path, 'zoom');
  const speed = pathSetting(path, 'speed');
  const closed = pathSetting(path, 'closed') !== 0;
  const nodes = path.nodes;

  const grid = runtime.grid;
  const spacing = runtime.spacing;
  const minElevation = runtime.minElevation;
  const ground = useMemo(
    () => groundSampler(grid, spacing, minElevation, verticalScale),
    [grid, spacing, minElevation, verticalScale],
  );

  const layout = useMemo(
    () =>
      layoutProfile({
        points,
        frame,
        nodes,
        closed,
        zoom,
        speed,
        ground,
        ...(pinnedOffset === null ? {} : { offset: pinnedOffset }),
      }),
    [points, frame, nodes, closed, zoom, speed, ground, pinnedOffset],
  );

  // Track the CSS width so the backing store stays sharp at any panel size.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const measure = (): void => {
      const width = canvas.getBoundingClientRect().width;
      if (width > 0) setCssWidth(width);
    };
    measure();
    const observer =
      typeof globalThis.ResizeObserver === 'function'
        ? new globalThis.ResizeObserver(measure)
        : null;
    observer?.observe(canvas);
    return () => observer?.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(globalThis.devicePixelRatio || 1, 3);
    const deviceWidth = Math.max(PROFILE_WIDTH, Math.round(cssWidth * dpr));
    const deviceHeight = Math.round((deviceWidth * PROFILE_HEIGHT) / PROFILE_WIDTH);
    if (canvas.width !== deviceWidth) canvas.width = deviceWidth;
    if (canvas.height !== deviceHeight) canvas.height = deviceHeight;
    const context = canvas.getContext('2d');
    if (!context) return;
    context.setTransform(deviceWidth / PROFILE_WIDTH, 0, 0, deviceHeight / PROFILE_HEIGHT, 0, 0);
    drawProfile(context, layout, selectedNode);
  }, [layout, selectedNode, cssWidth]);

  const count = points.length;
  const touch = useDensity() === 'touch';

  const step = useCallback(
    (delta: number) => {
      if (count === 0) return;
      onFrameChange(Math.min(count - 1, Math.max(0, frame + delta)));
    },
    [count, frame, onFrameChange],
  );

  // The wheel steps frames; it needs a non-passive listener to keep the panel
  // from scrolling (React attaches `onWheel` passively).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (event: WheelEvent): void => {
      if (count === 0) return;
      event.preventDefault();
      const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
      if (delta === 0) return;
      step(Math.sign(delta) * (event.shiftKey ? 10 : 1));
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [count, step]);

  const writeZoom = (value: number): void => {
    useSceneStore.getState().update(
      (document) => {
        document.path = setPathSetting(document.path, 'zoom', value);
      },
      { coalesce: 'path-setting:zoom' },
    );
  };

  const endGesture = (): void => {
    gestureRef.current = null;
    setPinnedOffset(null);
  };

  const readout = layout.readout;

  return (
    <Wrapper>
      <ZoomColumn role="group" aria-label="Altitude display zoom">
        <Button
          size="sm"
          aria-label="Zoom in on the altitude display"
          title="Zoom in on the altitude display"
          data-testid="path-profile-zoom-in"
          disabled={count === 0}
          onClick={() => writeZoom(zoomIn(zoom))}
        >
          +
        </Button>
        <Button
          size="sm"
          aria-label="Reset the altitude display zoom"
          title="Reset the altitude display zoom"
          data-testid="path-profile-zoom-reset"
          disabled={zoom === 1}
          onClick={() => writeZoom(1)}
        >
          =
        </Button>
        <Button
          size="sm"
          aria-label="Zoom out of the altitude display"
          title="Zoom out of the altitude display"
          data-testid="path-profile-zoom-out"
          disabled={count === 0}
          onClick={() => writeZoom(zoomOut(zoom))}
        >
          −
        </Button>
      </ZoomColumn>
      <Main>
        <Readout data-testid="path-profile-readout" aria-live="polite">
          <span>Z = {readout ? readout.z : 0}</span>
          <span>
            H = {readout ? readout.h : 0}
            {readout && readout.h < 0 ? <Below> below ground</Below> : null}
          </span>
        </Readout>
        <Canvas
          ref={canvasRef}
          $cursor={cursor}
          tabIndex={0}
          role="slider"
          aria-label="Path altitude profile"
          aria-valuemin={0}
          aria-valuemax={Math.max(0, count - 1)}
          aria-valuenow={frame}
          aria-valuetext={
            readout ? `Frame ${frame}, altitude ${readout.z} m, ${readout.h} m above ground` : ''
          }
          data-testid="path-profile"
          onKeyDown={(event) => {
            const deltas: Record<string, number> = {
              ArrowLeft: -1,
              ArrowRight: 1,
              PageUp: -10,
              PageDown: 10,
            };
            if (event.key in deltas) {
              event.preventDefault();
              step(deltas[event.key]!);
            } else if (event.key === 'Home' && count > 0) {
              event.preventDefault();
              onFrameChange(0);
            } else if (event.key === 'End' && count > 0) {
              event.preventDefault();
              onFrameChange(count - 1);
            }
          }}
          onPointerDown={(event) => {
            const canvas = canvasRef.current;
            if (!canvas || count === 0 || event.button !== 0) return;
            const point = boxPoint(canvas, event.clientX, event.clientY);
            const current = layout;
            // A node square takes the press (the slop widens on a scaled-down
            // canvas so the square stays grabbable).
            const slop = Math.max(
              PROFILE_NODE_HALF,
              (PROFILE_WIDTH / (cssWidth || 1)) * (touch ? 24 : 4),
            );
            const hit = hitProfileNode(current, point.column, point.row, slop);
            canvas.setPointerCapture?.(event.pointerId);
            if (hit) {
              const node = nodes[hit.index]!;
              setSelectedPathNode(hit.index);
              setPinnedOffset(current.offset);
              gestureRef.current = {
                kind: 'node',
                pointerId: event.pointerId,
                index: hit.index,
                startZ: node.z,
                startRow: point.row,
                offset: current.offset,
                scale: current.scale,
                ground: ground(node.x, node.y),
              };
              setCursor('ns-resize');
              return;
            }
            gestureRef.current = {
              kind: 'scrub',
              pointerId: event.pointerId,
              startX: point.cssX,
              startFrame: frame,
              startColumn: point.column,
              moved: false,
            };
            setCursor('grabbing');
          }}
          onPointerMove={(event) => {
            const canvas = canvasRef.current;
            if (!canvas) return;
            const point = boxPoint(canvas, event.clientX, event.clientY);
            const gesture = gestureRef.current;
            if (!gesture || gesture.pointerId !== event.pointerId) {
              if (!gesture) {
                const hit = hitProfileNode(layout, point.column, point.row);
                setCursor(hit ? 'ns-resize' : 'grab');
              }
              return;
            }
            if (gesture.kind === 'node') {
              const z = draggedNodeZ(
                gesture.startZ,
                gesture.startRow - point.row,
                gesture.scale,
                gesture.ground,
              );
              editPathNode(gesture.index, { z }, `path-node:${gesture.index}:z`);
              return;
            }
            if (!gesture.moved && Math.abs(point.cssX - gesture.startX) < DRAG_THRESHOLD) return;
            gesture.moved = true;
            // Grab-and-pull: dragging left brings later frames to the cursor.
            const shift = Math.round(gesture.startColumn - point.column);
            onFrameChange(Math.min(count - 1, Math.max(0, gesture.startFrame + shift)));
          }}
          onPointerUp={(event) => {
            const canvas = canvasRef.current;
            const gesture = gestureRef.current;
            if (!canvas || !gesture || gesture.pointerId !== event.pointerId) return;
            if (gesture.kind === 'scrub' && !gesture.moved) {
              const point = boxPoint(canvas, event.clientX, event.clientY);
              onFrameChange(frameAtColumn(gesture.startFrame, point.column, count));
            }
            endGesture();
            setCursor('grab');
          }}
          onPointerCancel={() => {
            endGesture();
            setCursor('grab');
          }}
        />
      </Main>
      {touch ? (
        <StepRow
          role="group"
          aria-label="Step through the path frames"
          data-testid="path-profile-steps"
        >
          {(
            [
              ['Go to the first frame', '⏮', () => onFrameChange(0), 'first'],
              ['Back 10 frames', '◀◀', () => step(-10), 'back-10'],
              ['Previous frame', '◀', () => step(-1), 'back'],
              ['Next frame', '▶', () => step(1), 'forward'],
              ['Forward 10 frames', '▶▶', () => step(10), 'forward-10'],
              ['Go to the last frame', '⏭', () => onFrameChange(count - 1), 'last'],
            ] as const
          ).map(([label, glyph, action, id]) => (
            <Button
              key={id}
              type="button"
              aria-label={label}
              title={label}
              data-testid={`path-profile-step-${id}`}
              disabled={count === 0}
              onClick={action}
            >
              {glyph}
            </Button>
          ))}
        </StepRow>
      ) : null}
    </Wrapper>
  );
}
