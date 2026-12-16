import { DEFAULT_FULFILMENT_RULES, type FulfilmentTarget } from '@shared/fulfilment-rules'
import type { DownloadWorkLabel, TorrentFull } from '@shared/types/acquisition'
import type { StorageChoice } from '@shared/types/storage'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ReleaseSearchDialog, type ReleaseSearchMedia } from '@/components/release-search-dialog'
import { downloadWorkLabel, getSongReleaseSearchContext } from '@/lib/release-search-context'
import '@/i18n'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { server } from '@/test/msw'
import { fileRelease } from '@/test/releases'

const RESOURCE_REF = 'torrent-ref:v1:opaque'
const DOWNLOADS_STORAGE_ID = '90000000-0000-4000-8000-000000000001'
const ARCHIVE_STORAGE_ID = '90000000-0000-4000-8000-000000000002'
const RELEASE_TITLE = 'Roald Dahl Matilda 1988 EPUB'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('a release found by a search', () => {
  it('downloads locally as a file or a magnet, or stores it in a chosen storage, from one menu [spec: search/release-download-choices]', async () => {
    serveStorages([storage(DOWNLOADS_STORAGE_ID, 'Downloads', true), storage(ARCHIVE_STORAGE_ID, 'Archive', false)])
    const submitted: unknown[] = []
    let local: { kind: 'file' | 'magnet'; href: string } = { kind: 'file', href: '/api/downloads/local/content' }
    server.use(
      http.post('/api/downloads', async ({ request }) => {
        const input = (await request.json()) as { storageId?: string }
        submitted.push(input)
        if (input.storageId) return HttpResponse.json({ id: 'remote-task', status: 'submitted' }, { status: 201 })
        return HttpResponse.json(
          {
            id: 'local',
            ...local,
            mediaType: 'application/x-bittorrent',
            filename: 'Matilda.torrent',
            expiresAt: '2099-01-01T00:00:00.000Z',
            links: { self: '/api/downloads/local' },
          },
          { status: 201 },
        )
      }),
    )
    const opened: string[] = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      opened.push(this.getAttribute('href') ?? '')
    })

    renderDialog()
    expect(await screen.findByText(RELEASE_TITLE)).toBeInTheDocument()

    await chooseFromDownloadMenu('Download locally')
    await waitFor(() => expect(opened).toEqual(['/api/downloads/local/content']))

    local = { kind: 'magnet', href: 'magnet:?xt=urn:btih:local' }
    await chooseFromDownloadMenu('Download locally')
    await waitFor(() => expect(opened.at(-1)).toBe('magnet:?xt=urn:btih:local'))

    await chooseFromDownloadMenu('Archive')
    await waitFor(() => expect(submitted).toHaveLength(3))
    expect(submitted).toEqual([
      { resourceRef: RESOURCE_REF },
      { resourceRef: RESOURCE_REF },
      { resourceRef: RESOURCE_REF, storageId: ARCHIVE_STORAGE_ID },
    ])
  })

  it("downloads a release served as a file locally through Airtrove's link, showing no seeders [spec: search/release-download-choices]", async () => {
    serveStorages([])
    const submitted: unknown[] = []
    server.use(
      http.post('/api/downloads', async ({ request }) => {
        submitted.push(await request.json())
        return HttpResponse.json(
          {
            id: 'local:file',
            kind: 'file',
            href: '/api/downloads/local:file/content',
            mediaType: 'application/epub+zip',
            filename: 'Matilda.epub',
            expiresAt: '2099-01-01T00:00:00.000Z',
            links: { self: '/api/downloads/local:file' },
          },
          { status: 201 },
        )
      }),
    )
    const opened: string[] = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      opened.push(this.getAttribute('href') ?? '')
    })

    renderDialog([
      fileRelease(RELEASE_TITLE, { downloadTarget: 'ebook', categories: ['Books'], resourceRef: RESOURCE_REF }),
    ])
    expect(await screen.findByText(RELEASE_TITLE)).toBeInTheDocument()
    expect(screen.getByText('File download')).toBeInTheDocument()
    expect(screen.queryByText(/seeders/i)).toBeNull()

    await chooseFromDownloadMenu('Download locally')
    await waitFor(() => expect(opened).toEqual(['/api/downloads/local:file/content']))
    expect(submitted).toEqual([{ resourceRef: RESOURCE_REF }])
  })

  it("stores a song's download with the song's title, artists and cover, for the Downloads page to show [spec: downloads/list/song-shown]", async () => {
    serveStorages([storage(ARCHIVE_STORAGE_ID, 'Archive', true)])
    const submitted: unknown[] = []
    server.use(
      http.post('/api/downloads', async ({ request }) => {
        submitted.push(await request.json())
        return HttpResponse.json({ id: 'remote-task', status: 'submitted' }, { status: 201 })
      }),
    )
    const song = getSongReleaseSearchContext({
      mediaKey: 'airmeta:song:01JSONG0000000000000000000',
      title: 'Lucky Day',
      artists: ['Utada Hikaru', 'Shiina Ringo'],
      coverUrl: 'https://images.example/album-cover.jpg',
    })

    renderDialog([release], downloadWorkLabel(song))
    expect(await screen.findByText(RELEASE_TITLE)).toBeInTheDocument()
    await chooseFromDownloadMenu('Archive')

    await waitFor(() =>
      expect(submitted).toEqual([
        {
          resourceRef: RESOURCE_REF,
          storageId: ARCHIVE_STORAGE_ID,
          work: {
            title: 'Lucky Day',
            creators: ['Utada Hikaru', 'Shiina Ringo'],
            imageUrl: 'https://images.example/album-cover.jpg',
          },
        },
      ]),
    )
  })

  it('offers the storages by name, the default one first, and names no download node [spec: search/release-download-choices]', async () => {
    serveStorages([storage(ARCHIVE_STORAGE_ID, 'Archive', false), storage(DOWNLOADS_STORAGE_ID, 'Downloads', true)])

    renderDialog()
    expect(await screen.findByText(RELEASE_TITLE)).toBeInTheDocument()

    const choices = await openDownloadMenu()
    expect(choices.map((choice) => choice.textContent)).toEqual(['Download locally', 'Downloads', 'Archive'])
  })

  it('says no storage is connected instead of listing nodes [spec: search/release-download-choices]', async () => {
    serveStorages([])

    renderDialog()
    expect(await screen.findByText(RELEASE_TITLE)).toBeInTheDocument()

    const choices = await openDownloadMenu()
    expect(choices.map((choice) => choice.textContent)).toEqual(['Download locally', 'No storage connected yet'])
  })
})

