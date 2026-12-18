/**
 * Image screen (M8 step 7) against docs/user-guide.md/image.md and
 * docs/user-guide.md/display.md: the four quality toggles, the background and
 * foreground overlays, the image-size presets and custom fields, supersampling,
 * JPEG quality and the display (redraw) options.
 *
 * The overlay loaders are mocked (`vi.mock`) so the cases check the screen's
 * wiring — which file it hands to which loader, and that Clear drops the ref
 * and the flag — without decoding an image; the picker itself is the File
 * System Access API, stubbed through `globalThis`.
 */
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as ImageAssetsModule from '@/scene/imageAssets';
import { ImageScreen, imageSizePresetId, IMAGE_SIZE_PRESETS } from '@/screens/ImageScreen';
import { createDefaultDocument } from '@/scene/document';
import { loadBackgroundImage, loadBundledImage, loadForegroundImage } from '@/scene/imageAssets';
import { useSceneStore } from '@/scene/store';

import { renderWithTheme } from './helpers';

vi.mock('@/scene/imageAssets', async (importOriginal) => {
  const actual = await importOriginal<typeof ImageAssetsModule>();
  return {
    ...actual,
    loadBackgroundImage: vi.fn(async () => {}),
    loadForegroundImage: vi.fn(async () => {}),
    loadBundledImage: vi.fn(async () => {}),
  };
});

const backgroundLoader = vi.mocked(loadBackgroundImage);
const foregroundLoader = vi.mocked(loadForegroundImage);
const bundledLoader = vi.mocked(loadBundledImage);

beforeEach(() => {
  backgroundLoader.mockClear();
  foregroundLoader.mockClear();
  bundledLoader.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  useSceneStore.getState().replaceDocument(createDefaultDocument());
});

const settings = () => useSceneStore.getState().document.settings;
const images = () => useSceneStore.getState().document.images;

/** The Field wrapper whose label is `label` (the group headings are not fields). */
function fieldOf(label: string): HTMLElement {
  const found = screen
    .getAllByText(label)
    .map((element) => element.closest<HTMLElement>('[data-testid="field"]'))
    .find((element) => element !== null);
  if (!found) throw new Error(`no field labelled ${label}`);
  return found;
}

/** The File System Access picker, as `openFile` calls it. */
function stubFilePicker(name: string, bytes = new Uint8Array([1, 2, 3, 4])): void {
  vi.stubGlobal(
    'showOpenFilePicker',
    vi.fn(async () => [
      { name, getFile: async () => ({ name, arrayBuffer: async () => bytes.buffer }) },
    ]),
  );
}

describe('image size presets (features/image.md list)', () => {
  it('keeps the renderer seven sizes', () => {
    expect(IMAGE_SIZE_PRESETS.map((preset) => [preset.width, preset.height])).toEqual([
      [320, 200],
      [320, 240],
      [640, 480],
      [800, 600],
      [1024, 768],
      [1600, 1200],
      [2048, 1536],
    ]);
  });

  it('reports a size the presets do not list as custom', () => {
    expect(imageSizePresetId(800, 600)).toBe('800x600');
    expect(imageSizePresetId(2048, 1536)).toBe('2048x1536');
    expect(imageSizePresetId(700, 500)).toBe('custom');
  });
});

describe('Image screen quality toggles (features/image.md)', () => {
  it('writes auto exposure, Phong, flare and antialiasing', async () => {
    const user = userEvent.setup();
    renderWithTheme(<ImageScreen />);

    // Auto exposure, Phong, flare and antialiasing default on. The renderer's
    // startup state reads phong = 1 and its Vista loader has no phong field to
    // overwrite it, so a loaded Vista scene keeps the specular and water glint
    // (docs/parameters.json).
    expect(settings()['auto_exposure']).toBe(1);
    expect(settings()['phong']).toBe(1);
    expect(settings()['flare']).toBe(1);
    expect(settings()['antialiasing']).toBe(1);
    for (const [label, id] of [
      ['Auto exposure', 'auto_exposure'],
      ['Phong hilites', 'phong'],
      ['Flare effects', 'flare'],
      ['Antialiasing', 'antialiasing'],
    ] as const) {
      const before = settings()[id];
      await user.click(within(fieldOf(label)).getByRole('checkbox'));
      expect(settings()[id]).toBe(before === 1 ? 0 : 1);
    }
  });

  it('has an explicit Gaussian antialiasing switch for touch (no Shift needed)', async () => {
    const user = userEvent.setup();
    renderWithTheme(<ImageScreen />);
    const gaussian = within(fieldOf('Gaussian antialiasing')).getByRole('checkbox');
    expect(gaussian).not.toBeChecked();
    await user.click(gaussian);
    expect(settings()['antialiasing']).toBe(2);
    await user.click(gaussian);
    expect(settings()['antialiasing']).toBe(1);
  });
});

