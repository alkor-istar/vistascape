/**
 * The Materials panel's document edits: pure recipes plus thin dispatchers.
 *
 * Every user action is one `useSceneStore.getState().update(...)`, so undo and
 * the revision counters stay correct. Drags share a coalescing key (one undo
 * step per drag); Copy, Swap, Spread, Gradient, Paste and palette swatches are
 * one step each. Slots listed in `document.materials.locked` are skipped by
 * every multi-slot write; a direct edit of one slot still goes through.
 *
 * The toolbar (U2) is a thin view over these dispatchers and
 * `scene/materialUiState.ts`.
 */
import { setTextureRef, TREE_TEXTURE_SLOTS } from '@/screens/texture/textureSlots';
import {
  oklchToRgb8,
  rgbToOklch,
  type GradientSpace,
  type GradientStop,
  gradientWrites,
  type Rgb8,
} from '@/scene/colourSpace';
import type { MaterialsMeta, SceneDocument, TextureRef } from '@/scene/document';
import { useMaterialUi, type ClipboardSlot, type PasteParts } from '@/scene/materialUiState';
import { ATTRIBUTE_KEYS, type AttributeKey } from '@/scene/schema.gen';
import { useSceneStore } from '@/scene/store';

import { actionWrites, type SlotWrite } from './slotActions';

const clampByte = (value: number): number => Math.max(0, Math.min(255, Math.round(value)));

// --- locks and names ---------------------------------------------------------------

export function lockedSlots(document: Pick<SceneDocument, 'materials'>): ReadonlySet<number> {
  return new Set(document.materials?.locked ?? []);
}

/** The slot's display name: the user's, else the catalogue's, else `slot N`. */
export function slotDisplayName(
  slot: number,
  materials: MaterialsMeta | undefined,
  catalogue: ReadonlyMap<number, string>,
): string {
  return materials?.names?.[String(slot)] ?? catalogue.get(slot) ?? `slot ${slot}`;
}

// --- pure recipes -----------------------------------------------------------------

/** Relative OKLCH offsets, applied to a drag-start snapshot. */
export interface OklchDelta {
  l: number;
  c: number;
  /** Degrees. */
  h: number;
}

/** One colour moved by `delta` from its snapshot, clipped into the sRGB gamut. */
export function shiftColour(rgb: readonly number[], delta: OklchDelta): Rgb8 {
  const base = rgbToOklch(rgb);
  // A neutral colour keeps no hue to rotate, so only L and C apply to it.
  return oklchToRgb8({
    l: base.l + delta.l,
    c: Math.max(0, base.c + delta.c),
    h: (((base.h + delta.h) % 360) + 360) % 360,
  }).rgb;
}

/** Drop writes to locked slots. */
export function unlockedWrites(
  writes: readonly SlotWrite[],
  locked: ReadonlySet<number>,
): SlotWrite[] {
  return writes.filter((write) => !locked.has(write.slot));
}

/** Swap's writes for exactly two selected slots (RGB only, like the legacy Swap). */
export function swapSelectionWrites(
  slots: readonly number[],
  colours: SceneDocument['colours'],
): SlotWrite[] {
  if (slots.length !== 2) return [];
  const [a, b] = slots as [number, number];
  const first = colours.slots[a];
  const second = colours.slots[b];
  if (!first || !second) return [];
  return actionWrites('swap', a, first.rgb, b, second.rgb);
}

/**
 * Spread's writes over a selection: the legacy arithmetic between the lowest
 * and highest selected slot ids.
 */
export function spreadSelectionWrites(
  slots: readonly number[],
  colours: SceneDocument['colours'],
): SlotWrite[] {
  if (slots.length < 2) return [];
  const lo = Math.min(...slots);
  const hi = Math.max(...slots);
  const first = colours.slots[lo];
  const last = colours.slots[hi];
  if (!first || !last) return [];
  return actionWrites('spread', lo, first.rgb, hi, last.rgb);
}

