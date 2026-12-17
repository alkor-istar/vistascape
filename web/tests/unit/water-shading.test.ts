// @vitest-environment node
/**
 * Enhanced water (`waterShading`, `fftWaves`; plan section 7): the CPU
 * mirrors of the shader's Fresnel and absorption, pinned to the GLSL, the
 * water surface texture's layout and packing, the depth bytes, and the shader
 * gates (flags off compile none of it, no new sampler).
 */
import { describe, expect, it } from 'vitest';

import { DEFAULT_ENHANCED_FEATURES, featureDefines, resolveFeatures } from '@/render/features';
import { TERRAIN_COLOR_FRAGMENT, TERRAIN_VERTEX } from '@/render/shaders/terrain';
import {
  WATER_FRAGMENT_GLSL,
  WATER_UNIFORMS_GLSL,
  WATER_VERTEX_GLSL,
} from '@/render/shaders/water';
import {
  OCEAN_SECOND_SCALE,
  OCEAN_SECOND_WEIGHT,
  WATER_DEEP_M,
  WATER_F0,
  WATER_IOR,
  oceanBandSlack,
  paddedOceanPlane,
  refractedCosine,
  surfaceGridRows,
  surfaceLayout,
  waterExtinction,
  waterSchlick,
  waterTransmittance,
} from '@/render/waterShading';
import { oceanDirection, oceanParams, oceanTime } from '@/scene/oceanField';
import { createDefaultDocument } from '@/scene/document';
import {
  WATER_DEPTH_UNKNOWN,
  decodeWaterDepth,
  setWaterDepth,
  waterDepthBytes,
  waterDepthOf,
} from '@/scene/waterDepth';

import { activeSamplers, evaluate, skeleton } from './helpers/glslSamplers';

/** `#if` / `#elif` / `#else` / `#endif` with the full expression grammar. */
function preprocess(source: string, defines: Record<string, number>): string {
  const table = new Map(Object.entries(defines));
  const frames: { parent: boolean; taken: boolean }[] = [];
  let active = true;
  const out: string[] = [];
  for (const line of source.split('\n')) {
    const match = /^\s*#\s*(if|elif|else|endif)\b\s*(.*)$/.exec(line);
    if (!match) {
      if (active) out.push(line);
      continue;
    }
    const [, kind, rest] = match as unknown as [string, string, string];
    if (kind === 'if') {
      const value: boolean = active && evaluate(rest, table);
      frames.push({ parent: active, taken: value });
      active = value;
    } else if (kind === 'elif') {
      const frame = frames[frames.length - 1]!;
      const value: boolean = frame.parent && !frame.taken && evaluate(rest, table);
      frame.taken ||= value;
      active = value;
    } else if (kind === 'else') {
      const frame = frames[frames.length - 1]!;
      active = frame.parent && !frame.taken;
      frame.taken = true;
    } else {
      active = frames.pop()!.parent;
    }
  }
  return out.join('\n');
}

function enhancedDefines(overrides: Record<string, boolean> = {}): Record<string, number> {
  return { ...featureDefines(resolveFeatures(true, overrides)), MESH: 1, CLASSIC: 0 };
}

describe('water Fresnel', () => {
  it('has the IOR 1.33 endpoints and is monotone toward grazing', () => {
    const f0 = ((WATER_IOR - 1) / (WATER_IOR + 1)) ** 2;
    expect(WATER_F0).toBeCloseTo(f0, 3);
    expect(waterSchlick(1)).toBeCloseTo(WATER_F0, 12);
    expect(waterSchlick(0)).toBe(1);
    let previous = waterSchlick(1);
    for (let c = 0.99; c >= 0; c -= 0.01) {
      const value = waterSchlick(c);
      expect(value).toBeGreaterThanOrEqual(previous);
      previous = value;
    }
    expect(waterSchlick(Number.NaN)).toBe(1);
    expect(waterSchlick(2)).toBeCloseTo(WATER_F0, 12);
  });

  it('is the same curve as the shader', () => {
    expect(WATER_FRAGMENT_GLSL).toContain(`const float WATER_F0 = ${WATER_F0};`);
    expect(WATER_FRAGMENT_GLSL).toContain(`const float WATER_IOR = ${WATER_IOR};`);
    expect(WATER_FRAGMENT_GLSL).toContain('return WATER_F0 + (1.0 - WATER_F0) * c2 * c2 * c;');
    expect(WATER_FRAGMENT_GLSL).toContain('float c = 1.0 - clamp(cosTheta, 0.0, 1.0);');
    // A transliteration of the GLSL body agrees with the CPU mirror.
    const glsl = (cosTheta: number): number => {
      const c = 1 - Math.min(1, Math.max(0, cosTheta));
      const c2 = c * c;
      return WATER_F0 + (1 - WATER_F0) * c2 * c2 * c;
    };
    for (let c = 0; c <= 1; c += 0.05) expect(glsl(c)).toBeCloseTo(waterSchlick(c), 14);
  });
});

