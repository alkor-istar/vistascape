/**
 * The terrain edit log: a landscape is "source parameters + ordered edits", so
 * undo is "pop an edit" and a replay is a deterministic function of the log
 * (docs/architecture.md, Improvements).
 *
 * This module owns the types, the cache key and the replay/cache machinery; it
 * has no React and no worker dependency (`TerrainKernel` is injected). The
 * document embeds `TerrainSource` + `TerrainEdit[]` (`scene/document.ts`) and
 * `scene/terrainRuntime.ts` derives the grid from it, so the renderer, the topo
 * map and the tools all read the same landscape.
 */

import { DepositionCache, depositionSourceIndex, type DepositionMap } from './deposition';

/** Grid tiers: working samples per side (docs/architecture.md rule 1). */
export type GridSize = 'small' | 'large' | 'huge' | 'mega' | 'ohmygod';

/** Working dimensions per tier; the buffer is `size + 2` samples per side. */
export const GRID_SIZES: Record<GridSize, number> = {
  small: 256,
  large: 512,
  huge: 1024,
  mega: 2048,
  ohmygod: 4096,
};

/** The tier labels the renderer's Landscape Size Panel shows. */
export const GRID_SIZE_LABELS: Record<GridSize, string> = {
  small: 'Small 258×258',
  large: 'Large 514×514',
  huge: 'Huge 1026×1026',
  mega: 'Mega 2050×2050',
  ohmygod: 'OhMyGod 4098×4098',
};

/** `fractal_divisor` / feature size. */
export type FeatureSize = 1 | 2 | 4 | 8;

export const FEATURE_SIZES: readonly FeatureSize[] = [1, 2, 4, 8];

/**
 * A persistent Stretch parameter (`document.terrain.stretch`): the feature
 * size the Enhanced, non-destructive path warps the grid with at derive time.
 * The valley model stays live in `settings` (so changing it re-derives too).
 * It applies in Classic and Enhanced alike; while it is set the destructive
 * Classic Stretch is refused (clear it first).
 */
export interface StretchParams {
  divisor: FeatureSize;
  /**
   * How many entries of `terrain.edits` precede the stretch: it is replayed
   * after those and before any later edit, so later edits are not warped again.
   * Absent (older documents) = after every edit.
   */
  afterEdit?: number;
}

/**
 * A fractal generation terrain source. `seed` is the **stored**
 * `random_seed` and the kernel uses it exactly: the Creation screen's field
 * stores its integer as typed (B4.2 `the implementation = field int`) and Randomize
 * stores the drawn value. Only the `.SCR` text path rounds through a 32-bit
 * float (docs/architecture.md rule 11, {@link scriptSeed}).
 */
export interface GeneratedSource {
  kind: 'generated';
  seed: number;
  size: GridSize;
  roughness: number;
  featureSize: FeatureSize;
  island: boolean;
}

/**
 * The `.SCR` seed path: `RandomSeed`/`GenerateFractal` parse their argument
 * as a whitespace-delimited token and a float, then `ftol`, keeping the low 32 bits
 * (docs/architecture.md rule 11). `16777217` stores `16777216` and `2147483647`
 * stores `-2147483648`.
 *
 * The Creation screen's seed field does **not** use this: the renderer stores
 * `the implementation = field int` exactly (live readback: typing `16777217` stores
 * `16777217`, and a 10-digit value is not rounded to an f32 boundary).
 */
export function scriptSeed(typed: number): number {
  return Math.trunc(Math.fround(typed)) | 0;
}

/**
 * A landscape imported from a file (`.V4S`, `.DEM`): the int16 grid lives in
 * the blob store, `width`/`height` are the *buffer* dimensions the file
 * carries (working samples + the two-sample border, terrain.md rule 1).
 */
export interface ImportedSource {
  kind: 'imported';
  blobId: string;
  width: number;
  height: number;
  /** Elevation range of the grid, in elevation units (scene info panel). */
  minElevation: number;
  maxElevation: number;
}

/** Where a grid comes from: the fractal generator or a file. */
export type TerrainSource = GeneratedSource | ImportedSource;

/** The valley-model parameters Stretch and the shader read (…). */
export interface ValleyParams {
  effect: boolean;
  width: number;
  strength: number;
  /** Cell spacing in metres (`grid_dx`/`grid_dy`), halved by Enlarge. */
  cellX: number;
  cellY: number;
}

export const DEFAULT_VALLEY: ValleyParams = {
  effect: true,
  width: 200,
  strength: 100,
  cellX: 30,
  cellY: 30,
};

/** A grid cell, in the kernel's (column, row) order. */
export interface Cell {
  col: number;
  row: number;
}

