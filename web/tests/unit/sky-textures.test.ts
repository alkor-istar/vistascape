// @vitest-environment node
/**
 * Sky/sun/moon texture maps (R8 / A3).
 *
 * The renderer's sun (`0x4d`) and moon (`0x4f`) are textured spheres: the disc
 * UV is the sphere's lon/lat grid in **texels**, the fetch is nearest/repeat,
 * and the fetched texel becomes the material of the evaluator with the disc's
 * shade — so a mapped disc is shaded by the same phase/haze/exposure as an
 * untextured one. With no map the slot passes a 1×1 opaque texel of the slot
 * colour.
 *
 * Evidence: docs/architecture.md rule 6 and
 * docs/user-guide.md/sky.md.
 */
import { describe, expect, it } from 'vitest';

import {
  disc,
  discPixel,
  discTexel,
  evaluate,
  solidDiscTexture,
  type AtmosphereInputs,
  type DiscTexture,
  type SlotColour,
} from '@/render/atmosphere';
import type { Rgb } from '@/render/lighting';
import { DISC_FRAGMENT, DISC_VERTEX } from '@/render/shaders/atmosphere';
import { TEXTURE_GROUPS, textureSlotOf } from '@/screens/texture/textureSlots';

const WHITE: SlotColour = { rgb: [255, 255, 255], phongIntensity: 0, phongSharpness: 0 };

function inputs(): AtmosphereInputs {
  return {
    camera: [0, 0, 1000],
    minElevation: 0,
    maxElevation: 5000,
    hazeDensity: 0,
    sunDir: [0, 1, 0],
    sun: [237, 237, 237],
    ambient: [17, 17, 17],
    hazeLit: [128, 128, 128],
    skyHazeLit: [128, 128, 128],
    gain: 200,
    reference: 181,
    phong: true,
    antialiasing: false,
    imageSize: [800, 600],
    frame: { forward: [0, 1, 0], right: [1, 0, 0], up: [0, 0, 1] },
    factor: 2,
    aerialPerspective: false,
    starCatalogue: false,
  };
}

const LIGHT = { sun: [237, 237, 237] as Rgb, ambient: [17, 17, 17] as Rgb, gain: 200 };

/** A 2×1 map: a dark and a light texel, both opaque. */
function twoTexels(): DiscTexture {
  return {
    width: 2,
    height: 1,
    pixels: new Uint8Array([10, 20, 30, 255, 200, 150, 100, 255]),
  };
}

describe('slot wiring (textures.md rule 2)', () => {
  it('the Sky group is the Sun 0x4d and Moon 0x4f slots only', () => {
    const sky = TEXTURE_GROUPS.find((group) => group.id === 'sky')!;
    expect(sky.slots.map((slot) => slot.slot)).toEqual([0x4d, 0x4f]);
    expect(sky.slots.map((slot) => slot.label)).toEqual(['Sun', 'Moon']);
    expect(textureSlotOf(0x4d)?.group.id).toBe('sky');
    expect(textureSlotOf(0x4f)?.row.label).toBe('Moon');
  });
});

describe('the disc texel fetch', () => {
  it('wraps with the map size and floors, nearest with repeat', () => {
    const map = twoTexels();
    expect(discTexel(map, 0, 0)).toEqual([10, 20, 30, 255]);
    expect(discTexel(map, 1, 0)).toEqual([200, 150, 100, 255]);
    // u/v are texel units: a fractional coordinate floors...
    expect(discTexel(map, 1.9, 0.9)).toEqual([200, 150, 100, 255]);
    // ...and outside [0, w) wraps (negative included).
    expect(discTexel(map, 2, 0)).toEqual([10, 20, 30, 255]);
    expect(discTexel(map, -1, 0)).toEqual([200, 150, 100, 255]);
    expect(discTexel(map, 5, 3)).toEqual([200, 150, 100, 255]);
  });

  it('a slot with no map is the 1×1 opaque slot-colour texel', () => {
    const solid = solidDiscTexture([12, 34, 56]);
    expect(solid.width).toBe(1);
    expect(solid.height).toBe(1);
    expect(Array.from(solid.pixels)).toEqual([12, 34, 56, 255]);
    // Any uv — including the disc's texel UVs — reads that one texel.
    expect(discTexel(solid, 0, 0)).toEqual([12, 34, 56, 255]);
    expect(discTexel(solid, 1234, -56)).toEqual([12, 34, 56, 255]);
  });
});

