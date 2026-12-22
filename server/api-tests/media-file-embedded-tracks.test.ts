import { env } from 'cloudflare:test'
import { Buffer } from 'node:buffer'
import { app } from '@server/app'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fileVideo } from './library-fixtures'
import { sessionCookie, sessionInsert } from './sessions'

const CREDENTIALS_SECRET = '0123456789abcdef0123456789abcdef'
const RESOURCE_REF_SECRET = 'fedcba9876543210fedcba9876543210'
const MOCK_S3_ORIGIN = 'https://s3.embedded.test'

const testEnv = {
  ...env,
  connectorCredentialsSecret: CREDENTIALS_SECRET,
  downloadResourceRefSecret: RESOURCE_REF_SECRET,
}

afterEach(() => vi.unstubAllGlobals())

function apiFetch(path: string, init?: RequestInit & { cookie?: string }) {
  const headers = new Headers(init?.headers)
  if (init?.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
  if (init?.cookie) headers.set('cookie', init.cookie)
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers }), testEnv)
}

async function signIn(label: string, role: 'admin' | 'user') {
  const userId = crypto.randomUUID()
  const token = crypto.randomUUID()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users
        (id, name, email, role, disabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
    ).bind(userId, label, `${label}@app.test`, role, Date.now(), Date.now()),
    sessionInsert(env.DB, userId, token),
  ])
  return { userId, cookie: await sessionCookie(token) }
}

function stubStorage() {
  const state = {
    bytes: Buffer.alloc(0),
    calls: [] as Array<{ start: number; end: number }>,
    fail: 0,
  }
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input)
    if (!url.startsWith(MOCK_S3_ORIGIN)) throw new Error(`Unexpected fetch ${url}`)
    const headers = new Headers(init?.headers)
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(headers.get('range') ?? '')!.map(Number)
    state.calls.push({ start, end })
    if (state.fail > 0) {
      state.fail--
      return new Response(null, { status: 500 })
    }
    return new Response(new Uint8Array(state.bytes.subarray(start, end + 1)), {
      status: 206,
      headers: { 'Content-Range': `bytes ${start}-${end}/${state.bytes.length}` },
    })
  })
  return state
}

const join = (...parts: (string | Buffer)[]) =>
  Buffer.concat(parts.map((part) => (typeof part === 'string' ? Buffer.from(part) : part)))

function idBytes(id: number): Buffer {
  if (id <= 0xff) return Buffer.from([id])
  if (id <= 0xffff) {
    const bytes = Buffer.alloc(2)
    bytes.writeUInt16BE(id)
    return bytes
  }
  if (id <= 0xffffff) {
    const bytes = Buffer.alloc(3)
    bytes.writeUIntBE(id, 0, 3)
    return bytes
  }
  const bytes = Buffer.alloc(4)
  bytes.writeUInt32BE(id)
  return bytes
}

function vintSize(size: number): Buffer {
  for (let length = 1; length <= 4; length++) {
    if (size <= 2 ** (7 * length) - 1) {
      const bytes = Buffer.alloc(length)
      let value = size
      for (let i = length - 1; i >= 0; i--) {
        bytes[i] = value % 256
        value = Math.floor(value / 256)
      }
      bytes[0] = (bytes[0] as number) | (0x80 >> (length - 1))
      return bytes
    }
  }
  throw new Error('Element too large')
}

function element(id: number, body: Buffer) {
  return join(idBytes(id), vintSize(body.length), body)
}

function uint(id: number, value: number) {
  const bytes: number[] = []
  let remaining = value
  do {
    bytes.unshift(remaining % 256)
    remaining = Math.floor(remaining / 256)
  } while (remaining > 0)
  return element(id, Buffer.from(bytes))
}

function text(id: number, value: string) {
  return element(id, Buffer.from(value, 'utf8'))
}

function trackEntry(fields: { type: number; language?: string; name?: string; isDefault?: boolean }) {
  return element(
    0xae,
    join(
      uint(0x83, fields.type),
      ...(fields.language ? [text(0x22b59c, fields.language)] : []),
      ...(fields.isDefault !== undefined ? [uint(0x88, fields.isDefault ? 1 : 0)] : []),
      ...(fields.name ? [text(0x536e, fields.name)] : []),
    ),
  )
}

