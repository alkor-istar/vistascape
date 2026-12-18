/**
 * File actions for the File menu: open/save a landscape, load/save a colour
 * scheme, run a script, and the placement prompt for a smaller imported grid.
 *
 * The heavy lifting is split by concern: `io/fileAccess.ts` picks files,
 * `scene/v4s.ts` and `scene/native.ts` do the format mapping, the kernel does
 * the bytes, and this hook only sequences them and reports the result.
 */
import { useCallback, useMemo, useRef, useState } from 'react';

import { sceneBlobStore } from '@/io/blobStore';
import {
  download,
  extensionOf,
  openDirectorySink,
  openFile,
  openFiles,
  saveFile,
  withExtension,
  type DirectorySaveSink,
  type OpenedFile,
} from '@/io/fileAccess';
import { decodeImageFile } from '@/io/imageFile';
import {
  binaryElevationByteLength,
  DEFAULT_BINARY_CELL_SIZE,
  documentFromHeight,
  describeHeightImport,
  guessBinaryLayout,
  HEIGHT_IMPORTS,
  heightGridFromSamples,
  parseBinaryHeight,
  parseHeightFile,
  summariseHeight,
  type BinaryElevationOptions,
  type BinaryElevationRequest,
  type HeightImportFormat,
  type HeightSummary,
  type ParsedHeight,
} from '@/io/heightImport';
import {
  decodeTerrariumPixels,
  fetchTiles,
  onlineAreaName,
  planArea,
  resampleArea,
  type OnlineAreaRequest,
} from '@/io/onlineTiles';
import { assembleRegion, describeRegion, MAX_REGION_SAMPLES, REGION_ACCEPT } from '@/io/region';
import { isVistaTile, parseRegionTileFiles } from '@/io/regionTiles';
import { getKernelClient } from '@/kernel/singleton';
import {
  autoPlacementOrigin,
  placeImportedLandscape,
  placementCellRect,
  placementFits,
  requestLandscapePlacement,
} from '@/screens/topo/manualPlacement';
import type { SceneDocument } from '@/scene/document';
import {
  STARTUP_SCENE_NAME,
  loadStartupSceneDocument,
  startupSceneOrDefault,
} from '@/scene/startupScene';
import { applyLoadRange } from '@/scene/colorInputs';
import { assertFixedSizeFit, LANDSCAPE_SIZE_FIXED } from '@/scene/landscapeSize';
import { documentFromNative, documentToNative } from '@/scene/native';
import { lookupCommand } from '@/scene/script/commands';
import { createColourMapHooks } from '@/scene/script/colourMap';
import { createScriptFileReader } from '@/scene/script/files';
import { createLoadImageHooks } from '@/scene/script/imageLoad';
import { createSaveImageHooks, encodeScriptImage } from '@/scene/script/imageSave';
import {
  runScript,
  type ScriptContext,
  type ScriptFrameFormat,
  type ScriptHook,
} from '@/scene/script/interpreter';
import { decodeScriptBytes, parseScript } from '@/scene/script/parser';
import { pushToast } from '@/app/ui/toasts';
import { createFallbackZipOutput } from './frameOutput';
import { classifySharedFile } from './sharedOpen';
import { createDirectoryFrameOutput, type ScriptFrameOutput } from '@/io/scriptOutput';
import type { RenderedFrame } from '@/render/final';
import { useSceneStore, type SceneStoreState } from '@/scene/store';
import { getColorMaps, whenColorMapsSettled } from '@/scene/colorMaps';
import { cloudScriptHooks, exportCloudPattern } from '@/scene/cloudPattern';
import { imageScriptHooks, resolveImportedImages } from '@/scene/imageAssets';
import {
  getTerrainRuntime,
  settleAppliedTerrain,
  terrainScriptHooks,
} from '@/scene/terrainRuntime';
import { useUiStore } from '@/scene/uiState';
import { withLiveWavePhase } from '@/scene/waterField';
import { renderFinal } from './renderHook';
import type { UnsavedAction, UnsavedAnswer, UnsavedRequest } from './UnsavedChangesDialog';
import {
  applyColourScheme,
  colourSchemeColours,
  containerBytesFromDocument,
  documentFromV4s,
  elevationOnlyOptions,
  parseContainer,
  type ParsedV4s,
  type V4sExportOptions,
} from '@/scene/v4s';

/** What the placement prompt needs to know. */
export interface PlacementRequest {
  fileName: string;
  fileGrid: [number, number];
  currentGrid: [number, number];
}

/**
 * The `-o<base>` / `-t<letter>` output a Run Script dialog can ask for. The
 * interpreter writes `<base>NNNNN.<ext>` for every AutoSave frame; the sink is
 * a ZIP (always) or a picked folder (File System Access), F9.
 */
export interface RunScriptOutputOptions {
  mode: 'zip' | 'directory';
  base: string;
  format: ScriptFrameFormat;
}

/** One File ▸ Run Script… request: the chosen script and optional frame output. */
export interface RunScriptRequest {
  file: OpenedFile;
  output: RunScriptOutputOptions | null;
}

/** An open `Pause` prompt: the script waits for Continue or Stop (F10). */
export interface ScriptPauseRequest {
  /** The running script's name (null when the run has none). */
  script: string | null;
  /** The `Pause` command's line in the script. */
  line: number;
}

/** The `Pause` prompt's answers. */
export type ScriptPauseAnswer = 'continue' | 'stop';

