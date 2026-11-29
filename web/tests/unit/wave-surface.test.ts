// @vitest-environment node
/**
 * The wave **surface** rules (docs/architecture.md rules 3, 5 and 11; W3).
 *
 * W3's open question was whether the wave pattern difference came from the
 * sea-level edit's depth-graded corner slots. It cannot:
 *
 *  - the renderer decides "water" from a corner's **material depth-bias code**
 *    alone (`< −0x7562`) and adds the wave term with no depth term;
 *  - for **every** water slot (`0x33`–`0x37`) the code is
 *    `−0x7594 − (hash & 0xff)` = −30355..−30100, i.e. a 50-level margin below
 *    the threshold, while the beach is −30035..−30020 and land is
 *    −29900..−29389 — so the sea edit's depth grade (which picks *which* water
 *    slot a cell gets, and therefore its colour) can never move a corner in or
 *    out of the wave set or scale its amplitude;
 *  - the sea edit writes the slot of the cell at `row·(w+2)+col`, the same
 *    buffer corner the renderer's `gridCorner` reads.
 *
 * The wave field itself is a function of the corner's **world** position
 * (post horizontal jitter), and with the distant sources at the origin — every
 * Vista-format load — it is a ring about world (0,0). These tests pin those
 * coordinates and the float32 live phase.
 */
import { describe, expect, it } from 'vitest';

import { cornerHash } from '@/render/detail';
import { depthBiasCode } from '@/render/detailMesh';
import { waveAt, waveConstants } from '@/render/wave';
import { phaseFromPercent, phaseStep } from '@/scene/waterField';

import { loadTerrainKernel } from './helpers/kernel';

/** A corner / triangle is water below this code. */
const WATER_CODE = -0x7562;
/** Below this the midpoint takes half the kick (beach). */
const SHORE_CODE = -30000;

describe('the water wave gate is the slot class, never the depth grade', () => {
  it('every water slot is below the wave threshold with any corner hash', () => {
    for (let slot = 0x33; slot <= 0x37; slot += 1) {
      for (let hash = 0; hash < 256; hash += 1) {
        expect(depthBiasCode(slot, hash)).toBeLessThan(WATER_CODE);
      }
    }
    // …and the margin is wider than any depth grade can express: the depth
    // value only picks the slot (0x33..0x37), it is not a code offset.
    let lowest = Infinity;
    let highest = -Infinity;
    for (let slot = 0x33; slot <= 0x37; slot += 1) {
      for (let hash = 0; hash < 256; hash += 1) {
        const code = depthBiasCode(slot, hash);
        highest = Math.max(highest, code);
        lowest = Math.min(lowest, code);
      }
    }
    expect(highest).toBe(-30100);
    expect(lowest).toBe(-30355);
    expect(highest).toBeLessThan(WATER_CODE - 49);
  });

  it('beach stays between the shore test and the water threshold', () => {
    for (let hash = 0; hash < 256; hash += 1) {
      const code = depthBiasCode(0x32, hash);
      expect(code).toBeGreaterThanOrEqual(WATER_CODE);
      expect(code).toBeLessThan(SHORE_CODE);
    }
  });
});

describe('the sea edit marks the corner the renderer waves', () => {
  it('writes each slot at row·(w+2)+col of the buffer', async () => {
    const kernel = await loadTerrainKernel();
    const width = 5;
    const height = 5;
    const stride = width + 2;
    const data = new Int16Array(stride * (height + 2)).fill(10);
    for (let row = 2; row <= 4; row += 1) {
      for (let col = 1; col <= 3; col += 1) data[row * stride + col] = 2;
    }
    const result = await kernel.seaLevel!({ width, height, data }, 5, 1);
    expect(result.slots.length).toBe(stride * (height + 2));
    const slot = result.slots[3 * stride + 2]!;
    expect(slot).toBeGreaterThanOrEqual(0x33);
    expect(slot).toBeLessThanOrEqual(0x37);
    // The renderer builds the corner from the *same* index (row*stride+col)
    // and turns it into a water code with its own corner hash.
    expect(depthBiasCode(slot, cornerHash(2, 3))).toBeLessThan(WATER_CODE);
    // The beach ring and the plateau are at their own indices: a row/column
    // stride mix-up would move them.
    expect(result.slots[2 * stride + 2]).toBe(0x32);
    expect(result.slots[3 * stride + 1]).toBe(0x32);
    expect(result.slots[3 * stride + 3]).toBe(0x32);
    expect(result.slots[0]).toBe(0);
  });
});

describe('the wave phase origin and the float32 live phase', () => {
  const INPUTS = {
    length: 10,
    amplitude: 10,
    phase: 0,
    source: 45,
    cell_x: 30,
    cell_y: 30,
  };

  it('is a ring about world (0,0) when the sources are at the origin', () => {
    const constants = waveConstants({ ...INPUTS, sources_at_origin: true }, [0, 0]);
    const at = waveAt(30, 40, constants);
    expect(waveAt(-30, 40, constants)).toBe(at);
    expect(waveAt(40, 30, constants)).toBe(at);
    expect(waveAt(-40, -30, constants)).toBe(at);
    expect(waveAt(3000, 4000, constants)).not.toBe(at);
  });

  it('depends on the bearing once the distant sources are computed', () => {
    const constants = waveConstants({ ...INPUTS, sources_at_origin: false }, [0, 0]);
    expect(waveAt(30, 40, constants)).not.toBe(waveAt(-30, 40, constants));
  });

  it('rounds the phase and the step to float32 like the renderer', () => {
    expect(phaseFromPercent(0)).toBe(0);
    expect(phaseFromPercent(25)).toBe(Math.fround((25 * 2 * Math.PI) / 100));
    expect(phaseStep(25)).toBe(Math.fround((2 * Math.PI) / 25));
    expect(phaseStep(0)).toBe(Math.fround(2 * Math.PI));
    // 1000 frame advances at speed 25: the float32 accumulator is what the
    // renderer stores; a double sum would read 251.3274122871891 instead.
    let phi = phaseFromPercent(0);
    const step = phaseStep(25);
    for (let frame = 0; frame < 1000; frame += 1) phi = Math.fround(phi + step);
    expect(phi).toBe(251.32749938964844);
  });
});
