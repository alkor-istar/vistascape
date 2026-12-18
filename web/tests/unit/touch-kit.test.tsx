import { act, createEvent, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { ThemeProvider } from 'styled-components';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { MenuItem } from '@/app/commands';
import { lightTheme } from '@/app/theme';
import {
  DensityProvider,
  Dialog,
  Field,
  Joystick,
  LayoutModeContext,
  MenuSheet,
  NumberField,
  Sheet,
  SideSheet,
  Tooltip,
  TouchToolbar,
} from '@/app/ui';
import { LONG_PRESS_MS } from '@/app/ui/Tooltip';
import { withDensity } from '@/app/ui/density';

function inTheme(ui: ReactElement, density?: 'compact' | 'touch') {
  return render(
    <ThemeProvider theme={lightTheme}>
      {density ? <DensityProvider density={density}>{ui}</DensityProvider> : ui}
    </ThemeProvider>,
  );
}

const px = (value: string): number => Number.parseFloat(value) || 0;

describe('density', () => {
  it('leaves the default theme compact and withDensity does not mutate it', () => {
    expect(lightTheme.density).toBe('compact');
    const touch = withDensity(lightTheme, 'touch');
    expect(touch.density).toBe('touch');
    expect(lightTheme.density).toBe('compact');
    expect(withDensity(lightTheme, 'compact')).toBe(lightTheme);
  });

  it('NumberField keeps the same sizes in touch as on desktop', () => {
    const { unmount } = inTheme(
      <NumberField value={5} onChange={() => undefined} onApply={() => undefined} />,
    );
    const compact = screen.getByRole('spinbutton').closest('[style*="nf-height"]') as HTMLElement;
    expect(compact.style.getPropertyValue('--nf-height')).toBe('26px');
    expect(compact.style.getPropertyValue('--nf-stepper-width')).toBe('18px');
    expect(compact.style.getPropertyValue('--nf-font-size')).toBe('16px');
    unmount();

    inTheme(
      <NumberField value={5} onChange={() => undefined} onApply={() => undefined} />,
      'touch',
    );
    const touch = screen.getByRole('spinbutton').closest('[style*="nf-height"]') as HTMLElement;
    expect(touch.style.getPropertyValue('--nf-height')).toBe('26px');
    expect(touch.style.getPropertyValue('--nf-stepper-width')).toBe('18px');
    expect(touch.style.getPropertyValue('--nf-font-size')).toBe('16px');
    expect(screen.getByRole('spinbutton')).toHaveAttribute('inputmode', 'decimal');
  });

  it('NumberField steppers still step in touch density', async () => {
    const onChange = vi.fn();
    inTheme(<NumberField value={5} onChange={onChange} ariaLabel="Amount" />, 'touch');
    await userEvent.click(screen.getByRole('button', { name: 'Amount: Increase' }));
    expect(onChange).toHaveBeenCalledWith(6);
  });

  it('Field uses 14 px labels, an 8 px gap and a 48 px row in touch', () => {
    const { unmount } = inTheme(
      <Field label="Haze">
        <input aria-label="x" />
      </Field>,
    );
    expect(getComputedStyle(screen.getByText('Haze')).fontSize).toBe('16px');
    expect(px(getComputedStyle(screen.getByTestId('field')).minHeight || '0') || 0).toBeLessThan(
      48,
    );
    unmount();
    inTheme(
      <Field label="Haze">
        <input aria-label="x" />
      </Field>,
      'touch',
    );
    expect(getComputedStyle(screen.getByText('Haze')).fontSize).toBe('14px');
    const row = getComputedStyle(screen.getByTestId('field'));
    expect(row.gap).toBe('8px');
    expect(px(row.minHeight)).toBeGreaterThanOrEqual(48);
  });
});

describe('Tooltip long press', () => {
  afterEach(() => vi.useRealTimers());

  it('shows after 500 ms of a touch press and not for a shorter one', () => {
    vi.useFakeTimers();
    inTheme(
      <Tooltip text="Help text">
        <button type="button">target</button>
      </Tooltip>,
    );
    const target = screen.getByText('target');
    fireEvent.pointerDown(target, { pointerType: 'touch', clientX: 5, clientY: 5 });
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS - 50));
    fireEvent.pointerUp(target, { pointerType: 'touch' });
    act(() => vi.advanceTimersByTime(200));
    expect(screen.queryByTestId('tooltip')).toBeNull();

    fireEvent.pointerDown(target, { pointerType: 'touch', clientX: 5, clientY: 5 });
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS + 10));
    expect(screen.getByTestId('tooltip')).toHaveTextContent('Help text');
  });

  it('is cancelled when the finger moves away', () => {
    vi.useFakeTimers();
    inTheme(
      <Tooltip text="Help text">
        <button type="button">target</button>
      </Tooltip>,
    );
    const target = screen.getByText('target');
    fireEvent.pointerDown(target, { pointerType: 'touch', clientX: 5, clientY: 5 });
    fireEvent.pointerMove(target, { pointerType: 'touch', clientX: 80, clientY: 5 });
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS + 100));
    expect(screen.queryByTestId('tooltip')).toBeNull();
  });

  it('ignores a long mouse press (mouse uses hover)', () => {
    vi.useFakeTimers();
    inTheme(
      <Tooltip text="Help text">
        <button type="button">target</button>
      </Tooltip>,
    );
    fireEvent.pointerDown(screen.getByText('target'), { pointerType: 'mouse' });
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS + 100));
    expect(screen.queryByTestId('tooltip')).toBeNull();
  });
});

