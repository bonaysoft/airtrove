import type { Env } from '@server/env'
import type { MusicPlatformProfile, MusicSourceRecord } from '@server/modules/acquisition/ports'
import { encryptConnectorPayload } from '@server/modules/platform/domain/connector-credentials'
import { createMemoryJobsRepo } from '@server/modules/platform/testing'
import { describe, expect, it, vi } from 'vitest'
import type { ConnectorRecord } from '../ports'
import type { Deps } from './deps'
import {
  findMusicProfiles,
  linkMusicProfile,
  MusicProfileNotFoundError,
  MusicProfilesUnsupportedError,
} from './music-profiles'

const secret = 'music-profile-secret-at-least-32-characters'
const env = { connectorCredentialsSecret: secret } as Env
const MEMBER = { externalAccountId: '32953014', displayName: 'Listener', avatarUrl: 'https://img.test/me.jpg' }

function fixture(
  input: {
    profiles?: MusicPlatformProfile[]
    current?: ConnectorRecord | null
    source?: MusicSourceRecord | null
  } = {},
) {
  const opened: unknown[] = []
  const findProfile = vi.fn(async (_query: string) => input.profiles ?? [MEMBER])
  const save = vi.fn(
    async (
      userId: string,
      kind: string,
      values: Parameters<Deps['connectorsRepo']['save']>[2],
    ): Promise<ConnectorRecord> => ({
      id: input.current?.id ?? 'connector-1',
      userId,
      kind,
      ...values,
      playlists: [],
      lastSyncedAt: null,
      lastError: null,
      lastResult: null,
      createdAt: '2026-12-04T00:00:00.000Z',
      updatedAt: '2026-12-04T00:00:00.000Z',
    }),
  )
  const enqueue = vi.fn(async (_jobId: string) => undefined)
  const jobsRepo = createMemoryJobsRepo()
  const deps = {
    musicIndex: { url: 'https://index.test' },
    musicPlatforms: new Map([
      [
        'netease',
        {
          id: 'netease',
          capabilities: ['profiles', 'download'],
          open: (account: unknown) => {
            opened.push(account)
            return { findProfile }
          },
        },
      ],
      ['download-only', { id: 'download-only', capabilities: ['download'], open: vi.fn() }],
    ]),
    musicSourcesRepo: { findByPlatform: async () => input.source ?? null },
    connectorsRepo: { findByKind: async () => input.current ?? null, get: async () => ({ id: 'connector-1' }), save },
    jobsRepo,
    jobQueue: { send: enqueue },
  } as never as Deps
  return { deps, opened, findProfile, save, enqueue, jobsRepo }
}

function linked(values: Partial<ConnectorRecord>): ConnectorRecord {
  return {
    id: 'connector-1',
    userId: 'user-1',
    kind: 'netease',
    externalAccountId: MEMBER.externalAccountId,
    displayName: 'Old name',
    avatarUrl: null,
    settings: { playlistSelectionRevision: 'revision-1', playlistSelectionIds: '["playlist-1"]' },
    credentialsEncrypted: null,
    status: 'connected',
    enabled: false,
    playlists: [],
    lastSyncedAt: null,
    lastError: null,
    lastResult: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...values,
  }
}

describe('music profiles', () => {
  it('finds profiles by link, id or nickname anonymously when the service has no music source', async () => {
    const f = fixture({ profiles: [MEMBER, { ...MEMBER, externalAccountId: '2', displayName: 'Listener 2' }] })
    await expect(findMusicProfiles(f.deps, env, 'netease', 'Listener')).resolves.toEqual([
      { platform: 'netease', profileId: '32953014', displayName: 'Listener', avatarUrl: 'https://img.test/me.jpg' },
      { platform: 'netease', profileId: '2', displayName: 'Listener 2', avatarUrl: 'https://img.test/me.jpg' },
    ])
    expect(f.findProfile).toHaveBeenCalledWith('Listener')
    expect(f.opened).toEqual([null])
  })

  it("reads profiles with the music source's account when one is on", async () => {
    const f = fixture({
      source: {
        id: 'source-1',
        platform: 'netease',
        externalAccountId: '7',
        displayName: 'Household VIP',
        avatarUrl: null,
        indexOrigin: 'https://index.test',
        credentialsEncrypted: await encryptConnectorPayload(secret, ['MUSIC_U=household']),
        status: 'connected',
        enabled: true,
        priority: 1,
        healthMessage: null,
        healthCheckedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    })
    await findMusicProfiles(f.deps, env, 'netease', 'https://music.163.com/#/user/home?id=32953014')
    expect(f.opened).toEqual([{ externalAccountId: '7' }])
  })

  it('refuses a service without public profiles', async () => {
    const f = fixture()
    await expect(findMusicProfiles(f.deps, env, 'download-only', 'x')).rejects.toThrow(MusicProfilesUnsupportedError)
    await expect(findMusicProfiles(f.deps, env, 'unknown', 'x')).rejects.toThrow(MusicProfilesUnsupportedError)
    await expect(linkMusicProfile(f.deps, env, 'user-1', { kind: 'download-only', profileId: '1' })).rejects.toThrow(
      MusicProfilesUnsupportedError,
    )
  })

  it('links a profile with its name and picture and no credentials, then syncs it [spec: music/playlists/linked-by-public-profile]', async () => {
    const f = fixture()
    const connector = await linkMusicProfile(f.deps, env, 'user-1', { kind: 'netease', profileId: '32953014' })
    expect(f.findProfile).toHaveBeenCalledWith('32953014')
    expect(f.save).toHaveBeenCalledWith('user-1', 'netease', {
      externalAccountId: '32953014',
      displayName: 'Listener',
      avatarUrl: 'https://img.test/me.jpg',
      settings: {},
      credentialsEncrypted: null,
      status: 'connected',
      enabled: true,
    })
    expect(connector).toMatchObject({
      kind: 'netease',
      displayName: 'Listener',
      avatarUrl: 'https://img.test/me.jpg',
      authModes: ['profile'],
      status: 'connected',
    })
    expect(f.enqueue).toHaveBeenCalledOnce()
    expect(f.jobsRepo.rows.get(f.enqueue.mock.calls[0][0])).toMatchObject({
      kind: 'subscription_check',
      status: 'queued',
      payload: { userId: 'user-1', connectorId: 'connector-1' },
    })
  })

  it('keeps the chosen playlists when the same profile is linked again, and starts over for another', async () => {
    const same = fixture({ current: linked({}) })
    await linkMusicProfile(same.deps, env, 'user-1', { kind: 'netease', profileId: '32953014' })
    expect(same.save.mock.calls[0]?.[2]).toMatchObject({
      settings: { playlistSelectionRevision: 'revision-1' },
      enabled: false,
      displayName: 'Listener',
    })

    const other = fixture({ current: linked({ externalAccountId: '99' }) })
    await linkMusicProfile(other.deps, env, 'user-1', { kind: 'netease', profileId: '32953014' })
    expect(other.save.mock.calls[0]?.[2]).toMatchObject({ settings: {}, externalAccountId: '32953014' })
  })

  it('refuses an id that names no profile, saving nothing', async () => {
    const f = fixture({ profiles: [{ ...MEMBER, externalAccountId: '1' }] })
    await expect(linkMusicProfile(f.deps, env, 'user-1', { kind: 'netease', profileId: '404' })).rejects.toThrow(
      MusicProfileNotFoundError,
    )
    expect(f.save).not.toHaveBeenCalled()
    expect(f.enqueue).not.toHaveBeenCalled()
  })
})
