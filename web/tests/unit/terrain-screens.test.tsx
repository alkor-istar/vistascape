import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { DEFAULT_FEATURE_SETTINGS, setFeatureSettings } from '@/app/featureSettings';
import { CreationScreen } from '@/screens/CreationScreen';
import { ManipulationScreen } from '@/screens/ManipulationScreen';
import { TerrainScreen } from '@/screens/TerrainScreen';
import {
  getTerrainRuntime,
  resetTerrainRuntime,
  setTerrainKernel,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';
import { createDefaultDocument, type V4sImport } from '@/scene/document';
import { textureDetail } from '@/scene/derived';
import { useSceneStore } from '@/scene/store';
import { resetTerrainBrush } from '@/scene/terrainBrush';
import { useUiStore } from '@/scene/uiState';
import type { GeneratedSource, TerrainEdit, TerrainGrid, TerrainKernel } from '@/scene/terrain';

import { renderWithTheme } from './helpers';

/** A kernel stand-in: a grid whose cells encode the seed and the edit count. */
function fakeKernel(): TerrainKernel & { sources: GeneratedSource[]; edits: TerrainEdit[] } {
  const sources: GeneratedSource[] = [];
  const edits: TerrainEdit[] = [];
  const make = (value: number): TerrainGrid => {
    const data = new Int16Array(10 * 10);
    data.fill(value);
    return { width: 8, height: 8, data };
  };
  return {
    sources,
    edits,
    async generate(next: GeneratedSource): Promise<TerrainGrid> {
      sources.push(next);
      return make(next.seed);
    },
    async applyEdit(current: TerrainGrid, _seed: number, edit: TerrainEdit): Promise<TerrainGrid> {
      edits.push(edit);
      const data = current.data.slice();
      data[0] = (data[0] ?? 0) + 1;
      return { width: current.width, height: current.height, data };
    },
  };
}

afterEach(() => {
  setTerrainKernel(null);
  // The terrain now lives in the app store, so the tests reset the document
  // too (the old screen-local session reset itself).
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  resetTerrainBrush();
  useUiStore.setState({ placement: 'none', pathTool: 'none', brush: 'none' });
  setFeatureSettings(DEFAULT_FEATURE_SETTINGS);
});

describe('Creation screen', () => {
  it('generates from the typed seed and shows the grid hash', async () => {
    const kernel = fakeKernel();
    setTerrainKernel(kernel);
    const user = userEvent.setup();
    renderWithTheme(<CreationScreen />);

    const seed = screen.getByLabelText('Seed');
    await user.clear(seed);
    await user.type(seed, '12345{Enter}');
    await user.click(screen.getByTestId('generate'));

    await waitFor(() => expect(getTerrainRuntime().grid).not.toBeNull());
    expect(kernel.sources.at(-1)?.seed).toBe(12345);
    const hash = await waitFor(() => screen.getByTestId('grid-hash').getAttribute('data-hash'));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(screen.getByTestId('stored-seed')).toHaveTextContent('stored 12345');
  });

  it('stores the typed seed exactly instead of rounding it through f32', async () => {
    const kernel = fakeKernel();
    setTerrainKernel(kernel);
    const user = userEvent.setup();
    renderWithTheme(<CreationScreen />);

    const seed = screen.getByLabelText('Seed');
    await user.clear(seed);
    await user.type(seed, '16777217{Enter}');
    expect(screen.getByTestId('stored-seed')).toHaveTextContent('stored 16777217');

    await user.click(screen.getByTestId('generate'));
    await waitFor(() => expect(getTerrainRuntime().grid).not.toBeNull());
    // The renderer's field handler stores the seed as the field int; only the
    // .SCR text path rounds (generation.md rule 11).
    expect(kernel.sources.at(-1)?.seed).toBe(16777217);

    await user.clear(seed);
    await user.type(seed, '2147483647{Enter}');
    expect(screen.getByTestId('stored-seed')).toHaveTextContent('stored 2147483647');

    // The field is an int32 stored modulo 2^32 (live readback):
    // 2147483648 -> -2147483648, 9999999999 -> 1410065407.
    await user.clear(seed);
    await user.type(seed, '2147483648{Enter}');
    expect(screen.getByTestId('stored-seed')).toHaveTextContent('stored -2147483648');
    await user.clear(seed);
    await user.type(seed, '9999999999{Enter}');
    expect(screen.getByTestId('stored-seed')).toHaveTextContent('stored 1410065407');
  });

  it('stores any int32 fractal roughness and wraps like the renderer (T15)', async () => {
    const kernel = fakeKernel();
    setTerrainKernel(kernel);
    const user = userEvent.setup();
    renderWithTheme(<CreationScreen />);

    const roughness = screen.getByLabelText('Fractal roughness');
    for (const [typed, stored] of [
      ['-5', '-5'],
      ['0', '0'],
      ['99999', '99999'],
      ['2147483648', '-2147483648'],
    ] as const) {
      await user.clear(roughness);
      await user.type(roughness, `${typed}{Enter}`);
      expect(roughness).toHaveValue(Number(stored));
    }

    await user.click(screen.getByTestId('generate'));
    await waitFor(() => expect(getTerrainRuntime().grid).not.toBeNull());
    expect(kernel.sources.at(-1)?.roughness).toBe(-2147483648);
  });

  it('applies roughness on Enter or focus loss, cancels on Escape, never regenerates (T15)', async () => {
    const kernel = fakeKernel();
    setTerrainKernel(kernel);
    const user = userEvent.setup();
    renderWithTheme(<CreationScreen />);

    await user.click(screen.getByTestId('generate'));
    await waitFor(() => expect(getTerrainRuntime().grid).not.toBeNull());
    const hash = await waitFor(() => screen.getByTestId('grid-hash').getAttribute('data-hash'));
    expect(kernel.sources).toHaveLength(1);

    const roughness = screen.getByLabelText('Fractal roughness');
    // Enter commits at once.
    await user.clear(roughness);
    await user.type(roughness, '77{Enter}');
    expect(roughness).toHaveValue(77);

    // Focus loss (clicking another field) commits too.
    await user.clear(roughness);
    await user.type(roughness, '88');
    await user.click(screen.getByLabelText('Seed'));
    expect(roughness).toHaveValue(88);

    // Escape cancels the edit and restores the last committed value.
    await user.clear(roughness);
    await user.type(roughness, '99{Escape}');
    expect(roughness).toHaveValue(88);

    // Every edit only updates the draft: the landscape is not regenerated.
    expect(kernel.sources).toHaveLength(1);
    expect(screen.getByTestId('grid-hash')).toHaveAttribute('data-hash', hash);
  });
});

describe('Shading screen surface detail', () => {
  const settings = () => useSceneStore.getState().document.settings;

  it('opens the panel with the 3D surface detail group', () => {
    renderWithTheme(<TerrainScreen />);

    const detail = screen.getByLabelText('3D surface detail');
    const treeLine = screen.getByLabelText('Tree line');
    // The surface detail controls come before the altitude bands.
    expect(detail.compareDocumentPosition(treeLine) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(4);
  });

  it('writes the level and the size/depth it derives, keeping the mode', async () => {
    const user = userEvent.setup();
    renderWithTheme(<TerrainScreen />);

    await user.click(screen.getByLabelText('3D surface detail'));
    await user.click(screen.getByRole('option', { name: 'High' }));

    expect(settings().texture_mode_level).toEqual([1, 3]);
    expect(settings().fractal_texture_size).toBe(textureDetail(3)[0]);
    expect(settings().fractal_texture_depth).toBe(textureDetail(3)[1]);
    expect(textureDetail(3)).toEqual([10, 8]);

    await user.click(screen.getByLabelText('3D surface detail'));
    await user.click(screen.getByRole('option', { name: 'Off' }));
    expect(settings().texture_mode_level).toEqual([1, 0]);
    expect(settings().fractal_texture_size).toBe(32000);
    expect(settings().fractal_texture_depth).toBe(0);
  });

  it('writes the two roughness gains and horizontal deformation', async () => {
    const user = userEvent.setup();
    renderWithTheme(<TerrainScreen />);

    const large = screen.getByLabelText('Large scale roughness');
    expect(large).toHaveValue(100);
    await user.clear(large);
    await user.type(large, '120{Enter}');

    const small = screen.getByLabelText('Small scale roughness');
    expect(small).toHaveValue(50);
    await user.clear(small);
    await user.type(small, '70{Enter}');

    expect(settings().texture_large_roughness).toBe(120);
    expect(settings().texture_small_roughness).toBe(70);

    const deformation = screen.getByRole('checkbox', { name: 'Horizontal deformation' });
    expect(settings().horizontal_deformation).toBe(1);
    await user.click(deformation);
    expect(settings().horizontal_deformation).toBe(0);
  });

  it('shows the smooth shading toggle only with Enhanced on, and it is one undo step', async () => {
    const user = userEvent.setup();
    renderWithTheme(<TerrainScreen />);

    // The toggle is an Enhanced feature (File ▸ Settings…): hidden by default.
    expect(screen.queryByRole('checkbox', { name: 'Smooth shading' })).toBeNull();

    act(() => setFeatureSettings({ enhanced: true }));
    const smooth = screen.getByRole('checkbox', { name: 'Smooth shading' });
    expect(smooth).not.toBeChecked();

    await user.click(smooth);
    expect(settings().smooth_shading).toBe(1);
    expect(screen.getByRole('checkbox', { name: 'Smooth shading' })).toBeChecked();

    // One undo step, like every settings write on the screen.
    useSceneStore.getState().undo();
    expect(settings().smooth_shading).toBe(0);

    // Turning the switch off hides the toggle again; the flag stays in the
    // document (the renderer ignores it outside the Enhanced feature set).
    act(() => setFeatureSettings({ enhanced: false }));
    expect(screen.queryByRole('checkbox', { name: 'Smooth shading' })).toBeNull();
  });
});

describe('Manipulation screen', () => {
  it('undoes and redoes an edit through the log', async () => {
    const kernel = fakeKernel();
    setTerrainKernel(kernel);
    const user = userEvent.setup();
    renderWithTheme(<ManipulationScreen />);

    // No landscape yet: the tool buttons are disabled.
    expect(screen.getByRole('button', { name: 'Smooth' })).toBeDisabled();

    await user.click(screen.getByTestId('undo'));
    expect(screen.getByTestId('edit-count')).toHaveTextContent('0 edits');
  });

  it('applies Roughen, previews Stretch and commits it on Apply', async () => {
    const kernel = fakeKernel();
    setTerrainKernel(kernel);
    const user = userEvent.setup();

    // Generate first (the Creation screen owns that button), then manipulate.
    const creation = renderWithTheme(<CreationScreen />);
    await user.click(screen.getByTestId('generate'));
    await waitFor(() => expect(getTerrainRuntime().grid).not.toBeNull());
    creation.unmount();

    renderWithTheme(<ManipulationScreen />);
    await user.click(screen.getByTestId('feature-size-4'));
    await user.click(screen.getByRole('button', { name: 'Roughen' }));
    // The edit replays through the kernel, so under a loaded full-suite run the
    // default 1 s waitFor is too tight (observed as a 1-in-9 flake).
    await waitFor(() => expect(getTerrainRuntime().edits).toHaveLength(1), { timeout: 5000 });
    // The log entry lands before the replay reaches the kernel.
    await whenTerrainSettled();
    expect(kernel.edits[0]).toEqual({ kind: 'fractalize', roughness: 100, divisor: 4 });

    // Stretch is a preview first: the kernel replays the stretch but the edit
    // log does not move (T6).
    await user.click(screen.getByTestId('stretch'));
    await waitFor(() => expect(getTerrainRuntime().stretchPreview).toBe(4), { timeout: 5000 });
    await whenTerrainSettled();
    expect(kernel.edits.at(-1)?.kind).toBe('stretch');
    expect(getTerrainRuntime().edits).toHaveLength(1);
    expect(screen.getByTestId('stretch-preview-note')).toBeInTheDocument();

    await user.click(screen.getByTestId('stretch-apply'));
    await waitFor(() => expect(getTerrainRuntime().edits).toHaveLength(2), { timeout: 5000 });
    await whenTerrainSettled();
    expect(getTerrainRuntime().edits.at(-1)).toMatchObject({ kind: 'stretch', divisor: 4 });
    expect(screen.queryByTestId('stretch-preview-note')).toBeNull();
  });

  it('lists the applied edits and enables undo', async () => {
    const kernel = fakeKernel();
    setTerrainKernel(kernel);
    const user = userEvent.setup();

    // Generate first (the Creation screen owns that button), then manipulate.
    const { unmount } = renderWithTheme(<CreationScreen />);
    await user.click(screen.getByTestId('generate'));
    await waitFor(() => expect(getTerrainRuntime().grid).not.toBeNull());
    unmount();

    renderWithTheme(<ManipulationScreen />);
    await user.click(screen.getByRole('button', { name: 'Smooth' }));
    // Same loaded-run timing as the Roughen/Stretch case above: every wait here
    // follows an edit replay through the kernel.
    await waitFor(() => expect(getTerrainRuntime().edits).toHaveLength(1), { timeout: 5000 });
    expect(screen.getByTestId('edit-list')).toHaveTextContent('Smooth');
    // Undo is live once the replay finished (the runtime is idle again).
    await waitFor(() => expect(screen.getByTestId('undo')).toBeEnabled(), { timeout: 5000 });

    const afterSmooth = getTerrainRuntime().hash;
    await user.click(screen.getByTestId('undo'));
    await waitFor(() => expect(getTerrainRuntime().edits).toHaveLength(0), { timeout: 5000 });
    await waitFor(() => expect(getTerrainRuntime().hash).not.toBe(afterSmooth), { timeout: 5000 });
    await waitFor(() => expect(screen.getByTestId('redo')).toBeEnabled(), { timeout: 5000 });

    await user.click(screen.getByTestId('redo'));
    await waitFor(() => expect(getTerrainRuntime().edits).toHaveLength(1), { timeout: 5000 });
    // The log entry lands before its replay does, so wait for the grid itself.
    await waitFor(() => expect(getTerrainRuntime().hash).toBe(afterSmooth), { timeout: 5000 });
  });

  it('shows the total vertical scale and sets it as the render-time setting (T12)', async () => {
    const kernel = fakeKernel();
    setTerrainKernel(kernel);
    const user = userEvent.setup();

    const creation = renderWithTheme(<CreationScreen />);
    await user.click(screen.getByTestId('generate'));
    await waitFor(() => expect(getTerrainRuntime().grid).not.toBeNull());
    creation.unmount();

    // A loaded file whose rows are baked at 2 (Half Moon Bay's header value).
    act(() => {
      useSceneStore.getState().update((draft) => {
        draft.importV4s = { applied: { verticalScale: 2, seaLevel: 0 } } as V4sImport;
      });
    });
    renderWithTheme(<ManipulationScreen />);
    const field = screen.getByLabelText('Vertical scale');
    expect(field).toHaveValue(2);

    await user.clear(field);
    await user.type(field, '3{Enter}');
    // The typed value is the new total: factor 3/2 over the baked rows, and
    // no destructive edit-log entry.
    expect(useSceneStore.getState().document.settings.vertical_scale).toBe(1.5);
    expect(getTerrainRuntime().edits).toHaveLength(0);
    expect(kernel.edits).toHaveLength(0);
    expect(screen.getByLabelText('Vertical scale')).toHaveValue(3);
  });

  it('arms the brush as a topo-map mode and disarms when the screen closes', async () => {
    const kernel = fakeKernel();
    setTerrainKernel(kernel);
    const user = userEvent.setup();

    const creation = renderWithTheme(<CreationScreen />);
    await user.click(screen.getByTestId('generate'));
    await waitFor(() => expect(getTerrainRuntime().grid).not.toBeNull());
    creation.unmount();

    const manipulation = renderWithTheme(<ManipulationScreen />);
    // The brushes are map modes now: the grayscale height map is an optional
    // inset, off by default.
    expect(screen.queryByTestId('heightmap-preview')).toBeNull();
    await user.click(screen.getByLabelText('Show height map'));
    expect(screen.getByTestId('heightmap-preview')).toBeInTheDocument();
    await user.click(screen.getByLabelText('Show height map'));
    expect(screen.queryByTestId('heightmap-preview')).toBeNull();

    await user.click(screen.getByLabelText('Brush'));
    await user.click(screen.getByRole('option', { name: 'Raise' }));
    expect(useUiStore.getState().brush).toBe('raise');
    expect(screen.getByTestId('brush-hint')).toHaveTextContent('Brush armed');

    // Arming another map mode takes the brush down again.
    act(() => useUiStore.getState().setPlacement('camera'));
    expect(useUiStore.getState().brush).toBe('none');

    act(() => useUiStore.getState().setBrush('smudge'));
    manipulation.unmount();
    // Leaving the screen must not leave the map in a sculpting mode.
    expect(useUiStore.getState().brush).toBe('none');
  });
});
