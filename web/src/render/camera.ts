/**
 * Camera and projection math.
 *
 * Port of the algorithm specification / docs/architecture.md The
 * original is a pure linear pinhole at every focal length:
 *
 *   F = focal_mm / 16 = 1 / tan(FOV/2)          (the stored lens factor)
 *   M = max(W, H)                               (the square frame)
 *   sx = h + h·F·(d·right)/z,  sy = h + h·F·(d·up)/z
 *   y  = sy − s                                 (top-left crop of the M×M square)
 *
 * with the renderer's **integer** `h = ⌊M/2⌋` and `s = ⌊(M−H)/2⌋` (R17): the
 * picture centre is `(h, h − s)` (so `H/2` for even sizes) with scale `h`.
 * Equivalently `sy = H/2 − (M/2)·F·(d·up)/z` for even sizes, and in clip space
 * the matrix is `diag(F, (M/H)·F)` with `w = z`; `withIntegerFrame` folds the
 * integer `h`/`s` into the uploaded matrix as a scale and an NDC translation
 * (both the identity for even sizes), so the GPU and `projectPoint` agree by
 * construction.
 *
 * Conventions (projection.md rules 1–3): X east, Y north, Z up; heading 0
 * looks along +Y; bank is positive with the right wing down. `cameraFrame`
 * reproduces the specification's basis exactly, including its degenerate case.
 */

/** A world position in metres (X east, Y north, Z up). */
export type Vec3 = readonly [number, number, number];

const DEG = 180 / Math.PI;
const RAD = Math.PI / 180;

/** The orthonormal camera frame: forward, right, up (right/up rolled by bank). */
export interface CameraFrame {
  forward: Vec3;
  right: Vec3;
  up: Vec3;
}

/** `a × b`. */
export function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

/** `a · b`. */
export function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

/** Euclidean length. */
export function length(a: Vec3): number {
  return Math.hypot(a[0], a[1], a[2]);
}

