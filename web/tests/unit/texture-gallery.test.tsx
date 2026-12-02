/**
 * The bundled-texture gallery (Texture screen → a row's `Bundled…`): the
 * library's folders as tabs and their maps as thumbnails, so a slot can take
 * any bundled map rather than only those of its own folder.
 *
 * The gallery is a modal over the texture picker; `app/ui/Dialog`'s layer stack
 * decides which one Escape closes, so both cases are covered here — the gallery
 * on its own, and stacked over the picker.
 */
import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TextureScreen } from '@/screens/TextureScreen';
import { TextureGalleryDialog } from '@/screens/texture/TextureGalleryDialog';
import { bundledGroupListings, bundledTexture, bundledTextureUrl } from '@/scene/bundledAssets';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';

import { renderWithTheme } from './helpers';

afterEach(() => {
  useSceneStore.getState().replaceDocument(createDefaultDocument());
});

const textures = () => useSceneStore.getState().document.textures;

/** The bundled library folder the gallery opens on for the ground group. */
const GROUND = bundledGroupListings().find((entry) => entry.group === 'Ground')!;

describe('bundled texture gallery', () => {
  it('lists every bundled folder with its map count, the group folder first', () => {
    renderWithTheme(
      <TextureGalleryDialog open slot={0x2d} label="Snow 4" folder="Ground" onClose={vi.fn()} />,
    );
    const gallery = screen.getByRole('dialog', { name: 'Bundled textures — Snow 4' });

    for (const listing of bundledGroupListings()) {
      expect(
        within(gallery).getByTestId(`texture-gallery-folder-${listing.group}`),
      ).toHaveTextContent(`${listing.label} (${listing.count})`);
    }
    expect(within(gallery).getByTestId('texture-gallery-folder-Ground')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(gallery).getByTestId('texture-gallery-folder-Tree')).toHaveAttribute(
      'aria-pressed',
      'false',
    );
  });

  it('shows the chosen folder’s maps as thumbnails of the bundled files', async () => {
    const user = userEvent.setup();
    renderWithTheme(
      <TextureGalleryDialog open slot={0x2d} label="Snow 4" folder="Ground" onClose={vi.fn()} />,
    );
    const gallery = screen.getByRole('dialog', { name: 'Bundled textures — Snow 4' });
    // Ground opens first: its own maps, sorted by name.
    expect(within(gallery).getAllByTestId(/^texture-gallery-tile-/)).toHaveLength(GROUND.count);

    await user.click(within(gallery).getByTestId('texture-gallery-folder-Tree'));
    const tree = bundledGroupListings().find((entry) => entry.group === 'Tree')!;
    expect(within(gallery).getAllByTestId(/^texture-gallery-tile-/)).toHaveLength(tree.count);

    const oak = bundledTexture('Texture\\Tree\\Oak.tga')!;
    const tile = within(gallery).getByTestId('texture-gallery-tile-Tree-Oak');
    expect(tile.querySelector('img')).toHaveAttribute('src', bundledTextureUrl(oak.file));
    expect(tile).toHaveAttribute(
      'title',
      `${oak.legacy} — ${oak.width}×${oak.height}${oak.alpha ? ', transparent' : ''}`,
    );
  });

  it('marks the slot’s current map', () => {
    useSceneStore.getState().update((draft) => {
      draft.textures = [
        {
          slot: 0x2d,
          name: 'Texture\\Ground\\Grass2.tga',
          blobId: null,
          width: 0,
          height: 0,
          deformation: 100,
        },
      ];
    });
    renderWithTheme(
      <TextureGalleryDialog open slot={0x2d} label="Snow 4" folder="Ground" onClose={vi.fn()} />,
    );
    const gallery = screen.getByRole('dialog', { name: 'Bundled textures — Snow 4' });

    expect(within(gallery).getByTestId('texture-gallery-tile-Ground-Grass2')).toHaveAttribute(
      'aria-current',
      'true',
    );
    expect(within(gallery).getByTestId('texture-gallery-tile-Ground-Sand2')).not.toHaveAttribute(
      'aria-current',
    );
  });

  it('writes a map from any folder and closes itself', async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    renderWithTheme(
      <TextureGalleryDialog open slot={0x2d} label="Snow 4" folder="Ground" onClose={onClose} />,
    );
    const gallery = screen.getByRole('dialog', { name: 'Bundled textures — Snow 4' });

    await user.click(within(gallery).getByTestId('texture-gallery-folder-Tree'));
    await user.click(within(gallery).getByTestId('texture-gallery-tile-Tree-Oak'));

    const oak = bundledTexture('Texture\\Tree\\Oak.tga')!;
    expect(textures()).toEqual([
      {
        slot: 0x2d,
        name: 'Texture/Tree/Oak.tga',
        blobId: null,
        width: oak.width,
        height: oak.height,
        deformation: 100,
      },
    ]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on Escape while leaving the texture picker open behind it', async () => {
    const user = userEvent.setup();
    renderWithTheme(<TextureScreen />);

    await user.click(screen.getByRole('button', { name: 'Ground texture maps' }));
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Bundled Snow 4 texture' }),
    );
    expect(screen.getAllByRole('dialog')).toHaveLength(2);

    fireEvent.keyDown(document, { key: 'Escape' });

    // Only the top layer closes; the picker is still the dialog on screen.
    expect(screen.queryByRole('dialog', { name: /^Bundled textures/ })).toBeNull();
    expect(screen.getByRole('dialog', { name: '2D ground texture map filenames' })).toBeVisible();
  });
});
