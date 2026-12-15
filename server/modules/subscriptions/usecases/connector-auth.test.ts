import type { Env } from '@server/env'
import type { MusicPlatform } from '@server/modules/acquisition'
import type { MusicPlatformAuth, MusicSourceRecord } from '@server/modules/acquisition/ports'
import { decryptConnectorPayload } from '@server/modules/platform/domain/connector-credentials'
import { describe, expect, it, vi } from 'vitest'
import type { ConnectorLoginAttemptRecord } from '../ports'
import {
  getConnectorChallengeResponse,
  getMusicSourceSignIn,
  listConnectorProviders,
  processConnectorLoginPoll,
  startMusicSourceSignIn,
  submitConnectorChallengeResponse,
} from './connector-auth'
import type { Deps } from './deps'

const secret = 'test-connector-secret-with-32-chars!'
const env = { connectorCredentialsSecret: secret } as Env

function fakePlatform(auth: Omit<MusicPlatformAuth, 'modes'>): MusicPlatform {
  return {
    id: 'fake-music',
    capabilities: ['profiles', 'download'],
    accountAuth: { modes: ['device', 'sms'], ...auth },
    open: () => {
      throw new Error('Not used by connector auth tests.')
    },
  }
}

describe('music source sign-in', () => {
  const qr = {
    type: 'qr' as const,
    url: 'https://fake.test/qr',
    purpose: 'login' as const,
    progress: 'waiting_scan' as const,
    expiresAt: '2099-01-01T00:00:00.000Z',
  }
  const connected = {
    status: 'connected' as const,
    credentials: ['MUSIC_U=paid-account'],
    account: { externalAccountId: '7', displayName: 'Household VIP', avatarUrl: 'https://img.test/a.jpg' },
  }

  it('saves the administrator account as the instance music source, never as a connector', async () => {
    const f = loginFixture(
      fakePlatform({
        start: async () => ({ status: 'pending', state: { key: 'qr-key' }, challenge: qr }),
        continue: async () => connected,
      }),
    )
    const started = await startMusicSourceSignIn(f.deps, env, 'admin-1', {
      platform: 'fake-music',
      method: 'device',
      input: {},
    })
    expect(started).toMatchObject({ attempt: { status: 'pending', challenge: qr }, source: null })
    expect(f.record()?.purpose).toBe('music_source')
    expect(f.enqueue).toHaveBeenCalledWith({ userId: 'admin-1', attemptId: started.attempt.id }, 2)

    await processConnectorLoginPoll(f.deps, env, {
      type: 'connector_login_poll',
      userId: 'admin-1',
      attemptId: started.attempt.id,
    })
    expect(f.saveSource).toHaveBeenCalledWith(
      expect.objectContaining({ platform: 'fake-music', externalAccountId: '7', displayName: 'Household VIP' }),
    )
    const saved = f.saveSource.mock.calls[0]?.[0] as { credentialsEncrypted: string }
    expect(saved.credentialsEncrypted).not.toContain('paid-account')
    await expect(decryptConnectorPayload(secret, saved.credentialsEncrypted)).resolves.toEqual(['MUSIC_U=paid-account'])

    const read = await getMusicSourceSignIn(f.deps, 'admin-1', started.attempt.id)
    expect(read).toMatchObject({
      attempt: { status: 'connected' },
      source: { platform: 'fake-music', displayName: 'Household VIP', status: 'connected', enabled: true },
    })
  })

  it('refuses a service that cannot download songs', async () => {
    const f = loginFixture({
      ...fakePlatform({ start: vi.fn(), continue: vi.fn() }),
      capabilities: ['profiles'],
    })
    await expect(
      startMusicSourceSignIn(f.deps, env, 'admin-1', { platform: 'fake-music', method: 'device', input: {} }),
    ).rejects.toThrow('cannot serve as a music source')
  })

  it('returns a failed QR exchange immediately without saving a source or queuing another poll', async () => {
    const f = loginFixture(
      fakePlatform({
        start: async () => ({ status: 'pending', state: { key: 'qr-key' }, challenge: qr }),
        continue: async () => ({ status: 'failed' }),
      }),
    )
    const started = await startMusicSourceSignIn(f.deps, env, 'admin-1', {
      platform: 'fake-music',
      method: 'device',
      input: {},
    })
    await expect(
      processConnectorLoginPoll(f.deps, env, {
        type: 'connector_login_poll',
        userId: 'admin-1',
        attemptId: started.attempt.id,
      }),
    ).resolves.toBeNull()
    await expect(getMusicSourceSignIn(f.deps, 'admin-1', started.attempt.id)).resolves.toMatchObject({
      attempt: { status: 'failed', challenge: null },
      source: null,
    })
    expect(f.record()?.stateEncrypted).toBeNull()
    expect(f.saveSource).not.toHaveBeenCalled()
  })
})

