/**
 * Touch flight input: the on-screen `Joystick` (plan §4.5) feeds the same
 * `flyPatch` path as the WASD/QE keys. The joystick writes its axes here; the
 * viewport's flight loop reads them every frame next to `axesFromKeys`, so one
 * loop and one coalesced undo step (`viewport-fly`) serve both inputs.
 */
import type { FlightAxes } from '@/app/ui';

export interface TouchFlightState {
  axes: FlightAxes;
  /** The fast toggle: keyboard Shift's equivalent. */
  fast: boolean;
}

const IDLE: TouchFlightState = Object.freeze({
  axes: Object.freeze({ right: 0, forward: 0, up: 0 }),
  fast: false,
});

let state: TouchFlightState = IDLE;
const listeners = new Set<() => void>();

const notify = (): void => {
  for (const listener of listeners) listener();
};

export function getTouchFlight(): TouchFlightState {
  return state;
}

export function setTouchAxes(axes: FlightAxes): void {
  state = { ...state, axes: { right: axes.right, forward: axes.forward, up: axes.up } };
  notify();
}

export function setTouchFast(fast: boolean): void {
  if (state.fast === fast) return;
  state = { ...state, fast };
  notify();
}

/** Stop touch flight (the joystick went away). */
export function resetTouchFlight(): void {
  state = IDLE;
  notify();
}

export function subscribeTouchFlight(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** True while the joystick asks for any movement. */
export function touchFlightActive(current: TouchFlightState = state): boolean {
  const { right, forward, up } = current.axes;
  return right !== 0 || forward !== 0 || up !== 0;
}

const clamp1 = (value: number): number => Math.max(-1, Math.min(1, value));

/** The keyboard axes plus the joystick's, each clipped to [-1, 1]. */
export function combineAxes(keys: FlightAxes, touch: FlightAxes): FlightAxes {
  return {
    right: clamp1(keys.right + touch.right),
    forward: clamp1(keys.forward + touch.forward),
    up: clamp1(keys.up + touch.up),
  };
}
