// @vitest-environment node
/**
 * Volumetric clouds (Enhanced `volumetricClouds`): the CPU mirror of the
 * density / phase / transmittance model (`render/volumetricClouds.ts`), the
 * kernel noise volume (wasm against the native golden hash), the cloud-shadow
 * mapping, the per-tier cost model, the shader text and the water surface
 * texture's cloud region.
 */
import { beforeAll, describe, expect, it } from 'vitest';

import type * as GlueModule from '@/kernel/pkg/vistascape_kernel.js';
import { CLOUD_PATCH } from '@/render/clouds';
import { invertMat4 } from '@/render/cloudPass';
import { QUALITY_TIERS } from '@/render/gpu/device';
import type { Vec3 } from '@/render/camera';
import {
  CLOUD_COMPOSITE_FRAGMENT,
  CLOUD_MARCH_FRAGMENT,
  CLOUD_SHADOW_GLSL,
} from '@/render/shaders/clouds3d';
import { TERRAIN_COLOR_FRAGMENT } from '@/render/shaders/terrain';
import {
  CLOUD_FINAL_PLAN,
  CLOUD_NOISE_SEED,
  CLOUD_PREVIEW_BUDGET,
  CLOUD_PREVIEW_PLANS,
  CLOUD_SIGMA,
  CloudShadowCache,
  classicCloudAlpha,
  cloudBufferSize,
  cloudColumnTransmittance,
  cloudCoverageAt,
  cloudCoverageBytes,
  cloudDensity,
  cloudDensityRemap,
  cloudFractalAmount,
  cloudHeightShape,
  cloudMarchPlan,
  cloudPhase,
  cloudRepresentative,
  cloudSamplesPerPixel,
  cloudShadowAt,
  cloudShadowMap,
  cloudShadowRegion,
  cloudShadowUv,
  cloudSlab,
  cloudSlabInterval,
  cloudSunScatter,
  cloudSunSlope,
  henyeyGreenstein,
  marchCloudRay,
  sampleCloudNoise,
  setCloudPlanOverride,
  type CloudField,
} from '@/render/volumetricClouds';
import { surfaceLayout, withCloudRegion } from '@/render/waterShading';

import { loadKernel } from './helpers/kernel';

type Glue = typeof GlueModule;
let glue: Glue;

beforeAll(async () => {
  await loadKernel();
  glue = await import('@/kernel/pkg/vistascape_kernel.js');
});

/** `cloud_noise.rs` `fnv1a` over the volume bytes. */
function fnv1a(bytes: Uint8Array): string {
  let h = 0xcbf29ce484222325n;
  for (const b of bytes) {
    h ^= BigInt(b);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, '0');
}

/** A small deterministic noise volume (not the kernel's: the model tests own their input). */
function syntheticNoise(
  size: number,
  value: (x: number, y: number, z: number, c: number) => number,
) {
  const out = new Uint8Array(size * size * size * 4);
  for (let z = 0; z < size; z += 1)
    for (let y = 0; y < size; y += 1)
      for (let x = 0; x < size; x += 1)
        for (let c = 0; c < 4; c += 1) out[((z * size + y) * size + x) * 4 + c] = value(x, y, z, c);
  return out;
}

function field(overrides: Partial<CloudField> = {}): CloudField {
  return {
    coverage: new Uint8Array(CLOUD_PATCH * CLOUD_PATCH).fill(255),
    noise: syntheticNoise(8, (x, y, z, c) =>
      c === 0 ? 120 + ((x * 37 + y * 11 + z * 23) % 135) : 60,
    ),
    noiseSize: 8,
    base: 2000,
    top: 3500,
    sigma: CLOUD_SIGMA,
    spacingX: 30,
    spacingY: 30,
    fade: null,
    ...overrides,
  };
}

/** A coverage map with a single cloudy disc around world (0, 0). */
function discCoverage(radiusCells: number): Uint8Array {
  const out = new Uint8Array(CLOUD_PATCH * CLOUD_PATCH);
  for (let j = 0; j < CLOUD_PATCH; j += 1)
    for (let i = 0; i < CLOUD_PATCH; i += 1) {
      const d = Math.hypot(i - 120, j - 120);
      out[j * CLOUD_PATCH + i] = d < radiusCells ? 255 : d < radiusCells + 2 ? 128 : 0;
    }
  return out;
}

