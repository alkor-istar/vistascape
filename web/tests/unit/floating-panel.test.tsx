import { fireEvent, screen } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clampFloat,
  Dialog,
  dockForDrop,
  FloatingPanel,
  readPanelLayout,
  writePanelLayout,
} from '@/app/ui';
import { layerCount } from '@/app/ui/layers';

import { renderWithTheme } from './helpers';

beforeEach(() => {
  globalThis.localStorage.clear();
});

describe('panel layout helpers', () => {
  it('docks to the nearest edge within the snap distance, else floats', () => {
    expect(dockForDrop(300, 5, 600, 400)).toBe('top');
    expect(dockForDrop(300, 395, 600, 400)).toBe('bottom');
    expect(dockForDrop(10, 200, 600, 400)).toBe('left');
    expect(dockForDrop(590, 200, 600, 400)).toBe('right');
    expect(dockForDrop(300, 200, 600, 400)).toBe('float');
    // A corner goes to the nearer edge; an exact tie prefers top.
    expect(dockForDrop(4, 20, 600, 400)).toBe('left');
    expect(dockForDrop(10, 10, 600, 400)).toBe('top');
  });

  it('keeps a free panel inside its container', () => {
    expect(clampFloat(-10, -10, 100, 50, 600, 400)).toEqual({ x: 0, y: 0 });
    expect(clampFloat(580, 390, 100, 50, 600, 400)).toEqual({ x: 500, y: 350 });
    expect(clampFloat(30, 40, 100, 50, 50, 20)).toEqual({ x: 0, y: 0 });
  });

  it('round-trips a layout and ignores malformed storage', () => {
    const fallback = { dock: 'float', x: 1, y: 2 } as const;
    expect(readPanelLayout('m', fallback)).toBe(fallback);
    writePanelLayout('m', { dock: 'left', x: 30, y: 40 });
    expect(readPanelLayout('m', fallback)).toEqual({ dock: 'left', x: 30, y: 40 });
    globalThis.localStorage.setItem('vistascape.panel.m', '{"dock":"sideways"}');
    expect(readPanelLayout('m', fallback)).toBe(fallback);
    globalThis.localStorage.setItem('vistascape.panel.m', 'not json');
    expect(readPanelLayout('m', fallback)).toBe(fallback);
    globalThis.localStorage.setItem('vistascape.panel.m', '{"dock":"top","x":"a"}');
    expect(readPanelLayout('m', fallback)).toEqual({ dock: 'top', x: 1, y: 2 });
  });
});

