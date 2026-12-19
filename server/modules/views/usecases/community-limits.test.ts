import { meterHostedTraffic } from '@server/modules/acquisition'
import { createDownloader } from '@server/modules/acquisition/usecases/downloaders'
import { createIndexer, updateIndexer } from '@server/modules/acquisition/usecases/indexers'
import { createMemoryUserSettings } from '@server/modules/identity/testing'
import { updateSubtitlePreferences } from '@server/modules/library/usecases/subtitles'
import {
  assertProFeature,
  assertWithinLimit,
  createMemorySiteSettings,
  type HostedUsageRecord,
  ProRequiredError,
} from '@server/modules/platform'
import { getFulfilmentRules, saveFulfilmentRules } from '@server/modules/requests/usecases/request-fulfilment'
import { createStorage } from '@server/modules/storage/usecases/storages'
import { addImportList } from '@server/modules/subscriptions/usecases/import-lists'
import type { EditionLimit } from '@shared/editions'
import type { CloudAccount, CloudLicense, CloudService } from '@shared/settings'
import { HOSTED_DOWNLOADER_KIND } from '@shared/types/acquisition'
import type { HostedRefusal } from '@shared/types/platform'
import { describe, expect, it, vi } from 'vitest'
import type { Deps } from './deps'
import { getEditionSummary } from './edition'
import { updateMember } from './members'

const NOW = Date.parse('2026-12-02T10:00:00.000Z')
const SECRET = 'editions-usecase-test-secret-0123456789'

const proLicense: CloudLicense = {
  id: 'lic_pro',
  edition: 'pro',
  status: 'active',
  entitlements: ['pro'],
  limits: {},
}

const ACCOUNT: CloudAccount = { id: 'acc_1', name: 'Saltbo' }
const hostedService: CloudService = {
  key: 'hosted_download',
  endpoint: 'https://cloud.test/v1/hosted-download',
  limits: { 'hosted_download.bytes_per_month': 300 * 1024 ** 3, 'hosted_download.concurrent_tasks': 3 },
}

function setup(
  options: {
    license?: CloudLicense | null
    account?: CloudAccount | null
    services?: CloudService[]
    hostedRefusal?: HostedRefusal | null
  } = {},
) {
  const usage = new Map<string, HostedUsageRecord>()
  const downloaders = [
    { id: 'node-1', kind: 'agent', description: 'NAS', node: { nodeName: 'nas' } },
    { id: 'node-2', kind: 'agent', description: 'Mini', node: { nodeName: 'mini' } },
    { id: 'hosted', kind: HOSTED_DOWNLOADER_KIND, description: 'Hosted download', node: null },
  ]
  const indexers = [
    { id: 'builtin-knaben', kind: 'knaben', description: null },
    { id: 'prowlarr', kind: 'prowlarr', description: 'Prowlarr', config: { credentials: {}, options: {} } },
  ]
  const members = ['saltbo', 'mum', 'lin', 'jie', 'dad'].map((name) => ({ id: name, name, email: `${name}@x.test` }))
  const siteSettings = createMemorySiteSettings({
    cloud_registration: {
      instanceId: 'ins_1',
      rules: null,
      license: options.license ?? null,
      account: options.account ?? null,
      services: options.services ?? [],
      links: {
        manage: 'https://cloud.test/instances',
        editions: { plus: 'https://cloud.test/buy-plus', pro: 'https://cloud.test/buy-pro' },
        services: { hosted_download: 'https://cloud.test/hosted' },
      },
      hostedRefusal: options.hostedRefusal ?? null,
      syncedAt: NOW,
    },
  })
  const userSettings = createMemoryUserSettings()
  const deps = {
    licensing: {
      cloud: {},
      instanceUrl: 'https://a.test',
      version: '1',
    },
    siteSettings,
    userSettings,
    storagesRepo: {
      list: async () => ({ items: [{ name: 'Google Drive' }, { name: 'Quark' }], total: 2 }),
      create: vi.fn(),
    },
    downloadersRepo: {
      list: async () => downloaders,
      get: async (id: string) => downloaders.find((item) => item.id === id) ?? null,
      create: vi.fn(),
    },
    membersRepo: {
      list: async () => members,
      get: async (id: string) => members.find((item) => item.id === id) ?? null,
    },
    indexersRepo: {
      list: async () => indexers,
      get: async (id: string) => ({ ...indexers.find((item) => item.id === id), updatedAt: 'u', config: {} }),
      create: vi.fn(),
      update: vi.fn(async (id: string) => ({ ...indexers.find((item) => item.id === id), config: {} })),
    },
    notificationsRepo: {
      listChannels: async () => [
        { id: 'tg', label: 'Telegram' },
        { id: 'bark', label: 'Bark' },
      ],
      saveChannel: vi.fn(),
    },
    hostedUsageRepo: {
      get: async (period: string) => usage.get(period) ?? { period, downloadedBytes: 0, uploadedBytes: 0 },
      add: vi.fn(async (period: string, input: { downloadedBytes: number; uploadedBytes: number }) => {
        const current = usage.get(period) ?? { period, downloadedBytes: 0, uploadedBytes: 0 }
        usage.set(period, {
          period,
          downloadedBytes: current.downloadedBytes + input.downloadedBytes,
          uploadedBytes: current.uploadedBytes + input.uploadedBytes,
        })
      }),
    },
  }
  return { deps: deps as unknown as Deps, fakes: deps, usage, siteSettings, userSettings }
}

