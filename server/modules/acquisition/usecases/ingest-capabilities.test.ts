import type { StorageGateway, StorageRecord } from '@server/modules/storage'
import { describe, expect, it } from 'vitest'
import type { Deps } from './deps'
import { ingestCapabilities, listIngestDestinations, shareSearchScope } from './ingest-capabilities'

function storage(id: string, kind: string): StorageRecord {
  return { id, name: id, kind, isEnabled: true } as StorageRecord
}

const reads = { listShareFiles: async () => [], createShareDownloadRequest: async () => ({ url: '', headers: {} }) }
const gateways = {
  quark: { ...reads, transferShare: async () => undefined },
  tianyi: { ...reads, shareDigest: 'md5' },
  '123pan': { digests: { algorithms: ['md5'] } },
  s3: {},
} as unknown as Record<string, StorageGateway>

const QUARK = storage('quark-1', 'quark')
const PAN = storage('pan-1', '123pan')
const S3 = storage('s3-1', 's3')

function deps(enabled: StorageRecord[]) {
  return {
    storageGateways: gateways,
    storagesRepo: { listEnabled: async () => enabled },
  } as unknown as Pick<Deps, 'storagesRepo' | 'storageGateways'>
}

describe('ingest capabilities', () => {
  it('tells what each enabled drive can do with a share', async () => {
    const destinations = await listIngestDestinations(deps([QUARK, PAN, S3]))
    expect(destinations.map(({ storage, capabilities }) => [storage.id, capabilities])).toEqual([
      [
        'quark-1',
        {
          storageKind: 'quark',
          transfersShares: true,
          reusesDigests: false,
          shareSources: [],
          readableShares: ['quark'],
        },
      ],
      [
        'pan-1',
        {
          storageKind: '123pan',
          transfersShares: false,
          reusesDigests: true,
          shareSources: [],
          readableShares: ['quark'],
        },
      ],
      [
        's3-1',
        {
          storageKind: 's3',
          transfersShares: false,
          reusesDigests: false,
          shareSources: [],
          readableShares: ['quark'],
        },
      ],
    ])
  })

  it('[spec: requests/cross-disk-instant] offers a cross-drive source only when its share listing carries a digest the target matches', async () => {
    const TIANYI = storage('tianyi-1', 'tianyi')
    const capabilities = await ingestCapabilities(deps([QUARK, TIANYI, PAN, S3]), PAN)
    expect(capabilities.shareSources).toEqual(['tianyi'])
    expect((await ingestCapabilities(deps([QUARK, TIANYI, PAN, S3]), S3)).shareSources).toEqual([])
  })

  it('[spec: requests/share-search-scope] searches shares only on the drives some enabled storage can bring them in from', async () => {
    const TIANYI = storage('tianyi-1', 'tianyi')
    expect(await shareSearchScope(deps([TIANYI, PAN]))).toEqual(['tianyi'])
    expect(await shareSearchScope(deps([QUARK, TIANYI, PAN, S3]))).toEqual(['quark', 'tianyi'])
    expect(await shareSearchScope(deps([PAN, S3]))).toEqual([])
  })

  it('reads no share of a drive no enabled storage connects', async () => {
    expect(await ingestCapabilities(deps([PAN]), PAN)).toMatchObject({ shareSources: [], readableShares: [] })
    expect(await listIngestDestinations({ storageGateways: gateways } as never)).toEqual([])
  })
})