describe('water absorption', () => {
  const sigma = waterExtinction([0.02, 0.15, 0.25], 8);

  it('is monotone (non-increasing) in depth for every channel', () => {
    for (const cosView of [1, 0.5, 0.05]) {
      let previous = waterTransmittance(0, sigma, cosView);
      expect(previous).toEqual([1, 1, 1]);
      for (let depth = 0.25; depth <= 80; depth += 0.25) {
        const t = waterTransmittance(depth, sigma, cosView);
        for (let channel = 0; channel < 3; channel += 1) {
          expect(t[channel]).toBeLessThanOrEqual(previous[channel]!);
          expect(t[channel]).toBeGreaterThanOrEqual(0);
        }
        previous = t;
      }
      expect(Math.max(...previous)).toBeLessThan(1e-3);
    }
  });

  it('keeps 1/e on average over a vertical round trip through the clarity depth', () => {
    for (const clarity of [2, 8, 30]) {
      const s = waterExtinction([0.1, 0.3, 0.4], clarity);
      const mean = (s[0] + s[1] + s[2]) / 3;
      expect(mean * 2 * clarity).toBeCloseTo(1, 12);
    }
    // The channel the water colour is dark in is absorbed fastest.
    expect(sigma[0]).toBeGreaterThan(sigma[1]);
    expect(sigma[1]).toBeGreaterThan(sigma[2]);
    // Clearer water absorbs less, and the clarity is clamped.
    expect(waterExtinction([0.1, 0.1, 0.1], 20)[0]).toBeLessThan(
      waterExtinction([0.1, 0.1, 0.1], 5)[0],
    );
    expect(waterExtinction([0.1, 0.1, 0.1], 0)).toEqual(waterExtinction([0.1, 0.1, 0.1], 0.5));
  });

  it('follows Snell for the refracted path, like the shader', () => {
    expect(refractedCosine(1)).toBe(1);
    expect(refractedCosine(0)).toBeCloseTo(Math.sqrt(1 - 1 / WATER_IOR ** 2), 12);
    expect(WATER_FRAGMENT_GLSL).toContain(
      'float path = max(depth, 0.0) * (1.0 + 1.0 / max(refractedCosine(cosView), WATER_MIN_REFRACTED_COS));',
    );
    expect(WATER_FRAGMENT_GLSL).toContain('return exp(-uWaterExtinction.rgb * path);');
  });
});

describe('water depth bytes', () => {
  it('encodes the depth below the raw sea level in quarter metres', () => {
    const raw = new Int16Array([10, 5, 4, 3, -100, -20000]);
    const bytes = waterDepthBytes(raw, 5, 0.5);
    // 10 is above the level; 5 is at it (0 m); 4 → 0.5 m; 3 → 1 m.
    expect([...bytes]).toEqual([WATER_DEPTH_UNKNOWN, 0, 2, 4, 210, 254]);
    expect(decodeWaterDepth(4, 999)).toBe(1);
    expect(decodeWaterDepth(WATER_DEPTH_UNKNOWN, 999)).toBe(999);
  });

  it('is kept beside the derived grid it belongs to', () => {
    const grid = { width: 1, height: 1, data: new Int16Array(9) };
    expect(waterDepthOf(grid)).toBeNull();
    const depth = new Uint8Array(9);
    setWaterDepth(grid, depth);
    expect(waterDepthOf(grid)).toBe(depth);
    setWaterDepth(grid, new Uint8Array(3));
    expect(waterDepthOf(grid)).toBeNull();
    expect(waterDepthOf(null)).toBeNull();
  });
});