/**
 * One entry of the edit log. Each variant is a deterministic grid edit; the
 * parameters that the renderer reads from globals are captured here so a
 * replay cannot depend on anything but the log.
 */
export type TerrainEdit =
  | { kind: 'fractalize'; roughness: number; divisor: FeatureSize }
  | { kind: 'stretch'; divisor: FeatureSize; valley: ValleyParams }
  | { kind: 'smooth' }
  | { kind: 'erode'; iterations: number }
  | { kind: 'enlargeAll'; interpolate: boolean }
  | { kind: 'enlargeSection'; x: number; y: number; interpolate: boolean }
  | { kind: 'shrink'; autoSize: boolean }
  | { kind: 'brush'; brush: 'raise' | 'lower'; col: number; row: number }
  | { kind: 'smudge'; cells: readonly Cell[] }
  | { kind: 'verticalScale'; factor: number }
  /** Add `metres` to every height (negative lowers the whole terrain). */
  | { kind: 'offset'; metres: number }
  /**
   * Refine (Enhanced, `kernel/src/terrain/refine.rs`): smooth ×2 / ×4
   * subdivision that keeps every coarse height, plus level- and slope-aware
   * detail on the new samples. A long edit on the kernel's generation lane.
   * The fractions are `0..1`; `detail` is metres at the coarse spacing and
   * `spacing` the coarse cell size in metres, captured when the edit is made
   * so the replay is a pure function of the log. Divides the spacing by
   * `factor`.
   */
  | RefineEdit
  /**
   * Thermal (talus) erosion (Enhanced, `kernel/src/terrain/erosion.rs`):
   * `iterations` relaxation passes that slide material down slopes steeper
   * than `talusDeg`, `rate` (`0..1`) of the excess per pass. `spacing` is the
   * cell size in metres, captured when the edit is made so the replay is a
   * pure function of the log. A long edit on the generation lane; it uses no
   * seed and does not change the grid size. Hydraulic erosion joins it in the
   * same module.
   */
  | ThermalErosionEdit
  /**
   * Hydraulic (droplet) erosion (Enhanced, `kernel/src/terrain/erosion.rs`):
   * `droplets` per cell walk downhill eroding and depositing sediment. The
   * droplets' start positions hash the scene seed, so it reads the seed
   * (`editUsesSeed`). `spacing` is captured like Thermal's. A long edit on the
   * generation lane; it does not change the grid size. Its deposition map is
   * a derived side output (`scene/deposition.ts`).
   */
  | HydraulicErosionEdit
  /**
   * The water tools (D7 §6): `carve` sets elevations (`col, row, height`
   * triples, in the *raw* grid's metres, i.e. before the sea level is applied)
   * and `water` marks cells (`col, row` pairs) as water for the colour map,
   * with one slot (0x33–0x37) per cell in `slots` (0x33 when absent). Both are
   * produced by `scene/waterTools.ts`; `water` changes no heights.
   */
  | { kind: 'carve'; cells: readonly number[] }
  | { kind: 'water'; cells: readonly number[]; slots?: readonly number[] };

/**
 * Layer metadata a log entry may carry (the Manipulation screen's layer
 * stack). It is **not** part of the edit: it never reaches the kernel and never
 * changes a cache key. A disabled entry is skipped by every consumer of the log
 * ({@link activeEdits}).
 */
export interface TerrainEditMeta {
  /** Stable identity for the UI (keys, per-field coalescing); not unique-checked. */
  id?: string;
  /** The entry is kept in the log but not replayed. */
  disabled?: true;
  /** A user name shown instead of the generated label. */
  label?: string;
}

/** A stored log entry: an edit plus its optional layer metadata. */
export type TerrainEntry = TerrainEdit & TerrainEditMeta;

const activeMemo = new WeakMap<readonly TerrainEntry[], readonly TerrainEdit[]>();

/** True when `entry` carries any layer metadata field. */
function hasMeta(entry: TerrainEntry): boolean {
  return entry.id !== undefined || entry.disabled !== undefined || entry.label !== undefined;
}

/**
 * The edits a replay applies: disabled entries removed and the layer metadata
 * stripped, so names, ids and disabled-then-enabled round trips can never change
 * a cache key, the grid spacing or a kernel argument. **Every** consumer of the
 * log reads it through this function. A log with no metadata is returned as is
 * (same array), and the result is memoised per input array so identity checks
 * stay cheap.
 */
export function activeEdits(edits: readonly TerrainEntry[]): readonly TerrainEdit[] {
  if (!edits.some((entry) => hasMeta(entry))) return edits;
  const cached = activeMemo.get(edits);
  if (cached) return cached;
  const out: TerrainEdit[] = [];
  for (const entry of edits) {
    if (entry.disabled) continue;
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { id, disabled, label, ...edit } = entry;
    out.push(edit as TerrainEdit);
  }
  activeMemo.set(edits, out);
  return out;
}

