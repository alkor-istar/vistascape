/**
 * Hand a finished file to another app (Android's share sheet) through
 * `navigator.share({ files })`.
 *
 * Sharing needs transient user activation, which a long render or export has
 * long since used up, so the app never shares on its own: a button or a toast
 * action the user taps calls `shareFile` from inside that tap.
 */

interface ShareNavigator {
  share?: (data: { files?: File[]; title?: string; text?: string }) => Promise<void>;
  canShare?: (data: { files?: File[] }) => boolean;
}

function shareNavigator(): ShareNavigator {
  return (globalThis.navigator ?? {}) as ShareNavigator;
}

/** The outcome of one share attempt. */
export type ShareResult = 'shared' | 'cancelled' | 'unsupported';

/** True when this browser can share `file` (file sharing, not just links). */
export function canShareFile(file: File): boolean {
  const nav = shareNavigator();
  if (typeof nav.share !== 'function' || typeof nav.canShare !== 'function') return false;
  try {
    return nav.canShare({ files: [file] }) === true;
  } catch {
    return false;
  }
}

/**
 * True when the browser can share image files at all. Used to decide whether
 * to show a Share button before there is a concrete file to hand over.
 */
export function canShareImages(): boolean {
  return canShareFile(new File([new Uint8Array(1)], 'probe.png', { type: 'image/png' }));
}

/**
 * Open the share sheet for `file`. A dismissed sheet is `'cancelled'`, not an
 * error. Any other failure (a missing activation, a refused type) rejects so
 * the caller can fall back to a download.
 */
export async function shareFile(file: File, title?: string): Promise<ShareResult> {
  if (!canShareFile(file)) return 'unsupported';
  try {
    await shareNavigator().share!({ files: [file], title: title ?? file.name });
    return 'shared';
  } catch (error) {
    if ((error as DOMException | null)?.name === 'AbortError') return 'cancelled';
    throw error;
  }
}
