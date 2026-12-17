import { expect, test, type Page } from '@playwright/test';

type Bridge = {
  ready: Promise<void>;
  collectQueueOutput(): void;
  queueFiles(): { name: string; size: number }[];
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

const queueFileNames = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __VISTASCAPE_TEST__: Bridge }).__VISTASCAPE_TEST__
      .queueFiles()
      .map((file) => file.name),
  );

test('Render queue: two tiny renders end up as two files', async ({ page }) => {
  await openApp(page);
  await page.evaluate(() =>
    (window as unknown as { __VISTASCAPE_TEST__: Bridge }).__VISTASCAPE_TEST__.collectQueueOutput(),
  );
  await page.getByRole('main').click({ position: { x: 4, y: 4 } });
  await page.keyboard.press('Control+k');
  await page.getByRole('combobox', { name: /search settings/i }).fill('render queue');
  await page
    .getByRole('option', { name: /Render queue/ })
    .first()
    .click();

  const panel = page.getByRole('dialog', { name: 'Render Queue' });
  await expect(panel).toBeVisible();
  await panel.getByRole('button', { name: 'Add current' }).click();
  await panel.getByRole('button', { name: 'Add current' }).click();
  const jobs = panel.getByTestId('queue-job');
  await expect(jobs).toHaveCount(2);
  for (let i = 0; i < 2; i += 1) {
    for (const label of ['Width', 'Height']) {
      const field = jobs.nth(i).getByLabel(label, { exact: true });
      await field.fill('64');
      await field.press('Enter');
    }
  }
  await panel.getByRole('button', { name: 'Run queue' }).click();
  await expect
    .poll(() => queueFileNames(page), { timeout: 120_000 })
    .toEqual(['01-View 1.png', '02-View 2.png']);
});
