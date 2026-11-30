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
  cloudDomeZ,
  cloudDrawPass,
  cloudFadeRange,
  cloudTileAt,
  cloudTileSpan,
  cloudTiles,
  cloudLayer,
  mirrorCloudCell,
  mirrorHashOffset,
  tiledCloudLayer,
  wrapCloudCell,
  type CloudInputs,
} from '@/render/clouds';
import { evaluate, hazeH, hazeWeight } from '@/render/atmosphere';
import type { AerialInputs } from '@/render/aerial';
import type { Rgb } from '@/render/lighting';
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

  it('mirror-repeats without a density step or a duplicated seam row', () => {
    // Neighbouring corners always differ by exactly one pattern texel: the
    // seam texel (255, and 0 on the other side) is visited once, so no tile
    // edge has two identical corner rows (a flat 480 m band).
    for (let cell = -2048; cell <= 2048; cell += 1) {
      expect(Math.abs(mirrorCloudCell(cell + 1) - mirrorCloudCell(cell))).toBe(1);
      const mirrored = mirrorCloudCell(cell);
      expect(mirrored).toBeGreaterThanOrEqual(0);
      expect(mirrored).toBeLessThan(CLOUD_PATCH);
    }
    // The home patch is the identity and the period is consistent.
    expect(mirrorCloudCell(0)).toBe(0);
    expect(mirrorCloudCell(255)).toBe(255);
    expect(mirrorCloudCell(256)).toBe(254);
    expect(mirrorCloudCell(510)).toBe(0);
    expect(mirrorCloudCell(-1)).toBe(1);
    for (let cell = -600; cell <= 600; cell += 7) {
      expect(mirrorCloudCell(cell + 510)).toBe(mirrorCloudCell(cell));
    }
  });

  it('varies the noise hash per mirror copy but keeps the home copy classic', () => {
    for (let x = 0; x < 510; x += 51) {
      for (let y = 0; y < 510; y += 51) expect(mirrorHashOffset(x, y)).toBe(0);
    }
    const offsets = new Set<number>();
    for (let cx = -3; cx <= 3; cx += 1) {
      for (let cy = -3; cy <= 3; cy += 1) offsets.add(mirrorHashOffset(cx * 510, cy * 510));
    }
    expect(offsets.size).toBeGreaterThan(4);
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
    // bucket): the cached leaves are kept. The cull follows the real camera,
    // so only the few cells that newly enter the view are built.
    const culled = cache.lastCullCells;
    const near = [CAMERA[0] + 100, CAMERA[1] + 100, CAMERA[2] + 20] as Vec3;
    const second = cache.build(inputs(near));
    expect(second.triangles).toBeGreaterThan(0);
    expect(cache.lastBuiltCells).toBeLessThan(culled * 0.1);
    expect(new Set(cells(second)).size).toBe(cells(second).length);
    // A pure turn builds nothing new beyond the newly visible cells either.
    const again = cache.build(inputs(near));
    expect(again.triangles).toBe(second.triangles);
    expect(cache.lastBuiltCells).toBe(0);

    // Exactly one cell: the key changes, so the geometry is rebuilt.
    const across = [CAMERA[0] + CELL, CAMERA[1], CAMERA[2]] as Vec3;
    cache.build(inputs(across));
    expect(cache.lastBuiltCells).toBeGreaterThan(0);
  });

  it('does not quantise the geometry: a 2 m move across a cell boundary is continuous', () => {
    // The boundary the old snapped camera stepped at.
    const edge = Math.ceil(CAMERA[0] / CELL) * CELL;
    const before = [edge - 1, CAMERA[1], CAMERA[2]] as Vec3;
    const after = [edge + 1, CAMERA[1], CAMERA[2]] as Vec3;
    const cache = new TiledCloudLayerCache();
    const a = cache.build(inputs(before));
    const first = new Map<string, [number, number, number]>();
    for (let v = 0; v < a.triangles * 3; v += 1) {
      first.set(`${a.positions[v * 3]},${a.positions[v * 3 + 1]}`, [
        a.positions[v * 3 + 2]!,
        a.colours[v * 3]!,
        a.alphas[v]!,
      ]);
    }
    const b = cache.build(inputs(after));
    let compared = 0;
    let worstZ = 0;
    let worstColour = 0;
    for (let v = 0; v < b.triangles * 3; v += 1) {
      const match = first.get(`${b.positions[v * 3]},${b.positions[v * 3 + 1]}`);
      if (!match) continue;
      compared += 1;
      worstZ = Math.max(worstZ, Math.abs(b.positions[v * 3 + 2]! - match[0]));
      worstColour = Math.max(worstColour, Math.abs(b.colours[v * 3]! - match[1]));
    }
    expect(compared).toBeGreaterThan(1000);
    // The dome sag moves by well under a metre for a 2 m camera move (the
    // quantised camera stepped up to 48 m); colours move by about one level.
    expect(worstZ).toBeLessThanOrEqual(1);
    expect(worstColour).toBeLessThanOrEqual(2 / 255 + 1e-6);
  });

  it('culls with the real camera: the cell right overhead is kept', () => {
    // 50 m under a 3000 m deck, near the far corner of cell (120, 120).
    const camera: Vec3 = [470, 470, 2950];
    const overhead: CloudInputs = {
      ...inputs(camera),
      altitude: 3000,
      frame: cameraFrame(camera, [472, 471, 5000]),
    };
    const mesh = tiledCloudLayer(overhead);
    expect(cells(mesh)).toContain('120,120');
  });

  it('shades with the real camera exactly as the evaluator does', () => {
    for (const aerialPerspective of [false, true]) {
      const camera: Vec3 = [-89700, -70000, 1500];
      const base: CloudInputs = {
        ...inputs(camera),
        aerialPerspective,
        sunDir: [0.3, 0.2, 0.93],
        light: { sun: [200, 190, 180], ambient: [60, 70, 80], gain: 128 },
      };
      const mesh = tiledCloudLayer(base);
      // Vertex 0 of a detail-0 cell is its (i, j) corner.
      const x = mesh.positions[0]!;
      const y = mesh.positions[1]!;
      const z = mesh.positions[2]!;
      const gx = Math.round(x / CELL) + 120;
      const gy = Math.round(y / CELL) + 120;
      const density = PATTERN[mirrorCloudCell(gx) + mirrorCloudCell(gy) * CLOUD_PATCH]!;
      const rgb: Rgb = [TABLE[density * 4]!, TABLE[density * 4 + 1]!, TABLE[density * 4 + 2]!];
      const aerial: AerialInputs | undefined = aerialPerspective
        ? {
            camera,
            point: [x, y, z],
            density: base.hazeDensity,
            hazeColour: base.hazeColour,
            sunDir: base.sunDir,
            sun: base.light.sun,
            ambient: base.light.ambient,
            baseAltitude: base.minElevation,
          }
        : undefined;
      const h = hazeH(camera, [x, y, base.maxElevation], base.minElevation, base.hazeDensity);
      const expected = evaluate(
        rgb,
        base.reference,
        0,
        0,
        hazeWeight(base.hazeDensity, h),
        base.hazeColour,
        base.light,
        aerial,
      );
      expect(z).toBe(cloudDomeZ(x, y, camera, base.altitude, base.minElevation, SPACING));
      for (let c = 0; c < 3; c += 1) {
        expect(Math.abs(mesh.colours[c]! * 255 - expected[c]!)).toBeLessThanOrEqual(1.01);
      }
      expect(mesh.alphas[0]).toBeCloseTo(density / 255, 6);
    }
  });

  it('aerial perspective changes the tiled colours (it is no longer ignored)', () => {
    const flat = tiledCloudLayer(inputs());
    const aerial = tiledCloudLayer({
      ...inputs(),
      aerialPerspective: true,
      light: { sun: [200, 200, 200], ambient: [60, 60, 60], gain: 128 },
    });
    const plain = tiledCloudLayer({
      ...inputs(),
      light: { sun: [200, 200, 200], ambient: [60, 60, 60], gain: 128 },
    });
    expect(flat.triangles).toBe(aerial.triangles);
    expect(aerial.colours).not.toEqual(plain.colours);
  });

  it('reuses its output buffers between frames', () => {
    const cache = new TiledCloudLayerCache();
    const a = cache.build(inputs());
    const b = cache.build({ ...inputs(), frame: frameAt(CAMERA, 20) });
    expect(b.positions.buffer).toBe(a.positions.buffer);
    expect(b.colours.buffer).toBe(a.colours.buffer);
    expect(b.alphas.buffer).toBe(a.alphas.buffer);
    // A view of exactly the written vertices, not the whole buffer.
    expect(b.positions.length).toBe(b.triangles * 9);
  });

  it('draws the cells near-to-far', () => {
    const mesh = tiledCloudLayer(inputs());
    let previous = -1;
    let inversions = 0;
    for (let v = 0; v < mesh.triangles * 3; v += 6) {
      const dx = mesh.positions[v * 3]! - CAMERA[0];
      const dy = mesh.positions[v * 3 + 1]! - CAMERA[1];
      const distance = Math.hypot(dx, dy);
      // The sort key is the cell centre, so allow one cell of slack.
      if (distance + 2 * CELL < previous) inversions += 1;
      previous = Math.max(previous, distance);
    }
    expect(inversions).toBe(0);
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
