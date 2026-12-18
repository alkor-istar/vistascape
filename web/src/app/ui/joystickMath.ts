/** Pure axis maths for `Joystick`. The output has the shape of `axesFromKeys`. */

export interface FlightAxes {
  right: number;
  forward: number;
  up: number;
}

export const ZERO_AXES: FlightAxes = Object.freeze({ right: 0, forward: 0, up: 0 });

/** Fraction of the radius inside which the stick reads as centred. */
export const STICK_DEAD_ZONE = 0.12;

const clean = (value: number): number => (value === 0 || Number.isNaN(value) ? 0 : value);

/**
 * Stick offset `(dx, dy)` in px from the centre (screen coordinates, y down)
 * to `right` and `forward` in [-1, 1]. The magnitude is clipped to 1 and
 * rescaled outside the dead zone so it starts from 0 at the zone's edge.
 */
export function stickAxes(
  dx: number,
  dy: number,
  radius: number,
  deadZone = STICK_DEAD_ZONE,
): { right: number; forward: number } {
  const length = Math.hypot(dx, dy);
  if (radius <= 0 || length === 0) return { right: 0, forward: 0 };
  const magnitude = Math.min(1, length / radius);
  if (magnitude <= deadZone) return { right: 0, forward: 0 };
  const scaled = (magnitude - deadZone) / (1 - deadZone);
  return { right: clean((dx / length) * scaled), forward: clean((-dy / length) * scaled) };
}

/** Knob offset in px: the pointer offset clipped to the radius. */
export function clampToRadius(dx: number, dy: number, radius: number): { x: number; y: number } {
  const length = Math.hypot(dx, dy);
  if (length <= radius || length === 0) return { x: dx, y: dy };
  const k = radius / length;
  return { x: dx * k, y: dy * k };
}

/** The vertical axis from the two buttons; both held cancel out. */
export function verticalAxis(upHeld: boolean, downHeld: boolean): number {
  return (upHeld ? 1 : 0) - (downHeld ? 1 : 0);
}
