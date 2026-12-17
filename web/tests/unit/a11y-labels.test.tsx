/**
 * S2 — the accessible-name audit.
 *
 * Enumerates every button, field (input/select/textarea/spinbutton/checkbox/
 * slider/combobox), tab, menu item and dialog in the app shell, every screen
 * and the app's dialogs, and fails on any control whose accessible name is
 * empty. React95's internal `type="hidden"` inputs are excluded: they are not
 * focusable and carry no user-facing name in any browser's accessibility tree.
 *
 * Real findings are fixed at the wrapper (`app/ui`), so screens keep using the
 * wrappers. `ALLOWED_UNNAMED` is for the genuinely decorative remainder; each
 * entry needs a reason, and an entry that stops matching fails the test so the
 * allowlist cannot rot.
 */
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from 'styled-components';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { App } from '@/app/App';
import { BinaryElevationDialog } from '@/app/BinaryElevationDialog';
import { HelpDialogs, type HelpDialogId } from '@/app/HelpDialogs';
import { ImageWindow } from '@/app/ImageWindow';
import { RenderProgressDialog } from '@/app/RenderProgress';
import { lightTheme } from '@/app/theme';
import { createDefaultDocument } from '@/scene/document';
import { resetMaterialUi, useMaterialUi } from '@/scene/materialUiState';
import { MaterialsPanel } from '@/screens/materials/MaterialEditor';
import { useSceneStore } from '@/scene/store';
import { screenDefinitions, type ScreenId } from '@/screens';

import { renderWithTheme } from './helpers';

vi.mock('@/app/useKernel', () => ({
  useKernel: () => ({ status: 'ready', version: 'test-kernel', error: null }),
}));

vi.mock('@/app/testMode', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, markTestBridgeReady: vi.fn(), isTestMode: () => false };
});

vi.mock('@/app/layout/Viewport', () => ({
  Viewport: () => <canvas data-testid="viewport" aria-label="3D preview" tabIndex={0} />,
}));

