import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { Window, WindowContent, WindowHeader } from 'react95';
import styled, { css } from 'styled-components';

import { useBackEntry } from '@/app/backStack';

import { Button } from './Button';
import { isTopLayer, popLayer, pushLayer } from './layers';
import { useLayoutModeContext } from './layoutModeContext';
import {
  clampFloat,
  dockForDrop,
  readPanelLayout,
  writePanelLayout,
  type PanelDock,
  type PanelLayout,
} from './panelLayout';
import { stackCss } from './Stack';

const DEFAULT_WIDTH = 320;
/** The free panel's height assumed for clamping before it has been measured. */
const FALLBACK_HEIGHT = 240;

const DOCK_LABELS: Record<PanelDock, string> = {
  float: 'Float',
  top: 'Dock to top edge',
  bottom: 'Dock to bottom edge',
  left: 'Dock to left edge',
  right: 'Dock to right edge',
};

const DOCK_GLYPHS: Record<PanelDock, string> = {
  float: '❐',
  top: '⤒',
  bottom: '⤓',
  left: '⇤',
  right: '⇥',
};

const placement = (dock: PanelDock, x: number, y: number, width: number) => {
  switch (dock) {
    case 'top':
      return css`
        top: 0;
        left: 0;
        right: 0;
      `;
    case 'bottom':
      return css`
        bottom: 0;
        left: 0;
        right: 0;
      `;
    case 'left':
      return css`
        top: 0;
        bottom: 0;
        left: 0;
        width: ${width}px;
      `;
    case 'right':
      return css`
        top: 0;
        bottom: 0;
        right: 0;
        width: ${width}px;
      `;
    default:
      return css`
        left: ${x}px;
        top: ${y}px;
        width: ${width}px;
      `;
  }
};

const Shell = styled(Window)<{
  $dock: PanelDock;
  $x: number;
  $y: number;
  $width: number;
  $full: boolean;
}>`
  ${stackCss}
  position: absolute;
  max-width: 100%;
  max-height: 100%;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  ${({ $dock, $x, $y, $width, $full }) =>
    $full
      ? css`
          /* Phone: a full-screen sheet over the stage. */
          position: fixed;
          inset: 0;
          width: auto;
          padding-top: env(safe-area-inset-top);
          padding-bottom: env(safe-area-inset-bottom);
        `
      : placement($dock, $x, $y, $width)}
`;

const Header = styled(WindowHeader)`
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  cursor: grab;
  touch-action: none;
  user-select: none;
`;

const Title = styled.span`
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`;

const Controls = styled.div`
  display: flex;
  gap: 2px;
  flex: none;
`;

const Body = styled(WindowContent)`
  flex: 1 1 auto;
  overflow: auto;
  min-height: 0;
`;

export interface FloatingPanelProps {
  /** Stable key for the remembered layout (`vistascape.panel.<id>`). */
  id: string;
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  /** Where the panel starts when no layout was saved. Default: free. */
  defaultDock?: PanelDock;
  /** Free position inside the container when no layout was saved. */
  defaultPosition?: { x: number; y: number };
  /** Panel width in pixels when floating or docked left/right. */
  width?: number;
  className?: string;
}

/**
 * A non-modal panel over its positioned container (typically the viewport):
 * it never blocks the preview behind it. Drag the title bar to move it; release
 * near an edge to dock there, or use the header buttons to dock to the top,
 * bottom, left or right edge or to float it again. The layout is remembered
 * per `id` in localStorage (a preference, not scene data).
 *
 * The panel takes a layer on the same stack as `Dialog`, so Escape closes only
 * the topmost layer: a dialog opened over the panel gets the keypress first.
 * The container must be positioned (`position: relative`).
 */
