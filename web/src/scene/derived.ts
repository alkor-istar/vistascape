/**
 * Derived values: everything the parameter catalog marks *derived — recompute,
 * don't store* (docs/parameters.md), plus the camera helpers the renderer
 * applies whenever the camera or the target moves.
 *
 * Formulas: docs/parameters.md "Conventions", docs/architecture.md rules
 * 2 and 4, docs/architecture.md rule 4, docs/architecture.md rule 1.
 */
import type { SceneSettings } from './schema.gen';

/** A world position in metres (X east, Y north, Z up). */
export type Vec3 = [number, number, number];

const DEG = 180 / Math.PI;
const RAD = Math.PI / 180;

/** Wrap a heading into the renderer's (−180, 180] range. */
export function wrapHeading(degrees: number): number {
  const wrapped = ((((degrees + 180) % 360) + 360) % 360) - 180;
  return wrapped === -180 ? 180 : wrapped;
}

/**
 * Heading and pitch of the view direction `target − camera`
 * (projection.md rule 2): `heading = −atan2(Δx, Δy)`, `pitch = asin(Δz/|Δ|)`.
 * Heading 0 looks along +Y, positive heading turns left.
 */
export function headingPitchFrom(
  camera: readonly [number, number, number],
  target: readonly [number, number, number],
): { heading: number; pitch: number } {
  const dx = target[0] - camera[0];
  const dy = target[1] - camera[1];
  const dz = target[2] - camera[2];
  const length = Math.hypot(dx, dy, dz);
  return {
    heading: wrapHeading(-Math.atan2(dx, dy) * DEG),
    pitch: length === 0 ? 0 : Math.asin(dz / length) * DEG,
  };
}

/**
 * The target that keeps the camera's view direction when heading/pitch are set
 * directly (projection.md rule 2): `target = camera + D·(−sin h·cos p,
 * cos h·cos p, sin p)`, `D` the stored camera–target distance.
 */
export function targetFromHeadingPitch(
  camera: readonly [number, number, number],
  heading: number,
  pitch: number,
  distance: number,
): Vec3 {
  const h = heading * RAD;
  const p = pitch * RAD;
  return [
    camera[0] + distance * -Math.sin(h) * Math.cos(p),
    camera[1] + distance * Math.cos(h) * Math.cos(p),
    camera[2] + distance * Math.sin(p),
  ];
}

/** Camera–target distance (the `D` of projection.md rule 2). */
export function viewDistance(
  camera: readonly [number, number, number],
  target: readonly [number, number, number],
): number {
  return Math.hypot(target[0] - camera[0], target[1] - camera[1], target[2] - camera[2]);
}

/** A partial settings patch: what a camera/target move rewrites. */
export type CameraPatch = Pick<
  SceneSettings,
  'camera_position' | 'target_position' | 'heading' | 'pitch'
>;

/**
 * Keep every locked axis of `moved` at `current` (camera.md "Locks": a locked
 * axis is read-only for both camera and target; free axes take the new point).
 */
function respectLocks(settings: SceneSettings, moved: Vec3, current: readonly number[]): Vec3 {
  const out: Vec3 = [...moved];
  settings.camera_locks.forEach((locked, axis) => {
    if (locked) out[axis] = current[axis] ?? out[axis]!;
  });
  return out;
}

/**
 * Move the camera to `position`. Locked axes keep the camera's current value
 * and the target never moves; heading and pitch are re-derived from the new
 * camera→target vector.
 */
export function applyCameraPosition(settings: SceneSettings, position: Vec3): CameraPatch {
  const camera = respectLocks(settings, position, settings.camera_position);
  const target: Vec3 = [...settings.target_position];
  return {
    camera_position: camera,
    target_position: target,
    ...headingPitchFrom(camera, target),
  };
}

/** Move the target to `position`; locked axes keep the target's current value. */
export function applyTargetPosition(settings: SceneSettings, position: Vec3): CameraPatch {
  const target = respectLocks(settings, position, settings.target_position);
  const camera: Vec3 = [...settings.camera_position];
  return {
    camera_position: camera,
    target_position: target,
    ...headingPitchFrom(camera, target),
  };
}

/**
 * Set heading and/or pitch directly; the target is re-aimed at the stored
 * distance and the camera does not move (projection.md rule 2).
 */
