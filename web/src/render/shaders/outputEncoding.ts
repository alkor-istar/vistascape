/**
 * What a pass writes to the colour target (`HDR_PIPELINE`).
 *
 * Without the flag every pass writes the display-referred colour it always
 * has (0..1, clamped, the Enhanced knee curve under `TONE_MAPPING`), and the
 * helpers below compile to nothing: `LIT_FLOOR(x)` is `floor(x)` and no other
 * name exists, so Classic and the flag-off Enhanced programs are unchanged.
 *
 * With the flag the frame is drawn into an `RGBA16F` target and resolved once
 * (`render/post.ts`): EV exposure, tone curve, sRGB OETF, dither. So:
 *
 * - **lit passes** (terrain, trees, houses) decode the material from sRGB to
 *   linear (`decodeAlbedo`), light it without the Classic integer floors
 *   (`LIT_FLOOR`), and write `hdrRadiance(v)`: linear, unclamped above 1,
 *   finite and non-negative;
 * - **display passes** (sky dome, horizon, clouds, stars, discs, the
 *   background image) keep computing their display colour and write
 *   `srgbToLinear(colour)`, so the resolve's OETF gives the colour back
 *   (before the curve and the exposure).
 *
 * The haze colour (`uHazeColour.rgb`, mixed into lit colour) is decoded on the
 * CPU when the frame uploads its uniforms (`decodeColour255`).
 */

/** Largest radiance a pass writes: just under the half-float maximum (65504). */
export const HDR_RADIANCE_MAX = 60000;

/** The sRGB EOTF (IEC 61966-2-1): an encoded 0..1 value to linear 0..1. */
export function srgbToLinear(value: number): number {
  const v = Math.min(Math.max(value, 0), 1);
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

/** The sRGB OETF: linear 0..1 to the encoded value (clamped to 0..1). */
export function linearToSrgb(value: number): number {
  const v = Math.min(Math.max(value, 0), 1);
  return v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
}

/** Decode a 0..255 display colour to linear, still on the 0..255 scale. */
export function decodeColour255(rgb: readonly [number, number, number]): [number, number, number] {
  return [
    srgbToLinear(rgb[0] / 255) * 255,
    srgbToLinear(rgb[1] / 255) * 255,
    srgbToLinear(rgb[2] / 255) * 255,
  ];
}

/**
 * The sRGB transfer functions in GLSL, unguarded (the resolve shader needs
 * the OETF; the lit passes get the EOTF through `OUTPUT_ENCODING_GLSL`).
 */
export const SRGB_GLSL = `
vec3 srgbToLinear(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  vec3 low = c / 12.92;
  vec3 high = pow((c + 0.055) / 1.055, vec3(2.4));
  return mix(low, high, step(vec3(0.04045), c));
}

vec3 linearToSrgb(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  vec3 low = c * 12.92;
  vec3 high = 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055;
  return mix(low, high, step(vec3(0.0031308), c));
}
`;

/**
 * Insert once per fragment shader, after `PER_FRAME_GLSL`. Everything except
 * the `LIT_FLOOR` macro sits behind `#if HDR_PIPELINE`.
 */
export const OUTPUT_ENCODING_GLSL = `
#if HDR_PIPELINE
${SRGB_GLSL}
const float HDR_RADIANCE_MAX = ${HDR_RADIANCE_MAX.toFixed(1)};

// The material colour (0..1, sRGB-encoded slot or texel) in linear light.
vec3 decodeAlbedo(vec3 c) {
  return srgbToLinear(c);
}

// Linear radiance for the HDR target: no curve, no clamp at 1; NaN and
// negative values become black and the top stays inside half-float range.
vec3 hdrRadiance(vec3 c) {
  c = vec3(isnan(c.r) ? 0.0 : c.r, isnan(c.g) ? 0.0 : c.g, isnan(c.b) ? 0.0 : c.b);
  return clamp(c, 0.0, HDR_RADIANCE_MAX);
}

// The Classic evaluator quantises every term to whole 0..255 levels; linear
// light keeps the fraction (a floor would band the dark end).
#define LIT_FLOOR(x) (x)
#else
#define LIT_FLOOR(x) floor(x)
#endif
`;
