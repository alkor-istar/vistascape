/**
 * The Detail quality knobs: how finely a final render subdivides
 * the terrain, and the surface-detail noise the subdivision midpoints get.
 *
 * `docs/architecture.md` rules 5–7: FrTextureSize/FrTextureDepth are the
 * expected adaptive-subdivision **area floor** and **depth cap** (not texture
 * settings), and every new subdivision midpoint gets a z kick from an
 * 8-entry gain table built from the two roughness fields, plus — with
 * HorizontalDeformation on — an x/y jitter.
 *
 * The functions here are pure and exported for two reasons: the renderer uses
 * `detailSubdivision` to pick a chunk's mesh and `roughnessTable` for the
 * shader's `uDetail`, and `midpointOffset` mirrors the vertex shader's noise
 * exactly so the unit test can check it against the algorithm specification
 * without a GPU.
 */
import type { Vec3 } from './camera';
import { chunkDistance, type FineStep, type TerrainChunk } from './terrainMesh';

/** The two Detail knobs (docs/architecture.md rule 7). */
export interface DetailSettings {
  fractal_texture_size: number;
  fractal_texture_depth: number;
}

/**
 * The subdivision factor for one chunk (docs/architecture.md rules 6–7): the renderer
 * recurses a cell while its projected area exceeds **FrTextureSize** px² and
 * the recursion depth is below **FrTextureDepth**. VistaScape picks the factor
 * from the projected cell width at the chunk's nearest point:
 *
 * ```
 * cellPx = √(dx·dy·maxdim·focal / (4·dist))     # ≈ the cell's width in px
 * want   = cellPx / √max(FrTextureSize, 1)      # sub-quads to reach √size px
 * maxS   = min(4, 1 << clamp(FrTextureDepth, 0, 2))
 * S      = want ≥ 3 ? 4 : want ≥ 1.5 ? 2 : 1, capped at maxS
 * ```
 *
 * Level Off (size 32000, depth 0) gives S = 1 everywhere; Medium (15, 6) gives
 * 2 and High/Ultra (10/7, 8) give 4 in the near field (the unit test pins the
 * table). `4·dist` stands in for the renderer's Σ of the four corner
 * distances, the same approximation the texture mip level uses.
 */
export function detailSubdivision(
  settings: DetailSettings,
  camera: Vec3,
  chunk: Pick<TerrainChunk, 'min' | 'max'>,
  spacing: readonly [number, number],
  maxdim: number,
  focal: number,
): FineStep {
  const dist = Math.max(1, chunkDistance(camera, chunk.min, chunk.max));
  const cellPx = Math.sqrt((spacing[0] * spacing[1] * maxdim * focal) / (4 * dist));
  const want = cellPx / Math.sqrt(Math.max(settings.fractal_texture_size, 1));
  const depth = Math.min(2, Math.max(0, Math.trunc(settings.fractal_texture_depth)));
  const maxStep = Math.min(4, 1 << depth) as FineStep;
  const step: FineStep = want >= 3 ? 4 : want >= 1.5 ? 2 : 1;
  return Math.min(step, maxStep) as FineStep;
}

/**
 * : the depth-indexed gain table
 * `T[0] = large, T[7] = small, T[i] = large + (small − large)·i/7` with C
 * integer division truncating toward zero. Defaults 100/50 give
 * `[100, 93, 86, 79, 72, 65, 58, 50]`. The shader only needs T[0..2] (the
 * port subdivides at most four-fold).
 */
export function roughnessTable(large: number, small: number): number[] {
  const lo = Math.trunc(large);
  const hi = Math.trunc(small);
  const step = hi - lo;
  const table = new Array<number>(8);
  table[0] = lo;
  table[7] = hi;
  for (let i = 1; i < 7; i += 1) {
    const q = Math.trunc((Math.abs(step) * i) / 7);
    table[i] = lo + (step >= 0 ? q : -q);
  }
  return table;
}

