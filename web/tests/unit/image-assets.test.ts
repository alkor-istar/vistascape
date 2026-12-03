/**
 * The Image screen's overlay images (M8 step 6): the document key and the
 * decode cache, the resolution order (embedded blob before the bundled
 * library), the `BackgroundFile`/`ForegroundFile` script hooks, the pixel→UV
 * mapping the compositor shader uses (single pass and tiles) and the
 * foreground's black key. The decoders are faked, so this runs without a
 * browser or a worker.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MemoryBlobStore, setSceneBlobStore } from '@/io/blobStore';
import { createDefaultDocument, type SceneDocument, type V4sImport } from '@/scene/document';
import {
  clearImageCache,
  getImageAssets,
  resolveImportedImages,
  imageAssetsKey,
  imageEnabled,
  imageExtension,
  imageScriptHooks,
  loadImageAssets,
  loadBundledImage,
  loadImageFile,
  resetImageAssets,
  setImageSources,
  whenImageAssetsSettled,
  IMAGE_FILE_ACCEPT,
  type ImageSources,
} from '@/scene/imageAssets';
import {
  compositeForeground,
  hasAlphaTransparency,
  imagePassFrame,
  imagePassScale,
  isForegroundKey,
  imageUv,
  type FrameSize,
} from '@/render/imageQuad';
import { IMAGE_FRAGMENT } from '@/render/shaders/image';
import { createScriptFileReader } from '@/scene/script/files';
import { exportSections } from '@/scene/v4s';
import { runScript } from '@/scene/script/interpreter';
import { useSceneStore } from '@/scene/store';
import { tileGrid, type RenderTile } from '@/render/tiles';

/** Fake sources: every call is counted, and the decoders return solid pixels. */
function fakeSources(patch: Partial<ImageSources> = {}) {
  const calls = { blob: 0, bundledFile: 0, browserImage: 0, kernelImage: 0 };
  const sources: ImageSources = {
    blob: async () => {
      calls.blob += 1;
      return new Uint8Array(2 * 2 * 4).fill(9);
    },
    bundledFile: async () => {
      calls.bundledFile += 1;
      return new Uint8Array([1, 2, 3]);
    },
    browserImage: async () => {
      calls.browserImage += 1;
      return { width: 4, height: 4, pixels: new Uint8Array(4 * 4 * 4).fill(7) };
    },
    kernelImage: async () => {
      calls.kernelImage += 1;
      return { width: 3, height: 5, pixels: new Uint8Array(3 * 5 * 4).fill(5) };
    },
    ...patch,
  };
  return { sources, calls };
}

/** The script hooks' file seam: a picker answer is supplied per test. */
function reader(overrides: Parameters<typeof createScriptFileReader>[0] = {}) {
  return createScriptFileReader({ pick: async () => null, ...overrides });
}

/** A picked user file, as the picker answers it. */
function pickedFile(name = 'My Sunset.tga') {
  return { name, bytes: Uint8Array.of(1, 2, 3) };
}

function documentWithImages(): SceneDocument {
  const document = createDefaultDocument();
  document.images.background = {
    blobId: 'bg-blob',
    width: 2,
    height: 2,
    name: 'BackGr/Sunset1.webp',
  };
  return document;
}

beforeEach(() => {
  clearImageCache();
  resetImageAssets();
  setImageSources(null);
  setSceneBlobStore(new MemoryBlobStore());
});

describe('the overlay key', () => {
  it('ignores everything outside the two refs and their flags', () => {
    const document = documentWithImages();
    const before = imageAssetsKey(document);
    document.settings.exposure += 1;
    document.settings.image_size = [640, 480];
    expect(imageAssetsKey(document)).toBe(before);
  });

  it('changes with a ref field and with either enable flag', () => {
    const document = documentWithImages();
    const keys = new Set([imageAssetsKey(document)]);
    for (const patch of [
      () => (document.images.background!.blobId = 'other'),
      () => (document.images.background!.name = 'other.tga'),
      () => (document.images.background!.width = 3),
      () => (document.images.foreground = { blobId: 'fg', width: 1, height: 1, name: 'a.tga' }),
      () => (document.settings.background = 1),
      () => (document.settings.foreground = 1),
    ]) {
      patch();
      keys.add(imageAssetsKey(document));
    }
    expect(keys.size).toBe(7);
  });

  it('reads the extension of a Windows path', () => {
    expect(imageExtension('BackGr\\Sunset1.webp')).toBe('webp');
    expect(imageExtension('/tmp/a.PNG')).toBe('png');
    expect(imageExtension('noextension')).toBe('');
  });
});

