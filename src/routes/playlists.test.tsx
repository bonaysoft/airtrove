import { DEFAULT_FULFILMENT_RULES } from '@shared/fulfilment-rules'
import type { PlaylistDetails, PlaylistSummary, PlaylistVideoEntry } from '@shared/types/shelf'
import type { PlaylistPage } from '@shared/types/views'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { server } from '@/test/msw'
import { paged } from '@/test/paged'
import { pageOf } from '@/test/pages'
import { fileRelease } from '@/test/releases'
import { renderApp } from '@/test/render-app'

function summary(overrides: Partial<PlaylistSummary> & Pick<PlaylistSummary, 'id' | 'name'>): PlaylistSummary {
  return {
    media: 'video',
    videoCount: 0,
    audioCount: 0,
    covers: [],
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  }
}

function entry(
  entryId: string,
  tmdbId: number,
  title: string,
  overrides: Partial<PlaylistVideoEntry> = {},
): PlaylistVideoEntry {
  return {
    entryId,
    kind: 'movie',
    tmdbId,
    seasonNumber: null,
    episodeNumber: null,
    title,
    episodeTitle: null,
    releaseYear: '2010',
    overview: `${title} overview`,
    rating: 8.2,
    posterUrl: null,
    backdropUrl: `https://image.tmdb.org/t/p/w780/${tmdbId}.jpg`,
    durationSeconds: 2 * 3600,
    ...overrides,
  }
}

afterEach(() => sessionStorage.clear())

