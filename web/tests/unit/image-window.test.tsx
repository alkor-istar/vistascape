/**
 * The Image window (M8 step 6): it shows the last frame and its buttons call
 * back (App owns the saving, copying and closing).
 */
import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ImageWindow } from '@/app/ImageWindow';
import { renderWithTheme } from './helpers';

const image = { width: 4, height: 2, dataUrl: 'data:image/png;base64,AAAA' };
/** A render bigger than the window, for the 1:1 pan tests. */
const large = { width: 1600, height: 1200, dataUrl: 'data:image/png;base64,AAAA' };

/** Give a scroller the layout metrics jsdom never computes. */
function frameMetrics(element: HTMLElement): HTMLElement {
  Object.defineProperties(element, {
    scrollWidth: { configurable: true, value: 1600 },
    scrollHeight: { configurable: true, value: 1200 },
    clientWidth: { configurable: true, value: 400 },
    clientHeight: { configurable: true, value: 300 },
  });
  return element;
}

function renderWindow(overrides: Partial<Parameters<typeof ImageWindow>[0]> = {}) {
  const props = {
    open: true,
    image,
    status: null,
    onClose: vi.fn(),
    onSavePng: vi.fn(),
    onSaveJpeg: vi.fn(),
    onSaveBmp: vi.fn(),
    onSaveTarga: vi.fn(),
    onCopy: vi.fn(),
    ...overrides,
  };
  renderWithTheme(<ImageWindow {...props} />);
  return props;
}

describe('image window', () => {
  it('shows the frame with its size', () => {
    renderWindow();
    expect(screen.getByTestId('image-window')).toBeInTheDocument();
    const picture = screen.getByTestId('image-window-image');
    expect(picture).toHaveAttribute('src', image.dataUrl);
    expect(picture).toHaveAttribute('alt', 'Image 4 by 2');
    expect(screen.getByText(/4 × 2/)).toBeInTheDocument();
  });

  it('renders nothing while closed', () => {
    renderWindow({ open: false });
    expect(screen.queryByTestId('image-window')).toBeNull();
  });

  it('wires Save PNG, Save JPEG, Save BMP, Save Targa, Copy and Close', () => {
    const props = renderWindow();
    fireEvent.click(screen.getByRole('button', { name: 'Save PNG' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save JPEG' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save BMP' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Targa' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(props.onSavePng).toHaveBeenCalledTimes(1);
    expect(props.onSaveJpeg).toHaveBeenCalledTimes(1);
    expect(props.onSaveBmp).toHaveBeenCalledTimes(1);
    expect(props.onSaveTarga).toHaveBeenCalledTimes(1);
    expect(props.onCopy).toHaveBeenCalledTimes(1);
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('disables the image actions before anything is rendered', () => {
    renderWindow({ image: null });
    expect(screen.getByText(/No image yet/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save PNG' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Copy' })).toBeDisabled();
  });

  it('closes on Escape', () => {
    const props = renderWindow();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(props.onClose).toHaveBeenCalled();
  });

  it('starts fitted and toggles 1:1 to natural dimensions and back', () => {
    renderWindow({ image: large });
    const frame = screen.getByTestId('image-window-frame');
    const picture = screen.getByTestId('image-window-image');
    expect(frame).toHaveAttribute('data-scale', 'fit');
    expect(picture).not.toHaveAttribute('width');
    expect(screen.getByText(/Fit/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show at 1:1' }));
    expect(frame).toHaveAttribute('data-scale', '1:1');
    expect(picture).toHaveAttribute('width', '1600');
    expect(picture).toHaveAttribute('height', '1200');
    expect(screen.getByText(/1:1/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Fit to window' }));
    expect(frame).toHaveAttribute('data-scale', 'fit');
    expect(picture).not.toHaveAttribute('width');
  });

  it('toggles 1:1 with Keypad * but leaves Shift+8 to the browser', () => {
    renderWindow({ image: large });
    const frame = screen.getByTestId('image-window-frame');
    fireEvent.keyDown(document, { key: '*', shiftKey: true });
    expect(frame).toHaveAttribute('data-scale', 'fit');
    fireEvent.keyDown(document, { key: '*' });
    expect(frame).toHaveAttribute('data-scale', '1:1');
    fireEvent.keyDown(document, { key: '*' });
    expect(frame).toHaveAttribute('data-scale', 'fit');
  });

  it('jumps to the corners and the centre with the Pan keys and buttons', () => {
    renderWindow({ image: large });
    const frame = frameMetrics(screen.getByTestId('image-window-frame'));
    fireEvent.click(screen.getByRole('button', { name: 'Show at 1:1' }));

    fireEvent.keyDown(document, { key: 'End' });
    expect(frame.scrollLeft).toBe(1200);
    expect(frame.scrollTop).toBe(900);

    fireEvent.keyDown(document, { key: 'Home' });
    expect(frame.scrollLeft).toBe(1200);
    expect(frame.scrollTop).toBe(0);

    fireEvent.keyDown(document, { key: 'Insert' });
    expect(frame.scrollLeft).toBe(0);
    expect(frame.scrollTop).toBe(0);

    fireEvent.keyDown(document, { key: '/' });
    expect(frame.scrollLeft).toBe(600);
    expect(frame.scrollTop).toBe(450);

    fireEvent.click(screen.getByRole('button', { name: 'Pan bottom left' }));
    expect(frame.scrollLeft).toBe(0);
    expect(frame.scrollTop).toBe(900);
  });

  it('does not pan in fit mode', () => {
    renderWindow({ image: large });
    const frame = frameMetrics(screen.getByTestId('image-window-frame'));
    fireEvent.keyDown(document, { key: 'End' });
    expect(frame.scrollLeft).toBe(0);
    expect(frame.scrollTop).toBe(0);
    expect(screen.queryByRole('button', { name: 'Pan top left' })).toBeNull();
  });

  it('drags the 1:1 image and clamps at its edges', () => {
    renderWindow({ image: large });
    const frame = frameMetrics(screen.getByTestId('image-window-frame'));
    fireEvent.click(screen.getByRole('button', { name: 'Show at 1:1' }));

    fireEvent.pointerDown(frame, { pointerId: 1, clientX: 100, clientY: 100 });
    // Dragging up and left scrolls towards the bottom-right corner; a large
    // overshoot is clamped to the image's extent.
    fireEvent.pointerMove(frame, { pointerId: 1, clientX: -5000, clientY: -5000 });
    expect(frame.scrollLeft).toBe(1200);
    expect(frame.scrollTop).toBe(900);

    fireEvent.pointerUp(frame, { pointerId: 1 });
    fireEvent.pointerMove(frame, { pointerId: 1, clientX: 0, clientY: 0 });
    expect(frame.scrollLeft).toBe(1200);
  });
});