export interface SceneFileApi {
  busy: boolean;
  message: string | null;
  error: string | null;
  /** Set while the Manual/Auto placement prompt is open. */
  placement: PlacementRequest | null;
  /** Answer the placement prompt; Auto is the default, null (dismiss) cancels the load. */
  resolvePlacement: (mode: 'auto' | 'manual' | null) => void;
  /**
   * Set while the Binary Elevation Data dialog is open (File ▸ Import ▸
   * Elevations ▸ Binary Elevation Data…). It carries the file size and the
   * dimensions guessed from the name/size, so the dialog only asks for what a
   * raw file cannot say.
   */
  binaryElevation: BinaryElevationRequest | null;
  /** Answer the binary-import dialog; null cancels the import. */
  resolveBinaryElevation: (options: BinaryElevationOptions | null) => void;
  /**
   * Set while the import summary (location, extent, cell size, vertical range)
   * of a georeferenced raster waits for Import or Cancel.
   */
  heightSummary: HeightSummary | null;
  /** Answer the import summary; false cancels the import. */
  resolveHeightSummary: (accepted: boolean) => void;
  /**
   * Set while the unsaved-changes confirmation is open (`UnsavedChangesDialog`):
   * Exit, or a load that would replace a dirty scene.
   */
  unsaved: UnsavedRequest | null;
  /**
   * Ask before dropping unsaved edits. Resolves true at once for a clean scene;
   * otherwise opens the confirmation and resolves true after Save (once the
   * scene is clean) or Discard, false on Cancel.
   */
  confirmUnsaved: (action: UnsavedAction, target?: string | null) => Promise<boolean>;
  /**
   * Answer the confirmation. `'save'` runs Save Landscape and keeps the dialog
   * open when the save was cancelled or failed (the scene is still dirty).
   */
  resolveUnsaved: (answer: UnsavedAnswer) => Promise<void>;
  /**
   * File ▸ New Landscape: reset the open scene to the bundled startup scene
   * (`public/scenes/startup.vscape`, falling back to the compiled-in default
   * document when the bundle cannot be read), asking first when the scene has
   * unsaved edits. The reset is a document *load*: it clears the undo
   * history, like Open Landscape.
   */
  newScene: () => Promise<void>;
  /**
   * Load the bundled startup scene without asking: the first run (no autosave
   * to restore) and the autosave Discard paths have no unsaved edits to drop.
   */
  loadStartupScene: () => Promise<void>;
  openLandscape: () => Promise<void>;
  /** Open a file handed over by the OS (share target / file handler). */
  openSharedFile: (file: OpenedFile) => Promise<void>;
  /** Save Landscape: the native `.vscape` archive (zip of scene.json + blobs). */
  saveLandscape: () => Promise<void>;
  /**
   * Export to the renderer `.V4S`. Lossy for VistaScape's features (no edit
   * log, non-destructive settings only in the header), so it neither clears
   * the unsaved-changes flag nor renames the open scene.
   */
  exportV4s: () => Promise<void>;
  /**
   * File ▸ Save Elevations Only…: the renderer's heights-only landscape — the
   * header that describes the grid plus the elevation section, with no colour
   * table, maps, clouds, textures, names or path (`elevationOnlyOptions`,
   * docs/formats/v4s.md). Like `exportV4s` it does not clear the unsaved flag.
   */
  saveElevationsOnly: () => Promise<void>;
  loadColourScheme: () => Promise<void>;
  saveColourScheme: () => Promise<void>;
  /**
   * File ▸ Run Script… The request carries the script the dialog picked and an
   * optional `-o` frame output; calling it with no request opens the script
   * picker and runs with AutoSave off (the renderer's no-`-o` behaviour).
   */
  runScriptFile: (request?: RunScriptRequest) => Promise<void>;
  /**
   * Set while a script's `Pause` waits for the answer (the renderer's modal
   * "Continue or Stop script?"): the run is suspended, not merely reported.
   */
  scriptPause: ScriptPauseRequest | null;
  /** Answer the `Pause` prompt: continue the run, or stop it there. */
  resolveScriptPause: (answer: ScriptPauseAnswer) => void;
  /**
   * File ▸ Import ▸ height data: ESRI ASCII, USGS ASCII DEM, 16-bit PNG or
   * GeoTIFF. The parsed raster becomes the landscape (or is placed into the
   * fixed grid through the placement prompt).
   */
  importHeightData: (format: HeightImportFormat) => Promise<void>;
  /**
   * File ▸ Import ▸ Elevations ▸ Binary Elevation Data…: a raw int16 file whose
   * width, height, byte order, header skip and cell spacing the user supplies
   * in a dialog (the renderer's ).
   */
  importBinaryElevation: () => Promise<void>;
  /**
   * File ▸ Open Region…: pick N tiles (the legacy converter's Vista `.DEM` output, or any
   * importable height source), infer the layout and assemble them with the one
   * row/column overlap rule (`docs/formats/dem.md` § Region assembly).
   */
  openRegion: () => Promise<void>;
  /**
   * File ▸ Import ▸ Online Elevation Tiles…: download the Terrarium tiles
   * around a latitude/longitude from the URL template (File ▸ Settings),
   * resample them onto a square metric grid centred on the point and install
   * it as a georeferenced landscape.
   */
  importOnlineTiles: (request: OnlineAreaRequest, template: string) => Promise<void>;
}

const LANDSCAPE_ACCEPT = '.v4s,.scm,.dem,.vscape';
const SCHEME_ACCEPT = '.scm';

/**
 * The landscape document of a parsed height grid, after the fixed-size check.
 * `base` is the document the import replaces (its size mode carries over).
 */
function heightDocument(
  name: string,
  parsed: ParsedHeight,
  base: SceneDocument,
): Promise<SceneDocument> {
  assertFixedSizeFit(base, parsed.width + 2, parsed.height + 2);
  return documentFromHeight(parsed, sceneBlobStore(), { name, base });
}

/** The import's warnings as a status-bar suffix. */
function warningsSuffix(parsed: ParsedHeight): string {
  return parsed.meta.warnings.length ? ` — ${parsed.meta.warnings.join('; ')}` : '';
}

/** Run the container through the kernel's writer and save it; null when cancelled. */
async function saveContainer(
  name: string,
  bytes: Uint8Array,
  accept: string,
  description: string,
): Promise<{ saved: string; size: string } | null> {
  const written = await getKernelClient().writeV4s(bytes);
  const saved = await saveFile(name, written, accept, description);
  return saved ? { saved, size: `${written.byteLength.toLocaleString()} bytes` } : null;
}

/** Sections a colour scheme writes (scm.md: header, colours, attributes, background). */
const SCHEME_SECTIONS: V4sExportOptions['sections'] = {
  colors: true,
  attributes: true,
  objects: false,
  heights: false,
  colormap: false,
  shademap: false,
  palette: false,
  clouds: false,
  cloud_colors: false,
  background_name: true,
  foreground_name: false,
  path: false,
};

/**
 * Decode a scene file into a document. A `.SCM` is a partial scene.
 *
 * `scheme` picks which semantics a `.SCM` gets: `'colours'` (the default) is
 * the renderer's **File ▸ Load Color Scheme**, which reads only the colour
 * table and attributes (F5, 2026-11-25); `'settings'` is the script's
 * `LoadLandscape <file>.SCM`, which applies every header field and keeps the
 * open landscape (`docs/formats/scm.md` "Loading").
 *
 * Exported because the test-mode bridge (`app/testMode.ts`) opens scenes the
 * same way the File menu does.
 */
