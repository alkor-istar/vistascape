/**
 * The transient preview sun override.
 *
 * Dragging the sun gizmo must move the preview's light without writing the
 * scene document on every pointer move (one undo step, one Classic shade-map
 * rebuild at the end). This is a tiny external store shaped like
 * `previewCamera.ts`: the viewport sets it during the drag, `Preview.syncScene`
 * reads it, and `null` restores the document's own sun. The Classic shade map
 * is derived from the committed document, so it only catches up on release;
 * Enhanced shading (shadow maps, Blinn-Phong) follows the override live.
 * Nothing here is saved or undoable.
 */
import type { SceneDocument } from '@/scene/document';

export interface PreviewLightOverride {
  azimuth: number;
  declination: number;
}

let override: PreviewLightOverride | null = null;
const listeners = new Set<() => void>();

export function getPreviewLightOverride(): PreviewLightOverride | null {
  return override;
}

/** Set (or clear) the override; pass a fresh object per change. */
export function setPreviewLightOverride(next: PreviewLightOverride | null): void {
  if (next === override) return;
  override = next;
  for (const listener of listeners) listener();
}

export function subscribePreviewLightOverride(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The document with the override sun applied (everything else is shared). */
export function withPreviewLightOverride(
  document: SceneDocument,
  light: PreviewLightOverride,
): SceneDocument {
  return {
    ...document,
    settings: {
      ...document.settings,
      sun_azimuth: light.azimuth,
      sun_declination: light.declination,
    },
  };
}
