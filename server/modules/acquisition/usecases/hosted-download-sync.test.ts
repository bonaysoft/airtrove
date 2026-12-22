import type { Env } from '@server/env'
import {
  CloudRefusedError,
  createEvents,
  licenseSynced,
  on,
  readInstanceIdentity,
  syncLicense,
} from '@server/modules/platform'
import {
  type Cloud,
  type CloudSync,
  CloudUnauthorizedError,
  CloudUnavailableError,
} from '@server/modules/platform/ports'
import {
  createMemoryJobQueue,
  createMemoryJobsRepo,
  createMemorySiteSettingsRepo,
} from '@server/modules/platform/testing'
import type { EventDelivery } from '@server/modules/platform/usecases/events'
import { getClaim, getLicense, startClaim } from '@server/modules/platform/usecases/license'
import { createSecretSealer } from '@server/modules/platform/usecases/secret-sealer'
import { createSiteSettings } from '@server/modules/platform/usecases/site-settings'
import type { CloudAccount, CloudLicense, CloudService } from '@shared/settings'
import type { HostedAttachment } from '@shared/types/platform'
import { describe, expect, it, vi } from 'vitest'
import type { DownloaderRecord, DownloadRecord } from '../ports'
import { requeueNodeDownloads, startDownloadTask } from './agent-dispatch'
import type { Deps } from './deps'
import { NoDownloaderOnlineError, pickAutomaticDownloader } from './download-routing'
import { followLicense, recoverOfflineHostedDownloader } from './downloaders'

const SECRET = 'license-usecase-test-secret-0123456789'
const NOW = Date.parse('2026-12-02T10:00:00.000Z')
const SERVICE = 'https://cloud.test/v1/hosted-download'
const MANAGE_URL = 'https://cloud.test/instances'
const CLOUD_LINKS = {
  manage: MANAGE_URL,
  editions: { pro: 'https://cloud.test/licenses?buy=1&productLine=airtrove&edition=pro&instance=ins_1' },
  services: { hosted_download: 'https://cloud.test/cloud-services?service=hosted_download' },
}
const ACCOUNT: CloudAccount = { id: 'acc_1', name: 'Saltbo' }

const hostedService: CloudService = {
  key: 'hosted_download',
  endpoint: SERVICE,
  limits: { 'hosted_download.bytes_per_month': 107374182400 },
}

const proLicense: CloudLicense = {
  id: 'lic_pro',
  edition: 'pro',
  status: 'active',
  entitlements: ['pro'],
  limits: {},
  certificate: 'cert',
}

function hostedDownloader(patch: Partial<DownloaderRecord> = {}): DownloaderRecord {
  return {
    id: 'hosted-1',
    description: 'Hosted download',
    kind: 'hosted',
    config: { endpoint: '', credentials: {}, options: {} },
    enabled: true,
    healthStatus: 'unknown',
    healthMessage: null,
    healthCheckedAt: null,
    node: null,
    nodes: [],
    attachment: null,
    createdAt: '2026-12-02T09:00:00.000Z',
    updatedAt: '2026-12-02T09:00:00.000Z',
    ...patch,
  }
}

