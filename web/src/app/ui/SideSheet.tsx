import { useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import styled from 'styled-components';

import { TOUCH_TARGET_PX } from './density';

export const SIDE_SHEET_MIN_PX = 320;
export const SIDE_SHEET_MAX_PX = 420;
export const SIDE_SHEET_DEFAULT_PX = 360;
const KEY_STEP_PX = 16;

/** Keep a width inside the 320-420 px range. */
export function clampSideWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDE_SHEET_DEFAULT_PX;
  return Math.min(SIDE_SHEET_MAX_PX, Math.max(SIDE_SHEET_MIN_PX, Math.round(width)));
}

const Root = styled.aside`
  position: relative;
  flex: none;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  box-sizing: border-box;
  background: ${({ theme }) => theme.material};
  color: ${({ theme }) => theme.materialText};
  border-left: 2px solid ${({ theme }) => theme.borderLightest};
  padding-right: env(safe-area-inset-right, 0px);
`;

/** The resize edge: a 48 px wide hit area straddling the left border. */
const Grip = styled.div`
  position: absolute;
  top: 0;
  bottom: 0;
  left: -${TOUCH_TARGET_PX / 2}px;
  width: ${TOUCH_TARGET_PX}px;
  z-index: 1;
  cursor: col-resize;
  touch-action: none;

  &::after {
    content: '';
    position: absolute;
    top: 50%;
    left: 50%;
    width: 6px;
    height: 48px;
    transform: translate(-50%, -50%);
    background: ${({ theme }) => theme.borderDark};
    border: 1px solid ${({ theme }) => theme.borderDarkest};
  }

  &:focus-visible {
    outline: 2px dotted ${({ theme }) => theme.materialText};
  }
`;

const Header = styled.div`
  flex: none;
  display: flex;
  align-items: center;
  min-height: ${TOUCH_TARGET_PX}px;
  padding: 0 12px;
  font-size: 14px;
  font-weight: 600;
  background: ${({ theme }) => theme.headerBackground};
  color: ${({ theme }) => theme.headerText};
`;

const Body = styled.div`
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  padding: 8px;
`;

export interface SideSheetProps {
  /** Controlled width in px (clamped to 320-420). */
  width?: number;
  /** Uncontrolled initial width. */
  defaultWidth?: number;
  onWidthChange?: (width: number) => void;
  title?: ReactNode;
  ariaLabel?: string;
  className?: string;
  children?: ReactNode;
}

/**
 * The tablet-landscape right panel (plan §4.3): a resizable column between 320
 * and 420 px. It is an ordinary flex child; the host puts it in its layout.
 * Drag the left edge, or focus it and use the arrow keys.
 */
export function SideSheet({
  width: widthProp,
  defaultWidth = SIDE_SHEET_DEFAULT_PX,
  onWidthChange,
  title,
  ariaLabel,
  className,
  children,
}: SideSheetProps) {
  const [widthState, setWidthState] = useState(() => clampSideWidth(defaultWidth));
  const width = clampSideWidth(widthProp ?? widthState);
  const drag = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);

  const apply = (next: number): void => {
    const clamped = clampSideWidth(next);
    if (widthProp === undefined) setWidthState(clamped);
    if (clamped !== width) onWidthChange?.(clamped);
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    drag.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: width };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const d = drag.current;
    if (!d || d.pointerId !== event.pointerId) return;
    // The panel is on the right, so dragging left widens it.
    apply(d.startWidth + (d.startX - event.clientX));
  };
  const onPointerEnd = (event: PointerEvent<HTMLDivElement>): void => {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      apply(width + KEY_STEP_PX);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      apply(width - KEY_STEP_PX);
    }
  };

  return (
    <Root
      className={className}
      aria-label={typeof title === 'string' ? title : ariaLabel}
      data-testid="side-sheet"
      style={{ width }}
    >
      <Grip
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize panel"
        aria-valuemin={SIDE_SHEET_MIN_PX}
        aria-valuemax={SIDE_SHEET_MAX_PX}
        aria-valuenow={width}
        tabIndex={0}
        data-testid="side-sheet-grip"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        onKeyDown={onKeyDown}
      />
      {title !== undefined ? <Header>{title}</Header> : null}
      <Body>{children}</Body>
    </Root>
  );
}
