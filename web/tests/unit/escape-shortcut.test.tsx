/**
 * The global Escape shortcut (review 2026-11-24): Escape stops a running
 * generation and final render from the body / canvas, but not when a field,
 * a dialog or a menu owns the key — NumberField reverts its draft on Escape,
 * Dialog closes, the menu closes. The render progress dialog still cancels
 * through its own Escape (its `onClose` is Cancel).
 */
import { fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App, escapeOwnedElsewhere } from '@/app/App';
import { cancelFinalRender } from '@/app/renderHook';
import { Dialog } from '@/app/ui';
import { MemoryBlobStore, setSceneBlobStore } from '@/io/blobStore';
import { createDefaultDocument } from '@/scene/document';
import { useSceneStore } from '@/scene/store';
import { cancelTerrainGeneration } from '@/scene/terrainRuntime';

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

vi.mock('@/scene/terrainRuntime', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, cancelTerrainGeneration: vi.fn() };
});

vi.mock('@/app/renderHook', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, cancelFinalRender: vi.fn() };
});

const cancelGeneration = vi.mocked(cancelTerrainGeneration);
const cancelRender = vi.mocked(cancelFinalRender);

function keyEscape(target: EventTarget, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

describe('escapeOwnedElsewhere', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('leaves the shortcut to the body, a canvas and a button', () => {
    const canvas = document.body.appendChild(document.createElement('canvas'));
    const button = document.body.appendChild(document.createElement('button'));
    for (const target of [document.body, canvas, button]) {
      let owned: boolean | null = null;
      target.addEventListener('keydown', (event) => (owned = escapeOwnedElsewhere(event)), {
        once: true,
      });
      keyEscape(target);
      expect(owned).toBe(false);
    }
  });

  it('defers to fields, handled events, dialogs and menus', () => {
    const input = document.body.appendChild(document.createElement('input'));
    const area = document.body.appendChild(document.createElement('textarea'));
    const editable = document.body.appendChild(document.createElement('div'));
    editable.contentEditable = 'true';
    // jsdom does not implement isContentEditable.
    Object.defineProperty(editable, 'isContentEditable', { value: true });
    const select = document.body.appendChild(document.createElement('select'));
    const check = (target: EventTarget, prevent = false) => {
      let owned: boolean | null = null;
      document.addEventListener('keydown', (event) => (owned = escapeOwnedElsewhere(event)), {
        once: true,
      });
      if (prevent)
        target.addEventListener('keydown', (event) => event.preventDefault(), { once: true });
      keyEscape(target);
      return owned;
    };
    expect(check(input)).toBe(true);
    expect(check(area)).toBe(true);
    expect(check(editable)).toBe(true);
    expect(check(select)).toBe(true);
    expect(check(document.body, true)).toBe(true);
    expect(check(document.body)).toBe(false);

    const menu = document.body.appendChild(document.createElement('ul'));
    menu.setAttribute('role', 'menu');
    expect(check(document.body)).toBe(true);
    menu.remove();

    const dialog = document.body.appendChild(document.createElement('div'));
    dialog.setAttribute('role', 'dialog');
    const inside = dialog.appendChild(document.createElement('button'));
    expect(check(inside)).toBe(true);
    expect(check(document.body)).toBe(true);
  });
});

describe('the App Escape shortcut', { timeout: 20000 }, () => {
  beforeEach(() => {
    useSceneStore.getState().replaceDocument(createDefaultDocument(), 'tahoe.vscape');
    setSceneBlobStore(new MemoryBlobStore());
    cancelGeneration.mockClear();
    cancelRender.mockClear();
  });

  afterEach(() => {
    setSceneBlobStore(null);
    useSceneStore.getState().replaceDocument(createDefaultDocument());
  });

  it('cancels from the body and the canvas', async () => {
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });
    keyEscape(document.body);
    expect(cancelGeneration).toHaveBeenCalledTimes(1);
    expect(cancelRender).toHaveBeenCalledTimes(1);
    keyEscape(screen.getByTestId('viewport'));
    expect(cancelGeneration).toHaveBeenCalledTimes(2);
    expect(cancelRender).toHaveBeenCalledTimes(2);
  });

  it('does not cancel while a number field reverts its draft', async () => {
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });
    const user = userEvent.setup();
    // Open a section with enabled fields (the worker is absent in unit tests,
    // so the Creation controls are disabled).
    await user.click(screen.getByRole('button', { name: 'Shading' }));
    const field = screen.getByRole('spinbutton', { name: 'Tree line' });
    await user.click(field);
    await user.keyboard('9{Escape}');
    expect(cancelGeneration).not.toHaveBeenCalled();
    expect(cancelRender).not.toHaveBeenCalled();
  });

  it('lets an open dialog take Escape', async () => {
    const onClose = vi.fn();
    renderWithTheme(
      <>
        <App />
        <Dialog open title="Probe" onClose={onClose}>
          body
        </Dialog>
      </>,
    );
    await screen.findByRole('toolbar', { name: 'Quick actions' });
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(cancelGeneration).not.toHaveBeenCalled();
    expect(cancelRender).not.toHaveBeenCalled();
  });
});
