import { HttpResponse, http, ws } from 'msw'
import { setupServer } from 'msw/node'

const live = ws.link('ws://localhost:3000/api/live')
type LiveConnection = Parameters<Parameters<typeof live.addEventListener<'connection'>>[1]>[0]

let liveOpen = false

export function openLive(onConnection: (connection: LiveConnection) => void) {
  liveOpen = true
  return live.addEventListener('connection', onConnection)
}

export function resetLive() {
  liveOpen = false
}

export const server = setupServer(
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
  http.get('/api/storages/cookie-cloud', () =>
    HttpResponse.json({
      configured: false,
      endpoint: null,
      uuid: null,
      syncedAt: null,
      drives: [],
    }),
  ),
  http.get('/api/hash-cache-settings', () => HttpResponse.json({ isReporting: true, hitsLeft: 20 })),
  live.addEventListener('connection', ({ client }) => {
    if (!liveOpen) client.close(1011, 'down')
  }),
)