export async function readSceneDocument(
  name: string,
  bytes: Uint8Array,
  base: SceneDocument,
  options?: { scheme?: 'colours' | 'settings' },
): Promise<SceneDocument> {
  const extension = extensionOf(name);
  if (extension === '.vscape') return documentFromNative(bytes, sceneBlobStore());
  const kernel = getKernelClient();
  const container = await kernel.parseV4s(bytes);
  const parsed: ParsedV4s = parseContainer(container);
  if (extension === '.scm' && (options?.scheme ?? 'colours') === 'colours') {
    return applyColourScheme(parsed, base);
  }
  const keepTerrain = extension === '.scm';
  const document = await documentFromV4s(parsed, sceneBlobStore(), keepTerrain ? base : undefined);
  // A file with a settings block is not rescanned by the renderer's loader, so
  // the elevation-range globals (/) keep whatever the
  // previous landscape left there: that is the *open* session's range, not this
  // file's, and the colour pass shades against it until an edit rescans
  // (`scene/colorInputs.ts`). A session that starts on the flat placeholder has
  // 1/240; a colour scheme does not touch the landscape, so its range stays.
  const runtime = getTerrainRuntime();
  const live = runtime.grid ? ([runtime.minElevation, runtime.maxElevation] as const) : null;
  applyLoadRange(document, base, live, runtime.stretchApplied || runtime.stretchPreview !== null);
  // The file stores the background/foreground image *names* only; in
  // development the install route turns them into pixels.
  return resolveImportedImages(document);
}

/**
 * The renderer's "smaller landscape into a fixed-size grid" path
 * ( + its callers, docs/architecture.md).
 *
 * Returns the document to open, or null when the user cancelled the picker.
 * The placement is baked into the current grid: heights and colour map copied
 * at the tile origin, objects/roads shifted, camera/target moved with them,
 * and the origin recorded in `terrain.origin`.
 *
 * Exported so the load flow's placement branch is unit-tested end to end.
 */
export async function placeSmallerLandscape(
  name: string,
  incoming: SceneDocument,
  base: SceneDocument | (() => SceneDocument),
  ask: (request: PlacementRequest) => Promise<'auto' | 'manual' | null>,
): Promise<{ document: SceneDocument; note: string } | null> {
  const source = incoming.terrain.source;
  if (source.kind !== 'imported') return { document: incoming, note: '' };
  // The prompt and the map pick wait for the user, and the pick is non-modal:
  // the scene may be edited meanwhile. A getter reads the *current* document
  // once the answers are in, so those edits (objects, roads, terrain) are what
  // the file is placed into instead of being dropped with a stale snapshot.
  const currentBase = typeof base === 'function' ? base : () => base;
  const [gridW, gridH] = currentBase().settings.grid_size;
  const mode = await ask({
    fileName: name,
    fileGrid: [source.width, source.height],
    currentGrid: [gridW, gridH],
  });
  // Dismissing the prompt (Esc / ✕ / overlay) cancels the load.
  if (mode === null) return null;
  // The base grid must be settled (and never a Stretch preview): it is the
  // world the file is placed into.
  await settleAppliedTerrain();
  let runtime = getTerrainRuntime();
  let baseGrid = runtime.grid;
  if (!baseGrid || baseGrid.width + 2 !== gridW || baseGrid.height + 2 !== gridH) {
    // No landscape to keep (or a stale grid): the file stands alone, which is
    // what VistaScape always did without a current terrain.
    return { document: incoming, note: ' (no current landscape to place into)' };
  }
  const tile: [number, number] = [source.width - 2, source.height - 2];
  const grid: [number, number] = [baseGrid.width, baseGrid.height];
  let origin: [number, number];
  if (mode === 'manual') {
    const picked = await requestLandscapePlacement({ fileName: name, tile, grid });
    if (!picked) return null;
    origin = picked;
    // Terrain edits made while the picker waited: place into the settled
    // result, and refuse a grid whose size changed under the pick.
    await settleAppliedTerrain();
    runtime = getTerrainRuntime();
    baseGrid = runtime.grid;
    const [nowW, nowH] = currentBase().settings.grid_size;
    if (
      !baseGrid ||
      baseGrid.width !== grid[0] ||
      baseGrid.height !== grid[1] ||
      nowW !== gridW ||
      nowH !== gridH
    ) {
      throw new Error('the landscape changed size while placing; load the file again');
    }
  } else {
    // Auto: the file's map origin against the current one, in cells (the
    // expected `(the implementation − the implementation)/dx`), aborting when it falls outside.
    origin = autoPlacementOrigin(incoming.settings.origin, currentBase().settings.origin, [
      runtime.spacingX,
      runtime.spacingY,
    ]);
    if (!placementFits(origin, tile, grid)) {
      throw new Error('Landscape outside of current region!');
    }
  }
  const maps = getColorMaps().maps;
  const document = await placeImportedLandscape({
    incoming,
    base: currentBase(),
    baseGrid,
    baseColor: maps && maps.grid === baseGrid ? maps.color : null,
    origin,
    spacing: [runtime.spacingX, runtime.spacingY],
    blobs: sceneBlobStore(),
  });
  const rect = placementCellRect(origin, tile, grid);
  const label = mode === 'manual' ? 'Manual' : 'Auto';
  return {
    document,
    note: ` (${label}: ${rect.width} × ${rect.height} at ${rect.col}, ${rect.row})`,
  };
}

/**
 * True when running the script would replace the open scene: `LoadLandscape`
 * (`LoadDEM`) and `LoadBinaryDEM` install a new document, which clears the
 * undo history. Every other command is an undoable edit of the open scene.
 * A script that does not parse replaces nothing (the run fails on its header).
 */
export function scriptReplacesScene(text: string): boolean {
  let lines;
  try {
    lines = parseScript(text);
  } catch {
    return false;
  }
  return lines.some((line) => {
    if (line.kind !== 'command') return false;
    const names = lookupCommand(line.name)?.names ?? [];
    return names.includes('LoadLandscape') || names.includes('LoadBinaryDEM');
  });
}

/** `guard`'s option for the actions that load into the open scene. */
const LOAD = { load: true } as const;

/**
 * File ▸ Load Color Scheme onto the live store: the scheme's colour table and
 * attributes over the *current* colours, as one undoable step that touches
 * only the colours area (F5). Read and update run in the same tick.
 */
export function applyColourSchemeToStore(
  parsed: ParsedV4s,
  store: { getState(): Pick<SceneStoreState, 'document' | 'update'> },
): void {
  const colours = colourSchemeColours(parsed, store.getState().document.colours);
  store.getState().update((draft) => {
    draft.colours = colours;
  });
}

/** The raw binary picker: `.bin` is the legacy converter's spelling; "All files" also works. */
const BINARY_ELEVATION_ACCEPT = '.bin,.dem,.raw,.dat';

/** A script dimension: the renderer reads `%f` and truncates it to an int. */
function scriptSide(value: string | undefined, label: 'width' | 'height'): number {
  const parsed = Math.trunc(Number(value));
  if (!Number.isFinite(parsed) || parsed < 2 || parsed > MAX_REGION_SAMPLES) {
    throw new Error(
      `LoadBinaryDEM: the ${label} must be 2 … ${MAX_REGION_SAMPLES} samples, not "${value ?? ''}"`,
    );
  }
  return parsed;
}