vi.mock('@/app/layout/TopoMap', () => ({
  TopoMap: () => <div data-testid="topo-map" data-panel-focus="topo" tabIndex={-1} />,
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

/**
 * Controls the audit requires a name for. Hidden inputs are excluded on
 * purpose: react95's Select/Slider render one for its own state, and the
 * accessibility tree never exposes it.
 */
const CONTROL_SELECTOR = [
  'button',
  'input:not([type="hidden"])',
  'select',
  'textarea',
  '[role="spinbutton"]',
  '[role="checkbox"]',
  '[role="slider"]',
  '[role="combobox"]',
  '[role="switch"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="dialog"]',
  '[role="alertdialog"]',
].join(', ');

/**
 * Decorative or framework controls that are intentionally unnamed. Every entry
 * has a reason; an entry that no longer matches a finding fails the test.
 */
const ALLOWED_UNNAMED: Readonly<Record<string, string>> = {};

/**
 * The accessible name, following the parts of accname the audit needs:
 * aria-labelledby → aria-label → native label → img alt → title → text content
 * for a widget role. Good enough to catch a control with no name at all; the
 * audit is a gate, not a browser conformance suite.
 */
function accessibleName(element: Element): string {
  const labelledBy = element.getAttribute('aria-labelledby');
  if (labelledBy) {
    const text = labelledBy
      .split(/\s+/)
      .map((id) => element.ownerDocument.getElementById(id)?.textContent ?? '')
      .join(' ')
      .trim();
    if (text) return text;
  }
  const ariaLabel = element.getAttribute('aria-label');
  if (ariaLabel?.trim()) return ariaLabel.trim();

  if (
    element instanceof HTMLInputElement ||
    element instanceof HTMLSelectElement ||
    element instanceof HTMLTextAreaElement
  ) {
    const labels = element.labels;
    if (labels?.length) {
      const text = Array.from(labels)
        .map((label) => label.textContent ?? '')
        .join(' ')
        .trim();
      if (text) return text;
    }
  }

  if (element instanceof HTMLImageElement && element.alt.trim()) return element.alt.trim();

  const title = element.getAttribute('title');
  if (title?.trim()) return title.trim();

  const role = element.getAttribute('role') ?? '';
  const textWidget =
    element.tagName === 'BUTTON' ||
    element.tagName === 'A' ||
    ['button', 'menuitem', 'tab', 'link', 'option'].includes(role);
  if (textWidget) return (element.textContent ?? '').trim();

  return '';
}

/** A stable signature for an unnamed control, for the allowlist/failure list. */
function signature(element: Element): string {
  const tag = element.tagName.toLowerCase();
  const role = element.getAttribute('role');
  const testId = element.getAttribute('data-testid');
  return `${tag}${role ? `[role="${role}"]` : ''}${testId ? `#${testId}` : ''}`;
}

/** Every unnamed control currently mounted, as `scope: tag[role]`. */
function unnamedControls(scope: string): string[] {
  return Array.from(document.querySelectorAll(CONTROL_SELECTOR))
    .filter((element) => !element.closest('[aria-hidden="true"]'))
    .filter((element) => accessibleName(element) === '')
    .map((element) => `${scope}: ${signature(element)}`);
}

function expectAudited(scope: string): void {
  const findings = unnamedControls(scope);
  const unexplained = findings.filter((finding) => {
    const key = finding.slice(scope.length + 2);
    return ALLOWED_UNNAMED[key] === undefined;
  });
  expect(unexplained, `controls without an accessible name in ${scope}`).toEqual([]);
}

afterEach(() => {
  cleanup();
  useSceneStore.getState().replaceDocument(createDefaultDocument());
});

describe('accessible names — screens', { timeout: 30000 }, () => {
  it('names every button, field and slider on every screen', () => {
    const ids = Object.keys(screenDefinitions) as ScreenId[];
    for (const id of ids) {
      useSceneStore.getState().replaceDocument(createDefaultDocument());
      const Active = screenDefinitions[id].component;
      render(
        <ThemeProvider theme={lightTheme}>
          <Active />
        </ThemeProvider>,
      );
      expectAudited(id);
      cleanup();
    }
  });
});

describe('accessible names — app shell and dialogs', { timeout: 30000 }, () => {
  it('names the shell, its menus and the Keyboard Shortcuts dialog', async () => {
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });
    expectAudited('app');

    // Open each menu once so its leaves are in the DOM, then close it with
    // Escape before the next (the menu bar owns Escape while a menu is open).
    const user = userEvent.setup();
    for (const label of ['Open', 'Save and export', 'Help']) {
      await user.click(screen.getByRole('button', { name: label }));
      await screen.findByRole('menu', { name: label });
      expectAudited(`menu ${label}`);
      if (label !== 'Help') await user.keyboard('{Escape}');
    }
    const help = await screen.findByRole('menu', { name: 'Help' });
    await user.click(within(help).getByRole('menuitem', { name: /Keyboard Shortcuts/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Keyboard Shortcuts')).toBeInTheDocument();
    expectAudited('shortcuts dialog');
  });

  it('names every Help dialog', () => {
    const ids: HelpDialogId[] = [
      'hints',
      'shortcuts',
      'about-vistascape',
      'about-landscape',
      'about-image',
    ];
    for (const id of ids) {
      renderWithTheme(<HelpDialogs id={id} onClose={() => undefined} image={null} />);
      expectAudited(`help ${id}`);
      cleanup();
    }
  });

  it('names the per-screen help button and its dialog', async () => {
    renderWithTheme(<App />);
    await screen.findByRole('toolbar', { name: 'Quick actions' });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Help for Creation' }));
    const dialog = await screen.findByRole('dialog', { name: 'Creation help' });
    expect(within(dialog).getByText(screenDefinitions.creation.description)).toBeInTheDocument();
    expectAudited('screen help dialog');
  });

  it('names every control of the Materials panel (single, multi, gradient, group)', async () => {
    resetMaterialUi();
    useMaterialUi.getState().openPanel({ page: 'water' });
    renderWithTheme(<MaterialsPanel />);
    await screen.findByRole('option', { name: /^water1 \(/ });
    expectAudited('materials, nothing selected');
    useMaterialUi.getState().setSelection([0x33]);
    expectAudited('materials, one slot');
    useMaterialUi.getState().setSelection([0x33, 0x34, 0x35]);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Gradient…' }));
    await user.click(screen.getByRole('button', { name: 'Group…' }));
    expectAudited('materials, several slots with gradient and group form');
    resetMaterialUi();
  });

  it('names the Image window, the render progress and the binary-import dialog', () => {
    renderWithTheme(
      <ImageWindow
        open
        image={null}
        status={null}
        onClose={() => undefined}
        onSavePng={() => undefined}
        onSaveJpeg={() => undefined}
        onSaveBmp={() => undefined}
        onSaveTarga={() => undefined}
        onCopy={() => undefined}
      />,
    );
    expectAudited('image window');
    cleanup();

    renderWithTheme(
      <ImageWindow
        open
        image={{ width: 640, height: 480, dataUrl: 'data:image/png;base64,AA==' }}
        status="copied"
        onClose={() => undefined}
        onSavePng={() => undefined}
        onSaveJpeg={() => undefined}
        onSaveBmp={() => undefined}
        onSaveTarga={() => undefined}
        onCopy={() => undefined}
      />,
    );
    expectAudited('image window with image');
    cleanup();

    renderWithTheme(<RenderProgressDialog open progress={40} onCancel={() => undefined} />);
    expectAudited('render progress');
    cleanup();

    renderWithTheme(
      <BinaryElevationDialog
        request={{
          fileName: 'tile.bin',
          byteLength: 2 * 8 * 8,
          guess: {
            width: 8,
            height: 8,
            headerSkip: 0,
            cellSize: 30,
            byteOrder: 'little',
            inferred: 'size',
          },
        }}
        onCancel={() => undefined}
        onAccept={() => undefined}
      />,
    );
    expectAudited('binary import');
  });
});
