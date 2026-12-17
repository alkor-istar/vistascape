/**
 * Preferences of the material quick-tweak toolbar: whether it is shown and
 * which viewport edge it is docked to.
 *
 * Like the theme and the feature switches these live in localStorage, not in
 * the scene: they apply before a landscape is open and never enter the
 * document or its undo history.
 */
import { useSyncExternalStore } from 'react';

export type ToolbarDock = 'top' | 'bottom' | 'left' | 'right';

export const TOOLBAR_DOCKS: readonly ToolbarDock[] = ['bottom', 'left', 'top', 'right'];

export interface MaterialToolbarPrefs {
  visible: boolean;
  dock: ToolbarDock;
}

export const DEFAULT_TOOLBAR_PREFS: MaterialToolbarPrefs = Object.freeze({
  visible: false,
  dock: 'bottom',
});

export const TOOLBAR_STORAGE_KEY = 'vistascape.materialToolbar';

function parse(raw: string | null): MaterialToolbarPrefs {
  if (!raw) return DEFAULT_TOOLBAR_PREFS;
  try {
    const value = JSON.parse(raw) as Record<string, unknown> | null;
    if (!value || typeof value !== 'object') return DEFAULT_TOOLBAR_PREFS;
    const dock = TOOLBAR_DOCKS.find((entry) => entry === value.dock);
    return { visible: value.visible === true, dock: dock ?? DEFAULT_TOOLBAR_PREFS.dock };
  } catch {
    return DEFAULT_TOOLBAR_PREFS;
  }
}

function read(): MaterialToolbarPrefs {
  try {
    return parse(globalThis.localStorage?.getItem(TOOLBAR_STORAGE_KEY) ?? null);
  } catch {
    return DEFAULT_TOOLBAR_PREFS;
  }
}

let current: MaterialToolbarPrefs = read();
const listeners = new Set<() => void>();

export function getToolbarPrefs(): MaterialToolbarPrefs {
  return current;
}

export function setToolbarPrefs(patch: Partial<MaterialToolbarPrefs>): void {
  const next = { ...current, ...patch };
  if (next.visible === current.visible && next.dock === current.dock) return;
  current = next;
  try {
    globalThis.localStorage?.setItem(TOOLBAR_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Private mode: the in-memory value still applies.
  }
  for (const listener of listeners) listener();
}

export function toggleToolbar(): void {
  setToolbarPrefs({ visible: !current.visible });
}

/** Move the toolbar to the next edge (bottom, left, top, right). */
export function cycleToolbarDock(): void {
  const index = TOOLBAR_DOCKS.indexOf(current.dock);
  setToolbarPrefs({ dock: TOOLBAR_DOCKS[(index + 1) % TOOLBAR_DOCKS.length]! });
}

/** Re-read storage (tests). */
export function reloadToolbarPrefs(): void {
  current = read();
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useToolbarPrefs(): MaterialToolbarPrefs {
  return useSyncExternalStore(subscribe, getToolbarPrefs, getToolbarPrefs);
}
