/**
 * Importing a picture as the cloud density pattern (pending row A6).
 *
 * The renderer's pattern is a 256 × 256 density bitmap: **0 = clear, 255 =
 * dense** (docs/formats/cld.md, [atmosphere.md rule
 * 7.1](../../../../docs/architecture.md)). The faithful `.CLD` loader
 * reads a file's bytes raw (as the renderer's  does, so the bundled
 * PCX samples stay garbled); this is VistaScape's *extra*: a normal picture
 * decoded to RGBA and reduced to that bitmap, so any image can drive the cloud
 * layer.
 *
 * The conversion rule (documented in docs/formats/cld.md §Import image):
 *
 *  - **luminance** — Rec. 601 (`0.299 R + 0.587 G + 0.114 B`), so a grey ramp
 *    reads as a density ramp;
 *  - **alpha over black** — a transparent pixel contributes 0 (clear), the
 *    sensible meaning for a cut-out cloud sprite;
 *  - **cover, not stretch** — a non-square picture is centre-cropped to its
 *    largest centred square first, so shapes keep their proportions and the
 *    pattern is never letterboxed with invented (clear or dense) bands;
 *  - **area-average box filter** — each destination cell is the average of the
 *    source area it covers (both axes are partitioned exactly), so downscaling
 *    keeps detail without aliasing, upscaling repeats source pixels, and a
 *    constant picture gives exactly that constant density.
 *
 * This module is the pure half: RGBA pixels in, the 65 536-byte buffer
 * `scene/cloudPattern.ts::applyCloudPattern` stores, so the result is
 * undoable and saved like a loaded `.CLD`.
 */

/** The pattern's side: 256 × 256 density bytes (docs/formats/cld.md). */
export const CLOUD_DENSITY_SIZE = 256;

/** A decoded image: RGBA8, top-down (the kernels'/browser's decode shape). */
export interface CloudSourceImage {
  width: number;
  height: number;
  /** `width * height * 4` bytes, RGBA order. */
  pixels: Uint8Array;
}

/** One source cell contributing to a destination cell: index and overlap weight. */
interface Tap {
  index: number;
  weight: number;
}

/**
 * The exact overlaps between the destination cells and the source cells along
 * one axis: destination cell `d` covers `[start + d·size/out, start + (d+1)·size/out)`
 * and meets each source cell it intersects by a fractional weight.
 */
function boxTaps(start: number, size: number, out: number): Tap[][] {
  const taps: Tap[][] = [];
  for (let destination = 0; destination < out; destination += 1) {
    const low = start + (destination * size) / out;
    const high = start + ((destination + 1) * size) / out;
    const row: Tap[] = [];
    for (let source = Math.floor(low); source < Math.ceil(high); source += 1) {
      const weight = Math.min(high, source + 1) - Math.max(low, source);
      if (weight > 0) row.push({ index: source, weight });
    }
    taps.push(row);
  }
  return taps;
}

/** One pixel's density: Rec. 601 luminance, composited over black by alpha. */
function pixelDensity(pixels: Uint8Array, offset: number): number {
  const red = pixels[offset] ?? 0;
  const green = pixels[offset + 1] ?? 0;
  const blue = pixels[offset + 2] ?? 0;
  const alpha = pixels[offset + 3] ?? 0;
  return ((0.299 * red + 0.587 * green + 0.114 * blue) * alpha) / 255;
}

/**
 * Convert a decoded picture to the 256 × 256 density buffer the renderer
 * samples (row-major `col + row * 256`). Throws when the pixels are missing or
 * the buffer is shorter than `width * height * 4`.
 */
export function imageToCloudDensity(image: CloudSourceImage): Uint8Array {
  const { width, height, pixels } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`cannot build a cloud pattern from a ${width}×${height} image`);
  }
  if (pixels.length < width * height * 4) {
    throw new Error(
      `the image is ${width}×${height} but has ${pixels.length} bytes ` +
        `(expected ${width * height * 4} RGBA bytes)`,
    );
  }

  // Cover fit: the largest centred square, so the pattern is not stretched.
  const side = Math.min(width, height);
  const left = Math.floor((width - side) / 2);
  const top = Math.floor((height - side) / 2);
  const columns = boxTaps(left, side, CLOUD_DENSITY_SIZE);
  const rows = boxTaps(top, side, CLOUD_DENSITY_SIZE);

  const density = new Uint8Array(CLOUD_DENSITY_SIZE * CLOUD_DENSITY_SIZE);
  for (let row = 0; row < CLOUD_DENSITY_SIZE; row += 1) {
    const rowTaps = rows[row]!;
    for (let column = 0; column < CLOUD_DENSITY_SIZE; column += 1) {
      const columnTaps = columns[column]!;
      let sum = 0;
      let total = 0;
      for (const rowTap of rowTaps) {
        const offset = rowTap.index * width * 4;
        for (const columnTap of columnTaps) {
          const weight = rowTap.weight * columnTap.weight;
          sum += weight * pixelDensity(pixels, offset + columnTap.index * 4);
          total += weight;
        }
      }
      const value = total > 0 ? Math.round(sum / total) : 0;
      density[column + row * CLOUD_DENSITY_SIZE] = Math.min(255, Math.max(0, value));
    }
  }
  return density;
}
