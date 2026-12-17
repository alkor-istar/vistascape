/**
 * Edits of `document.animation` (usability plan U8): pure draft recipes plus
 * thin store dispatchers. Every user change is one `update`; dragging a key
 * reuses one coalesce key (`key-<track>-<index>`), so a drag is one undo step.
 */
import type { AnimationTrack, SceneDocument, TrackEase, TrackKey, TrackTarget } from './document';
import { settingComponents, trackCost, clampTrackValue } from './tracks';
import { useSceneStore } from './store';

type Draft = SceneDocument;

export function sameTarget(a: TrackTarget, b: TrackTarget): boolean {
  if (a.kind === 'setting' && b.kind === 'setting') {
    return a.id === b.id && (a.index ?? -1) === (b.index ?? -1);
  }
  if (a.kind === 'colour' && b.kind === 'colour')
    return a.slot === b.slot && a.channel === b.channel;
  return false;
}

/** A stable id for a new track of `target` that no existing track uses. */
export function trackIdFor(target: TrackTarget, taken: ReadonlySet<string>): string {
  const base =
    target.kind === 'setting'
      ? `${target.id}${target.index === undefined ? '' : `.${target.index}`}`
      : `slot${target.slot}.${target.channel}`;
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

/** Human label of a target (the Timeline row title). */
export function targetLabel(target: TrackTarget): string {
  if (target.kind === 'colour') {
    return `Colour ${target.slot} ${target.channel === 'rgb' ? 'RGB' : target.channel}`;
  }
  const count = settingComponents(target.id);
  return count > 1 && target.index !== undefined ? `${target.id} [${target.index}]` : target.id;
}

function animationOf(draft: Draft): { tracks: AnimationTrack[] } {
  draft.animation ??= { tracks: [] };
  return draft.animation as { tracks: AnimationTrack[] };
}

/** Find or create the track of `target`. Returns it, or null when the target is not animatable. */
export function ensureTrack(draft: Draft, target: TrackTarget): AnimationTrack | null {
  if (trackCost(target) === null) return null;
  const animation = animationOf(draft);
  const existing = animation.tracks.find((track) => sameTarget(track.target, target));
  if (existing) return existing;
  const id = trackIdFor(target, new Set(animation.tracks.map((track) => track.id)));
  const track: AnimationTrack = { id, target: structuredClone(target), keys: [], enabled: true };
  animation.tracks.push(track);
  return track;
}

/** Insert or replace a key (one key per frame, sorted). */
export function setKeyInTrack(track: AnimationTrack, key: TrackKey): void {
  const at = track.keys.findIndex((existing) => existing.frame === key.frame);
  if (at >= 0) track.keys[at] = key;
  else {
    track.keys.push(key);
    track.keys.sort((a, b) => a.frame - b.frame);
  }
}

/** The document's current value of a target (what a new key records). */
export function currentTargetValue(
  document: SceneDocument,
  target: TrackTarget,
): number | number[] | null {
  if (target.kind === 'colour') {
    const entry = document.colours.slots[target.slot];
    if (!entry) return null;
    return target.channel === 'rgb' ? [...entry.rgb] : entry.attributes[target.channel];
  }
  const value = (document.settings as unknown as Record<string, unknown>)[target.id];
  if (Array.isArray(value)) {
    const component = target.index === undefined ? undefined : value[target.index];
    return typeof component === 'number' ? component : null;
  }
  return typeof value === 'number' ? value : null;
}

/**
 * Add a key for `target` at `frame` with `value` (default: the document's
 * current value). Returns false when the target is not animatable.
 */
export function addKeyToDraft(
  draft: Draft,
  target: TrackTarget,
  frame: number,
  value?: number | number[],
  ease: TrackEase = 'linear',
): boolean {
  const resolved = value ?? currentTargetValue(draft, target);
  if (resolved === null || resolved === undefined) return false;
  const track = ensureTrack(draft, target);
  if (!track) return false;
  const clamped: number | number[] = Array.isArray(resolved)
    ? resolved.map((component) => clampTrackValue(target, component))
    : clampTrackValue(target, resolved);
  setKeyInTrack(track, { frame: Math.max(0, Math.trunc(frame)), value: clamped, ease });
  return true;
}

export function addKey(
  target: TrackTarget,
  frame: number,
  value?: number | number[],
  coalesce?: string,
): boolean {
  if (trackCost(target) === null) return false;
  let added = false;
  useSceneStore.getState().update(
    (draft) => {
      added = addKeyToDraft(draft, target, frame, value);
    },
    coalesce ? { coalesce } : undefined,
  );
  return added;
}

/** Move a key to another frame (replacing a key already there). */
export function moveKeyInDraft(
  draft: Draft,
  trackId: string,
  index: number,
  frame: number,
): number | null {
  const track = animationOf(draft).tracks.find((entry) => entry.id === trackId);
  const key = track?.keys[index];
  if (!track || !key) return null;
  const target = Math.max(0, Math.trunc(frame));
  track.keys.splice(index, 1);
  const moved = { ...key, frame: target };
  setKeyInTrack(track, moved);
  return track.keys.findIndex((entry) => entry.frame === target);
}

/**
 * Move a key to another frame and return its new index (null when the key does
 * not exist). A drag passes the index the drag started on as `dragIndex`, so
 * the whole drag coalesces into one undo step (`key-<track>-<index>`).
 */
export function moveKey(
  trackId: string,
  index: number,
  frame: number,
  dragIndex: number = index,
): number | null {
  let moved: number | null = null;
  useSceneStore.getState().update(
    (draft) => {
      moved = moveKeyInDraft(draft, trackId, index, frame);
    },
    { coalesce: `key-${trackId}-${dragIndex}` },
  );
  return moved;
}

export function setKeyValue(trackId: string, index: number, value: number | number[]): void {
  useSceneStore.getState().update(
    (draft) => {
      const track = animationOf(draft).tracks.find((entry) => entry.id === trackId);
      const key = track?.keys[index];
      if (!track || !key) return;
      key.value = Array.isArray(value)
        ? value.map((component) => clampTrackValue(track.target, component))
        : clampTrackValue(track.target, value);
    },
    { coalesce: `key-value-${trackId}-${index}` },
  );
}

export function setKeyEase(trackId: string, index: number, ease: TrackEase): void {
  useSceneStore.getState().update((draft) => {
    const key = animationOf(draft).tracks.find((entry) => entry.id === trackId)?.keys[index];
    if (key) key.ease = ease;
  });
}

export function deleteKey(trackId: string, index: number): void {
  useSceneStore.getState().update((draft) => {
    const track = animationOf(draft).tracks.find((entry) => entry.id === trackId);
    if (track && track.keys[index]) track.keys.splice(index, 1);
  });
}

export function setTrackEnabled(trackId: string, enabled: boolean): void {
  useSceneStore.getState().update((draft) => {
    const track = animationOf(draft).tracks.find((entry) => entry.id === trackId);
    if (track) track.enabled = enabled;
  });
}

/** Remove a track; an empty animation block is removed with the last track. */
export function removeTrack(trackId: string): void {
  useSceneStore.getState().update((draft) => {
    if (!draft.animation) return;
    draft.animation.tracks = draft.animation.tracks.filter((entry) => entry.id !== trackId);
    if (draft.animation.tracks.length === 0 && Object.keys(draft.animation).length === 1) {
      delete draft.animation;
    }
  });
}

/**
 * Add several tracks at once (a preset) as one undo step. A track for a target
 * that already has one replaces its keys.
 */
export function addTracks(
  tracks: readonly { target: TrackTarget; keys: readonly TrackKey[] }[],
): number {
  let added = 0;
  useSceneStore.getState().update((draft) => {
    for (const entry of tracks) {
      const track = ensureTrack(draft, entry.target);
      if (!track) continue;
      track.keys = entry.keys.map((key) => structuredClone(key) as TrackKey);
      track.enabled = true;
      added += 1;
    }
  });
  return added;
}

export function clearTracks(): void {
  useSceneStore.getState().update((draft) => {
    delete draft.animation;
  });
}
