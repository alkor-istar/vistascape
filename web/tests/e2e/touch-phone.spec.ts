/**
 * @touch phone mode: the vertical layout (view above the full desktop panels in
 * portrait, beside them in landscape), the toolbar Render button and the
 * render-result view. Phone project only.
 */
import { expect, test, type Page } from '@playwright/test';

import { expectMinTargetSize, MIN_BUTTON_PX } from './touch';

type TestBridge = { ready: Promise<void>; document(): { settings: Record<string, unknown> } };

async function openApp(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as { __shared: unknown[] }).__shared = [];
    Object.defineProperty(navigator, 'canShare', { value: () => true, configurable: true });
    Object.defineProperty(navigator, 'share', {
      value: async (data: unknown) => {
        (window as unknown as { __shared: unknown[] }).__shared.push(data);
      },
      configurable: true,
    });
  });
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

test.beforeEach(({ browserName }, testInfo) => {
  void browserName;
  test.skip(testInfo.project.name !== 'mobile-phone', 'phone layout only');
});

/** Opens an accordion section if its header is collapsed (only the first of a group starts open). */
async function openSection(page: Page, id: string): Promise<void> {
  const header = page.locator(`#screen-section-${id} button[aria-expanded]`).first();
  await expect(header).toBeVisible();
  if ((await header.getAttribute('aria-expanded')) === 'false') await header.tap();
  await expect(header).toHaveAttribute('aria-expanded', 'true');
}

const documentSetting = (page: Page, key: string) =>
  page.evaluate(
    (k) =>
      (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__.document()
        .settings[k],
    key,
  );

test('@touch the toolbar fits at 360 px', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await openApp(page);
  const bar = page.getByRole('toolbar', { name: 'Quick actions' });
  await expect(bar).toBeVisible();
  for (const name of [
    'New scene',
    'Open',
    'Save and export',
    'Undo',
    'Redo',
    'Render',
    'Search',
    'More',
  ]) {
    const button = bar.getByRole('button', { name, exact: true });
    await expectMinTargetSize(button, MIN_BUTTON_PX);
    const box = (await button.boundingBox())!;
    expect(box.x, `${name} starts on screen`).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, `${name} ends on screen`).toBeLessThanOrEqual(360 + 0.5);
  }
});

test('@touch the screens are the full desktop panels, with no sheet or bottom nav', async ({
  page,
}) => {
  await openApp(page);
  await expect(page.getByTestId('phone-shell')).toBeVisible();
  const column = page.getByTestId('right-column');
  await expect(column).toBeVisible();
  for (const name of ['Terrain', 'Landscape', 'Render']) {
    await expect(column.getByRole('tab', { name })).toBeVisible();
  }
  await expect(page.getByTestId('sheet')).toHaveCount(0);
  await expect(page.getByTestId('phone-nav')).toHaveCount(0);
  await expect(page.getByTestId('phone-tweak')).toHaveCount(0);
});

test('@touch Image width is edited through the Render tab', async ({ page }) => {
  await openApp(page);
  await page.getByRole('tab', { name: 'Render' }).tap();
  await openSection(page, 'image');
  // The full screen, not a curated subset: the dither controls are there.
  await expect(page.getByText('Pixel dithering').first()).toBeVisible();
  await page.getByRole('spinbutton', { name: 'Image width' }).fill('640');
  await page.getByRole('spinbutton', { name: 'Image width' }).blur();
  await expect
    .poll(() => documentSetting(page, 'image_size'))
    .toEqual(expect.arrayContaining([640]));
});

test('@touch portrait puts the view above the panels at about 2:3', async ({ page }) => {
  await page.setViewportSize({ width: 412, height: 839 });
  await openApp(page);
  const view = (await page.getByTestId('touch-main').boundingBox())!;
  const pane = (await page.getByTestId('screens-pane').boundingBox())!;
  expect(view.y + view.height, 'view ends where the panels start').toBeLessThanOrEqual(pane.y + 1);
  expect(view.width).toBeGreaterThan(400);
  expect(pane.width).toBeGreaterThan(400);
  // Fixed 2fr / 3fr split.
  const ratio = view.height / pane.height;
  expect(ratio).toBeGreaterThan(0.5);
  expect(ratio).toBeLessThan(0.8);
  await expect(page.getByTestId('right-column')).toBeVisible();
});

