/**
 * The Camera screen's edits as pure `settings → patch` functions
 * (docs/user-guide.md "Behavior"), so the screen only has to commit the
 * patch through `useSceneStore.update` (one undoable step) and the logic is
 * testable without a store.
 *
 * Heading, pitch and distance are never stored twice: `scene/derived.ts`
 * re-derives the document's heading/pitch whenever the camera or the target
 * moves, and the distance is recomputed from the two points on every read.
 * Editing one of them is therefore translated into a move of the camera or the
 * target (camera.md "Port notes").
 */
import {
  applyCameraPosition,
  applyHeadingPitch,
  applyTargetPosition,
  factorToFocalMm,
  focalMmToFactor,
  focalToFov,
  viewDistance,
  wrapHeading,
  type Vec3,
} from '@/scene/derived';
import type { SceneSettings } from '@/scene/schema.gen';
import type { TerrainGrid } from '@/scene/terrain';
import { cellMaxAt } from '@/scene/terrainSampling';

/** Axis index: 0 = X (east), 1 = Y (north), 2 = Z (up). */
export type Axis = 0 | 1 | 2;

/** The fields this screen edits; one store coalesce key each. */
export type CameraField =
  | 'camera-x'
  | 'camera-y'
  | 'camera-z'
  | 'target-x'
  | 'target-y'
  | 'target-z'
  | 'height'
  | 'distance'
  | 'heading'
  | 'pitch'
  | 'bank'
  | 'focal';

/** Axis fields in axis order, for the camera and target rows. */
export const CAMERA_AXIS_FIELDS = ['camera-x', 'camera-y', 'camera-z'] as const;
export const TARGET_AXIS_FIELDS = ['target-x', 'target-y', 'target-z'] as const;

/**
 * The store's coalesce key for a field: a run of nudges in one field collapses
 * into one undo step, while a different field always starts a new one.
 */
export function coalesceKey(field: CameraField): string {
  return `camera:${field}`;
}

/** A settings patch; an empty object means "this edit changes nothing". */
export type SettingsPatch = Partial<SceneSettings>;

/** The renderer's coordinate fields accept any float up to ±9,999,999. */
export const POSITION_LIMIT = 9_999_999;

/** Focal length range of the renderer's int field (camera.md "Focal length"). */
export const FOCAL_MIN_MM = 1;
export const FOCAL_MAX_MM = 30_000;

/** The two lens presets (camera.md "Focal length and lens"). */
export const WIDE_ANGLE_MM = 16;
export const ZOOM_LENS_MM = 32;

/**
 * Move one camera axis. A locked axis is read-only, so the edit is a no-op;
 * the move itself goes through `applyCameraPosition`, which leaves the
 * target alone and re-derives heading and pitch.
 */
export function withCameraAxis(settings: SceneSettings, axis: Axis, value: number): SettingsPatch {
  if (settings.camera_locks[axis]) return {};
  const position: Vec3 = [...settings.camera_position];
  position[axis] = value;
  return applyCameraPosition(settings, position);
}

/** Move one target axis; same lock rule as `withCameraAxis`. */
export function withTargetAxis(settings: SceneSettings, axis: Axis, value: number): SettingsPatch {
  if (settings.camera_locks[axis]) return {};
  const position: Vec3 = [...settings.target_position];
  position[axis] = value;
  return applyTargetPosition(settings, position);
}

/**
 * Height above ground is an independent stored int; editing it re-places the
 * camera at `terrain(camera_x, camera_y) + height` (camera.md "Height above
 * ground"). `terrain` here is the renderer's max-of-four-corners sampler
 * (`cellMaxAt`, S12), the same one Place camera uses, sampled in world metres
 * (`settings.vertical_scale`, T17). Routed through
 * `applyCameraPosition`, so a locked Z keeps the camera's current Z (camera.md:
 * terrain sampling is skipped on a locked Z).
 */
export function withCameraHeight(
  settings: SceneSettings,
  height: number,
  grid: TerrainGrid,
  dx: number,
  dy: number,
): SettingsPatch {
  const [x, y] = settings.camera_position;
  const value = Math.trunc(height);
  return {
    camera_height: value,
    ...applyCameraPosition(settings, [
      x,
      y,
      cellMaxAt(grid, x, y, dx, dy, settings.vertical_scale) + value,
    ]),
  };
}

