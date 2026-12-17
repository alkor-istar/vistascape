/**
 * Colour-space maths for the material editor: sRGB, linear light, HSV and
 * OKLab/OKLCH, a gamut test and chroma-reduction clipping, plus the gradient
 * helper. Pure functions only.
 *
 * Slot colours are stored as 8-bit sRGB, so every public function that returns
 * a stored colour rounds to that. Relative edits must be computed from a
 * snapshot taken when a drag starts (never from the already-rounded result), or
 * repeated edits drift.
 */
import type { SlotWrite } from '@/screens/colours/slotActions';

export type Rgb8 = [number, number, number];
export type Hsv = [number, number, number];
export interface Oklch {
  /** Lightness 0..1. */
  l: number;
  /** Chroma, about 0..0.4 for sRGB. */
  c: number;
  /** Hue in degrees, 0..360. */
  h: number;
}

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));
const clampByte = (value: number): number => Math.min(255, Math.max(0, Math.round(value)));

/** sRGB transfer, 0..1 encoded to 0..1 linear. */
export function srgbToLinear(value: number): number {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

/** Inverse sRGB transfer, 0..1 linear to 0..1 encoded. */
export function linearToSrgb(value: number): number {
  return value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055;
}

// --- hex ---------------------------------------------------------------------

export function rgbToHex(rgb: readonly number[]): string {
  const part = (value: number | undefined) =>
    clampByte(value ?? 0)
      .toString(16)
      .padStart(2, '0');
  return `#${part(rgb[0])}${part(rgb[1])}${part(rgb[2])}`;
}

/** `#rgb`, `rgb`, `#rrggbb` or `rrggbb`; null when it is not a colour. */
export function parseHex(text: string): Rgb8 | null {
  let body = text.trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(body)) {
    body = body
      .split('')
      .map((digit) => digit + digit)
      .join('');
  }
  if (!/^[0-9a-f]{6}$/i.test(body)) return null;
  return [
    Number.parseInt(body.slice(0, 2), 16),
    Number.parseInt(body.slice(2, 4), 16),
    Number.parseInt(body.slice(4, 6), 16),
  ];
}

// --- HSV ---------------------------------------------------------------------

/** Hue 0..360, saturation and value 0..1. */
export function rgbToHsv(rgb: readonly number[]): Hsv {
  const r = (rgb[0] ?? 0) / 255;
  const g = (rgb[1] ?? 0) / 255;
  const b = (rgb[2] ?? 0) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  let hue = 0;
  if (delta > 0) {
    if (max === r) hue = ((g - b) / delta) % 6;
    else if (max === g) hue = (b - r) / delta + 2;
    else hue = (r - g) / delta + 4;
    hue *= 60;
    if (hue < 0) hue += 360;
  }
  return [hue, max === 0 ? 0 : delta / max, max];
}

export function hsvToRgb(hsv: readonly number[]): Rgb8 {
  const hue = (((hsv[0] ?? 0) % 360) + 360) % 360;
  const s = clamp01(hsv[1] ?? 0);
  const v = clamp01(hsv[2] ?? 0);
  const chroma = v * s;
  const x = chroma * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = v - chroma;
  const sectors: Rgb8[] = [
    [chroma, x, 0],
    [x, chroma, 0],
    [0, chroma, x],
    [0, x, chroma],
    [x, 0, chroma],
    [chroma, 0, x],
  ];
  const [r, g, b] = sectors[Math.min(5, Math.floor(hue / 60))]!;
  return [clampByte((r + m) * 255), clampByte((g + m) * 255), clampByte((b + m) * 255)];
}

// --- OKLab / OKLCH -------------------------------------------------------------

