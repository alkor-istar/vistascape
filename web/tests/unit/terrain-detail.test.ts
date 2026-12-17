/**
 * M8 step 4: the Detail knobs (docs/architecture.md rules 5–7).
 *
 * Three things are pinned here: the subdivision table the five level presets
 * produce, the fine mesh's index geometry, and the surface-detail noise —
 * the last one against values from the algorithm specification (its
 * `roughness_table`, `position_hash`, `rand_s8`, `midpoint_z_noise` and
 * `horizontal_jitter`), so the GLSL mirror in `detail.ts` cannot drift from
 * the prototype.
 */
import { describe, expect, it } from 'vitest';

import { textureDetail, texturePresets } from '@/scene/derived';
import {
  detailSubdivision,
  fineLevel,
  midpointOffset,
  positionHash,
  randS8,
  roughnessTable,
  type DetailSettings,
} from '@/render/detail';
import {
  CHUNK_QUADS,
  FINE_SAMPLES,
  buildFineIndices,
  buildFineVertices,
  type FineStep,
} from '@/render/terrainMesh';
import { PER_FRAME_FIELDS, PER_FRAME_GLSL } from '@/render/gpu/uniforms';
import { TERRAIN_COLOR_FRAGMENT, TERRAIN_VERTEX } from '@/render/shaders/terrain';

/** The level table's FrTextureSize / FrTextureDepth (textures.md rule 6). */
const LEVELS: readonly (readonly [number, number])[] = [0, 1, 2, 3, 4].map((level) =>
  textureDetail(level),
);

const settings = (size: number, depth: number): DetailSettings => ({
  fractal_texture_size: size,
  fractal_texture_depth: depth,
});

/** A 1.9 km chunk whose near face is `distance` metres from the camera. */
function chunkAt(distance: number) {
  return {
    min: [distance, 0, 0] as [number, number, number],
    max: [distance + 1920, 1920, 500] as [number, number, number],
  };
}

const CAMERA: [number, number, number] = [0, 0, 0];
const SPACING: [number, number] = [30, 30];
const MAXDIM = 800;
const FOCAL = 2;

function subdivision(level: number, distance: number): FineStep {
  const [size, depth] = LEVELS[level]!;
  return detailSubdivision(
    settings(size, depth),
    CAMERA,
    chunkAt(distance),
    SPACING,
    MAXDIM,
    FOCAL,
  );
}

describe('detail subdivision', () => {
  it('follows the level presets: Off 1, Medium 2, High/Ultra 4 in the near field', () => {
    // 1.5 km: cellPx = √(30·30·800·2 / (4·1500)) ≈ 15.5 px.
    expect([0, 1, 2, 3, 4].map((level) => subdivision(level, 1500))).toEqual([1, 4, 4, 4, 4]);
    // 6 km: cellPx ≈ 7.7 px — Medium is 2, High/Ultra fall back to 2 as well.
    expect([0, 1, 2, 3, 4].map((level) => subdivision(level, 6000))).toEqual([1, 2, 2, 2, 2]);
  });

  it('is 1 everywhere at Level Off, whose depth cap is 0', () => {
    for (const distance of [1, 100, 1000, 100000]) {
      expect(subdivision(0, distance)).toBe(1);
    }
    // The depth cap binds even with a tiny area floor (Off's size overridden).
    expect(detailSubdivision(settings(3, 0), CAMERA, chunkAt(100), SPACING, MAXDIM, FOCAL)).toBe(1);
    expect(detailSubdivision(settings(3, 1), CAMERA, chunkAt(100), SPACING, MAXDIM, FOCAL)).toBe(2);
    expect(detailSubdivision(settings(3, 12), CAMERA, chunkAt(100), SPACING, MAXDIM, FOCAL)).toBe(
      4,
    );
  });

  it('grows with the image size and the lens, and shrinks with distance', () => {
    const medium = settings(15, 6);
    const near = detailSubdivision(medium, CAMERA, chunkAt(2000), SPACING, 800, 2);
    const far = detailSubdivision(medium, CAMERA, chunkAt(8000), SPACING, 800, 2);
    const bigger = detailSubdivision(medium, CAMERA, chunkAt(2000), SPACING, 1600, 2);
    expect(far).toBeLessThanOrEqual(near);
    expect(bigger).toBeGreaterThanOrEqual(near);
  });

  it('keeps the level table and the presets in step', () => {
    // texturePresets (parameters.md) is the A/B pair; the size/depth pair is
    // what drives the geometry, and both come from the same level line.
    expect(LEVELS).toEqual([
      [32000, 0],
      [20, 4],
      [15, 6],
      [10, 8],
      [7, 8],
    ]);
    expect(texturePresets(0)).toEqual([5, 4]);
    expect(texturePresets(4)).toEqual([8, 7]);
  });
});