export function applyHeadingPitch(
  settings: SceneSettings,
  values: { heading?: number; pitch?: number },
): CameraPatch {
  const heading = values.heading ?? settings.heading;
  const pitch = values.pitch ?? settings.pitch;
  const distance = viewDistance(settings.camera_position, settings.target_position);
  return {
    camera_position: [...settings.camera_position],
    target_position: targetFromHeadingPitch(settings.camera_position, heading, pitch, distance),
    heading,
    pitch,
  };
}

/** Field of view (degrees) of a lens factor `F = 1 / tan(FOV/2)`. */
export function focalToFov(factor: number): number {
  return 2 * Math.atan(1 / factor) * DEG;
}

/** Lens factor of a field of view, clamped to the renderer's 1–172°. */
export function fovToFocal(fovDegrees: number): number {
  const clamped = Math.min(172, Math.max(1, fovDegrees));
  return 1 / Math.tan((clamped * RAD) / 2);
}

/** Focal length in mm → lens factor (F = mm / 16; a non-positive mm is 1 mm). */
export function focalMmToFactor(mm: number): number {
  return (mm <= 0 ? 1 : mm) / 16;
}

/** Lens factor → focal length in mm (the renderer's derived integer field). */
export function factorToFocalMm(factor: number): number {
  return 16 * factor;
}

/**
 * The sun's position vector (metres) from azimuth, declination and distance
 * (parameters.md `sun_pos`): `(−d·cos D·sin A, d·cos D·cos A, d·sin D)`.
 */
export function sunVector(azimuth: number, declination: number, distance: number): Vec3 {
  const a = azimuth * RAD;
  const d = declination * RAD;
  return [
    -distance * Math.cos(d) * Math.sin(a),
    distance * Math.cos(d) * Math.cos(a),
    distance * Math.sin(d),
  ];
}

/**
 * The inverse of `sunVector`: the azimuth and declination (degrees) of the sun
 * when it lies along `direction` (any non-zero length). The declination is
 * clamped to 0-90 (a sun below the horizon is not a sun-drag target); the
 * azimuth is in (-180, 180]. A vertical direction keeps `fallbackAzimuth`.
 */
export function sunFromRay(
  direction: readonly [number, number, number],
  fallbackAzimuth = 0,
): { azimuth: number; declination: number } {
  const length = Math.hypot(direction[0], direction[1], direction[2]);
  if (!(length > 0)) return { azimuth: fallbackAzimuth, declination: 0 };
  const declination = Math.min(90, Math.max(0, Math.asin(direction[2] / length) * DEG));
  const horizontal = Math.hypot(direction[0], direction[1]);
  const azimuth =
    horizontal < 1e-9 ? fallbackAzimuth : Math.atan2(-direction[0], direction[1]) * DEG;
  return { azimuth, declination };
}

/**
 * Tree and snow line of a landscape loaded without a settings block
 * (parameters.md "Conventions"): a third and two thirds of the elevation range.
 */
export function treeSnowLines(
  minElevation: number,
  maxElevation: number,
): {
  treeLine: number;
  snowLine: number;
} {
  const span = maxElevation - minElevation;
  return {
    treeLine: Math.trunc(minElevation + span / 3),
    snowLine: Math.trunc(minElevation + (2 * span) / 3),
  };
}

/**
 * Camera and target after loading a landscape without a settings block
 * (parameters.md "Conventions"): the camera sits on the grid's south edge at
 * `x = (width − 2)·dx/2`, the target on the grid centre at mid elevation.
 *
 * The `− 2` is the `2ⁿ + 2` sample padding of a landscape grid: for
 * `startup.v4s` (258 samples, 30 m) this gives x = y = 3840, the catalog's
 * default target, and z = 1306 = the mid elevation of its 111…2502 range.
 */
export function resetCameraOnLoad(grid: {
  width: number;
  height: number;
  dx: number;
  dy: number;
  minElevation: number;
  maxElevation: number;
}): { camera: Vec3; target: Vec3 } {
  const centreX = ((grid.width - 2) * grid.dx) / 2;
  const centreY = ((grid.height - 2) * grid.dy) / 2;
  const mid = Math.trunc((grid.minElevation + grid.maxElevation) / 2);
  return { camera: [centreX, 0, 0], target: [centreX, centreY, mid] };
}

