import { expect, test, type Page } from '@playwright/test';

type Bridge = {
  ready: Promise<void>;
  document(): { colours: { slots: { rgb: number[] }[] } };
  materialSelection(): number[];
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

const slotRgb = (page: Page, slot: number) =>
  page.evaluate(
    (index) => [
      ...(window as unknown as { __VISTASCAPE_TEST__: Bridge }).__VISTASCAPE_TEST__.document()
        .colours.slots[index]!.rgb,
    ],
    slot,
  );

test('Materials: M opens the panel, a hex edit changes the preview and Ctrl+Z restores it', async ({
  page,
}) => {
  await openApp(page);
  await page.getByRole('main').click({ position: { x: 4, y: 4 } });
  await page.keyboard.press('m');
  const panel = page.getByRole('dialog', { name: 'Materials' });
  await expect(panel).toBeVisible();

  // The preview keeps running behind the non-modal panel.
  const canvas = page.getByLabel('3D preview');
  await expect(canvas).toBeVisible();
  const before = await canvas.screenshot();
  const original = await slotRgb(page, 0x21);

  await panel.getByRole('option', { name: /^sky \(#33\)/ }).click();
  const hex = panel.getByRole('textbox', { name: 'sky hex' });
  await hex.fill('#ff0000');
  await expect.poll(() => slotRgb(page, 0x21)).toEqual([255, 0, 0]);
  await expect
    .poll(async () => Buffer.compare(before, await canvas.screenshot()), { timeout: 20_000 })
    .not.toBe(0);

  // Focus the list (not a text field) so the global shortcut applies.
  await panel.getByRole('listbox', { name: 'Colour slots' }).focus();
  await page.keyboard.press('Control+z');
  await expect.poll(() => slotRgb(page, 0x21)).toEqual(original);

  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
});

test('Materials: Pick slot selects the slot under a click in the preview', async ({ page }) => {
  await openApp(page);
  await page.getByRole('main').click({ position: { x: 4, y: 4 } });
  await page.keyboard.press('m');
  const panel = page.getByRole('dialog', { name: 'Materials' });
  await expect(panel).toBeVisible();

  await panel.getByRole('option', { name: /^sky \(#33\)/ }).click();
  await panel.getByRole('button', { name: 'Pick slot' }).click();
  const canvas = page.getByLabel('3D preview');
  const box = (await canvas.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  // One slot is selected afterwards and the pick mode is spent.
  await expect(panel.getByRole('option', { selected: true })).toHaveCount(1);
  await expect(panel.getByRole('button', { name: 'Pick slot' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
});

test('Materials: a colour entry in the command palette (opened from the toolbar) opens the panel', async ({
  page,
}) => {
  await openApp(page);
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  const search = page.getByRole('combobox', { name: /search settings/i });
  await search.fill('sky');
  await page.locator('[role="option"][data-kind="colour"]').first().click();
  const panel = page.getByRole('dialog', { name: 'Materials' });
  await expect(panel).toBeVisible();
  await panel.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(panel).toHaveCount(0);
});

test('Materials: the inspector preview is a lit patch from the real renderer', async ({ page }) => {
  await openApp(page);
  await page.getByRole('main').click({ position: { x: 4, y: 4 } });
  await page.keyboard.press('m');
  const panel = page.getByRole('dialog', { name: 'Materials' });
  await expect(panel).toBeVisible();

  // A ground slot (snow4, #45): the dome has a lit top and shaded sides, so the patch
  // holds several distinct colours, unlike the flat fallback box.
  await panel.getByRole('option', { name: /\(#45\)$/ }).click();
  const patch = panel.getByRole('img', { name: /^Lit preview of/ });
  const colours = () =>
    patch.locator('canvas').evaluate((element) => {
      const canvas = element as HTMLCanvasElement;
      const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
      const seen = new Set<number>();
      for (let i = 0; i < data.length; i += 4) {
        seen.add((data[i]! << 16) | (data[i + 1]! << 8) | data[i + 2]!);
      }
      return seen.size;
    });
  await expect(patch.locator('canvas')).toHaveCount(1, { timeout: 20_000 });
  expect(await colours()).toBeGreaterThan(3);

  // Switching to Enhanced draws a second patch set without breaking the first.
  await panel.getByRole('button', { name: 'Enhanced', exact: true }).click();
  await expect(patch.locator('canvas')).toHaveCount(1, { timeout: 20_000 });
  expect(await colours()).toBeGreaterThan(3);
});

test('Material toolbar: Pick selects the slot under a click without opening the panel', async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem('vistascape.materialToolbar', '{"visible":true,"dock":"bottom"}'),
  );
  await openApp(page);
  const bar = page.getByRole('toolbar', { name: 'Material toolbar' });
  await expect(bar).toBeVisible();
  await bar.getByRole('button', { name: 'Pick', exact: true }).click();
  const canvas = page.getByLabel('3D preview');
  const box = (await canvas.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(bar.getByRole('button', { name: 'Pick', exact: true })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  await expect
    .poll(() =>
      page.evaluate(() =>
        (
          window as unknown as { __VISTASCAPE_TEST__: Bridge }
        ).__VISTASCAPE_TEST__.materialSelection(),
      ),
    )
    .toHaveLength(1);
  await expect(page.getByRole('dialog', { name: 'Materials' })).toHaveCount(0);
  // The panel button opens the Materials panel on that slot.
  await bar.getByRole('button', { name: 'Open Materials panel' }).click();
  await expect(page.getByRole('dialog', { name: 'Materials' })).toBeVisible();
});
