import { hashSecret } from '@server/modules/identity'
import { createMemoryLeases } from '@server/modules/platform/testing'
import type { CreateDownloadInput } from '@shared/types/acquisition'
import { describe, expect, it, vi } from 'vitest'
import {
  type ConnectorHealthPatch,
  type DownloaderNodeRecord,
  type DownloaderRecord,
  type IndexerRecord,
  InvalidNodeProofError,
  type NodeProof,
  type ResolvedDownloadSource,
} from '../ports'
import type { Deps } from './deps'
import {
  authenticateNodeSession,
  checkDownloaderHealth,
  DownloaderDisabledError,
  deleteDownloader,
  getDownloader,
  getDownloaderChoice,
  getDownloaderJoinCode,
  getDownloaderNode,
  InvalidJoinCodeError,
  issueDownloaderJoinCode,
  issueJoinCode,
  joinDownloader,
  listDownloaderChoices,
  listDownloaders,
  ManagedDownloaderError,
  recordNodePresence,
  submitDownload,
  updateDownloader,
} from './downloaders'

const downloader: DownloaderRecord = {
  id: 'dl-1',
  description: 'Agent',
  kind: 'agent',
  config: { endpoint: '', credentials: {}, options: {} },
  enabled: true,
  healthStatus: 'online',
  healthMessage: null,
  healthCheckedAt: null,
  node: null,
  nodes: [],
  attachment: null,
  createdAt: '2026-06-01T00:00:00.000Z',
  updatedAt: '2026-06-01T00:00:00.000Z',
}

const indexer: IndexerRecord = {
  id: 'idx-1',
  description: 'Prowlarr',
  kind: 'prowlarr',
  config: { endpoint: 'http://prowlarr.local', credentials: { apiKey: 'k' }, options: {} },
  enabled: true,
  healthStatus: 'online',
  healthMessage: null,
  healthCheckedAt: null,
  priority: 1,
  createdAt: '2026-06-01T00:00:00.000Z',
  updatedAt: '2026-06-01T00:00:00.000Z',
}

const magnetInput: CreateDownloadInput = {
  downloaderId: 'dl-1',
  uri: 'magnet:?xt=urn:btih:abc',
  sourceType: 'magnet',
}

const torrentUrlInput: CreateDownloadInput = {
  downloaderId: 'dl-1',
  uri: 'http://prowlarr.local/1/download?link=abc',
  sourceType: 'torrent_url',
}

const httpInput: CreateDownloadInput = {
  downloaderId: 'dl-1',
  uri: 'https://app.test/api/music/tracks/track-1/content?key=temporary',
  sourceType: 'http',
}

it('keeps saved credentials private and applies nested Merge Patch without dropping sibling keys', async () => {
  let current = {
    ...downloader,
    config: {
      ...downloader.config,
      credentials: { username: 'owner', password: 'old-secret' },
      options: { dir: '/media', other: 'keep' },
    },
  } as DownloaderRecord
  const deps = {
    downloadersRepo: {
      get: async () => current,
      update: async (_id: string, input: { credentials: Record<string, string>; options: Record<string, string> }) => {
        current = { ...current, config: { ...current.config, credentials: input.credentials, options: input.options } }
        return current
      },
    },
    downloaderGateways: { agent: { supportedSourceTypes: ['http'] } },
  } as unknown as Deps
  const detail = await getDownloader(deps, current.id)
  expect(detail).not.toHaveProperty('credentials')
  expect(JSON.stringify(detail)).not.toContain('old-secret')
  expect(detail?.configuredCredentials).toEqual(['password', 'username'])
  await updateDownloader(deps, current.id, { credentials: { password: 'new-secret' }, options: { dir: null } })
  expect(current.config.credentials).toEqual({ username: 'owner', password: 'new-secret' })
  expect(current.config.options).toEqual({ other: 'keep' })
  await updateDownloader(deps, current.id, { credentials: null })
  expect(current.config.credentials).toEqual({})
})

