/**
 * Lossless 24-bit image writers (F1): Windows BMP and Targa.
 *
 * VistaScape renders true-colour RGBA, so both writers take the renderer's
 * top-down RGBA rows and produce the renderer's 24-bit files (no alpha, no
 * palette). They are pure functions — no canvas, no DOM — so the encoders are
 * unit-tested without a browser.
 *
 * Layout notes:
 *
 *  - **BMP** — an uncompressed `BI_RGB` 24-bit DIB (14-byte file header +
 *    40-byte `BITMAPINFOHEADER`). Rows are bottom-up and padded to a 4-byte
 *    boundary; pixels are BGR.
 *  - **Targa** — type 2 (uncompressed) or type 10 (run-length encoded) true
 *    colour, 24 bpp, descriptor 0 (bottom-left origin, no alpha bits). The
 *    expected TGA header builder writes exactly these fields,
 *    and its writers store the grid's first row as the image's bottom row, so
 *    the top-down RGBA input is written bottom row first.
 *
 * The renderer's `targa_rle` scene field decides type 10 vs type 2: it is
 * sticky, asked only on Shift+Save Targa, and scripted/series saves follow it
 * ([q5 evidence](../../../the test notes)).
 */

/** A picture as the renderer hands it over: top-down RGBA8. */
export interface RgbaImage {
  width: number;
  height: number;
  /** `width * height * 4` bytes; row 0 is the top row. */
  rgba: Uint8Array;
}

/** True when `image` has exactly the bytes its dimensions promise. */
export function isRgbaImage(image: RgbaImage | null | undefined): image is RgbaImage {
  if (!image) return false;
  return (
    Number.isInteger(image.width) &&
    Number.isInteger(image.height) &&
    image.width > 0 &&
    image.height > 0 &&
    image.rgba.length === image.width * image.height * 4
  );
}

/** Read one top-down RGBA pixel as its BGR triplet. */
function bgr(image: RgbaImage, row: number, col: number): [number, number, number] {
  const offset = (row * image.width + col) * 4;
  return [image.rgba[offset + 2]!, image.rgba[offset + 1]!, image.rgba[offset]!];
}

/** Bytes per BMP row: 3 per pixel, padded to a multiple of 4. */
export function bmpRowBytes(width: number): number {
  return ((width * 3 + 3) & ~3) >>> 0;
}

/**
 * Encode a top-down RGBA image as a 24-bit BMP.
 *
 * The DIB height is positive, which means bottom-up rows: the image's last
 * row is written first. Alpha is ignored, as in the renderer's 24-bit writer.
 */
export function encodeBmp24(image: RgbaImage): Uint8Array {
  if (!isRgbaImage(image)) {
    throw new Error('BMP: the image is not width × height × 4 RGBA bytes');
  }
  const rowBytes = bmpRowBytes(image.width);
  const imageSize = rowBytes * image.height;
  const fileSize = 14 + 40 + imageSize;
  const bytes = new Uint8Array(fileSize);
  const view = new DataView(bytes.buffer);

  // BITMAPFILEHEADER.
  bytes[0] = 0x42; // 'B'
  bytes[1] = 0x4d; // 'M'
  view.setUint32(2, fileSize, true);
  view.setUint16(6, 0, true); // reserved
  view.setUint16(8, 0, true); // reserved
  view.setUint32(10, 14 + 40, true); // pixel data offset

  // BITMAPINFOHEADER.
  view.setUint32(14, 40, true); // header size
  view.setInt32(18, image.width, true);
  view.setInt32(22, image.height, true); // positive = bottom-up
  view.setUint16(26, 1, true); // planes
  view.setUint16(28, 24, true); // bits per pixel
  view.setUint32(30, 0, true); // BI_RGB, no compression
  view.setUint32(34, imageSize, true);
  view.setInt32(38, 2835, true); // 72 dpi, x
  view.setInt32(42, 2835, true); // 72 dpi, y
  view.setUint32(46, 0, true); // colours used
  view.setUint32(50, 0, true); // important colours

  let offset = 54;
  for (let outRow = 0; outRow < image.height; outRow += 1) {
    const srcRow = image.height - 1 - outRow;
    for (let col = 0; col < image.width; col += 1) {
      const [b, g, r] = bgr(image, srcRow, col);
      bytes[offset] = b;
      bytes[offset + 1] = g;
      bytes[offset + 2] = r;
      offset += 3;
    }
    offset += rowBytes - image.width * 3; // zero padding
  }
  return bytes;
}

