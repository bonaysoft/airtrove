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
        // workaround: https://github.com/bonaysoft/airtrove/issues/901
        optimizeDeps: {
          include: [
            '@base-ui/react/avatar',
            '@base-ui/react/button',
            '@base-ui/react/dialog',
            '@base-ui/react/input',
            '@base-ui/react/menu',
            '@base-ui/react/merge-props',
            '@base-ui/react/popover',
            '@base-ui/react/select',
            '@base-ui/react/separator',
            '@base-ui/react/switch',
            '@base-ui/react/toggle',
            '@base-ui/react/toggle-group',
            '@base-ui/react/tooltip',
            '@base-ui/react/use-render',
            '@better-auth/passkey/client',
            '@tanstack/react-query',
            '@testing-library/jest-dom/vitest',
            '@testing-library/react',
            '@tftt/airfin-core',
            '@videojs/media/dom',
            '@videojs/react',
            '@videojs/react/i18n',
            '@videojs/react/media/hlsjs-video',
            '@videojs/react/video',
            'better-auth/client',
            'better-auth/client/plugins',
            'class-variance-authority',
            'clsx',
            'cmdk',
            'dayjs',
            'dayjs/locale/zh-cn',
            'dayjs/plugin/relativeTime',
            'foliate-js/epubcfi.js',
            'foliate-js/footnotes.js',
            'foliate-js/overlayer.js',
            'foliate-js/view.js',
            'i18next',
            'lucide-react',
            'pdfjs-dist',
            'qrcode.react',
            'react',
            'react-dom',
            'react-dom/client',
            'react-i18next',
            'react-router',
            'react/jsx-dev-runtime',
            'sonner',
            'tailwind-merge',
            'zod',
          ],
        },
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
            additionalExports: {
              DownloaderHub: 'DurableObject',
              DriveRelay: 'DurableObject',
              LiveHub: 'DurableObject',
            },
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
          setupFiles: [
            './server/api-tests/file-background-guard.ts',
            './server/api-tests/file-network-guard.ts',
            './server/api-tests/start-each-test-empty.ts',
          ],
          isolate: false,
        },
        resolve: { alias },
      },
    ],
  },
})
