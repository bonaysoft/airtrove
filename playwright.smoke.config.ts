import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: './smoke',
  outputDir: 'test-results/smoke',
  workers: 1,
  forbidOnly: true,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: [['./smoke/reporter.ts'], ['junit', { outputFile: 'reports/smoke-junit.xml' }]],
  use: {
    ...devices['Desktop Chrome'],
    channel: 'chrome',
    baseURL: process.env.SMOKE_BASE_URL || 'https://airtrove.tftt.cc',
    locale: 'en-US',
    serviceWorkers: 'block',
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
})
