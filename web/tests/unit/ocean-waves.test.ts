// @vitest-environment node
/**
 * The FFT ocean tile (`kernel/src/ocean.rs`) as the wasm build produces it:
 * the native golden hash (native/wasm determinism), the packed layout, the
 * seed, and the properties the renderer relies on (finite, seamless, the
 * slopes are the height's derivative).
 */
import { beforeAll, describe, expect, it } from 'vitest';

import { loadKernel } from './helpers/kernel';

type OceanTile = (params: Float64Array, seed: number) => Float32Array;
let oceanTile: OceanTile;

beforeAll(async () => {
  await loadKernel();
  const glue = await import('@/kernel/pkg/vistascape_kernel.js');
  oceanTile = glue.ocean_tile;
});

function fnv1a(values: Float32Array): string {
  const bytes = new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
  let hash = 0xcbf29ce484222325n;
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

/** `[size, tile_m, wind, fetch_km, direction_deg, amplitude, choppiness, time_s]`. */
const SMALL = new Float64Array([32, 64, 10, 80, 30, 1, 1, 3.7]);

describe('kernel ocean tile (wasm)', () => {
  it('matches the native golden hash bit for bit', () => {
    const tile = oceanTile(SMALL, 42);
    expect(tile.length).toBe(6 * 32 * 32);
    // The same constant as `golden_hash` in kernel/src/ocean.rs.
    expect(fnv1a(tile)).toBe('3bad484cb2f7b519');
  });

  it('is deterministic, seeded and finite', () => {
    const a = oceanTile(SMALL, 7);
    const b = oceanTile(SMALL, 7);
    const c = oceanTile(SMALL, 8);
    expect(fnv1a(a)).toBe(fnv1a(b));
    expect(fnv1a(a)).not.toBe(fnv1a(c));
    expect(a.every((v) => Number.isFinite(v))).toBe(true);
  });

  it('carries slopes that are the derivative of the periodic height', () => {
    const n = 64;
    const metres = 128;
    const tile = oceanTile(new Float64Array([n, metres, 9, 60, 0, 1, 0, 0]), 3);
    const slope = (x: number, y: number) => tile[((y % n) * n + (x % n)) * 2]!;
    const height = (x: number, y: number) =>
      tile[2 * n * n + (((y + n) % n) * n + ((x + n) % n)) * 2]!;
    // Central differences across the wrap agree with the spectral slope in
    // sign and size (the field is smooth at this resolution).
    let dot = 0;
    let norm = 0;
    for (let y = 0; y < n; y += 1) {
      for (let x = 0; x < n; x += 1) {
        const fd = (height(x + 1, y) - height(x - 1, y)) / (2 * (metres / n));
        dot += fd * slope(x, y);
        norm += slope(x, y) ** 2;
      }
    }
    expect(dot / norm).toBeGreaterThan(0.6);
    expect(dot / norm).toBeLessThan(1.1);
    // No choppiness: the Jacobian is exactly 1 and no horizontal displacement.
    for (let i = 0; i < n * n; i += 1) {
      expect(tile[2 * n * n + i * 2 + 1]).toBe(1);
      expect(Math.abs(tile[4 * n * n + i * 2]!)).toBe(0);
    }
  });
});
