/**
 * The relief layers of the Enhanced material splatting: the derived height
 * and normal (`render/textureRelief.ts`), the bundled relief maps in the
 * manifest (`scripts/optimize-textures.py --normals`), the loader
 * (`scene/textureRelief.ts`) and the extra array layers (`gpu/textures.ts`).
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { buildTextureIndex, groupTextures, TextureArraySet } from '@/render/gpu/textures';
import {
  decodeRelief,
  heightFromAlbedo,
  heightFromReliefImage,
  reliefLayer,
  RELIEF_SLOPE_SCALE,
} from '@/render/textureRelief';
import { BUNDLED_TEXTURES } from '@/scene/bundledAssets';
import type { TextureRef } from '@/scene/document';
import type { TextureAsset, TextureAssets } from '@/scene/textureAssets';
import { loadTextureRelief } from '@/scene/textureRelief';

import { fakeGl } from './helpers/glFake';

const TEXTURES = resolve(__dirname, '../../public/textures');

function rgba(width: number, height: number, value: (x: number, y: number) => number): Uint8Array {
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const v = value(x, y);
      out.set([v, v, v, 255], (y * width + x) * 4);
    }
  }
  return out;
}

/** The pixel size in a WebP header (VP8, VP8L or VP8X). */
function webpSize(bytes: Uint8Array): [number, number] {
  const tag = String.fromCharCode(...bytes.subarray(12, 16));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (tag === 'VP8 ') return [view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff];
  if (tag === 'VP8L') {
    const bits = view.getUint32(21, true);
    return [(bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1];
  }
  if (tag === 'VP8X') {
    const w = bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16);
    const h = bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16);
    return [w + 1, h + 1];
  }
  throw new Error(`not a WebP: ${tag}`);
}

describe('the relief layer', () => {
  it('is flat with a mid height on a uniform map', () => {
    const field = heightFromAlbedo(
      rgba(8, 8, () => 90),
      8,
      8,
    );
    expect([...field.data].every((v) => v === 0.5)).toBe(true);
    const layer = reliefLayer(field);
    for (let i = 0; i < 64; i += 1) {
      expect([...layer.subarray(i * 4, i * 4 + 4)]).toEqual([128, 128, 255, 128]);
    }
  });

  it('stretches the luminance to the full range and tilts away from the slope', () => {
    // A horizontal ramp that wraps: bright on the right, dark on the left.
    const width = 64;
    const field = heightFromAlbedo(
      rgba(width, 4, (x) => x * 4),
      width,
      4,
    );
    expect(Math.min(...field.data)).toBe(0);
    expect(Math.max(...field.data)).toBe(1);
    const layer = reliefLayer(field);
    // Mid-ramp (away from the wrap seam): the height rises with u, so the
    // normal leans towards -u and has no v component.
    const i = (2 * width + 32) * 4;
    const { normal, height } = decodeRelief(layer[i]!, layer[i + 1]!, layer[i + 2]!, layer[i + 3]!);
    // One full-range rise across the whole map is a gentle tilt (≈ -1/64).
    expect(normal[0]).toBeLessThan(-0.005);
    expect(normal[0]).toBeGreaterThan(-0.05);
    expect(Math.abs(normal[1])).toBeLessThan(0.01);
    expect(normal[2]).toBeGreaterThan(0.99);
    expect(height).toBeGreaterThan(0.4);
    expect(height).toBeLessThan(0.6);
    // The slope scale: a height rise of 1 every width/RELIEF_SLOPE_SCALE texels is 45°.
    const ramp = {
      width: 64,
      height: 1,
      data: Float32Array.from({ length: 64 }, (_, x) => (x * RELIEF_SLOPE_SCALE) / 64),
    };
    const tilted = reliefLayer(ramp);
    const nx = decodeRelief(tilted[40]!, tilted[41]!, tilted[42]!, 255).normal;
    expect(nx[0]).toBeCloseTo(-Math.SQRT1_2, 1);
    expect(nx[2]).toBeCloseTo(Math.SQRT1_2, 1);
  });

  it('wraps at the edges, so a tiling map has no seam', () => {
    // A sine that tiles: the edge normals continue the interior pattern.
    const width = 32;
    const field = heightFromAlbedo(
      rgba(width, width, (x) => Math.round(127 + 100 * Math.sin((2 * Math.PI * x) / width))),
      width,
      width,
    );
    const layer = reliefLayer(field);
    const at = (x: number) => layer[(5 * width + x) * 4]!;
    // sin is antisymmetric about 0 and width/2: the slope at x = 0 equals the
    // slope at x = width (wrap) and mirrors the one at width/2.
    expect(Math.abs(at(0) - (255 - at(width / 2)))).toBeLessThanOrEqual(2);
  });

  it('upsamples a half-resolution relief file to the map size', () => {
    const source = rgba(4, 4, (x, y) => (x + y) * 20);
    const same = heightFromReliefImage(source, 4, 4, 4, 4);
    expect(same.data[5]).toBeCloseTo(40 / 255, 6);
    const doubled = heightFromReliefImage(source, 4, 4, 8, 8);
    expect(doubled.width).toBe(8);
    // Texel-centre aligned: the doubled texel (3, 3) maps to source (1.25, 1.25).
    expect(doubled.data[3 * 8 + 3]).toBeCloseTo((2.5 * 20) / 255, 6);
  });
});

