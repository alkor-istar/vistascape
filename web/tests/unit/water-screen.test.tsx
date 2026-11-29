/**
 * Water screen (M6 step 4) against docs/user-guide.md/water.md: the sea level and
 * its topo-map tool, the river/lake tools, the wave block (on/off, length,
 * amplitude, speed, direction) and the water colour page.
 *
 * The dial is pure, so those cases need no store; the screen cases drive the real screen against the app store, which is
 * reset after each test the way the other screen tests do.
 */
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { MemoryBlobStore, setSceneBlobStore } from '@/io/blobStore';
import { WaterScreen } from '@/screens/WaterScreen';
import { textureGroup } from '@/screens/texture/textureSlots';
import { WaterToolPrompts } from '@/screens/topo/WaterToolPrompts';
import { applyWaterClick } from '@/screens/topo/placement';
import { needleOffset, pickSource } from '@/screens/water/WaveDirectionDial';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import type { TerrainGrid, TerrainKernel } from '@/scene/terrain';
import {
  resetTerrainRuntime,
  setSeaLevel,
  setTerrainKernel,
  whenTerrainSettled,
} from '@/scene/terrainRuntime';
import { useUiStore } from '@/scene/uiState';
import { resetWaterTools } from '@/scene/waterTools';

import { renderWithTheme } from './helpers';

