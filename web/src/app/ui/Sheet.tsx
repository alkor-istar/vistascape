import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import styled from 'styled-components';

import { useBackEntry } from '@/app/backStack';

import { TOUCH_TARGET_PX } from './density';
import { useLayoutModeContext } from './layoutModeContext';
import { isTopLayer, popLayer, pushLayer } from './layers';
import {
  dragHeight,
  resolveSnap,
  snapHeights,
  stepSnap,
  type SheetSnap,
  type SnapHeights,
} from './sheetSnap';

const Root = styled.section`
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  overflow: hidden;
  background: ${({ theme }) => theme.material};
  color: ${({ theme }) => theme.materialText};
  border: 2px solid;
  border-color: ${({ theme }) =>
    `${theme.borderLightest} ${theme.borderDarkest} ${theme.borderDarkest} ${theme.borderLightest}`};
  box-shadow: 0 -4px 12px rgba(0, 0, 0, 0.3);
  padding-bottom: env(safe-area-inset-bottom, 0px);
  transition: height 160ms ease-out;

  &[data-dragging='true'] {
    transition: none;
  }
`;

/** The drag area: handle bar plus title. A 48 px target. */
const Header = styled.div`
  flex: none;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  min-height: ${TOUCH_TARGET_PX}px;
  padding: 0 8px;
  touch-action: none;
  cursor: grab;
  user-select: none;
  background: ${({ theme }) => theme.headerBackground};
  color: ${({ theme }) => theme.headerText};
`;

const Handle = styled.button`
  display: block;
  width: 100%;
  min-height: 24px;
  padding: 0;
  border: 0;
  background: transparent;
  cursor: inherit;
  touch-action: none;
  color: inherit;

  &::before {
    content: '';
    display: block;
    width: 48px;
    height: 5px;
    margin: 0 auto;
    background: currentColor;
    opacity: 0.7;
  }

  &:focus-visible {
    outline: 2px dotted currentColor;
  }
`;

const Title = styled.div`
  font-size: 14px;
  font-weight: 600;
  line-height: 1;
  padding-bottom: 4px;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`;

const Body = styled.div`
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  padding: 8px;
`;

export interface SheetProps {
  /** Shown or not (default shown). */
  open?: boolean;
  /** Controlled snap point. */
  snap?: SheetSnap;
  /** Uncontrolled initial snap point (default `half`). */
  defaultSnap?: SheetSnap;
  onSnapChange?: (snap: SheetSnap) => void;
  /**
   * Makes the sheet dismissible: Escape and a downward fling past the peek
   * height call it. Without it the sheet is persistent (always at least peek).
   */
  onClose?: () => void;
  title?: ReactNode;
  /** Accessible name when there is no string title. */
  ariaLabel?: string;
  /** Visible height at `peek`, in px. */
  peekHeight?: number;
  /** Height the snap points are fractions of; defaults to the window height. */
  containerHeight?: number;
  className?: string;
  children?: ReactNode;
}

/** Pixel travel below which a press on the handle counts as a tap. */
const TAP_SLOP_PX = 6;

interface Drag {
  pointerId: number;
  startY: number;
  startHeight: number;
  lastY: number;
  lastT: number;
  velocity: number;
  moved: boolean;
}

/**
 * Bottom sheet with peek / half / full snap points (plan §4.3). Drag the
 * handle (or flick it) to change the snap; tap the handle or use the arrow
 * keys to step. With `onClose` the sheet is dismissible by Escape or a fling
 * down; it then joins the overlay layer stack, so a dialog above it takes the
 * Escape first.
 */
