import type { TitleAvailability } from '@shared/types/views'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render } from '@testing-library/react'
import { HttpHandler, HttpResponse, http } from 'msw'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { Toaster } from 'sonner'
import { TooltipProvider } from '@/shared/ui/tooltip'
import '@/app/i18n'
import type { RequestHandler } from 'msw'
import { appRoutes } from '@/app/router'
import type { SessionUser } from '@/shared/lib/identity'
import { paged } from '@/test/paged'

type SessionBody = Record<string, unknown> | (() => Record<string, unknown>)

export interface MockApi {
  use: (...handlers: RequestHandler[]) => void
  listHandlers: () => ReadonlyArray<unknown>
}

export function renderRoutes(
  server: MockApi,
  path: string,
  { role = 'admin', session }: { role?: SessionUser['role']; session?: SessionBody } = {},
) {
  const serves = (path: string) =>
    server.listHandlers().some((handler) => handler instanceof HttpHandler && handler.info.path === path)
  if (!serves('/api/config')) {
    const source = { connection: 'proxy', configured: true, proxyAvailable: true }
    server.use(
      http.get('/api/config', () =>
        HttpResponse.json({
          tmdb: { ...source, language: 'en-US' },
          identity: source,
          openlibrary: source,
        }),
      ),
    )
  }
  if (!serves('/api/library-states')) {
    server.use(http.get('/api/library-states', () => HttpResponse.json(paged({ items: [] }))))
  }
  if (!serves('/auth/backdrops')) {
    server.use(http.get('/auth/backdrops', () => HttpResponse.json({ items: [] })))
  }
  if (!serves('/api/onboarding')) {
    server.use(
      http.get('/api/onboarding', () =>
        HttpResponse.json({
          required: false,
          steps: {
            downloader: { done: true, hosted: true, selfHostedCount: 0 },
            indexer: { done: true, count: 1 },
            storage: { done: true, count: 1, healthyCount: 1 },
          },
        }),
      ),
    )
  }
  if (!serves('/api/version')) {
    server.use(
      http.get('/api/version', () =>
        HttpResponse.json({
          current: '1.0.0',
          commit: null,
          updateAvailable: false,
          latest: null,
          repositoryUrl: 'https://github.com/bonaysoft/airtrove',
        }),
      ),
    )
  }
  server.use(
    http.get('/auth/session', () =>
      HttpResponse.json(
        session
          ? typeof session === 'function'
            ? session()
            : session
          : {
              user: {
                id: `${role}-1`,
                name: role === 'admin' ? 'Test Admin' : 'Test User',
                email: null,
                image: null,
                role,
                mustChangePassword: false,
              },
              passwordReset: 'administrator',
            },
      ),
    ),
  )
  if (!serves('/api/requests')) {
    server.use(
      http.get('/api/requests', () =>
        HttpResponse.json({
          items: [],
          pagination: { page: 1, pageSize: 1, totalItems: 0, totalPages: 0 },
          counts: { active: 0, completed: 0, rejected: 0, pending: 0, attention: 0 },
        }),
      ),
    )
  }
  if (!serves('/api/account/inbox/messages')) {
    server.use(
      http.get('/api/account/inbox/messages', () =>
        HttpResponse.json({
          items: [],
          unreadCount: 0,
          pagination: { page: 1, pageSize: 20, totalItems: 0, totalPages: 0 },
        }),
      ),
    )
  }
  if (!serves('/api/downloads')) {
    server.use(
      http.get('/api/downloads', () =>
        HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 1, totalItems: 0, totalPages: 0 } }),
      ),
    )
  }
  if (!serves('/api/download-overview')) {
    server.use(
      http.get('/api/download-overview', () =>
        HttpResponse.json({
          counts: { all: 0, running: 0, paused: 0, completed: 0, failed: 0, canceled: 0 },
          downloadBps: 0,
          storageUploadBps: 0,
        }),
      ),
    )
  }
  if (!serves('/api/availability')) {
    server.use(
      http.get('/api/availability', ({ request }) => {
        const keys = new URL(request.url).searchParams.get('mediaKeys')?.split(',') ?? []
        return HttpResponse.json({ items: keys.map(noAvailability) })
      }),
    )
  }
  const router = createMemoryRouter(appRoutes, { initialEntries: [path] })
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <RouterProvider router={router} />
        <Toaster />
      </TooltipProvider>
    </QueryClientProvider>,
  )
  return { ...view, router, queryClient }
}

export function noAvailability(mediaKey: string): TitleAvailability {
  return {
    mediaKey,
    kind: mediaKey.includes(':tv:') ? 'tv' : 'movie',
    state: 'none',
    versions: [],
    seasons: [],
    downloads: [],
    requests: [],
  }
}
