/**
 * The scene store: Zustand holding the document, with Immer patches for
 * undo/redo and a revision counter per document area (port-plan §4).
 *
 * Undo granularity: one step per committed edit. A slider
 * drag passes the same `coalesce` key for every value it emits, so the whole
 * drag collapses into one step; any other edit closes the run.
 *
 * The revision counters are what the derived caches key on: the
 * renderer re-uploads a texture when `revisions.terrain` moved, the colour map
 * is recomputed when `revisions.colours`/`settings` moved, and so on.
 */
import { applyPatches, enablePatches, produceWithPatches, type Patch } from 'immer';
import { create } from 'zustand';

import { createDefaultDocument, type SceneDocument } from './document';

enablePatches();

/** Document areas a cache can be keyed on. */
export type SceneArea =
  'settings' | 'colours' | 'terrain' | 'objects' | 'trees' | 'path' | 'editor' | 'animation';

const AREAS: readonly SceneArea[] = [
  'settings',
  'colours',
  'terrain',
  'objects',
  'trees',
  'path',
  'editor',
  'animation',
];

/** Optional top-level fields that are editor metadata only (names, views, queue, looks). */
const EDITOR_HEADS: ReadonlySet<string> = new Set(['materials', 'views', 'looks', 'renderQueue']);

/** Which area a patch belongs to (`textures`/`importV4s` count as terrain/import). */
export function areaOfPatchPath(path: readonly (string | number)[]): SceneArea {
  const head = String(path[0] ?? '');
  if (head === 'textures' || head === 'importV4s') return 'terrain';
  // Roads are placement state: a road edit rebuilds the colour map (the slot
  // overlay) and the tree layer, exactly like a house click.
  if (head === 'roads') return 'objects';
  if (EDITOR_HEADS.has(head)) return 'editor';
  // Real-world location of an imported DEM: metadata only, no cache keys on it.
  if (head === 'geo') return 'settings';
  return (AREAS as readonly string[]).includes(head) ? (head as SceneArea) : 'settings';
}

export interface EditOptions {
  /**
   * Coalesce consecutive edits that pass the same key into one undo step
   * (a slider drag). `undefined` always starts a new step.
   */
  coalesce?: string;
}

/**
 * Consecutive edits with the same coalesce key only merge while they arrive
 * this close together; a pause starts a new step, so two separate drags of the
 * same control (or two wheel bursts) stay two undo steps.
 */
export const COALESCE_WINDOW_MS = 1000;

interface HistoryEntry {
  patches: Patch[];
  inverse: Patch[];
  coalesce: string | null;
  /** When the entry was last extended (for the coalesce window). */
  at: number;
  /** The document revision before and after the entry, so undo/redo restore
   * the dirty flag exactly (undoing back to the saved state is not dirty). */
  revisionBefore: number;
  revisionAfter: number;
}

export interface SceneStoreState {
  document: SceneDocument;
  /** Name of the file the document was loaded from or last saved to. */
  fileName: string | null;
  /**
   * Identifies the document state: every new state gets a fresh, never reused
   * number, and undo/redo restore the number of the state they return to. The
   * scene info panel's dirty flag and autosave compare it.
   */
  revision: number;
  /** The highest revision ever handed out (so new states never reuse one). */
  lastRevision: number;
  /** True right after undo/redo/load: the next edit never coalesces. */
  sealed: boolean;
  /** Bumped by `replaceDocument` only, so subscribers can tell a load from an edit. */
  loads: number;
  /** The revision the file on disk matches. */
  savedRevision: number;
  revisions: Record<SceneArea, number>;
  past: HistoryEntry[];
  future: HistoryEntry[];

