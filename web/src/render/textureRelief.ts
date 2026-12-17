/**
 * Relief layers for the Enhanced material splatting (`MATERIAL_SPLAT`).
 *
 * A relief layer is one RGBA8 image at a ground map's own size:
 *
 *  - RGB: the tangent-space normal, `n·0.5 + 0.5`, with `x` along the image
 *    columns (u) and `y` along the rows (v), at the fixed slope scale
 *    {@link RELIEF_SLOPE_SCALE}; the shader rescales `xy` by the scene's
 *    normal strength (`material_rules`);
 *  - A: the height proxy, 0..255, which the splat's height blending reads.
 *
 * The layers are uploaded as extra layers of the same size-class texture
 * arrays as the maps themselves (`gpu/textures.ts`), so they cost no texture
 * unit (the terrain fragment uses all 16).
 *
 * The height comes from the bundled map's relief file when the manifest lists
 * one (`scripts/optimize-textures.py --normals`: the luminance of the
 * full-resolution source art at half the map's resolution), upsampled here
 * with wrap-around bilinear filtering; any other map (an embedded or picked
 * texture) derives the same proxy from its own pixels
 * ({@link heightFromAlbedo}, the script's recipe at the map's resolution).
 */

/** Luminance weights of the height proxy (ITU-R BT.601, PIL's `convert("L")`). */
const LUMA = [0.299, 0.587, 0.114] as const;
/** Share of the histogram clipped at each end before the stretch (PIL `autocontrast(cutoff=1)`). */
export const RELIEF_CUTOFF = 0.01;
/**
 * Slope encoded for a full-range height step across 1/64 of the map: the
 * normal's `xy` is `-∇H · width / 64` with `H` in 0..1, before normalising.
 */
export const RELIEF_SLOPE_SCALE = 64;

/** A height field, 0..1, row-major, top-down. */
export interface HeightField {
  width: number;
  height: number;
  data: Float32Array;
}

/** Wrapped index. */
function wrap(value: number, size: number): number {
  const r = value % size;
  return r < 0 ? r + size : r;
}

/**
 * The height proxy of an RGBA image: luminance, a 3×3 binomial blur with
 * wrap-around (the maps tile), then a stretch that clips {@link RELIEF_CUTOFF}
 * of the histogram at each end.
 */
export function heightFromAlbedo(pixels: Uint8Array, width: number, height: number): HeightField {
  const count = width * height;
  const luma = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    luma[i] =
      pixels[i * 4]! * LUMA[0] + pixels[i * 4 + 1]! * LUMA[1] + pixels[i * 4 + 2]! * LUMA[2];
  }
  const tmp = new Float32Array(count);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      tmp[y * width + x] =
        0.25 * luma[y * width + wrap(x - 1, width)]! +
        0.5 * luma[y * width + x]! +
        0.25 * luma[y * width + wrap(x + 1, width)]!;
    }
  }
  const blurred = new Float32Array(count);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      blurred[y * width + x] =
        0.25 * tmp[wrap(y - 1, height) * width + x]! +
        0.5 * tmp[y * width + x]! +
        0.25 * tmp[wrap(y + 1, height) * width + x]!;
    }
  }
  return { width, height, data: stretch(blurred) };
}

/** Clip `RELIEF_CUTOFF` at each end of the 0..255 values and map the rest to 0..1. */
function stretch(values: Float32Array): Float32Array {
  const sorted = Float32Array.from(values).sort();
  const n = sorted.length;
  const lo = sorted[Math.min(n - 1, Math.floor(n * RELIEF_CUTOFF))] ?? 0;
  const hi = sorted[Math.max(0, Math.ceil(n * (1 - RELIEF_CUTOFF)) - 1)] ?? 0;
  const out = new Float32Array(n);
  if (hi - lo < 1e-3) {
    out.fill(0.5);
    return out;
  }
  for (let i = 0; i < n; i += 1) out[i] = Math.min(1, Math.max(0, (values[i]! - lo) / (hi - lo)));
  return out;
}

/**
 * A decoded relief file (grayscale stored as RGB) resampled to `width`×`height`
 * with wrap-around bilinear filtering, texel centres aligned.
 */
export function heightFromReliefImage(
  pixels: Uint8Array,
  sourceWidth: number,
  sourceHeight: number,
  width: number,
  height: number,
): HeightField {
  const data = new Float32Array(width * height);
  const at = (x: number, y: number): number =>
    pixels[(wrap(y, sourceHeight) * sourceWidth + wrap(x, sourceWidth)) * 4]! / 255;
  for (let y = 0; y < height; y += 1) {
    const sy = ((y + 0.5) * sourceHeight) / height - 0.5;
    const y0 = Math.floor(sy);
    const fy = sy - y0;
    for (let x = 0; x < width; x += 1) {
      const sx = ((x + 0.5) * sourceWidth) / width - 0.5;
      const x0 = Math.floor(sx);
      const fx = sx - x0;
      const top = at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx;
      const bottom = at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx;
      data[y * width + x] = top * (1 - fy) + bottom * fy;
    }
  }
  return { width, height, data };
}

/** The RGBA8 relief layer of a height field (module comment). */
export function reliefLayer(field: HeightField): Uint8Array {
  const { width, height, data } = field;
  const out = new Uint8Array(width * height * 4);
  const scale = width / RELIEF_SLOPE_SCALE;
  for (let y = 0; y < height; y += 1) {
    const up = wrap(y - 1, height) * width;
    const down = wrap(y + 1, height) * width;
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      const du =
        (data[y * width + wrap(x + 1, width)]! - data[y * width + wrap(x - 1, width)]!) / 2;
      const dv = (data[down + x]! - data[up + x]!) / 2;
      let nx = -du * scale;
      let ny = -dv * scale;
      let nz = 1;
      const len = Math.hypot(nx, ny, nz);
      nx /= len;
      ny /= len;
      nz /= len;
      out[i * 4] = Math.round(nx * 127.5 + 127.5);
      out[i * 4 + 1] = Math.round(ny * 127.5 + 127.5);
      out[i * 4 + 2] = Math.round(nz * 127.5 + 127.5);
      out[i * 4 + 3] = Math.round(data[i]! * 255);
    }
  }
  return out;
}

/** Decode one relief texel back to (normal, height): the shader's `reliefDecode`. */
export function decodeRelief(
  r: number,
  g: number,
  b: number,
  a: number,
): { normal: [number, number, number]; height: number } {
  return {
    normal: [(r / 255) * 2 - 1, (g / 255) * 2 - 1, (b / 255) * 2 - 1],
    height: a / 255,
  };
}
