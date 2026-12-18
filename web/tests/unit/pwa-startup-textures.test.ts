import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';

import { startupTextureFiles } from '@/pwa/startupTextures';

const manifest = [
  { file: 'Ground/Grass2.webp', relief: { file: 'Ground/Grass2.relief.webp' } },
  { file: 'Sky/Dusk.jpg' },
  { file: 'Tree/Pine.webp' },
];

function archive(scene: unknown): Uint8Array {
  return zipSync({ 'scene.json': strToU8(JSON.stringify(scene)) });
}

describe('startupTextureFiles', () => {
  it('lists the manifest files a scene names, with their relief maps', () => {
    const scene = {
      textures: [{ slot: 1, name: 'C:\\Vista\\Textures\\GROUND\\GRASS2.webp' }],
      images: { background: { name: 'sky/dusk.jpg' }, foreground: null },
    };
    expect(startupTextureFiles(archive(scene), manifest)).toEqual([
      'Ground/Grass2.relief.webp',
      'Ground/Grass2.webp',
      'Sky/Dusk.jpg',
    ]);
  });

  it('is empty for a scene without textures, a missing scene.json or garbage', () => {
    expect(startupTextureFiles(archive({ textures: [] }), manifest)).toEqual([]);
    expect(startupTextureFiles(zipSync({ 'other.txt': strToU8('x') }), manifest)).toEqual([]);
    expect(startupTextureFiles(new Uint8Array([1, 2, 3]), manifest)).toEqual([]);
  });
});
