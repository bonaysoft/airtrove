import { readFileSync } from 'node:fs'
import path from 'node:path'
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react-swc'
import { playwright } from '@vitest/browser-playwright'
import type { Plugin } from 'vite'
import { defineConfig } from 'vitest/config'
import { deriveSecret } from './server/modules/platform/domain/instance-secret'
import { bookReaderCommands } from './src/test/book-reader-commands'

const TEST_CRYPTO_SECRET = 'api-test-instance-secret-0123456789abcdef'

function mockServiceWorker(): Plugin {
  const script = readFileSync(path.resolve(__dirname, 'node_modules/msw/lib/mockServiceWorker.js'))
  return {
    name: 'msw-service-worker',
    configureServer(server) {
      server.middlewares.use('/mockServiceWorker.js', (_request, response) => {
        response.setHeader('Content-Type', 'text/javascript')
        response.end(script)
      })
    },
  }
}

const alias = {
  '@': path.resolve(__dirname, './src'),
  '@server': path.resolve(__dirname, './server'),
  '@shared': path.resolve(__dirname, './shared'),
}

export const unitProject = {
  test: {
    name: 'unit',
    environment: 'node' as const,
    include: ['server/**/*.test.ts', 'shared/**/*.test.ts'],
    exclude: ['server/api-tests/**'],
  },
  resolve: { alias },
}

export default defineConfig({
  test: {
    maxWorkers: process.env.CI ? undefined : 3,
    reporters: ['default', 'junit'],
    outputFile: { junit: 'reports/vitest-junit.xml' },
    coverage: {
      include: ['server/**/*.{ts,tsx}', 'shared/**/*.{ts,tsx}'],
      exclude: ['server/clients/**', 'server/api-tests/**', '**/*.test.ts', '**/*.d.ts'],
      reporter: ['text', 'text-summary', 'lcov', 'json'],
      thresholds: { statements: 55 },
    },
    projects: [
      unitProject,
      {
        plugins: [react()],
        test: {
          name: 'web',
          environment: 'jsdom',
          include: ['src/**/*.test.{ts,tsx}'],
          exclude: ['src/**/*.browser.test.tsx'],
          setupFiles: ['./src/test/setup.ts'],
        },
        resolve: { alias },
      },
      {
        plugins: [react(), tailwindcss(), mockServiceWorker()],
        test: {
          name: 'browser',
          include: ['src/**/*.browser.test.tsx'],
          setupFiles: ['./src/test/browser-setup.ts'],
          expect: { poll: { timeout: 10_000 } },
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            viewport: { width: 1280, height: 720 },
            screenshotFailures: false,
            instances: [{ browser: 'chromium' }],
            commands: bookReaderCommands,
          },
        },
        resolve: { alias },
      },
      {
        plugins: [
          cloudflareTest(async () => ({
            main: path.join(__dirname, 'server/api-tests/worker-entry.ts'),
            additionalExports: { DownloaderHub: 'DurableObject', LiveHub: 'DurableObject' },
            wrangler: {
              configPath: path.join(__dirname, 'wrangler.toml'),
            },
            miniflare: {
              compatibilityDate: '2026-06-03',
              compatibilityFlags: ['nodejs_compat'],
              d1Databases: ['DB'],
              bindings: {
                TEST_MIGRATIONS: await readD1Migrations(path.join(__dirname, 'migrations')),
                PUBLIC_APP_ORIGIN: 'https://app.test',
                CRYPTO_SECRET: TEST_CRYPTO_SECRET,
                authSecret: await deriveSecret(TEST_CRYPTO_SECRET, 'better-auth'),
                connectorCredentialsSecret: await deriveSecret(TEST_CRYPTO_SECRET, 'connector-credentials'),
                downloadResourceRefSecret: await deriveSecret(TEST_CRYPTO_SECRET, 'download-resource-ref'),
                settings: {
                  mailFrom: null,
                  trakt: null,
                  stremioLiveStreamLimit: 2,
                  downloaderOrder: [],
                  pauseLimitMinutes: 30,
                },
                AIRMETA_ORIGIN: 'https://airmeta.app.test',
                CLOUD_ORIGIN: 'https://cloud.app.test',
              },
            },
          })),
        ],
        test: {
          name: 'api',
          include: ['server/api-tests/**/*.test.ts'],
          setupFiles: ['./server/api-tests/file-background-guard.ts', './server/api-tests/start-each-test-empty.ts'],
          isolate: false,
        },
        resolve: { alias },
      },
    ],
  },
})
