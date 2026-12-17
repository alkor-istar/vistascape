/**
 * Enhanced water shading (`waterShading`) and FFT ocean waves (`fftWaves`),
 * plan section 7 — the CPU half.
 *
 * Water is part of the terrain draw, and the terrain fragment stage is at
 * its texture-unit budget, so the water data shares the `uWave` unit: under
 * either flag the renderer binds {@link WaterSurfaceTexture} there instead of
 * the classic `R32F` wave field. It is one `RG16F` 2D texture:
 *
 * - the **grid region** at the origin, one texel per buffer sample
 *   (`(w+2) × (h+2)`, the classic layout, so `texelFetch(uWave, c).r` is still
 *   the wave height): R the classic wave height, G the water depth in metres —
 *   the sea's depth (`scene/waterDepth.ts`) on water slots, {@link WATER_DEEP_M}
 *   on water with no recorded depth (a lake the tools made), 0 elsewhere so a
 *   shore corner pulls the interpolated depth to zero;
 * - the **ocean region**, packed below the grid (or beside it when that does
 *   not fit `MAX_TEXTURE_SIZE`): the FFT tile's three RG planes side by side
 *   — slopes, (height, Jacobian), horizontal displacement — each with a
 *   one-texel wrap border so hardware bilinear filtering tiles seamlessly;
 * - the **cloud-shadow region** (Enhanced `volumetricClouds`), packed below
 *   or beside the rest: the volumetric clouds' top-down sun transmittance
 *   map in R (`volumetricClouds.ts`). The texture is then bound even with
 *   both water flags off, so the terrain can read the shadows without a
 *   sampler of its own.
 *
 * The classic texture stays as it is for Classic and flag-off frames, which
 * therefore read exactly the same values as before.
 *
 * The shading (shaders/water.ts) is, per water fragment: the FFT slopes
 * perturb the normal; the depth gives a Beer–Lambert transmittance that
 * blends the water slot colour (the scattering body) toward the beach colour
 * (the bottom); shoreline foam whitens the shallows; and Schlick's Fresnel
 * (F0 0.02) mixes that body with the reflection — the planar reflection when
 * it covers the fragment, else the sky (the physical sky's radiance when that
 * is on).
 */
import type { SceneDocument } from '@/scene/document';
import type { OceanTile } from '@/scene/oceanField';
import type { TerrainGrid } from '@/scene/terrain';
import { decodeWaterDepth, waterDepthOf, WATER_DEPTH_UNKNOWN } from '@/scene/waterDepth';

import type { FeatureFlags } from './features';
import type { QualityTier } from './gpu/device';
import { srgbToLinear } from './shaders/outputEncoding';
import { WATER_SLOT_FIRST, WATER_SLOT_LAST } from './waterReflection';

/** Water's reflectance at normal incidence (IOR 1.33, Schlick). */
export const WATER_F0 = 0.02;
/** Water's index of refraction. */
export const WATER_IOR = 1.33;
/** The floor of the refracted ray's cosine in the absorption path (grazing views). */
export const WATER_MIN_REFRACTED_COS = 0.2;
/** The depth (m) standing in for "deep, not recorded". */
export const WATER_DEEP_M = 1000;
/** Shoreline foam fades out over this depth (m). */
export const WATER_FOAM_DEPTH_M = 2;
/** The foam's albedo (white, slightly below 1). */
export const WATER_FOAM_ALBEDO = 0.9;
/** The second ocean scale's size and weight (the anti-repetition copy). */
export const OCEAN_SECOND_SCALE = 2.7;
export const OCEAN_SECOND_WEIGHT = 0.5;
/** `water_clarity` limits (m). */
export const WATER_CLARITY_RANGE = [0.5, 100] as const;

/** Schlick's Fresnel for water: `F0 + (1 − F0)(1 − cosθ)^5`. */
export function waterSchlick(cosTheta: number): number {
  const c = 1 - Math.min(1, Math.max(0, Number.isFinite(cosTheta) ? cosTheta : 0));
  const c2 = c * c;
  return WATER_F0 + (1 - WATER_F0) * c2 * c2 * c;
}

