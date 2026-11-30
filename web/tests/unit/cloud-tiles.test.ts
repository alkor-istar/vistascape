// @vitest-environment node
/**
 * The Enhanced tiled cloud layer (M11 decision 7).
 *
 * Three layers, matching the feature:
 *
 *  - tile enumeration: a 3 × 3 grid around the camera's patch, unique tiles,
 *    and a pattern index that wraps correctly at negative world coordinates;
 *  - the tiled builder/cache: no duplicate cells, a deterministic mesh, cells
 *    reused across small camera moves and rebuilt on a cell crossing;
 *  - the draw / shader rules: Enhanced `CLOUD_DETAIL` is depth-tested after the
 *    terrain, Classic keeps the painter order, and the radial edge fade exists
 *    only in the `CLOUD_DETAIL` compile (the Enhanced specular glint stays).
 */
import { describe, expect, it } from 'vitest';

import { cameraFrame, type CameraFrame, type Vec3 } from '@/render/camera';
import {
  CLOUD_PATCH,
  TiledCloudLayerCache,
  cloudCellAt,
  cloudDrawPass,
  cloudFadeRange,
  cloudTileAt,
  cloudTileSpan,
  cloudTiles,
  cloudLayer,
  mirrorCloudCell,
  tiledCloudLayer,
  wrapCloudCell,
  type CloudInputs,
} from '@/render/clouds';
import { CLOUD_FRAGMENT } from '@/render/shaders/atmosphere';

const SPACING = 30;
const CELL = 16 * SPACING;
const CAMERA: Vec3 = [-90000, -70000, 1500];

function pattern(): Uint8Array {
  const out = new Uint8Array(CLOUD_PATCH * CLOUD_PATCH);
  for (let i = 0; i < out.length; i += 1) out[i] = (Math.sin(i * 0.013) * 127 + 128) | 0;
  return out;
}

function table(): Uint8Array {
  const out = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i += 1) out.set([255, 255, 255, i], i * 4);
  return out;
}

const PATTERN = pattern();
const TABLE = table();

function frameAt(camera: Vec3, deg = 0, pitch = 0.2): CameraFrame {
  const r = (deg * Math.PI) / 180;
  return cameraFrame(camera, [
    camera[0] + Math.sin(r) * 1000,
    camera[1] + Math.cos(r) * 1000,
    camera[2] + pitch * 1000,
  ]);
}

function inputs(
  camera: Vec3 = CAMERA,
  detail = 0,
  spacingX = SPACING,
  spacingY = SPACING,
): CloudInputs {
  return {
    camera,
    frame: frameAt(camera),
    factor: 1,
    minElevation: 0,
    maxElevation: 1000,
    altitude: 4000,
    detail,
    detailScale: 11,
    polygonSize: 1,
    spacingX,
    spacingY,
    pattern: PATTERN,
    table: TABLE,
    hazeDensity: 30,
    hazeColour: [200, 200, 200],
    sunDir: [0, 0, 1],
    aerialPerspective: false,
    imageSize: [320, 240],
    light: { sun: [1, 1, 1], ambient: [0.2, 0.2, 0.2], gain: 1 },
    reference: 200,
  };
}

/** The global `(x, y)` cell of every detail-0 cell in the mesh. */
function cells(mesh: { positions: Float32Array; triangles: number }): string[] {
  const out: string[] = [];
  for (let v = 0; v < mesh.triangles * 3; v += 6) {
    const x = Math.round(mesh.positions[v * 3]! / CELL + 120);
    const y = Math.round(mesh.positions[v * 3 + 1]! / CELL + 120);
    out.push(`${x},${y}`);
  }
  return out;
}

