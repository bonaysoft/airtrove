import type { Env } from '@server/env'
import { ResourceNotFoundError } from '@server/kernel/errors'
import { createMemorySiteSettings } from '@server/modules/platform'
import { decryptConnectorPayload, encryptConnectorPayload } from '@server/modules/platform/domain/connector-credentials'
import { createMemoryJobsRepo } from '@server/modules/platform/testing'
import { describe, expect, it, vi } from 'vitest'
import type {
  ConnectorLoginAttemptRecord,
  ConnectorRecord,
  TraktDevicePoll,
  TraktGateway,
  TraktLibrary,
} from '../ports'
import type { Deps } from './deps'
import { readTraktTitles, requireTrakt, TraktNotConfiguredError } from './trakt'
import { checkTraktLogin, startTraktLogin } from './trakt-login'

const SECRET = 'connector-secret-0123456789abcdef0123456789'
const env = { connectorCredentialsSecret: SECRET } as Env

const emptyLibrary: TraktLibrary = { watchlist: [], watched: [], inProgress: [], lists: [] }

function traktDeps(trakt: Partial<TraktGateway> | null, library: TraktLibrary = emptyLibrary) {
  const attempts = new Map<string, ConnectorLoginAttemptRecord>()
  const connectors = new Map<string, ConnectorRecord>()
  const syncs: string[] = []
  const jobsRepo = createMemoryJobsRepo()
  const polls: TraktDevicePoll[] = []
  const gateway: TraktGateway = {
    startDeviceLogin: async () => ({
      deviceCode: 'device-secret',
      userCode: 'ABCD1234',
      verificationUrl: 'https://trakt.tv/activate',
      expiresIn: 600,
      interval: 5,
    }),
    pollDeviceLogin: async () => polls.shift() ?? { status: 'pending' },
    refresh: async () => ({
      accessToken: 'access-2',
      refreshToken: 'refresh-2',
      expiresAt: '2099-01-01T00:00:00.000Z',
    }),
    account: async () => ({ username: 'saltbo', name: 'Saltbo', avatarUrl: null }),
    library: async () => library,
    ...trakt,
  }
  const deps = {
    trakt: trakt === null ? undefined : gateway,
    musicPlatforms: new Map(),
    musicProfileSources: new Map(),
    connectorLoginAttemptsRepo: {
      create: async (record: ConnectorLoginAttemptRecord) => void attempts.set(record.id, record),
      get: async (userId: string, id: string) => {
        const record = attempts.get(id)
        return record?.userId === userId ? record : null
      },
      update: async (_userId: string, id: string, patch: Partial<ConnectorLoginAttemptRecord>) => {
        const next = { ...(attempts.get(id) as ConnectorLoginAttemptRecord), ...patch }
        attempts.set(id, next)
        return next
      },
    },
    connectorsRepo: {
      list: async (userId: string) => [...connectors.values()].filter((item) => item.userId === userId),
      findByKind: async (userId: string, kind: string) =>
        [...connectors.values()].find((item) => item.userId === userId && item.kind === kind) ?? null,
      get: async (userId: string, id: string) => {
        const record = connectors.get(id)
        return record?.userId === userId ? record : null
      },
      save: async (userId: string, kind: string, input: Partial<ConnectorRecord>) => {
        const current = [...connectors.values()].find((item) => item.userId === userId && item.kind === kind)
        const record = {
          ...input,
          id: current?.id ?? `connector-${kind}`,
          userId,
          kind,
          lastSyncedAt: null,
          lastError: null,
          lastResult: null,
          createdAt: 'c',
          updatedAt: 'u',
        } as ConnectorRecord
        connectors.set(record.id, record)
        return record
      },
      updateState: async (_userId: string, id: string, input: Partial<ConnectorRecord>) => {
        const next = {
          ...(connectors.get(id) as ConnectorRecord),
          ...Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)),
        }
        connectors.set(id, next)
        return next
      },
      updateCredentials: async (id: string, credentialsEncrypted: string) => {
        connectors.set(id, { ...(connectors.get(id) as ConnectorRecord), credentialsEncrypted })
      },
      markSynced: async () => {},
    },
    jobsRepo,
    jobQueue: {
      send: async (jobId: string) =>
        void syncs.push((jobsRepo.rows.get(jobId)?.payload as { connectorId: string }).connectorId),
    },
    siteSettings: createMemorySiteSettings(),
  }
  return { deps: deps as never as Deps, attempts, connectors, syncs, polls }
}

