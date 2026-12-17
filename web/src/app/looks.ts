/**
 * The Looks panel's state and actions (U7): which looks exist (bundled plus
 * the user's, stored in the browser), applying one, saving the current scene's
 * look, `.vslook` import/export, and the compare view's content.
 *
 * Applying a look is `scene/lookPresets.ts` `applyLook` (one undo step, locked
 * slots skipped). Nothing here writes the document except that.
 */
import { create } from 'zustand';

import {
  bitmapToUrl,
  renderClassicEnhanced,
  snapshotLookPair,
  snapshotPreview,
  type ComparePair,
} from '@/app/compare';
import { whenRenderInputsSettled } from '@/app/renderHook';
import { pushToast } from '@/app/ui';
import { loadUserLooks, saveUserLooks } from '@/io/lookStore';
import { openFile, saveFile, withExtension } from '@/io/fileAccess';
import { getActivePreview } from '@/render/activePreview';
import type { LookPreset } from '@/scene/document';
import {
  applyLook,
  BUILTIN_LOOKS,
  captureLook,
  parseVsLook,
  serializeVsLook,
  uniqueLookId,
} from '@/scene/lookPresets';
import { useSceneStore } from '@/scene/store';

export interface LooksUiState {
  open: boolean;
  userLooks: LookPreset[];
  loaded: boolean;
  /** The look the panel has selected (its id). */
  selected: string | null;
  /** The pair the compare view shows, or null when it is closed. */
  compare: ComparePair | null;
  /** The A/B snapshot slots (object URLs). */
  snapshotA: string | null;
  snapshotB: string | null;
  /** A compare is being prepared (renders in flight). */
  busy: boolean;
  openPanel: () => void;
  closePanel: () => void;
  togglePanel: () => void;
  setSelected: (id: string | null) => void;
  setCompare: (pair: ComparePair | null) => void;
}

export const useLooksUi = create<LooksUiState>()((set, get) => ({
  open: false,
  userLooks: [],
  loaded: false,
  selected: null,
  compare: null,
  snapshotA: null,
  snapshotB: null,
  busy: false,
  openPanel: () => set({ open: true }),
  closePanel: () => set({ open: false }),
  togglePanel: () => set({ open: !get().open }),
  setSelected: (selected) => set({ selected }),
  setCompare: (compare) => {
    // A replaced pair releases its images, except the ones still in use
    // (the A/B slots keep theirs).
    const previous = get().compare;
    if (previous) {
      const keep = new Set([
        get().snapshotA,
        get().snapshotB,
        compare?.before.url,
        compare?.after.url,
      ]);
      for (const image of [previous.before, previous.after]) {
        if (!keep.has(image.url) && image.url.startsWith('blob:')) URL.revokeObjectURL(image.url);
      }
    }
    set({ compare });
  },
}));

/** Every look the panel lists: the bundled ones, then the user's. */
export function allLooks(userLooks: readonly LookPreset[]): LookPreset[] {
  return [...BUILTIN_LOOKS, ...userLooks];
}

/** Whether a look is one of the bundled ones (they cannot be renamed or deleted). */
export function isBuiltinLook(id: string): boolean {
  return BUILTIN_LOOKS.some((look) => look.id === id);
}

/** Read the saved user looks once. */
export async function ensureUserLooks(): Promise<void> {
  if (useLooksUi.getState().loaded) return;
  const userLooks = await loadUserLooks();
  useLooksUi.setState({ userLooks, loaded: true });
}

async function persist(userLooks: LookPreset[]): Promise<void> {
  useLooksUi.setState({ userLooks });
  try {
    await saveUserLooks(userLooks);
  } catch {
    pushToast({
      tone: 'error',
      message: 'The browser would not store your looks. Export them to keep a copy.',
    });
  }
}

const compareOwner = {};

/** Save the open scene's look under `label`. Returns the new look. */
export async function saveCurrentLook(label: string): Promise<LookPreset> {
  await ensureUserLooks();
  const { userLooks } = useLooksUi.getState();
  const taken = new Set(allLooks(userLooks).map((look) => look.id));
  const document = useSceneStore.getState().document;
  const look = captureLook(
    document,
    uniqueLookId(label, taken),
    label.trim() || 'My look',
    new Set(document.materials?.locked ?? []),
  );
  await persist([...userLooks, look]);
  useLooksUi.getState().setSelected(look.id);
  return look;
}

export async function deleteUserLook(id: string): Promise<void> {
  if (isBuiltinLook(id)) return;
  const { userLooks } = useLooksUi.getState();
  await persist(userLooks.filter((look) => look.id !== id));
  if (useLooksUi.getState().selected === id) useLooksUi.getState().setSelected(null);
}

