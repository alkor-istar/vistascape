/**
 * The terrain layer stack in the real app: generate, apply Smooth, switch the
 * layer off and see the grid hash return to the pre-Smooth value, then back on.
 */
import { expect, test } from '@playwright/test';

test('switching a Smooth layer off restores the earlier grid', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto('/?test=1');
  await page.waitForFunction(
    () => Boolean((window as unknown as { __VISTASCAPE_TEST__?: unknown }).__VISTASCAPE_TEST__),
    null,
    { timeout: 30_000 },
  );

  const hash = page.getByTestId('grid-hash').first();
  const settled = async (): Promise<string> => {
    await expect(hash).toHaveAttribute('data-hash', /^[0-9a-f]{64}$/, { timeout: 60_000 });
    return (await hash.getAttribute('data-hash'))!;
  };

  // Creation is the open section: generate a small landscape.
  await page.getByTestId('generate').click();
  const base = await settled();

  // Manipulation: Smooth changes the grid and adds a layer.
  await page.getByRole('button', { name: 'Manipulation', exact: true }).click();
  await page.getByRole('button', { name: 'Smooth', exact: true }).click();
  await expect(page.getByTestId('layer-row-0')).toContainText('Smooth', { timeout: 60_000 });
  await expect.poll(settled, { timeout: 60_000 }).not.toBe(base);
  const smoothed = await settled();

  await page.getByRole('checkbox', { name: 'Smooth enabled' }).uncheck({ force: true });
  await expect.poll(settled, { timeout: 60_000 }).toBe(base);

  await page.getByRole('checkbox', { name: 'Smooth enabled' }).check({ force: true });
  await expect.poll(settled, { timeout: 60_000 }).toBe(smoothed);
});