/**
 * Map a position in the full log (`StretchParams.afterEdit`: how many stored
 * entries precede the stretch) into the active log's index space.
 */
export function activeIndexOf(edits: readonly TerrainEntry[], position: number): number {
  let count = 0;
  const end = Math.min(position, edits.length);
  for (let index = 0; index < end; index += 1) if (!edits[index]!.disabled) count += 1;
  return count;
}

/** The Refine edit's parameters (see the `TerrainEdit` variant). */
export interface RefineEdit {
  kind: 'refine';
  factor: 2 | 4;
  /** Blend from the linear midpoint (0) to the limited cubic (1). */
  smoothness: number;
  /** Peaks and ridges: 0 rounds them into domes, 1 keeps the kink. */
  peakSharpness: number;
  /** Detail amplitude in metres at the coarse spacing (0 = none). */
  detail: number;
  /** Detail smoothness: 0 adds the same slope per level, 1 halves it per level. */
  decay: number;
  /** Steep-face detail damping. */
  steep: number;
  /** Ridged detail on convex crests. */
  ridged: number;
  /** Coarse cell spacing in metres (captured). */
  spacing: number;
}

/** The thermal erosion edit's parameters (see the `TerrainEdit` variant). */
export interface ThermalErosionEdit {
  kind: 'thermalErosion';
  /** Relaxation passes, 1 to 2000. */
  iterations: number;
  /** Angle of repose in degrees, 1 to 89. */
  talusDeg: number;
  /** Fraction of the excess moved per pass, above 0 and at most 1. */
  rate: number;
  /** Cell spacing in metres (captured). */
  spacing: number;
}

/** The hydraulic erosion edit's parameters (see the `TerrainEdit` variant). */
export interface HydraulicErosionEdit {
  kind: 'hydraulicErosion';
  /** Droplets per working cell, above 0 and at most 4. */
  droplets: number;
  /** How much of its direction a droplet keeps per step, 0 to below 1. */
  inertia: number;
  /** Sediment capacity factor, above 0 and at most 64. */
  capacity: number;
  /** Erosion rate: the fraction of free capacity picked up per step, above 0 and at most 1. */
  strength: number;
  /** Deposition rate: the fraction of excess sediment dropped per step, 0 to 1. */
  deposition: number;
  /** Water lost per step, 0 to below 1. */
  evaporation: number;
  /** Erosion brush radius in cells, 1 to 8. */
  radius: number;
  /** Cell spacing in metres (captured). */
  spacing: number;
}

/** A grid as it crosses the worker boundary: `(height+2)·(width+2)` samples. */
export interface TerrainGrid {
  width: number;
  height: number;
  data: Int16Array;
}

/** Long-running kernel calls, injected so the log can be tested without WASM. */
export interface TerrainKernel {
  generate(
    source: GeneratedSource,
    options?: { onProgress?: (fraction: number) => void; token?: number },
  ): Promise<TerrainGrid>;
  /**
   * Apply one edit. `seed` is the scene's random seed: Roughen and Erode reseed
   * a stream from it (so an imported landscape has no source parameters to
   * consult, but still edits reproducibly).
   *
   * An edit applied to a kernel-private grid (`privateGrid`) returns a
   * kernel-private grid too (`KernelClient`'s contract): the replay chain moves
   * the grid out and gets the same buffer back, so a long log costs one copy
   * rather than one clone per edit.
   *
   * `options` matters for the long-running kinds only (`kernel/editLanes.ts`):
   * they run on the kernel's generation lane, report progress and stop on
   * `cancelGeneration(token)`. The short kinds ignore it. `onDeposition`
   * receives a `hydraulicErosion` edit's deposition map before the call
   * resolves (`scene/deposition.ts`); a kernel without one simply never calls
   * it.
   */
  applyEdit(
    grid: TerrainGrid,
    seed: number,
    edit: TerrainEdit,
    options?: {
      onProgress?: (fraction: number) => void;
      token?: number;
      onDeposition?: (deposition: Uint8Array) => void;
    },
  ): Promise<TerrainGrid>;
  /**
   * A **kernel-private copy** of `grid` (`KernelClient.privateGrid`) — the way
   * a caller hands a grid to the kernel without a per-call clone. Optional: a
   * kernel without it (every test fake) receives the grid itself, which is
   * structured-cloned exactly as before.
   */
  privateGrid?(grid: TerrainGrid): TerrainGrid;
  /**
   * **Publish** a grid (`KernelClient.shareGrid`): from here on the kernel
   * clones it like any other grid. The renderer, the topo map and the replay
   * cache may read a published grid at any time, so it must never be moved into
   * the worker. Optional, like `privateGrid`.
   */
  shareGrid?(grid: TerrainGrid): void;
  /**
   * Apply a sea level (docs/architecture.md rule 6): the shifted heights plus
   * the water/beach slots the colour map overlays.
   */
  seaLevel?(grid: TerrainGrid, sea: number, seed: number): Promise<SeaLevelResult>;
  /** Create lake (D7 §6.1/6.3) on `grid` from `cell` at `level`. */
  makeLake?(grid: TerrainGrid, options: LakeOptions): Promise<WaterToolGrid>;
  /** Create river (D7 §6.2/6.3) on `grid` from `cell`; `water` is the current slots. */
  makeRiver?(grid: TerrainGrid, options: RiverOptions): Promise<WaterToolGrid>;
  /** Stop the generation running under `token` (it rejects with `cancelled`). */
  cancelGeneration?(token: number): Promise<void>;
}

