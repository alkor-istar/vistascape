/**
 * The user's looks in the browser (usability plan U7), through an in-memory
 * storage backend, and the Looks actions that sit on it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  deleteUserLook,
  ensureUserLooks,
  importLooksFromText,
  renameUserLook,
  saveCurrentLook,
  useLooksUi,
} from '@/app/looks';
import { loadUserLooks, saveUserLooks, setLookStorage } from '@/io/lookStore';
import { createDefaultDocument } from '@/scene/document';
import { BUILTIN_LOOKS, serializeVsLook } from '@/scene/lookPresets';
import { useSceneStore } from '@/scene/store';

let saved: unknown;

beforeEach(() => {
  saved = undefined;
  setLookStorage({
    read: async () => saved,
    write: async (value) => {
      saved = value;
    },
  });
  useLooksUi.setState({ userLooks: [], loaded: false, selected: null });
  useSceneStore.getState().replaceDocument(createDefaultDocument());
});

afterEach(() => setLookStorage(null));

describe('look storage', () => {
  it('reads nothing as no looks and drops malformed or duplicate entries', async () => {
    expect(await loadUserLooks()).toEqual([]);
    saved = [
      { id: 'a', label: 'A', settings: { haze: 4 } },
      { id: 'a', label: 'again', settings: {} },
      'junk',
      { label: 'no id' },
    ];
    expect(await loadUserLooks()).toEqual([{ id: 'a', label: 'A', settings: { haze: 4 } }]);
  });

  it('round-trips saved looks', async () => {
    await saveUserLooks([BUILTIN_LOOKS[0]!]);
    expect(await loadUserLooks()).toEqual([BUILTIN_LOOKS[0]]);
  });

  it('treats an unreadable backend as empty', async () => {
    setLookStorage({
      read: async () => {
        throw new Error('blocked');
      },
      write: async () => undefined,
    });
    expect(await loadUserLooks()).toEqual([]);
  });
});

describe('looks actions', () => {
  it('saves the current scene as a look, with a unique id, and persists it', async () => {
    useSceneStore.getState().update((draft) => {
      draft.settings.haze = 321;
    });
    const first = await saveCurrentLook('Dusk');
    const second = await saveCurrentLook('Dusk');
    expect(first.id).toBe('user-dusk');
    expect(second.id).toBe('user-dusk-2');
    expect(first.settings.haze).toBe(321);
    expect((saved as { id: string }[]).map((look) => look.id)).toEqual([
      'user-dusk',
      'user-dusk-2',
    ]);
    expect(useLooksUi.getState().selected).toBe('user-dusk-2');
  });

  it('does not touch the document or the undo history', async () => {
    const past = useSceneStore.getState().past.length;
    await saveCurrentLook('Quiet');
    expect(useSceneStore.getState().past).toHaveLength(past);
  });

  it('renames and deletes user looks but never the bundled ones', async () => {
    const mine = await saveCurrentLook('Mine');
    await renameUserLook(mine.id, 'Renamed');
    expect(useLooksUi.getState().userLooks[0]!.label).toBe('Renamed');
    await renameUserLook('golden-hour', 'Nope');
    await deleteUserLook('golden-hour');
    await deleteUserLook(mine.id);
    expect(useLooksUi.getState().userLooks).toEqual([]);
    expect(saved).toEqual([]);
  });

  it('imports a .vslook file, renaming ids that collide with bundled looks', async () => {
    const text = serializeVsLook([BUILTIN_LOOKS[0]!]);
    expect(await importLooksFromText(text)).toBe(1);
    const [imported] = useLooksUi.getState().userLooks;
    expect(imported!.id).not.toBe('golden-hour');
    expect(imported!.label).toBe('Golden hour');
    await expect(importLooksFromText('{}')).rejects.toThrow();
  });

  it('loads the saved looks once', async () => {
    saved = [{ id: 'k', label: 'K', settings: {} }];
    await ensureUserLooks();
    expect(useLooksUi.getState().userLooks).toHaveLength(1);
    saved = [];
    await ensureUserLooks();
    expect(useLooksUi.getState().userLooks).toHaveLength(1);
  });
});
