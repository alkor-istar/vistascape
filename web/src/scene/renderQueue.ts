/**
 * The render queue's document model (usability plan U10): `document.renderQueue`
 * (area `editor`, dropped on legacy export). Every function here goes through
 * the store, so each edit is one undo step. Running the queue lives in
 * `app/renderQueue.ts` and never writes the document.
 *
 * A job names a saved view (or `'current'`), optionally a look, and the render
 * options. A look a job refers to is copied into `document.looks.presets` when
 * it is not a bundled one, so a `.vscape` file still renders the same queue on
 * a machine that lacks the user's browser-stored looks.
 */
import type { LookPreset, RenderQueueItem, SavedView, SceneDocument } from './document';
import { builtinLook } from './lookPresets';
import { useSceneStore } from './store';

/** The view id of a job that renders the camera as it is when the job starts. */
export const CURRENT_VIEW = 'current';

export type QueueFormat = RenderQueueItem['format'];
export type QueueMode = RenderQueueItem['mode'];

/** Options shared by new jobs. */
export interface QueueDefaults {
  size: [number, number];
  supersample: number;
  mode: QueueMode;
  format: QueueFormat;
}

/** The defaults for a new job: the scene's image settings. */
export function queueDefaults(document: SceneDocument, mode: QueueMode = 'classic'): QueueDefaults {
  return {
    size: [document.settings.image_size[0], document.settings.image_size[1]],
    supersample: document.settings.image_supersample,
    mode,
    format: 'png',
  };
}

/** The next free job id among `queue`. */
export function nextJobId(queue: readonly RenderQueueItem[]): string {
  const used = new Set(queue.map((item) => item.id));
  let n = queue.length + 1;
  while (used.has(`job-${n}`)) n += 1;
  return `job-${n}`;
}

/** The look a job names: the scene's own copy first, then bundled, then `userLooks`. */
export function resolveQueueLook(
  document: SceneDocument,
  id: string | undefined,
  userLooks: readonly LookPreset[] = [],
): LookPreset | null {
  if (!id) return null;
  return (
    document.looks?.presets?.find((look) => look.id === id) ??
    builtinLook(id) ??
    userLooks.find((look) => look.id === id) ??
    null
  );
}

/** The view a job names, or null for `'current'` and for a deleted view. */
export function resolveQueueView(document: SceneDocument, view: string): SavedView | null {
  if (view === CURRENT_VIEW) return null;
  return document.views?.find((entry) => entry.id === view) ?? null;
}

/** Characters a file name may not carry (and path separators), replaced by `-`. */
export function safeFileStem(name: string): string {
  const stem = name
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\p{Cc}+/gu, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[.\- ]+|[. ]+$/g, '');
  return stem === '' ? 'render' : stem.slice(0, 80);
}

/** The file extension of a queue format. */
export const QUEUE_EXTENSION: Record<QueueFormat, string> = { png: 'png', jpeg: 'jpg' };

/**
 * The output file names of a run, in queue order: `NN-<name>.<ext>`, the
 * number keeping equal names apart and the files in queue order.
 */
export function queueFileNames(queue: readonly RenderQueueItem[]): string[] {
  const digits = Math.max(2, String(queue.length).length);
  const used = new Set<string>();
  return queue.map((item, index) => {
    const base = `${String(index + 1).padStart(digits, '0')}-${safeFileStem(item.name)}`;
    let name = `${base}.${QUEUE_EXTENSION[item.format]}`;
    for (let n = 2; used.has(name.toLowerCase()); n += 1) {
      name = `${base}-${n}.${QUEUE_EXTENSION[item.format]}`;
    }
    used.add(name.toLowerCase());
    return name;
  });
}

/** A job's default name from its view and look labels. */
export function jobName(viewLabel: string, lookLabel?: string): string {
  return lookLabel ? `${viewLabel} ${lookLabel}` : viewLabel;
}

function viewLabel(document: SceneDocument, view: string): string {
  return view === CURRENT_VIEW
    ? 'Current'
    : (document.views?.find((entry) => entry.id === view)?.name ?? view);
}

function referenceLook(draft: SceneDocument, look: LookPreset | null): void {
  if (!look || builtinLook(look.id)) return;
  const presets = ((draft.looks ??= {}).presets ??= []);
  if (!presets.some((entry) => entry.id === look.id)) {
    presets.push(structuredClone(look));
  }
}