describe('loading the overlays', () => {
  it('prefers the document blob over the bundled library', async () => {
    const { sources, calls } = fakeSources();
    const document = documentWithImages();
    const loaded = await loadImageAssets(document, sources);
    expect(loaded.background).toEqual({ width: 2, height: 2, pixels: new Uint8Array(16).fill(9) });
    expect(loaded.foreground).toBeNull();
    expect(calls.blob).toBe(1);
    expect(calls.bundledFile).toBe(0);
  });

  it('falls back to the bundled file when the blob is missing', async () => {
    const { sources, calls } = fakeSources();
    const document = createDefaultDocument();
    document.images.background = {
      blobId: '',
      width: 0,
      height: 0,
      name: 'BackGr/Sunset1.webp',
    };
    const loaded = await loadImageAssets(document, sources);
    expect(calls.bundledFile).toBe(1);
    // The bundled file is a WebP, so the browser decodes it.
    expect(calls.browserImage).toBe(1);
    expect(calls.kernelImage).toBe(0);
    expect(loaded.background).toEqual({ width: 4, height: 4, pixels: new Uint8Array(64).fill(7) });
  });

  it('decodes a picked .tga through the kernel', async () => {
    const { sources, calls } = fakeSources();
    const document = createDefaultDocument();
    document.images.foreground = { blobId: '', width: 0, height: 0, name: 'sky.png' };
    const loaded = await loadImageAssets(document, sources);
    // A name outside the bundled library is only a hint: nothing is decoded.
    expect(calls.bundledFile).toBe(0);
    expect(loaded.foreground).toBeNull();

    setImageSources(sources);
    useSceneStore.getState().replaceDocument(createDefaultDocument());
    await loadImageFile('foreground', { name: 'sky.tga', bytes: Uint8Array.of(1) });
    expect(calls.kernelImage).toBe(1);
    expect(calls.browserImage).toBe(0);
    expect(useSceneStore.getState().document.images.foreground?.height).toBe(5);
  });

  it('reports a side whose pixels do not match its size', async () => {
    const { sources } = fakeSources();
    const document = documentWithImages();
    document.images.background!.width = 3;
    const loaded = await loadImageAssets(document, sources);
    expect(loaded.background).toBeNull();
    expect(loaded.failures[0]).toContain('expected 3×2 RGBA');
  });

  it('decodes each source once across documents that share it', async () => {
    const { sources, calls } = fakeSources();
    await loadImageAssets(documentWithImages(), sources);
    await loadImageAssets(documentWithImages(), sources);
    expect(calls.blob).toBe(1);
  });
});

