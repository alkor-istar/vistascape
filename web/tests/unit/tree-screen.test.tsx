/**
 * Tree screen (M7 step 6) against docs/user-guide.md/tree.md and
 * docs/parameters.md §Trees: the master switch, 2D/3D with detail and bending,
 * the derived averages, the tree line, the leaf colours and the three dialogs
 * (Tree Control Panel, the 2D texture picker and the colour editor's tree
 * page).
 *
 * The two state rules the screen must not break get their own cases: the
 * per-zone **type list** stays real state (`TreeNone` + `TreeOn` keeps the old
 * types, trees.md rule 4) and the average fields are derived, rescaling the
 * four per-type/per-zone values instead of being stored.
 */
import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { MaterialsPanel } from '@/screens/materials/MaterialEditor';
import { TreeScreen } from '@/screens/TreeScreen';
import { rescaleToMean, toggleSpecies } from '@/screens/trees/treeTypes';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';

import { renderWithTheme } from './helpers';

afterEach(() => {
  useSceneStore.getState().replaceDocument(createDefaultDocument());
});

/** The Field wrapper whose label is `label` (the group heading is not one). */
function fieldOf(label: string): HTMLElement {
  const found = screen
    .getAllByText(label)
    .map((element) => element.closest<HTMLElement>('[data-testid="field"]'))
    .find((element) => element !== null);
  if (!found) throw new Error(`no field labelled ${label}`);
  return found;
}

const settings = () => useSceneStore.getState().document.settings;
const document_ = () => useSceneStore.getState().document;

describe('tree type helpers (parameters.md §Trees)', () => {
  it('rescales four values so their mean becomes the target', () => {
    // mean 35: 35→50, 25→36, 20→29, 60→86 with (v·t + m/2)/m.
    expect(rescaleToMean([35, 25, 20, 60], 50)).toEqual([50, 36, 29, 86]);
    expect(rescaleToMean([50, 50, 50, 50], 100)).toEqual([100, 100, 100, 100]);
  });

  it('treats a zero mean as 1 instead of dividing by zero', () => {
    expect(rescaleToMean([0, 0, 0, 0], 50)).toEqual([0, 0, 0, 0]);
  });

  it('sets and clears one species bit', () => {
    expect(toggleSpecies(0, 8, true)).toBe(8);
    expect(toggleSpecies(10, 2, false)).toBe(8);
    expect(toggleSpecies(2, 2, false)).toBe(0);
  });
});

