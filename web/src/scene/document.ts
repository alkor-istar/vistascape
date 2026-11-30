/**
 * The scene document: the app's single source of truth (port-plan §4).
 *
 * It is plain JSON (`JSON.stringify` → `.vscape` / IndexedDB) plus blob
 * references: the elevation grid and the other large binary sections live in a
 * content-addressed blob store (`io/blobStore.ts`), never inside the JSON.
 *
 * Shape:
 *  - `settings`   — every catalog row of kind *setting* (`schema.gen.ts`);
 *  - `colours`    — the 256 material slots (RGB + the five attribute bytes);
 *  - `terrain`    — where the grid comes from plus the non-destructive edit log;
 *  - `objects`    — houses and placed trees read from the colour map's high byte;
 *  - `roads`      — the road cells (the colour map's low bytes 0x58–0x5b);
 *  - `trees`      — the per-zone type *list* (real state, docs/architecture.md rule 4);
 *  - `path`       — animation path nodes and the raw settings block;
 *  - `textures`   — content-hashed texture references;
 *  - `importV4s`  — everything only needed to round-trip a `.V4S` (opaque).
 *
 * Derived rows are never stored: `scene/derived.ts` recomputes them.
 */
import {
  COLOR_SLOTS,
  SCENE_DEFAULTS,
  type ColorAttributes,
  type SceneSettings,
} from './schema.gen';
import {
  GRID_SIZES,
  gridSizeFor,
  type FeatureSize,
  type GeneratedSource,
  type ImportedSource,
  type StretchParams,
  type TerrainEdit,
  type TerrainSource,
} from './terrain';

export type { GeneratedSource, ImportedSource, TerrainEdit, TerrainSource };

/** Document format tag; bumped when the shape changes incompatibly. */
export const SCENE_FORMAT = 'vistascape/1' as const;

export type SceneFormat = typeof SCENE_FORMAT;

/** One material colour slot: true-colour RGB plus the attribute bytes. */
export interface ColourSlot {
  rgb: [number, number, number];
  attributes: ColorAttributes;
}

/** The 256 colour slots, indexed by the renderer's colour-table slot. */
export interface ColoursState {
  slots: ColourSlot[];
}

/**
 * The terrain a document carries: where the grid comes from plus the ordered
 * edit log. The grid itself is derived (`scene/terrainRuntime.ts`), never
 * stored — an imported grid lives in the blob store, a generated one is
 * replayed from its parameters (port-plan §4).
 */
export interface TerrainState {
  source: TerrainSource;
  edits: TerrainEdit[];
  /**
   * The Enhanced, non-destructive Stretch parameter: the feature size the
   * derived grid is warped with at replay time, without an entry in `edits`.
   * Absent in Classic scenes (and in documents saved before this field); a
   * `.V4S` export carries no field for it.
   */
  stretch?: StretchParams;
  /**
   * Where a landscape imported into a **larger, fixed-size grid** was placed:
   * the working cell (`[column, row]`) of the imported grid's first sample
   * (docs/architecture.md, original tile picker
   * ). `[0, 0]` — or absent — means "the source is the whole grid".
   *
   * The placement is **baked into the grid at import time**, exactly as the
   * original copies the file's rows into the current grid and saves the
   * result, so the derived grid already *is* the world. This field records the
   * provenance so the topo map can outline the placed region and a
   * `.vscape` round trip keeps it; nothing renders or exports from it.
   */
  origin?: [number, number];
}

/** The imported landscape's placement origin, `[0, 0]` when it is the whole grid. */
export function terrainOrigin(terrain: Pick<TerrainState, 'origin'>): [number, number] {
  const origin = terrain.origin;
  if (!origin) return [0, 0];
  return [Math.trunc(numberOr(origin[0], 0)), Math.trunc(numberOr(origin[1], 0))];
}

/** The four road colour slots `0x58..=0x5b` (`road1`..`road4`). */
const ROAD_SLOT_FIRST = 0x58;
const ROAD_SLOT_LAST = 0x5b;
/** The slot a Road click paints (the renderer writes the whole word `0x0058`). */
export const DEFAULT_ROAD_SLOT = ROAD_SLOT_FIRST;