describe('FloatingPanel', () => {
  it('renders nothing while closed and is not modal when open', () => {
    const { rerender } = renderWithTheme(
      <FloatingPanel id="t" open={false} title="Materials" onClose={() => undefined}>
        <span>body</span>
      </FloatingPanel>,
    );
    expect(screen.queryByText('body')).toBeNull();
    expect(layerCount()).toBe(0);
    rerender(
      <FloatingPanel id="t" open title="Materials" onClose={() => undefined}>
        <span>body</span>
      </FloatingPanel>,
    );
    const panel = screen.getByRole('dialog', { name: 'Materials' });
    expect(panel).toHaveAttribute('aria-modal', 'false');
    // No overlay: nothing blocks the preview behind it.
    expect(screen.queryByTestId('dialog-overlay')).toBeNull();
    expect(layerCount()).toBe(1);
  });

  it('starts at its default dock and remembers a dock chosen from the header', () => {
    renderWithTheme(
      <FloatingPanel id="dock" open title="P" onClose={() => undefined} defaultDock="right">
        <span>body</span>
      </FloatingPanel>,
    );
    const panel = screen.getByRole('dialog');
    expect(panel).toHaveAttribute('data-dock', 'right');
    fireEvent.click(screen.getByLabelText('Dock to top edge'));
    expect(panel).toHaveAttribute('data-dock', 'top');
    expect(readPanelLayout('dock', { dock: 'float', x: 0, y: 0 }).dock).toBe('top');
    fireEvent.click(screen.getByLabelText('Float'));
    expect(panel).toHaveAttribute('data-dock', 'float');
  });

  it('restores the saved layout on mount', () => {
    writePanelLayout('saved', { dock: 'bottom', x: 0, y: 0 });
    renderWithTheme(
      <FloatingPanel id="saved" open title="P" onClose={() => undefined}>
        <span>body</span>
      </FloatingPanel>,
    );
    expect(screen.getByRole('dialog')).toHaveAttribute('data-dock', 'bottom');
  });

  it('drags to a new free position and docks when released at an edge', () => {
    renderWithTheme(
      <div data-testid="container" style={{ position: 'relative' }}>
        <FloatingPanel id="drag" open title="P" onClose={() => undefined}>
          <span>body</span>
        </FloatingPanel>
      </div>,
    );
    const panel = screen.getByRole('dialog');
    const header = screen.getByTestId('floating-panel-header');
    // jsdom has no layout: give the container and panel a geometry.
    Object.defineProperty(panel, 'offsetParent', {
      value: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }) },
    });
    Object.defineProperty(panel, 'offsetWidth', { value: 320 });
    Object.defineProperty(panel, 'offsetHeight', { value: 200 });
    panel.getBoundingClientRect = () => ({ left: 16, top: 16, width: 320, height: 200 }) as DOMRect;
    const down = (x: number, y: number) =>
      fireEvent.pointerDown(header, { pointerId: 1, button: 0, clientX: x, clientY: y });
    const move = (x: number, y: number) =>
      fireEvent.pointerMove(header, { pointerId: 1, clientX: x, clientY: y });
    const up = (x: number, y: number) =>
      fireEvent.pointerUp(header, { pointerId: 1, clientX: x, clientY: y });

    down(40, 24);
    move(240, 224);
    up(240, 224);
    expect(panel).toHaveAttribute('data-dock', 'float');
    expect(readPanelLayout('drag', { dock: 'float', x: -1, y: -1 })).toEqual({
      dock: 'float',
      x: 216,
      y: 216,
    });

    // Released within the snap distance of the left edge: docks there.
    down(240, 224);
    move(10, 300);
    up(10, 300);
    expect(panel).toHaveAttribute('data-dock', 'left');
    expect(readPanelLayout('drag', { dock: 'float', x: 0, y: 0 }).dock).toBe('left');
  });

  it('a click on the title bar without movement keeps a docked panel docked', () => {
    writePanelLayout('click', { dock: 'left', x: 0, y: 0 });
    renderWithTheme(
      <FloatingPanel id="click" open title="P" onClose={() => undefined}>
        <span>body</span>
      </FloatingPanel>,
    );
    const header = screen.getByTestId('floating-panel-header');
    fireEvent.pointerDown(header, { pointerId: 1, button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerUp(header, { pointerId: 1, clientX: 100, clientY: 100 });
    expect(screen.getByRole('dialog')).toHaveAttribute('data-dock', 'left');
  });

  it('closes on Escape only when it is the top layer', () => {
    const onClose = vi.fn();
    const onDialogClose = vi.fn();
    function Harness() {
      const [dialog, setDialog] = useState(false);
      return (
        <>
          <FloatingPanel id="esc" open title="P" onClose={onClose}>
            <button onClick={() => setDialog(true)}>ask</button>
          </FloatingPanel>
          <Dialog
            open={dialog}
            title="Confirm"
            onClose={() => {
              onDialogClose();
              setDialog(false);
            }}
          >
            <span>sure?</span>
          </Dialog>
        </>
      );
    }
    renderWithTheme(<Harness />);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    onClose.mockClear();
    fireEvent.click(screen.getByText('ask'));
    fireEvent.keyDown(document, { key: 'Escape' });
    // The dialog opened over the panel takes the keypress; the panel stays.
    expect(onDialogClose).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    // With the dialog gone the panel is on top again.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('releases its layer on unmount', () => {
    const { unmount } = renderWithTheme(
      <FloatingPanel id="u" open title="P" onClose={() => undefined}>
        <span>body</span>
      </FloatingPanel>,
    );
    expect(layerCount()).toBe(1);
    unmount();
    expect(layerCount()).toBe(0);
  });
});