it('applies downloader mutations against the latest record', async () => {
  const update = vi.fn(async () => downloader)
  const remove = vi.fn(async () => true)
  const deps = {
    downloadersRepo: { get: async () => downloader, update, delete: remove },
    downloaderGateways: { agent: { supportedSourceTypes: ['magnet'] } },
  } as never as Deps
  const input = { kind: 'agent' as const, endpoint: '', credentials: {}, options: {}, enabled: true }

  await expect(updateDownloader(deps, 'dl-1', input)).resolves.toMatchObject({ id: 'dl-1' })
  await expect(deleteDownloader(deps, 'dl-1')).resolves.toBe(true)
  expect(update).toHaveBeenCalledWith('dl-1', { ...input, description: 'Agent' }, downloader.updatedAt)
  expect(remove).toHaveBeenCalledWith('dl-1', downloader.updatedAt)
})

it('shows administrators every downloader and other users only enabled choices without connection details', async () => {
  const disabled = { ...downloader, id: 'dl-2', enabled: false }
  const deps = {
    downloadersRepo: {
      list: async () => [downloader, disabled],
      listEnabled: async () => [downloader],
      getEnabled: async (id: string) => (id === downloader.id ? downloader : null),
    },
    downloadsRepo: { activityByDownloader: async () => [] },
    downloaderGateways: { agent: { supportedSourceTypes: ['magnet', 'http'] } },
  } as never as Deps
  const choice = {
    id: 'dl-1',
    description: 'Agent',
    kind: 'agent',
    supportedSourceTypes: ['magnet', 'http'],
    enabled: true,
    healthStatus: 'online',
  }

  expect((await listDownloaders(deps)).map((item) => [item.id, item.endpoint])).toEqual([
    ['dl-1', ''],
    ['dl-2', ''],
  ])
  await expect(listDownloaderChoices(deps)).resolves.toEqual([choice])
  await expect(getDownloaderChoice(deps, 'dl-1')).resolves.toEqual(choice)
  await expect(getDownloaderChoice(deps, 'dl-2')).resolves.toBeNull()
})

it('asks each online agent node for its totals in one short call, and lists the rest without them', async () => {
  const node = {
    id: 'node-a',
    publicKey: { kty: 'OKP' as const, crv: 'Ed25519' as const, x: 'a' },
    keyThumbprint: 'thumb-a',
    nodeName: 'nas',
    agentVersion: '0.4.0',
    platform: 'linux/amd64',
    capabilities: ['magnet'],
    joinedAt: '2026-12-01T00:00:00.000Z',
    lastSeenAt: null,
  }
  const online = { ...downloader, node, nodes: [node] }
  const offline = { ...online, id: 'dl-off', healthStatus: 'offline' as const }
  const unjoined = { ...downloader, id: 'dl-new' }
  const hosted = { ...online, id: 'dl-hosted', kind: 'hosted' as const }
  const silent = { ...online, id: 'dl-silent' }
  const failing = { ...online, id: 'dl-failing' }
  const stat = {
    downloadSpeed: '10',
    uploadSpeed: '4',
    numActive: '1',
    numWaiting: '2',
    numStopped: '3',
    numStoppedTotal: '9',
    'airtrove.maxConcurrentTasks': '0',
  }
  const callNode = vi.fn(async (id: string) => {
    if (id === 'dl-failing') throw new Error('hub down')
    return id === 'dl-silent'
      ? { answered: false as const, reason: 'timeout' as const }
      : { answered: true as const, results: [[stat]] }
  })
  const deps = {
    downloadersRepo: { list: async () => [online, offline, unjoined, hosted, silent, failing] },
    downloadsRepo: { activityByDownloader: async () => [] },
    downloaderGateways: { agent: { supportedSourceTypes: [] }, hosted: { supportedSourceTypes: [] } },
    downloaderHub: { callNode },
  } as never as Deps

  const listed = await listDownloaders(deps, { totals: true })
  expect(Object.fromEntries(listed.map((item) => [item.id, item.totals]))).toEqual({
    'dl-1': {
      activeCount: 1,
      waitingCount: 2,
      stoppedCount: 3,
      downloadBps: 10,
      uploadBps: 4,
      diskFreeBytes: null,
      diskTotalBytes: null,
      maxConcurrentTasks: 0,
    },
    'dl-off': null,
    'dl-new': null,
    'dl-hosted': null,
    'dl-silent': null,
    'dl-failing': null,
  })
  expect(callNode.mock.calls).toEqual([
    ['dl-1', null, [{ method: 'aria2.getGlobalStat' }], 2_000],
    ['dl-silent', null, [{ method: 'aria2.getGlobalStat' }], 2_000],
    ['dl-failing', null, [{ method: 'aria2.getGlobalStat' }], 2_000],
  ])
  expect(listed[0]?.node?.capabilities).toEqual(['magnet'])

  callNode.mockClear()
  expect((await listDownloaders(deps)).some((item) => 'totals' in item)).toBe(false)
  expect(callNode).not.toHaveBeenCalled()
})

