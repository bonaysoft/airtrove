import { movie, upstream } from '@server/test-support/guangya-mobile-pan123-tianyi-fixtures'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DriveError } from './client'
import { pan123WebDrive as drive123 } from './pan123-web'

const token = 'account.token.secret'
const opened = { code: 'link-id', passcode: 'code' }
const ok = (data: unknown) => ({ code: 0, data })

afterEach(() => vi.useRealTimers())

async function refusal(...responses: unknown[]) {
  const { context } = upstream(token, ...responses)
  const share = await drive123(context).openShare(opened)
  const error = await share.save('0', [movie], '12').then(
    () => null,
    (thrown: unknown) => thrown,
  )
  if (!(error instanceof DriveError)) throw new Error(`expected a DriveError, got ${String(error)}`)
  return error
}

function causeOf(error: DriveError): string {
  return error.cause instanceof Error ? error.cause.message : ''
}

describe('a refused 123pan share save [spec: cloud-drives/share-save-refusal-named]', () => {
  it('saves a share file once 123pan confirms the copy task', async () => {
    vi.useFakeTimers()
    const { context } = upstream(token, ok({ taskID: 't' }), ok({ status: 1 }), ok({ status: 2 }))
    const share = await drive123(context).openShare(opened)
    const saving = share.save('0', [movie], '12')
    await vi.runAllTimersAsync()
    await expect(saving).resolves.toBeUndefined()
  })

  it('names an out-of-space refusal with its own code and message', async () => {
    const error = await refusal({ code: 5113, message: '空间不足，请扩容后再试' })
    expect(error.reason).toBe('rejected')
    expect(error.detail).toBe('123pan: the drive is out of space.')
    expect(causeOf(error)).toContain('5113')
    expect(causeOf(error)).toContain('空间不足')
  })

  it('names a file-too-large refusal from the copy task poll', async () => {
    const error = await refusal(ok({ taskID: 't' }), ok({ status: -1, errorCode: 5, message: '单文件大小超过限制' }))
    expect(error.reason).toBe('rejected')
    expect(error.detail).toBe('123pan: the file is larger than this account may save.')
    expect(causeOf(error)).toContain('errorCode 5')
    expect(causeOf(error)).toContain('单文件大小超过限制')
  })

  it('names an expired share refusal', async () => {
    const error = await refusal({ code: 5104, message: '分享已过期' })
    expect(error.reason).toBe('share')
    expect(error.detail).toBe('123pan: the share has expired or was cancelled.')
    expect(causeOf(error)).toContain('5104')
    expect(causeOf(error)).toContain('分享已过期')
  })

  it('keeps an unknown refusal verbatim in its cause without classifying it', async () => {
    const error = await refusal({ code: 5999, message: '某种未知错误' })
    expect(error.reason).toBe('share')
    expect(error.detail).toBeUndefined()
    expect(causeOf(error)).toBe('123pan answered code 5999: 某种未知错误')
  })

  it('redacts the sign-in token and the extraction code from a refusal', async () => {
    const error = await refusal({ code: 5999, message: 'bad token account.token.secret pwd code' })
    expect(error.reason).toBe('share')
    expect(error.detail).toBeUndefined()
    expect(causeOf(error)).not.toContain(token)
    expect(causeOf(error).slice(causeOf(error).indexOf(': '))).not.toContain('code')
    expect(causeOf(error)).toBe('123pan answered code 5999: bad token [redacted] pwd [redacted]')
  })

  it('reads a null refusal message as absent instead of an invalid answer', async () => {
    const error = await refusal({ code: 5999, message: null })
    expect(error.reason).toBe('share')
    expect(error.detail).toBeUndefined()
    expect(causeOf(error)).toBe('123pan answered code 5999')
  })

  it('names the task, its last status and the number of checks when the copy task never finishes', async () => {
    vi.useFakeTimers()
    const error = await (async () => {
      const { context } = upstream(
        token,
        ok({ taskID: 'task-9' }),
        ok({ status: 1 }),
        ok({ status: 1 }),
        ok({ status: 1 }),
        ok({ status: 1 }),
        ok({ status: 1 }),
      )
      const share = await drive123(context).openShare(opened)
      const saving = share.save('0', [movie], '12').then(
        () => null,
        (thrown: unknown) => thrown,
      )
      await vi.runAllTimersAsync()
      return saving
    })()
    expect(error).toBeInstanceOf(DriveError)
    const drive = error as DriveError
    expect(drive.reason).toBe('pending')
    expect(causeOf(drive)).toBe('123pan copy task task-9 was still at status 1 after 5 checks')
  })
})

describe('a refused 123pan download [spec: cloud-drives/download-refusal-named]', () => {
  const downloading = (...responses: unknown[]) => drive123(upstream(token, ...responses).context).download(movie)

  it('names the code and message 123pan answered', async () => {
    await expect(downloading({ code: 5113, message: '单文件大小超过限制 account.token.secret' })).rejects.toMatchObject(
      {
        reason: 'rejected',
        detail: '123pan answered code 5113: 单文件大小超过限制 [redacted]',
      },
    )
  })

  it('names the status its download host answered', async () => {
    const DownloadUrl = 'https://cdn.123pan.cn/file?sig=secret'
    await expect(downloading(ok({ DownloadUrl }), new Response(null, { status: 403 }))).rejects.toMatchObject({
      reason: 'rejected',
      detail: '123pan answered the download with HTTP 403',
    })
  })

  it('still says the sign-in ended when it did', async () => {
    await expect(downloading({ code: 401, message: 'expired' })).rejects.toMatchObject({ reason: 'authorization' })
  })
})
