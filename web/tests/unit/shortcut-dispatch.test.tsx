/**
 * S2 — the App-installed shortcut dispatcher. The pure registry rules live in
 * shortcuts.test.ts; this drives the real `App` wiring: Ctrl+Z / Ctrl+Shift+Z
 * undo and redo the scene history, Alt+X closes the session once (not on key
 * repeat), and a focused field keeps its own keys.
 */
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '@/app/App';
import { MemoryBlobStore, setSceneBlobStore } from '@/io/blobStore';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';

import { renderWithTheme } from './helpers';

vi.mock('@/app/useKernel', () => ({
  useKernel: () => ({ status: 'ready', version: 'test', error: null }),
}));

vi.mock('@/app/testMode', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, markTestBridgeReady: vi.fn(), isTestMode: () => false };
});

vi.mock('@/app/layout/Viewport', () => ({
  Viewport: () => <canvas data-testid="viewport" tabIndex={0} />,
}));

vi.mock('@/app/layout/TopoMap', () => ({
  TopoMap: () => <div data-testid="topo-map" />,
}));

vi.mock('@/io/autosave', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    installAutosave: vi.fn(() => () => undefined),
    loadAutosave: vi.fn(() => Promise.resolve(null)),
    loadRestorePromptDisabled: vi.fn(() => Promise.resolve(false)),
    clearAutosave: vi.fn(() => Promise.resolve()),
  };
});

function focal(): number {
  return useSceneStore.getState().document.settings.focal_length;
}

beforeEach(() => {
  useSceneStore.getState().replaceDocument(createDefaultDocument(), 'tahoe.vscape');
  setSceneBlobStore(new MemoryBlobStore());
});

afterEach(() => {
  setSceneBlobStore(null);
  useSceneStore.getState().replaceDocument(createDefaultDocument());
});

describe('App shortcut dispatch (S2)', { timeout: 20000 }, () => {
  it('undoes and redoes the scene history from the body', async () => {
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });
    const original = focal();

    useSceneStore.getState().update((draft) => {
      draft.settings.focal_length = 99;
    });
    expect(focal()).toBe(99);

    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    expect(focal()).toBe(original);

    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true, shiftKey: true });
    expect(focal()).toBe(99);

    // Ctrl+Y is the second redo spelling.
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    fireEvent.keyDown(document.body, { key: 'y', ctrlKey: true });
    expect(focal()).toBe(99);
  });

  it('does not undo while a field has the focus', async () => {
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });
    const original = focal();

    useSceneStore.getState().update((draft) => {
      draft.settings.focal_length = 99;
    });
    const field = screen.getAllByRole('spinbutton')[0]!;
    field.focus();
    fireEvent.keyDown(field, { key: 'z', ctrlKey: true });

    expect(focal()).toBe(99);
    // The history is intact, so the same key from the body still undoes.
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    expect(focal()).toBe(original);
  });

  it('closes the session on Alt+X, once, and ignores key repeat', async () => {
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });

    // A repeat must not open a second exit path while the first is handled.
    fireEvent.keyDown(document.body, { key: 'x', altKey: true, repeat: true });
    expect(screen.queryByText('Session closed')).toBeNull();

    fireEvent.keyDown(document.body, { key: 'x', altKey: true });
    await waitFor(() => expect(screen.getByText('Session closed')).toBeInTheDocument());

    // Alt+X again while closed is a no-op (the exit action is disabled).
    fireEvent.keyDown(document.body, { key: 'x', altKey: true });
    expect(screen.getAllByText('Session closed')).toHaveLength(1);
  });

  it('does not undo without an undo step', async () => {
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });
    expect(useSceneStore.getState().past).toHaveLength(0);
    const event = new KeyboardEvent('keydown', {
      key: 'z',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(event);
    // The enabled predicate vetoes the shortcut, so the browser default is left
    // alone as well.
    expect(event.defaultPrevented).toBe(false);
  });
});