describe('the BackgroundFile / ForegroundFile hooks', () => {
  it('sets the name, the flag and the blob', async () => {
    const { sources } = fakeSources();
    setImageSources(sources);
    useSceneStore.getState().replaceDocument(createDefaultDocument());
    const hooks = imageScriptHooks(reader({ pick: async () => pickedFile() }));

    await hooks.BackgroundFile!(['BackGr/Sunset1.webp'], {} as never);
    let document = useSceneStore.getState().document;
    expect(document.settings.background).toBe(1);
    expect(document.images.background?.name).toBe('My Sunset.tga');
    expect(document.images.background?.height).toBe(5);
    expect(document.images.background?.blobId).toMatch(/^[0-9a-f]{64}$/);

    await hooks.ForegroundFile!(['ForeGr/Castle1.webp'], {} as never);
    document = useSceneStore.getState().document;
    expect(document.settings.foreground).toBe(1);
    expect(document.images.foreground?.name).toBe('My Sunset.tga');
  });

  it('loads a bundled library name without the picker', async () => {
    const { sources, calls } = fakeSources();
    setImageSources(sources);
    useSceneStore.getState().replaceDocument(createDefaultDocument());
    // The expanded dev-route URL and the plain bundled path both resolve to
    // the manifest's entry.
    await loadBundledImage('background', '/assets/textures/BackGr/Sunset1.webp');
    expect(calls.bundledFile).toBe(1);
    expect(useSceneStore.getState().document.images.background?.name).toBe('BackGr/Sunset1.webp');
    expect(useSceneStore.getState().document.settings.background).toBe(1);
  });

  it('asks the picker for the referenced file (F10)', async () => {
    const { sources } = fakeSources();
    setImageSources(sources);
    useSceneStore.getState().replaceDocument(createDefaultDocument());
    const picked = vi.fn(async () => pickedFile());
    const hooks = imageScriptHooks(reader({ pick: picked }));
    const result = await runScript(
      'Vista Script File\n\nBackgroundFile C:\\x\\Sunset1.tga\n',
      useSceneStore,
      { hooks },
    );
    expect(result.errors).toBe(0);
    expect(picked).toHaveBeenCalledWith({
      path: 'C:\\x\\Sunset1.tga',
      accept: IMAGE_FILE_ACCEPT,
      description: 'Background image',
    });
    const document = useSceneStore.getState().document;
    expect(document.images.background?.name).toBe('My Sunset.tga');
    expect(document.settings.background).toBe(1);
    // The run says the user has to choose the file the script names.
    expect(result.messages.some((message) => /choose the file/.test(message.text))).toBe(true);
  });

  it('reports a cancelled picker instead of loading nothing silently', async () => {
    const { sources } = fakeSources();
    setImageSources(sources);
    useSceneStore.getState().replaceDocument(createDefaultDocument());
    const hooks = imageScriptHooks(reader());
    const result = await runScript(
      'Vista Script File\n\nBackgroundFile C:\\x\\Sunset1.tga\n',
      useSceneStore,
      { hooks },
    );
    expect(result.errors).toBe(1);
    expect(result.messages.some((message) => message.text.includes('no file chosen'))).toBe(true);
    expect(useSceneStore.getState().document.images.background).toBeNull();
  });
});

describe('the script commands', () => {
  it('BackgroundOff clears the flag but keeps the image', async () => {
    const { sources } = fakeSources();
    setImageSources(sources);
    useSceneStore.getState().replaceDocument(createDefaultDocument());
    await loadBundledImage('background', 'BackGr/Sunset1.webp');
    await loadBundledImage('foreground', 'ForeGr/Castle1.webp');
    const result = await runScript(
      ['Vista Script File', '', 'BackgroundOff', 'ForegroundOff', ''].join('\n'),
      useSceneStore,
      { hooks: imageScriptHooks(reader()) },
    );
    expect(result.errors).toBe(0);
    const document = useSceneStore.getState().document;
    expect(imageEnabled(document, 'background')).toBe(false);
    expect(imageEnabled(document, 'foreground')).toBe(false);
    expect(document.images.background).not.toBeNull();
    expect(document.images.foreground).not.toBeNull();
  });

  it('BackgroundOn enables the loaded image again', async () => {
    const { sources } = fakeSources();
    setImageSources(sources);
    useSceneStore.getState().replaceDocument(createDefaultDocument());
    await loadBundledImage('background', 'BackGr/Sunset1.webp');
    await runScript(
      ['Vista Script File', '', 'BackgroundOff', 'BackgroundOn', ''].join('\n'),
      useSceneStore,
      { hooks: imageScriptHooks(reader()) },
    );
    expect(useSceneStore.getState().document.settings.background).toBe(1);
  });
});

describe('the store', () => {
  it('settles once the resolved pixels match the document', async () => {
    const { sources } = fakeSources();
    setImageSources(sources);
    useSceneStore.getState().replaceDocument(documentWithImages());
    await whenImageAssetsSettled();
    const assets = getImageAssets();
    expect(assets.status).toBe('ready');
    expect(assets.background?.width).toBe(2);
    expect(assets.foreground).toBeNull();
    expect(assets.error).toBeNull();
  });

  it('reports an unresolvable side without failing the other', async () => {
    const { sources } = fakeSources({
      blob: async () => null,
    });
    setImageSources(sources);
    const document = documentWithImages();
    document.images.foreground = {
      blobId: '',
      width: 0,
      height: 0,
      name: 'ForeGr/Castle1.webp',
    };
    useSceneStore.getState().replaceDocument(document);
    await whenImageAssetsSettled();
    const assets = getImageAssets();
    expect(assets.background).toBeNull();
    expect(assets.foreground?.height).toBe(4);
    expect(assets.error).toContain('background');
  });
});

