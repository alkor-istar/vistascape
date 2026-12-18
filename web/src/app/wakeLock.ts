/**
 * Screen Wake Lock for long final renders and animation exports.
 *
 * A phone that dims and locks its screen freezes the page, and a hidden page
 * stops the render. The lock keeps the screen awake while a final render holds
 * the exclusive slot. It is a request, never a requirement: browsers without
 * the API, a denied request or a hidden page all leave the render running as
 * before.
 *
 * The browser drops the lock whenever the page becomes hidden, so the held
 * lock is re-requested on `visibilitychange` back to visible for as long as
 * the render runs.
 */

/** The slice of `navigator.wakeLock` this module uses. */
export interface WakeLockSentinelLike {
  release(): Promise<void>;
}

export interface WakeLockHost {
  navigator?: { wakeLock?: { request(type: 'screen'): Promise<WakeLockSentinelLike> } };
  document?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;
}

/** True when the Screen Wake Lock API exists. */
export function wakeLockSupported(host: WakeLockHost = globalThis): boolean {
  return typeof host.navigator?.wakeLock?.request === 'function';
}

/**
 * Hold a screen wake lock until the returned function is called (idempotent).
 * Returns a no-op release when the API is missing. Never throws and never
 * rejects: a failed request just means no lock.
 */
export function holdWakeLock(host: WakeLockHost = globalThis): () => void {
  const api = host.navigator?.wakeLock;
  if (!api || typeof api.request !== 'function') return () => undefined;
  let released = false;
  let sentinel: WakeLockSentinelLike | null = null;
  let pending: Promise<void> | null = null;

  const acquire = (): void => {
    if (released || sentinel || pending) return;
    pending = api
      .request('screen')
      .then((lock) => {
        if (released) void lock.release().catch(() => undefined);
        else sentinel = lock;
      })
      .catch(() => undefined)
      .finally(() => {
        pending = null;
      });
  };
  const onVisibility = (): void => {
    // The browser released the lock when the page was hidden.
    if (host.document?.visibilityState === 'hidden') sentinel = null;
    else acquire();
  };
  host.document?.addEventListener('visibilitychange', onVisibility);
  acquire();

  return () => {
    if (released) return;
    released = true;
    host.document?.removeEventListener('visibilitychange', onVisibility);
    const lock = sentinel;
    sentinel = null;
    if (lock) void lock.release().catch(() => undefined);
  };
}
