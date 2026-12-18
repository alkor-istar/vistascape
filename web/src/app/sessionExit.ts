/**
 * Did the previous page of this tab end abnormally?
 *
 * Android discards background tabs and kills the renderer under memory
 * pressure; neither runs `beforeunload`. Two signals tell the next load:
 *
 * - `document.wasDiscarded` (Chrome sets it on a page reloaded after a discard);
 * - a missing clean-exit marker. `sessionStorage` survives a discard and a
 *   renderer kill within the tab. The page writes `running` on load and
 *   `clean` on `pagehide`, so a page that never got to `pagehide` leaves
 *   `running` behind.
 *
 * A fresh tab has neither a marker nor a discard flag, so it is not a recovery.
 * The result is computed once per page load (React StrictMode mounts effects
 * twice).
 */
const KEY = 'vistascape.session-state';

interface ExitHost {
  document?: { wasDiscarded?: boolean };
  sessionStorage?: Pick<Storage, 'getItem' | 'setItem'>;
  addEventListener?: (type: string, listener: (event: Event) => void) => void;
}

let cached: boolean | null = null;

/**
 * True when this load follows a discard or a kill. The first call also arms
 * the marker for this page (`running`, then `clean` on `pagehide`).
 */
export function recoveredFromAbnormalExit(host: ExitHost = globalThis as ExitHost): boolean {
  if (cached !== null) return cached;
  let recovered = host.document?.wasDiscarded === true;
  try {
    if (host.sessionStorage?.getItem(KEY) === 'running') recovered = true;
    host.sessionStorage?.setItem(KEY, 'running');
  } catch {
    // No storage: only the discard flag is available.
  }
  host.addEventListener?.('pagehide', () => {
    try {
      host.sessionStorage?.setItem(KEY, 'clean');
    } catch {
      // ignore
    }
  });
  host.addEventListener?.('pageshow', (event) => {
    // Back from the back/forward cache: the page is running again.
    if ((event as PageTransitionEvent).persisted) {
      try {
        host.sessionStorage?.setItem(KEY, 'running');
      } catch {
        // ignore
      }
    }
  });
  cached = recovered;
  return recovered;
}

/** Tests only: forget the per-load result. */
export function resetSessionExitForTests(): void {
  cached = null;
}