/** The clipboard payload for `slots`, in ascending slot order. */
export function clipboardFromDocument(
  document: Pick<SceneDocument, 'colours' | 'textures'>,
  slots: readonly number[],
): ClipboardSlot[] {
  const out: ClipboardSlot[] = [];
  for (const slot of [...slots].sort((a, b) => a - b)) {
    const entry = document.colours.slots[slot];
    if (!entry) continue;
    const texture = document.textures.find((ref) => ref.slot === slot);
    out.push({
      slot,
      rgb: [entry.rgb[0], entry.rgb[1], entry.rgb[2]],
      attributes: { ...entry.attributes },
      texture: texture ? { ...texture } : null,
    });
  }
  return out;
}

/** One paste target: what lands on `slot`. */
export interface PasteWrite {
  slot: number;
  source: ClipboardSlot;
}

/**
 * Pair clipboard entries with target slots. One entry fills every target; N
 * entries fill the targets in order; N entries onto a single target run
 * upward from it (the "paste at" gesture). Locked slots are skipped.
 */
export function pastePlan(
  clipboard: readonly ClipboardSlot[],
  targets: readonly number[],
  locked: ReadonlySet<number>,
): PasteWrite[] {
  if (clipboard.length === 0 || targets.length === 0) return [];
  const ordered = [...targets].sort((a, b) => a - b);
  const pairs: PasteWrite[] = [];
  if (clipboard.length === 1) {
    for (const slot of ordered) pairs.push({ slot, source: clipboard[0]! });
  } else if (ordered.length === 1) {
    clipboard.forEach((source, index) => {
      const slot = ordered[0]! + index;
      if (slot < 256) pairs.push({ slot, source });
    });
  } else {
    const count = Math.min(clipboard.length, ordered.length);
    for (let index = 0; index < count; index += 1) {
      pairs.push({ slot: ordered[index]!, source: clipboard[index]! });
    }
  }
  return pairs.filter((pair) => !locked.has(pair.slot));
}

/** Apply a paste plan to a draft document (inside one store update). */
export function applyPaste(
  draft: SceneDocument,
  plan: readonly PasteWrite[],
  parts: PasteParts,
): void {
  for (const { slot, source } of plan) {
    const entry = draft.colours.slots[slot];
    if (!entry) continue;
    if (parts.colour) entry.rgb = [source.rgb[0], source.rgb[1], source.rgb[2]];
    if (parts.attributes) {
      for (const key of ATTRIBUTE_KEYS) entry.attributes[key] = source.attributes[key];
    }
    if (parts.texture && source.texture) {
      const ref: TextureRef = { ...source.texture, slot };
      draft.textures = setTextureRef(draft.textures, ref);
      if (TREE_TEXTURE_SLOTS.includes(slot)) draft.settings.tree_texture = 2;
    }
  }
}

/** The clipboard as text (the system clipboard mirror) and back. */
export function clipboardToText(clipboard: readonly ClipboardSlot[]): string {
  return JSON.stringify({ vistascape: 'material-slots', version: 1, slots: clipboard });
}

export function clipboardFromText(text: string): ClipboardSlot[] | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const record = parsed as { vistascape?: unknown; slots?: unknown };
    if (record.vistascape !== 'material-slots' || !Array.isArray(record.slots)) return null;
    const out: ClipboardSlot[] = [];
    for (const raw of record.slots as unknown[]) {
      const item = raw as Partial<ClipboardSlot> | null;
      if (!item || !Array.isArray(item.rgb) || item.rgb.length !== 3 || !item.attributes) continue;
      const attributes = {} as Record<AttributeKey, number>;
      for (const key of ATTRIBUTE_KEYS)
        attributes[key] = clampByte(Number(item.attributes[key] ?? 0));
      out.push({
        slot: Number(item.slot ?? 0),
        rgb: [clampByte(item.rgb[0]), clampByte(item.rgb[1]), clampByte(item.rgb[2])],
        attributes,
        texture: item.texture ?? null,
      });
    }
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

