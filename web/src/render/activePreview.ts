/**
 * The live preview, reachable from outside the viewport component.
 *
 * `Viewport` registers its `Preview` here while it is mounted, so features
 * that need a frame or a pick (the Materials panel's eyedropper and slot pick,
 * later the compare view and the toolbar) do not have to thread a ref through
 * the layout. One preview exists per session; null while none is mounted.
 */
import type { Preview } from './preview';

let active: Preview | null = null;

export function setActivePreview(preview: Preview | null): void {
  active = preview;
}

export function getActivePreview(): Preview | null {
  return active;
}
