/**
 * The Colors dialog's Copy / Swap / Spread workflow
 * § Colors dialog, driven 2026-11-26): pick a slot, press the action, pick the
 * second slot. RGB only — the five attribute bytes stay — across pages, one
 * undo step per action, and an armed state with a Cancel path.
 *
 * The arithmetic itself is pinned by `colour-slot-actions.test.ts`; these cases
 * drive the dialog against the app store and check the workflow and the undo
 * granularity.
 */
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { ColourEditorDialog, type ColourPage } from '@/screens/colours/ColourEditorDialog';
import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';

import { renderWithTheme } from './helpers';

const store = () => useSceneStore.getState();
const slot = (index: number) => {
  const entry = store().document.colours.slots[index];
  if (!entry) throw new Error(`no colour slot ${index}`);
  return entry;
};
const rgb = (index: number) => [...slot(index).rgb];
const attributes = (index: number) => ({ ...slot(index).attributes });

/** Seed the document without leaving a history entry behind. */
function seed(mutate?: (document: SceneDocument) => void): void {
  const document = createDefaultDocument();
  mutate?.(document);
  store().replaceDocument(document);
}

afterEach(() => seed());

/** Startup water page (q2 evidence): 0x32 beach, 0x33..0x37 water 1..5. */
function waterPage(): void {
  seed((document) => {
    document.colours.slots[0x33]!.rgb = [32, 64, 80];
    document.colours.slots[0x34]!.rgb = [64, 96, 112];
    document.colours.slots[0x36]!.rgb = [160, 176, 192];
    document.colours.slots[0x37]!.rgb = [208, 208, 208];
  });
}

async function open(page: ColourPage = 'water'): Promise<void> {
  renderWithTheme(<ColourEditorDialog open onClose={() => {}} initialPage={page} />);
  await screen.findAllByRole('button', { name: /^Select colour / });
}

describe('Colours dialog — Copy', () => {
  it('copies the source RGB onto the destination as one undo step', async () => {
    waterPage();
    const destinationAttributes = attributes(0x36);
    const user = userEvent.setup();
    await open();

    const copy = screen.getByRole('button', { name: 'Copy' });
    expect(copy).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Pick a colour with Select');

    await user.click(screen.getByRole('button', { name: 'Select colour water1' }));
    expect(copy).toBeEnabled();
    expect(screen.getByRole('status')).toHaveTextContent('Selected water1 (#51)');

    await user.click(copy);
    expect(copy).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('status')).toHaveTextContent('Copy from water1 (#51)');

    await user.click(screen.getByRole('button', { name: 'Select colour water4' }));
    expect(rgb(0x36)).toEqual([32, 64, 80]);
    expect(attributes(0x36)).toEqual(destinationAttributes);
    expect(screen.getByRole('status')).toHaveTextContent('Copied water1 (#51) → water4 (#54)');
    expect(store().past).toHaveLength(1);

    store().undo();
    expect(rgb(0x36)).toEqual([160, 176, 192]);
    expect(store().past).toHaveLength(0);
  });

  it('copies across pages (Water 1 → the Sky page’s moon slot 0x4f)', async () => {
    waterPage();
    const user = userEvent.setup();
    await open();

    await user.click(screen.getByRole('button', { name: 'Select colour water1' }));
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    await user.click(screen.getByRole('button', { name: 'Sky & light' }));
    await user.click(await screen.findByRole('button', { name: 'Select colour moon' }));

    expect(rgb(0x4f)).toEqual([32, 64, 80]);
    expect(store().past).toHaveLength(1);
  });
});

describe('Colours dialog — Swap', () => {
  it('exchanges the two RGB triples and keeps the attributes', async () => {
    waterPage();
    const water2Attributes = attributes(0x34);
    const water5Attributes = attributes(0x37);
    const user = userEvent.setup();
    await open();

    await user.click(screen.getByRole('button', { name: 'Select colour water2' }));
    await user.click(screen.getByRole('button', { name: 'Swap' }));
    await user.click(screen.getByRole('button', { name: 'Select colour water5' }));

    expect(rgb(0x34)).toEqual([208, 208, 208]);
    expect(rgb(0x37)).toEqual([64, 96, 112]);
    expect(attributes(0x34)).toEqual(water2Attributes);
    expect(attributes(0x37)).toEqual(water5Attributes);
    expect(screen.getByRole('status')).toHaveTextContent('Swapped water2 (#52) ↔ water5 (#55)');
    expect(store().past).toHaveLength(1);

    store().undo();
    expect(rgb(0x34)).toEqual([64, 96, 112]);
    expect(rgb(0x37)).toEqual([208, 208, 208]);
    expect(store().past).toHaveLength(0);
  });
});