afterEach(() => {
  resetWaterTools();
  setTerrainKernel(null);
  setSceneBlobStore(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  resetTerrainRuntime();
  useUiStore.getState().setPlacement('none');
});

const settings = () => useSceneStore.getState().document.settings;

/** The Field wrapper whose label is `label`. */
function fieldOf(label: string): HTMLElement {
  const found = screen
    .getAllByText(label)
    .map((element) => element.closest<HTMLElement>('[data-testid="field"]'))
    .find((element) => element !== null);
  if (!found) throw new Error(`no field labelled ${label}`);
  return found;
}

describe('wave direction dial (features/water.md)', () => {
  it('points the needle at the stored bearing, clockwise from north', () => {
    const [dx, dy] = needleOffset(0);
    expect(dx).toBeCloseTo(0, 6);
    expect(dy).toBeLessThan(0);
    // 45° is up-right, which is what the expected dial shows at startup.
    const [ex, ey] = needleOffset(45);
    expect(ex).toBeGreaterThan(0);
    expect(ey).toBeLessThan(0);
    const [sx, sy] = needleOffset(180);
    expect(sx).toBeCloseTo(0, 6);
    expect(sy).toBeGreaterThan(0);
  });

  it('turns a click offset back into a bearing', () => {
    expect(pickSource(0, -10)).toBe(0);
    expect(pickSource(10, 0)).toBe(90);
    expect(pickSource(0, 10)).toBe(180);
    expect(pickSource(-10, 0)).toBe(-90);
    expect(pickSource(0, 0)).toBe(0);
  });
});

describe('Water screen controls (features/water.md)', () => {
  it('writes the sea level through the store', async () => {
    const user = userEvent.setup();
    renderWithTheme(<WaterScreen />);
    const input = screen.getByLabelText('Sea level');
    await user.clear(input);
    await user.type(input, '1200{Enter}');
    await waitFor(() => expect(settings().sea_level).toBe(1200));
  });

  it('toggles the waves', async () => {
    const user = userEvent.setup();
    renderWithTheme(<WaterScreen />);
    const toggle = within(fieldOf('Waves')).getByRole('checkbox');
    await user.click(toggle);
    expect(settings().waves).toBe(0);
    await user.click(toggle);
    expect(settings().waves).toBe(1);
  });

  it('writes the wave length, amplitude and speed', async () => {
    const user = userEvent.setup();
    renderWithTheme(<WaterScreen />);
    for (const [label, value] of [
      ['Wave length', '40'],
      ['Wave amplitude', '30'],
      ['Wave speed', '5'],
    ] as const) {
      const input = screen.getByLabelText(label);
      await user.clear(input);
      await user.type(input, `${value}{Enter}`);
    }
    expect(settings().wave_length).toBe(40);
    expect(settings().wave_amplitude).toBe(30);
    expect(settings().wave_speed).toBe(5);
  });

  it('arms the topo-map tools', async () => {
    const user = userEvent.setup();
    renderWithTheme(<WaterScreen />);
    await user.click(screen.getByRole('button', { name: 'Create river' }));
    expect(useUiStore.getState().placement).toBe('river');
    await user.click(screen.getByRole('button', { name: 'Create lake' }));
    expect(useUiStore.getState().placement).toBe('lake');
    await user.click(screen.getByRole('button', { name: 'Set sea level' }));
    expect(useUiStore.getState().placement).toBe('sea-level');
  });

  it('opens the shared colour editor on the water page', async () => {
    const user = userEvent.setup();
    renderWithTheme(<WaterScreen />);
    await user.click(screen.getByRole('button', { name: 'Colours…' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Water' })).toBeTruthy();
  });

  it('opens the shared water texture dialog and edits the document', async () => {
    useSceneStore.getState().update((draft) => {
      draft.textures = [
        { slot: 0x37, name: 'Sea.tga', blobId: null, width: 0, height: 0, deformation: 100 },
      ];
    });
    const user = userEvent.setup();
    renderWithTheme(<WaterScreen />);

    const button = screen.getByRole('button', { name: 'Textures…' });
    expect(button).toBeEnabled();
    await user.click(button);

    // The Texture screen's own group definition: same title and slots.
    const group = textureGroup('water');
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(group.title)).toBeInTheDocument();
    expect(within(dialog).getAllByTestId(/^texture-row-/)).toHaveLength(group.slots.length);
    expect(within(dialog).getByTestId('texture-name-55')).toHaveTextContent('Sea.tga');

    // Editing here writes the same `document.textures` the Texture screen edits.
    await user.click(within(dialog).getByRole('button', { name: 'Clear Water 5 texture' }));
    expect(useSceneStore.getState().document.textures).toEqual([]);

    await user.click(within(dialog).getByRole('button', { name: 'OK' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('water tool prompts (D7 §6.1)', () => {
  /** An 8×8 landscape at 300 m with a stand-in lake that raises one cell. */
  async function openLandscape(): Promise<{ lakes: number[] }> {
    const lakes: number[] = [];
    const kernel: TerrainKernel = {
      generate: async () => {
        throw new Error('no generation here');
      },
      applyEdit: async (grid: TerrainGrid, _seed, edit) => {
        const data = grid.data.slice();
        if (edit.kind === 'carve') {
          for (let i = 0; i + 2 < edit.cells.length; i += 3) {
            data[edit.cells[i + 1]! * (grid.width + 2) + edit.cells[i]!] = edit.cells[i + 2]!;
          }
        }
        return { ...grid, data };
      },
      seaLevel: async (grid, sea) => ({
        heights: grid.data.map((value) => Math.max(value, sea) - sea),
        slots: new Uint8Array(grid.data.length),
      }),
      makeLake: async (grid, options) => {
        lakes.push(options.level);
        const heights = grid.data.slice();
        const slots = new Uint8Array(grid.data.length);
        const index = options.row * (grid.width + 2) + options.col;
        heights[index] = options.level + 1;
        slots[index] = 0x33;
        return { heights, slots, steps: 0 };
      },
    };
    const blobs = new MemoryBlobStore();
    const cells = new Int16Array(10 * 10).fill(300);
    const blobId = await blobs.put(new Uint8Array(cells.buffer));
    setSceneBlobStore(blobs);
    setTerrainKernel(kernel);
    const document = createDefaultDocument();
    document.terrain = {
      source: {
        kind: 'imported',
        blobId,
        width: 10,
        height: 10,
        minElevation: 300,
        maxElevation: 300,
      },
      edits: [],
    };
    useSceneStore.getState().replaceDocument(document);
    await whenTerrainSettled();
    return { lakes };
  }

  it('asks for the level (default: the clicked height), then for acceptance', async () => {
    const { lakes } = await openLandscape();
    useSceneStore.getState().update((document) => {
      document.settings.sea_level = 100;
    });
    await whenTerrainSettled();
    const user = userEvent.setup();
    renderWithTheme(<WaterToolPrompts />);
    useUiStore.getState().setPlacement('lake');
    const done = applyWaterClick('lake', { x: 2 * 30 + 5, y: 3 * 30 + 5 });
    // The tool disarms itself, like the renderer.
    expect(useUiStore.getState().placement).toBe('none');
    const input = await screen.findByLabelText('Desired lake level');
    // The sunk height at the click: 300 - 100.
    expect(input).toHaveValue('200');
    await user.clear(input);
    await user.type(input, '250{Enter}');
    await user.click(screen.getByRole('button', { name: 'OK' }));
    await screen.findByText('Accept lake?');
    await user.click(screen.getByRole('button', { name: 'Yes' }));
    await done;
    expect(lakes).toEqual([250]);
    // Recorded in raw metres: the sunk 251 plus the sea.
    const edits = useSceneStore.getState().document.terrain.edits;
    expect(edits).toEqual([
      { kind: 'carve', cells: [2, 3, 351] },
      { kind: 'water', cells: [2, 3], slots: [0x33] },
    ]);
  });

  it('cancelling the level prompt leaves the landscape alone', async () => {
    const { lakes } = await openLandscape();
    const user = userEvent.setup();
    renderWithTheme(<WaterToolPrompts />);
    const done = applyWaterClick('lake', { x: 30, y: 30 });
    await screen.findByLabelText('Desired lake level');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await done;
    expect(lakes).toEqual([]);
    expect(useSceneStore.getState().document.terrain.edits).toEqual([]);
  });

  it('asks to erase old water and to accept the sea, and No leaves the history alone', async () => {
    await openLandscape();
    useSceneStore.getState().update((document) => {
      document.settings.sea_level = 100;
      // Old water in the overlay (what "Erase old Rivers/Lakes/Seas?" is for).
      document.terrain.edits = [{ kind: 'water', cells: [2, 3], slots: [0x33] }];
    });
    await whenTerrainSettled();
    const user = userEvent.setup();
    renderWithTheme(<WaterToolPrompts />);
    const before = {
      past: useSceneStore.getState().past.length,
      future: useSceneStore.getState().future.length,
    };

    // Erase -> No aborts the sea change with no history entry.
    const erased = setSeaLevel(150, { shiftCamera: false });
    await screen.findByText('Erase old Rivers/Lakes/Seas?');
    await user.click(screen.getByRole('button', { name: 'No' }));
    await erased;
    expect(settings().sea_level).toBe(100);
    expect({
      past: useSceneStore.getState().past.length,
      future: useSceneStore.getState().future.length,
    }).toEqual(before);

    // Erase -> Yes, then Accept Sea? -> No keeps the old level.
    const rejected = setSeaLevel(150, { shiftCamera: false });
    await screen.findByText('Erase old Rivers/Lakes/Seas?');
    await user.click(screen.getByRole('button', { name: 'Yes' }));
    await screen.findByText('Accept Sea?');
    await user.click(screen.getByRole('button', { name: 'No' }));
    await rejected;
    expect(settings().sea_level).toBe(100);
    expect(useSceneStore.getState().future).toEqual([]);

    // Yes to both applies the level.
    const accepted = setSeaLevel(150, { shiftCamera: false });
    await screen.findByText('Erase old Rivers/Lakes/Seas?');
    await user.click(screen.getByRole('button', { name: 'Yes' }));
    await screen.findByText('Accept Sea?');
    await user.click(screen.getByRole('button', { name: 'Yes' }));
    await accepted;
    await whenTerrainSettled();
    expect(settings().sea_level).toBe(150);
  });
});
