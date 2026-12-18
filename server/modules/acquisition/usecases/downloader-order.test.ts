import { createMemorySiteSettings } from '@server/modules/platform'
import { describe, expect, it, vi } from 'vitest'
import type { DownloaderRecord } from '../ports'
import type { Deps } from './deps'
import { getDownloaderOrder, InvalidDownloaderOrderError, setDownloaderOrder } from './download-routing'

vi.mock('./downloaders', () => ({
  listDownloaders: async (deps: Deps) =>
    (await deps.downloadersRepo.list()).map(({ id, kind }) => ({ id, kind, description: id })),
}))

function downloader(id: string, kind: DownloaderRecord['kind'] = 'agent'): DownloaderRecord {
  return { id, kind, enabled: true } as unknown as DownloaderRecord
}

function setup() {
  const downloaders = [
    downloader('hosted', 'hosted'),
    downloader('nas'),
    { ...downloader('qbit'), kind: 'qbittorrent' } as unknown as DownloaderRecord,
  ]
  const siteSettings = createMemorySiteSettings()
  const deps = {
    siteSettings,
    downloadersRepo: { list: async () => downloaders, listEnabled: async () => downloaders },
  } as unknown as Deps
  return { deps, siteSettings }
}

describe('downloader order [spec: downloads/tasks/routing/routing-order]', () => {
  it('lists the enabled node downloaders, the hosted one first until the administrator orders them', async () => {
    const { deps } = setup()
    expect((await getDownloaderOrder(deps)).items.map(({ id }) => id)).toEqual(['hosted', 'nas'])
  })

  it('saves the order and answers it as it now stands', async () => {
    const { deps, siteSettings } = setup()
    const saved = await setDownloaderOrder(deps, ['nas', 'hosted'], 1)
    expect(saved.items.map(({ id }) => id)).toEqual(['nas', 'hosted'])
    expect(await siteSettings.get('downloader_order')).toEqual(['nas', 'hosted'])
  })

  it('refuses an order that lists a downloader twice, or too many', async () => {
    const { deps, siteSettings } = setup()
    await expect(setDownloaderOrder(deps, ['nas', 'nas'])).rejects.toBeInstanceOf(InvalidDownloaderOrderError)
    const tooMany = Array.from({ length: 101 }, (_, index) => `node-${index}`)
    await expect(setDownloaderOrder(deps, tooMany)).rejects.toBeInstanceOf(InvalidDownloaderOrderError)
    expect(await siteSettings.get('downloader_order')).toBeNull()
  })
})
