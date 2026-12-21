import { env } from 'cloudflare:test'
import { createDeps, storageCredentialsSecret } from '@server/composition'
import { sealStoredSharePasscodes, transferShareRelease } from '@server/modules/acquisition'
import { encryptConnectorPayload } from '@server/modules/platform'
import type { ShareFile, StorageGateway } from '@server/modules/storage'
import type { IndexerSearchItem } from '@shared/types/acquisition'
import { beforeEach, describe, expect, it } from 'vitest'

const STORAGE_ID = 'storage-1'
const STORAGE_KIND = 's3'
const USER_ID = 'sealing-member'
const NOW = Date.now()

const MOVIE_FILE: ShareFile = { id: 'file-1', path: 'Film 9001 (2026) 1080p.mkv', sizeBytes: 4 * 1024 ** 3 }

function shareRelease(overrides: Partial<IndexerSearchItem> = {}): IndexerSearchItem {
  return {
    id: 'share-abc',
    downloadTarget: null,
    title: 'Film 9001 (2026) 1080p WEB-DL H.264',
    fileName: null,
    indexer: 'AirIndex',
    size: 4_000_000_000,
    seeders: 0,
    leechers: null,
    files: 1,
    protocol: 'cloudshare',
    publishDate: null,
    downloadUrl: 'https://mock.test/s/share-abc',
    magnetUrl: null,
    infoUrl: null,
    infoHash: null,
    categories: ['Movies'],
    categoryIds: [2000],
    indexerFlags: [],
    imdbId: null,
    tmdbId: 9001,
    tvdbId: null,
    provider: STORAGE_KIND,
    passcode: 'pin-abc123',
    ...overrides,
  }
}

interface GatewayCall {
  url: string
  passcode?: string
}

function mockGateway(files: ShareFile[] = [MOVIE_FILE]): { gateway: StorageGateway; calls: GatewayCall[] } {
  const calls: GatewayCall[] = []
  const record = (input: { url: string; passcode?: string }) => {
    calls.push({ url: input.url, ...(input.passcode === undefined ? {} : { passcode: input.passcode }) })
  }
  const gateway: StorageGateway = {
    async probe() {},
    async createMultipartUpload() {
      return { providerUploadId: 'up', partSizeBytes: 1, partCount: 1 }
    },
    async presignUploadPart() {
      return {
        partNumber: 1,
        url: 'https://s3.mock.test/part-1',
        method: 'PUT' as const,
        expiresAt: Date.now() + 60_000,
      }
    },
    async completeMultipartUpload() {
      return { etag: null }
    },
    async abortMultipartUpload() {},
    async listFiles() {
      return { files: [], cursor: null }
    },
    async locateUpload(_config, objectKey) {
      return objectKey
    },
    shareDigests: ['md5'],
    async listShareFiles(_config, input) {
      record(input)
      return files
    },
    async transferShare(_config, input) {
      record(input)
    },
  }
  return { gateway, calls }
}

async function insertStorage() {
  const sealed = await encryptConnectorPayload(storageCredentialsSecret(env), {
    accessKeyId: 'test-access-key',
    secretAccessKey: 'test-secret-key',
  })
  await env.DB.prepare(
    `INSERT INTO storages
       (id, name, kind, endpoint, bucket, region, prefix, capacity_bytes, credentials_encrypted, options_json,
        is_default, is_enabled, health_status, health_message, health_checked_at, failed_check_count,
        is_failure_alerted, created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 'online', NULL, NULL, 0, 0, ?, ?, NULL)`,
  )
    .bind(
      STORAGE_ID,
      'Mock',
      STORAGE_KIND,
      'https://mock.test',
      'media',
      'auto',
      null,
      null,
      sealed,
      JSON.stringify({ directories: { movie: 'Movies' } }),
      NOW,
      NOW,
    )
    .run()
}

function transferDeps(gateway: StorageGateway) {
  const deps = createDeps(env)
  deps.storageGateways = { ...(deps.storageGateways ?? {}), [STORAGE_KIND]: gateway }
  deps.events = { publish: async () => undefined }
  return deps
}

async function transfer(release: IndexerSearchItem, gateway: StorageGateway): Promise<string> {
  const { transferId } = await transferShareRelease(transferDeps(gateway), storageCredentialsSecret(env), {
    requestId: null,
    indexerId: null,
    mediaKey: 'tmdb:movie:9001',
    release,
    targetStorageId: STORAGE_ID,
  })
  return transferId
}

async function storedPasscode(id: string): Promise<string | null> {
  const row = await env.DB.prepare('SELECT passcode_encrypted AS value FROM share_transfers WHERE id = ?')
    .bind(id)
    .first<{ value: string | null }>()
  return row?.value ?? null
}

async function allStoredPasscodes(): Promise<Record<string, string | null>> {
  const { results } = await env.DB.prepare(
    'SELECT id, passcode_encrypted AS value FROM share_transfers ORDER BY id',
  ).all<{
    id: string
    value: string | null
  }>()
  return Object.fromEntries(results.map((row) => [row.id, row.value]))
}

