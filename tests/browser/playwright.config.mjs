import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  fullyParallel: true,
  // A cold product instance includes a Host and native Kernel. Run one per
  // runner so browser regressions do not depend on concurrent startup timing.
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 12_000 },
  outputDir: '../../test-results/browser',
  use: {
    browserName: 'chromium',
    locale: 'en-US',
    viewport: { width: 1280, height: 900 },
    actionTimeout: 15_000,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