/** One job to add. */
export interface QueueJobSpec {
  view: string;
  look?: LookPreset | null;
  name?: string;
  options?: Partial<QueueDefaults>;
}

/** The items a set of specs makes, with ids following `queue`. */
export function buildJobs(
  document: SceneDocument,
  specs: readonly QueueJobSpec[],
  mode: QueueMode = 'classic',
): RenderQueueItem[] {
  const queue = [...(document.renderQueue ?? [])];
  const base = queueDefaults(document, mode);
  const out: RenderQueueItem[] = [];
  for (const spec of specs) {
    const options = { ...base, ...spec.options };
    const item: RenderQueueItem = {
      id: nextJobId(queue),
      view: spec.view,
      size: [options.size[0], options.size[1]],
      supersample: options.supersample,
      mode: options.mode,
      format: options.format,
      name: spec.name ?? jobName(viewLabel(document, spec.view), spec.look?.label),
    };
    if (spec.look) item.look = spec.look.id;
    queue.push(item);
    out.push(item);
  }
  return out;
}

/** Append jobs (one undo step). Returns the added items. */
export function addQueueJobs(
  specs: readonly QueueJobSpec[],
  mode: QueueMode = 'classic',
): RenderQueueItem[] {
  const store = useSceneStore.getState();
  const items = buildJobs(store.document, specs, mode);
  if (items.length === 0) return items;
  store.update((draft) => {
    (draft.renderQueue ??= []).push(...items);
    for (const spec of specs) referenceLook(draft, spec.look ?? null);
  });
  return items;
}

/**
 * The matrix helper: one job per selected view x look. An empty look list
 * means "the scene's own look".
 */
export function matrixSpecs(
  views: readonly string[],
  looks: readonly (LookPreset | null)[],
  options?: Partial<QueueDefaults>,
): QueueJobSpec[] {
  const lookList = looks.length > 0 ? looks : [null];
  const specs: QueueJobSpec[] = [];
  for (const view of views) {
    for (const look of lookList) specs.push({ view, look, options });
  }
  return specs;
}

/** Edit one job (a field edit coalesces per job and field). */
export function updateQueueJob(
  id: string,
  patch: Partial<Omit<RenderQueueItem, 'id'>>,
  look?: LookPreset | null,
): void {
  useSceneStore.getState().update(
    (draft) => {
      const item = draft.renderQueue?.find((entry) => entry.id === id);
      if (!item) return;
      Object.assign(item, patch);
      if (patch.look === undefined && 'look' in patch) delete item.look;
      if (look) referenceLook(draft, look);
    },
    { coalesce: `queue-${id}-${Object.keys(patch).join(',')}` },
  );
}

/** Insert a copy right after the job. */
export function duplicateQueueJob(id: string): void {
  useSceneStore.getState().update((draft) => {
    const queue = draft.renderQueue;
    const index = queue?.findIndex((entry) => entry.id === id) ?? -1;
    if (!queue || index < 0) return;
    const source = queue[index]!;
    const copy: RenderQueueItem = { ...source, size: [source.size[0], source.size[1]] };
    copy.id = nextJobId(queue);
    copy.name = `${copy.name} copy`;
    queue.splice(index + 1, 0, copy);
  });
}

/** Move a job by `delta` places (clamped). */
export function moveQueueJob(id: string, delta: number): void {
  useSceneStore.getState().update((draft) => {
    const queue = draft.renderQueue;
    const from = queue?.findIndex((entry) => entry.id === id) ?? -1;
    if (!queue || from < 0) return;
    const to = Math.max(0, Math.min(queue.length - 1, from + delta));
    if (to === from) return;
    const [item] = queue.splice(from, 1);
    queue.splice(to, 0, item!);
  });
}

/** Remove a job; an emptied queue leaves the document as a legacy scene would be. */
export function removeQueueJob(id: string): void {
  useSceneStore.getState().update((draft) => {
    if (!draft.renderQueue) return;
    draft.renderQueue = draft.renderQueue.filter((entry) => entry.id !== id);
    if (draft.renderQueue.length === 0) delete draft.renderQueue;
  });
}

export function clearQueue(): void {
  useSceneStore.getState().update((draft) => {
    delete draft.renderQueue;
  });
}
