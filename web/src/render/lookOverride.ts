/**
 * The transient look override (U7).
 *
 * A look (`scene/lookPresets.ts`: settings plus slot colours) is shown on the
 * live preview and in final renders without touching the scene document, the
 * undo history or the dirty flag. This is a tiny external store shaped like
 * `previewCamera.ts` and `previewLight.ts`:
 *
 *  - `setLookOverride(look, owner)` installs it; `setLookOverride(null, owner)`
 *    removes it. Only the owner that installed the override can clear it, so a
 *    hover preview that ends late cannot lift a render-queue job's look.
 *  - `Preview.syncScene` reads `getLookOverride()` and draws
 *    `withLookOverride(document, look)` (the document with the look applied,
 *    locked slots skipped). It is applied before the camera and sun-drag
 *    overrides, so those still win while they are active.
 *  - The settings the kernel maps read (sun, shadows, contrast, tree and snow
 *    lines) also go through `setColorMapsOverride` (`scene/colorMaps.ts`,
 *    keyed by the same owner), so the colour, tree and shade maps follow the
 *    look and the preview matches what a commit would show. Cloud and
 *    physical-sky asset derivations still follow the committed document.
 *
 * Reuse by other features: U8 (keyframes) builds a synthetic `LookPreset`
 * (`{ id, label, settings }`) per frame; U10 (render queue) installs the
 * job's look around `whenRenderInputsSettled()` and clears it in `finally`.
 * Nothing here is saved or undoable.
 */
import type { SceneDocument } from '@/scene/document';
import { setColorMapsOverride } from '@/scene/colorMaps';
import { documentWithLook, lookSettings, type LookPreset } from '@/scene/lookPresets';

let override: LookPreset | null = null;
let overrideOwner: object | null = null;
const listeners = new Set<() => void>();

/** The look in force, or null (the document's own look). */
export function getLookOverride(): LookPreset | null {
  return override;
}

/** Who installed the override (for tests and diagnostics). */
export function getLookOverrideOwner(): object | null {
  return overrideOwner;
}

/**
 * Set (or clear, with `null`) the override on behalf of `owner`. A clear from
 * another owner is ignored. Pass a fresh object per change: identity is what
 * tells the preview to push the scene again.
 */
export function setLookOverride(next: LookPreset | null, owner: object): void {
  if (next === null) {
    if (overrideOwner !== owner) return;
    overrideOwner = null;
    override = null;
    setColorMapsOverride(null, owner);
  } else {
    if (overrideOwner !== null && overrideOwner !== owner) {
      // Another owner's override is replaced; drop its map override too.
      setColorMapsOverride(null, overrideOwner);
    }
    overrideOwner = owner;
    override = next;
    const settings = lookSettings(next);
    const manualSun = 'sun_azimuth' in settings || 'sun_declination' in settings;
    setColorMapsOverride(
      { settings: manualSun ? { sun_from_time: 0, ...settings } : settings },
      owner,
    );
  }
  for (const listener of listeners) listener();
}

export function subscribeLookOverride(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The document with the override look applied (everything else is shared). */
export function withLookOverride(document: SceneDocument, look: LookPreset): SceneDocument {
  return documentWithLook(document, look);
}

/**
 * Run `task` with `look` installed and always clear it afterwards (also when
 * the task throws). The shape the render queue and thumbnails use.
 */
export async function withLookInstalled<T>(
  look: LookPreset | null,
  owner: object,
  task: () => Promise<T>,
): Promise<T> {
  setLookOverride(look, owner);
  try {
    return await task();
  } finally {
    setLookOverride(null, owner);
  }
}
