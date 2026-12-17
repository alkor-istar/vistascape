/**
 * IEEE 754 half-precision helpers for the HDR final path (`floatFrame.ts`).
 *
 * The float frame is stored as halves (8 bytes per RGBA pixel), the format the
 * GPU renders and reads back, so a 4096² frame fits in 134 MB instead of the
 * 268 MB of float32.
 */

/** The largest finite half (`0x7bff`). */
export const HALF_MAX = 65504;

const scratchFloat = new Float32Array(1);
const scratchBits = new Uint32Array(scratchFloat.buffer);

/**
 * A float → its half bits, rounded to nearest-even. Overflow becomes ±Inf,
 * NaN stays NaN (`0x7e00`), tiny values become subnormals or ±0.
 */
export function floatToHalf(value: number): number {
  scratchFloat[0] = value;
  const bits = scratchBits[0]!;
  const sign = (bits >>> 16) & 0x8000;
  const exponent = (bits >>> 23) & 0xff;
  let mantissa = bits & 0x7fffff;
  if (exponent === 0xff) return sign | (mantissa ? 0x7e00 : 0x7c00);
  // Re-bias from 127 to 15.
  let e = exponent - 127 + 15;
  if (e >= 0x1f) return sign | 0x7c00;
  if (e <= 0) {
    // A subnormal half (or zero): shift the implicit 1 in and round.
    if (e < -10) return sign;
    mantissa |= 0x800000;
    const shift = 14 - e;
    const half = mantissa >>> shift;
    const rest = mantissa & ((1 << shift) - 1);
    const midpoint = 1 << (shift - 1);
    const rounded = rest > midpoint || (rest === midpoint && (half & 1) === 1) ? half + 1 : half;
    return sign | rounded;
  }
  let half = (e << 10) | (mantissa >>> 13);
  const rest = mantissa & 0x1fff;
  if (rest > 0x1000 || (rest === 0x1000 && (half & 1) === 1)) half += 1;
  // A carry into the exponent is the correct next half (up to Inf).
  e = half >>> 10;
  return sign | (e >= 0x1f ? 0x7c00 : half);
}

/** Decode one half to a number (exact). */
export function halfBitsToFloat(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1;
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  if (exponent === 0) return sign * fraction * 2 ** -24;
  if (exponent === 0x1f) return fraction === 0 ? sign * Number.POSITIVE_INFINITY : Number.NaN;
  return sign * (1 + fraction / 1024) * 2 ** (exponent - 15);
}

let radianceTable: Float32Array | null = null;

/**
 * Every half pattern decoded **as radiance**: finite and non-negative. NaN and
 * negative values become 0, +Inf becomes `HALF_MAX`. One 256 KB table makes
 * the decode a lookup and the float path NaN-proof wherever it reads a half.
 */
export function halfRadianceTable(): Float32Array {
  if (radianceTable) return radianceTable;
  const table = new Float32Array(65536);
  for (let bits = 0; bits < 65536; bits += 1) table[bits] = sanitizeRadiance(halfBitsToFloat(bits));
  radianceTable = table;
  return table;
}

/** A radiance value made safe: NaN and negatives → 0, above the half range → `HALF_MAX`. */
export function sanitizeRadiance(value: number): number {
  if (!(value > 0)) return 0;
  return value > HALF_MAX ? HALF_MAX : value;
}

/**
 * Float32 rows (a `readPixels(FLOAT)` of an `RGBA16F` target) → half bits.
 * Every value of a half target is exact as a half, so this is lossless there.
 */
export function floatsToHalves(floats: Float32Array): Uint16Array {
  const out = new Uint16Array(floats.length);
  for (let index = 0; index < floats.length; index += 1) out[index] = floatToHalf(floats[index]!);
  return out;
}