/** `a − b`. */
export function subtract(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

/** `a + b`. */
export function add(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

/** `a · k`. */
export function scale(a: Vec3, k: number): Vec3 {
  return [a[0] * k, a[1] * k, a[2] * k];
}

/** Unit vector, or `fallback` when the input is (near) zero. */
export function normalize(a: Vec3, fallback: Vec3 = [0, 0, 1]): Vec3 {
  const len = length(a);
  if (len < 1e-12) return fallback;
  return [a[0] / len, a[1] / len, a[2] / len];
}

/**
 * The camera basis for a camera→target pair and a bank angle
 * (projection.md rule 3). `right = unit(f × Z)`, `up = right × f`, then both
 * are rolled about `f` by `bankDeg` (positive = right wing down).
 *
 * A straight-down view (f parallel to Z) has no unique right vector; the
 * specification falls back to world +X, which is what the renderer's own
 * degenerate case does, so the fallback is part of the contract.
 */
export function cameraFrame(camera: Vec3, target: Vec3, bankDeg = 0): CameraFrame {
  const forward = normalize(subtract(target, camera));
  const rightRaw = cross(forward, [0, 0, 1]);
  const right = length(rightRaw) < 1e-9 ? ([1, 0, 0] as Vec3) : normalize(rightRaw);
  const up = cross(right, forward);
  if (!bankDeg) return { forward, right, up };
  const b = bankDeg * RAD;
  const cos = Math.cos(b);
  const sin = Math.sin(b);
  return {
    forward,
    right: [
      right[0] * cos - up[0] * sin,
      right[1] * cos - up[1] * sin,
      right[2] * cos - up[2] * sin,
    ],
    up: [up[0] * cos + right[0] * sin, up[1] * cos + right[1] * sin, up[2] * cos + right[2] * sin],
  };
}

/** Lens factor `F = focal_mm / 16`; the renderer clamps the mm field to [1, 30000]. */
export function lensFactorFromMm(mm: number): number {
  const clamped = Math.min(30000, Math.max(1, mm <= 0 ? 1 : mm));
  return clamped / 16;
}

/** Focal length in mm of a lens factor. */
export function focalMmFromFactor(factor: number): number {
  return factor * 16;
}

/** Horizontal field of view in degrees of a lens factor: `2·atan(1/F)`. */
export function fovDegreesFromFactor(factor: number): number {
  return 2 * Math.atan(1 / factor) * DEG;
}

/** Lens factor of a horizontal FOV in degrees (clamped to the renderer's 1–172°). */
export function factorFromFovDegrees(degrees: number): number {
  const clamped = Math.min(172, Math.max(1, degrees));
  return 1 / Math.tan((clamped * RAD) / 2);
}

/** A projected point: pixel coordinates plus the camera-space depth. */
export interface ProjectedPoint {
  /** Pixels from the left edge of the image. */
  x: number;
  /** Pixels from the top edge of the image. */
  y: number;
  /** Camera-space depth (`d·forward`); ≤ 0 means behind the camera. */
  depth: number;
  /** False when the point is at or behind the near plane. */
  inFront: boolean;
}

/**
 * The renderer's integer frame geometry (projection.md rule 4, R17).
 *
 * The projection at  computes `⌊M/2⌋` with C integer division
 * *before* converting to float and uses it as both the centre and the scale;
 * the span writers (/) shift rows by the integer
 * `⌊(M−H)/2⌋`. For even `M` and `H` (`half = M/2`, `shift = (M−H)/2`) every
 * field below is the identity, so even-sized frames are bit-identical to the
 * exact `M/2`/`H/2` projection.
 *
 * `scale`, `offsetX` and `offsetY` are what a `gl.viewport(0, −shift, M, M)`
 * needs folded into the clip-space matrix to reproduce `projectPoint`:
 *
 * ```
 * x_ndc = scale·F·vx/vz + offsetX,  y_ndc = scale·F·vy/vz + offsetY
 * ```
 *
 * which maps to the pixel centre `(half, half − shift)` at `vx = vy = 0`.
 */
export interface IntegerFrame {
  /** `M = max(width, height)`. */
  max: number;
  /** `⌊M/2⌋`: the projection centre and scale. */
  half: number;
  /** `⌊(M−H)/2⌋`: the row crop. */
  shift: number;
  /** Clip-space x/y scale, `2·half/M` (exactly 1 for even `M`). */
  scale: number;
  /** Clip-space x translation (exactly 0 for even `M`). */
  offsetX: number;
  /** Clip-space y translation (exactly 0 for even `M` and `H`). */
  offsetY: number;
  /** The `gl.viewport` box of the `M×M` square, GL bottom-up. */
  viewport: { x: number; y: number; width: number; height: number };
}

/** The renderer's integer half-size, row shift and GL viewport for a frame. */
export function integerFrame(width: number, height: number): IntegerFrame {
  const max = Math.max(width, height);
  if (!(max > 0)) {
    return {
      max: 0,
      half: 0,
      shift: 0,
      scale: 1,
      offsetX: 0,
      offsetY: 0,
      viewport: { x: 0, y: 0, width: 0, height: 0 },
    };
  }
  const half = Math.floor(max / 2);
  const shift = Math.floor((max - height) / 2);
  const halfMax = max / 2;
  return {
    max,
    half,
    shift,
    scale: (2 * half) / max,
    offsetX: (half - halfMax) / halfMax,
    offsetY: (height + 2 * shift - halfMax - half) / halfMax,
    viewport: { x: 0, y: -shift, width: max, height: max },
  };
}

/**
 * Project one world point (projection.md rule 4). Points at or behind the
 * camera return `inFront: false` with `±Infinity`/`NaN` coordinates, matching
 * the specification's divide.
 */
export function projectPoint(
  point: Vec3,
  camera: Vec3,
  frame: CameraFrame,
  factor: number,
  width: number,
  height: number,
): ProjectedPoint {
  const d = subtract(point, camera);
  const depth = dot(d, frame.forward);
  const inFront = depth > 0;
  if (!inFront) {
    return { x: Number.NaN, y: Number.NaN, depth, inFront: false };
  }
  const { half, shift } = integerFrame(width, height);
  const x = half + half * factor * (dot(d, frame.right) / depth);
  const y = half - shift - half * factor * (dot(d, frame.up) / depth);
  return { x, y, depth, inFront: true };
}

/** A 4×4 matrix in column-major order (`uniformMatrix4fv` layout). */
export type Mat4 = Float32Array;

/** Identity matrix. */
export function identity(): Mat4 {
  const out = new Float32Array(16);
  out[0] = 1;
  out[5] = 1;
  out[10] = 1;
  out[15] = 1;
  return out;
}

/**
 * World → camera space: rows are `right`, `up`, `forward` with the camera
 * translation folded in, so camera space is (x right, y up, z forward).
 */
export function viewMatrix(camera: Vec3, frame: CameraFrame): Mat4 {
  const { right: r, up: u, forward: f } = frame;
  const out = new Float32Array(16);
  // Column-major: row 0 is `right`, row 1 is `up`, row 2 is `forward`.
  out[0] = r[0];
  out[4] = r[1];
  out[8] = r[2];
  out[12] = -dot(r, camera);
  out[1] = u[0];
  out[5] = u[1];
  out[9] = u[2];
  out[13] = -dot(u, camera);
  out[2] = f[0];
  out[6] = f[1];
  out[10] = f[2];
  out[14] = -dot(f, camera);
  out[3] = 0;
  out[7] = 0;
  out[11] = 0;
  out[15] = 1;
  return out;
}

/**
 * Camera space → clip space: `x = F·vx`, `y = F·vy`, `w = vz`.
 *
 * The aspect ratio is *not* in the matrix. The renderer draws into the M×M
 * square with `gl.viewport` at the integer `⌊(M−H)/2⌋` shift on a W×H target,
 * so the viewport's `h = ⌊M/2⌋` scale supplies it: `sx = h + h·F·vx/vz` and
 * `sy = h − s − h·F·vy/vz`, exactly `projectPoint`. The size-dependent integer
 * part (an odd `M`'s half-pixel and an odd `M − H`'s dropped half row) is
 * folded into the uploaded matrix by `withIntegerFrame`, which is the
 * identity for even sizes. A square viewport also makes the frustum the
 * expected square visibility pyramid (terrain.md rule 4: `|vx| < vz`,
 * `|vy| < vz`, no aspect term).
 *
 * Depth is the usual `[near, far] → [-1, 1]` mapping; the renderer's near
 * plane is `vz > 0`, so any small positive near is faithful. The defaults are
 * the conservative 1 m / 1e7 m; the renderer passes a scene-derived near
 * (`depthRange.ts`) for the depth buffer's precision.
 */
export function projectionMatrix(
  factor: number,
  _width: number,
  _height: number,
  near = 1,
  far = 1e7,
): Mat4 {
  const out = new Float32Array(16);
  out[0] = factor;
  out[5] = factor;
  // Camera space is +z forward, so `w = +vz` (not the usual `-z_eye`).
  out[10] = (far + near) / (far - near);
  out[11] = 1;
  out[14] = (2 * far * near) / (near - far);
  return out;
}

/**
 * `viewProj` with the renderer's integer half-size and row shift folded in
 * (projection.md rule 4, R17): clip x/y are scaled by `2·⌊M/2⌋/M` and shifted
 * by the NDC offsets from `integerFrame`, i.e. a translation by `offset·w`.
 *
 * Even-sized frames get the same matrix object back, so their rendering is
 * bit-identical. Apply this to the matrix the GPU actually draws with, whose
 * viewport is the frame being rendered (`w×h`, or a tile's `frameWidth`×
 * `frameHeight`), not to `scene.viewProj`: the preview draws at canvas size
 * while the document's image size may differ.
 */
export function withIntegerFrame(viewProj: Mat4, width: number, height: number): Mat4 {
  const { scale, offsetX, offsetY } = integerFrame(width, height);
  if (scale === 1 && offsetX === 0 && offsetY === 0) return viewProj;
  const out = new Float32Array(viewProj);
  for (let col = 0; col < 4; col += 1) {
    out[col * 4 + 0] = scale * viewProj[col * 4 + 0]! + offsetX * viewProj[col * 4 + 3]!;
    out[col * 4 + 1] = scale * viewProj[col * 4 + 1]! + offsetY * viewProj[col * 4 + 3]!;
  }
  return out;
}

/** `a · b` for column-major matrices (result applies `b` first). */
export function multiplyMat4(a: Mat4, b: Mat4): Mat4 {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      let sum = 0;
      for (let k = 0; k < 4; k += 1) sum += a[k * 4 + row]! * b[col * 4 + k]!;
      out[col * 4 + row] = sum;
    }
  }
  return out;
}