describe('tile enumeration', () => {
  it('is a unique 3 × 3 grid with the camera patch in the middle', () => {
    const tiles = cloudTiles(CAMERA, SPACING, SPACING);
    expect(tiles).toHaveLength(9);
    expect(new Set(tiles.map((tile) => `${tile.x},${tile.y}`)).size).toBe(9);
    const centre = cloudTileAt(CAMERA, SPACING, SPACING);
    expect(tiles[4]).toEqual(centre);
    expect(Math.floor(cloudCellAt(CAMERA[0], SPACING) / CLOUD_PATCH)).toBe(centre.x);
    expect(Math.floor(cloudCellAt(CAMERA[1], SPACING) / CLOUD_PATCH)).toBe(centre.y);
  });

  it('is deterministic and supports a smaller radius', () => {
    expect(cloudTiles(CAMERA, SPACING, SPACING)).toEqual(cloudTiles(CAMERA, SPACING, SPACING));
    expect(cloudTiles(CAMERA, SPACING, SPACING, 0)).toEqual([
      cloudTileAt(CAMERA, SPACING, SPACING),
    ]);
  });

  it('wraps the pattern at negative world cells', () => {
    expect(wrapCloudCell(0)).toBe(0);
    expect(wrapCloudCell(255)).toBe(255);
    expect(wrapCloudCell(256)).toBe(0);
    expect(wrapCloudCell(-1)).toBe(255);
    expect(wrapCloudCell(-256)).toBe(0);
    expect(wrapCloudCell(-257)).toBe(255);
    for (let cell = -1024; cell <= 1024; cell += 17) {
      const wrapped = wrapCloudCell(cell);
      expect(wrapped).toBeGreaterThanOrEqual(0);
      expect(wrapped).toBeLessThan(CLOUD_PATCH);
    }
  });

  it('mirror-repeats without a density step at every tile seam', () => {
    for (let tile = -4; tile <= 4; tile += 1) {
      const seam = tile * CLOUD_PATCH;
      expect(mirrorCloudCell(seam)).toBe(mirrorCloudCell(seam - 1));
    }
    for (let cell = -1024; cell <= 1024; cell += 13) {
      const mirrored = mirrorCloudCell(cell);
      expect(mirrored).toBeGreaterThanOrEqual(0);
      expect(mirrored).toBeLessThan(CLOUD_PATCH);
    }
  });

  it('fades out before the nearest tile edge', () => {
    const [start, end] = cloudFadeRange(SPACING, SPACING);
    const [spanX, spanY] = cloudTileSpan(SPACING, SPACING);
    expect(start).toBeGreaterThan(0);
    expect(start).toBeLessThan(end);
    expect(end).toBeLessThan(Math.min(spanX, spanY));
    // Anisotropic spacing uses the smaller span for the radial guarantee.
    expect(cloudFadeRange(SPACING, SPACING / 2)[1]).toBeLessThan(end);
  });
});

describe('tiled cloud layer', () => {
  it('builds deterministic, finite cells with no duplicates', () => {
    const mesh = tiledCloudLayer(inputs());
    expect(mesh.triangles).toBeGreaterThan(0);
    const keys = cells(mesh);
    expect(keys.length).toBeGreaterThan(0);
    // Detail 0 emits six vertices (two triangles) per cell.
    expect(mesh.triangles).toBe(keys.length * 2);
    expect(new Set(keys).size).toBe(keys.length);
    expect(mesh.positions.every((value) => Number.isFinite(value))).toBe(true);
    expect(Array.from(mesh.alphas).every((alpha) => alpha >= 0 && alpha <= 1)).toBe(true);

    const again = tiledCloudLayer(inputs());
    expect(again.positions).toEqual(mesh.positions);
    expect(again.colours).toEqual(mesh.colours);
    expect(again.alphas).toEqual(mesh.alphas);
  });

  it('covers the camera on both sides, including negative coordinates', () => {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    // A single heading only sees the half of the layer in front of it; four
    // orthogonal views show the tiled patch surrounds the camera.
    for (const deg of [0, 90, 180, 270]) {
      const mesh = tiledCloudLayer({ ...inputs(), frame: frameAt(CAMERA, deg) });
      for (let v = 0; v < mesh.triangles * 3; v += 1) {
        minX = Math.min(minX, mesh.positions[v * 3]!);
        maxX = Math.max(maxX, mesh.positions[v * 3]!);
        minY = Math.min(minY, mesh.positions[v * 3 + 1]!);
        maxY = Math.max(maxY, mesh.positions[v * 3 + 1]!);
      }
    }
    expect(minX).toBeLessThan(CAMERA[0]);
    expect(maxX).toBeGreaterThan(CAMERA[0]);
    expect(minY).toBeLessThan(CAMERA[1]);
    expect(maxY).toBeGreaterThan(CAMERA[1]);
  });

  it('reuses cells across small camera moves and rebuilds on a cell crossing', () => {
    const cache = new TiledCloudLayerCache();
    const first = cache.build(inputs());
    expect(first.triangles).toBeGreaterThan(0);
    expect(cache.lastBuiltCells).toBeGreaterThan(0);

    // Less than one cell in every axis (and inside the same quantisation
    // bucket): the geometry key is unchanged.
    const near = [CAMERA[0] + 100, CAMERA[1] + 100, CAMERA[2] + 20] as Vec3;
    const second = cache.build(inputs(near));
    expect(second.triangles).toBeGreaterThan(0);
    expect(cache.lastBuiltCells).toBe(0);
    expect(new Set(cells(second)).size).toBe(cells(second).length);

    // Exactly one cell: the key changes, so the geometry is rebuilt.
    const across = [CAMERA[0] + CELL, CAMERA[1], CAMERA[2]] as Vec3;
    cache.build(inputs(across));
    expect(cache.lastBuiltCells).toBeGreaterThan(0);
  });

  it('keeps the classic single patch unchanged', () => {
    const classic = cloudLayer(inputs());
    expect(classic.triangles).toBeGreaterThan(0);
    expect(classic.triangles).toBeLessThan(tiledCloudLayer(inputs()).triangles);
  });
});