describe('Colours dialog — Spread', () => {
  it('interpolates across a page boundary, keeps the endpoints and is one undo step', async () => {
    seed((document) => {
      document.colours.slots[0x19]!.rgb = [10, 20, 30]; // sky_haze, Sky page
      document.colours.slots[0x26]!.rgb = [100, 140, 60]; // bare1, Ground page
    });
    const skyAttributes = attributes(0x21);
    const before = [rgb(0x1a), rgb(0x1f), rgb(0x25)] as const;
    const user = userEvent.setup();
    await open('sky');

    await user.click(await screen.findByRole('button', { name: 'Select colour sky_haze' }));
    await user.click(screen.getByRole('button', { name: 'Spread' }));
    expect(screen.getByRole('status')).toHaveTextContent('Spread from sky_haze (#25)');
    // The armed action survives the page switch (the renderer spreads across
    // pages); the second slot is picked on the Ground page.
    await user.click(screen.getByRole('button', { name: 'Ground' }));
    await user.click(await screen.findByRole('button', { name: 'Select colour bare1' }));

    // Endpoints kept.
    expect(rgb(0x19)).toEqual([10, 20, 30]);
    expect(rgb(0x26)).toEqual([100, 140, 60]);
    // Slots strictly between, anchored at the higher slot id (n = 13):
    // 0x1a = 100 − trunc(90·12/13), etc.
    expect(rgb(0x1a)).toEqual([17, 30, 33]);
    expect(rgb(0x1f)).toEqual([52, 76, 44]);
    expect(rgb(0x25)).toEqual([94, 131, 58]);
    // Attributes never travel.
    expect(attributes(0x21)).toEqual(skyAttributes);
    expect(screen.getByRole('status')).toHaveTextContent(
      'Spread sky_haze (#25) → bare1 (#38): 12 colours between.',
    );
    expect(store().past).toHaveLength(1);

    store().undo();
    expect(rgb(0x1a)).toEqual(before[0]);
    expect(rgb(0x1f)).toEqual(before[1]);
    expect(rgb(0x25)).toEqual(before[2]);
    expect(rgb(0x19)).toEqual([10, 20, 30]);
    expect(rgb(0x26)).toEqual([100, 140, 60]);
    expect(store().past).toHaveLength(0);
  });
});

describe('Colours dialog — armed state', () => {
  it('cancel disarms without changing the document', async () => {
    waterPage();
    const user = userEvent.setup();
    await open();
    const copy = screen.getByRole('button', { name: 'Copy' });

    await user.click(screen.getByRole('button', { name: 'Select colour water1' }));
    await user.click(copy);
    expect(copy).toHaveAttribute('aria-pressed', 'true');

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(copy).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('status')).toHaveTextContent('Selected water1 (#51)');

    // The next pick is a plain selection, not a destination.
    await user.click(screen.getByRole('button', { name: 'Select colour water4' }));
    expect(rgb(0x36)).toEqual([160, 176, 192]);
    expect(store().past).toHaveLength(0);
  });

  it('pressing the armed action again cancels it', async () => {
    waterPage();
    const user = userEvent.setup();
    await open();
    const copy = screen.getByRole('button', { name: 'Copy' });

    await user.click(screen.getByRole('button', { name: 'Select colour water1' }));
    await user.click(copy);
    await user.click(copy);
    expect(copy).toHaveAttribute('aria-pressed', 'false');

    await user.click(screen.getByRole('button', { name: 'Select colour water4' }));
    expect(rgb(0x36)).toEqual([160, 176, 192]);
    expect(store().past).toHaveLength(0);
  });

  it('refuses the same slot as the second pick and stays armed', async () => {
    waterPage();
    const user = userEvent.setup();
    await open();
    const copy = screen.getByRole('button', { name: 'Copy' });
    const water1 = screen.getByRole('button', { name: 'Select colour water1' });

    await user.click(water1);
    await user.click(copy);
    await user.click(water1);
    expect(screen.getByRole('status')).toHaveTextContent('needs a second, different colour');
    expect(copy).toHaveAttribute('aria-pressed', 'true');
    expect(rgb(0x33)).toEqual([32, 64, 80]);
    expect(store().past).toHaveLength(0);
  });
});