/** The combined world → clip matrix for a camera. */
export function viewProjection(
  camera: Vec3,
  frame: CameraFrame,
  factor: number,
  width: number,
  height: number,
  near = 1,
  far = 1e7,
): Mat4 {
  return multiplyMat4(
    projectionMatrix(factor, width, height, near, far),
    viewMatrix(camera, frame),
  );
}

/** Transform a point by a matrix, returning clip-space (x, y, z, w). */
export function transformPoint(m: Mat4, p: Vec3): [number, number, number, number] {
  const x = m[0]! * p[0] + m[4]! * p[1] + m[8]! * p[2] + m[12]!;
  const y = m[1]! * p[0] + m[5]! * p[1] + m[9]! * p[2] + m[13]!;
  const z = m[2]! * p[0] + m[6]! * p[1] + m[10]! * p[2] + m[14]!;
  const w = m[3]! * p[0] + m[7]! * p[1] + m[11]! * p[2] + m[15]!;
  return [x, y, z, w];
}

/** A world-space ray: `origin + t·direction`. */
export interface Ray {
  origin: Vec3;
  direction: Vec3;
}

/**
 * The ray through a pixel (used by the preview's place-target and by
 * picking). Inverse of `projectPoint`: with `nx = (x − h)/(h·F)` and
 * `ny = (h − s − y)/(h·F)` (the integer frame's half `h` and shift `s`) the
 * direction is `forward + nx·right + ny·up`.
 */
