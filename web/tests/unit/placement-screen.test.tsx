/**
 * The Placement screen (docs/user-guide.md, M9 User input 3): the
 * mutually exclusive tool buttons, the House / Cliff colour pages, select +
 * Delete, Erase all / Clear roads and the shared stack-direction dial.
 *
 * The document writes themselves are covered by `topo-objects.test.tsx`; this
 * file drives the screen against the app stores the way the other screen tests
 * do.
 */
import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { MaterialsPanel } from '@/screens/materials/MaterialEditor';
import { PlacementScreen } from '@/screens/PlacementScreen';
import { strataAngles } from '@/screens/terrain/strataDirection';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import { useUiStore } from '@/scene/uiState';
import { houseAt, moveSelectedObject } from '@/screens/topo/placement';
import { houseElevations } from '@/scene/houseLayer';

import { renderWithTheme } from './helpers';

afterEach(() => {
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  useUiStore.setState({ placement: 'none', selection: null });
});

const scene = () => useSceneStore.getState().document;
const ui = () => useUiStore.getState();

/** A document with one house and one road to select from. */
function withObjectAndRoad(): void {
  useSceneStore.getState().update((draft) => {
    draft.objects = [{ type: 'house1', cell: [3, 4], rotation: 0 }];
    draft.roads = [{ cell: [7, 2], slot: 0x58 }];
  });
}

describe('Placement tools', () => {
  it('arms one tool at a time and disarms the armed one', async () => {
    const user = userEvent.setup();
    renderWithTheme(<PlacementScreen />);

    const camera = screen.getByTestId('tool-camera');
    await user.click(camera);
    expect(ui().placement).toBe('camera');
    expect(camera).toHaveAttribute('aria-pressed', 'true');

    const palm = screen.getByTestId('tool-palm');
    await user.click(palm);
    expect(ui().placement).toBe('palm');
    expect(palm).toHaveAttribute('aria-pressed', 'true');
    expect(camera).toHaveAttribute('aria-pressed', 'false');

    await user.click(palm);
    expect(ui().placement).toBe('none');
  });

  it('has a button for every object tool', () => {
    renderWithTheme(<PlacementScreen />);
    for (const id of [
      'camera',
      'target',
      'palm',
      'oak',
      'cactus',
      'pine',
      'place-house',
      'water',
      'beach',
      'select',
    ]) {
      expect(screen.getByTestId(`tool-${id}`)).toBeInTheDocument();
    }
  });
});

describe('House picker', () => {
  it('arms the chosen house kind with the Place button', async () => {
    const user = userEvent.setup();
    renderWithTheme(<PlacementScreen />);
    await user.click(screen.getByTestId('tool-place-house'));
    expect(useUiStore.getState().placement).toBe('house1');
    await user.click(screen.getByTestId('tool-place-house'));
    expect(useUiStore.getState().placement).toBe('none');
  });
});

