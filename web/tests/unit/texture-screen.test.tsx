/**
 * Texture screen and its five texture-map dialogs (M8 step 7) against
 * docs/user-guide.md and docs/architecture.md rules 1–6: the level
 * with its derived subdivision values, the roughness gains, horizontal
 * deformation, Blend and Gouraud, and the slot map each dialog writes.
 *
 * The slot helpers are pure, so those cases need no store; the dialog cases
 * drive the real screen against the app store with the install listing (fetch)
 * and the file picker stubbed, and the decode swapped through the module's test
 * seam so the blob + document write is exercised for real.
 */
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MemoryBlobStore, sceneBlobStore, setSceneBlobStore } from '@/io/blobStore';
import { TextureScreen } from '@/screens/TextureScreen';
import {
  clearTextureFileListings,
  setTextureFileDecoder,
  setTexturePngEncoder,
} from '@/screens/texture/textureFiles';
import {
  TEXTURE_GROUPS,
  clearTextureSlot,
  setTextureRef,
  slotAllowsDeformation,
  textureGroup,
  textureRefOf,
} from '@/screens/texture/textureSlots';
import { bundledTexture } from '@/scene/bundledAssets';
import { createDefaultDocument, type TextureRef } from '@/scene/document';
import { textureDetail } from '@/scene/derived';
import { useSceneStore } from '@/scene/store';
import { useUiStore } from '@/scene/uiState';

import { renderWithTheme } from './helpers';

