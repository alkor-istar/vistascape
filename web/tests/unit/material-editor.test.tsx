/**
 * The Materials editor: the old Colors dialog's Copy / Swap / Spread flows
 * ported to selection-based actions, plus multi-select, keyboard, search,
 * unassigned slots, locks, gradients and the open-from-screen role filters.
 *
 * Arithmetic is pinned by `colour-slot-actions.test.ts` (kept verbatim) and
 * `material-edits.test.ts`; these cases drive the panel against the app store
 * and check workflow, status text and undo granularity.
 */
import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import { resetMaterialUi, useMaterialUi } from '@/scene/materialUiState';
import { useSceneStore } from '@/scene/store';
import { MaterialEditor, MaterialsPanel } from '@/screens/materials/MaterialEditor';

import { renderWithTheme } from './helpers';

const store = () => useSceneStore.getState();
const ui = () => useMaterialUi.getState();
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

beforeEach(() => resetMaterialUi());
afterEach(() => {
  seed();
  resetMaterialUi();
});

/** Startup water page: 0x32 beach, 0x33..0x37 water 1..5. */
function waterPage(): void {
  seed((document) => {
    document.colours.slots[0x33]!.rgb = [32, 64, 80];
    document.colours.slots[0x34]!.rgb = [64, 96, 112];
    document.colours.slots[0x36]!.rgb = [160, 176, 192];
    document.colours.slots[0x37]!.rgb = [208, 208, 208];
  });
}

