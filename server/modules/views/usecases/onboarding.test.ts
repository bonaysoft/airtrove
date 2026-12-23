import { HOSTED_DOWNLOADER_KIND } from '@shared/types/acquisition'
import { describe, expect, it } from 'vitest'
import type { Deps } from './deps'
import { getOnboardingStatus } from './onboarding'

interface FixtureInput {
  downloaders?: Array<{ enabled: boolean; kind: string; node: { nodeName: string | null } | null }>
  indexers?: Array<{ enabled: boolean }>
  storages?: Array<{ isEnabled: boolean; healthStatus: 'online' | 'offline' | 'unknown' }> | null
}

function makeDeps(input: FixtureInput = {}): Deps {
  return {
    downloadersRepo: {
      list: async () => input.downloaders ?? [],
    },
    indexersRepo: {
      list: async () => input.indexers ?? [],
    },
    storagesRepo:
      input.storages === null
        ? undefined
        : {
            list: async (query: { page: number; pageSize: number }) => {
              expect(query).toEqual({ page: 1, pageSize: 100 })
              return { items: input.storages ?? [] }
            },
          },
  } as unknown as Deps
}

describe('getOnboardingStatus', () => {
  it('requires onboarding on a fresh instance with no downloader, indexer, or storage', async () => {
    const status = await getOnboardingStatus(makeDeps({ storages: null }))
    expect(status).toEqual({
      required: true,
      steps: {
        downloader: { done: false, hosted: false, selfHostedCount: 0 },
        indexer: { done: false, count: 0 },
        storage: { done: false, count: 0, healthyCount: 0 },
      },
    })
  })

  it('ignores disabled or unjoined downloaders, disabled indexers, and disabled storages', async () => {
    const status = await getOnboardingStatus(
      makeDeps({
        downloaders: [
          { enabled: false, kind: HOSTED_DOWNLOADER_KIND, node: null },
          { enabled: true, kind: 'agent', node: null },
          { enabled: false, kind: 'agent', node: { nodeName: 'Off' } },
        ],
        indexers: [{ enabled: false }],
        storages: [{ isEnabled: false, healthStatus: 'online' }],
      }),
    )
    expect(status.required).toBe(true)
    expect(status.steps.downloader).toEqual({ done: false, hosted: false, selfHostedCount: 0 })
    expect(status.steps.indexer).toEqual({ done: false, count: 0 })
    expect(status.steps.storage).toEqual({ done: false, count: 0, healthyCount: 0 })
  })

  it('no longer requires onboarding once downloader, indexer, and storage are active', async () => {
    const status = await getOnboardingStatus(
      makeDeps({
        downloaders: [{ enabled: true, kind: 'agent', node: { nodeName: 'Home' } }],
        indexers: [{ enabled: true }],
        storages: [
          { isEnabled: true, healthStatus: 'online' },
          { isEnabled: true, healthStatus: 'online' },
          { isEnabled: true, healthStatus: 'offline' },
        ],
      }),
    )
    expect(status.required).toBe(false)
    expect(status.steps.downloader).toEqual({ done: true, hosted: false, selfHostedCount: 1 })
    expect(status.steps.indexer).toEqual({ done: true, count: 1 })
    expect(status.steps.storage).toEqual({ done: true, count: 3, healthyCount: 2 })
  })

  it('requires onboarding while the indexer or the storage is missing, never for want of a downloader', async () => {
    const missingIndexer = await getOnboardingStatus(
      makeDeps({
        downloaders: [{ enabled: true, kind: HOSTED_DOWNLOADER_KIND, node: null }],
        storages: [{ isEnabled: true, healthStatus: 'online' }],
      }),
    )
    expect(missingIndexer.required).toBe(true)

    const missingDownloader = await getOnboardingStatus(
      makeDeps({
        indexers: [{ enabled: true }],
        storages: [{ isEnabled: true, healthStatus: 'online' }],
      }),
    )
    expect(missingDownloader.required).toBe(false)
    expect(missingDownloader.steps.downloader.done).toBe(false)

    const missingStorage = await getOnboardingStatus(
      makeDeps({
        downloaders: [{ enabled: true, kind: HOSTED_DOWNLOADER_KIND, node: null }],
        indexers: [{ enabled: true }],
      }),
    )
    expect(missingStorage.required).toBe(true)
  })
})
