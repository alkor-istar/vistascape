/**
 * The Looks panel (usability plan U7): bundled looks listed, hover previews
 * through the transient override, a click applies one undo step, and the
 * palette offers "Look: ..." entries.
 */
import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { useLooksUi } from '@/app/looks';
import { setLookStorage } from '@/io/lookStore';
import { getLookOverride, setLookOverride } from '@/render/lookOverride';
import { createDefaultDocument } from '@/scene/document';
import { BUILTIN_LOOKS } from '@/scene/lookPresets';
import { useSceneStore } from '@/scene/store';
import { LooksPanel, lookPaletteEntries } from '@/screens/looks/LooksPanel';

import { renderWithTheme } from './helpers';

beforeEach(() => {
  setLookStorage({ read: async () => [], write: async () => undefined });
  useLooksUi.setState({ open: true, userLooks: [], loaded: false, selected: null, compare: null });
  act(() => useSceneStore.getState().replaceDocument(createDefaultDocument()));
});

afterEach(() => {
  setLookStorage(null);
  useLooksUi.setState({ open: false, compare: null });
  setLookOverride(null, {});
});

describe('Looks panel', () => {
  it('lists the bundled looks', async () => {
    renderWithTheme(<LooksPanel />);
    for (const look of BUILTIN_LOOKS) {
      expect(await screen.findByRole('listitem', { name: `Look ${look.label}` })).toBeTruthy();
    }
  });

  it('previews on hover without touching the document, and clears on leave', async () => {
    renderWithTheme(<LooksPanel />);
    const card = await screen.findByRole('listitem', { name: 'Look Overcast' });
    const before = useSceneStore.getState().document;
    fireEvent.mouseEnter(card);
    expect(getLookOverride()?.id).toBe('overcast');
    expect(useSceneStore.getState().document).toBe(before);
    expect(useSceneStore.getState().past).toHaveLength(0);
    fireEvent.mouseLeave(card);
    expect(getLookOverride()).toBeNull();
  });

  it('applies on click as one undo step, and Ctrl+Z restores the scene', async () => {
    renderWithTheme(<LooksPanel />);
    const card = await screen.findByRole('listitem', { name: 'Look Overcast' });
    const original = structuredClone(useSceneStore.getState().document.settings);
    fireEvent.mouseEnter(card);
    await act(async () => {
      fireEvent.click(card);
    });
    const state = useSceneStore.getState();
    expect(state.past).toHaveLength(1);
    expect(state.document.settings.shadows).toBe(0);
    expect(getLookOverride()).toBeNull();
    act(() => state.undo());
    expect(useSceneStore.getState().document.settings).toEqual(original);
  });

  it('keeps locked slots when applying', async () => {
    act(() =>
      useSceneStore.getState().update((draft) => {
        draft.materials = { locked: [33] };
      }),
    );
    const sky = [...useSceneStore.getState().document.colours.slots[33]!.rgb];
    renderWithTheme(<LooksPanel />);
    await act(async () => {
      fireEvent.click(await screen.findByRole('listitem', { name: 'Look Night' }));
    });
    expect(useSceneStore.getState().document.colours.slots[33]!.rgb).toEqual(sky);
    expect(useSceneStore.getState().document.colours.slots[32]!.rgb).toEqual([18, 26, 56]);
  });
});

describe('look palette entries', () => {
  it('offers the panel and one entry per look', () => {
    const entries = lookPaletteEntries([{ id: 'user-x', label: 'Mine', settings: {} }]);
    const titles = entries.map((entry) => entry.title);
    expect(titles).toContain('Looks panel');
    expect(titles).toContain('Look: Golden hour');
    expect(titles).toContain('Look: Mine');
    expect(entries.filter((entry) => entry.kind === 'look')).toHaveLength(BUILTIN_LOOKS.length + 1);
  });

  it('runs a look as one undo step', () => {
    const entry = lookPaletteEntries([]).find((item) => item.id === 'look:night')!;
    act(() => entry.run({} as never, { jump: false }));
    expect(useSceneStore.getState().past).toHaveLength(1);
    expect(useSceneStore.getState().document.settings.sun_declination).toBe(2);
  });
});