describe('fine mesh', () => {
  it('is four samples per grid cell plus the skirts', () => {
    expect(FINE_SAMPLES).toBe(CHUNK_QUADS * 4 + 1);
    const vertices = buildFineVertices();
    expect(vertices.length).toBe((FINE_SAMPLES * FINE_SAMPLES + 4 * FINE_SAMPLES) * 3);
    // Local coordinates are in grid units: 0, 0.25 … 64.
    expect([...vertices.slice(0, 3)]).toEqual([0, 0, 0]);
    const lastTop = (FINE_SAMPLES * FINE_SAMPLES - 1) * 3;
    expect([...vertices.slice(lastTop, lastTop + 3)]).toEqual([64, 64, 0]);
    // The skirt strips start after the grid and are flagged 1.
    const skirt = FINE_SAMPLES * FINE_SAMPLES * 3;
    expect(vertices[skirt + 2]).toBe(1);
  });

  it('indexes CHUNK_QUADS·S quads per side on the c0–c3 diagonal', () => {
    for (const step of [1, 2, 4] as const) {
      const indices = buildFineIndices(step);
      const quads = CHUNK_QUADS * step;
      expect(indices).toBeInstanceOf(Uint32Array);
      expect(indices.length).toBe(quads * quads * 6);
      // 257² vertices overflow a Uint16 index.
      let max = 0;
      for (const index of indices) if (index > max) max = index;
      expect(max).toBe(FINE_SAMPLES * FINE_SAMPLES - 1);
      const stride = 4 / step;
      // The first quad: (c0,c1,c3) then (c3,c2,c0), c0 = (0,0).
      expect([...indices.slice(0, 6)]).toEqual([
        0,
        stride,
        stride * FINE_SAMPLES + stride,
        stride * FINE_SAMPLES + stride,
        stride * FINE_SAMPLES,
        0,
      ]);
      // Every quad's two triangles share the c0–c3 diagonal.
      for (let q = 0; q < quads * quads; q += 1) {
        const base = q * 6;
        expect(indices[base + 2]).toBe(indices[base + 3]);
        expect(indices[base]).toBe(indices[base + 5]);
      }
    }
  });

  it('marks grid corners level 0, cell midpoints 1 and quarter points 2', () => {
    expect([0, 4, 8, 256].map(fineLevel)).toEqual([0, 0, 0, 0]);
    expect([2, 6, 254].map(fineLevel)).toEqual([1, 1, 1]);
    expect([1, 3, 255].map(fineLevel)).toEqual([2, 2, 2]);
  });
});

