import { Buffer } from 'node:buffer'
import { createCipheriv, createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { CookieCloudError } from '../../ports'
import {
  cookieCloudCredential,
  decryptCookieCloudPayload,
  extractSupportedDriveSessions,
  fetchCookieCloudSessions,
} from './cookie-cloud'

function encryptLegacy(uuid: string, password: string, payload: unknown): string {
  const baseKey = Buffer.from(
    createHash('md5').update(`${uuid}-${password}`, 'utf8').digest('hex').slice(0, 16),
    'utf8',
  )
  const salt = Buffer.from('12345678', 'ascii')
  const chunks: Buffer[] = []
  let prev: Buffer = Buffer.alloc(0)
  while (Buffer.concat(chunks).length < 48) {
    prev = createHash('md5').update(prev).update(baseKey).update(salt).digest()
    chunks.push(prev)
  }
  const derived = Buffer.concat(chunks)
  const cipher = createCipheriv('aes-256-cbc', derived.subarray(0, 32), derived.subarray(32, 48))
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(payload), 'utf8')), cipher.final()])
  return Buffer.concat([Buffer.from('Salted__', 'ascii'), salt, ciphertext]).toString('base64')
}

function encryptFixed(uuid: string, password: string, payload: unknown): string {
  const baseKey = Buffer.from(
    createHash('md5').update(`${uuid}-${password}`, 'utf8').digest('hex').slice(0, 16),
    'utf8',
  )
  const cipher = createCipheriv('aes-128-cbc', baseKey, Buffer.alloc(16, 0))
  return Buffer.concat([cipher.update(Buffer.from(JSON.stringify(payload), 'utf8')), cipher.final()]).toString('base64')
}

