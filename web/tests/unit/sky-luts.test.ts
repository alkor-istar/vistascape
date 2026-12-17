// @vitest-environment node
/**
 * The physical sky's kernel tables (`kernel/src/sky.rs`) as the wasm build
 * produces them: the golden hashes the native tests pin (native/wasm
 * determinism), the layout, and the CPU mirror's transmittance integral and
 * table sampling against them.
 */
import { beforeAll, describe, expect, it } from 'vitest';

import {
  DEFAULT_ATMOSPHERE,
  MULTI_SCATTER_SIZE,
  SKY_BOTTOM_RADIUS,
  SKY_TOP_RADIUS,
  TRANSMITTANCE_HEIGHT,
  TRANSMITTANCE_WIDTH,
  atmosphereVector,
  decodeSkyTables,
  halfToFloat,
  skyTransmittanceCpu,
  transmittanceToTop,
  type SkyTables,
} from '@/render/skyModel';

import { loadKernel } from './helpers/kernel';

type SkyLuts = (atmosphere: Float32Array, tw: number, th: number, ms: number) => Uint16Array;
let skyLuts: SkyLuts;

beforeAll(async () => {
  await loadKernel();
  const glue = await import('@/kernel/pkg/vistascape_kernel.js');
  skyLuts = glue.sky_luts;
});

function fnv1a(halves: Uint16Array): string {
  let hash = 0xcbf29ce484222325n;
  for (const half of halves) {
    for (const byte of [half & 0xff, half >> 8]) {
      hash ^= BigInt(byte);
      hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
    }
  }
  return hash.toString(16).padStart(16, '0');
}

const DEFAULTS = new Float32Array(atmosphereVector(DEFAULT_ATMOSPHERE));

describe('kernel sky tables (wasm)', () => {
  it('match the native golden hashes bit for bit', () => {
    const halves = skyLuts(DEFAULTS, 32, 16, 8);
    expect(halves.length).toBe((32 * 16 + 8 * 8) * 4);
    // The same constants as `golden_hash_of_a_32x16_lut` in kernel/src/sky.rs.
    expect(fnv1a(halves.subarray(0, 32 * 16 * 4))).toBe('88f9ffe26449461a');
    expect(fnv1a(halves)).toBe('a0f2ac8165be411e');
  });

  it('are deterministic and sized as the atlas expects', () => {
    const a = skyLuts(DEFAULTS, TRANSMITTANCE_WIDTH, TRANSMITTANCE_HEIGHT, MULTI_SCATTER_SIZE);
    const b = skyLuts(DEFAULTS, TRANSMITTANCE_WIDTH, TRANSMITTANCE_HEIGHT, MULTI_SCATTER_SIZE);
    expect(a.length).toBe(
      (TRANSMITTANCE_WIDTH * TRANSMITTANCE_HEIGHT + MULTI_SCATTER_SIZE * MULTI_SCATTER_SIZE) * 4,
    );
    expect(Buffer.from(a.buffer).equals(Buffer.from(b.buffer))).toBe(true);
  });

  it('sanitises a hostile atmosphere instead of producing NaN', () => {
    const halves = skyLuts(new Float32Array([NaN, -5, 7, Infinity, 2]), 16, 8, 4);
    const tables = decodeSkyTablesSized(halves, 16, 8, 4);
    for (const value of tables) expect(Number.isFinite(value)).toBe(true);
  });

  describe('the CPU mirror', () => {
    let tables: SkyTables;
    beforeAll(() => {
      tables = decodeSkyTables(
        skyLuts(DEFAULTS, TRANSMITTANCE_WIDTH, TRANSMITTANCE_HEIGHT, MULTI_SCATTER_SIZE),
      );
    });

    it('samples the transmittance table like the direct integral', () => {
      for (const altitude of [0.05, 1, 5, 30]) {
        for (const mu of [1, 0.7, 0.3, 0.1, 0.02]) {
          const r = SKY_BOTTOM_RADIUS + altitude;
          const sampled = skyTransmittanceCpu(tables, r, mu);
          const direct = transmittanceToTop(DEFAULT_ATMOSPHERE, r, mu);
          for (let c = 0; c < 3; c += 1) {
            expect(Math.abs(sampled[c]! - direct[c]!)).toBeLessThan(0.02);
          }
        }
      }
    });

    it('is zero in the planet shadow and one at the top looking up', () => {
      expect(skyTransmittanceCpu(tables, SKY_BOTTOM_RADIUS + 1, -0.5)).toEqual([0, 0, 0]);
      const top = skyTransmittanceCpu(tables, SKY_TOP_RADIUS, 1);
      for (const value of top) expect(value).toBeCloseTo(1, 2);
    });
  });
});

function decodeSkyTablesSized(halves: Uint16Array, tw: number, th: number, ms: number): number[] {
  expect(halves.length).toBe((tw * th + ms * ms) * 4);
  return Array.from(halves, halfToFloat);
}