function mkv(...entries: Buffer[]) {
  return join(element(0x1a45dfa3, Buffer.alloc(0)), element(0x18538067, element(0x1654ae6b, join(...entries))))
}

async function configureInstance() {
  const admin = await signIn('embedded-admin', 'admin')
  const member = await signIn('embedded-member', 'user')
  const storageRes = await apiFetch('/api/storages', {
    method: 'POST',
    cookie: admin.cookie,
    body: JSON.stringify({
      name: 'Media S3',
      kind: 's3',
      endpoint: MOCK_S3_ORIGIN,
      bucket: 'media',
      prefix: 'library',
      isDefault: true,
      credentials: { accessKeyId: 'AKIA_EMBED', secretAccessKey: 'SECRET_EMBED' },
    }),
  })
  expect(storageRes.status).toBe(201)
  const storage = (await storageRes.json()) as { id: string }
  return { admin, member, storage }
}

async function mediaFileRow(fileId: string) {
  return env.DB.prepare('SELECT updated_at, media_info FROM jf_media_files WHERE id = ?')
    .bind(fileId)
    .first<{ updated_at: number; media_info: string | null }>()
}

const JAPANESE_AUDIO = { kind: 'audio', index: 1, language: 'jpn', title: 'Original', isDefault: true, isForced: false }
const ENGLISH_AUDIO = { kind: 'audio', index: 1, language: 'eng', title: null, isDefault: true, isForced: false }