describe('cookie-cloud', () => {
  it('decrypts both legacy OpenSSL and aes-128-cbc-fixed CookieCloud payloads locally', () => {
    const sample = { cookie_data: { 'pan.quark.cn': [{ name: '__pus', value: 'abc' }] } }
    expect(decryptCookieCloudPayload('u1', 'p1', encryptLegacy('u1', 'p1', sample), 'legacy')).toEqual(sample)
    expect(decryptCookieCloudPayload('u1', 'p1', encryptFixed('u1', 'p1', sample), 'aes-128-cbc-fixed')).toEqual(sample)
    expect(() => decryptCookieCloudPayload('u1', 'wrong', encryptLegacy('u1', 'p1', sample), 'legacy')).toThrow(
      CookieCloudError,
    )
    expect(() => decryptCookieCloudPayload('u1', 'p1', 'short', 'legacy')).toThrow(CookieCloudError)
  })

  it('extracts only whitelisted supported cloud drive sessions and discards unrelated websites and expired cookies', () => {
    const now = 2_000_000_000_000
    const mobileRaw = Buffer.from('web:13800138000:secret-token').toString('base64')
    const sessions = extractSupportedDriveSessions(
      {
        cookie_data: {
          'github.com': [{ name: 'user_session', value: 'must-never-be-kept', domain: '.github.com' }],
          'mail.google.com': [{ name: 'SID', value: 'must-never-be-kept', domain: '.google.com' }],
          'pan.quark.cn': [
            { name: '__pus', value: 'q-pus', domain: '.quark.cn', expirationDate: now / 1000 + 3600 },
            { name: '__puus', value: 'q-puus', domain: '.quark.cn', expirationDate: now / 1000 + 3600 },
            { name: 'expired_key', value: 'old', domain: '.quark.cn', expirationDate: now / 1000 - 10 },
          ],
          'drive.uc.cn': [{ name: '__pus', value: 'uc-pus', domain: '.uc.cn' }],
          'cloud.189.cn': [{ name: 'COOKIE_LOGIN_USER', value: 'ty-user', domain: '.cloud.189.cn' }],
          '115.com': [
            { name: 'UID', value: '1', domain: '.115.com' },
            { name: 'CID', value: '2', domain: '.115.com' },
            { name: 'SEID', value: '3', domain: '.115.com' },
          ],
          'pan.baidu.com': [
            { name: 'BDUSS', value: 'bd-auth', domain: '.baidu.com' },
            { name: 'STOKEN', value: 'bd-stoken', domain: '.pan.baidu.com' },
            { name: 'UNRELATED_TRACKER', value: 'drop-me', domain: '.baidu.com' },
          ],
          'yun.139.com': [{ name: 'authorization', value: `Basic ${mobileRaw}`, domain: '.yun.139.com' }],
        },
        local_storage_data: {
          'https://bank.example.com': { secret: 'never-keep' },
          'https://www.123pan.com': { authorToken: '"jwt.token.123"', unrelated: 'drop' },
          'https://www.alipan.com': {
            token: JSON.stringify({
              access_token: 'ali-access',
              device_id: 'dev-1',
              signature: 'sig-1',
              extra_secret: 'drop',
            }),
          },
        },
      },
      now,
    )

    expect(Object.keys(sessions).sort()).toEqual([
      '115',
      '123pan',
      'aliyundrive',
      'baidu',
      'mobile',
      'quark',
      'tianyi',
      'uc',
    ])
    expect(sessions.quark?.cookie).toBe('__pus=q-pus; __puus=q-puus')
    expect(sessions.uc?.cookie).toBe('__pus=uc-pus')
    expect(sessions.tianyi?.cookie).toBe('COOKIE_LOGIN_USER=ty-user')
    expect(sessions['115']?.cookie).toBe('UID=1; CID=2; SEID=3')
    expect(sessions.baidu?.cookie).toBe('BDUSS=bd-auth; STOKEN=bd-stoken')
    expect(sessions['123pan']?.token).toBe('jwt.token.123')
    expect(sessions.mobile?.token).toBe(mobileRaw)
    expect(sessions.aliyundrive?.token).toBe(
      JSON.stringify({ access_token: 'ali-access', device_id: 'dev-1', signature: 'sig-1' }),
    )
    expect(JSON.stringify(sessions)).not.toContain('must-never-be-kept')
    expect(JSON.stringify(sessions)).not.toContain('never-keep')
    expect(JSON.stringify(sessions)).not.toContain('UNRELATED_TRACKER')
    expect(JSON.stringify(sessions)).not.toContain('expired_key')
    expect(cookieCloudCredential('quark', sessions.quark)).toBe('__pus=q-pus; __puus=q-puus')
    expect(cookieCloudCredential('123pan', sessions['123pan'])).toBe('jwt.token.123')
  })

  it('fetches encrypted CookieCloud data without sending password to the remote server', async () => {
    const encrypted = encryptLegacy('my-uuid', 'my-secret-pass', {
      cookie_data: { 'pan.quark.cn': [{ name: '__pus', value: 'ok' }] },
    })
    let seenUrl = ''
    let seenInit: RequestInit | undefined
    const sessions = await fetchCookieCloudSessions(
      { endpoint: 'https://cc.example.com/', uuid: 'my-uuid', password: 'my-secret-pass' },
      async (input, init) => {
        seenUrl = String(input)
        seenInit = init
        return new Response(JSON.stringify({ encrypted }), { status: 200 })
      },
      123456,
    )
    expect(seenUrl).toBe('https://cc.example.com/get/my-uuid')
    expect(seenUrl).not.toContain('my-secret-pass')
    expect(JSON.stringify(seenInit)).not.toContain('my-secret-pass')
    expect(sessions).toEqual({
      syncedAt: 123456,
      drives: { quark: { cookie: '__pus=ok', updatedAt: 123456 } },
    })
  })

  it('tolerates browser session cookies with null expirationDate, nameless entries, and empty localStorage', async () => {
    const encrypted = encryptLegacy('u-real', 'p-real', {
      cookie_data: {
        'unrelated.example.com': [
          { name: '', value: 'nameless', expirationDate: null },
          { name: 'sess', value: 'x', domain: null, expirationDate: null },
        ],
        'quark.cn': [{ name: '__pus', value: 'q-live', domain: '.quark.cn', expirationDate: null }],
      },
      local_storage_data: null,
    })
    const sessions = await fetchCookieCloudSessions(
      { endpoint: 'https://cc.example.com', uuid: 'u-real', password: 'p-real' },
      async () => new Response(JSON.stringify({ encrypted, crypto_type: null }), { status: 200 }),
      999,
    )
    expect(sessions).toEqual({
      syncedAt: 999,
      drives: { quark: { cookie: '__pus=q-live', updatedAt: 999 } },
    })
  })

  it('rejects invalid endpoints, 404 responses, and invalid payloads', async () => {
    await expect(
      fetchCookieCloudSessions({ endpoint: 'https://user:pass@cc.example.com', uuid: 'u', password: 'p' }),
    ).rejects.toMatchObject({ reason: 'config' })
    await expect(
      fetchCookieCloudSessions(
        { endpoint: 'https://cc.example.com', uuid: 'missing', password: 'p' },
        async () => new Response('Not Found', { status: 404 }),
      ),
    ).rejects.toMatchObject({ reason: 'not_found' })
    await expect(
      fetchCookieCloudSessions(
        { endpoint: 'https://cc.example.com', uuid: 'u', password: 'p' },
        async () => new Response('oops', { status: 502 }),
      ),
    ).rejects.toMatchObject({ reason: 'unavailable' })
  })
})