describe('the bundled relief maps', () => {
  const ground = BUNDLED_TEXTURES.filter((entry) => entry.group === 'Ground');

  it('give every ground map a relief map at half its size, on disk', () => {
    expect(ground.length).toBeGreaterThan(0);
    for (const entry of ground) {
      const relief = entry.relief!;
      expect(relief, entry.file).toBeDefined();
      expect(relief.file).toBe(
        entry.file.replace(/^Ground\//, 'Ground/height/').replace(/\.\w+$/, '.webp'),
      );
      expect([relief.width, relief.height]).toEqual([
        Math.ceil(entry.width / 2),
        Math.ceil(entry.height / 2),
      ]);
      const path = resolve(TEXTURES, relief.file);
      expect(existsSync(path), path).toBe(true);
      expect(webpSize(new Uint8Array(readFileSync(path)))).toEqual([relief.width, relief.height]);
    }
  });

  it('only exist for ground maps, and the licence covers them', () => {
    for (const entry of BUNDLED_TEXTURES) {
      if (entry.group !== 'Ground') expect(entry.relief).toBeUndefined();
    }
    expect(readFileSync(resolve(TEXTURES, 'LICENSE'), 'utf8')).toContain('Ground/height/');
  });
});

function asset(slot: number, width: number, height: number, value = 80): TextureAsset {
  return { slot, width, height, pixels: rgba(width, height, () => value), mips: null };
}

function ref(slot: number, name: string, blobId: string | null = null): TextureRef {
  return { slot, name, blobId, width: 0, height: 0, deformation: 0 };
}

describe('the relief loader', () => {
  const bundled = BUNDLED_TEXTURES.find((entry) => entry.group === 'Ground')!;

  it('reads a bundled relief file, derives the others and shares equal inputs', async () => {
    const requested: string[] = [];
    const assets: TextureAssets = {
      status: 'ready',
      key: 'k1',
      error: null,
      textures: new Map([
        [0x26, asset(0x26, 4, 4)],
        [0x27, asset(0x27, 4, 4)],
        [0x28, asset(0x28, 2, 2)],
      ]),
    };
    const refs = [ref(0x26, bundled.file), ref(0x27, bundled.file), ref(0x28, 'x.bmp', 'blob1')];
    const relief = await loadTextureRelief(assets, refs, {
      reliefImage: async (file) => {
        requested.push(file);
        return { width: 2, height: 2, pixels: rgba(2, 2, (x) => x * 255) };
      },
    });
    expect(relief.key).toBe('k1');
    expect(requested).toEqual([bundled.relief!.file]);
    expect(relief.layers.get(0x26)).toBe(relief.layers.get(0x27));
    expect(relief.layers.get(0x26)).toHaveLength(4 * 4 * 4);
    // The blob slot derives a flat relief from its uniform pixels.
    expect([...relief.layers.get(0x28)!.subarray(0, 4)]).toEqual([128, 128, 255, 128]);
  });

  it('falls back to the derivation when a relief file fails', async () => {
    const assets: TextureAssets = {
      status: 'ready',
      key: 'k2',
      error: null,
      textures: new Map([[0x26, asset(0x26, 2, 2)]]),
    };
    const relief = await loadTextureRelief(assets, [ref(0x26, bundled.file)], {
      reliefImage: () => Promise.reject(new Error('offline')),
    });
    expect([...relief.layers.get(0x26)!.subarray(0, 4)]).toEqual([128, 128, 255, 128]);
  });
});

describe('the relief layers in the texture arrays', () => {
  const refs = [ref(0x26, 'a'), ref(0x27, 'b'), ref(0x28, 'c')];
  const assets: TextureAssets = {
    status: 'ready',
    key: 'set',
    error: null,
    textures: new Map([
      [0x26, asset(0x26, 4, 4)],
      [0x27, asset(0x27, 4, 4)],
      [0x28, asset(0x28, 2, 2)],
    ]),
  };

  it('marks a slot with a relief layer by alpha 2 + layer, and others by 1', () => {
    const grouping = groupTextures(assets.textures.values());
    const plain = buildTextureIndex(refs, grouping);
    expect(plain[0x26 * 4 + 3]).toBe(1);
    const index = buildTextureIndex(refs, grouping, new Map([[0x26, 2]]));
    expect(index[0x26 * 4 + 3]).toBe(4);
    expect(index[0x27 * 4 + 3]).toBe(1);
    // Everything else is the plain index.
    index[0x26 * 4 + 3] = 1;
    expect(index).toEqual(plain);
  });

  it('adds the layers after the maps, and drops them again, re-uploading each time', () => {
    const fake = fakeGl();
    const set = new TextureArraySet(fake.gl);
    const storage = () =>
      fake.calls.filter(([name]) => name === 'texStorage3D').map(([, args]) => args[5]);
    set.upload(assets, refs);
    expect(storage()).toEqual([1, 2, 1]); // empty stand-in, then the 4² and 2² classes
    const layer = new Uint8Array(4 * 4 * 4).fill(200);
    set.setRelief({
      key: 'set',
      layers: new Map([
        [0x26, layer],
        [0x27, layer],
      ]),
    });
    expect(storage().slice(3)).toEqual([4, 1]);
    // Relief for another texture set is ignored (no re-upload).
    const before = fake.calls.length;
    set.setRelief({ key: 'other', layers: new Map([[0x26, layer]]) });
    expect(storage().slice(5)).toEqual([2, 1]);
    set.setRelief(null);
    expect(fake.calls.length).toBeGreaterThan(before);
    // Same relief object again: no work.
    const after = fake.calls.length;
    set.setRelief(null);
    expect(fake.calls.length).toBe(after);
  });
});
