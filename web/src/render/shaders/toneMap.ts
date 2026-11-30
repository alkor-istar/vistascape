/**
 * The Enhanced highlight roll-off (`TONE_MAPPING`).
 *
 * The renderer's evaluator writes an exposure-gained colour with a hard
 * `clamp(..., 0, 1)` at the end of each pass (Classic: anything brighter than
 * white clips). Enhanced inserts one transform before that clamp, fed the
 * *unclamped* gained value (`v / 255.0`, which can exceed 1 for a bright
 * highlight). The curve leaves display-referred colour alone and only
 * compresses real HDR overshoot.
 *
 * The curve
 * ---------
 *
 * With `x` the gained colour, `k` the knee and `W` the input white point
 * (the largest HDR value expected, mapped exactly to display white 1.0):
 *
 *     f(x) = x                                         x <= k
 *     f(x) = k + r * (t / (t + c)) / (T / (T + c))     k < x < W,  t = x - k
 *     f(x) = 1                                         x >= W
 *
 * where r = 1 - k, T = W - k and c = r*T / (T - r). The constant `c` is chosen
 * so the slope at the knee is exactly 1 (C1 join), and the normalisation makes
 * f(W) = 1. It is monotonic, maps black to 0, and transforms every channel
 * independently, so a neutral grey stays neutral.
 *
 * Constants
 * ---------
 *
 * - `TONE_MAP_KNEE = 0.92`: everything up to 0.92 (all midtones, shade and sky
 *   colour) passes through unchanged; an input of 1.0 maps to ~0.97 (a few
 *   8-bit levels below Classic, rather than 0.85 as before).
 * - `TONE_MAP_WHITE = 2.0`: an input of 2.0 (one stop over white) reaches
 *   display white; beyond it the output is flat 1.
 * - Exposure: there is no separate trim. The renderer's gain (`uLight.w`)
 *   already carries the scene exposure, and an additional per-frame scale
 *   here applied it a second time, so it was dropped. `uToneParams.x` is
 *   reserved (always 1).
 *
 * The GLSL below is the executable spec; `toneMapChannel` is its CPU mirror
 * and `tests/unit/tone-map.test.ts` pins the two together.
 */

/** The linear/shoulder boundary, in exposure-scaled display units. */
export const TONE_MAP_KNEE = 0.92;

/** The input value mapped to display white (1.0). */
export const TONE_MAP_WHITE = 2;

/** `uToneParams` for a frame: (reserved gain = 1, knee, input white, unused). */
export function toneMapParams(): [number, number, number, number] {
  return [1, TONE_MAP_KNEE, TONE_MAP_WHITE, 0];
}

/**
 * The CPU mirror of `toneMapChannel`: linear to the knee, then a normalised
 * rational shoulder reaching 1.0 at the white point. Negative input is black.
 */
export function toneMapChannel(
  value: number,
  knee = TONE_MAP_KNEE,
  white = TONE_MAP_WHITE,
): number {
  const x = Math.max(value, 0);
  if (x <= knee) return x;
  if (x >= white) return 1;
  const r = 1 - knee;
  const span = Math.max(white - knee, r * 1.0001);
  const c = (r * span) / (span - r);
  const t = x - knee;
  return knee + (r * (t / (t + c))) / (span / (span + c));
}

/** Channel-wise `toneMapChannel` for an RGB triple (the CPU mirror of `toneMap`). */
export function toneMapRgb(
  rgb: readonly [number, number, number],
  knee = TONE_MAP_KNEE,
  white = TONE_MAP_WHITE,
): [number, number, number] {
  return [
    toneMapChannel(rgb[0], knee, white),
    toneMapChannel(rgb[1], knee, white),
    toneMapChannel(rgb[2], knee, white),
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
// Linear below the knee, then a normalised rational shoulder that reaches 1.0
// at the white point (C1 at the knee, monotonic). Mirrors toneMapChannel().
float toneMapChannel(float value) {
  float v = max(value, 0.0);
  float knee = uToneParams.y;
  float white = uToneParams.z;
  if (v <= knee) return v;
  if (v >= white) return 1.0;
  float r = 1.0 - knee;
  float span = max(white - knee, r * 1.0001);
  float c = r * span / (span - r);
  float t = v - knee;
  return knee + r * (t / (t + c)) / (span / (span + c));
}

vec3 toneMap(vec3 colour) {
  // uToneParams = (reserved, knee, white point, reserved). No exposure here:
  // the caller's gain already applied it.
  vec3 v = max(colour, 0.0);
  return vec3(toneMapChannel(v.r), toneMapChannel(v.g), toneMapChannel(v.b));
}
#endif
`;
