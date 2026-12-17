/**
 * Focus a setting's field after the palette jumped to its screen.
 *
 * Fields carry `data-param="<setting id>"` (the `dataParam` prop of
 * `NumberField`, `SliderField` and `Toggle`). The screen's accordion section
 * opens on the next render, so the lookup retries for a few frames. A setting
 * whose field is not tagged falls back to scrolling its section into view and
 * focusing the section header, so the jump still lands on the right screen.
 */

const MAX_FRAMES = 30;
const FOCUSABLE = 'input, select, textarea, button, [role="slider"]';

/** Find the tagged control for a setting, or null. */
export function findParamField(
  param: string,
  root: ParentNode = globalThis.document,
): HTMLElement | null {
  const tagged = root.querySelector<HTMLElement>(`[data-param="${param}"]`);
  if (!tagged) return null;
  if (tagged.matches(FOCUSABLE)) return tagged;
  return tagged.querySelector<HTMLElement>(FOCUSABLE);
}

/** Focus (and select) a field; returns whether one was found. */
export function focusField(field: HTMLElement | null): boolean {
  if (!field) return false;
  field.scrollIntoView?.({ block: 'nearest' });
  field.focus();
  if (field instanceof HTMLInputElement && field.type !== 'checkbox') field.select();
  return true;
}

/**
 * Focus the field for `param`, retrying until its section has rendered. Calls
 * `fallback` when the field never shows up. Returns a cancel function.
 */
export function focusParamWhenReady(
  param: string,
  fallback: () => void,
  schedule: (callback: () => void) => number = (callback) =>
    globalThis.requestAnimationFrame(callback),
  cancel: (handle: number) => void = (handle) => globalThis.cancelAnimationFrame(handle),
): () => void {
  let frames = 0;
  let handle = 0;
  const tick = () => {
    if (focusField(findParamField(param))) return;
    frames += 1;
    if (frames >= MAX_FRAMES) {
      fallback();
      return;
    }
    handle = schedule(tick);
  };
  handle = schedule(tick);
  return () => cancel(handle);
}