function setup(
  options: {
    account?: CloudAccount | null
    services?: CloudService[]
    license?: CloudLicense | null
    hosted?: DownloaderRecord | null
  } = {},
) {
  const siteSettingsRepo = createMemorySiteSettingsRepo()
  let hosted = options.hosted ?? null
  const state: Omit<CloudSync, 'instanceId'> & { known: boolean } = {
    account: options.account ?? null,
    services: options.services ?? [],
    links: CLOUD_LINKS,
    license: options.license ?? null,
    rules: null,
    known: true,
  }
  const cloud = {
    generateKey: vi.fn(async () => ({ privateJwk: { kty: 'OKP', crv: 'Ed25519', x: 'x', d: 'd' }, thumbprint: 'tp' })),
    register: vi.fn(async () => {
      state.known = true
      return { instanceId: 'ins_1' }
    }),
    claim: vi.fn(async () => {
      if (!state.known) throw new CloudUnauthorizedError('unknown key')
      if (state.account) throw new CloudRefusedError('instance-claimed', 'The instance already belongs to an account.')
      return {
        userCode: 'WDJB-MJHT',
        verificationUri: 'https://cloud.test/claim',
        verificationUriComplete: 'https://cloud.test/claim?code=WDJB-MJHT',
        expiresIn: 900,
      }
    }),
    sync: vi.fn(async (): Promise<CloudSync> => {
      if (!state.known) throw new CloudUnauthorizedError('unknown key')
      return {
        instanceId: 'ins_1',
        account: state.account,
        services: state.services,
        links: state.links,
        license: state.license,
        rules: null,
      }
    }),
    fetchCertificateImage: vi.fn(async () => ({ status: 'not-modified' as const })),
    attach: vi.fn(
      async (..._args: unknown[]): Promise<HostedAttachment> => ({ attachmentId: 'att_1', status: 'pending' as const }),
    ),
    submitTask: vi.fn(),
    resumeTask: vi.fn(),
    withdrawTask: vi.fn(),
    hashCache: {
      lookUp: vi.fn(),
      putOutcome: vi.fn(),
      readSettings: vi.fn(),
      saveSettings: vi.fn(),
      signPermit: vi.fn(),
    },
  } satisfies Cloud
  const deps = {
    licensing: {
      cloud,
      instanceUrl: 'https://app.test',
      version: '1.0.0',
    },
    siteSettings: createSiteSettings(
      siteSettingsRepo,
      createSecretSealer(() => SECRET),
    ),
    downloadersRepo: {
      getHosted: async () => hosted,
      ensureHosted: vi.fn(async () => {
        hosted ??= hostedDownloader()
        return hosted
      }),
      provisionHosted: vi.fn(async (_id: string, attachment: DownloaderRecord['attachment']) => {
        hosted = hostedDownloader({ ...hosted, enabled: true, attachment })
        return hosted
      }),
      revokeHosted: vi.fn(async () => {
        hosted = hostedDownloader({ ...hosted, enabled: false, node: null, attachment: null })
        return hosted
      }),
      issueJoinCode: vi.fn(async () => {}),
    },
    downloadsRepo: { failUnfinished: vi.fn(async () => [{ id: 'download-1' }]) },
    downloaderHub: { closeSessions: vi.fn(async () => {}) },
    streamBuffer: { deleteDownload: vi.fn(async () => {}) },
  }
  const jobsRepo = createMemoryJobsRepo()
  const events = createEvents(
    { jobsRepo, jobQueue: createMemoryJobQueue() },
    () => [on(licenseSynced, 'acquisition.follow-license', (synced) => followLicense(withEvents, synced, NOW))],
    () => NOW,
  )
  const withEvents = { ...deps, events, jobsRepo } as unknown as Deps & { jobsRepo: typeof jobsRepo }
  return {
    deps: withEvents,
    jobsRepo,
    fakes: deps,
    cloud,
    state,
    hosted: () => hosted,
    registrationKey: () => siteSettingsRepo.rows.get('cloud_registration_key'),
    siteSettingsRepo,
  }
}

