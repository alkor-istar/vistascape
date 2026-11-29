/**
 * The texture table's slot map (docs/architecture.md rule 2) and the pure
 * list edits the texture picker applies to `document.textures`.
 *
 * Slot **is** the colour-table index, so the dialogs are keyed by colour slot,
 * not by name. Groups keep the renderer's dialog order — highest/steepest
 * first — and its per-dialog titles, because VistaScape keeps the five dialogs
 * as five picker groups behind the Texture screen's buttons
 * (docs/user-guide.md "Actions & dialogs").
 *
 * Deformation (the UV-jitter amplitude, docs/architecture.md rule 4) is a field of the
 * ground and water dialogs only; every other slot keeps the default 100.
 */
import type { TextureRef } from '@/scene/document';

export type TextureGroupId = 'sky' | 'house' | 'tree' | 'ground' | 'water';

export interface TextureSlot {
  /** Colour-table index — the `.V4S` texture table entry. */
  slot: number;
  /** Row label, as the renderer's dialog names the field. */
  label: string;
}

export interface TextureGroup {
  id: TextureGroupId;
  /** The Texture screen's button label. */
  button: string;
  /** Dialog title (the renderer's window title). */
  title: string;
  /** Subfolder of `Texture/` the bundled maps live in. */
  folder: string;
  /** True when the renderer's dialog has a per-slot Deformation field. */
  deformation: boolean;
  slots: readonly TextureSlot[];
  /** A group-specific note for the picker (the sky group's disc mapping). */
  note?: string;
}

/** The renderer's default Deformation (docs/architecture.md rule 1). */
export const DEFAULT_DEFORMATION = 100;

/** `prefix 4` … `prefix 1`, the dialogs' "4 = highest/steepest" order. */
function numbered(prefix: string, slots: readonly number[]): TextureSlot[] {
  return slots.map((slot, index) => ({ slot, label: `${prefix} ${slots.length - index}` }));
}

/** `House 1 roof` … `House 4 roof`: the four houses, one face. */
function houses(part: string, slots: readonly number[]): TextureSlot[] {
  return slots.map((slot, index) => ({ slot, label: `House ${index + 1} ${part}` }));
}

const GROUND_SLOTS: readonly TextureSlot[] = [
  ...numbered('Snow', [0x2d, 0x2c, 0x2b, 0x2a]),
  ...numbered('Bare', [0x29, 0x28, 0x27, 0x26]),
  ...numbered('Under tree', [0x3b, 0x3a, 0x39, 0x38]),
  ...numbered('Cliff', [0x31, 0x30, 0x2f, 0x2e]),
];

const WATER_SLOTS: readonly TextureSlot[] = [
  ...numbered('Water', [0x37, 0x36, 0x35, 0x34, 0x33]),
  { slot: 0x32, label: 'Beach' },
];

const TREE_SLOTS: readonly TextureSlot[] = [
  { slot: 0x22, label: 'Palm' },
  { slot: 0x23, label: 'Oak' },
  { slot: 0x24, label: 'Cactus' },
  { slot: 0x25, label: 'Pine' },
];

/**
 * The four 2D tree texture slots, in species order (docs/architecture.md rule 6: slot
 * `0x22 + sp`). Choosing one turns `tree_texture` on; clearing the last turns
 * it off.
 */
export const TREE_TEXTURE_SLOTS: readonly number[] = TREE_SLOTS.map((entry) => entry.slot);

const SKY_SLOTS: readonly TextureSlot[] = [
  { slot: 0x4d, label: 'Sun' },
  { slot: 0x4f, label: 'Moon' },
];

const HOUSE_SLOTS: readonly TextureSlot[] = [
  ...houses('roof', [0x54, 0x55, 0x56, 0x57]),
  ...houses('front', [0x44, 0x45, 0x46, 0x47]),
  ...houses('side', [0x50, 0x51, 0x52, 0x53]),
  { slot: 0x58, label: 'Road' },
];

/** The five dialogs, in the Texture screen's top-to-bottom button order. */
export const TEXTURE_GROUPS: readonly TextureGroup[] = [
  {
    id: 'sky',
    button: 'Sky texture maps',
    title: 'Sun and Moon texture map filenames',
    folder: 'Sky',
    deformation: false,
    slots: SKY_SLOTS,
    note:
      'The map wraps the sun or moon as the renderer’s sphere UV: u runs once around the ' +
      'disc (left to right) and v from pole to pole. It turns with the scene’s sun/moon ' +
      'texture rotation, not with the light direction. With no file the disc draws its ' +
      'colour slot; the sky dome itself has no map (the renderer’s Sky dialog has only ' +
      'these two slots).',
  },
  {
    id: 'house',
    button: 'House texture maps',
    title: 'House texture map filenames',
    folder: 'House',
    deformation: false,
    slots: HOUSE_SLOTS,
  },
  {
    id: 'tree',
    button: 'Tree texture maps',
    title: '2D tree texture map filenames',
    folder: 'Tree',
    deformation: false,
    slots: TREE_SLOTS,
  },
  {
    id: 'ground',
    button: 'Ground texture maps',
    title: '2D ground texture map filenames',
    folder: 'Ground',
    deformation: true,
    slots: GROUND_SLOTS,
  },
  {
    id: 'water',
    button: 'Water texture maps',
    title: 'Water texture map filenames',
    folder: 'Water',
    deformation: true,
    slots: WATER_SLOTS,
  },
];

export function textureGroup(id: TextureGroupId): TextureGroup {
  const group = TEXTURE_GROUPS.find((entry) => entry.id === id);
  if (!group) throw new Error(`no texture group ${id}`);
  return group;
}

/** The group and row a slot belongs to, or null for a slot no dialog writes. */
export function textureSlotOf(slot: number): { group: TextureGroup; row: TextureSlot } | null {
  for (const group of TEXTURE_GROUPS) {
    const row = group.slots.find((entry) => entry.slot === slot);
    if (row) return { group, row };
  }
  return null;
}

/** True when the renderer's dialog has a Deformation field for this slot. */
export function slotAllowsDeformation(slot: number): boolean {
  return textureSlotOf(slot)?.group.deformation ?? false;
}

/** The reference stored for a slot, or null when it is untextured. */
export function textureRefOf(textures: readonly TextureRef[], slot: number): TextureRef | null {
  return textures.find((texture) => texture.slot === slot) ?? null;
}

/** Replace the slot's reference, keeping the table sorted by slot (one per slot). */
export function setTextureRef(textures: readonly TextureRef[], ref: TextureRef): TextureRef[] {
  const next = textures.filter((texture) => texture.slot !== ref.slot);
  next.push(ref);
  next.sort((a, b) => a.slot - b.slot);
  return next;
}

/** Drop the slot's reference: the slot is untextured (docs/architecture.md rule 3). */
export function clearTextureSlot(textures: readonly TextureRef[], slot: number): TextureRef[] {
  return textures.filter((texture) => texture.slot !== slot);
}
