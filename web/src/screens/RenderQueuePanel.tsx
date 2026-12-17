/**
 * The Render Queue panel (U10): saved views, the list of render jobs (view x
 * look x size x mode), a matrix helper, and the run controls with per-job
 * status and a small preview.
 *
 * The jobs live in `document.renderQueue` (editor metadata, undoable, dropped
 * on a legacy export). Running them is `app/renderQueue.ts`; it renders through
 * the exclusive final-render slot and never writes the document.
 */
import { useEffect, useMemo, useState } from 'react';
import styled from 'styled-components';

import { allLooks, ensureUserLooks, useLooksUi } from '@/app/looks';
import { registerPaletteProvider } from '@/app/paletteEntries';
import {
  cancelQueue,
  pauseQueue,
  resumeQueue,
  startQueue,
  useQueueRun,
  useRenderQueueUi,
  type JobStatus,
} from '@/app/renderQueue';
import { useFinalRenderBusy } from '@/app/renderHook';
import {
  Button,
  FloatingPanel,
  NumberField,
  SelectField,
  TextField,
  Toggle,
  pushToast,
} from '@/app/ui';
import type { LookPreset, RenderQueueItem } from '@/scene/document';
import {
  addQueueJobs,
  clearQueue,
  CURRENT_VIEW,
  duplicateQueueJob,
  matrixSpecs,
  moveQueueJob,
  removeQueueJob,
  resolveQueueLook,
  updateQueueJob,
  type QueueMode,
} from '@/scene/renderQueue';
import { deleteView, recallView, renameView, saveCurrentView } from '@/scene/views';
import { selectDocument, useSceneStore } from '@/scene/store';

export const RENDER_QUEUE_PANEL_ID = 'render-queue';

const Body = styled.div`
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
`;

const Section = styled.fieldset`
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 6px;
  min-width: 0;
  border: 2px groove ${({ theme }) => theme.borderDark};
  legend {
    font-weight: bold;
    font-size: 12px;
  }
`;

const Row = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
`;

const Job = styled.div`
  display: grid;
  grid-template-columns: 64px 1fr;
  gap: 6px;
  padding: 4px;
  border: 1px solid ${({ theme }) => theme.borderDark};
`;

const Thumb = styled.div`
  width: 64px;
  height: 48px;
  background: ${({ theme }) => theme.canvas};
  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
`;

const Fields = styled.div`
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
`;

const Status = styled.span<{ $status: JobStatus }>`
  font-size: 11px;
  font-weight: bold;
  color: ${({ $status }) =>
    $status === 'error' ? '#b00020' : $status === 'done' ? '#1b7a2b' : 'inherit'};
`;

const Note = styled.p`
  margin: 0;
  font-size: 11px;
  opacity: 0.8;
