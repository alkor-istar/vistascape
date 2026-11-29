/**
 * Lazy loader for the generated colour-slot metadata.
 *
 * The labels are only needed by the colour editor, so they live in their own
 * chunk instead of the main bundle. A screen calls
 * {@link loadSchemaCatalog} when it opens; later calls share the same promise.
 */
import type { ColorSlotMeta } from './schema.meta.gen';

export interface SchemaCatalog {
  /** The 50 named colour slots, in slot order. */
  colors: readonly ColorSlotMeta[];
}

let pending: Promise<SchemaCatalog> | null = null;

/** Load the colour metadata chunk, once per session. */
export function loadSchemaCatalog(): Promise<SchemaCatalog> {
  pending ??= import('./schema.meta.gen').then((module) => ({
    colors: module.COLOR_SLOT_META,
  }));
  return pending;
}