/** The refracted ray's cosine for a view cosine (Snell, air → water). */
export function refractedCosine(cosView: number): number {
  const c = Math.min(1, Math.max(0, Number.isFinite(cosView) ? cosView : 0));
  const sinT = Math.sqrt(Math.max(1 - c * c, 0)) / WATER_IOR;
  return Math.sqrt(Math.max(1 - sinT * sinT, 0));
}

/**
 * Per-channel extinction (1/m) for a water slot albedo (linear 0..1) and the
 * clarity (m). The shape `0.25 + (1 − albedo)` absorbs the channels the water
 * colour is dark in faster; the scale makes the mean transmittance of a
 * vertical round trip through `clarity` metres exactly `1/e`.
 */
export function waterExtinction(
  albedo: readonly [number, number, number],
  clarity: number,
): [number, number, number] {
  const c = Number.isFinite(clarity)
    ? Math.min(WATER_CLARITY_RANGE[1], Math.max(WATER_CLARITY_RANGE[0], clarity))
    : 8;
  const shape = albedo.map((a) => 0.25 + 1 - Math.min(1, Math.max(0, Number.isFinite(a) ? a : 0)));
  const mean = (shape[0]! + shape[1]! + shape[2]!) / 3;
  const k = 1 / (2 * c * mean);
  return [shape[0]! * k, shape[1]! * k, shape[2]! * k];
}

/** Beer–Lambert transmittance to the bottom and back (the shader's twin). */
export function waterTransmittance(
  depth: number,
  sigma: readonly [number, number, number],
  cosView: number,
): [number, number, number] {
  const path =
    Math.max(Number.isFinite(depth) ? depth : 0, 0) *
    (1 + 1 / Math.max(refractedCosine(cosView), WATER_MIN_REFRACTED_COS));
  return [Math.exp(-sigma[0] * path), Math.exp(-sigma[1] * path), Math.exp(-sigma[2] * path)];
}

/** Where the ocean planes sit in the surface texture. */
export interface OceanRegion {
  /** First texel of the first plane. */
  x: number;
  y: number;
  /** One plane's padded side (`size + 2`); the planes are `stride` apart along x. */
  stride: number;
}

/** Where the cloud-shadow map sits in the surface texture. */
export interface CloudShadowTexels {
  x: number;
  y: number;
  /** The map's side (texels). */
  size: number;
}

/** The surface texture's size and its ocean region (null: the tile does not fit). */
export interface SurfaceLayout {
  width: number;
  height: number;
  ocean: OceanRegion | null;
  /** The cloud-shadow region (absent / null: none). */
  cloud?: CloudShadowTexels | null;
}

/**
 * `layout` with a `cloudSize²` cloud-shadow region added below it, else
 * beside it; unchanged (no region) when neither fits `maxSize`.
 */
export function withCloudRegion(
  layout: SurfaceLayout,
  cloudSize: number,
  maxSize: number,
): SurfaceLayout {
  if (cloudSize <= 0) return { ...layout, cloud: null };
  if (Math.max(layout.width, cloudSize) <= maxSize && layout.height + cloudSize <= maxSize) {
    return {
      ...layout,
      width: Math.max(layout.width, cloudSize),
      height: layout.height + cloudSize,
      cloud: { x: 0, y: layout.height, size: cloudSize },
    };
  }
  if (layout.width + cloudSize <= maxSize && Math.max(layout.height, cloudSize) <= maxSize) {
    return {
      ...layout,
      width: layout.width + cloudSize,
      height: Math.max(layout.height, cloudSize),
      cloud: { x: layout.width, y: 0, size: cloudSize },
    };
  }
  return { ...layout, cloud: null };
}

/**
 * The texture layout for a `(gridWidth+2) × (gridHeight+2)` buffer and an
 * ocean tile of `size` texels (0 for none): below the grid when that fits
 * `maxSize`, else beside it, else no ocean region.
 */