function createSubmitDeps(options: {
  matches?: boolean
  resolved?: ResolvedDownloadSource | null
  resolveError?: Error
  indexers?: IndexerRecord[]
  fileUrl?: (config: unknown, uri: string) => string
}) {
  const submit = vi.fn(async () => undefined)
  const deps = {
    downloadersRepo: {
      getEnabled: async (id: string) => (id === downloader.id ? downloader : null),
    },
    indexersRepo: {
      listEnabled: async () => options.indexers ?? [indexer],
    },
    downloaderGateways: {
      agent: { supportedSourceTypes: ['magnet', 'torrent_url', 'http'], submit },
    },
    indexerGateways: {
      prowlarr: {
        matchesDownloadUrl: () => options.matches ?? false,
        resolveDownloadSource: async () => {
          if (options.resolveError) throw options.resolveError
          return options.resolved ?? null
        },
        ...(options.fileUrl ? { fileUrl: options.fileUrl } : {}),
      },
    },
  }
  return { deps: deps as never as Deps, submit }
}

describe('submitDownload', () => {
  it('fails when the downloader is missing or disabled', async () => {
    const { deps } = createSubmitDeps({})

    await expect(submitDownload(deps, { ...magnetInput, downloaderId: 'other' })).rejects.toThrow(
      'Downloader is not available.',
    )
  })

  it('submits magnet input untouched without consulting indexers', async () => {
    const { deps, submit } = createSubmitDeps({ matches: true, resolved: { uri: 'x', sourceType: 'magnet' } })

    const result = await submitDownload(deps, magnetInput)

    expect(result).toEqual({ downloaderId: 'dl-1', status: 'submitted' })
    expect(submit).toHaveBeenCalledWith(downloader.config, magnetInput)
  })

  it('submits HTTP files directly to a compatible downloader', async () => {
    const { deps, submit } = createSubmitDeps({})

    await submitDownload(deps, httpInput)

    expect(submit).toHaveBeenCalledWith(downloader.config, httpInput)
  })

  it('rejects sources the downloader does not support', async () => {
    const deps = {
      downloadersRepo: { getEnabled: async () => downloader },
      indexersRepo: { listEnabled: async () => [] },
      downloaderGateways: { agent: { supportedSourceTypes: ['magnet', 'torrent_url'], submit: vi.fn() } },
    } as never as Deps

    await expect(submitDownload(deps, httpInput)).rejects.toThrow('agent does not support HTTP file downloads.')
  })

  it('submits the original torrent url when no indexer serves it', async () => {
    const { deps, submit } = createSubmitDeps({ matches: false })

    await submitDownload(deps, torrentUrlInput)

    expect(submit).toHaveBeenCalledWith(downloader.config, torrentUrlInput)
  })

  it('replaces the source with the resolved one from a matching indexer', async () => {
    const { deps, submit } = createSubmitDeps({
      matches: true,
      resolved: { uri: 'magnet:?xt=urn:btih:resolved', sourceType: 'magnet' },
    })

    await submitDownload(deps, torrentUrlInput)

    expect(submit).toHaveBeenCalledWith(downloader.config, {
      ...torrentUrlInput,
      uri: 'magnet:?xt=urn:btih:resolved',
      sourceType: 'magnet',
    })
  })

  it('fetches a file release with the key of the indexer that serves it [spec: indexing/releases/http-release-keyed]', async () => {
    const httpInput = { ...torrentUrlInput, sourceType: 'http' as const, uri: 'https://indexer.test/dl/song' }
    const keyed = createSubmitDeps({ matches: true, fileUrl: (_config, uri) => `${uri}?apikey=k` })
    await submitDownload(keyed.deps, httpInput)
    expect(keyed.submit).toHaveBeenCalledWith(downloader.config, {
      ...httpInput,
      uri: 'https://indexer.test/dl/song?apikey=k',
    })

    const unmatched = createSubmitDeps({ matches: false, fileUrl: () => 'never' })
    await submitDownload(unmatched.deps, httpInput)
    expect(unmatched.submit).toHaveBeenCalledWith(downloader.config, httpInput)

    const keyless = createSubmitDeps({ matches: true })
    await submitDownload(keyless.deps, httpInput)
    expect(keyless.submit).toHaveBeenCalledWith(downloader.config, httpInput)
  })

  it('fails when matching indexers exist but none can resolve the url', async () => {
    const { deps, submit } = createSubmitDeps({ matches: true, resolved: null })

    await expect(submitDownload(deps, torrentUrlInput)).rejects.toThrow('Prowlarr download URL could not be resolved.')
    expect(submit).not.toHaveBeenCalled()
  })

  it('preserves the concrete indexer resolution error', async () => {
    const { deps, submit } = createSubmitDeps({
      matches: true,
      resolveError: new Error('Prowlarr download URL returned HTTP 401 Unauthorized.'),
    })

    await expect(submitDownload(deps, torrentUrlInput)).rejects.toThrow(
      'Prowlarr download URL returned HTTP 401 Unauthorized.',
    )
    expect(submit).not.toHaveBeenCalled()
  })
})

