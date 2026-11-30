/**
 * The Enhanced filmic output transform (`TONE_MAPPING`).
 *
 * The renderer's integer evaluator writes an exposure-gained colour with a hard
 * `clamp(…, 0, 1)` at the end of each pass. That is the Classic look: a
 * highlight brighter than white simply clips. The Enhanced look adds one
 * output transform after the gain (never instead of it): a linear midtone
 * section that leaves everything below the knee untouched, then a smooth
 * Reinhard shoulder that compresses the highlights into the rest of the range.
 *
 * The curve
 * ---------
 *
 * With `x` the exposure-scaled colour and `k`/`w` the knee/white constants:
 *
 *     f(x) = x                                          x <= k
 *     f(x) = k + (w - k)·(x - k) / (x - k + (w - k))    x >  k
 *
 * It is continuous and C¹ at the knee: at `x = k` the shoulder returns `k`
 * and its derivative is `(w - k)/(w - k) = 1`, the linear section's slope. It
 * is monotonic for `x >= 0` (the shoulder's derivative is positive), maps
 * black to 0, and rises asymptotically to the white point `w` — an input
 * brighter than `w` keeps a little gradation instead of clipping flat. Every
 * channel is transformed independently, so a neutral grey stays neutral.
 *
 * Constants
 * ---------
 *
 * - `TONE_MAP_KNEE = 0.70` — the shoulder starts just above a mid-grey; the
 *   0..0.70 range (the scene's midtones) passes through unchanged.
 * - `TONE_MAP_WHITE = 1.0` — the display white the shoulder tends to. The
 *   renderer's final clamp is also 1.0, so the two agree at the top end.
 * - Exposure: the renderer's gain (`uLight.w`) already applies the scene's
 *   exposure, so this transform adds only a gentle compensation around the
 *   schema's neutral exposure (128): ±½ stop manually, ±¼ stop with auto
 *   exposure on (auto exposure has already normalised the frame to the
 *   reference shade). The result is bounded to [0.71, 1.41].
 *
 * The GLSL below is the executable spec; `toneMapChannel` is its CPU mirror
 * and `tests/unit/tone-map.test.ts` pins the two together.
 */

/** The linear/shoulder boundary, in exposure-scaled display units. */
export const TONE_MAP_KNEE = 0.7;

/** The display white the shoulder asymptotes to. */
export const TONE_MAP_WHITE = 1;

/** The schema's neutral exposure value (`exposure: 128`). */
export const TONE_MAP_NEUTRAL_EXPOSURE = 128;

/** Manual-exposure trim, in stops over the 0..255 exposure range. */
const MANUAL_EXPOSURE_STOPS = 0.5;

/** Auto-exposure trim (the gain already normalised the reference shade). */
const AUTO_EXPOSURE_STOPS = 0.25;

/**
 * The residual exposure scale the filmic shoulder applies on top of the
 * renderer's `uLight.w` gain. 1.0 at the neutral exposure 128.
 */
export function toneExposureScale(exposure: number, auto: boolean): number {
  const stops =
    ((exposure - TONE_MAP_NEUTRAL_EXPOSURE) / 255) *
    (auto ? AUTO_EXPOSURE_STOPS : MANUAL_EXPOSURE_STOPS);
  return Math.pow(2, stops);
}

/**
 * The `uToneParams` vec4 for a frame: (exposure scale, knee, white, unused).
 * The fourth slot is std140 padding and reserved for a future shoulder width.
 */
export function toneMapParams(exposure: number, auto: boolean): [number, number, number, number] {
  return [toneExposureScale(exposure, auto), TONE_MAP_KNEE, TONE_MAP_WHITE, 0];
}

/**
 * The CPU mirror of `toneMapChannel`: the exposure-scaled channel, then the
 * linear knee / Reinhard shoulder. Inputs below zero clamp to black.
 */
export function toneMapChannel(
  value: number,
  exposure = 1,
  knee = TONE_MAP_KNEE,
  white = TONE_MAP_WHITE,
): number {
  const x = Math.max(value * exposure, 0);
  const width = Math.max(white - knee, 1e-4);
  const over = Math.max(x - knee, 0);
  return Math.min(x, knee) + (width * over) / (over + width);
}

/** Channel-wise `toneMapChannel` for an RGB triple (the CPU mirror of `toneMap`). */
export function toneMapRgb(
  rgb: readonly [number, number, number],
  exposure = 1,
  knee = TONE_MAP_KNEE,
  white = TONE_MAP_WHITE,
): [number, number, number] {
  return [
    toneMapChannel(rgb[0], exposure, knee, white),
    toneMapChannel(rgb[1], exposure, knee, white),
    toneMapChannel(rgb[2], exposure, knee, white),
  ];
}

/**
 * The GLSL arm. Insert after `PER_FRAME_GLSL` (it reads `uToneParams` from the
 * per-frame block) and call `toneMap(colour)` in an `#if TONE_MAPPING` branch
 * at the end of a fragment shader. The guard keeps the function out of Classic
 * programs entirely.
 */
export const TONE_MAP_GLSL = `
#if TONE_MAPPING
// The filmic output transform: linear below the knee, then a Reinhard shoulder
// that rolls the highlights off toward the white point. Continuous and C1 at
// the knee (the shoulder's slope there is 1), monotonic for x >= 0.
float toneMapChannel(float value) {
  float v = max(value, 0.0);
  float knee = uToneParams.y;
  float width = max(uToneParams.z - knee, 1e-4);
  float over = max(v - knee, 0.0);
  return min(v, knee) + width * over / (over + width);
}

vec3 toneMap(vec3 colour) {
  // uToneParams = (exposure scale, knee, white point, reserved).
  vec3 exposed = max(colour * uToneParams.x, 0.0);
  return vec3(
    toneMapChannel(exposed.r),
    toneMapChannel(exposed.g),
    toneMapChannel(exposed.b)
  );
}
#endif
`;
