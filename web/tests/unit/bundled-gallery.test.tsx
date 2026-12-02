/**
 * The bundled-image gallery (`screens/bundled/BundledGalleryDialog`): the
 * library's folders as tabs and their images as thumbnails. It is shared by the
 * texture picker and the Image screen's overlays, so the cases here cover the
 * gallery on its own and its texture-picker integration.
 *
 * The gallery is a modal over the picker; `app/ui/Dialog`'s layer stack decides
 * which window Escape closes, so the stacked case is covered too.
 */
import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BundledGalleryDialog } from '@/screens/bundled/BundledGalleryDialog';
import { TextureScreen } from '@/screens/TextureScreen';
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
const TREE = bundledGroupListings().find((entry) => entry.group === 'Tree')!;

/** Render the gallery on its own, opened on Ground. */
function renderGallery(props: Partial<Parameters<typeof BundledGalleryDialog>[0]> = {}) {
  const onPick = vi.fn();
  const onClose = vi.fn();
  renderWithTheme(
    <BundledGalleryDialog
      open
      title="Bundled textures — Snow 4"
      folder="Ground"
      onPick={onPick}
      onClose={onClose}
      {...props}
    />,
  );
  return {
    gallery: screen.getByRole('dialog', { name: 'Bundled textures — Snow 4' }),
    onPick,
    onClose,
  };
}

describe('bundled image gallery', () => {
  it('lists every bundled folder with its image count, the opened one pressed', () => {
    const { gallery } = renderGallery();

    for (const listing of bundledGroupListings()) {
      expect(
        within(gallery).getByTestId(`bundled-gallery-folder-${listing.group}`),
      ).toHaveTextContent(`${listing.label} (${listing.count})`);
    }
    expect(within(gallery).getByTestId('bundled-gallery-folder-Ground')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(gallery).getByTestId('bundled-gallery-folder-Tree')).toHaveAttribute(
      'aria-pressed',
      'false',
    );
  });

  it('shows the chosen folder’s images as thumbnails and hands the pick back', async () => {
    const user = userEvent.setup();
    const { gallery, onPick, onClose } = renderGallery();
    // Ground opens first: its own images, sorted by name.
    expect(within(gallery).getAllByTestId(/^bundled-gallery-tile-/)).toHaveLength(GROUND.count);

    await user.click(within(gallery).getByTestId('bundled-gallery-folder-Tree'));
    expect(within(gallery).getAllByTestId(/^bundled-gallery-tile-/)).toHaveLength(TREE.count);

    const oak = bundledTexture('Tree/oak1.webp')!;
    const tile = within(gallery).getByTestId('bundled-gallery-tile-Tree-oak1');
    expect(tile.querySelector('img')).toHaveAttribute('src', bundledTextureUrl(oak.file));
    expect(tile).toHaveAttribute(
      'title',
      `${oak.file} — ${oak.width}×${oak.height}${oak.alpha ? ', transparent' : ''}`,
    );

    await user.click(tile);
    expect(onPick).toHaveBeenCalledWith(oak);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('marks the image the target already holds', () => {
    const { gallery } = renderGallery({ current: 'Ground/Grass2.webp' });

    expect(within(gallery).getByTestId('bundled-gallery-tile-Ground-Grass2')).toHaveAttribute(
      'aria-current',
      'true',
    );
    expect(within(gallery).getByTestId('bundled-gallery-tile-Ground-Sand2')).not.toHaveAttribute(
      'aria-current',
    );
  });

  it('names the folder the current image lives in when it is another one', async () => {
    const user = userEvent.setup();
    const { gallery } = renderGallery({ current: 'Tree/oak1.webp' });

    // Ground is shown, but the slot's map is a tree image.
    expect(within(gallery).getByText(/the current one is in Tree/)).toBeInTheDocument();

    await user.click(within(gallery).getByTestId('bundled-gallery-folder-Tree'));
    expect(within(gallery).queryByText(/the current one is in/)).toBeNull();
  });
});

describe('texture picker → bundled gallery', () => {
  it('writes a names-only reference to an image from any folder', async () => {
    useSceneStore.getState().update((draft) => {
      draft.textures = [];
    });
    const user = userEvent.setup();
    renderWithTheme(<TextureScreen />);

    await user.click(screen.getByRole('button', { name: 'Ground texture maps' }));
    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Bundled Snow 4 texture' }));

    const gallery = screen.getByRole('dialog', { name: 'Bundled textures — Snow 4' });
    await user.click(within(gallery).getByTestId('bundled-gallery-folder-Tree'));
    await user.click(within(gallery).getByTestId('bundled-gallery-tile-Tree-oak1'));

    const oak = bundledTexture('Tree/oak1.webp')!;
    expect(textures()).toEqual([
      {
        slot: 0x2d,
        name: 'Tree/oak1.webp',
        blobId: null,
        width: oak.width,
        height: oak.height,
        deformation: 100,
      },
    ]);
    // The gallery closes alone; the picker shows the chosen name behind it.
    expect(screen.queryByRole('dialog', { name: /^Bundled textures/ })).toBeNull();
    expect(within(dialog).getByTestId('texture-name-45')).toHaveTextContent('Tree/oak1.webp');
  });

  it('closes on Escape while leaving the texture picker open behind it', async () => {
    const user = userEvent.setup();
    renderWithTheme(<TextureScreen />);

    await user.click(screen.getByRole('button', { name: 'Ground texture maps' }));
    const picker = screen.getByRole('dialog');
    await user.click(within(picker).getByRole('button', { name: 'Bundled Snow 4 texture' }));
    expect(screen.getAllByRole('dialog')).toHaveLength(2);

    fireEvent.keyDown(document, { key: 'Escape' });

    // Only the top layer closes; the picker is the dialog left on screen.
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('dialog', { name: '2D ground texture map filenames' })).toBeVisible();
  });
});
