/**
 * @touch floating panels (Android plan §4.2-4.3): Materials and Looks open from
 * the ⋯ overflow sheet, fit the screen and keep usable targets. Runs in the
 * `mobile-tablet` and `mobile-phone` projects.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';

import { expectMinTargetSize, MIN_BUTTON_PX } from './touch';

type TestBridge = { ready: Promise<void> };

async function openApp(page: Page): Promise<void> {
  await page.goto('/?test=1');
  await page.waitForFunction(
    () => Boolean((window as unknown as { __VISTASCAPE_TEST__?: TestBridge }).__VISTASCAPE_TEST__),
    null,
    { timeout: 30_000 },
  );
  await page.evaluate(
    () => (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__.ready,
  );
}

async function openFromOverflow(page: Page, item: string): Promise<void> {
  // The phone bar has a ⋯ overflow; the tablet bar has the Panels menu itself.
  const overflow = page.getByRole('button', { name: 'More', exact: true });
  const panels = page.getByRole('button', { name: 'Panels', exact: true });
  await ((await overflow.count()) > 0 ? overflow : panels).tap();
  const sheet = page.getByTestId('menu-sheet');
  await expect(sheet).toBeVisible();
  await sheet.getByText(item, { exact: true }).tap();
}

/** Visible interactive targets inside `root` smaller than `min` px. */
async function smallTargets(root: Locator, min: number): Promise<string[]> {
  return root.evaluate(
    (panel, { limit, button }) => {
      const found: string[] = [];
      const nodes = panel.querySelectorAll<HTMLElement>(
        'button, select, [role="button"], [role="option"], [role="slider"], input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"])',
      );
      for (const node of nodes) {
        const style = getComputedStyle(node);
        if (style.visibility === 'hidden' || style.display === 'none') continue;
        const own = node.getBoundingClientRect();
        if (own.width === 0 || own.height === 0) continue;
        const box =
          (node.tagName === 'INPUT' || node.getAttribute('role') === 'slider') && node.parentElement
            ? node.parentElement.getBoundingClientRect()
            : own;
        const isButton = node.tagName === 'BUTTON' || node.getAttribute('role') === 'button';
        const least = isButton ? button : limit;
        if (box.width + 0.5 < least || box.height + 0.5 < least) {
          const name = node.getAttribute('aria-label') ?? node.textContent?.trim() ?? node.tagName;
          found.push(
            `${node.tagName.toLowerCase()} "${name.slice(0, 40)}" ${Math.round(box.width)}x${Math.round(box.height)}`,
          );
        }
      }
      return found;
    },
    { limit: min, button: MIN_BUTTON_PX },
  );
}

for (const [panel, title] of [
  ['Materials panel', 'Materials'],
  ['Looks panel', 'Looks'],
] as const) {
  test(`@touch ${title} panel fits the screen with usable targets`, async ({ page }) => {
    await openApp(page);
    await openFromOverflow(page, panel);
    const shell = page.getByRole('dialog', { name: title, exact: true });
    await expect(shell).toBeVisible();

    const viewport = page.viewportSize()!;
    const box = (await shell.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(-1);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1);
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 1);

    await expectMinTargetSize(shell.getByRole('button', { name: 'Close panel' }), MIN_BUTTON_PX);
    expect(await smallTargets(shell, 48), `${title} has undersized targets`).toEqual([]);

    await shell.getByRole('button', { name: 'Close panel' }).tap();
    await expect(shell).toHaveCount(0);
  });
}