export function surfaceLayout(
  gridWidth: number,
  gridHeight: number,
  size: number,
  maxSize: number,
): SurfaceLayout {
  const w = gridWidth + 2;
  const h = gridHeight + 2;
  if (size <= 0) return { width: w, height: h, ocean: null };
  const stride = size + 2;
  const regionWidth = 3 * stride;
  if (Math.max(w, regionWidth) <= maxSize && h + stride <= maxSize) {
    return { width: Math.max(w, regionWidth), height: h + stride, ocean: { x: 0, y: h, stride } };
  }
  if (w + regionWidth <= maxSize && Math.max(h, stride) <= maxSize) {
    return { width: w + regionWidth, height: Math.max(h, stride), ocean: { x: w, y: 0, stride } };
  }
  return { width: w, height: h, ocean: null };
}

/**
 * One ocean plane (`plane` 0..2 of the kernel's packed tile) with its
 * one-texel wrap border: `(size+2)²` RG texels, padded `[p] = tile[(p−1) mod n]`.
 */
export function paddedOceanPlane(data: Float32Array, size: number, plane: number): Float32Array {
  const stride = size + 2;
  const out = new Float32Array(stride * stride * 2);
  const base = plane * size * size * 2;
  for (let py = 0; py < stride; py += 1) {
    const ty = (py - 1 + size) % size;
    for (let px = 0; px < stride; px += 1) {
      const tx = (px - 1 + size) % size;
      const from = base + (ty * size + tx) * 2;
      const to = (py * stride + px) * 2;
      out[to] = data[from]!;
      out[to + 1] = data[from + 1]!;
    }
  }
  return out;
}

/**
 * Rows `row0..row0+rows` of the grid region, RG interleaved: the classic
 * wave height (0 without a field) and the depth (see the module comment).
 */
export function surfaceGridRows(
  gridWidth: number,
  row0: number,
  rows: number,
  color: ArrayLike<number> | null,
  wave: ArrayLike<number> | null,
  depth: ArrayLike<number> | null,
): Float32Array {
  const stride = gridWidth + 2;
  const out = new Float32Array(stride * rows * 2);
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < stride; col += 1) {
      const index = (row0 + row) * stride + col;
      const to = (row * stride + col) * 2;
      out[to] = wave ? (wave[index] ?? 0) : 0;
      const slot = color ? (color[index] ?? 0) : 0;
      if (slot >= WATER_SLOT_FIRST && slot <= WATER_SLOT_LAST) {
        out[to + 1] = decodeWaterDepth(
          depth ? (depth[index] ?? WATER_DEPTH_UNKNOWN) : WATER_DEPTH_UNKNOWN,
          WATER_DEEP_M,
        );
      } else {
        out[to + 1] = 0;
      }
    }
  }
  return out;
}

/** The cloud-shadow map as the texture needs it (`size²` transmittances). */
export interface SurfaceCloud {
  size: number;
  data: Float32Array;
}

/** The ocean tile as the texture needs it. */
export interface SurfaceOcean {
  size: number;
  data: Float32Array;
}

/** Rows per upload strip (bounds the staging buffer). */
const STRIP_ROWS = 256;

/**
 * The `RG16F` water surface texture on the `uWave` unit (module comment).
 * `update` re-uploads only what changed (by identity) and returns whether a
 * usable texture is bound-ready.
 */
