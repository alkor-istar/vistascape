// @vitest-environment node
/**
 * The physical sky's CPU mirror (`render/skyModel.ts`) of the GLSL in
 * `render/shaders/sky.ts`: reference samples of `skyRadiance` (the
 * low-tier march), the parametrisations, the per-tier plan, the sun colour,
 * the frame helpers, and the GLSL pinned to the same constants.
 */
import { beforeAll, describe, expect, it } from 'vitest';

import { QUALITY_TIERS } from '@/render/gpu/device';
import { PER_FRAME_FIELDS, PER_FRAME_OFFSETS } from '@/render/gpu/uniforms';
import { AERIAL_GLSL } from '@/render/shaders/aerial';
import { ATMOSPHERE_FRAGMENT, DISC_FRAGMENT } from '@/render/shaders/atmosphere';
import {
  AERIAL_VOLUME_FRAGMENT,
  SKY_ATLAS_UNIT,
  SKY_GLSL,
  SKY_VIEW_FRAGMENT,
} from '@/render/shaders/sky';
import {
  devicePlan,
  physicalSkyFrame,
  setSkyTierOverride,
  setSkyUniforms,
  skyFrameKey,
  skySunElevation,
} from '@/render/sky';
import {
  ATLAS_AERIAL_ORIGIN,
  ATLAS_SKY_VIEW_ORIGIN,
  DEFAULT_ATMOSPHERE,
  MULTI_SCATTER_SIZE,
  RAYLEIGH_SCATTERING,
  SKY_FALLBACK_STEPS,
  SKY_RADIANCE_SCALE,
  TRANSMITTANCE_HEIGHT,
  TRANSMITTANCE_WIDTH,
  atmosphereParams,
  atmosphereVector,
  decodeSkyTables,
  miePhase,
  mieTint,
  physicalSunCoefficient,
  rayleighPhase,
  skyMarchCpu,
  skyPlan,
  skySunDirection,
  skyToScene,
  skyViewDirection,
  skyViewUnit,
  type SkyFrame,
  type SkyTables,
} from '@/render/skyModel';
import { SCENE_DEFAULTS } from '@/scene/schema.gen';
import type { Rgb } from '@/render/lighting';

import { loadKernel } from './helpers/kernel';

let tables: SkyTables;
let rawTables: Uint16Array;

beforeAll(async () => {
  await loadKernel();
  const glue = await import('@/kernel/pkg/vistascape_kernel.js');
  rawTables = glue.sky_luts(
    new Float32Array(atmosphereVector(DEFAULT_ATMOSPHERE)),
    TRANSMITTANCE_WIDTH,
    TRANSMITTANCE_HEIGHT,
    MULTI_SCATTER_SIZE,
  );
  tables = decodeSkyTables(rawTables);
});

function frameAt(elevationDeg: number, altitude = 0.2): SkyFrame {
  return {
    params: { ...DEFAULT_ATMOSPHERE },
    sun: skySunDirection(0, elevationDeg),
    altitude,
    mieTint: [1, 1, 1],
  };
}

const up: Rgb = [0, 0, 1];
function towardElevation(azimuthFromNorthDeg: number, elevationDeg: number): Rgb {
  // The scene's azimuth convention: skySunDirection(az, el) with x = -sin(az).
  return skySunDirection(azimuthFromNorthDeg, elevationDeg);
}

function sky(frame: SkyFrame, dir: Rgb) {
  return skyMarchCpu(tables, frame, dir, 1e9, SKY_FALLBACK_STEPS).radiance;
}