describe('Placement colours', () => {
  it('opens the colour editor on the house page', async () => {
    const user = userEvent.setup();
    renderWithTheme(
      <>
        <PlacementScreen />
        <MaterialsPanel />
      </>,
    );
    await user.click(screen.getByTestId('house-colours'));

    const dialog = screen.getByRole('dialog', { name: 'Materials' });
    expect(await within(dialog).findByRole('option', { name: /^house1 \(#/ })).toBeInTheDocument();
    expect(within(dialog).queryByRole('option', { name: /^cliff1 \(#/ })).toBeNull();
  });

  it('opens the colour editor on the cliff page', async () => {
    const user = userEvent.setup();
    renderWithTheme(
      <>
        <PlacementScreen />
        <MaterialsPanel />
      </>,
    );
    await user.click(screen.getByTestId('cliff-colours'));

    const dialog = screen.getByRole('dialog', { name: 'Materials' });
    expect(await within(dialog).findByRole('option', { name: /^cliff1 \(#/ })).toBeInTheDocument();
    expect(within(dialog).queryByRole('option', { name: /^house1 \(#/ })).toBeNull();
  });
});

describe('selection and Delete', () => {
  it('shows the selected type and cell', () => {
    withObjectAndRoad();
    useUiStore.getState().setSelection({ cell: [3, 4], kind: 'object' });
    renderWithTheme(<PlacementScreen />);
    expect(screen.getByTestId('placement-selection')).toHaveTextContent('House1 at cell 3, 4');
  });

  it('removes the selected object with the Delete button, and undo restores it', async () => {
    withObjectAndRoad();
    useUiStore.getState().setSelection({ cell: [3, 4], kind: 'object' });
    const user = userEvent.setup();
    renderWithTheme(<PlacementScreen />);

    await user.click(screen.getByTestId('tool-delete'));
    expect(scene().objects).toEqual([]);
    expect(scene().roads).toHaveLength(1);
    expect(ui().selection).toBeNull();

    useSceneStore.getState().undo();
    expect(scene().objects).toEqual([{ type: 'house1', cell: [3, 4], rotation: 0 }]);
  });

  it('removes the selected road', async () => {
    withObjectAndRoad();
    useUiStore.getState().setSelection({ cell: [7, 2], kind: 'road' });
    const user = userEvent.setup();
    renderWithTheme(<PlacementScreen />);

    await user.click(screen.getByTestId('tool-delete'));
    expect(scene().roads).toEqual([]);
    expect(scene().objects).toHaveLength(1);
  });

  it('is disabled until something is selected', () => {
    renderWithTheme(<PlacementScreen />);
    expect(screen.getByTestId('tool-delete')).toBeDisabled();
  });

  it('deletes the selection with the Delete key', () => {
    withObjectAndRoad();
    useUiStore.getState().setSelection({ cell: [3, 4], kind: 'object' });
    renderWithTheme(<PlacementScreen />);

    fireEvent.keyDown(document, { key: 'Delete' });
    expect(scene().objects).toEqual([]);
  });

  it('deletes the selection with Backspace and disarms on Escape', () => {
    withObjectAndRoad();
    useUiStore.setState({ placement: 'road', selection: { cell: [7, 2], kind: 'road' } });
    renderWithTheme(<PlacementScreen />);

    fireEvent.keyDown(document, { key: 'Backspace' });
    expect(scene().roads).toEqual([]);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(ui().placement).toBe('none');
    expect(ui().selection).toBeNull();
  });
});

describe('the selection across a load or undo', () => {
  it('is dropped by a load, so Delete cannot remove an object of the new scene', () => {
    withObjectAndRoad();
    useUiStore.getState().setSelection({ cell: [3, 4], kind: 'object' });
    // The loaded scene happens to have its own house on the same cell.
    const loaded = createDefaultDocument();
    loaded.objects = [{ type: 'house2', cell: [3, 4], rotation: 0 }];
    useSceneStore.getState().replaceDocument(loaded, 'other.v4s');
    expect(ui().selection).toBeNull();

    renderWithTheme(<PlacementScreen />);
    fireEvent.keyDown(document, { key: 'Delete' });
    expect(scene().objects).toEqual([{ type: 'house2', cell: [3, 4], rotation: 0 }]);
  });

  it('is dropped when an undo removes the selected object, kept otherwise', () => {
    withObjectAndRoad();
    useUiStore.getState().setSelection({ cell: [7, 2], kind: 'road' });
    useSceneStore.getState().update((draft) => {
      draft.settings.haze = 12;
    });
    useSceneStore.getState().undo();
    expect(ui().selection).toEqual({ cell: [7, 2], kind: 'road' });
    useSceneStore.getState().undo();
    expect(scene().roads).toEqual([]);
    expect(ui().selection).toBeNull();
  });
});

describe('Erase all and Clear roads', () => {
  it('erases objects and roads together, keeping the water/beach paints (O6)', async () => {
    withObjectAndRoad();
    useSceneStore.getState().update((draft) => {
      draft.paints = [
        { cell: [1, 1], slot: 0x33 },
        { cell: [2, 1], slot: 0x32 },
      ];
    });
    const user = userEvent.setup();
    renderWithTheme(<PlacementScreen />);

    await user.click(screen.getByTestId('tool-erase-all'));
    expect(scene().objects).toEqual([]);
    // The renderer's one Erase all clears the road low bytes too.
    expect(scene().roads).toEqual([]);
    // Water and beach are terrain slots, not user objects.
    expect(scene().paints).toHaveLength(2);
  });

  it('clears only the roads with VistaScape-only Clear roads button', async () => {
    withObjectAndRoad();
    const user = userEvent.setup();
    renderWithTheme(<PlacementScreen />);

    await user.click(screen.getByTestId('tool-clear-roads'));
    expect(scene().roads).toEqual([]);
    expect(scene().objects).toHaveLength(1);
  });

  it('is disabled when its list is empty', () => {
    renderWithTheme(<PlacementScreen />);
    expect(screen.getByTestId('tool-erase-all')).toBeDisabled();
    expect(screen.getByTestId('tool-clear-roads')).toBeDisabled();
  });
});

describe('the selected object rotation (O8)', () => {
  it('shows the selected house’s rotation and writes a typed value as one undo step', () => {
    withObjectAndRoad();
    useUiStore.getState().setSelection({ cell: [3, 4], kind: 'object' });
    renderWithTheme(<PlacementScreen />);

    const field = screen.getByLabelText('Object rotation');
    expect(field).toHaveValue(0);

    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: '45' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(scene().objects[0]!.rotation).toBe(45);
    // One entry for `withObjectAndRoad`'s placement plus this edit.
    expect(useSceneStore.getState().past).toHaveLength(2);

    useSceneStore.getState().undo();
    expect(scene().objects[0]!.rotation).toBe(0);
  });

  it('clamps and wraps the ±15° buttons', async () => {
    withObjectAndRoad();
    useUiStore.getState().setSelection({ cell: [3, 4], kind: 'object' });
    const user = userEvent.setup();
    renderWithTheme(<PlacementScreen />);

    await user.click(screen.getByTestId('rotation-plus'));
    expect(scene().objects[0]!.rotation).toBe(15);
    await user.click(screen.getByTestId('rotation-minus'));
    await user.click(screen.getByTestId('rotation-minus'));
    // 15 − 30 wraps past 0 rather than clamping (the document stores 0..359).
    expect(scene().objects[0]!.rotation).toBe(345);
  });

  it('has no field for a tree (a billboard) and says why', () => {
    useSceneStore.getState().update((draft) => {
      draft.objects = [{ type: 'palm', cell: [2, 2], rotation: 0 }];
    });
    useUiStore.getState().setSelection({ cell: [2, 2], kind: 'object' });
    renderWithTheme(<PlacementScreen />);
    expect(screen.queryByLabelText('Object rotation')).toBeNull();
    expect(screen.getByTestId('placement-rotation-note')).toHaveTextContent('billboards');
  });

  it('has no field for a road or an empty selection', () => {
    withObjectAndRoad();
    useUiStore.getState().setSelection({ cell: [7, 2], kind: 'road' });
    const { unmount } = renderWithTheme(<PlacementScreen />);
    expect(screen.queryByLabelText('Object rotation')).toBeNull();
    expect(screen.getByTestId('placement-rotation-note')).toHaveTextContent('colour slot');
    unmount();

    useUiStore.getState().clearSelection();
    renderWithTheme(<PlacementScreen />);
    expect(screen.queryByLabelText('Object rotation')).toBeNull();
    expect(screen.getByTestId('placement-rotation-note')).toHaveTextContent('Pick Select');
  });
});

describe('stack direction', () => {
  it('writes the shared strata vector, one undo step per pick', () => {
    renderWithTheme(<PlacementScreen />);
    const picker = screen.getByRole('img', { name: 'Placement stack direction' });
    // jsdom has no layout: the dial is 148 × 148 with its centre at (74, 74),
    // and a click 30 units right of the centre is declination 45, azimuth −90.
    picker.getBoundingClientRect = () =>
      ({
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: 148,
        bottom: 148,
        width: 148,
        height: 148,
        toJSON: () => ({}),
      }) as DOMRect;

    fireEvent.click(picker, { clientX: 104, clientY: 74 });
    expect(strataAngles(scene().settings.strata_dir)).toEqual({
      declination: 45,
      azimuth: -90,
    });

    fireEvent.click(picker, { clientX: 74, clientY: 74 });
    expect(strataAngles(scene().settings.strata_dir)).toEqual({
      declination: 90,
      azimuth: 0,
    });
    expect(useSceneStore.getState().past).toHaveLength(2);
  });
});

describe('the selected house vertical offset and the Move tool', () => {
  it('writes the offset as one undo step and resets it', async () => {
    withObjectAndRoad();
    useUiStore.getState().setSelection({ cell: [3, 4], kind: 'object' });
    const user = userEvent.setup();
    renderWithTheme(<PlacementScreen />);

    const field = screen.getByLabelText('Object vertical offset');
    expect(field).toHaveValue(0);
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: '12.5' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(scene().objects[0]!.elevation).toBe(12.5);
    expect(houseElevations(scene(), { width: 10, height: 10 })).toEqual(Float32Array.of(12.5));

    await user.click(screen.getByTestId('elevation-reset'));
    expect(scene().objects[0]!.elevation).toBe(0);
  });

  it('moves a selected house to a free cell, keeps the selection and refuses an occupied cell', () => {
    withObjectAndRoad();
    useSceneStore.getState().update((draft) => {
      draft.objects.push({ type: 'palm', cell: [5, 5], rotation: 0 });
    });
    expect(houseAt([3, 4])).not.toBeNull();
    expect(houseAt([5, 5])).toBeNull();
    useUiStore.getState().setSelection({ cell: [3, 4], kind: 'object' });

    expect(moveSelectedObject([6, 6], { coalesce: 'k' })).toBe(true);
    expect(scene().objects[0]!.cell).toEqual([6, 6]);
    expect(ui().selection).toEqual({ cell: [6, 6], kind: 'object' });
    expect(moveSelectedObject([5, 5], { coalesce: 'k' })).toBe(false);
    expect(moveSelectedObject([7, 7], { coalesce: 'k' })).toBe(true);
    useSceneStore.getState().undo();
    expect(scene().objects[0]!.cell).toEqual([3, 4]);
  });
});
