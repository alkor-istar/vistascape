/**
 * @touch screens audit: every screen of every group has no horizontal overflow
 * and no undersized targets (24 px buttons, 48 px inputs, selects and sliders). Runs in `mobile-tablet` (inside the side
 * sheet) and `mobile-phone` (inside the screens pane) with the same thresholds.
 */
import { expect, test, type Page } from '@playwright/test';

import { MIN_BUTTON_PX } from './touch';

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

const GROUPS: readonly { tab: string; screens: readonly string[] }[] = [
  { tab: 'Terrain', screens: ['creation', 'manipulation', 'terrain', 'water'] },
  { tab: 'Landscape', screens: ['tree', 'texture', 'light', 'sky', 'placement'] },
  { tab: 'Render', screens: ['camera', 'image', 'path', 'animation'] },
];

/** Interactive targets in a section that are smaller than `min` px (either side). */
async function smallTargets(page: Page, screenId: string, min: number): Promise<string[]> {
  return page.evaluate(
    ({ id, limit, button }) => {
      const section = document.getElementById(`screen-section-${id}`);
      if (!section) return [`missing section ${id}`];
      const found: string[] = [];
      const nodes = section.querySelectorAll<HTMLElement>(
        'button, select, [role="button"], [role="slider"], input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"])',
      );
      for (const node of nodes) {
        const style = getComputedStyle(node);
        if (style.visibility === 'hidden' || style.display === 'none') continue;
        // A text input sits inside a bordered 48 px frame (NumberField, TextField).
        const own = node.getBoundingClientRect();
        const box =
          (node.tagName === 'INPUT' || node.getAttribute('role') === 'slider') && node.parentElement
            ? node.parentElement.getBoundingClientRect()
            : own;
        if (own.width === 0 || own.height === 0) continue;
        // Canvases that merely carry role=slider (drag surfaces) are large.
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
    { id: screenId, limit: min, button: MIN_BUTTON_PX },
  );
}

for (const group of GROUPS) {
  test(`@touch ${group.tab} screens fit their panel with usable targets`, async ({
    page,
  }, testInfo) => {
    const containerId = testInfo.project.name === 'mobile-phone' ? 'screens-pane' : 'side-sheet';
    await openApp(page);
    await expect(page.getByTestId(containerId)).toBeVisible();
    await page.getByRole('tab', { name: group.tab }).tap();

    for (const id of group.screens) {
      const section = page.locator(`#screen-section-${id}`);
      await expect(section).toBeVisible();
      // Open the section if its header is collapsed.
      const header = section.locator('button[aria-expanded]').first();
      if ((await header.getAttribute('aria-expanded')) === 'false') await header.tap();
      await section.scrollIntoViewIfNeeded();

      const overflow = await page.evaluate(
        ({ sectionId, container }) => {
          const root = document.getElementById(`screen-section-${sectionId}`)!;
          const sheet = document.querySelector<HTMLElement>(`[data-testid="${container}"]`)!;
          const sheetBox = sheet.getBoundingClientRect();
          let worst = 0;
          for (const node of root.querySelectorAll<HTMLElement>('*')) {
            const box = node.getBoundingClientRect();
            if (box.width === 0) continue;
            // A node inside its own scroller may extend; only count what is not clipped.
            let clipped = false;
            for (let p = node.parentElement; p && p !== sheet; p = p.parentElement) {
              const overflowX = getComputedStyle(p).overflowX;
              if (overflowX !== 'visible' && p !== root && p.scrollWidth > p.clientWidth) {
                clipped = true;
                break;
              }
            }
            if (!clipped) worst = Math.max(worst, box.right - sheetBox.right);
          }
          return {
            worst,
            scroller: root.closest<HTMLElement>('[data-testid="screen-sections"] > div'),
          };
        },
        { sectionId: id, container: containerId },
      );
      expect(overflow.worst, `${id} overflows ${containerId}`).toBeLessThanOrEqual(1);

      const small = await smallTargets(page, id, 48);
      expect(small, `${id} has undersized targets`).toEqual([]);
    }
  });
}
