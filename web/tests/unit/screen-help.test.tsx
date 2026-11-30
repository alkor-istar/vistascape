/**
 * Per-screen help: every section header has a labelled `?` button, the dialog
 * carries the registry copy and a link to the matching local user-guide
 * section, and asking for help never toggles the section itself.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { RightColumn } from '@/app/layout/RightColumn';
import { screenDefinitions, screenGroups } from '@/screens';

import { renderWithTheme } from './helpers';

const landscape = screenGroups.find((group) => group.id === 'landscape')!;

/** The GitHub-style anchor for a Markdown heading (enough for this guide). */
function headingAnchor(heading: string): string {
  return heading
    .replace(/^#+\s*/, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
}

function renderLandscape() {
  renderWithTheme(
    <RightColumn
      group={landscape}
      activeScreenId="tree"
      onGroupChange={vi.fn()}
      onScreenChange={vi.fn()}
    />,
  );
}

describe('per-screen help', () => {
  it('links every screen to a real section of the local user guide', () => {
    const guide = readFileSync(resolve(process.cwd(), '../docs/user-guide.md'), 'utf8');
    const anchors = new Set(
      guide
        .split('\n')
        .filter((line) => /^#{1,6}\s/.test(line))
        .map(headingAnchor),
    );
    for (const definition of Object.values(screenDefinitions)) {
      expect(
        anchors.has(definition.guideAnchor),
        `docs/user-guide.md has no section for ${definition.id} (${definition.guideAnchor})`,
      ).toBe(true);
    }
  });

  it('puts a named help button in every section header', () => {
    renderLandscape();
    for (const id of landscape.screens) {
      const definition = screenDefinitions[id];
      expect(screen.getByRole('button', { name: `Help for ${definition.label}` })).toBeVisible();
    }
  });

  it('opens the description and the guide link without toggling the section', async () => {
    const user = userEvent.setup();
    renderLandscape();
    const texture = screen.getByRole('button', { name: 'Texture' });
    const help = screen.getByRole('button', { name: 'Help for Texture' });
    expect(texture).toHaveAttribute('aria-expanded', 'false');

    // The button is a normal keyboard control: focus it and press Enter.
    help.focus();
    await user.keyboard('{Enter}');

    const dialog = await screen.findByRole('dialog', { name: 'Texture help' });
    expect(within(dialog).getByText(screenDefinitions.texture.description)).toBeInTheDocument();
    const link = within(dialog).getByRole('link', { name: 'Open the user guide: Texture' });
    expect(link).toHaveAttribute('href', 'guide.html#texture');
    expect(link).toHaveAttribute('target', '_blank');
    expect(texture).toHaveAttribute('aria-expanded', 'false');

    // Dialog Escape closes the help, and the section stays where it was.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(texture).toHaveAttribute('aria-expanded', 'false');
  });
});

describe('guide page', () => {
  it('renders every screen anchor as a heading id in guide.html', async () => {
    const { renderGuideFile } = await import('../../scripts/guide-html.mjs');
    const html: string = renderGuideFile();
    for (const definition of Object.values(screenDefinitions)) {
      expect(html, definition.id).toContain(`id="${definition.guideAnchor}"`);
    }
    expect(html).not.toContain('**');
  });
});
