import { fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { ColourPicker } from '@/app/ui';
import type { Rgb8 } from '@/scene/colourSpace';

import { renderWithTheme } from './helpers';

function Harness({
  start = [10, 20, 30],
  onEmit,
  recent,
}: {
  start?: Rgb8;
  onEmit?: (rgb: Rgb8) => void;
  recent?: Rgb8[];
}) {
  const [value, setValue] = useState<Rgb8>(start);
  return (
    <ColourPicker
      label="Test"
      value={value}
      recent={recent}
      onChange={(rgb) => {
        setValue(rgb);
        onEmit?.(rgb);
      }}
    />
  );
}

/** jsdom has no layout: give a surface a 100 x 100 box at the origin. */
function sized(element: HTMLElement): void {
  element.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100 }) as DOMRect;
  element.setPointerCapture = () => undefined;
  element.hasPointerCapture = () => true;
  element.releasePointerCapture = () => undefined;
}

describe('ColourPicker', () => {
  it('commits a typed hex colour once it is complete', async () => {
    const emit = vi.fn();
    const user = userEvent.setup();
    renderWithTheme(<Harness onEmit={emit} />);
    const hex = screen.getByRole('textbox', { name: 'Test hex' });
    await user.clear(hex);
    await user.type(hex, '#12345');
    expect(emit).not.toHaveBeenCalled();
    await user.type(hex, '6');
    expect(emit).toHaveBeenLastCalledWith([0x12, 0x34, 0x56]);
  });

  it('edits one channel from the R, G and B fields', async () => {
    const emit = vi.fn();
    const user = userEvent.setup();
    renderWithTheme(<Harness start={[10, 20, 30]} onEmit={emit} />);
    const green = screen.getByLabelText('Test G');
    await user.clear(green);
    await user.type(green, '99{Enter}');
    expect(emit).toHaveBeenLastCalledWith([10, 99, 30]);
  });

  it('picks saturation and value from the square and hue from the strip', () => {
    const emit = vi.fn();
    renderWithTheme(<Harness start={[255, 0, 0]} onEmit={emit} />);
    const square = screen.getByTestId('colour-square');
    sized(square);
    fireEvent.pointerDown(square, { clientX: 100, clientY: 0, button: 0, pointerId: 1 });
    expect(emit).toHaveBeenLastCalledWith([255, 0, 0]);
    fireEvent.pointerMove(square, { clientX: 0, clientY: 100, pointerId: 1 });
    expect(emit).toHaveBeenLastCalledWith([0, 0, 0]);
    fireEvent.pointerMove(square, { clientX: 0, clientY: 0, pointerId: 1 });
    expect(emit).toHaveBeenLastCalledWith([255, 255, 255]);

    const hue = screen.getByTestId('colour-hue');
    sized(hue);
    fireEvent.pointerDown(hue, { clientX: 0, clientY: 33.34, button: 0, pointerId: 2 });
    // Hue 120 at full saturation and value is green; the square's last drag
    // left saturation 0, so the strip keeps that and reads white again.
    expect(emit).toHaveBeenLastCalledWith([255, 255, 255]);
  });

  it('keeps the dragged hue while the colour is grey', () => {
    const emit = vi.fn();
    renderWithTheme(<Harness start={[255, 0, 0]} onEmit={emit} />);
    const hue = screen.getByTestId('colour-hue');
    sized(hue);
    fireEvent.pointerDown(hue, { clientX: 0, clientY: 66.67, button: 0, pointerId: 2 });
    // Hue 240, saturation 1, value 1.
    expect(emit).toHaveBeenLastCalledWith([0, 0, 255]);
    const square = screen.getByTestId('colour-square');
    sized(square);
    fireEvent.pointerDown(square, { clientX: 0, clientY: 50, button: 0, pointerId: 3 });
    // Zero saturation: grey. A later square drag still uses hue 240.
    fireEvent.pointerMove(square, { clientX: 100, clientY: 0, pointerId: 3 });
    expect(emit).toHaveBeenLastCalledWith([0, 0, 255]);
  });

  it('shows a gamut warning when OKLCH chroma is clipped, and clears it on another edit', () => {
    renderWithTheme(<Harness start={[128, 128, 128]} />);
    const chroma = screen.getByRole('slider', { name: 'Test chroma' });
    chroma.focus();
    fireEvent.keyDown(chroma, { key: 'End' });
    expect(screen.getByText(/outside sRGB/)).toBeInTheDocument();
    // Any other edit clears it.
    const square = screen.getByTestId('colour-square');
    sized(square);
    fireEvent.pointerDown(square, { clientX: 50, clientY: 50, button: 0, pointerId: 1 });
    expect(screen.queryByText(/outside sRGB/)).toBeNull();
  });

  it('offers recent colours as one-click swatches', async () => {
    const emit = vi.fn();
    const user = userEvent.setup();
    renderWithTheme(<Harness onEmit={emit} recent={[[1, 2, 3]]} />);
    await user.click(screen.getByRole('button', { name: 'Use #010203' }));
    expect(emit).toHaveBeenLastCalledWith([1, 2, 3]);
  });

  it('follows an external value change without emitting', async () => {
    const emit = vi.fn();
    function External() {
      const [value, setValue] = useState<Rgb8>([10, 20, 30]);
      return (
        <>
          <ColourPicker label="Test" value={value} onChange={emit} />
          <button type="button" onClick={() => setValue([255, 255, 255])}>
            Reset
          </button>
        </>
      );
    }
    renderWithTheme(<External />);
    expect(screen.getByRole('textbox', { name: 'Test hex' })).toHaveValue('#0a141e');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Reset' }));
    expect(screen.getByRole('textbox', { name: 'Test hex' })).toHaveValue('#ffffff');
    expect(emit).not.toHaveBeenCalled();
  });
});