describe('surface-detail noise', () => {
  it('builds the roughness table with C truncation toward zero', () => {
    expect(roughnessTable(100, 50)).toEqual([100, 93, 86, 79, 72, 65, 58, 50]);
    // the algorithm specification: roughness_table(0, 300) and (300, 0).
    expect(roughnessTable(0, 300)).toEqual([0, 42, 85, 128, 171, 214, 257, 300]);
    expect(roughnessTable(300, 0)).toEqual([300, 258, 215, 172, 129, 86, 43, 0]);
  });

  it('matches the prototype hash and LCG', () => {
    // the algorithm specification: position_hash / rand_s8.
    expect(positionHash(0, 0)).toBe(2080620088);
    expect(randS8(positionHash(0, 0))).toBe(93);
    expect(positionHash(1, 0)).toBe(4135054083);
    expect(randS8(4135054083)).toBe(124);
    expect(positionHash(255, 128)).toBe(2654138775);
    expect(randS8(2654138775)).toBe(-105);
  });

  it('matches the prototype midpoint z kick and horizontal jitter', () => {
    const table = roughnessTable(100, 50);
    // (fineCol, fineRow, level, dz, dx) for a 30 m grid, from
    // the algorithm specification's midpoint_z_noise / horizontal_jitter seeded
    // with the split quad's corner and using the level's parent depth (level 1
    // → depth 0, edge 30; level 2 → depth 1, edge 15), the jitter's `ftol`
    // done in float32 (Math.fround) as the expected C does.
    const cases: readonly (readonly [number, number, number, number, number])[] = [
      [1, 0, 1, 1.116, 2.8],
      [2, 2, 1, 1.116, 2.8],
      [3, 1, 1, 1.116, 2.8],
      [5, 7, 1, -0.408, -2.6],
      [255, 128, 1, 0.804, -4.04],
      [100, 37, 1, -1.224, -3.12],
      [1, 0, 2, 0.51894, 1.4],
      [2, 2, 2, 0.40176, -1.3],
      [7, 3, 2, 0.36828, -1.74],
    ];
    for (const [col, row, level, dz, dx] of cases) {
      const offset = midpointOffset(col, row, level, 30, table);
      expect(offset.dz).toBeCloseTo(dz, 5);
      expect(offset.dx).toBeCloseTo(dx, 5);
    }
    // A grid corner gets nothing.
    expect(midpointOffset(4, 8, 0, 30, table)).toEqual({ dz: 0, dx: 0, dy: 0 });
    // Every midpoint of one cell shares the split quad's corner seed, so the
    // whole cell moves together (rule 5).
    expect(midpointOffset(1, 0, 1, 30, table)).toEqual(midpointOffset(3, 2, 1, 30, table));
    expect(midpointOffset(5, 7, 1, 30, table).dz).not.toBe(midpointOffset(1, 0, 1, 30, table).dz);
    // One scalar per midpoint shifts x and y alike.
    const jittered = midpointOffset(5, 7, 1, 30, table);
    expect(jittered.dy).toBe(jittered.dx);
    // The first split of a 30 m cell jitters by ±edge/6 = ±5 m (rule 5).
    expect(Math.abs(jittered.dx)).toBeLessThanOrEqual(30 / 6);
  });

  it('scales the z kick with the roughness table', () => {
    const flat = roughnessTable(0, 0);
    const rough = roughnessTable(300, 300);
    expect(midpointOffset(1, 0, 1, 30, flat).dz).toBe(0);
    // T[0] is 100 at the defaults and 300 at maximum roughness.
    expect(Math.abs(midpointOffset(1, 0, 1, 30, rough).dz)).toBeCloseTo(
      Math.abs(midpointOffset(1, 0, 1, 30, roughnessTable(100, 50)).dz) * 3,
      6,
    );
  });
});