describe('the compositor UV', () => {
  const frame: FrameSize = { width: 800, height: 600 };
  const image: FrameSize = { width: 710, height: 475 };

  it('maps the frame top-left to the image top-left', () => {
    // gl_FragCoord of the top-left pixel of a 600-row framebuffer: y = 599.5.
    const { u, v, inside } = imageUv(0.5, 599.5, frame, image);
    expect(inside).toBe(true);
    expect(u).toBeCloseTo(0.5 / 710, 10);
    expect(v).toBeCloseTo(0.5 / 475, 10);
  });

  it('fits the image to the whole frame by default (scale 1.00 = the output size)', () => {
    // Default placement (0, 0, 1, 1): output x = 400 samples image column
    // 400 × 710/800 = 355, and the frame's right/bottom edges reach the
    // image's last texels — the image is scaled to the output, not copied 1:1.
    const { u } = imageUv(400.5, 599.5, frame, image);
    expect(Math.floor(u * image.width)).toBe(355);
    const last = imageUv(799.5, 0.5, frame, image);
    expect(last.inside).toBe(true);
    expect(Math.floor(last.u * image.width)).toBe(709);
    expect(Math.floor(last.v * image.height)).toBe(474);
  });

  it('samples the texel centre, not its edge (R14)', () => {
    // Texel 0's centre is image x = 0.5, so the top-left frame pixel reads the
    // first texel with no half-texel bias. An edge UV (0/710) was measured one
    // texel up-left of the expected copy on the sunset sky band.
    const { u, v } = imageUv(0.5, 599.5, frame, image);
    expect(u * image.width).toBeCloseTo(0.5, 10);
    expect(v * image.height).toBeCloseTo(0.5, 10);
    // With the frame the image's own size the default placement is exactly
    // 1:1, so the frame's bottom-right pixel reads the last texel's centre.
    const same: FrameSize = { width: image.width, height: image.height };
    const last = imageUv(image.width - 0.5, 0.5, same, image);
    expect(last.inside).toBe(true);
    expect(last.u * image.width).toBeCloseTo(image.width - 0.5, 10);
    expect(last.v * image.height).toBeCloseTo(image.height - 0.5, 10);
  });

  it('replicates a supersampled block onto one output pixel at scale 2', () => {
    // Output pixel (400, top-down row 0) is drawing pixels 800/801 × 1198/1199
    // (gl_FragCoord 800.5/801.5, 1199.5/1198.5): floor(drawing / 2) = 400/599
    // for the whole 2×2 block, so it reads one image texel and the reduce
    // reproduces it exactly. Default placement maps it to texel (355, 0).
    for (const fragmentX of [800.5, 801.5]) {
      for (const fragmentY of [1199.5, 1198.5]) {
        const { u, v, inside } = imageUv(fragmentX, fragmentY, frame, image, undefined, 2);
        expect(inside).toBe(true);
        expect(Math.floor(u * image.width)).toBe(355);
        expect(Math.floor(v * image.height)).toBe(0);
      }
    }
    expect(Math.floor(imageUv(799.5, 1199.5, frame, image, undefined, 2).u * image.width)).toBe(
      354,
    );
  });

  it('stops at the placed image edge instead of tiling', () => {
    // Scale 0.5 draws the image at 400×300 output pixels from (0, 0).
    const half = { x: 0, y: 0, scaleX: 0.5, scaleY: 0.5 };
    expect(imageUv(399.5, 599.5, frame, image, undefined, 1, half).inside).toBe(true);
    expect(imageUv(400.5, 599.5, frame, image, undefined, 1, half).inside).toBe(false);
    // Top-down row 299 is the last covered row (outputY 300 → fragmentY 300.5).
    expect(imageUv(0.5, 300.5, frame, image, undefined, 1, half).inside).toBe(true);
    expect(imageUv(0.5, 299.5, frame, image, undefined, 1, half).inside).toBe(false);
  });

  it('offsets the image by its X/Y placement in output pixels', () => {
    const shifted = { x: 100, y: 50, scaleX: 1, scaleY: 1 };
    // Top-down pixel (100, 50) is the image's top-left texel: bottom-up
    // fragmentY = 599 - 50 + 0.5 = 549.5.
    const first = imageUv(100.5, 549.5, frame, image, undefined, 1, shifted);
    expect(first.inside).toBe(true);
    expect(first.u * image.width).toBeCloseTo(0.5, 10);
    expect(first.v * image.height).toBeCloseTo(0.5, 10);
    // One pixel left of or above the offset is outside the image.
    expect(imageUv(99.5, 549.5, frame, image, undefined, 1, shifted).inside).toBe(false);
    expect(imageUv(100.5, 550.5, frame, image, undefined, 1, shifted).inside).toBe(false);
  });

  it('zooms the image by its scale (2.00 draws it twice the output size)', () => {
    const zoomed = { x: 0, y: 0, scaleX: 2, scaleY: 2 };
    // Output x = 400 samples image 400 × 710 / 1600 = 177.5 → texel 177.
    const { u, inside } = imageUv(400.5, 599.5, frame, image, undefined, 1, zoomed);
    expect(inside).toBe(true);
    expect(Math.floor(u * image.width)).toBe(177);
  });

  it('treats a non-positive scale as covering nothing', () => {
    const zero = { x: 0, y: 0, scaleX: 0, scaleY: 1 };
    expect(imageUv(0.5, 599.5, frame, image, undefined, 1, zero).inside).toBe(false);
  });

  it('picks the drawing→output factor per target: supersample for final, canvas-per-image pixels for preview', () => {
    expect(imagePassScale({ target: 'final' }, 1600, 800)).toBe(1);
    expect(imagePassScale({ target: 'final', supersample: 2 }, 1600, 800)).toBe(2);
    expect(imagePassScale({ target: 'final', supersample: 4 }, 3200, 800)).toBe(4);
    // Preview: the output frame is the image size (800 wide), so a 1600-px
    // canvas draws at 2 output px per image px, a half-resolution 400-px
    // buffer at 0.5 — placement stays in image-size pixels either way.
    expect(imagePassScale({ target: 'preview' }, 1600, 800)).toBe(2);
    expect(imagePassScale({ target: 'preview', scale: 0.5 }, 400, 800)).toBe(0.5);
  });

  it('frames a half-resolution preview against the image size, so placement does not move', () => {
    // Image size (output) 800×600; the preview draws at 50% → buffer 400×300.
    const scale = imagePassScale({ target: 'preview', scale: 0.5 }, 400, 800);
    const { frame: outFrame } = imagePassFrame(null, 400, 300, scale);
    expect(outFrame).toEqual({ width: 800, height: 600 });
    // Placement (0, 0, 0.5, 0.5) covers output pixels x 0..399, y 0..299
    // (top-down). The boundary must be the same in *output* pixels at either
    // resolution: drawing pixel 199.5 → output 399 (inside), 200.5 → 400
    // (outside) at scale 0.5; at full resolution 399.5/400.5 directly.
    const half = { x: 0, y: 0, scaleX: 0.5, scaleY: 0.5 };
    expect(imageUv(199.5, 299.5, outFrame, image, undefined, 0.5, half).inside).toBe(true);
    expect(imageUv(200.5, 299.5, outFrame, image, undefined, 0.5, half).inside).toBe(false);
    expect(imageUv(399.5, 599.5, frame, image, undefined, 1, half).inside).toBe(true);
    expect(imageUv(400.5, 599.5, frame, image, undefined, 1, half).inside).toBe(false);
    // Vertically: bottom-up fragmentY 299.5 in the 300-row buffer is output
    // row 599 → top-down row 0, the image's first row (inside); fragmentY
    // 149.5 is output row 299 → top-down row 300, just past the image.
    expect(imageUv(0.5, 299.5, outFrame, image, undefined, 0.5, half).inside).toBe(true);
    expect(imageUv(0.5, 149.5, outFrame, image, undefined, 0.5, half).inside).toBe(false);
  });

  it('lands an X/Y offset at the same image-size pixel in a preview-sized and a final render', () => {
    // Placement (100, 50, 1, 1) against an 800×600 image frame. Final render:
    // 800×600 drawing at scale 1 — output pixel (100, 50) top-down is the
    // image's top-left texel, bottom-up fragment (100.5, 549.5).
    const shifted = { x: 100, y: 50, scaleX: 1, scaleY: 1 };
    const outFrame: FrameSize = { width: 800, height: 600 };
    const fin = imageUv(100.5, 549.5, outFrame, image, undefined, 1, shifted);
    expect(fin.inside).toBe(true);
    expect(fin.u * image.width).toBeCloseTo(0.5, 10);
    // Preview: 400×300 drawing at scale 0.5 — the same output pixel (100, 50)
    // is drawing pixels 50.5 × 274.5 (floor(50.5/0.5) = 100, floor(274.5/0.5)
    // = 549 → top-down row 50), so it samples the identical texel.
    const prev = imageUv(50.5, 274.5, outFrame, image, undefined, 0.5, shifted);
    expect(prev.inside).toBe(true);
    expect(prev.u).toBeCloseTo(fin.u, 10);
    expect(prev.v).toBeCloseTo(fin.v, 10);
    // The boundary moves with the output grid, not the drawing buffer: one
    // output pixel left of the offset is outside at both scales.
    expect(imageUv(99.5, 549.5, outFrame, image, undefined, 1, shifted).inside).toBe(false);
    expect(imageUv(49.5, 274.5, outFrame, image, undefined, 0.5, shifted).inside).toBe(false);
  });

  it('mirrors the shader, which samples the same texel centre (R14)', () => {
    // A GLSL program cannot be executed here, so pin the two lines that carry
    // the convention; the tiling parity spec gates the actual pixels.
    expect(IMAGE_FRAGMENT).toContain('(floor(imagePixel) + 0.5) / uImageSize');
    expect(IMAGE_FRAGMENT).toContain('uImageZoom');
    expect(IMAGE_FRAGMENT).toContain('uImageAlpha');
  });

  it('uses the full-frame pixel for a tile at (0,0)', () => {
    const tile: RenderTile = {
      frameWidth: 800,
      frameHeight: 600,
      x: 0,
      y: 0,
      width: 300,
      height: 300,
    };
    // The tile covers the frame's bottom-left 300×300: its top row is
    // top-down row 300 (frame bottom-up row 299). Default placement maps
    // frame pixel (0, 300) to image texel (0, 300 × 475/600 = 237).
    const { u, v, inside } = imageUv(0.5, 299.5, frame, image, { x: tile.x, y: tile.y });
    expect(inside).toBe(true);
    expect(Math.floor(u * image.width)).toBe(0);
    expect(Math.floor(v * image.height)).toBe(237);
    // Its bottom-left pixel is frame top-down row 599 → image row
    // 599 × 475/600 = 474, the image's last row: still covered.
    expect(imageUv(0.5, 0.5, frame, image, { x: tile.x, y: tile.y }).inside).toBe(true);
  });

  it('uses the full-frame pixel for a middle tile', () => {
    const tile: RenderTile = {
      frameWidth: 800,
      frameHeight: 600,
      x: 300,
      y: 300,
      width: 300,
      height: 300,
    };
    // Tile-local (0.5, 0.5) is frame pixel (300, 300) bottom-up = top-down
    // (300, 299) → image texel (300 × 710/800 = 266, 299 × 475/600 = 236).
    const { u, v } = imageUv(0.5, 0.5, frame, image, { x: tile.x, y: tile.y });
    expect(Math.floor(u * image.width)).toBe(266);
    expect(Math.floor(v * image.height)).toBe(236);
  });

  it('uses the full-frame pixel for the last, overhanging tile', () => {
    const tiles = tileGrid(800, 600, 300);
    const last = tiles[tiles.length - 1]!;
    // 3 columns of 267 px and 2 rows of 300 px: the last tile overhangs the
    // frame's right edge by one column (534 + 267 = 801).
    expect([last.x, last.y, last.width, last.height]).toEqual([534, 300, 267, 300]);
    // The tile's own top-left pixel: local (0.5, height - 0.5) is frame
    // pixel (534, 599) bottom-up = top-down (534, 0) → image texel
    // (534 × 710/800 = 473.9 → 473, 0).
    const { u, v, inside } = imageUv(0.5, last.height - 0.5, frame, image, {
      x: last.x,
      y: last.y,
    });
    expect(inside).toBe(true);
    expect(Math.floor(u * image.width)).toBe(473);
    expect(Math.floor(v * image.height)).toBe(0);
    // Tile column 176 is frame column 710 → image column 710 × 710/800 = 630.1 → 630.
    const column = imageUv(176.5, last.height - 0.5, frame, image, { x: last.x, y: last.y });
    expect(column.inside).toBe(true);
    expect(Math.floor(column.u * image.width)).toBe(630);
  });

  it('applies the placement after the tile origin', () => {
    // Tile (300, 300), placement offset (100, 50): tile-local (0.5, 0.5) is
    // frame top-down (300, 299) → image ((300−100) × 710/800 = 177.5,
    // (299−50) × 475/600 = 197.7) → texel (177, 197).
    const shifted = { x: 100, y: 50, scaleX: 1, scaleY: 1 };
    const { u, v, inside } = imageUv(0.5, 0.5, frame, image, { x: 300, y: 300 }, 1, shifted);
    expect(inside).toBe(true);
    expect(Math.floor(u * image.width)).toBe(177);
    expect(Math.floor(v * image.height)).toBe(197);
  });
});

