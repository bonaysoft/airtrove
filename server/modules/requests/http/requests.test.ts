import type { Env } from '@server/env'
import { requestBoundaryMiddleware } from '@server/kernel/protocol'
import { BookProviderError, MusicProviderError } from '@server/modules/metadata'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import type { RequestsEnv } from './env'
import { requestError } from './requests'

async function respond(error: unknown): Promise<Response> {
  const app = new Hono<RequestsEnv>()
  app.use('*', requestBoundaryMiddleware)
  app.post('/requests', (c) => requestError(c, error))
  return await app.fetch(new Request('https://app.test/requests', { method: 'POST' }), {
    PUBLIC_APP_ORIGIN: 'https://app.test',
  } as Env)
}

describe('requestError', () => {
  it('tells a member when the item’s metadata source is turned off [spec: requests/source-off-or-unknown]', async () => {
    const response = await respond(new BookProviderError('doubanbook is not configured', 503, 'provider-unavailable'))
    expect(response.status).toBe(502)
    expect(await response.json()).toMatchObject({
      type: 'https://app.test/problems/request-source-off',
      title: 'The metadata source is turned off',
      detail: expect.stringContaining('Settings › Metadata'),
    })
  })

  it('names an unknown item and keeps the source’s own message as detail [spec: requests/source-off-or-unknown]', async () => {
    const message = 'Nothing is served at this path, or the entity does not exist.'
    const response = await respond(new BookProviderError(message, 404, 'not-found'))
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({
      type: 'https://app.test/problems/request-item-unknown',
      title: 'The item is not known to its source',
      detail: message,
    })
  })

  it('keeps a transient metadata failure as upstream-unavailable', async () => {
    const response = await respond(new MusicProviderError('AirMeta music unavailable', 502, 'MUSIC_DETAIL_FAILED'))
    expect(response.status).toBe(502)
    expect(await response.json()).toMatchObject({
      type: 'https://app.test/problems/upstream-unavailable',
      detail: expect.stringContaining('try again'),
    })
  })
})
