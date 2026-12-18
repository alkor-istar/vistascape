/**
 * S2 — the toast store and the Toaster. Errors persist until dismissed (the
 * status bar keeps the same text, so nothing is lost); info/success fade after
 * their duration; the stack is capped; every toast is a polite live region with
 * a labelled dismiss button.
 */
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Toaster, TOAST_DURATION_MS } from '@/app/ui';
import { MAX_TOASTS, clearToasts, pushToast, useToastStore } from '@/app/ui/toasts';

import { renderWithTheme } from './helpers';

beforeEach(() => {
  clearToasts();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the toast store', () => {
  it('pushes, dismisses and clears', () => {
    const info = pushToast({ tone: 'info', message: 'Rendered 640 × 480' });
    const error = pushToast({ tone: 'error', message: 'Save failed', detail: 'disk full' });
    expect(useToastStore.getState().toasts).toEqual([
      { id: info, tone: 'info', message: 'Rendered 640 × 480' },
      { id: error, tone: 'error', message: 'Save failed', detail: 'disk full' },
    ]);

    act(() => useToastStore.getState().dismiss(info));
    expect(useToastStore.getState().toasts).toHaveLength(1);
    act(() => useToastStore.getState().clear());
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('keeps the newest notifications and drops the oldest', () => {
    for (let index = 0; index < MAX_TOASTS + 2; index += 1) {
      pushToast({ tone: 'info', message: `notification ${index}` });
    }
    const messages = useToastStore.getState().toasts.map((toast) => toast.message);
    expect(messages).toHaveLength(MAX_TOASTS);
    expect(messages).toEqual([
      'notification 2',
      'notification 3',
      'notification 4',
      'notification 5',
    ]);
  });
});

describe('Toaster', () => {
  it('renders nothing without notifications', () => {
    renderWithTheme(<Toaster />);
    expect(screen.queryByTestId('toaster')).toBeNull();
  });

  it('announces a toast and dismisses it from its button', async () => {
    renderWithTheme(<Toaster />);
    act(() => {
      pushToast({
        tone: 'error',
        message: 'Render failed',
        detail: 'the 3D view is not available',
      });
    });

    const toast = screen.getByRole('status');
    expect(toast).toHaveTextContent('Render failed');
    expect(toast).toHaveTextContent('the 3D view is not available');
    expect(toast).toHaveAttribute('data-tone', 'error');

    await userEvent.click(
      screen.getByRole('button', { name: /Dismiss notification: Render failed/ }),
    );
    expect(screen.queryByTestId('toaster')).toBeNull();
  });

  it('auto-dismisses info and success, but keeps errors', () => {
    vi.useFakeTimers();
    renderWithTheme(<Toaster />);
    act(() => {
      pushToast({ tone: 'info', message: 'Render cancelled' });
      pushToast({ tone: 'success', message: 'Saved render.png' });
      pushToast({ tone: 'error', message: 'Save failed', detail: 'disk full' });
    });
    expect(screen.getAllByTestId('toast')).toHaveLength(3);

    act(() => {
      vi.advanceTimersByTime(
        Math.max(
          TOAST_DURATION_MS.info ?? 0,
          TOAST_DURATION_MS.success ?? 0,
          TOAST_DURATION_MS.error ?? 0,
        ) + 1,
      );
    });

    const remaining = screen.getAllByTestId('toast');
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toHaveTextContent('Save failed');
    expect(TOAST_DURATION_MS.error).toBeNull();
  });
});

describe('a toast with an action', () => {
  it('runs the action, dismisses the toast and does not fade while sticky', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const onClick = vi.fn();
    renderWithTheme(<Toaster />);
    act(() => {
      pushToast({
        tone: 'info',
        sticky: true,
        message: 'New version',
        action: { label: 'Reload', onClick },
      });
    });
    act(() => {
      vi.advanceTimersByTime(TOAST_DURATION_MS.info! * 2);
    });
    const button = screen.getByTestId('toast-action');
    expect(button).toHaveTextContent('Reload');
    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });
});
