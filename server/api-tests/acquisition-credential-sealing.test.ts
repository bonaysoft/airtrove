import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import { sealStoredCredentials } from '@server/modules/acquisition'
import { describe, expect, it } from 'vitest'
import { sessionCookie, sessionInsert } from './sessions'

async function seedUnsealedRows() {
  const now = Date.now()
  const token = crypto.randomUUID()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, name, email, role, disabled, created_at, updated_at)
       VALUES ('admin-user', 'Admin', 'admin@app.test', 'admin', 0, ?, ?)`,
    ).bind(now, now),
    sessionInsert(env.DB, 'admin-user', token),
    env.DB.prepare(
      `INSERT INTO indexers (id, kind, endpoint, credentials_encrypted, created_at, updated_at)
       VALUES ('indexer-plain', 'prowlarr', 'https://prowlarr.test', '{"apiKey":"prowlarr-key"}', ?, ?)`,
    ).bind(now, now),
  ])
  return sessionCookie(token)
}

async function storedCredentials() {
  const { results } = await env.DB.prepare('SELECT id, credentials_encrypted AS value FROM indexers ORDER BY id').all<{
    id: string
    value: string
  }>()
  return results
}

describe('credentials the migration left unsealed', () => {
  it('are sealed by the first request that reads them, tombstones included', async () => {
    const cookie = await seedUnsealedRows()
    const response = await app.fetch(new Request('https://app.test/api/indexers', { headers: { cookie } }), env)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ items: [{ id: 'indexer-plain' }] })

    const deps = createDeps(env)
    expect((await deps.indexersRepo.get('indexer-plain'))?.config.credentials).toEqual({ apiKey: 'prowlarr-key' })
    const stored = await storedCredentials()
    expect(stored).toHaveLength(1)
    for (const row of stored) expect(row.value).toMatch(/^v1\./u)
  })

  it('are sealed once: a second pass changes nothing', async () => {
    await seedUnsealedRows()
    const deps = createDeps(env)
    expect(await sealStoredCredentials(deps)).toEqual({ indexers: 1 })
    const sealed = await storedCredentials()
    expect(await sealStoredCredentials(createDeps(env))).toEqual({ indexers: 0 })
    expect(await storedCredentials()).toEqual(sealed)
  })
})
