import { describe, expect, it } from 'vitest';

import {
  defaultScreenId,
  isGroupedScreen,
  screenDefinitions,
  screenGroups,
  groupedScreenIds,
  type ScreenId,
} from '@/screens';

const allScreenIds = Object.keys(screenDefinitions) as ScreenId[];

describe('screen registry', () => {
  it('has the expected 18 screens', () => {
    expect(allScreenIds).toHaveLength(18);
    expect(allScreenIds).toEqual(
      expect.arrayContaining([
        'topo',
        'preview',
        'camera',
        'light',
        'sky',
        'terrain',
        'water',
        'tree',
        'texture',
        'manipulation',
        'creation',
        'placement',
        'image',
        'vr-control',
        'path',
        'animation',
        'display',
        'render',
      ]),
    );
  });

  it('gives every screen a label and a component', () => {
    for (const id of allScreenIds) {
      const definition = screenDefinitions[id];
      expect(definition.id).toBe(id);
      expect(definition.label.length).toBeGreaterThan(0);
      expect(definition.description.length).toBeGreaterThan(0);
      expect(definition.guideAnchor).toMatch(/^[a-z0-9-]+$/);
      expect(typeof definition.component).toBe('function');
    }
  });

  it('groups the 13 screen sections into three page groups', () => {
    expect(screenGroups.map((group) => group.label)).toEqual(['Terrain', 'Landscape', 'Render']);
    expect(groupedScreenIds).toHaveLength(13);
    expect(new Set(groupedScreenIds).size).toBe(13);
    expect(groupedScreenIds).toEqual([
      'creation',
      'manipulation',
      'terrain',
      'water',
      'tree',
      'texture',
      'light',
      'sky',
      'placement',
      'camera',
      'image',
      'path',
      'animation',
    ]);
  });

  it('keeps the Topo, Preview, Display, VR Control and Render screens out of the groups', () => {
    for (const id of ['topo', 'preview', 'display', 'vr-control', 'render'] as const) {
      expect(isGroupedScreen(id)).toBe(false);
    }
  });

  it('starts on Terrain ▸ Creation', () => {
    expect(defaultScreenId).toBe('creation');
    expect(screenGroups[0]?.screens[0]).toBe(defaultScreenId);
    expect(isGroupedScreen(defaultScreenId)).toBe(true);
  });
});