describe('quality uniforms', () => {
  it('declares the two new per-frame fields in the block and in the GLSL', () => {
    const names = PER_FRAME_FIELDS.map((field) => field.name);
    expect(names).toContain('uQuality');
    expect(names).toContain('uDetail');
    for (const name of names) expect(PER_FRAME_GLSL).toContain(name);
    // The block's GLSL declares exactly the fields, in order.
    const declared = [...PER_FRAME_GLSL.matchAll(/vec4 (\w+);/g)].map((match) => match[1]);
    expect(declared).toEqual(names.filter((name) => name !== 'uViewProj'));
  });

  it('wires Blend, Gouraud and HorizontalDeformation through the shaders', () => {
    // uQuality = (gouraud, blend, horizontalDeformation, detail on).
    expect(TERRAIN_VERTEX).toContain('uQuality.z > 0.5');
    expect(TERRAIN_VERTEX).toContain('uQuality.w > 0.5');
    expect(TERRAIN_VERTEX).toContain('uDetail[parent]');
    expect(TERRAIN_VERTEX).toContain('uniform float uSubdiv;');
    // The colour stage reads the two colour switches and the subdivision:
    // Gouraud interpolates the corner colour, Blend averages it with the slot
    // colour (rule 9), and neither applies at the coarse mesh's default.
    expect(TERRAIN_COLOR_FRAGMENT).toContain('uQuality.x > 0.5');
    expect(TERRAIN_COLOR_FRAGMENT).toContain('uQuality.y > 0.5');
    expect(TERRAIN_COLOR_FRAGMENT).toContain('(cornerMaterial + slotColour) * 0.5');
    // The ground-texture mip is per cell (before the subdivider): a
    // finer mesh must not pick a coarser map. The texel replaces the material
    // before lighting (the under-tree probe), it does not tint the lit colour.
    expect(TERRAIN_COLOR_FRAGMENT).not.toContain('subdivFactor');
    expect(TERRAIN_COLOR_FRAGMENT).toContain(
      'float ratio = uTextureParams.x * uTextureParams.z * uTextureParams.y / (4.0 * dist);',
    );
    // The level's scale is the constant double 5.0, applied after the two
    // sqrts and before truncation — not a fitted
    // constant inside the root (5⁴ = 625 is the same law).
    expect(TERRAIN_COLOR_FRAGMENT).toContain(
      'int level = 7 - clamp(int(5.0 * sqrt(sqrt(max(ratio, 0.0)))), 0, 7);',
    );
    expect(TERRAIN_COLOR_FRAGMENT).toContain(
      'vec4 texel = sampleTextureClass(int(entry.g), uv, float(level));',
    );
    expect(TERRAIN_COLOR_FRAGMENT).toContain(
      'material = blendTranslucentTexel(texel.rgb, texel.a, material, true);',
    );
    expect(TERRAIN_COLOR_FRAGMENT).not.toContain('v *= sampleTextureClass');
    expect(TERRAIN_COLOR_FRAGMENT).toContain('in vec3 vNormal;');
  });
});