describe('hub health', () => {
  it('probes hub health', async () => {
    let record: DownloaderRecord = downloader
    const getStatus = vi
      .fn()
      .mockResolvedValueOnce({
        online: true,
        connectionCount: 1,
        connectedAt: '2026-11-30T00:00:00.000Z',
        lastSeenAt: '2026-11-30T00:00:00.000Z',
        agentVersion: '1.0.0',
      })
      .mockResolvedValueOnce({
        online: false,
        connectionCount: 0,
        connectedAt: null,
        lastSeenAt: null,
        agentVersion: null,
      })
      .mockRejectedValueOnce(new Error('hub unavailable'))

    const deps = {
      downloadersRepo: {
        get: async (id: string) => (id === record.id ? record : null),
        setHealth: async (_id: string, patch: ConnectorHealthPatch) => {
          record = {
            ...record,
            healthStatus: patch.status,
            healthMessage: patch.message,
            healthCheckedAt: patch.checkedAt,
          }
          return record
        },
      },
      downloaderHub: { getStatus },
    } as never as Deps

    expect(await checkDownloaderHealth(deps, record.id)).toMatchObject({
      status: 'online',
      message: 'Agent connected (1.0.0).',
    })
    expect(await checkDownloaderHealth(deps, record.id)).toMatchObject({
      status: 'offline',
      message: 'No agent connected.',
    })
    expect(await checkDownloaderHealth(deps, record.id)).toMatchObject({
      status: 'offline',
      message: 'hub unavailable',
    })

    const noHubDeps = { ...deps, downloaderHub: undefined } as never as Deps
    expect(await checkDownloaderHealth(noHubDeps, record.id)).toMatchObject({
      status: 'offline',
      message: 'Downloader hub is not configured.',
    })
  })
})

