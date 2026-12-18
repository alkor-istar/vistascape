/**
 * "A long job is starting" notifications.
 *
 * A generation, an erosion pass or a final render can run for minutes, and a
 * phone may freeze or kill the page while it does. The autosave subscribes so
 * the document is flushed to storage before the job starts, instead of waiting
 * for its 2 s debounce. A leaf module, so the kernel client and the render
 * hook can announce without importing the autosave.
 */
const listeners = new Set<() => void>();

/** Subscribe to long-job starts; returns the unsubscribe. */
export function subscribeLongJobs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Announce that a long job is about to start. Listener errors never reach the job. */
export function announceLongJob(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // A failing listener (storage unavailable) must not stop the job.
    }
  }
}
