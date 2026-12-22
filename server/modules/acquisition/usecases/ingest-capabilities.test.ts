import { Buffer } from 'node:buffer'
import type { Env } from '@server/env'
import { createMemorySiteSettings } from '@server/modules/platform'
import { createSecretSealer } from '@server/modules/platform/usecases/secret-sealer'
import type { StorageGateway, StorageRecord } from '@server/modules/storage'
import { mobileStorageGateway } from '@server/modules/storage/gateways/drives/mobile'
import { hashCacheSettings } from '@server/test-support/site-settings'
import type { SiteSettingValues } from '@shared/settings'
import { describe, expect, it, vi } from 'vitest'
import type { Deps } from './deps'
import {
  ingestCapabilities,
  listIngestDestinations,
  lookedUpShareSources,
  shareSearchScope,
} from './ingest-capabilities'

function storage(id: string, kind: string, isDefault = false): StorageRecord {
  return { id, name: id, kind, isEnabled: true, isDefault } as StorageRecord
}

const reads = { listShareFiles: async () => [] }
const gateways = {
  quark: { ...reads, transferShare: async () => undefined, digests: { algorithms: ['md5', 'sha1'] } },
  uc: {
    ...reads,
    transferShare: async () => undefined,
    shareDigests: ['md5'],
    digests: { algorithms: ['md5', 'sha1'] },
  },
  tianyi: { ...reads, shareDigests: ['md5'], digests: { algorithms: ['md5', 'partMd5'], partSizeBytes: 10 } },
  '123pan': { digests: { algorithms: ['md5'] } },
  s3: {},
} as unknown as Record<string, StorageGateway>

const QUARK = storage('quark-1', 'quark')
const UC = storage('uc-1', 'uc')
const TIANYI = storage('tianyi-1', 'tianyi')
const PAN = storage('pan-1', '123pan', true)
const S3 = storage('s3-1', 's3')

function deps(enabled: StorageRecord[], settings: Partial<SiteSettingValues> = {}) {
  return {
    siteSettings: createMemorySiteSettings(settings),
    storageGateways: gateways,
    storagesRepo: {
      listEnabled: async () => enabled,
      getEnabled: async (id: string) => enabled.find((record) => record.id === id) ?? null,
      getDefault: async () => enabled.find((record) => record.isDefault) ?? null,
    },
  } as unknown as Pick<Deps, 'storagesRepo' | 'storageGateways' | 'siteSettings'>
}

const env = { settings: { storageRouting: { tv: 's3-1' } } } as unknown as Env

