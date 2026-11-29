/**
 * The expanded camera path runtime.
 *
 * The document keeps the *control nodes* (`scene/path.ts`); the animation needs
 * the expanded point array — one point per frame — which the kernel computes
 * (`kernel/src/path.rs`, verified against all 809 reference points). This
 * module owns *when* that array is stale, like `waterField.ts` and
 * `colorMaps.ts`:
 *
 *  - the path nodes or settings (`revisions.path`/`settings` in practice), the
 *    terrain grid or the cell spacing invalidate it;
 *  - rapid edits (a node drag emits a store write per pointer move) are
 *    debounced and only the newest request is kept, so a drag cannot stack
 *    kernel calls — each one copies the whole elevation buffer to the worker;
 *  - results are superseded, never interleaved: a queued newer document drops
 *    the running result, and a generation counter keeps a reset from committing
 *    a stale one.
 *
 * The expansion is a sub-millisecond pure function, so there is no progress
 * plumbing — only `idle`/`working`/`error`.
 */
import { useSyncExternalStore } from 'react';

import { getKernelClient } from '@/kernel/singleton';
import type { ExpandPathRequest } from '@/kernel/worker';

import type { SceneDocument } from './document';
import { pathNodes, pathSettings } from './path';
import { decodePathPoints, PATH_POINT_STRIDE, type PathPoint } from './pathGeometry';
import { useSceneStore } from './store';
import type { TerrainGrid } from './terrain';
import { getTerrainRuntime, subscribeTerrainRuntime } from './terrainRuntime';

export type { PathPoint };
export { PATH_POINT_STRIDE };

/** How long a burst of edits settles before the kernel is asked (ms). */
export const PATH_EXPANSION_DEBOUNCE_MS = 40;

/** The expansion of a path with fewer than four control nodes (rule 3). */
const NO_POINTS: readonly PathPoint[] = [];

/**
 * A 0×0 grid for an air path before there is a landscape: the kernel still
 * wants a `(h+2)×(w+2)` buffer, and an air path never reads it. A ground path
 * before Generate would sample the border zeros, which is the best answer
 * available.
 */
const EMPTY_GRID: TerrainGrid = { width: 0, height: 0, data: new Int16Array(4) };

export interface PathExpansionState {
  /** One point per animation frame, or empty when the path has `< 4` nodes. */
  points: readonly PathPoint[];
  status: 'idle' | 'working' | 'error';
  error: string | null;
}

/** What the React binding hands a component. */
export interface PathExpansionHookResult {
  points: readonly PathPoint[];
  pending: boolean;
  error: string | null;
}

/** The kernel call this module needs (a test seam). */
export interface PathExpansionKernel {
  expandPath(request: ExpandPathRequest): Promise<Float32Array>;
}

interface Job {
  document: SceneDocument;
  grid: TerrainGrid | null;
  spacing: number;
  /** Fewer than four nodes: no kernel call, the answer is empty. */
  empty: boolean;
  key: string;
}

let state: PathExpansionState = { points: NO_POINTS, status: 'idle', error: null };
const listeners = new Set<() => void>();
let kernel: PathExpansionKernel | null = null;
let desired: Job | null = null;
/** The key of the job whose kernel call is running (an identical sync is a no-op). */
let pendingKey: string | null = null;
let running = false;
let inFlight: Promise<void> = Promise.resolve();
let committedKey = '';
/** True once a result (even an empty one) is on screen for `committedKey`. */
let committed = false;
let timer: ReturnType<typeof setTimeout> | null = null;
/** Bumped by `resetPathExpansion`, so in-flight work cannot resurrect a state. */
let epoch = 0;

const gridIds = new WeakMap<TerrainGrid, number>();
let nextGridId = 1;

function gridKey(grid: TerrainGrid | null): number {
  if (!grid) return 0;
  let id = gridIds.get(grid);
  if (id === undefined) {
    id = nextGridId;
    nextGridId += 1;
    gridIds.set(grid, id);
  }
  return id;
}

function getKernel(): PathExpansionKernel {
  kernel ??= getKernelClient();
  return kernel;
}

/** Test seam: swap the kernel (the app uses the worker client). */
export function setPathExpansionKernel(next: PathExpansionKernel | null): void {
  kernel = next;
}

/**
 * Expand a document's path. `< 4` nodes answer empty without a kernel call
 * (rule 3); `grid` may be null before a landscape exists (air paths ignore it).
 */
export async function expandDocumentPath(
  document: SceneDocument,
  grid: TerrainGrid | null,
  spacing: number,
): Promise<PathPoint[]> {
  if (document.path.nodes.length < 4) return [];
  const request: ExpandPathRequest = {
    nodes: pathNodes(document.path),
    settings: pathSettings(document.path),
    cellX: spacing,
    cellY: spacing,
    grid: grid ?? EMPTY_GRID,
  };
  const floats = await getKernel().expandPath(request);
  return decodePathPoints(floats);
}

/**
 * The cache key of a document's expansion: the grid's identity, the spacing
 * and the path's content (nodes *and* settings, since speed, spline type,
 * vehicle type, clearance and smoothness all change the points).
 */