describe('Image screen overlays (features/image.md)', () => {
  it('loads a picked background file through the image assets', async () => {
    stubFilePicker('sky.png');
    const user = userEvent.setup();
    renderWithTheme(<ImageScreen />);

    await user.click(screen.getByRole('button', { name: 'Select background' }));
    await waitFor(() => expect(backgroundLoader).toHaveBeenCalledTimes(1));
    const [file] = backgroundLoader.mock.calls[0]!;
    expect(file.name).toBe('sky.png');
    expect(file.bytes).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(foregroundLoader).not.toHaveBeenCalled();
  });

  it('loads a picked foreground file through the image assets', async () => {
    stubFilePicker('castle.tga');
    const user = userEvent.setup();
    renderWithTheme(<ImageScreen />);

    await user.click(screen.getByRole('button', { name: 'Select foreground' }));
    await waitFor(() => expect(foregroundLoader).toHaveBeenCalledTimes(1));
    expect(foregroundLoader.mock.calls[0]![0].name).toBe('castle.tga');
    expect(backgroundLoader).not.toHaveBeenCalled();
  });

  it('does nothing when the picker is cancelled', async () => {
    vi.stubGlobal(
      'showOpenFilePicker',
      vi.fn(async () => []),
    );
    const user = userEvent.setup();
    renderWithTheme(<ImageScreen />);

    await user.click(screen.getByRole('button', { name: 'Select background' }));
    await waitFor(() => expect(screen.getByTestId('background-name')).toHaveTextContent('(none)'));
    expect(backgroundLoader).not.toHaveBeenCalled();
  });

  it('loads a bundled background from the gallery and switches it on', async () => {
    const user = userEvent.setup();
    renderWithTheme(<ImageScreen />);

    await user.click(screen.getByRole('button', { name: 'Bundled background' }));
    const gallery = screen.getByRole('dialog', { name: 'Bundled background images' });
    // The background gallery opens on the bundled background folder.
    expect(within(gallery).getByTestId('bundled-gallery-folder-BackGr')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await user.click(within(gallery).getByTestId('bundled-gallery-tile-BackGr-Clouds1'));

    await waitFor(() =>
      expect(bundledLoader).toHaveBeenCalledWith('background', 'BackGr/Clouds1.webp'),
    );
    expect(foregroundLoader).not.toHaveBeenCalled();
    // The gallery closes itself; the picker rows stay.
    expect(screen.queryByRole('dialog', { name: /^Bundled background/ })).toBeNull();
  });

  it('loads a bundled foreground from the gallery', async () => {
    const user = userEvent.setup();
    renderWithTheme(<ImageScreen />);

    await user.click(screen.getByRole('button', { name: 'Bundled foreground' }));
    const gallery = screen.getByRole('dialog', { name: 'Bundled foreground images' });
    expect(within(gallery).getByTestId('bundled-gallery-folder-ForeGr')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await user.click(within(gallery).getByTestId('bundled-gallery-tile-ForeGr-Castle'));

    await waitFor(() =>
      expect(bundledLoader).toHaveBeenCalledWith('foreground', 'ForeGr/Castle.webp'),
    );
    expect(backgroundLoader).not.toHaveBeenCalled();
  });

  it('reports a bundled overlay that fails to load', async () => {
    bundledLoader.mockRejectedValueOnce(
      new Error('cannot read bundled texture BackGr/Clouds1.jpg'),
    );
    const user = userEvent.setup();
    renderWithTheme(<ImageScreen />);

    await user.click(screen.getByRole('button', { name: 'Bundled background' }));
    const gallery = screen.getByRole('dialog', { name: 'Bundled background images' });
    await user.click(within(gallery).getByTestId('bundled-gallery-tile-BackGr-Clouds1'));

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/cannot read/));
  });

  it('shows the loaded names and clears an overlay with its flag', async () => {
    useSceneStore.getState().update((draft) => {
      draft.images.background = {
        blobId: 'bg',
        width: 4,
        height: 3,
        name: 'BackGr/Sunset1.webp',
      };
      draft.settings.background = 1;
    });
    const user = userEvent.setup();
    renderWithTheme(<ImageScreen />);

    expect(screen.getByTestId('background-name')).toHaveTextContent('BackGr/Sunset1.webp');
    expect(screen.getByTestId('foreground-name')).toHaveTextContent('(none)');

    await user.click(screen.getByRole('button', { name: 'Clear background' }));
    expect(images().background).toBeNull();
    expect(settings().background).toBe(0);
    expect(screen.getByRole('button', { name: 'Clear background' })).toBeDisabled();
  });
});