describe('Dialog on phone', () => {
  const dialog = (mode: 'desktop' | 'phone') => (
    <LayoutModeContext.Provider value={mode}>
      <Dialog open title="T" onClose={() => undefined} width={400}>
        body
      </Dialog>
    </LayoutModeContext.Provider>
  );

  it('keeps the centred box by default', () => {
    inTheme(dialog('desktop'));
    const shell = screen.getByRole('dialog');
    expect(shell.style.width).toBe('400px');
    expect(getComputedStyle(shell).height).not.toBe('100%');
  });

  it('becomes a full-screen sheet in phone mode', () => {
    inTheme(dialog('phone'));
    const shell = screen.getByRole('dialog');
    expect(shell.style.width).toBe('');
    const style = getComputedStyle(shell);
    expect(style.width).toBe('100%');
    expect(style.height).toBe('100%');
  });
});

/** Fire a pointer event with an explicit `clientY` and `timeStamp` (ms). */
function at(
  target: Element,
  type: 'pointerDown' | 'pointerMove' | 'pointerUp',
  clientY: number,
  timeStamp: number,
  pointerId = 1,
): void {
  const event = createEvent[type](target, { pointerId, clientY });
  Object.defineProperty(event, 'timeStamp', { value: timeStamp });
  fireEvent(target, event);
}

