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

// --- HDR tone curves (HDR_PIPELINE) ------------------------------------------
//
// Under `HDR_PIPELINE` the lit passes write linear radiance and the curve runs
// once, in the resolve pass (`render/post.ts`), after the EV exposure. The
// scene's `tone_curve` picks one of three curves:
//
// - 0 `knee`: the curve above, channel-wise, now applied to linear radiance;
// - 1 `agx`: AgX (the default), the widely used "minimal AgX" fit: an inset
//   matrix, a log2 encoding over [-12.47, +4.03] EV, a 6th-order sigmoid
//   polynomial, the outset matrix, then the 2.2 display decode back to linear;
// - 2 `aces`: Stephen Hill's fit of the ACES RRT + ODT (input matrix, rational
//   fit, output matrix, clamp).
//
// Every curve takes and returns *linear* RGB; the resolve applies the sRGB
// OETF afterwards. The matrices are written row-major (out = M · in) and the
// GLSL is generated from the same arrays, so the CPU mirror and the shader
// cannot drift (`tests/unit/tone-curves.test.ts` pins both).

/** The `tone_curve` setting's values. */
export const TONE_CURVE = Object.freeze({ knee: 0, agx: 1, aces: 2 } as const);

/** One of `TONE_CURVE`'s ids. */
export type ToneCurveId = (typeof TONE_CURVE)[keyof typeof TONE_CURVE];

/** A row-major 3×3 matrix (out = M · in). */
export type Mat3Rows = readonly [
  readonly [number, number, number],
  readonly [number, number, number],
  readonly [number, number, number],
];

/** AgX inset matrix (linear Rec.709 in). */
export const AGX_INSET: Mat3Rows = [
  [0.842479062253094, 0.0784335999999992, 0.0792237451477643],
  [0.0423282422610123, 0.878468636469772, 0.0791661274605434],
  [0.0423756549057051, 0.0784336, 0.879142973793104],
];

/** AgX outset matrix (back from the curve's working space). */
export const AGX_OUTSET: Mat3Rows = [
  [1.19687900512017, -0.0980208811401368, -0.0990297440797205],
  [-0.0528968517574562, 1.15190312990417, -0.0989611768448433],
  [-0.0529716355144438, -0.0980434501171241, 1.15107367264116],
];

/** AgX's log2 encoding range (EV relative to 1.0). */
export const AGX_MIN_EV = -12.47393;
export const AGX_MAX_EV = 4.026069;

/**
 * The AgX default-contrast sigmoid, as polynomial coefficients from x⁶ down to
 * the constant term.
 */
export const AGX_SIGMOID: readonly number[] = [
  15.5, -40.14, 31.96, -6.868, 0.4298, 0.1191, -0.00232,
];

/** AgX's display decode back to linear (the curve's built-in 2.2 gamma). */
export const AGX_DISPLAY_GAMMA = 2.2;

/** ACES (Hill fit) input matrix: sRGB → the RRT's working space, with its exposure. */
export const ACES_INPUT: Mat3Rows = [
  [0.59719, 0.35458, 0.04823],
  [0.076, 0.90834, 0.01566],
  [0.0284, 0.13383, 0.83777],
];

/** ACES (Hill fit) output matrix: back to linear sRGB. */
export const ACES_OUTPUT: Mat3Rows = [
  [1.60475, -0.53108, -0.07367],
  [-0.10208, 1.10813, -0.00605],
  [-0.00327, -0.07276, 1.07602],
];

/** The Hill RRT + ODT rational fit: (v(v + a) − b) / (v(c·v + d) + e). */
export const ACES_FIT = Object.freeze({
  a: 0.0245786,
  b: 0.000090537,
  c: 0.983729,
  d: 0.432951,
  e: 0.238081,
});

type Rgb = [number, number, number];

function mulRows(m: Mat3Rows, v: readonly [number, number, number]): Rgb {
  return [
    m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
    m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
    m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
  ];
}

function clamp01(value: number): number {
  return Math.min(Math.max(value, 0), 1);
}

function agxSigmoid(x: number): number {
  let value = 0;
  for (const coefficient of AGX_SIGMOID) value = value * x + coefficient;
  return value;
}

/** AgX, linear in → linear out (CPU mirror of the GLSL `toneCurveAgx`). */
export function toneCurveAgx(rgb: readonly [number, number, number]): Rgb {
  const inset = mulRows(AGX_INSET, rgb);
  const encoded = inset.map((channel) => {
    // log2(0) is -Infinity: the floor keeps it finite, the clamp maps it to 0.
    const ev = Math.min(Math.max(Math.log2(Math.max(channel, 1e-10)), AGX_MIN_EV), AGX_MAX_EV);
    return agxSigmoid((ev - AGX_MIN_EV) / (AGX_MAX_EV - AGX_MIN_EV));
  }) as Rgb;
  return mulRows(AGX_OUTSET, encoded).map((channel) =>
    Math.pow(clamp01(channel), AGX_DISPLAY_GAMMA),
  ) as Rgb;
}

function acesFit(v: number): number {
  const { a, b, c, d, e } = ACES_FIT;
  return (v * (v + a) - b) / (v * (c * v + d) + e);
}

/** ACES (Hill fit), linear in → linear out (CPU mirror of the GLSL `toneCurveAces`). */
export function toneCurveAces(rgb: readonly [number, number, number]): Rgb {
  const fitted = mulRows(ACES_INPUT, rgb).map(acesFit) as Rgb;
  return mulRows(ACES_OUTPUT, fitted).map(clamp01) as Rgb;
}

