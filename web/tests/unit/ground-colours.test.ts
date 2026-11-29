/**
 * F2 — the ground-colour TGA's pixel mapping. The renderer's writer walks the
 * colour map's interior cells; the image's top row is
 * the grid's north row and the border sample row/column is not part of the
 * texture.
 */
import { describe, expect, it } from 'vitest';

import { groundColourRgba } from '@/scene/groundColours';

const SLOTS = [
  { rgb: [0, 0, 0] },
  { rgb: [255, 0, 0] }, // 1 red
  { rgb: [0, 255, 0] }, // 2 green
  { rgb: [0, 0, 255] }, // 3 blue
] as const;

describe('ground-colour image', () => {
  it('maps each interior cell to its slot colour, north row first', () => {
    const width = 2;
    const height = 2;
    const stride = width + 2;
    const colorMap = new Uint8Array(stride * (height + 2));
    // Grid row 0 (south) and row 1 (north), plus a border row/column.
    colorMap.set([1, 2, 9, 9], 0 * stride);
    colorMap.set([3, 1, 9, 9], 1 * stride);
    colorMap.set([9, 9, 9, 9], 2 * stride);

    const rgba = groundColourRgba(width, height, colorMap, SLOTS);
    expect(rgba.length).toBe(width * height * 4);
    // Top-down: row 0 = north = slots 3 (blue), 1 (red).
    expect([...rgba.subarray(0, 8)]).toEqual([0, 0, 255, 255, 255, 0, 0, 255]);
    // Bottom row = south = slots 1 (red), 2 (green).
    expect([...rgba.subarray(8, 16)]).toEqual([255, 0, 0, 255, 0, 255, 0, 255]);
  });

  it('uses black for a missing slot or colour map', () => {
    const rgba = groundColourRgba(1, 1, null, SLOTS);
    expect([...rgba]).toEqual([0, 0, 0, 255]);
    const unknown = groundColourRgba(1, 1, Uint8Array.of(7, 0, 0), SLOTS);
    expect([...unknown]).toEqual([0, 0, 0, 255]);
  });
});
