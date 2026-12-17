/**
 * Saved views (usability plan U4): named cameras kept in `document.views`
 * (area `editor`, dropped on legacy export). The render queue (U10) reuses the
 * same records. Every function goes through the store, so each save, recall,
 * rename and delete is one undo step.
 */
import { headingPitchFrom } from './derived';
import type { SavedView } from './document';
import type { SceneSettings } from './schema.gen';
import { useSceneStore } from './store';

/** How many views have a Ctrl+Shift+digit recall slot. */
export const VIEW_RECALL_SLOTS = 9;

/** A view of the current camera. */
export function viewFromSettings(settings: SceneSettings, id: string, name: string): SavedView {
  return {
    id,
    name,
    camera_position: [...settings.camera_position],
    target_position: [...settings.target_position],
    bank: settings.bank,
    focal_length: settings.focal_length,
  };
}

/** The next free id (`view-N`) among `views`. */
export function nextViewId(views: readonly SavedView[]): string {
  const used = new Set(views.map((view) => view.id));
  let n = views.length + 1;
  while (used.has(`view-${n}`)) n += 1;
  return `view-${n}`;
}

/** The next free default name (`View N`). */
export function nextViewName(views: readonly SavedView[]): string {
  const used = new Set(views.map((view) => view.name));
  let n = views.length + 1;
  while (used.has(`View ${n}`)) n += 1;
  return `View ${n}`;
}

/** The camera fields a recall writes; locked camera axes keep their value. */
export function viewPatch(
  settings: SceneSettings,
  view: SavedView,
): Pick<
  SceneSettings,
  'camera_position' | 'target_position' | 'heading' | 'pitch' | 'bank' | 'focal_length'
> {
  const camera: [number, number, number] = [...view.camera_position];
  settings.camera_locks.forEach((locked, axis) => {
    if (locked) camera[axis] = settings.camera_position[axis] ?? camera[axis]!;
  });
  const target: [number, number, number] = [...view.target_position];
  return {
    camera_position: camera,
    target_position: target,
    ...headingPitchFrom(camera, target),
    bank: view.bank,
    focal_length: view.focal_length,
  };
}

/** Save the current camera as a new view; returns it. */
export function saveCurrentView(name?: string): SavedView {
  const store = useSceneStore.getState();
  const existing = store.document.views ?? [];
  const view = viewFromSettings(
    store.document.settings,
    nextViewId(existing),
    name?.trim() || nextViewName(existing),
  );
  store.update((draft) => {
    (draft.views ??= []).push(view);
  });
  return view;
}

/** Move the camera to a saved view (by id or 0-based index); false when none. */
export function recallView(which: string | number): boolean {
  const store = useSceneStore.getState();
  const views = store.document.views ?? [];
  const view = typeof which === 'number' ? views[which] : views.find((v) => v.id === which);
  if (!view) return false;
  store.update((draft) => {
    Object.assign(draft.settings, viewPatch(draft.settings, view));
  });
  return true;
}

export function renameView(id: string, name: string): void {
  const trimmed = name.trim();
  if (!trimmed) return;
  useSceneStore.getState().update(
    (draft) => {
      const view = draft.views?.find((v) => v.id === id);
      if (view) view.name = trimmed;
    },
    { coalesce: `view-rename-${id}` },
  );
}

export function deleteView(id: string): void {
  useSceneStore.getState().update((draft) => {
    if (!draft.views) return;
    draft.views = draft.views.filter((view) => view.id !== id);
    // An emptied list leaves the document as a legacy scene would be.
    if (draft.views.length === 0) delete draft.views;
  });
}
