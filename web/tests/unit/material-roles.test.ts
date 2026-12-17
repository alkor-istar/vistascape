// @vitest-environment node
import { describe, expect, it } from 'vitest';

import {
  allowsDeformation,
  MATERIAL_ROLES,
  roleFilterForPage,
  roleOf,
  textureGroupFor,
} from '@/scene/materialRoles';
import { COLOR_SLOT_META } from '@/scene/schema.meta.gen';
import { TEXTURE_GROUPS } from '@/screens/texture/textureSlots';

describe('material roles', () => {
  it('assigns every slot to exactly one role', () => {
    const seen = new Map<number, string>();
    for (const role of MATERIAL_ROLES) {
      for (const slot of role.slots) {
        expect(seen.has(slot), `slot ${slot} in ${role.id} and ${seen.get(slot)}`).toBe(false);
        seen.set(slot, role.id);
      }
    }
    expect(seen.size).toBe(256);
  });

  it('puts every catalogue slot and every texture slot in a real role', () => {
    for (const meta of COLOR_SLOT_META) expect(roleOf(meta.slot)).not.toBe('unassigned');
    for (const group of TEXTURE_GROUPS) {
      for (const row of group.slots) expect(roleOf(row.slot)).not.toBe('unassigned');
    }
  });

  it('keeps the kernel slot ranges together', () => {
    for (const slot of [0x2a, 0x2b, 0x2c, 0x2d, 0x26, 0x29, 0x38, 0x3b]) {
      expect(roleOf(slot)).toBe('terrain');
    }
    for (const slot of [0x2e, 0x31]) expect(roleOf(slot)).toBe('cliffs');
    for (const slot of [0x32, 0x33, 0x37]) expect(roleOf(slot)).toBe('water');
    for (const slot of [0x58, 0x5b]) expect(roleOf(slot)).toBe('roads');
    expect(roleOf(0x4c)).toBe('sky');
    expect(roleOf(0x5c)).toBe('unassigned');
    expect(roleOf(0)).toBe('unassigned');
  });

  it('lists the terrain bands as an altitude ladder, highest first', () => {
    const terrain = MATERIAL_ROLES.find((role) => role.id === 'terrain')!;
    expect(terrain.slots.slice(0, 4)).toEqual([0x2d, 0x2c, 0x2b, 0x2a]);
  });

  it('delegates texture questions to the picker table', () => {
    expect(textureGroupFor(0x2b)).toBe('ground');
    expect(textureGroupFor(0x33)).toBe('water');
    expect(textureGroupFor(0x21)).toBeNull();
    expect(allowsDeformation(0x2b)).toBe(true);
    expect(allowsDeformation(0x4d)).toBe(false);
  });

  it('maps the old dialog pages onto role filters', () => {
    expect(roleFilterForPage('sky')).toBe('sky');
    expect(roleFilterForPage('ground')).toBe('terrain');
    expect(roleFilterForPage('house')).toBe('houses');
    expect(roleFilterForPage('other')).toBe('all');
  });
});
