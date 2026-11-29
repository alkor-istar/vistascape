// @vitest-environment node
/**
 * The TypeScript wave function (`src/render/wave.ts`) against the kernel's own
 * field (`kernel/src/water.rs`).
 *
 * The kernel evaluates the wave per grid sample; the adaptive detail mesh needs
 * it at every leaf corner, which is where the renderer evaluates it too
 * (docs/architecture.md rule 2). Both implementations must therefore agree
 * exactly — including the float32 truncations that make the field a staircase —
 * or the water surface would change shape between the coarse mesh (kernel
 * field) and the final render (this module).
 */
import { describe, expect, it } from 'vitest';

import { minMaxPeak, waveAt, waveConstants, waveConstantsForGrid } from '@/render/wave';
import type { TerrainGrid } from '@/scene/terrain';

import { loadKernel } from './helpers/kernel';

/** A padded grid with the renderer's 1-cell border. */
function paddedGrid(
  width: number,
  height: number,
  value: (col: number, row: number) => number,
): TerrainGrid {
  const data = new Int16Array((width + 2) * (height + 2));
  for (let row = 0; row <= height; row += 1) {
    for (let col = 0; col <= width; col += 1) data[row * (width + 2) + col] = value(col, row);
  }
  return { width, height, data };
}

/** The wave parameters a scene without wave fields gets (the catalog defaults). */
const PARAMS = {
  length: 10,
  speed: 25,
  amplitude: 10,
  phase: 0,
  source: 45,
  cell_x: 30,
  cell_y: 30,
  smooth: false,
};

async function kernelWaveHeights(grid: TerrainGrid, params: unknown): Promise<Float32Array> {
  await loadKernel();
  const glue = await import('@/kernel/pkg/vistascape_kernel.js');
  return glue.wave_heights(grid.data, grid.width, grid.height, JSON.stringify(params));
}

describe('the wave field', () => {
  it('matches the kernel at every grid sample', async () => {
    // A small landscape with a peak, so the fourth (peak) source is exercised.
    const grid = paddedGrid(12, 9, (col, row) =>
      row === 4 && col === 7 ? 1400 : Math.round(60 * Math.sin(col / 3) + 40 * Math.cos(row / 2)),
    );
    const expected = await kernelWaveHeights(grid, PARAMS);
    const constants = waveConstantsForGrid(PARAMS, grid);
    const stride = grid.width + 2;
    let worst = 0;
    for (let row = 0; row <= grid.height; row += 1) {
      for (let col = 0; col <= grid.width; col += 1) {
        const mine = waveAt(col * PARAMS.cell_x, row * PARAMS.cell_y, constants);
        const theirs = expected[row * stride + col]!;
        worst = Math.max(worst, Math.abs(mine - theirs));
      }
    }
    expect(worst).toBeLessThan(1e-5);
  });

  it('finds the first strict maximum in row-major order', () => {
    const grid = paddedGrid(4, 3, (col, row) => {
      if (row === 1 && col === 1) return 500;
      if (row === 2 && col === 3) return 500; // a later, equal maximum: not chosen
      return 10;
    });
    expect(minMaxPeak(grid)).toMatchObject({ max: 500, peakCol: 1, peakRow: 1 });
  });

  it('is a staircase at the distant sources, not a smooth sine', () => {
    // The float32 truncation of d ≈ 1e7 makes the phase step in whole metres;
    // a smooth implementation would give a slowly varying value instead.
    const constants = waveConstants(PARAMS, [0, 0]);
    const values = new Set<number>();
    for (let x = 0; x < 40; x += 1) values.add(waveAt(x, 1000, constants));
    expect(values.size).toBeGreaterThan(1);
  });
});
