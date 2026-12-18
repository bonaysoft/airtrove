import { MiB } from '@server/test-support/guangya-mobile-pan123-tianyi-fixtures'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DriveError } from './client'
import { metadataText, parseJson, scopedParts, waitForConfirmation } from './guangya-mobile-pan123-tianyi'

afterEach(() => vi.useRealTimers())

describe('Drive metadata and confirmation', () => {
  it('[spec: cloud-drives/providers] preserves exact signed IDs and rejects malformed or rounded numeric literals', () => {
    expect(parseJson('[-9223372036854775808, 9007199254740991, 1.5, null]')).toEqual([
      '-9223372036854775808',
      Number.MAX_SAFE_INTEGER,
      1.5,
      null,
    ])
    for (const raw of ['{', '1e20', '9007199254740992.1']) {
      expect(() => parseJson(raw)).toThrow(new DriveError('invalid'))
    }
  })

  it('[spec: cloud-drives/providers] decodes split UTF-8 characters at the exact four MiB metadata limit', async () => {
    const name = new TextEncoder().encode('影')
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(name.subarray(0, 1))
        controller.enqueue(name.subarray(1))
        controller.enqueue(new Uint8Array(4 * MiB - name.length).fill(32))
        controller.close()
      },
    })
    const text = await metadataText(new Response(body))
    expect(text.length).toBe(4 * MiB - 2)
    expect(text.trim()).toBe('影')
  })

  it('[spec: cloud-drives/providers] checks immediately and backs off between pending confirmations', async () => {
    vi.useFakeTimers().setSystemTime(0)
    const checks: number[] = []
    const confirmed = waitForConfirmation(async () => {
      checks.push(Date.now())
      return checks.length === 5
    })
    expect(checks).toEqual([0])
    await vi.runAllTimersAsync()
    await confirmed
    expect(checks).toEqual([0, 250, 750, 1500, 2500])
  })

  it('[spec: cloud-drives/uploads] checks a headerless signed URL for literal and escaped plus signs in a bearer token', () => {
    const token = 'account+token=='
    const grant = {
      partNumber: 1,
      method: 'PUT' as const,
      url: 'https://cdn.123pan.cn/file?sig=limited',
      expiresAt: 1_800_000_600_000,
    }
    expect(scopedParts([grant], token)).toEqual([grant])
    for (const value of [token, encodeURIComponent(token)]) {
      expect(() => scopedParts([{ ...grant, url: `${grant.url}&key=${value}` }], token)).toThrow(
        new DriveError('invalid'),
      )
    }
  })
})
