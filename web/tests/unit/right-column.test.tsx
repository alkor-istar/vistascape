/**
 * The right column as one page per group: every screen in the group is an
 * accordion section, stacked in order and open together, instead of a row of
 * sub-tabs.
 */
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { RightColumn } from '@/app/layout/RightColumn';
import { screenDefinitions, screenGroups } from '@/screens';

import { renderWithTheme } from './helpers';

const landscape = screenGroups.find((group) => group.id === 'landscape')!;

function renderLandscape(onScreenChange = vi.fn()) {
  renderWithTheme(
    <RightColumn
      group={landscape}
      activeScreenId="tree"
      onGroupChange={vi.fn()}
      onScreenChange={onScreenChange}
    />,
  );
  return onScreenChange;
}

describe('RightColumn', () => {
  it('stacks the group screens as sections in page order, with only the first open', () => {
    renderLandscape();

    const labels = landscape.screens.map((id) =>
      screen.getByRole('button', { name: screenDefinitions[id].label }),
    );
    expect(labels.map((header) => header.textContent)).toEqual([
      '▾Tree',
      '▸Texture',
      '▸Light',
      '▸Sky',
      '▸Objects',
    ]);
    expect(labels[0]).toHaveAttribute('aria-expanded', 'true');
    for (const header of labels.slice(1)) {
      expect(header).toHaveAttribute('aria-expanded', 'false');
    }
    expect(labels[0]!.closest('section')).toHaveAttribute('aria-current', 'true');
  });

  it('expands and collapses sections independently', async () => {
    const user = userEvent.setup();
    const onScreenChange = renderLandscape();
    const tree = screen.getByRole('button', { name: 'Tree' });
    const texture = screen.getByRole('button', { name: 'Texture' });

    await user.click(texture);
    expect(texture).toHaveAttribute('aria-expanded', 'true');
    expect(tree).toHaveAttribute('aria-expanded', 'true');
    // Opening a section makes it the current one.
    expect(onScreenChange).toHaveBeenCalledWith('texture');

    await user.click(tree);
    expect(tree).toHaveAttribute('aria-expanded', 'false');
    expect(texture).toHaveAttribute('aria-expanded', 'true');
  });
});
