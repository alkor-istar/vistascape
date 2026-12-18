/**
 * Web Share Target, page side: the service worker (not running in dev) parks a
 * shared file in IndexedDB and redirects to `./?shared=<id>`. The test seeds the
 * record itself, then opens that URL and checks that the scene loads, the
 * record is deleted and the query is cleaned.
 */
import { expect, test, type Page } from '@playwright/test';

async function seedSharedRecord(page: Page, id: string, name: string): Promise<void> {
  await page.evaluate(
    async ({ id: recordId, name: fileName }) => {
      const bytes = new Uint8Array(await (await fetch('scenes/startup.vscape')).arrayBuffer());
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open('vistascape-share', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('shared', { keyPath: 'id' });
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('shared', 'readwrite');
        tx.objectStore('shared').put({
          id: recordId,
          name: fileName,
          type: '',
          size: bytes.length,
          createdAt: Date.now(),
          file: new Blob([bytes]),
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    },
    { id, name },
  );
}

function recordCount(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const open = indexedDB.open('vistascape-share', 1);
        open.onsuccess = () => {
          const request = open.result.transaction('shared').objectStore('shared').count();
          request.onsuccess = () => {
            open.result.close();
            resolve(request.result);
          };
          request.onerror = () => reject(request.error);
        };
        open.onerror = () => reject(open.error);
      }),
  );
}

test('a shared scene opens, its record is deleted and the URL is cleaned', async ({ page }) => {
  await page.goto('/');
  await seedSharedRecord(page, 'e2e-shared-1', 'shared-test.vscape');
  expect(await recordCount(page)).toBe(1);

  await page.goto('/?shared=e2e-shared-1');
  await expect(page.getByText(/shared-test\.vscape: \d+ × \d+ grid/).first()).toBeVisible({
    timeout: 60_000,
  });
  await expect.poll(() => recordCount(page)).toBe(0);
  expect(new URL(page.url()).searchParams.has('shared')).toBe(false);
});

test('a share error shows a toast and cleans the URL', async ({ page }) => {
  await page.goto('/?shared-error=empty');
  await expect(page.getByText('The shared item contained no file.')).toBeVisible({
    timeout: 30_000,
  });
  expect(new URL(page.url()).searchParams.has('shared-error')).toBe(false);
});