describe('connecting Trakt', () => {
  it('refuses to start when the instance has no Trakt app', async () => {
    const { deps } = traktDeps(null)
    await expect(startTraktLogin(deps, env, 'user-1')).rejects.toBeInstanceOf(TraktNotConfiguredError)
  })

  it('shows a code, waits for the member, then saves the connector with encrypted tokens', async () => {
    const { deps, attempts, connectors, syncs, polls } = traktDeps({})
    const login = await startTraktLogin(deps, env, 'user-1')
    expect(login).toMatchObject({
      status: 'pending',
      userCode: 'ABCD1234',
      verificationUrl: 'https://trakt.tv/activate',
      interval: 5,
      connector: null,
    })
    expect(JSON.stringify(login)).not.toContain('device-secret')
    expect(attempts.get(login.id)?.stateEncrypted).not.toContain('device-secret')

    await expect(checkTraktLogin(deps, env, 'user-1', login.id)).resolves.toMatchObject({ status: 'pending' })
    polls.push({ status: 'slow_down' })
    await expect(checkTraktLogin(deps, env, 'user-1', login.id)).resolves.toMatchObject({ interval: 10 })

    polls.push({
      status: 'authorized',
      tokens: { accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: '2099-01-01T00:00:00.000Z' },
    })
    const connected = await checkTraktLogin(deps, env, 'user-1', login.id)
    expect(connected).toMatchObject({
      status: 'connected',
      connector: { kind: 'trakt', displayName: 'Saltbo', externalAccountId: 'saltbo', requestPolicy: 'save' },
    })
    expect(JSON.stringify(connected)).not.toContain('access-1')
    const record = connectors.get('connector-trakt') as ConnectorRecord
    expect(record.credentialsEncrypted).not.toContain('access-1')
    await expect(decryptConnectorPayload(SECRET, record.credentialsEncrypted as string)).resolves.toMatchObject({
      accessToken: 'access-1',
    })
    expect(syncs).toEqual(['connector-trakt'])
    await expect(checkTraktLogin(deps, env, 'user-1', login.id)).resolves.toMatchObject({ status: 'connected' })
  })

  it('ends a sign-in the member denied or let expire', async () => {
    const { deps, polls, attempts } = traktDeps({})
    const denied = await startTraktLogin(deps, env, 'user-1')
    polls.push({ status: 'denied' })
    await expect(checkTraktLogin(deps, env, 'user-1', denied.id)).resolves.toMatchObject({ status: 'denied' })
    await expect(checkTraktLogin(deps, env, 'user-1', denied.id)).resolves.toMatchObject({ status: 'expired' })

    const late = await startTraktLogin(deps, env, 'user-1')
    attempts.set(late.id, {
      ...(attempts.get(late.id) as ConnectorLoginAttemptRecord),
      expiresAt: '2000-01-01T00:00:00Z',
    })
    await expect(checkTraktLogin(deps, env, 'user-1', late.id)).resolves.toMatchObject({ status: 'expired' })
    await expect(checkTraktLogin(deps, env, 'user-2', late.id)).rejects.toBeInstanceOf(ResourceNotFoundError)
  })
})

describe('reading Trakt', () => {
  async function connected(library: TraktLibrary, expiresAt = '2099-01-01T00:00:00.000Z') {
    const fixture = traktDeps({}, library)
    const connector = await fixture.deps.connectorsRepo.save('user-1', 'trakt', {
      externalAccountId: 'saltbo',
      displayName: 'Saltbo',
      avatarUrl: null,
      settings: {},
      credentialsEncrypted: await encryptConnectorPayload(SECRET, {
        accessToken: 'access-1',
        refreshToken: 'refresh-1',
        expiresAt,
      }),
      status: 'connected',
      enabled: true,
    })
    return { ...fixture, connector }
  }

  it('lists the watchlist, lists and series in progress as saved, and the history as watched [spec: imports/trakt-sync]', async () => {
    const library: TraktLibrary = {
      watchlist: [{ kind: 'movie', tmdbId: 1, at: '2026-11-01T00:00:00.000Z' }],
      inProgress: [{ kind: 'tv', tmdbId: 2, at: null }],
      lists: [{ name: 'Mine', items: [{ kind: 'movie', tmdbId: 3, at: null }] }],
      watched: [{ kind: 'movie', tmdbId: 4, at: '2026-10-01T00:00:00.000Z' }],
    }
    const { deps, connector } = await connected(library)
    const read = vi.spyOn(deps.trakt as TraktGateway, 'library')
    await expect(readTraktTitles(deps, env, connector)).resolves.toEqual([
      { kind: 'movie', tmdbId: 1, status: 'saved', at: '2026-11-01T00:00:00.000Z' },
      { kind: 'tv', tmdbId: 2, status: 'saved', at: null },
      { kind: 'movie', tmdbId: 3, status: 'saved', at: null },
      { kind: 'movie', tmdbId: 4, status: 'watched', at: '2026-10-01T00:00:00.000Z' },
    ])
    expect(read).toHaveBeenCalledWith('access-1')
  })

  it('refreshes an expiring token and stores the new one encrypted', async () => {
    const { deps, connectors, connector } = await connected(emptyLibrary, new Date(Date.now() + 60_000).toISOString())
    const read = vi.spyOn(deps.trakt as TraktGateway, 'library')
    await readTraktTitles(deps, env, connector)
    expect(read).toHaveBeenCalledWith('access-2')
    const stored = connectors.get(connector.id)?.credentialsEncrypted as string
    expect(stored).not.toContain('access-2')
    await expect(decryptConnectorPayload(SECRET, stored)).resolves.toMatchObject({ refreshToken: 'refresh-2' })
  })

  it('needs the instance’s Trakt app and the member’s session', async () => {
    const { connector } = await connected(emptyLibrary)
    await expect(readTraktTitles(traktDeps(null).deps, env, connector)).rejects.toBeInstanceOf(TraktNotConfiguredError)
    const { deps } = traktDeps({})
    expect(requireTrakt(deps)).toBe(deps.trakt)
    await expect(readTraktTitles(deps, env, { ...connector, credentialsEncrypted: null })).rejects.toThrow(
      'Trakt session expired.',
    )
  })
})
