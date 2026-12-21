import type { IndexerSearchItem } from '@shared/types/acquisition'
import { EncryptJWT } from 'jose'
import { describe, expect, it } from 'vitest'
import type { Deps } from './deps'
import {
  InvalidDownloadResourceRefError,
  issueTorrentResourceRef,
  resolveTorrentLinkMagnet,
  resolveTorrentResourceRef,
  shareReleaseId,
  torrentDownloadUrl,
} from './download-resource-ref'

const secret = 'independent-download-resource-reference-test-secret'
const item: IndexerSearchItem = {
  id: 'candidate-1',
  downloadTarget: null,
  title: 'Last Resort S01',
  fileName: null,
  indexer: 'test',
  size: 1,
  seeders: 1,
  leechers: 0,
  files: 1,
  protocol: 'torrent',
  publishDate: null,
  downloadUrl: null,
  magnetUrl: 'magnet:?xt=urn:btih:abc',
  infoUrl: null,
  infoHash: 'abc',
  categories: [],
  categoryIds: [],
  indexerFlags: [],
  imdbId: null,
  tmdbId: 44652,
  tvdbId: null,
}

describe('download resource references', () => {
  it('names a share release by its link without revealing it', async () => {
    const share = {
      ...item,
      protocol: 'cloudshare',
      magnetUrl: null,
      infoHash: null,
      downloadUrl: 'https://pan.quark.cn/s/abc',
    }
    const id = await shareReleaseId(secret, 'user-1', share)
    expect(id).toMatch(/^torrent:[0-9a-f]{64}$/)
    expect(id).not.toContain('abc')
    expect(await shareReleaseId(secret, 'user-1', share)).toBe(id)
    expect(await shareReleaseId(secret, 'user-2', share)).not.toBe(id)
    expect(await shareReleaseId(secret, 'user-1', { ...share, id: 'candidate-2' })).not.toBe(id)
  })

  it('round-trips a one-hour user-bound encrypted release reference', async () => {
    const now = new Date()
    const issued = await issueTorrentResourceRef(secret, 'user-1', 'tmdb:tv:44652', item, now)
    expect(issued.torrentId).toMatch(/^torrent:[0-9a-f]{64}$/)
    expect(issued.torrentId).not.toContain(item.id)
    expect(issued.sourceType).toBe('magnet')
    expect(issued.resourceRef).toMatch(/^torrent-ref:v1:/)
    expect(issued.resourceRef).not.toContain(item.magnetUrl)
    expect(Date.parse(issued.resourceRefExpiresAt) - now.getTime()).toBe(60 * 60 * 1000)
    await expect(resolveTorrentResourceRef(secret, 'user-1', issued.resourceRef)).resolves.toMatchObject({
      uri: item.magnetUrl,
      category: 'media:series',
      mediaKey: 'tmdb:tv:44652',
      tags: ['tmdbId=44652'],
    })
  })

  it('derives the TMDB tag from the canonical media key and keeps only external IDs', async () => {
    const issued = await issueTorrentResourceRef(secret, 'user-1', 'tmdb:tv:44652', {
      ...item,
      tmdbId: null,
      imdbId: 123,
      tvdbId: 456,
    })

    await expect(resolveTorrentResourceRef(secret, 'user-1', issued.resourceRef)).resolves.toMatchObject({
      tags: ['tmdbId=44652', 'imdbId=123', 'tvdbId=456'],
    })
  })

  it('keeps torrent identity stable while preparing different media associations', async () => {
    const first = await issueTorrentResourceRef(secret, 'user-1', 'tmdb:tv:44652', item)
    const second = await issueTorrentResourceRef(secret, 'user-1', 'tmdb:movie:550', item)

    expect(second.torrentId).toBe(first.torrentId)
    expect(second.resourceRef).not.toBe(first.resourceRef)
    await expect(resolveTorrentResourceRef(secret, 'user-1', second.resourceRef)).resolves.toMatchObject({
      mediaKey: 'tmdb:movie:550',
      category: 'media:movie',
    })
  })

  it('files a release with no media key and no target under other', async () => {
    const issued = await issueTorrentResourceRef(secret, 'user-1', '', item)

    await expect(resolveTorrentResourceRef(secret, 'user-1', issued.resourceRef)).resolves.toMatchObject({
      category: 'media:other',
    })
  })

  it('uses the magnet info hash for stable identity when providers use different GUIDs', async () => {
    const first = await issueTorrentResourceRef(secret, 'user-1', 'tmdb:tv:44652', {
      ...item,
      id: 'provider-guid-1',
      infoHash: null,
    })
    const second = await issueTorrentResourceRef(secret, 'user-1', 'tmdb:tv:44652', {
      ...item,
      id: 'provider-guid-2',
      infoHash: null,
      magnetUrl: 'magnet:?dn=Last.Resort&xt=urn:btih:ABC',
    })

    expect(second.torrentId).toBe(first.torrentId)
  })

  it('rejects references owned by another user or modified by the client', async () => {
    const issued = await issueTorrentResourceRef(secret, 'user-1', 'tmdb:tv:44652', item)
    await expect(resolveTorrentResourceRef(secret, 'user-2', issued.resourceRef)).rejects.toBeInstanceOf(
      InvalidDownloadResourceRefError,
    )
    const position = issued.resourceRef.length - 20
    const replacement = issued.resourceRef[position] === 'x' ? 'y' : 'x'
    const tampered = `${issued.resourceRef.slice(0, position)}${replacement}${issued.resourceRef.slice(position + 1)}`
    await expect(resolveTorrentResourceRef(secret, 'user-1', tampered)).rejects.toBeInstanceOf(
      InvalidDownloadResourceRefError,
    )
  })

  it('rejects expired and unknown reference versions', async () => {
    const expired = await issueTorrentResourceRef(
      secret,
      'user-1',
      'tmdb:tv:44652',
      item,
      new Date(Date.now() - 2 * 60 * 60 * 1000),
    )
    await expect(resolveTorrentResourceRef(secret, 'user-1', expired.resourceRef)).rejects.toBeInstanceOf(
      InvalidDownloadResourceRefError,
    )
    await expect(resolveTorrentResourceRef(secret, 'user-1', 'torrent-ref:v2:opaque')).rejects.toBeInstanceOf(
      InvalidDownloadResourceRefError,
    )
  })
})

