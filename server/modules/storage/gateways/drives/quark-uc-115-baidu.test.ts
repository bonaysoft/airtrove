import { upstream } from '@server/test-support/quark-uc-115-baidu-upstream'
import { describe, expect, it, vi } from 'vitest'
import { driveJson, requestDrive } from './quark-uc-115-baidu'

describe('drive responses', () => {
  it('[spec: cloud-drives/providers] rejects malformed JSON without exposing the response or losing large numeric ids', async () => {
    await expect(driveJson(new Response('{"id":1934779007199254751,"size":17}'))).resolves.toEqual({
      id: '1934779007199254751',
      size: 17,
    })
    await expect(driveJson(new Response('private response'))).rejects.toMatchObject({
      name: 'DriveError',
      message: 'The drive returned an invalid response.',
      reason: 'invalid',
    })
  })

  it('[spec: cloud-drives/providers] exposes a redirect only to a manual HEAD probe and reports sign-in failures even on HEAD', async () => {
    const url = new URL('https://d.pcs.baidu.com/file')
    const redirect = () => new Response(null, { status: 302, headers: { Location: 'https://cdn.baidupcs.com/file' } })
    const cancel = vi.fn(async () => {
      throw new Error('private cancellation error')
    })
    const { context, calls } = upstream(
      'token',
      redirect(),
      new Response(new ReadableStream({ cancel }), {
        status: 302,
        headers: { Location: 'https://cdn.baidupcs.com/file' },
      }),
      redirect(),
      new Response(null, { status: 401 }),
    )
    const probe = { method: 'HEAD', redirect: 'manual' } as const
    await expect(requestDrive(context.fetch, url, probe)).resolves.toMatchObject({ status: 302 })
    await expect(requestDrive(context.fetch, url, { method: 'GET', redirect: 'manual' })).rejects.toMatchObject({
      reason: 'rejected',
    })
    expect(cancel).toHaveBeenCalledOnce()
    await expect(requestDrive(context.fetch, url, { method: 'HEAD' })).rejects.toMatchObject({ reason: 'rejected' })
    await expect(requestDrive(context.fetch, url, probe)).rejects.toMatchObject({ reason: 'authorization' })
    expect(calls.every((call) => call.redirect === 'manual')).toBe(true)
  })
})
