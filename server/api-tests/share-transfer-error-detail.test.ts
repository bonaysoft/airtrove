import { env } from 'cloudflare:test'
import { createDeps } from '@server/composition'
import { encryptConnectorPayload } from '@server/modules/platform'
import { beforeEach, describe, expect, it } from 'vitest'

const STORAGE_ID = 'storage-detail'
const NOW = 1_800_000_000_000

async function insertStorage() {
  const sealed = await encryptConnectorPayload(env.connectorCredentialsSecret, { driveSession: 'test-token' })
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
      's3',
      'https://mock.test',
      'media',
      'auto',
      null,
      null,
      sealed,
      JSON.stringify({}),
      NOW,
      NOW,
    )
    .run()
}

function transfer(id: string) {
  return {
    id,
    requestId: null,
    indexerId: null,
    storageId: STORAGE_ID,
    mediaKey: 'tmdb:movie:9001',
    category: null,
    releaseId: `release-${id}`,
    releaseTitle: 'Film 9001',
    shareUrl: 'https://mock.test/s/abc',
    passcode: null,
    status: 'transferring' as const,
    error: null,
    progress: {},
    filedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
  }
}

beforeEach(insertStorage)

describe('a share transfer’s failure detail at rest [spec: requests/transfer-failure-named]', () => {
  it('stores the detail after the reason, reads both back and clears both on resume', async () => {
    const repo = createDeps(env).shareTransfersRepo
    if (!repo) throw new Error('expected a share transfers repo')
    expect(await repo.create(transfer('transfer-detail'))).toBe(true)

    const failed = await repo.fail('transfer-detail', 'transfer-failed', NOW, '123pan answered code 5999: X')
    expect(failed).toMatchObject({
      status: 'failed',
      error: 'transfer-failed',
      errorDetail: '123pan answered code 5999: X',
    })

    const raw = await env.DB.prepare('SELECT error FROM share_transfers WHERE id = ?')
      .bind('transfer-detail')
      .first<{ error: string | null }>()
    expect(raw?.error).toBe('transfer-failed: 123pan answered code 5999: X')

    const read = await repo.findById('transfer-detail')
    expect(read).toMatchObject({ error: 'transfer-failed', errorDetail: '123pan answered code 5999: X' })

    const resumed = await repo.resume('transfer-detail', failed?.updatedAt ?? NOW)
    expect(resumed).toMatchObject({ status: 'transferring', error: null, errorDetail: null })
  })

  it('reads a bare failure with no detail and an unknown failure name as transfer-failed', async () => {
    const repo = createDeps(env).shareTransfersRepo
    if (!repo) throw new Error('expected a share transfers repo')
    expect(await repo.create(transfer('transfer-bare'))).toBe(true)
    expect(await repo.create(transfer('transfer-garbage'))).toBe(true)
    await env.DB.prepare('UPDATE share_transfers SET status = ?, error = ? WHERE id = ?')
      .bind('failed', 'transfer-failed', 'transfer-bare')
      .run()
    await env.DB.prepare('UPDATE share_transfers SET status = ?, error = ? WHERE id = ?')
      .bind('failed', 'garbage: text', 'transfer-garbage')
      .run()

    expect(await repo.findById('transfer-bare')).toMatchObject({ error: 'transfer-failed', errorDetail: null })
    expect(await repo.findById('transfer-garbage')).toMatchObject({ error: 'transfer-failed', errorDetail: 'text' })
  })
})