const normalize = (v: Vec3): Vec3 => {
  const l = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / l, v[1] / l, v[2] / l];
};

describe('kernel noise volume', () => {
  it('matches the native golden hash and wraps on every face', () => {
    const volume = glue.cloud_noise(16, CLOUD_NOISE_SEED);
    expect(volume.length).toBe(16 ** 3 * 4);
    expect(fnv1a(volume)).toBe('437e45162286536e');
    // Trilinear sampling with REPEAT: the volume coordinate 0 and 1 sample
    // the same texels (opposite faces meet seamlessly).
    for (let c = 0; c < 4; c += 1) {
      for (const [y, z] of [
        [0.13, 0.71],
        [0.5, 0.02],
      ] as const) {
        expect(sampleCloudNoise(volume, 16, [0, y, z], c)).toBeCloseTo(
          sampleCloudNoise(volume, 16, [1, y, z], c),
          12,
        );
        expect(sampleCloudNoise(volume, 16, [y, z, 0], c)).toBeCloseTo(
          sampleCloudNoise(volume, 16, [y, z, 1], c),
          12,
        );
      }
    }
  });
});

describe('density', () => {
  it('reads the Classic thresholds exactly: the coverage map is the flat layer opacity', () => {
    for (const [coverage, sharpness] of [
      [40, 50],
      [0, 100],
      [100, 0],
      [73, 12],
    ] as const) {
      const table = glue.cloud_table(coverage, sharpness, 20, 255, 255, 255);
      const pattern = new Uint8Array(CLOUD_PATCH * CLOUD_PATCH).map((_, i) => i % 256);
      const bytes = cloudCoverageBytes(pattern, table);
      for (let v = 0; v < 256; v += 1) {
        expect(bytes[v]! / 255).toBe(classicCloudAlpha(v, coverage, sharpness));
      }
      // At a pattern corner the coverage is that byte, exactly as the flat
      // layer's vertex alpha.
      const f = field({ coverage: bytes });
      for (const [ci, cj] of [
        [120, 120],
        [121, 125],
        [7, 200],
      ] as const) {
        const x = (ci - 120) * 16 * 30;
        const y = (cj - 120) * 16 * 30;
        expect(cloudCoverageAt(f, x, y)).toBeCloseTo(bytes[ci + cj * CLOUD_PATCH]! / 255, 12);
      }
    }
  });

  it('zero thickness selects the flat layer; the slab follows the settings', () => {
    expect(cloudSlab({ cloud_altitude: 4000, cloud_thickness: 0, cloud_density: 1 })).toBeNull();
    expect(cloudSlab({ cloud_altitude: 4000, cloud_thickness: -5, cloud_density: 1 })).toBeNull();
    expect(cloudSlab({ cloud_altitude: 4000, cloud_thickness: 1500, cloud_density: 2 })).toEqual({
      base: 4000,
      top: 5500,
      sigma: 2 * CLOUD_SIGMA,
    });
    // Density clamps to its range.
    expect(cloudSlab({ cloud_altitude: 0, cloud_thickness: 10, cloud_density: 1e9 })!.sigma).toBe(
      10 * CLOUD_SIGMA,
    );
  });

  it('is zero outside the slab and the coverage, bounded by sigma inside', () => {
    const f = field();
    expect(cloudDensity(f, [0, 0, 1999])).toBe(0);
    expect(cloudDensity(f, [0, 0, 3501])).toBe(0);
    expect(cloudDensity(field({ coverage: new Uint8Array(CLOUD_PATCH ** 2) }), [0, 0, 2600])).toBe(
      0,
    );
    let positive = 0;
    for (let i = 0; i < 400; i += 1) {
      const p: [number, number, number] = [i * 97.3, i * 41.1, 2000 + ((i * 13) % 1500)];
      const d = cloudDensity(f, p);
      expect(d).toBeGreaterThanOrEqual(0);
      expect(d).toBeLessThanOrEqual(CLOUD_SIGMA);
      if (d > 0) positive += 1;
    }
    expect(positive).toBeGreaterThan(50);
  });

  it('remap: more coverage or more noise never thins a cloud', () => {
    for (let a = 0.05; a <= 1; a += 0.05) {
      for (let n = 0; n <= 1; n += 0.1) {
        const d = cloudDensityRemap(a, n, 1, 0.5);
        expect(d).toBeGreaterThanOrEqual(0);
        expect(d).toBeLessThanOrEqual(1);
        expect(cloudDensityRemap(Math.min(1, a + 0.05), n, 1, 0.5)).toBeGreaterThanOrEqual(
          d - 1e-12,
        );
        expect(cloudDensityRemap(a, Math.min(1, n + 0.1), 1, 0.5)).toBeGreaterThanOrEqual(
          d - 1e-12,
        );
      }
    }
    expect(cloudDensityRemap(0, 1, 1, 0)).toBe(0);
    expect(cloudDensityRemap(1, 0.7, 1, 0)).toBeCloseTo(0.7, 12);
    // The height shape: zero at the base and above the coverage's top.
    expect(cloudHeightShape(0, 1)).toBe(0);
    expect(cloudHeightShape(0.5, 1)).toBe(1);
    expect(cloudHeightShape(0.45, 0)).toBe(0);
  });

  it('fades out radially around the camera', () => {
    const f = field({ fade: { centre: [0, 0], range: [1000, 2000] } });
    const inside = cloudCoverageAt(f, 0, 0);
    expect(inside).toBe(1);
    expect(cloudDensity(f, [5000, 0, 2700])).toBe(0);
  });
});

