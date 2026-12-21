import { describe, expect, it, vi } from 'vitest'
import { createLiveHubGateway } from './live-hub'

function namespace(response: Response) {
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => response)
  const ns = {
    idFromName: vi.fn((name: string) => ({ name })),
    get: vi.fn(() => ({ fetch })),
  } as unknown as DurableObjectNamespace
  return { ns, fetch }
}

describe('createLiveHubGateway', () => {
  it('posts the event and its audience to the one LiveHub and returns how many heard it', async () => {
    const { ns, fetch } = namespace(Response.json({ listeners: 2 }))

    const result = await createLiveHubGateway(ns).publish({ type: 'request.changed' }, 'members')

    expect(result).toEqual({ listeners: 2 })
    expect(ns.idFromName).toHaveBeenCalledWith('live')
    expect(fetch.mock.calls[0]?.[0]).toBe('https://live-hub.internal/publish')
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      event: { type: 'request.changed' },
      audience: 'members',
    })
  })

  it('fails when the LiveHub does not accept the event', async () => {
    const { ns } = namespace(new Response('no', { status: 500 }))

    await expect(createLiveHubGateway(ns).publish({ type: 'request.changed' }, 'members')).rejects.toThrow('HTTP 500')
  })

  it('posts a session or user close target to the one LiveHub and returns how many sockets it closed', async () => {
    const session = namespace(Response.json({ closed: 1 }))

    await expect(createLiveHubGateway(session.ns).close({ sessionId: 'session-1' })).resolves.toEqual({ closed: 1 })
    expect(session.fetch.mock.calls[0]?.[0]).toBe('https://live-hub.internal/close')
    expect(JSON.parse(String(session.fetch.mock.calls[0]?.[1]?.body))).toEqual({ sessionId: 'session-1' })

    const user = namespace(Response.json({ closed: 2 }))
    await expect(createLiveHubGateway(user.ns).close({ userId: 'user-1' })).resolves.toEqual({ closed: 2 })
    expect(user.fetch.mock.calls[0]?.[0]).toBe('https://live-hub.internal/close')
    expect(JSON.parse(String(user.fetch.mock.calls[0]?.[1]?.body))).toEqual({ userId: 'user-1' })
  })

  it('fails when the LiveHub does not accept a close', async () => {
    const { ns } = namespace(new Response('no', { status: 500 }))

    await expect(createLiveHubGateway(ns).close({ userId: 'user-1' })).rejects.toThrow('HTTP 500')
  })
})
