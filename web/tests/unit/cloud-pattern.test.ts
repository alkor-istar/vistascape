// @vitest-environment node
/**
 * The `.CLD` load semantics (A1, 2026-11-23): the load cloud pattern command
 * `_read`s at most 65536 bytes straight into the pattern buffer, so a `.CLD` is
 * a 64 KiB raw density bitmap and *not* a PCX image —
 * the bundled samples are PCX and load garbled, exactly as the renderer does.
 *
 * These tests pin the raw overlay: the file's bytes replace the head of the
 * buffer, everything the file does not cover keeps its previous value.
 */
import { describe, expect, it } from 'vitest';

import {
  CLOUD_PATTERN_BYTES,
  CLOUD_SEED_MAX,
  cloudFilePattern,
  randomCloudSeed,
} from '@/scene/cloudPattern';

import { loadKernel } from './helpers/kernel';

function filled(length: number, value: number): Uint8Array {
  return new Uint8Array(length).fill(value);
}

describe('cloudFilePattern', () => {
  it('replaces the whole buffer with a 64 KiB file', () => {
    const file = new Uint8Array(CLOUD_PATTERN_BYTES);
    for (let i = 0; i < file.length; i += 1) file[i] = i & 0xff;
    const current = filled(CLOUD_PATTERN_BYTES, 0x80);
    expect(cloudFilePattern(file, current)).toEqual(file);
  });

  it('keeps the tail a short (PCX) file does not reach', () => {
    const file = filled(3457, 0x11);
    const current = filled(CLOUD_PATTERN_BYTES, 0x80);
    const next = cloudFilePattern(file, current);
    expect(next.length).toBe(CLOUD_PATTERN_BYTES);
    expect(next.subarray(0, 3457).every((v) => v === 0x11)).toBe(true);
    expect(next.subarray(3457).every((v) => v === 0x80)).toBe(true);
  });

  it('truncates a file longer than 65536 bytes', () => {
    const file = filled(CLOUD_PATTERN_BYTES + 5000, 0x22);
    const next = cloudFilePattern(file, filled(CLOUD_PATTERN_BYTES, 0x80));
    expect(next.length).toBe(CLOUD_PATTERN_BYTES);
    expect(next.every((v) => v === 0x22)).toBe(true);
  });

  it('does not decode a PCX header', () => {
    // A minimal PCX-shaped head: the renderer copies these bytes verbatim.
    const file = new Uint8Array(CLOUD_PATTERN_BYTES);
    file.set([0x0a, 0x05, 0x01, 0x08, 0, 0, 255, 255]);
    const next = cloudFilePattern(file, filled(CLOUD_PATTERN_BYTES, 0));
    expect([...next.subarray(0, 8)]).toEqual([0x0a, 0x05, 0x01, 0x08, 0, 0, 255, 255]);
    expect(next[8]).toBe(0);
  });

  it('leaves the current pattern untouched', () => {
    const current = filled(CLOUD_PATTERN_BYTES, 0x80);
    const snapshot = current.slice();
    cloudFilePattern(filled(100, 0x33), current);
    expect(current).toEqual(snapshot);
  });
});

describe('randomCloudSeed', () => {
  it('returns a seed in the kernel RNG’s unsigned 32-bit range', () => {
    for (let i = 0; i < 64; i += 1) {
      const seed = randomCloudSeed();
      expect(Number.isInteger(seed)).toBe(true);
      expect(seed).toBeGreaterThanOrEqual(0);
      expect(seed).toBeLessThanOrEqual(CLOUD_SEED_MAX);
    }
  });
});

/**
 * The Cloud Texture dialog's *Landscape -> Cloud* (A7,
 * docs/architecture.md rule 7.5) through the real wasm export, so the
 * wrapper's argument order (grid, dims, min, max) is exercised too. The byte
 * maths is pinned by the kernel's own unit and M5 tests; this checks the
 * boundary and the deterministic shape.
 */
describe('kernel: Landscape -> Cloud', () => {
  it('resamples a known 2 × 2 grid to a 256 × 256 bitmap', async () => {
    const kernel = await loadKernel();
    // (w+2) × (h+2) = 4 × 4 int16 buffer, stride w+2 = 4.
    const data = new Int16Array(16);
    const set = (row: number, col: number, value: number) => {
      data[row * 4 + col] = value;
    };
    set(0, 0, 10);
    set(0, 1, 20);
    set(1, 0, 0);
    set(1, 1, 200);

    const pattern = kernel.cloudFromLandscape(data, 2, 2, 0, 200);
    expect(pattern).toBeInstanceOf(Uint8Array);
    expect(pattern.length).toBe(CLOUD_PATTERN_BYTES);
    // span 201; row 0 is grid row h-1 (flipped), columns 0 then 1.
    expect(pattern[0]).toBe(0);
    expect(pattern[128]).toBe(254);
    expect(pattern[128 * 256]).toBe(12);
    expect(pattern[128 * 256 + 128]).toBe(25);
    expect(pattern[255 * 256 + 255]).toBe(25);
    expect(kernel.cloudFromLandscape(data, 2, 2, 0, 200)).toEqual(pattern);
  });
});