/** What `LoadBinaryDEM` needs from its host (faked in the unit test). */
export interface BinaryDemScriptDeps {
  /** Read the named file (the install route, or the picker fallback). */
  read: (path: string, context: ScriptContext) => Promise<Uint8Array>;
  /** Install the decoded grid as the landscape. */
  import: (name: string, bytes: Uint8Array, options: BinaryElevationOptions) => Promise<unknown>;
}

/**
 * `LoadBinaryDEM <file> <width> <height> [spacing]` — the renderer's raw int16
 * import (, scan format `%s %s %f %f` + ).
 *
 * The renderer takes the path and two dimensions (truncated to int) and reads
 * little-endian samples with no header skip; that is the arity kept here. The
 * optional fourth argument is a port extension for the cell spacing, which a
 * raw file cannot carry: without it the loader default (30 m) is used.
 *
 * Script runs are headless: missing dimensions are an error, never a dialog.
 */
export function createLoadBinaryDEMHook(deps: BinaryDemScriptDeps): ScriptHook {
  return async (args, context) => {
    const [path, widthText, heightText, spacingText] = args;
    if (!path || widthText === undefined || heightText === undefined) {
      throw new Error(
        'LoadBinaryDEM needs a file, width and height: LoadBinaryDEM <file> <width> <height> [spacing]',
      );
    }
    const width = scriptSide(widthText, 'width');
    const height = scriptSide(heightText, 'height');
    const cellSize = spacingText === undefined ? DEFAULT_BINARY_CELL_SIZE : Number(spacingText);
    if (!Number.isFinite(cellSize) || cellSize <= 0) {
      throw new Error(`LoadBinaryDEM: the spacing must be a positive number, not "${spacingText}"`);
    }
    const bytes = await deps.read(context.path || path, context);
    const expected = binaryElevationByteLength(width, height);
    if (bytes.byteLength !== expected) {
      throw new Error(
        `LoadBinaryDEM: ${bytes.byteLength.toLocaleString()} bytes is not a ${width} × ${height} ` +
          `grid of int16 samples (which needs exactly ${expected.toLocaleString()} bytes)`,
      );
    }
    const name = path.split(/[\\/]/).pop() || path;
    await deps.import(name, bytes, {
      width,
      height,
      byteOrder: 'little',
      headerSkip: 0,
      cellSize,
    });
  };
}