const summaryOf = (deps: Deps) => getEditionSummary(deps, NOW)

const countOf = (deps: Deps, limit: EditionLimit) => async () =>
  (await summaryOf(deps)).usage.find((item) => item.limit === limit)?.used ?? 0

const proRequired = (requirement: object) =>
  expect.objectContaining({ name: 'ProRequiredError', requirement: expect.objectContaining(requirement) })

describe('Community limits [spec: editions/community-limit]', () => {
  it('refuses one more storage, node, member, indexer or channel past the limit', async () => {
    const { deps, fakes } = setup()
    await expect(createStorage(deps, SECRET, { name: 'B', kind: 'zpan' } as never)).rejects.toEqual(
      proRequired({ limit: 'storages' }),
    )
    await expect(createDownloader(deps, { kind: 'agent' } as never)).rejects.toEqual(
      proRequired({ limit: 'downloadNodes' }),
    )
    await expect(createIndexer(deps, { kind: 'torznab' } as never)).rejects.toEqual(proRequired({ limit: 'indexers' }))
    await expect(
      assertWithinLimit(deps, 'notificationChannels', countOf(deps, 'notificationChannels')),
    ).rejects.toEqual(proRequired({ limit: 'notificationChannels' }))
    await expect(assertWithinLimit(deps, 'members', countOf(deps, 'members'))).rejects.toBeInstanceOf(ProRequiredError)
    expect(fakes.storagesRepo.create).not.toHaveBeenCalled()
    expect(fakes.downloadersRepo.create).not.toHaveBeenCalled()
    expect(fakes.indexersRepo.create).not.toHaveBeenCalled()
  })

  it('counts all configured indexers, excludes the hosted downloader and caps no synced lists', async () => {
    const { deps } = setup()
    const summary = await summaryOf(deps)
    expect(Object.fromEntries(summary.usage.map((item) => [item.limit, [item.used, item.max]]))).toEqual({
      storages: [2, 2],
      downloadNodes: [2, 2],
      members: [5, 5],
      indexers: [2, 2],
      notificationChannels: [2, 2],
    })
    expect(summary.usage.find((item) => item.limit === 'downloadNodes')?.names).toEqual(['nas', 'mini'])
    expect(summary.usage.find((item) => item.limit === 'indexers')?.names).toEqual(['knaben', 'Prowlarr'])
  })

  it('follows any number of list links', async () => {
    const { deps } = setup()
    const create = vi.fn()
    const withList = {
      ...deps,
      subscriptionsRepo: {
        listLive: async () =>
          Array.from({ length: 5 }, (_, index) => ({ title: `List ${index}`, sourceKey: `letterboxd:dave/${index}` })),
        create,
      },
    } as unknown as Deps
    await expect(
      addImportList(withList, 'mum', {
        url: 'https://letterboxd.com/dave/list/official-top-250-narrative-feature-films/',
        frequency: 'daily',
        policy: 'save',
      } as never),
    ).rejects.not.toBeInstanceOf(ProRequiredError)
    expect(create).toHaveBeenCalled()
  })

  it('keeps existing items working: an indexer at the limit can still be changed', async () => {
    const { deps, fakes } = setup()
    await updateIndexer(deps, 'prowlarr', { enabled: false })
    expect(fakes.indexersRepo.update).toHaveBeenCalled()
  })

  it('lets Pro add past every limit', async () => {
    const { deps, fakes } = setup({ license: proLicense })
    for (const limit of ['storages', 'downloadNodes', 'members', 'indexers', 'notificationChannels'] as const) {
      await expect(assertWithinLimit(deps, limit, countOf(deps, limit))).resolves.toBeUndefined()
    }
    await createDownloader(deps, { kind: 'agent' } as never).catch(() => undefined)
    expect(fakes.downloadersRepo.create).toHaveBeenCalled()
  })

  it('stays Pro on the synced licence, and is Community with a licence that only grants hosted download', async () => {
    expect((await summaryOf(setup({ license: proLicense }).deps)).edition).toBe('pro')
    expect((await summaryOf(setup().deps)).edition).toBe('community')
    const hostedOnly = { ...proLicense, entitlements: ['hosted_download'] }
    expect((await summaryOf(setup({ license: hostedOnly }).deps)).edition).toBe('community')
    expect((await summaryOf(setup({ license: { ...proLicense, status: 'expired' } }).deps)).edition).toBe('community')
  })
})