describe('skyRadiance (the low-tier march)', () => {
  it('is blue at a noon zenith and in a plausible range', () => {
    const zenith = sky(frameAt(60), up);
    expect(zenith[2]).toBeGreaterThan(zenith[1]);
    expect(zenith[1]).toBeGreaterThan(zenith[0]);
    expect(zenith[2]).toBeGreaterThan(0.02);
    expect(zenith[2]).toBeLessThan(0.3);
  });

  it('is brighter and whiter toward the horizon than at the zenith', () => {
    const frame = frameAt(45);
    const zenith = sky(frame, up);
    const horizon = sky(frame, towardElevation(90, 2));
    const sum = (c: Rgb) => c[0] + c[1] + c[2];
    expect(sum(horizon)).toBeGreaterThan(sum(zenith));
    expect(horizon[0] / horizon[2]).toBeGreaterThan(zenith[0] / zenith[2]);
  });

  it('glows forward around the sun (Mie) and reddens at sunset', () => {
    const frame = frameAt(3);
    const toward = sky(frame, towardElevation(0, 3));
    const away = sky(frame, towardElevation(180, 3));
    expect(toward[0]).toBeGreaterThan(away[0] * 2);
    // Sunset sky near the sun: red dominates blue.
    expect(toward[0]).toBeGreaterThan(toward[2]);
  });

  it('dims through twilight and stays finite below the horizon', () => {
    const day = sky(frameAt(10), up);
    const dusk = sky(frameAt(-4), up);
    const night = sky(frameAt(-18), up);
    expect(dusk[2]).toBeLessThan(day[2]);
    expect(night[2]).toBeLessThan(dusk[2]);
    for (const dir of [up, towardElevation(0, -5), towardElevation(90, -89), [0, 0, -1] as Rgb]) {
      for (const value of sky(frameAt(-10), dir)) expect(Number.isFinite(value)).toBe(true);
    }
  });

  it('matches the pinned reference samples', () => {
    // GPU-free reference values of this exact model; a change here is a
    // deliberate model change (re-pin with the GLSL kept in step).
    const zenith = sky(frameAt(60), up);
    const horizon = sky(frameAt(45), towardElevation(90, 2));
    const sunset = sky(frameAt(3), towardElevation(0, 3));
    const pinned: [Rgb, Rgb][] = [
      [zenith, REFERENCE.zenith],
      [horizon, REFERENCE.horizon],
      [sunset, REFERENCE.sunset],
    ];
    for (const [got, want] of pinned) {
      for (let c = 0; c < 3; c += 1) expect(got[c]).toBeCloseTo(want[c]!, 5);
    }
  });

  it('aerial perspective tends to no haze at zero distance and grows with distance', () => {
    const frame = frameAt(30);
    const dir = towardElevation(45, 0.5);
    const near = skyMarchCpu(tables, frame, dir, 0, SKY_FALLBACK_STEPS);
    expect(near.radiance).toEqual([0, 0, 0]);
    expect(near.transmittance).toBe(1);
    const mid = skyMarchCpu(tables, frame, dir, 10, SKY_FALLBACK_STEPS);
    const far = skyMarchCpu(tables, frame, dir, 80, SKY_FALLBACK_STEPS);
    expect(far.transmittance).toBeLessThan(mid.transmittance);
    expect(far.radiance[2]).toBeGreaterThan(mid.radiance[2]);
  });

  it('tints the aerosol scattering with the haze slot', () => {
    const frame = frameAt(20);
    const dir = towardElevation(10, 5);
    const white = sky(frame, dir);
    const red = sky({ ...frame, mieTint: [2, 0.5, 0.5] }, dir);
    expect(red[0] / red[2]).toBeGreaterThan(white[0] / white[2]);
  });
});

const REFERENCE = {
  zenith: [0.00702032, 0.01464642, 0.03360906] as Rgb,
  horizon: [0.04903814, 0.0730054, 0.08894911] as Rgb,
  sunset: [0.14534546, 0.06905006, 0.02158167] as Rgb,
};

describe('parametrisations', () => {
  it('sky-view unit and direction are inverses', () => {
    for (const altitude of [0.01, 1, 8]) {
      for (const [zenithCos, azimuthCos] of [
        [1, 1],
        [0.5, -0.3],
        [0.01, 0.9],
        [-0.2, 0],
        [-0.9, -1],
      ] as const) {
        const [u, v] = skyViewUnit(altitude, zenithCos, azimuthCos);
        const [z, a] = skyViewDirection(altitude, u, v);
        expect(z).toBeCloseTo(zenithCos, 6);
        expect(a).toBeCloseTo(azimuthCos, 6);
      }
    }
  });

  it('puts the horizon just below v = 0.5 and the ground above it', () => {
    // The geometric horizon dips below the level direction with altitude.
    const [, level] = skyViewUnit(0.001, 0, 1);
    expect(level).toBeGreaterThan(0.45);
    expect(level).toBeLessThanOrEqual(0.5);
    expect(skyViewUnit(0.001, -0.1, 1)[1]).toBeGreaterThan(0.5);
    expect(skyViewUnit(0.001, 1, 1)[1]).toBe(0);
  });

  it('phase functions are normalised over the sphere', () => {
    const integrate = (phase: (c: number) => number): number => {
      let sum = 0;
      const n = 4000;
      for (let i = 0; i < n; i += 1) {
        const c = -1 + (2 * (i + 0.5)) / n;
        sum += phase(c) * 2 * Math.PI * (2 / n);
      }
      return sum;
    };
    expect(integrate(rayleighPhase)).toBeCloseTo(1, 3);
    expect(integrate((c) => miePhase(c, 0.8))).toBeCloseTo(1, 1);
  });
});

