import { describe, expect, it } from 'vitest';

import {
  defaultScreenId,
  isTabbedScreen,
  screenDefinitions,
  screenGroups,
  tabbedScreenIds,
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
      expect(typeof definition.component).toBe('function');
    }
  });

  it('groups the 13 tabbed screens into four tab families', () => {
    expect(screenGroups.map((group) => group.label)).toEqual([
      'View',
      'Landscape',
      'Edit',
      'Animate',
    ]);
    expect(tabbedScreenIds).toHaveLength(13);
    expect(new Set(tabbedScreenIds).size).toBe(13);
    expect(tabbedScreenIds).toEqual([
      'camera',
      'light',
      'sky',
      'image',
      'terrain',
      'water',
      'tree',
      'texture',
      'creation',
      'manipulation',
      'placement',
      'path',
      'animation',
    ]);
  });

  it('keeps Topo, Preview, Display, VR Control and Render out of the tabs', () => {
    for (const id of ['topo', 'preview', 'display', 'vr-control', 'render'] as const) {
      expect(isTabbedScreen(id)).toBe(false);
    }
  });

  it('starts on a tabbed screen', () => {
    expect(isTabbedScreen(defaultScreenId)).toBe(true);
    expect(screenGroups.some((group) => group.screens.includes(defaultScreenId))).toBe(true);
  });
});