describe('the foreground key', () => {
  it('keys pure black only', () => {
    expect(isForegroundKey(0, 0, 0)).toBe(true);
    expect(isForegroundKey(1, 0, 0)).toBe(false);
    expect(isForegroundKey(0, 0, 1)).toBe(false);
    expect(isForegroundKey(255, 255, 255)).toBe(false);
  });

  it('detects a real alpha channel', () => {
    // vignette.webp is black in every RGB texel; only its alpha carries the art.
    const vignette = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 128, 10, 20, 30, 255]);
    expect(hasAlphaTransparency(vignette)).toBe(true);
    // Castle1.webp: opaque black texels and lossy-WebP edge noise (alpha ≥ 247).
    const castle = new Uint8Array([0, 0, 0, 255, 200, 10, 10, 247, 1, 2, 3, 255]);
    expect(hasAlphaTransparency(castle)).toBe(false);
  });

  it('composites a black-keyed foreground over the frame', () => {
    const frame = new Uint8Array([100, 100, 100, 255, 100, 100, 100, 255]);
    const image = {
      width: 2,
      height: 1,
      pixels: new Uint8Array([0, 0, 0, 255, 50, 60, 70, 255]),
    };
    const out = compositeForeground(frame, 2, 1, image);
    expect(Array.from(out)).toEqual([100, 100, 100, 255, 50, 60, 70, 255]);
  });

  it('composites an alpha-keyed foreground by its alpha channel', () => {
    // vignette-like: black RGB everywhere, the alpha channel carries the art.
    const frame = new Uint8Array([200, 200, 200, 255, 200, 200, 200, 255, 200, 200, 200, 255]);
    const image = {
      width: 3,
      height: 1,
      pixels: new Uint8Array([
        0,
        0,
        0,
        0, // fully transparent: the frame shows through
        0,
        0,
        0,
        128, // half-transparent black: a 50% blend towards black
        255,
        255,
        255,
        255, // opaque white
      ]),
    };
    const out = compositeForeground(frame, 3, 1, image);
    expect(Array.from(out)).toEqual([200, 200, 200, 255, 100, 100, 100, 255, 255, 255, 255, 255]);
  });

  it('scales the foreground to the whole output by default (scale 1.00 = the frame)', () => {
    // A 2×1 image over a 4×2 frame: each image texel fills a 2×2 output block.
    const frame = new Uint8Array(4 * 2 * 4).fill(100);
    for (let i = 3; i < frame.length; i += 4) frame[i] = 255;
    const image = {
      width: 2,
      height: 1,
      pixels: new Uint8Array([10, 20, 30, 255, 40, 50, 60, 255]),
    };
    const out = compositeForeground(frame, 4, 2, image);
    expect(Array.from(out)).toEqual([
      10, 20, 30, 255, 10, 20, 30, 255, 40, 50, 60, 255, 40, 50, 60, 255, 10, 20, 30, 255, 10, 20,
      30, 255, 40, 50, 60, 255, 40, 50, 60, 255,
    ]);
  });

  it('offsets and scales the foreground by its placement', () => {
    // Placement (1, 0, 0.5, 1) on a 4×2 frame draws the 2×1 image at output
    // x = 1..2 (drawn width 4 × 0.5 = 2): output pixel x samples image texel
    // (x − 1) × 2 / 2 = x − 1.
    const frame = new Uint8Array(4 * 2 * 4).fill(100);
    for (let i = 3; i < frame.length; i += 4) frame[i] = 255;
    const image = {
      width: 2,
      height: 1,
      pixels: new Uint8Array([10, 20, 30, 255, 40, 50, 60, 255]),
    };
    const out = compositeForeground(frame, 4, 2, image, { x: 1, y: 0, scaleX: 0.5, scaleY: 1 });
    expect(Array.from(out)).toEqual([
      100, 100, 100, 255, 10, 20, 30, 255, 40, 50, 60, 255, 100, 100, 100, 255, 100, 100, 100, 255,
      10, 20, 30, 255, 40, 50, 60, 255, 100, 100, 100, 255,
    ]);
  });

  it('leaves the frame alone where the placement does not cover or the scale is not positive', () => {
    const frame = new Uint8Array([1, 2, 3, 255, 4, 5, 6, 255]);
    const image = {
      width: 2,
      height: 1,
      pixels: new Uint8Array([10, 20, 30, 255, 40, 50, 60, 255]),
    };
    // Offset past the frame: nothing is covered.
    expect(
      Array.from(compositeForeground(frame, 2, 1, image, { x: 5, y: 0, scaleX: 1, scaleY: 1 })),
    ).toEqual(Array.from(frame));
    // Zero scale: nothing is covered (no division by zero).
    expect(
      Array.from(compositeForeground(frame, 2, 1, image, { x: 0, y: 0, scaleX: 0, scaleY: 1 })),
    ).toEqual(Array.from(frame));
  });
});

