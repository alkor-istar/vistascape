/**
 * Palette file readers and writers for the Materials panel: GIMP `.gpl`,
 * JASC `.pal`, Adobe `.act` and `.ase`, plain hex lists, an image (median cut
 * to N colours) and the palette section of an imported `.V4S`.
 *
 * Pure parsers over text or bytes: no DOM, no file picker. Every reader
 * returns 8-bit sRGB triples and throws a readable `Error` when the file is
 * not the format it claims.
 */
export type PaletteColour = [number, number, number];

export interface ParsedPalette {
  name: string;
  colours: PaletteColour[];
}

const clampByte = (value: number): number => Math.max(0, Math.min(255, Math.round(value)));

const hex2 = (value: number): string => clampByte(value).toString(16).padStart(2, '0');

/** Upper bound for a palette: a slot table has 256 entries. */
export const MAX_PALETTE_COLOURS = 256;

function limit(colours: PaletteColour[]): PaletteColour[] {
  return colours.slice(0, MAX_PALETTE_COLOURS);
}

// --- text formats -------------------------------------------------------------------

/** GIMP palette: `GIMP Palette`, optional `Name:`, then `R G B  label` lines. */
export function parseGpl(text: string): ParsedPalette {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== 'GIMP Palette') throw new Error('Not a GIMP palette (.gpl) file.');
  let name = 'GIMP palette';
  const colours: PaletteColour[] = [];
  for (const raw of lines.slice(1)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const nameMatch = /^Name:\s*(.*)$/i.exec(line);
    if (nameMatch) {
      name = nameMatch[1]?.trim() || name;
      continue;
    }
    if (/^Columns:/i.test(line)) continue;
    const match = /^(\d{1,3})\s+(\d{1,3})\s+(\d{1,3})(?:\s|$)/.exec(line);
    if (match) colours.push([clampByte(+match[1]!), clampByte(+match[2]!), clampByte(+match[3]!)]);
  }
  return { name, colours: limit(colours) };
}

/** JASC palette: `JASC-PAL`, `0100`, a count, then `R G B` lines. */
export function parseJasc(text: string): ParsedPalette {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  if (lines[0] !== 'JASC-PAL') throw new Error('Not a JASC palette (.pal) file.');
  const count = Number.parseInt(lines[2] ?? '', 10);
  if (!Number.isFinite(count) || count < 0)
    throw new Error('The JASC palette has no colour count.');
  const colours: PaletteColour[] = [];
  for (const line of lines.slice(3, 3 + count)) {
    const parts = line.split(/\s+/).map(Number);
    if (parts.length >= 3 && parts.slice(0, 3).every(Number.isFinite)) {
      colours.push([clampByte(parts[0]!), clampByte(parts[1]!), clampByte(parts[2]!)]);
    }
  }
  return { name: 'JASC palette', colours: limit(colours) };
}