describe('license sync', () => {
  it('registers a new key anonymously, stores it encrypted, and has no hosted downloader while unclaimed', async () => {
    const t = setup({ license: proLicense })
    expect(await syncLicense(t.deps, NOW)).toEqual({
      manageUrl: MANAGE_URL,
      instanceId: 'ins_1',
      services: [],
      license: { id: 'lic_pro', edition: 'pro', status: 'active', entitlements: ['pro'], limits: {} },
      syncedAt: '2026-12-02T10:00:00.000Z',
    })
    expect(t.registrationKey()?.value).toBeNull()
    expect(t.registrationKey()?.valueEncrypted).toMatch(/^v1\./u)
    expect(t.registrationKey()?.valueEncrypted).not.toContain('"d"')
    expect(t.cloud.register).toHaveBeenCalledOnce()
    expect(t.cloud.sync).toHaveBeenCalledWith(expect.anything(), {
      instanceUrl: 'https://app.test',
      version: '1.0.0',
    })
    expect(t.fakes.downloadersRepo.ensureHosted).not.toHaveBeenCalled()
    expect(t.cloud.attach).not.toHaveBeenCalled()
  })

  it('provisions the hosted downloader from the account’s services, with no license, and a one-hour join code until a node is bound', async () => {
    const t = setup({ account: ACCOUNT, services: [hostedService] })
    const synced = await syncLicense(t.deps, NOW)
    expect(synced).toMatchObject({
      account: ACCOUNT,
      services: [{ key: 'hosted_download', limits: hostedService.limits }],
    })
    expect(synced.license).toBeUndefined()
    expect(t.fakes.downloadersRepo.issueJoinCode).toHaveBeenCalledWith(
      expect.objectContaining({ downloaderId: 'hosted-1', expiresAt: NOW + 3_600_000 }),
    )
    expect(t.cloud.attach).toHaveBeenCalledWith(expect.anything(), SERVICE, {
      instanceUrl: 'https://app.test',
      joinUrl: 'https://app.test/api/downloaders/joins',
      downloaderId: 'hosted-1',
      joinCode: expect.stringMatching(/^akj_/u),
    })
    expect(t.hosted()?.attachment).toEqual({ attachmentId: 'att_1', status: 'pending' })

    const node = {
      id: 'node-1',
      publicKey: { kty: 'OKP' as const, crv: 'Ed25519' as const, x: 'n' },
      keyThumbprint: 'n',
      nodeName: null,
      agentVersion: null,
      platform: null,
      capabilities: null,
      joinedAt: '2026-12-02T10:00:00Z',
      lastSeenAt: null,
    }
    t.fakes.downloadersRepo.ensureHosted.mockResolvedValueOnce(hostedDownloader({ node, nodes: [node] }))
    await syncLicense(t.deps, NOW)
    expect(t.cloud.attach).toHaveBeenLastCalledWith(
      expect.anything(),
      SERVICE,
      expect.not.objectContaining({ joinCode: expect.anything() }),
    )
    expect(t.cloud.register).toHaveBeenCalledOnce()
  })

  it('issues another join code while the cloud has joined fewer nodes than it wants [spec: downloads/hosted/stays-on-its-node]', async () => {
    const node = {
      id: 'node-1',
      publicKey: { kty: 'OKP' as const, crv: 'Ed25519' as const, x: 'n' },
      keyThumbprint: 'n',
      nodeName: null,
      agentVersion: null,
      platform: null,
      capabilities: null,
      joinedAt: '2026-12-02T10:00:00Z',
      lastSeenAt: null,
    }
    const t = setup({ account: ACCOUNT, services: [hostedService], hosted: hostedDownloader({ node, nodes: [node] }) })
    t.cloud.attach.mockResolvedValueOnce({
      attachmentId: 'att_1',
      status: 'joined',
      nodes: ['cloud-node-1'],
      nodesWanted: 2,
    })
    await syncLicense(t.deps, NOW)
    expect(t.cloud.attach).toHaveBeenCalledTimes(2)
    expect(t.cloud.attach.mock.calls[0]?.[2]).not.toHaveProperty('joinCode')
    expect(t.cloud.attach.mock.calls[1]?.[2]).toMatchObject({ joinCode: expect.stringMatching(/^akj_/u) })
    expect(t.fakes.downloadersRepo.issueJoinCode).toHaveBeenCalledOnce()

    t.cloud.attach.mockResolvedValueOnce({ attachmentId: 'att_1', status: 'joined', nodes: ['a', 'b'], nodesWanted: 2 })
    await syncLicense(t.deps, NOW)
    expect(t.cloud.attach).toHaveBeenCalledTimes(3)
    expect(t.fakes.downloadersRepo.issueJoinCode).toHaveBeenCalledOnce()
  })

  it('enables a disabled hosted downloader before the cloud sends a node to it', async () => {
    const t = setup({ account: ACCOUNT, services: [hostedService], hosted: hostedDownloader({ enabled: false }) })
    await syncLicense(t.deps, NOW)
    const [first, second] = t.fakes.downloadersRepo.provisionHosted.mock.calls
    expect(first?.[1]).toBeNull()
    expect(second?.[1]).toEqual({ attachmentId: 'att_1', status: 'pending' })
    expect(t.fakes.downloadersRepo.provisionHosted.mock.invocationCallOrder[0]).toBeLessThan(
      t.cloud.attach.mock.invocationCallOrder[0] ?? 0,
    )
  })

  it('ends hosted download when the account’s services no longer list it', async () => {
    const t = setup({ account: ACCOUNT, services: [], license: proLicense, hosted: hostedDownloader() })
    await syncLicense(t.deps, NOW)
    expect(t.fakes.downloadersRepo.revokeHosted).toHaveBeenCalledWith('hosted-1', NOW)
    expect(t.fakes.downloaderHub.closeSessions).toHaveBeenCalledWith('hosted-1')
    expect(t.fakes.downloadsRepo.failUnfinished).toHaveBeenCalledWith(
      'hosted-1',
      'entitlement_ended',
      '2026-12-02T10:00:00.000Z',
    )
    expect(t.fakes.streamBuffer.deleteDownload).toHaveBeenCalledWith('download-1')
    expect(t.cloud.attach).not.toHaveBeenCalled()
  })

  it('saves a refused attachment as a state, and clears it once the node attaches', async () => {
    const t = setup({ account: ACCOUNT, services: [hostedService] })
    t.cloud.attach.mockRejectedValueOnce(new CloudRefusedError('quota-exhausted', 'used up'))
    const refused = await syncLicense(t.deps, NOW)
    expect(refused.hostedRefusal).toBe('quota-exhausted')
    expect(t.hosted()?.enabled).toBe(true)
    expect(t.fakes.downloadersRepo.revokeHosted).not.toHaveBeenCalled()

    const attached = await syncLicense(t.deps, NOW)
    expect(attached.hostedRefusal).toBeUndefined()

    t.cloud.attach.mockRejectedValueOnce(new CloudRefusedError('account-required', 'claim it'))
    expect((await syncLicense(t.deps, NOW)).hostedRefusal).toBe('account-required')
  })

  it('fails the sync when the cloud cannot attach for any other reason, keeps why, and retries it', async () => {
    const t = setup({ account: ACCOUNT, services: [hostedService] })
    t.cloud.attach.mockRejectedValueOnce(new Error('boom'))
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await expect(syncLicense(t.deps, NOW)).rejects.toThrow('boom')
    expect(await getLicense(t.deps)).toMatchObject({ account: ACCOUNT, hostedFailure: 'attach-failed' })
    expect((await getLicense(t.deps)).hostedRefusal).toBeUndefined()
    const [job] = [...t.jobsRepo.rows.values()]
    expect(job).toMatchObject({ kind: 'event_delivery', status: 'queued' })
    expect((job?.payload as EventDelivery).event).toEqual(licenseSynced({ hostedDownloadEndpoint: SERVICE }))

    t.cloud.attach.mockRejectedValueOnce(new CloudUnavailableError('down'))
    await expect(syncLicense(t.deps, NOW)).rejects.toBeInstanceOf(CloudUnavailableError)
    expect((await getLicense(t.deps)).hostedFailure).toBe('cloud-unavailable')
    t.cloud.attach.mockRejectedValueOnce(new CloudRefusedError('instance-claimed', 'taken'))
    await expect(syncLicense(t.deps, NOW)).rejects.toMatchObject({ reason: 'instance-claimed' })

    expect((await syncLicense(t.deps, NOW)).hostedFailure).toBeUndefined()
    error.mockRestore()
  })

  it('follows the same sync twice to the same downloader and refusal', async () => {
    const t = setup({ account: ACCOUNT, services: [hostedService] })
    t.cloud.attach.mockRejectedValue(new CloudRefusedError('quota-exhausted', 'used up'))
    await syncLicense(t.deps, NOW)
    await followLicense(t.deps, { hostedDownloadEndpoint: SERVICE }, NOW)
    expect(t.fakes.downloadersRepo.ensureHosted).toHaveBeenCalledTimes(2)
    expect(t.hosted()).toMatchObject({ id: 'hosted-1', enabled: true })
    expect((await getLicense(t.deps)).hostedRefusal).toBe('quota-exhausted')

    await followLicense(t.deps, { hostedDownloadEndpoint: null }, NOW)
    await followLicense(t.deps, { hostedDownloadEndpoint: null }, NOW)
    expect(t.fakes.downloadersRepo.revokeHosted).toHaveBeenCalledTimes(2)
    expect(t.hosted()?.enabled).toBe(false)
    expect((await getLicense(t.deps)).hostedRefusal).toBeUndefined()
  })

  it('asks the cloud as the registered instance only, and keeps an instance-claimed refusal to retry', async () => {
    const t = setup({ account: ACCOUNT, services: [hostedService] })
    await expect(followLicense(t.deps, { hostedDownloadEndpoint: SERVICE }, NOW)).rejects.toBeInstanceOf(
      CloudUnauthorizedError,
    )
    await syncLicense(t.deps, NOW)
    t.cloud.attach.mockRejectedValueOnce(new CloudRefusedError('instance-claimed', 'taken'))
    await expect(followLicense(t.deps, { hostedDownloadEndpoint: SERVICE }, NOW)).rejects.toMatchObject({
      reason: 'instance-claimed',
    })
  })

  it('registers again when the cloud no longer knows a registered key, but not after a fresh registration', async () => {
    const t = setup()
    await syncLicense(t.deps, NOW)
    t.state.known = false
    await syncLicense(t.deps, NOW)
    expect(t.cloud.register).toHaveBeenCalledTimes(2)
    expect(t.cloud.sync).toHaveBeenCalledTimes(3)

    const fresh = setup()
    fresh.cloud.sync.mockRejectedValueOnce(new CloudUnauthorizedError('still unknown'))
    await expect(syncLicense(fresh.deps, NOW)).rejects.toBeInstanceOf(CloudUnauthorizedError)
    expect(fresh.cloud.register).toHaveBeenCalledOnce()
  })
})

