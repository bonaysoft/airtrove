import type { Env } from '@server/env'
import { MetadataBusyError, MetadataPendingError } from '@server/kernel/errors'
import { metadataCooldownUntil, noteMetadataBusy } from '@server/modules/metadata'
import { fulfilRequest } from '@server/modules/requests/usecases/request-fulfilment'
import worker from '@server/worker'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@server/composition', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/composition')>()),
  resolveRuntimeEnv: async (env: Env) => env,
}))
vi.mock('@server/modules/metadata', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/modules/metadata')>()),
  metadataCooldownUntil: vi.fn(async () => null),
  noteMetadataBusy: vi.fn(async () => false),
}))
vi.mock('@server/modules/requests/usecases/request-fulfilment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/modules/requests/usecases/request-fulfilment')>()),
  fulfilRequest: vi.fn(async () => undefined),
}))

const executionContext = {
  passThroughOnException: vi.fn(),
  waitUntil: vi.fn(),
} as unknown as ExecutionContext

function createEnv() {
  const assetsFetch = vi.fn(async () => new Response('frontend asset'))
  const env = {
    ASSETS: { fetch: assetsFetch },
    PUBLIC_APP_ORIGIN: 'https://app.test',
    authSecret: 'unit-test-better-auth-secret-0123456789abcdef',
    connectorCredentialsSecret: 'unit-test-connector-credentials-secret-0123456789',
    downloadResourceRefSecret: 'unit-test-download-resource-ref-secret-0123456789',
    settings: { mailFrom: null, trakt: null, musicAutoTagging: false, stremioLiveStreamLimit: 2 },
  } as unknown as Env

  return { assetsFetch, env }
}

describe('worker fetch routing', () => {
  it('leaves the old protected resource metadata URL to the static assets', async () => {
    const { assetsFetch, env } = createEnv()

    await worker.fetch(new Request('https://app.test/.well-known/oauth-protected-resource/api'), env, executionContext)

    expect(assetsFetch).toHaveBeenCalledOnce()
  })

  it('routes the Stremio addon through the application', async () => {
    const { assetsFetch, env } = createEnv()

    const response = await worker.fetch(new Request('https://app.test/stremio/x/manifest.json'), env, executionContext)

    expect(response.status).toBe(401)
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(assetsFetch).not.toHaveBeenCalled()
  })

  it('routes frontend paths through the asset binding', async () => {
    const { assetsFetch, env } = createEnv()
    const request = new Request('https://app.test/library')

    const response = await worker.fetch(request, env, executionContext)

    expect(await response.text()).toBe('frontend asset')
    expect(assetsFetch).toHaveBeenCalledOnce()
    expect(assetsFetch).toHaveBeenCalledWith(request)
  })
})

describe('queued work while AirMeta is busy [spec: metadata/busy-pauses-background-work]', () => {
  beforeEach(() => vi.clearAllMocks())

  function queued() {
    const send = vi.fn(async () => undefined)
    const { env } = createEnv()
    const message = {
      body: { type: 'request_fulfilment', requestId: 'request-1' },
      ack: vi.fn(),
      retry: vi.fn(),
    }
    const batch = { messages: [message], retryAll: vi.fn() } as unknown as MessageBatch<never>
    return { env: { ...env, JOBS: { send } } as unknown as Env, message, batch, send }
  }

  it('sends work that reads AirMeta again for when the cooldown ends, without reading it', async () => {
    const { env, message, batch, send } = queued()
    vi.mocked(metadataCooldownUntil).mockResolvedValueOnce(Date.now() + 45_000)
    await worker.queue(batch, env)
    expect(fulfilRequest).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledExactlyOnceWith(message.body, { delaySeconds: expect.any(Number) })
    const [, options] = send.mock.calls[0] as unknown as [unknown, { delaySeconds: number }]
    expect(options.delaySeconds).toBeGreaterThanOrEqual(44)
    expect(message.ack).toHaveBeenCalledOnce()
    expect(message.retry).not.toHaveBeenCalled()
  })

  it('clamps an old cooldown and retries only the message when re-sending fails', async () => {
    const { env, message, send } = queued()
    const other = { ...message, body: { type: 'retired_job' }, ack: vi.fn() }
    const batch = { messages: [message, other], retryAll: vi.fn() } as unknown as MessageBatch<never>
    vi.mocked(metadataCooldownUntil).mockResolvedValueOnce(Date.now() + 999_999_000)
    send.mockRejectedValueOnce(new Error('queue unavailable'))
    await worker.queue(batch, env)
    expect(send).toHaveBeenCalledExactlyOnceWith(message.body, { delaySeconds: 43_200 })
    expect(message.ack).not.toHaveBeenCalled()
    expect(message.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 43_200 })
    expect(other.ack).toHaveBeenCalledOnce()
    expect(batch.retryAll).not.toHaveBeenCalled()
  })

  it('starts a synced song independently of the AirMeta cooldown and requeues an individual metadata wait', async () => {
    const { env, message, batch, send } = queued()
    Object.assign(message.body, { directSong: true })
    vi.mocked(fulfilRequest).mockRejectedValueOnce(new MetadataPendingError(17))
    await worker.queue(batch, env)
    expect(fulfilRequest).toHaveBeenCalledOnce()
    expect(metadataCooldownUntil).not.toHaveBeenCalled()
    expect(noteMetadataBusy).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledExactlyOnceWith(message.body, { delaySeconds: 17 })
    expect(message.ack).toHaveBeenCalledOnce()
  })

  it('defers the message, spending no retry, when its work is told AirMeta is busy', async () => {
    const { env, message, batch, send } = queued()
    vi.mocked(fulfilRequest).mockRejectedValueOnce(new MetadataBusyError(60))
    vi.mocked(noteMetadataBusy).mockResolvedValueOnce(true)
    vi.mocked(metadataCooldownUntil)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(Date.now() + 60_000)
    await worker.queue(batch, env)
    expect(fulfilRequest).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledOnce()
    expect(message.ack).toHaveBeenCalledOnce()
    expect(message.retry).not.toHaveBeenCalled()
  })
})