describe('phase and light', () => {
  /** ∫ p dω over the sphere, by the midpoint rule in cos θ. */
  function sphereIntegral(p: (c: number) => number): number {
    const n = 20000;
    let sum = 0;
    for (let i = 0; i < n; i += 1) sum += p(-1 + ((i + 0.5) * 2) / n);
    return (sum * 2 * Math.PI * 2) / n;
  }

  it('Henyey–Greenstein and the dual lobe integrate to one', () => {
    expect(henyeyGreenstein(0.3, 0)).toBeCloseTo(1 / (4 * Math.PI), 12);
    for (const scale of [1, 0.5, 0.25]) {
      expect(sphereIntegral((c) => cloudPhase(c, scale))).toBeCloseTo(1, 3);
    }
    // Forward-peaked: toward the sun is far brighter than away from it.
    expect(cloudPhase(1)).toBeGreaterThan(10 * cloudPhase(-1));
  });

  it('the sun scatter decays with optical depth and keeps a multiple-scattering tail', () => {
    let previous = Infinity;
    for (let tau = 0; tau <= 40; tau += 2) {
      const e = cloudSunScatter(tau, 0, 0.02);
      expect(e).toBeLessThanOrEqual(previous);
      expect(e).toBeGreaterThanOrEqual(0);
      previous = e;
    }
    // Deep inside, single scattering alone (e^-τ) would be black; the
    // octaves keep a soft tail.
    expect(cloudSunScatter(20, 0, 0.02)).toBeGreaterThan(1000 * Math.exp(-20));
  });
});

