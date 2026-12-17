import { MetadataBusyError } from '@server/kernel/errors'
import { describe, expect, it, vi } from 'vitest'
import { createAirMetaArtworkCheck } from './airmeta-artwork'
import { createAirMetaTransport } from './airmeta-transport'

const origin = 'https://airmeta.test'
const id = '01a27d59-7375-71df-b87e-44511c2ac5d0'
const cover = `${origin}/api/music/albums/${id}/cover`
const portrait = `${origin}/api/music/artists/${id}/portrait`
const version = 'a'.repeat(32)
const headers = { ETag: `"${version}"`, 'Content-Type': 'image/jpeg' }

function fixture(response: Response) {
  const send = vi.fn<typeof fetch>().mockResolvedValue(response)
  return { send, check: createAirMetaArtworkCheck({ origin, fetch: send }) }
}

describe('AirMeta artwork validation', () => {
  it('checks the identity endpoint and ignores a different resource’s validator', async () => {
    const { send, check } = fixture(new Response(null, { headers }))
    await expect(check('album', id, `${portrait}?v=${version}`)).resolves.toEqual({
      status: 'verified',
      url: `${cover}?v=${version}`,
    })
    expect(send).toHaveBeenCalledWith(
      new URL(cover),
      expect.objectContaining({ method: 'HEAD', headers: {}, redirect: 'manual' }),
    )
    await expect(check('album', '../foo', null)).rejects.toThrow('canonical AirMeta id')
    expect(send).toHaveBeenCalledOnce()
  })

  it('uses the stored version only for an exact address and accepts a conditional 304', async () => {
    const { send, check } = fixture(new Response(null, { status: 304 }))
    const current = `${portrait}?v=${version}`
    await expect(check('artist', id, current)).resolves.toEqual({ status: 'verified', url: current })
    expect(send).toHaveBeenCalledWith(
      new URL(portrait),
      expect.objectContaining({ headers: { 'If-None-Match': headers.ETag } }),
    )
    await expect(check('artist', id, null)).resolves.toEqual({ status: 'unavailable' })
  })

  it.each([
    [404, {}, 'missing'],
    [502, {}, 'unavailable'],
    [200, { ...headers, ETag: '"bad"' }, 'unavailable'],
    [200, { ...headers, 'Content-Type': 'text/html' }, 'unavailable'],
    [302, headers, 'unavailable'],
  ] as const)('rejects an unverified response (%i, %j)', async (status, fields, expected) => {
    const { check } = fixture(new Response(null, { status, headers: fields }))
    expect(await check('artist', id, null)).toEqual({ status: expected })
  })

  it('keeps conditional headers and rate limits through the registered transport', async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '3600' } }))
      .mockResolvedValueOnce(new Response(null, { headers: { ...headers, 'X-Cache': 'STALE' } }))
    const check = createAirMetaArtworkCheck(
      createAirMetaTransport(origin, async () => ({ instanceId: 'test', license: null }), {
        send,
        signProof: async () => '',
      }),
    )
    const current = `${cover}?v=${version}`
    await expect(check('album', id, current)).resolves.toEqual({ status: 'verified', url: current })
    const sent = new Headers(send.mock.calls[0]![1]?.headers)
    expect(sent.get('If-None-Match')).toBe(headers.ETag)
    expect(sent.get('X-Instance-Id')).toBe('test')
    await expect(check('album', id, current)).rejects.toEqual(new MetadataBusyError(3600))
    await expect(check('album', id, current)).resolves.toEqual({ status: 'unavailable' })
  })

  it.each([429, 503])('respects a %i cooldown even on a bodyless HEAD response', async (status) => {
    const { check } = fixture(new Response(null, { status, headers: { 'Retry-After': '42' } }))
    await expect(check('album', id, null)).rejects.toEqual(new MetadataBusyError(42))
  })
})
