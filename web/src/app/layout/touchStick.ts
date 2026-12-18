/**
 * The floating touch stick: it appears where a finger lands on the 3D view
 * and follows that finger until it lifts. The viewport's gesture handlers
 * write it; `TouchStick` draws it and the viewport's loops read `axes`
 * (Fly tool: into `touchFlight`; Orbit tool: orbit rate).
 */
import { useSyncExternalStore } from 'react';

export type StickMode = 'orbit' | 'fly';

export interface StickState {
  active: boolean;
  mode: StickMode;
  /** Client coordinates where the finger landed (the stick's centre). */
  originX: number;
  originY: number;
  /** Knob offset from the centre in px, clipped to the base radius. */
  knobX: number;
  knobY: number;
  /** Stick deflection in [-1, 1] (`forward` is up the screen). */
  right: number;
  forward: number;
}

const IDLE: StickState = {
  active: false,
  mode: 'orbit',
  originX: 0,
  originY: 0,
  knobX: 0,
  knobY: 0,
  right: 0,
  forward: 0,
};

let state: StickState = IDLE;
const listeners = new Set<() => void>();
const notify = (): void => {
  for (const listener of listeners) listener();
};

export const getStick = (): StickState => state;

export function subscribeStick(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useStick(): StickState {
  return useSyncExternalStore(subscribeStick, getStick, getStick);
}

export function beginStick(mode: StickMode, x: number, y: number): void {
  state = { ...IDLE, active: true, mode, originX: x, originY: y };
  notify();
}

export function updateStick(patch: Partial<StickState>): void {
  if (!state.active) return;
  state = { ...state, ...patch };
  notify();
}

export function endStick(): void {
  if (!state.active) return;
  state = IDLE;
  notify();
}

/**
 * The second floating stick (Fly tool): a second finger that aims the view
 * while the first finger flies. Same shape as the flight stick; `forward` is
 * up the screen and tilts the target up.
 */
export interface LookStickState {
  active: boolean;
  originX: number;
  originY: number;
  knobX: number;
  knobY: number;
  right: number;
  forward: number;
}

const LOOK_IDLE: LookStickState = {
  active: false,
  originX: 0,
  originY: 0,
  knobX: 0,
  knobY: 0,
  right: 0,
  forward: 0,
};

let lookState: LookStickState = LOOK_IDLE;
const lookListeners = new Set<() => void>();
const notifyLook = (): void => {
  for (const listener of lookListeners) listener();
};

export const getLookStick = (): LookStickState => lookState;

export function subscribeLookStick(listener: () => void): () => void {
  lookListeners.add(listener);
  return () => {
    lookListeners.delete(listener);
  };
}

export function useLookStick(): LookStickState {
  return useSyncExternalStore(subscribeLookStick, getLookStick, getLookStick);
}

export function beginLookStick(x: number, y: number): void {
  lookState = { ...LOOK_IDLE, active: true, originX: x, originY: y };
  notifyLook();
}

export function updateLookStick(patch: Partial<LookStickState>): void {
  if (!lookState.active) return;
  lookState = { ...lookState, ...patch };
  notifyLook();
}

export function endLookStick(): void {
  if (!lookState.active) return;
  lookState = LOOK_IDLE;
  notifyLook();
}