/** The shared inputs of the two water tools. */
export interface WaterToolOptions {
  col: number;
  row: number;
  /** Cell size in metres (the post-pass slope angle). */
  cellX: number;
  cellY: number;
  /** Seeds the water1/water2 pick. */
  seed: number;
}

export interface LakeOptions extends WaterToolOptions {
  level: number;
}

export interface RiverOptions extends WaterToolOptions {
  /** The current slot per buffer sample (empty: no water anywhere). */
  water: Uint8Array;
}

/** A water tool's result: the edited heights and one slot per sample (0 = untouched). */
export interface WaterToolGrid {
  heights: Int16Array;
  slots: Uint8Array;
  /** River walker visits (0 for a lake). */
  steps: number;
}

/** The kernel's sea-level result: the derived heights and one slot per sample. */
export interface SeaLevelResult {
  /** `(height+2)·(width+2)` int16 samples, shifted down by the sea level. */
  heights: Int16Array;
  /** One slot byte per buffer sample; 0 where the cell is land. */
  slots: Uint8Array;
}

/** The buffer dimensions of a grid tier: working samples + the border. */
export function bufferSize(size: GridSize): number {
  return GRID_SIZES[size] + 2;
}

/** The grid tier closest to a buffer dimension pair (`grid_size` setting). */
export function gridSizeFor(gridSize: readonly [number, number]): GridSize {
  const working = Math.min(gridSize[0] ?? 0, gridSize[1] ?? 0) - 2;
  let best: GridSize = 'small';
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const size of Object.keys(GRID_SIZES) as GridSize[]) {
    const distance = Math.abs(GRID_SIZES[size] - working);
    if (distance < bestDistance) {
      best = size;
      bestDistance = distance;
    }
  }
  return best;
}

/**
 * Turn an imported elevation blob into a grid. The blob is the file's
 * row-major int16 payload at the buffer dimensions (`width` × `height`,
 * including the border), which is exactly the `TerrainGrid` layout.
 */
export function importedGrid(source: ImportedSource, bytes: Uint8Array): TerrainGrid {
  const samples = source.width * source.height;
  if (bytes.byteLength !== samples * 2) {
    throw new Error(
      `elevation blob is ${bytes.byteLength} bytes, expected ${samples * 2} for ${source.width}×${source.height}`,
    );
  }
  if (source.width < 3 || source.height < 3) {
    throw new Error(`imported grid ${source.width}×${source.height} is too small`);
  }
  // Int16Array needs an even offset; a blob from IndexedDB is usually aligned
  // already, but a subarray of a larger buffer may not be.
  const copy = bytes.byteOffset % 2 === 0 ? bytes : bytes.slice();
  return {
    width: source.width - 2,
    height: source.height - 2,
    data: new Int16Array(copy.buffer, copy.byteOffset, samples),
  };
}

/** A short human label for the edit list. */
export function editLabel(edit: TerrainEdit): string {
  switch (edit.kind) {
    case 'fractalize':
      return `Roughen (feature size ${edit.divisor}, roughness ${edit.roughness})`;
    case 'stretch':
      return `Stretch (feature size ${edit.divisor})`;
    case 'smooth':
      return 'Smooth';
    case 'erode':
      return `Erode (${edit.iterations} iterations)`;
    case 'enlargeAll':
      return `Enlarge all (${edit.interpolate ? 'interpolate' : 'duplicate'})`;
    case 'enlargeSection':
      return `Enlarge section (${edit.x}, ${edit.y}, ${edit.interpolate ? 'interpolate' : 'duplicate'})`;
    case 'shrink':
      return `Shrink (${edit.autoSize ? 'auto size' : 'fixed size'})`;
    case 'brush':
      return `${edit.brush === 'raise' ? 'Raise' : 'Lower'} (${edit.col}, ${edit.row})`;
    case 'smudge':
      return `Smudge (${edit.cells.length} cells)`;
    case 'verticalScale':
      return `Vertical scale ×${edit.factor}`;
    case 'offset':
      return `Offset heights ${edit.metres > 0 ? '+' : ''}${edit.metres} m`;
    case 'refine':
      return `Refine ×${edit.factor} (detail ${edit.detail} m)`;
    case 'thermalErosion':
      return `Thermal erosion (${edit.iterations} passes, ${edit.talusDeg}° talus)`;
    case 'hydraulicErosion':
      return `Hydraulic erosion (${edit.droplets} droplets per cell)`;
    case 'carve':
      return `Carve (${edit.cells.length / 3} cells)`;
    case 'water':
      return `Water (${edit.cells.length / 2} cells)`;
  }
}

