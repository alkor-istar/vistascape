/**
 * The Android back button (plan §4.4): every overlay that Escape would close
 * (a sheet, a dialog, a menu sheet, an armed map tool) pushes one history entry
 * while it is open, and a `popstate` (the system Back button, a swipe, or
 * `history.back()`) closes the top overlay instead of leaving the app.
 *
 * Only touch layouts use it (the owners gate on the layout mode), so desktop
 * history is never touched. The entries keep the current URL, including its
 * hash, so `useHashRoute` sees no `hashchange` and routing is unaffected.
 *
 * Ownership rules are the same as for Escape: the stack is ordered like the
 * overlay layer stack (`app/ui/layers.ts`), so Back closes the topmost overlay
 * first, and each owner's `close` is the handler its own Escape rule runs
 * (`dialog-close`, `menu-close`, `placement-cancel`, `topo-brush-end`,
 * `image-close`).
 */
import { useEffect, useLayoutEffect, useRef } from 'react';

interface Entry {
  id: number;
  close: () => void;
}

const stack: Entry[] = [];
/** `history.go(-1)` calls we issued ourselves whose `popstate` must be ignored. */
let ignoredPops = 0;
let installed = false;
let nextId = 1;

const hasHistory = (): boolean =>
  typeof globalThis.history !== 'undefined' && typeof globalThis.addEventListener === 'function';

/** Pushes requested while one of our own `history.go(-1)` traversals was in flight. */
let deferredPushes: (() => void)[] = [];

function flushDeferred(): void {
  const pending = deferredPushes;
  deferredPushes = [];
  for (const push of pending) push();
}

function onPopState(): void {
  if (ignoredPops > 0) {
    ignoredPops -= 1;
    if (ignoredPops === 0) flushDeferred();
    return;
  }
  // A traversal that is not ours (no overlay open) is left alone.
  const top = stack.pop();
  top?.close();
}

function install(): void {
  if (installed || !hasHistory()) return;
  installed = true;
  globalThis.addEventListener('popstate', onPopState);
}

/** The number of overlays currently holding a history entry. */
export function backStackDepth(): number {
  return stack.length;
}

/**
 * Register an open overlay. Returns the release function to call when the
 * overlay closes by itself; releasing also drops the history entry the push
 * made. After a Back press the entry is already gone and release is a no-op.
 */
export function pushBackEntry(close: () => void): () => void {
  if (!hasHistory()) return () => undefined;
  install();
  // A traversal we started is still pending (a dialog closed in the same commit
  // that this overlay opened): pushing now would let that traversal land on the
  // wrong entry, so wait for its popstate.
  if (ignoredPops > 0) {
    let release: () => void = () => {
      cancelled = true;
    };
    let cancelled = false;
    const run = (): void => {
      if (!cancelled) release = pushNow(close);
    };
    deferredPushes.push(run);
    globalThis.setTimeout(() => {
      // go(-1) at the start of history raises no popstate; do not wait forever.
      if (deferredPushes.includes(run)) {
        ignoredPops = 0;
        flushDeferred();
      }
    }, 400);
    return () => release();
  }
  return pushNow(close);
}

function pushNow(close: () => void): () => void {
  const entry: Entry = { id: nextId++, close };
  stack.push(entry);
  const previous = (globalThis.history.state ?? {}) as Record<string, unknown>;
  globalThis.history.pushState({ ...previous, vistascapeBack: entry.id }, '');
  return () => {
    const index = stack.findIndex((candidate) => candidate.id === entry.id);
    if (index < 0) return;
    stack.splice(index, 1);
    ignoredPops += 1;
    globalThis.history.go(-1);
  };
}

/** Test hook: forget every entry and pending traversal. */
export function resetBackStack(): void {
  stack.length = 0;
  ignoredPops = 0;
  deferredPushes = [];
}

/**
 * Holds a back entry while `active`. `onClose` is what Back does (it must
 * close the overlay); it may change between renders without re-pushing.
 */
export function useBackEntry(active: boolean, onClose: () => void): void {
  const closeRef = useRef(onClose);
  useLayoutEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);
  useEffect(() => {
    if (!active) return;
    return pushBackEntry(() => closeRef.current());
  }, [active]);
}