/** True when two BGR triplets are identical. */
function samePixel(a: Uint8Array, b: Uint8Array, aAt: number, bAt: number): boolean {
  return a[aAt] === b[bAt] && a[aAt + 1] === b[bAt + 1] && a[aAt + 2] === b[bAt + 2];
}

/**
 * Run-length encode one row of BGR pixels (the renderer's RLE is row-based:
 *  is called once per row). Packets hold at most 128 pixels.
 *
 * Raw packet: header `n − 1` followed by `n` BGR pixels. Run packet: header
 * `0x80 | (n − 1)` followed by one BGR pixel.
 *
 * Encodes into `out` (room for the 4-bytes-per-pixel worst case) and returns
 * the number of bytes written.
 */
function encodeRleRow(row: Uint8Array, pixels: number, out: Uint8Array): number {
  let index = 0;
  let at = 0;
  while (index < pixels) {
    const start = index * 3;
    let run = 1;
    while (run < 128 && index + run < pixels && samePixel(row, row, start, (index + run) * 3)) {
      run += 1;
    }
    if (run >= 2) {
      out[at++] = 0x80 | (run - 1);
      out[at++] = row[start]!;
      out[at++] = row[start + 1]!;
      out[at++] = row[start + 2]!;
      index += run;
    } else {
      // A raw packet ends where a run of two or more begins (or at 128).
      const first = index;
      index += 1;
      while (
        index < pixels &&
        index - first < 128 &&
        !(index + 1 < pixels && samePixel(row, row, index * 3, (index + 1) * 3))
      ) {
        index += 1;
      }
      out[at++] = index - first - 1;
      for (let cursor = first * 3; cursor < index * 3; cursor += 1) out[at++] = row[cursor]!;
    }
  }
  return at;
}

export interface TargaOptions {
  /** Type 10 RLE vs type 2 uncompressed (the scene's `targa_rle`). */
  rle?: boolean;
}

/**
 * Encode a top-down RGBA image as a 24-bit Targa.
 *
 * Descriptor 0 puts the origin at the bottom left, so rows are stored bottom
 * first; the image is stored in BGR, as TGA expects. The output buffer is
 * sized for RLE's worst case (4 bytes per pixel: a one-pixel raw packet), so a
 * large final render never needs a per-pixel number array.
 */
export function encodeTga24(image: RgbaImage, options: TargaOptions = {}): Uint8Array {
  if (!isRgbaImage(image)) {
    throw new Error('TGA: the image is not width × height × 4 RGBA bytes');
  }
  const rle = options.rle === true;
  const headerLength = 18;
  // 4 bytes per pixel is RLE's worst case (every pixel as a 1-pixel raw
  // packet); uncompressed needs 3.
  const bodyCapacity = image.width * image.height * (rle ? 4 : 3);
  const out = new Uint8Array(headerLength + bodyCapacity);
  out[2] = rle ? 10 : 2; // true-colour, RLE / uncompressed
  out[12] = image.width & 0xff;
  out[13] = (image.width >> 8) & 0xff;
  out[14] = image.height & 0xff;
  out[15] = (image.height >> 8) & 0xff;
  out[16] = 24; // bits per pixel
  out[17] = 0; // bottom-left origin, no alpha bits

  const rowBytes = image.width * 3;
  const row = new Uint8Array(rowBytes);
  const rleRow = rle ? new Uint8Array(image.width * 4) : null;
  let at = headerLength;
  for (let outRow = 0; outRow < image.height; outRow += 1) {
    const srcRow = image.height - 1 - outRow;
    for (let col = 0; col < image.width; col += 1) {
      const [b, g, r] = bgr(image, srcRow, col);
      row[col * 3] = b;
      row[col * 3 + 1] = g;
      row[col * 3 + 2] = r;
    }
    if (rleRow) {
      const written = encodeRleRow(row, image.width, rleRow);
      out.set(rleRow.subarray(0, written), at);
      at += written;
    } else {
      out.set(row, at);
      at += rowBytes;
    }
  }
  return out.slice(0, at);
}