/** A stable short key for a selection (the multi-edit coalescing key). */
export function selectionKey(slots: readonly number[]): string {
  let hash = 2166136261;
  for (const slot of slots) {
    hash ^= slot;
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function ensureMaterials(draft: SceneDocument): MaterialsMeta {
  draft.materials ??= {};
  return draft.materials;
}

// --- dispatchers --------------------------------------------------------------------

const store = () => useSceneStore.getState();

/** Set one slot's colour (one undo step per drag, per slot). */
export function setSlotColour(slot: number, rgb: readonly number[]): void {
  const value: Rgb8 = [clampByte(rgb[0] ?? 0), clampByte(rgb[1] ?? 0), clampByte(rgb[2] ?? 0)];
  store().update(
    (draft) => {
      const entry = draft.colours.slots[slot];
      if (entry) entry.rgb = value;
    },
    { coalesce: `colour-${slot}` },
  );
}

/** Set one attribute byte of one slot. */
export function setSlotAttribute(slot: number, key: AttributeKey, value: number): void {
  store().update(
    (draft) => {
      const entry = draft.colours.slots[slot];
      if (entry) entry.attributes[key] = clampByte(value);
    },
    { coalesce: `attribute-${slot}-${key}` },
  );
}

/**
 * Write many slots at once (Copy, Swap, Spread, Gradient, a swatch): one undo
 * step, locked slots skipped. Returns the writes actually applied.
 */
export function applySlotWrites(writes: readonly SlotWrite[]): SlotWrite[] {
  const locked = lockedSlots(store().document);
  const applied = unlockedWrites(writes, locked);
  if (applied.length === 0) return [];
  store().update((draft) => {
    for (const write of applied) {
      const entry = draft.colours.slots[write.slot];
      if (entry) entry.rgb = [write.rgb[0], write.rgb[1], write.rgb[2]];
    }
  });
  return applied;
}

/**
 * Relative OKLCH edit of many slots, from the colours snapshotted when the
 * drag began (`origin`), as one coalesced step.
 */
export function shiftSlots(
  origin: ReadonlyMap<number, readonly number[]>,
  delta: OklchDelta,
  control: string,
): void {
  const locked = lockedSlots(store().document);
  const slots = [...origin.keys()].filter((slot) => !locked.has(slot));
  if (slots.length === 0) return;
  store().update(
    (draft) => {
      for (const slot of slots) {
        const entry = draft.colours.slots[slot];
        const base = origin.get(slot);
        if (entry && base) entry.rgb = shiftColour(base, delta);
      }
    },
    { coalesce: `multi-${control}-${selectionKey(slots)}` },
  );
}

/** Absolute attribute value on many slots (one coalesced step per drag). */
export function setAttributeOnSlots(
  slots: readonly number[],
  key: AttributeKey,
  value: number,
): void {
  const locked = lockedSlots(store().document);
  const targets = slots.filter((slot) => !locked.has(slot));
  if (targets.length === 0) return;
  store().update(
    (draft) => {
      for (const slot of targets) {
        const entry = draft.colours.slots[slot];
        if (entry) entry.attributes[key] = clampByte(value);
      }
    },
    { coalesce: `multi-${key}-${selectionKey(targets)}` },
  );
}

/** Gradient over the selected slots, ascending, from the given stops. */
export function applyGradient(
  slots: readonly number[],
  stops: readonly GradientStop[],
  space: GradientSpace,
): SlotWrite[] {
  const ordered = [...slots].sort((a, b) => a - b);
  return applySlotWrites(gradientWrites(ordered, stops, space));
}

/** Copy the selection to the in-app clipboard and mirror it to the system one. */
export function copySlots(slots: readonly number[]): ClipboardSlot[] {
  const clipboard = clipboardFromDocument(store().document, slots);
  if (clipboard.length === 0) return [];
  useMaterialUi.getState().setClipboard(clipboard);
  // Best effort: a denied or missing clipboard API keeps the in-app copy.
  try {
    void globalThis.navigator?.clipboard?.writeText(clipboardToText(clipboard)).catch(() => {});
  } catch {
    // No clipboard API.
  }
  return clipboard;
}

/** Paste the clipboard onto `targets` as one step. Returns the slots written. */
export function pasteSlots(
  clipboard: readonly ClipboardSlot[],
  targets: readonly number[],
  parts: PasteParts,
): number[] {
  const plan = pastePlan(clipboard, targets, lockedSlots(store().document));
  if (plan.length === 0 || (!parts.colour && !parts.attributes && !parts.texture)) return [];
  store().update((draft) => applyPaste(draft, plan, parts));
  return plan.map((pair) => pair.slot);
}

/**
 * Paste onto the current selection, from the in-app clipboard or else the
 * system one (a copy made in another session or tab). Null when there is
 * nothing to paste; otherwise the slots written (possibly none).
 */
export async function pasteIntoSelection(): Promise<number[] | null> {
  const ui = useMaterialUi.getState();
  let clipboard = ui.clipboard;
  if (!clipboard) {
    try {
      const text = await globalThis.navigator?.clipboard?.readText();
      clipboard = text ? clipboardFromText(text) : null;
    } catch {
      clipboard = null;
    }
  }
  if (!clipboard) return null;
  return pasteSlots(clipboard, ui.selection, ui.pasteParts);
}

export function renameSlot(slot: number, name: string): void {
  const trimmed = name.trim();
  store().update((draft) => {
    const materials = ensureMaterials(draft);
    const names = { ...materials.names };
    if (trimmed === '') delete names[String(slot)];
    else names[String(slot)] = trimmed;
    materials.names = names;
  });
}

/** Lock or unlock slots (`locked` true/false), one step. */
export function setLocked(slots: readonly number[], locked: boolean): void {
  store().update((draft) => {
    const materials = ensureMaterials(draft);
    const next = new Set(materials.locked ?? []);
    for (const slot of slots) {
      if (locked) next.add(slot);
      else next.delete(slot);
    }
    materials.locked = [...next].sort((a, b) => a - b);
  });
}

let groupCounter = 0;

/** Create a user group from `slots`; returns its id. */
export function createGroup(name: string, slots: readonly number[]): string {
  const id = `g${Date.now().toString(36)}${(groupCounter++).toString(36)}`;
  store().update((draft) => {
    const materials = ensureMaterials(draft);
    materials.groups = [
      ...(materials.groups ?? []),
      { id, name: name.trim() || 'Group', slots: [...slots].sort((a, b) => a - b) },
    ];
  });
  return id;
}

export function deleteGroup(id: string): void {
  store().update((draft) => {
    const materials = ensureMaterials(draft);
    materials.groups = (materials.groups ?? []).filter((group) => group.id !== id);
  });
}

/** Save a palette (swatches) with the scene. Returns its id. */
export function savePalette(name: string, colours: readonly (readonly number[])[]): string {
  const id = `p${Date.now().toString(36)}${(groupCounter++).toString(36)}`;
  store().update((draft) => {
    const materials = ensureMaterials(draft);
    materials.palettes = [
      ...(materials.palettes ?? []),
      {
        id,
        name: name.trim() || 'Palette',
        colours: colours.map((c) => [
          clampByte(c[0] ?? 0),
          clampByte(c[1] ?? 0),
          clampByte(c[2] ?? 0),
        ]),
      },
    ];
  });
  return id;
}

export function deletePalette(id: string): void {
  store().update((draft) => {
    const materials = ensureMaterials(draft);
    materials.palettes = (materials.palettes ?? []).filter((palette) => palette.id !== id);
  });
}
