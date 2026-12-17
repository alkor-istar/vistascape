/**
 * Recently used palette items, kept in localStorage (a preference, not scene
 * data). Maps an entry id to the time it last ran; `fuzzy.rank` turns that
 * into a ranking boost.
 */

export const PALETTE_RECENT_KEY = 'vistascape.palette.recent';
const MAX_RECENT = 60;

export type RecentMap = Record<string, number>;

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function loadRecent(): RecentMap {
  const raw = storage()?.getItem(PALETTE_RECENT_KEY);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const out: RecentMap = {};
    for (const [id, time] of Object.entries(parsed)) {
      if (typeof time === 'number' && Number.isFinite(time)) out[id] = time;
    }
    return out;
  } catch {
    return {};
  }
}

/** Record a use of `id` and return the updated map (oldest entries dropped). */
export function recordRecent(id: string, now: number = Date.now()): RecentMap {
  const next = { ...loadRecent(), [id]: now };
  const ids = Object.keys(next).sort((a, b) => (next[b] ?? 0) - (next[a] ?? 0));
  const kept: RecentMap = {};
  for (const key of ids.slice(0, MAX_RECENT)) kept[key] = next[key] ?? 0;
  try {
    storage()?.setItem(PALETTE_RECENT_KEY, JSON.stringify(kept));
  } catch {
    // Storage full or blocked: the boost simply is not remembered.
  }
  return kept;
}
