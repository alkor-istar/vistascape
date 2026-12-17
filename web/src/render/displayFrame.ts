/**
 * The display-referred image of a {@link FloatFrame} on the CPU, for the
 * 16-bit PNG export (R3c).
 *
 * It repeats the resolve shader's order (`shaders/post.ts`) on the stored
 * halves: exposure (`2^EV`), the bloom mix (when the frame carries its
 * pyramid), the tone curve, the sRGB OETF, then rounding to 16 bits. The
 * curves and the OETF are the CPU mirrors the shader is tested against
 * (`toneCurveRgb`, `linearToSrgb`), so the result matches the 8-bit render
 * before its 8-bit rounding and dither. The pixel dither and the foreground
 * overlay are not part of the float frame and are not applied.
 */
import { sampleBilinear } from './bloom';
import type { FloatFrame } from './floatFrame';
import { halfRadianceTable, sanitizeRadiance } from './half';
import { linearToSrgb } from './shaders/outputEncoding';
import { toneCurveRgb } from './shaders/toneMap';

/** Fill `out` (3 · width values, 0..65535) with the display row `y` (top-down). */
export function displayRow16(frame: FloatFrame, y: number, out: Uint16Array): void {
  const table = halfRadianceTable();
  const { width, height, rgba, exposure, curve, bloom } = frame;
  const scale = Number.isFinite(exposure) ? exposure : 1;
  const sample = new Float32Array(3);
  const v = bloom ? (height - 1 - y + 0.5) * bloom.scale[1] : 0;
  const rgb: [number, number, number] = [0, 0, 0];
  for (let x = 0; x < width; x += 1) {
    const i = (y * width + x) * 4;
    let r = table[rgba[i]!]! * scale;
    let g = table[rgba[i + 1]!]! * scale;
    let b = table[rgba[i + 2]!]! * scale;
    if (bloom) {
      sampleBilinear(bloom.image, (x + 0.5) * bloom.scale[0], v, sample);
      const mix = bloom.intensity;
      r = r * (1 - mix) + sanitizeRadiance(sample[0]!) * mix;
      g = g * (1 - mix) + sanitizeRadiance(sample[1]!) * mix;
      b = b * (1 - mix) + sanitizeRadiance(sample[2]!) * mix;
    }
    rgb[0] = r;
    rgb[1] = g;
    rgb[2] = b;
    const mapped = toneCurveRgb(rgb, curve);
    out[x * 3] = Math.round(linearToSrgb(mapped[0]) * 65535);
    out[x * 3 + 1] = Math.round(linearToSrgb(mapped[1]) * 65535);
    out[x * 3 + 2] = Math.round(linearToSrgb(mapped[2]) * 65535);
  }
}
