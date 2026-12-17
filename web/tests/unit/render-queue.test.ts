/**
 * The render queue (usability plan U10): the document model, the runner's
 * order and overrides (applied per job and always cleared), and the output
 * names, with a fake render hook.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { defaultQueueDeps, runRenderQueue, useQueueRun, type QueueDeps } from '@/app/renderQueue';
import type { ScriptFrameOutput } from '@/io/scriptOutput';
import { getLookOverride } from '@/render/lookOverride';
import { getPreviewCameraOverride, setPreviewCameraOverride } from '@/render/previewCamera';
import type { RenderedFrame } from '@/render/final';
import { createDefaultDocument, migrateDocument, type LookPreset } from '@/scene/document';
import {
  addQueueJobs,
  duplicateQueueJob,
  matrixSpecs,
  moveQueueJob,
  queueFileNames,
  removeQueueJob,
  updateQueueJob,
} from '@/scene/renderQueue';
import { BUILTIN_LOOKS } from '@/scene/lookPresets';
import { useSceneStore } from '@/scene/store';
import { saveCurrentView } from '@/scene/views';

const winter = BUILTIN_LOOKS.find((look) => look.id === 'winter')!;
const night = BUILTIN_LOOKS.find((look) => look.id === 'night')!;
const userLook = {
  id: 'my-look',
  label: 'My look',
  settings: { haze: 100 },
} as unknown as LookPreset;

afterEach(() => {
  setPreviewCameraOverride(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
});

function seed() {
  const store = useSceneStore.getState();
  store.update((draft) => {
    draft.settings.camera_position = [10, 20, 30];
    draft.settings.target_position = [10, 220, 30];
  });
  const a = saveCurrentView();
  store.update((draft) => {
    draft.settings.camera_position = [50, 20, 30];
    draft.settings.target_position = [50, 220, 30];
    draft.settings.focal_length = 2;
  });
  const b = saveCurrentView();
  return [a, b] as const;
}

interface Seen {
  size: [number, number];
  supersample: number | undefined;
  mode: string | undefined;
  camera: ReturnType<typeof getPreviewCameraOverride>;
  look: string | null;
}

function fakeDeps(options: { failOn?: number; cancelOn?: number } = {}) {
  const seen: Seen[] = [];
  let calls = 0;
  const frame: RenderedFrame = { width: 2, height: 2, dataUrl: 'data:image/png;base64,AAAA' };
  const deps: QueueDeps = {
    ...defaultQueueDeps,
    acquireSlot: async () => () => {},
    resetCancel: () => {},
    globalCancelled: () => false,
    settle: async () => {},
    getHook: () => async (hook) => {
      calls += 1;
      seen.push({
        size: [hook.width, hook.height],
        supersample: hook.supersample,
        mode: hook.mode,
        camera: getPreviewCameraOverride(),
        look: getLookOverride()?.id ?? null,
      });
      if (options.failOn === calls) throw new Error('boom');
      if (options.cancelOn === calls) return null;
      return frame;
    },
    encode: async (_frame, format) => new Uint8Array([format === 'png' ? 1 : 2]),
    thumbnail: async () => null,
  };
  return { deps, seen };
}

function memoryOutput() {
  const files: { name: string; size: number }[] = [];
  let aborted = false;
  let finished = false;
  const output: ScriptFrameOutput = {
    add: (name, bytes) => {
      files.push({ name, size: bytes.length });
    },
    finish: async () => {
      finished = true;
      return `Saved ${files.length}`;
    },
    abort: async () => {
      aborted = true;
    },
  };
  return { output, files, state: () => ({ aborted, finished }) };
}

describe('queue model', () => {
  it('adds, edits, duplicates, reorders and removes jobs as editor-area edits', () => {
    const [a, b] = seed();
    const before = useSceneStore.getState().revisions;
    const [one, two] = addQueueJobs([{ view: a.id }, { view: b.id, look: winter }]);
    const state = useSceneStore.getState();
    expect(state.document.renderQueue).toHaveLength(2);
    expect(two!.look).toBe('winter');
    expect(one!.name).toBe(a.name);
    expect(state.revisions.editor).toBeGreaterThan(before.editor);
    expect(state.revisions.settings).toBe(before.settings);
    expect(state.revisions.terrain).toBe(before.terrain);

    updateQueueJob(one!.id, { size: [320, 200], format: 'jpeg' });
    duplicateQueueJob(one!.id);
    let queue = useSceneStore.getState().document.renderQueue!;
    expect(queue.map((job) => job.name)).toEqual([a.name, `${a.name} copy`, two!.name]);
    expect(queue[0]!.size).toEqual([320, 200]);
    moveQueueJob(queue[2]!.id, -2);
    queue = useSceneStore.getState().document.renderQueue!;
    expect(queue[0]!.id).toBe(two!.id);
    removeQueueJob(queue[0]!.id);
    removeQueueJob(useSceneStore.getState().document.renderQueue![0]!.id);
    removeQueueJob(useSceneStore.getState().document.renderQueue![0]!.id);
    expect(useSceneStore.getState().document.renderQueue).toBeUndefined();
  });

  it('copies a non-bundled look into the scene, and not a bundled one', () => {
    const [a] = seed();
    addQueueJobs([
      { view: a.id, look: winter },
      { view: a.id, look: userLook },
    ]);
    const presets = useSceneStore.getState().document.looks?.presets ?? [];
    expect(presets.map((look) => look.id)).toEqual(['my-look']);
  });

  it('builds the view x look matrix', () => {
    const specs = matrixSpecs(['v1', 'v2'], [winter, night]);
    expect(specs.map((spec) => `${spec.view}/${spec.look?.id}`)).toEqual([
      'v1/winter',
      'v1/night',
      'v2/winter',
      'v2/night',
    ]);
    expect(matrixSpecs(['v1'], [])).toEqual([{ view: 'v1', look: null, options: undefined }]);
  });

  it('names output files in queue order, unique and safe', () => {
    const job = (name: string, format: 'png' | 'jpeg' = 'png') => ({
      id: name,
      view: 'current',
      size: [1, 1] as [number, number],
      supersample: 1,
      mode: 'classic' as const,
      format,
      name,
    });
    expect(queueFileNames([job('A/b:c'), job('A/b:c'), job('', 'jpeg')])).toEqual([
      '01-A-b-c.png',
      '02-A-b-c.png',
      '03-render.jpg',
    ]);
  });

  it('migrates a stored queue, dropping entries without a view', () => {
    const raw = {
      ...createDefaultDocument(),
      renderQueue: [{ view: 'v1', width: 800, height: 600, format: 'jpeg' }, { nope: 1 }, 7],
    };
    const queue = (migrateDocument(raw) as { renderQueue?: unknown[] }).renderQueue;
    expect(queue).toEqual([
      {
        id: 'job-1',
        view: 'v1',
        size: [800, 600],
        supersample: 1,
        mode: 'classic',
        format: 'jpeg',
        name: 'render-1',
      },
    ]);
  });
});

describe('queue runner', () => {
  it('renders in order with the view and look installed per job, then clears them', async () => {
    const [a, b] = seed();
    addQueueJobs([{ view: a.id, look: winter }, { view: b.id }, { view: 'current', look: night }]);
    updateQueueJob(useSceneStore.getState().document.renderQueue![1]!.id, {
      size: [64, 32],
      supersample: 2,
      mode: 'enhanced',
    });
    const store = useSceneStore.getState();
    const documentBefore = store.document;
    const revisionsBefore = store.revisions;
    const pastBefore = store.past.length;

    const { deps, seen } = fakeDeps();
    const out = memoryOutput();
    const outcome = await runRenderQueue(store.document.renderQueue!, out.output, deps);

    expect(outcome).toMatchObject({ done: 3, failed: 0, cancelled: false });
    expect(out.files.map((file) => file.name)).toEqual([
      '01-View 1 Winter.png',
      '02-View 2.png',
      '03-Current Night.png',
    ]);
    expect(seen[0]!.look).toBe('winter');
    expect(seen[0]!.camera?.position).toEqual([10, 20, 30]);
    expect(seen[1]).toMatchObject({ size: [64, 32], supersample: 2, mode: 'enhanced', look: null });
    expect(seen[1]!.camera?.focalLength).toBe(2);
    expect(seen[2]!.camera).toBeNull();
    expect(seen[2]!.look).toBe('night');
    // Overrides are cleared and the document is exactly as it was.
    expect(getLookOverride()).toBeNull();
    expect(getPreviewCameraOverride()).toBeNull();
    const after = useSceneStore.getState();
    expect(after.document).toBe(documentBefore);
    expect(after.revisions).toEqual(revisionsBefore);
    expect(after.past.length).toBe(pastBefore);
    expect(out.state().finished).toBe(true);
    expect(useQueueRun.getState().running).toBe(false);
  });

  it('marks a failing job, clears its overrides and carries on', async () => {
    const [a, b] = seed();
    addQueueJobs([
      { view: a.id, look: winter },
      { view: b.id, look: night },
    ]);
    const { deps, seen } = fakeDeps({ failOn: 1 });
    const out = memoryOutput();
    const queue = useSceneStore.getState().document.renderQueue!;
    const outcome = await runRenderQueue(queue, out.output, deps);
    expect(outcome).toMatchObject({ done: 1, failed: 1, cancelled: false });
    expect(seen).toHaveLength(2);
    const run = useQueueRun.getState();
    expect(run.status[queue[0]!.id]).toBe('error');
    expect(run.errors[queue[0]!.id]).toBe('boom');
    expect(run.status[queue[1]!.id]).toBe('done');
    expect(getLookOverride()).toBeNull();
    expect(getPreviewCameraOverride()).toBeNull();
  });

  it('fails a job whose view or look is gone without rendering it', async () => {
    seed();
    addQueueJobs([{ view: 'gone' }]);
    const queue = useSceneStore.getState().document.renderQueue!;
    const { deps, seen } = fakeDeps();
    const outcome = await runRenderQueue(queue, memoryOutput().output, deps);
    expect(outcome.failed).toBe(1);
    expect(seen).toHaveLength(0);
  });

  it('a cancelled render stops the run, aborts the output and clears the overrides', async () => {
    const [a, b] = seed();
    addQueueJobs([{ view: a.id, look: winter }, { view: b.id }, { view: a.id }]);
    const queue = useSceneStore.getState().document.renderQueue!;
    const { deps, seen } = fakeDeps({ cancelOn: 2 });
    const out = memoryOutput();
    const outcome = await runRenderQueue(queue, out.output, deps);
    expect(outcome).toMatchObject({ done: 1, cancelled: true });
    expect(seen).toHaveLength(2);
    expect(out.state()).toEqual({ aborted: true, finished: false });
    const status = useQueueRun.getState().status;
    expect(queue.map((job) => status[job.id])).toEqual(['done', 'cancelled', 'cancelled']);
    expect(getLookOverride()).toBeNull();
    expect(getPreviewCameraOverride()).toBeNull();
  });
});
