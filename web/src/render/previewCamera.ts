/**
 * The transient preview camera override.
 *
 * Scrubbing the Path screen's timeline must move the 3D viewport's camera
 * without writing the scene document: the camera fields live in the document,
 * so a scrub through the store would push one undo step per frame and mark the
 * scene dirty. This module is a tiny external store instead — the Path screen
 * sets it, `Preview.syncScene` reads it, and `null` restores the document's own
 * camera. Nothing here is saved or undoable.
 *
 * The renderer's frame loop writes exactly four camera globals per frame
 * (docs/architecture.md rule 11): position, bank, heading and pitch. The
 * target is re-aimed from the heading/pitch at the document's camera–target
 * distance, exactly like an edit on the Camera screen (`applyHeadingPitch`), so
 * the lens, projection and target distance stay the scene's. The same rule
 * forces `polygon_size = 1` before every frame, which the override carries as
 * an optional `polygonSize` (`render/animationLoop.ts` sets it to 1).
 */
import { applyHeadingPitch } from '@/scene/derived';
import type { SceneDocument } from '@/scene/document';

/** The camera state one expanded path point drives (see `pathFrameCamera`). */
export interface PreviewCameraOverride {
  /** Camera world position in metres. */
  position: [number, number, number];
  /** Bank in degrees. */
  bank: number;
  /** Heading in degrees (the renderer's `[0, 360)`, any range works). */
  heading: number;
  /** Pitch in degrees. */
  pitch: number;
  /**
   * Force `polygon_size` for this draw (docs/architecture.md rule 11: the
   * animation frame loop uses 1). Omitted: the document's own value.
   */
  polygonSize?: number;
  /** Focal length for this draw (a saved view in the render queue); omitted: the document's. */
  focalLength?: number;
}

let override: PreviewCameraOverride | null = null;
const listeners = new Set<() => void>();

/** The override in force, or null (the document's camera). */
export function getPreviewCameraOverride(): PreviewCameraOverride | null {
  return override;
}

/**
 * Set (or clear) the override. The object should be a fresh one per change: a
 * scrub frame builds it with `pathFrameCamera`, and identity is what tells the
 * preview to push the scene again.
 */
export function setPreviewCameraOverride(next: PreviewCameraOverride | null): void {
  if (next === override) return;
  override = next;
  for (const listener of listeners) listener();
}

/** Subscribe to override changes (`Preview` marks itself dirty). */
export function subscribePreviewCameraOverride(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * The scene document with the override camera applied. Only the camera and the
 * settings the renderer derives from it change; every other field is shared
 * with the source document (the renderer treats the settings object as
 * read-only).
 */
export function withPreviewCameraOverride(
  document: SceneDocument,
  camera: PreviewCameraOverride,
): SceneDocument {
  const settings = {
    ...document.settings,
    camera_position: [...camera.position] as [number, number, number],
    bank: camera.bank,
  };
  // Rule 11: the animation frame loop forces polygon size 1 for its frames.
  if (camera.polygonSize !== undefined) settings.polygon_size = camera.polygonSize;
  if (camera.focalLength !== undefined) settings.focal_length = camera.focalLength;
  const aimed = applyHeadingPitch(settings, { heading: camera.heading, pitch: camera.pitch });
  settings.target_position = aimed.target_position;
  settings.heading = aimed.heading;
  settings.pitch = aimed.pitch;
  return { ...document, settings };
}

/**
 * The camera and target a 2D view should mark: the document's own, or — while
 * a path frame is scrubbed — the override's position and the target it aims
 * at (`withPreviewCameraOverride`). The topo map uses it so its camera marker
 * and view cone follow the Path screen's slider and altitude display.
 *
 * `camera`/`target` are the document's current fields (passed separately so a
 * React memo can key on them); the rest of the document only supplies the
 * camera–target distance rule.
 */
export function shownCamera(
  document: SceneDocument,
  override: PreviewCameraOverride | null,
  camera: readonly [number, number, number],
  target: readonly [number, number, number],
): { camera: readonly [number, number, number]; target: readonly [number, number, number] } {
  if (!override) return { camera, target };
  const base: SceneDocument = {
    ...document,
    settings: {
      ...document.settings,
      camera_position: [...camera] as [number, number, number],
      target_position: [...target] as [number, number, number],
    },
  };
  const settings = withPreviewCameraOverride(base, override).settings;
  return { camera: settings.camera_position, target: settings.target_position };
}
