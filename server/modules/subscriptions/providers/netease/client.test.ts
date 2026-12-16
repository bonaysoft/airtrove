import { afterEach, describe, expect, it, vi } from 'vitest'
import { eapiRequest, neteaseError, weapiRequest } from './client'

afterEach(() => vi.unstubAllGlobals())

function serve(status = 200) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return Response.json({ code: 200 }, { status })
  })
  return calls
}

describe('Netease requests', () => {
  it('posts a WEAPI request to music.163.com with its sealed form', async () => {
    const calls = serve()

    expect(await weapiRequest('/weapi/user/playlist', { uid: '1' })).toEqual({ code: 200 })

    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('https://music.163.com/weapi/user/playlist')
    const form = calls[0]?.init.body as URLSearchParams
    expect([...form.keys()]).toEqual(['params', 'encSecKey'])
  })

  it('posts an EAPI request to the interface host as the desktop client, with its device cookies', async () => {
    const calls = serve()

    expect(await eapiRequest('/api/v6/playlist/detail', { id: '1' })).toEqual({ code: 200 })

    expect(calls[0]?.url).toBe('https://interface.music.163.com/eapi/v6/playlist/detail')
    const headers = calls[0]?.init.headers as Record<string, string>
    expect(headers.Cookie).toMatch(/^NMTID=[0-9a-f]{32}; /)
    expect(headers.Cookie).toContain('os=pc')
    expect((calls[0]?.init.body as URLSearchParams).get('params')).toMatch(/^[0-9A-F]+$/)
  })

  it('fails on an answer that is not OK', async () => {
    serve(503)

    await expect(weapiRequest('/weapi/user/playlist', {})).rejects.toThrow('Netease request failed: 503')
    await expect(eapiRequest('/api/v6/playlist/detail', {})).rejects.toThrow('Netease request failed: 503')
  })

  it('names the code and message of a refused answer', () => {
    expect(neteaseError('Netease refused', { code: 404, message: 'gone' })).toBe('Netease refused (code 404: gone).')
    expect(neteaseError('Netease refused', {})).toBe('Netease refused (code unknown).')
  })
})
