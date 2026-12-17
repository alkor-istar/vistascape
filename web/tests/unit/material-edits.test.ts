// @vitest-environment node
/**
 * The Materials panel's store writes: coalescing, locks, paste, gradient and
 * the untouched legacy Spread arithmetic.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { rgbToOklch } from '@/scene/colourSpace';
import { createDefaultDocument, type SceneDocument } from '@/scene/document';
import { resetMaterialUi, useMaterialUi } from '@/scene/materialUiState';
import { useSceneStore } from '@/scene/store';
import {
  applyGradient,
  applySlotWrites,
  clipboardFromDocument,
  clipboardFromText,
  clipboardToText,
  copySlots,
  createGroup,
  deleteGroup,
  pastePlan,
  pasteSlots,
  renameSlot,
  savePalette,
  selectionKey,
  setAttributeOnSlots,
  setLocked,
  setSlotColour,
  shiftColour,
  shiftSlots,
  slotDisplayName,
  spreadSelectionWrites,
  swapSelectionWrites,
} from '@/screens/colours/materialEdits';
import { spreadWrites } from '@/screens/colours/slotActions';

const store = () => useSceneStore.getState();
const rgb = (slot: number) => [...store().document.colours.slots[slot]!.rgb];

function seed(mutate?: (document: SceneDocument) => void): void {
  const document = createDefaultDocument();
  mutate?.(document);
  store().replaceDocument(document);
}

beforeEach(() => {
  seed((document) => {
    document.colours.slots[10]!.rgb = [0, 0, 0];
    document.colours.slots[11]!.rgb = [50, 50, 50];
    document.colours.slots[12]!.rgb = [100, 100, 100];
    document.colours.slots[13]!.rgb = [200, 100, 50];
  });
  resetMaterialUi();
});
afterEach(() => seed());

describe('single-slot edits', () => {
  it('coalesces a drag of one slot into one undo step', () => {
    setSlotColour(10, [1, 2, 3]);
    setSlotColour(10, [4, 5, 6]);
    expect(rgb(10)).toEqual([4, 5, 6]);
    expect(store().past).toHaveLength(1);
    store().undo();
    expect(rgb(10)).toEqual([0, 0, 0]);
  });
});

describe('multi-edit', () => {
  it('relative edits come from the drag-start snapshot and are one undo step', () => {
    const origin = new Map<number, readonly number[]>([
      [11, rgb(11)],
      [12, rgb(12)],
    ]);
    for (const dl of [0.01, 0.02, 0.05]) shiftSlots(origin, { l: dl, c: 0, h: 0 }, 'L');
    expect(store().past).toHaveLength(1);
    // Computed from the snapshot at the final offset, not accumulated.
    expect(rgb(11)).toEqual(shiftColour([50, 50, 50], { l: 0.05, c: 0, h: 0 }));
    expect(rgbToOklch(rgb(12)).l).toBeGreaterThan(rgbToOklch([100, 100, 100]).l);
    store().undo();
    expect(rgb(11)).toEqual([50, 50, 50]);
    expect(rgb(12)).toEqual([100, 100, 100]);
  });

  it('does not touch locked slots', () => {
    setLocked([12], true);
    const origin = new Map<number, readonly number[]>([
      [11, rgb(11)],
      [12, rgb(12)],
    ]);
    shiftSlots(origin, { l: 0.1, c: 0, h: 0 }, 'L');
    expect(rgb(12)).toEqual([100, 100, 100]);
    expect(rgb(11)).not.toEqual([50, 50, 50]);
  });

  it('writes one absolute attribute to every unlocked slot in one step', () => {
    setLocked([11], true);
    const before = store().past.length;
    setAttributeOnSlots([10, 11, 12], 'roughness', 77);
    setAttributeOnSlots([10, 11, 12], 'roughness', 88);
    expect(store().past.length).toBe(before + 1);
    expect(store().document.colours.slots[10]!.attributes.roughness).toBe(88);
    expect(store().document.colours.slots[12]!.attributes.roughness).toBe(88);
    expect(store().document.colours.slots[11]!.attributes.roughness).not.toBe(88);
  });

  it('selection keys differ between selections', () => {
    expect(selectionKey([1, 2])).not.toBe(selectionKey([1, 3]));
    expect(selectionKey([1, 2])).toBe(selectionKey([1, 2]));
  });
});

describe('Gradient, Swap and Spread', () => {
  it('Gradient writes the run in one step and keeps locked endpoints', () => {
    setLocked([13], true);
    const before = store().past.length;
    const applied = applyGradient(
      [10, 11, 12, 13],
      [
        { t: 0, rgb: [0, 0, 0] },
        { t: 1, rgb: [90, 90, 90] },
      ],
      'rgb',
    );
    expect(applied.map((write) => write.slot)).toEqual([10, 11, 12]);
    expect(store().past.length).toBe(before + 1);
    expect(rgb(11)).toEqual([30, 30, 30]);
    expect(rgb(12)).toEqual([60, 60, 60]);
    expect(rgb(13)).toEqual([200, 100, 50]);
  });

  it('Swap exchanges exactly two selected slots', () => {
    const writes = swapSelectionWrites([10, 13], store().document.colours);
    expect(writes).toEqual([
      { slot: 10, rgb: [200, 100, 50] },
      { slot: 13, rgb: [0, 0, 0] },
    ]);
    expect(swapSelectionWrites([10, 11, 12], store().document.colours)).toEqual([]);
    applySlotWrites(writes);
    expect(rgb(10)).toEqual([200, 100, 50]);
  });

  it('Spread over a selection is the legacy arithmetic between its extremes', () => {
    const colours = store().document.colours;
    expect(spreadSelectionWrites([13, 10, 12], colours)).toEqual(
      spreadWrites(10, [0, 0, 0], 13, [200, 100, 50]),
    );
    expect(spreadSelectionWrites([10], colours)).toEqual([]);
  });

  it('a locked slot is skipped by a Spread', () => {
    setLocked([11], true);
    applySlotWrites(spreadSelectionWrites([10, 13], store().document.colours));
    expect(rgb(11)).toEqual([50, 50, 50]);
    expect(rgb(12)).not.toEqual([100, 100, 100]);
  });
});

describe('clipboard and paste', () => {
  it('copies RGB, attributes and texture reference in slot order', () => {
    seed((document) => {
      document.colours.slots[20]!.rgb = [1, 2, 3];
      document.colours.slots[20]!.attributes.roughness = 9;
      document.textures = [
        { slot: 20, name: 'a.jpg', blobId: null, width: 4, height: 4, deformation: 100 },
      ];
    });
    const clip = clipboardFromDocument(store().document, [21, 20]);
    expect(clip.map((entry) => entry.slot)).toEqual([20, 21]);
    expect(clip[0]!.rgb).toEqual([1, 2, 3]);
    expect(clip[0]!.attributes.roughness).toBe(9);
    expect(clip[0]!.texture?.name).toBe('a.jpg');
    expect(clip[1]!.texture).toBeNull();
  });

  it('copySlots fills the shared clipboard state', () => {
    const copied = copySlots([10, 11]);
    expect(copied).toHaveLength(2);
    expect(useMaterialUi.getState().clipboard).toEqual(copied);
  });

  it('one entry fills every target, N entries fill in order, N onto one runs upward', () => {
    const clip = clipboardFromDocument(store().document, [10, 11, 12]);
    const none = new Set<number>();
    expect(pastePlan([clip[0]!], [20, 22], none).map((p) => p.slot)).toEqual([20, 22]);
    expect(pastePlan(clip, [30, 40], none).map((p) => [p.slot, p.source.slot])).toEqual([
      [30, 10],
      [40, 11],
    ]);
    expect(pastePlan(clip, [50], none).map((p) => p.slot)).toEqual([50, 51, 52]);
    expect(pastePlan(clip, [50], new Set([51])).map((p) => p.slot)).toEqual([50, 52]);
    expect(pastePlan(clip, [255], none).map((p) => p.slot)).toEqual([255]);
  });

  it('pastes colour only by default (attributes stay), skips locked slots, one step', () => {
    setLocked([21], true);
    const clip = clipboardFromDocument(store().document, [13]);
    const attrsBefore = { ...store().document.colours.slots[20]!.attributes };
    const before = store().past.length;
    const written = pasteSlots(clip, [20, 21], { colour: true, attributes: false, texture: false });
    expect(written).toEqual([20]);
    expect(rgb(20)).toEqual([200, 100, 50]);
    expect(rgb(21)).not.toEqual([200, 100, 50]);
    expect(store().document.colours.slots[20]!.attributes).toEqual(attrsBefore);
    expect(store().past.length).toBe(before + 1);
  });

  it('pastes attributes and texture when asked', () => {
    seed((document) => {
      document.colours.slots[10]!.attributes.phong_intensity = 123;
      document.textures = [
        { slot: 10, name: 'g.jpg', blobId: null, width: 8, height: 8, deformation: 120 },
      ];
    });
    const clip = clipboardFromDocument(store().document, [10]);
    pasteSlots(clip, [0x2b], { colour: false, attributes: true, texture: true });
    expect(store().document.colours.slots[0x2b]!.attributes.phong_intensity).toBe(123);
    const ref = store().document.textures.find((t) => t.slot === 0x2b);
    expect(ref?.name).toBe('g.jpg');
    expect(ref?.deformation).toBe(120);
  });

  it('survives a trip through the system clipboard text', () => {
    const clip = clipboardFromDocument(store().document, [10, 13]);
    expect(clipboardFromText(clipboardToText(clip))).toEqual(clip);
    expect(clipboardFromText('{"x":1}')).toBeNull();
    expect(clipboardFromText('nonsense')).toBeNull();
  });
});

describe('names, groups, locks and palettes', () => {
  it('stores them in `materials` as single steps and removes cleared names', () => {
    renameSlot(12, '  Moss  ');
    expect(store().document.materials?.names).toEqual({ '12': 'Moss' });
    renameSlot(12, '');
    expect(store().document.materials?.names).toEqual({});
    setLocked([5, 3], true);
    setLocked([5], false);
    expect(store().document.materials?.locked).toEqual([3]);
    const id = createGroup('Ground', [12, 10]);
    expect(store().document.materials?.groups).toEqual([{ id, name: 'Ground', slots: [10, 12] }]);
    deleteGroup(id);
    expect(store().document.materials?.groups).toEqual([]);
    savePalette('Mine', [[1, 2, 3]]);
    expect(store().document.materials?.palettes?.[0]).toMatchObject({ name: 'Mine' });
  });

  it('metadata edits are area `editor`: the colours revision does not move', () => {
    const before = store().revisions.colours;
    renameSlot(12, 'Moss');
    setLocked([12], true);
    expect(store().revisions.colours).toBe(before);
    expect(store().revisions.editor).toBeGreaterThan(0);
    setSlotColour(12, [9, 9, 9]);
    expect(store().revisions.colours).toBe(before + 1);
  });

  it('display names prefer the user name over the catalogue', () => {
    const catalogue = new Map([[12, 'tree1']]);
    expect(slotDisplayName(12, undefined, catalogue)).toBe('tree1');
    expect(slotDisplayName(12, { names: { '12': 'Moss' } }, catalogue)).toBe('Moss');
    expect(slotDisplayName(99, undefined, catalogue)).toBe('slot 99');
  });
});
