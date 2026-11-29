/**
 * Preview navigation (User input 1).
 *
 * Pure camera maths, no DOM: the viewport turns pointer/keyboard events into
 * these calls and every one of them goes through the store, so navigation is
 * undoable and the Camera screen's fields update live.
 *
 *  - right-drag = look (heading/pitch, the camera never moves);
 *  - WASD = fly (camera only, along the view frame); Q/E = down/up;
 *  - wheel = move along the view (camera *and* target, so the aim is kept);
 *  - Shift = faster.
 *
 * Locks are respected because the camera moves through `applyCameraPosition`
 * (a locked axis keeps the camera's current value — camera.md "Locks").
 */
import {
  applyCameraPosition,
  applyHeadingPitch,
  headingPitchFrom,
  viewDistance,
  type CameraPatch,
} from '@/scene/derived';
import type { SceneSettings } from '@/scene/schema.gen';

import { cameraFrame, normalize, scale, subtract, type Vec3 } from './camera';

/** Degrees of rotation per pixel of right-drag. */
export const LOOK_SENSITIVITY = 0.25;
/** Metres per second of WASD flight at the default speed. */
export const FLY_SPEED = 400;
/** Multiplier while Shift is held. */
export const FLY_FAST = 4;
/** Fraction of the camera–target distance the wheel moves per notch. */
export const WHEEL_STEP = 0.08;

/** Right-drag: turn the view. `dx`/`dy` are CSS pixels. */
export function lookPatch(settings: SceneSettings, dx: number, dy: number): CameraPatch {
  const heading = settings.heading - dx * LOOK_SENSITIVITY;
  // Dragging down looks down: pitch decreases (positive pitch = nose up).
  const pitch = clampPitch(settings.pitch - dy * LOOK_SENSITIVITY);
  return applyHeadingPitch(settings, { heading, pitch });
}

/** Keep the pitch inside the renderer's usable range (it allows ±90). */
export function clampPitch(pitch: number): number {
  return Math.max(-90, Math.min(90, pitch));
}

/** The unit basis of the current view, for flight. */
export function viewBasis(settings: SceneSettings): {
  forward: Vec3;
  right: Vec3;
  up: Vec3;
} {
  const frame = cameraFrame(
    settings.camera_position as Vec3,
    settings.target_position as Vec3,
    settings.bank,
  );
  return { forward: frame.forward, right: frame.right, up: frame.up };
}

/**
 * Keyboard flight. `axes` is (right, forward, up) in −1..1; `seconds` is the
 * frame time. The camera moves, the target stays put, so the view re-aims —
 * which is what the renderer's camera fields do.
 */
export function flyPatch(
  settings: SceneSettings,
  axes: { right: number; forward: number; up: number },
  seconds: number,
  fast = false,
): CameraPatch | null {
  if (axes.right === 0 && axes.forward === 0 && axes.up === 0) return null;
  const speed = FLY_SPEED * (fast ? FLY_FAST : 1) * Math.min(0.1, Math.max(0, seconds));
  const basis = viewBasis(settings);
  const delta: Vec3 = [
    (basis.right[0] * axes.right + basis.forward[0] * axes.forward + basis.up[0] * axes.up) * speed,
    (basis.right[1] * axes.right + basis.forward[1] * axes.forward + basis.up[1] * axes.up) * speed,
    (basis.right[2] * axes.right + basis.forward[2] * axes.forward + basis.up[2] * axes.up) * speed,
  ];
  const camera = settings.camera_position;
  return applyCameraPosition(settings, [
    camera[0] + delta[0],
    camera[1] + delta[1],
    camera[2] + delta[2],
  ]);
}

/**
 * Wheel: move both camera and target along the view direction, so the aim (and
 * therefore heading/pitch) is unchanged. A notch is a fraction of the current
 * distance, so the step scales with how far away the target is.
 */
export function dollyPatch(settings: SceneSettings, notches: number): CameraPatch | null {
  if (notches === 0) return null;
  const distance = viewDistance(settings.camera_position, settings.target_position);
  const step = Math.max(1, distance * WHEEL_STEP) * notches;
  const direction = normalize(
    subtract(settings.target_position as Vec3, settings.camera_position as Vec3),
  );
  const move = scale(direction, step);
  const camera = settings.camera_position;
  const target = settings.target_position;
  const nextCamera: Vec3 = [camera[0] + move[0], camera[1] + move[1], camera[2] + move[2]];
  const nextTarget: Vec3 = [target[0] + move[0], target[1] + move[1], target[2] + move[2]];
  return {
    camera_position: [...nextCamera],
    target_position: [...nextTarget],
    ...headingPitchFrom(nextCamera, nextTarget),
  };
}

/** Which flight axes a keyboard state asks for. */
export function axesFromKeys(keys: ReadonlySet<string>): {
  right: number;
  forward: number;
  up: number;
} {
  const right = (keys.has('d') ? 1 : 0) - (keys.has('a') ? 1 : 0);
  const forward = (keys.has('w') ? 1 : 0) - (keys.has('s') ? 1 : 0);
  const up = (keys.has('e') ? 1 : 0) - (keys.has('q') ? 1 : 0);
  return { right, forward, up };
}
