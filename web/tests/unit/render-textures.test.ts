/**
 * The texture arrays' pure half (M8 step 3): the slot → (size class, layer)
 * grouping, the 256 × 1 index texture and the mip-level count. No WebGL: the
 * upload path is covered by the renderer's fake-context tests.
 */
import { describe, expect, it } from 'vitest';

import type { TextureRef } from '@/scene/document';
import type { TextureAsset } from '@/scene/textureAssets';
import {
  buildTextureIndex,
  groupTextures,
  resizeNearest,
  TEXTURE_CLASS_LIMIT,
  TEXTURE_SLOTS,
  textureLevelCount,
} from '@/render/gpu/textures';

function asset(slot: number, width: number, height: number): TextureAsset {
  return {
    slot,
    width,
    height,
    pixels: new Uint8Array(width * height * 4),
    mips: null,
  };
}

function ref(slot: number, deformation = 100): TextureRef {
  return { slot, name: `Texture\\${slot}.tga`, blobId: null, width: 0, height: 0, deformation };
}

describe('the size-class grouping', () => {
  it('puts each distinct size in its own class, in slot order', () => {
    const grouping = groupTextures([
      asset(0x2d, 128, 128),
      asset(0x2e, 256, 256),
      asset(0x2f, 128, 128),
    ]);
    expect(grouping.classes).toEqual([
      { width: 256, height: 256, slots: [0x2e] },
      { width: 128, height: 128, slots: [0x2d, 0x2f] },
    ]);
    expect(grouping.placement.get(0x2e)).toEqual({
      classIndex: 0,
      layer: 0,
      width: 256,
      height: 256,
    });
    expect(grouping.placement.get(0x2f)).toEqual({
      classIndex: 1,
      layer: 1,
      width: 128,
      height: 128,
    });
  });

  it('caps at four classes and merges the rest into the nearest by area', () => {
    const grouping = groupTextures([
      asset(1, 512, 512),
      asset(2, 256, 256),
      asset(3, 128, 128),
      asset(4, 64, 64),
      asset(5, 100, 100),
      asset(6, 2, 2),
    ]);
    expect(grouping.classes).toHaveLength(TEXTURE_CLASS_LIMIT);
    // The four largest sizes keep their own class …
    expect(grouping.classes.map((entry) => entry.width)).toEqual([512, 256, 128, 100]);
    // … and 64² / 2² join 100², the nearest class by log area.
    expect(grouping.placement.get(4)?.classIndex).toBe(3);
    expect(grouping.placement.get(6)?.classIndex).toBe(3);
    // A merged slot keeps its own size so the upload can resample it.
    expect(grouping.placement.get(4)).toMatchObject({ width: 64, height: 64, layer: 1 });
    expect(grouping.placement.get(6)).toMatchObject({ width: 2, height: 2, layer: 2 });
  });

  it('ignores textures with an empty size', () => {
    expect(groupTextures([asset(1, 0, 0)]).classes).toEqual([]);
  });
});

describe('the slot index texture', () => {
  it('starts empty and fills a texel per resolved slot', () => {
    const grouping = groupTextures([asset(0x2d, 128, 128), asset(0x44, 128, 128)]);
    const empty = buildTextureIndex([], grouping);
    expect(empty.length).toBe(TEXTURE_SLOTS * 4);
    expect(empty.every((value) => value === 0)).toBe(true);

    const texels = buildTextureIndex([ref(0x2d, 100), ref(0x44, -4)], grouping);
    expect([...texels.slice(0x2d * 4, 0x2d * 4 + 4)]).toEqual([0, 0, 100, 1]);
    expect([...texels.slice(0x44 * 4, 0x44 * 4 + 4)]).toEqual([1, 0, 0xfffc, 1]);
  });

  it('leaves a slot that did not resolve disabled', () => {
    const grouping = groupTextures([asset(0x2d, 128, 128)]);
    const texels = buildTextureIndex([ref(0x2d), ref(0x2e)], grouping);
    expect(texels[0x2e * 4 + 3]).toBe(0);
  });
});

describe('the mip level count', () => {
  it('is min(9, floor(log2(max)) + 1)', () => {
    expect(textureLevelCount(1, 1)).toBe(1);
    expect(textureLevelCount(2, 2)).toBe(2);
    expect(textureLevelCount(128, 128)).toBe(8);
    expect(textureLevelCount(256, 171)).toBe(9);
    expect(textureLevelCount(3, 5)).toBe(3);
    expect(textureLevelCount(4096, 1)).toBe(9);
  });
});

describe('the class-cap resize', () => {
  it('is the identity for a matching size', () => {
    const pixels = new Uint8Array([1, 2, 3, 4]);
    expect(resizeNearest(pixels, 1, 1, 1, 1)).toBe(pixels);
  });

  it('replicates texels by nearest neighbour', () => {
    // 2×1 → 4×1: each source texel covers two destination texels.
    const pixels = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    expect([...resizeNearest(pixels, 2, 1, 4, 1)]).toEqual([
      1, 2, 3, 4, 1, 2, 3, 4, 5, 6, 7, 8, 5, 6, 7, 8,
    ]);
  });
});