export function Sheet({
  open = true,
  snap: snapProp,
  defaultSnap = 'half',
  onSnapChange,
  onClose,
  title,
  ariaLabel,
  peekHeight,
  containerHeight,
  className,
  children,
}: SheetProps) {
  const [snapState, setSnapState] = useState<SheetSnap>(defaultSnap);
  const snap = snapProp ?? snapState;
  const [liveHeight, setLiveHeight] = useState<number | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const rootRef = useRef<HTMLElement>(null);
  const titleId = useId();
  const layerId = useId();

  /** Set when a drag ends, so the click that follows it does not step the snap. */
  const suppressClickRef = useRef(false);

  const heights: SnapHeights = snapHeights(
    containerHeight ?? (typeof globalThis.innerHeight === 'number' ? globalThis.innerHeight : 800),
    peekHeight,
  );

  const setSnap = useCallback(
    (next: SheetSnap) => {
      if (snapProp === undefined) setSnapState(next);
      if (next !== snap) onSnapChange?.(next);
    },
    [onSnapChange, snap, snapProp],
  );

  // Only a dismissible sheet takes Escape, and only while it is the top layer.
  const dismissible = onClose !== undefined;
  useLayoutLayerEscape(open && dismissible, layerId, rootRef, onClose);
  // In touch layouts the Android Back button closes a dismissible sheet.
  const mode = useLayoutModeContext();
  useBackEntry(open && dismissible && (mode === 'phone' || mode === 'tablet'), () => onClose?.());

  if (!open) return null;

  const height = liveHeight ?? heights[snap];

  const onPointerDown = (event: PointerEvent<HTMLElement>): void => {
    if (event.button !== undefined && event.button > 0) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startHeight: heights[snap],
      lastY: event.clientY,
      lastT: event.timeStamp,
      velocity: 0,
      moved: false,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const onPointerMove = (event: PointerEvent<HTMLElement>): void => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dy = drag.startY - event.clientY;
    if (!drag.moved && Math.abs(dy) < TAP_SLOP_PX) return;
    drag.moved = true;
    const dt = event.timeStamp - drag.lastT;
    if (dt > 0) drag.velocity = (drag.lastY - event.clientY) / dt;
    drag.lastY = event.clientY;
    drag.lastT = event.timeStamp;
    setLiveHeight(dragHeight(drag.startHeight, dy, heights));
  };

  const onPointerUp = (event: PointerEvent<HTMLElement>): void => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    if (!drag.moved) return; // a tap: the handle's click steps the snap
    suppressClickRef.current = true;
    globalThis.setTimeout(() => {
      suppressClickRef.current = false;
    }, 0);
    const settled = resolveSnap(
      dragHeight(drag.startHeight, drag.startY - event.clientY, heights),
      drag.velocity,
      heights,
      dismissible,
    );
    setLiveHeight(null);
    if (settled === 'close') onClose?.();
    else setSnap(settled);
  };

  const onPointerCancel = (): void => {
    dragRef.current = null;
    setLiveHeight(null);
  };

  const onHandleClick = (): void => {
    if (suppressClickRef.current) return;
    // Tap cycles up; from full it returns to peek.
    setSnap(snap === 'full' ? 'peek' : stepSnap(snap, 1));
  };

  const onHandleKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setSnap(stepSnap(snap, 1));
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      setSnap(stepSnap(snap, -1));
    }
  };

  return (
    <Root
      ref={rootRef}
      className={className}
      role="dialog"
      aria-modal="false"
      aria-label={typeof title === 'string' ? undefined : ariaLabel}
      aria-labelledby={typeof title === 'string' ? titleId : undefined}
      data-testid="sheet"
      data-snap={snap}
      data-dragging={liveHeight !== null}
      style={{ height }}
    >
      <Header
        data-testid="sheet-header"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
      >
        <Handle
          type="button"
          aria-label={`Sheet height: ${snap}. Drag, tap or use the arrow keys to resize.`}
          onClick={onHandleClick}
          onKeyDown={onHandleKeyDown}
        />
        {title !== undefined ? <Title id={titleId}>{title}</Title> : null}
      </Header>
      <Body>{children}</Body>
    </Root>
  );
}

/** Escape closes the sheet while it is the top layer; the layer stack is not React state. */
function useLayoutLayerEscape(
  active: boolean,
  layerId: string,
  rootRef: { current: HTMLElement | null },
  onClose: (() => void) | undefined,
): void {
  const closeRef = useRef(onClose);
  useLayoutEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);
  useLayoutEffect(() => {
    if (!active) return;
    const z = pushLayer(layerId);
    if (rootRef.current) rootRef.current.style.zIndex = String(z);
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape' && isTopLayer(layerId)) {
        event.stopPropagation();
        closeRef.current?.();
      }
    };
    globalThis.document.addEventListener('keydown', onKeyDown);
    return () => {
      globalThis.document.removeEventListener('keydown', onKeyDown);
      popLayer(layerId);
    };
  }, [active, layerId, rootRef]);
}