describe('leaf colour re-pick (coloring.md rule 4)', () => {
  it('re-picks only on the fine mesh, from the displaced geometry', () => {
    // The gate: the coarse mesh keeps the cell's slot and cliff angle, so the
    // earlier sweeps' shading is untouched. The adaptive detail mesh (MESH) is
    // all leaves, so it always takes the fine path.
    expect(TERRAIN_COLOR_FRAGMENT).toContain('bool fineLeaf = true;');
    expect(TERRAIN_COLOR_FRAGMENT).toContain('fineLeaf = uSubdiv > 1.5;');
    // `#if !MESH`, not `#ifndef MESH`: the flag is always defined (`0`/`1`), so
    // `#ifndef` is false in both variants and the coarse gate would vanish
    // (see `render/gpu/program.ts` — that is how the preview went blank).
    expect(TERRAIN_COLOR_FRAGMENT).toContain('#if !MESH');
    expect(TERRAIN_COLOR_FRAGMENT).toContain('} else if (fineLeaf) {');
    // The leaf slope is the rasterized facet's, not the cell corners'.
    expect(TERRAIN_COLOR_FRAGMENT).toContain('normalize(cross(dFdx(vWorld), dFdy(vWorld)))');
    // The re-pick tests the facet normal; only Enhanced SMOOTH_TERRAIN swaps in
    // the smooth surface's normal.
    expect(TERRAIN_COLOR_FRAGMENT).toContain('vec3 pickNormal = leafNormal;\n#if SMOOTH_TERRAIN\n');
    expect(TERRAIN_COLOR_FRAGMENT).toContain(
      'float leafAngle = floor(degrees(acos(clamp(abs(pickNormal.z), 0.0, 1.0))));',
    );
    // The zone picker runs at the displaced elevation, in the kernel's order:
    // snow first, then under-tree, then bare (coloring.rs zone_slot).
    // The elevation is the displaced one: the mesh's dithered zone field, or
    // the fragment's own world z on the static fine mesh.
    // The adaptive mesh bands its dithered zone field with the leaf quad's
    // valley term (snow tests h - d, under-tree/bare h + d); the
    // static fine mesh bands the fragment's own world z.
    expect(TERRAIN_COLOR_FRAGMENT).toContain(
      'slot = zoneSlotValley(trunc(vZoneZ), vValley, minElev, maxElev,',
    );
    expect(TERRAIN_COLOR_FRAGMENT).toContain(
      'slot = zoneSlot(trunc(vWorld.z), minElev, maxElev, uTerrainLines.x, uTerrainLines.y);',
    );
    const branchesOf = (start: string, end: string): (string | undefined)[] => {
      const body = TERRAIN_COLOR_FRAGMENT.slice(
        TERRAIN_COLOR_FRAGMENT.indexOf(start),
        TERRAIN_COLOR_FRAGMENT.indexOf(end),
      );
      return [...body.matchAll(/if \(([^)]*)\)|return (\w+)\(/g)].map(
        (match) => match[1] ?? match[2],
      );
    };
    expect(branchesOf('uint zoneSlot(', 'uint zoneSlotValley(')).toEqual([
      'snowLine < h',
      'snowBand',
      'h < treeLine',
      'underTreeBand',
      'bareBand',
    ]);
    expect(branchesOf('uint zoneSlotValley(', 'uint cliffSlotBySlope(')).toEqual([
      'snowLine < hs',
      'snowBand',
      'ht < treeLine',
      'underTreeBand',
      'bareBand',
    ]);
    // A denominator is forced to 1 only when it is zero (a negative one is
    // kept, as the expected is).
    expect(TERRAIN_COLOR_FRAGMENT).toContain('return den == 0.0 ? 1.0 : den;');
    // The bands are the scaled grid's, like the kernel's precompute.
    expect(TERRAIN_COLOR_FRAGMENT).toContain('trunc(uZoneParams.x * scale)');
    expect(TERRAIN_COLOR_FRAGMENT).toContain('trunc(uZoneParams.y * scale)');
  });
});

/**
 * The adaptive mesh's flat per-quad shadow magnitude and specular (NF1).
 *
 * The renderer applies the penumbra chain and computes the specular once, in the
 * tri-1 block, and the coarse mesh's fragment-bilinear penumbra / per-fragment
 * specular were graded against the aerial references. The MESH branch now
 * reads the attributes `detailMesh.ts` emits; the coarse branch must stay
 * exactly as it was.
 */
