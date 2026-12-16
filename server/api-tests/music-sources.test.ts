import { env } from 'cloudflare:test'
import { createDb } from '@server/db/client'
import { createMusicSourcesRepo } from '@server/modules/acquisition/wiring'
import { describe, expect, it } from 'vitest'

const account = (externalAccountId: string, now: number) => ({
  platform: 'netease',
  externalAccountId,
  displayName: `Account ${externalAccountId}`,
  avatarUrl: null,
  credentialsEncrypted: `v1.sealed-${externalAccountId}`,
  now,
})

describe('music sources repository in D1', () => {
  it('keeps one live source per service, which a new sign-in repairs, and soft-deletes it', async () => {
    const repo = createMusicSourcesRepo(createDb(env))
    const first = await repo.save({ id: '0190a5e0-0000-7000-8000-000000000001', ...account('7', 1_000) })
    expect(first).toMatchObject({ platform: 'netease', status: 'connected', enabled: true, priority: 1 })

    await repo.update(first.id, { status: 'reauth_required', healthMessage: 'Sign in again.' }, 2_000)
    const again = await repo.save({ id: '0190a5e0-0000-7000-8000-000000000002', ...account('8', 3_000) })
    expect(again).toMatchObject({
      id: first.id,
      externalAccountId: '8',
      status: 'connected',
      healthMessage: null,
      credentialsEncrypted: 'v1.sealed-8',
      createdAt: 1_000,
      updatedAt: 3_000,
    })

    const lateProfile = { displayName: 'Previous listener', avatarUrl: 'https://img.test/previous' }
    expect(await repo.update(first.id, lateProfile, 3_100, first.credentialsEncrypted)).toBeNull()
    expect(await repo.get(first.id)).toEqual(again)

    const profile = { displayName: 'Current listener', avatarUrl: 'https://img.test/current' }
    expect(await repo.update(first.id, profile, 3_200, again.credentialsEncrypted)).toMatchObject(profile)

    expect(await repo.update(first.id, { enabled: false, priority: 4 }, 4_000)).toMatchObject({
      enabled: false,
      priority: 4,
    })
    const indexOrigin = 'https://index.test'
    expect(await repo.update(first.id, { indexOrigin }, 4100, first.credentialsEncrypted)).toBeNull()
    expect(await repo.update(first.id, { indexOrigin }, 4200, again.credentialsEncrypted)).toMatchObject({
      indexOrigin,
      enabled: false,
      priority: 4,
      credentialsEncrypted: again.credentialsEncrypted,
    })
    expect(
      await repo.update(first.id, { indexOrigin: null, status: 'error' }, 4300, again.credentialsEncrypted),
    ).toBeNull()
    expect(await repo.get(first.id)).toMatchObject({ indexOrigin, status: 'connected' })
    expect(await repo.delete(first.id, 5_000)).toBe(true)
    expect(await repo.delete(first.id, 5_000)).toBe(false)
    expect(await repo.list()).toEqual([])
    expect(await repo.get(first.id)).toBeNull()
    const tombstone = await env.DB.prepare('SELECT deleted_at FROM music_sources WHERE id = ?').bind(first.id).first()
    expect(tombstone).toEqual({ deleted_at: 5_000 })

    const next = await repo.save({ id: '0190a5e0-0000-7000-8000-000000000003', ...account('9', 6_000) })
    expect(next.id).toBe('0190a5e0-0000-7000-8000-000000000003')
    expect((await repo.list()).map((source) => source.id)).toEqual([next.id])
  })
})