describe('the water surface texture', () => {
  it('packs the ocean below the grid, beside it, or not at all', () => {
    expect(surfaceLayout(100, 50, 0, 4096)).toEqual({ width: 102, height: 52, ocean: null });
    expect(surfaceLayout(1024, 1024, 256, 4096)).toEqual({
      width: 1026,
      height: 1026 + 258,
      ocean: { x: 0, y: 1026, stride: 258 },
    });
    // A small grid widens to the three planes.
    expect(surfaceLayout(64, 64, 256, 4096).width).toBe(3 * 258);
    // A tall grid that cannot grow downward goes beside.
    expect(surfaceLayout(1024, 4000, 256, 4096)).toEqual({
      width: 1026 + 3 * 258,
      height: 4002,
      ocean: { x: 1026, y: 0, stride: 258 },
    });
    expect(surfaceLayout(4000, 4000, 256, 4096).ocean).toBeNull();
  });

  it('pads each ocean plane with a one-texel wrap border', () => {
    const size = 4;
    const data = new Float32Array(6 * size * size);
    for (let i = 0; i < data.length; i += 1) data[i] = i;
    for (let plane = 0; plane < 3; plane += 1) {
      const padded = paddedOceanPlane(data, size, plane);
      const at = (px: number, py: number, ch: number) => padded[(py * (size + 2) + px) * 2 + ch];
      const tile = (tx: number, ty: number, ch: number) =>
        data[plane * size * size * 2 + (ty * size + tx) * 2 + ch];
      for (let py = 0; py < size + 2; py += 1) {
        for (let px = 0; px < size + 2; px += 1) {
          const tx = (px - 1 + size) % size;
          const ty = (py - 1 + size) % size;
          expect(at(px, py, 0)).toBe(tile(tx, ty, 0));
          expect(at(px, py, 1)).toBe(tile(tx, ty, 1));
        }
      }
      // The borders repeat the opposite edges.
      expect(at(0, 1, 0)).toBe(at(size, 1, 0));
      expect(at(size + 1, 2, 1)).toBe(at(1, 2, 1));
    }
  });

  it('keeps the wave height in R and the water depth in G on water slots only', () => {
    // A 2 × 1 grid: buffer 4 × 3.
    const color = new Uint8Array([0x33, 0x35, 0x32, 0, 0x33, 0x33, 0x20, 0x37, 0, 0, 0, 0]);
    const wave = new Float32Array(12).map((_, i) => i * 0.5);
    const depth = new Uint8Array([8, WATER_DEPTH_UNKNOWN, 4, 4, 0, 1, 1, 2, 0, 0, 0, 0]);
    const rows = surfaceGridRows(2, 0, 3, color, wave, depth);
    expect(rows.length).toBe(4 * 3 * 2);
    expect([...rows.filter((_, i) => i % 2 === 0)]).toEqual([...wave]);
    const g = [...rows.filter((_, i) => i % 2 === 1)];
    expect(g).toEqual([2, WATER_DEEP_M, 0, 0, 0, 0.25, 0, 0.5, 0, 0, 0, 0]);
    // No depth at all: water is deep, land 0; no wave field: R is 0.
    const bare = surfaceGridRows(2, 1, 1, color, null, null);
    expect([...bare]).toEqual([0, WATER_DEEP_M, 0, WATER_DEEP_M, 0, 0, 0, WATER_DEEP_M]);
  });

  it('widens the reflection band by the tile height at both scales', () => {
    expect(oceanBandSlack(0)).toBe(0);
    expect(oceanBandSlack(-0.5)).toBeCloseTo(0.5 * (1 + OCEAN_SECOND_SCALE * OCEAN_SECOND_WEIGHT));
    expect(oceanBandSlack(Number.NaN)).toBe(0);
  });
});

