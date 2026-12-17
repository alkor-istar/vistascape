/**
 * Material roles: one table that groups the 256 colour slots by what they
 * paint. It merges the catalogue pages, the texture groups
 * (`screens/texture/textureSlots.ts`) and the kernel's slot ranges
 * (`kernel/src/coloring.rs`), so the editor, the feature map and the palette
 * all answer "what is slot N" the same way. Computed, never stored.
 */
import {
  slotAllowsDeformation,
  textureSlotOf,
  type TextureGroupId,
} from '@/screens/texture/textureSlots';

export type RoleId =
  'sky' | 'terrain' | 'cliffs' | 'water' | 'roads' | 'trees' | 'houses' | 'unassigned';

export interface MaterialRole {
  id: RoleId;
  label: string;
  /** Slots in display order (the terrain bands read as an altitude ladder, highest first). */
  slots: readonly number[];
}

const range = (from: number, count: number): number[] =>
  Array.from({ length: count }, (_, index) => from + index);
const descending = (from: number, count: number): number[] => range(from, count).reverse();

const ASSIGNED_ROLES: readonly MaterialRole[] = [
  {
    id: 'sky',
    label: 'Sky & light',
    // sky haze, haze, horizon, sky, clouds, sun, ambient, moon
    slots: [0x19, 0x1a, 0x20, 0x21, 0x4c, 0x4d, 0x4e, 0x4f],
  },
  {
    id: 'terrain',
    label: 'Terrain bands',
    // snow 4..1, bare 4..1, under-tree 4..1
    slots: [...descending(0x2a, 4), ...descending(0x26, 4), ...descending(0x38, 4)],
  },
  { id: 'cliffs', label: 'Cliffs', slots: descending(0x2e, 4) },
  {
    id: 'water',
    label: 'Water & beach',
    slots: [0x32, ...range(0x33, 5)],
  },
  { id: 'roads', label: 'Roads', slots: range(0x58, 4) },
  {
    id: 'trees',
    label: 'Trees',
    // foliage (palm, oak, cactus, pine), then bark
    slots: [...range(0x22, 4), ...range(0x40, 4)],
  },
  {
    id: 'houses',
    label: 'Houses',
    // fronts, sides, roofs, under-house
    slots: [...range(0x44, 4), ...range(0x50, 4), ...range(0x54, 4), ...range(0x48, 4)],
  },
];

const ASSIGNED = new Set(ASSIGNED_ROLES.flatMap((role) => role.slots));

const UNASSIGNED_ROLE: MaterialRole = {
  id: 'unassigned',
  label: 'Unassigned',
  slots: range(0, 256).filter((slot) => !ASSIGNED.has(slot)),
};

/** Every role in list order; `unassigned` is last (collapsed and hidden by default). */
export const MATERIAL_ROLES: readonly MaterialRole[] = [...ASSIGNED_ROLES, UNASSIGNED_ROLE];

const ROLE_BY_SLOT = new Map<number, RoleId>(
  MATERIAL_ROLES.flatMap((role) => role.slots.map((slot) => [slot, role.id] as const)),
);

export function roleOf(slot: number): RoleId {
  return ROLE_BY_SLOT.get(slot) ?? 'unassigned';
}

export function roleById(id: RoleId): MaterialRole {
  return MATERIAL_ROLES.find((role) => role.id === id) ?? UNASSIGNED_ROLE;
}

/** The texture picker group a slot belongs to, or null when no picker writes it. */
export function textureGroupFor(slot: number): TextureGroupId | null {
  return textureSlotOf(slot)?.group.id ?? null;
}

/** True when the slot has a Deformation field (ground and water slots). */
export function allowsDeformation(slot: number): boolean {
  return slotAllowsDeformation(slot);
}

/**
 * The role filter a caller's colour page opens on. The old dialog's pages map
 * onto roles; `other` and `all` show everything.
 */
export type ColourPageHint =
  'sky' | 'ground' | 'cliff' | 'water' | 'tree' | 'house' | 'other' | 'all';

/** A role, every slot, or one user group (`group:<id>`). */
export type RoleFilter = RoleId | 'all' | `group:${string}`;

export function roleFilterForPage(page: ColourPageHint): RoleFilter {
  switch (page) {
    case 'sky':
      return 'sky';
    case 'ground':
      return 'terrain';
    case 'cliff':
      return 'cliffs';
    case 'water':
      return 'water';
    case 'tree':
      return 'trees';
    case 'house':
      return 'houses';
    default:
      return 'all';
  }
}

/** `sky_haze` -> `sky haze`: the catalogue name as people read it. */
export function prettyName(name: string): string {
  return name.replace(/_/g, ' ');
}
