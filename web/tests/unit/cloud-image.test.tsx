/**
 * Importing a picture as the cloud density pattern (pending row A6): the pure
 * RGBA → 256 × 256 density conversion (`screens/sky/cloudImage.ts`) and the
 * Sky screen's Import image… button, which must sit next to the faithful
 * Load .CLD… and write through the same pattern/blob path.
 *
 * The conversion rule is documented in docs/formats/cld.md §Import image:
 * luminance (Rec. 601), alpha over black, centre crop to square, area-average
 * box filter. Density 0 is clear and 255 dense.
 *
 * The component case stubs the file picker (the File System Access API) and
 * the shared image decoder, so no browser decoding happens.
 */
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MemoryBlobStore, setSceneBlobStore } from '@/io/blobStore';
import { SkyScreen } from '@/screens/SkyScreen';
import { setCloudImageDecoder } from '@/screens/sky/cloudFiles';
import {
  CLOUD_DENSITY_SIZE,
  imageToCloudDensity,
  type CloudSourceImage,
} from '@/screens/sky/cloudImage';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';

import { renderWithTheme } from './helpers';

/** An RGBA image built from a per-pixel `[r, g, b, a]` function. */
function image(
  width: number,
  height: number,
  pixel: (x: number, y: number) => readonly [number, number, number, number],
): CloudSourceImage {
  const pixels = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = pixel(x, y);
      const offset = (x + y * width) * 4;
      pixels[offset] = r;
      pixels[offset + 1] = g;
      pixels[offset + 2] = b;
      pixels[offset + 3] = a;
    }
  }
  return { width, height, pixels };
}

const grey = (value: number) => [value, value, value, 255] as const;

/** The density at `x, y` in a converted pattern. */
function at(density: Uint8Array, x: number, y: number): number {
  return density[x + y * CLOUD_DENSITY_SIZE]!;
}

describe('image → cloud density (RGBA → 256 × 256)', () => {
  it('always returns the 65 536-byte 256 × 256 buffer', () => {
    const density = imageToCloudDensity(image(3, 7, () => grey(0)));
    expect(density).toBeInstanceOf(Uint8Array);
    expect(density.length).toBe(CLOUD_DENSITY_SIZE * CLOUD_DENSITY_SIZE);
    expect(CLOUD_DENSITY_SIZE).toBe(256);
  });

  it('turns a constant picture into that constant density (luminance)', () => {
    for (const value of [0, 1, 64, 128, 200, 255]) {
      const density = imageToCloudDensity(image(8, 8, () => grey(value)));
      expect(new Set(density).size, `value ${value}`).toBe(1);
      expect(at(density, 0, 0)).toBe(value);
      expect(at(density, 255, 255)).toBe(value);
    }
  });

  it('weights the channels by Rec. 601 luminance, not the average', () => {
    const density = imageToCloudDensity(image(1, 1, () => [255, 0, 0, 255]));
    // 0.299 · 255 = 76.245
    expect(at(density, 0, 0)).toBe(76);
    const green = imageToCloudDensity(image(1, 1, () => [0, 255, 0, 255]));
    expect(at(green, 0, 0)).toBe(150); // 0.587 · 255 = 149.685
    const blue = imageToCloudDensity(image(1, 1, () => [0, 0, 255, 255]));
    expect(at(blue, 0, 0)).toBe(29); // 0.114 · 255 = 29.07
  });

  it('composites alpha over black, so a transparent pixel is clear', () => {
    const transparent = imageToCloudDensity(image(4, 4, () => [255, 255, 255, 0]));
    expect(new Set(transparent)).toEqual(new Set([0]));
    const half = imageToCloudDensity(image(4, 4, () => [255, 255, 255, 128]));
    expect(at(half, 0, 0)).toBe(128); // 255 · 128 / 255
  });

  it('maps a known 256-wide gradient column for column', () => {
    const density = imageToCloudDensity(image(256, 256, (x) => grey(x)));
    for (const [x, y] of [
      [0, 0],
      [7, 99],
      [128, 255],
      [255, 0],
    ] as const) {
      expect(at(density, x, y)).toBe(x);
    }
    // Each column is uniform down the pattern.
    expect(at(density, 200, 0)).toBe(at(density, 200, 255));
  });

  it('centre-crops a wide picture instead of stretching it', () => {
    // 512 × 256 gradient, 0..255 over two pixels per level: columns 128..383
    // are the centred square, so the pattern starts at level 64.
    const density = imageToCloudDensity(image(512, 256, (x) => grey(Math.floor(x / 2))));
    expect(at(density, 0, 0)).toBe(64);
    expect(at(density, 255, 0)).toBe(191);
    expect(at(density, 128, 0)).toBe(128);
    // Rows are unaffected by a horizontal crop: every row is the same.
    expect(at(density, 128, 255)).toBe(128);
  });

  it('centre-crops a tall picture on the Y axis', () => {
    const density = imageToCloudDensity(image(256, 512, (_x, y) => grey(Math.floor(y / 2))));
    expect(at(density, 0, 0)).toBe(64);
    expect(at(density, 0, 255)).toBe(191);
    expect(at(density, 0, 128)).toBe(128);
    expect(at(density, 255, 128)).toBe(128);
  });

  it('box-averages blocks when downscaling a non-square picture', () => {
    // 512 × 128: the centred 128 × 128 square is two 64-px vertical bands
    // (white 192..255, black 256..319), each landing on 128 pattern columns.
    const density = imageToCloudDensity(
      image(512, 128, (x) => grey(x >= 192 && x < 256 ? 255 : 0)),
    );
    expect(at(density, 0, 0)).toBe(255);
    expect(at(density, 127, 127)).toBe(255);
    expect(at(density, 128, 0)).toBe(0);
    expect(at(density, 255, 127)).toBe(0);
  });

  it('repeats source pixels when upscaling a small picture', () => {
    // 4 × 4: the top-left 2 × 2 is black, the rest white → four 128-px quadrants.
    const density = imageToCloudDensity(image(4, 4, (x, y) => grey(x < 2 && y < 2 ? 0 : 255)));
    expect(at(density, 0, 0)).toBe(0);
    expect(at(density, 127, 127)).toBe(0);
    expect(at(density, 128, 0)).toBe(255);
    expect(at(density, 0, 128)).toBe(255);
    expect(at(density, 128, 128)).toBe(255);
    expect(at(density, 255, 255)).toBe(255);
  });

  it('rejects a missing or short pixel buffer', () => {
    expect(() => imageToCloudDensity({ width: 4, height: 4, pixels: new Uint8Array(60) })).toThrow(
      /expected 64 RGBA bytes/,
    );
    expect(() => imageToCloudDensity({ width: 0, height: 4, pixels: new Uint8Array(0) })).toThrow(
      /0×4/,
    );
  });
});