describe('download node joins', () => {
  const NOW = Date.parse('2026-12-01T00:00:00.000Z')
  const proofFor = (x: string, thumbprint: string, jti = `jti-${x}`): NodeProof => ({
    publicKey: { kty: 'OKP', crv: 'Ed25519', x },
    keyThumbprint: thumbprint,
    jti,
    iat: NOW / 1000,
  })
  const request = { method: 'POST', url: 'https://app.test/api/downloaders/joins', proof: 'proof' }

  function fakeDeps(initial: Partial<DownloaderRecord> = {}) {
    let record: DownloaderRecord = { ...downloader, ...initial }
    const codes = new Map<string, { id: string; downloaderId: string; usable: boolean }>()
    let nextProof = proofFor('key-a', 'thumb-a')
    let bindSucceeds = true
    const closeSessions = vi.fn(async () => undefined)
    const issueJoinCode = vi.fn(async (input: { id: string; downloaderId: string; codeHash: string }) => {
      for (const code of codes.values()) if (code.downloaderId === input.downloaderId) code.usable = false
      codes.set(input.codeHash, { id: input.id, downloaderId: input.downloaderId, usable: true })
    })
    const leases = createMemoryLeases()
    const deps = {
      downloadersRepo: {
        get: async (id: string) => (id === record.id ? record : null),
        issueJoinCode,
        findJoinCode: async (codeHash: string) => {
          const code = codes.get(codeHash)
          return code?.usable ? { id: code.id, downloaderId: code.downloaderId } : null
        },
        bindNode: async (input: { joinCodeId: string; node: DownloaderNodeRecord; replace: boolean }) => {
          if (!bindSucceeds) return null
          for (const code of codes.values()) if (code.id === input.joinCodeId) code.usable = false
          const kept = input.replace
            ? []
            : record.nodes.filter((node) => node.keyThumbprint !== input.node.keyThumbprint)
          record = { ...record, node: input.node, nodes: [...kept, input.node] }
          return record
        },
      },
      leases,
      nodeProofVerifier: { verify: async () => nextProof },
      downloaderHub: { closeSessions },
    } as never as Deps
    return {
      deps,
      closeSessions,
      issueJoinCode,
      leases,
      record: () => record,
      setRecord: (patch: Partial<DownloaderRecord>) => {
        record = { ...record, ...patch }
      },
      setProof: (proof: NodeProof) => {
        nextProof = proof
      },
      failBind: () => {
        bindSucceeds = false
      },
    }
  }

  const input = (joinCode: string, x = 'key-a') => ({
    joinCode,
    nodePublicKey: { kty: 'OKP' as const, crv: 'Ed25519' as const, x },
    nodeName: ' nas ',
    agentVersion: '0.3.0',
  })

  it('issues a 24-hour code, keeping only its hash, for an existing downloader', async () => {
    const fake = fakeDeps()
    const issued = await issueDownloaderJoinCode(fake.deps, 'dl-1', 'https://app.test', NOW)
    expect(issued.joinCode).toMatch(/^akj_[A-Za-z0-9_-]{43}$/u)
    expect(issued).toMatchObject({ instanceUrl: 'https://app.test', expiresAt: '2026-12-02T00:00:00.000Z' })
    expect(fake.issueJoinCode).toHaveBeenCalledWith(
      expect.objectContaining({ downloaderId: 'dl-1', codeHash: await hashSecret(issued.joinCode), now: NOW }),
    )
    await expect(issueDownloaderJoinCode(fake.deps, 'missing', 'https://app.test')).rejects.toThrow(
      'Downloader not found.',
    )
  })

  it('joins another node to the hosted downloader beside the ones it has [spec: downloads/hosted/stays-on-its-node]', async () => {
    const fake = fakeDeps({ kind: 'hosted' })
    const first = await issueJoinCode(fake.deps, 'dl-1', 'https://app.test', 3_600_000, NOW)
    await joinDownloader(fake.deps, input(first.joinCode), request, NOW)
    const second = await issueJoinCode(fake.deps, 'dl-1', 'https://app.test', 3_600_000, NOW)
    fake.setProof(proofFor('key-b', 'thumb-b'))
    await joinDownloader(fake.deps, input(second.joinCode, 'key-b'), request, NOW)
    expect(fake.record().nodes.map((node) => node.keyThumbprint)).toEqual(['thumb-a', 'thumb-b'])
    expect(fake.closeSessions).not.toHaveBeenCalled()
  })

  it("binds the proving key, and a later join replaces it and closes the old key's sessions", async () => {
    const fake = fakeDeps()
    const first = await issueDownloaderJoinCode(fake.deps, 'dl-1', 'https://app.test', NOW)
    await expect(joinDownloader(fake.deps, input(first.joinCode), request, NOW)).resolves.toEqual({
      downloaderId: 'dl-1',
      sessionUrl: 'wss://app.test/api/downloaders/dl-1/session',
      nodeKeyThumbprint: 'thumb-a',
      links: { node: 'https://app.test/api/downloaders/dl-1/nodes/thumb-a' },
    })
    expect(fake.record().node).toEqual({
      id: expect.any(String),
      publicKey: { kty: 'OKP', crv: 'Ed25519', x: 'key-a' },
      keyThumbprint: 'thumb-a',
      nodeName: 'nas',
      agentVersion: '0.3.0',
      platform: null,
      capabilities: null,
      joinedAt: '2026-12-01T00:00:00.000Z',
      lastSeenAt: null,
    })
    expect([...fake.leases.rows]).toEqual([
      ['dpop-proof:node:thumb-a:jti-key-a', { owner: 'thumb-a', expiresAt: Date.parse('2026-12-01T00:05:00.000Z') }],
    ])
    expect(fake.closeSessions).not.toHaveBeenCalled()

    fake.setProof(proofFor('key-a', 'thumb-a', 'jti-again'))
    await expect(joinDownloader(fake.deps, input(first.joinCode), request, NOW)).rejects.toBeInstanceOf(
      InvalidJoinCodeError,
    )

    const second = await issueDownloaderJoinCode(fake.deps, 'dl-1', 'http://localhost:8787', NOW)
    fake.setProof(proofFor('key-b', 'thumb-b'))
    const rejoined = await joinDownloader(
      fake.deps,
      {
        joinCode: second.joinCode,
        nodePublicKey: { kty: 'OKP', crv: 'Ed25519', x: 'key-b' },
        platform: ' linux/arm64 ',
      },
      { ...request, url: 'http://localhost:8787/api/downloaders/joins' },
      NOW,
    )
    expect(rejoined.sessionUrl).toBe('ws://localhost:8787/api/downloaders/dl-1/session')
    expect(fake.record().node).toMatchObject({
      keyThumbprint: 'thumb-b',
      nodeName: null,
      agentVersion: null,
      platform: 'linux/arm64',
    })
    expect(fake.closeSessions).toHaveBeenCalledWith('dl-1', 'thumb-a')
  })

  it('refuses a key other than the proof, a replayed proof, an unknown code, a disabled or missing downloader and a lost race', async () => {
    const fake = fakeDeps()
    const code = await issueDownloaderJoinCode(fake.deps, 'dl-1', 'https://app.test', NOW)
    await expect(joinDownloader(fake.deps, input(code.joinCode, 'key-x'), request, NOW)).rejects.toBeInstanceOf(
      InvalidNodeProofError,
    )
    await expect(joinDownloader(fake.deps, input(code.joinCode), request, NOW)).rejects.toBeInstanceOf(
      InvalidNodeProofError,
    )
    fake.setProof(proofFor('key-a', 'thumb-a', 'jti-2'))
    await expect(joinDownloader(fake.deps, input('akj_unknown'), request, NOW)).rejects.toBeInstanceOf(
      InvalidJoinCodeError,
    )
    fake.setRecord({ enabled: false })
    fake.setProof(proofFor('key-a', 'thumb-a', 'jti-3'))
    await expect(joinDownloader(fake.deps, input(code.joinCode), request, NOW)).rejects.toBeInstanceOf(
      DownloaderDisabledError,
    )
    fake.setRecord({ enabled: true, id: 'gone' })
    fake.setProof(proofFor('key-a', 'thumb-a', 'jti-4'))
    await expect(joinDownloader(fake.deps, input(code.joinCode), request, NOW)).rejects.toBeInstanceOf(
      InvalidJoinCodeError,
    )
    fake.setRecord({ id: 'dl-1' })
    fake.failBind()
    fake.setProof(proofFor('key-a', 'thumb-a', 'jti-5'))
    await expect(joinDownloader(fake.deps, input(code.joinCode), request, NOW)).rejects.toBeInstanceOf(
      InvalidJoinCodeError,
    )
    expect(fake.record().node).toBeNull()
  })

  it('opens a session only for the bound key of an enabled downloader', async () => {
    const node: DownloaderNodeRecord = {
      id: 'node-a',
      publicKey: { kty: 'OKP', crv: 'Ed25519', x: 'key-a' },
      keyThumbprint: 'thumb-a',
      nodeName: 'nas',
      agentVersion: null,
      platform: null,
      capabilities: null,
      joinedAt: '2026-12-01T00:00:00.000Z',
      lastSeenAt: null,
    }
    const fake = fakeDeps({ node, nodes: [node] })
    const session = { method: 'GET', url: 'https://app.test/api/downloaders/dl-1/session', proof: 'p' }
    await expect(authenticateNodeSession(fake.deps, 'dl-1', session, NOW)).resolves.toEqual({
      downloaderId: 'dl-1',
      keyThumbprint: 'thumb-a',
      nodeId: 'node-a',
    })
    fake.setProof(proofFor('key-b', 'thumb-b'))
    await expect(authenticateNodeSession(fake.deps, 'dl-1', session, NOW)).resolves.toBeNull()
    fake.setProof(proofFor('key-a', 'thumb-a', 'jti-fresh'))
    await expect(authenticateNodeSession(fake.deps, 'missing', session, NOW)).resolves.toBeNull()
    fake.setRecord({ enabled: false })
    fake.setProof(proofFor('key-a', 'thumb-a', 'jti-disabled'))
    await expect(authenticateNodeSession(fake.deps, 'dl-1', session, NOW)).resolves.toBeNull()
    await expect(authenticateNodeSession(fake.deps, 'dl-1', session, NOW)).rejects.toBeInstanceOf(InvalidNodeProofError)
  })

  it('closes sessions when a downloader is disabled or deleted, and shows its node to administrators', async () => {
    const node: DownloaderNodeRecord = {
      id: 'node-a',
      publicKey: { kty: 'OKP', crv: 'Ed25519', x: 'key-a' },
      keyThumbprint: 'thumb-a',
      nodeName: 'nas',
      agentVersion: '0.3.0',
      platform: null,
      capabilities: null,
      joinedAt: '2026-12-01T00:00:00.000Z',
      lastSeenAt: null,
    }
    const closeSessions = vi.fn(async () => undefined)
    const disabled = { ...downloader, enabled: false, node, nodes: [node] }
    const deps = {
      downloadersRepo: {
        get: async () => downloader,
        update: async () => disabled,
        delete: async () => true,
        list: async () => [disabled, downloader],
      },
      downloadsRepo: { activityByDownloader: async () => [] },
      downloaderGateways: { agent: { supportedSourceTypes: ['magnet'] } },
      downloaderHub: { closeSessions },
    } as never as Deps

    await updateDownloader(deps, 'dl-1', { enabled: false })
    expect(closeSessions).toHaveBeenCalledWith('dl-1')
    await deleteDownloader(deps, 'dl-1')
    expect(closeSessions).toHaveBeenCalledTimes(2)
    const [withNode, withoutNode] = await listDownloaders(deps)
    expect(withNode).toMatchObject({
      node: {
        keyThumbprint: 'thumb-a',
        nodeName: 'nas',
        agentVersion: '0.3.0',
        platform: null,
        joinedAt: '2026-12-01T00:00:00.000Z',
        lastSeenAt: null,
      },
    })
    expect(withNode?.node).not.toHaveProperty('publicKey')
    expect(withoutNode).toMatchObject({ node: null })
  })

  it('keeps the commit a node reports beside its version [spec: downloads/nodes/version-and-commit-shown]', async () => {
    const fake = fakeDeps()
    const code = await issueDownloaderJoinCode(fake.deps, 'dl-1', 'https://app.test', NOW)
    await joinDownloader(
      fake.deps,
      { ...input(code.joinCode), agentVersion: '1.2.0', agentCommit: ' abc1234 ' },
      request,
      NOW,
    )
    expect(fake.record().node).toMatchObject({ agentVersion: '1.2.0', agentCommit: 'abc1234' })
  })
})