/**
 * Editing the camera–target distance moves only the camera along the
 * camera→target line to `target − D·û` (camera.md "Editing distance").
 *
 * The direction and the sub-integer part come from the *rounded* camera,
 * which is what the renderer stores: `camera := target − D·û_int +
 * (camera − round(camera))`. Using the float camera instead would round the
 * old fraction away and land a metre off on large distances.
 */
export function withCameraDistance(settings: SceneSettings, distance: number): SettingsPatch {
  const camera = settings.camera_position;
  const target = settings.target_position;
  const rounded: Vec3 = [Math.round(camera[0]), Math.round(camera[1]), Math.round(camera[2])];
  const delta: Vec3 = [target[0] - rounded[0], target[1] - rounded[1], target[2] - rounded[2]];
  const length = Math.hypot(delta[0], delta[1], delta[2]);
  // Camera sitting on the target: there is no view direction to move along.
  if (length === 0) return {};
  const wanted = Math.max(0, Math.trunc(distance));
  const position: Vec3 = [
    target[0] - (wanted * delta[0]) / length + (camera[0] - rounded[0]),
    target[1] - (wanted * delta[1]) / length + (camera[1] - rounded[1]),
    target[2] - (wanted * delta[2]) / length + (camera[2] - rounded[2]),
  ];
  return applyCameraPosition(settings, position);
}

/**
 * Editing heading and/or pitch re-aims the target about the camera at the
 * stored distance; the camera does not move (camera.md "Editing heading or
 * pitch"). Heading wraps mod 360; pitch is an elevation angle, so ±90° is the
 * whole range `asin` can express — a larger value is the same view with the
 * heading flipped, and storing it would make the readout lie.
 */
export function withHeadingPitch(
  settings: SceneSettings,
  values: { heading?: number; pitch?: number },
): SettingsPatch {
  const next: { heading?: number; pitch?: number } = {};
  if (values.heading !== undefined) next.heading = wrapHeading(values.heading);
  if (values.pitch !== undefined) next.pitch = Math.min(90, Math.max(-90, values.pitch));
  return applyHeadingPitch(settings, next);
}

/** Bank is the one stored camera angle; it rolls the image, nothing else. */
export function withBank(bank: number): SettingsPatch {
  return { bank: Math.trunc(bank) };
}

/** Focal length in mm; the document stores the lens factor `F = mm / 16`. */
export function withFocalMm(mm: number): SettingsPatch {
  const clamped = Math.min(FOCAL_MAX_MM, Math.max(FOCAL_MIN_MM, Math.trunc(mm)));
  return { focal_length: focalMmToFactor(clamped) };
}

/** One axis lock (camera.md "Locks"); X, Y and Z are independent. */
export function withLock(settings: SceneSettings, axis: Axis, locked: boolean): SettingsPatch {
  const locks: [number, number, number] = [...settings.camera_locks];
  locks[axis] = locked ? 1 : 0;
  return { camera_locks: locks };
}

/** Auto exposure is stored as 0/1 and shared with the Image screen. */
export function withAutoExposure(on: boolean): SettingsPatch {
  return { auto_exposure: on ? 1 : 0 };
}

/** What the screen displays; every readout truncates toward zero. */
export interface CameraReadout {
  heading: number;
  pitch: number;
  distance: number;
  /** Focal length in mm, the derived int field of the renderer. */
  focalMm: number;
  /** Horizontal field of view in degrees. */
  fov: number;
}

/**
 * The derived readouts of the current settings.
 *
 * The document's heading/pitch are already the derived values (`derived.ts`
 * recomputes them on every camera/target move), so the readout is that float
 * truncated. Recomputing with `headingPitchFrom` would round-trip through
 * trig and could flip the truncated degree right after a heading edit.
 */
export function cameraReadout(settings: SceneSettings): CameraReadout {
  return {
    heading: Math.trunc(settings.heading),
    pitch: Math.trunc(settings.pitch),
    distance: Math.trunc(viewDistance(settings.camera_position, settings.target_position)),
    focalMm: Math.round(factorToFocalMm(settings.focal_length)),
    fov: focalToFov(settings.focal_length),
  };
}

/** FOV for display: the renderer's lens table is quoted to 0.1° (32 mm = 53.1°). */
export function formatFov(fov: number): string {
  return `${fov.toFixed(1)}°`;
}

/** True when the stored focal length is exactly one of the lens presets. */
export function isPresetLens(settings: SceneSettings, mm: number): boolean {
  return Math.round(factorToFocalMm(settings.focal_length)) === mm;
}
