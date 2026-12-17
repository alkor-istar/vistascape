/**
 * The open overlay layers, bottom to top, shared by the modal `Dialog` and the
 * non-modal `FloatingPanel`. A layer nested in another one (the texture
 * gallery over the texture picker) must not let one Escape keypress or one
 * outside click reach both, so only the top layer reacts to them.
 */
const layers: string[] = [];

/** The z-index of the bottom layer; each further layer sits `LAYER_STEP` above. */
export const BASE_LAYER_Z = 900;
export const LAYER_STEP = 20;

/** Put `id` on top of the stack; returns the z-index its layer should use. */
export function pushLayer(id: string): number {
  layers.push(id);
  return BASE_LAYER_Z + (layers.length - 1) * LAYER_STEP;
}

/** Remove `id` from the stack (wherever it is). */
export function popLayer(id: string): void {
  const index = layers.indexOf(id);
  if (index >= 0) layers.splice(index, 1);
}

/** True when `id` is the topmost open layer. */
export function isTopLayer(id: string): boolean {
  return layers[layers.length - 1] === id;
}

/** The number of open layers (tests). */
export function layerCount(): number {
  return layers.length;
}
