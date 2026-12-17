/**
 * `.V4S` / `.SCM` / Vista `.DEM` ↔ scene document.
 *
 * The Rust kernel does the byte work (`parse_v4s` / `write_v4s` in
 * `src/kernel`); this module maps its parsed structure onto the document:
 *
 *  - header fields → `settings` (every catalog row of kind *setting*),
 *    colours/attributes → `colours`, elevation → the terrain blob,
 *    colour-map high bytes → `objects[]`, the path section → `path`;
 *  - everything else (format/ui/unused/dropped fields, palette, cloud bitmap,
 *    the texture table, the background/foreground names) → `importV4s`, so an
 *    export reproduces the file.
 *
 * Export is the inverse. Integer header fields are truncated (`ftol`) exactly
 * where the format stores ints. Derived fields are recomputed from the settings
 * unless their inputs are unchanged since import, in which case the file's own
 * values are written back: recomputing `sun_pos` from azimuth/declination in
 * f64 differs from the renderer's in the last f32 bit.
 *
 * Layout: docs/formats/v4s.md, docs/formats/scm.md, docs/formats/dem.md.
 */
import type { BlobStore } from '@/io/blobStore';
import { getKernelClient } from '@/kernel/singleton';
import type { TextureMipChain, TextureTableEntry } from '@/kernel/client';
import { activeEdits, effectiveGridSpacing, gridSpacing, type TerrainGrid } from './terrain';

import {
  cloudColourTable,
  cloudThresholds,
  imageBuffer,
  sunVector,
  texturePresets,
  treeMeans,
} from './derived';
import {
  createDefaultDocument,
  generatedSourceFromSettings,
  isRoadSlot,
  type ColoursState,
  type PaintedCell,
  type PathNode,
  type PathState,
  type RoadCell,
  type SceneDocument,
  type SceneObject,
  type TextureRef,
  type V4sDerivedInputs,
  type V4sDerivedValues,
  type V4sImport,
  type V4sSection,
} from './document';
import {
  DERIVED_ROWS,
  PARAMETER_ROWS,
  SETTING_ROWS,
  type SceneSettings,
  type V4sFieldRef,
} from './schema.gen';
import { colorInputsKey, SCRIPT_START_RANGE } from './colorInputs';
import { editVerticalScale, rawSeaLevel, settingVerticalScale } from './verticalScale';
import { USER_TREE_BASE, USER_TREE_SPECIES } from './treeLayer';

/** Element type of a grid payload (little-endian in the container). */
export type GridDtype = 'i16' | 'u8';

/** One grid section as the kernel hands it over. */
export interface ParsedGrid {
  name: string;
  dtype: GridDtype;
  width: number;
  height: number;
  /** Row-major payload: i16 little-endian, or u8. */
  data: Uint8Array;
}

/** The JSON meta block of the kernel's scene container. */
export interface V4sMeta {
  format: 'vp4' | 'vista';
  header: Record<string, number | string>;
  header_extra: Record<string, string>;
  file_size: number;
  colors?: { entries: number[][] };
  attributes?: { entries: number[][] };
  palette?: number[][];
  cloud_colors?: number[][];
  objects_raw?: string;
  background_name?: string;
  foreground_name?: string;
  background_name_raw?: string;
  foreground_name_raw?: string;
  path_raw?: string;
  path_nodes?: number;
}

/** A parsed scene: the meta block plus its grids. */
export interface ParsedV4s {
  meta: V4sMeta;
  grids: ParsedGrid[];
}

interface GridDescriptor {
  name: string;
  dtype: GridDtype;
  width: number;
  height: number;
  byte_length: number;
}

/** Split the kernel's container (4-byte JSON length + JSON + payloads). */
export function parseContainer(bytes: Uint8Array): ParsedV4s {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const metaLength = view.getUint32(0, true);
  const text = new TextDecoder().decode(bytes.subarray(4, 4 + metaLength));
  const meta = JSON.parse(text) as V4sMeta & { grids?: GridDescriptor[] };
  const descriptors = meta.grids ?? [];
  delete meta.grids;
  const grids: ParsedGrid[] = [];
  let at = 4 + metaLength;
  for (const descriptor of descriptors) {
    // Copied, not a view: a payload can start on an odd byte, and the grids are
    // read as Int16Array.
    const data = bytes.slice(at, at + descriptor.byte_length);
    grids.push({
      name: descriptor.name,
      dtype: descriptor.dtype,
      width: descriptor.width,
      height: descriptor.height,
      data,
    });
    at += descriptor.byte_length;
  }
  return { meta, grids };
}

/** Rebuild the kernel's container from a parsed scene. */
export function buildContainer(parsed: ParsedV4s): Uint8Array {
  const descriptors: GridDescriptor[] = parsed.grids.map((grid) => ({
    name: grid.name,
    dtype: grid.dtype,
    width: grid.width,
    height: grid.height,
    byte_length: grid.data.byteLength,
  }));
  const meta = { ...parsed.meta, grids: descriptors };
  const text = new TextEncoder().encode(JSON.stringify(meta));
  const total =
    4 + text.byteLength + parsed.grids.reduce((sum, grid) => sum + grid.data.byteLength, 0);
  const out = new Uint8Array(total);
  new DataView(out.buffer).setUint32(0, text.byteLength, true);
  out.set(text, 4);
  let at = 4 + text.byteLength;
  for (const grid of parsed.grids) {
    out.set(grid.data, at);
    at += grid.data.byteLength;
  }
  return out;
}

// --- header key ownership --------------------------------------------------

const SETTING_HEADER_KEYS = new Set(
  Object.values(SETTING_ROWS).flatMap((row) => row.v4s.map((field) => field.key)),
);

const DERIVED_HEADER_KEYS = new Set(
  DERIVED_ROWS.flatMap((row) => row.v4s.map((field) => field.key)),
);

/**
 * Float header fields the renderer keeps in an integer global, so the value is
 * truncated before it is stored (parameters.md `camera_height`).
 */
const TRUNCATING_FLOAT_FIELDS = new Set(['camera_height']);

/**
 * The flags dword a Vista ("Vista DEM File") export writes at 0x84. The
 * legacy saver always writes this constant: bit 0
 * marks the landscape + section offsets, bits 1-3 mark the parameter blocks
 * (camera, sky/trees/image, valley/trees/palette) that loader the implementation reads
 * only when their bit is set. Writing 1 (as VistaScape 3's startup.v4s does)
 * makes the renderer ignore the whole camera/parameter block.
 */
export const VISTA_HEADER_FLAGS = 0x8000001f; // 2147483679

/**
 * Header fields of a brand-new scene: the catalog defaults of every non-setting
 * row, plus the few dwords only the Vista variant has (docs/formats/v4s.md
 * "Write-only dwords"). A fresh Vista document has no imported header to carry
 * them, so / — the shade-reference/exposure-scale pair —
 * take the renderer's compiled-in `.data` value (248).
 */
export function defaultHeaderFields(
  variant: 'vp4' | 'vista' = 'vp4',
): Record<string, number | string> {
  const header: Record<string, number | string> = {
    magic: variant === 'vista' ? 'Vista DEM File' : 'VP4 DEM File',
    name: '',
    description: '',
  };
  for (const row of PARAMETER_ROWS) {
    if (row.kind === 'setting' || row.kind === 'derived') continue;
    const values = Array.isArray(row.default) ? row.default : [row.default];
    row.v4s.forEach((field, index) => {
      const value = values[index];
      header[field.key] = typeof value === 'number' || typeof value === 'string' ? value : 0;
    });
  }
  header.compression = variant === 'vista' ? 0 : 1;
  header.has_landscape = 1;
  header.version = 1;
  if (variant === 'vista') {
    // Imported Vista files carry these when their block-3 flag is set; this is
    // the fallback for a save whose source had no parameter block (e.g. a
    // heights-only `.DEM` or VistaScape 3's `startup.v4s`).
    header.unused_header_d = 248;
    header.unused_header_e = 248;
  }
  return header;
}

// --- derived values --------------------------------------------------------

/** The inputs the stored derived values depend on. */
export function derivedInputs(settings: SceneSettings): V4sDerivedInputs {
  return {
    sun: [settings.sun_azimuth, settings.sun_declination, 1.5e11],
    cloud: [settings.cloud_coverage, settings.cloud_sharpness],
    trees: { density: [...settings.tree_density], size: [...settings.tree_size] },
    textureLevel: settings.texture_mode_level[1],
    imageSize: [...settings.image_size],
  };
}

/**
 * Recompute every stored derived value from the settings, with the variant's
 * rounding for the tree means (the legacy saver truncates, the VP4 saver rounds;
 * `derived.ts::treeMeans`).
 */
