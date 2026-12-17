/**
 * The scene store (M1 step 4): undo/redo granularity (User input 3), the
 * coalescing of slider drags, the per-area revision counters and the scene
 * info selector.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDefaultDocument } from '@/scene/document';
import {
  areaOfPatchPath,
  COALESCE_WINDOW_MS,
  createSceneStore,
  selectSceneInfo,
  type SceneStoreState,
} from '@/scene/store';

let store: ReturnType<typeof createSceneStore>;

beforeEach(() => {
  store = createSceneStore();
});

const state = (): SceneStoreState => store.getState();

describe('edits and undo', () => {
  it('starts clean with the catalog defaults', () => {
    expect(state().isDirty()).toBe(false);
    expect(state().document.settings.haze).toBe(100);
    expect(state().past).toHaveLength(0);
    expect(state().document.format).toBe('vistascape/2');
  });

  it('records one undo step per committed edit', () => {
    state().update((draft) => {
      draft.settings.haze = 250;
    });
    state().update((draft) => {
      draft.settings.sky = 0;
    });
    expect(state().document.settings.haze).toBe(250);
    expect(state().past).toHaveLength(2);
    state().undo();
    expect(state().document.settings.sky).toBe(1);
    expect(state().document.settings.haze).toBe(250);
    state().undo();
    expect(state().document.settings.haze).toBe(100);
    expect(state().past).toHaveLength(0);
    state().redo();
    expect(state().document.settings.haze).toBe(250);
    state().redo();
    expect(state().document.settings.sky).toBe(0);
  });

  it('coalesces a slider drag into one step', () => {
    for (const value of [110, 120, 130, 140]) {
      state().update(
        (draft) => {
          draft.settings.exposure = value;
        },
        { coalesce: 'slider:exposure' },
      );
    }
    expect(state().past).toHaveLength(1);
    expect(state().document.settings.exposure).toBe(140);
    state().undo();
    expect(state().document.settings.exposure).toBe(128);
  });

  it('closes a coalesced run when a different edit arrives', () => {
    state().update(
      (draft) => {
        draft.settings.exposure = 200;
      },
      { coalesce: 'slider:exposure' },
    );
    state().update((draft) => {
      draft.settings.contrast = 100;
    });
    state().update(
      (draft) => {
        draft.settings.exposure = 210;
      },
      { coalesce: 'slider:exposure' },
    );
    expect(state().past).toHaveLength(3);
  });

  it('ignores a recipe that changes nothing', () => {
    state().update((draft) => {
      draft.settings.haze = 100;
    });
    expect(state().past).toHaveLength(0);
  });

  it('tracks the dirty flag across save and undo', () => {
    state().update((draft) => {
      draft.settings.haze = 300;
    });
    expect(state().isDirty()).toBe(true);
    state().markSaved();
    expect(state().isDirty()).toBe(false);
    state().undo();
    expect(state().isDirty()).toBe(true);
    state().redo();
    expect(state().isDirty()).toBe(false);
  });

  it('is dirty after save, undo and a different edit (revisions are never reused)', () => {
    state().update((draft) => {
      draft.settings.haze = 250;
    });
    state().markSaved();
    state().undo();
    state().update((draft) => {
      draft.settings.haze = 300;
    });
    expect(state().document.settings.haze).toBe(300);
    expect(state().isDirty()).toBe(true);
  });

  it('never coalesces into an entry across undo', () => {
    const drag = (value: number) =>
      state().update(
        (draft) => {
          draft.settings.haze = value;
        },
        { coalesce: 'haze' },
      );
    drag(110);
    state().update((draft) => {
      draft.settings.sky = 0;
    });
    drag(120);
    state().undo();
    state().undo();
    // Top is now the first drag; a new drag must not merge into it.
    drag(130);
    expect(state().past).toHaveLength(2);
    state().undo();
    expect(state().document.settings.haze).toBe(110);
  });

  describe('coalesce window', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('splits two separate gestures with the same key', () => {
      vi.useFakeTimers();
      const drag = (value: number) =>
        state().update(
          (draft) => {
            draft.settings.haze = value;
          },
          { coalesce: 'haze' },
        );
      drag(110);
      drag(120);
      vi.advanceTimersByTime(COALESCE_WINDOW_MS + 1);
      drag(130);
      expect(state().past).toHaveLength(2);
      state().undo();
      expect(state().document.settings.haze).toBe(120);
    });
  });

  it('retracts the newest step without making it redoable', () => {
    const revision = state().revision;
    const settings = state().revisions.settings;
    const terrain = state().revisions.terrain;
    state().update((draft) => {
      draft.settings.haze = 250;
    });
    state().retract();
    expect(state().document.settings.haze).toBe(100);
    expect(state().revision).toBe(revision);
    expect(state().past).toHaveLength(0);
    expect(state().future).toHaveLength(0);
    // The touched area's counter moves on (caches invalidate), others do not.
    expect(state().revisions.settings).toBe(settings + 2);
    expect(state().revisions.terrain).toBe(terrain);
    // Nothing left to retract: a no-op.
    state().retract();
    expect(state().revision).toBe(revision);
  });

  it('leaves an existing redo stack alone when it retracts', () => {
    state().update((draft) => {
      draft.settings.haze = 250;
    });
    state().update((draft) => {
      draft.settings.sky = 0;
    });
    state().undo();
    const future = state().future;
    state().retract();
    expect(state().document.settings.haze).toBe(100);
    expect(state().future).toBe(future);
  });

  it('clears the history when a file is loaded', () => {
    state().update((draft) => {
      draft.settings.haze = 300;
    });
    state().replaceDocument(createDefaultDocument(), 'scene.v4s');
    expect(state().past).toHaveLength(0);
    expect(state().future).toHaveLength(0);
    expect(state().isDirty()).toBe(false);
    expect(state().fileName).toBe('scene.v4s');
  });
});

describe('revision counters', () => {
  it('bumps only the areas an edit touches', () => {
    const before = state().revisions;
    state().update((draft) => {
      draft.settings.haze = 300;
    });
    expect(state().revisions.settings).toBe(before.settings + 1);
    expect(state().revisions.colours).toBe(before.colours);

    state().update((draft) => {
      draft.colours.slots[0x21]!.rgb = [1, 2, 3];
    });
    expect(state().revisions.colours).toBe(before.colours + 1);

    state().update((draft) => {
      draft.terrain.edits.push({ kind: 'smooth' });
    });
    expect(state().revisions.terrain).toBe(before.terrain + 1);
  });

  it('bumps on undo as well, so caches invalidate', () => {
    state().update((draft) => {
      draft.settings.haze = 300;
    });
    const afterEdit = state().revisions.settings;
    state().undo();
    expect(state().revisions.settings).toBe(afterEdit + 1);
  });
});

describe('scene info', () => {
  it('describes the default document', () => {
    const info = selectSceneInfo(state());
    expect(info.fileName).toBeNull();
    expect(info.dirty).toBe(false);
    expect([info.width, info.height]).toEqual([258, 258]);
    expect([info.spacingX, info.spacingY, info.spacingZ]).toEqual([30, 30, 1]);
    expect(info.source).toBe('generated');
    expect(info.minElevation).toBeNull();
    expect([info.cameraX, info.cameraY, info.cameraZ]).toEqual([3840, 0, 3505]);
  });

  it('reports an imported grid and its elevation range', () => {
    state().update((draft) => {
      draft.terrain.source = {
        kind: 'imported',
        blobId: 'abc',
        width: 2050,
        height: 2050,
        minElevation: 111,
        maxElevation: 2502,
      };
      draft.settings.grid_size = [2050, 2050];
    });
    const info = selectSceneInfo(state());
    expect(info.source).toBe('imported');
    expect([info.width, info.height]).toEqual([2050, 2050]);
    expect([info.minElevation, info.maxElevation]).toEqual([111, 2502]);
    expect(info.dirty).toBe(true);
  });
});

describe('editor and animation areas', () => {
  it('maps the optional extension heads to explicit areas', () => {
    for (const head of ['materials', 'views', 'looks', 'renderQueue']) {
      expect(areaOfPatchPath([head, 'x'])).toBe('editor');
    }
    expect(areaOfPatchPath(['animation', 'tracks', 0])).toBe('animation');
    expect(areaOfPatchPath(['geo'])).toBe('settings');
    // Existing mappings and the settings fallback are unchanged.
    expect(areaOfPatchPath(['roads'])).toBe('objects');
    expect(areaOfPatchPath(['textures'])).toBe('terrain');
    expect(areaOfPatchPath(['somethingNew'])).toBe('settings');
  });

  it('starts every area at zero', () => {
    expect(state().revisions).toEqual({
      settings: 0,
      colours: 0,
      terrain: 0,
      objects: 0,
      trees: 0,
      path: 0,
      editor: 0,
      animation: 0,
    });
  });

  it('bumps only the editor area for editor metadata, and only animation for tracks', () => {
    const before = state().revisions;
    state().update((draft) => {
      draft.materials = { names: { '12': 'Moss' } };
    });
    expect(state().revisions.editor).toBe(before.editor + 1);
    expect(state().revisions.settings).toBe(before.settings);
    expect(state().revisions.animation).toBe(before.animation);

    state().update((draft) => {
      draft.animation = { tracks: [] };
    });
    expect(state().revisions.animation).toBe(before.animation + 1);
    expect(state().revisions.editor).toBe(before.editor + 1);
  });

  it('does not move settings-keyed caches for editor edits', () => {
    const settings = state().revisions.settings;
    state().update((draft) => {
      draft.looks = { active: 'dusk' };
      draft.renderQueue = [];
    });
    expect(state().revisions.settings).toBe(settings);
  });

  it('undo restores the extension fields and bumps their area again', () => {
    state().update((draft) => {
      draft.materials = { names: { '3': 'Rock' } };
    });
    const afterEdit = state().revisions.editor;
    state().undo();
    expect(state().document.materials).toBeUndefined();
    expect(state().revisions.editor).toBe(afterEdit + 1);
    state().redo();
    expect(state().document.materials).toEqual({ names: { '3': 'Rock' } });
    expect(state().revisions.editor).toBe(afterEdit + 2);
  });

  it('replaceDocument bumps the new areas too', () => {
    const before = state().revisions;
    state().replaceDocument(createDefaultDocument(), 'scene.vscape');
    expect(state().revisions.editor).toBe(before.editor + 1);
    expect(state().revisions.animation).toBe(before.animation + 1);
  });
});
