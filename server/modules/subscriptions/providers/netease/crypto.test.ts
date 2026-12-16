import { createDecipheriv } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { encryptEapi, encryptWeapi, randomHex } from './crypto'

afterEach(() => vi.restoreAllMocks())

async function aesCbcDecrypt(value: string, keyValue: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(keyValue), 'AES-CBC', false, ['decrypt'])
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-CBC', iv: new TextEncoder().encode('0102030405060708') },
    key,
    Uint8Array.from(atob(value), (character) => character.charCodeAt(0)),
  )
  return new TextDecoder().decode(decrypted)
}

describe('Netease request encryption', () => {
  it('seals an EAPI payload with its path and digest under the EAPI key', () => {
    const sealed = encryptEapi('/api/test', { value: 'airtrove' })

    expect(sealed).toMatch(/^[0-9A-F]+$/)
    const decipher = createDecipheriv('aes-128-ecb', 'e82ckenh8dichen8', new Uint8Array(0))
    const plain = Buffer.concat([decipher.update(Buffer.from(sealed, 'hex')), decipher.final()]).toString('utf8')
    const [path, text, digest] = plain.split('-36cd479b6b5-')
    expect(path).toBe('/api/test')
    expect(JSON.parse(text as string)).toEqual({ value: 'airtrove' })
    expect(digest).toMatch(/^[0-9a-f]{32}$/)
  })

  it('seals a WEAPI payload twice, the second time under a random key it wraps with RSA', async () => {
    vi.spyOn(crypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView | null>(array: T) => {
      if (array instanceof Uint8Array) array.fill(0)
      return array
    })

    const { params, encSecKey } = await encryptWeapi({ uid: '32953014' })

    const secret = 'a'.repeat(16)
    const inner = await aesCbcDecrypt(params, secret)
    expect(JSON.parse(await aesCbcDecrypt(inner, '0CoJUm6Qyw8W8jud'))).toEqual({ uid: '32953014' })
    expect(encSecKey).toMatch(/^[0-9a-f]{256}$/)
  })

  it('makes random hex of twice the bytes asked for', () => {
    expect(randomHex(16)).toMatch(/^[0-9a-f]{32}$/)
  })
})
