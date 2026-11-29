/**
 * File-menu load sequencing (`useSceneFile`):
 *
 * - Load Color Scheme applies the colour table to the *current* document as
 *   one colours-only undo step, so edits made while the file was parsed survive
 *   (F5 semantics: colour table + attributes only).
 * - Loads are one at a time: a second load while one is in flight is refused
 *   (it cannot install over the first, nor the first over it), and `busy` stays
 *   set until the last guarded action ends.
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { applyColourSchemeToStore, useSceneFile } from '@/app/useSceneFile';
import { createDefaultDocument } from '@/scene/document';
import { createSceneStore, selectCanUndoTerrain } from '@/scene/store';
import type { ParsedV4s } from '@/scene/v4s';

const pending: Array<{ reject: (error: Error) => void }> = [];

vi.mock('@/io/fileAccess', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    openFile: () =>
      new Promise((_resolve, reject) => {
        pending.push({ reject });
      }),
  };
});

describe('Load Color Scheme onto the live store', () => {
  it('touches only the colours and keeps edits made during the parse', () => {
    const store = createSceneStore(createDefaultDocument());
    // An edit lands while the kernel parses the scheme.
    store.getState().update((draft) => {
      draft.settings.haze = 42;
    });
    const before = store.getState().revisions;
    const parsed = {
      meta: { colors: { entries: [[0, 11, 22, 33]] } },
      grids: [],
    } as unknown as ParsedV4s;
    applyColourSchemeToStore(parsed, store);

    const state = store.getState();
    expect(state.document.settings.haze).toBe(42);
    expect(state.document.colours.slots[0]!.rgb).toEqual([11, 22, 33]);
    expect(state.revisions).toEqual({ ...before, colours: before.colours + 1 });
    expect(state.past).toHaveLength(2);
    expect(selectCanUndoTerrain(state)).toBe(false);
    state.undo();
    expect(store.getState().document.settings.haze).toBe(42);
  });
});

describe('load sequencing', () => {
  it('refuses a second load while one is in flight and keeps busy until it ends', async () => {
    const { result } = renderHook(() => useSceneFile());
    let first!: Promise<void>;
    act(() => {
      first = result.current.openLandscape();
    });
    await waitFor(() => expect(result.current.busy).toBe(true));
    expect(pending).toHaveLength(1);

    await act(async () => {
      await result.current.openLandscape();
    });
    // The second load never started (no second picker) and did not clear busy.
    expect(pending).toHaveLength(1);
    expect(result.current.error).toContain('another load is still in progress');
    expect(result.current.busy).toBe(true);

    await act(async () => {
      pending[0]!.reject(new Error('network down'));
      await first;
    });
    expect(result.current.busy).toBe(false);
    expect(result.current.error).toContain('network down');
  });
});
