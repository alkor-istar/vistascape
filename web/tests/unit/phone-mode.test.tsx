/** A6: phone mode. The grid cap per tier and the downsample offer for an oversized loaded landscape. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { offerGridDownsample } from '@/app/gridCapOffer';
import { useToastStore, clearToasts } from '@/app/ui/toasts';
import { maxGridEdge } from '@/render/gpu/tier';
import { createDefaultDocument } from '@/scene/document';
import {
  allowedGridSizes,
  exceedsGridCap,
  largestGridSize,
  shrinkStepsFor,
  workingEdge,
} from '@/scene/gridCap';
import { useSceneStore } from '@/scene/store';
import { sizeOptionsFor } from '@/screens/CreationScreen';

afterEach(() => {
  useSceneStore.getState().replaceDocument(createDefaultDocument());
  clearToasts();
});

describe('grid cap', () => {
  it('maps each tier to the sizes it may offer', () => {
    expect(allowedGridSizes(maxGridEdge('low'))).toEqual(['small', 'large', 'huge']);
    expect(allowedGridSizes(maxGridEdge('mid'))).toEqual(['small', 'large', 'huge', 'mega']);
    expect(allowedGridSizes(maxGridEdge('high'))).toContain('ohmygod');
    expect(largestGridSize(maxGridEdge('low'))).toBe('huge');
    expect(allowedGridSizes(10)).toEqual(['small']);
  });

  it('caps the Creation size list; desktop (no cap) keeps all four', () => {
    expect(sizeOptionsFor(maxGridEdge('low')).map((option) => option.value)).toEqual([
      'small',
      'large',
      'huge',
    ]);
    expect(sizeOptionsFor(Number.POSITIVE_INFINITY).map((option) => option.value)).toEqual([
      'small',
      'large',
      'huge',
      'mega',
    ]);
  });

  it('counts the halvings that bring a grid under a cap', () => {
    expect(shrinkStepsFor(2048, 1024)).toBe(1);
    expect(shrinkStepsFor(4096, 1024)).toBe(2);
    expect(shrinkStepsFor(512, 1024)).toBe(0);
    expect(workingEdge({ width: 2050, height: 2050 })).toBe(2048);
    expect(exceedsGridCap({ width: 2050, height: 2050 }, 1024)).toBe(true);
    expect(exceedsGridCap({ width: 1026, height: 1026 }, 1024)).toBe(false);
    expect(exceedsGridCap({ width: 4098, height: 4098 }, Number.POSITIVE_INFINITY)).toBe(false);
  });
});

describe('downsample offer', () => {
  beforeEach(() => clearToasts());

  it('offers a sticky toast with a Downsample action only when over the cap', () => {
    expect(offerGridDownsample({ width: 1026, height: 1026 }, 1024)).toBe(false);
    expect(useToastStore.getState().toasts).toHaveLength(0);
    expect(offerGridDownsample({ width: 2050, height: 2050 }, 1024)).toBe(true);
    const [toast] = useToastStore.getState().toasts;
    expect(toast?.sticky).toBe(true);
    expect(toast?.message).toContain('2048');
    expect(toast?.action?.label).toBe('Downsample');
  });

  it('declining (dismissing) leaves the scene untouched', () => {
    const before = useSceneStore.getState().document.terrain.edits.length;
    offerGridDownsample({ width: 2050, height: 2050 }, 1024);
    const [toast] = useToastStore.getState().toasts;
    useToastStore.getState().dismiss(toast!.id);
    expect(useSceneStore.getState().document.terrain.edits.length).toBe(before);
  });
});
