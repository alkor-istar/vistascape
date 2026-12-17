/**
 * The before/after compare view (usability plan U7): split maths, keyboard
 * control and pointer dragging.
 */
import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { CompareView } from '@/app/CompareView';
import { clampSplit, splitFromKey, splitFromPointer } from '@/app/compare';

import { renderWithTheme } from './helpers';

describe('split maths', () => {
  it('maps a pointer position to a clamped fraction', () => {
    const rect = { left: 100, width: 200 };
    expect(splitFromPointer(100, rect)).toBe(0);
    expect(splitFromPointer(200, rect)).toBe(0.5);
    expect(splitFromPointer(300, rect)).toBe(1);
    expect(splitFromPointer(50, rect)).toBe(0);
    expect(splitFromPointer(999, rect)).toBe(1);
    expect(splitFromPointer(150, { left: 0, width: 0 })).toBe(0.5);
  });

  it('steps with the arrow keys, bigger with Shift, and jumps with Home/End', () => {
    expect(splitFromKey(0.5, 'ArrowLeft')).toBeCloseTo(0.48);
    expect(splitFromKey(0.5, 'ArrowRight')).toBeCloseTo(0.52);
    expect(splitFromKey(0.5, 'ArrowRight', true)).toBeCloseTo(0.6);
    expect(splitFromKey(0.01, 'ArrowLeft')).toBe(0);
    expect(splitFromKey(0.99, 'ArrowRight')).toBe(1);
    expect(splitFromKey(0.4, 'Home')).toBe(0);
    expect(splitFromKey(0.4, 'End')).toBe(1);
    expect(splitFromKey(0.4, 'a')).toBeNull();
  });

  it('clamps and rejects non-finite values', () => {
    expect(clampSplit(-1)).toBe(0);
    expect(clampSplit(2)).toBe(1);
    expect(clampSplit(Number.NaN)).toBe(0.5);
  });
});

describe('CompareView', () => {
  const before = { url: 'before.png', label: 'Before' };
  const after = { url: 'after.png', label: 'After' };

  it('starts at the middle and moves with the keyboard', () => {
    renderWithTheme(<CompareView before={before} after={after} />);
    const handle = screen.getByRole('slider', { name: 'Compare split' });
    expect(handle.getAttribute('aria-valuenow')).toBe('50');
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    expect(handle.getAttribute('aria-valuenow')).toBe('52');
    fireEvent.keyDown(handle, { key: 'ArrowLeft', shiftKey: true });
    expect(handle.getAttribute('aria-valuenow')).toBe('42');
    fireEvent.keyDown(handle, { key: 'End' });
    expect(handle.getAttribute('aria-valuenow')).toBe('100');
    fireEvent.keyDown(handle, { key: 'Home' });
    expect(handle.getAttribute('aria-valuenow')).toBe('0');
  });

  it('follows a drag across the picture', () => {
    renderWithTheme(<CompareView before={before} after={after} />);
    const frame = screen.getByTestId('compare-view');
    frame.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 400, height: 200, right: 400, bottom: 200 }) as DOMRect;
    frame.setPointerCapture = () => undefined;
    const handle = screen.getByRole('slider', { name: 'Compare split' });
    fireEvent.pointerDown(frame, { pointerId: 1, clientX: 100 });
    expect(handle.getAttribute('aria-valuenow')).toBe('25');
    fireEvent.pointerMove(frame, { pointerId: 1, clientX: 300 });
    expect(handle.getAttribute('aria-valuenow')).toBe('75');
    fireEvent.pointerUp(frame, { pointerId: 1 });
    fireEvent.pointerMove(frame, { pointerId: 1, clientX: 10 });
    expect(handle.getAttribute('aria-valuenow')).toBe('75');
  });

  it('labels both sides', () => {
    renderWithTheme(<CompareView before={before} after={after} />);
    expect(screen.getByText('Before')).toBeTruthy();
    expect(screen.getByText('After')).toBeTruthy();
  });
});