/** The slot a Placement Water click paints (O5: the renderer writes `0x0033`). */
export const WATER_PAINT_SLOT = 0x33;
/** The slot a Placement Beach click paints (O5: the renderer writes `0x0032`). */
export const BEACH_PAINT_SLOT = 0x32;
/**
 * The whole-word zero the renderer's one-cell delete writes (O11): the cell
 * loses its object *and* its ground/water slot. VistaScape keeps it as a
 * `PaintedCell` whose slot is 0, so the low byte reaches the colour map and the
 * `.V4S` export like every other paint.
 */
export const CLEARED_PAINT_SLOT = 0;

/** True when `slot` is one of the four road colour slots (objects.md rule 2). */
export function isRoadSlot(slot: number): boolean {
  return slot >= ROAD_SLOT_FIRST && slot <= ROAD_SLOT_LAST;
}

/** True when two grid cells are the same cell (objects and roads are per cell). */
export function sameCell(a: readonly [number, number], b: readonly [number, number]): boolean {
  return a[0] === b[0] && a[1] === b[1];
}

/**
 * One road cell: a terrain cell painted with a road colour slot. Roads are not
 * objects — the renderer stores a road as the colour map's *low* byte and
 * clears the high one (objects.md rules 1–2) — so the document keeps them as a
 * cell list and the colour-map precompute overlays them like the sea-level
 * water slots.
 */
export interface RoadCell {
  /** Grid cell `[column, row]`, in buffer coordinates (`0..w` × `0..h`). */
  cell: [number, number];
  /** Terrain colour slot, `0x58..=0x5b`; a Road click paints 0x58. */
  slot: number;
}

/**
 * One cell painted by the Placement screen's Water or Beach tool: the
 * original writes the whole colour-map word `0x0033` (water1) or `0x0032`
 * (beach), clearing the high byte, and **keeps it through "Erase all"** —
 * water and beach are terrain colour slots, not user objects (O5, O6). The
 * document keeps them as a cell list, like roads, so the colour-map overlay
 * carries them into both the render and the `.V4S` colour map. A `.V4S` import
 * does not rebuild the list: the renderer has no record either, and its saved
 * colour map carries the slots (a recolour drops them, as the renderer's
 * Erase all does).
 *
 * `slot` 0 is the one-cell delete's whole-word write (O11): the cell's slot is
 * gone, not the cell's default ground slot.
 */
export interface PaintedCell {
  /** Grid cell `[column, row]`, in buffer coordinates (`0..w` × `0..h`). */
  cell: [number, number];
  /** Terrain colour slot: `0x33` (water1), `0x32` (beach) or 0 (cleared). */
  slot: number;
}

/** A house or a placed tree: a colour-map cell with an object code. */
export interface SceneObject {
  type: 'house1' | 'house2' | 'house3' | 'house4' | 'palm' | 'oak' | 'cactus' | 'pine';
  /** Grid cell, `[column, row]`. */
  cell: [number, number];
  /** Rotation in degrees (0 = the renderer's fixed orientation). */
  rotation: number;
}

/**
 * Tree state that is not a setting: the per-zone type list, four slots per
 * zone. The zone *mask* (`settings.tree_zone_types`) and the densities
 * (`settings.tree_density`) live in `settings`; the list is separate state
 * because `TreeNone` clears the masks without rebuilding it (docs/architecture.md rule 4).
 */
export interface TreesState {
  /** 16 entries: zone 1..4 × slot 0..3, each a type bit (1/2/4/8 or 0). */
  zoneLists: number[];
}

/** One animation path node (docs/formats/v4s.md "Path"). */
export interface PathNode {
  x: number;
  y: number;
  z: number;
  targetX: number;
  targetY: number;
  targetZ: number;
  speed: number;
  /** 0 = none, 1 = set, 2 = un-set (G2). */
  targetState: number;
  roll: number;
  rollAux: number;
}

export interface PathState {
  /**
   * The 19 settings dwords that follow the node count (offsets +0x04…+0x4c),
   * kept raw: only +0x30 (index 11, the speed) is identified, and the last
   * word is a float (`1.0` = 0x3f800000 in every bundled scene).
   */
  settingsWords: number[];
  nodes: PathNode[];
}

/** A texture reference: the renderer path as a hint plus a content hash. */
export interface TextureRef {
  /** Colour slot the texture belongs to (the `.V4S` texture table index). */
  slot: number;
  /** Path as typed in the renderer, kept as a hint for re-export. */
  name: string;
  /** Blob id of the decoded RGBA level 0, when the texture is embedded. */
  blobId: string | null;
  width: number;
  height: number;
  /** UV-jitter amplitude; 100 is the renderer's default. */
  deformation: number;
}

