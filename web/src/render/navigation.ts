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
  applyTargetPosition,
  sunVector,
  applyHeadingPitch,
  headingPitchFrom,
  viewDistance,
  type CameraPatch,
} from '@/scene/derived';
import type { SceneSettings } from '@/scene/schema.gen';

import { cameraFrame, integerFrame, normalize, scale, subtract, type Vec3 } from './camera';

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
 * frame time. Camera and target move together by the same offset, so the aim
 * (heading, pitch, distance) is unchanged and flying forward can never run the
 * camera into the target. Locked axes keep their values.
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
  const from = settings.camera_position as Vec3;
  const moved = applyCameraPosition(settings, [
    from[0] + delta[0],
    from[1] + delta[1],
    from[2] + delta[2],
  ]);
  const camera = [...moved.camera_position] as [number, number, number];
  const target = settings.target_position as Vec3;
  const nextTarget = applyTargetPosition(settings, [
    target[0] + camera[0] - from[0],
    target[1] + camera[1] - from[1],
    target[2] + camera[2] - from[2],
  ]);
  return {
    camera_position: camera,
    target_position: nextTarget.target_position,
    ...headingPitchFrom(camera, nextTarget.target_position as Vec3),
  };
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

// --- direct manipulation (usability plan U4) ---------------------------------

/** A mutable point, for patches that are assigned into the settings. */
type MVec3 = [number, number, number];

/** Degrees of orbit per pixel of left-drag. */
export const ORBIT_SENSITIVITY = 0.3;
/** Orbit never reaches the poles, where heading is undefined. */
export const ORBIT_MAX_PITCH = 89;
/** Alt+double-click moves the camera in to this fraction of the offset. */
export const FOCUS_CLOSE_FRACTION = 1 / 3;

/** Keep a locked camera axis at its current value (camera.md "Locks"). */
function lockCamera(settings: SceneSettings, moved: Vec3): MVec3 {
  const out: MVec3 = [...moved];
  settings.camera_locks.forEach((locked, axis) => {
    if (locked) out[axis] = settings.camera_position[axis] ?? out[axis]!;
  });
  return out;
}

/** A patch moving camera and target by `delta` (the view orientation is kept). */
function translatePatch(settings: SceneSettings, delta: Vec3): CameraPatch {
  const camera = lockCamera(settings, [
    settings.camera_position[0] + delta[0],
    settings.camera_position[1] + delta[1],
    settings.camera_position[2] + delta[2],
  ]);
  // A locked camera axis stays put, so the target moves by what the camera did.
  const target: MVec3 = [
    settings.target_position[0] + (camera[0] - settings.camera_position[0]),
    settings.target_position[1] + (camera[1] - settings.camera_position[1]),
    settings.target_position[2] + (camera[2] - settings.camera_position[2]),
  ];
  return { camera_position: camera, target_position: target, ...headingPitchFrom(camera, target) };
}

/**
 * Left-drag: orbit the camera around `target_position`. The camera-target
 * distance and the target are kept; dragging right/down moves the camera
 * left/up so the scene follows the cursor.
 */
export function orbitPatch(settings: SceneSettings, dx: number, dy: number): CameraPatch {
  const target = settings.target_position as Vec3;
  const distance = viewDistance(settings.camera_position, target);
  const heading = settings.heading - dx * ORBIT_SENSITIVITY;
  const pitch = Math.max(
    -ORBIT_MAX_PITCH,
    Math.min(ORBIT_MAX_PITCH, settings.pitch - dy * ORBIT_SENSITIVITY),
  );
  const h = (heading * Math.PI) / 180;
  const p = (pitch * Math.PI) / 180;
  const camera = lockCamera(settings, [
    target[0] + distance * Math.sin(h) * Math.cos(p),
    target[1] - distance * Math.cos(h) * Math.cos(p),
    target[2] - distance * Math.sin(p),
  ]);
  return {
    camera_position: camera,
    target_position: [...target],
    ...headingPitchFrom(camera, target),
  };
}

/**
 * Middle-drag / Shift+left-drag: pan camera and target together in the view
 * plane, so the point under the cursor follows it at the target's depth.
 * `width`/`height` are the canvas size the pixel deltas are measured in.
 */
export function panPatch(
  settings: SceneSettings,
  dx: number,
  dy: number,
  width: number,
  height: number,
): CameraPatch {
  const distance = viewDistance(settings.camera_position, settings.target_position);
  const { half } = integerFrame(Math.max(1, width), Math.max(1, height));
  const perPixel = distance / (Math.max(1, half) * Math.max(1e-6, settings.focal_length));
  const basis = viewBasis(settings);
  // The scene follows the cursor: the camera moves opposite to the drag.
  const delta: Vec3 = [
    (-dx * basis.right[0] + dy * basis.up[0]) * perPixel,
    (-dx * basis.right[1] + dy * basis.up[1]) * perPixel,
    (-dx * basis.right[2] + dy * basis.up[2]) * perPixel,
  ];
  return translatePatch(settings, delta);
}

