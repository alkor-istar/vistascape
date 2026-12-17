// @vitest-environment node
import { describe, expect, it } from 'vitest';

import {
  isPaletteImage,
  paletteFromRgba,
  paletteFromV4s,
  parseAct,
  parseAse,
  parseGpl,
  parseHexList,
  parseJasc,
  parsePaletteFile,
  writeGpl,
  writeHexList,
} from '@/io/paletteFiles';

const encode = (text: string) => new TextEncoder().encode(text);

/** A synthetic Adobe Swatch Exchange file. */
function ase(swatches: { name: string; model: string; values: number[] }[], group?: string) {
  const parts: number[] = [];
  const u16 = (value: number) => parts.push((value >> 8) & 255, value & 255);
  const u32 = (value: number) =>
    parts.push((value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255);
  const f32 = (value: number) => {
    const buffer = new DataView(new ArrayBuffer(4));
    buffer.setFloat32(0, value, false);
    for (let i = 0; i < 4; i += 1) parts.push(buffer.getUint8(i));
  };
  const name = (text: string) => {
    u16(text.length + 1);
    for (const ch of text) u16(ch.charCodeAt(0));
    u16(0);
  };
  parts.push(...'ASEF'.split('').map((c) => c.charCodeAt(0)));
  u16(1);
  u16(0);
  u32(swatches.length + (group ? 1 : 0));
  if (group) {
    u16(0xc001);
    u32(2 + (group.length + 1) * 2);
    name(group);
  }
  for (const swatch of swatches) {
    u16(0x0001);
    u32(2 + (swatch.name.length + 1) * 2 + 4 + swatch.values.length * 4 + 2);
    name(swatch.name);
    parts.push(...swatch.model.split('').map((c) => c.charCodeAt(0)));
    for (const value of swatch.values) f32(value);
    u16(0);
  }
  return new Uint8Array(parts);
}

describe('palette readers', () => {
  it('reads a GIMP palette with name, comments and labels', () => {
    const text =
      'GIMP Palette\nName: Alpine\nColumns: 4\n# note\n 10  20  30\tdeep\n255 255 0 sun\n';
    expect(parseGpl(text)).toEqual({
      name: 'Alpine',
      colours: [
        [10, 20, 30],
        [255, 255, 0],
      ],
    });
    expect(() => parseGpl('nope')).toThrow(/GIMP/);
  });

  it('reads a JASC palette and honours its count', () => {
    const text = 'JASC-PAL\r\n0100\r\n2\r\n1 2 3\r\n4 5 6\r\n7 8 9\r\n';
    expect(parseJasc(text).colours).toEqual([
      [1, 2, 3],
      [4, 5, 6],
    ]);
    expect(() => parseJasc('GIMP')).toThrow(/JASC/);
  });

  it('reads an Adobe colour table with and without a count trailer', () => {
    const full = new Uint8Array(768);
    full.set([9, 8, 7, 1, 2, 3], 0);
    expect(parseAct(full).colours).toHaveLength(256);
    const trailer = new Uint8Array(772);
    trailer.set([9, 8, 7, 1, 2, 3], 0);
    trailer[768] = 0;
    trailer[769] = 2;
    expect(parseAct(trailer).colours).toEqual([
      [9, 8, 7],
      [1, 2, 3],
    ]);
    expect(() => parseAct(new Uint8Array(10))).toThrow(/\.act/);
  });

  it('reads RGB, Gray and CMYK swatches from an .ase and skips Lab', () => {
    const file = ase(
      [
        { name: 'red', model: 'RGB ', values: [1, 0, 0] },
        { name: 'grey', model: 'Gray', values: [0.5] },
        { name: 'cyan', model: 'CMYK', values: [1, 0, 0, 0] },
        { name: 'lab', model: 'LAB ', values: [0.5, 0, 0] },
      ],
      'Brand',
    );
    const palette = parseAse(file);
    expect(palette.name).toBe('Brand');
    expect(palette.colours).toEqual([
      [255, 0, 0],
      [128, 128, 128],
      [0, 255, 255],
    ]);
    expect(() => parseAse(new Uint8Array(20))).toThrow(/\.ase/);
  });

  it('reads hex lists in free text and ignores bare short numbers', () => {
    expect(parseHexList('#ff0000, 00ff00\n#0f0 123 abcdef').colours).toEqual([
      [255, 0, 0],
      [0, 255, 0],
      [0, 255, 0],
      [171, 205, 239],
    ]);
    expect(() => parseHexList('no colours here')).toThrow();
  });

  it('takes the palette section of an imported scene', () => {
    expect(paletteFromV4s([[1, 2, 3, 0], [4, 5, 6, 0], [7]]).colours).toEqual([
      [1, 2, 3],
      [4, 5, 6],
    ]);
  });

  it('dispatches by extension and content, naming the palette from the file', () => {
    expect(parsePaletteFile('moss.gpl', encode('GIMP Palette\n1 2 3 a\n')).name).toBe('moss');
    expect(parsePaletteFile('x.pal', encode('JASC-PAL\n0100\n1\n1 2 3\n')).colours).toHaveLength(1);
    expect(parsePaletteFile('list.txt', encode('#010203')).colours).toEqual([[1, 2, 3]]);
    expect(
      parsePaletteFile('s.ase', ase([{ name: 'a', model: 'RGB ', values: [0, 1, 0] }])).colours,
    ).toEqual([[0, 255, 0]]);
    expect(isPaletteImage('photo.JPG')).toBe(true);
    expect(isPaletteImage('x.gpl')).toBe(false);
  });
});

describe('image palette', () => {
  it('median-cuts a two-colour image into its two colours, dark first', () => {
    const rgba = new Uint8Array(4 * 100);
    for (let i = 0; i < 100; i += 1) {
      const dark = i < 50;
      rgba.set(dark ? [10, 20, 30, 255] : [240, 230, 220, 255], i * 4);
    }
    expect(paletteFromRgba(rgba, 2).colours).toEqual([
      [10, 20, 30],
      [240, 230, 220],
    ]);
  });

  it('ignores transparent pixels and never returns more than asked', () => {
    const rgba = new Uint8Array(4 * 64);
    for (let i = 0; i < 64; i += 1) rgba.set([i * 4, 100, 50, i < 32 ? 0 : 255], i * 4);
    const palette = paletteFromRgba(rgba, 4);
    expect(palette.colours.length).toBeLessThanOrEqual(4);
    for (const colour of palette.colours) expect(colour[0]).toBeGreaterThanOrEqual(128);
    expect(() => paletteFromRgba(new Uint8Array(16), 4)).toThrow(/opaque/);
  });
});

describe('palette writers', () => {
  it('writes .gpl that the reader reads back', () => {
    const colours = [
      [1, 2, 3],
      [250, 251, 252],
    ];
    const back = parseGpl(writeGpl('My set', colours));
    expect(back.name).toBe('My set');
    expect(back.colours).toEqual(colours);
  });
  it('writes hex lines that the reader reads back', () => {
    const text = writeHexList([
      [1, 2, 3],
      [255, 0, 16],
    ]);
    expect(text).toBe('#010203\n#ff0010\n');
    expect(parseHexList(text).colours).toEqual([
      [1, 2, 3],
      [255, 0, 16],
    ]);
  });
});
