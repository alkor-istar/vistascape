import { expect, test, type Page } from '@playwright/test';

async function openApp(page: Page): Promise<void> {
  await page.goto('/?test=1');
  await page.waitForFunction(
    () => Boolean((window as unknown as { __VISTASCAPE_TEST__?: unknown }).__VISTASCAPE_TEST__),
    null,
    { timeout: 30_000 },
  );
  await page.evaluate(
    () =>
      (window as unknown as { __VISTASCAPE_TEST__: { ready: Promise<void> } }).__VISTASCAPE_TEST__
        .ready,
  );
}

test('command palette: Ctrl+K, set a value, and the screen field shows it', async ({ page }) => {
  await openApp(page);
  await page.getByRole('main').click({ position: { x: 4, y: 4 } });

  await page.keyboard.press('Control+k');
  const search = page.getByRole('combobox', { name: /search settings/i });
  await expect(search).toBeFocused();
  await search.fill('sun azimuth');
  await expect(page.getByRole('option', { name: /^(?!.*Add key).*Sun azimuth/ })).toBeVisible();

  // Enter moves into the inline editor; typing a value and Enter commits it.
  await page.keyboard.press('Enter');
  const editor = page.getByRole('spinbutton', { name: /Sun azimuth value/ });
  await expect(editor).toBeFocused();
  await page.keyboard.type('120');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Command palette' })).toHaveCount(0);

  // Alt+Enter jumps to the Light screen and focuses the field, which shows 120.
  await page.keyboard.press('Control+k');
  await page.getByRole('combobox', { name: /search settings/i }).fill('sun azimuth');
  await expect(page.getByRole('option', { name: /^(?!.*Add key).*Sun azimuth/ })).toBeVisible();
  await page.keyboard.press('Alt+Enter');
  const field = page.locator('[data-param="sun_azimuth"]');
  await expect(field).toBeFocused();
  await expect(field).toHaveValue('120');
});
