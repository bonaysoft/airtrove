import type { ArchivedFile } from '@server/kernel/domain/media-file'
import {
  downloadArchived,
  downloadCompleted,
  downloaderConnected,
  downloadFailed,
  lookedUpHashesTried,
  savedFileRejected,
} from '@server/modules/acquisition'
import { memberPurged, memberRemoved } from '@server/modules/identity'
import { fileFiled, fileRemoved, songMerged } from '@server/modules/library'
import { createMemoryLibraryCatalog } from '@server/modules/library/testing'
import { notify } from '@server/modules/notifications'
import {
  backgroundTaskFailed,
  createEvents,
  createMemorySiteSettings,
  encryptConnectorPayload,
  eventDeliveryHandler,
  type Job,
  licenseSynced,
} from '@server/modules/platform'
import { createMemoryJobQueue, createMemoryJobsRepo } from '@server/modules/platform/testing'
import { requestedItem, requestRemoved, requestWithdrawn } from '@server/modules/requests'
import { createMemoryRequestsRepo } from '@server/modules/requests/testing'
import { playlistRemoved } from '@server/modules/shelf'
import { testMediaKinds } from '@server/test-support/media-kinds'
import { describe, expect, it, vi } from 'vitest'
import { type AppDeps, eventSubscribers } from './composition'

vi.mock('@server/modules/notifications', async (original) => ({
  ...(await original<typeof import('@server/modules/notifications')>()),
  notify: vi.fn(async () => undefined),
}))

const SECRET = '0123456789abcdef0123456789abcdef'
const NOW = Date.parse('2026-12-06T10:00:00.000Z')

const archived: ArchivedFile = {
  downloadId: 'download-1',
  mediaKey: 'tmdb:movie:550',
  releaseTitle: 'Fight.Club.1999.1080p',
  infoHash: null,
  storageId: 'storage-1',
  objectKey: 'Movies/Fight Club (1999)/Fight Club (1999).mkv',
  fileName: 'Fight Club (1999).mkv',
  contentType: 'video/x-matroska',
  sizeBytes: 100,
  fileIdx: 0,
  category: null,
}

async function setup(failures = 0) {
  const libraryCatalog = createMemoryLibraryCatalog()
  const requestsRepo = createMemoryRequestsRepo(libraryCatalog)
  const named = requestedItem(testMediaKinds.request, { mediaKey: archived.mediaKey })
  if (!named) throw new Error('A film is requested by its media key.')
  const itemId = await libraryCatalog.put(named.key, { title: 'Fight Club' })
  requestsRepo.store.rows.set('request-1', {
    id: 'request-1',
    requestedByUserId: 'mum',
    requesterName: 'Mum',
    itemId,
    asked: null,
    status: 'approved',
    rejectionReason: null,
    subscriptionId: null,
    fulfilment: null,
    fulfilmentMessage: null,
    fulfilmentDetail: null,
    lastSearchedAt: null,
    nextSearchAt: null,
    nextAirDate: null,
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
  })
  let left = failures
  const locateUpload = vi.fn(async (_config: unknown, objectKey: string) => {
    if (left-- > 0) throw new TypeError('The storage did not answer.')
    return objectKey
  })
  const filmKind = {
    owns: () => true,
    locate: async () => ({ collection: 'movies', items: [{ key: named.key, card: { title: 'Fight Club' } }] }),
  }
  const jobsRepo = createMemoryJobsRepo()
  const deps = {
    libraryCatalog,
    requestsRepo,
    siteSettings: createMemorySiteSettings(),
    notificationsRepo: {},
    mediaKinds: { ...testMediaKinds, library: [filmKind] },
    storagesRepo: {
      getEnabled: async () => ({
        id: 'storage-1',
        kind: 's3',
        endpoint: 'https://s3.test',
        bucket: 'media',
        region: 'auto',
        prefix: null,
        credentialsEncrypted: await encryptConnectorPayload(SECRET, { accessKeyId: 'a', secretAccessKey: 's' }),
        options: {},
      }),
    },
    storageGateways: { s3: { locateUpload } },
    downloadsRepo: {
      findById: async (id: string) =>
        id === archived.downloadId ? { id, status: 'completed', requestId: 'request-1' } : null,
    },
  } as unknown as AppDeps
  const subscribers = eventSubscribers(deps, () => SECRET)
  deps.events = createEvents(
    { jobsRepo, jobQueue: createMemoryJobQueue() },
    () => subscribers,
    () => NOW,
  )
  const retry = async () => {
    for (const job of [...jobsRepo.rows.values()].filter((row: Job) => row.kind === 'event_delivery')) {
      await eventDeliveryHandler(subscribers)(job)
    }
  }
  const told = () =>
    vi
      .mocked(notify)
      .mock.calls.filter(([, input]) => input.event === 'request-completed')
      .map(([, input]) => input)
  const request = () => requestsRepo.get('request-1')
  return { deps, jobsRepo, locateUpload, retry, told, request }
}