export function derivedValues(
  settings: SceneSettings,
  variant: 'vp4' | 'vista' = 'vp4',
): V4sDerivedValues {
  return {
    sunPos: sunVector(settings.sun_azimuth, settings.sun_declination, 1.5e11),
    cloudThresholds: cloudThresholds(settings.cloud_coverage, settings.cloud_sharpness),
    treeMeans: treeMeans(settings.tree_density, settings.tree_size, variant),
    texturePresets: texturePresets(settings.texture_mode_level[1]),
    imageBuffer: imageBuffer(settings.image_size[0], settings.image_size[1]),
  };
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The derived values to write: the imported ones while their inputs are
 * untouched (the renderer's f64→f32 rounding is not reproducible), recomputed
 * as soon as an input changes.
 */
export function resolveDerived(
  document: SceneDocument,
  variant: 'vp4' | 'vista' = document.importV4s?.variant ?? 'vp4',
): V4sDerivedValues {
  const computed = derivedValues(document.settings, variant);
  const imported = document.importV4s;
  if (!imported) return computed;
  const inputs = derivedInputs(document.settings);
  const before = imported.derivedInputs;
  return {
    sunPos: sameJson(inputs.sun, before.sun) ? imported.derived.sunPos : computed.sunPos,
    cloudThresholds: sameJson(inputs.cloud, before.cloud)
      ? imported.derived.cloudThresholds
      : computed.cloudThresholds,
    // The tree means are the one derived pair whose formula depends on the
    // container: a stored Vista-value must not be written into a VP4 file.
    treeMeans:
      imported.variant === variant && sameJson(inputs.trees, before.trees)
        ? imported.derived.treeMeans
        : computed.treeMeans,
    texturePresets: sameJson(inputs.textureLevel, before.textureLevel)
      ? imported.derived.texturePresets
      : computed.texturePresets,
    imageBuffer: sameJson(inputs.imageSize, before.imageSize)
      ? imported.derived.imageBuffer
      : computed.imageBuffer,
  };
}

// --- path section ----------------------------------------------------------

const PATH_NODE_SIZE = 0x28;
const PATH_NODE_SLOTS = 1000;

/** Parse the raw path section (settings block + node array). */
export function parsePathSection(raw: Uint8Array): PathState {
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const count = Math.min(Math.max(view.getInt32(0, true), 0), PATH_NODE_SLOTS);
  const settingsWords: number[] = [];
  for (let i = 0; i < 19; i += 1) settingsWords.push(view.getInt32(4 + i * 4, true));
  const nodes: PathNode[] = [];
  for (let i = 0; i < count; i += 1) {
    const base = 0x50 + i * PATH_NODE_SIZE;
    nodes.push({
      x: view.getFloat32(base + 0x00, true),
      y: view.getFloat32(base + 0x04, true),
      z: view.getFloat32(base + 0x08, true),
      targetX: view.getFloat32(base + 0x0c, true),
      targetY: view.getFloat32(base + 0x10, true),
      targetZ: view.getFloat32(base + 0x14, true),
      speed: view.getFloat32(base + 0x18, true),
      targetState: view.getInt32(base + 0x1c, true),
      roll: view.getInt32(base + 0x20, true),
      rollAux: view.getInt32(base + 0x24, true),
    });
  }
  return { settingsWords, nodes };
}

/** Encode the path section: node count, 19 settings dwords, 1000 node slots. */
export function encodePathSection(path: PathState): Uint8Array {
  const raw = new Uint8Array(0x50 + PATH_NODE_SLOTS * PATH_NODE_SIZE);
  const view = new DataView(raw.buffer);
  const nodes = path.nodes.slice(0, PATH_NODE_SLOTS);
  view.setInt32(0, nodes.length, true);
  for (let i = 0; i < 19; i += 1) {
    view.setInt32(4 + i * 4, path.settingsWords[i] ?? 0, true);
  }
  nodes.forEach((node, i) => {
    const base = 0x50 + i * PATH_NODE_SIZE;
    view.setFloat32(base + 0x00, node.x, true);
    view.setFloat32(base + 0x04, node.y, true);
    view.setFloat32(base + 0x08, node.z, true);
    view.setFloat32(base + 0x0c, node.targetX, true);
    view.setFloat32(base + 0x10, node.targetY, true);
    view.setFloat32(base + 0x14, node.targetZ, true);
    view.setFloat32(base + 0x18, node.speed, true);
    view.setInt32(base + 0x1c, node.targetState, true);
    view.setInt32(base + 0x20, node.roll, true);
    view.setInt32(base + 0x24, node.rollAux, true);
  });
  return raw;
}

// --- colour map objects ----------------------------------------------------

const HOUSE_CODES: Record<number, SceneObject['type']> = {
  0x48: 'house1',
  0x49: 'house2',
  0x4a: 'house3',
  0x4b: 'house4',
};

/** The user-placed tree codes, from the shared species order (`0x3c..=0x3f`). */
const TREE_CODES: Record<number, SceneObject['type']> = Object.fromEntries(
  USER_TREE_SPECIES.map((type, index) => [USER_TREE_BASE + index, type]),
) as Record<number, SceneObject['type']>;

/**
 * Houses and placed trees are colour-map cells whose high byte carries the
 * object code (objects.md rule 1); the low byte stays the terrain slot.
 */
export function objectsFromColormap(grid: ParsedGrid): SceneObject[] {
  const words = new Int16Array(grid.data.buffer, grid.data.byteOffset, grid.width * grid.height);
  const objects: SceneObject[] = [];
  for (let row = 0; row < grid.height; row += 1) {
    for (let col = 0; col < grid.width; col += 1) {
      const code = (words[row * grid.width + col]! >> 8) & 0xff;
      const type = HOUSE_CODES[code] ?? TREE_CODES[code];
      if (type) objects.push({ type, cell: [col, row], rotation: 0 });
    }
  }
  return objects;
}

/**
 * The road cells: a colour-map **low** byte in `0x58..=0x5b` is one of the four
 * road slots, i.e. a cell a Road click painted (objects.md rule 2). A road cell's
 * high byte is normally 0 (the Road tool writes the whole word `0x0058`), but a
 * cell whose high byte carries an object code still reads as a road here — the
 * export writes it back unchanged.
 */
export function roadsFromColormap(grid: ParsedGrid): RoadCell[] {
  const words = new Int16Array(grid.data.buffer, grid.data.byteOffset, grid.width * grid.height);
  const roads: RoadCell[] = [];
  for (let row = 0; row < grid.height; row += 1) {
    for (let col = 0; col < grid.width; col += 1) {
      const slot = words[row * grid.width + col]! & 0xff;
      if (isRoadSlot(slot)) roads.push({ cell: [col, row], slot });
    }
  }
  return roads;
}

/** Elevation range of an int16 height grid. */
export function elevationRange(grid: ParsedGrid): { min: number; max: number } {
  const values = new Int16Array(grid.data.buffer, grid.data.byteOffset, grid.width * grid.height);
  let min = Infinity;
  let max = -Infinity;
  for (const value of values) {
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return values.length === 0 ? { min: 0, max: 0 } : { min, max };
}

// --- cloud section -----------------------------------------------------------

/** The cloud colour slot (parameters.md §Colours). */
const CLOUD_SLOT = 0x4c;
/** The cloud bitmap is 256 × 256 bytes (cld.md). */
const CLOUD_PATTERN_SIZE = 256;

/** What the cloud table is built from: coverage, sharpness, edge, R, G, B. */
export function cloudColourInputs(document: SceneDocument): number[] {
  const settings = document.settings;
  const rgb = document.colours.slots[CLOUD_SLOT]?.rgb ?? [0, 0, 0];
  return [
    settings.cloud_coverage,
    settings.cloud_sharpness,
    settings.cloud_edge_brightness,
    rgb[0] ?? 0,
    rgb[1] ?? 0,
    rgb[2] ?? 0,
  ];
}

/**
 * The `cloud_colors` section to write: the file's own table while its inputs
 * are unchanged since import (an unedited scene round-trips byte-identically),
 * otherwise the table rebuilt from the current coverage, sharpness, edge
 * brightness and cloud colour — the one the renderer uses — as the renderer's
 * `0xAARRGGBB` dwords, i.e. `[B, G, R, A]` bytes.
 */
export function cloudColoursForExport(document: SceneDocument): number[][] {
  const imported = document.importV4s;
  const inputs = cloudColourInputs(document);
  if (imported?.cloudColours && sameJson(imported.cloudColourInputs, inputs)) {
    return imported.cloudColours;
  }
  const [coverage, sharpness, edge, r, g, b] = inputs as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const table = cloudColourTable(coverage, sharpness, edge, [r, g, b]);
  const entries: number[][] = [];
  for (let i = 0; i < 256; i += 1) {
    entries.push([table[i * 4 + 2]!, table[i * 4 + 1]!, table[i * 4]!, table[i * 4 + 3]!]);
  }
  return entries;
}

// --- import ----------------------------------------------------------------

/** One hex digit's value (`0-9`, `a-f`, `A-F`). */
function hexNibble(code: number): number {
  return code <= 0x39 ? code - 0x30 : (code | 0x20) - 0x57;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = (hexNibble(hex.charCodeAt(i * 2)) << 4) | hexNibble(hex.charCodeAt(i * 2 + 1));
  }
  return out;
}

// --- the texture table (the `.V4S` "objects" section) ----------------------

/** Bytes per texture-table entry (`0x194`, docs/architecture.md rule 1). */
export const TEXTURE_ENTRY_STRIDE = 0x194;
/** Entries in the table, one per colour slot. */
export const TEXTURE_TABLE_ENTRIES = 256;
/** Bytes of the table that starts the section; the pixel blobs follow it. */
export const TEXTURE_TABLE_BYTES = TEXTURE_TABLE_ENTRIES * TEXTURE_ENTRY_STRIDE;

/** Mip levels per texture (; `MIP_LEVELS` in `kernel/src/textures.rs`). */
export const TEXTURE_MIP_LEVELS = 9;
/** The Deformation  initialises every entry to (docs/architecture.md rule 1). */
export const TEXTURE_DEFORM_DEFAULT = 100;

/** The kernel calls the texture-table import and the embedded writer need (a test seam). */
export interface TextureTableKernel {
  parseTextureTable(data: Uint8Array): Promise<TextureTableEntry[]>;
  decodeTextureBlob(data: Uint8Array, slot: number, sectionStart: number): Promise<TextureMipChain>;
  textureMips(data: Uint8Array, width: number, height: number): Promise<TextureMipChain>;
}

let textureTableKernel: TextureTableKernel | null = null;

/** Test seam: swap the kernel (the app uses the worker client). */
export function setTextureTableKernel(next: TextureTableKernel | null): void {
  textureTableKernel = next;
}

function getTextureTableKernel(): TextureTableKernel {
  textureTableKernel ??= getKernelClient();
  return textureTableKernel;
}

/**
 * The `.V4S` "objects" section as document texture references
 * (docs/formats/v4s.md §Textures section, docs/architecture.md rules 1, 3).
 *
 * Every entry with a name becomes a `TextureRef`. An entry that also carries
 * embedded pixels (level-0 size and blob offset both non-zero) has its level 0
 * decoded by the kernel and stored as a blob, so the texture library can load
 * it without the install directory; a names-only entry keeps `blobId` null and
 * is resolved by name at render time.
 *
 * `sectionStart` is the file offset the section was read from (the header's
 * `ofs_objects`): the level-0 records hold *file* offsets, and the blobs are
 * packed one per embedded slot, so the kernel needs the section's position to
 * find each slot's own blob. 0 suits a section that starts at byte 0 of
 * `section` (a table this port built).
 */
export async function texturesFromObjectsSection(
  section: Uint8Array,
  blobs: BlobStore,
  sectionStart = 0,
): Promise<TextureRef[]> {
  if (section.length < TEXTURE_TABLE_BYTES) return [];
  const kernel = getTextureTableKernel();
  const entries = await kernel.parseTextureTable(section.slice(0, TEXTURE_TABLE_BYTES));
  const textures: TextureRef[] = [];
  for (const [slot, entry] of entries.entries()) {
    if (!entry.name) continue;
    const level0 = entry.levels[0];
    const width = level0?.width ?? 0;
    const height = level0?.height ?? 0;
    const embedded = level0 !== undefined && level0.size > 0 && level0.offset > 0;
    let blobId: string | null = null;
    if (embedded) {
      try {
        const mips = await kernel.decodeTextureBlob(section, slot, sectionStart);
        blobId = await blobs.put(mips.pixels.slice(0, width * height * 4));
      } catch {
        // A corrupt blob leaves a names-only reference: the library then tries
        // the install directory and skips the slot when that fails too.
        blobId = null;
      }
    }
    textures.push({ slot, name: entry.name, blobId, width, height, deformation: entry.deform });
  }
  return textures;
}

/**
 * A canonical key for the document's texture table: its name, slot, pixels
 * reference, size and Deformation. The import stores it in
 * `importV4s.textureKey`; while it still matches, an export of a **names-only**
 * imported section is written back verbatim, so the renderer's junk level-1..8
 * pointer bytes survive a round trip (they have no meaning, but a byte-identical
 * round trip compares whole files).
 */
export function textureTableKey(textures: readonly TextureRef[]): string {
  return JSON.stringify(
    textures.map((texture) => [
      texture.slot,
      texture.name,
      texture.blobId,
      texture.width,
      texture.height,
      texture.deformation,
    ]),
  );
}

/** True when a section's table carries at least one embedded pixel blob. */
function hasEmbeddedPixels(section: Uint8Array): boolean {
  if (section.length < TEXTURE_TABLE_BYTES) return false;
  const view = new DataView(section.buffer, section.byteOffset, section.byteLength);
  for (let slot = 0; slot < TEXTURE_TABLE_ENTRIES; slot += 1) {
    if (view.getInt32(slot * TEXTURE_ENTRY_STRIDE + 0x10c, true) > 0) return true;
  }
  return false;
}

/** `A<<24 | R<<16 | G<<8 | B` little-endian words from top-down RGBA8 pixels. */
function argbWords(rgba: Uint8Array): Uint8Array {
  const words = new Uint8Array(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    words[i] = rgba[i + 2] ?? 0;
    words[i + 1] = rgba[i + 1] ?? 0;
    words[i + 2] = rgba[i] ?? 0;
    words[i + 3] = rgba[i + 3] ?? 0;
  }
  return words;
}

/** A level's nominal dimension: halving with a floor of 1, 0 for an unknown size. */
function storedLevelSize(size: number, level: number): number {
  return size > 0 ? Math.max(1, size >> level) : 0;
}

/** One `TextureRef` with its pixels to write, in slot order. */
interface EmbeddedTexture {
  texture: TextureRef;
  levels: { width: number; height: number; words: Uint8Array }[];
  /** Bytes inside the blob: `ptr[k]` for k ≥ 1, and level 0's block offset. */
  offsets: number[];
  /** Bytes reserved for the blob: the renderer's `w·h·6`, or the chain if longer. */
  arena: number;
  /** Where the blob starts inside the section (`0x19400` + this = level 0's pointer). */
  at: number;
}

/**
 * The `.V4S` "objects" section for the document's textures: the 0x19400-byte
 * per-slot table, then the pixel blobs of the entries being embedded
 * (docs/formats/v4s.md §Textures section, objects.md rule 7).
 *
 * With no `embed` map this is the renderer's "Names only" save (flag, level-0
 * size and blob offset zeroed; Deformation, path and level-0 dimensions kept).
 * With `embed` (slot → the level-0 RGBA pixels, which the document keeps in the
 * blob store) each listed slot is written the way "Embed textures" does:
 *
 *  - flag = the slot index, `+0x10c` = `w·h·6`, so the level records and the
 *    blob area follow the table;
 *  - nine level records with dims halving to a floor of 1 and pointers at the
 *    cumulative `4·wᵢ·hᵢ` of the chain, so they are contiguous;
 *  - the chain itself from the kernel's `textureMips` (, the
 *    alpha-weighted 2×2 box, verified against the renderer's chains);
 *  - each blob reserves `w·h·6` bytes — the renderer writes that whole arena
 *    (G1: consecutive blobs are exactly `size` apart and the space past the
 *    chain is zero), so a re-export lands on the renderer's offsets.
 *
 * **Level-0 pointers are section-relative** (`0x19400 + blob offset`): the
 * section's own file offset is only known when the kernel serialises it, and
 * `write_vp4` adds it (`textures::relocate_level0_pointers`). The renderer
 * stores the absolute file offset.
 *
 * An entry with no `blobId`, or whose pixels are not in `embed`, is written
 * names-only; the second case is reported, because the export silently loses
 * pixels it was asked to embed.
 */
export async function objectsSectionFromTextures(
  textures: readonly TextureRef[],
  embed?: ReadonlyMap<number, Uint8Array> | null,
): Promise<Uint8Array> {
  const named = textures
    .filter(
      (texture) => texture.name !== '' && texture.slot >= 0 && texture.slot < TEXTURE_TABLE_ENTRIES,
    )
    .sort((left, right) => left.slot - right.slot);

  const kernel = embed ? getTextureTableKernel() : null;
  const blobs: EmbeddedTexture[] = [];
  let arena = 0;
  for (const texture of named) {
    const pixels = kernel ? embed?.get(texture.slot) : undefined;
    if (!pixels) {
      if (kernel && texture.blobId) {
        console.warn(
          `.V4S export: texture slot 0x${texture.slot.toString(16)} (${texture.name}) has no ` +
            'pixels in the blob store; saved names-only',
        );
      }
      continue;
    }
    const size = texture.width * texture.height * 4;
    if (texture.width <= 0 || texture.height <= 0 || pixels.length !== size) {
      console.warn(
        `.V4S export: texture slot 0x${texture.slot.toString(16)} (${texture.name}) has ` +
          `${pixels.length} level-0 bytes, expected ${texture.width}×${texture.height}×4; saved names-only`,
      );
      continue;
    }
    let chain: TextureMipChain;
    try {
      chain = await kernel!.textureMips(pixels, texture.width, texture.height);
    } catch (cause) {
      console.warn(
        `.V4S export: texture slot 0x${texture.slot.toString(16)} (${texture.name}) has no mip ` +
          `chain (${String(cause)}); saved names-only`,
      );
      continue;
    }
    const levels: EmbeddedTexture['levels'] = [];
    const offsets: number[] = [];
    let at = 0;
    for (let level = 0; level < TEXTURE_MIP_LEVELS; level += 1) {
      const width = chain.widths[level] ?? 1;
      const height = chain.heights[level] ?? 1;
      const bytes = width * height * 4;
      levels.push({ width, height, words: argbWords(chain.pixels.subarray(at, at + bytes)) });
      offsets.push(at);
      at += bytes;
    }
    blobs.push({
      texture,
      levels,
      offsets,
      arena: Math.max(texture.width * texture.height * 6, at),
      at: arena,
    });
    arena += blobs[blobs.length - 1]!.arena;
  }

  const section = new Uint8Array(TEXTURE_TABLE_BYTES + arena);
  const view = new DataView(section.buffer);
  // The table's initial state: every slot at the default
  // Deformation, the four road slots at 0. The renderer's saver writes the
  // whole table, so an unnamed slot carries 100 (0 for roads) — G1's files
  // have exactly that.
  for (let slot = 0; slot < TEXTURE_TABLE_ENTRIES; slot += 1) {
    view.setInt16(
      slot * TEXTURE_ENTRY_STRIDE + 2,
      isRoadSlot(slot) ? 0 : TEXTURE_DEFORM_DEFAULT,
      true,
    );
  }
  for (const texture of named) {
    const base = texture.slot * TEXTURE_ENTRY_STRIDE;
    view.setInt16(base + 2, texture.deformation, true);
    // Latin-1, one byte per code point (`?` above U+00FF), the encoding the
    // kernel's `parse_texture_table` decodes and `header::string_to_latin1`
    // writes; at most 0xff bytes so the 0x100-byte field keeps its NUL.
    const name = Array.from(texture.name).slice(0, 0xff);
    name.forEach((char, i) => {
      const code = char.codePointAt(0) ?? 0x3f;
      section[base + 4 + i] = code < 0x100 ? code : 0x3f;
    });
    // All nine level dimensions, as both G1 saves carry them: a names-only
    // entry keeps them too, so the loader knows the map's size by name. An
    // embedded entry's chain below repeats the same floor halving.
    for (let level = 0; level < TEXTURE_MIP_LEVELS; level += 1) {
      const record = base + 0x104 + level * 0x10;
      view.setInt32(record, storedLevelSize(texture.width, level), true);
      view.setInt32(record + 4, storedLevelSize(texture.height, level), true);
    }
  }
  for (const blob of blobs) {
    const base = blob.texture.slot * TEXTURE_ENTRY_STRIDE;
    section[base] = blob.texture.slot;
    view.setInt32(base + 0x10c, blob.texture.width * blob.texture.height * 6, true);
    blob.levels.forEach((level, index) => {
      const record = base + 0x104 + index * 0x10;
      view.setInt32(record, level.width, true);
      view.setInt32(record + 4, level.height, true);
      // Level 0's pointer is section-relative; the later levels' are inside
      // the blob, which is what the loader adds the blob base to.
      const pointer = index === 0 ? TEXTURE_TABLE_BYTES + blob.at : blob.offsets[index]!;
      view.setInt32(record + 0xc, pointer, true);
      section.set(level.words, TEXTURE_TABLE_BYTES + blob.at + blob.offsets[index]!);
    });
  }
  return section;
}

/**
 * The level-0 pixels an "Embed textures" export writes, keyed by slot: the
 * blob store's copy of each reference. A reference whose blob is gone is left
 * out, and the writer then saves that slot names-only.
 */
async function texturePixelsForExport(
  textures: readonly TextureRef[],
  blobs: BlobStore,
): Promise<Map<number, Uint8Array>> {
  const pixels = new Map<number, Uint8Array>();
  for (const texture of textures) {
    if (!texture.blobId) continue;
    const data = await blobs.get(texture.blobId);
    if (data) pixels.set(texture.slot, data);
  }
  return pixels;
}

function gridOf(parsed: ParsedV4s, name: string): ParsedGrid | undefined {
  return parsed.grids.find((grid) => grid.name === name);
}

/**
 * The colour table and the per-slot attributes from a file, over `base`'s
 * slots. A VP4 file carries all 256 entries of both; a Vista colour map may
 * carry colours only, and then `base`'s attributes stay.
 */
function coloursFromParsed(parsed: ParsedV4s, base: ColoursState): ColoursState {
  const slots = base.slots.map((slot) => ({
    ...slot,
    rgb: [...slot.rgb] as [number, number, number],
  }));
  const colours: ColoursState = { slots };
  const entries = parsed.meta.colors?.entries;
  if (entries) {
    entries.forEach((entry, index) => {
      const slot = colours.slots[index];
      if (slot) slot.rgb = [entry[1] ?? 0, entry[2] ?? 0, entry[3] ?? 0];
    });
  }
  const attributes = parsed.meta.attributes?.entries;
  if (attributes) {
    attributes.forEach((entry, index) => {
      const slot = colours.slots[index];
      if (!slot) return;
      slot.attributes = {
        phong_intensity: entry[0] ?? 0,
        phong_sharpness: entry[1] ?? 0,
        flare_intensity: entry[2] ?? 0,
        flare_radius: entry[3] ?? 0,
        roughness: entry[4] ?? 0,
      };
    });
  }
  return colours;
}

/**
 * Apply a colour scheme the way the renderer's **File ▸ Load Color Scheme**
 * does (F5 probe, 2026-11-25): only the colour table and the attributes are
 * read — every header setting, the background name, the terrain, the objects
 * and the path stay as they are. (The script command `LoadLandscape <file>.SCM`
 * is different: it applies every header field; see `documentFromV4s`.)
 */
export function applyColourScheme(parsed: ParsedV4s, base: SceneDocument): SceneDocument {
  const document = structuredClone(base);
  document.colours = colourSchemeColours(parsed, document.colours);
  return document;
}

/**
 * The colour part of `applyColourScheme` alone: the scheme's colour table and
 * attributes over `base` (the open scene's colours). The File menu applies
 * this to the *live* document, so edits made while the file was being parsed
 * survive and only the colours area of the undo step changes.
 */
export function colourSchemeColours(parsed: ParsedV4s, base: ColoursState): ColoursState {
  return coloursFromParsed(parsed, base);
}

/**
 * Map a parsed `.V4S`/`.SCM`/`.DEM` onto a document.
 *
 * `base` is the document the file's settings are applied to: a colour scheme
 * (`.SCM`) keeps the current landscape, so the caller passes the open document.
 */
export async function documentFromV4s(
  parsed: ParsedV4s,
  blobs: BlobStore,
  base?: SceneDocument,
): Promise<SceneDocument> {
  const document = base ? structuredClone(base) : createDefaultDocument();
  const header = parsed.meta.header;

  // Settings: every catalog row of kind *setting*, in field order.
  const settings = document.settings as unknown as Record<string, unknown>;
  for (const row of Object.values(SETTING_ROWS)) {
    if (row.v4s.length === 0) continue;
    const values = row.v4s.map((field) => header[field.key]);
    // A field the file does not carry (a Vista parameter block whose flags bit
    // is clear, or a field the Vista variant has no slot for) is absent from the
    // parsed header: keep the compiled-in default, exactly as the renderer does.
    // `cliff_strata` is the case to be careful with: a Vista file never has it,
    // and the renderer's compiled-in value is 1 (colour by slope), not 2 —
    // docs/architecture.md rule 2. A VP4 file's stored value still wins.
    if (values.some((value) => value === undefined)) continue;
    settings[row.id] = row.v4s.length === 1 ? values[0] : values;
  }

  // Colours and attributes (all 256 slots; the file is authoritative).
  document.colours = coloursFromParsed(parsed, document.colours);

  // Terrain: the elevation grid becomes a blob; a scheme has none.
  const heights = gridOf(parsed, 'heights');
  if (heights) {
    const range = elevationRange(heights);
    document.terrain = {
      source: {
        kind: 'imported',
        blobId: await blobs.put(heights.data),
        width: heights.width,
        height: heights.height,
        minElevation: range.min,
        maxElevation: range.max,
      },
      edits: [],
    };
  }

  // Objects: the colour map's high bytes; roads: its road slots (low bytes).
  const colormap = gridOf(parsed, 'colormap');
  document.objects = colormap ? objectsFromColormap(colormap) : [];
  document.roads = colormap ? roadsFromColormap(colormap) : [];

  // Textures: the "objects" section's 256-slot table (docs/architecture.md rule 1).
  const objectsRaw = parsed.meta.objects_raw;
  document.textures = objectsRaw
    ? await texturesFromObjectsSection(
        hexToBytes(objectsRaw),
        blobs,
        Number(header.ofs_objects ?? 0),
      )
    : [];

  // Trees: the per-zone type list is real state (docs/architecture.md rule 4). The file's
  // list fields are *derived* (the renderer writes them from the zone masks at
  // save time) and a scene without a settings block carries none — in that case
  // the lists keep the compiled-in default (oak everywhere), which is what the
  // original does: the render fixtures loads startup.v4s, clears the masks
  // and still renders oak.
  const zoneLists: number[] = [];
  let listsInFile = false;
  for (let zone = 1; zone <= 4; zone += 1) {
    for (let slot = 0; slot < 4; slot += 1) {
      const value = header[`tree_zone${zone}_list_${slot}`];
      if (typeof value === 'number') listsInFile = true;
      zoneLists.push(typeof value === 'number' ? value : 0);
    }
  }
  if (listsInFile) document.trees = { zoneLists };

  // Path.
  const pathRaw = parsed.meta.path_raw;
  document.path = pathRaw
    ? parsePathSection(hexToBytes(pathRaw))
    : { settingsWords: [...document.path.settingsWords], nodes: [] };

  // Everything else, for the export.
  const importHeader: Record<string, number | string> = {};
  for (const [key, value] of Object.entries(header)) {
    if (DERIVED_HEADER_KEYS.has(key)) continue;
    // Settings are re-derived from the document on export.
    if (SETTING_HEADER_KEYS.has(key)) continue;
    importHeader[key] = value;
  }

  const sections: Partial<Record<V4sSection, boolean>> = {
    colors: Boolean(parsed.meta.colors),
    attributes: Boolean(parsed.meta.attributes),
    objects: parsed.meta.objects_raw !== undefined,
    heights: Boolean(heights),
    colormap: Boolean(colormap),
    shademap: Boolean(gridOf(parsed, 'shademap')),
    palette: Boolean(parsed.meta.palette),
    clouds: Boolean(gridOf(parsed, 'clouds')),
    cloud_colors: Boolean(parsed.meta.cloud_colors),
    background_name: parsed.meta.background_name !== undefined,
    foreground_name: parsed.meta.foreground_name !== undefined,
    path: pathRaw !== undefined,
  };

  const clouds = gridOf(parsed, 'clouds');
  const shademap = gridOf(parsed, 'shademap');
  // The stored derived values are kept only while their inputs are unchanged
  // (the renderer's f64→f32 rounding is not reproducible). A Vista file whose
  // parameter block is absent has none, so fall back to the computed values
  // rather than writing zeros back.
  const computedDerived = derivedValues(document.settings, parsed.meta.format);
  const storedDerived = (keys: readonly string[]): number[] | null =>
    keys.every((key) => typeof header[key] === 'number')
      ? keys.map((key) => Number(header[key]))
      : null;
  const importV4s: V4sImport = {
    variant: parsed.meta.format,
    header: importHeader,
    headerExtra: parsed.meta.header_extra,
    sections,
    derived: {
      sunPos:
        (storedDerived(['sun_pos_x', 'sun_pos_y', 'sun_pos_z']) as
          [number, number, number] | null) ?? computedDerived.sunPos,
      cloudThresholds:
        (storedDerived(['cloud_threshold_lo', 'cloud_threshold_hi']) as [number, number] | null) ??
        computedDerived.cloudThresholds,
      treeMeans:
        (storedDerived(['tree_density_mean', 'tree_size_mean']) as [number, number] | null) ??
        computedDerived.treeMeans,
      texturePresets:
        (storedDerived(['texture_preset_a', 'texture_preset_b']) as [number, number] | null) ??
        computedDerived.texturePresets,
      imageBuffer:
        (storedDerived(['image_buffer_w', 'image_buffer_h']) as [number, number] | null) ??
        computedDerived.imageBuffer,
    },
    derivedInputs: derivedInputs(document.settings),
    colormapBlobId: colormap ? await blobs.put(colormap.data) : null,
    shademapBlobId: shademap ? await blobs.put(shademap.data) : null,
    cloudBlobId: clouds ? await blobs.put(clouds.data) : null,
    palette: parsed.meta.palette ?? null,
    cloudColours: parsed.meta.cloud_colors ?? null,
    cloudColourInputs: cloudColourInputs(document),
    objectsRaw: objectsRaw ?? null,
    textureKey: objectsRaw ? textureTableKey(document.textures) : null,
    backgroundName: parsed.meta.background_name ?? null,
    foregroundName: parsed.meta.foreground_name ?? null,
    backgroundNameRaw: parsed.meta.background_name_raw ?? null,
    foregroundNameRaw: parsed.meta.foreground_name_raw ?? null,
  };
  if (base && !heights) {
    // A colour scheme (scm.md): settings, colours and the background change;
    // the open landscape's terrain, objects, roads, path and the opaque
    // sections it will be saved with (colour/shade maps, clouds, palette) stay.
    document.objects = base.objects;
    document.roads = base.roads;
    document.textures = base.textures;
    document.path = base.path;
    // The scheme's vertical scale / sea level describe its own grid's baked-in
    // edits (terrain.md rule 2), not an edit to the open landscape.
    document.settings.vertical_scale = base.settings.vertical_scale;
    document.settings.sea_level = base.settings.sea_level;
    document.importV4s = base.importV4s
      ? {
          ...base.importV4s,
          backgroundName: importV4s.backgroundName ?? base.importV4s.backgroundName,
          backgroundNameRaw: importV4s.backgroundName
            ? importV4s.backgroundNameRaw
            : base.importV4s.backgroundNameRaw,
          sections: {
            ...base.importV4s.sections,
            background_name:
              Boolean(base.importV4s.sections.background_name) || importV4s.backgroundName !== null,
          },
          // The scheme's header values belong to its settings.
          derived: importV4s.derived,
          derivedInputs: importV4s.derivedInputs,
        }
      : null;
    return document;
  }
  if (!heights) {
    // No elevation section: the file's own generation settings describe the
    // landscape (the default document was built from default settings).
    document.terrain = { source: generatedSourceFromSettings(document.settings), edits: [] };
  }
  // The grid already carries the file's vertical scale and sea level, so the
  // non-destructive settings over it restart at identity (parameters.md:
  // LoadLandscape resets both). `applied` records what the rows encode: the
  // header's vertical scale is written back as the base of the export's total,
  // and the sea level — which no loader applies — is not re-applied. An export
  // that changes the scale bakes it into the rows (`bakeVerticalScale`).
  importV4s.applied = {
    verticalScale: document.settings.vertical_scale,
    seaLevel: document.settings.sea_level,
  };
  document.settings.vertical_scale = 1;
  document.settings.sea_level = 0;
  // The settings the stored colour map stands for (after the resets above,
  // which describe the same grid).
  if (colormap) importV4s.colorInputs = colorInputsKey(document.settings);
  // A file with a settings block is not rescanned by the renderer's loader:
  // the elevation range stays the previous landscape's (colorInputs.ts).
  if (heights && typeof header.snow_line === 'number') {
    importV4s.loaderRange = [...SCRIPT_START_RANGE];
  }
  document.importV4s = importV4s;
  return document;
}

// --- export ----------------------------------------------------------------

function fieldValue(field: V4sFieldRef, value: unknown): number | string {
  if (field.type.startsWith('char')) return String(value ?? '');
  const numeric = Number(value ?? 0);
  if (field.type === 'u8') return Math.min(255, Math.max(0, Math.trunc(numeric)));
  if (field.type === 'i32') return Math.trunc(numeric);
  if (TRUNCATING_FLOAT_FIELDS.has(field.key)) return Math.trunc(numeric);
  return numeric;
}

export interface V4sExportOptions {
  /**
   * Which optional sections to write. Defaults to the sections the document
   * was imported with (so a `.SCM` stays a `.SCM`); a fresh document writes
   * everything it has.
   */
  sections?: Partial<Record<V4sSection, boolean>>;
  /**
   * The container variant to write. Defaults to **VP4**, the format the
   * expected `Save Landscape` and `Save Color Scheme` writers
   * produce even for a document opened from a Vista-format file. Exporting a
   * Vista import as Vista would silently drop the per-slot colour attributes
   * (the Vista header has no attribute section) and every VP4-only header
   * field (`phong`, `exposure`, `waves`, …), which the renderer then cannot
   * see. `Save Elevations Only` passes the document's own variant instead
   * (`elevationOnlyOptions`), since a `.DEM` landscape is the Vista container.
   */
  variant?: 'vp4' | 'vista';
  /**
   * The header's `has_landscape` flag. Defaults to 1 from
   * `defaultHeaderFields`; only an export in the document's own variant keeps
   * an imported value (the cross-variant carry drops the key), and a Vista
   * write then overwrites it with `VISTA_HEADER_FLAGS`. A colour scheme export
   * passes `false` (scm.md).
   */
  hasLandscape?: boolean;
  /**
   * The current elevation grid (the terrain runtime's derived grid). Required
   * to write the elevation section when the document's terrain is not an
   * unedited import: a generated landscape, one with edits in its log, or one
   * with a sea level (the section carries the sunk grid, see `heightsFromBlob`).
   */
  grid?: TerrainGrid | null;
  /**
   * The generated cloud pattern the renderer uses when the document has no
   * pattern blob (`cloud_size`, seed 123456 — `scene/cloudPattern.ts`).
   * Written as the `clouds` section when that section is exported.
   */
  cloudPattern?: Uint8Array | null;
  /**
   * The terrain runtime's water overlay (`waterSlots`: 0x32–0x37 per buffer
   * sample, 0 for land) for `grid`. Written into the colour-map section so the
   * water survives the round trip.
   */
  waterSlots?: Uint8Array | null;
  /**
   * The full colour map (`colorMaps`' slot per buffer sample) for `grid`: the
   * land slots when the section has to be built from scratch (no imported
   * colour map, or a resized grid), and the post-cliff slot at a water/beach
   * overlay cell whose steep beach the cliff pass rewrote (the imported-blob
   * path would otherwise keep 0x32 — W8). Optional: without it the land slots
   * are written as 0 and the overlay's own slots are kept.
   */
  colorMap?: Uint8Array | null;
  /**
   * The tree layer's placement codes for `grid` (`maps.trees.codes`,
   * `(h+1) * (w+1)` bytes), written into the high bytes of a colour map this
   * export builds. The renderer's saver runs the colour pass (its Trees pass
   * included) when the map is stale, so its high bytes carry the auto trees;
   * without them a reloaded export would draw none (TR12). Only the auto codes
   * `0x22..=0x25` are written: user trees and houses come from `objects`.
   */
  treeCodes?: Uint8Array | null;
  /**
   * The live derived shade map (`colorMaps`' `shade`, one 16-bit word per
   * buffer sample) for `grid`. The T5 bake rewrites the exported heights, so
   * the imported shade map no longer describes them; a resized grid invalidates
   * it for the same reason. When one of those is true the section carries this
   * map (the one the render used) instead of an absent/stale imported blob.
   * Without a grid change the imported blob is still written, so a no-op export
   * stays byte-identical. Optional: without it the old fallback applies.
   */
  shadeMap?: Uint16Array | null;
  /**
   * The road cells to write; defaults to the document's.
   */
  roads?: readonly RoadCell[] | null;
  /**
   * The Water/Beach paint cells to write; defaults to the document's.
   */
  paints?: readonly PaintedCell[] | null;
  /**
   * Save the texture pixels with the table (the renderer's "Embed textures"
   * answer) instead of names only. The pixels come from the blob store, so they
   * travel with a scene opened from another machine. Default false.
   */
  embedTextures?: boolean;
}

/**
 * The renderer's `VerticalScale` bake: `z = (int16)ftol(z · k)`,
 * i.e. truncate toward zero and store back as int16 (the value wraps — the
 * manual's "tops above 32,767 m … calderas"). `-0x8000` is the "unset" sentinel
 * the loop skips, so it survives a scale unchanged.
 *
 * VistaScape keeps `vertical_scale` as a render-time parameter over a raw grid
 * (terrain.md rule 2), so an exported elevation section must apply it here or
 * the rows would disagree with the header — the renderer has no such
 * distinction: its stored heights *are* the scaled ones
 * (docs/formats/v4s.md, docs/architecture.md).
 *
 * `scale` is the *incremental* factor (the document's setting). A file's rows
 * are already baked at `V4sImport.applied.verticalScale`, so applying that
 * again would double-bake.
 */
export function bakeVerticalScale(data: Uint8Array, scale: number): Uint8Array {
  if (scale === 1 || !Number.isFinite(scale)) return data;
  const samples = data.byteLength >> 1;
  const source = new Int16Array(samples);
  // Copy through a byte view so an unaligned or odd-offset payload is fine.
  new Uint8Array(source.buffer).set(data.subarray(0, samples * 2));
  const out = new Uint8Array(samples * 2);
  const target = new Int16Array(out.buffer);
  for (let index = 0; index < samples; index += 1) {
    const value = source[index] ?? 0;
    // Int16Array assignment wraps modulo 2^16, like the renderer's store into
    // a `short`; Math.trunc is C's float→int (toward zero) for negatives too.
    target[index] = value === -0x8000 ? value : Math.trunc(value * scale);
  }
  return out;
}

/**
 * True when the elevation section can come straight from the imported blob:
 * an unedited import with no sea level of its own. A sea level sinks the grid
 * (the renderer bakes it in), so the section must carry the derived grid, and
 * the header records the total as already applied (`V4sImport.applied`). The
 * level is world metres converted to a raw sink (W10): a sub-raw sea
 * (`round(sea / vertical_scale) === 0`) skips the kernel pass and leaves the
 * imported rows untouched, so the blob is still the right section.
 */
function heightsFromBlob(document: SceneDocument): boolean {
  return (
    document.terrain.source.kind === 'imported' &&
    activeEdits(document.terrain.edits).length === 0 &&
    rawSeaLevel(document.settings.sea_level, settingVerticalScale(document)) === 0
  );
}

/** True when the overlay marks at least one water/beach cell. */
function hasWater(slots: Uint8Array | null | undefined): slots is Uint8Array {
  if (!slots) return false;
  for (const slot of slots) if (slot !== 0) return true;
  return false;
}

/** The object code each placed object writes into the colour map's high byte. */
const OBJECT_CODES: Record<SceneObject['type'], number> = Object.fromEntries(
  [...Object.entries(HOUSE_CODES), ...Object.entries(TREE_CODES)].map(([code, type]) => [
    type,
    Number(code),
  ]),
) as Record<SceneObject['type'], number>;

/**
 * Write the objects' codes into a colour map's high bytes, keeping the low
 * (terrain) byte (objects.md rule 1: a House click replaces the high byte only).
 * Painted *after* the roads, so a house on a road cell keeps the road's slot.
 */
function paintObjects(
  words: Uint16Array,
  width: number,
  height: number,
  objects: readonly SceneObject[],
): void {
  for (const object of objects) {
    const [col, row] = object.cell;
    if (col < 0 || row < 0 || col >= width || row >= height) continue;
    const code = OBJECT_CODES[object.type];
    if (code === undefined) continue;
    words[row * width + col] = ((words[row * width + col] ?? 0) & 0xff) | (code << 8);
  }
}

/**
 * Write the road cells (and the Water/Beach paint cells) into a colour map: the
 * low byte is the slot and the high byte is cleared, because those clicks write
 * the whole word — `0x0058`, `0x0033`, `0x0032` (objects.md rule 1, O5). A
 * paint with slot 0 is the one-cell delete and writes `0x0000` (O11).
 * Painted *before* the objects: the Road/Water/Beach tools also drop the object
 * on their cell (`screens/topo/placement.ts`), so a cell carrying both in the
 * document is a house placed on a road and exports both bytes.
 */
function paintRoads(
  words: Uint16Array,
  width: number,
  height: number,
  cells: readonly { cell: [number, number]; slot: number }[],
): void {
  for (const entry of cells) {
    const [col, row] = entry.cell;
    if (col < 0 || row < 0 || col >= width || row >= height) continue;
    words[row * width + col] = entry.slot & 0xff;
  }
}

/** Beach (0x32) and the four cliff slots (0x2e..=0x31): the one pair of slot
 * classes an export can disagree on — see [`exportedOverlaySlot`]. */
const BEACH_SLOT = 0x32;
const CLIFF_FIRST = 0x2e;
const CLIFF_LAST = 0x31;

/**
 * The low byte a colour-map cell that the water/beach overlay covers exports.
 *
 * The renderer's cliff pass  runs on the colour map the sea level
 * wrote and skips only water1-5, so a **steep beach cell (0x32) becomes a cliff
 * slot** (`0x2e..=0x31`); only a flat beach stays 0x32
 * (docs/architecture.md rule 2, docs/architecture.md rule 6, W8).
 * `derived` is the derived colour map — the render's post-cliff slot field — so
 * where the overlay still says beach and the map already holds a cliff slot,
 * the map wins. Every other overlay slot is kept: water1-5 are exactly what the
 * cliff pass skips, and VistaScape's road slots are re-applied after it, so this
 * only ever resolves the beach-vs-cliff disagreement.
 */
function exportedOverlaySlot(overlay: number, derived: number | undefined): number {
  if (overlay !== BEACH_SLOT || derived === undefined) return overlay;
  return derived >= CLIFF_FIRST && derived <= CLIFF_LAST ? derived : overlay;
}

/**
 * A colour-map section built from VistaScape's state: the land slots from the
 * colour map (when given), the water slots over them, the tree layer's auto
 * codes in the high bytes, the road cells as whole words (rule 2) and the
 * objects in the high bytes over those (rule 1).
 *
 * A water/beach overlay cell takes [`exportedOverlaySlot`]: the derived map's
 * slot when the cliff pass rewrote a steep beach, otherwise the overlay's.
 * The trees are written before the road/object cells, so a road or object click
 * that cleared a cell's high byte wins, as it does in the renderer. Roads before
 * objects is what makes a house placed on a road export as
 * `code << 8 | 0x58` — exactly the cell a House click after a Road click
 * leaves — and it also clears stale high bytes of an imported map.
 */
function buildColormap(
  width: number,
  height: number,
  water: Uint8Array | null,
  colorMap: Uint8Array | null,
  objects: readonly SceneObject[],
  roads: readonly RoadCell[],
  paints: readonly PaintedCell[],
  treeCodes: Uint8Array | null,
): Uint8Array {
  const samples = width * height;
  const words = new Uint16Array(samples);
  for (let index = 0; index < samples; index += 1) {
    const over = water?.[index] ?? 0;
    const slot =
      over !== 0 ? exportedOverlaySlot(over, colorMap?.[index]) : (colorMap?.[index] ?? 0);
    words[index] = slot & 0xff;
  }
  // The tree layer's auto codes (TR12): a built map is the renderer's saver's
  // freshly computed colour map, whose Trees pass has planted them, so a
  // reloaded export draws the same trees instead of none. Only `0x22..=0x25`
  // comes from here; user trees and houses are `objects` (written last).
  if (treeCodes && treeCodes.length === (width - 1) * (height - 1)) {
    for (let row = 0; row < height - 1; row += 1) {
      for (let col = 0; col < width - 1; col += 1) {
        const code = treeCodes[row * (width - 1) + col]!;
        if (code >= 0x22 && code <= 0x25) {
          const index = row * width + col;
          words[index] = (words[index]! & 0xff) | (code << 8);
        }
      }
    }
  }
  paintRoads(words, width, height, roads);
  paintRoads(words, width, height, paints);
  paintObjects(words, width, height, objects);
  return new Uint8Array(words.buffer);
}

/**
 * The shade map's payload in the kernel's little-endian `Grid` byte order (the
 * container encoder turns it into the file's big-endian words): one 16-bit word
 * per sample (`shade | shadowed << 8 | tree stamp << 9`, see
 * `colorMaps.DerivedMaps.shade`). Written through a `DataView` so the bytes do
 * not depend on the platform's typed-array byte order.
 */
function shadeMapBytes(shade: Uint16Array): Uint8Array {
  const out = new Uint8Array(shade.length * 2);
  const view = new DataView(out.buffer);
  for (let index = 0; index < shade.length; index += 1) {
    view.setUint16(index * 2, shade[index] ?? 0, true);
  }
  return out;
}

/** The sections an export writes. */
export function exportSections(
  document: SceneDocument,
  options?: V4sExportOptions,
): Record<V4sSection, boolean> {
  const imported = document.importV4s;
  const hasTerrain = heightsFromBlob(document) || Boolean(options?.grid);
  const defaults: Record<V4sSection, boolean> = {
    colors: true,
    attributes: true,
    objects: Boolean(imported?.objectsRaw) || document.textures.length > 0,
    heights: hasTerrain,
    colormap: Boolean(imported?.colormapBlobId),
    shademap: Boolean(imported?.shademapBlobId),
    palette: Boolean(imported?.palette),
    clouds: Boolean(imported?.cloudBlobId),
    cloud_colors: Boolean(imported?.cloudColours),
    background_name: imported?.backgroundName !== null && imported?.backgroundName !== undefined,
    foreground_name: imported?.foregroundName !== null && imported?.foregroundName !== undefined,
    path: true,
  };
  const base = imported ? { ...defaults, ...imported.sections } : defaults;
  // The landscape travels with the scene whenever there is one to write, even
  // if the imported file had none (a scheme applied to a generated landscape).
  if (hasTerrain && options?.sections?.heights === undefined) base.heights = true;
  // The cloud pattern (the renderer's "Include cloud pattern?"): a pattern
  // the user loaded or generated always travels with the scene; a fresh
  // document with clouds on writes the pattern it renders (generated from
  // `cloud_size`, passed in as `cloudPattern`); an imported scene otherwise
  // keeps the sections it had. The colour table goes with the bitmap.
  if (options?.sections?.clouds === undefined) {
    if (document.cloudPatternBlobId) base.clouds = true;
    else if (!imported) {
      base.clouds = document.settings.clouds !== 0 && Boolean(options?.cloudPattern);
    }
  }
  if (base.clouds && options?.sections?.cloud_colors === undefined) base.cloud_colors = true;
  // So do its water, its roads and its water/beach paints: the colour map is
  // the only place a `.V4S` keeps them.
  const roads = options?.roads ?? document.roads;
  const paints = options?.paints ?? document.paints;
  if (
    base.heights &&
    (hasWater(options?.waterSlots) ||
      roads.length > 0 ||
      paints.length > 0 ||
      document.objects.length > 0) &&
    options?.sections?.colormap === undefined
  ) {
    base.colormap = true;
  }
  return { ...base, ...options?.sections };
}

/**
 * The sections `File ▸ Save Elevations Only…` writes: the elevation section
 * and nothing else. The header (camera/light/sky/terrain/tree/render settings,
 * its derived values and the width/height/spacing that describe the grid) is
 * not an optional section and always travels.
 *
 * Source: the renderer's heights-only save leaf ( → , the
 * File menu item whose dialog offers "Save entire landscape?"/region): it writes
 * the landscape header plus elevation rows, and none of the colour, map, cloud,
 * texture, name or path sections. The VP4 saver couples the colour table and
 * the attributes section to one flag ( `the argument`), and this export
 * omits both.
 *
 * One exception is the **Vista variant**: its 256-entry colour table is part of
 * the fixed 0x800-byte header (`0x400`–`0x7ff`, docs/formats/dem.md), not an
 * optional section, and the renderer's heights-only writer copies the live
 * table there ( writes  at ). The section stays
 * on for a Vista document; the kernel's `write_vista` also needs it (it always
 * emits the 0x400 table).
 */
export function elevationOnlySections(document: SceneDocument): Record<V4sSection, boolean> {
  return {
    colors: document.importV4s?.variant === 'vista',
    attributes: false,
    objects: false,
    heights: true,
    colormap: false,
    shademap: false,
    palette: false,
    clouds: false,
    cloud_colors: false,
    background_name: false,
    foreground_name: false,
    path: false,
  };
}

/**
 * Export options for `File ▸ Save Elevations Only…` (see
 * `elevationOnlySections`). `grid` is the terrain runtime's derived grid, the
 * same one a full export writes; without it an unedited import still exports
 * its height blob.
 *
 * `has_landscape` is forced only for VP4: a Vista export writes its own flags
 * dword (`VISTA_HEADER_FLAGS`) and overriding it to 1 would clear the
 * parameter blocks the loader reads.
 */
export function elevationOnlyOptions(
  document: SceneDocument,
  grid: TerrainGrid | null,
): V4sExportOptions {
  return {
    sections: elevationOnlySections(document),
    grid,
    // The heights-only leaf writes the landscape container the document came
    // from (a Vista `.DEM` stays Vista); the ordinary `.V4S` export defaults
    // to VP4 instead.
    variant: document.importV4s?.variant ?? 'vp4',
    ...(document.importV4s?.variant === 'vista' ? {} : { hasLandscape: true }),
  };
}

/**
 * Build the kernel container for a document: the meta block (header fields,
 * colours, attributes, palette, names, path) plus the grids the export keeps.
 */
export async function containerFromDocument(
  document: SceneDocument,
  blobs: BlobStore,
  options?: V4sExportOptions,
): Promise<ParsedV4s> {
  const imported = document.importV4s;
  // Save Landscape/Save Color Scheme always write VP4 (the renderer's
  //  saver), even for a document opened from a Vista file. Only an
  // explicit `variant` (Save Elevations Only) writes the Vista container.
  const format = options?.variant ?? 'vp4';
  const sameVariant = imported?.variant === format;
  const sections = exportSections(document, options);
  // A Vista import has no attributes section (the Vista container cannot carry
  // one), but a VP4 write must include it or the renderer loses every per-slot
  // Phong/flare/roughness value. An explicit section choice still wins (the
  // heights-only export turns it off).
  if (format === 'vp4' && options?.sections?.attributes === undefined) {
    sections.attributes = true;
  }
  // Keep the imported header values that exist in the target variant. A Vista
  // header shares the geometry/camera/light keys, so origin and spacing carry
  // over; `header_extra` is variant-specific (it holds the unread Vista
  // parameter blocks) and is not carried across.
  const defaults = defaultHeaderFields(format);
  let header: Record<string, number | string> = defaults;
  if (imported) {
    if (sameVariant) {
      // Byte-identical round trips keep every imported field, including the
      // section offsets and the write-only dwords the writer does not touch.
      header = { ...defaults, ...imported.header };
    } else {
      // Only carry keys the target variant knows. `magic` must describe the
      // container being written, and `has_landscape` has a different meaning
      // (a Vista flags dword vs VP4's 0/1) — both come from the defaults.
      // `defaultHeaderFields` returns the same key set for both variants, so
      // `key in defaults` only drops keys the default header never has
      // (settings and derived values); it is nearly a no-op across variants,
      // which is harmless because the settings loop and the kernel overwrite
      // everything that matters.
      const carried = Object.fromEntries(
        Object.entries(imported.header).filter(
          ([key]) => key !== 'magic' && key !== 'has_landscape' && key in defaults,
        ),
      );
      header = { ...defaults, ...carried };
    }
  }
  if (options?.hasLandscape !== undefined) {
    header.has_landscape = options.hasLandscape ? 1 : 0;
  } else if (format === 'vista') {
    // The renderer's legacy saver always writes its full parameter block, so
    // every flags bit is set (see `VISTA_HEADER_FLAGS`).
    header.has_landscape = VISTA_HEADER_FLAGS;
  }

  // Settings.
  const settings = document.settings as unknown as Record<string, unknown>;
  for (const row of Object.values(SETTING_ROWS)) {
    if (row.v4s.length === 0) continue;
    const value = settings[row.id];
    const values = Array.isArray(value) ? value : [value];
    row.v4s.forEach((field, index) => {
      header[field.key] = fieldValue(field, values[index]);
    });
  }
  // `polygon_size` has no VP4 header field, only the old Vista one (0xbc).
  if (format === 'vista') header.polygon_size = document.settings.polygon_size;

  // The header's spacing must describe the grid the file contains
  // (terrain.md rule 8). Enlarge/Shrink resample the landscape and change its
  // cell size, and the renderer writes the *resized* value: its resize actions
  // rewrite the `grid_dx`/`grid_dy` globals (/) and the
  // savers copy the globals 1:1 (VP4 , Vista ). The G3 saves
  // show it for every variant, including the two where the dimensions do not
  // move — Enlarge section and fixed-size Shrink both keep 258 × 258 while the
  // spacing becomes 15 / 60 (docs/architecture.md). So this
  // follows the *edit*, not `width`/`height`.
  //
  // VistaScape keeps the document's base spacing because the derived grid is
  // rebuilt by replaying the edit log (terrainRuntime.ts); writing the effective
  // value into the document would apply the resize twice. The export therefore
  // substitutes the derived value here. With no resize edit the two are equal
  // and the header keeps the base byte, which is what makes the seven bundled
  // files still round-trip byte-identically. A colour scheme writes no grid
  // (heights section off), so it keeps the base: applying a scheme must not
  // compound the open landscape's own resize factor — see formats/v4s.md.
  if (sections.heights) {
    const [derivedDx, derivedDy] = effectiveGridSpacing(document);
    const [baseDx, baseDy] = gridSpacing(document.settings);
    if (derivedDx !== baseDx || derivedDy !== baseDy) {
      header.grid_dx = derivedDx;
      header.grid_dy = derivedDy;
    }
  }

  // The grid's baked-in scale and sea level (see `V4sImport.applied`).
  //
  // `vertical_scale` is a render-time parameter in VistaScape (terrain.md rule 2),
  // so the elevation section below is baked with it — `ftol(z · k)` — and the
  // header then records the *total* the rows carry: the imported file's value
  // (which those rows already encode) times the setting. The renderer's loader
  // copies the header value into both scale globals (, )
  // without touching the heights, and its next Scale set divides by that value
  // — so the total is what makes a later scale in the renderer incremental.
  //
  // The sea level needs no arithmetic here: the derived grid already carries
  // it (terrainRuntime replays 's flatten + slot overlay + `z -= sea`
  // as an integer shift, no `ftol`). What the header records is the *cumulative*
  // level the rows encode — never re-applied on import (`V4sImport.applied`
  // restarts the setting at 0), so the sum is idempotent. The renderer zeroes
  // its global after a successful apply and no loader applies it
  // either; the value is a record, not a pending edit.
  //
  // A destructive `verticalScale` edit in the log (documents saved before the
  // Manipulation field became the setting, scene/verticalScale.ts) is already
  // in the derived rows, so the header folds its factor in as well: the total
  // is `applied · edits · setting`, the value the field shows. A colour scheme
  // (no heights section) carries no rows, so it records no edit factor.
  const scale = document.settings.vertical_scale;
  const baked = scale !== 1 && Number.isFinite(scale);
  const applied = imported?.applied;
  const edited = sections.heights ? editVerticalScale(document) : 1;
  if (applied) {
    // 0 in a file means 1.0 (docs/formats/dem.md); keep the stored byte while
    // nothing changes so a no-op export stays byte-identical.
    header.vertical_scale =
      scale === 1 && edited === 1
        ? applied.verticalScale
        : (applied.verticalScale || 1) * edited * scale;
    header.sea_level = applied.seaLevel + document.settings.sea_level;
  } else if (edited !== 1) {
    header.vertical_scale = edited * scale;
  }

  // Derived values.
  const derived = resolveDerived(document, format);
  const writeDerived = (id: string, values: readonly (number | string)[]): void => {
    const row = DERIVED_ROWS.find((entry) => entry.id === id);
    row?.v4s.forEach((field, index) => {
      header[field.key] = fieldValue(field, values[index]);
    });
  };
  writeDerived('sun_pos', derived.sunPos);
  writeDerived('cloud_thresholds', derived.cloudThresholds);
  writeDerived('tree_means', derived.treeMeans);
  writeDerived('texture_presets', derived.texturePresets);
  writeDerived('image_buffer', derived.imageBuffer);

  // Tree zone lists are document state, not derived.
  for (let zone = 1; zone <= 4; zone += 1) {
    for (let slot = 0; slot < 4; slot += 1) {
      header[`tree_zone${zone}_list_${slot}`] =
        document.trees.zoneLists[(zone - 1) * 4 + slot] ?? 0;
    }
  }

  const meta: V4sMeta = {
    format,
    header,
    // The extra bytes are offsets into the variant they came from; carrying
    // them into the other variant could overwrite its live fields.
    header_extra: sameVariant ? (imported?.headerExtra ?? {}) : {},
    file_size: 0,
  };

  if (sections.colors || sections.attributes) {
    meta.colors = {
      entries: document.colours.slots.map((slot) => [0, slot.rgb[0], slot.rgb[1], slot.rgb[2]]),
    };
    meta.attributes = {
      entries: document.colours.slots.map((slot) => [
        slot.attributes.phong_intensity,
        slot.attributes.phong_sharpness,
        slot.attributes.flare_intensity,
        slot.attributes.flare_radius,
        slot.attributes.roughness,
      ]),
    };
  }
  if (sections.palette && imported?.palette) meta.palette = imported.palette;
  if (sections.cloud_colors) meta.cloud_colors = cloudColoursForExport(document);
  // The texture table: rebuilt from `document.textures` when they changed (the
  // expected save, with the pixels embedded when the export asks for them).
  // A **names-only** section whose textures are unchanged is written back
  // verbatim: the renderer leaves junk in the level-1..8 pointer fields (a
  // names-only save zeroes only the flag, the size and the level-0 pointer), and
  // an unmodified scene should round-trip byte-identically. An embedded section
  // is always rebuilt (and then relocated by the kernel), because its level-0
  // pointers depend on where the section lands.
  if (sections.objects) {
    const raw = imported?.objectsRaw ? hexToBytes(imported.objectsRaw) : null;
    const unchanged =
      raw !== null &&
      imported?.textureKey != null &&
      imported.textureKey === textureTableKey(document.textures) &&
      !hasEmbeddedPixels(raw);
    if (options?.embedTextures && document.textures.length > 0) {
      const embed = await texturePixelsForExport(document.textures, blobs);
      meta.objects_raw = bytesToHex(await objectsSectionFromTextures(document.textures, embed));
    } else if (unchanged) {
      meta.objects_raw = imported!.objectsRaw ?? undefined;
    } else if (document.textures.length > 0) {
      meta.objects_raw = bytesToHex(await objectsSectionFromTextures(document.textures));
    } else if (imported?.objectsRaw) {
      meta.objects_raw = imported.objectsRaw;
    }
  }
  if (
    sections.background_name &&
    imported?.backgroundName !== null &&
    imported?.backgroundName !== undefined
  ) {
    meta.background_name = imported.backgroundName;
    if (imported.backgroundNameRaw) meta.background_name_raw = imported.backgroundNameRaw;
  }
  if (
    sections.foreground_name &&
    imported?.foregroundName !== null &&
    imported?.foregroundName !== undefined
  ) {
    meta.foreground_name = imported.foregroundName;
    if (imported.foregroundNameRaw) meta.foreground_name_raw = imported.foregroundNameRaw;
  }
  if (sections.path) {
    meta.path_raw = bytesToHex(encodePathSection(document.path));
    meta.path_nodes = document.path.nodes.length;
  }

  const grids: ParsedGrid[] = [];
  const pushBlob = async (name: string, blobId: string | null, dtype: GridDtype): Promise<void> => {
    if (!blobId) return;
    const data = await blobs.get(blobId);
    if (!data) throw new Error(`missing blob ${blobId} for the ${name} section`);
    const grid: ParsedGrid = {
      name,
      dtype,
      width: 0,
      height: 0,
      data,
    };
    if (name === 'heights' && document.terrain.source.kind === 'imported') {
      grid.width = document.terrain.source.width;
      grid.height = document.terrain.source.height;
    } else if (name === 'clouds') {
      grid.width = 256;
      grid.height = 256;
    } else {
      grid.width = document.settings.grid_size[0];
      grid.height = document.settings.grid_size[1];
    }
    grids.push(grid);
  };
  // An edit that resized the grid (Enlarge, Shrink) leaves the imported colour
  // and shade maps describing a different grid; they are recomputed, not kept.
  let resized = false;
  // A baked vertical scale changes the heights the imported maps describe, as
  // the renderer's Scale does (its next render recolours and its save writes
  // the recomputed maps). Set in the colour-map block below when the live map
  // can be written instead of the imported one.
  let bakeRebuildsMaps = false;
  if (sections.heights) {
    if (heightsFromBlob(document) && document.terrain.source.kind === 'imported') {
      const source = document.terrain.source;
      const data = await blobs.get(source.blobId);
      if (!data) throw new Error(`missing blob ${source.blobId} for the heights section`);
      grids.push({
        name: 'heights',
        dtype: 'i16',
        width: source.width,
        height: source.height,
        data: bakeVerticalScale(data, scale),
      });
    } else {
      const grid = options?.grid;
      if (!grid) {
        throw new Error('the landscape is not ready yet — wait for the terrain to finish');
      }
      const width = grid.width + 2;
      const height = grid.height + 2;
      if (grid.data.length !== width * height) {
        throw new Error(`terrain grid has ${grid.data.length} samples, expected ${width * height}`);
      }
      // The edited/generated grid defines the landscape size (terrain.md rule 1).
      resized =
        width !== document.settings.grid_size[0] || height !== document.settings.grid_size[1];
      header.width = width;
      header.height = height;
      grids.push({
        name: 'heights',
        dtype: 'i16',
        width,
        height,
        // The derived grid already carries the sea (terrainRuntime applies it
        // as the renderer does); the render-time vertical scale is baked on
        // top, which is the order the renderer draws (scale · sunk height).
        data: bakeVerticalScale(
          new Uint8Array(grid.data.buffer, grid.data.byteOffset, grid.data.byteLength).slice(),
          scale,
        ),
      });
    }
    if (options?.hasLandscape === undefined) {
      header.has_landscape = format === 'vista' ? VISTA_HEADER_FLAGS : 1;
    }
  }
  if (sections.colormap) {
    const width = Number(header.width ?? document.settings.grid_size[0]);
    const height = Number(header.height ?? document.settings.grid_size[1]);
    const samples = width * height;
    const water = options?.waterSlots?.length === samples ? options.waterSlots : null;
    const colorMap = options?.colorMap?.length === samples ? options.colorMap : null;
    const roads = options?.roads ?? document.roads;
    const paints = options?.paints ?? document.paints;
    const objects = document.objects;
    // A baked scale makes the imported map stale; write the live one instead
    // (it is the map the render used). Without it, keeping the imported map
    // beats writing zeroed land slots.
    bakeRebuildsMaps = baked && colorMap !== null;
    const blobId = resized || bakeRebuildsMaps ? null : (imported?.colormapBlobId ?? null);
    if (blobId) {
      await pushBlob('colormap', blobId, 'i16');
      // The imported map with the current water written over its low bytes, the
      // road cells as whole words and the placed objects in its high bytes; an
      // unedited scene's overlay is the map's own water and placements, so it
      // is unchanged. A steep beach the derived map has already cliffed takes
      // the derived slot (`exportedOverlaySlot`), so the saved map matches the
      // render instead of keeping 0x32 (W8).
      const grid = grids[grids.length - 1];
      if (
        grid &&
        grid.data.length === samples * 2 &&
        (water || roads.length > 0 || paints.length > 0 || objects.length > 0)
      ) {
        const words = new Uint16Array(samples);
        new Uint8Array(words.buffer).set(grid.data);
        if (water) {
          for (let index = 0; index < samples; index += 1) {
            const over = water[index] ?? 0;
            if (over === 0) continue;
            const slot = exportedOverlaySlot(over, colorMap?.[index]);
            words[index] = ((words[index] ?? 0) & 0xff00) | slot;
          }
        }
        paintRoads(words, width, height, roads);
        paintRoads(words, width, height, paints);
        paintObjects(words, width, height, objects);
        grid.data = new Uint8Array(words.buffer);
      }
    } else if (water || colorMap || roads.length > 0 || paints.length > 0 || objects.length > 0) {
      grids.push({
        name: 'colormap',
        dtype: 'i16',
        width,
        height,
        data: buildColormap(
          width,
          height,
          water,
          colorMap,
          objects,
          roads,
          paints,
          options?.treeCodes ?? null,
        ),
      });
    }
  }
  if (sections.shademap) {
    // The imported shade map describes the imported heights, so a resized grid
    // (Enlarge/Shrink) or a baked vertical scale makes it stale. Write the live
    // derived map then — it is the one the render used — and keep the imported
    // blob while nothing changed, which is what leaves a no-op export's bytes
    // alone. Without a live map, the old fallback applies (keep the imported
    // blob unless the grid was resized, in which case it is omitted rather than
    // written at the wrong size); both programs recompute a missing map on load.
    const width = Number(header.width ?? document.settings.grid_size[0]);
    const height = Number(header.height ?? document.settings.grid_size[1]);
    const samples = width * height;
    const live =
      options?.shadeMap && options.shadeMap.length === samples
        ? shadeMapBytes(options.shadeMap)
        : null;
    const stale = resized || baked;
    const importedBlobId = imported?.shademapBlobId ?? null;
    if (live && (stale || !importedBlobId)) {
      grids.push({ name: 'shademap', dtype: 'i16', width, height, data: live });
    } else if (!resized && !bakeRebuildsMaps && importedBlobId) {
      // The pre-T13 fallback: keep the imported map while it still describes the
      // exported grid (and when the colour map was not rebuilt either).
      await pushBlob('shademap', importedBlobId, 'i16');
    }
  }
  // A pattern loaded through the Sky screen (bundled `.CLD`, user file or the
  // generated one) lives in `cloudPatternBlobId` and takes precedence over the
  // imported one, exactly as the atmosphere assets do.
  // With no blob the pattern in use is the generated one, which the caller
  // passes in (it needs the kernel).
  if (sections.clouds) {
    const blobId = document.cloudPatternBlobId ?? imported?.cloudBlobId ?? null;
    if (blobId) {
      await pushBlob('clouds', blobId, 'u8');
    } else if (options?.cloudPattern) {
      if (options.cloudPattern.length !== CLOUD_PATTERN_SIZE * CLOUD_PATTERN_SIZE) {
        throw new Error(
          `cloud pattern has ${options.cloudPattern.length} bytes, expected ${CLOUD_PATTERN_SIZE ** 2}`,
        );
      }
      grids.push({
        name: 'clouds',
        dtype: 'u8',
        width: CLOUD_PATTERN_SIZE,
        height: CLOUD_PATTERN_SIZE,
        data: options.cloudPattern.slice(),
      });
    }
  }

  return { meta, grids };
}

const HEX_DIGITS = new TextEncoder().encode('0123456789abcdef');

/** Lower-case hex, through one ASCII buffer (the sections can be megabytes). */
function bytesToHex(bytes: Uint8Array): string {
  const out = new Uint8Array(bytes.length * 2);
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i]!;
    out[i * 2] = HEX_DIGITS[byte >> 4]!;
    out[i * 2 + 1] = HEX_DIGITS[byte & 0xf]!;
  }
  return new TextDecoder().decode(out);
}

/** Build the kernel container for a document (fed to `write_v4s`). */
export async function containerBytesFromDocument(
  document: SceneDocument,
  blobs: BlobStore,
  options?: V4sExportOptions,
): Promise<Uint8Array> {
  return buildContainer(await containerFromDocument(document, blobs, options));
}