describe('transmittance', () => {
  const sun = normalize([0.3, 0.4, 0.8]);

  it('stays in [0, 1] and an empty sky is fully transparent', () => {
    const empty = field({ coverage: new Uint8Array(CLOUD_PATCH ** 2) });
    const r0 = marchCloudRay(empty, [0, 0, 100], [0, 0, 1], 1e7, sun, {
      steps: 32,
      lightSamples: 6,
    });
    expect(r0).toEqual({ transmittance: 1, sun: 0, ambient: 0, depth: 0 });
    for (const dir of [
      normalize([0, 0.2, 1]),
      normalize([0.5, 0.5, 0.3]),
      normalize([1, 0, 0.05]),
    ]) {
      const r = marchCloudRay(field(), [0, 0, 100], dir, 1e6, sun, { steps: 64, lightSamples: 4 });
      expect(r.transmittance).toBeGreaterThanOrEqual(0);
      expect(r.transmittance).toBeLessThanOrEqual(1);
      expect(Number.isFinite(r.sun) && r.sun >= 0).toBe(true);
    }
  });

  it('matches Beer–Lambert of the integrated density, and denser clouds pass less light', () => {
    const thin = field({ sigma: 0.0005 });
    const origin: [number, number, number] = [123, 456, 100];
    const dir = normalize([0.1, 0.05, 1]);
    // Independent quadrature of the optical depth along the ray.
    const span = cloudSlabInterval(origin, dir, thin.base, thin.top, 1e9)!;
    const n = 20000;
    let tau = 0;
    for (let i = 0; i < n; i += 1) {
      const t = span[0] + ((i + 0.5) * (span[1] - span[0])) / n;
      tau +=
        cloudDensity(thin, [
          origin[0] + dir[0] * t,
          origin[1] + dir[1] * t,
          origin[2] + dir[2] * t,
        ]) *
        ((span[1] - span[0]) / n);
    }
    const r = marchCloudRay(thin, origin, dir, 1e9, sun, { steps: 512, lightSamples: 1 });
    expect(tau).toBeGreaterThan(0.05);
    expect(r.transmittance).toBeCloseTo(Math.exp(-tau), 2);
    const dense = marchCloudRay(field({ sigma: 0.002 }), origin, dir, 1e9, sun, {
      steps: 512,
      lightSamples: 1,
    });
    expect(dense.transmittance).toBeLessThan(r.transmittance);
  });

  it('converges as the steps grow, and stops at the scene', () => {
    const f = field({ sigma: 0.002 });
    const origin: [number, number, number] = [0, 0, 100];
    const dir = normalize([0.2, 0.1, 1]);
    const fine = marchCloudRay(f, origin, dir, 1e9, sun, { steps: 1024, lightSamples: 2 });
    const final = marchCloudRay(f, origin, dir, 1e9, sun, CLOUD_FINAL_PLAN);
    expect(final.transmittance).toBeCloseTo(fine.transmittance, 2);
    // Terrain before the slab: nothing to march.
    expect(marchCloudRay(f, origin, dir, 500, sun, CLOUD_FINAL_PLAN).transmittance).toBe(1);
  });

  it('the slab interval handles every camera position', () => {
    expect(cloudSlabInterval([0, 0, 0], [0, 0, 1], 10, 20, 1e9)).toEqual([10, 20]);
    expect(cloudSlabInterval([0, 0, 30], [0, 0, -1], 10, 20, 1e9)).toEqual([10, 20]);
    expect(cloudSlabInterval([0, 0, 15], [1, 0, 0], 10, 20, 100)).toEqual([0, 100]);
    expect(cloudSlabInterval([0, 0, 5], [1, 0, 0], 10, 20, 100)).toBeNull();
    expect(cloudSlabInterval([0, 0, 0], [0, 0, -1], 10, 20, 1e9)).toBeNull();
  });
});

