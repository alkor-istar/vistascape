/**
 * Unsaved-changes guard on the loads that replace the open scene
 * (docs/user-guide.md, "Unsaved changes"):
 *
 * - File ▸ Open Landscape, Open Region, the Import leaves and a Run Script
 *   whose script loads a landscape ask before replacing a dirty scene, with
 *   Exit's three answers: Save and continue, continue without saving, Cancel.
 * - Cancel (and a cancelled save) leaves the open scene and its dirty flag
 *   exactly as they were; Discard loads; a clean scene loads with no question.
 * - A script that only sets parameters edits the scene in undoable steps and
 *   does not ask.
 *
 * The hook runs on the app store with the file pickers and the save faked;
 * `.vscape` bytes keep the kernel out of the open path.
 */
import { act, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { UnsavedChangesDialog } from '@/app/UnsavedChangesDialog';
import { scriptReplacesScene, useSceneFile } from '@/app/useSceneFile';
import { MemoryBlobStore, setSceneBlobStore } from '@/io/blobStore';
import { openFile, openFiles, saveFile } from '@/io/fileAccess';
import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import { documentToNative } from '@/scene/native';
import {
  STARTUP_SCENE_NAME,
  loadStartupSceneDocument,
  startupSceneOrDefault,
} from '@/scene/startupScene';
import { useSceneStore } from '@/scene/store';

import { renderWithTheme } from './helpers';

const parsedGrid = vi.hoisted(() => ({ width: 4, height: 4, meta: { warnings: [] } }));

vi.mock('@/io/fileAccess', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    openFile: vi.fn(),
    openFiles: vi.fn(),
    saveFile: vi.fn(),
  };
});

// Open Region's assembly is covered by open-region.test.ts; here the tiles
// assemble into a fixed small grid so only the guard is exercised.
vi.mock('@/io/regionTiles', () => ({
  isVistaTile: () => false,
  parseRegionTileFiles: () => Promise.resolve([]),
}));
vi.mock('@/io/region', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    assembleRegion: () => ({
      samples: new Int16Array(16),
      width: 4,
      height: 4,
      cellX: 30,
      cellY: 30,
      originX: 0,
      originY: 0,
      name: 'region',
      format: 'esri-ascii',
      warnings: [],
    }),
    describeRegion: () => '1 tile',
  };
});
vi.mock('@/io/heightImport', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    heightGridFromSamples: () => Promise.resolve(parsedGrid),
    parseHeightFile: () => Promise.resolve(parsedGrid),
    describeHeightImport: () => '4 × 4',
    documentFromHeight: () => Promise.resolve(markedDocument(777)),
  };
});

const openFileMock = vi.mocked(openFile);
const openFilesMock = vi.mocked(openFiles);
const saveFileMock = vi.mocked(saveFile);

/** The heading the mocked bundled startup scene is told apart by. */
const STARTUP_HEADING = vi.hoisted(() => 555);

// File ▸ New Landscape and the first-run load go through the bundled startup
// scene; here it is a default document with a distinctive heading.
vi.mock('@/scene/startupScene', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    loadStartupSceneDocument: vi.fn(),
    startupSceneOrDefault: vi.fn(async () => {
      const { createDefaultDocument } = await import('@/scene/document');
      const document = createDefaultDocument();
      document.settings.heading = STARTUP_HEADING;
      return document;
    }),
  };
});

const loadStartupDocumentMock = vi.mocked(loadStartupSceneDocument);
const startupSceneMock = vi.mocked(startupSceneOrDefault);

/** A default document told apart by its heading. */
function markedDocument(heading: number): SceneDocument {
  const document = createDefaultDocument();
  document.settings.heading = heading;
  return document;
}

async function nativeFile(name: string, heading: number) {
  return { name, bytes: await documentToNative(markedDocument(heading), new MemoryBlobStore()) };
}

function editDocument(): void {
  useSceneStore.getState().update((draft) => {
    draft.settings.haze = 42;
  });
}

const heading = () => useSceneStore.getState().document.settings.heading;

beforeEach(() => {
  setSceneBlobStore(new MemoryBlobStore());
  useSceneStore.getState().replaceDocument(markedDocument(10), 'current.vscape');
  openFileMock.mockReset();
  openFilesMock.mockReset();
  saveFileMock.mockReset();
  loadStartupDocumentMock.mockReset();
  startupSceneMock.mockClear();
});