/** The File System Access picker, as `openFile` calls it. */
function stubFilePicker(name: string, bytes = new Uint8Array([1, 2, 3, 4])): void {
  vi.stubGlobal(
    'showOpenFilePicker',
    vi.fn(async () => [
      { name, getFile: async () => ({ name, arrayBuffer: async () => bytes.buffer }) },
    ]),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  setCloudImageDecoder(null);
  setSceneBlobStore(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
});

describe('Sky screen: Import image… (A6)', () => {
  it('sits next to Load .CLD… and stores the decoded picture as the pattern', async () => {
    const blobs = new MemoryBlobStore();
    setSceneBlobStore(blobs);
    stubFilePicker('clouds.png');
    const decode = vi.fn(async () => ({
      width: 2,
      height: 2,
      pixels: new Uint8Array(2 * 2 * 4).fill(255),
    }));
    setCloudImageDecoder(decode);

    const user = userEvent.setup();
    renderWithTheme(<SkyScreen />);

    const loadButton = screen.getByRole('button', { name: 'Load .CLD…' });
    const importButton = screen.getByRole('button', { name: 'Import image…' });
    // The extra lives in the same button row, right after the faithful picker.
    expect(importButton.parentElement).toBe(loadButton.parentElement);
    expect(loadButton.nextElementSibling).toBe(importButton);

    await user.click(importButton);

    await waitFor(() =>
      expect(useSceneStore.getState().document.cloudPatternBlobId).not.toBeNull(),
    );
    expect(decode).toHaveBeenCalledWith(expect.any(Uint8Array), 'clouds.png');
    expect(screen.getByText('Loaded clouds.png')).toBeInTheDocument();

    // The same blob path as a loaded .CLD: 65 536 bytes of white → density 255.
    const id = useSceneStore.getState().document.cloudPatternBlobId!;
    const density = await blobs.get(id);
    expect(density).toHaveLength(CLOUD_DENSITY_SIZE * CLOUD_DENSITY_SIZE);
    expect(new Set(density)).toEqual(new Set([255]));

    // The pattern select shows it as the loaded pattern; one undo drops it.
    expect(screen.getByLabelText('Cloud pattern')).toHaveTextContent('Loaded: clouds.png');
    act(() => useSceneStore.getState().undo());
    expect(useSceneStore.getState().document.cloudPatternBlobId).toBeNull();
    expect(screen.getByLabelText('Cloud pattern')).toHaveTextContent('Generated (startup pattern)');
  });

  it('reports a decode failure in the cloud status instead of throwing', async () => {
    setSceneBlobStore(new MemoryBlobStore());
    stubFilePicker('broken.png');
    setCloudImageDecoder(async () => {
      throw new Error('cannot decode broken.png');
    });

    const user = userEvent.setup();
    renderWithTheme(<SkyScreen />);
    await user.click(screen.getByRole('button', { name: 'Import image…' }));

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('cannot decode broken.png'),
    );
    expect(useSceneStore.getState().document.cloudPatternBlobId).toBeNull();
  });
});