/** The spacing used when a scene carries none (`grid_dx`/`grid_dy` of 0). */
export const DEFAULT_GRID_SPACING = 30;

/**
 * The document's **base** cell spacing in metres, `[dx, dy]`, with the one
 * fallback the world-space consumers share, so the mesh and the precomputes
 * never disagree. This is the base the `.V4S` header stores: Enlarge/Shrink
 * change the *effective* spacing, which every world-space consumer gets from
 * {@link effectiveGridSpacing} (terrain.md rule 8).
 */
export function gridSpacing(settings: { grid_spacing: readonly number[] }): [number, number] {
  return [
    settings.grid_spacing[0] || DEFAULT_GRID_SPACING,
    settings.grid_spacing[1] || DEFAULT_GRID_SPACING,
  ];
}

/** Cell spacing after one edit: Enlarge halves it, Shrink doubles it. */
export function spacingAfter(spacing: number, edit: TerrainEdit): number {
  switch (edit.kind) {
    case 'enlargeAll':
    case 'enlargeSection':
      return spacing / 2;
    case 'shrink':
      return spacing * 2;
    case 'refine':
      return spacing / edit.factor;
    default:
      return spacing;
  }
}

/** Cell spacing after a whole log, starting from the user's base spacing. */
export function spacingFor(base: number, edits: readonly TerrainEntry[]): number {
  return activeEdits(edits).reduce(spacingAfter, base);
}

/**
 * The edit log's resize factor (1 by default, halved per Enlarge, doubled per
 * Shrink): `spacingFor` starting from 1, so it applies to each axis alike.
 */
export function spacingFactor(edits: readonly TerrainEntry[]): number {
  return spacingFor(1, edits);
}

/** The base spacing and the edit log a derived spacing reads (a `SceneDocument` fits). */
export interface SpacingDocument {
  settings: { grid_spacing: readonly number[] };
  terrain: { edits: readonly TerrainEntry[] };
}

/**
 * The **effective** cell spacing in world metres, `[dx, dy]`, after the edit
 * log (docs/architecture.md rule 8).
 *
 * The document's `grid_spacing` is the user's *base*: Enlarge and Shrink do
 * not rewrite it, because the derived grid is rebuilt by replaying the log
 * (`terrainRuntime.ts`), which would apply the resize a second time. Every
 * world-space consumer — the renderer's chunk bounds and atmosphere, the
 * colour/shade/tree/house kernels, the wave field, the stretch valley model,
 * the topo map and the camera screens — therefore reads this derived value.
 * The edit factor is applied once, here, to both axes, so a scene whose x/y
 * spacings differ keeps its ratio.
 */
export function effectiveGridSpacing(document: SpacingDocument): [number, number] {
  const [dx, dy] = gridSpacing(document.settings);
  const factor = spacingFactor(document.terrain.edits);
  return [dx * factor, dy * factor];
}

/**
 * The canonical text of one edit. Explicit per variant so the cache key cannot
 * drift with property order.
 */