test('@touch a reported bottom inset leaves no empty strip in a browser tab', async ({ page }) => {
  await openApp(page);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: 56 } });
  // The override is live, so the assertion below is not vacuous.
  await expect
    .poll(() =>
      page.evaluate(() => {
        const probe = document.createElement('div');
        probe.style.paddingBottom = 'env(safe-area-inset-bottom, 0px)';
        document.body.append(probe);
        const value = getComputedStyle(probe).paddingBottom;
        probe.remove();
        return value;
      }),
    )
    .toBe('56px');
  const pane = (await page.getByTestId('screens-pane').boundingBox())!;
  const height = await page.evaluate(() => window.innerHeight);
  expect(pane.y + pane.height).toBeGreaterThanOrEqual(height - 1);
});

test('@touch landscape puts the view beside the panels', async ({ page }) => {
  await page.setViewportSize({ width: 839, height: 412 });
  await openApp(page);
  const view = (await page.getByTestId('touch-main').boundingBox())!;
  const pane = (await page.getByTestId('screens-pane').boundingBox())!;
  expect(pane.x, 'panels start to the right of the view').toBeGreaterThanOrEqual(
    view.x + view.width - 1,
  );
  // Both span the same band below the toolbar.
  expect(Math.abs(view.y - pane.y)).toBeLessThan(2);
  expect(view.width).toBeGreaterThan(300);
  expect(pane.width).toBeGreaterThan(300);
});

test('@touch the layout flips with the window without losing the open section', async ({
  page,
}) => {
  await page.setViewportSize({ width: 412, height: 839 });
  await openApp(page);
  await page.getByRole('tab', { name: 'Render' }).tap();
  await openSection(page, 'image');
  await page.setViewportSize({ width: 839, height: 412 });
  await expect(page.locator('#screen-section-image button[aria-expanded]').first()).toHaveAttribute(
    'aria-expanded',
    'true',
  );
  await expect(page.getByRole('spinbutton', { name: 'Image width' })).toBeVisible();
});

test('@touch the toolbar Render button opens the result with Share, Save and Fit; Back returns', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await openApp(page);
  const bar = page.getByRole('toolbar', { name: 'Quick actions' });
  await expectMinTargetSize(
    bar.getByRole('button', { name: 'Render', exact: true }),
    MIN_BUTTON_PX,
  );
  // A small render keeps the software renderer quick.
  await page.getByRole('tab', { name: 'Render' }).tap();
  await openSection(page, 'image');
  await page.getByRole('spinbutton', { name: 'Image width' }).fill('160');
  await page.getByRole('spinbutton', { name: 'Image width' }).blur();
  await page.getByRole('spinbutton', { name: 'Image height' }).fill('90');
  await page.getByRole('spinbutton', { name: 'Image height' }).blur();

  await bar.getByRole('button', { name: 'Render', exact: true }).tap();
  const result = page.getByTestId('image-window');
  await expect(result).toBeVisible({ timeout: 90_000 });
  await expect(page.getByTestId('render-result-title')).toHaveText('Render 160×90');
  for (const id of ['render-result-share', 'render-result-save', 'render-result-fit']) {
    await expect(page.getByTestId(id)).toBeVisible();
  }
  await page.getByTestId('render-result-share').tap();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __shared: unknown[] }).__shared.length))
    .toBe(1);
  await page.getByTestId('render-result-fit').tap();
  await expect(page.getByTestId('image-window-frame')).toHaveAttribute('data-scale', '1:1');

  await page.getByTestId('render-result-back').tap();
  await expect(page.getByTestId('image-window')).toHaveCount(0);
  await expect(bar.getByRole('button', { name: 'Render', exact: true })).toBeVisible();
  await expect(page.getByTestId('right-column')).toBeVisible();
});