`;

const STATUS_LABEL: Record<JobStatus, string> = {
  pending: 'Waiting',
  running: 'Rendering',
  done: 'Done',
  error: 'Failed',
  cancelled: 'Cancelled',
};

const SUPERSAMPLE_OPTIONS = [
  { label: 'No AA', value: 1 },
  { label: '2x', value: 2 },
  { label: '4x', value: 4 },
];
const MODE_OPTIONS = [
  { label: 'Classic', value: 'classic' as const },
  { label: 'Enhanced', value: 'enhanced' as const },
];
const FORMAT_OPTIONS = [
  { label: 'PNG', value: 'png' as const },
  { label: 'JPEG', value: 'jpeg' as const },
];

/** Every look a job can name: bundled, the user's, and the scene's own copies. */
function availableLooks(
  userLooks: readonly LookPreset[],
  sceneLooks: readonly LookPreset[] | undefined,
): LookPreset[] {
  const all = allLooks(userLooks);
  const ids = new Set(all.map((look) => look.id));
  for (const look of sceneLooks ?? []) if (!ids.has(look.id)) all.push(look);
  return all;
}

export function RenderQueuePanel() {
  const open = useRenderQueueUi((state) => state.open);
  useEffect(
    () =>
      registerPaletteProvider(() => [
        {
          id: 'render-queue:open',
          kind: 'screen',
          title: 'Render queue',
          detail: 'Image',
          keywords: ['batch', 'render', 'views', 'looks', 'matrix', 'output', 'zip'],
          run: (host) => host.runAction('window-render-queue'),
        },
        {
          id: 'render-queue:start',
          kind: 'screen',
          title: 'Run render queue',
          detail: 'Image',
          keywords: ['batch', 'render', 'start'],
          enabled: () => (useSceneStore.getState().document.renderQueue?.length ?? 0) > 0,
          run: () => {
            void startQueue();
          },
        },
      ]),
    [],
  );
  return (
    <FloatingPanel
      id={RENDER_QUEUE_PANEL_ID}
      open={open}
      title="Render Queue"
      width={480}
      defaultDock="right"
      onClose={() => useRenderQueueUi.getState().close()}
    >
      <QueueBody />
    </FloatingPanel>
  );
}

function QueueBody() {
  const document = useSceneStore(selectDocument);
  const userLooks = useLooksUi((state) => state.userLooks);
  const run = useQueueRun();
  const busy = useFinalRenderBusy();
  const views = document.views ?? [];
  const queue = document.renderQueue ?? [];
  const looks = useMemo(
    () => availableLooks(userLooks, document.looks?.presets),
    [userLooks, document.looks?.presets],
  );
  const [matrixViews, setMatrixViews] = useState<string[]>([]);
  const [matrixLooks, setMatrixLooks] = useState<string[]>([]);
  const [mode, setMode] = useState<QueueMode>('classic');

  useEffect(() => {
    void ensureUserLooks();
  }, []);

  const locked = run.running;
  const lookFor = (id: string): LookPreset | null => resolveQueueLook(document, id, userLooks);
  const viewOptions = [
    { label: 'Current camera', value: CURRENT_VIEW },
    ...views.map((view) => ({ label: view.name, value: view.id })),
  ];
  // A job may name a deleted view: keep it selectable so it is not silently changed.
  const viewOptionsFor = (job: RenderQueueItem) =>
    viewOptions.some((option) => option.value === job.view)
      ? viewOptions
      : [...viewOptions, { label: `${job.view} (missing)`, value: job.view }];
  const lookOptions = [
    { label: 'Scene look', value: '' },
    ...looks.map((look) => ({ label: look.label, value: look.id })),
  ];
  const toggle = (list: string[], id: string, on: boolean) =>
    on ? [...list.filter((entry) => entry !== id), id] : list.filter((entry) => entry !== id);

  return (
    <Body>
      <Section>
        <legend>Views</legend>
        {views.length === 0 ? (
          <Note>No saved views yet. Save the current camera to use it in jobs.</Note>
        ) : null}
        {views.map((view) => (
          <Row key={view.id}>
            <div style={{ flex: 1, minWidth: 100 }}>
              <TextField
                ariaLabel={`Name of ${view.name}`}
                value={view.name}
                onChange={(name) => renameView(view.id, name)}
              />
            </div>
            <Button size="sm" onClick={() => recallView(view.id)}>
              Go
            </Button>
            <Button
              size="sm"
              disabled={locked}
              onClick={() => addQueueJobs([{ view: view.id }], mode)}
            >
              Queue
            </Button>
            <Button size="sm" disabled={locked} onClick={() => deleteView(view.id)}>
              Delete
            </Button>
          </Row>
        ))}
        <Row>
          <Button
            onClick={() => {
              const view = saveCurrentView();
              pushToast({ tone: 'success', message: `Saved ${view.name}` });
            }}
          >
            Save view
          </Button>
          <Button
            disabled={locked}
            onClick={() => {
              const view = saveCurrentView();
              addQueueJobs([{ view: view.id }], mode);
            }}
          >
            Add current
          </Button>
        </Row>
      </Section>

      <Section>
        <legend>Matrix</legend>
        <Note>Every selected view with every selected look (none selected: the scene look).</Note>
        <Row>
          {views.length === 0 ? <Note>Save views to use the matrix.</Note> : null}
          {views.map((view) => (
            <Toggle
              key={view.id}
              label={view.name}
              checked={matrixViews.includes(view.id)}
              onChange={(on) => setMatrixViews((list) => toggle(list, view.id, on))}
            />
          ))}
        </Row>
        <Row>
          {looks.map((look) => (
            <Toggle
              key={look.id}
              label={look.label}
              checked={matrixLooks.includes(look.id)}
              onChange={(on) => setMatrixLooks((list) => toggle(list, look.id, on))}
            />
          ))}
        </Row>
        <Row>
          <div style={{ width: 110 }}>
            <SelectField
              ariaLabel="Mode for new jobs"
              value={mode}
              options={MODE_OPTIONS}
              onChange={setMode}
            />
          </div>
          <Button
            disabled={locked || matrixViews.length === 0}
            onClick={() => {
              const chosen = matrixLooks.flatMap((id) => {
                const look = lookFor(id);
                return look ? [look] : [];
              });
              const added = addQueueJobs(matrixSpecs(matrixViews, chosen), mode);
              pushToast({ tone: 'info', message: `Added ${added.length} jobs` });
            }}
          >
            Add matrix
          </Button>
        </Row>
      </Section>

      <Section>
        <legend>Queue ({queue.length})</legend>
        {queue.length === 0 ? <Note>The queue is empty.</Note> : null}
        {queue.map((job, index) => {
          const status = run.status[job.id];
          const thumb = run.thumbs[job.id];
          return (
            <Job key={job.id} data-testid="queue-job">
              <Thumb>{thumb ? <img src={thumb} alt="" /> : null}</Thumb>
              <Fields>
                <Row>
                  <div style={{ flex: 1, minWidth: 100 }}>
                    <TextField
                      ariaLabel="Job name"
                      value={job.name}
                      disabled={locked}
                      onChange={(name) => updateQueueJob(job.id, { name })}
                    />
                  </div>
                  {status ? (
                    <Status $status={status} title={run.errors[job.id]}>
                      {STATUS_LABEL[status]}
                      {status === 'running' && run.current === job.id
                        ? ` ${Math.round(run.fraction * 100)}%`
                        : ''}
                    </Status>
                  ) : null}
                </Row>
                {status === 'error' && run.errors[job.id] ? (
                  <Note>{run.errors[job.id]}</Note>
                ) : null}
                <Row>
                  <div style={{ width: 150 }}>
                    <SelectField
                      ariaLabel="View"
                      value={job.view}
                      options={viewOptionsFor(job)}
                      disabled={locked}
                      onChange={(view) => updateQueueJob(job.id, { view })}
                    />
                  </div>
                  <div style={{ width: 150 }}>
                    <SelectField
                      ariaLabel="Look"
                      value={job.look ?? ''}
                      options={lookOptions}
                      disabled={locked}
                      onChange={(id) =>
                        updateQueueJob(job.id, { look: id || undefined }, id ? lookFor(id) : null)
                      }
                    />
                  </div>
                </Row>
                <Row>
                  <NumberField
                    ariaLabel="Width"
                    value={job.size[0]}
                    min={16}
                    max={16384}
                    step={16}
                    precision={0}
                    width={72}
                    disabled={locked}
                    onChange={(w) => updateQueueJob(job.id, { size: [w, job.size[1]] })}
                  />
                  <NumberField
                    ariaLabel="Height"
                    value={job.size[1]}
                    min={16}
                    max={16384}
                    step={16}
                    precision={0}
                    width={72}
                    disabled={locked}
                    onChange={(h) => updateQueueJob(job.id, { size: [job.size[0], h] })}
                  />
                  <div style={{ width: 80 }}>
                    <SelectField
                      ariaLabel="Supersampling"
                      value={job.supersample}
                      options={SUPERSAMPLE_OPTIONS}
                      disabled={locked}
                      onChange={(supersample) => updateQueueJob(job.id, { supersample })}
                    />
                  </div>
                  <div style={{ width: 96 }}>
                    <SelectField
                      ariaLabel="Mode"
                      value={job.mode}
                      options={MODE_OPTIONS}
                      disabled={locked}
                      onChange={(next) => updateQueueJob(job.id, { mode: next })}
                    />
                  </div>
                  <div style={{ width: 78 }}>
                    <SelectField
                      ariaLabel="Format"
                      value={job.format}
                      options={FORMAT_OPTIONS}
                      disabled={locked}
                      onChange={(format) => updateQueueJob(job.id, { format })}
                    />
                  </div>
                </Row>
                <Row>
                  <Button
                    size="sm"
                    disabled={locked || index === 0}
                    onClick={() => moveQueueJob(job.id, -1)}
                  >
                    Up
                  </Button>
                  <Button
                    size="sm"
                    disabled={locked || index === queue.length - 1}
                    onClick={() => moveQueueJob(job.id, 1)}
                  >
                    Down
                  </Button>
                  <Button size="sm" disabled={locked} onClick={() => duplicateQueueJob(job.id)}>
                    Duplicate
                  </Button>
                  <Button size="sm" disabled={locked} onClick={() => removeQueueJob(job.id)}>
                    Remove
                  </Button>
                </Row>
              </Fields>
            </Job>
          );
        })}
        <Row>
          {run.running ? (
            <>
              {run.paused ? (
                <Button onClick={resumeQueue}>Resume</Button>
              ) : (
                <Button onClick={pauseQueue}>Pause</Button>
              )}
              <Button onClick={cancelQueue}>Cancel</Button>
            </>
          ) : (
            <>
              <Button
                disabled={queue.length === 0 || busy}
                title={busy ? 'Another render is running' : undefined}
                onClick={() => {
                  void startQueue();
                }}
              >
                Run queue
              </Button>
              <Button disabled={queue.length === 0} onClick={clearQueue}>
                Clear
              </Button>
            </>
          )}
        </Row>
        {run.message ? <Note role="status">{run.message}</Note> : null}
        <Note>
          Files go to a folder you pick, or download as one ZIP where the browser cannot write to
          folders. Esc cancels. The scene is not changed by a run.
        </Note>
      </Section>
    </Body>
  );
}