describe('embedded tracks of a media file', () => {
  it('reads the header once, keeps the tracks with the file, and preserves quality and updated_at [spec: playback/embedded-tracks-read]', async () => {
    const storage = stubStorage()
    const { member, storage: created } = await configureInstance()
    storage.bytes = mkv(trackEntry({ type: 2, language: 'jpn', name: 'Original' }))
    const file = await fileVideo({
      storageId: created.id,
      tmdbId: 550,
      mediaType: 'movie',
      fileName: 'Film.mkv',
      objectKey: 'library/Film.mkv',
      sizeBytes: storage.bytes.length,
    })
    await env.DB.prepare('UPDATE jf_media_files SET media_info = ? WHERE id = ?')
      .bind(JSON.stringify({ quality: { resolution: '1080p', source: 'webdl' } }), file.id)
      .run()
    const before = await mediaFileRow(file.id)

    const first = await apiFetch(`/api/media-files/${file.id}/embedded-tracks`, { cookie: member.cookie })
    expect(first.status).toBe(200)
    expect(first.headers.get('cache-control')).toContain('private, no-store')
    expect(((await first.json()) as { items: unknown[] }).items).toEqual([
      { kind: 'audio', index: 1, language: 'jpn', title: 'Original', isDefault: true, isForced: false },
    ])
    const reads = storage.calls.length
    expect(reads).toBeGreaterThan(0)

    const second = await apiFetch(`/api/media-files/${file.id}/embedded-tracks`, { cookie: member.cookie })
    expect(((await second.json()) as { items: unknown[] }).items).toEqual([JAPANESE_AUDIO])
    expect(storage.calls.length).toBe(reads)

    const after = await mediaFileRow(file.id)
    expect(after?.updated_at).toBe(before?.updated_at)
    expect(JSON.parse(after?.media_info ?? 'null')).toEqual({
      quality: { resolution: '1080p', source: 'webdl' },
      embeddedTracks: [JAPANESE_AUDIO],
    })
  })

  it('reads the header again after the same object is filed again', async () => {
    const storage = stubStorage()
    const { member, storage: created } = await configureInstance()
    storage.bytes = mkv(trackEntry({ type: 2, language: 'jpn', name: 'Original' }))
    const file = await fileVideo({
      storageId: created.id,
      tmdbId: 551,
      mediaType: 'movie',
      fileName: 'Film.mkv',
      objectKey: 'library/Film.mkv',
      sizeBytes: storage.bytes.length,
    })
    const first = await apiFetch(`/api/media-files/${file.id}/embedded-tracks`, { cookie: member.cookie })
    expect(((await first.json()) as { items: unknown[] }).items).toEqual([JAPANESE_AUDIO])

    storage.bytes = mkv(trackEntry({ type: 2, language: 'eng' }))
    await fileVideo({
      storageId: created.id,
      tmdbId: 551,
      mediaType: 'movie',
      fileName: 'Film.mkv',
      objectKey: 'library/Film.mkv',
      sizeBytes: storage.bytes.length,
    })
    const second = await apiFetch(`/api/media-files/${file.id}/embedded-tracks`, { cookie: member.cookie })
    expect(((await second.json()) as { items: unknown[] }).items).toEqual([ENGLISH_AUDIO])
  })

  it('returns no tracks for an unreadable header and retries a storage failure', async () => {
    const storage = stubStorage()
    const { member, storage: created } = await configureInstance()
    storage.bytes = Buffer.from('not a video header at all')
    const broken = await fileVideo({
      storageId: created.id,
      tmdbId: 552,
      mediaType: 'movie',
      fileName: 'Broken.mkv',
      objectKey: 'library/Broken.mkv',
      sizeBytes: storage.bytes.length,
    })
    const unreadable = await apiFetch(`/api/media-files/${broken.id}/embedded-tracks`, { cookie: member.cookie })
    expect(unreadable.status).toBe(200)
    expect(((await unreadable.json()) as { items: unknown[] }).items).toEqual([])
    expect((await mediaFileRow(broken.id))?.media_info).toBeNull()

    storage.bytes = mkv(trackEntry({ type: 2, language: 'eng' }))
    const file = await fileVideo({
      storageId: created.id,
      tmdbId: 553,
      mediaType: 'movie',
      fileName: 'Film.mkv',
      objectKey: 'library/Film.mkv',
      sizeBytes: storage.bytes.length,
    })
    storage.fail = 1
    const failed = await apiFetch(`/api/media-files/${file.id}/embedded-tracks`, { cookie: member.cookie })
    expect(failed.status).toBe(503)
    expect((await mediaFileRow(file.id))?.media_info).toBeNull()

    const retried = await apiFetch(`/api/media-files/${file.id}/embedded-tracks`, { cookie: member.cookie })
    expect(retried.status).toBe(200)
    expect(((await retried.json()) as { items: unknown[] }).items).toEqual([ENGLISH_AUDIO])
  })

  it('reads again when the stored tracks are corrupt', async () => {
    const storage = stubStorage()
    const { member, storage: created } = await configureInstance()
    storage.bytes = mkv(trackEntry({ type: 2, language: 'eng' }))
    const file = await fileVideo({
      storageId: created.id,
      tmdbId: 554,
      mediaType: 'movie',
      fileName: 'Film.mkv',
      objectKey: 'library/Film.mkv',
      sizeBytes: storage.bytes.length,
    })
    const corrupt = [
      JSON.stringify({ embeddedTracks: 'not a list' }),
      JSON.stringify({
        embeddedTracks: [{ kind: 'video', index: 1, language: 'eng', title: null, isDefault: true, isForced: false }],
      }),
    ]
    let reads = 0
    for (const mediaInfo of corrupt) {
      await env.DB.prepare('UPDATE jf_media_files SET media_info = ? WHERE id = ?').bind(mediaInfo, file.id).run()
      const res = await apiFetch(`/api/media-files/${file.id}/embedded-tracks`, { cookie: member.cookie })
      expect(((await res.json()) as { items: unknown[] }).items).toEqual([ENGLISH_AUDIO])
      expect(storage.calls.length).toBeGreaterThan(reads)
      reads = storage.calls.length
    }
  })

  it('returns 404 for an unknown file and 401 when signed out', async () => {
    const { member } = await configureInstance()
    const unknown = await apiFetch(`/api/media-files/${'0'.repeat(32)}/embedded-tracks`, { cookie: member.cookie })
    expect(unknown.status).toBe(404)
    const anonymous = await apiFetch(`/api/media-files/${'0'.repeat(32)}/embedded-tracks`)
    expect(anonymous.status).toBe(401)
  })
})