function legacyRow(input: {
  id: string
  passcode: string | null
  requestId?: string | null
  deletedAt?: number | null
}): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO share_transfers
       (id, request_id, indexer_id, storage_id, media_key, category, release_id, release_title, share_url,
        passcode_encrypted, status, error, progress_json, filed_at, created_at, updated_at, deleted_at)
     VALUES (?, ?, NULL, ?, 'tmdb:movie:9001', NULL, ?, 'Film 9001', 'https://mock.test/s/legacy', ?, 'completed', NULL, '{}',
       NULL, ?, ?, ?)`,
  ).bind(
    input.id,
    input.requestId ?? null,
    STORAGE_ID,
    `release-${input.id}`,
    input.passcode,
    NOW,
    NOW,
    input.deletedAt ?? null,
  )
}

beforeEach(async () => {
  await insertStorage()
  await env.DB.prepare(
    `INSERT INTO users (id, name, email, role, disabled, created_at, updated_at)
     VALUES (?, ?, ?, 'user', 0, ?, ?)`,
  )
    .bind(USER_ID, 'Sealing Member', 'sealing@app.test', NOW, NOW)
    .run()
})

describe('a share’s extraction code at rest', () => {
  it('is sealed in a transfer and still opens the share with it [spec: requests/share-passcode-sealed]', async () => {
    const { gateway, calls } = mockGateway()
    const id = await transfer(shareRelease({ passcode: 'pin-abc123' }), gateway)

    const stored = await storedPasscode(id)
    expect(stored).toMatch(/^v1\./u)
    expect(stored).not.toContain('pin-abc123')
    expect(calls).toEqual([
      { url: 'https://mock.test/s/share-abc', passcode: 'pin-abc123' },
      { url: 'https://mock.test/s/share-abc', passcode: 'pin-abc123' },
    ])
    const record = await createDeps(env).shareTransfersRepo?.findById(id)
    expect(record?.passcode).toBe('pin-abc123')
  })

  it('stores nothing for a share without an extraction code or with an empty one [spec: requests/share-passcode-sealed]', async () => {
    const { gateway } = mockGateway()
    const withoutPasscode = shareRelease()
    delete withoutPasscode.passcode
    const unguarded = await transfer(withoutPasscode, gateway)
    expect(await storedPasscode(unguarded)).toBeNull()
    expect((await createDeps(env).shareTransfersRepo?.findById(unguarded))?.passcode).toBeNull()

    const deps = createDeps(env)
    const empty = {
      id: 'transfer-empty',
      requestId: null,
      indexerId: null,
      storageId: STORAGE_ID,
      mediaKey: 'tmdb:movie:9001',
      category: null,
      releaseId: 'release-empty',
      releaseTitle: 'Film 9001',
      shareUrl: 'https://mock.test/s/empty',
      passcode: '',
      status: 'transferring' as const,
      error: null,
      progress: {},
      filedAt: null,
      createdAt: NOW,
      updatedAt: NOW,
    }
    expect(await deps.shareTransfersRepo?.create(empty)).toBe(true)
    expect(await storedPasscode(empty.id)).toBeNull()
    expect((await deps.shareTransfersRepo?.findById(empty.id))?.passcode).toBeNull()
  })

  it('seals plain extraction codes an earlier version stored, tombstones included, once [spec: requests/share-passcode-sealed]', async () => {
    const sealer = createDeps(env).secretSealer
    const kept = await sealer.seal('kept-pin')
    await env.DB.batch([
      legacyRow({ id: 'legacy-plain', passcode: 'old-pin' }),
      legacyRow({ id: 'legacy-empty', passcode: '' }),
      legacyRow({ id: 'legacy-none', passcode: null }),
      legacyRow({ id: 'legacy-sealed', passcode: kept }),
      legacyRow({ id: 'legacy-gone', passcode: 'gone-pin', deletedAt: NOW }),
    ])

    expect(await sealStoredSharePasscodes(createDeps(env))).toBe(3)

    const stored = await allStoredPasscodes()
    expect(stored['legacy-plain']).toMatch(/^v1\./u)
    expect(stored['legacy-gone']).toMatch(/^v1\./u)
    expect(stored['legacy-empty']).toBeNull()
    expect(stored['legacy-none']).toBeNull()
    expect(stored['legacy-sealed']).toBe(kept)
    expect(Object.values(stored)).not.toContain('')
    expect(JSON.stringify(stored)).not.toContain('old-pin')
    expect(JSON.stringify(stored)).not.toContain('gone-pin')

    const deps = createDeps(env)
    expect((await deps.shareTransfersRepo?.findById('legacy-plain'))?.passcode).toBe('old-pin')
    expect((await deps.shareTransfersRepo?.findById('legacy-sealed'))?.passcode).toBe('kept-pin')
    expect((await deps.shareTransfersRepo?.findById('legacy-empty'))?.passcode).toBeNull()
    expect((await deps.shareTransfersRepo?.findById('legacy-none'))?.passcode).toBeNull()
    expect(await deps.shareTransfersRepo?.findById('legacy-gone')).toBeNull()

    expect(await sealStoredSharePasscodes(createDeps(env))).toBe(0)
    expect(await allStoredPasscodes()).toEqual(stored)
  })

  it('reads an unopenable extraction code as none without throwing, and leaves it for the sealing pass [spec: requests/share-passcode-sealed]', async () => {
    const requestId = crypto.randomUUID()
    await env.DB.prepare(
      `INSERT INTO requests (id, requested_by_user_id, item_id, work_key, media_key, status, created_at, updated_at)
       VALUES (?, ?, NULL, 'Movie:tmdb:9001', 'tmdb:movie:9001', 'approved', ?, ?)`,
    )
      .bind(requestId, USER_ID, NOW, NOW)
      .run()
    await env.DB.batch([
      legacyRow({ id: 'legacy-garbage', passcode: 'v1.garbage', requestId }),
      legacyRow({ id: 'legacy-other', passcode: 'v1.garbage', requestId }),
    ])

    const deps = createDeps(env)
    expect((await deps.shareTransfersRepo?.findById('legacy-garbage'))?.passcode).toBeNull()
    const listed = await deps.shareTransfersRepo?.listForRequest(requestId)
    expect(listed).toHaveLength(2)
    expect(listed?.map((record) => record.passcode)).toEqual([null, null])

    expect(await sealStoredSharePasscodes(createDeps(env))).toBe(0)
    expect(await storedPasscode('legacy-garbage')).toBe('v1.garbage')
  })
})

describe('a listed search’s extraction codes', () => {
  it('are sealed in the snapshot and opened again for a listed release [spec: requests/share-passcode-sealed]', async () => {
    const deps = createDeps(env)
    const id = crypto.randomUUID()
    const releases = [
      { id: 'share:1', item: shareRelease({ id: 'share-1', passcode: 'pin-search' }) },
      { id: 'torrent:1', item: torrentItem() },
    ]
    await deps.releaseSearchesRepo.save({
      id,
      userId: USER_ID,
      querySignature: '{"q":"Film 9001"}',
      releases,
      expiresAt: new Date(NOW + 3_600_000).toISOString(),
      createdAt: new Date(NOW).toISOString(),
    })

    const raw = await env.DB.prepare('SELECT items_json AS value FROM release_searches WHERE id = ?')
      .bind(id)
      .first<{ value: string }>()
    expect(raw?.value).not.toContain('pin-search')
    expect(raw?.value).not.toContain('"passcode"')

    const read = await createDeps(env).releaseSearchesRepo.get(USER_ID, id, NOW)
    expect(read?.releases).toEqual(releases)
    const found = await createDeps(env).releaseSearchesRepo.findRelease(USER_ID, 'share:1', NOW)
    expect(found?.item).toEqual(releases[0].item)
    const foundTorrent = await createDeps(env).releaseSearchesRepo.findRelease(USER_ID, 'torrent:1', NOW)
    expect(foundTorrent?.item).toEqual(releases[1].item)
  })

  it('reads a snapshot whose sealed extraction code cannot be opened without a passcode [spec: requests/share-passcode-sealed]', async () => {
    const id = crypto.randomUUID()
    const item = shareRelease({ id: 'share-broken' })
    delete item.passcode
    const stored = { ...item, passcodeEncrypted: 'v1.garbage' } as IndexerSearchItem
    await env.DB.prepare(
      `INSERT INTO release_searches (id, user_id, query_signature, items_json, expires_at, created_at, updated_at)
       VALUES (?, ?, '{"q":"Film 9001"}', ?, ?, ?, ?)`,
    )
      .bind(id, USER_ID, JSON.stringify([{ id: 'share:broken', item: stored }]), NOW + 3_600_000, NOW, NOW)
      .run()

    const deps = createDeps(env)
    const read = await deps.releaseSearchesRepo.get(USER_ID, id, NOW)
    const readItem = read?.releases[0]?.item
    expect(readItem).toBeDefined()
    expect(readItem && 'passcode' in readItem).toBe(false)
    expect(readItem && 'passcodeEncrypted' in readItem).toBe(false)
    const found = await deps.releaseSearchesRepo.findRelease(USER_ID, 'share:broken', NOW)
    expect(found?.item).toBeDefined()
    expect(found && 'passcode' in found.item).toBe(false)
  })
})

describe('the share transfers table', () => {
  it('keeps the extraction code only in a column named for being encrypted [spec: requests/share-passcode-sealed]', async () => {
    const { results } = await env.DB.prepare('PRAGMA table_info(share_transfers)').all<{ name: string }>()
    const columns = results.map((column) => column.name)
    expect(columns).toContain('passcode_encrypted')
    expect(columns).not.toContain('passcode')
  })
})

function torrentItem(): IndexerSearchItem {
  const item = shareRelease({ id: 'torrent-1' })
  delete item.passcode
  delete item.provider
  return {
    ...item,
    protocol: 'torrent',
    downloadUrl: null,
    magnetUrl: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567',
  }
}
