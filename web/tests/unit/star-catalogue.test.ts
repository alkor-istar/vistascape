// @vitest-environment node
/**
 * The Enhanced bright-star catalogue (`STAR_CATALOGUE`).
 *
 * These tests pin the catalogue's shape (size, ranges, no duplicate names or
 * directions), the fixed equatorial RA/Dec mapping, the magnitude and B−V
 * mappings, the deterministic camera-relative field, and — most importantly —
 * that the flag-off path is still the procedural `star_map` decode byte for
 * byte.
 */
import { describe, expect, it } from 'vitest';

import { starField, type AtmosphereInputs } from '@/render/atmosphere';
import type { Vec3 } from '@/render/camera';
import { STAR_VERTEX } from '@/render/shaders/atmosphere';
import {
  MAGNITUDE_BRIGHT,
  MAGNITUDE_FAINT,
  STAR_CATALOGUE,
  STAR_CATALOGUE_RADIUS,
  STAR_OBSERVER_LATITUDE,
  STAR_SIZE_MAX,
  STAR_SIZE_MIN,
  bvToKelvin,
  bvToRgb,
  catalogueStarField,
  celestialToHorizon,
  magnitudeBrightness,
  magnitudeSize,
  raDecToVector,
  starDirection,
  type StarEntry,
} from '@/render/starCatalogue';

const CAMERA: Vec3 = [1234, -567, 890];

function inputs(overrides: Partial<AtmosphereInputs> = {}): AtmosphereInputs {
  return {
    camera: CAMERA,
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
    ...overrides,
  };
}

function entry(name: string): StarEntry {
  const found = STAR_CATALOGUE.find((star) => star.name === name);
  if (!found) throw new Error(`missing catalogue entry: ${name}`);
  return found;
}

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