export function pathExpansionKey(
  document: SceneDocument,
  grid: TerrainGrid | null,
  spacing: number,
): string {
  return `${gridKey(grid)}|${spacing}|${JSON.stringify(pathNodes(document.path))}|${JSON.stringify(pathSettings(document.path))}`;
}

export function getPathExpansion(): PathExpansionState {
  return state;
}

export function subscribePathExpansion(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** React binding: re-renders when the expanded path changes. */
export function usePathExpansion(): PathExpansionHookResult {
  const snapshot = useSyncExternalStore(subscribePathExpansion, getPathExpansion, getPathExpansion);
  return {
    points: snapshot.points,
    pending: snapshot.status === 'working',
    error: snapshot.error,
  };
}

function emit(): void {
  for (const listener of listeners) listener();
}

function setState(patch: Partial<PathExpansionState>): void {
  state = { ...state, ...patch };
  emit();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The job the current document, grid and spacing call for (null: no path). */
function currentJob(): Job | null {
  const document = useSceneStore.getState().document;
  if (document.path.nodes.length === 0) return null;
  const runtime = getTerrainRuntime();
  const grid = runtime.grid;
  const spacing = runtime.spacing;
  return {
    document,
    grid,
    spacing,
    empty: document.path.nodes.length < 4,
    key: pathExpansionKey(document, grid, spacing),
  };
}

/** Clear the committed/pending keys and hand out an empty result. */
function clear(): void {
  if (desired === null && state.points.length === 0 && state.status === 'idle') return;
  desired = null;
  pendingKey = null;
  committedKey = '';
  committed = false;
  setState({ points: NO_POINTS, status: 'idle', error: null });
}

/** Recompute the expansion when the document, the grid or the spacing changed. */
export function syncPathExpansion(): void {
  const job = currentJob();
  if (!job) {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    clear();
    return;
  }
  if (job.key === committedKey && committed) {
    // Back to what is on screen (A→B→A): whatever is queued is now stale.
    desired = null;
    return;
  }
  if (job.key === pendingKey) {
    // The running job is this request again (B→C→B): drop the queued C, so
    // the running result commits instead of being superseded.
    desired = null;
    return;
  }
  if (desired?.key === job.key) return;
  desired = job;
  if (running || timer !== null) return;
  timer = setTimeout(flush, PATH_EXPANSION_DEBOUNCE_MS);
}

/** Run the queue now, skipping the debounce (tests, `whenPathExpansionSettled`). */
function flush(): void {
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
  if (running || !desired) return;
  running = true;
  inFlight = drain();
}

async function drain(): Promise<void> {
  try {
    while (desired) {
      const job = desired;
      desired = null;
      pendingKey = job.key;
      const startedAt = epoch;
      setState({ status: 'working', error: null });
      const points = job.empty
        ? NO_POINTS
        : await expandDocumentPath(job.document, job.grid, job.spacing);
      // A reset (or a newer document change) supersedes this result.
      if (startedAt !== epoch) continue;
      if (desired) continue;
      // The document may have moved on without a sync reaching the queue
      // (the grid re-derived under the same document, say). Re-queue what it
      // asks for now instead of committing a stale point list.
      const current = currentJob();
      if (!current) {
        // The path was emptied while the call was in flight: no points.
        committedKey = '';
        committed = false;
        pendingKey = null;
        setState({ points: NO_POINTS, status: 'idle', error: null });
        continue;
      }
      if (current.key !== job.key) {
        desired = current;
        continue;
      }
      committedKey = job.key;
      committed = true;
      pendingKey = null;
      setState({ points, status: 'idle', error: null });
    }
    // The last job was dropped (stale, nothing queued): the committed path
    // still stands, so the queue is idle rather than stuck on 'working'.
    if (state.status === 'working') setState({ status: 'idle' });
  } catch (error) {
    // Drop the queue: a kept `desired` would make the next sync with the same
    // key a no-op and the job would be lost.
    desired = null;
    pendingKey = null;
    setState({ status: 'error', error: errorMessage(error) });
  } finally {
    running = false;
    pendingKey = null;
  }
}

/**
 * Resolve once the expanded path matches the current document. The topo map's
 * tests and the Path screen's scrubbing use it instead of polling; it flushes the
 * debounce, so a just-edited path is expanded by the time it resolves.
 */
export async function whenPathExpansionSettled(): Promise<void> {
  flush();
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const run = inFlight;
    await run;
    if (!running && !desired && run === inFlight) return;
  }
}

/** Back to the initial state (tests, "new landscape"). */
export function resetPathExpansion(): void {
  if (timer !== null) clearTimeout(timer);
  timer = null;
  desired = null;
  pendingKey = null;
  running = false;
  epoch += 1;
  committedKey = '';
  committed = false;
  inFlight = Promise.resolve();
  state = { points: NO_POINTS, status: 'idle', error: null };
  emit();
}

// Page singleton: follow the store and the terrain runtime.
useSceneStore.subscribe(syncPathExpansion);
subscribeTerrainRuntime(syncPathExpansion);