/** Hex colours in free text: `#rrggbb`, `rrggbb` or `#rgb`, separated by space, comma or newline. */
export function parseHexList(text: string): ParsedPalette {
  const colours: PaletteColour[] = [];
  const token = /(?:^|[\s,;])(#?)([0-9a-f]{6}|[0-9a-f]{3})(?=$|[\s,;])/gi;
  let match: RegExpExecArray | null;
  while ((match = token.exec(text)) !== null) {
    const hash = match[1] === '#';
    let digits = match[2]!;
    if (digits.length === 3) {
      // A bare three-digit token is more likely a number than a colour.
      if (!hash) continue;
      digits = digits
        .split('')
        .map((d) => d + d)
        .join('');
    }
    colours.push([
      Number.parseInt(digits.slice(0, 2), 16),
      Number.parseInt(digits.slice(2, 4), 16),
      Number.parseInt(digits.slice(4, 6), 16),
    ]);
  }
  if (colours.length === 0) throw new Error('No hex colours found.');
  return { name: 'Hex list', colours: limit(colours) };
}

// --- binary formats ------------------------------------------------------------------

/** Adobe colour table: 256 RGB triples, optionally followed by a count and a transparent index. */
export function parseAct(bytes: Uint8Array): ParsedPalette {
  if (bytes.length !== 768 && bytes.length !== 772) {
    throw new Error('Not an Adobe colour table (.act): expected 768 or 772 bytes.');
  }
  let count = 256;
  if (bytes.length === 772) {
    count = Math.min(256, (bytes[768]! << 8) | bytes[769]! || 256);
  }
  const colours: PaletteColour[] = [];
  for (let index = 0; index < count; index += 1) {
    colours.push([bytes[index * 3]!, bytes[index * 3 + 1]!, bytes[index * 3 + 2]!]);
  }
  return { name: 'Adobe colour table', colours };
}

/** Adobe Swatch Exchange: RGB, Gray and CMYK swatches (Lab is skipped). */
export function parseAse(bytes: Uint8Array): ParsedPalette {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = String.fromCharCode(...bytes.subarray(0, 4));
  if (bytes.length < 12 || tag !== 'ASEF')
    throw new Error('Not an Adobe Swatch Exchange (.ase) file.');
  const blocks = view.getUint32(8, false);
  let offset = 12;
  let name = 'Swatch exchange';
  const colours: PaletteColour[] = [];
  for (let block = 0; block < blocks && offset + 6 <= bytes.length; block += 1) {
    const type = view.getUint16(offset, false);
    const length = view.getUint32(offset + 2, false);
    const body = offset + 6;
    offset = body + length;
    if (offset > bytes.length) throw new Error('The .ase file is truncated.');
    if (type === 0xc001 && length >= 2) {
      const units = view.getUint16(body, false);
      let title = '';
      for (let unit = 0; unit < units - 1 && body + 2 + unit * 2 + 1 < offset; unit += 1) {
        title += String.fromCharCode(view.getUint16(body + 2 + unit * 2, false));
      }
      if (title !== '' && colours.length === 0) name = title;
    }
    if (type !== 0x0001 || length < 6) continue;
    const units = view.getUint16(body, false);
    let at = body + 2 + units * 2;
    const model = String.fromCharCode(...bytes.subarray(at, at + 4));
    at += 4;
    const channel = (index: number) => view.getFloat32(at + index * 4, false);
    if (model === 'RGB ') {
      colours.push([
        clampByte(channel(0) * 255),
        clampByte(channel(1) * 255),
        clampByte(channel(2) * 255),
      ]);
    } else if (model === 'Gray') {
      const grey = clampByte(channel(0) * 255);
      colours.push([grey, grey, grey]);
    } else if (model === 'CMYK') {
      const k = 1 - channel(3);
      colours.push([
        clampByte((1 - channel(0)) * k * 255),
        clampByte((1 - channel(1)) * k * 255),
        clampByte((1 - channel(2)) * k * 255),
      ]);
    }
  }
  if (colours.length === 0) throw new Error('The .ase file has no RGB, Gray or CMYK swatches.');
  return { name, colours: limit(colours) };
}

/** The palette an imported `.V4S` carries (rows of at least three channel values). */
export function paletteFromV4s(palette: readonly (readonly number[])[]): ParsedPalette {
  const colours = palette
    .filter((row) => row.length >= 3)
    .map((row): PaletteColour => [clampByte(row[0]!), clampByte(row[1]!), clampByte(row[2]!)]);
  if (colours.length === 0) throw new Error('The imported scene has no palette.');
  return { name: 'Imported palette', colours: limit(colours) };
}

// --- images ---------------------------------------------------------------------------

/**
 * Median-cut quantiser: `count` representative colours of an RGBA image,
 * ordered by lightness. Fully transparent pixels are ignored.
 */
export function paletteFromRgba(
  rgba: Uint8Array | Uint8ClampedArray,
  count: number,
): ParsedPalette {
  const target = Math.max(1, Math.min(MAX_PALETTE_COLOURS, Math.floor(count)));
  const total = Math.floor(rgba.length / 4);
  // Sample at most ~65k pixels, evenly, so a large image stays cheap.
  const stride = Math.max(1, Math.floor(total / 65536));
  const pixels: PaletteColour[] = [];
  for (let index = 0; index < total; index += stride) {
    if (rgba[index * 4 + 3]! < 8) continue;
    pixels.push([rgba[index * 4]!, rgba[index * 4 + 1]!, rgba[index * 4 + 2]!]);
  }
  if (pixels.length === 0) throw new Error('The image has no opaque pixels.');
  let boxes: PaletteColour[][] = [pixels];
  while (boxes.length < target) {
    // Split the box with the widest channel range (ties: the larger box).
    let best = -1;
    let bestRange = 0;
    let bestChannel = 0;
    boxes.forEach((box, boxIndex) => {
      if (box.length < 2) return;
      for (let channel = 0; channel < 3; channel += 1) {
        let lo = 255;
        let hi = 0;
        for (const pixel of box) {
          lo = Math.min(lo, pixel[channel]!);
          hi = Math.max(hi, pixel[channel]!);
        }
        const range = (hi - lo) * 1000 + Math.min(box.length, 999);
        if (hi > lo && range > bestRange) {
          bestRange = range;
          best = boxIndex;
          bestChannel = channel;
        }
      }
    });
    if (best < 0) break;
    const box = boxes[best]!;
    box.sort((a, b) => a[bestChannel]! - b[bestChannel]!);
    const middle = box.length >> 1;
    boxes = [
      ...boxes.slice(0, best),
      box.slice(0, middle),
      box.slice(middle),
      ...boxes.slice(best + 1),
    ];
  }
  const colours = boxes.map((box): PaletteColour => {
    let r = 0;
    let g = 0;
    let b = 0;
    for (const pixel of box) {
      r += pixel[0];
      g += pixel[1];
      b += pixel[2];
    }
    return [clampByte(r / box.length), clampByte(g / box.length), clampByte(b / box.length)];
  });
  const lightness = (c: PaletteColour) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  colours.sort((a, b) => lightness(a) - lightness(b));
  return { name: 'Image palette', colours };
}

// --- dispatch and writers ---------------------------------------------------------------

/** File extensions the picker offers (images are decoded by the caller). */
export const PALETTE_ACCEPT = '.gpl,.pal,.act,.ase,.txt,.hex,.png,.jpg,.jpeg,.webp,.bmp';

export const PALETTE_IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'bmp'] as const;

