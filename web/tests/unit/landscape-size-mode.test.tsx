/**
 * T14 — the Landscape Size Panel's size **mode** (`landscape_size_mode`):
 * 1 = Automatic (a loaded landscape picks the grid size), 2 =
 * Fixed (a larger file is rejected, a smaller one gets the Manual/Auto
 * placement prompt).
 *
 * The renderer's *Automatic!* button (0x423) stores 1 and **every** size
 * button stores 2 — even the tier already in use — with no size change needed
 *.
 * VistaScape's Creation screen mirrors both writes, each as one undo step. Its
 * size control is a dropdown, which only emits a change for a different tier;
 * the dedicated Size mode control writes either value directly.
 */
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { DEFAULT_FEATURE_SETTINGS, setFeatureSettings } from '@/app/featureSettings';
import { CreationScreen } from '@/screens/CreationScreen';
import { createDefaultDocument } from '@/scene/document';
import {
  assertFixedSizeFit,
  LANDSCAPE_SIZE_AUTOMATIC,
  LANDSCAPE_SIZE_FIXED,
} from '@/scene/landscapeSize';
import { useSceneStore } from '@/scene/store';
import { resetTerrainBrush } from '@/scene/terrainBrush';
import { resetTerrainRuntime } from '@/scene/terrainRuntime';
import { useUiStore } from '@/scene/uiState';

import { renderWithTheme } from './helpers';

const settings = () => useSceneStore.getState().document.settings;
const pastLength = () => useSceneStore.getState().past.length;

afterEach(() => {
  setFeatureSettings(DEFAULT_FEATURE_SETTINGS);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  resetTerrainBrush();
  useUiStore.setState({ placement: 'none', pathTool: 'none', brush: 'none' });
});

async function choose(
  user: ReturnType<typeof userEvent.setup>,
  label: string,
  option: string,
): Promise<void> {
  await user.click(screen.getByLabelText(label));
  await user.click(screen.getByRole('option', { name: option }));
}

describe('Creation screen size mode (T14)', () => {
  it('shows Automatic for a new scene and writes each mode change as one undo step', async () => {
    const user = userEvent.setup();
    renderWithTheme(<CreationScreen />);

    expect(screen.getByLabelText('Landscape size mode')).toHaveTextContent('Automatic');
    expect(settings().landscape_size_mode).toBe(LANDSCAPE_SIZE_AUTOMATIC);
    expect(pastLength()).toBe(0);

    await choose(user, 'Landscape size mode', 'Fixed');
    expect(settings().landscape_size_mode).toBe(LANDSCAPE_SIZE_FIXED);
    expect(pastLength()).toBe(1);
    expect(screen.getByLabelText('Landscape size mode')).toHaveTextContent('Fixed');

    await choose(user, 'Landscape size mode', 'Automatic');
    expect(settings().landscape_size_mode).toBe(LANDSCAPE_SIZE_AUTOMATIC);
    expect(pastLength()).toBe(2);

    // One step each: a single undo comes back to the other mode.
    act(() => useSceneStore.getState().undo());
    expect(settings().landscape_size_mode).toBe(LANDSCAPE_SIZE_FIXED);
  });

  it('switches to Fixed when a size is picked', async () => {
    const user = userEvent.setup();
    renderWithTheme(<CreationScreen />);

    await choose(user, 'Landscape size', 'Large 514×514');
    expect(settings().landscape_size_mode).toBe(LANDSCAPE_SIZE_FIXED);
    expect(pastLength()).toBe(1);
    expect(screen.getByLabelText('Landscape size mode')).toHaveTextContent('Fixed');

    // A later pick changes only the draft size: the mode is already Fixed, so
    // there is nothing more to record in the undo history.
    await choose(user, 'Landscape size', 'Huge 1026×1026');
    expect(settings().landscape_size_mode).toBe(LANDSCAPE_SIZE_FIXED);
    expect(pastLength()).toBe(1);
  });

  it('treats the experimental OhMyGod tier as a size pick too', async () => {
    setFeatureSettings({ experimental: true });
    const user = userEvent.setup();
    renderWithTheme(<CreationScreen />);

    await user.click(screen.getByLabelText('OhMyGod 4098² (experimental, ~34 MB)'));
    expect(settings().landscape_size_mode).toBe(LANDSCAPE_SIZE_FIXED);
    expect(pastLength()).toBe(1);
  });

  it("shows a loaded scene's Fixed mode and switches it back to Automatic", async () => {
    const loaded = createDefaultDocument();
    loaded.settings.landscape_size_mode = LANDSCAPE_SIZE_FIXED;
    act(() => useSceneStore.getState().replaceDocument(loaded));

    const user = userEvent.setup();
    renderWithTheme(<CreationScreen />);
    expect(screen.getByLabelText('Landscape size mode')).toHaveTextContent('Fixed');

    await choose(user, 'Landscape size mode', 'Automatic');
    expect(settings().landscape_size_mode).toBe(LANDSCAPE_SIZE_AUTOMATIC);
    expect(pastLength()).toBe(1);
  });
});

describe('fixed-size fit check', () => {
  it('rejects a larger grid only in Fixed mode', () => {
    const base = createDefaultDocument();
    expect(base.settings.grid_size).toEqual([258, 258]);

    // Automatic (the default) re-sizes the grid to the file.
    expect(() => assertFixedSizeFit(base, 514, 514)).not.toThrow();

    base.settings.landscape_size_mode = LANDSCAPE_SIZE_FIXED;
    expect(() => assertFixedSizeFit(base, 514, 514)).toThrow(
      /larger than the fixed landscape \(258 × 258\); switch Landscape size to Automatic/,
    );
    // Either axis alone is enough to reject, and a fit (or smaller) grid is
    // allowed to continue to the Manual/Auto placement prompt.
    expect(() => assertFixedSizeFit(base, 514, 200)).toThrow();
    expect(() => assertFixedSizeFit(base, 200, 514)).toThrow();
    expect(() => assertFixedSizeFit(base, 200, 200)).not.toThrow();
    expect(() => assertFixedSizeFit(base, 258, 258)).not.toThrow();

    base.settings.landscape_size_mode = LANDSCAPE_SIZE_AUTOMATIC;
    expect(() => assertFixedSizeFit(base, 2050, 2050)).not.toThrow();
  });
});