/** Linear sRGB (0..1, unclamped) to OKLab. */
function linearToOklab(r: number, g: number, b: number): [number, number, number] {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/** OKLab to linear sRGB (0..1, unclamped). */
function oklabToLinear(L: number, a: number, b: number): [number, number, number] {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

export function rgbToOklch(rgb: readonly number[]): Oklch {
  const [L, a, b] = linearToOklab(
    srgbToLinear((rgb[0] ?? 0) / 255),
    srgbToLinear((rgb[1] ?? 0) / 255),
    srgbToLinear((rgb[2] ?? 0) / 255),
  );
  const c = Math.hypot(a, b);
  // A neutral colour has no meaningful hue; report 0 rather than numeric noise.
  const h = c < 1e-4 ? 0 : ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
  return { l: L, c: c < 1e-4 ? 0 : c, h };
}

/** Linear sRGB of an OKLCH colour, unclamped (negative or above 1 outside the gamut). */
export function oklchToLinear(lch: Oklch): [number, number, number] {
  const radians = (lch.h * Math.PI) / 180;
  return oklabToLinear(lch.l, lch.c * Math.cos(radians), lch.c * Math.sin(radians));
}

const GAMUT_EPSILON = 1e-4;

/** True when the colour is inside the sRGB gamut. */
export function oklchInGamut(lch: Oklch): boolean {
  return oklchToLinear(lch).every((value) => value >= -GAMUT_EPSILON && value <= 1 + GAMUT_EPSILON);
}

function linearToRgb8(linear: readonly number[]): Rgb8 {
  return [
    clampByte(linearToSrgb(clamp01(linear[0] ?? 0)) * 255),
    clampByte(linearToSrgb(clamp01(linear[1] ?? 0)) * 255),
    clampByte(linearToSrgb(clamp01(linear[2] ?? 0)) * 255),
  ];
}

/**
 * OKLCH to stored 8-bit sRGB. An out-of-gamut colour keeps its lightness and
 * hue and loses chroma (bisection), so the result is the nearest in-gamut
 * colour of the same look rather than a hue-shifted channel clip.
 */
export function oklchToRgb8(lch: Oklch): { rgb: Rgb8; clipped: boolean } {
  const l = clamp01(lch.l);
  const probe = { l, c: Math.max(0, lch.c), h: lch.h };
  if (oklchInGamut(probe)) return { rgb: linearToRgb8(oklchToLinear(probe)), clipped: false };
  let lo = 0;
  let hi = probe.c;
  for (let step = 0; step < 24; step += 1) {
    const mid = (lo + hi) / 2;
    if (oklchInGamut({ ...probe, c: mid })) lo = mid;
    else hi = mid;
  }
  return { rgb: linearToRgb8(oklchToLinear({ ...probe, c: lo })), clipped: true };
}

// --- gradients -----------------------------------------------------------------

export type GradientSpace = 'oklch' | 'rgb';

export interface GradientStop {
  /** Position along the run, 0..1. */
  t: number;
  rgb: readonly [number, number, number];
}

/** The colour of the stops at `t`, interpolated in `space`. */
export function gradientAt(stops: readonly GradientStop[], t: number, space: GradientSpace): Rgb8 {
  const sorted = [...stops].sort((a, b) => a.t - b.t);
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  if (!first || !last) return [0, 0, 0];
  if (t <= first.t) return [first.rgb[0], first.rgb[1], first.rgb[2]];
  if (t >= last.t) return [last.rgb[0], last.rgb[1], last.rgb[2]];
  let index = 1;
  while (index < sorted.length - 1 && sorted[index]!.t < t) index += 1;
  const from = sorted[index - 1]!;
  const to = sorted[index]!;
  const span = to.t - from.t;
  const f = span <= 0 ? 0 : (t - from.t) / span;
  if (space === 'rgb') {
    return [
      clampByte(from.rgb[0] + (to.rgb[0] - from.rgb[0]) * f),
      clampByte(from.rgb[1] + (to.rgb[1] - from.rgb[1]) * f),
      clampByte(from.rgb[2] + (to.rgb[2] - from.rgb[2]) * f),
    ];
  }
  const a = rgbToOklch(from.rgb);
  const b = rgbToOklch(to.rgb);
  // A neutral end has no hue: borrow the other end's so a grey-to-colour ramp
  // does not sweep through the colour wheel.
  const ha = a.c === 0 ? b.h : a.h;
  const hb = b.c === 0 ? a.h : b.h;
  let delta = hb - ha;
  if (delta > 180) delta -= 360;
  if (delta < -180) delta += 360;
  return oklchToRgb8({
    l: a.l + (b.l - a.l) * f,
    c: a.c + (b.c - a.c) * f,
    h: (((ha + delta * f) % 360) + 360) % 360,
  }).rgb;
}

/**
 * The writes of a gradient over `slots` (in the order given): slot `i` of `n`
 * takes the gradient at `i / (n - 1)`. Both ends are written too; the caller
 * drops locked slots. This is the new Gradient action, not the bit-exact legacy
 * Spread (`slotActions.ts`).
 */
export function gradientWrites(
  slots: readonly number[],
  stops: readonly GradientStop[],
  space: GradientSpace,
): SlotWrite[] {
  const count = slots.length;
  return slots.map((slot, index) => ({
    slot,
    rgb: gradientAt(stops, count <= 1 ? 0 : index / (count - 1), space),
  }));
}
