import type { DownloadRecord } from '@server/modules/acquisition'
import { createMemoryUserSettings } from '@server/modules/identity/testing'
import { movieKey } from '@server/modules/library'
import { createMemoryLibraryCatalog, type MemoryLibraryCatalog } from '@server/modules/library/testing'
import { createMemorySiteSettings, type LiveEventsGateway } from '@server/modules/platform'
import type { DomainEvent } from '@server/modules/platform/ports'
import { plainlyRequested } from '@server/test-support/requested-items'
import type { LiveEvent } from '@shared/types/platform'
import { describe, expect, it, vi } from 'vitest'
import type { RequestsRepo } from '../ports'
import { createMemoryRequestsRepo } from '../testing'
import type { Deps } from './deps'
import { announceRequestChanged, withLiveRequests } from './live-events'
import { completeRequestOfFiledFile } from './request-fulfilment'
import { requestWithdrawn, retellWithdrawals, withdrawRequest, withdrawRequestsOfSubscription } from './requests'

function gateway() {
  const published: LiveEvent[] = []
  const live: LiveEventsGateway = {
    publish: vi.fn(async (event: LiveEvent) => {
      published.push(event)
      return { listeners: 1 }
    }),
  }
  return { live, published }
}

async function setup() {
  const { live, published } = gateway()
  const libraryCatalog = createMemoryLibraryCatalog()
  const memory = createMemoryRequestsRepo(libraryCatalog)
  const deps = {
    requestsRepo: withLiveRequests(memory, live),
    libraryCatalog,
    liveEvents: live,
    userSettings: createMemoryUserSettings(),
    siteSettings: createMemorySiteSettings(),
    mediaKinds: plainlyRequested(),
  } as unknown as Deps
  deps.events = {
    publish: async (event: DomainEvent) => {
      if (event.name === requestWithdrawn.name) await announceRequestChanged(deps)
    },
  } as Deps['events']
  const film = (tmdbId: number) => libraryCatalog.put(movieKey(tmdbId), { title: `Film ${tmdbId}` })
  const ask = async (id: string, tmdbId: number, subscriptionId: string | null = null) =>
    memory.create({
      id,
      requestedByUserId: 'alice',
      itemId: await film(tmdbId),
      createdAt: tmdbId,
      status: 'pending',
      subscriptionId,
    })
  return { deps, memory, published, ask }
}

describe('live events of requests', () => {
  it('tell members a request changed only when a write took effect, and leave withdrawals to their event', async () => {
    const { live, published } = gateway()
    const inner = {
      create: async () => ({ id: 'r1' }),
      setFulfilment: async () => undefined,
      transition: async () => false,
      withdraw: async () => true,
      withdrawForSubscription: async () => ['r1', 'r2'],
    } as unknown as RequestsRepo
    const requests = withLiveRequests(inner, live)

    await requests.create({} as never)
    await requests.setFulfilment('r1', {} as never, 0)
    await requests.transition('r1', 'approved', { status: 'completed' }, 0)
    await requests.withdraw('r1', 'alice', 0)
    await requests.withdrawForSubscription('follow-1', 0)

    expect(published).toEqual([{ type: 'request.changed' }, { type: 'request.changed' }])
    expect(withLiveRequests(inner, undefined)).toBe(inner)
    await announceRequestChanged({})
    expect(published).toHaveLength(2)
  })

  it('send one message for a withdrawal, and none for a withdrawal that changed nothing', async () => {
    const { deps, published, ask } = await setup()
    await ask('r1', 1)
    await ask('r2', 2)
    await withdrawRequest(deps, { userId: 'alice', isAdmin: false }, 'r1')
    expect(published).toEqual([{ type: 'request.changed' }])

    vi.spyOn(deps.requestsRepo, 'withdraw').mockResolvedValueOnce(false)
    await expect(withdrawRequest(deps, { userId: 'alice', isAdmin: false }, 'r2')).rejects.toThrow()
    expect(published).toHaveLength(1)
  })

  it('send one message per request a subscription withdraws, and one for a re-told withdrawal', async () => {
    const { deps, memory, published, ask } = await setup()
    await ask('r1', 1, 'follow-1')
    await ask('r2', 2, 'follow-1')
    await ask('r3', 3, 'follow-2')
    expect(await withdrawRequestsOfSubscription(deps, 'follow-1', 10)).toEqual(['r1', 'r2'])
    expect(published).toEqual([{ type: 'request.changed' }, { type: 'request.changed' }])

    memory.store.addDownload('r1', { id: 'd1', status: 'failed', forUserId: 'alice' })
    expect(await retellWithdrawals(deps)).toBe(1)
    expect(published).toHaveLength(3)
  })
})

