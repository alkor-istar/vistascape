/**
 * Direct manipulation in the preview (usability plan U4): synthetic pointer
 * events on the canvas. Each drag is one undo entry, a placement mode keeps
 * priority, and the sun drag commits once on release.
 */
import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { Viewport } from '@/app/layout/Viewport';
import { getPreviewLightOverride } from '@/render/previewLight';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import { useUiStore } from '@/scene/uiState';
import { saveCurrentView } from '@/scene/views';

import { renderWithTheme } from './helpers';

function canvas(): HTMLCanvasElement {
  return screen.getByRole('img', { name: '3D preview' }) as HTMLCanvasElement;
}

function drag(
  element: Element,
  init: { button?: number; shiftKey?: boolean },
  moves: [number, number][],
) {
  const [x0, y0] = [100, 100];
  fireEvent.pointerDown(element, { pointerId: 1, clientX: x0, clientY: y0, ...init });
  for (const [x, y] of moves) {
    fireEvent.pointerMove(element, { pointerId: 1, clientX: x, clientY: y, ...init });
  }
  fireEvent.pointerUp(element, { pointerId: 1, ...init });
}

const history = () => useSceneStore.getState().past.length;
const settings = () => useSceneStore.getState().document.settings;

beforeEach(() => {
  // jsdom has no pointer capture.
  HTMLCanvasElement.prototype.setPointerCapture = () => undefined;
  HTMLCanvasElement.prototype.releasePointerCapture = () => undefined;
  HTMLCanvasElement.prototype.hasPointerCapture = () => false;
  act(() => {
    // A real view: the default document's camera sits on its target.
    const document = createDefaultDocument();
    document.settings.camera_position = [1000, 200, 600];
    document.settings.target_position = [1000, 1200, 300];
    useSceneStore.getState().replaceDocument(document);
    useUiStore.setState({ placement: 'none', viewportTool: 'orbit' });
  });
});

afterEach(() => {
  act(() => {
    useSceneStore.getState().replaceDocument(createDefaultDocument());
    useUiStore.setState({ placement: 'none', viewportTool: 'orbit' });
  });
});

describe('viewport gestures', () => {
  it('left-drag orbits: one undo step, the target stays', () => {
    renderWithTheme(<Viewport />);
    const target = [...settings().target_position];
    const camera = [...settings().camera_position];
    act(() =>
      drag(canvas(), {}, [
        [110, 105],
        [130, 120],
        [150, 140],
      ]),
    );
    expect(history()).toBe(1);
    expect(settings().target_position).toEqual(target);
    expect(settings().camera_position).not.toEqual(camera);
    act(() => useSceneStore.getState().undo());
    expect(settings().camera_position).toEqual(camera);
  });

  it('shift-drag pans camera and target together', () => {
    renderWithTheme(<Viewport />);
    const before = settings();
    const offset = before.camera_position.map((v, i) => v - before.target_position[i]!);
    act(() =>
      drag(canvas(), { shiftKey: true }, [
        [120, 110],
        [160, 130],
      ]),
    );
    expect(history()).toBe(1);
    const after = settings();
    expect(after.target_position).not.toEqual(before.target_position);
    after.camera_position.forEach((v, i) =>
      expect(v - after.target_position[i]!).toBeCloseTo(offset[i]!, 6),
    );
  });

  it('middle-drag also pans, as one step', () => {
    renderWithTheme(<Viewport />);
    act(() =>
      drag(canvas(), { button: 1 }, [
        [120, 110],
        [160, 130],
      ]),
    );
    expect(history()).toBe(1);
  });

  it('right-drag still looks, as one step, and keeps the camera', () => {
    renderWithTheme(<Viewport />);
    const camera = [...settings().camera_position];
    act(() =>
      drag(canvas(), { button: 2 }, [
        [120, 110],
        [160, 130],
      ]),
    );
    expect(history()).toBe(1);
    expect(settings().camera_position).toEqual(camera);
  });

  it('the Fly tool leaves a left drag idle', () => {
    useUiStore.setState({ viewportTool: 'fly' });
    renderWithTheme(<Viewport />);
    act(() =>
      drag(canvas(), {}, [
        [120, 110],
        [160, 130],
      ]),
    );
    expect(history()).toBe(0);
  });

  it('an armed placement mode wins: a click places the target and a drag does not orbit', () => {
    useUiStore.setState({ placement: 'target' });
    renderWithTheme(<Viewport />);
    const camera = [...settings().camera_position];
    act(() =>
      drag(canvas(), {}, [
        [120, 110],
        [160, 130],
      ]),
    );
    // One placement on pointer-down; the moves are not an orbit.
    expect(history()).toBe(1);
    expect(settings().camera_position).toEqual(camera);
  });

  it('the Sun tool previews through the override and commits once on release', () => {
    useUiStore.setState({ viewportTool: 'sun' });
    renderWithTheme(<Viewport />);
    const el = canvas();
    const before = { azimuth: settings().sun_azimuth, declination: settings().sun_declination };
    act(() => {
      fireEvent.pointerDown(el, { pointerId: 1, button: 0, clientX: 100, clientY: 100 });
      fireEvent.pointerMove(el, { pointerId: 1, clientX: 120, clientY: 90 });
    });
    // Mid-drag: the override moves the preview light, the document is untouched.
    expect(getPreviewLightOverride()).not.toBeNull();
    expect(history()).toBe(0);
    expect(settings().sun_azimuth).toBe(before.azimuth);
    act(() => {
      fireEvent.pointerMove(el, { pointerId: 1, clientX: 140, clientY: 80 });
      fireEvent.pointerUp(el, { pointerId: 1 });
    });
    expect(getPreviewLightOverride()).toBeNull();
    expect(history()).toBe(1);
    expect(settings().sun_declination).toBeGreaterThanOrEqual(0);
    expect(settings().sun_declination).toBeLessThanOrEqual(90);
  });

  it('the tool strip switches tools and saves a view', () => {
    renderWithTheme(<Viewport />);
    act(() => screen.getByRole('button', { name: 'Sun' }).click());
    expect(useUiStore.getState().viewportTool).toBe('sun');
    act(() => screen.getByRole('button', { name: 'Save view' }).click());
    expect(useSceneStore.getState().document.views).toHaveLength(1);
  });

  it('Ctrl+Shift+1 recalls the first saved view', () => {
    renderWithTheme(<Viewport />);
    // The viewport only acts while its canvas is connected, which render() ensures.
    const saved = saveCurrentView('Home');
    act(() => {
      useSceneStore.getState().update((draft) => {
        draft.settings.camera_position = [5, 5, 500];
      });
    });
    act(() => {
      fireEvent.keyDown(globalThis as unknown as Window, {
        key: '!',
        code: 'Digit1',
        ctrlKey: true,
        shiftKey: true,
      });
    });
    expect(settings().camera_position).toEqual(saved.camera_position);
  });

  it('F frames nothing without a terrain but never throws', () => {
    renderWithTheme(<Viewport />);
    expect(() =>
      act(() => void fireEvent.keyDown(globalThis as unknown as Window, { key: 'f' })),
    ).not.toThrow();
  });
});