afterEach(() => {
  vi.unstubAllGlobals();
  setTextureFileDecoder(null);
  setTexturePngEncoder(null);
  clearTextureFileListings();
  setSceneBlobStore(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
});

const settings = () => useSceneStore.getState().document.settings;
const textures = () => useSceneStore.getState().document.textures;

/** Start a dialog case without the default bundled texture library. */
function resetTextures(): void {
  useSceneStore.getState().update((draft) => {
    draft.textures = [];
  });
}

/** The Field wrapper whose label is `label` (the group headings are not fields). */
function fieldOf(label: string): HTMLElement {
  const found = screen
    .getAllByText(label)
    .map((element) => element.closest<HTMLElement>('[data-testid="field"]'))
    .find((element) => element !== null);
  if (!found) throw new Error(`no field labelled ${label}`);
  return found;
}

function ref(slot: number, name = `slot-${slot}.tga`, deformation = 100): TextureRef {
  return { slot, name, blobId: null, width: 0, height: 0, deformation };
}

/** The bundled texture listing, as the picker reads it. */
/** The File System Access picker, as `openFile` calls it. */
function stubFilePicker(name: string, bytes = new Uint8Array([1, 2, 3, 4])): void {
  vi.stubGlobal(
    'showOpenFilePicker',
    vi.fn(async () => [
      { name, getFile: async () => ({ name, arrayBuffer: async () => bytes.buffer }) },
    ]),
  );
}

describe('texture slot map (render/textures.md rule 2)', () => {
  it('keeps the renderer dialog order and slot numbers', () => {
    expect(textureGroup('ground').slots.map((row) => row.slot)).toEqual([
      0x2d, 0x2c, 0x2b, 0x2a, 0x29, 0x28, 0x27, 0x26, 0x3b, 0x3a, 0x39, 0x38, 0x31, 0x30, 0x2f,
      0x2e,
    ]);
    expect(textureGroup('water').slots.map((row) => row.slot)).toEqual([
      0x37, 0x36, 0x35, 0x34, 0x33, 0x32,
    ]);
    expect(textureGroup('tree').slots.map((row) => row.slot)).toEqual([0x22, 0x23, 0x24, 0x25]);
    expect(textureGroup('sky').slots.map((row) => row.slot)).toEqual([0x4d, 0x4f]);
    expect(textureGroup('house').slots.map((row) => row.slot)).toEqual([
      0x54, 0x55, 0x56, 0x57, 0x44, 0x45, 0x46, 0x47, 0x50, 0x51, 0x52, 0x53, 0x58,
    ]);
    expect(TEXTURE_GROUPS.map((group) => group.button)).toEqual([
      'Sky texture maps',
      'House texture maps',
      'Tree texture maps',
      'Ground texture maps',
      'Water texture maps',
    ]);
  });

  it('labels the rows the way the dialogs do', () => {
    expect(textureGroup('ground').slots[0]?.label).toBe('Snow 4');
    expect(textureGroup('ground').slots[15]?.label).toBe('Cliff 1');
    expect(textureGroup('water').slots[0]?.label).toBe('Water 5');
    expect(textureGroup('water').slots[5]?.label).toBe('Beach');
    expect(textureGroup('house').slots[0]?.label).toBe('House 1 roof');
    expect(textureGroup('house').slots[12]?.label).toBe('Road');
  });

  it('allows Deformation on the ground and water slots only', () => {
    expect(slotAllowsDeformation(0x2d)).toBe(true); // ground snow
    expect(slotAllowsDeformation(0x2e)).toBe(true); // ground cliff
    expect(slotAllowsDeformation(0x32)).toBe(true); // beach
    expect(slotAllowsDeformation(0x22)).toBe(false); // tree palm
    expect(slotAllowsDeformation(0x4d)).toBe(false); // sun
    expect(slotAllowsDeformation(0x54)).toBe(false); // house roof
    expect(slotAllowsDeformation(0x58)).toBe(false); // road
  });

  it('replaces a slot, keeps the table sorted and clears one slot', () => {
    const palm = ref(0x22, 'Palm.tga');
    const snow = ref(0x2d, 'Snow.tga');
    const replacement = ref(0x2d, 'Grass2.tga', 40);

    const replaced = setTextureRef([snow, palm], replacement);
    expect(replaced.map((entry) => [entry.slot, entry.name])).toEqual([
      [0x22, 'Palm.tga'],
      [0x2d, 'Grass2.tga'],
    ]);
    expect(textureRefOf(replaced, 0x2d)?.deformation).toBe(40);

    // A new slot lands in slot order, not at the end.
    expect(setTextureRef([snow], palm).map((entry) => entry.slot)).toEqual([0x22, 0x2d]);
    expect(clearTextureSlot(replaced, 0x2d)).toEqual([palm]);
    expect(clearTextureSlot([palm], 0x99)).toEqual([palm]);
  });
});

describe('Texture screen controls (features/texture.md)', () => {
  it('writes the level and the size/depth it derives, keeping the mode', async () => {
    const user = userEvent.setup();
    renderWithTheme(<TextureScreen />);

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

  it('writes the two roughness gains', async () => {
    const user = userEvent.setup();
    renderWithTheme(<TextureScreen />);

    const large = screen.getByLabelText('Large scale roughness');
    expect(large).toHaveValue('100');
    await user.clear(large);
    await user.type(large, '120{Enter}');

    const small = screen.getByLabelText('Small scale roughness');
    expect(small).toHaveValue('50');
    await user.clear(small);
    await user.type(small, '70{Enter}');

    expect(settings().texture_large_roughness).toBe(120);
    expect(settings().texture_small_roughness).toBe(70);
  });

  it('toggles horizontal deformation, Blend colors and Gouraud coloring', async () => {
    const user = userEvent.setup();
    renderWithTheme(<TextureScreen />);

    await user.click(within(fieldOf('Horizontal deformation')).getByRole('checkbox'));
    expect(settings().horizontal_deformation).toBe(0);
    await user.click(within(fieldOf('Blend colors')).getByRole('checkbox'));
    expect(settings().blend).toBe(0);
    await user.click(within(fieldOf('Gouraud coloring')).getByRole('checkbox'));
    expect(settings().gouraud).toBe(1);
  });

  it('carries the .V4S "embed textures" answer, names-only by default', async () => {
    resetTextures();
    const user = userEvent.setup();
    // Transient UI state, not document state (the export reads it).
    expect(useUiStore.getState().embedTextures).toBe(false);
    renderWithTheme(<TextureScreen />);

    const toggle = within(fieldOf('Embed texture pixels in .V4S — names-only when off')).getByRole(
      'checkbox',
    );
    expect(toggle).not.toBeChecked();
    const before = textures();
    await user.click(toggle);
    expect(useUiStore.getState().embedTextures).toBe(true);
    // Nothing about the document changes: the pixels stay in the blob store.
    expect(textures()).toBe(before);
    useUiStore.getState().setEmbedTextures(false);
  });

  it('opens each dialog on its own group of slots', async () => {
    resetTextures();
    const user = userEvent.setup();
    renderWithTheme(<TextureScreen />);

    for (const group of TEXTURE_GROUPS) {
      await user.click(screen.getByRole('button', { name: group.button }));
      const dialog = screen.getByRole('dialog');
      expect(within(dialog).getByText(group.title)).toBeInTheDocument();
      expect(within(dialog).getAllByTestId(/^texture-row-/)).toHaveLength(group.slots.length);
      for (const row of group.slots) {
        expect(within(dialog).getByTestId(`texture-row-${row.slot}`)).toBeInTheDocument();
        expect(within(dialog).getByTestId(`texture-name-${row.slot}`)).toHaveTextContent('(none)');
        // F11: every group's rows offer Save image… (disabled while empty).
        expect(
          within(dialog).getByRole('button', { name: `Save ${row.label} texture image` }),
        ).toBeDisabled();
      }
      await user.click(within(dialog).getByRole('button', { name: 'OK' }));
      expect(screen.queryByRole('dialog')).toBeNull();
    }
  });
});

describe('texture picker (features/texture.md dialogs)', () => {
  it('lists the bundled maps of the group folder and writes a names-only reference', async () => {
    resetTextures();
    const user = userEvent.setup();
    renderWithTheme(<TextureScreen />);

    await user.click(screen.getByRole('button', { name: 'Ground texture maps' }));
    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Bundled Snow 4 texture' }));

    // The manifest's display names, not a directory listing.
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Grass2' })));
    expect(within(dialog).getByRole('button', { name: 'Sand2' })).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: 'Grass2' }));

    const grass = bundledTexture('Texture\\Ground\\Grass2.tga')!;
    expect(textures()).toEqual([
      {
        slot: 0x2d,
        name: 'Texture/Ground/Grass2.tga',
        blobId: null,
        width: grass.width,
        height: grass.height,
        deformation: 100,
      },
    ]);
    expect(within(dialog).getByTestId('texture-name-45')).toHaveTextContent(
      'Texture/Ground/Grass2.tga',
    );
  });

  it('turns tree_texture on with a species map and off when the last clears', async () => {
    resetTextures();
    const user = userEvent.setup();
    renderWithTheme(<TextureScreen />);
    expect(settings().tree_texture).toBe(0);

    await user.click(screen.getByRole('button', { name: 'Tree texture maps' }));
    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Bundled Oak texture' }));
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Oak' })));
    await user.click(within(dialog).getByRole('button', { name: 'Oak' }));

    // Choosing a tree map is the expected TreeTextureOn (trees.md rule 6).
    expect(textureRefOf(textures(), 0x23)?.name).toBe('Texture/Tree/Oak.tga');
    expect(settings().tree_texture).toBe(2);

    // A second species keeps the flag on when the first is cleared...
    useSceneStore.getState().update((draft) => {
      draft.textures = [ref(0x22, 'Palm.tga'), ref(0x23, 'Oak.tga')];
    });
    await user.click(within(dialog).getByRole('button', { name: 'Clear Palm texture' }));
    expect(settings().tree_texture).toBe(2);

    // ...and the last one turns it off, so the 2D path draws its blades again.
    await user.click(within(dialog).getByRole('button', { name: 'Clear Oak texture' }));
    expect(textures()).toEqual([]);
    expect(settings().tree_texture).toBe(0);
  });

  it('undoes a texture choice as one step', async () => {
    resetTextures();
    const user = userEvent.setup();
    renderWithTheme(<TextureScreen />);

    await user.click(screen.getByRole('button', { name: 'Ground texture maps' }));
    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Bundled Snow 4 texture' }));
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Grass2' })));
    await user.click(within(dialog).getByRole('button', { name: 'Grass2' }));
    expect(textures()).toHaveLength(1);

    useSceneStore.getState().undo();
    expect(textures()).toEqual([]);
  });

  it('decodes a user file into the blob store and points the slot at it', async () => {
    resetTextures();
    stubFilePicker('rock.png');
    setSceneBlobStore(new MemoryBlobStore());
    const decode = vi.fn(async () => ({
      width: 1,
      height: 1,
      pixels: new Uint8Array([9, 9, 9, 255]),
    }));
    setTextureFileDecoder(decode);

    const user = userEvent.setup();
    renderWithTheme(<TextureScreen />);
    await user.click(screen.getByRole('button', { name: 'Water texture maps' }));
    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Bundled Water 5 texture' }));

    await user.click(within(dialog).getByRole('button', { name: 'Choose a file…' }));

    await waitFor(() => expect(textures()).toHaveLength(1));
    const [entry] = textures();
    expect(entry).toMatchObject({ slot: 0x37, name: 'rock.png', width: 1, height: 1 });
    expect(entry!.blobId).toMatch(/^[0-9a-f]{64}$/);
    expect(decode).toHaveBeenCalledWith(expect.any(Uint8Array), 'rock.png');
  });

  it('opens the file picker directly from the row Choose button', async () => {
    resetTextures();
    stubFilePicker('oak.png');
    setSceneBlobStore(new MemoryBlobStore());
    const decode = vi.fn(async () => ({
      width: 2,
      height: 3,
      pixels: new Uint8Array(24).fill(255),
    }));
    setTextureFileDecoder(decode);

    const user = userEvent.setup();
    renderWithTheme(<TextureScreen />);
    await user.click(screen.getByRole('button', { name: 'Tree texture maps' }));
    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Choose Oak texture' }));

    await waitFor(() => expect(textures()).toHaveLength(1));
    expect(textures()[0]).toMatchObject({ slot: 0x23, name: 'oak.png', width: 2, height: 3 });
    expect(settings().tree_texture).toBe(2);
    expect(decode).toHaveBeenCalledWith(expect.any(Uint8Array), 'oak.png');
  });

  it('clears a slot', async () => {
    useSceneStore.getState().update((draft) => {
      draft.textures = [ref(0x2d, 'Snow.tga')];
    });
    const user = userEvent.setup();
    renderWithTheme(<TextureScreen />);

    await user.click(screen.getByRole('button', { name: 'Ground texture maps' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByTestId('texture-name-45')).toHaveTextContent('Snow.tga');
    await user.click(within(dialog).getByRole('button', { name: 'Clear Snow 4 texture' }));

    expect(textures()).toEqual([]);
    expect(within(dialog).getByTestId('texture-name-45')).toHaveTextContent('(none)');
    expect(within(dialog).getByRole('button', { name: 'Clear Snow 4 texture' })).toBeDisabled();
  });

  it('edits Deformation on ground and water slots only', async () => {
    useSceneStore.getState().update((draft) => {
      draft.textures = [ref(0x2d, 'Snow.tga'), ref(0x22, 'Palm.tga')];
    });
    const user = userEvent.setup();
    renderWithTheme(<TextureScreen />);

    await user.click(screen.getByRole('button', { name: 'Ground texture maps' }));
    let dialog = screen.getByRole('dialog');
    const deformation = within(dialog).getByLabelText('Snow 4 deformation');
    expect(deformation).toHaveValue('100');
    await user.clear(deformation);
    await user.type(deformation, '40{Enter}');
    expect(textureRefOf(textures(), 0x2d)?.deformation).toBe(40);
    await user.click(within(dialog).getByRole('button', { name: 'OK' }));

    await user.click(screen.getByRole('button', { name: 'Tree texture maps' }));
    dialog = screen.getByRole('dialog');
    expect(within(dialog).queryByLabelText('Palm deformation')).toBeNull();
    expect(within(dialog).getByTestId('texture-name-34')).toHaveTextContent('Palm.tga');
  });

  it('disables the Deformation field of an empty slot', async () => {
    resetTextures();
    const user = userEvent.setup();
    renderWithTheme(<TextureScreen />);
    await user.click(screen.getByRole('button', { name: 'Water texture maps' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByLabelText('Beach deformation')).toBeDisabled();
  });

  it('saves a slot’s level 0 as PNG, and as Targa with Shift (F11)', async () => {
    // A 2×1 map with known colours: red, green. The TGA writer stores BGR and
    // writes the image's last row first (height 1 makes that the same row).
    const pixels = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]);
    setSceneBlobStore(new MemoryBlobStore());
    const blobId = await sceneBlobStore().put(pixels);
    useSceneStore.getState().update((draft) => {
      draft.textures = [
        { slot: 0x2d, name: 'Ground\\Snow4.png', blobId, width: 2, height: 1, deformation: 100 },
      ];
    });

    // jsdom has no canvas: the PNG encoder seam stands in for it. The bytes
    // the save writes are still the ones `dataUrlBytes` decodes from it.
    const png = new TextEncoder().encode('PNG-BYTES');
    setTexturePngEncoder(() => `data:image/png;base64,${btoa(String.fromCharCode(...png))}`);

    const saved: { name: string; bytes: Uint8Array }[] = [];
    vi.stubGlobal(
      'showSaveFilePicker',
      vi.fn(async (options: { suggestedName?: string }) => ({
        name: options.suggestedName,
        createWritable: async () => ({
          write: async (data: Uint8Array) => {
            saved.push({ name: options.suggestedName ?? '', bytes: new Uint8Array(data) });
          },
          close: async () => {},
        }),
      })),
    );

    const user = userEvent.setup();
    renderWithTheme(<TextureScreen />);
    await user.click(screen.getByRole('button', { name: 'Ground texture maps' }));
    const dialog = screen.getByRole('dialog');
    const save = within(dialog).getByRole('button', { name: 'Save Snow 4 texture image' });
    expect(save).toBeEnabled();

    await user.click(save);
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]!.name).toBe('Snow4.png');
    expect([...saved[0]!.bytes]).toEqual([...png]);

    fireEvent.click(save, { shiftKey: true });
    await waitFor(() => expect(saved).toHaveLength(2));
    const targa = saved[1]!;
    expect(targa.name).toBe('Snow4.tga');
    // An uncompressed 24-bit Targa, 2×1, bottom-left origin.
    expect([...targa.bytes.subarray(0, 18)]).toEqual([
      0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 1, 0, 24, 0,
    ]);
    // Red then green in BGR order.
    expect([...targa.bytes.subarray(18)]).toEqual([0, 0, 255, 0, 255, 0]);
  });
});