describe('connector authentication state machine', () => {
  it('defers a busy login lease and propagates provider failures', async () => {
    const f = loginFixture(
      fakePlatform({ start: async () => ({ status: 'expired' }), continue: async () => ({ status: 'expired' }) }),
    )
    f.deps.leases.acquire = async () => false
    const message = { type: 'connector_login_poll' as const, userId: 'user-1', attemptId: 'busy' }
    expect(await processConnectorLoginPoll(f.deps, env, message)).toBe(2)
    f.deps.leases.acquire = async () => {
      throw new Error('Lease unavailable')
    }
    await expect(processConnectorLoginPoll(f.deps, env, message)).rejects.toThrow('Lease unavailable')
  })

  it('rejects a form response after the attempt expires', async () => {
    const f = loginFixture(fakePlatform({ start: async () => ({ status: 'expired' }), continue: vi.fn() }))
    const created = await startMusicSourceSignIn(f.deps, env, 'user-1', {
      platform: 'fake-music',
      method: 'sms',
      input: {},
    })
    await expect(
      submitConnectorChallengeResponse(f.deps, env, 'user-1', created.attempt.id, { code: '123456' }),
    ).rejects.toThrow('not waiting for a form response')
  })
  it('queues QR progress on the server while GET only reads the current attempt', async () => {
    const challenge = {
      type: 'qr' as const,
      url: 'https://fake.test/qr',
      purpose: 'login' as const,
      progress: 'waiting_scan' as const,
      expiresAt: '2099-01-01T00:00:00.000Z',
    }
    const continued = vi.fn(async () => ({ status: 'pending' as const, state: { privateState: 'next' }, challenge }))
    const f = loginFixture(
      fakePlatform({
        start: async () => ({ status: 'pending', state: { privateState: 'original' }, challenge }),
        continue: continued,
      }),
    )
    const created = await startMusicSourceSignIn(f.deps, env, 'user-1', {
      platform: 'fake-music',
      method: 'device',
      input: {},
    })
    expect(f.enqueue).toHaveBeenCalledWith({ userId: 'user-1', attemptId: created.attempt.id }, 2)
    await getMusicSourceSignIn(f.deps, 'user-1', created.attempt.id)
    expect(continued).not.toHaveBeenCalled()
    expect(
      await processConnectorLoginPoll(f.deps, env, {
        type: 'connector_login_poll',
        userId: 'user-1',
        attemptId: created.attempt.id,
      }),
    ).toBe(2)
    expect(continued).toHaveBeenCalledOnce()
    expect(f.release).toHaveBeenCalledOnce()
  })

  it('records one accepted form response and does not resubmit identical retries', async () => {
    const challenge = {
      type: 'form' as const,
      action: 'submit_code',
      fields: [{ name: 'code', type: 'text' as const, required: true }],
      expiresAt: '2099-01-01T00:00:00.000Z',
    }
    const qr = {
      type: 'qr' as const,
      url: 'https://fake.test/verify',
      purpose: 'verification' as const,
      progress: 'waiting_scan' as const,
      expiresAt: '2099-01-01T00:00:00.000Z',
    }
    const continued = vi.fn(async () => ({ status: 'pending' as const, state: {}, challenge: qr }))
    const f = loginFixture(
      fakePlatform({ start: async () => ({ status: 'pending', state: {}, challenge }), continue: continued }),
    )
    const created = await startMusicSourceSignIn(f.deps, env, 'user-1', {
      platform: 'fake-music',
      method: 'sms',
      input: {},
    })
    const first = await submitConnectorChallengeResponse(f.deps, env, 'user-1', created.attempt.id, { code: '123456' })
    const second = await submitConnectorChallengeResponse(f.deps, env, 'user-1', created.attempt.id, { code: '123456' })
    expect(first.created).toBe(true)
    expect(second.created).toBe(false)
    expect(second.response).toEqual(first.response)
    expect(continued).toHaveBeenCalledOnce()
    expect(await getConnectorChallengeResponse(f.deps, 'user-1', created.attempt.id)).toEqual(first.response)
    expect(f.record()?.responseHash).not.toContain('123456')
    await expect(
      submitConnectorChallengeResponse(f.deps, env, 'user-1', created.attempt.id, { code: '654321', remember: 'yes' }),
    ).rejects.toThrow('different accepted response')
    expect(continued).toHaveBeenCalledOnce()
  })

  it('offers members a profile link on a music service, never its sign-in [spec: music/playlists/linked-by-public-profile]', () => {
    const platform = fakePlatform({
      start: async () => ({ status: 'expired' }),
      continue: async () => ({ status: 'expired' }),
    })
    const downloadOnly: MusicPlatform = { ...platform, id: 'download-only', capabilities: ['download'] }
    const deps = {
      musicPlatforms: new Map([
        ['fake-music', platform],
        ['download-only', downloadOnly],
      ]),
    } as never as Deps

    expect(listConnectorProviders(deps)).toEqual([
      {
        kind: 'fake-music',
        authModes: ['profile'],
        capabilities: ['music.playlists.read', 'music.tracks.download'],
      },
    ])
  })

  it('encrypts all provider state created by a login attempt', async () => {
    const created: { record: ConnectorLoginAttemptRecord | null } = { record: null }
    const start = vi.fn(async () => ({
      status: 'pending' as const,
      state: { deviceSecret: 'provider-private-state', phone: '13800138000' },
      challenge: {
        type: 'form' as const,
        action: 'submit_code',
        fields: [{ name: 'code', type: 'text' as const, required: true }],
        expiresAt: '2099-07-20T01:00:00.000Z',
      },
    }))
    const deps = {
      musicPlatforms: new Map([['fake-music', fakePlatform({ start, continue: async () => ({ status: 'expired' }) })]]),
      connectorLoginAttemptsRepo: {
        create: async (record: ConnectorLoginAttemptRecord) => {
          created.record = record
        },
      },
    } as never as Deps

    const result = await startMusicSourceSignIn(deps, env, 'user-1', {
      platform: 'fake-music',
      method: 'sms',
      input: { phone: '13800138000' },
    })

    expect(start).toHaveBeenCalledWith({ method: 'sms', input: { phone: '13800138000' } })
    expect(result).toMatchObject({
      source: null,
      attempt: { kind: 'fake-music', method: 'sms', status: 'pending' },
    })
    if (!created.record?.stateEncrypted) throw new Error('Encrypted provider state was not stored.')
    expect(JSON.stringify(created.record)).not.toContain('provider-private-state')
    expect(JSON.stringify(created.record)).not.toContain('13800138000')
    await expect(decryptConnectorPayload(secret, created.record.stateEncrypted)).resolves.toEqual({
      deviceSecret: 'provider-private-state',
      phone: '13800138000',
    })
  })
})

