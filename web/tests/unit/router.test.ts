import { describe, expect, it } from 'vitest';

import { normalizeHash } from '@/app/useHashRoute';

describe('normalizeHash', () => {
  it.each([
    ['', '/'],
    ['#', '/'],
    ['#/', '/'],
    ['/', '/'],
    ['#/gallery', '/gallery'],
    ['/gallery', '/gallery'],
    ['#gallery', '/gallery'],
    ['#/a/b', '/a/b'],
  ])('%s → %s', (hash, expected) => {
    expect(normalizeHash(hash)).toBe(expected);
  });
});