describe('cloud-shadow mapping', () => {
  const f = field({ coverage: discCoverage(6), sigma: 0.004 });

  it('a terrain point reads the column its sun ray crosses at the cloud base', () => {
    const sun = normalize([0.4, -0.3, 0.6]);
    const p: [number, number, number] = [800, -300, 650];
    const region = cloudShadowRegion(8000, 8000, 0, 1500, f.base, sun, 128);
    const { q } = cloudShadowUv(p, sun, f.base, region);
    // q is where p + s·sun reaches the base plane.
    const s = (f.base - p[2]) / sun[2];
    expect(q[0]).toBeCloseTo(p[0] + sun[0] * s, 9);
    expect(q[1]).toBeCloseTo(p[1] + sun[1] * s, 9);
    // The map's column transmittance is the view march's along the sun ray
    // from q (same midpoint samples).
    const column = cloudColumnTransmittance(f, q, sun, 16);
    const marched = marchCloudRay(f, [q[0], q[1], f.base], sun, 1e9, sun, {
      steps: 16,
      lightSamples: 1,
    });
    expect(column).toBeCloseTo(marched.transmittance, 6);
  });

  it('the map lookup agrees with the direct column at every terrain point', () => {
    const sun = normalize([0.2, 0.25, 0.9]);
    const region = cloudShadowRegion(6000, 6000, 0, 1200, f.base, sun, 256);
    const map = cloudShadowMap(f, region, sun);
    let shaded = 0;
    for (let i = 0; i < 60; i += 1) {
      const p: [number, number, number] = [(i * 811) % 6000, (i * 1301) % 6000, (i * 97) % 1200];
      const { q, uv } = cloudShadowUv(p, sun, f.base, region);
      // The region covers every lookup of the terrain's bounds.
      expect(uv[0]).toBeGreaterThanOrEqual(0);
      expect(uv[0]).toBeLessThanOrEqual(1);
      expect(uv[1]).toBeGreaterThanOrEqual(0);
      expect(uv[1]).toBeLessThanOrEqual(1);
      const direct = cloudColumnTransmittance(f, q, sun);
      const mapped = cloudShadowAt(map, region, p, sun, f.base, f.top);
      expect(mapped).toBeGreaterThanOrEqual(0);
      expect(mapped).toBeLessThanOrEqual(1);
      expect(Math.abs(mapped - direct)).toBeLessThan(0.08);
      if (direct < 0.9) shaded += 1;
    }
    expect(shaded).toBeGreaterThan(3);
  });

  it('a clear sky casts no shadow; points above the slab are never shaded', () => {
    const sun = normalize([0, 0, 1]);
    const clear = field({ coverage: new Uint8Array(CLOUD_PATCH ** 2) });
    const region = cloudShadowRegion(1000, 1000, 0, 100, clear.base, sun, 16);
    expect(Array.from(cloudShadowMap(clear, region, sun)).every((v) => v === 1)).toBe(true);
    const dark = new Float32Array(16 * 16);
    expect(cloudShadowAt(dark, region, [10, 10, 5000], sun, 2000, 3500)).toBe(1);
    expect(cloudShadowAt(dark, region, [10, 10, 100], sun, 2000, 3500)).toBe(0);
  });

  it('a low sun is clamped like the shader, and the cache reuses a map', () => {
    expect(cloudSunSlope([1, 0, 0.01])).toEqual([10, 0]);
    const cache = new CloudShadowCache();
    const sun = normalize([0.1, 0.1, 1]);
    const terrain = { extentX: 3000, extentY: 3000, minZ: 0, maxZ: 500 };
    const a = cache.get(f, sun, terrain, 32);
    expect(cache.get({ ...f, fade: { centre: [9, 9], range: [1, 2] } }, sun, terrain, 32)).toBe(a);
    expect(cache.get(f, sun, terrain, 64)).not.toBe(a);
  });
});

describe('cost model and tiers', () => {
  it('every preview tier stays within its per-pixel budget; the low tier fits 720p at 30 fps', () => {
    for (const tier of QUALITY_TIERS) {
      expect(cloudSamplesPerPixel(CLOUD_PREVIEW_PLANS[tier])).toBeLessThanOrEqual(
        CLOUD_PREVIEW_BUDGET[tier],
      );
      expect(cloudMarchPlan('preview', tier)).toBe(CLOUD_PREVIEW_PLANS[tier]);
    }
    // 1280×720 at the low tier: ≤ 4 density evaluations per pixel, about
    // 3.7 M per frame (≈ 111 M/s at 30 fps), and the cloud buffer is a
    // sixteenth of the frame.
    const low = CLOUD_PREVIEW_PLANS.low;
    expect(cloudSamplesPerPixel(low) * 1280 * 720).toBeLessThanOrEqual(3_686_400);
    const buffer = cloudBufferSize(1280, 720, low.scale);
    expect(buffer).toEqual({ width: 320, height: 180 });
    // Cheaper on lower tiers.
    expect(cloudSamplesPerPixel(CLOUD_PREVIEW_PLANS.low)).toBeLessThan(
      cloudSamplesPerPixel(CLOUD_PREVIEW_PLANS.mid),
    );
    expect(cloudSamplesPerPixel(CLOUD_PREVIEW_PLANS.mid)).toBeLessThanOrEqual(
      cloudSamplesPerPixel(CLOUD_PREVIEW_PLANS.high),
    );
    expect(cloudMarchPlan('final', 'low')).toEqual({ scale: 1, steps: 128, lightSamples: 6 });
  });

  it('the plan override is a test seam only', () => {
    setCloudPlanOverride(CLOUD_PREVIEW_PLANS.low);
    expect(cloudMarchPlan('final', 'high')).toBe(CLOUD_PREVIEW_PLANS.low);
    setCloudPlanOverride(null);
    expect(cloudMarchPlan('final', 'high')).toBe(CLOUD_FINAL_PLAN);
  });

  it('cloud texels march their block centre, clamped to the target', () => {
    expect(cloudRepresentative(0, 4, 100)).toBe(2);
    expect(cloudRepresentative(24, 4, 99)).toBe(98);
    expect(cloudRepresentative(5, 1, 10)).toBe(5);
    expect(cloudBufferSize(241, 1, 4)).toEqual({ width: 61, height: 1 });
  });

  it('inverts the frame matrix', () => {
    const m = [2, 0, 0, 0, 0, 3, 0, 0, 0, 0, -1.0002, -1, 0, 0, -2.0002, 0];
    const inv = invertMat4(m)!;
    for (let r = 0; r < 4; r += 1)
      for (let c = 0; c < 4; c += 1) {
        let sum = 0;
        for (let k = 0; k < 4; k += 1) sum += m[k * 4 + r]! * inv[c * 4 + k]!;
        expect(sum).toBeCloseTo(r === c ? 1 : 0, 5);
      }
    expect(invertMat4(new Array(16).fill(0))).toBeNull();
  });
});

