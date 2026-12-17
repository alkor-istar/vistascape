/**
 * Transient state of the Materials panel, shared by the panel, the viewport
 * (slot and colour picking) and later the quick-tweak toolbar and the
 * previews: selection, filters, the slot clipboard, the armed pick mode.
 *
 * Not part of the document: not saved, not undoable. Document edits go through
 * `screens/colours/materialEdits.ts`.
 */
import { create } from 'zustand';

import type { TextureRef } from './document';
import type { RoleFilter, ColourPageHint } from './materialRoles';
import { roleFilterForPage, roleOf } from './materialRoles';
import type { AttributeKey } from './schema.gen';

export type PickMode = 'slot' | 'colour' | null;

/** One copied slot. */
export interface ClipboardSlot {
  slot: number;
  rgb: [number, number, number];
  attributes: Record<AttributeKey, number>;
  texture: TextureRef | null;
}

/** What a paste writes. Colour only matches the legacy Copy (attributes stay). */
export interface PasteParts {
  colour: boolean;
  attributes: boolean;
  texture: boolean;
}

export type SelectMode = 'replace' | 'extend' | 'toggle';

export interface MaterialUiState {
  open: boolean;
  /** Selected slots, ascending. */
  selection: number[];
  /** The slot a Shift-extend runs from. */
  anchor: number | null;
  /** Search text over names, ids and roles. */
  filter: string;
  roleFilter: RoleFilter;
  /** Only slots the terrain actually paints. */
  usedOnly: boolean;
  showUnassigned: boolean;
  clipboard: ClipboardSlot[] | null;
  pasteParts: PasteParts;
  pickMode: PickMode;
  /** Ask the list to scroll a slot into view (`nonce` makes a repeat count). */
  scrollTo: { slot: number; nonce: number } | null;
  /** Slot held for the A/B compare, set by U7. */
  compareSlot: number | null;
  /** Roles whose list section is collapsed. */
  collapsedRoles: string[];
  /** The palette whose swatches the picker offers: a saved palette id, `imported`, or null. */
  selectedPalette: string | null;
  /** Colours picked recently, newest first. */
  recentColours: [number, number, number][];

  openPanel: (options?: { page?: ColourPageHint; role?: RoleFilter; slot?: number }) => void;
  closePanel: () => void;
  togglePanel: () => void;
  /** Select with the list's click rules; `visible` is the list order for ranges. */
  selectSlot: (slot: number, mode: SelectMode, visible: readonly number[]) => void;
  setSelection: (slots: readonly number[], anchor?: number | null) => void;
  setFilter: (filter: string) => void;
  setRoleFilter: (role: RoleFilter) => void;
  setUsedOnly: (value: boolean) => void;
  setShowUnassigned: (value: boolean) => void;
  setClipboard: (clipboard: ClipboardSlot[] | null) => void;
  setPasteParts: (parts: Partial<PasteParts>) => void;
  setPickMode: (mode: PickMode) => void;
  setCompareSlot: (slot: number | null) => void;
  toggleRoleCollapsed: (role: string) => void;
  setSelectedPalette: (id: string | null) => void;
  pushRecentColour: (rgb: readonly [number, number, number]) => void;
}

const RECENT_LIMIT = 12;

let scrollNonce = 0;

const initial = {
  open: false,
  selection: [] as number[],
  anchor: null as number | null,
  filter: '',
  roleFilter: 'all' as RoleFilter,
  usedOnly: false,
  showUnassigned: false,
  clipboard: null as ClipboardSlot[] | null,
  pasteParts: { colour: true, attributes: false, texture: false },
  pickMode: null as PickMode,
  scrollTo: null as { slot: number; nonce: number } | null,
  compareSlot: null as number | null,
  collapsedRoles: ['unassigned'],
  recentColours: [] as [number, number, number][],
  selectedPalette: null as string | null,
};

const sortedUnique = (slots: readonly number[]): number[] =>
  [...new Set(slots)].sort((a, b) => a - b);

export const useMaterialUi = create<MaterialUiState>()((set, get) => ({
  ...initial,

  openPanel: (options = {}) => {
    const role = options.role ?? (options.page ? roleFilterForPage(options.page) : undefined);
    const slot = options.slot;
    set((state) => ({
      open: true,
      ...(role !== undefined ? { roleFilter: role, filter: '' } : {}),
      ...(slot !== undefined
        ? {
            selection: [slot],
            anchor: slot,
            // A slot named by the caller must be findable whatever filters were left on.
            ...(role === undefined ? { roleFilter: 'all' as RoleFilter, filter: '' } : {}),
            showUnassigned: state.showUnassigned || roleOf(slot) === 'unassigned',
            // Its role section must be open for the row to exist.
            collapsedRoles: state.collapsedRoles.filter((entry) => entry !== roleOf(slot)),
            scrollTo: { slot, nonce: ++scrollNonce },
          }
        : {}),
    }));
  },
  closePanel: () => set({ open: false, pickMode: null }),
  togglePanel: () => set((state) => ({ open: !state.open, pickMode: null })),

  selectSlot: (slot, mode, visible) => {
    const { selection, anchor } = get();
    if (mode === 'toggle') {
      const next = selection.includes(slot)
        ? selection.filter((entry) => entry !== slot)
        : sortedUnique([...selection, slot]);
      set({ selection: next, anchor: slot });
      return;
    }
    if (mode === 'extend' && anchor !== null) {
      const from = visible.indexOf(anchor);
      const to = visible.indexOf(slot);
      if (from >= 0 && to >= 0) {
        const [lo, hi] = from < to ? [from, to] : [to, from];
        set({ selection: sortedUnique(visible.slice(lo, hi + 1)) });
        return;
      }
    }
    set({ selection: [slot], anchor: slot });
  },
  setSelection: (slots, anchor) =>
    set({
      selection: sortedUnique(slots),
      anchor: anchor === undefined ? (slots[0] ?? null) : anchor,
    }),

  setFilter: (filter) => set({ filter }),
  setRoleFilter: (roleFilter) => set({ roleFilter }),
  setUsedOnly: (usedOnly) => set({ usedOnly }),
  setShowUnassigned: (showUnassigned) => set({ showUnassigned }),
  setClipboard: (clipboard) => set({ clipboard }),
  setPasteParts: (parts) => set((state) => ({ pasteParts: { ...state.pasteParts, ...parts } })),
  setPickMode: (pickMode) => set({ pickMode }),
  setCompareSlot: (compareSlot) => set({ compareSlot }),
  toggleRoleCollapsed: (role) =>
    set((state) => ({
      collapsedRoles: state.collapsedRoles.includes(role)
        ? state.collapsedRoles.filter((entry) => entry !== role)
        : [...state.collapsedRoles, role],
    })),
  setSelectedPalette: (selectedPalette) => set({ selectedPalette }),
  pushRecentColour: (rgb) =>
    set((state) => {
      const next: [number, number, number][] = [
        [rgb[0], rgb[1], rgb[2]],
        ...state.recentColours.filter(
          (entry) => entry[0] !== rgb[0] || entry[1] !== rgb[1] || entry[2] !== rgb[2],
        ),
      ];
      return { recentColours: next.slice(0, RECENT_LIMIT) };
    }),
}));

/** Reset to the initial state (tests, New Landscape). */
export function resetMaterialUi(): void {
  useMaterialUi.setState({
    ...initial,
    selection: [],
    recentColours: [],
    collapsedRoles: ['unassigned'],
  });
}