async function finish(deps: AppDeps) {
  await deps.events.publish(downloadArchived({ ...archived, category: null }))
  await deps.events.publish(
    downloadCompleted({ downloadId: archived.downloadId, requestId: 'request-1', releaseTitle: archived.releaseTitle }),
  )
}

describe('event subscribers (ADR 0025)', () => {
  it('lists who reacts to each event, the library filing before the requests settle', () => {
    const subscribers = eventSubscribers({} as AppDeps, () => SECRET)
    expect(subscribers.map(({ event, name }) => `${event} → ${name}`)).toEqual([
      `${licenseSynced.name} → acquisition.follow-license`,
      `${backgroundTaskFailed.name} → notifications.tell-background-task-failed`,
      `${downloadArchived.name} → library.file-downloaded-file`,
      `${fileFiled.name} → requests.complete-request-of-filed-file`,
      `${fileFiled.name} → requests.complete-request-of-transferred-file`,
      `${fileRemoved.name} → requests.reopen-request-of-removed-file`,
      `${downloadCompleted.name} → requests.settle-request`,
      `${downloadFailed.name} → acquisition.remember-refused-release`,
      `${downloadFailed.name} → requests.notify-download-failed`,
      `${downloadFailed.name} → requests.retry-refused-download`,
      `${downloaderConnected.name} → requests.resume-without-downloader`,
      `${requestWithdrawn.name} → acquisition.forget-requester`,
      `${requestWithdrawn.name} → requests.announce-request-changed`,
      `${requestRemoved.name} → requests.announce-request-changed`,
      `${memberRemoved.name} → requests.withdraw-removed-member`,
      `${memberPurged.name} → shelf.forget-member`,
      `${playlistRemoved.name} → subscriptions.forget-removed-playlist`,
      `${lookedUpHashesTried.name} → platform.report-hash-outcome`,
      `${savedFileRejected.name} → storage.remove-rejected-file`,
      `${memberPurged.name} → acquisition.forget-member`,
      `${songMerged.name} → shelf.move-song-rows`,
      `${songMerged.name} → requests.move-song-requests`,
      `${songMerged.name} → subscriptions.move-song-follows`,
    ])
  })

  it('completes a request once the library holds what its download brought, and tells its requester once [spec: requests/fulfil]', async () => {
    vi.mocked(notify).mockClear()
    const t = await setup()
    await finish(t.deps)
    expect(await t.request()).toMatchObject({ status: 'completed' })
    expect(t.told()).toEqual([expect.objectContaining({ requesterId: 'mum' })])
    expect([...t.jobsRepo.rows.values()]).toEqual([])
  })

  it('A request still completes when filing its download had to be retried [spec: requests/completes-after-filing-retry]', async () => {
    vi.mocked(notify).mockClear()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const t = await setup(1)
    await finish(t.deps)
    expect(await t.request()).toMatchObject({ status: 'approved' })
    expect(t.told()).toEqual([])
    expect([...t.jobsRepo.rows.values()]).toEqual([
      expect.objectContaining({
        kind: 'event_delivery',
        payload: expect.objectContaining({ subscriber: 'library.file-downloaded-file' }),
      }),
    ])

    await t.retry()
    expect(t.locateUpload).toHaveBeenCalledTimes(2)
    expect(await t.request()).toMatchObject({ status: 'completed' })
    expect(t.told()).toEqual([expect.objectContaining({ requesterId: 'mum' })])

    await t.retry()
    expect(await t.request()).toMatchObject({ status: 'completed' })
    expect(t.told()).toHaveLength(1)
    warn.mockRestore()
    error.mockRestore()
  })

  it('settles a request safely twice: the second run of each subscriber changes nothing', async () => {
    vi.mocked(notify).mockClear()
    const t = await setup()
    await finish(t.deps)
    await finish(t.deps)
    await t.deps.events.publish(fileFiled({ fileId: 'file-1', downloadId: archived.downloadId }))
    expect(await t.request()).toMatchObject({ status: 'completed' })
    expect(t.told()).toHaveLength(1)
    expect(await t.deps.libraryCatalog.holdsItems([(await t.request())?.itemId ?? ''])).toEqual([true])
  })
})