describe('ocean parameters', () => {
  it('runs the ocean in real time at 25 frames per second of wave phase', () => {
    // One frame advances the phase by 100 / speed percent: 1/25 s.
    expect(oceanTime(100 / 25, 25)).toBeCloseTo(1 / 25, 12);
    expect(oceanTime(100, 50)).toBeCloseTo(2, 12);
    expect(oceanTime(50, 0)).toBeCloseTo(0.02, 12);
  });

  it('sends the waves away from the classic wave direction', () => {
    // From the north (bearing 0) the waves travel south (-y, 270°).
    expect(oceanDirection(0)).toBe(270);
    // From the east they travel west (180°).
    expect(oceanDirection(90)).toBe(180);
    const document = createDefaultDocument();
    const params = oceanParams(document, 0);
    expect(params).toHaveLength(8);
    const [amplitude, choppiness, wind, fetch] = document.settings.wave_spectrum as number[];
    expect(params.slice(2, 7)).toEqual([
      wind,
      fetch,
      oceanDirection(document.settings.wave_source),
      amplitude,
      choppiness,
    ]);
  });
});

describe('the water shader', () => {
  it('is enabled by default in Enhanced and absent with the flags off', () => {
    expect(DEFAULT_ENHANCED_FEATURES.waterShading).toBe(true);
    expect(DEFAULT_ENHANCED_FEATURES.fftWaves).toBe(true);
    const off = preprocess(
      TERRAIN_COLOR_FRAGMENT,
      enhancedDefines({ waterShading: false, fftWaves: false }),
    );
    for (const name of ['uWaterSurface', 'uOcean', 'waterSchlick', 'oceanSurface', 'waterFoam']) {
      expect(off).not.toContain(name);
    }
    const classic = preprocess(TERRAIN_COLOR_FRAGMENT, {
      ...featureDefines(resolveFeatures(false)),
      CLASSIC: 1,
      MESH: 1,
    });
    expect(classic).not.toContain('uWaterSurface');
    const vertexOff = preprocess(
      TERRAIN_VERTEX,
      enhancedDefines({ fftWaves: false, waterShading: false }),
    );
    expect(vertexOff).not.toContain('oceanDisplacement');
  });

  it('declares no sampler of its own: everything reads uWave', () => {
    for (const chunk of [WATER_UNIFORMS_GLSL, WATER_FRAGMENT_GLSL, WATER_VERTEX_GLSL]) {
      expect(chunk).not.toMatch(/uniform\s+\w*sampler/);
    }
    const defines = new Map(Object.entries(enhancedDefines()));
    const on = activeSamplers(skeleton(TERRAIN_COLOR_FRAGMENT), defines);
    const off = activeSamplers(
      skeleton(TERRAIN_COLOR_FRAGMENT),
      new Map(Object.entries(enhancedDefines({ waterShading: false, fftWaves: false }))),
    );
    expect([...on.keys()].sort()).toEqual([...off.keys()].sort());
  });

  it('wires Fresnel, absorption, foam and the FFT normal into the water fragment', () => {
    const on = preprocess(TERRAIN_COLOR_FRAGMENT, enhancedDefines());
    expect(on).toContain(
      'material = mix(material, bottom, waterTransmittance(depthHere, toEye.z));',
    );
    expect(on).toContain('waterFoamCover = waterFoam(vWorld.xy, depthHere, oceanCrest);');
    expect(on).toContain('waterF = waterSchlick(dot(wn, eye)) * (1.0 - waterFoamCover);');
    expect(on).toContain('waterSkyReflection(dir) * waterF');
    expect(on).toContain('reflectance = waterF;');
    expect(on).toContain('vec3 ocean = oceanSurface(vWorld.xy, waterFootprint);');
    // The physical sky supplies the reflected sky when it is on.
    expect(preprocess(WATER_FRAGMENT_GLSL, enhancedDefines())).toContain(
      'return skyToScene(skyRadiance(dir));',
    );
    expect(preprocess(WATER_FRAGMENT_GLSL, enhancedDefines({ physicalSky: false }))).not.toContain(
      'skyRadiance',
    );
    // FFT displacement on the detail mesh under continuous LOD only.
    const vertex = preprocess(TERRAIN_VERTEX, enhancedDefines());
    expect(vertex).toContain('world.z += oceanDisplacement(world.xy);');
    expect(preprocess(TERRAIN_VERTEX, { ...enhancedDefines(), MESH: 0 })).not.toContain(
      'world.z += oceanDisplacement',
    );
  });
});