it('refuses to change, delete or issue join codes for the hosted downloader', async () => {
  const hosted: DownloaderRecord = { ...downloader, id: 'hosted-1', kind: 'hosted' }
  const update = vi.fn()
  const remove = vi.fn()
  const issueJoinCode = vi.fn()
  const deps = {
    downloadersRepo: { get: async () => hosted, update, delete: remove, issueJoinCode },
  } as unknown as Deps

  await expect(updateDownloader(deps, hosted.id, { enabled: false })).rejects.toBeInstanceOf(ManagedDownloaderError)
  await expect(deleteDownloader(deps, hosted.id)).rejects.toThrow('managed by the license')
  await expect(issueDownloaderJoinCode(deps, hosted.id, 'https://app.test')).rejects.toBeInstanceOf(
    ManagedDownloaderError,
  )
  expect(update).not.toHaveBeenCalled()
  expect(remove).not.toHaveBeenCalled()
  expect(issueJoinCode).not.toHaveBeenCalled()
})

it("records a node's session opening and closing, trimming what it reports", async () => {
  const presence = vi.fn(async (_id: string, _presence: { capabilities: string[] | null }) => {})
  const deps = { downloadersRepo: { recordNodePresence: presence } } as unknown as Deps
  await recordNodePresence(deps, 'dl-1', {
    online: true,
    at: '2026-12-01T00:00:00.000Z',
    agentVersion: ' 0.9.2 ',
    platform: ' linux/amd64 ',
    capabilities: [' magnet ', 'http', 'http', '', ...Array.from({ length: 40 }, (_, i) => `extra-${i}`)],
  })
  await recordNodePresence(deps, 'dl-1', { online: false, at: '2026-12-02T00:00:00.000Z' })
  const kept = presence.mock.calls[0]?.[1] as { capabilities: string[] }
  expect(kept.capabilities.slice(0, 3)).toEqual(['magnet', 'http', 'extra-0'])
  expect(kept.capabilities).toHaveLength(32)
  expect(presence.mock.calls).toEqual([
    [
      'dl-1',
      {
        online: true,
        at: '2026-12-01T00:00:00.000Z',
        agentVersion: '0.9.2',
        platform: 'linux/amd64',
        capabilities: kept.capabilities,
      },
    ],
    ['dl-1', { online: false, at: '2026-12-02T00:00:00.000Z', agentVersion: null, platform: null, capabilities: null }],
  ])
})

