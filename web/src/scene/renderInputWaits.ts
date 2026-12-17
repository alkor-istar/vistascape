/**
 * Extra derived inputs a final render waits for, registered by the module
 * that owns them (the terrain analysis, for terrain AO). A registry rather
 * than an import keeps `app/renderHook.ts` free of those modules' page
 * singletons and subscriptions.
 */
const waits = new Set<() => Promise<void>>();

/** Register a wait; returns its removal. */
export function addRenderInputWait(wait: () => Promise<void>): () => void {
  waits.add(wait);
  return () => {
    waits.delete(wait);
  };
}

/** Resolve once every registered input has settled (in registration order). */
export async function whenRegisteredRenderInputsSettled(): Promise<void> {
  for (const wait of [...waits]) await wait();
}