describe('the adaptive mesh’s per-quad shadow and specular', () => {
  /** The `#if MESH` and `#else` arms of the block containing `marker`. */
  function meshArms(source: string, marker: string): { mesh: string; coarse: string } {
    const at = source.indexOf(marker);
    expect(at).toBeGreaterThanOrEqual(0);
    const start = source.lastIndexOf('#if MESH', at);
    const elseAt = source.indexOf('#else', at);
    const end = source.indexOf('#endif', at);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(elseAt).toBeGreaterThan(start);
    expect(end).toBeGreaterThan(elseAt);
    return { mesh: source.slice(start, elseAt), coarse: source.slice(elseAt, end) };
  }

  it('reads the flat shadow magnitude on the detail mesh, not the bilinear field', () => {
    const arms = meshArms(TERRAIN_COLOR_FRAGMENT, 's = floor(vLeafShadow);');
    expect(arms.mesh).toContain('s = floor(vLeafShadow);');
    expect(arms.mesh).not.toContain('mix(m00, m10');
    // The coarse chunk mesh (the painter layer the aerial references graded)
    // keeps the four-corner field and its bilinear sample.
    expect(arms.coarse).toContain('s = floor(mix(mix(m00, m10, f.x), mix(m01, m11, f.x), f.y));');
    expect(arms.coarse).toContain('(sh00 & 0x100u) != 0u ? shadowMagnitude(cell) : 0.0');
    // Both arms share the unchanged threshold chain.
    expect(TERRAIN_COLOR_FRAGMENT).toContain('shadowFactor = (8.0 - s) / 16.0 + 0.5;');
    expect(TERRAIN_COLOR_FRAGMENT).toContain('shade = floor(shade * 0.5);');
    // The object-shadow branch stays the leaf-corner average in both.
    expect(TERRAIN_COLOR_FRAGMENT).toContain('float o = floor((o0 + o1 + o2) / 3.0);');
  });

  it('reads the per-quad specular terms on the detail mesh, keeping the coarse path', () => {
    const spec = meshArms(TERRAIN_COLOR_FRAGMENT, 'float specDot = clamp(vLeafSpec');
    expect(spec.mesh).toContain('float specDot = clamp(vLeafSpec, 0.001, 1.0);');
    expect(spec.mesh).not.toContain('reflect(-sun, normal)');
    expect(spec.coarse).toContain('vec3 view = normalize(uCameraPos.xyz - vWorld);');
    expect(spec.coarse).toContain('vec3 reflected = reflect(-sun, normal);');
    expect(spec.coarse).toContain('float specDot = clamp(dot(reflected, view), 0.001, 1.0);');
    const glint = meshArms(TERRAIN_COLOR_FRAGMENT, 'float facing = clamp(vLeafGlint');
    expect(glint.mesh).toContain('float facing = clamp(vLeafGlint, 0.001, 1.0);');
    expect(glint.coarse).toContain(
      'float reflectedZ = 2.0 * normal.z * dot(normal, view) - view.z;',
    );
    expect(glint.coarse).toContain('float facing = clamp(1.0 - max(reflectedZ, 0.0), 0.001, 1.0);');
    // The vertex shader declares the two packed attributes, forwards the flat
    // varyings and decodes them exactly (detailMesh.ts `packLeafWater` /
    // `packSpecular`).
    expect(TERRAIN_VERTEX).toContain('in float aLeafWater;');
    expect(TERRAIN_VERTEX).toContain('in float aLeafSpec;');
    expect(TERRAIN_VERTEX).not.toContain('aLeafShadow');
    expect(TERRAIN_VERTEX).not.toContain('aLeafGlint');
    expect(TERRAIN_VERTEX).toContain('float leafWaterClass = floor(aLeafWater * (1.0 / 32.0));');
    expect(TERRAIN_VERTEX).toContain('vLeafShadow = aLeafWater - leafWaterClass * 32.0;');
    expect(TERRAIN_VERTEX).toContain('float specQ = floor(aLeafSpec * (1.0 / 512.0));');
    expect(TERRAIN_VERTEX).toContain('vLeafSpec = specQ / 32767.0;');
    expect(TERRAIN_VERTEX).toContain('vLeafGlint = (aLeafSpec - specQ * 512.0) / 511.0;');
    expect(TERRAIN_VERTEX).toContain('flat out float vLeafShadow;');
    expect(TERRAIN_COLOR_FRAGMENT).toContain('flat in float vLeafShadow;');
    // The shader's own magnitude helper survives for the coarse path.
    expect(TERRAIN_COLOR_FRAGMENT).toContain('float shadowMagnitude(ivec2 p) {');
  });
});