describe('the disc UV', () => {
  /*
   * With the disc tessellated at 22.5° (`n = 4` for radius 1e6 at 3.8e8 with
   * maxdim 800 and F 2), the grid is 17 longitudes (0..360) × 5 latitudes
   * (0..90), each with a north and south hemisphere.
   */
  it('u = w·lon/360 and v runs pole to pole in texels', () => {
    const mesh = disc(inputs(), WHITE, [0, 3.8e8, 0], 1e6, [0, 0, 0], 'sun', [8, 4], true);
    const columns = 17;
    const rows = 5;
    expect(mesh.uvs.length).toBe(rows * columns * 2 * 2);
    // (row 0, col 0, north): lon 0, lat 0.
    expect(mesh.uvs[0]).toBeCloseTo(0, 5);
    expect(mesh.uvs[1]).toBeCloseTo(2, 5);
    // The last longitude is 360° -> u = w. Vertex index = (row·cols + col)·2
    // + hemisphere, so row 0's last column is vertex 2·(cols−1).
    expect(mesh.uvs[(columns - 1) * 2 * 2]).toBeCloseTo(8, 5);
    // The north pole (row 4) is v = 0; the south pole is v = h.
    const northIndex = (4 * columns + 0) * 2;
    const southIndex = northIndex + 1;
    expect(mesh.uvs[northIndex * 2 + 1]).toBeCloseTo(0, 5);
    expect(mesh.uvs[southIndex * 2 + 1]).toBeCloseTo(4, 5);
  });

  it('a mapped sun keeps only the near hemisphere', () => {
    const solid = disc(inputs(), WHITE, [0, 3.8e8, 0], 1e6, [0, 0, 0], 'sun');
    const mapped = disc(inputs(), WHITE, [0, 3.8e8, 0], 1e6, [0, 0, 0], 'sun', [8, 4], true);
    // Both hemispheres for the uniform disc, the near one for a mapped disc.
    expect(solid.triangles).toBeGreaterThan(mapped.triangles);
  });
});

describe('a mapped disc is shaded like the slot colour', () => {
  it('feeds the sampled texel to the evaluator with the same shade', () => {
    const material: Rgb = [180, 140, 100];
    const map = twoTexels();
    const shade = 128;
    const mapped = discPixel(material, map, 0, 0, shade, 0, [128, 128, 128], LIGHT);
    const expected = evaluate([10, 20, 30], shade, 0, 0, 0, [128, 128, 128], LIGHT);
    expect(mapped).toEqual(expected);
    // The texel replaced the slot colour; it is not the plain disc.
    expect(mapped).not.toEqual(evaluate(material, shade, 0, 0, 0, [128, 128, 128], LIGHT));
    // The second texel is a different colour.
    expect(discPixel(material, map, 1, 0, shade, 0, [128, 128, 128], LIGHT)).toEqual(
      evaluate([200, 150, 100], shade, 0, 0, 0, [128, 128, 128], LIGHT),
    );
  });

  it('multiplies by the disc shade: a mapped moon darkens with the phase', () => {
    const material: Rgb = [255, 255, 255];
    const map = twoTexels();
    const lit = discPixel(material, map, 1, 0, 255, 0, [0, 0, 0], LIGHT);
    const half = discPixel(material, map, 1, 0, 128, 0, [0, 0, 0], LIGHT);
    const dark = discPixel(material, map, 1, 0, 0, 0, [0, 0, 0], LIGHT);
    expect(half[0]).toBeLessThan(lit[0]!);
    expect(dark[0]).toBeLessThan(half[0]!);
    // Shade 255 on the texel is the evaluator's own maximum for that material.
    expect(half).toEqual(evaluate([200, 150, 100], 128, 0, 0, 0, [0, 0, 0], LIGHT));
  });

  it('an unmapped slot is exactly the plain slot colour', () => {
    const material: Rgb = [180, 140, 100];
    const solid = solidDiscTexture(material);
    for (const shade of [0, 64, 128, 255]) {
      expect(discPixel(material, solid, 37, -12, shade, 0, [128, 128, 128], LIGHT)).toEqual(
        evaluate(material, shade, 0, 0, 0, [128, 128, 128], LIGHT),
      );
    }
  });

  it('a partly transparent texel blends over the slot colour by alpha', () => {
    const material: Rgb = [60, 70, 80];
    const map: DiscTexture = { width: 1, height: 1, pixels: new Uint8Array([255, 255, 255, 128]) };
    const shade = 200;
    const texel = evaluate([255, 255, 255], shade, 0, 0, 0, [0, 0, 0], LIGHT);
    const slot = evaluate(material, shade, 0, 0, 0, [0, 0, 0], LIGHT);
    const blended = discPixel(material, map, 0, 0, shade, 0, [0, 0, 0], LIGHT);
    expect(blended).toEqual([
      Math.trunc((texel[0]! * 128 + slot[0]! * 127) / 255),
      Math.trunc((texel[1]! * 128 + slot[1]! * 127) / 255),
      Math.trunc((texel[2]! * 128 + slot[2]! * 127) / 255),
    ]);
    // Alpha 0 keeps the slot colour entirely.
    const clear: DiscTexture = { width: 1, height: 1, pixels: new Uint8Array([255, 0, 0, 0]) };
    expect(discPixel(material, clear, 0, 0, shade, 0, [0, 0, 0], LIGHT)).toEqual(slot);
  });
});

describe('the disc shader mirrors the decoded path', () => {
  it('samples the slot map at the sphere UV', () => {
    expect(DISC_VERTEX).toContain('layout(location = 3) in vec2 aUv');
    expect(DISC_FRAGMENT).toContain('uniform sampler2D uDiscTexture');
    expect(DISC_FRAGMENT).toContain('texture(uDiscTexture, vUv / uDiscTextureSize)');
    // The texel is the evaluator's material, and alpha blends against the slot.
    expect(DISC_FRAGMENT).toContain('evaluate(sampled, shade)');
    expect(DISC_FRAGMENT).toContain('evaluate(material, shade)');
    expect(DISC_FRAGMENT).toContain('uDiscEmissive');
  });
});