/**
 * Cloud threshold window from coverage and sharpness (parameters.md
 * `cloud_thresholds`): `t = (100 − coverage)·255/100`, `lo/hi = t ∓
 * (100 − sharpness)/2`, integer arithmetic.
 */
export function cloudThresholds(coverage: number, sharpness: number): [number, number] {
  const t = Math.trunc(((100 - coverage) * 255) / 100);
  const half = Math.trunc((100 - sharpness) / 2);
  return [t - half, t + half];
}

/**
 * The 256-entry cloud density → colour table (,
 * render/atmosphere.md rule 7.1) as `256 × R, G, B, A` bytes — the same
 * formula as the kernel's `cloud_table`, which the renderer uploads (a unit
 * test keeps the two equal). The `.V4S` export writes it as the
 * `cloud_colors` section.
 */
export function cloudColourTable(
  coverage: number,
  sharpness: number,
  edgeBrightness: number,
  rgb: readonly number[],
): Uint8Array {
  const clamp = (value: number, lo: number, hi: number): number =>
    Math.min(hi, Math.max(lo, Math.trunc(value)));
  const [lo, hi] = cloudThresholds(clamp(coverage, 0, 100), clamp(sharpness, 0, 100));
  const span = hi - lo === 0 ? 1 : hi - lo;
  const edge = clamp(edgeBrightness, 0, 255);
  const out = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i += 1) {
    const a = i < lo ? 0 : i > hi ? 255 : Math.trunc(((i - lo) * 255) / span);
    const add = Math.min(255 - a, edge);
    for (let c = 0; c < 3; c += 1) out[i * 4 + c] = Math.min(255, (rgb[c] ?? 0) + add);
    out[i * 4 + 3] = clamp(a, 0, 255);
  }
  return out;
}

/**
 * Mean tree density and size (parameters.md `tree_means`).
 *
 * The VP4 saver rounds with `(a + b + c + d + 2) >> 2` (/),
 * which is what the Tree screen's average fields and a VP4 export use. The
 * (dead) legacy saver computes `trunc((a + b + c + d) / 4)` instead — no `+2`
 * (/), so the two differ by one when the sum ≡ 2 (mod 4).
 * The variant parameter selects that formula; it defaults to VP4.
 */
export function treeMeans(
  density: readonly number[],
  size: readonly number[],
  variant: 'vp4' | 'vista' = 'vp4',
): [number, number] {
  const rounding = variant === 'vista' ? 0 : 2;
  const mean = (values: readonly number[]): number =>
    Math.trunc((values.reduce((sum, v) => sum + v, 0) + rounding) / 4);
  return [mean(density), mean(size)];
}

/**
 * Surface-detail presets from the texture level (parameters.md
 * `texture_presets`): level 0…4 → `(preset_a, preset_b)`.
 */
const TEXTURE_PRESETS: readonly (readonly [number, number])[] = [
  [5, 4],
  [6, 5],
  [7, 6],
  [8, 7],
  [8, 7],
];

export function texturePresets(level: number): [number, number] {
  const preset = TEXTURE_PRESETS[Math.min(4, Math.max(0, Math.trunc(level)))];
  return [preset![0], preset![1]];
}

/**
 * The Detail knobs a texture level derives (docs/architecture.md rule 6, ):
 * level 0…4 → `(FrTextureSize, FrTextureDepth)`. They are the terrain
 * quadtree's projected-area floor and depth cap (rule 7), not texture
 * settings, and every level command overwrites both.
 */
const TEXTURE_DETAIL: readonly (readonly [number, number])[] = [
  [32000, 0],
  [20, 4],
  [15, 6],
  [10, 8],
  [7, 8],
];

export function textureDetail(level: number): [number, number] {
  const detail = TEXTURE_DETAIL[Math.min(4, Math.max(0, Math.trunc(level)))];
  return [detail![0], detail![1]];
}

/** The render buffer side (parameters.md `image_buffer`): max(w, h), both fields. */
export function imageBuffer(width: number, height: number): [number, number] {
  const side = Math.max(width, height);
  return [side, side];
}
