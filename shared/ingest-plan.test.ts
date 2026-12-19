import { describe, expect, it } from 'vitest'
import { DEFAULT_FULFILMENT_RULES, type FulfilmentRules, judgeRelease } from './fulfilment-rules'
import { type IngestCapabilities, ingestMethods, rankForIngest, shareProviders } from './ingest-plan'
import { analyzeIndexerRelease } from './release-analysis'
import type { IndexerSearchItem } from './types/acquisition'

const quark: IngestCapabilities = {
  storageKind: 'quark',
  transfersShares: true,
  reusesDigests: true,
  shareSources: ['aliyundrive'],
  readableShares: ['quark', 'aliyundrive'],
}

describe('ingestMethods', () => {
  it('downloads a torrent or file whatever the drive', () => {
    expect(ingestMethods({ protocol: null }, null)).toEqual(['download'])
    expect(ingestMethods({ protocol: 'http' }, quark)).toEqual(['download'])
  })

  it('transfers a share on the same drive before reading it, and tries an instant copy of one on another', () => {
    expect(ingestMethods({ protocol: 'cloudshare', provider: 'quark' }, quark)).toEqual(['transfer', 'download'])
    expect(ingestMethods({ protocol: 'cloudshare', provider: 'aliyundrive' }, quark)).toEqual(['instant', 'download'])
  })

  it('offers nothing a drive cannot do', () => {
    const plain = { ...quark, transfersShares: false, reusesDigests: false, readableShares: [] }
    expect(ingestMethods({ protocol: 'cloudshare', provider: 'quark' }, plain)).toEqual([])
    expect(ingestMethods({ protocol: 'cloudshare', provider: 'aliyundrive' }, plain)).toEqual([])
    expect(ingestMethods({ protocol: 'cloudshare', provider: 'baidu' }, quark)).toEqual([])
    expect(ingestMethods({ protocol: 'cloudshare' }, quark)).toEqual([])
    expect(ingestMethods({ protocol: 'cloudshare', provider: 'quark' }, null)).toEqual([])
  })
})

const GB = 1024 ** 3
let next = 0

function release(title: string, overrides: Partial<IndexerSearchItem> = {}): IndexerSearchItem {
  next += 1
  return {
    id: `r${next}`,
    downloadTarget: null,
    title,
    fileName: null,
    indexer: 'AirIndex',
    size: 4 * GB,
    seeders: 100,
    leechers: 0,
    files: 1,
    protocol: 'torrent',
    publishDate: null,
    downloadUrl: null,
    magnetUrl: null,
    infoUrl: null,
    infoHash: String(next).padStart(40, '0'),
    categories: [],
    categoryIds: [],
    indexerFlags: [],
    imdbId: null,
    tmdbId: null,
    tvdbId: null,
    ...overrides,
  }
}

function share(title: string, provider: string): IndexerSearchItem {
  return release(title, {
    protocol: 'cloudshare',
    provider,
    downloadUrl: `https://${provider}.test/s/${next}`,
    seeders: 0,
    infoHash: null,
  })
}

const film = { kind: 'movie' as const }
const fourKAnd1080p: FulfilmentRules = {
  ...DEFAULT_FULFILMENT_RULES,
  video: { ...DEFAULT_FULFILMENT_RULES.video, tiers: ['2160p-hdr', '2160p', '1080p'] },
}
const always = { downloadable: () => true }

describe('shareProviders', () => {
  const providers = [
    'quark',
    'uc',
    'xunlei',
    'pikpak',
    'guangya',
    'tianyi',
    'mobile',
    '115',
    'aliyundrive',
    'baidu',
    '123pan',
  ]

  it('is exactly the drives ingestMethods could bring a share in from [spec: requests/share-search-scope]', () => {
    const plain = { ...quark, transfersShares: false, reusesDigests: false, readableShares: [] }
    const reading = { ...plain, readableShares: ['baidu'] }
    const copying = { ...plain, reusesDigests: true }
    for (const capabilities of [quark, plain, reading, copying, null]) {
      const usable = providers.filter(
        (provider) => ingestMethods({ protocol: 'cloudshare', provider }, capabilities).length > 0,
      )
      expect([...shareProviders(capabilities)].sort()).toEqual(usable.sort())
    }
    expect(shareProviders(quark).sort()).toEqual(['aliyundrive', 'quark'])
    expect(shareProviders(plain)).toEqual([])
  })
})

describe('rankForIngest', () => {
  it('lists the own-drive share, then the other-drive share, then the 4K torrent, and turns down 720p [spec: requests/manual-ingest-order]', () => {
    const uhdTorrent = release('Film.2023.2160p.WEB-DL.DV.HDR.H.265', { seeders: 500 })
    const otherDrive = share('Film.2023.1080p.BluRay.x264', 'aliyundrive')
    const ownDrive = share('Film.2023.1080p.WEB-DL.H.264', 'quark')
    const sdTorrent = release('Film.2023.720p.WEB-DL.H.264', { seeders: 900 })
    const releases = [uhdTorrent, otherDrive, ownDrive, sdTorrent]

    const ranked = rankForIngest(fourKAnd1080p, film, releases, quark, always)

    expect(ranked.map((pick) => [pick.release, pick.method])).toEqual([
      [ownDrive, 'transfer'],
      [otherDrive, 'instant'],
      [uhdTorrent, 'download'],
    ])
    expect(ranked.map((pick) => analyzeIndexerRelease(pick.release).resolution.id)).toEqual(['1080p', '1080p', '2160p'])
    expect(judgeRelease(fourKAnd1080p, film, sdTorrent, always)).toMatchObject({ accepted: false })
  })

  it('ranks a same-disk share ahead of a higher-tier torrent, keeping the tier order among shares [spec: requests/share-outranks-torrent]', () => {
    const uhd = release('Film.2023.2160p.WEB-DL.DV.HDR.H.265', { seeders: 50 })
    const hd = share('Film.2023.1080p.WEB-DL.H.264', 'quark')
    const sd = share('Film.2023.720p.WEB-DL.H.264', 'quark')
    const ranked = rankForIngest(DEFAULT_FULFILMENT_RULES, film, [uhd, sd, hd], quark, always)
    expect(ranked.map((pick) => pick.release)).toEqual([hd, sd, uhd])
  })

  it('leaves out a share the drive cannot bring in, so a torrent comes first [spec: requests/share-falls-back]', () => {
    const elsewhere = share('Film.2023.1080p.WEB-DL.H.264', '115')
    const torrent = release('Film.2023.1080p.WEB-DL.H.264', { seeders: 900 })
    const ranked = rankForIngest(DEFAULT_FULFILMENT_RULES, film, [elsewhere, torrent], quark, always)
    expect(ranked.map((pick) => pick.release)).toEqual([torrent])
  })
})
