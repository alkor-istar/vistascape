/**
 * Picking from the 3D preview for the Materials panel: "what slot drew that
 * pixel" and "what colour is that pixel".
 *
 * The viewport hands a click here while a pick mode is armed
 * (`scene/materialUiState.ts`); the panel's eyedropper uses the same colour
 * sink when the native `EyeDropper` is missing.
 */
import { getToolbarPrefs } from '@/app/materialToolbarPrefs';
import { pushToast } from '@/app/ui';
import { getActivePreview } from '@/render/activePreview';
import { setSlotColour } from '@/screens/colours/materialEdits';
import { useMaterialUi, type PickMode } from '@/scene/materialUiState';

/** The slot under a client position, or null. Selects it and opens the panel on it (unless only the toolbar is showing). */
export function pickSlotFromPreview(clientX: number, clientY: number): number | null {
  const slot = getActivePreview()?.pickSlotAt(clientX, clientY) ?? null;
  const ui = useMaterialUi.getState();
  if (slot === null) {
    pushToast({ tone: 'info', message: 'Nothing to pick there.' });
    return null;
  }
  // With the quick-tweak toolbar showing and the panel closed, only select:
  // the toolbar edits the selection and the panel stays out of the way.
  if (ui.open || !getToolbarPrefs().visible) ui.openPanel({ slot });
  else ui.setSelection([slot]);
  return slot;
}

/** The sRGB colour of the preview pixel under a client position, or null. */
export async function sampleColourFromPreview(
  clientX: number,
  clientY: number,
  canvas: HTMLCanvasElement,
): Promise<[number, number, number] | null> {
  const preview = getActivePreview();
  if (!preview) return null;
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const bitmap = await preview.captureFrame();
  try {
    const x = Math.min(
      bitmap.width - 1,
      Math.max(0, Math.floor(((clientX - rect.left) / rect.width) * bitmap.width)),
    );
    const y = Math.min(
      bitmap.height - 1,
      Math.max(0, Math.floor(((clientY - rect.top) / rect.height) * bitmap.height)),
    );
    const surface = globalThis.document.createElement('canvas');
    surface.width = 1;
    surface.height = 1;
    const context = surface.getContext('2d', { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(bitmap, x, y, 1, 1, 0, 0, 1, 1);
    const data = context.getImageData(0, 0, 1, 1).data;
    return [data[0]!, data[1]!, data[2]!];
  } finally {
    bitmap.close();
  }
}

/** Write a sampled colour to the primary selected slot. Returns false when no slot is selected. */
export function applySampledColour(rgb: readonly [number, number, number]): boolean {
  const ui = useMaterialUi.getState();
  const slot = ui.selection[0];
  if (slot === undefined) {
    pushToast({ tone: 'info', message: 'Select a slot in the Materials panel first.' });
    return false;
  }
  setSlotColour(slot, rgb);
  ui.pushRecentColour(rgb);
  return true;
}

/**
 * Handle one preview click for the armed mode; the mode is one-shot. Returns
 * true when the click was consumed (the viewport then skips its own handling).
 */
export function handlePreviewPick(
  mode: PickMode,
  event: { clientX: number; clientY: number },
  canvas: HTMLCanvasElement,
): boolean {
  if (mode === null) return false;
  const ui = useMaterialUi.getState();
  ui.setPickMode(null);
  if (mode === 'slot') {
    pickSlotFromPreview(event.clientX, event.clientY);
    return true;
  }
  void sampleColourFromPreview(event.clientX, event.clientY, canvas).then((rgb) => {
    if (rgb) applySampledColour(rgb);
  });
  return true;
}
