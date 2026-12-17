// @vitest-environment node
import { describe, expect, it } from 'vitest';

import {
  RECENT_BOOST_MAX,
  SCORE_FUZZY,
  SCORE_PREFIX,
  SCORE_SUBSTRING,
  SCORE_WORD,
  matchScore,
  rank,
  recencyBoost,
} from '@/app/fuzzy';

const item = (id: string, title: string, keywords?: string[]) => ({
  id,
  title,
  ...(keywords ? { keywords } : {}),
});

describe('matchScore', () => {
  it('orders prefix > word start > substring > fuzzy', () => {
    const prefix = matchScore('sun', 'Sun azimuth');
    const word = matchScore('azim', 'Sun azimuth');
    const substring = matchScore('zim', 'Sun azimuth');
    const fuzzy = matchScore('sunz', 'Sun azimuth');
    expect(prefix).toBeGreaterThan(SCORE_WORD);
    expect(prefix).toBeLessThanOrEqual(SCORE_PREFIX);
    expect(word).toBeLessThanOrEqual(SCORE_WORD);
    expect(word).toBeGreaterThan(SCORE_SUBSTRING);
    expect(substring).toBeLessThanOrEqual(SCORE_SUBSTRING);
    expect(substring).toBeGreaterThan(SCORE_FUZZY);
    expect(fuzzy).toBeGreaterThan(0);
    expect(fuzzy).toBeLessThanOrEqual(SCORE_FUZZY);
    expect(prefix).toBeGreaterThan(word);
    expect(word).toBeGreaterThan(substring);
    expect(substring).toBeGreaterThan(fuzzy);
  });

  it('is case-insensitive and treats an empty query as a match', () => {
    expect(matchScore('SUN', 'sun azimuth')).toBeGreaterThan(0);
    expect(matchScore('', 'anything')).toBe(1);
    expect(matchScore('   ', 'anything')).toBe(1);
  });

  it('requires every token to match', () => {
    expect(matchScore('sun azim', 'Sun azimuth')).toBeGreaterThan(0);
    expect(matchScore('sun nothing', 'Sun azimuth')).toBe(0);
    expect(matchScore('azimuth sun', 'Sun azimuth')).toBeGreaterThan(0);
  });

  it('does not fuzzy-match very short or out-of-order tokens', () => {
    expect(matchScore('zs', 'sun azimuth')).toBe(0);
    expect(matchScore('xyz', 'sun azimuth')).toBe(0);
  });

  it('treats path separators and punctuation as word starts', () => {
    expect(matchScore('ascii', 'File ▸ Export ▸ Elevations as ASCII Z')).toBeGreaterThan(
      SCORE_SUBSTRING,
    );
    expect(matchScore('haze', 'sky_haze')).toBeGreaterThan(SCORE_SUBSTRING);
  });
});

describe('recencyBoost', () => {
  it('is zero for never used and decays with age', () => {
    const now = 1_000_000_000_000;
    expect(recencyBoost(undefined, now)).toBe(0);
    expect(recencyBoost(now, now)).toBeCloseTo(RECENT_BOOST_MAX);
    const week = 7 * 24 * 3600 * 1000;
    expect(recencyBoost(now - week, now)).toBeCloseTo(RECENT_BOOST_MAX / 2);
    expect(recencyBoost(now - 10 * week, now)).toBeLessThan(1.5);
  });
});

describe('rank', () => {
  const items = [
    item('a', 'Camera height'),
    item('b', 'Sun azimuth', ['sun_azimuth']),
    item('c', 'Heading', ['Heading']),
    item('d', 'Haze density'),
    item('e', 'Go to Water'),
  ];

  it('filters and orders by match class', () => {
    const ids = rank(items, 'h').map((entry) => entry.id);
    // Prefix titles first, then word starts, then substrings.
    expect(ids.slice(0, 2).sort()).toEqual(['c', 'd']);
    expect(ids).toContain('a');
  });

  it('finds an item through its keywords at a discount', () => {
    expect(rank(items, 'sun_azimuth')[0]?.id).toBe('b');
    const byTitle = rank([item('x', 'Azimuth'), item('y', 'Other', ['azimuth'])], 'azimuth');
    expect(byTitle.map((entry) => entry.id)).toEqual(['x', 'y']);
  });

  it('keeps input order for ties', () => {
    const ties = [item('1', 'Alpha one'), item('2', 'Alpha two'), item('3', 'Alpha three')];
    expect(rank(ties, 'alpha').map((entry) => entry.id)).toEqual(['1', '2', '3']);
  });

  it('floats recently used items up, but a better match still wins', () => {
    const now = 2_000_000_000_000;
    const pair = [item('far', 'Sun spot'), item('near', 'Sun disc')];
    expect(rank(pair, 'sun', { now }).map((entry) => entry.id)).toEqual(['far', 'near']);
    expect(rank(pair, 'sun', { now, recent: { near: now } }).map((entry) => entry.id)).toEqual([
      'near',
      'far',
    ]);
    // A recent substring hit does not outrank a prefix hit.
    const classes = [item('sub', 'Resun'), item('pre', 'Sunrise')];
    expect(rank(classes, 'sun', { now, recent: { sub: now } })[0]?.id).toBe('pre');
  });

  it('lists the recent items first for an empty query and honours the limit', () => {
    const now = 3_000_000_000_000;
    const ids = rank(items, '', { now, recent: { d: now - 1000, b: now } }).map(
      (entry) => entry.id,
    );
    expect(ids.slice(0, 2)).toEqual(['b', 'd']);
    expect(rank(items, '', { limit: 2 })).toHaveLength(2);
  });
});