/**
 * A background or foreground overlay image (Image screen, docs/architecture.md rule 10):
 * the decoded RGBA pixels in the blob store plus the size the compositor needs.
 * The `.V4S` stores only the file *name* (`importV4s.backgroundName` /
 * `foregroundName`), so `name` here is the hint that lets the image be found
 * again in the install directory; the enable flag is `settings.background` /
 * `settings.foreground`.
 */
export interface SceneImageRef {
  /** Blob id of the decoded RGBA8 pixels, top-down, `width * height * 4` bytes. */
  blobId: string;
  width: number;
  height: number;
  /** Path the image was loaded from (install-relative, or the picked file name). */
  name: string;
}

/** The two overlay images the renderer composites around the sweep. */
export interface SceneImages {
  background: SceneImageRef | null;
  foreground: SceneImageRef | null;
}

/** Sections of a `.V4S` that an export can include or omit. */
export type V4sSection =
  | 'colors'
  | 'attributes'
  | 'objects'
  | 'heights'
  | 'colormap'
  | 'shademap'
  | 'palette'
  | 'clouds'
  | 'cloud_colors'
  | 'background_name'
  | 'foreground_name'
  | 'path';

/**
 * The derived values a `.V4S` stores, as the file had them. The per-zone tree
 * type lists are not here: they are real document state (`trees.zoneLists`),
 * because `TreeNone` clears the masks without rebuilding them (docs/architecture.md
 * rule 4).
 */
export interface V4sDerivedValues {
  sunPos: [number, number, number];
  cloudThresholds: [number, number];
  treeMeans: [number, number];
  texturePresets: [number, number];
  imageBuffer: [number, number];
}

/** The inputs those derived values were computed from, at import time. */
export interface V4sDerivedInputs {
  sun: [number, number, number];
  cloud: [number, number];
  trees: { density: number[]; size: number[] };
  textureLevel: number;
  imageSize: [number, number];
}

/**
 * Opaque `.V4S` round-trip state: the header fields no setting owns, the
 * sections the document does not model yet, and the derived values as stored
 * (recomputing them can differ in the last f32 bit, see `scene/v4s.ts`).
 */
export interface V4sImport {
  /** On-disk variant the document was imported from. */
  variant: 'vp4' | 'vista';
  /** Header fields with no setting row (format/ui/unused/dropped + offsets). */
  header: Record<string, number | string>;
  /** Non-zero header bytes outside the field table, hex keyed by offset. */
  headerExtra: Record<string, string>;
  /** Which sections the file had; an export writes exactly these. */
  sections: Partial<Record<V4sSection, boolean>>;
  derived: V4sDerivedValues;
  derivedInputs: V4sDerivedInputs;
  /** Blobs for the sections the document does not model yet. */
  colormapBlobId: string | null;
  shademapBlobId: string | null;
  cloudBlobId: string | null;
  /** 256 × `[0, R, G, B]`; null when the file has no palette section. */
  palette: number[][] | null;
  /** 256 × `[B, G, R, A]` (the renderer's `0xAARRGGBB` dwords). */
  cloudColours: number[][] | null;
  /**
   * The cloud table inputs when `cloudColours` was read (coverage, sharpness,
   * edge brightness, cloud colour R/G/B): while they are unchanged the export
   * writes the file's table as is, otherwise it rebuilds it. Absent in
   * documents saved before this field existed (the table is then rebuilt).
   */
  cloudColourInputs?: number[];
  /**
   * `colorInputsKey` of the settings the document was imported with, when the
   * file stored a colour map: while the settings still match, the renderer
   * uses that map instead of recomputing it (`scene/colorInputs.ts`). Absent
   * in documents saved before this field existed (the map is recomputed).
   */
  colorInputs?: string;
  /**
   * The elevation range the renderer's globals hold after this load
   * ( max,  min), when it differs from the grid's: a file
   * with a settings block is not rescanned, so the *previous* landscape's range
   * stays. `readSceneDocument` fills it from the open session at load
   * (`currentElevationRange`, 1/240 on a fresh start) and
   * `storedElevationRange` stops using it once the landscape is edited,
   * generated, re-scanned (sea level) or vertically scaled. Used by the leaf
   * zone picker and the kernel colour pass (`ColorParams::stored_range`).
   */
  loaderRange?: [number, number];
  /** The per-slot texture table (`.V4S` "objects" section) as hex. */
  objectsRaw: string | null;
  /**
   * `textureTableKey(document.textures)` at import time. While it still
   * matches and the imported table is names-only, an export writes the
   * section back verbatim, so the renderer's unused level-1..8 pointer bytes
   * survive (`scene/v4s.ts`). Absent in documents saved before this field.
   */
  textureKey?: string | null;
  backgroundName: string | null;
  foregroundName: string | null;
  backgroundNameRaw: string | null;
  foregroundNameRaw: string | null;
  /**
   * The vertical scale and sea level the file's grid already has baked in
   * (terrain.md rule 2: the renderer applies both destructively). On load the
   * port's non-destructive settings restart at 1 and 0 (LoadLandscape resets
   * them, parameters.md); export writes these values back, combined with any
   * change made since. Absent in documents saved before this field existed.
   */
  applied?: { verticalScale: number; seaLevel: number };
}