/** : the grid-point hash (zero maps to 0x7b / 0xea). */
export function positionHash(a: number, b: number): number {
  const ua = a === 0 ? 0x7b : a >>> 0;
  const ub = b === 0 ? 0xea : b >>> 0;
  const qa = Math.floor(0x499602d2 / ua);
  const qb = Math.floor(0xedaec6b1 / ub);
  return Math.imul((qa ^ qb) >>> 0, 0xb7e7759) >>> 0;
}

/** : one LCG step, then bits 16..23 as −128..127. */
export function randS8(seed: number): number {
  const s = (Math.imul(seed >>> 0, 0x41c64e6d) + 0x3039) >>> 0;
  return ((s >>> 16) & 0xff) - 0x80;
}

/** The subdivision level of a fine sample along one axis (0, 1 or 2). */
export function fineLevel(k: number): number {
  return (k & 3) === 0 ? 0 : (k & 1) === 0 ? 1 : 2;
}

/**
 * A subdivision midpoint's displacement, exactly as the vertex shader computes
 * it (docs/architecture.md rule 5):
 *
 * ```
 * dz = rand_s8(hash) · T[parent] · edge / 250000
 * d  = rand_s8(ftol(hash · 0.9864213579)) · edge / 750      (HorizontalDeformation)
 * ```
 *
 * A midpoint at subdivision `level` 1..2 was created by splitting a quad at
 * recursion depth `parent = level − 1`, so it takes **that** depth's gain, that
 * quad's edge (`spacing / 2^parent`) and that quad's corner as the seed: the
 * first split of a 30 m cell kicks ±1.5 m and jitters ±5.1 m, the second half
 * as much, and every midpoint of one quad moves together. `amp` is the quad's
 * average corner roughness attribute / 100 (1 in every reference scene, whose
 * slots are all 100). The jitter seed goes through a **float32** multiply because the
 * expected `ftol` does (`Math.fround`), which matters: the product overflows
 * 32 bits' worth of integer precision and the LCG amplifies the low bits.
 */
export function midpointOffset(
  fineCol: number,
  fineRow: number,
  level: number,
  spacing: number,
  table: readonly number[],
  finePerCell = 4,
  amp = 1,
): { dz: number; dx: number; dy: number } {
  if (level <= 0) return { dz: 0, dx: 0, dy: 0 };
  const parent = Math.min(level - 1, table.length - 1);
  const edge = spacing / 2 ** parent;
  const seed = quadSeed(fineCol, fineRow, level, finePerCell);
  const gain = table[parent] ?? 0;
  // the implementation returns one scalar per midpoint; it shifts x and y alike.
  const jitter =
    (randS8(Math.trunc(Math.fround(Math.fround(seed) * Math.fround(0.9864213579)))) * edge) / 750;
  return { dz: (randS8(seed) * gain * edge * amp) / 250000, dx: jitter * amp, dy: jitter * amp };
}

/**
 * : one jitter draw, `rand_s8(ftol(seedval · 0.9864213579)) · amp / 750`.
 * `seedval` is a float32 (it is pushed as one); the multiply by the f64
 * constant and the `ftol` happen in the x87 register, so only the *input* is
 * rounded to float32, not the product.
 */
export function jitterDraw(seedval: number, amp: number): number {
  return (randS8(Math.trunc(Math.fround(seedval) * 0.9864213579)) * Math.fround(amp)) / 750;
}

/**
 * The **crossed** x/y jitter an edge midpoint gets (leaf-normal.md §2.2,
 *  at –; the same four-call pattern for every
 * edge): two independent draws,
 *
 * ```
 * jx = the implementation(seed + xMid + yMid, c1.y − c0.y) · amp     # x scaled by the Y edge delta
 * jy = the implementation(seed + xMid − yMid, c1.x − c0.x) · amp     # y scaled by the X edge delta
 * ```
 *
 * `seed` is the edge's own seed (`(int)(hash[c0] + hash[c1]) / 2`), `xMid`/
 * `yMid` the plain averaged world position before the jitter, `amp` the average
 * roughness attribute / 100. The centre vertex gets none of this.
 */