export function pixelRay(
  x: number,
  y: number,
  camera: Vec3,
  frame: CameraFrame,
  factor: number,
  width: number,
  height: number,
): Ray {
  const { half, shift } = integerFrame(width, height);
  const nx = (x - half) / (half * factor);
  const ny = (half - shift - y) / (half * factor);
  const direction = normalize(add(frame.forward, add(scale(frame.right, nx), scale(frame.up, ny))));
  return { origin: camera, direction };
}

/**
 * The six frustum planes of a world → clip matrix, as `[a, b, c, d]` with the
 * inside half-space `a·x + b·y + c·z + d ≥ 0` (Gribb–Hartmann). Order:
 * left, right, bottom, top, near, far.
 */
export function frustumPlanes(m: Mat4): Float32Array {
  // Row `i` of the matrix, as an (a, b, c, d) tuple.
  const row = (i: number): [number, number, number, number] => [
    m[i]!,
    m[4 + i]!,
    m[8 + i]!,
    m[12 + i]!,
  ];
  const [x0, y0, z0, w0] = row(0);
  const [x1, y1, z1, w1] = row(1);
  const [x2, y2, z2, w2] = row(2);
  const [x3, y3, z3, w3] = row(3);
  const planes = new Float32Array(24);
  const put = (i: number, a: number, b: number, c: number, d: number) => {
    const len = Math.hypot(a, b, c) || 1;
    planes[i * 4] = a / len;
    planes[i * 4 + 1] = b / len;
    planes[i * 4 + 2] = c / len;
    planes[i * 4 + 3] = d / len;
  };
  // Inside is `row3 ± row` ≥ 0: left = w + x, right = w − x, and so on.
  put(0, x3 + x0, y3 + y0, z3 + z0, w3 + w0);
  put(1, x3 - x0, y3 - y0, z3 - z0, w3 - w0);
  put(2, x3 + x1, y3 + y1, z3 + z1, w3 + w1);
  put(3, x3 - x1, y3 - y1, z3 - z1, w3 - w1);
  put(4, x3 + x2, y3 + y2, z3 + z2, w3 + w2);
  put(5, x3 - x2, y3 - y2, z3 - z2, w3 - w2);
  return planes;
}

/**
 * Conservative AABB-vs-frustum test: false only when the box is entirely
 * outside one plane (the positive-vertex test), so a `true` result may still
 * be wrong in the safe direction.
 */
export function aabbInFrustum(planes: Float32Array, min: Vec3, max: Vec3, padding = 0): boolean {
  return boxInFrustum(planes, min[0], min[1], min[2], max[0], max[1], max[2], padding);
}

/** `aabbInFrustum` on scalar bounds, for hot loops that must not allocate. */
export function boxInFrustum(
  planes: Float32Array,
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
  padding = 0,
): boolean {
  for (let i = 0; i < 6; i += 1) {
    const a = planes[i * 4]!;
    const b = planes[i * 4 + 1]!;
    const c = planes[i * 4 + 2]!;
    const d = planes[i * 4 + 3]!;
    const px = a >= 0 ? maxX : minX;
    const py = b >= 0 ? maxY : minY;
    const pz = c >= 0 ? maxZ : minZ;
    if (a * px + b * py + c * pz + d + padding < 0) return false;
  }
  return true;
}