describe('Image screen overlay placement (features/image.md)', () => {
  it('defaults to x 0, y 0, scale 1.00 × 1.00 for both overlays', () => {
    renderWithTheme(<ImageScreen />);
    expect(settings().background_placement).toEqual([0, 0, 1, 1]);
    expect(settings().foreground_placement).toEqual([0, 0, 1, 1]);
    expect(screen.getByLabelText('Background X')).toHaveValue(0);
    expect(screen.getByLabelText('Background Y')).toHaveValue(0);
    expect(screen.getByLabelText('Background scale X')).toHaveValue(1);
    expect(screen.getByLabelText('Background scale Y')).toHaveValue(1);
    expect(screen.getByLabelText('Foreground scale X')).toHaveValue(1);
  });

  it('writes the X/Y offset fields as whole output pixels', async () => {
    const user = userEvent.setup();
    renderWithTheme(<ImageScreen />);

    const x = screen.getByLabelText('Background X');
    await user.clear(x);
    await user.type(x, '120{Enter}');
    expect(settings().background_placement).toEqual([120, 0, 1, 1]);

    const y = screen.getByLabelText('Foreground Y');
    await user.clear(y);
    await user.type(y, '-40{Enter}');
    expect(settings().foreground_placement).toEqual([0, -40, 1, 1]);
  });

  it('steps the scale fields by 0.05 at 2 digits of precision', async () => {
    const user = userEvent.setup();
    renderWithTheme(<ImageScreen />);

    await user.click(screen.getByRole('button', { name: 'Foreground scale X: Increase' }));
    expect(settings().foreground_placement).toEqual([0, 0, 1.05, 1]);
    await user.click(screen.getByRole('button', { name: 'Foreground scale X: Decrease' }));
    await user.click(screen.getByRole('button', { name: 'Foreground scale X: Decrease' }));
    expect(settings().foreground_placement).toEqual([0, 0, 0.95, 1]);

    const scaleY = screen.getByLabelText('Background scale Y');
    await user.clear(scaleY);
    await user.type(scaleY, '1.234{Enter}');
    // Committed at the field's 2-digit precision.
    expect(settings().background_placement).toEqual([0, 0, 1, 1.23]);
  });

  it('clamps the placement fields to their ranges', async () => {
    const user = userEvent.setup();
    renderWithTheme(<ImageScreen />);

    const x = screen.getByLabelText('Background X');
    await user.clear(x);
    await user.type(x, '99999{Enter}');
    expect(settings().background_placement[0]).toBe(8192);

    const scaleX = screen.getByLabelText('Foreground scale X');
    await user.clear(scaleX);
    await user.type(scaleX, '0{Enter}');
    expect(settings().foreground_placement[2]).toBe(0.05);
  });
});

describe('Image screen size and output (features/image.md)', () => {
  it('writes a preset and switches to Custom when a field is edited', async () => {
    const user = userEvent.setup();
    renderWithTheme(<ImageScreen />);

    await user.click(screen.getByLabelText('Image size'));
    await user.click(screen.getByRole('option', { name: '1024 × 768' }));
    expect(settings().image_size).toEqual([1024, 768]);
    expect(screen.getByLabelText('Image size')).toHaveTextContent('1024 × 768');

    const width = screen.getByLabelText('Image width');
    await user.clear(width);
    await user.type(width, '700{Enter}');
    expect(settings().image_size).toEqual([700, 768]);
    expect(screen.getByLabelText('Image size')).toHaveTextContent('Custom');

    const height = screen.getByLabelText('Image height');
    await user.clear(height);
    await user.type(height, '500{Enter}');
    expect(settings().image_size).toEqual([700, 500]);
  });

  it('clamps the size fields to 1–8192', async () => {
    const user = userEvent.setup();
    renderWithTheme(<ImageScreen />);
    const width = screen.getByLabelText('Image width');
    await user.clear(width);
    await user.type(width, '99999{Enter}');
    expect(settings().image_size[0]).toBe(8192);
  });

  it('writes supersampling and JPEG quality', async () => {
    const user = userEvent.setup();
    renderWithTheme(<ImageScreen />);

    await user.click(screen.getByLabelText('Supersampling'));
    await user.click(screen.getByRole('option', { name: '4×' }));
    expect(settings().image_supersample).toBe(4);

    const quality = screen.getByLabelText('JPEG quality');
    expect(quality).toHaveValue(90);
    await user.clear(quality);
    await user.type(quality, '75{Enter}');
    expect(settings().jpeg_quality).toBe(75);
  });

  it('writes the pixel dither amount and pattern', async () => {
    const user = userEvent.setup();
    renderWithTheme(<ImageScreen />);

    expect(settings().pixel_dither).toEqual([100, 2]);
    const amount = screen.getByLabelText('Pixel dithering');
    expect(amount).toHaveValue(100);
    await user.clear(amount);
    await user.type(amount, '40{Enter}');
    expect(settings().pixel_dither).toEqual([40, 2]);

    await user.click(screen.getByLabelText('Dither pattern'));
    await user.click(screen.getByRole('option', { name: 'Ordered 4×4' }));
    expect(settings().pixel_dither).toEqual([40, 1]);
  });

  it('writes the display options', async () => {
    const user = userEvent.setup();
    renderWithTheme(<ImageScreen />);

    expect(settings().screen_redraw).toBe(2);
    await user.click(screen.getByLabelText('View while rendering'));
    await user.click(screen.getByRole('option', { name: 'View on completion' }));
    expect(settings().screen_redraw).toBe(0);

    const rate = screen.getByLabelText('Redraw interval');
    expect(rate).toHaveValue(5);
    await user.clear(rate);
    await user.type(rate, '12{Enter}');
    expect(settings().redraw_rate).toBe(12);
  });

  it('says the palette controls are dropped', () => {
    renderWithTheme(<ImageScreen />);
    expect(screen.getByText(/palette controls/i)).toHaveTextContent('port-plan §8.3');
  });
});
