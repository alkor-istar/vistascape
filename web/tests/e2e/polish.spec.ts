import { expect, test, type Page } from '@playwright/test';

type TestBridge = {
  ready: Promise<void>;
  runScript(
    text: string,
    options?: { job?: string },
  ): Promise<{ errors: number; warnings: number }>;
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

type Box = {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
};

type Layout = {
  innerWidth: number;
  scrollWidth: number;
  header: Box;
  main: Box;
  footer: Box;
  menuButtons: Box[];
};

/** Geometry of the shell and every top-level menu button. */
async function measureShell(page: Page): Promise<Layout> {
  return page.evaluate(() => {
    const box = (element: Element): Box => {
      const rect = element.getBoundingClientRect();
      return {
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      };
    };
    const header = document.querySelector('header');
    const main = document.querySelector('main');
    const footer = document.querySelector('footer');
    if (!header || !main || !footer) throw new Error('the app shell is not mounted');
    return {
      innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      header: box(header),
      main: box(main),
      footer: box(footer),
      menuButtons: Array.from(
        document.querySelectorAll('[role="toolbar"][aria-label="Quick actions"] button'),
      ).map(box),
    };
  });
}

for (const { width, height } of [
  { width: 400, height: 900 },
  { width: 1280, height: 900 },
  { width: 1920, height: 1080 },
]) {
  test(`the shell fits a ${width}px window`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await openApp(page);

    const layout = await measureShell(page);
    expect(layout.innerWidth).toBe(width);
    // No horizontal page scroll: the workspace clips its own panes instead.
    expect(layout.scrollWidth).toBeLessThanOrEqual(width + 1);
    for (const region of [layout.header, layout.main, layout.footer]) {
      expect(region.left).toBeGreaterThanOrEqual(0);
      expect(region.right).toBeLessThanOrEqual(width + 1);
    }

    // Every toolbar button stays reachable, even with the drawer buttons and
    // the theme switch in the header (they wrap below the menus at 400px).
    const menus = page.getByRole('toolbar', { name: 'Quick actions' }).getByRole('button');
    await expect(menus).toHaveCount(10);
    expect(layout.menuButtons).toHaveLength(10);
    for (const button of layout.menuButtons) {
      expect(button.width).toBeGreaterThan(0);
      expect(button.left).toBeGreaterThanOrEqual(0);
      expect(button.right).toBeLessThanOrEqual(width + 1);
    }
    // The sidebar clips nothing: the toolbar stays inside its header.
    const right = Math.max(...layout.menuButtons.map((button) => button.right));
    expect(right).toBeLessThanOrEqual(layout.header.right);
    for (const label of ['Open', 'Save and export', 'Panels', 'Settings', 'Help']) {
      await expect(page.getByRole('button', { name: label, exact: true })).toBeVisible();
    }

    if (width < 900) {
      // The narrow layout keeps both columns behind drawers. Open the screen
      // panel, reach the first section's help button and check the dialog fits.
      await expect(page.getByTestId('right-column')).toHaveCount(0);
      await expect(page.getByTestId('status-viewport')).toBeHidden();
      await page.getByRole('button', { name: 'Screens' }).click();
      const drawer = page.getByTestId('drawer-right');
      await expect(drawer).toBeVisible();
      await drawer.getByRole('button', { name: 'Help for Creation' }).click();
      const dialog = page.getByRole('dialog', { name: 'Creation help' });
      await expect(dialog).toBeVisible();
      const box = await dialog.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width + 1);
      await expect(
        dialog.getByRole('link', { name: 'Open the user guide: Creation' }),
      ).toHaveAttribute('href', 'guide.html#creation');
      await page.keyboard.press('Escape');
    } else {
      await expect(page.getByTestId('right-column')).toBeVisible();
      await expect(page.getByTestId('status-viewport')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Help for Creation' })).toBeVisible();
    }
  });
}
