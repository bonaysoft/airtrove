import { encryptEapi, encryptWeapi } from '@server/modules/subscriptions/providers/netease'
import { describe, expect, it } from 'vitest'

describe('Netease request encryption in workerd', () => {
  it('encrypts an EAPI payload with AES-128-ECB', () => {
    const encrypted = encryptEapi('/api/test', { value: 'workerd' })

    expect(encrypted).toMatch(/^[0-9A-F]+$/)
    expect(encrypted.length).toBeGreaterThan(0)
  })

  it('encrypts a WEAPI payload with its RSA-wrapped key', async () => {
    const { params, encSecKey } = await encryptWeapi({ uid: '32953014' })

    expect(params).toMatch(/^[A-Za-z0-9+/]+=*$/)
    expect(encSecKey).toMatch(/^[0-9a-f]{256}$/)
  })
})