/** A document imported from a `.V4S` that carried the given image names. */
function importedDocument(names: { background?: string; foreground?: string }): SceneDocument {
  const document = createDefaultDocument();
  const imported: V4sImport = {
    variant: 'vp4',
    header: {},
    headerExtra: {},
    sections: {
      background_name: names.background !== undefined,
      foreground_name: names.foreground !== undefined,
    },
    derived: {
      sunPos: [0, 0, 0],
      cloudThresholds: [0, 0],
      treeMeans: [0, 0],
      texturePresets: [0, 0],
      imageBuffer: [800, 600],
    },
    derivedInputs: {
      sun: [0, 0, 0],
      cloud: [0, 0],
      trees: { density: [0, 0, 0, 0], size: [0, 0, 0, 0] },
      textureLevel: 0,
      imageSize: [800, 600],
    },
    colormapBlobId: null,
    shademapBlobId: null,
    cloudBlobId: null,
    palette: null,
    cloudColours: null,
    objectsRaw: null,
    backgroundName: names.background ?? null,
    foregroundName: names.foreground ?? null,
    backgroundNameRaw: null,
    foregroundNameRaw: null,
  };
  document.importV4s = imported;
  return document;
}

describe('the .V4S image names', () => {
  it('exports the imported names without needing the image blob', () => {
    const document = importedDocument({
      background: 'BackGr/Sunset1.webp',
      foreground: 'ForeGr/Castle1.webp',
    });
    expect(document.images.background).toBeNull();
    const sections = exportSections(document);
    expect(sections.background_name).toBe(true);
    expect(sections.foreground_name).toBe(true);
  });

  it('does not invent a name section for a scene without one', () => {
    const sections = exportSections(createDefaultDocument());
    expect(sections.background_name).toBe(false);
    expect(sections.foreground_name).toBe(false);
  });

  it('resolves an imported name into a blob through the bundled library', async () => {
    const { sources, calls } = fakeSources();
    setImageSources(sources);
    const document = importedDocument({ background: 'BackGr/Sunset1.webp' });
    await resolveImportedImages(document);
    expect(calls.bundledFile).toBe(1);
    expect(document.images.background?.name).toBe('BackGr/Sunset1.webp');
    expect(document.images.background?.width).toBe(4);
    expect(document.images.background?.blobId).toMatch(/^[0-9a-f]{64}$/);
    // The name is the hint only: the flag still comes from the file's header.
    expect(document.settings.background).toBe(0);
  });

  it('leaves the name as the hint when the bundled file cannot be read', async () => {
    const { sources } = fakeSources({
      bundledFile: async () => {
        throw new Error('missing from the bundle');
      },
    });
    setImageSources(sources);
    const document = importedDocument({ background: 'BackGr/Sunset1.webp' });
    await resolveImportedImages(document);
    expect(document.images.background).toBeNull();
    expect(document.importV4s?.backgroundName).toBe('BackGr/Sunset1.webp');
  });
});
