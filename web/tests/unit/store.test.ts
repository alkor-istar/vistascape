/**
 * The scene store (M1 step 4): undo/redo granularity (User input 3), the
 * coalescing of slider drags, the per-area revision counters and the scene
 * info selector.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDefaultDocument } from '@/scene/document';
import {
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
    expect(state().document.format).toBe('vistascape/1');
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