  /** Apply an Immer recipe to the document as one undoable step. */
  update(recipe: (draft: SceneDocument) => void, options?: EditOptions): void;
  undo(): void;
  redo(): void;
  /**
   * Undo the newest step **and forget it**: it cannot be redone, and the redo
   * stack is left as it was. For a step that turned out not to apply, such as
   * a long terrain edit the user cancelled while it ran.
   */
  retract(): void;
  /** Replace the whole document (a file load); clears the history. */
  replaceDocument(document: SceneDocument, fileName?: string | null): void;
  /**
   * Mark a revision as saved: the one captured when the save started (edits
   * made while the save was in flight stay dirty), or the current one.
   * `fileName` records the name the file was saved under.
   */
  markSaved(revision?: number, fileName?: string): void;
  /** True when there are unsaved edits. */
  isDirty(): boolean;
}

function bumpRevisions(
  revisions: Record<SceneArea, number>,
  patches: readonly Patch[],
): Record<SceneArea, number> {
  const next = { ...revisions };
  for (const patch of patches) next[areaOfPatchPath(patch.path)] += 1;
  return next;
}

/** Create an independent store (tests use this; the app uses `useSceneStore`). */
export function createSceneStore(initial?: SceneDocument) {
  return create<SceneStoreState>()((set, get) => ({
    document: initial ?? createDefaultDocument(),
    fileName: null,
    revision: 0,
    lastRevision: 0,
    sealed: true,
    loads: 0,
    savedRevision: 0,
    revisions: {
      settings: 0,
      colours: 0,
      terrain: 0,
      objects: 0,
      trees: 0,
      path: 0,
      editor: 0,
      animation: 0,
    },
    past: [],
    future: [],

    update: (recipe, options) => {
      const state = get();
      const [document, patches, inverse] = produceWithPatches(state.document, recipe);
      if (patches.length === 0) return;
      const coalesce = options?.coalesce ?? null;
      const top = state.past[state.past.length - 1];
      const revision = state.lastRevision + 1;
      const now = Date.now();
      let past: HistoryEntry[];
      if (
        coalesce !== null &&
        !state.sealed &&
        top &&
        top.coalesce === coalesce &&
        top.revisionAfter === state.revision &&
        now - top.at < COALESCE_WINDOW_MS
      ) {
        // Same drag: extend the top entry, undoing the newest inverse first.
        past = [
          ...state.past.slice(0, -1),
          {
            patches: [...top.patches, ...patches],
            inverse: [...inverse, ...top.inverse],
            coalesce,
            at: now,
            revisionBefore: top.revisionBefore,
            revisionAfter: revision,
          },
        ];
      } else {
        past = [
          ...state.past,
          {
            patches,
            inverse,
            coalesce,
            at: now,
            revisionBefore: state.revision,
            revisionAfter: revision,
          },
        ];
      }
      set({
        document,
        past,
        future: [],
        revision,
        lastRevision: revision,
        sealed: false,
        revisions: bumpRevisions(state.revisions, patches),
      });
    },

    undo: () => {
      const state = get();
      const entry = state.past[state.past.length - 1];
      if (!entry) return;
      set({
        document: applyPatches(state.document, entry.inverse),
        past: state.past.slice(0, -1),
        future: [entry, ...state.future],
        revision: entry.revisionBefore,
        sealed: true,
        revisions: bumpRevisions(state.revisions, entry.patches),
      });
    },

    retract: () => {
      const state = get();
      const entry = state.past[state.past.length - 1];
      if (!entry) return;
      set({
        document: applyPatches(state.document, entry.inverse),
        past: state.past.slice(0, -1),
        revision: entry.revisionBefore,
        sealed: true,
        revisions: bumpRevisions(state.revisions, entry.patches),
      });
    },

    redo: () => {
      const state = get();
      const entry = state.future[0];
      if (!entry) return;
      set({
        document: applyPatches(state.document, entry.patches),
        past: [...state.past, entry],
        future: state.future.slice(1),
        revision: entry.revisionAfter,
        sealed: true,
        revisions: bumpRevisions(state.revisions, entry.patches),
      });
    },

    replaceDocument: (document, fileName = null) => {
      const state = get();
      set({
        document,
        fileName,
        past: [],
        future: [],
        revision: state.lastRevision + 1,
        lastRevision: state.lastRevision + 1,
        savedRevision: state.lastRevision + 1,
        sealed: true,
        loads: state.loads + 1,
        revisions: {
          settings: state.revisions.settings + 1,
          colours: state.revisions.colours + 1,
          terrain: state.revisions.terrain + 1,
          objects: state.revisions.objects + 1,
          trees: state.revisions.trees + 1,
          path: state.revisions.path + 1,
          editor: state.revisions.editor + 1,
          animation: state.revisions.animation + 1,
        },
      });
    },

    markSaved: (revision, fileName) =>
      set({
        savedRevision: revision ?? get().revision,
        ...(fileName !== undefined ? { fileName } : {}),
      }),

    isDirty: () => get().revision !== get().savedRevision,
  }));
}

