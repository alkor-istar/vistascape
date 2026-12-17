/**
 * Pure ranking for the command palette.
 *
 * A query is split on whitespace and every token must match the text. A token
 * scores by how it matches, best first: prefix of the text, start of a word,
 * substring, then fuzzy (its letters in order, with gaps). Results are ranked
 * by the summed token scores; items used recently get a boost that decays over
 * a few weeks, so the commands a user reaches for float up without ever
 * outranking a clearly better text match.
 */

export const SCORE_PREFIX = 1000;
export const SCORE_WORD = 700;
export const SCORE_SUBSTRING = 400;
export const SCORE_FUZZY = 150;
/** The most a recent use adds. Smaller than the gap between match classes. */
export const RECENT_BOOST_MAX = 120;
const RECENT_HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000;

function isWordStart(text: string, index: number): boolean {
  if (index === 0) return true;
  const before = text[index - 1] ?? '';
  return !/[a-z0-9]/.test(before);
}

/** Score of one token against already-lowercased text; 0 means no match. */
function tokenScore(token: string, text: string): number {
  if (token === '') return 0;
  if (text.startsWith(token)) return SCORE_PREFIX - Math.min(text.length - token.length, 200);
  let wordHit = -1;
  let from = 0;
  for (;;) {
    const at = text.indexOf(token, from);
    if (at < 0) break;
    if (isWordStart(text, at)) {
      wordHit = at;
      break;
    }
    from = at + 1;
  }
  if (wordHit >= 0) return SCORE_WORD - Math.min(wordHit, 200);
  const sub = text.indexOf(token);
  if (sub >= 0) return SCORE_SUBSTRING - Math.min(sub, 200);
  // Subsequence: every letter in order. Tighter groupings score higher.
  if (token.length < 3) return 0;
  let cursor = 0;
  let first = -1;
  let last = -1;
  for (const char of token) {
    const at = text.indexOf(char, cursor);
    if (at < 0) return 0;
    if (first < 0) first = at;
    last = at;
    cursor = at + 1;
  }
  const span = last - first + 1;
  return Math.max(1, SCORE_FUZZY - (span - token.length) - Math.min(first, 40));
}

/**
 * How well a query matches one text: 0 for no match, higher is better. An
 * empty query matches everything with score 1.
 */
export function matchScore(query: string, text: string): number {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return 1;
  const lower = text.toLowerCase();
  let total = 0;
  for (const token of tokens) {
    const score = tokenScore(token, lower);
    if (score === 0) return 0;
    total += score;
  }
  return total;
}

/** Boost for an item last used at `lastUsed` (ms epoch); 0 when never used. */
export function recencyBoost(lastUsed: number | undefined, now: number): number {
  if (lastUsed === undefined || !Number.isFinite(lastUsed)) return 0;
  const age = Math.max(0, now - lastUsed);
  return RECENT_BOOST_MAX * 0.5 ** (age / RECENT_HALF_LIFE_MS);
}

/** What `rank` needs of an item. */
export interface Rankable {
  id: string;
  /** The main text; a hit here counts in full. */
  title: string;
  /** Secondary texts (script names, group, effect); a hit counts for less. */
  keywords?: readonly string[];
}

export interface RankOptions {
  /** Item id -> last-used time (ms epoch). */
  recent?: Readonly<Record<string, number>>;
  now?: number;
  limit?: number;
}

const KEYWORD_WEIGHT = 0.75;

/**
 * Filter and order items for a query. Ties keep the input order, so the
 * caller's natural order (menu order, catalogue order) breaks them. An empty
 * query returns the recently used items first, then the rest in input order.
 */
export function rank<T extends Rankable>(
  items: readonly T[],
  query: string,
  options: RankOptions = {},
): T[] {
  const { recent = {}, now = Date.now(), limit } = options;
  const scored: { item: T; score: number; index: number }[] = [];
  items.forEach((item, index) => {
    const boost = recencyBoost(recent[item.id], now);
    if (query.trim() === '') {
      scored.push({ item, score: boost, index });
      return;
    }
    let best = matchScore(query, item.title);
    for (const keyword of item.keywords ?? []) {
      best = Math.max(best, matchScore(query, keyword) * KEYWORD_WEIGHT);
    }
    if (best > 0) scored.push({ item, score: best + boost, index });
  });
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  const ordered = scored.map((entry) => entry.item);
  return limit === undefined ? ordered : ordered.slice(0, limit);
}