/** True when the file name is an image that needs decoding before `paletteFromRgba`. */
export function isPaletteImage(fileName: string): boolean {
  const extension = fileName.split('.').pop()?.toLowerCase() ?? '';
  return (PALETTE_IMAGE_EXTENSIONS as readonly string[]).includes(extension);
}

/**
 * Parse a non-image palette file by its extension, falling back to its
 * content (a `.pal` may be JASC text; a `.txt` may be GIMP or hex).
 */
export function parsePaletteFile(fileName: string, bytes: Uint8Array): ParsedPalette {
  const extension = fileName.split('.').pop()?.toLowerCase() ?? '';
  const base = fileName.replace(/\.[^.]+$/, '');
  const generic = new Set([
    'GIMP palette',
    'JASC palette',
    'Hex list',
    'Adobe colour table',
    'Swatch exchange',
  ]);
  const named = (palette: ParsedPalette): ParsedPalette => ({
    ...palette,
    name: generic.has(palette.name) && base ? base : palette.name,
  });
  if (extension === 'act') return named(parseAct(bytes));
  if (extension === 'ase' || String.fromCharCode(...bytes.subarray(0, 4)) === 'ASEF') {
    return named(parseAse(bytes));
  }
  const text = new TextDecoder().decode(bytes);
  if (text.startsWith('JASC-PAL')) return named(parseJasc(text));
  if (text.startsWith('GIMP Palette')) return named(parseGpl(text));
  if (extension === 'gpl') return named(parseGpl(text));
  if (extension === 'pal') return named(parseJasc(text));
  return named(parseHexList(text));
}

/** A GIMP palette file. */
export function writeGpl(name: string, colours: readonly (readonly number[])[]): string {
  const lines = ['GIMP Palette', `Name: ${name.replace(/[\r\n]+/g, ' ')}`, 'Columns: 8', '#'];
  colours.forEach((colour, index) => {
    const pad = (value: number | undefined) => String(clampByte(value ?? 0)).padStart(3, ' ');
    lines.push(`${pad(colour[0])} ${pad(colour[1])} ${pad(colour[2])}\tcolour ${index}`);
  });
  return `${lines.join('\n')}\n`;
}

/** One `#rrggbb` per line. */
export function writeHexList(colours: readonly (readonly number[])[]): string {
  return `${colours.map((c) => `#${hex2(c[0] ?? 0)}${hex2(c[1] ?? 0)}${hex2(c[2] ?? 0)}`).join('\n')}\n`;
}