function editKey(edit: TerrainEdit): string {
  switch (edit.kind) {
    case 'fractalize':
      return `fractalize:${edit.divisor}:${edit.roughness}`;
    case 'stretch':
      return `stretch:${edit.divisor}:${valleyKey(edit.valley)}`;
    case 'smooth':
      return 'smooth';
    case 'erode':
      return `erode:${edit.iterations}`;
    case 'enlargeAll':
      return `enlargeAll:${edit.interpolate ? 1 : 0}`;
    case 'enlargeSection':
      return `enlargeSection:${edit.x}:${edit.y}:${edit.interpolate ? 1 : 0}`;
    case 'shrink':
      return `shrink:${edit.autoSize ? 1 : 0}`;
    case 'brush':
      return `brush:${edit.brush}:${edit.col}:${edit.row}`;
    case 'smudge':
      return `smudge:${edit.cells.map((cell) => `${cell.col},${cell.row}`).join(';')}`;
    case 'verticalScale':
      return `verticalScale:${edit.factor}`;
    case 'offset':
      return `offset:${edit.metres}`;
    case 'refine':
      return [
        'refine',
        edit.factor,
        edit.smoothness,
        edit.peakSharpness,
        edit.detail,
        edit.decay,
        edit.steep,
        edit.ridged,
        edit.spacing,
      ].join(':');
    case 'thermalErosion':
      return ['thermalErosion', edit.iterations, edit.talusDeg, edit.rate, edit.spacing].join(':');
    case 'hydraulicErosion':
      return [
        'hydraulicErosion',
        edit.droplets,
        edit.inertia,
        edit.capacity,
        edit.strength,
        edit.deposition,
        edit.evaporation,
        edit.radius,
        edit.spacing,
      ].join(':');
    case 'carve':
      return `carve:${edit.cells.join(',')}`;
    case 'water':
      return edit.slots
        ? `water:${edit.cells.join(',')}:${edit.slots.join(',')}`
        : `water:${edit.cells.join(',')}`;
  }
}

function valleyKey(valley: ValleyParams): string {
  return [valley.effect ? 1 : 0, valley.width, valley.strength, valley.cellX, valley.cellY].join(
    ',',
  );
}

/** The canonical text of a source. */
export function sourceKey(source: TerrainSource): string {
  if (source.kind === 'imported') {
    // The blob id is the SHA-256 of the grid bytes, so it identifies the
    // landscape exactly.
    return ['imported', source.blobId, source.width, source.height].join(':');
  }
  return [
    source.kind,
    source.seed,
    source.size,
    source.roughness,
    source.featureSize,
    source.island ? 1 : 0,
  ].join(':');
}

/** Edits whose result depends on the scene's random seed (`applyEdit`'s `seed`). */
export function editUsesSeed(edit: TerrainEdit): boolean {
  // Refine hashes the seed into its detail; without detail it ignores it.
  // Hydraulic erosion hashes it into the droplets' start positions.
  return (
    edit.kind === 'fractalize' ||
    edit.kind === 'erode' ||
    edit.kind === 'hydraulicErosion' ||
    (edit.kind === 'refine' && edit.detail > 0)
  );
}

/**
 * Canonical text of a (source, edits, seed) state. Equal keys mean "the same
 * grid", which is what the replay cache stores under. The scene seed is part
 * of the key only when an edit in the log reads it, so logs without seeded
 * edits keep their keys when the seed changes.
 */
export function terrainStateKey(
  source: TerrainSource,
  stored: readonly TerrainEntry[],
  seed = 0,
): string {
  const edits = activeEdits(stored);
  const base = `${sourceKey(source)}|${edits.map(editKey).join('|')}`;
  return edits.some(editUsesSeed) ? `${base}#seed:${seed}` : base;
}

function hex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

async function sha256(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  return hex(await crypto.subtle.digest('SHA-256', bytes));
}

/** Cache key for a state: sha256 of its canonical text. */
export function terrainStateHash(
  source: TerrainSource,
  edits: readonly TerrainEntry[],
  seed = 0,
): Promise<string> {
  return sha256(terrainStateKey(source, edits, seed));
}

/**
 * The cells an elevation export prints (rows `0..=h`, columns `0..=w`), as a
 * contiguous int16 array. This is the buffer the R6 golden sha256 covers.
 */
export function exportCells(grid: TerrainGrid): Int16Array {
  const { width, height, data } = grid;
  const stride = width + 2;
  const out = new Int16Array((width + 1) * (height + 1));
  let offset = 0;
  for (let row = 0; row <= height; row += 1) {
    const base = row * stride;
    for (let col = 0; col <= width; col += 1) {
      out[offset] = data[base + col] ?? 0;
      offset += 1;
    }
  }
  return out;
}

/**
 * sha256 of the exported grid, little-endian int16 — the value in
 * the render fixtures (`sha256`). Every target browser is
 * little-endian, so the raw `Int16Array` bytes are the file's bytes.
 */
export async function hashGrid(grid: TerrainGrid): Promise<string> {
  const cells = exportCells(grid);
  return hex(await crypto.subtle.digest('SHA-256', cells.buffer as ArrayBuffer));
}

/** The grid's elevation range over the exported cells. */
export function gridRange(grid: TerrainGrid): { min: number; max: number } {
  const cells = exportCells(grid);
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  // The working-area minimum ignores 0 and -0x8000 (the sea floor and the
  // "no data" marker), matching the renderer's  and the kernel's
  // `min_max_peak`; the maximum keeps every value. A scene whose land is all
  // below sea level still has a positive shore, so the floor never applies.
  for (const value of cells) {
    if (value < min && value !== 0 && value > -0x8000) min = value;
    if (value > max) max = value;
  }
  if (min > max) min = max;
  return cells.length === 0 ? { min: 0, max: 0 } : { min, max };
}