export function useSceneFile(): SceneFileApi {
  const store = useSceneStore;
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [placement, setPlacement] = useState<PlacementRequest | null>(null);
  const placementResolver = useRef<((mode: 'auto' | 'manual' | null) => void) | null>(null);
  /** Guarded actions in flight: `busy` is true until the *last* one ends. */
  const busyCount = useRef(0);
  /** True while a load (open/import/scheme/script) runs: one at a time. */
  const loading = useRef(false);
  const [binaryElevation, setBinaryElevation] = useState<BinaryElevationRequest | null>(null);
  const binaryResolver = useRef<((options: BinaryElevationOptions | null) => void) | null>(null);
  const [heightSummary, setHeightSummary] = useState<HeightSummary | null>(null);
  const summaryResolver = useRef<((accepted: boolean) => void) | null>(null);
  const [unsaved, setUnsaved] = useState<UnsavedRequest | null>(null);
  const unsavedResolver = useRef<((proceed: boolean) => void) | null>(null);
  /** Synchronous twin of `unsaved` (a Save answer re-checks it after awaiting). */
  const unsavedOpen = useRef(false);

  const finishUnsaved = useCallback((proceed: boolean) => {
    const resolve = unsavedResolver.current;
    unsavedResolver.current = null;
    unsavedOpen.current = false;
    setUnsaved(null);
    resolve?.(proceed);
  }, []);

  const confirmUnsaved = useCallback(
    (action: UnsavedAction, target: string | null = null): Promise<boolean> => {
      if (!store.getState().isDirty()) return Promise.resolve(true);
      // One question at a time: a newer request (Alt-X over an open load
      // prompt) cancels the older one rather than leaving it hanging.
      if (unsavedResolver.current) finishUnsaved(false);
      unsavedOpen.current = true;
      setUnsaved({ action, sceneName: store.getState().fileName, target, saving: false });
      return new Promise<boolean>((resolve) => {
        unsavedResolver.current = resolve;
      });
    },
    [finishUnsaved, store],
  );

  const resolvePlacement = useCallback((mode: 'auto' | 'manual' | null) => {
    placementResolver.current?.(mode);
    placementResolver.current = null;
    setPlacement(null);
  }, []);

  const askPlacement = useCallback((request: PlacementRequest) => {
    setPlacement(request);
    return new Promise<'auto' | 'manual' | null>((resolve) => {
      placementResolver.current = resolve;
    });
  }, []);

  const resolveBinaryElevation = useCallback((options: BinaryElevationOptions | null) => {
    binaryResolver.current?.(options);
    binaryResolver.current = null;
    setBinaryElevation(null);
  }, []);

  const resolveHeightSummary = useCallback((accepted: boolean) => {
    summaryResolver.current?.(accepted);
    summaryResolver.current = null;
    setHeightSummary(null);
  }, []);

  /** Show the summary of a georeferenced raster; rasters without a location pass. */
  const confirmHeightSummary = useCallback((parsed: ParsedHeight, fileName: string) => {
    if (!parsed.geo) return Promise.resolve(true);
    setHeightSummary(summariseHeight(parsed, fileName));
    return new Promise<boolean>((resolve) => {
      summaryResolver.current = resolve;
    });
  }, []);

  const askBinaryElevation = useCallback((request: BinaryElevationRequest) => {
    setBinaryElevation(request);
    return new Promise<BinaryElevationOptions | null>((resolve) => {
      binaryResolver.current = resolve;
    });
  }, []);

  const [scriptPause, setScriptPause] = useState<ScriptPauseRequest | null>(null);
  const scriptPauseResolver = useRef<((answer: ScriptPauseAnswer) => void) | null>(null);

  const resolveScriptPause = useCallback((answer: ScriptPauseAnswer) => {
    const resolve = scriptPauseResolver.current;
    scriptPauseResolver.current = null;
    setScriptPause(null);
    resolve?.(answer);
  }, []);

  /** Suspend the run at a `Pause` until the dialog answers. */
  const askScriptPause = useCallback((request: ScriptPauseRequest) => {
    setScriptPause(request);
    return new Promise<ScriptPauseAnswer>((resolve) => {
      scriptPauseResolver.current = resolve;
    });
  }, []);

  /** Path-taking hooks: the dev install route, else ask for the file (F10). */
  const readScriptFile = useMemo(() => createScriptFileReader(), []);

  /**
   * Run a file action with status reporting. Loads are sequenced: a second
   * load while one is in flight (a slow parse, an open placement prompt or
   * map pick) is refused, so a slower earlier load can never install over a
   * later one. `busy` counts every guarded action, so one finishing does not
   * clear it while another still runs (the blob-sweep gate reads it).
   */
  const guard = useCallback(
    async (label: string, action: () => Promise<string | null>, options?: { load?: boolean }) => {
      const load = options?.load === true;
      if (load && loading.current) {
        setError(`${label}: another load is still in progress — wait for it to finish`);
        return;
      }
      if (load) loading.current = true;
      busyCount.current += 1;
      setBusy(true);
      setError(null);
      try {
        const result = await action();
        if (result) setMessage(result);
      } catch (cause) {
        const text = cause instanceof Error ? cause.message : String(cause);
        setError(`${label}: ${text}`);
        setMessage(`${label} failed`);
      } finally {
        if (load) loading.current = false;
        busyCount.current -= 1;
        if (busyCount.current === 0) setBusy(false);
      }
    },
    [],
  );

  /**
   * Install a decoded scene document: a smaller imported landscape in fixed
   * size mode goes through the Manual/Auto placement prompt; anything
   * else replaces the open scene. Shared by Open Landscape and the modern
   * height-data imports.
   */
  const install = useCallback(
    async (name: string, incoming: SceneDocument, confirm?: UnsavedAction): Promise<string> => {
      // A user-initiated load asks before dropping unsaved edits (the startup
      // scene and the autosave Discard path pass no action and never ask).
      if (confirm && !(await confirmUnsaved(confirm, name))) {
        return `${name}: load cancelled — the open scene is unchanged`;
      }
      const state = store.getState();
      let document = incoming;
      let note = '';
      const source = incoming.terrain.source;
      const current = state.document.settings.grid_size;
      const smaller =
        source.kind === 'imported' &&
        (source.width < current[0] || source.height < current[1]) &&
        incoming.settings.landscape_size_mode === LANDSCAPE_SIZE_FIXED;
      if (smaller) {
        const placed = await placeSmallerLandscape(
          name,
          incoming,
          () => store.getState().document,
          askPlacement,
        );
        // A cancelled picker leaves the open scene untouched.
        if (!placed) return `${name}: load cancelled`;
        document = placed.document;
        note = placed.note;
      }
      store.getState().replaceDocument(document, name);
      return `${name}: ${document.settings.grid_size.join(' × ')} grid, ${
        document.terrain.source.kind === 'imported' ? 'imported' : 'generated'
      } terrain${note}`;
    },
    [askPlacement, confirmUnsaved, store],
  );

  /**
   * Decode a raw binary grid and install it: the File ▸ Import ▸ Binary
   * Elevation Data leaf's last step. Same size rule as the other imports (a
   * larger grid is rejected in fixed size mode); the decoded samples go through
   * the kernel's `height_grid_from_values`, so the topo map, renderer, colour
   * maps, trees and objects need no special case.
   */
  const installBinary = useCallback(
    async (name: string, bytes: Uint8Array, options: BinaryElevationOptions): Promise<string> => {
      const base = store.getState().document;
      const parsed = await parseBinaryHeight(name, bytes, options);
      const installed = await install(name, await heightDocument(name, parsed, base), 'import');
      return `${installed} (${describeHeightImport(parsed)})${warningsSuffix(parsed)}`;
    },
    [install, store],
  );

  const open = useCallback(
    async (name: string, bytes: Uint8Array, confirm?: UnsavedAction) => {
      if (extensionOf(name) === '.scm') {
        // A colour scheme edits the open scene: one undoable step on the
        // colours alone, applied to the document as it is *after* the parse,
        // so edits made meanwhile survive (F5: colour table + attributes).
        const parsed = parseContainer(await getKernelClient().parseV4s(bytes));
        applyColourSchemeToStore(parsed, store);
        return `${name}: colour scheme applied`;
      }
      const incoming = await readSceneDocument(name, bytes, store.getState().document);
      return install(name, incoming, confirm);
    },
    [install, store],
  );

  /**
   * File ▸ New Landscape: replace the document with the bundled startup scene.
   * It goes through the same load guard and unsaved-changes question as a file
   * open, because the reset clears the undo history with the old scene.
   */
  const newScene = useCallback(
    () =>
      guard(
        'New Landscape',
        async () => {
          if (!(await confirmUnsaved('new', 'the startup scene'))) {
            return 'New Landscape cancelled — the open scene is unchanged';
          }
          store.getState().replaceDocument(await startupSceneOrDefault());
          return 'New landscape: the startup scene is open';
        },
        LOAD,
      ),
    [confirmUnsaved, guard, store],
  );

  /**
   * The bundled startup scene, installed without the unsaved-changes question:
   * it only runs on a first visit (no autosave record) and after the record is
   * discarded, when the open placeholder has nothing to lose. An unreadable
   * bundle leaves the placeholder in place.
   */
  const loadStartupScene = useCallback(
    () =>
      guard(
        'Startup scene',
        async () => {
          const document = await loadStartupSceneDocument();
          if (!document) return null;
          store.getState().replaceDocument(document, STARTUP_SCENE_NAME);
          return `${STARTUP_SCENE_NAME}: the bundled startup scene is open`;
        },
        LOAD,
      ),
    [guard, store],
  );

  const openLandscape = useCallback(
    () =>
      guard(
        'Open Landscape',
        async () => {
          const file = await openFile(LANDSCAPE_ACCEPT, 'Landscape');
          if (!file) return null;
          return open(file.name, file.bytes, 'open');
        },
        LOAD,
      ),
    [guard, open],
  );

  const exportV4s = useCallback(
    () =>
      guard('Export .V4S', async () => {
        // The elevation section of an edited or generated landscape is the
        // derived grid, so wait until it matches the document — an armed
        // Stretch preview is dropped, so a save never writes an uncommitted view.
        await settleAppliedTerrain();
        const state = store.getState();
        const runtime = getTerrainRuntime();
        const name = withExtension(state.fileName ?? 'landscape.v4s', '.v4s');
        await whenColorMapsSettled();
        const grid = runtime.status === 'idle' ? runtime.grid : null;
        const maps = getColorMaps().maps;
        // The renderer saves the post-advance phase global, which VistaScape
        // keeps outside the document (a render is not an undoable edit). Read
        // the live phase here, once, so the header and every section see the
        // same document. Without an advance this is the document itself, so an
        // untouched scene still exports byte-identically.
        const exported = withLiveWavePhase(state.document);
        const cloudPattern = await exportCloudPattern(exported);
        const bytes = await containerBytesFromDocument(exported, sceneBlobStore(), {
          grid,
          // With no pattern blob the clouds are the generated pattern; it is
          // written when the clouds section is (v4s.ts exportSections).
          cloudPattern,
          // The water (sea, imported oceans, rivers and lakes) lives in the
          // colour-map section; VistaScape's colour map fills the land slots.
          waterSlots: grid ? runtime.waterSlots : null,
          colorMap: grid && maps?.grid === grid ? maps.color : null,
          // The tree layer's auto codes: a built colour map carries them, so a
          // reloaded export draws the trees the renderer's Trees pass baked in
          // (TR12).
          treeCodes: grid && maps?.grid === grid ? (maps.trees?.codes ?? null) : null,
          // The shade-map section carries the live derived map when a bake or a
          // resize makes the imported one stale (v4s.ts), so a baked export no
          // longer omits it.
          shadeMap: grid && maps?.grid === grid ? maps.shade : null,
          // The renderer asks "Embed textures or only their names?" here; the
          // Texture screen carries the answer (names-only by default).
          embedTextures: useUiStore.getState().embedTextures,
        });
        const result = await saveContainer(name, bytes, '.v4s', 'Landscape');
        return result && `${result.saved}: exported (${result.size})`;
      }),
    [guard, store],
  );

  const saveElevationsOnly = useCallback(
    () =>
      guard('Save Elevations Only', async () => {
        // Same sequencing as `exportV4s`: the derived grid is the elevation
        // section of an edited or generated landscape, and the colour maps are
        // part of the settled state even though this file carries none of them.
        await settleAppliedTerrain();
        const state = store.getState();
        const runtime = getTerrainRuntime();
        await whenColorMapsSettled();
        const grid = runtime.status === 'idle' ? runtime.grid : null;
        // An unedited import still has its height blob to write; without a grid
        // and without one there is no landscape at all (terrainRuntime's
        // message style).
        if (!grid && state.document.terrain.source.kind !== 'imported') {
          return 'Nothing to export — generate a landscape first.';
        }
        // The header carries the live wave phase, as `exportV4s` writes it;
        // no other section is derived from it here.
        const exported = withLiveWavePhase(state.document);
        const name = withExtension(state.fileName ?? 'landscape.v4s', '.v4s');
        const bytes = await containerBytesFromDocument(
          exported,
          sceneBlobStore(),
          elevationOnlyOptions(exported, grid),
        );
        const result = await saveContainer(name, bytes, '.v4s', 'Landscape');
        return result && `${result.saved}: elevations exported (${result.size})`;
      }),
    [guard, store],
  );

  const saveLandscape = useCallback(
    () =>
      guard('Save Landscape', async () => {
        const state = store.getState();
        // The save picker and the archive write can take a while, and a load
        // is not blocked meanwhile. `loads` tells a load from an edit, so a
        // document opened during the save is not marked clean with this file.
        const loads = state.loads;
        const name = withExtension(state.fileName ?? 'landscape.v4s', '.vscape');
        // The native format is the document itself (a lossless archive of
        // `scene.json`), so it keeps the typed `wave_phase`: the live phase is
        // session state and only the VistaScape `.V4S` export mirrors the
        // expected global (docs/user-guide.md).
        const bytes = await documentToNative(state.document, sceneBlobStore());
        const saved = await saveFile(name, bytes, '.vscape', 'VistaScape web scene');
        if (!saved) return null;
        const current = store.getState();
        if (current.loads !== loads) return null;
        current.markSaved(state.revision, saved);
        return `${saved}: saved (${bytes.byteLength.toLocaleString()} bytes)`;
      }),
    [guard, store],
  );

  const loadColourScheme = useCallback(
    () =>
      guard(
        'Load Color Scheme',
        async () => {
          const file = await openFile(SCHEME_ACCEPT, 'VistaScape color scheme');
          if (!file) return null;
          return open(file.name, file.bytes);
        },
        LOAD,
      ),
    [guard, open],
  );

  const saveColourScheme = useCallback(
    () =>
      guard('Save Color Scheme', async () => {
        const state = store.getState();
        const name = withExtension(state.fileName ?? 'scheme.v4s', '.scm');
        const bytes = await containerBytesFromDocument(state.document, sceneBlobStore(), {
          sections: SCHEME_SECTIONS,
          hasLandscape: false,
        });
        const result = await saveContainer(name, bytes, SCHEME_ACCEPT, 'VistaScape color scheme');
        return result && `${result.saved}: colour scheme saved (${result.size})`;
      }),
    [guard, store],
  );

  /** Parse, confirm and install one height file of a known format. */
  const importHeightFile = useCallback(
    async (format: HeightImportFormat, file: OpenedFile): Promise<string | null> => {
      const base = store.getState().document;
      const parsed = await parseHeightFile(file.bytes, format, file.name);
      if (!(await confirmHeightSummary(parsed, file.name))) {
        return `${file.name}: import cancelled`;
      }
      const installed = await install(
        file.name,
        await heightDocument(file.name, parsed, base),
        'import',
      );
      return `${installed} (${describeHeightImport(parsed)})${warningsSuffix(parsed)}`;
    },
    [confirmHeightSummary, install, store],
  );

  const importHeightData = useCallback(
    (format: HeightImportFormat) => {
      const definition = HEIGHT_IMPORTS[format];
      return guard(
        `Import ${definition.label}`,
        async () => {
          const file = await openFile(definition.accept, definition.description);
          if (!file) return null;
          return importHeightFile(format, file);
        },
        LOAD,
      );
    },
    [guard, importHeightFile],
  );

  const importBinaryElevation = useCallback(
    () =>
      guard(
        'Import Binary Elevation Data',
        async () => {
          const file = await openFile(BINARY_ELEVATION_ACCEPT, 'Binary elevation data');
          if (!file) return null;
          const base = store.getState().document;
          const options = await askBinaryElevation({
            fileName: file.name,
            byteLength: file.bytes.byteLength,
            guess: guessBinaryLayout(file.bytes.byteLength, {
              name: file.name,
              fallback: base.settings.grid_size,
            }),
          });
          // A cancelled dialog leaves the open scene untouched.
          if (!options) return `${file.name}: import cancelled`;
          return installBinary(file.name, file.bytes, options);
        },
        LOAD,
      ),
    [askBinaryElevation, guard, installBinary, store],
  );

  /** Assemble tile files into one landscape (File ▸ Open Region…, online fetch). */
  const installRegionFiles = useCallback(
    async (files: OpenedFile[]): Promise<string | null> => {
      const base = store.getState().document;
      const tiles = await parseRegionTileFiles(files);
      const region = assembleRegion(tiles);
      const parsed = await heightGridFromSamples({
        samples: region.samples,
        width: region.width,
        height: region.height,
        cellX: region.cellX,
        cellY: region.cellY,
        originX: region.originX,
        originY: region.originY,
        name: region.name,
        format: region.format,
        warnings: region.warnings,
        ...(region.geo ? { geo: region.geo } : {}),
      });
      if (!(await confirmHeightSummary(parsed, region.name))) {
        return `${region.name}: import cancelled`;
      }
      // The assembled grid becomes its own landscape, or — smaller, in fixed
      // size mode — the Manual/Auto placement prompt (same rule as an
      // import: a larger grid is rejected).
      const document = await heightDocument(`${region.name}.dem`, parsed, base);
      const installed = await install(region.name, document, 'region');
      return `${installed} (${describeRegion(region)})${warningsSuffix(parsed)}`;
    },
    [confirmHeightSummary, install, store],
  );

  const openRegion = useCallback(
    () =>
      guard(
        'Open Region',
        async () => {
          const files = await openFiles(REGION_ACCEPT, 'VistaScape region tiles');
          if (files.length === 0) return null;
          // A lone Landscape is just a normal open (which keeps its own
          // camera/settings); the legacy converter's tiles and the height sources go through
          // the assembled-import path below.
          const first = files[0]!;
          if (files.length === 1 && isVistaTile(first.bytes)) {
            return open(first.name, first.bytes, 'region');
          }
          return installRegionFiles(files);
        },
        LOAD,
      ),
    [guard, installRegionFiles, open],
  );

  const importOnlineTiles = useCallback(
    (request: OnlineAreaRequest, template: string) =>
      guard(
        'Online Elevation Tiles',
        async () => {
          const base = store.getState().document;
          const plan = planArea(request);
          const total = plan.tiles.length;
          setMessage(`Downloading elevation tiles… 0/${total}`);
          const files = await fetchTiles(template, plan.tiles, undefined, {
            onProgress: (done) => setMessage(`Downloading elevation tiles… ${done}/${total}`),
          });
          setMessage('Resampling elevation tiles…');
          const decoded = await Promise.all(
            files.map((file) => decodeTerrariumPixels(file.bytes, file.name)),
          );
          const name = onlineAreaName(request);
          const parsed = await heightGridFromSamples({
            samples: resampleArea(request, plan, decoded),
            width: request.samples,
            height: request.samples,
            cellX: request.spacing,
            cellY: request.spacing,
            originX: 0,
            originY: 0,
            name,
            format: 'Terrarium tiles (online)',
            warnings: [...plan.warnings, 'elevations are stored as whole metres'],
            geo: {
              lat: request.lat,
              lon: request.lon,
              crs: 'WGS84 (resampled from Web Mercator tiles)',
              source: `Terrarium z${plan.zoom}, ${total} tiles`,
            },
          });
          if (!(await confirmHeightSummary(parsed, name))) return `${name}: import cancelled`;
          const document = await heightDocument(`${name}.dem`, parsed, base);
          const installed = await install(name, document, 'import');
          const km = (plan.extentMetres / 1000).toFixed(1);
          return `${installed} (${km} × ${km} km, zoom ${plan.zoom}, ${total} tiles)${warningsSuffix(parsed)}`;
        },
        LOAD,
      ),
    [confirmHeightSummary, guard, install, store],
  );

  const runScriptFile = useCallback(
    (request?: RunScriptRequest) =>
      guard(
        'Run Script',
        async () => {
          // The directory picker needs the click's transient activation, so it
          // is opened before the file read (the dialog already chose the file,
          // F9). A dismissed picker cancels the run.
          let directory: DirectorySaveSink | null = null;
          if (request?.output?.mode === 'directory') {
            directory = await openDirectorySink();
            if (!directory) return 'Run Script cancelled — no output folder chosen';
          }
          const file = request?.file ?? (await openFile('.scr', 'Script'));
          if (!file) return null;
          const text = decodeScriptBytes(file.bytes);
          // A script that loads a landscape replaces the open scene (and its
          // undo history); one that only sets parameters edits it in undoable
          // steps and needs no confirmation.
          if (scriptReplacesScene(text) && !(await confirmUnsaved('script', file.name))) {
            return `${file.name}: script not run — the open scene is unchanged`;
          }

          const targaRle = () => store.getState().document.settings.targa_rle !== 0;
          const jpegQuality = () => store.getState().document.settings.jpeg_quality;
          /** Save* commands write the script's path; a browser downloads it. */
          const writeScriptFile = async (name: string, bytes: Uint8Array): Promise<void> => {
            if (directory) await directory.writeFile(name, bytes);
            else download(name, bytes);
          };
          /** The last Render/frame-line result; Save* commands need it. */
          let lastFrame: RenderedFrame | null = null;

          // `-o<base>` / `-t<letter>`: AutoSave writes every rendered frame to
          // the ZIP or the picked folder (F9). Without a request output the
          // interpreter keeps AutoSave off, as the renderer does without `-o`.
          const outputBase = request?.output
            ? request.output.base.trim() ||
              (file.name.split(/[\\/]/).pop() ?? '').replace(/\.scr$/i, '') ||
              'frames'
            : '';
          let frameOutput: ScriptFrameOutput | null = null;
          if (request?.output) {
            frameOutput =
              request.output.mode === 'directory' && directory
                ? createDirectoryFrameOutput(directory)
                : await createFallbackZipOutput(
                    `${outputBase.split(/[\\/]/).pop() ?? 'frames'}.zip`,
                  );
          }
          const outputFormat: ScriptFrameFormat = request?.output?.format ?? 'png';
          const pendingFrames: Promise<void>[] = [];
          let frameSaveError: string | null = null;
          const outputSink = frameOutput;

          const hooks: Record<string, ScriptHook> = {
            ...terrainScriptHooks(),
            ...cloudScriptHooks(readScriptFile),
            ...imageScriptHooks(readScriptFile),
            // F9: the six Save* commands encode the last rendered frame with
            // the 24-bit BMP/Targa writers or JPEG; SavePCX stays out of scope.
            ...createSaveImageHooks({
              lastFrame: () => lastFrame,
              targaRle,
              jpegQuality,
              write: writeScriptFile,
            }),
            // F10: the six Load* commands put a picture in the run's image
            // buffer — the same `lastFrame` the Save* commands read.
            ...createLoadImageHooks({
              read: readScriptFile,
              decode: decodeImageFile,
              setImage: (frame) => {
                lastFrame = frame;
              },
            }),
            // F10: `LoadScheme`/`LoadCMap` apply an old Vista colour map's
            // colour table through the GUI's scheme loader (one undo step).
            ...createColourMapHooks({
              read: readScriptFile,
              parse: async (bytes) => parseContainer(await getKernelClient().parseV4s(bytes)),
              apply: (parsed) => applyColourSchemeToStore(parsed, store),
            }),
            LoadLandscape: async (args, context) => {
              const file = await readScriptFile({
                path: context.path || args[0] || '',
                command: 'LoadLandscape',
                accept: LANDSCAPE_ACCEPT,
                description: 'Landscape',
                report: context.report,
              });
              // The script command applies every header field even for a `.SCM`
              // (scm.md "Loading"), unlike the File menu's colour-scheme load.
              const document = await readSceneDocument(
                file.name,
                file.bytes,
                store.getState().document,
                { scheme: 'settings' },
              );
              store
                .getState()
                .replaceDocument(document, file.name.split(/[\\/]/).pop() ?? file.name);
            },
            // Raw int16 import: headless, so the dimensions come
            // from the script and a missing one is an error, never a dialog.
            // Like the LoadLandscape hook it replaces the landscape without the
            // placement prompt (docs/formats/dem.md § Raw int16 elevations).
            LoadBinaryDEM: createLoadBinaryDEMHook({
              read: async (path, context) =>
                (
                  await readScriptFile({
                    path,
                    command: 'LoadBinaryDEM',
                    accept: BINARY_ELEVATION_ACCEPT,
                    description: 'Binary elevation data',
                    report: context.report,
                  })
                ).bytes,
              import: async (name, bytes, options) => {
                const base = store.getState().document;
                const parsed = await parseBinaryHeight(name, bytes, options);
                store.getState().replaceDocument(await heightDocument(name, parsed, base), name);
              },
            }),
            // F10: the renderer's modal "Continue or Stop script?". The run
            // suspends until the dialog answers; Stop ends it like `Stop`.
            Pause: async (_args, context) => {
              const answer = await askScriptPause({ script: file.name, line: context.line });
              if (answer === 'stop') {
                context.report('info', 'Pause: stopped at the prompt');
                context.stop();
              } else {
                context.report('info', 'Pause: continued');
              }
            },
            Render: async (_args, context) => {
              const frame = await renderFinal();
              if (!frame) {
                context.report('warning', 'Render: no 3D view is open to render with');
                return;
              }
              // Returning the frame makes the interpreter AutoSave it when an
              // output base is set; Save* reads the same frame afterwards.
              lastFrame = frame;
              return frame;
            },
          };
          const result = await runScript(text, store, {
            hooks,
            placeholders: { job: '' },
            output: request?.output
              ? { base: outputBase, format: request.output.format }
              : undefined,
            onFrameSaved: outputSink
              ? (frame, name) => {
                  pendingFrames.push(
                    (async () => {
                      const bytes = await encodeScriptImage(frame, outputFormat, {
                        targaRle: targaRle(),
                        jpegQuality: jpegQuality(),
                      });
                      await outputSink.add(name, bytes);
                    })().catch((error: unknown) => {
                      frameSaveError ??= error instanceof Error ? error.message : String(error);
                    }),
                  );
                }
              : undefined,
          });
          await Promise.all(pendingFrames);
          const saved = outputSink ? await outputSink.finish() : null;
          const summary = `${file.name}: ${result.commands} commands, ${result.frames} frames, ${result.errors} errors, ${result.warnings} warnings`;
          return [summary, saved, frameSaveError ? `frame save failed: ${frameSaveError}` : null]
            .filter((part): part is string => Boolean(part))
            .join('. ');
        },
        LOAD,
      ),
    [askScriptPause, confirmUnsaved, guard, readScriptFile, store],
  );

  /**
   * Open a file that arrived from outside the app (share target, installed file
   * handler) through the same paths as the File menu: scenes confirm unsaved
   * edits, heightmaps show their import summary, scripts run without output.
   */
  const openSharedFile = useCallback(
    (file: OpenedFile) => {
      const kind = classifySharedFile(file.name);
      if (kind.kind === 'unsupported') {
        pushToast({ tone: 'error', message: 'Cannot open that file', detail: kind.reason });
        return Promise.resolve();
      }
      if (kind.kind === 'script') return runScriptFile({ file, output: null });
      if (kind.kind === 'height') {
        return guard('Open shared file', async () => importHeightFile(kind.format, file), LOAD);
      }
      return guard('Open shared file', () => open(file.name, file.bytes, 'open'), LOAD);
    },
    [guard, importHeightFile, open, runScriptFile],
  );

  /**
   * The confirmation's answers. Save goes through Save Landscape (a non-load
   * guarded action, so it runs while the load that asked is still in flight)
   * and continues only when the scene came out clean: a cancelled picker, a
   * failed write or an edit made during the save keeps the dialog open.
   */
  const resolveUnsaved = useCallback(
    async (answer: UnsavedAnswer) => {
      if (!unsavedResolver.current) return;
      if (answer !== 'save') {
        finishUnsaved(answer === 'discard');
        return;
      }
      const resolver = unsavedResolver.current;
      setUnsaved((current) => current && { ...current, saving: true });
      await saveLandscape();
      // The request may have been superseded while the save ran.
      if (unsavedResolver.current !== resolver || !unsavedOpen.current) return;
      if (store.getState().isDirty()) {
        setUnsaved((current) => current && { ...current, saving: false });
        return;
      }
      finishUnsaved(true);
    },
    [finishUnsaved, saveLandscape, store],
  );

  // One object per state change, so `App`'s callbacks that close over the API
  // stay stable across unrelated re-renders (status messages, render progress).
  return useMemo(
    () => ({
      busy,
      message,
      error,
      placement,
      resolvePlacement,
      binaryElevation,
      resolveBinaryElevation,
      heightSummary,
      resolveHeightSummary,
      unsaved,
      confirmUnsaved,
      resolveUnsaved,
      newScene,
      loadStartupScene,
      openLandscape,
      openSharedFile,
      saveLandscape,
      exportV4s,
      saveElevationsOnly,
      loadColourScheme,
      saveColourScheme,
      runScriptFile,
      scriptPause,
      resolveScriptPause,
      importHeightData,
      importBinaryElevation,
      openRegion,
      importOnlineTiles,
    }),
    [
      busy,
      message,
      error,
      placement,
      resolvePlacement,
      binaryElevation,
      resolveBinaryElevation,
      heightSummary,
      resolveHeightSummary,
      unsaved,
      confirmUnsaved,
      resolveUnsaved,
      newScene,
      loadStartupScene,
      openLandscape,
      openSharedFile,
      saveLandscape,
      exportV4s,
      saveElevationsOnly,
      loadColourScheme,
      saveColourScheme,
      runScriptFile,
      scriptPause,
      resolveScriptPause,
      importHeightData,
      importBinaryElevation,
      openRegion,
      importOnlineTiles,
    ],
  );
}
