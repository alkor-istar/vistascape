import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import styled from 'styled-components';

import { placeTooltip, type TooltipPoint } from './tooltipPlacement';

/** Space between the trigger and the tip. */
const GAP = 6;
/** Keep this much clearance from the viewport edge. */
const MARGIN = 8;
/** Touch long press that shows the tip, and how far the finger may drift. */
export const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP_PX = 10;

/**
 * The tip is portalled to the body and positioned with `position: fixed`, so a
 * scrolling panel's `overflow` cannot clip it and the viewport edges are real
 * bounds (react95's own Tooltip is absolutely positioned inside the panel, which
 * hides the help text on the right-hand column).
 */
const Tip = styled.div<{ $visible: boolean }>`
  position: fixed;
  top: 0;
  left: 0;
  z-index: 1000;
  box-sizing: border-box;
  max-width: min(420px, calc(100vw - 16px));
  max-height: calc(100vh - 16px);
  padding: 4px;
  border: 2px solid ${({ theme }) => theme.borderDarkest};
  background: ${({ theme }) => theme.tooltip};
  color: ${({ theme }) => theme.canvasText};
  box-shadow: 4px 4px 10px 0 rgba(0, 0, 0, 0.35);
  text-align: center;
  font-size: 1rem;
  line-height: 1.35;
  overflow-wrap: anywhere;
  pointer-events: none;
  visibility: ${({ $visible }) => ($visible ? 'visible' : 'hidden')};
`;

/**
 * The trigger's inline-flex host. Unlike react95's wrapper (an inline-block
 * whose strut leaves the tip icon sitting on the text baseline), a flex row
 * centres the help icon on the label's line box.
 */
const Anchor = styled.span`
  display: inline-flex;
  align-items: center;
`;

export interface TooltipProps {
  /** Tip text. */
  text: string;
  /** Trigger element; it must carry its own accessible name. */
  children: ReactNode;
  /** Delay before showing, in milliseconds. */
  enterDelay?: number;
  className?: string;
}

/**
 * Hover/focus tooltip that stays inside the viewport. Opening is delayed;
 * leaving or losing focus hides it immediately. It re-anchors while a panel
 * scrolls and hides when its trigger scrolls out of view.
 */
export function Tooltip({ text, children, enterDelay = 400, className }: TooltipProps) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<TooltipPoint | null>(null);
  /** The touch that started a long press, to cancel it when the finger moves. */
  const pressRef = useRef<{ x: number; y: number } | null>(null);

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      globalThis.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const hide = useCallback(() => {
    cancel();
    setOpen(false);
    setPosition(null);
  }, [cancel]);

  const scheduleShow = useCallback(() => {
    cancel();
    timerRef.current = globalThis.setTimeout(() => {
      timerRef.current = null;
      setOpen(true);
    }, enterDelay);
  }, [cancel, enterDelay]);

  // A pending show must not fire after unmount.
  useEffect(() => cancel, [cancel]);

  // Measure the tip after it enters the DOM and keep it beside the trigger
  // while any ancestor scrolls (scroll events do not bubble; capture catches
  // the panel scrollers).
  useLayoutEffect(() => {
    if (!open) return;

    const place = (): void => {
      const anchor = anchorRef.current;
      const tip = tipRef.current;
      if (!anchor || !tip) return;
      const viewport = {
        width: globalThis.document.documentElement.clientWidth,
        height: globalThis.document.documentElement.clientHeight,
      };
      const rect = anchor.getBoundingClientRect();
      if (
        rect.bottom < 0 ||
        rect.top > viewport.height ||
        rect.right < 0 ||
        rect.left > viewport.width
      ) {
        hide();
        return;
      }
      setPosition(placeTooltip(rect, tip.getBoundingClientRect(), viewport, GAP, MARGIN));
    };

    place();
    globalThis.window.addEventListener('scroll', place, true);
    globalThis.window.addEventListener('resize', place);
    return () => {
      globalThis.window.removeEventListener('scroll', place, true);
      globalThis.window.removeEventListener('resize', place);
    };
  }, [hide, open]);

  // Touch has no hover: a long press (500 ms) shows the tip, and the next
  // touch anywhere else (or lifting after it showed) hides it.
  const onPointerDown = (event: PointerEvent<HTMLSpanElement>): void => {
    if (event.pointerType !== 'touch' && event.pointerType !== 'pen') return;
    pressRef.current = { x: event.clientX, y: event.clientY };
    cancel();
    timerRef.current = globalThis.setTimeout(() => {
      timerRef.current = null;
      setOpen(true);
    }, LONG_PRESS_MS);
  };
  const onPointerMove = (event: PointerEvent<HTMLSpanElement>): void => {
    const start = pressRef.current;
    if (!start || timerRef.current === null) return;
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > LONG_PRESS_SLOP_PX) {
      pressRef.current = null;
      cancel();
    }
  };
  const onPointerEnd = (event: PointerEvent<HTMLSpanElement>): void => {
    if (event.pointerType !== 'touch' && event.pointerType !== 'pen') return;
    pressRef.current = null;
    // Lifting before the delay is a tap, not a press.
    if (timerRef.current !== null) cancel();
  };

  // A shown long-press tip closes on the next pointer-down elsewhere.
  useEffect(() => {
    if (!open) return;
    const close = (event: globalThis.PointerEvent): void => {
      if (event.pointerType === 'mouse') return;
      if (anchorRef.current?.contains(event.target as Node)) return;
      hide();
    };
    globalThis.document.addEventListener('pointerdown', close, true);
    return () => globalThis.document.removeEventListener('pointerdown', close, true);
  }, [hide, open]);

  return (
    <Anchor
      ref={anchorRef}
      onMouseEnter={scheduleShow}
      onMouseLeave={hide}
      onFocus={scheduleShow}
      onBlur={hide}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onContextMenu={(event) => {
        // Android raises a context menu on long press; it would hide the tip.
        if (open || timerRef.current !== null) event.preventDefault();
      }}
    >
      {children}
      {open
        ? createPortal(
            <Tip
              ref={tipRef}
              role="tooltip"
              data-testid="tooltip"
              className={className}
              $visible={position !== null}
              style={position ?? undefined}
            >
              {text}
            </Tip>,
            globalThis.document.body,
          )
        : null}
    </Anchor>
  );
}