/** The application's scene store. */
export const useSceneStore = createSceneStore();

// --- selectors -------------------------------------------------------------

export const selectDocument = (state: SceneStoreState): SceneDocument => state.document;
export const selectSettings = (state: SceneStoreState) => state.document.settings;
export const selectColours = (state: SceneStoreState) => state.document.colours;
export const selectPath = (state: SceneStoreState) => state.document.path;
export const selectCanUndo = (state: SceneStoreState): boolean => state.past.length > 0;
export const selectCanRedo = (state: SceneStoreState): boolean => state.future.length > 0;

/** True when one history entry touched `area`. */
function entryTouches(entry: HistoryEntry | undefined, area: SceneArea): boolean {
  return entry ? entry.patches.some((patch) => areaOfPatchPath(patch.path) === area) : false;
}

/**
 * True when the next undo/redo step changes the terrain. The terrain tools use
 * this so their buttons do not offer to undo an unrelated camera or colour
 * edit (the history itself is shared).
 */
export const selectCanUndoTerrain = (state: SceneStoreState): boolean =>
  entryTouches(state.past[state.past.length - 1], 'terrain');

export const selectCanRedoTerrain = (state: SceneStoreState): boolean =>
  entryTouches(state.future[0], 'terrain');
export const selectIsDirty = (state: SceneStoreState): boolean =>
  state.revision !== state.savedRevision;

/**
 * What the scene info panel shows. Plain fields only, so a shallow
 * comparison of two snapshots is enough (Zustand v5 requires a stable value
 * from a selector that builds an object).
 */
export interface SceneInfo {
  fileName: string | null;
  dirty: boolean;
  width: number;
  height: number;
  spacingX: number;
  spacingY: number;
  spacingZ: number;
  source: 'generated' | 'imported';
  minElevation: number | null;
  maxElevation: number | null;
  /** Camera position (m) and the derived heading/pitch (degrees). */
  cameraX: number;
  cameraY: number;
  cameraZ: number;
  heading: number;
  pitch: number;
}

export function selectSceneInfo(state: SceneStoreState): SceneInfo {
  const { document, fileName, revision, savedRevision } = state;
  const terrain = document.terrain.source;
  return {
    fileName,
    dirty: revision !== savedRevision,
    width: document.settings.grid_size[0],
    height: document.settings.grid_size[1],
    spacingX: document.settings.grid_spacing[0],
    spacingY: document.settings.grid_spacing[1],
    spacingZ: document.settings.grid_spacing[2],
    source: terrain.kind,
    minElevation: terrain.kind === 'imported' ? terrain.minElevation : null,
    maxElevation: terrain.kind === 'imported' ? terrain.maxElevation : null,
    cameraX: document.settings.camera_position[0],
    cameraY: document.settings.camera_position[1],
    cameraZ: document.settings.camera_position[2],
    heading: document.settings.heading,
    pitch: document.settings.pitch,
  };
}