describe('scene mapping', () => {
  it('display-encodes on the 8-bit path and is linear otherwise', () => {
    const radiance: Rgb = [0.01, 0.04, 0.2];
    expect(skyToScene(radiance, true)).toEqual(radiance.map((v) => v * SKY_RADIANCE_SCALE));
    const encoded = skyToScene(radiance, false);
    for (let c = 0; c < 3; c += 1) {
      const linear = radiance[c]! * SKY_RADIANCE_SCALE;
      expect(encoded[c]).toBeCloseTo(255 * (linear / 255) ** (1 / 2.2), 9);
    }
    expect(skyToScene([0, -1, 0], false)).toEqual([0, 0, 0]);
  });

  it('reddens and dims the sun toward the horizon and turns it off below', () => {
    const slot: Rgb = [255, 240, 220];
    const noon = physicalSunCoefficient(slot, DEFAULT_ATMOSPHERE, 0.2, 1);
    expect(noon).toEqual(slot);
    const low = physicalSunCoefficient(
      slot,
      DEFAULT_ATMOSPHERE,
      0.2,
      Math.sin((4 * Math.PI) / 180),
    );
    expect(low[0]).toBeLessThan(slot[0]);
    expect(low[2] / slot[2]).toBeLessThan(low[0] / slot[0]);
    expect(physicalSunCoefficient(slot, DEFAULT_ATMOSPHERE, 0.2, -0.1)).toEqual([0, 0, 0]);
  });

  it('turns the haze slot into a unit-luminance Mie tint', () => {
    expect(mieTint([0, 0, 0])).toEqual([1, 1, 1]);
    const tint = mieTint([200, 200, 200]);
    for (const value of tint) expect(value).toBeCloseTo(1, 9);
    expect(mieTint([255, 0, 0])[0]).toBe(3);
  });

  it('sanitises the atmosphere setting like the kernel', () => {
    expect(atmosphereParams([NaN, -3, 2, 1e9])).toEqual({
      rayleighScale: 1,
      mieDensity: 0,
      mieG: 0.99,
      ozoneScale: 10,
      groundAlbedo: 0.3,
    });
    expect(atmosphereParams(SCENE_DEFAULTS.atmosphere)).toEqual(DEFAULT_ATMOSPHERE);
  });
});

describe('twilight and the frame', () => {
  const settings = {
    ...SCENE_DEFAULTS,
    sky_model: 1,
    sun_azimuth: 90,
    sun_declination: 0,
  };

  it('uses the stored declination unless the sun follows the clock', () => {
    expect(skySunElevation({ ...settings, sun_from_time: 0, sun_declination: 25 })).toBe(25);
    // 21 June, 23:00 at 40 N, 0 E (UTC): the true sun is well below the horizon.
    const night = skySunElevation({
      ...settings,
      sun_from_time: 1,
      sun_datetime: [2026, 6, 21, 23, 0],
      utc_offset_h: 0,
      geo_location: [40, 0],
    });
    expect(night).toBeLessThan(-10);
  });

  it('builds a frame only for the physical model with tables', () => {
    const classic = {
      sun: [200, 190, 170] as Rgb,
      ambient: [40, 50, 60] as Rgb,
      hazeLit: [100, 100, 100] as Rgb,
      skyHazeLit: [120, 120, 120] as Rgb,
      haze: [180, 180, 190] as Rgb,
      skyHaze: [170, 180, 200] as Rgb,
    };
    expect(physicalSkyFrame({ ...settings, sky_model: 0 }, 300, rawTables, classic)).toBeNull();
    expect(physicalSkyFrame(settings, 300, null, classic)).toBeNull();
    const frame = physicalSkyFrame({ ...settings, sun_declination: 30 }, 300, rawTables, classic)!;
    expect(frame.altitude).toBeCloseTo(0.3, 9);
    expect(frame.sunVisible).toBe(true);
    expect(frame.classic.sun).toEqual(classic.sun);
    expect(frame.physical.sun[2]).toBeLessThanOrEqual(classic.sun[2]);
    const dusk = physicalSkyFrame(
      {
        ...settings,
        sun_from_time: 1,
        sun_datetime: [2026, 6, 21, 23, 0],
        utc_offset_h: 0,
        geo_location: [40, 0],
      },
      300,
      rawTables,
      classic,
    )!;
    expect(dusk.sunVisible).toBe(false);
    expect(dusk.physical.sun).toEqual([0, 0, 0]);
    expect(skyFrameKey(frame, skyPlan('high', true))).not.toBe(
      skyFrameKey(dusk, skyPlan('high', true)),
    );
  });

  it('writes the sky uniforms (zeros without a physical sky)', () => {
    const values = new Map<string, number[]>();
    const block = {
      setVec4: (name: string, ...v: number[]) => values.set(name, v),
    } as unknown as Parameters<typeof setSkyUniforms>[0];
    setSkyUniforms(block, null, skyPlan('high', true));
    expect(values.get('uSkySun')).toEqual([0, 0, 0, 0]);
    const classic = {
      sun: [200, 190, 170] as Rgb,
      ambient: [40, 50, 60] as Rgb,
      hazeLit: [1, 1, 1] as Rgb,
      skyHazeLit: [1, 1, 1] as Rgb,
      haze: [180, 180, 180] as Rgb,
      skyHaze: [180, 180, 180] as Rgb,
    };
    const frame = physicalSkyFrame({ ...settings, sun_declination: 30 }, 0, rawTables, classic)!;
    setSkyUniforms(block, frame, skyPlan('high', true));
    expect(values.get('uSkyParams')![0]).toBe(SKY_RADIANCE_SCALE);
    expect(values.get('uSkyParams')![2]).toBe(1);
    setSkyUniforms(block, frame, skyPlan('low', true));
    expect(values.get('uSkyParams')![2]).toBe(0);
    for (const name of ['uSkySun', 'uSkyAtmos', 'uSkyParams', 'uSkyTint', 'uSkyLayout']) {
      expect(PER_FRAME_OFFSETS[name]).toBeDefined();
    }
    expect(PER_FRAME_FIELDS.length).toBeGreaterThan(20);
  });
});