describe('torrent links for fulfilment', () => {
  const hash = 'be96ccffc9d0c39130912cd9d1aeb1091cbedd00'
  const link = 'https://index.test/release.torrent'

  it.each([
    [null, 'http://index.test/release.torrent', 'http://index.test/release.torrent'],
    ['TORRENT', link, link],
    ['http', link, null],
    ['torrent', 'ftp://index.test/release.torrent', null],
    ['torrent', 'not a URL', null],
    ['torrent', null, null],
  ])('accepts only torrent releases with web links (%s, %s)', (protocol, downloadUrl, expected) => {
    expect(torrentDownloadUrl({ ...item, protocol, downloadUrl })).toBe(expected)
  })

  it('normalizes the v1 topic of a redirected magnet and preserves its tracker', async () => {
    const tracker = encodeURIComponent('https://tracker.test/announce')
    const uri = `magnet:?xt=${encodeURIComponent(`urn:btih:${hash.toUpperCase()}`)}&tr=${tracker}`
    await expect(resolveTorrentLinkMagnet(source('magnet', uri), link)).resolves.toEqual({
      infoHash: hash,
      uri: `magnet:?xt=urn:btih:${hash}&tr=${tracker}`,
    })
  })

  it.each([
    ['torrent_url', `magnet:?xt=urn:btih:${hash}`],
    ['magnet', `https://index.test/release?xt=urn:btih:${hash}`],
    ['magnet', `magnet:?xt=xurn:btih:${hash}`],
    ['magnet', `magnet:?xt=urn:btih:${hash}0`],
  ])('passes over a resolution without a valid v1 magnet (%s, %s)', async (sourceType, uri) => {
    await expect(resolveTorrentLinkMagnet(source(sourceType, uri), link)).resolves.toBeNull()
  })

  function source(sourceType: string, uri: string) {
    return {
      indexersRepo: { listEnabled: async () => [] },
      downloadSourceContent: { resolveTorrentLink: async () => ({ sourceType, uri }) },
    } as unknown as Deps
  }
})

describe('release size on download resource references', () => {
  const size = 3_573_558_811

  it('[spec: downloads/tasks/routing/refused-when-storage-full] round-trips a positive release size', async () => {
    const issued = await issueTorrentResourceRef(secret, 'user-1', 'tmdb:movie:872585', { ...item, size })
    await expect(resolveTorrentResourceRef(secret, 'user-1', issued.resourceRef)).resolves.toMatchObject({ size })
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] carries no size for a missing or non-positive release size', async () => {
    for (const value of [null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const issued = await issueTorrentResourceRef(secret, 'user-1', 'tmdb:movie:872585', { ...item, size: value })
      await expect(resolveTorrentResourceRef(secret, 'user-1', issued.resourceRef)).resolves.toMatchObject({
        size: null,
      })
    }
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] still resolves a legacy token that carries no size claim', async () => {
    const issued = await issueTorrentResourceRef(secret, 'user-1', 'tmdb:tv:44652', { ...item, size: null })
    await expect(resolveTorrentResourceRef(secret, 'user-1', issued.resourceRef)).resolves.toMatchObject({ size: null })
    const legacy = await token({
      kind: 'torrent',
      userId: 'user-1',
      sourceType: 'magnet',
      uri: item.magnetUrl,
      title: item.title,
      mediaKey: 'tmdb:tv:44652',
      category: 'media:series',
    })
    await expect(resolveTorrentResourceRef(secret, 'user-1', legacy)).resolves.toMatchObject({
      uri: item.magnetUrl,
      mediaKey: 'tmdb:tv:44652',
      size: null,
    })
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] ignores a size claim that is not a positive finite number', async () => {
    for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '3573558811', null]) {
      const resourceRef = await token({
        kind: 'torrent',
        userId: 'user-1',
        sourceType: 'magnet',
        uri: item.magnetUrl,
        title: item.title,
        mediaKey: 'tmdb:tv:44652',
        category: 'media:series',
        size: value,
      })
      await expect(resolveTorrentResourceRef(secret, 'user-1', resourceRef)).resolves.toMatchObject({ size: null })
    }
  })

  async function token(claims: Record<string, unknown>): Promise<string> {
    const key = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret)))
    const now = Math.floor(Date.now() / 1000)
    const encrypted = await new EncryptJWT(claims)
      .setProtectedHeader({ alg: 'dir', enc: 'A256GCM', typ: 'torrent-ref+jwt' })
      .setIssuedAt(now)
      .setExpirationTime(now + 3_600)
      .encrypt(key)
    return `torrent-ref:v1:${encrypted}`
  }
})