/** The scene document. */
export interface SceneDocument {
  format: SceneFormat;
  settings: SceneSettings;
  colours: ColoursState;
  terrain: TerrainState;
  objects: SceneObject[];
  /** The road cells: colour-map low bytes `0x58..=0x5b` on export. */
  roads: RoadCell[];
  /**
   * Cells painted by the Placement Water/Beach tools: colour-map low bytes
   * `0x33`/`0x32`. Not user objects, so "Erase all" keeps them (O5, O6).
   */
  paints: PaintedCell[];
  trees: TreesState;
  path: PathState;
  textures: TextureRef[];
  /**
   * The cloud density bitmap the user loaded or generated: a blob id for
   * a 256 × 256 byte pattern. Imported scenes keep theirs in
   * `importV4s.cloudBlobId`; this field takes precedence when set.
   */
  cloudPatternBlobId: string | null;
  /**
   * The Image screen's overlay images. Null means "no image";
   * `settings.background`/`settings.foreground` are the enable flags.
   */
  images: SceneImages;
  importV4s: V4sImport | null;
}

/** The path settings block every bundled scene carries (raw dwords). */
export const DEFAULT_PATH_SETTINGS_WORDS: readonly number[] = [
  0, 0, 1, 1, 0, 0, 1, 2, 0, 1, 200, 3000, 10, 100, 15, 20, 0, 30, 0x3f800000,
];

/** Index of the path speed inside `PathState.settingsWords` (offset +0x30). */
export const PATH_SPEED_WORD = 11;

/** A zeroed colour slot. */
function emptySlot(): ColourSlot {
  return {
    rgb: [0, 0, 0],
    attributes: {
      phong_intensity: 0,
      phong_sharpness: 0,
      flare_intensity: 0,
      flare_radius: 0,
      roughness: 0,
    },
  };
}

/** The 256 default colour slots (the catalog's named slots, the rest black). */
export function defaultColours(): ColoursState {
  const slots: ColourSlot[] = Array.from({ length: 256 }, emptySlot);
  for (const row of COLOR_SLOTS) {
    slots[row.slot] = {
      rgb: [...row.default] as [number, number, number],
      attributes: { ...row.defaultAttributes },
    };
  }
  return { slots };
}

/** Deep copy of the catalog defaults (settings arrays are mutable tuples). */
export function defaultSettings(): SceneSettings {
  return structuredClone(SCENE_DEFAULTS);
}

/**
 * The compiled-in default document: catalog defaults plus a generated fractal
 * landscape whose parameters come from the settings. The grid itself is
 * derived when the user presses Generate (or a file is opened), so a fresh
 * document is "source parameters, no grid yet".
 */
export function createDefaultDocument(): SceneDocument {
  const settings = defaultSettings();
  return {
    format: SCENE_FORMAT,
    settings,
    colours: defaultColours(),
    terrain: {
      source: generatedSourceFromSettings(settings),
      edits: [],
      origin: [0, 0],
    },
    objects: [],
    roads: [],
    paints: [],
    trees: { zoneLists: zoneListsFor(settings.tree_zone_types) },
    path: { settingsWords: [...DEFAULT_PATH_SETTINGS_WORDS], nodes: [] },
    // A new scene starts untextured: the renderer falls back to the colour
    // slots, exactly like the reference port (bundled maps are opt-in).
    textures: [],
    cloudPatternBlobId: null,
    images: { background: null, foreground: null },
    importV4s: null,
  };
}

