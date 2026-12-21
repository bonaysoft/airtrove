import type { Env } from '@server/env'
import { ResourceConflictError } from '@server/kernel/errors'
import type { IndexerSearchItem } from '@shared/types/acquisition'
import { expect, it } from 'vitest'
import { DownloadSubmissionRejectedError } from '../ports'
import type { Deps } from './deps'
import { issueTorrentResourceRef } from './download-resource-ref'
import { LocalDownloadUnavailableError, prepareLocalDownload } from './local-downloads'

const secret = 'local-download-test-resource-reference-secret'
const env = { downloadResourceRefSecret: secret } as Env

it('[spec: indexing/anynab/private-address-refused] refuses an addon link it may not reach as a conflict', async () => {
  for (const release of [file(), torrentLink()]) {
    const { resourceRef } = await issueTorrentResourceRef(secret, 'user-1', 'tmdb:movie:550', release)
    const refused = await prepareLocalDownload(
      addonDeps(new DownloadSubmissionRejectedError('The link points into a private network.')),
      env,
      'user-1',
      resourceRef,
    ).catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(ResourceConflictError)
    expect(refused).toMatchObject({ message: 'The link points into a private network.' })
  }
})

it('reports any other failure to resolve the link as unavailable', async () => {
  const { resourceRef } = await issueTorrentResourceRef(secret, 'user-1', 'tmdb:movie:550', torrentLink())
  await expect(
    prepareLocalDownload(addonDeps(new Error('addon timed out')), env, 'user-1', resourceRef),
  ).rejects.toBeInstanceOf(LocalDownloadUnavailableError)
})

function addonDeps(error: Error): Deps {
  const fail = async () => {
    throw error
  }
  return {
    indexersRepo: { listEnabled: async () => [{ id: 'indexer-1', kind: 'anynab', config: {} }] },
    indexerGateways: { anynab: { matchesDownloadUrl: () => true, fileUrl: fail, resolveDownloadSource: fail } },
  } as never as Deps
}

function torrentLink(): IndexerSearchItem {
  return { ...release(), protocol: 'torrent', downloadUrl: 'https://addon.test/releases/r1' }
}

function file(): IndexerSearchItem {
  return { ...release(), protocol: 'http', downloadUrl: 'https://addon.test/releases/r2' }
}

function release(): IndexerSearchItem {
  return {
    id: 'candidate-1',
    downloadTarget: null,
    title: 'Fight Club 1999',
    fileName: null,
    indexer: 'Addon',
    size: 1,
    seeders: 1,
    leechers: 0,
    files: 1,
    protocol: 'torrent',
    publishDate: null,
    downloadUrl: null,
    magnetUrl: null,
    infoUrl: null,
    infoHash: null,
    categories: [],
    categoryIds: [],
    indexerFlags: [],
    imdbId: 137523,
    tmdbId: 550,
    tvdbId: null,
  }
}
