import { afterEach, describe, expect, it } from 'vitest';

import { createDefaultDocument, migrateDocument } from '@/scene/document';
import { areaOfPatchPath, useSceneStore } from '@/scene/store';
import {
  deleteView,
  recallView,
  renameView,
  saveCurrentView,
  viewFromSettings,
  viewPatch,
} from '@/scene/views';

afterEach(() => {
  useSceneStore.getState().replaceDocument(createDefaultDocument());
});

function moveCamera(x: number) {
  useSceneStore.getState().update((draft) => {
    draft.settings.camera_position = [x, 20, 30];
    draft.settings.target_position = [x, 220, 30];
    draft.settings.bank = 3;
    draft.settings.focal_length = 2;
  });
}

describe('saved views', () => {
  it('saves the camera as one editor-area undo step', () => {
    moveCamera(10);
    const before = useSceneStore.getState().revisions;
    const view = saveCurrentView();
    const state = useSceneStore.getState();
    expect(view.name).toBe('View 1');
    expect(state.document.views).toEqual([view]);
    expect(state.revisions.editor).toBe(before.editor + 1);
    expect(state.revisions.settings).toBe(before.settings);
    state.undo();
    expect(useSceneStore.getState().document.views).toBeUndefined();
  });

  it('recalls by index and id, restoring camera, bank and lens', () => {
    moveCamera(10);
    const a = saveCurrentView('A');
    moveCamera(500);
    saveCurrentView('B');
    expect(recallView(0)).toBe(true);
    let settings = useSceneStore.getState().document.settings;
    expect(settings.camera_position).toEqual([10, 20, 30]);
    expect(settings.bank).toBe(3);
    expect(settings.focal_length).toBe(2);
    expect(settings.heading).toBeCloseTo(0, 6);
    moveCamera(900);
    expect(recallView(a.id)).toBe(true);
    settings = useSceneStore.getState().document.settings;
    expect(settings.camera_position[0]).toBe(10);
    expect(recallView(7)).toBe(false);
    expect(recallView('nope')).toBe(false);
  });

  it('keeps a locked camera axis on recall', () => {
    moveCamera(10);
    const view = saveCurrentView();
    moveCamera(500);
    const settings = {
      ...useSceneStore.getState().document.settings,
      camera_locks: [1, 0, 0] as [number, number, number],
    };
    expect(viewPatch(settings, view).camera_position[0]).toBe(500);
  });

  it('renames and deletes; an emptied list leaves no field', () => {
    const view = saveCurrentView();
    renameView(view.id, '  Ridge  ');
    expect(useSceneStore.getState().document.views?.[0]?.name).toBe('Ridge');
    renameView(view.id, '   ');
    expect(useSceneStore.getState().document.views?.[0]?.name).toBe('Ridge');
    deleteView(view.id);
    expect(useSceneStore.getState().document.views).toBeUndefined();
  });

  it('gives unique ids after a delete', () => {
    const a = saveCurrentView();
    const b = saveCurrentView();
    deleteView(a.id);
    const c = saveCurrentView();
    expect(new Set([b.id, c.id]).size).toBe(2);
  });

  it('maps views to the editor area', () => {
    expect(areaOfPatchPath(['views', 0, 'name'])).toBe('editor');
  });

  it('viewFromSettings copies the arrays', () => {
    const settings = createDefaultDocument().settings;
    const view = viewFromSettings(settings, 'x', 'X');
    view.camera_position[0] = 12345;
    expect(settings.camera_position[0]).not.toBe(12345);
  });
});

describe('migrateDocument views', () => {
  it('keeps well-formed views and drops malformed ones', () => {
    const raw = {
      ...createDefaultDocument(),
      views: [
        {
          id: 'a',
          name: 'Ok',
          camera_position: [1, 2, 3],
          target_position: [4, 5, 6],
          bank: 1,
          focal_length: 2,
        },
        { id: 'b', name: 'Bad', camera_position: [1, 2], target_position: [4, 5, 6] },
        'junk',
        { camera_position: [0, 0, 0], target_position: [0, 1, 0] },
      ],
    };
    const views = migrateDocument(raw).views!;
    expect(views.map((v) => v.id)).toEqual(['a', 'view-4']);
    expect(views[1]).toMatchObject({ name: 'View 4', bank: 0, focal_length: 1 });
  });
});