/**
 * The generation parameters the settings describe: what Create ▶ Generate
 * commits, and what a `.V4S` without an elevation section implies.
 */
export function generatedSourceFromSettings(settings: SceneSettings): GeneratedSource {
  return {
    kind: 'generated',
    seed: settings.random_seed,
    size: gridSizeFor(settings.grid_size),
    roughness: settings.fractal_dimension,
    featureSize: featureSizeOr(settings.fractal_divisor, 1),
    island: settings.island_mode === 1,
  };
}

/**
 * Rebuild a zone's four type slots from its mask (docs/architecture.md rule 4): 0 types →
 * four zeros; 1 → four copies; 2 → `a,a,b,b`; 3 → `a,b,c,c`; 4 → `1,2,4,8`.
 */
export function zoneList(mask: number): number[] {
  const types = [1, 2, 4, 8].filter((bit) => (mask & bit) !== 0);
  switch (types.length) {
    case 0:
      return [0, 0, 0, 0];
    case 1:
      return [types[0]!, types[0]!, types[0]!, types[0]!];
    case 2:
      return [types[0]!, types[0]!, types[1]!, types[1]!];
    case 3:
      return [types[0]!, types[1]!, types[2]!, types[2]!];
    default:
      return [1, 2, 4, 8];
  }
}

/** The 16 zone-list slots for the four zone masks. */
export function zoneListsFor(masks: readonly number[]): number[] {
  return masks.flatMap((mask) => zoneList(mask));
}

/** The edit kinds the log understands (anything else is dropped on load). */
const EDIT_KINDS: ReadonlySet<string> = new Set([
  'fractalize',
  'stretch',
  'smooth',
  'erode',
  'enlargeAll',
  'enlargeSection',
  'shrink',
  'brush',
  'smudge',
  'verticalScale',
  'carve',
  'water',
]);

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function isGridSize(value: unknown): value is GeneratedSource['size'] {
  return typeof value === 'string' && value in GRID_SIZES;
}

function featureSizeOr(value: unknown, fallback: FeatureSize): FeatureSize {
  return value === 2 || value === 4 || value === 8 ? value : value === 1 ? 1 : fallback;
}

/**
 * Read a terrain source from a stored document, including the oldest shape
 * (`divisor`/`islandMode`) and a source missing its newer fields.
 */
function migrateSource(raw: unknown, settings: SceneSettings): TerrainSource {
  const value = (raw ?? {}) as Record<string, unknown>;
  if (value.kind === 'imported' && typeof value.blobId === 'string') {
    return {
      kind: 'imported',
      blobId: value.blobId,
      width: numberOr(value.width, settings.grid_size[0]),
      height: numberOr(value.height, settings.grid_size[1]),
      minElevation: numberOr(value.minElevation, 0),
      maxElevation: numberOr(value.maxElevation, 0),
    };
  }
  const fallback = generatedSourceFromSettings(settings);
  return {
    kind: 'generated',
    seed: numberOr(value.seed, fallback.seed),
    size: isGridSize(value.size) ? value.size : fallback.size,
    roughness: numberOr(value.roughness, fallback.roughness),
    featureSize: featureSizeOr(value.featureSize ?? value.divisor, fallback.featureSize),
    island: typeof value.island === 'boolean' ? value.island : value.islandMode === true,
  };
}

/** Read the persistent Stretch parameter; anything but a feature size is dropped. */
function migrateStretch(raw: unknown): StretchParams | undefined {
  const object = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : null;
  const divisor = typeof raw === 'number' ? raw : object?.divisor;
  if (!(divisor === 1 || divisor === 2 || divisor === 4 || divisor === 8)) return undefined;
  const after = object?.afterEdit;
  return typeof after === 'number' && Number.isInteger(after) && after >= 0
    ? { divisor, afterEdit: after }
    : { divisor };
}

/** Read the terrain block: the source plus the edit log, dropping junk edits. */
function migrateTerrain(raw: unknown, settings: SceneSettings): TerrainState {
  const value = (raw ?? {}) as {
    source?: unknown;
    edits?: unknown;
    origin?: unknown;
    stretch?: unknown;
  };
  const edits = Array.isArray(value.edits)
    ? (value.edits.filter(
        (edit) =>
          typeof edit === 'object' &&
          edit !== null &&
          EDIT_KINDS.has(String((edit as { kind?: unknown }).kind)),
      ) as TerrainEdit[])
    : [];
  const origin = Array.isArray(value.origin)
    ? terrainOrigin({ origin: value.origin as [number, number] })
    : undefined;
  const stretch = migrateStretch(value.stretch);
  const terrain: TerrainState = { source: migrateSource(value.source, settings), edits };
  // Absent and [0, 0] mean the same (the source is the whole grid); the field
  // is kept absent so a document that never used a placement round-trips
  // unchanged.
  if (origin) terrain.origin = origin;
  if (stretch) terrain.stretch = stretch;
  return terrain;
}