it('reads a join code of a downloader with its use and revocation times, or nothing for another', async () => {
  const codes = [
    {
      downloaderId: 'dl-1',
      id: 'code-1',
      expiresAt: Date.UTC(2026, 11, 2),
      usedAt: Date.UTC(2026, 11, 1, 6),
      revokedAt: null,
    },
    {
      downloaderId: 'dl-1',
      id: 'code-2',
      expiresAt: Date.UTC(2026, 11, 3),
      usedAt: null,
      revokedAt: Date.UTC(2026, 11, 1, 7),
    },
  ]
  const deps = {
    downloadersRepo: {
      getJoinCode: async (downloaderId: string, id: string) => {
        const code = codes.find((item) => item.downloaderId === downloaderId && item.id === id)
        return code ? { id: code.id, expiresAt: code.expiresAt, usedAt: code.usedAt, revokedAt: code.revokedAt } : null
      },
    },
  } as never as Deps

  await expect(getDownloaderJoinCode(deps, 'dl-1', 'code-1')).resolves.toEqual({
    id: 'code-1',
    downloaderId: 'dl-1',
    expiresAt: '2026-12-02T00:00:00.000Z',
    usedAt: '2026-12-01T06:00:00.000Z',
    revokedAt: null,
  })
  await expect(getDownloaderJoinCode(deps, 'dl-1', 'code-2')).resolves.toEqual({
    id: 'code-2',
    downloaderId: 'dl-1',
    expiresAt: '2026-12-03T00:00:00.000Z',
    usedAt: null,
    revokedAt: '2026-12-01T07:00:00.000Z',
  })
  await expect(getDownloaderJoinCode(deps, 'dl-2', 'code-1')).resolves.toBeNull()
})

