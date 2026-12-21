import { upstream } from '@server/test-support/drive-request-upstream'
import { describe, expect, it, vi } from 'vitest'
import { driveJson, requestDrive, upstreamDetail } from './drive-request'

describe('drive responses', () => {
  it('keeps safe provider error details while redacting credentials and URL queries [spec: cloud-drives/providers]', () => {
    expect(upstreamDetail({ code: 41001, message: 'upload rejected', token: 'private-token' })).toBe(
      '41001: upload rejected',
    )
    expect(upstreamDetail('<Error><Code>EntityTooLarge</Code><Message>too big</Message></Error>')).toBe(
      'EntityTooLarge',
    )
    expect(upstreamDetail({ message: 'authorization=private-token https://provider.test/path?secret=one' })).toBe(
      'authorization=[redacted] https://provider.test/path',
    )
    expect(upstreamDetail({ data: { error_code: 32004, error_msg: 'file too large' } })).toContain('file too large')
  })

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

  it('includes a safe response detail when a provider refuses a request', async () => {
    const { context } = upstream(
      'token',
      new Response(JSON.stringify({ code: 41001, message: 'upload rejected' }), { status: 400 }),
    )
    await expect(
      requestDrive(context.fetch, new URL('https://drive.test/upload'), { method: 'POST' }),
    ).rejects.toMatchObject({
      reason: 'rejected',
      detail: '41001: upload rejected',
    })
  })

  it('[spec: cloud-drives/providers] ignores blank detail fields and reads alternate provider error keys', () => {
    expect(upstreamDetail({ message: '   ', code: 41001 })).toBe('41001')
    expect(upstreamDetail({ message: '', code: 41001 })).toBe('41001')
    expect(upstreamDetail({ message: '  ' })).toBeUndefined()
    expect(upstreamDetail({ errmsg: 'quota exceeded' })).toBe('quota exceeded')
    expect(upstreamDetail({ desc: 'folder missing' })).toBe('folder missing')
  })
})