function loginFixture(platform: MusicPlatform) {
  let current: ConnectorLoginAttemptRecord | null = null
  let source: MusicSourceRecord | null = null
  const enqueue = vi.fn(async () => undefined)
  const release = vi.fn(async () => undefined)
  const saveSource = vi.fn(async (input: Parameters<Deps['musicSourcesRepo']['save']>[0]) => {
    source = {
      ...input,
      status: 'connected',
      enabled: true,
      priority: 1,
      healthMessage: null,
      healthCheckedAt: input.now,
      createdAt: input.now,
      updatedAt: input.now,
    }
    return source
  })
  const deps = {
    musicSourcesRepo: { save: saveSource, findByPlatform: async () => source },
    musicPlatforms: new Map([['fake-music', platform]]),
    connectorLoginAttemptsRepo: {
      create: async (record: ConnectorLoginAttemptRecord) => {
        current = record
      },
      get: async () => current,
      update: async (_user: string, _id: string, patch: Partial<ConnectorLoginAttemptRecord>) => {
        current = { ...(current as ConnectorLoginAttemptRecord), ...patch }
        return current
      },
    },
    connectorLoginQueue: { enqueue },
    leases: { acquire: async () => true, release },
  } as unknown as Deps
  return { deps, enqueue, release, saveSource, record: () => current }
}
