/**
 * The "new version" flow: a waiting worker is applied only when the user asks,
 * the autosave is flushed first, and it is refused while a final render or an
 * animation export is running (a reload would drop that work).
 */
export interface UpdateDeps {
  /** A final render or animation run is in progress. */
  isBusy: () => boolean;
  flushAutosave: () => Promise<void>;
  /** Ask the waiting worker to take over (it then reloads the page). */
  activate: () => void;
}

export type UpdateOutcome = 'busy' | 'activated';

export async function applyUpdate(deps: UpdateDeps): Promise<UpdateOutcome> {
  if (deps.isBusy()) return 'busy';
  try {
    await deps.flushAutosave();
  } catch {
    // A failed flush must not trap the user on an old version; the autosave
    // error toast already told them.
  }
  // The flush awaited: a render may have started meanwhile.
  if (deps.isBusy()) return 'busy';
  deps.activate();
  return 'activated';
}
