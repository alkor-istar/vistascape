/**
 * The Light screen's Enhanced bloom controls write the `bloom` port setting
 * through the store (one undoable edit each) and stay hidden in Classic.
 */
import { allEnhancedToggles } from '@/render/features';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { DEFAULT_FEATURE_SETTINGS, setFeatureSettings } from '@/app/featureSettings';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import { LightScreen } from '@/screens/LightScreen';

import { renderWithTheme } from './helpers';

afterEach(() => {
  act(() => setFeatureSettings(DEFAULT_FEATURE_SETTINGS));
  useSceneStore.getState().replaceDocument(createDefaultDocument());
});

describe('Light screen bloom', () => {
  it('is hidden while Enhanced is off', () => {
    renderWithTheme(<LightScreen />);
    expect(screen.queryByLabelText('Bloom intensity value')).toBeNull();
  });

  it('edits intensity, threshold and radius, clamped, keeping the other two', async () => {
    act(() => setFeatureSettings({ enhanced: true, toggles: allEnhancedToggles() }));
    useSceneStore.getState().replaceDocument(createDefaultDocument());
    const user = userEvent.setup();
    renderWithTheme(<LightScreen />);
    const intensity = screen.getByLabelText('Bloom intensity value');
    await user.clear(intensity);
    await user.type(intensity, '0.2{Enter}');
    expect(useSceneStore.getState().document.settings.bloom).toEqual([0.2, 0, 1]);
    const threshold = screen.getByLabelText('Bloom threshold value');
    await user.clear(threshold);
    await user.type(threshold, '1.5{Enter}');
    const radius = screen.getByLabelText('Bloom radius value');
    await user.clear(radius);
    await user.type(radius, '3{Enter}');
    expect(useSceneStore.getState().document.settings.bloom).toEqual([0.2, 1.5, 3]);
    useSceneStore.getState().undo();
    expect(useSceneStore.getState().document.settings.bloom).toEqual([0.2, 1.5, 1]);
  });
});
