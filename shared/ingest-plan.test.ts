import { describe, expect, it } from 'vitest'
import { DEFAULT_FULFILMENT_RULES, type FulfilmentRules, judgeRelease } from './fulfilment-rules'
import { type IngestCapabilities, ingestAction, ingestOffers, rankForIngest, shareProviders } from './ingest-plan'
import { analyzeIndexerRelease } from './release-analysis'
import type { IndexerSearchItem, IngestDestinationSummary } from './types/acquisition'

const quark: IngestCapabilities = {
  storageKind: 'quark',
  transfersShares: true,
  instantSources: ['aliyundrive'],
}

describe('ingestAction [spec: requests/ingest-action-table]', () => {
  it('downloads a torrent or file whatever the drive', () => {
    expect(ingestAction({ protocol: null }, null)).toBe('download')
    expect(ingestAction({ protocol: 'http' }, quark)).toBe('download')
  })

  it('offers nothing for a Usenet release [spec: indexing/indexers/usenet-never-picked]', () => {
    expect(ingestAction({ protocol: 'usenet' }, quark)).toBeNull()
    expect(ingestAction({ protocol: 'usenet' }, null)).toBeNull()
  })

  it('gives a share one action: a transfer on its own drive, an instant copy onto another whose digests it covers', () => {
    expect(ingestAction({ protocol: 'cloudshare', provider: 'quark' }, quark)).toBe('transfer')
    expect(ingestAction({ protocol: 'cloudshare', provider: 'aliyundrive' }, quark)).toBe('instant')
  })

  it('never downloads a share: a share the drive can neither transfer nor copy is left out', () => {
    const plain = { ...quark, transfersShares: false, instantSources: [] }
    expect(ingestAction({ protocol: 'cloudshare', provider: 'quark' }, plain)).toBeNull()
    expect(ingestAction({ protocol: 'cloudshare', provider: 'aliyundrive' }, plain)).toBeNull()
    expect(ingestAction({ protocol: 'cloudshare', provider: 'baidu' }, quark)).toBeNull()
    expect(ingestAction({ protocol: 'cloudshare' }, quark)).toBeNull()
    expect(ingestAction({ protocol: 'cloudshare', provider: 'quark' }, null)).toBeNull()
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

  it('is exactly the drives a share could be brought in from [spec: requests/share-search-scope]', () => {
    const plain = { ...quark, transfersShares: false, instantSources: [] }
    const copying = { ...plain, instantSources: ['uc', 'tianyi'] }
    for (const capabilities of [quark, plain, copying, null]) {
      const usable = providers.filter(
        (provider) => ingestAction({ protocol: 'cloudshare', provider }, capabilities) !== null,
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

    expect(ranked.map((pick) => [pick.release, pick.action])).toEqual([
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

describe('the ingest action table [spec: requests/ingest-action-table]', () => {
  it('lists transfers, then instant copies, then downloads, each tier in the order the rules prefer', () => {
    const uhdTorrent = release('Film.2023.2160p.WEB-DL.DV.HDR.H.265', { seeders: 500 })
    const hdTorrent = release('Film.2023.1080p.WEB-DL.H.264', { seeders: 900 })
    const uhdInstant = share('Film.2023.2160p.WEB-DL.H.265', 'aliyundrive')
    const hdInstant = share('Film.2023.1080p.BluRay.x264', 'aliyundrive')
    const hdTransfer = share('Film.2023.1080p.WEB-DL.H.264', 'quark')
    const unreachable = share('Film.2023.2160p.BluRay.x265', 'baidu')

    const ranked = rankForIngest(
      fourKAnd1080p,
      film,
      [hdTorrent, hdInstant, unreachable, uhdTorrent, hdTransfer, uhdInstant],
      quark,
      always,
    )

    expect(ranked.map((pick) => [pick.release, pick.action])).toEqual([
      [hdTransfer, 'transfer'],
      [uhdInstant, 'instant'],
      [hdInstant, 'instant'],
      [uhdTorrent, 'download'],
      [hdTorrent, 'download'],
    ])
  })
})

describe('ingestOffers [spec: requests/manual-ingest-methods]', () => {
  const destination = (storageId: string, capabilities: IngestCapabilities): IngestDestinationSummary => ({
    storageId,
    name: storageId,
    kind: capabilities.storageKind,
    isDefault: false,
    automaticFor: [],
    capabilities,
  })
  const quarkDrive = destination('quark-drive', quark)
  const pan123 = destination('123-drive', { storageKind: '123pan', transfersShares: true, instantSources: ['uc'] })
  const pikpak = destination('pikpak-drive', { storageKind: 'pikpak', transfersShares: true, instantSources: [] })
  const ucDrive = destination('uc-drive', { storageKind: 'uc', transfersShares: true, instantSources: [] })
  const drives = [quarkDrive, pan123, pikpak, ucDrive]

  it('lists only the drives that can take a share, the automatic one first when it can', () => {
    const ucShare = { protocol: 'cloudshare', provider: 'uc' }
    expect(ingestOffers(ucShare, drives, '123-drive').map(({ destination, action }) => [destination, action])).toEqual([
      [pan123, 'instant'],
      [ucDrive, 'transfer'],
    ])
  })

  it('puts the cheapest drive first when the automatic drive cannot take the share', () => {
    const ucShare = { protocol: 'cloudshare', provider: 'uc' }
    expect(
      ingestOffers(ucShare, drives, 'pikpak-drive').map(({ destination, action }) => [destination, action]),
    ).toEqual([
      [ucDrive, 'transfer'],
      [pan123, 'instant'],
    ])
    expect(ingestOffers({ protocol: 'cloudshare', provider: 'baidu' }, drives, 'pikpak-drive')).toEqual([])
  })
})
