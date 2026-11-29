/**
 * The CPU half of the lighting model (docs/architecture.md rules 1, 3, 5,
 * 6): the sun vector, the contrast split of the sun/ambient colours, the
 * reference shade and the exposure gain, and the lit haze colour.
 *
 * These are the renderer's integer routines (, ,
 * ,  tail, ), ported to TypeScript because the
 * shader only needs their results: the per-fragment evaluator does the
 * per-pixel part, while the coefficients are constant for a frame.
 */

export type Rgb = [number, number, number];

/** : RGB → HSV, all channels 0..255, integer. */
export function rgbToHsv(r: number, g: number, b: number): Rgb {
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const s = mx === 0 ? 0 : Math.trunc(((mx - mn) * 256) / mx);
  let h = 0;
  if (s !== 0) {
    const d = mx - mn;
    if (r === mx) h = Math.trunc(((g - b) * 256) / d);
    else if (g === mx) h = Math.trunc(((b - r) * 256) / d) + 0x200;
    else h = Math.trunc(((r - g) * 256) / d) + 0x400;
    h = Math.trunc(h / 6);
    if (h < 0) h += 0x100;
  }
  return [Math.min(255, Math.max(0, h)), Math.min(255, Math.max(0, s)), mx];
}

/** : HSV → RGB, all channels 0..255, integer. */
export function hsvToRgb(h: number, s: number, v: number): Rgb {
  if (s === 0) return [v, v, v];
  if (h > 0xfe) h = 0;
  const p = Math.floor((v * (0x100 - s)) / 0x100);
  const q = Math.floor((v * (0x100 - ((s * ((h % 0x2b) * 6)) >> 8))) / 0x100);
  let t = Math.floor((s * ((h % 0x2b) * -6 + 0x100)) / 0x100);
  t = Math.floor((v * (0x100 - t)) / 0x100);
  const table: Rgb[] = [
    [v, t, p],
    [q, v, p],
    [p, v, t],
    [p, q, v],
    [t, p, v],
    [v, p, q],
  ];
  return table[Math.floor(h / 0x2b)] ?? [v, v, v];
}

/**
 * : the sun and ambient colours are normalised to HSV value 255
 * (only hue and saturation survive), then contrast splits the energy between
 * them with `k = (contrast/255)^(1/4)`.
 */
export function lightCoefficients(
  sunRgb: Rgb,
  ambientRgb: Rgb,
  contrast: number,
): { sun: Rgb; ambient: Rgb } {
  const normalise = (c: Rgb): Rgb => {
    const [h, s] = rgbToHsv(c[0], c[1], c[2]);
    return hsvToRgb(h, s, 255);
  };
  const k = Math.sqrt(Math.sqrt(Math.max(0, contrast) / 255));
  const sun = normalise(sunRgb);
  const ambient = normalise(ambientRgb);
  return {
    sun: [Math.trunc(sun[0] * k), Math.trunc(sun[1] * k), Math.trunc(sun[2] * k)],
    ambient: [
      Math.trunc(ambient[0] * (1 - k)),
      Math.trunc(ambient[1] * (1 - k)),
      Math.trunc(ambient[2] * (1 - k)),
    ],
  };
}

/** : the shade of a flat horizontal plane (the auto-exposure `ref`). */
export function referenceShade(
  declination: number,
  contrast: number,
  exaggeration: boolean,
): number {
  if (contrast === 0) return 255;
  const value = exaggeration
    ? Math.trunc((256 * declination) / 90)
    : Math.trunc(Math.max(Math.sin((declination * Math.PI) / 180), 0) * 256);
  return Math.min(255, Math.max(0, value));
}

/** : `base - 128 + 2·exposure`, `base` 48 or `(255-ref)/3 + 48`. */
export function exposureGain(exposure: number, auto: boolean, reference: number): number {
  const base = auto ? Math.floor((255 - reference) / 3) + 0x30 : 0x30;
  return base - 0x80 + exposure * 2;
}

/** The haze colour lit like a material at shade 256 (docs/architecture.md rule 6). */
export function hazeLit(haze: Rgb, sun: Rgb, ambient: Rgb): Rgb {
  return [
    ((haze[0] * sun[0]) >> 8) + ((haze[0] * ambient[0]) >> 8),
    ((haze[1] * sun[1]) >> 8) + ((haze[1] * ambient[1]) >> 8),
    ((haze[2] * sun[2]) >> 8) + ((haze[2] * ambient[2]) >> 8),
  ];
}

/** The unit vector toward the sun; x east, y north, z up. */
export function sunVector(azimuth: number, declination: number): Rgb {
  const a = (azimuth * Math.PI) / 180;
  const d = (declination * Math.PI) / 180;
  return [-Math.cos(d) * Math.sin(a), Math.cos(d) * Math.cos(a), Math.sin(d)];
}
