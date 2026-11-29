/**
 * The shared load queue behind the renderer's derived asset stores
 * (`atmosphereAssets.ts`, `textureAssets.ts`, `imageAssets.ts`).
 *
 * Those modules all turn a part of the scene document into GPU-ready assets and
 * notify the preview. The mechanics are the same in each:
 *
 *  - recompute only when the document inputs change (`keyOf`), keeping the
 *    committed key and the newest pending one;
 *  - coalesce a burst of edits into one load — a drain that is superseded
 *    mid-flight drops its result, so the newer key wins;
 *  - report a failure without stalling the queue: a newer pending key still
 *    loads next, and the failed key is not retried on unrelated changes;
 *  - resolve `whenSettled()` once the assets match the current document.
 *
 * The queue owns that bookkeeping and the listener set. The state shape, the
 * loaded value and the commit patch stay with the module, as do its caches.
 */
import { isCancelledError } from '@/kernel/client';

import type { SceneDocument } from './document';
import { useSceneStore } from './store';

/** The fields every queue state has; the rest is the module's. */
export interface AssetQueueState {
  status: string;
  /** Why the last load failed, or null. */
  error: string | null;
}

export interface AssetQueueConfig<State extends AssetQueueState, Loaded> {
  /** A fresh initial state (a factory: `reset()` must not share a nested Map). */
  initialState(): State;
  /** The patch that marks a load in flight. */
  busy: Partial<State>;
  /** The cache key for the document inputs the load reads. */
  keyOf(document: SceneDocument): string;
  /**
   * Optional identity fast path for a document sub-value: while it keeps its
   * identity, `keyOf` is not called again (`textureAssets.ts` uses the texture
   * array, which Immer keeps across unrelated edits).
   */
  identityOf?(document: SceneDocument): unknown;
  /** Load the assets for the current document. */
  load(document: SceneDocument): Promise<Loaded>;
  /**
   * The patch that makes `loaded` current: the status, the assets and any
   * per-item warnings the module reports.
   */
  commit(loaded: Loaded, key: string): Partial<State>;
  /**
   * Retry a load the kernel rejected with `cancelled`. A queue never cancels
   * its own calls, so that rejection means a worker was torn down under it (a
   * foreign teardown): retry up to `attempts` times. Past the budget the key
   * is left unfailed — the next document change retries — and the state becomes
   * `exhausted`. Without this option any error is a failure.
   */
  cancelRetry?: { attempts: number; exhausted: Partial<State> };
}

export interface AssetQueue<State> {
  get(): State;
  subscribe(listener: () => void): () => void;
  /** Recompute whatever the document invalidated; cheap when nothing did. */
  sync(): void;
  /** Resolve once the assets match the current document (tests, parity). */
  whenSettled(): Promise<void>;
  /** Back to the initial state (tests, "new landscape"). */
  reset(): void;
}

export function createAssetQueue<State extends AssetQueueState, Loaded>(
  config: AssetQueueConfig<State, Loaded>,
): AssetQueue<State> {
  let state = config.initialState();
  const listeners = new Set<() => void>();
  let running = false;
  /** The key the loaded assets belong to, and the one being loaded. */
  let committedKey = '';
  let pendingKey = '';
  /** The last key whose load failed: not retried until the inputs change. */
  let failedKey = '';
  let inFlight: Promise<void> = Promise.resolve();
  /** The last value `identityOf` saw, with the key computed for it. */
  let identity: unknown;
  let identityKey = '';

  function emit(): void {
    for (const listener of listeners) listener();
  }

  function setState(patch: Partial<State>): void {
    state = { ...state, ...patch };
    emit();
  }

  function keyOf(document: SceneDocument): string {
    if (!config.identityOf) return config.keyOf(document);
    const next = config.identityOf(document);
    if (next !== identity) {
      identity = next;
      identityKey = config.keyOf(document);
    }
    return identityKey;
  }

  function sync(): void {
    const document = useSceneStore.getState().document;
    const key = keyOf(document);
    // A failed key is not retried on unrelated store changes; any change to
    // the inputs clears it.
    if (key === failedKey) return;
    failedKey = '';
    if (key === committedKey || key === pendingKey) return;
    pendingKey = key;
    if (running) return;
    running = true;
    inFlight = drain();
  }

  /**
   * Load the pending key, then keep going while newer ones arrive. A failed
   * load is reported, but never stalls the queue: when a newer key arrived
   * meanwhile it is loaded next, and otherwise the pending key falls back to
   * the committed one so the next change loads again.
   */
  async function drain(): Promise<void> {
    const { cancelRetry } = config;
    let retries = 0;
    let retryKey = '';
    try {
      while (pendingKey !== committedKey) {
        const key = pendingKey;
        const document = useSceneStore.getState().document;
        setState(config.busy);
        let loaded: Loaded;
        try {
          loaded = await config.load(document);
        } catch (error) {
          if (pendingKey !== key) continue;
          if (cancelRetry && isCancelledError(error)) {
            // Not ours to cancel. Retry the same key, and past the budget
            // leave it unfailed so the next change retries.
            if (retryKey !== key) {
              retryKey = key;
              retries = 0;
            }
            retries += 1;
            if (retries <= cancelRetry.attempts) continue;
            pendingKey = committedKey;
            setState(cancelRetry.exhausted);
            break;
          }
          failedKey = key;
          pendingKey = committedKey;
          setState({
            status: 'error',
            error: error instanceof Error ? error.message : String(error),
          } as Partial<State>);
          break;
        }
        if (pendingKey !== key) continue;
        committedKey = key;
        failedKey = '';
        setState(config.commit(loaded, key));
      }
    } finally {
      running = false;
    }
  }

  async function whenSettled(): Promise<void> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const run = inFlight;
      await run;
      if (!running && pendingKey === committedKey && run === inFlight) return;
    }
  }

  function reset(): void {
    committedKey = '';
    pendingKey = '';
    failedKey = '';
    state = config.initialState();
    emit();
  }

  return {
    get: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    sync,
    whenSettled,
    reset,
  };
}
