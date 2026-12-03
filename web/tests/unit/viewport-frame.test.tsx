/**
 * The preview letterbox: the canvas is sized to the largest rectangle with
 * the image size's aspect ratio that fits the viewport wrap, so the preview
 * shows exactly the frame the final render produces (the renderer's square
 * frustum makes the aspect the only difference between preview and final —
 * see `app/layout/viewportFrame.ts`).
 */
import { act, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { Viewport } from '@/app/layout/Viewport';
import { letterboxedFrame } from '@/app/layout/viewportFrame';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';

import { renderWithTheme } from './helpers';

describe('letterboxedFrame', () => {
  it('fits the whole wrap when the aspects match', () => {
    expect(letterboxedFrame(1000, 500, 2000, 1000)).toEqual({ width: 1000, height: 500 });
  });

  it('fits the height when the image is taller than the wrap', () => {
    // 640×480 (4:3) in a 1000×500 (2:1) wrap: 500·4/3 = 666.67 → 667.
    expect(letterboxedFrame(1000, 500, 640, 480)).toEqual({ width: 667, height: 500 });
  });

  it('fits the width when the image is wider than the wrap', () => {
    expect(letterboxedFrame(1000, 500, 2048, 512)).toEqual({ width: 1000, height: 250 });
  });

  it('returns a zero rect for a zero-sized wrap', () => {
    expect(letterboxedFrame(0, 500, 640, 480)).toEqual({ width: 0, height: 0 });
    expect(letterboxedFrame(1000, 0, 640, 480)).toEqual({ width: 0, height: 0 });
  });

  it('clamps the fitted side to 1 px at an extreme aspect', () => {
    expect(letterboxedFrame(1000, 10, 8192, 1)).toEqual({ width: 1000, height: 1 });
  });
});

describe('Viewport letterbox', () => {
  afterEach(() => {
    act(() => {
      useSceneStore.getState().replaceDocument(createDefaultDocument());
    });
  });

  /** Render the viewport and mock its wrap to `wrapWidth`×`wrapHeight` CSS px. */
  function renderViewport(wrapWidth: number, wrapHeight: number) {
    renderWithTheme(<Viewport />);
    const wrap = screen.getByTestId('viewport');
    wrap.getBoundingClientRect = () =>
      ({
        width: wrapWidth,
        height: wrapHeight,
        top: 0,
        left: 0,
        right: wrapWidth,
        bottom: wrapHeight,
      }) as DOMRect;
    // Re-measure with the mocked rect (the mount-time measure saw 0×0 in jsdom).
    act(() => {
      globalThis.dispatchEvent(new Event('resize'));
    });
    return wrap;
  }

  function setImageSize(width: number, height: number): void {
    act(() => {
      useSceneStore.getState().update((draft) => {
        draft.settings.image_size = [width, height];
      });
    });
  }

  it('sizes the canvas to the image aspect fitted into the wrap', () => {
    renderViewport(1000, 500);
    setImageSize(640, 480);
    const canvas = screen.getByRole('img', { name: '3D preview' });
    expect(canvas).toHaveStyle({ width: '667px', height: '500px' });
  });

  it('fits the width for an image size wider than the wrap', () => {
    renderViewport(1000, 500);
    setImageSize(2048, 512);
    const canvas = screen.getByRole('img', { name: '3D preview' });
    expect(canvas).toHaveStyle({ width: '1000px', height: '250px' });
  });

  it('fills the wrap when the image aspect already matches', () => {
    renderViewport(1000, 500);
    setImageSize(2000, 1000);
    const canvas = screen.getByRole('img', { name: '3D preview' });
    expect(canvas).toHaveStyle({ width: '1000px', height: '500px' });
  });
});
