// @vitest-environment node
/** Enhanced tree wind (`treeWind`, plan section 6): the CPU mirror and the shader hooks. */
import { describe, expect, it } from 'vitest';

import { TREE_SHADOW_VERTEX } from '@/render/shaders/shadow';
import { TREE_VERTEX } from '@/render/shaders/trees';
import {
  TREE_WIND_GLSL,
  WIND_MAX_LEAN,
  treeWindOffset,
  windPhase,
  windUniform,
} from '@/render/treeWind';

const CELL = [30, 30] as const;

describe('windUniform', () => {
  it('maps the azimuth convention and clamps the setting', () => {
    const north = windUniform([5, 0, 0.5]);
    expect(north[0]).toBeCloseTo(0, 12);
    expect(north[1]).toBeCloseTo(1, 12);
    expect(north.slice(2)).toEqual([5, 0.5]);
    // 90 = west (−x), like the sun azimuth.
    const west = windUniform([5, 90, 0]);
    expect(west[0]).toBeCloseTo(-1, 12);
    expect(west[1]).toBeCloseTo(0, 12);
    expect(windUniform([-3, Number.NaN, 7])).toEqual([-0, 1, 0, 1]);
    expect(windUniform(undefined)[2]).toBe(0);
  });
});

describe('treeWindOffset', () => {
  it('is zero at speed 0, at the base, and for a zero-height tree', () => {
    for (const time of [0, 1.3, 100]) {
      expect(treeWindOffset(windUniform([0, 45, 1]), [100, 200], CELL, 20, 25, time)).toEqual([
        0, 0, 0,
      ]);
    }
    const wind = windUniform([8, 45, 0.3]);
    const [x, y, z] = treeWindOffset(wind, [100, 200], CELL, 0, 25, 0);
    expect(Math.hypot(x, y, z)).toBe(0);
    expect(treeWindOffset(wind, [100, 200], CELL, 10, 0, 0)).toEqual([0, 0, 0]);
  });

  it('bends with the square of the height, downwind, within the lean cap', () => {
    const wind = windUniform([10, 0, 0]);
    const top = treeWindOffset(wind, [45, 75], CELL, 20, 20, 0);
    const half = treeWindOffset(wind, [45, 75], CELL, 10, 20, 0);
    expect(top[1]).toBeGreaterThan(0); // north wind → +y
    expect(top[1] / half[1]).toBeCloseTo(4, 6);
    expect(top[2]).toBeLessThanOrEqual(0); // the stem bends, never stretches up
    const storm = treeWindOffset(windUniform([40, 0, 1]), [45, 75], CELL, 20, 20, 3);
    expect(Math.hypot(storm[0], storm[1])).toBeLessThanOrEqual(WIND_MAX_LEAN * 20 * 1.2);
  });

  it('is deterministic at time 0 and animates with time', () => {
    const wind = windUniform([6, 30, 0.4]);
    const a = treeWindOffset(wind, [300, 90], CELL, 15, 20, 0);
    expect(treeWindOffset(wind, [300, 90], CELL, 15, 20, 0)).toEqual(a);
    expect(treeWindOffset(wind, [300, 90], CELL, 15, 20, 0.5)).not.toEqual(a);
  });

  it('gives neighbouring trees different phases', () => {
    const phases = new Set<number>();
    for (let x = -3; x < 3; x += 1) {
      for (let y = -3; y < 3; y += 1) {
        const phase = windPhase(x, y);
        expect(phase).toBeGreaterThanOrEqual(0);
        expect(phase).toBeLessThan(2 * Math.PI);
        phases.add(phase);
      }
    }
    expect(phases.size).toBeGreaterThan(30);
  });
});

describe('shader hooks', () => {
  it('sway the lit and the shadow tree vertices only under TREE_WIND', () => {
    for (const source of [TREE_VERTEX, TREE_SHADOW_VERTEX]) {
      expect(source).toContain(TREE_WIND_GLSL);
      expect(source).toMatch(/#if TREE_WIND\n(\s*\/\/.*\n)*\s*world \+= treeWindOffset/);
      expect(source).not.toContain('#ifdef TREE_WIND');
    }
  });
});
