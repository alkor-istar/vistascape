import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { backStackDepth, pushBackEntry, resetBackStack, useBackEntry } from '@/app/backStack';
import { normalizeHash } from '@/app/useHashRoute';

const pop = (): void => {
  globalThis.dispatchEvent(new PopStateEvent('popstate'));
};

beforeEach(() => {
  resetBackStack();
});

afterEach(() => {
  vi.restoreAllMocks();
  resetBackStack();
});

describe('back stack', () => {
  it('pushes one history entry per overlay and keeps the URL (hash routing)', () => {
    globalThis.location.hash = '#/gallery';
    const push = vi.spyOn(globalThis.history, 'pushState');
    const release = pushBackEntry(() => undefined);
    expect(backStackDepth()).toBe(1);
    expect(push).toHaveBeenCalledTimes(1);
    // No URL argument: the hash is untouched and no hashchange can fire.
    expect(push.mock.calls[0]?.[2]).toBeUndefined();
    expect(normalizeHash(globalThis.location.hash)).toBe('/gallery');
    vi.spyOn(globalThis.history, 'go').mockImplementation(() => undefined);
    release();
    globalThis.location.hash = '';
  });

  it('closes the topmost overlay first, one per Back press', () => {
    const closed: string[] = [];
    pushBackEntry(() => closed.push('sheet'));
    pushBackEntry(() => closed.push('dialog'));
    pop();
    expect(closed).toEqual(['dialog']);
    expect(backStackDepth()).toBe(1);
    pop();
    expect(closed).toEqual(['dialog', 'sheet']);
    expect(backStackDepth()).toBe(0);
    // Nothing open: a Back press is not ours.
    pop();
    expect(closed).toHaveLength(2);
  });

  it('drops its history entry when the overlay closes by itself and ignores that popstate', () => {
    const go = vi.spyOn(globalThis.history, 'go').mockImplementation(() => undefined);
    const close = vi.fn();
    const release = pushBackEntry(close);
    release();
    expect(go).toHaveBeenCalledWith(-1);
    expect(backStackDepth()).toBe(0);
    // The browser reports the traversal we asked for: it must not close anything.
    pushBackEntry(close);
    pop();
    expect(close).not.toHaveBeenCalled();
    expect(backStackDepth()).toBe(1);
    // The next real Back press does.
    pop();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('releasing after Back already closed it does nothing', () => {
    const go = vi.spyOn(globalThis.history, 'go').mockImplementation(() => undefined);
    const release = pushBackEntry(() => undefined);
    pop();
    release();
    expect(go).not.toHaveBeenCalled();
  });

  it('useBackEntry holds an entry while active and Back runs the latest onClose', () => {
    vi.spyOn(globalThis.history, 'go').mockImplementation(() => undefined);
    const first = vi.fn();
    const second = vi.fn();
    function Probe({ active, onClose }: { active: boolean; onClose: () => void }) {
      useBackEntry(active, onClose);
      return null;
    }
    const { rerender, unmount } = render(<Probe active={false} onClose={first} />);
    expect(backStackDepth()).toBe(0);
    rerender(<Probe active onClose={first} />);
    expect(backStackDepth()).toBe(1);
    rerender(<Probe active onClose={second} />);
    expect(backStackDepth()).toBe(1);
    act(() => pop());
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    unmount();
  });
});

describe('back stack: close and open in one commit', () => {
  it('waits for our own traversal before pushing the next overlay', () => {
    vi.spyOn(globalThis.history, 'go').mockImplementation(() => undefined);
    const push = vi.spyOn(globalThis.history, 'pushState');
    const first = pushBackEntry(() => undefined);
    push.mockClear();
    first(); // starts a history.go(-1) whose popstate is still to come
    const second = pushBackEntry(() => undefined);
    expect(push).not.toHaveBeenCalled();
    expect(backStackDepth()).toBe(0);
    pop(); // the ignored traversal lands
    expect(push).toHaveBeenCalledTimes(1);
    expect(backStackDepth()).toBe(1);
    second();
  });

  it('a deferred entry released before it was pushed never pushes', () => {
    vi.spyOn(globalThis.history, 'go').mockImplementation(() => undefined);
    const first = pushBackEntry(() => undefined);
    first();
    const push = vi.spyOn(globalThis.history, 'pushState');
    const second = pushBackEntry(() => undefined);
    second();
    pop();
    expect(push).not.toHaveBeenCalled();
    expect(backStackDepth()).toBe(0);
  });
});
