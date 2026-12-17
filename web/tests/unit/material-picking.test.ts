// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { applySampledColour, handlePreviewPick, pickSlotFromPreview } from '@/app/materialPicking';
import { setActivePreview } from '@/render/activePreview';
import type { Preview } from '@/render/preview';
import { createDefaultDocument } from '@/scene/document';
import { resetMaterialUi, useMaterialUi } from '@/scene/materialUiState';
import { useSceneStore } from '@/scene/store';

const ui = () => useMaterialUi.getState();
const fakeCanvas = {} as HTMLCanvasElement;

function installPreview(slot: number | null): ReturnType<typeof vi.fn> {
  const pickSlotAt = vi.fn(() => slot);
  setActivePreview({ pickSlotAt } as unknown as Preview);
  return pickSlotAt;
}

beforeEach(() => {
  resetMaterialUi();
  useSceneStore.getState().replaceDocument(createDefaultDocument());
});
afterEach(() => {
  setActivePreview(null);
  resetMaterialUi();
});

describe('picking from the preview', () => {
  it('slot mode selects the slot under the click, opens the panel and disarms', () => {
    const pickSlotAt = installPreview(0x33);
    ui().setPickMode('slot');
    const consumed = handlePreviewPick('slot', { clientX: 10, clientY: 20 }, fakeCanvas);
    expect(consumed).toBe(true);
    expect(pickSlotAt).toHaveBeenCalledWith(10, 20);
    expect(ui().selection).toEqual([0x33]);
    expect(ui().open).toBe(true);
    expect(ui().pickMode).toBeNull();
    expect(ui().scrollTo?.slot).toBe(0x33);
  });

  it('an empty pick selects nothing', () => {
    installPreview(null);
    expect(pickSlotFromPreview(1, 1)).toBeNull();
    expect(ui().selection).toEqual([]);
  });

  it('an unarmed click is not consumed', () => {
    const pickSlotAt = installPreview(1);
    expect(handlePreviewPick(null, { clientX: 0, clientY: 0 }, fakeCanvas)).toBe(false);
    expect(pickSlotAt).not.toHaveBeenCalled();
  });

  it('a picked slot that is unassigned makes the list show unassigned slots', () => {
    installPreview(0x90);
    pickSlotFromPreview(0, 0);
    expect(ui().showUnassigned).toBe(true);
    expect(ui().selection).toEqual([0x90]);
  });

  it('an eyedropped colour goes to the primary selected slot with one undo step', () => {
    ui().setSelection([0x33, 0x34]);
    expect(applySampledColour([1, 2, 3])).toBe(true);
    expect([...useSceneStore.getState().document.colours.slots[0x33]!.rgb]).toEqual([1, 2, 3]);
    expect(ui().recentColours[0]).toEqual([1, 2, 3]);
    expect(useSceneStore.getState().past).toHaveLength(1);
  });

  it('an eyedropped colour with nothing selected changes nothing', () => {
    expect(applySampledColour([1, 2, 3])).toBe(false);
    expect(useSceneStore.getState().past).toHaveLength(0);
  });
});
