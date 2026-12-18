/**
 * @touch shell: the top bar buttons, Open ▾ opens a
 * sheet of 48 px rows, Back closes it, and the screens are reachable and
 * editable through the group tabs. Runs in the `mobile-phone` and `mobile-tablet` projects.
 */
import { expect, test, type Page } from '@playwright/test';

import { expectMinTargetSize, MIN_BUTTON_PX } from './touch';

type TestBridge = {
  ready: Promise<void>;
  document(): { settings: Record<string, unknown> };
};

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

const settingsJson = (page: Page) =>
  page.evaluate(() =>
    JSON.stringify(
      (window as unknown as { __VISTASCAPE_TEST__: TestBridge }).__VISTASCAPE_TEST__.document()
        .settings,
    ),
  );

test('@touch top bar buttons meet the minimum size and there are no drawer buttons', async ({
  page,
}) => {
  await openApp(page);
  const bar = page.getByRole('toolbar', { name: 'Quick actions' });
  await expect(bar).toBeVisible();
  const names = ['New scene', 'Open', 'Save and export', 'Undo', 'Redo', 'Render', 'Search'];
  for (const name of names) {
    await expectMinTargetSize(bar.getByRole('button', { name, exact: true }), MIN_BUTTON_PX);
  }
  await expect(page.getByRole('button', { name: 'Screens', exact: true })).toHaveCount(0);
  await expect(page.getByTestId('pip')).toHaveCount(0);
});

test('@touch Open opens a sheet with 48 px rows and Back closes it', async ({ page }) => {
  await openApp(page);
  await page.getByRole('button', { name: 'Open', exact: true }).tap();
  const sheet = page.getByTestId('menu-sheet');
  await expect(sheet).toBeVisible();
  await expectMinTargetSize(sheet.getByRole('button', { name: 'Open Landscape…' }), 48);
  // The Import parent expands on tap.
  await sheet.getByRole('button', { name: /^Import/ }).tap();
  await expect(sheet.getByRole('button', { name: 'ESRI ASCII Grid (.asc)…' })).toBeVisible();

  await page.goBack();
  await expect(page.getByTestId('menu-sheet')).toHaveCount(0);
  // The app is still here: Back closed the sheet, it did not leave the page.
  await expect(page.getByRole('toolbar', { name: 'Quick actions' })).toBeVisible();
});

test('@touch the screens are reachable through the tabs and a field can be changed', async ({
  page,
}, testInfo) => {
  await openApp(page);
  const phone = testInfo.project.name === 'mobile-phone';
  // Phone: the panels sit in the screens pane; landscape tablet: in the side sheet.
  await expect(page.getByTestId(phone ? 'screens-pane' : 'side-sheet')).toBeVisible();
  await expect(page.getByTestId('right-column')).toBeVisible();
  await expect(page.getByTestId('sheet')).toHaveCount(0);
  // Render group, Image section: the Gaussian antialiasing switch is a scene setting.
  await page.getByRole('tab', { name: 'Render' }).tap();
  const header = page.locator('#screen-section-image button[aria-expanded]').first();
  if ((await header.getAttribute('aria-expanded')) === 'false') await header.tap();
  const caption = page.getByText('Gaussian antialiasing', { exact: true });
  await expect(caption).toBeVisible();
  const gaussian = caption.locator('xpath=following::input[@type="checkbox"][1]');
  const before = await settingsJson(page);
  // react95 hides the real input behind its check mark: click it directly.
  await gaussian.dispatchEvent('click');
  await expect.poll(() => settingsJson(page)).not.toBe(before);
});

test('@touch the joystick appears under a finger on the view and flies in the Fly tool', async ({
  page,
}) => {
  await openApp(page);
  const tools = page.getByTestId('viewport-tools');
  await tools.getByRole('button', { name: 'Viewport tools' }).tap();
  await tools.getByRole('button', { name: 'Fly', exact: true }).tap();
  await expect(page.getByTestId('joystick')).toHaveCount(0);
  const camera = () =>
    page.evaluate(() =>
      JSON.stringify(
        (
          window as unknown as {
            __VISTASCAPE_TEST__: { document(): { settings: { camera_position: number[] } } };
          }
        ).__VISTASCAPE_TEST__.document().settings.camera_position,
      ),
    );
  const before = await camera();
  const box = (await page.getByLabel('3D preview').boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x, y, id: 1 }],
  });
  await expect(page.getByTestId('joystick')).toBeVisible();
  // Push the stick up the screen: fly forward.
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchMove',
    touchPoints: [{ x, y: y - 60, id: 1 }],
  });
  await expect.poll(camera, { timeout: 5000 }).not.toBe(before);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect(page.getByTestId('joystick')).toHaveCount(0);
});