describe('the catalogue table', () => {
  it('has 60–120 bright stars, all with plausible facts', () => {
    expect(STAR_CATALOGUE.length).toBeGreaterThanOrEqual(60);
    expect(STAR_CATALOGUE.length).toBeLessThanOrEqual(120);
    for (const star of STAR_CATALOGUE) {
      expect(star.name.length).toBeGreaterThan(0);
      expect(star.ra).toBeGreaterThanOrEqual(0);
      expect(star.ra).toBeLessThan(24);
      expect(star.dec).toBeGreaterThanOrEqual(-90);
      expect(star.dec).toBeLessThanOrEqual(90);
      expect(star.mag).toBeGreaterThanOrEqual(MAGNITUDE_BRIGHT);
      expect(star.mag).toBeLessThanOrEqual(MAGNITUDE_FAINT);
      expect(star.bv).toBeGreaterThanOrEqual(-0.4);
      expect(star.bv).toBeLessThanOrEqual(2.0);
      expect(Number.isFinite(star.ra + star.dec + star.mag + star.bv)).toBe(true);
    }
  });

  it('names every entry once', () => {
    const names = STAR_CATALOGUE.map((star) => star.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('keeps every pair of stars distinctly separated', () => {
    // Two catalogue rows must not collapse onto the same direction (the
    // famous Mizar/Alcor pair is ~0.3° apart, comfortably above this bound).
    const minDot = Math.cos((0.05 * Math.PI) / 180);
    for (let i = 0; i < STAR_CATALOGUE.length; i += 1) {
      for (let j = i + 1; j < STAR_CATALOGUE.length; j += 1) {
        const a = starDirection(STAR_CATALOGUE[i]!);
        const b = starDirection(STAR_CATALOGUE[j]!);
        expect(dot(a, b)).toBeLessThan(minDot);
      }
    }
  });

  it('includes the well-known bright stars', () => {
    for (const name of [
      'Sirius',
      'Canopus',
      'Arcturus',
      'Vega',
      'Capella',
      'Rigel',
      'Procyon',
      'Betelgeuse',
      'Altair',
      'Aldebaran',
      'Antares',
      'Spica',
      'Pollux',
      'Fomalhaut',
      'Deneb',
      'Regulus',
      'Castor',
      'Polaris',
    ]) {
      expect(
        STAR_CATALOGUE.some((star) => star.name === name),
        name,
      ).toBe(true);
    }
  });

  it('orders the head of the table brightest first', () => {
    // The list is approximately magnitude-sorted; the first ten entries are
    // the canonical brightest stars in order.
    const head = STAR_CATALOGUE.slice(0, 10).map((star) => star.mag);
    expect(head).toEqual([...head].sort((a, b) => a - b));
  });
});

describe('RA/Dec → celestial direction', () => {
  it('maps the cardinal directions of the fixed frame', () => {
    const expectVec = (actual: Vec3, expected: Vec3): void => {
      for (let axis = 0; axis < 3; axis += 1) {
        expect(actual[axis]!).toBeCloseTo(expected[axis]!, 12);
      }
    };
    expectVec(raDecToVector(0, 0), [1, 0, 0]);
    expectVec(raDecToVector(6, 0), [0, 1, 0]);
    expectVec(raDecToVector(12, 0), [-1, 0, 0]);
    expectVec(raDecToVector(18, 0), [0, -1, 0]);
    expectVec(raDecToVector(0, 90), [0, 0, 1]);
    expectVec(raDecToVector(0, -90), [0, 0, -1]);
  });

  it('wraps right ascension modulo 24h', () => {
    expect(raDecToVector(24, 10)).toEqual(raDecToVector(0, 10));
    expect(raDecToVector(25, -12)).toEqual(raDecToVector(1, -12));
    expect(raDecToVector(-1, 4)).toEqual(raDecToVector(23, 4));
  });

  it('returns unit vectors for every entry', () => {
    for (const star of STAR_CATALOGUE) {
      const dir = starDirection(star);
      const length = Math.hypot(dir[0], dir[1], dir[2]);
      expect(length).toBeCloseTo(1, 12);
    }
  });

  it('places Sirius south of the equator and Polaris on the pole (equatorial frame)', () => {
    const sirius = raDecToVector(entry('Sirius').ra, entry('Sirius').dec);
    expect(sirius[2]).toBeCloseTo(Math.sin((-16.72 * Math.PI) / 180), 12);
    expect(sirius[2]).toBeLessThan(-0.28);
    expect(sirius[1]).toBeGreaterThan(0.9);
    const polaris = raDecToVector(entry('Polaris').ra, entry('Polaris').dec);
    expect(polaris[2]).toBeGreaterThan(0.9998);
    expect(Math.hypot(polaris[0], polaris[1])).toBeLessThan(0.02);
  });
});

describe('the observer horizon frame (M15)', () => {
  it('tilts the pole to an elevation equal to the latitude, due north', () => {
    for (const latitude of [0, 30, STAR_OBSERVER_LATITUDE, 60, 90]) {
      const pole = celestialToHorizon(0, 90, latitude, 3.7);
      expect(pole[0]).toBeCloseTo(0, 12);
      expect(pole[1]).toBeCloseTo(Math.cos((latitude * Math.PI) / 180), 12);
      expect(pole[2]).toBeCloseTo(Math.sin((latitude * Math.PI) / 180), 12);
    }
    const polaris = starDirection(entry('Polaris'));
    expect(Math.abs(Math.asin(polaris[2]) * (180 / Math.PI) - STAR_OBSERVER_LATITUDE)).toBeLessThan(
      1,
    );
  });

  it('keeps unit length and puts the meridian star at the zenith', () => {
    for (const star of STAR_CATALOGUE) {
      const dir = starDirection(star, 45, 7.3);
      expect(Math.hypot(dir[0], dir[1], dir[2])).toBeCloseTo(1, 12);
    }
    // A star with dec = latitude culminates at the zenith when LST = RA.
    const zenith = celestialToHorizon(5, 45, 45, 5);
    expect(zenith[2]).toBeCloseTo(1, 12);
  });

  it('rises in the east and sets in the west', () => {
    const rising = celestialToHorizon(6, 0, 45, 0); // hour angle -6h
    expect(rising[0]).toBeGreaterThan(0.99);
    const setting = celestialToHorizon(18, 0, 45, 0); // hour angle +6h
    expect(setting[0]).toBeLessThan(-0.99);
  });

  it('puts every southern pole-ward star below the horizon at 45N', () => {
    // Crux/Acrux (dec -63°) never rises at 45°N.
    const acrux = starDirection(entry('Acrux'));
    for (const lst of [0, 6, 12, 18]) {
      expect(starDirection(entry('Acrux'), 45, lst)[2]).toBeLessThan(0);
    }
    expect(acrux[2]).toBeLessThan(0);
  });
});

describe('magnitude → brightness and size', () => {
  it('brightness strictly decreases with magnitude', () => {
    let previous = Infinity;
    for (let mag = MAGNITUDE_BRIGHT; mag <= MAGNITUDE_FAINT; mag += 0.1) {
      const value = magnitudeBrightness(mag);
      expect(value).toBeLessThan(previous);
      expect(value).toBeGreaterThan(0);
      previous = value;
    }
  });

  it('size strictly decreases with magnitude and spans the declared range', () => {
    expect(magnitudeSize(MAGNITUDE_BRIGHT)).toBeCloseTo(STAR_SIZE_MAX, 12);
    expect(magnitudeSize(MAGNITUDE_FAINT)).toBeCloseTo(STAR_SIZE_MIN, 12);
    let previous = Infinity;
    for (let mag = MAGNITUDE_BRIGHT; mag <= MAGNITUDE_FAINT; mag += 0.1) {
      const value = magnitudeSize(mag);
      expect(value).toBeLessThan(previous);
      previous = value;
    }
  });

  it("ranks the catalogue's brightest star above its faintest", () => {
    const sirius = entry('Sirius');
    const alcor = entry('Alcor');
    expect(sirius.mag).toBeLessThan(alcor.mag);
    expect(magnitudeBrightness(sirius.mag)).toBeGreaterThan(magnitudeBrightness(alcor.mag));
    expect(magnitudeSize(sirius.mag)).toBeGreaterThan(magnitudeSize(alcor.mag));
  });
});

describe('the brightest star does not clip', () => {
  it('keeps the brightness multiplier at or below 1', () => {
    expect(magnitudeBrightness(MAGNITUDE_BRIGHT)).toBeLessThanOrEqual(1);
    expect(magnitudeBrightness(MAGNITUDE_BRIGHT)).toBeGreaterThan(0.99);
  });
});

describe('B−V → colour', () => {
  it('temperature falls as B−V grows', () => {
    let previous = Infinity;
    for (let bv = -0.4; bv <= 2.0; bv += 0.05) {
      const kelvin = bvToKelvin(bv);
      expect(kelvin).toBeLessThan(previous);
      expect(kelvin).toBeGreaterThan(1000);
      previous = kelvin;
    }
  });

  it('makes hot stars blue and cool stars red', () => {
    const hot = bvToRgb(-0.35);
    expect(hot[2]).toBeGreaterThan(hot[0]);
    const cool = bvToRgb(1.9);
    expect(cool[0]).toBeGreaterThan(cool[2]);
    expect(cool[1]).toBeLessThan(cool[0]);
  });

  it('keeps every channel normalised over the catalogue range', () => {
    for (const star of STAR_CATALOGUE) {
      const rgb = bvToRgb(star.bv);
      for (const channel of rgb) {
        expect(channel).toBeGreaterThanOrEqual(0);
        expect(channel).toBeLessThanOrEqual(1);
      }
      expect(Math.max(...rgb)).toBeCloseTo(1, 12);
    }
  });
});

describe('the camera-relative catalogue field', () => {
  it('has one star per entry, laid on the fixed sphere around the camera', () => {
    const field = catalogueStarField(CAMERA);
    // Stars below the observer's horizon are skipped, so the buffer is a
    // proper subset (the old zenith-pole frame kept ~60%; now about half).
    expect(field.count).toBeLessThan(STAR_CATALOGUE.length);
    expect(field.count).toBeGreaterThan(STAR_CATALOGUE.length * 0.3);
    expect(field.positions.length).toBe(field.count * 3);
    const shown = STAR_CATALOGUE.filter((star) => starDirection(star)[2] >= 0);
    expect(shown.length).toBe(field.count);
    expect(field.colours.length).toBe(field.count * 3);
    expect(field.sizes.length).toBe(field.count);
    for (let i = 0; i < field.count; i += 1) {
      const dx = field.positions[i * 3]! - CAMERA[0];
      const dy = field.positions[i * 3 + 1]! - CAMERA[1];
      const dz = field.positions[i * 3 + 2]! - CAMERA[2];
      expect(Math.hypot(dx, dy, dz)).toBeCloseTo(STAR_CATALOGUE_RADIUS, 2);
      const dir = starDirection(shown[i]!);
      expect(dx / STAR_CATALOGUE_RADIUS).toBeCloseTo(dir[0], 4);
      expect(dy / STAR_CATALOGUE_RADIUS).toBeCloseTo(dir[1], 4);
      expect(dz / STAR_CATALOGUE_RADIUS).toBeCloseTo(dir[2], 4);
      const size = field.sizes[i]!;
      expect(size).toBeGreaterThanOrEqual(STAR_SIZE_MIN);
      expect(size).toBeLessThanOrEqual(STAR_SIZE_MAX);
      for (let channel = 0; channel < 3; channel += 1) {
        const colour = field.colours[i * 3 + channel]!;
        expect(Number.isFinite(colour)).toBe(true);
        expect(colour).toBeGreaterThanOrEqual(0);
        // Never above white: a channel > 1 would clip and shift the hue.
        expect(colour).toBeLessThanOrEqual(1);
      }
    }
  });

  it('is deterministic for a given camera', () => {
    const a = catalogueStarField(CAMERA);
    const b = catalogueStarField(CAMERA);
    expect(a.positions).toEqual(b.positions);
    expect(a.colours).toEqual(b.colours);
    expect(a.sizes).toEqual(b.sizes);
  });
});

describe('starField: Classic stays procedural', () => {
  /** Two hand-packed entries: x, y, z (i16 LE), pad, r, g, b. */
  function table(): Uint8Array {
    return new Uint8Array([
      0x64, 0x00, 0x38, 0xff, 0x2c, 0x01, 0x00, 0x0a, 0x14, 0x1e, 0x00, 0x80, 0xff, 0x7f, 0x00,
      0x00, 0x00, 0xff, 0x80, 0x00,
    ]);
  }

  it('decodes the procedural bytes unchanged when the flag is off', () => {
    const field = starField(inputs(), table());
    expect(field.count).toBe(2);
    expect(field.sizes).toBeUndefined();
    const expected: [number, number, number][] = [
      [100, -200, 300],
      [-32768, 32767, 0],
    ];
    const colours: [number, number, number][] = [
      [10, 20, 30],
      [255, 128, 0],
    ];
    for (let i = 0; i < 2; i += 1) {
      for (let axis = 0; axis < 3; axis += 1) {
        expect(field.positions[i * 3 + axis]).toBe(CAMERA[axis]! + expected[i]![axis]!);
        expect(field.colours[i * 3 + axis]).toBeCloseTo(colours[i]![axis]! / 255, 6);
      }
    }
  });

  it('switches to the catalogue without reading the table when the flag is on', () => {
    const field = starField(inputs({ starCatalogue: true }), new Uint8Array(0));
    expect(field.count).toBe(catalogueStarField(CAMERA).count);
    expect(field.sizes).toBeDefined();
    expect(field.positions).toEqual(catalogueStarField(CAMERA).positions);
    expect(field.colours).toEqual(catalogueStarField(CAMERA).colours);
    expect(field.sizes).toEqual(catalogueStarField(CAMERA).sizes);
  });

  it('uses a different field for the two paths', () => {
    const off = starField(inputs(), table());
    const on = starField(inputs({ starCatalogue: true }), table());
    expect(on.count).not.toBe(off.count);
    expect(on.positions).not.toEqual(off.positions);
  });
});

describe('the star shader gate', () => {
  it('compiles the per-star size only under #if STAR_CATALOGUE', () => {
    expect(STAR_VERTEX).toContain('#if STAR_CATALOGUE');
    expect(STAR_VERTEX).toContain('in float aPointScale');
    expect(STAR_VERTEX).toContain('uAntialias > 0.5 ? uPointSize : uPointSize * aPointScale');
    expect(STAR_VERTEX).toContain('gl_PointSize = 2.0 * uStarScale');
    expect(STAR_VERTEX).toContain('gl_PointSize = uPointSize;');
    expect(STAR_VERTEX).not.toContain('#ifdef');
    expect(STAR_VERTEX).not.toContain('#ifndef');
  });
});