it('reads one node of a downloader by its key thumbprint', async () => {
  const node = (keyThumbprint: string, nodeName: string): DownloaderNodeRecord => ({
    id: `node-${keyThumbprint}`,
    publicKey: { kty: 'OKP', crv: 'Ed25519', x: keyThumbprint },
    keyThumbprint,
    nodeName,
    agentVersion: '0.3.0',
    platform: 'linux',
    capabilities: ['magnet', 'http'],
    joinedAt: '2026-12-01T00:00:00.000Z',
    lastSeenAt: '2026-12-01T01:00:00.000Z',
  })
  const record = { ...downloader, nodes: [node('thumb-a', 'nas'), node('thumb-b', 'pi')] }
  const deps = {
    downloadersRepo: { get: async (id: string) => (id === record.id ? record : null) },
  } as never as Deps

  await expect(getDownloaderNode(deps, 'dl-1', 'thumb-b')).resolves.toEqual({
    keyThumbprint: 'thumb-b',
    nodeName: 'pi',
    agentVersion: '0.3.0',
    platform: 'linux',
    capabilities: ['magnet', 'http'],
    joinedAt: '2026-12-01T00:00:00.000Z',
    lastSeenAt: '2026-12-01T01:00:00.000Z',
  })
  await expect(getDownloaderNode(deps, 'dl-1', 'thumb-c')).resolves.toBeNull()
  await expect(getDownloaderNode(deps, 'missing', 'thumb-a')).resolves.toBeNull()
})

it('records the commit a node reports when it greets the instance [spec: downloads/nodes/version-and-commit-shown]', async () => {
  const presence = vi.fn(async (_id: string, _presence: { agentCommit?: string | null }) => {})
  const deps = { downloadersRepo: { recordNodePresence: presence } } as unknown as Deps
  await recordNodePresence(deps, 'dl-1', {
    online: true,
    at: '2026-12-01T00:00:00.000Z',
    agentVersion: '1.2.0',
    agentCommit: ' abc1234 ',
  })
  expect(presence.mock.calls[0]?.[1]).toMatchObject({ agentVersion: '1.2.0', agentCommit: 'abc1234' })
})