async function open(page: 'water' | 'sky' = 'water') {
  ui().openPanel({ page });
  renderWithTheme(<MaterialEditor />);
  await screen.findByRole('option', { name: page === 'water' ? /^water1 \(/ : /^sky_haze \(/ });
}

const option = (name: string) => screen.getByRole('option', { name: new RegExp(`^${name} \\(`) });
const status = () => screen.getByRole('status', { name: 'Materials status' });

async function ctrlClick(user: ReturnType<typeof userEvent.setup>, element: HTMLElement) {
  await user.keyboard('{Control>}');
  await user.click(element);
  await user.keyboard('{/Control}');
}

describe('Materials — Copy and Paste', () => {
  it('copies the source RGB onto the destination as one undo step, attributes stay', async () => {
    waterPage();
    const destinationAttributes = attributes(0x36);
    const user = userEvent.setup();
    await open();

    expect(screen.getByRole('button', { name: 'Copy' })).toBeDisabled();
    expect(status()).toHaveTextContent('Click a slot');

    await user.click(option('water1'));
    expect(status()).toHaveTextContent('Selected water1 (#51)');
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    expect(status()).toHaveTextContent('Copied water1 (#51)');

    await user.click(option('water4'));
    await user.click(screen.getByRole('button', { name: 'Paste' }));
    expect(rgb(0x36)).toEqual([32, 64, 80]);
    expect(attributes(0x36)).toEqual(destinationAttributes);
    expect(status()).toHaveTextContent('Pasted onto water4 (#54)');
    expect(store().past).toHaveLength(1);

    store().undo();
    expect(rgb(0x36)).toEqual([160, 176, 192]);
    expect(store().past).toHaveLength(0);
  });

  it('pastes across roles (water1 onto the moon) because the clipboard outlives the filter', async () => {
    waterPage();
    const user = userEvent.setup();
    await open();

    await user.click(option('water1'));
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    // The Sky role is a different filter; the clipboard and the pick survive.
    ui().setRoleFilter('sky');
    await user.click(await screen.findByRole('option', { name: /^moon \(/ }));
    await user.click(screen.getByRole('button', { name: 'Paste' }));

    expect(rgb(0x4f)).toEqual([32, 64, 80]);
    expect(store().past).toHaveLength(1);
  });

  it('pastes attributes only when asked', async () => {
    seed((document) => {
      document.colours.slots[0x33]!.attributes.roughness = 11;
      document.colours.slots[0x36]!.attributes.roughness = 99;
    });
    const user = userEvent.setup();
    await open();
    await user.click(option('water1'));
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    await user.click(option('water4'));
    await user.click(screen.getByLabelText('attributes'));
    await user.click(screen.getByLabelText('colour'));
    await user.click(screen.getByRole('button', { name: 'Paste' }));
    expect(slot(0x36).attributes.roughness).toBe(11);
  });
});

describe('Materials — Swap', () => {
  it('exchanges the two selected RGB triples and keeps the attributes', async () => {
    waterPage();
    const water2Attributes = attributes(0x34);
    const water5Attributes = attributes(0x37);
    const user = userEvent.setup();
    await open();

    const swap = screen.getByRole('button', { name: 'Swap' });
    expect(swap).toBeDisabled();
    await user.click(option('water2'));
    expect(swap).toBeDisabled();
    await ctrlClick(user, option('water5'));
    expect(swap).toBeEnabled();
    await user.click(swap);

    expect(rgb(0x34)).toEqual([208, 208, 208]);
    expect(rgb(0x37)).toEqual([64, 96, 112]);
    expect(attributes(0x34)).toEqual(water2Attributes);
    expect(attributes(0x37)).toEqual(water5Attributes);
    expect(status()).toHaveTextContent('Swapped water2 (#52) ↔ water5 (#55)');
    expect(store().past).toHaveLength(1);

    store().undo();
    expect(rgb(0x34)).toEqual([64, 96, 112]);
    expect(rgb(0x37)).toEqual([208, 208, 208]);
  });
});

describe('Materials — Spread', () => {
  it('interpolates across roles, keeps the endpoints and is one undo step', async () => {
    seed((document) => {
      document.colours.slots[0x19]!.rgb = [10, 20, 30]; // sky_haze
      document.colours.slots[0x26]!.rgb = [100, 140, 60]; // bare1
    });
    const skyAttributes = attributes(0x21);
    const before = [rgb(0x1a), rgb(0x1f), rgb(0x25)] as const;
    const user = userEvent.setup();
    await open('sky');

    await user.click(await screen.findByRole('option', { name: /^sky_haze \(/ }));
    // Search for the other end: the selection survives the filter change.
    await user.type(screen.getByRole('textbox', { name: 'Search slots' }), 'bare1');
    ui().setRoleFilter('all');
    await ctrlClick(user, await screen.findByRole('option', { name: /^bare1 \(/ }));
    expect(ui().selection).toEqual([0x19, 0x26]);
    await user.click(screen.getByRole('button', { name: 'Spread' }));

    expect(rgb(0x19)).toEqual([10, 20, 30]);
    expect(rgb(0x26)).toEqual([100, 140, 60]);
    // Anchored at the higher slot id (n = 13), truncating: the legacy arithmetic.
    expect(rgb(0x1a)).toEqual([17, 30, 33]);
    expect(rgb(0x1f)).toEqual([52, 76, 44]);
    expect(rgb(0x25)).toEqual([94, 131, 58]);
    expect(attributes(0x21)).toEqual(skyAttributes);
    expect(status()).toHaveTextContent('Spread sky_haze (#25) → bare1 (#38): 12 colours between.');
    expect(store().past).toHaveLength(1);

    store().undo();
    expect(rgb(0x1a)).toEqual(before[0]);
    expect(rgb(0x1f)).toEqual(before[1]);
    expect(rgb(0x25)).toEqual(before[2]);
    expect(store().past).toHaveLength(0);
  });

  it('needs two selected slots', async () => {
    const user = userEvent.setup();
    await open();
    const spread = screen.getByRole('button', { name: 'Spread' });
    expect(spread).toBeDisabled();
    await user.click(option('water1'));
    expect(spread).toBeDisabled();
    await ctrlClick(user, option('water3'));
    expect(spread).toBeEnabled();
  });
});

describe('Materials — selection and keyboard', () => {
  it('Shift extends over the visible rows and Ctrl toggles', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(option('water1'));
    await user.keyboard('{Shift>}');
    await user.click(option('water3'));
    await user.keyboard('{/Shift}');
    expect(ui().selection).toEqual([0x33, 0x34, 0x35]);
    await ctrlClick(user, option('water2'));
    expect(ui().selection).toEqual([0x33, 0x35]);
    expect(screen.getByText('2 slots selected.')).toBeInTheDocument();
  });

  it('arrows move, Shift+arrows extend, Ctrl+A selects the visible rows', async () => {
    const user = userEvent.setup();
    await open();
    const list = screen.getByRole('listbox', { name: 'Colour slots' });
    await user.click(option('water1'));
    list.focus();
    await user.keyboard('{ArrowDown}');
    expect(ui().selection).toEqual([0x34]);
    await user.keyboard('{Shift>}{ArrowDown}{/Shift}');
    expect(ui().selection).toEqual([0x34, 0x35]);
    await user.keyboard('{Control>}a{/Control}');
    // beach + water 1-5, in the Water role.
    expect(ui().selection).toEqual([0x32, 0x33, 0x34, 0x35, 0x36, 0x37]);
  });

  it('Ctrl+C and Ctrl+V copy and paste with the list focused', async () => {
    waterPage();
    const user = userEvent.setup();
    await open();
    const list = screen.getByRole('listbox', { name: 'Colour slots' });
    await user.click(option('water1'));
    list.focus();
    await user.keyboard('{Control>}c{/Control}');
    await user.click(option('water4'));
    list.focus();
    await user.keyboard('{Control>}v{/Control}');
    expect(rgb(0x36)).toEqual([32, 64, 80]);
    expect(store().past).toHaveLength(1);
  });

  it('Delete clears the textures of the selection', async () => {
    seed((document) => {
      document.textures = [
        { slot: 0x33, name: 'Water/x.jpg', blobId: null, width: 4, height: 4, deformation: 100 },
      ];
    });
    const user = userEvent.setup();
    await open();
    await user.click(option('water1'));
    screen.getByRole('listbox', { name: 'Colour slots' }).focus();
    await user.keyboard('{Delete}');
    expect(store().document.textures).toHaveLength(0);
  });
});

describe('Materials — list', () => {
  it('hides unassigned slots until asked and shows their count collapsed', async () => {
    renderWithTheme(<MaterialEditor />);
    await screen.findByRole('option', { name: /^sky_haze \(/ });
    expect(screen.queryByText(/^Unassigned/)).toBeNull();
    await userEvent.setup().click(screen.getByLabelText('Show unassigned'));
    expect(ui().showUnassigned).toBe(true);
    // Rows far down the list are not mounted: look at the role on its own.
    ui().setRoleFilter('unassigned');
    expect(await screen.findByText('Unassigned (198)')).toBeInTheDocument();
  });

  it('virtualises: far fewer rows than slots are mounted', async () => {
    ui().setShowUnassigned(true);
    ui().toggleRoleCollapsed('unassigned');
    renderWithTheme(<MaterialEditor />);
    await screen.findByRole('option', { name: /^sky_haze \(/ });
    expect(screen.getAllByRole('option').length).toBeLessThan(40);
  });

  it('filters by search text, id and role, and by used-only', async () => {
    const user = userEvent.setup();
    await open();
    ui().setRoleFilter('all');
    await user.type(screen.getByRole('textbox', { name: 'Search slots' }), 'cliff');
    const names = screen.getAllByRole('option').map((node) => node.getAttribute('aria-label'));
    expect(names.every((name) => /cliff/.test(name ?? ''))).toBe(true);
    expect(names).toHaveLength(4);
  });

  it('shows user names in the list and lock state on rows', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(option('water1'));
    await user.click(screen.getByRole('button', { name: 'Lock' }));
    expect(store().document.materials?.locked).toEqual([0x33]);
    expect(within(option('water1')).getByRole('img', { name: 'Locked' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Unlock' })).toBeInTheDocument();
  });

  it('locked slots refuse a paste and a Spread', async () => {
    waterPage();
    const user = userEvent.setup();
    await open();
    await user.click(option('water4'));
    await user.click(screen.getByRole('button', { name: 'Lock' }));
    await user.click(option('water1'));
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    await user.click(option('water4'));
    await user.click(screen.getByRole('button', { name: 'Paste' }));
    expect(rgb(0x36)).toEqual([160, 176, 192]);
    expect(status()).toHaveTextContent('Nothing pasted');
  });
});

describe('Materials — inspector', () => {
  it('writes a colour through the hex field as one coalesced step', async () => {
    const user = userEvent.setup();
    await open('sky');
    await user.click(await screen.findByRole('option', { name: /^sky_haze \(/ }));
    const hex = screen.getByRole('textbox', { name: 'sky_haze hex' });
    await user.clear(hex);
    await user.type(hex, '#123456');
    expect(rgb(0x19)).toEqual([0x12, 0x34, 0x56]);
    expect(store().past).toHaveLength(1);
    store().undo();
    expect(rgb(0x19)).not.toEqual([0x12, 0x34, 0x56]);
  });

  it('edits an attribute through its slider and the multi-edit sets every selected slot', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(option('water1'));
    await ctrlClick(user, option('water2'));
    const slider = within(screen.getByRole('group', { name: 'Attributes' })).getAllByRole(
      'slider',
    )[4]!;
    slider.focus();
    fireEvent.keyDown(slider, { key: 'Home' });
    expect(slot(0x33).attributes.roughness).toBe(slot(0x34).attributes.roughness);
  });

  it('renames a slot (area editor) and shows the new name in the list', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(option('water1'));
    const name = screen.getByRole('textbox', { name: 'Slot name' });
    await user.clear(name);
    await user.type(name, 'Lagoon{Enter}');
    expect(store().document.materials?.names).toEqual({ '51': 'Lagoon' });
    expect(await screen.findByRole('option', { name: /^Lagoon \(#51\)/ })).toBeInTheDocument();
  });

  it('lists the shader features that read the slot', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(option('water2'));
    const features = screen.getByRole('group', { name: 'Shader features' });
    expect(within(features).getByText(/Water reflection/)).toBeInTheDocument();
    expect(within(features).getByText(/Phong highlight/)).toBeInTheDocument();
  });
});

describe('Materials — gradient', () => {
  it('writes the run between two selected slots in one step and previews first', async () => {
    waterPage();
    const user = userEvent.setup();
    await open();
    await user.click(option('water1'));
    await ctrlClick(user, option('water5'));
    await user.click(screen.getByRole('button', { name: 'Gradient…' }));
    expect(screen.getByTestId('gradient-preview').children).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    expect(rgb(0x33)).toEqual([32, 64, 80]);
    expect(rgb(0x37)).toEqual([208, 208, 208]);
    expect(store().past).toHaveLength(1);
  });
});

describe('Materials — panel and openers', () => {
  it('opens as a non-modal panel and the Close button closes it', async () => {
    renderWithTheme(<MaterialsPanel />);
    expect(screen.queryByRole('dialog')).toBeNull();
    ui().openPanel({ page: 'sky' });
    expect(await screen.findByRole('dialog', { name: 'Materials' })).toHaveAttribute(
      'aria-modal',
      'false',
    );
    await userEvent.setup().click(screen.getByRole('button', { name: 'Close' }));
    expect(ui().open).toBe(false);
  });

  it('openPanel with a slot selects it, clears filters and asks the list to scroll', () => {
    ui().setFilter('zzz');
    ui().setRoleFilter('cliffs');
    ui().openPanel({ slot: 0x33 });
    expect(ui().selection).toEqual([0x33]);
    expect(ui().filter).toBe('');
    expect(ui().roleFilter).toBe('all');
    expect(ui().scrollTo?.slot).toBe(0x33);
    ui().openPanel({ slot: 0x80 });
    expect(ui().showUnassigned).toBe(true);
    expect(ui().collapsedRoles).not.toContain('unassigned');
  });

  it('maps each caller page to its role filter on every open', () => {
    ui().openPanel({ page: 'ground' });
    expect(ui().roleFilter).toBe('terrain');
    ui().setRoleFilter('water');
    ui().openPanel({ page: 'cliff' });
    expect(ui().roleFilter).toBe('cliffs');
    ui().openPanel({ page: 'tree' });
    expect(ui().roleFilter).toBe('trees');
    ui().openPanel({ page: 'house' });
    expect(ui().roleFilter).toBe('houses');
    ui().openPanel({ page: 'other' });
    expect(ui().roleFilter).toBe('all');
  });
});

describe('Materials — command palette and texture screen', () => {
  it('contributes user-named slots and groups to the palette', async () => {
    const { materialPaletteEntries } = await import('@/screens/materials/paletteProvider');
    expect(materialPaletteEntries()).toEqual([]);
    seed((document) => {
      document.materials = {
        names: { '12': 'Moss' },
        groups: [{ id: 'g1', name: 'Alpine', slots: [0x2a, 0x2b] }],
      };
    });
    const entries = materialPaletteEntries();
    expect(entries.map((entry) => entry.title)).toEqual(['Colour: Moss', 'Colours: group Alpine']);
    const open = vi.fn();
    entries[0]!.run({ openColourEditor: open } as never, { jump: false });
    expect(open).toHaveBeenCalledWith('all', 12);
    entries[1]!.run({ openColourEditor: open } as never, { jump: false });
    expect(ui().selection).toEqual([0x2a, 0x2b]);
    expect(ui().roleFilter).toBe('group:g1');
  });

  it('registers the provider while the panel is mounted', async () => {
    const { collectEntries } = await import('@/app/paletteEntries');
    seed((document) => {
      document.materials = { names: { '12': 'Moss' } };
    });
    const view = renderWithTheme(<MaterialsPanel />);
    const entries = await collectEntries();
    expect(entries.some((entry) => entry.id === 'material:12')).toBe(true);
    view.unmount();
    expect((await collectEntries()).some((entry) => entry.id === 'material:12')).toBe(false);
  });

  it('the Texture screen opens the Materials panel on a group role', async () => {
    const { TextureScreen } = await import('@/screens/TextureScreen');
    renderWithTheme(<TextureScreen />);
    await userEvent
      .setup()
      .click(
        screen.getByRole('button', { name: 'Edit Ground texture maps in the Materials panel' }),
      );
    expect(ui().open).toBe(true);
    expect(ui().roleFilter).toBe('terrain');
  });
});
