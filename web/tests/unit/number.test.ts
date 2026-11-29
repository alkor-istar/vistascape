import { describe, expect, it } from 'vitest';

import { clamp, formatNumber, precisionForStep, roundToPrecision } from '@/app/ui/NumberField';

describe('precisionForStep', () => {
  it.each([
    [1, 0],
    [10, 0],
    [0.5, 1],
    [0.25, 2],
    [0.01, 2],
    [0.001, 3],
  ])('step %s → %s decimals', (step, expected) => {
    expect(precisionForStep(step)).toBe(expected);
  });

  it('falls back to 3 decimals for a missing or non-finite step', () => {
    expect(precisionForStep(undefined)).toBe(3);
    expect(precisionForStep(Number.NaN)).toBe(3);
    expect(precisionForStep(0)).toBe(3);
  });
});

describe('formatNumber', () => {
  it('trims trailing zeros', () => {
    expect(formatNumber(5, 2)).toBe('5');
    expect(formatNumber(5.5, 2)).toBe('5.5');
    expect(formatNumber(5.25, 2)).toBe('5.25');
  });

  it('rounds to whole numbers at precision 0', () => {
    expect(formatNumber(5.6, 0)).toBe('6');
    expect(formatNumber(-5.6, 0)).toBe('-6');
  });

  it('returns an empty string for non-finite values', () => {
    expect(formatNumber(Number.NaN, 2)).toBe('');
    expect(formatNumber(Number.POSITIVE_INFINITY, 2)).toBe('');
  });
});

describe('clamp', () => {
  it('clamps to the given bounds', () => {
    expect(clamp(5, 0, 10)).toBe(5);
    expect(clamp(-1, 0, 10)).toBe(0);
    expect(clamp(11, 0, 10)).toBe(10);
  });

  it('leaves the value alone when a bound is missing', () => {
    expect(clamp(-1, undefined, 10)).toBe(-1);
    expect(clamp(11, 0, undefined)).toBe(11);
    expect(clamp(11)).toBe(11);
  });
});

describe('roundToPrecision', () => {
  it('rounds to the displayed precision, so the commit matches the text', () => {
    expect(roundToPrecision(2.6, 0)).toBe(3);
    expect(roundToPrecision(2.4, 0)).toBe(2);
    expect(roundToPrecision(0.1 + 0.2, 1)).toBe(0.3);
    expect(roundToPrecision(1.23456, 3)).toBe(1.235);
    expect(Object.is(roundToPrecision(-0.2, 0), 0)).toBe(true);
  });
});