describe('a file filed after its download ended', () => {
  function filedDownload(overrides: Partial<DownloadRecord> = {}): DownloadRecord {
    return { id: 'd1', status: 'completed', requestId: 'r1', ...overrides } as DownloadRecord
  }

  async function approve(
    t: Awaited<ReturnType<typeof setup>>,
    id = 'r1',
    tmdbId = 1,
    status: 'approved' | 'completed' = 'approved',
  ) {
    const itemId = await (t.deps.libraryCatalog as MemoryLibraryCatalog).put(movieKey(tmdbId), {
      title: `Film ${tmdbId}`,
    })
    await t.memory.create({
      id,
      requestedByUserId: 'alice',
      itemId,
      createdAt: tmdbId,
      status: 'approved',
      subscriptionId: null,
    })
    if (status === 'completed') await t.memory.transition(id, 'approved', { status: 'completed' }, tmdbId + 1)
    return itemId
  }

  function downloadsWith(record: DownloadRecord | null) {
    return {
      findById: vi.fn(async (id: string) => (record?.id === id ? record : null)),
    }
  }

  it('tells open pages when the library does not yet hold the whole requested item, leaving the request approved', async () => {
    const t = await setup()
    await approve(t)
    Object.assign(t.deps, { downloadsRepo: downloadsWith(filedDownload()) })

    await completeRequestOfFiledFile(t.deps, { downloadId: 'd1' })

    expect(t.published).toEqual([{ type: 'download.changed', id: 'd1' }])
    expect(await t.memory.get('r1')).toMatchObject({ status: 'approved' })
  })

  it('lets the request completion announce itself when the library now holds the item', async () => {
    const t = await setup()
    await approve(t)
    await (t.deps.libraryCatalog as MemoryLibraryCatalog).hold(movieKey(1))
    Object.assign(t.deps, { downloadsRepo: downloadsWith(filedDownload()) })

    await completeRequestOfFiledFile(t.deps, { downloadId: 'd1' })

    expect(await t.memory.get('r1')).toMatchObject({ status: 'completed' })
    expect(t.published.some((event) => event.type === 'request.changed')).toBe(true)
    expect(t.published.some((event) => event.type === 'download.changed')).toBe(false)
  })

  it('tells open pages once for a later upgrade file whose request already completed', async () => {
    const t = await setup()
    await approve(t, 'r1', 1, 'completed')
    Object.assign(t.deps, { downloadsRepo: downloadsWith(filedDownload()) })

    await completeRequestOfFiledFile(t.deps, { downloadId: 'd1' })

    expect(t.published).toEqual([{ type: 'download.changed', id: 'd1' }])
    expect(await t.memory.get('r1')).toMatchObject({ status: 'completed' })
  })

  it('tells open pages for an administrator download with no request', async () => {
    const t = await setup()
    Object.assign(t.deps, { downloadsRepo: downloadsWith(filedDownload({ requestId: null })) })

    await completeRequestOfFiledFile(t.deps, { downloadId: 'd1' })

    expect(t.published).toEqual([{ type: 'download.changed', id: 'd1' }])
  })

  it('tells open pages when the request the download names no longer exists', async () => {
    const t = await setup()
    Object.assign(t.deps, { downloadsRepo: downloadsWith(filedDownload({ requestId: 'gone' })) })

    await completeRequestOfFiledFile(t.deps, { downloadId: 'd1' })

    expect(t.published).toEqual([{ type: 'download.changed', id: 'd1' }])
  })

  it('says nothing while the download is still running', async () => {
    const t = await setup()
    await approve(t)
    Object.assign(t.deps, { downloadsRepo: downloadsWith(filedDownload({ status: 'running' })) })

    await completeRequestOfFiledFile(t.deps, { downloadId: 'd1' })

    expect(t.published).toEqual([])
    expect(await t.memory.get('r1')).toMatchObject({ status: 'approved' })
  })

  it('says nothing for a file with no download or an unknown one', async () => {
    const t = await setup()
    Object.assign(t.deps, { downloadsRepo: downloadsWith(filedDownload()) })

    await completeRequestOfFiledFile(t.deps, { downloadId: null })
    await completeRequestOfFiledFile(t.deps, { downloadId: 'unknown' })

    expect(t.published).toEqual([])
  })

  it('resolves with no live gateway, and when the gateway refuses the announcement', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const t = await setup()
    await approve(t)
    Object.assign(t.deps, { downloadsRepo: downloadsWith(filedDownload()) })
    t.deps.liveEvents = undefined
    await expect(completeRequestOfFiledFile(t.deps, { downloadId: 'd1' })).resolves.toBeUndefined()
    expect(t.published).toEqual([])

    t.deps.liveEvents = {
      publish: async () => {
        throw new Error('live down')
      },
    }
    await expect(completeRequestOfFiledFile(t.deps, { downloadId: 'd1' })).resolves.toBeUndefined()
    warn.mockRestore()
  })
})
