/**
 * File ▸ Settings… — app-level feature switches.
 *
 * Experimental gates the OhMyGod landscape tier (hidden by default); Enhanced
 * unlocks the Enhanced feature set, whose first visible option is the smooth
 * shading toggle on the Shading screen's 3D surface detail group.
 */
import { act, cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_TILE_TEMPLATE } from '@/io/onlineTiles';
import { SettingsDialog } from '@/app/SettingsDialog';
import {
  DEFAULT_FEATURE_SETTINGS,
  getFeatureSettings,
  isEnhancedToggleOn,
  setEnhancedToggle,
  setFeatureSettings,
  subscribeFeatureSettings,
} from '@/app/featureSettings';
import { CreationScreen } from '@/screens/CreationScreen';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import { resetTerrainRuntime } from '@/scene/terrainRuntime';

import { renderWithTheme } from './helpers';

const STORAGE_KEY = 'vistascape.feature-settings';
const OH_MY_GOD = 'OhMyGod 4098² (experimental, ~34 MB)';

afterEach(() => {
  cleanup();
  setFeatureSettings(DEFAULT_FEATURE_SETTINGS);
  globalThis.localStorage?.removeItem(STORAGE_KEY);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
});

/** The opt-in online tile fetch (U9) is off, with no template, by default. */
const ONLINE_DEFAULTS = { onlineDem: true, demTileTemplate: DEFAULT_TILE_TEMPLATE };

describe('feature settings store', () => {
  it('starts with both switches off', () => {
    expect(getFeatureSettings()).toEqual({
      experimental: false,
      enhanced: false,
      toggles: {},
      ...ONLINE_DEFAULTS,
    });
  });

  it('persists each switch to localStorage and notifies subscribers', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeFeatureSettings(listener);

    setFeatureSettings({ experimental: true });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getFeatureSettings()).toEqual({
      experimental: true,
      enhanced: false,
      toggles: {},
      ...ONLINE_DEFAULTS,
    });
    expect(JSON.parse(globalThis.localStorage.getItem(STORAGE_KEY) ?? '{}')).toEqual({
      experimental: true,
      enhanced: false,
      toggles: {},
      ...ONLINE_DEFAULTS,
    });

    setFeatureSettings({ enhanced: true });
    expect(getFeatureSettings()).toEqual({
      experimental: true,
      enhanced: true,
      toggles: {},
      ...ONLINE_DEFAULTS,
    });
    expect(JSON.parse(globalThis.localStorage.getItem(STORAGE_KEY) ?? '{}')).toEqual({
      experimental: true,
      enhanced: true,
      toggles: {},
      ...ONLINE_DEFAULTS,
    });
    expect(listener).toHaveBeenCalledTimes(2);

    // An unchanged write notifies nobody.
    setFeatureSettings({ enhanced: true });
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });
});

describe('per-feature switches', () => {
  it('start off, persist and only notify on a real change', () => {
    expect(getFeatureSettings().toggles).toEqual({});
    const listener = vi.fn();
    const unsubscribe = subscribeFeatureSettings(listener);
    setEnhancedToggle('volumetricClouds', true);
    expect(getFeatureSettings().toggles.volumetricClouds).toBe(true);
    expect(JSON.parse(globalThis.localStorage.getItem(STORAGE_KEY) ?? '{}').toggles).toEqual({
      volumetricClouds: true,
    });
    setEnhancedToggle('volumetricClouds', true);
    expect(listener).toHaveBeenCalledTimes(1);
    // On only counts while Enhanced is on too.
    expect(isEnhancedToggleOn(getFeatureSettings(), 'volumetricClouds')).toBe(false);
    setFeatureSettings({ enhanced: true });
    expect(isEnhancedToggleOn(getFeatureSettings(), 'volumetricClouds')).toBe(true);
    unsubscribe();
  });
});

describe('Settings dialog', () => {
  it('shows both switches off and turns them on independently', async () => {
    const user = userEvent.setup();
    renderWithTheme(
      <SettingsDialog
        open
        onClose={() => undefined}
        themePreference="system"
        onThemeChange={() => undefined}
      />,
    );

    const experimental = screen.getByRole('checkbox', {
      name: 'Enable experimental features',
    });
    const enhanced = screen.getByRole('checkbox', { name: 'Enable enhanced features' });
    expect(experimental).not.toBeChecked();
    expect(enhanced).not.toBeChecked();

    await user.click(experimental);
    expect(experimental).toBeChecked();
    expect(enhanced).not.toBeChecked();
    expect(getFeatureSettings()).toEqual({
      experimental: true,
      enhanced: false,
      toggles: {},
      ...ONLINE_DEFAULTS,
    });

    await user.click(enhanced);
    expect(getFeatureSettings()).toEqual({
      experimental: true,
      enhanced: true,
      toggles: {},
      ...ONLINE_DEFAULTS,
    });
  });

  it('explains that each Enhanced feature has its own switch', () => {
    renderWithTheme(
      <SettingsDialog
        open
        onClose={() => undefined}
        themePreference="system"
        onThemeChange={() => undefined}
      />,
    );
    expect(screen.getByText(/Makes the Enhanced switches available/)).toBeInTheDocument();
    expect(screen.getByText(/own switch in the panel it affects/)).toBeInTheDocument();
  });
});

describe('Creation screen experimental tier', () => {
  it('hides OhMyGod until experimental features are enabled', () => {
    renderWithTheme(<CreationScreen />);
    expect(screen.queryByLabelText(OH_MY_GOD)).toBeNull();
    // The ordinary tiers stay available.
    expect(screen.getByLabelText('Landscape size')).toHaveTextContent('Small 258×258');

    act(() => setFeatureSettings({ experimental: true }));
    expect(screen.getByLabelText(OH_MY_GOD)).toBeInTheDocument();

    act(() => setFeatureSettings({ experimental: false }));
    expect(screen.queryByLabelText(OH_MY_GOD)).toBeNull();
  });

  it('hides OhMyGod and falls back to Mega when the switch is turned off', async () => {
    setFeatureSettings({ experimental: true });
    const user = userEvent.setup();
    renderWithTheme(<CreationScreen />);

    await user.click(screen.getByLabelText(OH_MY_GOD));
    expect(screen.getByLabelText(OH_MY_GOD)).toBeChecked();

    act(() => setFeatureSettings({ experimental: false }));

    // The tier is not merely hidden from the toggle: it also leaves the draft,
    // so the size dropdown cannot show an option it does not offer.
    expect(screen.queryByLabelText(OH_MY_GOD)).toBeNull();
    expect(screen.getByLabelText('Landscape size')).toHaveTextContent('Mega 2050×2050');
  });
});
