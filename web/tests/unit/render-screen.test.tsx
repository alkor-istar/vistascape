import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { RenderScreen } from '@/screens/RenderScreen';

import { renderWithTheme } from './helpers';

describe('Render screen', () => {
  it('states the final decision instead of a milestone', () => {
    renderWithTheme(<RenderScreen />);

    expect(screen.getByText('Render')).toBeInTheDocument();
    expect(
      screen.getByText(
        "Rendering is the toolbar's Render button; the finished frame opens in the Image window (port-plan §6).",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText('M8')).not.toBeInTheDocument();
  });
});