export function midpointJitter(
  seed: number,
  xMid: number,
  yMid: number,
  edgeDx: number,
  edgeDy: number,
  amp = 1,
): { dx: number; dy: number } {
  return {
    dx: jitterDraw(seed + xMid + yMid, edgeDy) * amp,
    dy: jitterDraw(seed + xMid - yMid, edgeDx) * amp,
  };
}

/**
 * / on top of : the corner record's hash (field
 * 0x10) is not the bare `positionHash` product but the mixed value
 * `((u1 >> 16) − 0x8000) · 0x10000 + ((u2 >> 16) − 0x8000)` from two LCG steps
 * of it, as a signed int32 ( is not the identity).
 */
export function cornerHash(a: number, b: number): number {
  const u1 = (Math.imul(positionHash(a, b), 0x41c64e6d) + 0x3039) >>> 0;
  const u2 = (Math.imul(u1, 0x41c64e6d) + 0x3039) >>> 0;
  return (((u1 >>> 16) - 0x8000) * 0x10000 + ((u2 >>> 16) - 0x8000)) | 0;
}

/** C `(a + b) / 2` on int32 operands (wrapping add, truncating divide). */
export function averageHash2(a: number, b: number): number {
  return Math.trunc(((a + b) | 0) / 2) | 0;
}

/** C `(a + b + c + d) / 4` on int32 operands (`(s + (s>>31 & 3)) >> 2`). */
export function averageHash4(a: number, b: number, c: number, d: number): number {
  return Math.trunc(((((a + b) | 0) + ((c + d) | 0)) | 0) / 4) | 0;
}

/**
 * A **grid corner's** horizontal jitter (, docs/architecture.md rule 5):
 *
 * ```
 * x += rough/100 · the implementation(hash / 1.029384756, dx)
 * y += rough/100 · the implementation(hash / 6.574839201, dy)
 * ```
 *
 * The two divisors (, ) give x and y *different* draws, so
 * the grid itself is an irregular lattice — not just the subdivision
 * midpoints. That is the renderer's "organic mesh": at Detail Off the cells are
 * already jittered quads, which is why its cliff facets carry far more
 * light/dark contrast than a regular grid's. `rough` is the corner's colour-slot
 * roughness attribute / 100; 0 when HorizontalDeformation is off.
 */
export function cornerJitter(
  hash: number,
  dx: number,
  dy: number,
  rough = 1,
): { dx: number; dy: number } {
  const draw = (seedValue: number, edge: number): number =>
    (randS8(Math.trunc(Math.fround(seedValue) * 0.9864213579)) * Math.fround(edge)) / 750;
  return {
    dx: draw(hash / 1.029384756, dx) * rough || 0,
    dy: draw(hash / 6.574839201, dy) * rough || 0,
  };
}

/**
 * The seed a split uses: the position hash of the **parent quad's corner** on
 * the fine lattice (`finePerCell` samples per grid cell). A midpoint at
 * `level` L was created by splitting a quad at depth L − 1, whose corner is the
 * fine index with the low L bits cleared — so every midpoint of one quad moves
 * together (docs/architecture.md rule 5). `finePerCell` is 4 for the static fine mesh
 * and `2^FrTextureDepth` for the adaptive detail mesh, so every quad at every
 * depth has its own seed.
 */
export function quadSeed(fineCol: number, fineRow: number, level: number, finePerCell = 4): number {
  const parent = Math.max(0, level - 1);
  const quadSize = finePerCell >> parent;
  return positionHash(
    Math.floor(fineCol / quadSize) * quadSize,
    Math.floor(fineRow / quadSize) * quadSize,
  );
}