/**
 * Replay cache: the grid of every state the session has produced, in memory
 * and (when the browser has it) in IndexedDB, keyed by `terrainStateHash`.
 * Undo therefore costs one lookup, and a long log only replays its tail.
 */
export class TerrainReplayCache {
  private readonly memory = new Map<string, TerrainGrid>();
  private readonly memoryLimit: number;
  private readonly dbName: string;
  private db: Promise<IDBDatabase | null> | null = null;
  /**
   * The hydraulic edits' deposition maps, keyed like the grids (the state
   * right after the edit): the side output stored next to its grid.
   */
  readonly deposition: DepositionCache;

  constructor(options: { memoryLimit?: number; dbName?: string } = {}) {
    this.memoryLimit = options.memoryLimit ?? 8;
    this.dbName = options.dbName ?? 'vistascape-terrain';
    this.deposition = new DepositionCache({ dbName: `${this.dbName}-deposition` });
  }

  /** In-memory lookup (synchronous, used by undo). */
  peek(key: string): TerrainGrid | null {
    return this.memory.get(key) ?? null;
  }

  async get(key: string): Promise<TerrainGrid | null> {
    const cached = this.memory.get(key);
    if (cached) return cached;
    const db = await this.openDatabase();
    if (!db) return null;
    const stored = await readRecord(db, key);
    if (!stored) return null;
    this.remember(key, stored);
    return stored;
  }

  async set(key: string, grid: TerrainGrid): Promise<void> {
    this.remember(key, grid);
    const db = await this.openDatabase();
    if (db) await writeRecord(db, key, grid);
  }

  /** Drop everything (used when the source changes shape, e.g. a new size). */
  clear(): void {
    this.memory.clear();
    this.deposition.clear();
  }

  private remember(key: string, grid: TerrainGrid): void {
    this.memory.delete(key);
    this.memory.set(key, grid);
    while (this.memory.size > this.memoryLimit) {
      const oldest = this.memory.keys().next();
      if (oldest.done) break;
      this.memory.delete(oldest.value);
    }
  }

  private openDatabase(): Promise<IDBDatabase | null> {
    if (this.db) return this.db;
    this.db = new Promise((resolve) => {
      const factory = globalThis.indexedDB;
      if (!factory) {
        resolve(null);
        return;
      }
      const request = factory.open(this.dbName, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('grids')) db.createObjectStore('grids');
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    });
    return this.db;
  }
}

function readRecord(db: IDBDatabase, key: string): Promise<TerrainGrid | null> {
  return new Promise((resolve) => {
    const request = db.transaction('grids', 'readonly').objectStore('grids').get(key);
    request.onsuccess = () => {
      const value = request.result as
        { width: number; height: number; data: ArrayBuffer } | undefined;
      resolve(
        value
          ? { width: value.width, height: value.height, data: new Int16Array(value.data) }
          : null,
      );
    };
    request.onerror = () => resolve(null);
  });
}

function writeRecord(db: IDBDatabase, key: string, grid: TerrainGrid): Promise<void> {
  return new Promise((resolve) => {
    const data = grid.data.slice().buffer;
    const request = db
      .transaction('grids', 'readwrite')
      .objectStore('grids')
      .put({ width: grid.width, height: grid.height, data }, key);
    request.onsuccess = () => resolve();
    request.onerror = () => resolve();
  });
}

export interface ReplayResult {
  grid: TerrainGrid;
  /** Cache key of the final state. */
  key: string;
  /** How many edits the kernel had to apply (0 when the state was cached). */
  applied: number;
  /** True when a cached prefix was reused instead of regenerating. */
  fromCache: boolean;
  /**
   * The deposition map that describes `grid` (`scene/deposition.ts`): the last
   * hydraulic edit's, from the cache, or null when the log has none, a later
   * edit resized the grid, or the map is no longer cached.
   */
  deposition: DepositionMap | null;
}

/** Everything a replay needs besides the source and the log. */
export interface ReplayContext {
  kernel: TerrainKernel;
  cache: TerrainReplayCache;
  /**
   * The grid of the source state (no edits): the generator for a fractal
   * source, the decoded blob for an imported one.
   */
  loadBase: (options: {
    onProgress?: (fraction: number) => void;
    token?: number;
  }) => Promise<TerrainGrid>;
  /** The scene's random seed, used by the reseeding edits. */
  seed: number;
}

/** The one-at-a-time slot `withReplaySlot` hands out (see its own doc). */
let replayQueue: Promise<unknown> = Promise.resolve();

