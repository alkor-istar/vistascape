/**
 * Touch gesture recognition (Android plan §4.6).
 *
 * A pure state machine: the caller feeds it pointer events (`pointerDown`,
 * `pointerMove`, `pointerUp`, `pointerCancel`) and it calls back with
 * classified gestures. It owns no DOM and no clock: timers are injectable so
 * tests drive it with synthetic pointer sequences.
 *
 * Only pointers whose `pointerType` is in `options.pointerTypes` (touch by
 * default) are tracked. Mouse and pen events return `false` from every method
 * and the caller keeps its own path for them.
 *
 * Gestures:
 *  - one finger: `onDragStart` / `onDrag` / `onDragEnd`. With `dragSlop` 0 the
 *    drag starts at the touch-down; with a slop it starts once the finger has
 *    moved further than the slop, and `onDrag` then carries the movement from
 *    the touch-down point so nothing is lost;
 *  - `onTap` for a short press that stayed inside the slop, `onDoubleTap`
 *    (instead of the second `onTap`) when two taps land close in time and
 *    space, `onLongPress` after `longPressMs` without leaving the slop (the
 *    release after a long press is no tap);
 *  - two fingers: `onPinchStart` / `onPinch` / `onPinchEnd`. Each `onPinch`
 *    reports the incremental scale ratio (distance / previous distance), the
 *    total ratio since the start, the midpoint and the midpoint's movement, so
 *    one callback serves zoom and two-finger pan alike.
 *
 * A second finger ends a one-finger drag cleanly (`onDragEnd` with reason
 * `second-finger`, or no drag callbacks at all if the drag had not started)
 * and cancels the long-press and the tap. When a finger of a pinch lifts, the
 * pinch ends and the remaining finger stays silent until it lifts too, so
 * there is no jump back into a one-finger drag.
 */

export interface PointerSample {
  pointerId: number;
  pointerType: string;
  clientX: number;
  clientY: number;
}

export interface GesturePoint {
  x: number;
  y: number;
}

export type DragEndReason = 'up' | 'cancel' | 'second-finger';

export interface PinchUpdate {
  /** Distance now / distance at the previous event (1 = no change). */
  ratio: number;
  /** Distance now / distance when the pinch started. */
  totalRatio: number;
  /** Current midpoint between the two fingers. */
  midpoint: GesturePoint;
  /** Midpoint movement since the previous event. */
  dx: number;
  dy: number;
}

export interface GestureHandlers {
  onDragStart?(origin: GesturePoint): void;
  /** Movement since the previous `onDrag` (or since the origin for the first). */
  onDrag?(point: GesturePoint, dx: number, dy: number): void;
  onDragEnd?(point: GesturePoint, reason: DragEndReason): void;
  onTap?(point: GesturePoint): void;
  onDoubleTap?(point: GesturePoint): void;
  onLongPress?(point: GesturePoint): void;
  onPinchStart?(midpoint: GesturePoint): void;
  onPinch?(update: PinchUpdate): void;
  onPinchEnd?(): void;
}

export interface GestureTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
}

export interface GestureOptions {
  /** Pointer types handled by the recogniser. Default `['touch']`. */
  pointerTypes?: readonly string[];
  /** Movement (CSS px) that turns a press into a drag and cancels a long-press. */
  slop?: number;
  /** Movement before `onDragStart` fires; 0 starts the drag at touch-down. */
  dragSlop?: number;
  longPressMs?: number;
  /** Longest press that still counts as a tap. */
  tapMs?: number;
  doubleTapMs?: number;
  /** Largest distance between the two taps of a double-tap. */
  doubleTapSlop?: number;
  timers?: GestureTimers;
}

export const DEFAULT_SLOP = 6;
export const DEFAULT_LONG_PRESS_MS = 600;
export const DEFAULT_TAP_MS = 500;
export const DEFAULT_DOUBLE_TAP_MS = 300;
export const DEFAULT_DOUBLE_TAP_SLOP = 30;

export interface GestureRecognizer {
  pointerDown(event: PointerSample): boolean;
  pointerMove(event: PointerSample): boolean;
  pointerUp(event: PointerSample): boolean;
  pointerCancel(event: PointerSample): boolean;
  /**
   * Replace the handlers. Components create the recogniser once and install
   * fresh handlers from an effect, so the handlers may close over current state.
   */
  setHandlers(next: GestureHandlers): void;
  /** Drop all state; an open drag or pinch is ended as cancelled. */
  reset(): void;
  /** Number of tracked pointers. */
  readonly activeCount: number;
}