async function openDownloadMenu() {
  const trigger = screen.getByRole('button', { name: 'Download' })
  await waitFor(() => expect(trigger).toBeEnabled())
  fireEvent.click(trigger)
  return screen.findAllByRole('menuitem')
}

async function chooseFromDownloadMenu(choice: string) {
  await openDownloadMenu()
  fireEvent.click(await screen.findByRole('menuitem', { name: choice }))
}

function renderDialog(items: TorrentFull[] = [release], work?: DownloadWorkLabel) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <ReleaseSearchDialog
        media={media}
        query="Matilda Roald Dahl 1988 ebook"
        items={items}
        loading={false}
        error={null}
        onClose={() => {}}
        onSearch={() => {}}
        rules={DEFAULT_FULFILMENT_RULES}
        rulesLoading={false}
        target={bookTarget}
        work={work}
      />
    </QueryClientProvider>,
  )
}

function serveStorages(storages: unknown[]) {
  server.use(
    http.get('/api/storages', () =>
      HttpResponse.json({
        items: storages,
        pagination: { page: 1, pageSize: 50, totalItems: storages.length, totalPages: storages.length > 0 ? 1 : 0 },
      }),
    ),
  )
}

function storage(id: string, name: string, isDefault: boolean): StorageChoice {
  return { id, name, kind: 's3', isDefault, isEnabled: true, healthStatus: 'online' }
}

const bookTarget: FulfilmentTarget = { kind: 'book', bookFormat: 'ebook' }

const media: ReleaseSearchMedia = {
  id: 45883,
  kind: 'movie',
  title: 'Matilda',
  originalTitle: 'Matilda',
  overview: '',
  posterUrl: null,
  backdropUrl: null,
  releaseYear: '1988',
  rating: null,
  genres: [],
}

const release: TorrentFull = {
  id: 'release-1',
  downloadTarget: 'ebook',
  title: RELEASE_TITLE,
  fileName: null,
  indexer: 'Prowlarr',
  size: 700 * 1024 * 1024,
  quality: {
    resolution: 'other',
    source: 'unknown',
    codec: null,
    hdr: null,
    audio: null,
    tier: 'unknown',
    warnings: [],
  },
  availability: { tier: 'high' },
  seeders: 42,
  leechers: 1,
  files: 10,
  publishDate: null,
  links: { self: '/api/torrents/release-1' },
  sourceType: 'torrent_url',
  infoUrl: null,
  categories: ['Books', 'Ebook'],
  categoryIds: [7000, 7020],
  indexerFlags: [],
  imdbId: null,
  tmdbId: null,
  tvdbId: null,
  resourceRef: RESOURCE_REF,
  resourceRefExpiresAt: '2099-01-01T00:00:00.000Z',
}
