// @vitest-environment node
/**
 * The terrain samplers (docs/user-guide.md/camera.md "Place camera", S12).
 *
 * Place camera and the Camera screen's Height edit take the **highest of the
 * four corners** of the node's cell; the topo readout and the renderer's
 * navigation keep the bilinear `elevationAt`. A click lands on a grid node, so
 * the readout at that node is the cell's lower-left corner while Place camera
 * takes the cell maximum.
 */
import { describe, expect, it } from 'vitest';

import { cellMaxAt, elevationAt } from '@/scene/terrainSampling';
import type { TerrainGrid } from '@/scene/terrain';

const SPACING = 30;

describe('world sampling (T17, settings.vertical_scale)', () => {
  /** A 2×2 grid with `row * 100` metres, raw units. */
  function slopedGrid(): TerrainGrid {
    const data = new Int16Array(4 * 4);
    for (let row = 0; row <= 2; row += 1) {
      for (let col = 0; col <= 2; col += 1) data[row * 4 + col] = row * 100;
    }
    return { width: 2, height: 2, data };
  }

  it('scales the bilinear sample and the cell max by the render-time factor', () => {
    const flat: TerrainGrid = { width: 2, height: 2, data: new Int16Array(16).fill(-1272) };
    expect(elevationAt(flat, 15, 15, 30, 30)).toBe(-1272);
    expect(elevationAt(flat, 15, 15, 30, 30, 1)).toBe(-1272);
    // 0.5 of the raw height: the drawn surface on `mountain9.v4s`.
    expect(elevationAt(flat, 15, 15, 30, 30, 0.5)).toBe(-636);
    expect(cellMaxAt(flat, 15, 15, 30, 30)).toBe(-1272);
    expect(cellMaxAt(flat, 15, 15, 30, 30, 0.5)).toBe(-636);
  });

  it('interpolates first and scales the result', () => {
    // Midway between the 0 m and 100 m rows.
    expect(elevationAt(slopedGrid(), 15, 15, 30, 30)).toBeCloseTo(50, 9);
    expect(elevationAt(slopedGrid(), 15, 15, 30, 30, 0.5)).toBeCloseTo(25, 9);
    expect(cellMaxAt(slopedGrid(), 15, 15, 30, 30, 0.5)).toBe(50);
  });

  it('guards a non-finite factor as 1', () => {
    const flat: TerrainGrid = { width: 2, height: 2, data: new Int16Array(16).fill(42) };
    expect(elevationAt(flat, 0, 0, 30, 30, Number.NaN)).toBe(42);
    expect(cellMaxAt(flat, 0, 0, 30, 30, Number.NaN)).toBe(42);
  });
});

describe('cellMaxAt (S12: Place camera takes the cell maximum)', () => {
  it('differs from the bilinear node sample by the cell’s corner spread', () => {
    // Six cells with distinct corner heights; every click is exactly on the
    // cell's lower-left node.
    const cells: { cell: [number, number]; corners: [number, number, number, number] }[] = [
      { cell: [0, 0], corners: [0, 0, 0, 0] },
      { cell: [3, 2], corners: [100, 120, 90, 140] },
      { cell: [7, 1], corners: [-40, -10, 20, 5] },
      { cell: [10, 10], corners: [500, 480, 520, 490] },
      { cell: [15, 4], corners: [-1272, -1200, -1250, -1100] },
      { cell: [20, 20], corners: [12, 400, 13, 14] },
    ];
    const width = 24;
    const height = 24;
    const stride = width + 2;
    const data = new Int16Array(stride * (height + 2));
    for (const { cell, corners } of cells) {
      const [col, row] = cell;
      data[row * stride + col] = corners[0];
      data[row * stride + col + 1] = corners[1];
      data[(row + 1) * stride + col] = corners[2];
      data[(row + 1) * stride + col + 1] = corners[3];
    }
    const grid: TerrainGrid = { width, height, data };

    for (const { cell, corners } of cells) {
      const [col, row] = cell;
      const x = col * SPACING;
      const y = row * SPACING;
      const max = Math.max(...corners);
      expect(cellMaxAt(grid, x, y, SPACING, SPACING)).toBe(max);
      // The node itself is the lower-left corner: bilinear sampling there
      // returns exactly it, which is why Place camera used to sit low.
      expect(elevationAt(grid, x, y, SPACING, SPACING)).toBe(corners[0]);
      expect(max - corners[0]).toBeGreaterThanOrEqual(0);
    }
  });

  it('takes the cell containing the point and clamps at the grid border', () => {
    const data = new Int16Array(4 * 4);
    // 2 × 2 cells: height = 10·(col + row).
    for (let row = 0; row <= 2; row += 1) {
      for (let col = 0; col <= 2; col += 1) data[row * 4 + col] = 10 * (col + row);
    }
    const grid: TerrainGrid = { width: 2, height: 2, data };
    expect(cellMaxAt(grid, 0, 0, 30, 30)).toBe(20);
    expect(cellMaxAt(grid, 30, 0, 30, 30)).toBe(30);
    expect(cellMaxAt(grid, 29.9, 30, 30, 30)).toBe(30);
    // At the last node there is no next corner: the cell collapses onto the
    // edge samples (20 and 20) instead of reading the buffer border.
    expect(cellMaxAt(grid, 60, 60, 30, 30)).toBe(40);
    // Off-grid clicks use the nearest edge cell.
    expect(cellMaxAt(grid, -100, -100, 30, 30)).toBe(20);
  });
});