describe('Sheet', () => {
  it('starts at its default snap and steps with the arrow keys', async () => {
    const onSnapChange = vi.fn();
    inTheme(
      <Sheet defaultSnap="peek" title="Camera" onSnapChange={onSnapChange} containerHeight={800}>
        content
      </Sheet>,
    );
    const sheet = screen.getByTestId('sheet');
    expect(sheet).toHaveAttribute('data-snap', 'peek');
    expect(sheet.style.height).toBe('72px');
    const handle = within(sheet).getByRole('button', { name: /Sheet height/ });
    handle.focus();
    await userEvent.keyboard('{ArrowUp}');
    expect(sheet).toHaveAttribute('data-snap', 'half');
    expect(sheet.style.height).toBe('400px');
    await userEvent.keyboard('{ArrowUp}{ArrowUp}');
    expect(sheet).toHaveAttribute('data-snap', 'full');
    await userEvent.keyboard('{ArrowDown}');
    expect(sheet).toHaveAttribute('data-snap', 'half');
    expect(onSnapChange.mock.calls.map((c) => c[0])).toEqual(['half', 'full', 'half']);
  });

  it('tapping the handle cycles peek, half, full, peek', async () => {
    inTheme(
      <Sheet defaultSnap="peek" title="Camera" containerHeight={800}>
        content
      </Sheet>,
    );
    const handle = screen.getByRole('button', { name: /Sheet height/ });
    const snaps: (string | null)[] = [];
    for (let i = 0; i < 3; i += 1) {
      await userEvent.click(handle);
      snaps.push(screen.getByTestId('sheet').getAttribute('data-snap'));
    }
    expect(snaps).toEqual(['half', 'full', 'peek']);
  });

  it('follows a drag and settles on the nearest snap', () => {
    const onSnapChange = vi.fn();
    inTheme(
      <Sheet defaultSnap="peek" title="Camera" containerHeight={800} onSnapChange={onSnapChange}>
        content
      </Sheet>,
    );
    const header = screen.getByTestId('sheet-header');
    const sheet = screen.getByTestId('sheet');
    at(header, 'pointerDown', 700, 0);
    at(header, 'pointerMove', 400, 1000);
    // 72 px peek + 300 px of upward drag.
    expect(sheet.style.height).toBe('372px');
    expect(sheet).toHaveAttribute('data-dragging', 'true');
    at(header, 'pointerUp', 400, 1010);
    expect(sheet).toHaveAttribute('data-snap', 'half');
    expect(sheet).toHaveAttribute('data-dragging', 'false');
    expect(onSnapChange).toHaveBeenCalledWith('half');
  });

  it('closes on Escape and on a drag below the peek height when dismissible', async () => {
    const onClose = vi.fn();
    inTheme(
      <Sheet defaultSnap="peek" title="Camera" containerHeight={800} onClose={onClose}>
        content
      </Sheet>,
    );
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);

    const header = screen.getByTestId('sheet-header');
    at(header, 'pointerDown', 700, 0, 2);
    at(header, 'pointerMove', 790, 500, 2);
    at(header, 'pointerUp', 790, 510, 2);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('a persistent sheet ignores Escape and renders nothing when closed', async () => {
    const { rerender } = inTheme(
      <Sheet title="Camera" containerHeight={800}>
        content
      </Sheet>,
    );
    await userEvent.keyboard('{Escape}');
    expect(screen.getByTestId('sheet')).toBeInTheDocument();
    rerender(
      <ThemeProvider theme={lightTheme}>
        <Sheet open={false} title="Camera">
          content
        </Sheet>
      </ThemeProvider>,
    );
    expect(screen.queryByTestId('sheet')).toBeNull();
  });
});

describe('SideSheet', () => {
  it('resizes within 320-420 px by keyboard and by dragging the left edge', async () => {
    const onWidthChange = vi.fn();
    inTheme(<SideSheet title="Creation" onWidthChange={onWidthChange} />);
    const sheet = screen.getByTestId('side-sheet');
    const grip = screen.getByRole('separator', { name: 'Resize panel' });
    expect(sheet.style.width).toBe('360px');
    grip.focus();
    await userEvent.keyboard('{ArrowLeft}');
    expect(sheet.style.width).toBe('376px');
    for (let i = 0; i < 10; i += 1) await userEvent.keyboard('{ArrowLeft}');
    expect(sheet.style.width).toBe('420px');
    expect(grip).toHaveAttribute('aria-valuenow', '420');

    fireEvent.pointerDown(grip, { pointerId: 1, clientX: 500 });
    fireEvent.pointerMove(grip, { pointerId: 1, clientX: 900 });
    expect(sheet.style.width).toBe('320px');
    fireEvent.pointerUp(grip, { pointerId: 1, clientX: 900 });
    expect(onWidthChange).toHaveBeenLastCalledWith(320);
  });
});

describe('TouchToolbar', () => {
  it('renders 24 px icon buttons, marks the active tool and reports selection', async () => {
    const onSelect = vi.fn();
    inTheme(
      <TouchToolbar
        ariaLabel="Map tools"
        onSelect={onSelect}
        items={[
          { id: 'pan', label: 'Pan', icon: 'P', active: true },
          { id: 'brush', label: 'Brush', icon: 'B', active: false },
          { id: 'del', label: 'Delete', icon: 'D', disabled: true },
        ]}
      />,
    );
    const bar = screen.getByRole('toolbar', { name: 'Map tools' });
    const pan = within(bar).getByRole('button', { name: 'Pan' });
    expect(pan).toHaveAttribute('aria-pressed', 'true');
    expect(within(bar).getByRole('button', { name: 'Brush' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(px(getComputedStyle(pan).width)).toBeGreaterThanOrEqual(24);
    expect(px(getComputedStyle(pan).height)).toBeGreaterThanOrEqual(24);
    await userEvent.click(within(bar).getByRole('button', { name: 'Brush' }));
    expect(onSelect).toHaveBeenCalledWith('brush');
    expect(within(bar).getByRole('button', { name: 'Delete' })).toBeDisabled();
  });
});

describe('Joystick', () => {
  it('is a picture only: it takes no input and shows the knob where it is told', () => {
    inTheme(<Joystick knob={{ x: 20, y: -10 }} />);
    expect(screen.getByTestId('joystick-knob').style.transform).toBe('translate(20px, -10px)');
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('MenuSheet', () => {
  const items: readonly MenuItem[] = [
    { kind: 'item', label: 'New', action: 'new', accelerator: 'Ctrl+N' },
    { kind: 'separator' },
    {
      kind: 'item',
      label: 'Export',
      items: [
        { kind: 'item', label: 'Heightmap…', action: 'export-height' },
        { kind: 'item', label: 'Mesh', hint: 'Not supported in the browser.' },
        { kind: 'item', label: 'Busy', action: 'busy' },
      ],
    },
  ];

  function setup() {
    const onAction = vi.fn();
    const onClose = vi.fn();
    inTheme(
      <MenuSheet
        open
        title="File"
        items={items}
        disabledActions={{ busy: 'Render in progress.' }}
        onAction={onAction}
        onClose={onClose}
      />,
    );
    return { onAction, onClose };
  }

  it('lists top-level rows with submenus collapsed', () => {
    setup();
    expect(screen.getByRole('button', { name: /^New/ })).toBeInTheDocument();
    const export_ = screen.getByRole('button', { name: 'Export' });
    expect(export_).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Heightmap…')).toBeNull();
    expect(px(getComputedStyle(export_).minHeight)).toBeGreaterThanOrEqual(48);
  });

  it('expands and collapses a submenu on tap', async () => {
    setup();
    const export_ = screen.getByRole('button', { name: 'Export' });
    await userEvent.click(export_);
    expect(export_).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Heightmap…' })).toBeInTheDocument();
    await userEvent.click(export_);
    expect(screen.queryByText('Heightmap…')).toBeNull();
  });

  it('activates a leaf: closes, then calls onAction with its id', async () => {
    const { onAction, onClose } = setup();
    await userEvent.click(screen.getByRole('button', { name: 'Export' }));
    await userEvent.click(screen.getByRole('button', { name: 'Heightmap…' }));
    expect(onAction).toHaveBeenCalledWith('export-height', { shiftKey: false });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose.mock.invocationCallOrder[0]).toBeLessThan(onAction.mock.invocationCallOrder[0]!);
  });

  it('shows the reason of disabled leaves and does not fire them', async () => {
    const { onAction, onClose } = setup();
    await userEvent.click(screen.getByRole('button', { name: 'Export' }));
    const mesh = screen.getByRole('button', { name: /Mesh/ });
    expect(mesh).toBeDisabled();
    expect(screen.getByText('Not supported in the browser.')).toBeVisible();
    const busy = screen.getByRole('button', { name: /Busy/ });
    expect(busy).toBeDisabled();
    expect(screen.getByText('Render in progress.')).toBeVisible();
    await userEvent.click(mesh);
    await userEvent.click(busy);
    expect(onAction).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes on Escape', async () => {
    const { onClose } = setup();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