describe('shaders', () => {
  it('the terrain reads the shadows from uWave, behind the flag, with no sampler of its own', () => {
    expect(CLOUD_SHADOW_GLSL.startsWith('#if VOLUMETRIC_CLOUDS')).toBe(true);
    expect(CLOUD_SHADOW_GLSL).toContain('uWave');
    expect(CLOUD_SHADOW_GLSL).not.toMatch(/uniform\s+\w*sampler/);
    expect(TERRAIN_COLOR_FRAGMENT).toContain('cloudShadow(vWorld)');
    expect(TERRAIN_COLOR_FRAGMENT).toMatch(/#if VOLUMETRIC_CLOUDS\n[^#]*cloudShadow\(vWorld\)/);
  });

  it('the march mirrors the CPU model and blends premultiplied light', () => {
    for (const name of ['cloudDensity', 'cloudSunScatter', 'cloudLightDepth', 'cloudHeightShape']) {
      expect(CLOUD_MARCH_FRAGMENT).toContain(name);
    }
    expect(CLOUD_MARCH_FRAGMENT).toContain('fragColor = vec4(radiance * opacity, transmittance)');
    expect(CLOUD_COMPOSITE_FRAGMENT).toContain('cloudSceneDistance');
  });
});

describe('water surface texture cloud region', () => {
  it('goes below the grid and ocean, else beside, else nowhere', () => {
    const base = surfaceLayout(1025, 1025, 256, 8192);
    const below = withCloudRegion(base, 256, 8192);
    expect(below.cloud).toEqual({ x: 0, y: base.height, size: 256 });
    expect(below.height).toBe(base.height + 256);
    expect(below.ocean).toEqual(base.ocean);
    const tall = surfaceLayout(1025, 8000, 0, 8192);
    expect(withCloudRegion(tall, 256, 8192).cloud).toEqual({ x: tall.width, y: 0, size: 256 });
    const full = surfaceLayout(8190, 8190, 0, 8192);
    expect(withCloudRegion(full, 256, 8192).cloud).toBeNull();
    expect(withCloudRegion(base, 0, 8192)).toEqual({ ...base, cloud: null });
  });
});

describe('fractal detail', () => {
  it('maps cloud_detail levels 0..10 onto 0..1', () => {
    expect([-1, 0, 6, 10, 99, Number.NaN].map(cloudFractalAmount)).toEqual([0, 0, 0.6, 1, 1, 0]);
  });

  it('leaves the density alone at 0 and reshapes it above', () => {
    const noise = new Uint8Array(glue.cloud_noise(16, CLOUD_NOISE_SEED));
    const smooth = field({ noise, noiseSize: 16 });
    const none = { ...smooth, fractal: 0 };
    const full = { ...smooth, fractal: 1 };
    const z = smooth.base + 0.2 * (smooth.top - smooth.base);
    const points = Array.from({ length: 200 }, (_, i): Vec3 => [i * 137, i * 71, z]);
    expect(points.map((p) => cloudDensity(none, p))).toEqual(
      points.map((p) => cloudDensity(smooth, p)),
    );
    expect(points.some((p) => cloudDensity(full, p) !== cloudDensity(smooth, p))).toBe(true);
    for (const p of points) {
      expect(cloudDensity(full, p)).toBeGreaterThanOrEqual(0);
      expect(cloudDensity(full, p)).toBeLessThanOrEqual(full.sigma);
    }
  });
});