export class WaterSurfaceTexture {
  readonly texture: WebGLTexture;
  layout: SurfaceLayout | null = null;
  private readonly gl: WebGL2RenderingContext;
  private gridKey: readonly unknown[] = [];
  private oceanKey: SurfaceOcean | null = null;
  private cloudKey: SurfaceCloud | null = null;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    const texture = gl.createTexture();
    if (!texture) throw new Error('cannot create the water surface texture');
    this.texture = texture;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  update(
    grid: TerrainGrid,
    color: Uint8Array | null,
    wave: Float32Array | null,
    depth: Uint8Array | null,
    ocean: SurfaceOcean | null,
    maxSize: number,
    cloud: SurfaceCloud | null = null,
  ): boolean {
    const gl = this.gl;
    let layout = surfaceLayout(grid.width, grid.height, ocean?.size ?? 0, maxSize);
    if (cloud) layout = withCloudRegion(layout, cloud.size, maxSize);
    if (layout.width > maxSize || layout.height > maxSize) return false;
    const resized =
      !this.layout ||
      this.layout.width !== layout.width ||
      this.layout.height !== layout.height ||
      this.layout.ocean?.x !== layout.ocean?.x ||
      this.layout.ocean?.y !== layout.ocean?.y ||
      this.layout.ocean?.stride !== layout.ocean?.stride ||
      this.layout.cloud?.x !== layout.cloud?.x ||
      this.layout.cloud?.y !== layout.cloud?.y ||
      this.layout.cloud?.size !== layout.cloud?.size;
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    try {
      if (resized) {
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RG16F,
          layout.width,
          layout.height,
          0,
          gl.RG,
          gl.FLOAT,
          null,
        );
        this.layout = layout;
        this.gridKey = [];
        this.oceanKey = null;
        this.cloudKey = null;
      }
      const gridKey = [grid, color, wave, depth];
      if (gridKey.some((value, index) => value !== this.gridKey[index])) {
        const rows = grid.height + 2;
        for (let row0 = 0; row0 < rows; row0 += STRIP_ROWS) {
          const count = Math.min(STRIP_ROWS, rows - row0);
          const strip = surfaceGridRows(grid.width, row0, count, color, wave, depth);
          gl.texSubImage2D(
            gl.TEXTURE_2D,
            0,
            0,
            row0,
            grid.width + 2,
            count,
            gl.RG,
            gl.FLOAT,
            strip,
          );
        }
        this.gridKey = gridKey;
      }
      if (ocean && layout.ocean && ocean !== this.oceanKey) {
        const { x, y, stride } = layout.ocean;
        for (let plane = 0; plane < 3; plane += 1) {
          const padded = paddedOceanPlane(ocean.data, ocean.size, plane);
          gl.texSubImage2D(
            gl.TEXTURE_2D,
            0,
            x + plane * stride,
            y,
            stride,
            stride,
            gl.RG,
            gl.FLOAT,
            padded,
          );
        }
        this.oceanKey = ocean;
      }
      if (cloud && layout.cloud && cloud !== this.cloudKey) {
        const rg = new Float32Array(cloud.size * cloud.size * 2);
        for (let i = 0; i < cloud.size * cloud.size; i += 1) rg[i * 2] = cloud.data[i] ?? 1;
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          layout.cloud.x,
          layout.cloud.y,
          cloud.size,
          cloud.size,
          gl.RG,
          gl.FLOAT,
          rg,
        );
        this.cloudKey = cloud;
      }
    } catch {
      this.layout = null;
      gl.bindTexture(gl.TEXTURE_2D, null);
      return false;
    }
    gl.bindTexture(gl.TEXTURE_2D, null);
    return true;
  }

  /** Whether the uploaded tile matches `ocean` (the shader's `uOcean.w`). */
  hasOcean(ocean: SurfaceOcean | null): boolean {
    return ocean !== null && this.oceanKey === ocean && this.layout?.ocean != null;
  }

  /** Whether the uploaded cloud-shadow map is `cloud` (and has a region). */
  hasCloud(cloud: SurfaceCloud | null): boolean {
    return cloud !== null && this.cloudKey === cloud && this.layout?.cloud != null;
  }

  bind(unit: number): void {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
  }

  dispose(): void {
    this.gl.deleteTexture(this.texture);
    this.layout = null;
  }
}

/** Everything the terrain programs' water uniforms need for a frame. */
export interface WaterUniforms {
  surfaceBound: boolean;
  foam: number;
  extinction: readonly [number, number, number];
  ocean: OceanRegion | null;
  oceanOn: boolean;
  tileMetres: number;
  displace: boolean;
  maxHeight: number;
  /** The uploaded cloud-shadow region (Enhanced `volumetricClouds`), or null. */
  cloud: CloudShadowTexels | null;
}