export function FloatingPanel({
  id,
  open,
  title,
  onClose,
  children,
  defaultDock = 'float',
  defaultPosition = { x: 16, y: 16 },
  width = DEFAULT_WIDTH,
  className,
}: FloatingPanelProps) {
  const titleId = useId();
  const layerId = useId();
  const mode = useLayoutModeContext();
  const full = mode === 'phone';
  // Touch layouts: the Android Back button closes the panel (plan §4.4).
  useBackEntry(open && (mode === 'phone' || mode === 'tablet'), onClose);
  const shellRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<PanelLayout>(() =>
    readPanelLayout(id, { dock: defaultDock, ...defaultPosition }),
  );
  const layoutRef = useRef(layout);
  useLayoutEffect(() => {
    layoutRef.current = layout;
  }, [layout]);
  const drag = useRef<{ pointerId: number; dx: number; dy: number; moved: boolean } | null>(null);

  const commit = useCallback(
    (next: PanelLayout) => {
      layoutRef.current = next;
      setLayout(next);
      writePanelLayout(id, next);
    },
    [id],
  );

  useLayoutEffect(() => {
    if (!open) return;
    const z = pushLayer(layerId);
    if (shellRef.current) shellRef.current.style.zIndex = String(z);
    return () => popLayer(layerId);
  }, [open, layerId]);

  useLayoutEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && isTopLayer(layerId)) {
        event.stopPropagation();
        onClose();
      }
    };
    globalThis.document.addEventListener('keydown', onKeyDown);
    return () => globalThis.document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose, layerId]);

  const containerSize = (): { left: number; top: number; width: number; height: number } => {
    const rect = shellRef.current?.offsetParent?.getBoundingClientRect();
    return rect
      ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
      : { left: 0, top: 0, width: Infinity, height: Infinity };
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0 || (event.target as HTMLElement).closest('button')) return;
    const shell = shellRef.current;
    if (!shell) return;
    const rect = shell.getBoundingClientRect();
    drag.current = {
      pointerId: event.pointerId,
      dx: event.clientX - rect.left,
      dy: event.clientY - rect.top,
      moved: false,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const state = drag.current;
    const shell = shellRef.current;
    if (!state || state.pointerId !== event.pointerId || !shell) return;
    // A plain click on the title bar leaves a docked panel where it is; the
    // first movement lifts it, free at the place the pointer drags it to.
    state.moved = true;
    const container = containerSize();
    const next = clampFloat(
      event.clientX - container.left - state.dx,
      event.clientY - container.top - state.dy,
      shell.offsetWidth,
      shell.offsetHeight || FALLBACK_HEIGHT,
      container.width,
      container.height,
    );
    setLayout({ dock: 'float', ...next });
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLElement>) => {
    const state = drag.current;
    if (!state || state.pointerId !== event.pointerId) return;
    drag.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    if (!state.moved) return;
    const container = containerSize();
    const dock = dockForDrop(
      event.clientX - container.left,
      event.clientY - container.top,
      container.width,
      container.height,
    );
    commit({ ...layoutRef.current, dock });
  };

  if (!open) return null;

  const dockTo = (dock: PanelDock) => commit({ ...layoutRef.current, dock });

  return (
    <Shell
      ref={shellRef}
      className={className}
      role="dialog"
      aria-modal="false"
      aria-labelledby={titleId}
      data-dock={layout.dock}
      $dock={layout.dock}
      $x={layout.x}
      $y={layout.y}
      $width={width}
      $full={full}
    >
      <Header
        active
        data-testid="floating-panel-header"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <Title id={titleId}>{title}</Title>
        <Controls>
          {(full ? [] : (['float', 'top', 'bottom', 'left', 'right'] as const)).map((dock) => (
            <Button
              key={dock}
              size="sm"
              square
              active={layout.dock === dock}
              aria-label={DOCK_LABELS[dock]}
              title={DOCK_LABELS[dock]}
              onClick={() => dockTo(dock)}
            >
              {DOCK_GLYPHS[dock]}
            </Button>
          ))}
          <Button size="sm" square aria-label="Close panel" onClick={onClose}>
            ✕
          </Button>
        </Controls>
      </Header>
      <Body>{children}</Body>
    </Shell>
  );
}
