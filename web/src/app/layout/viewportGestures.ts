/**
 * The viewport's pointer-gesture precedence (usability plan U4).
 *
 * One pure function decides what a pointer-down means, so the rules live in a
 * table that a test can pin instead of in the event handler's `if` chain:
 *
 *  1. right button: look, always (it also cancels a render via the context
 *     menu handler, and wins over an armed placement mode);
 *  2. left button with a placement mode armed (`camera`, `target`, the object
 *     tools...): place. The Move tool is a topo-map drag, so it is not armed
 *     here and falls through to navigation;
 *  3. middle button, or Shift + left: pan;
 *  4. left button with the Sun tool selected or `L` held: drag the sun;
 *  5. left button with the Orbit tool: orbit;
 *  6. anything else (the Fly tool's left button): nothing.
 */
import type { PlacementMode, ViewportTool } from '@/scene/uiState';

export type ViewportGesture = 'look' | 'place' | 'pan' | 'sun' | 'orbit' | 'none';

export interface GestureInput {
  /** `PointerEvent.button`: 0 left, 1 middle, 2 right. Touch reports 0. */
  button: number;
  shiftKey: boolean;
  placement: PlacementMode;
  tool: ViewportTool;
  /** `L` is held (the momentary Sun tool). */
  sunKeyHeld: boolean;
}

/** Whether `placement` makes a left click place something in the 3D view. */
export function placementArmed(placement: PlacementMode): boolean {
  return placement !== 'none' && placement !== 'move';
}

export function resolveGesture(input: GestureInput): ViewportGesture {
  if (input.button === 2) return 'look';
  if (input.button === 0 && placementArmed(input.placement)) return 'place';
  if (input.button === 1) return 'pan';
  if (input.button !== 0) return 'none';
  if (input.shiftKey) return 'pan';
  if (input.tool === 'sun' || input.sunKeyHeld) return 'sun';
  if (input.tool === 'orbit') return 'orbit';
  return 'none';
}

/** The hint line under the viewport for the current tool and placement. */
export function viewportHint(placement: PlacementMode, tool: ViewportTool): string {
  if (placementArmed(placement)) return `click to place ${placement}`;
  const left = tool === 'orbit' ? 'drag orbit' : tool === 'sun' ? 'drag sun' : 'WASD/QE fly';
  return `${left} · shift-drag pan · right-drag look · wheel zoom · double-click focus · F frame`;
}