describe('cloud draw pass', () => {
  it('depth-tests Enhanced CLOUD_DETAIL after the terrain', () => {
    expect(cloudDrawPass('enhanced', true, true)).toBe('depth-tested');
    expect(cloudDrawPass('enhanced', true, false)).toBe('depth-tested');
  });

  it('keeps Classic and flag-off in painter order', () => {
    expect(cloudDrawPass('classic', true, true)).toBe('before-terrain');
    expect(cloudDrawPass('classic', true, false)).toBe('after-terrain');
    expect(cloudDrawPass('enhanced', false, true)).toBe('before-terrain');
    expect(cloudDrawPass('enhanced', false, false)).toBe('after-terrain');
  });
});

/** A minimal `#if NAME` / `#if !NAME` / `#else` / `#endif` preprocessor. */
function preprocess(source: string, defines: Record<string, number>): string {
  const frames: Array<{ parent: boolean; taken: boolean }> = [];
  let active = true;
  const out: string[] = [];
  for (const line of source.split('\n')) {
    const match = /^\s*#\s*(if|else|endif)\b\s*(.*)$/.exec(line);
    if (!match) {
      if (active) out.push(line);
      continue;
    }
    const kind = match[1];
    const expression = (match[2] ?? '').trim();
    if (kind === 'if') {
      const negate = expression.startsWith('!');
      const name = (negate ? expression.slice(1) : expression).trim();
      const value = (defines[name] ?? 0) !== 0;
      const condition = negate ? !value : value;
      frames.push({ parent: active, taken: condition });
      active = active && condition;
    } else if (kind === 'else') {
      const frame = frames[frames.length - 1]!;
      const condition = !frame.taken;
      frame.taken = true;
      active = frame.parent && condition;
    } else {
      const frame = frames.pop()!;
      active = frame.parent;
    }
  }
  return out.join('\n');
}

describe('cloud edge fade shader', () => {
  it('guards the fade and its uniform with #if CLOUD_DETAIL', () => {
    expect(CLOUD_FRAGMENT).toContain('#if CLOUD_DETAIL');
    expect(CLOUD_FRAGMENT).toContain('uniform vec2 uCloudFade;');
    expect(CLOUD_FRAGMENT).toContain('smoothstep(uCloudFade.x, uCloudFade.y');
    expect(CLOUD_FRAGMENT).toContain('fragColor.a *= cloudEdgeFade(vWorld);');
  });

  it('compiles the fade only for the CLOUD_DETAIL Enhanced variant', () => {
    const off = preprocess(CLOUD_FRAGMENT, {
      CLASSIC: 0,
      CLOUD_DETAIL: 0,
      TONE_MAPPING: 0,
    });
    expect(off).not.toContain('uCloudFade');
    expect(off).not.toContain('cloudEdgeFade');
    // The Enhanced glint is independent of the fade.
    expect(off).toContain('cloudSpecular(vWorld)');

    const on = preprocess(CLOUD_FRAGMENT, {
      CLASSIC: 0,
      CLOUD_DETAIL: 1,
      TONE_MAPPING: 0,
    });
    expect(on).toContain('uniform vec2 uCloudFade;');
    expect(on).toContain('fragColor.a *= cloudEdgeFade(vWorld);');
    expect(on).toContain('cloudSpecular(vWorld)');
  });

  it('never reaches the Classic compile, even with the flag forced on', () => {
    const classic = preprocess(CLOUD_FRAGMENT, {
      CLASSIC: 1,
      CLOUD_DETAIL: 1,
      TONE_MAPPING: 0,
    });
    expect(classic).not.toContain('uCloudFade');
    expect(classic).not.toContain('cloudEdgeFade');
    expect(classic).not.toContain('cloudSpecular');
    expect(classic).toContain('fragColor = vec4(vColour, vAlpha);');
  });
});