describe('the per-tier plan (low-tier fallback)', () => {
  it('marches per fragment on the low tier or without half-float targets', () => {
    expect(skyPlan('low', true).luts).toBe(false);
    expect(skyPlan('high', false).luts).toBe(false);
    const low = skyPlan('low', true);
    expect([low.atlasWidth, low.atlasHeight]).toEqual([288, 64]);
  });

  it('scales the GPU tables per tier and keeps them inside the atlas', () => {
    for (const tier of QUALITY_TIERS) {
      const plan = skyPlan(tier, true);
      if (!plan.luts) continue;
      expect(ATLAS_SKY_VIEW_ORIGIN[0] + plan.skyViewWidth).toBeLessThanOrEqual(plan.atlasWidth);
      expect(plan.skyViewHeight).toBeLessThanOrEqual(ATLAS_AERIAL_ORIGIN[1]);
      expect(plan.aerialSlices * 32).toBeLessThanOrEqual(plan.atlasWidth);
    }
    expect(skyPlan('high', true).skyViewWidth).toBe(192);
    expect(skyPlan('high', true).aerialSlices).toBe(32);
    expect(skyPlan('mid', true).skyViewWidth).toBeLessThan(192);
  });

  it('honours the test override', () => {
    setSkyTierOverride('low');
    expect(devicePlan('high', true).luts).toBe(false);
    setSkyTierOverride(null);
    expect(devicePlan('high', true).luts).toBe(true);
  });
});

describe('GLSL pinned to the CPU model', () => {
  it('interpolates the same constants', () => {
    expect(SKY_GLSL).toContain(
      `const vec3 SKY_RAYLEIGH = vec3(${RAYLEIGH_SCATTERING.join(', ')});`,
    );
    expect(SKY_GLSL).toContain(`const int SKY_FALLBACK_STEPS = ${SKY_FALLBACK_STEPS};`);
    expect(SKY_GLSL).toContain('const float SKY_BOTTOM = 6360.0;');
  });

  it('guards everything with PHYSICAL_SKY and owns one sampler', () => {
    expect(SKY_GLSL.startsWith('#if PHYSICAL_SKY')).toBe(true);
    expect(SKY_GLSL.trimEnd().endsWith('#endif')).toBe(true);
    expect(SKY_GLSL.match(/uniform sampler/g)).toEqual(['uniform sampler']);
    expect(SKY_ATLAS_UNIT).toBe(14);
  });

  it('reaches every lit pass through the aerial hook, and the dome', () => {
    expect(AERIAL_GLSL).toContain(SKY_GLSL);
    expect(AERIAL_GLSL).toMatch(/#if PHYSICAL_SKY\s+\/\/[^\n]*\n[^\n]*\n\s+return aerialPhysical/);
    expect(ATMOSPHERE_FRAGMENT).toContain('skyRadiance(dir)');
    // The disc takes the transmittance through its light colour, not aerial.
    expect(DISC_FRAGMENT).toContain('#if AERIAL_PERSPECTIVE && !PHYSICAL_SKY');
    for (const source of [SKY_VIEW_FRAGMENT, AERIAL_VOLUME_FRAGMENT]) {
      expect(source).toContain('skyMarch(');
    }
  });

  it('mirrors each CPU function by name', () => {
    for (const name of [
      'skyHitsGround',
      'skyTransmittance',
      'skyMultiScatter',
      'skyMarch',
      'skyViewUnit',
      'skyViewDirection',
      'skyToScene',
      'skyRayleighPhase',
      'skyMiePhase',
    ]) {
      expect(SKY_GLSL).toMatch(new RegExp(`\\b${name}\\(`));
    }
  });
});
