import { describe, expect, it } from 'vitest'
import { InvalidShareSourceTokenError, issueShareSourceToken, verifyShareSourceToken } from './share-source-token'

const SECRET = '0123456789abcdef0123456789abcdef'
const NOW = 1_800_000_000_000
const CLAIMS = {
  downloadId: 'd1',
  downloaderId: 'node-1',
  fileId: 'file-1',
  filePath: 'Film (2026).mkv',
  fileSizeBytes: 4,
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('=', '')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
}

async function signedAsV1Token(payload: string): Promise<string> {
  const encoded = base64Url(new TextEncoder().encode(payload))
  const keyBytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`share-source-token:v1:${SECRET}`))
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(encoded))
  return `shs_${encoded}.${base64Url(new Uint8Array(sig))}`
}

describe('share source tokens [spec: requests/share-downloads]', () => {
  it('carries the download, node and file it was issued for until it expires', async () => {
    const token = await issueShareSourceToken(SECRET, CLAIMS, NOW, 60_000)
    expect(token.startsWith('shs_')).toBe(true)
    expect(await verifyShareSourceToken(SECRET, token, NOW + 59_999)).toEqual({ ...CLAIMS, exp: NOW + 60_000 })
    await expect(verifyShareSourceToken(SECRET, token, NOW + 60_000)).rejects.toThrow(
      'The share source token has expired.',
    )
  })

  it('refuses a token of another kind or of the wrong shape', async () => {
    const token = await issueShareSourceToken(SECRET, CLAIMS, NOW)
    for (const malformed of [token.replace('shs_', 'upl_'), 'shs_no-signature', 'shs_.signature', `${token}.extra`]) {
      await expect(verifyShareSourceToken(SECRET, malformed, NOW)).rejects.toBeInstanceOf(InvalidShareSourceTokenError)
    }
  })

  it('refuses a payload that was tampered with after signing', async () => {
    const token = await issueShareSourceToken(SECRET, CLAIMS, NOW)
    const [payload, sig] = token.slice('shs_'.length).split('.')
    const other = await issueShareSourceToken(SECRET, { ...CLAIMS, fileId: 'file-2' }, NOW)
    const otherPayload = other.slice('shs_'.length).split('.')[0]
    expect(otherPayload).not.toBe(payload)
    await expect(verifyShareSourceToken(SECRET, `shs_${otherPayload}.${sig}`, NOW)).rejects.toBeInstanceOf(
      InvalidShareSourceTokenError,
    )
  })

  it('refuses a correctly signed token that does not carry share-source claims', async () => {
    const valid = { ...CLAIMS, exp: NOW + 60_000, purpose: 'share-source' }
    for (const payload of [
      'not json',
      'null',
      JSON.stringify({ ...valid, purpose: 'upload' }),
      JSON.stringify({ ...valid, fileSizeBytes: -1 }),
      JSON.stringify({ ...valid, fileSizeBytes: 1.5 }),
      JSON.stringify({ ...valid, fileId: 7 }),
      JSON.stringify({ ...valid, exp: 'tomorrow' }),
    ]) {
      await expect(verifyShareSourceToken(SECRET, await signedAsV1Token(payload), NOW)).rejects.toBeInstanceOf(
        InvalidShareSourceTokenError,
      )
    }
    expect(await verifyShareSourceToken(SECRET, await signedAsV1Token(JSON.stringify(valid)), NOW)).toEqual({
      ...CLAIMS,
      exp: NOW + 60_000,
    })
  })

  it('refuses to sign or check without a configured secret', async () => {
    await expect(issueShareSourceToken('short', CLAIMS, NOW)).rejects.toThrow(
      'Share source token signing secret is not configured.',
    )
    const token = await issueShareSourceToken(SECRET, CLAIMS, NOW)
    await expect(verifyShareSourceToken('', token, NOW)).rejects.toThrow(
      'Share source token signing secret is not configured.',
    )
  })
})