/**
 * : the **zone-picker** elevation dither a subdivision midpoint gets,
 * `((rand_s8(hash)·30 >> 6) · Dither) >> 8` (C arithmetic shifts, so both
 * divisions floor). At the default Dither 100 that is ±24 m — the noise that
 * breaks the tree/snow zone boundaries into the renderer's flecks
 * (docs/architecture.md rule 4, D5 §3). It is added to the elevation field the leaf
 * zone picker bands, not to the geometry.
 */
export function midpointDither(seed: number, dither: number): number {
  // the implementation seeds the LCG (the implementation steps once, result discarded) and uses the
  // SECOND draw.
  const s1 = (Math.imul(seed >>> 0, 0x41c64e6d) + 0x3039) >>> 0;
  const s2 = (Math.imul(s1, 0x41c64e6d) + 0x3039) >>> 0;
  const r = ((s2 >>> 16) & 0xff) - 0x80;
  return (((r * 30) >> 6) * dither) >> 8;
}

/**
 * : the geometry z kick of a split at recursion depth `depth`:
 * `rand_s8(seed) · T[clamp(depth, 0, 7)] · |edge| · |amp| / 250000`, the first
 * LCG draw. `edge` is `rec[0x50] = step · (dx + dy) / 2 / 2^depth`.
 */
export function splitKick(
  depth: number,
  edge: number,
  amp: number,
  seed: number,
  table: readonly number[],
): number {
  const d = Math.min(7, Math.max(0, depth));
  return (randS8(seed) * (table[d] ?? 0) * Math.abs(edge) * Math.abs(amp)) / 250000;
}

/**
 * : fill the canonical zone-elevation table at .
 *
 * A corner whose colour-map slot is an elevation-zone slot (bare 0x26–0x29,
 * snow 0x2a–0x2d, under-tree 0x38–0x3b) does **not** carry its real elevation
 * into the leaf zone picker: the leaf step stores a zone lookup, a table
 * lookup, and  writes that table with the **midpoint of each quarter
 * band** —
 *
 * ```
 * under_tree[k] = min + trunc((tree − min)·(2k+1) / 8)
 * bare[k]       = tree + trunc((snow − tree)·(2k+1) / 8)
 * snow[k]       = snow + trunc((max − snow)·(2k+1) / 8)
 * ```
 *
 * (`k` = 0..3; the C `(v + (v>>31 & 7)) >> 3` is a truncating /8). Because the
 * midpoint sits a whole eighth of the range from either band edge, the leaf
 * re-pick reproduces the colour map's band — the noisy zone boundaries are the
 * colour pass's elevation jitter, not a second dither at leaf level. Using the
 * real elevation instead re-bands every leaf from the un-jittered height, which
 * moves the boundaries and flickers between the four colours of a band.
 *
 * Slots outside the three zone families get `-0x8000` from the zone lookup, and
 * the leaf step then falls back to the real height (+ a tiny jitter) — so the
 * table is only meaningful for zone slots.
 */
export function zoneElevationTable(
  minElev: number,
  maxElev: number,
  treeLine: number,
  snowLine: number,
): Int16Array {
  const table = new Int16Array(256).fill(-0x8000);
  const band = (base: number, span: number): number[] =>
    [1, 3, 5, 7].map((k) => (base + Math.trunc((span * k) / 8)) | 0);
  const under = band(minElev, treeLine - minElev);
  const bare = band(treeLine, snowLine - treeLine);
  const snow = band(snowLine, maxElev - snowLine);
  for (let k = 0; k < 4; k += 1) {
    table[0x38 + k] = under[k]!;
    table[0x26 + k] = bare[k]!;
    table[0x2a + k] = snow[k]!;
  }
  return table;
}

/** The three slot families the zone lookup resolves. */
export function isZoneSlot(slot: number): boolean {
  return (slot >= 0x26 && slot <= 0x2d) || (slot >= 0x38 && slot <= 0x3b);
}