afterEach(() => {
  setSceneBlobStore(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
});

describe('File ▸ New Landscape on unsaved work', () => {
  const startupHeading = () => STARTUP_HEADING;

  it('resets a clean scene at once, with no question', async () => {
    const { result } = renderHook(() => useSceneFile());

    await act(() => result.current.newScene());

    expect(result.current.unsaved).toBeNull();
    const state = useSceneStore.getState();
    expect(state.document.settings.heading).toBe(startupHeading());
    expect(state.fileName).toBeNull();
    expect(state.isDirty()).toBe(false);
    expect(state.past).toHaveLength(0);
    expect(result.current.message).toContain('startup scene');
  });

  it('asks first, and Cancel keeps the open scene and its edits', async () => {
    editDocument();
    const { result } = renderHook(() => useSceneFile());

    let reset!: Promise<void>;
    act(() => {
      reset = result.current.newScene();
    });
    await waitFor(() => expect(result.current.unsaved).not.toBeNull());
    expect(result.current.unsaved).toMatchObject({
      action: 'new',
      sceneName: 'current.vscape',
      target: 'the startup scene',
    });
    // Nothing is replaced while the question is open.
    expect(heading()).toBe(10);

    await act(async () => {
      await result.current.resolveUnsaved('cancel');
      await reset;
    });

    expect(result.current.unsaved).toBeNull();
    expect(heading()).toBe(10);
    expect(useSceneStore.getState().document.settings.haze).toBe(42);
    expect(useSceneStore.getState().isDirty()).toBe(true);
    expect(useSceneStore.getState().past).toHaveLength(1);
    expect(result.current.message).toContain('the open scene is unchanged');
  });

  it('Discard replaces the scene with the bundled startup scene', async () => {
    editDocument();
    const { result } = renderHook(() => useSceneFile());

    let reset!: Promise<void>;
    act(() => {
      reset = result.current.newScene();
    });
    await waitFor(() => expect(result.current.unsaved?.action).toBe('new'));
    await act(async () => {
      await result.current.resolveUnsaved('discard');
      await reset;
    });

    const state = useSceneStore.getState();
    expect(state.document.settings.heading).toBe(startupHeading());
    expect(state.document.settings.haze).toBe((await startupSceneMock()).settings.haze);
    expect(state.fileName).toBeNull();
    expect(state.isDirty()).toBe(false);
    expect(state.past).toHaveLength(0);
    expect(saveFileMock).not.toHaveBeenCalled();
  });

  it('Save and start over keeps the dialog open when the save is cancelled', async () => {
    editDocument();
    const { result } = renderHook(() => useSceneFile());

    let reset!: Promise<void>;
    act(() => {
      reset = result.current.newScene();
    });
    await waitFor(() => expect(result.current.unsaved).not.toBeNull());

    saveFileMock.mockResolvedValueOnce(null);
    await act(() => result.current.resolveUnsaved('save'));
    expect(result.current.unsaved).toMatchObject({ action: 'new', saving: false });
    expect(heading()).toBe(10);
    expect(useSceneStore.getState().isDirty()).toBe(true);

    saveFileMock.mockResolvedValueOnce('current.vscape');
    await act(async () => {
      await result.current.resolveUnsaved('save');
      await reset;
    });
    expect(result.current.unsaved).toBeNull();
    expect(useSceneStore.getState().document.settings.heading).toBe(startupHeading());
  });
});

describe('the bundled startup scene load', () => {
  it('installs the bundled document without an unsaved question, even on a dirty scene', async () => {
    editDocument();
    loadStartupDocumentMock.mockResolvedValue(await startupSceneMock());
    const { result } = renderHook(() => useSceneFile());

    await act(() => result.current.loadStartupScene());

    expect(result.current.unsaved).toBeNull();
    const state = useSceneStore.getState();
    expect(state.document.settings.heading).toBe(STARTUP_HEADING);
    expect(state.fileName).toBe(STARTUP_SCENE_NAME);
    expect(state.isDirty()).toBe(false);
    expect(state.past).toHaveLength(0);
    expect(result.current.message).toContain('startup scene');
  });

  it('leaves the open scene untouched when the bundle cannot be read', async () => {
    loadStartupDocumentMock.mockResolvedValue(null);
    const { result } = renderHook(() => useSceneFile());

    await act(() => result.current.loadStartupScene());

    expect(heading()).toBe(10);
    expect(useSceneStore.getState().fileName).toBe('current.vscape');
    expect(result.current.message).toBeNull();
  });
});

describe('Open Landscape on unsaved work', () => {
  it('loads a clean scene at once, with no question', async () => {
    openFileMock.mockResolvedValue(await nativeFile('next.vscape', 55));
    const { result } = renderHook(() => useSceneFile());

    await act(() => result.current.openLandscape());

    expect(result.current.unsaved).toBeNull();
    expect(heading()).toBe(55);
    expect(useSceneStore.getState().fileName).toBe('next.vscape');
  });

  it('asks first, and Cancel keeps the open scene and its edits', async () => {
    openFileMock.mockResolvedValue(await nativeFile('next.vscape', 55));
    editDocument();
    const { result } = renderHook(() => useSceneFile());

    let load!: Promise<void>;
    act(() => {
      load = result.current.openLandscape();
    });
    await waitFor(() => expect(result.current.unsaved).not.toBeNull());
    expect(result.current.unsaved).toMatchObject({
      action: 'open',
      sceneName: 'current.vscape',
      target: 'next.vscape',
    });
    // Nothing is replaced while the question is open.
    expect(heading()).toBe(10);

    await act(async () => {
      await result.current.resolveUnsaved('cancel');
      await load;
    });

    expect(result.current.unsaved).toBeNull();
    expect(heading()).toBe(10);
    expect(useSceneStore.getState().document.settings.haze).toBe(42);
    expect(useSceneStore.getState().isDirty()).toBe(true);
    expect(useSceneStore.getState().past).toHaveLength(1);
    expect(result.current.message).toContain('the open scene is unchanged');
  });

  it('Discard loads the file', async () => {
    openFileMock.mockResolvedValue(await nativeFile('next.vscape', 55));
    editDocument();
    const { result } = renderHook(() => useSceneFile());

    let load!: Promise<void>;
    act(() => {
      load = result.current.openLandscape();
    });
    await waitFor(() => expect(result.current.unsaved).not.toBeNull());
    await act(async () => {
      await result.current.resolveUnsaved('discard');
      await load;
    });

    expect(heading()).toBe(55);
    expect(useSceneStore.getState().isDirty()).toBe(false);
    expect(saveFileMock).not.toHaveBeenCalled();
  });

  it('Save keeps the dialog open when the save is cancelled, then saves and loads', async () => {
    openFileMock.mockResolvedValue(await nativeFile('next.vscape', 55));
    editDocument();
    const { result } = renderHook(() => useSceneFile());

    let load!: Promise<void>;
    act(() => {
      load = result.current.openLandscape();
    });
    await waitFor(() => expect(result.current.unsaved).not.toBeNull());

    // The save picker is dismissed: no work is dropped, the question stays.
    saveFileMock.mockResolvedValueOnce(null);
    await act(() => result.current.resolveUnsaved('save'));
    expect(saveFileMock).toHaveBeenCalledTimes(1);
    expect(result.current.unsaved).toMatchObject({ action: 'open', saving: false });
    expect(heading()).toBe(10);
    expect(useSceneStore.getState().isDirty()).toBe(true);

    // A failed write behaves the same way.
    saveFileMock.mockRejectedValueOnce(new Error('disk full'));
    await act(() => result.current.resolveUnsaved('save'));
    expect(result.current.unsaved).not.toBeNull();
    expect(heading()).toBe(10);

    saveFileMock.mockResolvedValueOnce('current.vscape');
    await act(async () => {
      await result.current.resolveUnsaved('save');
      await load;
    });
    expect(saveFileMock).toHaveBeenCalledTimes(3);
    expect(saveFileMock.mock.calls[2]?.[0]).toMatch(/\.vscape$/);
    expect(result.current.unsaved).toBeNull();
    expect(heading()).toBe(55);
  });

  it('a cancelled file picker asks nothing and changes nothing', async () => {
    openFileMock.mockResolvedValue(null);
    editDocument();
    const { result } = renderHook(() => useSceneFile());

    await act(() => result.current.openLandscape());

    expect(result.current.unsaved).toBeNull();
    expect(heading()).toBe(10);
    expect(useSceneStore.getState().isDirty()).toBe(true);
  });
});

describe('Open Region and Import on unsaved work', () => {
  it('Open Region asks, and Cancel keeps the scene', async () => {
    openFilesMock.mockResolvedValue([{ name: 'tile.asc', bytes: new Uint8Array(4) }]);
    editDocument();
    const { result } = renderHook(() => useSceneFile());

    let load!: Promise<void>;
    act(() => {
      load = result.current.openRegion();
    });
    await waitFor(() => expect(result.current.unsaved?.action).toBe('region'));
    await act(async () => {
      await result.current.resolveUnsaved('cancel');
      await load;
    });
    expect(heading()).toBe(10);
    expect(useSceneStore.getState().isDirty()).toBe(true);
  });

  it('Open Region on a clean scene assembles with no question', async () => {
    openFilesMock.mockResolvedValue([{ name: 'tile.asc', bytes: new Uint8Array(4) }]);
    const { result } = renderHook(() => useSceneFile());

    await act(() => result.current.openRegion());

    expect(result.current.unsaved).toBeNull();
    expect(heading()).toBe(777);
  });

  it('Import asks, and Discard installs the import', async () => {
    openFileMock.mockResolvedValue({ name: 'hills.asc', bytes: new Uint8Array(4) });
    editDocument();
    const { result } = renderHook(() => useSceneFile());

    let load!: Promise<void>;
    act(() => {
      load = result.current.importHeightData('esri-ascii');
    });
    await waitFor(() => expect(result.current.unsaved?.action).toBe('import'));
    await act(async () => {
      await result.current.resolveUnsaved('discard');
      await load;
    });
    expect(heading()).toBe(777);
  });
});

describe('Run Script on unsaved work', () => {
  const header = 'Vista Script File\n\n';

  it('classifies the scripts that replace the scene', () => {
    expect(scriptReplacesScene(`${header}LoadLandscape a.v4s\nRender\n`)).toBe(true);
    expect(scriptReplacesScene(`${header}loaddem a.dem\n`)).toBe(true);
    expect(scriptReplacesScene(`${header}LoadBinaryDEM a.bin 10 10\n`)).toBe(true);
    expect(scriptReplacesScene(`${header}SnowLine 400\nRender\n`)).toBe(false);
    // A comment or a bad header never loads anything.
    expect(scriptReplacesScene('not a script\nLoadLandscape a.v4s\n')).toBe(false);
  });

  it('a script that loads a landscape asks, and Cancel does not run it', async () => {
    const next = await nativeFile('next.vscape', 55);
    openFileMock.mockResolvedValueOnce({
      name: 'load.scr',
      bytes: new TextEncoder().encode(`${header}LoadLandscape next.vscape\n`),
    });
    openFileMock.mockResolvedValueOnce(next);
    editDocument();
    const { result } = renderHook(() => useSceneFile());

    let run!: Promise<void>;
    act(() => {
      run = result.current.runScriptFile();
    });
    await waitFor(() => expect(result.current.unsaved?.action).toBe('script'));
    await act(async () => {
      await result.current.resolveUnsaved('cancel');
      await run;
    });
    expect(heading()).toBe(10);
    expect(useSceneStore.getState().document.settings.haze).toBe(42);
    expect(result.current.message).toContain('script not run');
  });

  it('Discard runs the loading script', async () => {
    const next = await nativeFile('next.vscape', 55);
    openFileMock.mockResolvedValueOnce({
      name: 'load.scr',
      bytes: new TextEncoder().encode(`${header}LoadLandscape next.vscape\n`),
    });
    openFileMock.mockResolvedValueOnce(next);
    editDocument();
    const { result } = renderHook(() => useSceneFile());

    let run!: Promise<void>;
    act(() => {
      run = result.current.runScriptFile();
    });
    await waitFor(() => expect(result.current.unsaved).not.toBeNull());
    await act(async () => {
      await result.current.resolveUnsaved('discard');
      await run;
    });
    expect(heading()).toBe(55);
  });

  it('a script that only edits runs at once, as undoable steps', async () => {
    openFileMock.mockResolvedValue({
      name: 'edit.scr',
      bytes: new TextEncoder().encode(`${header}SnowLine 400\n`),
    });
    editDocument();
    const { result } = renderHook(() => useSceneFile());

    await act(() => result.current.runScriptFile());

    expect(result.current.unsaved).toBeNull();
    const state = useSceneStore.getState();
    expect(state.document.settings.haze).toBe(42);
    expect(state.past.length).toBeGreaterThan(1);
  });
});

describe('UnsavedChangesDialog', () => {
  it('words the three answers after the action', () => {
    renderWithTheme(
      <UnsavedChangesDialog
        request={{ action: 'open', sceneName: 'tahoe.vscape', target: 'x.v4s', saving: false }}
        onAnswer={() => undefined}
      />,
    );
    expect(screen.getByText('Open Landscape')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save and open' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open without saving' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });

  it('offers to save before starting over from File ▸ New', () => {
    renderWithTheme(
      <UnsavedChangesDialog
        request={{
          action: 'new',
          sceneName: 'tahoe.vscape',
          target: 'the default scene',
          saving: false,
        }}
        onAnswer={() => undefined}
      />,
    );
    expect(screen.getByText('New Landscape')).toBeInTheDocument();
    expect(screen.getByText(/the default scene will replace it/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save and start over' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start over without saving' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });
});