describe('Mine → Playlists', () => {
  it('lists playlists, filters them by kind and makes a new one [spec: playlists/list-and-create]', async () => {
    const created: unknown[] = []
    const asked: string[] = []
    const stored = [
      summary({
        id: 'pl-2',
        name: 'Commute',
        videoCount: 1,
        audioCount: 24,
        updatedAt: '2026-12-02T00:00:00.000Z',
      }),
      summary({
        id: 'pl-1',
        name: 'Weekend',
        videoCount: 6,
        covers: ['https://img/a.jpg', 'https://img/b.jpg'],
      }),
    ]
    server.use(
      http.get('/api/playlists', ({ request }) => {
        const query = new URL(request.url).searchParams
        const kind = query.get('kind')
        asked.push(`${kind} ${query.get('orderBy')} ${query.get('page')}`)
        const items = stored.filter((playlist) =>
          kind === 'music' ? playlist.audioCount > 0 : kind === 'video' ? playlist.audioCount === 0 : true,
        )
        return HttpResponse.json(pageOf(items))
      }),
      http.post('/api/playlists', async ({ request }) => {
        created.push(await request.json())
        return HttpResponse.json(
          { ...summary({ id: 'pl-new', name: 'Kids' }), entries: [], runtimeSeconds: null },
          {
            status: 201,
          },
        )
      }),
      http.get('/api/playlists/pl-new', () =>
        HttpResponse.json({ ...summary({ id: 'pl-new', name: 'Kids' }), entries: [], runtimeSeconds: null }),
      ),
    )
    const { router } = renderApp('/playlists', { role: 'user' })

    expect(await screen.findByRole('heading', { level: 1, name: 'Playlists' })).toBeInTheDocument()
    const rail = screen.getByRole('list', { name: 'Main navigation' })
    expect(within(rail).getByRole('link', { name: 'Playlists' })).toHaveAttribute('aria-current', 'page')

    const grid = screen.getByRole('region', { name: 'Playlists' })
    await within(grid).findByText('Weekend')
    expect(
      within(grid)
        .getAllByRole('link')
        .map((card) => card.textContent),
    ).toEqual(['Commute24 songs · 1 films', 'Weekend6 films'])
    expect(screen.getByRole('button', { name: 'All 2' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Music' }))
    await waitFor(() =>
      expect(
        within(grid)
          .getAllByRole('link')
          .map((card) => card.textContent),
      ).toEqual(['Commute24 songs · 1 films']),
    )
    expect(await screen.findByRole('button', { name: 'Music 1' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Films & Series' }))
    await waitFor(() =>
      expect(
        within(grid)
          .getAllByRole('link')
          .map((card) => card.textContent),
      ).toEqual(['Weekend6 films']),
    )

    expect(asked).toEqual(['all updatedAt desc 1', 'music updatedAt desc 1', 'video updatedAt desc 1'])
    expect(within(grid).queryByRole('button', { name: 'New playlist' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'New playlist' }))
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Kids' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/playlists/pl-new'))
    expect(created).toEqual([{ name: 'Kids', titles: [] }])
    expect(await screen.findByText(/This playlist is empty/)).toBeInTheDocument()
  })

  it('shows the empty message and keeps New playlist in the toolbar when there are no playlists', async () => {
    server.use(http.get('/api/playlists', () => HttpResponse.json(pageOf([]))))
    renderApp('/playlists', { role: 'user' })
    expect(await screen.findByText(/No playlists yet/)).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Playlists' })).toBeNull()
    expect(screen.getByRole('button', { name: 'New playlist' })).toBeInTheDocument()
  })
})

describe('a playlist', () => {
  let playlist: PlaylistDetails
  const writes: Array<{ method: string; path: string; body?: unknown }> = []

  beforeEach(() => {
    writes.length = 0
    playlist = {
      ...summary({ id: 'pl-1', name: 'Weekend', videoCount: 3 }),
      durationSeconds: 6 * 3600 + 18 * 60,
      entries: [
        entry('e1', 550, 'Fight Club'),
        entry('e2', 27205, 'Inception'),
        entry('e3', 95396, 'Severance', {
          kind: 'episode',
          seasonNumber: 1,
          episodeNumber: 2,
          episodeTitle: 'Half Loop',
          releaseYear: null,
        }),
      ],
    }
    HTMLElement.prototype.setPointerCapture = vi.fn()
    server.use(
      http.get('/api/playlists/pl-1', () => HttpResponse.json(playlist)),
      http.get('/api/playlists', () => HttpResponse.json(pageOf([playlist]))),
      http.patch('/api/playlists/pl-1/entries/:entryId', async ({ request, params }) => {
        const body = (await request.json()) as { position: number }
        writes.push({ method: 'PATCH', path: String(params.entryId), body })
        const entries = playlist.entries.filter((item) => item.entryId !== params.entryId)
        entries.splice(
          body.position,
          0,
          playlist.entries.find((item) => item.entryId === params.entryId) as PlaylistVideoEntry,
        )
        playlist = { ...playlist, entries }
        return HttpResponse.json(playlist)
      }),
      http.delete('/api/playlists/pl-1/entries/:entryId', ({ params }) => {
        writes.push({ method: 'DELETE', path: String(params.entryId) })
        playlist = { ...playlist, entries: playlist.entries.filter((item) => item.entryId !== params.entryId) }
        return new HttpResponse(null, { status: 204 })
      }),
      http.delete('/api/playlists/pl-1', () => {
        writes.push({ method: 'DELETE', path: 'pl-1' })
        return new HttpResponse(null, { status: 204 })
      }),
      http.get('/api/catalog/:resource/:id', () => HttpResponse.json({ title: 'not found' }, { status: 404 })),
      http.get('/api/playback/movies/:id', () => HttpResponse.json({ title: 'not found' }, { status: 404 })),
    )
  })

  const titles = () =>
    within(screen.getByRole('region', { name: 'Weekend' }))
      .getAllByRole('listitem')
      .map((row) => row.querySelector('h3')?.textContent)

  it('plays all, shuffles, reorders and removes [spec: playlists/play-reorder-remove]', async () => {
    const { router } = renderApp('/playlists/pl-1', { role: 'user' })

    expect(await screen.findByRole('heading', { level: 1, name: 'Weekend' })).toBeInTheDocument()
    expect(screen.getByText('3 films · about 6 h 18 min')).toBeInTheDocument()
    expect(titles()).toEqual(['Fight Club2010', 'Inception2010', 'SeveranceS1 E2 · Half Loop'])

    fireEvent.keyDown(screen.getByRole('button', { name: 'Drag to reorder: Inception' }), { key: 'ArrowUp' })
    await waitFor(() => expect(titles()).toEqual(['Inception2010', 'Fight Club2010', 'SeveranceS1 E2 · Half Loop']))
    expect(writes).toEqual([{ method: 'PATCH', path: 'e2', body: { position: 0 } }])
    expect(await screen.findByText('Moved to position 1')).toBeInTheDocument()

    const handle = screen.getByRole('button', { name: 'Drag to reorder: Inception' })
    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientY: 0 })
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 400 })
    fireEvent.pointerUp(handle, { pointerId: 1, clientY: 400 })
    await waitFor(() => expect(titles()).toEqual(['Fight Club2010', 'SeveranceS1 E2 · Half Loop', 'Inception2010']))
    expect(writes.at(-1)).toEqual({ method: 'PATCH', path: 'e2', body: { position: 2 } })

    fireEvent.click(screen.getByRole('button', { name: 'Remove from playlist: Fight Club' }))
    await waitFor(() => expect(titles()).toEqual(['SeveranceS1 E2 · Half Loop', 'Inception2010']))
    expect(writes.at(-1)).toEqual({ method: 'DELETE', path: 'e1' })

    fireEvent.click(screen.getByRole('button', { name: 'Play all' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/watch/tv/95396/1/2'))
    expect(router.state.location.search).toBe('?queue=pl-1')
    const queue = JSON.parse(sessionStorage.getItem('play-queue') ?? '{}') as { items: Array<{ path: string }> }
    expect(queue.items.map((item) => item.path)).toEqual(['/watch/tv/95396/1/2', '/watch/movie/27205'])
  })

  it('shuffles the entries into a random order', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const { router } = renderApp('/playlists/pl-1', { role: 'user' })
    fireEvent.click(await screen.findByRole('button', { name: 'Shuffle' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/watch/movie/27205'))
    const queue = JSON.parse(sessionStorage.getItem('play-queue') ?? '{}') as { items: Array<{ path: string }> }
    expect(queue.items.map((item) => item.path)).toEqual([
      '/watch/movie/27205',
      '/watch/tv/95396/1/2',
      '/watch/movie/550',
    ])
    vi.restoreAllMocks()
  })

  it('deletes the playlist after asking', async () => {
    const { router } = renderApp('/playlists/pl-1', { role: 'user' })
    fireEvent.click(await screen.findByRole('button', { name: 'More' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete playlist' }))
    const dialog = await screen.findByRole('dialog', { name: 'Delete playlist' })
    expect(dialog).toHaveTextContent('Delete “Weekend”? It is deleted in Jellyfin clients too.')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/playlists'))
    expect(writes).toEqual([{ method: 'DELETE', path: 'pl-1' }])
  })

  it('says when a playlist is not there', async () => {
    server.use(
      http.get('/api/playlists/gone', () => HttpResponse.json({ title: 'Playlist not found.' }, { status: 404 })),
    )
    renderApp('/playlists/gone', { role: 'user' })
    expect(await screen.findByText('This playlist was not found.')).toBeInTheDocument()
  })
})

describe('a playlist of songs', () => {
  const STREAM = 'https://app.test/api/file.mp3'
  const RELEASE = 'airmeta:album:mb-1a2b3c4d-0000-4000-8000-000000000001'

  function track(index: number, title: string, songKey: string) {
    return {
      id: `t${index}`,
      albumKey: RELEASE,
      albumTitle: 'OK Computer',
      artist: 'Radiohead',
      artistKey: 'airmeta:artist:mb-a',
      coverUrl: null,
      discNumber: 1,
      trackNumber: index,
      title,
      songKey,
      durationMs: 383_000,
      format: 'mp3',
      bitDepth: null,
      sampleRateHz: 44_100,
      sizeBytes: 1024,
      addedAt: '2026-12-01T00:00:00.000Z',
      streamUrl: STREAM,
    }
  }

  const R1 = 'airmeta:song:mb-0f8f9c1e-1111-4000-8000-000000000001'
  const R2 = 'airmeta:song:am-01a27b53-b461-7caa-a89c-92572d2c3d23'
  const songs = [
    { entryId: 'e1', mediaKey: R1, title: 'Airbag' },
    { entryId: 'e2', mediaKey: R2, title: 'Paranoid Android' },
  ].map((song, index) => ({
    entryId: song.entryId,
    kind: 'track' as const,
    mediaKey: song.mediaKey,
    title: song.title,
    artists: ['Radiohead'],
    album: { mediaKey: RELEASE, title: 'OK Computer' },
    coverUrl: null,
    durationSeconds: 383,
    held: true,
    identity: 'matched' as const,
    request: null,
    ...(index === 100 ? {} : {}),
  }))

  let playlist: PlaylistPage
  const writes: Array<{ method: string; path: string; body?: unknown }> = []

  beforeEach(() => {
    writes.length = 0
    playlist = {
      ...summary({ id: 'pl-m', name: 'Commut', media: 'music', audioCount: 2 }),
      durationSeconds: 766,
      entries: songs,
      source: null,
    }
    HTMLElement.prototype.setPointerCapture = vi.fn()
    server.use(
      http.get('/api/playlists/pl-m', () => HttpResponse.json(playlist)),
      http.get('/api/playlists', () => HttpResponse.json(pageOf([playlist]))),
      http.patch('/api/playlists/pl-m/entries/:entryId', async ({ request, params }) => {
        const body = (await request.json()) as { position: number }
        writes.push({ method: 'PATCH', path: String(params.entryId), body })
        const entries = playlist.entries.filter((item) => item.entryId !== params.entryId)
        entries.splice(
          body.position,
          0,
          playlist.entries.find((item) => item.entryId === params.entryId) as PlaylistPage['entries'][number],
        )
        playlist = { ...playlist, entries }
        return HttpResponse.json(playlist)
      }),
      http.delete('/api/playlists/pl-m/entries/:entryId', ({ params }) => {
        writes.push({ method: 'DELETE', path: String(params.entryId) })
        playlist = { ...playlist, entries: playlist.entries.filter((item) => item.entryId !== params.entryId) }
        return new HttpResponse(null, { status: 204 })
      }),
      http.get('/api/music-library/tracks', () =>
        HttpResponse.json(paged({ items: [track(1, 'Airbag', R1), track(2, 'Paranoid Android', R2)] })),
      ),
    )
  })

  const titles = () =>
    within(screen.getByRole('region', { name: 'Commut' }))
      .getAllByRole('listitem')
      .map((row) => row.querySelector('h3')?.textContent)

  it('plays all, reorders and removes, and opens each song [spec: playlists/songs-play]', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      this.dispatchEvent(new Event('play'))
      return Promise.resolve()
    })
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
      this.dispatchEvent(new Event('pause'))
    })
    playlist = {
      ...playlist,
      source: { provider: 'netease', ownerName: 'saltbo', lastSyncedAt: '2026-12-01T00:00:00.000Z' },
    }
    renderApp('/playlists/pl-m', { role: 'user' })

    expect(await screen.findByRole('heading', { level: 1, name: 'Commut' })).toBeInTheDocument()
    expect(screen.getByText('2 songs · about 13 min')).toBeInTheDocument()
    expect(titles()).toEqual(['Airbag', 'Paranoid Android'])
    expect(screen.getAllByText(/Radiohead/).length).toBe(2)

    expect(screen.getByRole('link', { name: 'Airbag' })).toHaveAttribute(
      'href',
      '/music/songs/mb-0f8f9c1e-1111-4000-8000-000000000001',
    )

    const playAll = screen.getByRole('button', { name: 'Play all' })
    await waitFor(() => expect(playAll).toBeEnabled())
    fireEvent.click(playAll)
    expect(await screen.findByRole('region', { name: 'Now playing' })).toHaveTextContent('Airbag')

    fireEvent.keyDown(screen.getByRole('button', { name: 'Drag to reorder: Paranoid Android' }), { key: 'ArrowUp' })
    await waitFor(() => expect(titles()).toEqual(['Paranoid Android', 'Airbag']))
    expect(writes).toEqual([{ method: 'PATCH', path: 'e2', body: { position: 0 } }])

    fireEvent.click(screen.getByRole('button', { name: 'Remove from playlist: Airbag' }))
    await waitFor(() => expect(titles()).toEqual(['Paranoid Android']))
    expect(writes.at(-1)).toEqual({ method: 'DELETE', path: 'e1' })
  })

  it('says where a synced playlist comes from and when it last synced [spec: music/playlists/synced]', async () => {
    playlist = {
      ...playlist,
      source: { provider: 'netease', ownerName: 'saltbo', lastSyncedAt: '2026-12-01T00:00:00.000Z' },
    }
    renderApp('/playlists/pl-m', { role: 'user' })

    expect(await screen.findByText(/netease/i)).toBeInTheDocument()
    expect(screen.getByText(/saltbo/)).toBeInTheDocument()
    expect(screen.getByText(/Last synced/)).toBeInTheDocument()
    expect(screen.queryByRole('switch')).toBeNull()
  })

  it('requests the missing songs with one press [spec: music/playlists/request-button]', async () => {
    const pressed: string[] = []
    playlist = {
      ...playlist,
      entries: [
        { ...songs[0], held: false },
        { ...songs[1], held: false, identity: 'not_found' },
      ],
    }
    server.use(
      http.post('/api/playlists/pl-m/requests', () => {
        pressed.push('pl-m')
        return HttpResponse.json({ requested: 2, remaining: 0 })
      }),
    )
    renderApp('/playlists/pl-m', { role: 'user' })

    const buttons = await screen.findAllByRole('button', { name: 'Request' })
    fireEvent.click(buttons[0])
    await waitFor(() => expect(pressed).toEqual(['pl-m']))
    expect(await screen.findByText('Requested 2 songs')).toBeInTheDocument()
  })

  it('offers no playlist request when every song is held [spec: music/playlists/request-button]', async () => {
    renderApp('/playlists/pl-m', { role: 'user' })
    expect(await screen.findByRole('heading', { level: 1, name: 'Commut' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Request' })).toBeNull()
  })

  it('links an identified song to its AirMeta page, and an unidentified one not [spec: music/discover/one-address]', async () => {
    playlist = {
      ...playlist,
      entries: [
        ...songs,
        {
          entryId: 'e3',
          kind: 'track',
          mediaKey: 'netease:track:2',
          title: 'Unknown Demo',
          artists: ['Radiohead'],
          album: null,
          coverUrl: null,
          durationSeconds: null,
          held: false,
          identity: 'not_found',
          request: null,
        },
      ],
    }
    renderApp('/playlists/pl-m', { role: 'user' })

    expect(await screen.findByRole('link', { name: 'Airbag' })).toHaveAttribute(
      'href',
      '/music/songs/mb-0f8f9c1e-1111-4000-8000-000000000001',
    )
    expect(screen.getByText('Unknown Demo').closest('a')).toBeNull()
  })

  it('shows missing, held, requested and downloading songs', async () => {
    const asked: unknown[] = []
    playlist = {
      ...playlist,
      entries: [
        { ...songs[0], held: false, identity: 'pending', mediaKey: 'netease:track:1' },
        songs[1],
        { ...songs[1], entryId: 'e3', title: 'Requested demo', held: false, request: { id: 'r1', stage: 'pending' } },
        {
          ...songs[1],
          entryId: 'e4',
          title: 'Downloading demo',
          held: false,
          request: { id: 'r2', stage: 'downloading' },
        },
      ],
    }
    server.use(
      http.post('/api/requests', async ({ request }) => {
        asked.push(await request.json())
        return HttpResponse.json({ id: 'req-1' }, { status: 201 })
      }),
    )
    renderApp('/playlists/pl-m', { role: 'user' })

    expect(await screen.findByText('Missing')).toBeInTheDocument()
    expect(screen.getByText('In library')).toBeInTheDocument()
    expect(screen.getByText('Waiting for approval')).toBeInTheDocument()
    expect(screen.getByText('Arriving')).toBeInTheDocument()
    expect(screen.queryByText('Not identified yet')).toBeNull()
    const row = within(screen.getByText('Airbag').closest('li') as HTMLElement)
    const get = row.getByRole('button', { name: 'Request' })
    await waitFor(() => expect(get).toBeEnabled())
    fireEvent.click(get)
    await waitFor(() => expect(asked).toEqual([{ mediaKey: 'netease:track:1' }]))
  })

  it('searches the indexers for a song and downloads the file release to the device [spec: music/get/playlist-song-to-device]', async () => {
    const searched: URLSearchParams[] = []
    const asked: unknown[] = []
    const opened: string[] = []
    playlist = { ...playlist, entries: [{ ...songs[0], held: false }] }
    const release = fileRelease('Radiohead - Airbag [FLAC]')
    server.use(
      http.get('/api/fulfilment-rules', () => HttpResponse.json(DEFAULT_FULFILMENT_RULES)),
      http.get('/api/storages', () =>
        HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 50, totalItems: 0, totalPages: 0 } }),
      ),
      http.get('/api/torrents', ({ request }) => {
        searched.push(new URL(request.url).searchParams)
        return HttpResponse.json({
          items: [release],
          pagination: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 },
        })
      }),
      http.post('/api/downloads', async ({ request }) => {
        asked.push(await request.json())
        return HttpResponse.json(
          { id: 'local-1', kind: 'file', href: '/api/downloads/local-1/content', filename: 'a.flac', links: {} },
          { status: 201 },
        )
      }),
    )
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      opened.push(this.getAttribute('href') ?? '')
    })
    renderApp('/playlists/pl-m', { role: 'user' })

    fireEvent.click(await screen.findByRole('button', { name: 'Download locally' }))
    const dialog = await screen.findByRole('dialog', { name: 'Airbag' })
    expect(await within(dialog).findByText('Radiohead - Airbag [FLAC]')).toBeInTheDocument()
    expect(within(dialog).queryByText(/seeders/)).toBeNull()
    expect(searched[0]?.get('q')).toBe('Radiohead Airbag')
    expect(searched[0]?.get('target')).toBe('music')
    expect(searched[0]?.get('mediaKey')).toBe(R1)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Download' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Download locally' }))
    await waitFor(() => expect(asked).toEqual([{ resourceRef: 'torrent-ref:v1:song' }]))
    expect(opened).toEqual(['/api/downloads/local-1/content'])
  })
})
