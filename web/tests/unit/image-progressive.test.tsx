/**
 * The Image screen's Enhanced progressive-render controls write the
 * `progressive_samples` and `dof` port settings through the store (one
 * undoable edit each) and stay hidden in Classic.
 */
import { allEnhancedToggles } from '@/render/features';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { DEFAULT_FEATURE_SETTINGS, setFeatureSettings } from '@/app/featureSettings';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import { ImageScreen } from '@/screens/ImageScreen';

import { renderWithTheme } from './helpers';

const settings = () => useSceneStore.getState().document.settings;

afterEach(() => {
  act(() => setFeatureSettings(DEFAULT_FEATURE_SETTINGS));
  useSceneStore.getState().replaceDocument(createDefaultDocument());
});

describe('Image screen progressive render', () => {
  it('is hidden while Enhanced is off', () => {
    renderWithTheme(<ImageScreen />);
    expect(screen.queryByLabelText('Progressive passes')).toBeNull();
    expect(screen.queryByLabelText('Lens aperture')).toBeNull();
  });

  it('edits the passes and the lens, clamped, one undo step each', async () => {
    act(() => setFeatureSettings({ enhanced: true, toggles: allEnhancedToggles() }));
    useSceneStore.getState().replaceDocument(createDefaultDocument());
    expect(settings().progressive_samples).toBe(1);
    expect(settings().dof).toEqual([0, 1000]);
    const user = userEvent.setup();
    renderWithTheme(<ImageScreen />);

    const passes = screen.getByLabelText('Progressive passes');
    await user.clear(passes);
    await user.type(passes, '16{Enter}');
    expect(settings().progressive_samples).toBe(16);

    const aperture = screen.getByLabelText('Lens aperture');
    await user.clear(aperture);
    await user.type(aperture, '2.5{Enter}');
    const focus = screen.getByLabelText('Focus distance');
    await user.clear(focus);
    await user.type(focus, '350{Enter}');
    expect(settings().dof).toEqual([2.5, 350]);

    useSceneStore.getState().undo();
    expect(settings().dof).toEqual([2.5, 1000]);
    useSceneStore.getState().undo();
    expect(settings().dof).toEqual([0, 1000]);
    expect(settings().progressive_samples).toBe(16);
  });
});
