/**
 * The transient keyframe override (usability plan U8).
 *
 * Shows the value of the document's keyframe tracks at one frame on the live
 * preview and in final renders without touching the scene document, the undo
 * history or the dirty flag. It is shaped like `lookOverride.ts`:
 *
 *  - `setTrackFrame(document, frame, owner)` evaluates the tracks
 *    (`scene/tracks.ts`) and installs the overlay. `Preview.syncScene` draws
 *    `applyOverlay(document, overlay)` after any look override and before the
 *    camera and sun-drag overrides.
 *  - Uniform tracks and colour-slot tracks cost nothing more. The kernel
 *    classes (`shade`, `colour`, `trees`) also go through
 *    `setColorMapsOverride(next, owner)` so the maps follow the frame; that
 *    call is made once per `setTrackFrame` and is a no-op when the kernel
 *    values did not change since the previous frame.
 *  - `clearTrackOverride(owner)` removes both. Only the installing owner can
 *    clear it.
 *
 * Cloud and physical-sky asset derivations follow the committed document, so
 * the cloud coverage/size settings are not animatable.
 */
import { setColorMapsOverride } from '@/scene/colorMaps';
import type { SceneDocument } from '@/scene/document';
import {
  applyOverlay,
  evaluateTracks,
  kernelSettings,
  overlayIsEmpty,
  type TrackOverlay,
} from '@/scene/tracks';

let override: TrackOverlay | null = null;
let overrideOwner: object | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

/** The overlay in force, or null (the document's own values). */
export function getTrackOverride(): TrackOverlay | null {
  return override;
}

export function subscribeTrackOverride(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The document with the overlay applied. */
export function withTrackOverride(document: SceneDocument, overlay: TrackOverlay): SceneDocument {
  return applyOverlay(document, overlay);
}

/**
 * Evaluate the tracks of `document` at `frame` and install the result on behalf
 * of `owner`. With no active tracks this clears the owner's override. Returns
 * the overlay (null when empty) so a caller can report what it applied.
 */
export function setTrackFrame(
  document: SceneDocument,
  frame: number,
  owner: object,
): TrackOverlay | null {
  const overlay = evaluateTracks(document, frame);
  if (overlayIsEmpty(overlay)) {
    clearTrackOverride(owner);
    return null;
  }
  if (overrideOwner !== null && overrideOwner !== owner) {
    setColorMapsOverride(null, overrideOwner);
  }
  overrideOwner = owner;
  override = overlay;
  const kernel = kernelSettings(document, overlay);
  setColorMapsOverride(Object.keys(kernel).length > 0 ? { settings: kernel } : null, owner);
  emit();
  return overlay;
}

/** Remove the override `owner` installed; another owner's is left alone. */
export function clearTrackOverride(owner: object): void {
  if (overrideOwner !== owner) return;
  overrideOwner = null;
  override = null;
  setColorMapsOverride(null, owner);
  emit();
}