/**
 * Wheel over terrain: move camera and target toward `point` so the point stays
 * under the cursor. A notch covers `WHEEL_STEP` of the distance to the point;
 * the move never passes it.
 */
export function dollyToPointPatch(
  settings: SceneSettings,
  notches: number,
  point: Vec3,
): CameraPatch | null {
  if (notches === 0) return null;
  const toPoint = subtract(point, settings.camera_position as Vec3);
  const distance = Math.hypot(toPoint[0], toPoint[1], toPoint[2]);
  if (!(distance > 0)) return null;
  const step = Math.min(distance * 0.9, Math.max(1, distance * WHEEL_STEP) * Math.abs(notches));
  const move = scale(normalize(toPoint), step * Math.sign(notches));
  return translatePatch(settings, move);
}

/**
 * Double-click: the target becomes `point` and the camera keeps its offset from
 * it (the view orientation is unchanged). `close` also moves the camera in to a
 * third of that offset.
 */
export function focusPatch(settings: SceneSettings, point: Vec3, close = false): CameraPatch {
  const offset = subtract(settings.camera_position as Vec3, settings.target_position as Vec3);
  const k = close ? FOCUS_CLOSE_FRACTION : 1;
  const camera = lockCamera(settings, [
    point[0] + offset[0] * k,
    point[1] + offset[1] * k,
    point[2] + offset[2] * k,
  ]);
  return {
    camera_position: camera,
    target_position: [...point],
    ...headingPitchFrom(camera, point),
  };
}

/** The terrain's footprint and height range, metres, for `frameAllPatch`. */
export interface TerrainExtent {
  width: number;
  depth: number;
  minZ: number;
  maxZ: number;
}

/** `F`: aim at the middle of the terrain and back off until it all fits. */
export function frameAllPatch(settings: SceneSettings, extent: TerrainExtent): CameraPatch {
  const target: MVec3 = [extent.width / 2, extent.depth / 2, (extent.minZ + extent.maxZ) / 2];
  const radius = Math.hypot(extent.width, extent.depth, extent.maxZ - extent.minZ) / 2;
  const factor = Math.max(1e-6, settings.focal_length);
  const distance = Math.max(1, radius * 1.05 * Math.sqrt(1 + factor * factor));
  // Keep the current viewing direction; fall back to a 3/4 view when degenerate.
  let direction = normalize(
    subtract(settings.target_position as Vec3, settings.camera_position as Vec3),
  );
  if (!(Math.hypot(...direction) > 0)) direction = normalize([0, 1, -0.7]);
  const camera: MVec3 = [
    target[0] - direction[0] * distance,
    target[1] - direction[1] * distance,
    target[2] - direction[2] * distance,
  ];
  return { camera_position: camera, target_position: target, ...headingPitchFrom(camera, target) };
}

/** Where the sun appears in the frame, for the on-screen gizmo. */
export interface SunMarker {
  /** CSS pixels inside the frame. */
  x: number;
  y: number;
  /** The sun is inside the frame and in front of the camera. */
  onScreen: boolean;
  /** Screen-space direction (radians) of the edge arrow when off-screen. */
  angle: number;
}

/**
 * Project the sun direction into the `width`×`height` frame. A sun behind the
 * camera or outside the frame is clamped to the frame's edge (with an arrow).
 */
export function sunMarker(
  settings: SceneSettings,
  azimuth: number,
  declination: number,
  width: number,
  height: number,
  margin = 14,
): SunMarker {
  const sun = sunVector(azimuth, declination, 1);
  const basis = viewBasis(settings);
  const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const depth = dot(sun, basis.forward);
  const sx = dot(sun, basis.right);
  const sy = dot(sun, basis.up);
  const { half, shift } = integerFrame(Math.max(1, width), Math.max(1, height));
  const factor = Math.max(1e-6, settings.focal_length);
  const angle = Math.atan2(-sy, sx);
  if (depth > 1e-6) {
    const x = half + half * factor * (sx / depth);
    const y = half - shift - half * factor * (sy / depth);
    if (x >= margin && x <= width - margin && y >= margin && y <= height - margin) {
      return { x, y, onScreen: true, angle };
    }
  }
  // Off-screen: ride the edge in the sun's screen direction.
  const cx = width / 2;
  const cy = height / 2;
  const ux = Math.cos(angle);
  const uy = Math.sin(angle);
  const t = Math.min(
    ux === 0 ? Infinity : (cx - margin) / Math.abs(ux),
    uy === 0 ? Infinity : (cy - margin) / Math.abs(uy),
  );
  return { x: cx + ux * t, y: cy + uy * t, onScreen: false, angle };
}