export async function renameUserLook(id: string, label: string): Promise<void> {
  if (isBuiltinLook(id) || label.trim() === '') return;
  const { userLooks } = useLooksUi.getState();
  await persist(
    userLooks.map((look) => (look.id === id ? { ...look, label: label.trim() } : look)),
  );
}

/** Apply a look, remembering how the preview looked just before for "last look" compare. */
export async function applyLookWithBefore(look: LookPreset): Promise<void> {
  const before = await snapshotPreview().catch(() => null);
  applyLook(look);
  if (before === null) return;
  // The after frame is drawn once the maps for the new look have settled.
  await whenRenderInputsSettled();
  const after = await snapshotPreview().catch(() => null);
  if (after === null) {
    URL.revokeObjectURL(before);
    return;
  }
  useLooksUi.getState().setCompare({
    kind: 'last-look',
    before: { url: before, label: 'Before' },
    after: { url: after, label: look.label },
  });
}

/** Compare the current scene with `look` applied (nothing is committed). */
export async function compareWithLook(look: LookPreset): Promise<void> {
  useLooksUi.setState({ busy: true });
  try {
    const pair = await snapshotLookPair(look, compareOwner);
    if (!pair) {
      pushToast({ tone: 'info', message: 'Nothing to compare yet.' });
      return;
    }
    useLooksUi.getState().setCompare({
      kind: 'look',
      before: { url: pair.before, label: 'Current' },
      after: { url: pair.after, label: look.label },
    });
  } finally {
    useLooksUi.setState({ busy: false });
  }
}

/** Compare a Classic and an Enhanced render of the scene. */
export async function compareClassicEnhanced(): Promise<void> {
  useLooksUi.setState({ busy: true });
  try {
    const size = useSceneStore.getState().document.settings.image_size;
    const pair = await renderClassicEnhanced(size);
    if (!pair) {
      pushToast({ tone: 'info', message: 'Nothing to render yet.' });
      return;
    }
    useLooksUi.getState().setCompare({
      kind: 'classic-enhanced',
      before: { url: pair.classic, label: 'Classic' },
      after: { url: pair.enhanced, label: 'Enhanced' },
    });
  } finally {
    useLooksUi.setState({ busy: false });
  }
}

/** Store the preview as snapshot A or B. */
export async function takeSnapshot(slot: 'A' | 'B'): Promise<void> {
  const preview = getActivePreview();
  if (!preview) return;
  const url = await bitmapToUrl(await preview.captureFrame());
  const key = slot === 'A' ? 'snapshotA' : 'snapshotB';
  const state = useLooksUi.getState();
  const old = state[key];
  const inUse = state.compare?.before.url === old || state.compare?.after.url === old;
  if (old && !inUse) URL.revokeObjectURL(old);
  useLooksUi.setState({ [key]: url } as Partial<LooksUiState>);
}

/** Compare the A and B snapshots. */
export function compareSnapshots(): void {
  const { snapshotA, snapshotB } = useLooksUi.getState();
  if (!snapshotA || !snapshotB) return;
  useLooksUi.getState().setCompare({
    kind: 'ab',
    before: { url: snapshotA, label: 'A' },
    after: { url: snapshotB, label: 'B' },
  });
}

/** Export looks as a `.vslook` file. */
export async function exportLooks(looks: readonly LookPreset[], name: string): Promise<void> {
  const bytes = new TextEncoder().encode(serializeVsLook(looks));
  await saveFile(withExtension(name, 'vslook'), bytes, 'application/json', 'VistaScape look');
}

/** Import `.vslook` text into the user's looks (new ids when they collide). Returns the count. */
export async function importLooksFromText(text: string): Promise<number> {
  const imported = parseVsLook(text);
  await ensureUserLooks();
  const { userLooks } = useLooksUi.getState();
  const taken = new Set(allLooks(userLooks).map((look) => look.id));
  const added: LookPreset[] = [];
  for (const look of imported) {
    const id = taken.has(look.id) ? uniqueLookId(look.label, taken) : look.id;
    taken.add(id);
    added.push({ ...look, id });
  }
  await persist([...userLooks, ...added]);
  return added.length;
}

/** Pick a `.vslook` file and import it. */
export async function importLooksFromFile(): Promise<number> {
  const file = await openFile('.vslook,application/json', 'VistaScape look');
  if (!file) return 0;
  return importLooksFromText(new TextDecoder().decode(file.bytes));
}