describe('claims (ADR 0011)', () => {
  it('registers first, then returns the cloud’s code, link and expiry', async () => {
    const t = setup()
    const claim = await startClaim(t.deps, NOW)
    expect(claim).toEqual({
      id: expect.any(String),
      userCode: 'WDJB-MJHT',
      verificationUri: 'https://cloud.test/claim',
      verificationUriComplete: 'https://cloud.test/claim?code=WDJB-MJHT',
      expiresAt: '2026-12-02T10:15:00.000Z',
    })
    expect(t.cloud.register).toHaveBeenCalledOnce()
    expect(t.cloud.claim).toHaveBeenCalledOnce()
    await expect(getClaim(t.deps, claim.id, NOW)).resolves.toEqual(claim)
    await expect(getClaim(t.deps, claim.id, Date.parse(claim.expiresAt))).resolves.toBeNull()
  })

  it('registers again and retries when the cloud no longer knows the key', async () => {
    const t = setup()
    await syncLicense(t.deps, NOW)
    t.state.known = false
    await startClaim(t.deps, NOW)
    expect(t.cloud.register).toHaveBeenCalledTimes(2)
    expect(t.cloud.claim).toHaveBeenCalledTimes(2)
  })

  it('syncs the account it already belongs to, and refuses the claim', async () => {
    const t = setup({ account: ACCOUNT })
    const claim = startClaim(t.deps, NOW)
    await expect(claim).rejects.toBeInstanceOf(CloudRefusedError)
    await expect(claim).rejects.toMatchObject({ reason: 'instance-claimed' })
    expect((await getLicense(t.deps)).account).toEqual(ACCOUNT)
  })
})