/** Set the water uniforms on a terrain program (a no-op for locations the variant lacks). */
export function setWaterUniforms(
  gl: WebGL2RenderingContext,
  uniform: (name: string) => WebGLUniformLocation | null,
  values: WaterUniforms,
): void {
  gl.uniform4f(uniform('uWaterSurface'), values.surfaceBound ? 1 : 0, values.foam, 0, 0);
  gl.uniform4f(uniform('uWaterExtinction'), ...values.extinction, 0);
  gl.uniform4f(
    uniform('uOcean'),
    values.ocean?.x ?? 0,
    values.ocean?.y ?? 0,
    values.ocean?.stride ?? 3,
    values.oceanOn && values.ocean ? 1 : 0,
  );
  gl.uniform4f(
    uniform('uOceanParams'),
    1 / Math.max(values.tileMetres, 1),
    values.displace ? 1 : 0,
    values.maxHeight,
    0,
  );
}

/**
 * The reflection band's extra slack for FFT displacement (m): the tile's
 * largest height at both scales.
 */
export function oceanBandSlack(maxHeight: number): number {
  const h = Number.isFinite(maxHeight) ? Math.abs(maxHeight) : 0;
  return h * (1 + OCEAN_SECOND_SCALE * OCEAN_SECOND_WEIGHT);
}

/** The inputs of {@link prepareWaterSurface} (all plain renderer state). */
export interface WaterSurfaceInputs {
  features: FeatureFlags;
  grid: TerrainGrid | null;
  /** The frame's colour-map slots (null before the maps are ready). */
  color: Uint8Array | null;
  /** The classic wave heights when the waves are on. */
  wave: Float32Array | null;
  document: SceneDocument;
  maxTextureSize: number;
  tier: QualityTier;
  /** The FFT tile (`scene/oceanField.ts`), or null. */
  ocean: OceanTile | null;
  /** The volumetric clouds' shadow map for this frame, or null/absent. */
  cloudShadow?: SurfaceCloud | null;
}

/**
 * Upload what changed and return the frame's water uniforms, or null when
 * neither water flag is on (the classic wave texture then stays bound and
 * the variant has no water uniforms).
 */
export function prepareWaterSurface(
  texture: WaterSurfaceTexture,
  input: WaterSurfaceInputs,
): WaterUniforms | null {
  const { features, grid, document } = input;
  const cloud = input.cloudShadow ?? null;
  if (!features.waterShading && !features.fftWaves && !cloud) return null;
  const settings = document.settings;
  const ocean = features.fftWaves && settings.waves !== 0 ? input.ocean : null;
  const surfaceBound =
    grid !== null &&
    texture.update(
      grid,
      input.color,
      input.wave,
      waterDepthOf(grid),
      ocean,
      input.maxTextureSize,
      cloud,
    );
  const rgb = document.colours.slots[WATER_SLOT_FIRST]?.rgb ?? [40, 80, 110];
  const albedo: [number, number, number] = [
    srgbToLinear(rgb[0] / 255),
    srgbToLinear(rgb[1] / 255),
    srgbToLinear(rgb[2] / 255),
  ];
  const foam = Number(settings.water_foam);
  return {
    surfaceBound,
    foam: features.waterShading && Number.isFinite(foam) ? Math.min(1, Math.max(0, foam)) : 0,
    extinction: waterExtinction(albedo, Number(settings.water_clarity)),
    ocean: surfaceBound ? (texture.layout?.ocean ?? null) : null,
    oceanOn: surfaceBound && texture.hasOcean(ocean),
    tileMetres: ocean?.metres ?? 256,
    displace: input.tier !== 'low',
    maxHeight: ocean?.maxHeight ?? 0,
    cloud: surfaceBound && texture.hasCloud(cloud) ? (texture.layout?.cloud ?? null) : null,
  };
}