/** One stored overlay image, or null when it is missing or malformed. */
function migrateImageRef(raw: unknown): SceneImageRef | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const value = raw as Partial<SceneImageRef>;
  if (typeof value.blobId !== 'string' || value.blobId === '') return null;
  const width = numberOr(value.width, 0);
  const height = numberOr(value.height, 0);
  if (width <= 0 || height <= 0) return null;
  return {
    blobId: value.blobId,
    width: Math.round(width),
    height: Math.round(height),
    name: typeof value.name === 'string' ? value.name : '',
  };
}

/** Read the overlay images; older documents have none. */
function migrateImages(raw: unknown): SceneImages {
  const value = (raw ?? {}) as { background?: unknown; foreground?: unknown };
  return {
    background: migrateImageRef(value.background),
    foreground: migrateImageRef(value.foreground),
  };
}

/**
 * Read the road list, dropping entries that are not a `[column, row]` cell with
 * a road slot (a stored document can carry anything).
 */
function migrateRoads(raw: unknown): RoadCell[] {
  if (!Array.isArray(raw)) return [];
  const roads: RoadCell[] = [];
  for (const entry of raw) {
    const value = (entry ?? {}) as Partial<RoadCell>;
    const cell = value.cell;
    if (!Array.isArray(cell) || cell.length !== 2) continue;
    const [col, row] = cell;
    if (!Number.isInteger(col) || !Number.isInteger(row)) continue;
    const slot = Math.trunc(numberOr(value.slot, DEFAULT_ROAD_SLOT));
    if (!isRoadSlot(slot)) continue;
    roads.push({ cell: [col, row], slot });
  }
  return roads;
}

/**
 * Read the water/beach paint list, dropping entries that are not a
 * `[column, row]` cell with a water or beach slot or the one-cell delete's
 * cleared slot 0 (a stored document can carry anything). Only the slots the
 * tools write are accepted.
 */
function migratePaints(raw: unknown): PaintedCell[] {
  if (!Array.isArray(raw)) return [];
  const paints: PaintedCell[] = [];
  for (const entry of raw) {
    const value = (entry ?? {}) as Partial<PaintedCell>;
    const cell = value.cell;
    if (!Array.isArray(cell) || cell.length !== 2) continue;
    const [col, row] = cell;
    if (!Number.isInteger(col) || !Number.isInteger(row)) continue;
    const slot = Math.trunc(numberOr(value.slot, -1));
    if (slot !== CLEARED_PAINT_SLOT && slot !== WATER_PAINT_SLOT && slot !== BEACH_PAINT_SLOT)
      continue;
    paints.push({ cell: [col, row], slot });
  }
  return paints;
}

/**
 * Bring a parsed document up to the current format. Unknown or newer formats
 * are rejected instead of being half-read.
 */
export function migrateDocument(raw: unknown): SceneDocument {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('scene document is not an object');
  }
  const document = raw as Partial<SceneDocument>;
  if (document.format !== SCENE_FORMAT) {
    throw new Error(
      `unsupported scene format ${String(document.format)} (this build reads ${SCENE_FORMAT})`,
    );
  }
  const base = createDefaultDocument();
  const settings = { ...base.settings, ...document.settings };
  return {
    ...base,
    ...document,
    format: SCENE_FORMAT,
    settings,
    colours: document.colours ?? base.colours,
    terrain: migrateTerrain(document.terrain, settings),
    objects: document.objects ?? [],
    roads: migrateRoads(document.roads),
    paints: migratePaints(document.paints),
    trees: document.trees ?? base.trees,
    path: {
      settingsWords: document.path?.settingsWords ?? base.path.settingsWords,
      nodes: document.path?.nodes ?? [],
    },
    textures: document.textures ?? [],
    cloudPatternBlobId: document.cloudPatternBlobId ?? null,
    images: migrateImages(document.images),
    importV4s: document.importV4s ?? null,
  };
}