describe('ingest capabilities', () => {
  it('[spec: requests/manual-ingest-methods] tells what each enabled drive can do with a share and what an automatic search brings onto it', async () => {
    const destinations = await listIngestDestinations(deps([QUARK, PAN, S3]), env)
    expect(
      destinations.map(({ storage, capabilities, automaticFor }) => [storage.id, capabilities, automaticFor]),
    ).toEqual([
      ['quark-1', { storageKind: 'quark', transfersShares: true, instantSources: [] }, []],
      [
        'pan-1',
        { storageKind: '123pan', transfersShares: false, instantSources: [] },
        ['movie', 'music', 'ebook', 'audiobook'],
      ],
      ['s3-1', { storageKind: 's3', transfersShares: false, instantSources: [] }, ['tv']],
    ])
  })

  it('[spec: requests/cross-disk-instant] offers a cross-drive source only when the digests it vouches for cover what the target asks for', async () => {
    const all = [QUARK, UC, TIANYI, PAN, S3]
    expect((await ingestCapabilities(deps(all), PAN)).instantSources).toEqual(['uc', 'tianyi'])
    expect((await ingestCapabilities(deps(all), QUARK)).instantSources).toEqual([])
    expect((await ingestCapabilities(deps(all), TIANYI)).instantSources).toEqual([])
    expect((await ingestCapabilities(deps(all), S3)).instantSources).toEqual([])
  })

  it("[spec: requests/share-digest-trust] never offers a drive whose share digests are not the content's own", async () => {
    expect((await ingestCapabilities(deps([QUARK, PAN]), PAN)).instantSources).toEqual([])
  })

  it('[spec: requests/share-search-scope] searches shares only on the drives some enabled storage can bring them in from', async () => {
    expect(await shareSearchScope(deps([TIANYI, PAN]))).toEqual(['tianyi'])
    expect(await shareSearchScope(deps([QUARK, TIANYI, PAN, S3]))).toEqual(['quark', 'tianyi'])
    expect(await shareSearchScope(deps([PAN, S3]))).toEqual([])
  })

  it('reads no share of a drive no enabled storage connects', async () => {
    expect(await ingestCapabilities(deps([PAN]), PAN)).toMatchObject({ instantSources: [] })
    expect(await listIngestDestinations({ storageGateways: gateways } as never, env)).toEqual([])
  })

  describe('looking shares up', () => {
    const lookedUpHashes = () => ['md5'] as const
    const lookingUp = {
      ...gateways,
      tianyi: { ...gateways.tianyi, lookedUpHashes },
      baidu: { ...reads, lookupDigests: ['md5'], digests: { algorithms: ['md5', 'partMd5'] }, lookedUpHashes },
      '123pan': { ...gateways['123pan'], lookedUpHashes },
    } as unknown as Record<string, StorageGateway>
    const BAIDU = storage('baidu-1', 'baidu')
    const all = [QUARK, UC, TIANYI, BAIDU, PAN]
    const sourcesOf = async (target: StorageRecord, settings: Partial<SiteSettingValues>) =>
      (await ingestCapabilities({ ...deps(all, settings), storageGateways: lookingUp }, target)).instantSources

    it('adds the drives whose shares list a real hash, for a drive that takes looked-up ones [spec: downloads/hash-cache/shares/share-looked-up]', async () => {
      expect(await sourcesOf(TIANYI, hashCacheSettings())).toEqual(['uc', 'baidu'])
      expect(await sourcesOf(PAN, hashCacheSettings())).toEqual(['uc', 'tianyi', 'baidu'])
      expect(await sourcesOf(QUARK, hashCacheSettings())).toEqual([])
    })

    it('adds none without an account or with reporting off [spec: downloads/hash-cache/look-ups/no-look-ups-while-off]', async () => {
      for (const settings of [{}, hashCacheSettings({ isReporting: false })]) {
        expect(await sourcesOf(TIANYI, settings)).toEqual([])
        expect(await sourcesOf(PAN, settings)).toEqual(['uc', 'tianyi'])
      }
    })
  })

  describe('a mobile sign-in that takes no looked-up hashes', () => {
    const SECRET = '0123456789abcdef0123456789abcdef'
    const sealer = createSecretSealer(() => SECRET)
    const basic = Buffer.from('pc:13800000000:secret').toString('base64')
    const application = {
      clientId: 'app',
      clientSecret: 'secret',
      refreshToken: '{"deviceId":"d","token":"t","expiresAt":1}',
    }
    const mobileSources = {
      ...reads,
      uc: { ...reads, shareDigests: ['md5'], readShareRanges: async () => [] },
      baidu: { ...reads, lookupDigests: ['md5'] },
    } as unknown as Record<string, StorageGateway>
    const UC_RECORD = storage('uc-1', 'uc')
    const BAIDU_RECORD = storage('baidu-1', 'baidu')

    async function mobileRecord(
      id: string,
      credentials: unknown,
      options: StorageRecord['options'] = { forcePathStyle: true },
    ) {
      return {
        ...storage(id, 'mobile'),
        credentialsEncrypted: await sealer.seal(credentials),
        options,
      } as StorageRecord
    }

    function mobileDeps(
      enabled: StorageRecord[],
      storageGateways: Record<string, StorageGateway>,
      settings: Partial<SiteSettingValues> = hashCacheSettings(),
    ) {
      return {
        ...deps(enabled, settings),
        storageGateways,
        secretSealer: sealer,
      } as unknown as Parameters<typeof ingestCapabilities>[0]
    }

    const gatewaysWith = (mobile: StorageGateway = mobileStorageGateway) =>
      ({ ...mobileSources, mobile }) as unknown as Record<string, StorageGateway>

    it('offers an application-signed mobile storage no looked-up copy [spec: downloads/hash-cache/shares/sign-in-without-look-ups]', async () => {
      const target = await mobileRecord('mobile-app', application)
      const enabled = [target, UC_RECORD, BAIDU_RECORD]
      const deps = mobileDeps(enabled, gatewaysWith())
      expect(await ingestCapabilities(deps, target)).toMatchObject({
        instantSources: [],
        transfersShares: true,
      })
      expect(await lookedUpShareSources(deps, target)).toEqual([])
    })

    it('keeps the looked-up copies for a mobile storage signed in on the web [spec: downloads/hash-cache/shares/sign-in-without-look-ups]', async () => {
      for (const credentials of [{ cookieCloud: true }, { driveSession: basic }]) {
        const target = await mobileRecord('mobile-web', credentials)
        const enabled = [target, UC_RECORD, BAIDU_RECORD]
        const deps = mobileDeps(enabled, gatewaysWith())
        expect((await ingestCapabilities(deps, target)).instantSources).toEqual(['uc', 'baidu'])
        expect(await lookedUpShareSources(deps, target)).toEqual(['uc', 'baidu'])
      }
    })

    it('lists every mobile storage and keeps the offers of the web-signed one without a network call [spec: downloads/hash-cache/shares/sign-in-without-look-ups]', async () => {
      const app = await mobileRecord('mobile-app', application)
      const web = await mobileRecord('mobile-web', { cookieCloud: true })
      const corrupt = {
        ...(await mobileRecord('mobile-corrupt', { cookieCloud: true })),
        credentialsEncrypted: 'corrupt',
      }
      const enabled = [app, web, corrupt, UC_RECORD, BAIDU_RECORD]
      const fetchSpy = vi.fn()
      vi.stubGlobal('fetch', fetchSpy)
      try {
        const destinations = await listIngestDestinations(mobileDeps(enabled, gatewaysWith()), {
          settings: {},
        } as unknown as Env)
        expect(destinations.map(({ storage: record }) => record.id)).toEqual([
          'mobile-app',
          'mobile-web',
          'mobile-corrupt',
          'uc-1',
          'baidu-1',
        ])
        const sourcesOf = (id: string) =>
          destinations.find(({ storage: record }) => record.id === id)?.capabilities.instantSources
        expect(sourcesOf('mobile-app')).toEqual([])
        expect(sourcesOf('mobile-web')).toEqual(['uc', 'baidu'])
        expect(sourcesOf('mobile-corrupt')).toEqual([])
        expect(fetchSpy).not.toHaveBeenCalled()
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('keeps the copies its own digests cover for an application-signed mobile storage [spec: downloads/hash-cache/shares/sign-in-without-look-ups]', async () => {
      const target = await mobileRecord('mobile-app', application)
      const enabled = [target, UC_RECORD, BAIDU_RECORD]
      const mobile = { ...mobileStorageGateway, digests: { algorithms: ['md5' as const] } }
      expect((await ingestCapabilities(mobileDeps(enabled, gatewaysWith(mobile)), target)).instantSources).toEqual([
        'uc',
      ])
    })

    it('does not search shares on a drive only an application-signed mobile storage can take [spec: downloads/hash-cache/shares/sign-in-without-look-ups]', async () => {
      const uc = { ...reads, shareDigests: ['md5'], readShareRanges: async () => [] }
      const storageGateways = { ...reads, mobile: mobileStorageGateway, uc } as unknown as Record<
        string,
        StorageGateway
      >
      const app = await mobileRecord('mobile-app', application)
      expect(await shareSearchScope(mobileDeps([app, UC_RECORD], storageGateways))).not.toContain('uc')
      const web = await mobileRecord('mobile-web', { cookieCloud: true })
      expect(await shareSearchScope(mobileDeps([web, UC_RECORD], storageGateways))).toContain('uc')
    })
  })
})