/**
 * Run `run` with exclusive use of the replay cache's grids.
 *
 * A replay's chain **moves** its working grids into the worker
 * (`KernelClient`'s private-grid contract) and every intermediate state is also
 * an entry of the replay cache; the sea-level pass that follows a replay moves
 * the replay's result, which is in the cache too. A second replay — or a sea
 * pass — starting while one is in flight could therefore copy a cache entry
 * whose buffer is out in the first one's call (a detached, zero-length buffer).
 * These steps take this slot in turn. The kernel computes one call at a time
 * anyway, so ordering them costs no throughput; it only stops them interleaving
 * over the cache.
 *
 * Not reentrant: `replayTerrain` already holds it, so never start a replay (or
 * take the slot again) from inside `run`.
 */
export function withReplaySlot<T>(run: () => Promise<T>): Promise<T> {
  const started = replayQueue.then(run);
  replayQueue = started.then(
    () => undefined,
    () => undefined,
  );
  return started;
}

/**
 * Replay `source` + `edits`, starting from the longest cached prefix.
 *
 * Every intermediate state is cached, so undo/redo and a repeated replay of a
 * long log cost one lookup plus the tail. Works for both sources: only
 * `loadBase` knows whether the base grid is generated or decoded from a file.
 *
 * The chain works on **one kernel-private copy** of the grid it starts from
 * (`privateGrid`): the cached entry (or the loaded base) stays readable for the
 * cache and the UI, while every edit moves the chain's own buffer into the
 * worker instead of cloning it — an N-edit replay copies the grid once, not N
 * times (8.4 MB at 2050², 33.6 MB at 4098² per copy). The results are stored in
 * the cache as usual; the last one is the caller's to publish (`shareGrid`),
 * which is why a later replay starting from it copies again.
 */
export function replayTerrain(
  source: TerrainSource,
  edits: readonly TerrainEntry[],
  context: ReplayContext,
  options: { onProgress?: (fraction: number) => void; token?: number } = {},
): Promise<ReplayResult> {
  const active = activeEdits(edits);
  return withReplaySlot(() => replay(source, active, context, options));
}

async function replay(
  source: TerrainSource,
  edits: readonly TerrainEdit[],
  context: ReplayContext,
  options: { onProgress?: (fraction: number) => void; token?: number },
): Promise<ReplayResult> {
  const { kernel, cache, loadBase, seed } = context;
  const keys: string[] = [];
  for (let length = 0; length <= edits.length; length += 1) {
    keys.push(await terrainStateHash(source, edits.slice(0, length), seed));
  }
  const finalKey = keys[keys.length - 1]!;

  let start = edits.length;
  let grid: TerrainGrid | null = null;
  while (start >= 0) {
    const cached = await cache.get(keys[start]!);
    if (cached) {
      grid = cached;
      break;
    }
    start -= 1;
  }
  const fromCache = grid !== null;
  if (!grid) {
    grid = await loadBase(options);
    await cache.set(keys[0]!, grid);
    start = 0;
  }

  let applied = 0;
  if (start < edits.length) {
    // The grid the chain starts from is the cache's entry (or the freshly
    // loaded base): both must stay readable, so the chain runs on a private
    // copy. `applyEdit` on a private grid returns a private grid, so only this
    // first copy is ever made.
    grid = kernel.privateGrid?.(grid) ?? grid;
  }
  // The long-running kinds (`kernel/editLanes.ts`) run on the generation lane
  // under the replay's token and report progress, so `cancelGeneration(token)`
  // stops them; the short kinds ignore the options.
  for (let index = start; index < edits.length; index += 1) {
    let deposition: Uint8Array | null = null;
    grid = await kernel.applyEdit(grid, seed, edits[index]!, {
      ...options,
      onDeposition: (map) => {
        deposition = map;
      },
    });
    applied += 1;
    await cache.set(keys[index + 1]!, grid);
    // A hydraulic edit's side output is stored next to its grid, under the
    // same state key (`scene/deposition.ts`).
    if (deposition) {
      await cache.deposition.set({
        key: keys[index + 1]!,
        width: grid.width,
        height: grid.height,
        data: deposition,
      });
    }
  }
  return {
    grid,
    key: finalKey,
    applied,
    fromCache,
    deposition: await depositionFor(edits, keys, grid, cache),
  };
}

/** The cached deposition map that describes `grid`, the result of `edits`. */
async function depositionFor(
  edits: readonly TerrainEdit[],
  keys: readonly string[],
  grid: TerrainGrid,
  cache: TerrainReplayCache,
): Promise<DepositionMap | null> {
  const index = depositionSourceIndex(edits);
  if (index < 0) return null;
  const map = await cache.deposition.get(keys[index + 1]!);
  return map && map.width === grid.width && map.height === grid.height ? map : null;
}