const realTimers: GestureTimers = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as number),
  now: () => Date.now(),
};

interface Finger {
  start: GesturePoint;
  current: GesturePoint;
  downAt: number;
}

type Phase = 'idle' | 'one' | 'pinch' | 'spent';

/** The ratio between two distances, guarded against a zero denominator. */
function ratioOf(now: number, before: number): number {
  return before > 0 && Number.isFinite(now / before) ? now / before : 1;
}

export function createGestureRecognizer(
  initialHandlers: GestureHandlers = {},
  options: GestureOptions = {},
): GestureRecognizer {
  const types = options.pointerTypes ?? ['touch'];
  const slop = options.slop ?? DEFAULT_SLOP;
  const dragSlop = options.dragSlop ?? 0;
  const longPressMs = options.longPressMs ?? DEFAULT_LONG_PRESS_MS;
  const tapMs = options.tapMs ?? DEFAULT_TAP_MS;
  const doubleTapMs = options.doubleTapMs ?? DEFAULT_DOUBLE_TAP_MS;
  const doubleTapSlop = options.doubleTapSlop ?? DEFAULT_DOUBLE_TAP_SLOP;
  const timers = options.timers ?? realTimers;

  let handlers = initialHandlers;
  const fingers = new Map<number, Finger>();
  let phase: Phase = 'idle';
  let primary = -1;
  let dragging = false;
  let dragLast: GesturePoint = { x: 0, y: 0 };
  let longPressTimer: unknown = null;
  let longPressed = false;
  let lastTap: { x: number; y: number; at: number } | null = null;
  let pinchIds: [number, number] | null = null;
  let pinchStartDistance = 0;
  let pinchLast = { distance: 0, x: 0, y: 0 };

  const handles = (event: PointerSample) => types.includes(event.pointerType);

  const clearLongPress = () => {
    if (longPressTimer !== null) timers.clearTimeout(longPressTimer);
    longPressTimer = null;
  };

  const pinchMetrics = () => {
    const [ia, ib] = pinchIds as [number, number];
    const a = (fingers.get(ia) as Finger).current;
    const b = (fingers.get(ib) as Finger).current;
    return {
      distance: Math.hypot(a.x - b.x, a.y - b.y),
      x: (a.x + b.x) / 2,
      y: (a.y + b.y) / 2,
    };
  };

  const endDrag = (point: GesturePoint, reason: DragEndReason) => {
    if (!dragging) return;
    dragging = false;
    handlers.onDragEnd?.(point, reason);
  };

  const endPinch = () => {
    if (pinchIds) {
      pinchIds = null;
      handlers.onPinchEnd?.();
    }
  };

  const startDrag = (finger: Finger) => {
    dragging = true;
    dragLast = { ...finger.start };
    handlers.onDragStart?.({ ...finger.start });
  };

  const reset = () => {
    clearLongPress();
    if (phase === 'one') endDrag(fingers.get(primary)?.current ?? dragLast, 'cancel');
    endPinch();
    fingers.clear();
    phase = 'idle';
    primary = -1;
    longPressed = false;
  };

  return {
    get activeCount() {
      return fingers.size;
    },
    reset,
    setHandlers(next) {
      handlers = next;
    },

    pointerDown(event) {
      if (!handles(event)) return false;
      const point = { x: event.clientX, y: event.clientY };
      fingers.set(event.pointerId, {
        start: point,
        current: point,
        downAt: timers.now(),
      });
      if (phase === 'idle') {
        phase = 'one';
        primary = event.pointerId;
        longPressed = false;
        const finger = fingers.get(primary) as Finger;
        if (dragSlop <= 0) startDrag(finger);
        longPressTimer = timers.setTimeout(() => {
          longPressTimer = null;
          const current = fingers.get(primary);
          if (phase !== 'one' || !current) return;
          longPressed = true;
          handlers.onLongPress?.({ ...current.current });
        }, longPressMs);
        return true;
      }
      if (phase === 'one' && fingers.size === 2) {
        // The one-finger action ends cleanly; the two fingers navigate.
        clearLongPress();
        const first = fingers.get(primary) as Finger;
        endDrag(first.current, 'second-finger');
        pinchIds = [primary, event.pointerId];
        phase = 'pinch';
        lastTap = null;
        const m = pinchMetrics();
        pinchStartDistance = m.distance;
        pinchLast = m;
        handlers.onPinchStart?.({ x: m.x, y: m.y });
      }
      // Further fingers are tracked (so they can lift) but do nothing.
      return true;
    },

    pointerMove(event) {
      if (!handles(event)) return false;
      const finger = fingers.get(event.pointerId);
      if (!finger) return true;
      finger.current = { x: event.clientX, y: event.clientY };
      if (phase === 'pinch' && pinchIds?.includes(event.pointerId)) {
        const m = pinchMetrics();
        const update: PinchUpdate = {
          ratio: ratioOf(m.distance, pinchLast.distance),
          totalRatio: ratioOf(m.distance, pinchStartDistance),
          midpoint: { x: m.x, y: m.y },
          dx: m.x - pinchLast.x,
          dy: m.y - pinchLast.y,
        };
        pinchLast = m;
        handlers.onPinch?.(update);
        return true;
      }
      if (phase === 'one' && event.pointerId === primary) {
        const travelled = Math.hypot(
          finger.current.x - finger.start.x,
          finger.current.y - finger.start.y,
        );
        if (travelled > slop) clearLongPress();
        if (!dragging && dragSlop > 0 && travelled > dragSlop) startDrag(finger);
        if (dragging) {
          const dx = finger.current.x - dragLast.x;
          const dy = finger.current.y - dragLast.y;
          dragLast = { ...finger.current };
          handlers.onDrag?.({ ...finger.current }, dx, dy);
        }
      }
      return true;
    },

    pointerUp(event) {
      if (!handles(event)) return false;
      const finger = fingers.get(event.pointerId);
      if (!finger) return true;
      finger.current = { x: event.clientX, y: event.clientY };
      fingers.delete(event.pointerId);
      clearLongPress();
      if (phase === 'pinch' && pinchIds?.includes(event.pointerId)) {
        endPinch();
        phase = fingers.size === 0 ? 'idle' : 'spent';
      } else if (phase === 'one' && event.pointerId === primary) {
        const point = { ...finger.current };
        const travelled = Math.hypot(point.x - finger.start.x, point.y - finger.start.y);
        const now = timers.now();
        const isTap = !longPressed && travelled <= slop && now - finger.downAt <= tapMs;
        endDrag(point, 'up');
        phase = fingers.size === 0 ? 'idle' : 'spent';
        if (isTap) {
          const previous = lastTap;
          if (
            previous &&
            now - previous.at <= doubleTapMs &&
            Math.hypot(point.x - previous.x, point.y - previous.y) <= doubleTapSlop
          ) {
            lastTap = null;
            handlers.onDoubleTap?.(point);
          } else {
            lastTap = { x: point.x, y: point.y, at: now };
            handlers.onTap?.(point);
          }
        } else {
          lastTap = null;
        }
      } else if (fingers.size === 0) {
        phase = 'idle';
      }
      if (fingers.size === 0) {
        phase = 'idle';
        primary = -1;
        longPressed = false;
      }
      return true;
    },

    pointerCancel(event) {
      if (!handles(event)) return false;
      const finger = fingers.get(event.pointerId);
      if (!finger) return true;
      fingers.delete(event.pointerId);
      clearLongPress();
      lastTap = null;
      if (phase === 'pinch' && pinchIds?.includes(event.pointerId)) {
        endPinch();
        phase = fingers.size === 0 ? 'idle' : 'spent';
      } else if (phase === 'one' && event.pointerId === primary) {
        endDrag({ x: event.clientX, y: event.clientY }, 'cancel');
        phase = fingers.size === 0 ? 'idle' : 'spent';
      }
      if (fingers.size === 0) {
        phase = 'idle';
        primary = -1;
        longPressed = false;
      }
      return true;
    },
  };
}

/** Pinch notches: log2 of the distance ratio times `k` (default 5 per doubling). */
export const PINCH_NOTCHES_PER_DOUBLING = 5;
export function pinchNotches(ratio: number, k = PINCH_NOTCHES_PER_DOUBLING): number {
  if (!(ratio > 0) || !Number.isFinite(ratio)) return 0;
  return Math.log2(ratio) * k;
}