/** The setting's value as a known curve id (AgX, the default, for anything else). */
export function toneCurveOf(value: number): ToneCurveId {
  if (value === TONE_CURVE.knee || value === TONE_CURVE.aces) return value;
  return TONE_CURVE.agx;
}

/**
 * The resolve's curve, linear in → linear out (CPU mirror of the GLSL
 * `toneCurve`). Negative and non-finite input is black.
 */
export function toneCurveRgb(rgb: readonly [number, number, number], curve: number): Rgb {
  const clean = rgb.map((channel) => (Number.isFinite(channel) ? Math.max(channel, 0) : 0)) as Rgb;
  const id = toneCurveOf(curve);
  if (id === TONE_CURVE.knee) return toneMapRgb(clean);
  if (id === TONE_CURVE.aces) return toneCurveAces(clean);
  return toneCurveAgx(clean);
}

/** The linear gain of an EV offset: 2^ev (1 for a non-finite value). */
export function exposureScale(ev: number): number {
  return Number.isFinite(ev) ? Math.pow(2, ev) : 1;
}

/** A GLSL float literal with the number's full JS precision. */
function glslFloat(value: number): string {
  const text = String(value);
  return /[.eE]/.test(text) ? text : `${text}.0`;
}

function glslRows(name: string, m: Mat3Rows): string {
  return m
    .map((row, index) => `const vec3 ${name}${index} = vec3(${row.map(glslFloat).join(', ')});`)
    .join('\n');
}

/**
 * The resolve shader's curves (`toneCurve(rgb, id)`), generated from the
 * constants above. Only the resolve program (`shaders/post.ts`) includes it,
 * and that program exists only under `HDR_PIPELINE`, so no lit pass compiles
 * it and the Classic programs are untouched.
 */
export const TONE_CURVES_GLSL = `
const float TONE_KNEE = ${glslFloat(TONE_MAP_KNEE)};
const float TONE_WHITE = ${glslFloat(TONE_MAP_WHITE)};
${glslRows('AGX_INSET', AGX_INSET)}
${glslRows('AGX_OUTSET', AGX_OUTSET)}
${glslRows('ACES_INPUT', ACES_INPUT)}
${glslRows('ACES_OUTPUT', ACES_OUTPUT)}
const float AGX_MIN_EV = ${glslFloat(AGX_MIN_EV)};
const float AGX_MAX_EV = ${glslFloat(AGX_MAX_EV)};

// The knee curve, channel-wise (toneMapChannel with the fixed knee and white).
float toneKneeChannel(float value) {
  float v = max(value, 0.0);
  if (v <= TONE_KNEE) return v;
  if (v >= TONE_WHITE) return 1.0;
  float r = 1.0 - TONE_KNEE;
  float span = max(TONE_WHITE - TONE_KNEE, r * 1.0001);
  float c = r * span / (span - r);
  float t = v - TONE_KNEE;
  return TONE_KNEE + r * (t / (t + c)) / (span / (span + c));
}

vec3 toneCurveKnee(vec3 c) {
  return vec3(toneKneeChannel(c.r), toneKneeChannel(c.g), toneKneeChannel(c.b));
}

// Horner form of the AgX default-contrast polynomial.
vec3 agxSigmoid(vec3 x) {
  vec3 v = vec3(${glslFloat(AGX_SIGMOID[0]!)});
${AGX_SIGMOID.slice(1)
  .map((coefficient) => `  v = v * x + ${glslFloat(coefficient)};`)
  .join('\n')}
  return v;
}

vec3 toneCurveAgx(vec3 c) {
  vec3 inset = vec3(dot(AGX_INSET0, c), dot(AGX_INSET1, c), dot(AGX_INSET2, c));
  vec3 ev = clamp(log2(max(inset, vec3(1e-10))), AGX_MIN_EV, AGX_MAX_EV);
  vec3 encoded = agxSigmoid((ev - AGX_MIN_EV) / (AGX_MAX_EV - AGX_MIN_EV));
  vec3 outset = vec3(dot(AGX_OUTSET0, encoded), dot(AGX_OUTSET1, encoded),
                     dot(AGX_OUTSET2, encoded));
  return pow(clamp(outset, 0.0, 1.0), vec3(${glslFloat(AGX_DISPLAY_GAMMA)}));
}

vec3 acesFit(vec3 v) {
  vec3 a = v * (v + ${glslFloat(ACES_FIT.a)}) - ${glslFloat(ACES_FIT.b)};
  vec3 b = v * (${glslFloat(ACES_FIT.c)} * v + ${glslFloat(ACES_FIT.d)}) + ${glslFloat(ACES_FIT.e)};
  return a / b;
}

vec3 toneCurveAces(vec3 c) {
  vec3 fitted = acesFit(vec3(dot(ACES_INPUT0, c), dot(ACES_INPUT1, c), dot(ACES_INPUT2, c)));
  vec3 mapped = vec3(dot(ACES_OUTPUT0, fitted), dot(ACES_OUTPUT1, fitted),
                     dot(ACES_OUTPUT2, fitted));
  return clamp(mapped, 0.0, 1.0);
}

// Linear in, linear out: id ${TONE_CURVE.knee} knee, ${TONE_CURVE.aces} ACES, anything else AgX.
vec3 toneCurve(vec3 c, int id) {
  c = max(c, vec3(0.0));
  if (id == ${TONE_CURVE.knee}) return toneCurveKnee(c);
  if (id == ${TONE_CURVE.aces}) return toneCurveAces(c);
  return toneCurveAgx(c);
}
`;
