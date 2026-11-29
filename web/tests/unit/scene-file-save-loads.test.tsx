/**
 * Save Landscape versus a load (`useSceneFile`): the save picker and the
 * archive write can run while Open/New replaces the document. The save must
 * then leave the newly loaded document alone instead of stamping it with the
 * old file name and revision.
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { useSceneFile } from '@/app/useSceneFile';
import type * as FileAccessModule from '@/io/fileAccess';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';

const mocks = vi.hoisted(() => ({
  saveFile:
    vi.fn<
      (
        name: string,
        bytes: Uint8Array,
        accept: string,
        description: string,
      ) => Promise<string | null>
    >(),
}));

vi.mock('@/io/fileAccess', async (importOriginal) => {
  const actual = await importOriginal<typeof FileAccessModule>();
  return { ...actual, saveFile: mocks.saveFile };
});

describe('Save Landscape while a load happens', () => {
  it('does not mark the newly loaded document saved', async () => {
    useSceneStore.getState().replaceDocument(createDefaultDocument(), 'before.vscape');
    let resolveSave!: (name: string | null) => void;
    mocks.saveFile.mockImplementation(
      () =>
        new Promise<string | null>((resolve) => {
          resolveSave = resolve;
        }),
    );

    const { result } = renderHook(() => useSceneFile());
    let save!: Promise<void>;
    act(() => {
      save = result.current.saveLandscape();
    });
    await waitFor(() => expect(mocks.saveFile).toHaveBeenCalled());

    // Open another file while the save is still in the picker.
    act(() => {
      useSceneStore.getState().replaceDocument(createDefaultDocument(), 'after.vscape');
    });
    const loaded = useSceneStore.getState();

    await act(async () => {
      resolveSave('before.vscape');
      await save;
    });

    const state = useSceneStore.getState();
    expect(state.fileName).toBe('after.vscape');
    expect(state.savedRevision).toBe(loaded.savedRevision);
    expect(state.isDirty()).toBe(false);
  });

  it('still marks the open document saved when nothing loads', async () => {
    useSceneStore.getState().replaceDocument(createDefaultDocument(), 'scene.vscape');
    mocks.saveFile.mockResolvedValue('scene.vscape');

    const { result } = renderHook(() => useSceneFile());
    await act(async () => {
      await result.current.saveLandscape();
    });

    const state = useSceneStore.getState();
    expect(state.fileName).toBe('scene.vscape');
    expect(state.isDirty()).toBe(false);
  });
});
