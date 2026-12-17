import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { LayerStack } from '@/screens/terrain/LayerStack';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import type { TerrainEdit, TerrainGrid, TerrainKernel } from '@/scene/terrain';
import {
  applyTerrainEdit,
  generateTerrain,
  getTerrainRuntime,
  resetTerrainRuntime,
  setTerrainKernel,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';

import { renderWithTheme } from './helpers';

const kernel: TerrainKernel = {
  async generate(): Promise<TerrainGrid> {
    return { width: 8, height: 8, data: new Int16Array(100) };
  },
  async applyEdit(current, _seed, edit: TerrainEdit): Promise<TerrainGrid> {
    const data = current.data.slice();
    data[0] = (data[0] ?? 0) + (edit.kind === 'erode' ? 10 : 1);
    return { width: current.width, height: current.height, data };
  },
};

afterEach(() => {
  setTerrainKernel(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
});

async function setup() {
  setTerrainKernel(kernel);
  generateTerrain();
  await whenTerrainSettled();
  for (const edit of [{ kind: 'smooth' }, { kind: 'erode', iterations: 2 }] as TerrainEdit[]) {
    applyTerrainEdit(edit);
    await whenTerrainSettled();
  }
  renderWithTheme(<LayerStack />);
}

const kindsNow = (): string[] =>
  useSceneStore.getState().document.terrain.edits.map((entry) => entry.kind);

describe('LayerStack', () => {
  it('lists the layers newest first with the source at the bottom', async () => {
    await setup();
    const rows = screen.getAllByTestId(/^layer-row-/);
    expect(rows[0]).toHaveTextContent('Erode');
    expect(rows[1]).toHaveTextContent('Smooth');
    expect(screen.getByTestId('layer-base')).toHaveTextContent('Source: generated');
  });

  it('reorders with Alt+Arrow keys', async () => {
    await setup();
    const user = userEvent.setup();
    screen.getByTestId('layer-row-1').focus();
    await user.keyboard('{Alt>}{ArrowDown}{/Alt}');
    await waitFor(() => expect(kindsNow()).toEqual(['erode', 'smooth']));
    await whenTerrainSettled();
    screen.getByTestId('layer-row-0').focus();
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}');
    await waitFor(() => expect(kindsNow()).toEqual(['smooth', 'erode']));
  });

  it('toggles a layer off, renames it and deletes it', async () => {
    await setup();
    const user = userEvent.setup();
    await user.click(screen.getByRole('checkbox', { name: 'Smooth enabled' }));
    await waitFor(() =>
      expect(useSceneStore.getState().document.terrain.edits[0]?.disabled).toBe(true),
    );

    await user.dblClick(screen.getByText('Erode (2 iterations)'));
    const field = screen.getByLabelText('Layer name');
    await user.clear(field);
    await user.type(field, 'Wear{Enter}');
    await waitFor(() =>
      expect(useSceneStore.getState().document.terrain.edits[1]?.label).toBe('Wear'),
    );
    expect(await screen.findByText('Wear')).toBeInTheDocument();

    await whenTerrainSettled();
    await user.click(screen.getByRole('button', { name: 'Delete Wear' }));
    await waitFor(() => expect(kindsNow()).toEqual(['smooth']));
  });

  it('re-tunes a parameter inline and solos a prefix', async () => {
    await setup();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /Parameters of Erode/ }));
    const iterations = screen.getByLabelText('Iterations');
    await user.clear(iterations);
    await user.type(iterations, '6{Enter}');
    await waitFor(() =>
      expect(useSceneStore.getState().document.terrain.edits[1]).toMatchObject({ iterations: 6 }),
    );
    await whenTerrainSettled();

    await user.click(screen.getByRole('button', { name: 'Solo up to Smooth' }));
    await waitFor(() => expect(getTerrainRuntime().solo).toBe(1));
    expect(screen.getByTestId('solo-note')).toBeInTheDocument();
    await act(async () => {
      await whenTerrainSettled();
    });
    await user.click(screen.getByTestId('solo-cancel'));
    await waitFor(() => expect(getTerrainRuntime().solo).toBeNull());
  });
});