describe('the instance identity a transport signs with', () => {
  it('is nothing before the instance registers, then its registration with the key', async () => {
    const t = setup({ license: proLicense })
    expect(await readInstanceIdentity(t.deps)).toBeNull()
    await syncLicense(t.deps, NOW)
    expect(await readInstanceIdentity(t.deps)).toMatchObject({
      instanceId: 'ins_1',
      license: { id: 'lic_pro' },
      privateJwk: { kty: 'OKP', d: 'd' },
    })
  })

  it('leaves out a key sealed under another instance secret, and keeps the registration', async () => {
    const t = setup({ license: proLicense })
    await syncLicense(t.deps, NOW)
    const elsewhere = {
      siteSettings: createSiteSettings(
        t.siteSettingsRepo,
        createSecretSealer(() => `${SECRET}-changed`),
      ),
    }
    const identity = await readInstanceIdentity(elsewhere)
    expect(identity).toMatchObject({ instanceId: 'ins_1', license: { id: 'lic_pro' } })
    expect(identity).not.toHaveProperty('privateJwk')
  })
})

describe('recovering an offline hosted downloader before a new download starts', () => {
  function withRecoveryDeps(
    t: ReturnType<typeof setup>,
    options: {
      online?: boolean
      otherOnline?: boolean
      defer?: (work: () => Promise<void>) => void
    } = {},
  ) {
    const leases = new Map<string, number>()
    const hosted = t.hosted() ?? hostedDownloader()
    const own: DownloaderRecord | null = options.otherOnline
      ? hostedDownloader({ id: 'agent-1', kind: 'agent', description: 'Own node', attachment: null })
      : null
    const enabled = own ? [hosted, own] : [hosted]
    const hub = {
      ...t.fakes.downloaderHub,
      getStatus: vi.fn(async (id: string) => ({
        online: id === hosted.id ? (options.online ?? false) : Boolean(options.otherOnline),
        connectionCount: id === hosted.id ? (options.online ? 1 : 0) : options.otherOnline ? 1 : 0,
        connectedAt: null,
        lastSeenAt: null,
        agentVersion: null,
      })),
    }
    const deps = {
      ...t.deps,
      defer: options.defer,
      leases: {
        acquire: vi.fn(async (key: string, _owner: string, now: number, expiresAt: number) => {
          const existing = leases.get(key)
          if (existing !== undefined && existing > now) return false
          leases.set(key, expiresAt)
          return true
        }),
        release: vi.fn(async () => {}),
        purgeExpired: vi.fn(async () => 0),
      },
      downloadersRepo: {
        ...t.fakes.downloadersRepo,
        get: vi.fn(async (id: string) => enabled.find((item) => item.id === id) ?? null),
        getEnabled: vi.fn(async (id: string) => enabled.find((item) => item.id === id) ?? null),
        listEnabled: vi.fn(async () => enabled),
      },
      downloadsRepo: {
        ...t.fakes.downloadsRepo,
        listOnNode: vi.fn(async () => [downloadRecord(hosted.id)]),
        update: vi.fn(async (_userId: string, _id: string, _updatedAt: string, patch: Partial<DownloadRecord>) => ({
          ...downloadRecord(hosted.id),
          ...patch,
        })),
        get: vi.fn(async () => downloadRecord(hosted.id)),
      },
      downloaderHub: hub,
    } as unknown as Deps
    return { deps, hosted, own, hub }
  }

  function downloadRecord(downloaderId: string): DownloadRecord {
    return {
      id: 'dl-1',
      userId: 'user-1',
      idempotencyKey: 'idem-1',
      requestHash: 'hash',
      resourceRef: 'ref',
      resourceKey: 'tmdb:movie:550',
      downloaderId,
      downloaderNodeId: 'node-1',
      storageId: 'storage-1',
      infoHash: null,
      spec: { sourceType: 'magnet', uri: 'magnet:?xt=urn:btih:0000000000000000000000000000000000000000' },
      status: 'submitting',
      stage: null,
      queueReason: null,
      downloadedBytes: 0,
      storageUploadedBytes: 0,
      totalBytes: null,
      downloadBps: 0,
      storageUploadBps: 0,
      connections: null,
      seeders: null,
      failureCode: null,
      error: null,
      resultObjectId: null,
      resultName: null,
      resultTargetFolder: null,
      leftOutFiles: [],
      isAutoRouted: false,
      requestId: null,
      forUserId: null,
      indexerId: null,
      suspensionCreatedAt: null,
      cancellationCreatedAt: null,
      createdAt: '2026-12-02T10:00:00.000Z',
      updatedAt: '2026-12-02T10:00:00.000Z',
      completedAt: null,
    }
  }

  it('re-attaches via defer when automatic routing skips an offline hosted node, and respects cooldown [spec: downloads/hosted/recovers-on-new-download]', async () => {
    const t = setup({ account: ACCOUNT, services: [hostedService] })
    await syncLicense(t.deps, NOW)
    t.cloud.attach.mockClear()

    const deferred: Array<() => Promise<void>> = []
    const { deps, own } = withRecoveryDeps(t, {
      online: false,
      otherOnline: true,
      defer: (work) => deferred.push(work),
    })

    const picked = await pickAutomaticDownloader(deps, [])
    expect(picked.id).toBe(own?.id)
    expect(deferred).toHaveLength(1)
    expect(t.cloud.attach).not.toHaveBeenCalled()

    await deferred[0]?.()
    expect(t.cloud.attach).toHaveBeenCalledTimes(1)

    await pickAutomaticDownloader(deps, [])
    expect(deferred).toHaveLength(2)
    await deferred[1]?.()
    expect(t.cloud.attach).toHaveBeenCalledTimes(1)
  })

  it('triggers recovery even when no downloader is online, and allows recovery again after cooldown', async () => {
    const t = setup({ account: ACCOUNT, services: [hostedService] })
    await syncLicense(t.deps, NOW)
    t.cloud.attach.mockClear()

    const { deps, hosted } = withRecoveryDeps(t, { online: false })
    await expect(pickAutomaticDownloader(deps, [])).rejects.toBeInstanceOf(NoDownloaderOnlineError)
    expect(t.cloud.attach).toHaveBeenCalledTimes(1)

    await recoverOfflineHostedDownloader(deps, hosted, Date.now() + 3 * 60 * 1000)
    expect(t.cloud.attach).toHaveBeenCalledTimes(2)
  })

  it('triggers recovery before submitting an explicit hosted download when offline, but not when online or requeuing', async () => {
    const t = setup({ account: ACCOUNT, services: [hostedService] })
    await syncLicense(t.deps, NOW)
    t.cloud.attach.mockClear()
    t.cloud.submitTask.mockResolvedValue({ downloadId: 'dl-1', status: 'queued', reason: 'pool-full' })

    const onlineCase = withRecoveryDeps(t, { online: true })
    await startDownloadTask(onlineCase.deps, {} as Env, downloadRecord(onlineCase.hosted.id), {
      downloader: onlineCase.hosted,
    })
    expect(t.cloud.attach).not.toHaveBeenCalled()
    expect(t.cloud.submitTask).toHaveBeenCalledTimes(1)

    const offlineCase = withRecoveryDeps(t, { online: false })
    await startDownloadTask(offlineCase.deps, {} as Env, downloadRecord(offlineCase.hosted.id), {
      downloader: offlineCase.hosted,
    })
    expect(t.cloud.attach).toHaveBeenCalledTimes(1)
    expect(t.cloud.submitTask).toHaveBeenCalledTimes(2)

    const requeueCase = withRecoveryDeps(t, { online: false })
    t.cloud.attach.mockClear()
    await requeueNodeDownloads(requeueCase.deps, {} as Env, {
      downloaderId: requeueCase.hosted.id,
      nodeId: 'node-1',
    })
    expect(t.cloud.attach).not.toHaveBeenCalled()
  })

  it('ignores non-hosted downloaders, missing endpoints, hub errors, and swallows attach failures', async () => {
    const t = setup({ account: ACCOUNT, services: [] })
    await syncLicense(t.deps, NOW)
    t.cloud.attach.mockClear()

    const noEndpoint = withRecoveryDeps(t, { online: false })
    await recoverOfflineHostedDownloader(noEndpoint.deps, { id: 'agent-1', kind: 'agent' }, NOW)
    await recoverOfflineHostedDownloader(noEndpoint.deps, noEndpoint.hosted, NOW)
    expect(t.cloud.attach).not.toHaveBeenCalled()

    const t2 = setup({ account: ACCOUNT, services: [hostedService] })
    await syncLicense(t2.deps, NOW)
    t2.cloud.attach.mockClear()
    t2.cloud.submitTask.mockResolvedValue({ downloadId: 'dl-1', status: 'queued', reason: 'pool-full' })
    const hubErr = withRecoveryDeps(t2, { online: false })
    hubErr.hub.getStatus.mockRejectedValueOnce(new Error('hub down'))
    await startDownloadTask(hubErr.deps, {} as Env, downloadRecord(hubErr.hosted.id), { downloader: hubErr.hosted })
    expect(t2.cloud.attach).not.toHaveBeenCalled()

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    t2.cloud.attach.mockRejectedValueOnce(new CloudUnavailableError('cloud down'))
    await expect(recoverOfflineHostedDownloader(hubErr.deps, hubErr.hosted, NOW)).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledWith('Could not recover offline hosted downloader', expect.any(CloudUnavailableError))
    warn.mockRestore()
  })
})