describe('Pro-only features [spec: editions/pro-features]', () => {
  it('refuses weekly quotas, automatic upgrades and machine translation on Community', async () => {
    const { deps, siteSettings, userSettings } = setup()
    await expect(updateMember(deps, 'saltbo', 'mum', { weeklyQuotas: { movie: 3 } }, NOW)).rejects.toEqual(
      proRequired({ feature: 'weeklyQuotas' }),
    )
    const rules = await getFulfilmentRules(deps)
    await expect(
      saveFulfilmentRules(deps, { ...rules, automation: { ...rules.automation, upgrade: true } }),
    ).rejects.toEqual(proRequired({ feature: 'autoUpgrade' }))
    await expect(updateSubtitlePreferences(deps, { translation: { enabled: true } })).rejects.toEqual(
      proRequired({ feature: 'machineTranslatedSubtitles' }),
    )
    expect(await userSettings.get('mum', 'request_policy')).toBeNull()
    expect(await siteSettings.getMany(['fulfilment_rules', 'subtitle_preferences'])).toEqual({})
  })

  it('still lets Community lift a quota, turn things off and save other rules', async () => {
    const { deps, siteSettings, userSettings } = setup()
    await updateMember(deps, 'saltbo', 'mum', { weeklyQuotas: { movie: null }, autoApprove: true }, NOW).catch(
      () => undefined,
    )
    expect(await userSettings.get('mum', 'request_policy')).toMatchObject({ autoApprove: true })
    const rules = await getFulfilmentRules(deps)
    await saveFulfilmentRules(deps, { ...rules, video: { ...rules.video, minSeeders: 9 } })
    expect((await siteSettings.get('fulfilment_rules'))?.video.minSeeders).toBe(9)
  })

  it('allows them on Pro', async () => {
    const { deps } = setup({ license: proLicense })
    await expect(assertProFeature(deps, 'weeklyQuotas')).resolves.toBeUndefined()
    await expect(assertProFeature(deps, 'emailInvites')).resolves.toBeUndefined()
  })
})

