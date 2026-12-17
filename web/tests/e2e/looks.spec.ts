import { expect, test, type Page } from '@playwright/test';

type Bridge = {
  ready: Promise<void>;
  document(): { settings: { shadows: number; sun_declination: number } };
};

async function openApp(page: Page): Promise<void> {
  await page.goto('/?test=1');
  await page.waitForFunction(
    () => Boolean((window as unknown as { __VISTASCAPE_TEST__?: unknown }).__VISTASCAPE_TEST__),
    null,
    { timeout: 30_000 },
  );
  await page.evaluate(
    () => (window as unknown as { __VISTASCAPE_TEST__: Bridge }).__VISTASCAPE_TEST__.ready,
  );
}

const settings = (page: Page) =>
  page.evaluate(() => {
    const { shadows, sun_declination } = (
      window as unknown as { __VISTASCAPE_TEST__: Bridge }
    ).__VISTASCAPE_TEST__.document().settings;
    return { shadows, sun_declination };
  });

test('Looks: open from the palette, apply Overcast, Ctrl+Z restores', async ({ page }) => {
  await openApp(page);
  await page.getByRole('main').click({ position: { x: 4, y: 4 } });
  const original = await settings(page);

  await page.keyboard.press('Control+k');
  await page.getByRole('combobox', { name: /search settings/i }).fill('looks panel');
  await page
    .getByRole('option', { name: /Looks panel/ })
    .first()
    .click();

  const panel = page.getByRole('dialog', { name: 'Looks' });
  await expect(panel).toBeVisible();
  // The preview keeps running behind the non-modal panel.
  await expect(page.getByLabel('3D preview')).toBeVisible();

  const card = panel.getByRole('listitem', { name: 'Look Overcast' });
  await card.hover();
  // A hover previews without writing the scene.
  await expect.poll(() => settings(page)).toEqual(original);
  await card.click();
  await expect.poll(() => settings(page)).toMatchObject({ shadows: 0, sun_declination: 55 });

  await card.focus();
  await page.keyboard.press('Control+z');
  await expect.poll(() => settings(page)).toEqual(original);
});
