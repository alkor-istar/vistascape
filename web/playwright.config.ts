import { defineConfig, devices } from '@playwright/test';

const PORT = Number(process.env.VISTASCAPE_TEST_PORT ?? 5173);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const LAUNCH_ARGS = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'];

/**
 * Browser smoke suite. It uses the app's own default scene and test bridge, so
 * it needs no reference data or external install directory.
 */
export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: BASE_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1280, height: 900 },
        launchOptions: { args: LAUNCH_ARGS },
      },
      grepInvert: /@touch/,
    },
    // Touch projects only run specs tagged `@touch` (CDP multi-touch, layout).
    {
      name: 'mobile-phone',
      use: { ...devices['Pixel 7'], launchOptions: { args: LAUNCH_ARGS } },
      grep: /@touch/,
    },
    {
      name: 'mobile-tablet',
      use: { ...devices['Galaxy Tab S4 landscape'], launchOptions: { args: LAUNCH_ARGS } },
      grep: /@touch/,
    },
  ],
  webServer: {
    command: `bash scripts/build-kernel.sh && npx vite --host 127.0.0.1 --port ${PORT} --strictPort`,
    url: BASE_URL,
    reuseExistingServer: process.env.VISTASCAPE_REUSE_SERVER === '1',
    timeout: 180_000,
  },
});