describe('edition summary', () => {
  it('shows the licence details, the account and no limits on Pro', async () => {
    const { deps } = setup({ license: proLicense, account: ACCOUNT })
    const summary = await summaryOf(deps)
    expect(summary.edition).toBe('pro')
    expect(summary.usage.every((item) => item.max === null)).toBe(true)
    expect(summary.license).toEqual({
      id: 'lic_pro',
      edition: 'pro',
      syncedAt: '2026-12-02T10:00:00.000Z',
      certificateImageSha256: null,
    })
    expect(summary.account).toEqual(ACCOUNT)
    expect(summary.manageUrl).toBe('https://cloud.test/instances')
    expect(summary.proPurchaseUrl).toBe('https://cloud.test/buy-pro')
    expect(summary.hostedPurchaseUrl).toBe('https://cloud.test/hosted')
  })

  it('has no licence details or account on an unconnected Community instance', async () => {
    const summary = await summaryOf(setup().deps)
    expect(summary).toMatchObject({ edition: 'community', license: null, account: null })
  })
})

describe('hosted-download metering', () => {
  it('adds the growth of downloaded and uploaded bytes on the hosted downloader to this month', async () => {
    const { deps, usage } = setup({ license: proLicense })
    await meterHostedTraffic(
      deps,
      {
        downloaderId: 'hosted',
        previous: { downloadedBytes: 100, storageUploadedBytes: 0 },
        next: { downloadedBytes: 600, storageUploadedBytes: 200 },
      },
      NOW,
    )
    await meterHostedTraffic(
      deps,
      {
        downloaderId: 'hosted',
        previous: { downloadedBytes: 600, storageUploadedBytes: 200 },
        next: { downloadedBytes: 500, storageUploadedBytes: 200 },
      },
      NOW,
    )
    expect(usage.get('2026-12')).toEqual({ period: '2026-12', downloadedBytes: 500, uploadedBytes: 200 })
  })

  it('does not meter the instance’s own nodes', async () => {
    const { deps, fakes } = setup()
    await meterHostedTraffic(
      deps,
      {
        downloaderId: 'node-1',
        previous: { downloadedBytes: 0, storageUploadedBytes: 0 },
        next: { downloadedBytes: 600, storageUploadedBytes: 0 },
      },
      NOW,
    )
    expect(fakes.hostedUsageRepo.add).not.toHaveBeenCalled()
  })

  it('reports usage against the account’s allowance and concurrent tasks', async () => {
    const { deps, usage } = setup({ account: ACCOUNT, services: [hostedService], hostedRefusal: 'quota-exhausted' })
    usage.set('2026-12', { period: '2026-12', downloadedBytes: 100 * 1024 ** 3, uploadedBytes: 86 * 1024 ** 3 })
    const { hostedDownload } = await summaryOf(deps)
    expect(hostedDownload).toEqual({
      period: '2026-12',
      resetsAt: '2027-01-01T00:00:00.000Z',
      downloadedBytes: 100 * 1024 ** 3,
      uploadedBytes: 86 * 1024 ** 3,
      usedBytes: 186 * 1024 ** 3,
      available: true,
      allowanceBytes: 300 * 1024 ** 3,
      concurrentTasks: 3,
      refusal: 'quota-exhausted',
      failure: null,
    })
  })

  it('reports no allowance while the account may not use hosted download, and none for a missing limit', async () => {
    const none = await summaryOf(setup({ license: proLicense }).deps)
    expect(none.hostedDownload).toMatchObject({ available: false, allowanceBytes: null, concurrentTasks: null })
    const unlimited = await summaryOf(setup({ account: ACCOUNT, services: [{ ...hostedService, limits: {} }] }).deps)
    expect(unlimited.hostedDownload).toMatchObject({ available: true, allowanceBytes: null, concurrentTasks: null })
  })
})