describe('Tree screen', () => {
  it('renders the tree groups and the startup values', () => {
    renderWithTheme(<TreeScreen />);
    expect(screen.getByText('Types, sizes and leaves')).toBeInTheDocument();
    expect(screen.getByText('Tree colours')).toBeInTheDocument();
    expect(screen.getByLabelText('Average tree size')).toHaveValue(35);
    expect(screen.getByLabelText('Average tree density')).toHaveValue(50);
    expect(screen.getByLabelText('3D branch bending')).toHaveValue(50);
    expect(screen.getByLabelText('Tree line')).toHaveValue(908);
  });

  it('writes only the trees flag, keeping the zone type lists', async () => {
    const user = userEvent.setup();
    // TreeNone: the masks and the flag go, the lists stay (trees.md rule 4).
    useSceneStore.getState().update((draft) => {
      draft.settings.tree_zone_types = [0, 0, 0, 0];
      draft.settings.trees = 0;
    });
    const listsBefore = [...document_().trees.zoneLists];
    renderWithTheme(<TreeScreen />);

    await user.click(within(fieldOf('Trees')).getByRole('checkbox'));

    expect(settings().trees).toBe(1);
    expect(settings().tree_zone_types).toEqual([0, 0, 0, 0]);
    // TreeNone + TreeOn still plants the previous types (oak by default).
    expect(document_().trees.zoneLists).toEqual(listsBefore);
    expect(listsBefore.slice(0, 4)).toEqual([2, 2, 2, 2]);
  });

  it('switches between 2D and 3D and sets the 3D detail level', async () => {
    const user = userEvent.setup();
    renderWithTheme(<TreeScreen />);

    await user.click(screen.getByRole('button', { name: '3D' }));
    expect(settings().tree_3d).toBe(1);
    await user.click(screen.getByRole('button', { name: '2D' }));
    expect(settings().tree_3d).toBe(0);

    await user.click(screen.getByRole('button', { name: '3D detail Ultra detail' }));
    expect(settings().tree_detail).toBe(2);
    await user.click(screen.getByRole('button', { name: '3D detail Low detail' }));
    expect(settings().tree_detail).toBe(-1);
  });

  it('writes the bending value to all four species', async () => {
    const user = userEvent.setup();
    renderWithTheme(<TreeScreen />);
    const bend = screen.getByLabelText('3D branch bending');
    await user.clear(bend);
    await user.type(bend, '20{Enter}');
    expect(settings().tree_bend).toEqual([20, 20, 20, 20]);
  });

  it('rescales the four sizes and densities from the averages', async () => {
    const user = userEvent.setup();
    renderWithTheme(<TreeScreen />);

    const size = screen.getByLabelText('Average tree size');
    await user.clear(size);
    await user.type(size, '50{Enter}');
    expect(settings().tree_size).toEqual([50, 36, 29, 86]);

    const density = screen.getByLabelText('Average tree density');
    await user.clear(density);
    await user.type(density, '100{Enter}');
    expect(settings().tree_density).toEqual([100, 100, 100, 100]);
  });

  it('edits the tree line', async () => {
    const user = userEvent.setup();
    renderWithTheme(<TreeScreen />);
    const treeLine = screen.getByLabelText('Tree line');
    await user.clear(treeLine);
    await user.type(treeLine, '700{Enter}');
    expect(settings().tree_line).toBe(700);
  });

  it('edits a species leaf colour slot', () => {
    renderWithTheme(<TreeScreen />);
    const picker = screen.getByLabelText('Palm leaf colour');
    expect(picker).toHaveValue('#206010');
    fireEvent.change(picker, { target: { value: '#336699' } });
    expect(document_().colours.slots[0x22]?.rgb).toEqual([0x33, 0x66, 0x99]);
  });

  it('opens the Tree Control Panel with the per-zone matrix', async () => {
    const user = userEvent.setup();
    renderWithTheme(<TreeScreen />);
    await user.click(screen.getByRole('button', { name: 'Tree types…' }));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByLabelText('Tree types per zone')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Zone 1 Oak' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(dialog).getByRole('button', { name: 'Zone 1 Palm' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(within(dialog).getByLabelText('Mean size')).toHaveValue(35);
    expect(within(dialog).getByLabelText('Mean density')).toHaveValue(50);
  });

  it('rescales the sizes and densities from the dialog means on OK (TR14)', async () => {
    const user = userEvent.setup();
    renderWithTheme(<TreeScreen />);
    const before = useSceneStore.getState().past.length;
    await user.click(screen.getByRole('button', { name: 'Tree types…' }));
    const dialog = screen.getByRole('dialog');

    // Mean size 35 -> 50: the dialog's own fields rescale at once (q8's
    // 35/25/20/60 -> 50/36/29/86), but the globals wait for OK.
    const meanSize = within(dialog).getByLabelText('Mean size');
    await user.clear(meanSize);
    await user.type(meanSize, '50{Enter}');
    expect(within(dialog).getByLabelText('Palm size')).toHaveValue(50);
    expect(within(dialog).getByLabelText('Oak size')).toHaveValue(36);
    expect(within(dialog).getByLabelText('Cactus size')).toHaveValue(29);
    expect(within(dialog).getByLabelText('Pine size')).toHaveValue(86);
    expect(settings().tree_size).toEqual([35, 25, 20, 60]);

    // The density mean is independent: 50 -> 80 gives four 80s.
    const meanDensity = within(dialog).getByLabelText('Mean density');
    await user.clear(meanDensity);
    await user.type(meanDensity, '80{Enter}');
    expect(within(dialog).getByLabelText('Zone 1 density')).toHaveValue(80);
    expect(settings().tree_density).toEqual([50, 50, 50, 50]);

    await user.click(within(dialog).getByRole('button', { name: 'OK' }));
    expect(settings().tree_size).toEqual([50, 36, 29, 86]);
    expect(settings().tree_density).toEqual([80, 80, 80, 80]);
    // One undo step per changed group.
    expect(useSceneStore.getState().past.length).toBe(before + 2);
    useSceneStore.getState().undo();
    expect(settings().tree_density).toEqual([50, 50, 50, 50]);
    useSceneStore.getState().undo();
    expect(settings().tree_size).toEqual([35, 25, 20, 60]);
  });

  it('discards the dialog draft on Escape', async () => {
    const user = userEvent.setup();
    renderWithTheme(<TreeScreen />);
    await user.click(screen.getByRole('button', { name: 'Tree types…' }));
    const dialog = screen.getByRole('dialog');
    const meanSize = within(dialog).getByLabelText('Mean size');
    await user.clear(meanSize);
    await user.type(meanSize, '50{Enter}');
    expect(settings().tree_size).toEqual([35, 25, 20, 60]);

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(settings().tree_size).toEqual([35, 25, 20, 60]);
  });

  it('rebuilds a zone type list when its mask changes', async () => {
    const user = userEvent.setup();
    renderWithTheme(<TreeScreen />);
    await user.click(screen.getByRole('button', { name: 'Tree types…' }));
    const dialog = screen.getByRole('dialog');

    // Oak off in zone 1: mask 0 → the list is rebuilt to zeros.
    await user.click(within(dialog).getByRole('button', { name: 'Zone 1 Oak' }));
    expect(settings().tree_zone_types).toEqual([0, 2, 2, 2]);
    expect(document_().trees.zoneLists.slice(0, 4)).toEqual([0, 0, 0, 0]);

    // Pine on in zone 1: mask 8 → four copies of the pine bit.
    await user.click(within(dialog).getByRole('button', { name: 'Zone 1 Pine' }));
    expect(settings().tree_zone_types).toEqual([8, 2, 2, 2]);
    expect(document_().trees.zoneLists.slice(0, 4)).toEqual([8, 8, 8, 8]);
    // The other zones are untouched.
    expect(document_().trees.zoneLists.slice(4, 8)).toEqual([2, 2, 2, 2]);
  });

  it('edits the per-zone density, per-type size and leaves in the dialog', async () => {
    const user = userEvent.setup();
    renderWithTheme(<TreeScreen />);
    await user.click(screen.getByRole('button', { name: 'Tree types…' }));
    const dialog = screen.getByRole('dialog');

    const density = within(dialog).getByLabelText('Zone 2 density');
    await user.clear(density);
    await user.type(density, '120{Enter}');
    // The density/size fields are the dialog's draft until OK (q8).
    expect(settings().tree_density).toEqual([50, 50, 50, 50]);

    const size = within(dialog).getByLabelText('Cactus size');
    await user.clear(size);
    await user.type(size, '44{Enter}');
    expect(settings().tree_size).toEqual([35, 25, 20, 60]);

    // A Leaves click is not part of the draft: it applies at once (q8).
    await user.click(within(dialog).getByLabelText('Pine leaves'));
    expect(settings().tree_leaves).toEqual([1, 1, 1, 0]);

    await user.click(within(dialog).getByRole('button', { name: 'OK' }));
    expect(settings().tree_density).toEqual([50, 120, 50, 50]);
    expect(settings().tree_size).toEqual([35, 25, 44, 60]);
  });

  it('opens the 2D texture picker on the four species slots', async () => {
    const user = userEvent.setup();
    renderWithTheme(<TreeScreen />);
    expect(screen.getByTestId('tree-textures-note')).toHaveTextContent('procedural blade fans');

    await user.click(screen.getByRole('button', { name: '2D textures…' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('2D tree texture map filenames')).toBeInTheDocument();
    for (const [label, slot] of [
      ['Palm', 0x22],
      ['Oak', 0x23],
      ['Cactus', 0x24],
      ['Pine', 0x25],
    ] as const) {
      expect(within(dialog).getByTestId(`texture-row-${slot}`)).toHaveTextContent(label);
      // The renderer's tree dialog has no Deformation column.
      expect(within(dialog).queryByLabelText(`${label} deformation`)).toBeNull();
    }
  });

  it('opens the colour editor on its tree page', async () => {
    const user = userEvent.setup();
    renderWithTheme(
      <>
        <TreeScreen />
        <MaterialsPanel />
      </>,
    );
    await user.click(screen.getByRole('button', { name: 'Tree colours…' }));
    const dialog = screen.getByRole('dialog', { name: 'Materials' });
    expect(
      await within(dialog).findByRole('option', { name: /^tree1_palm \(#/ }),
    ).toBeInTheDocument();
  });
});
