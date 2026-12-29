import { DEFAULT_FULFILMENT_RULES } from '@shared/fulfilment-rules'
import { isAirMetaId } from '@shared/media-key'
import type { LibraryAlbum, LibraryArtist, LibraryTrack } from '@shared/types/library'
import type { RequestSummary } from '@shared/types/requests'
import type { FavoriteSong } from '@shared/types/shelf'
import type { Subscription } from '@shared/types/subscriptions'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chartItemPath } from '@/features/music/music-format'
import { localChartCountry } from '@/routes/music-discover'
import { createLiveEventHandler } from '@/shared/lib/live'
import { globalSearchHandler } from '@/test/global-search'
import { server } from '@/test/msw'
import { paged } from '@/test/paged'
import { pageOf } from '@/test/pages'
import { fileRelease, streamedSearch } from '@/test/releases'
import { renderApp } from '@/test/render-app'

const OK_MBID = 'b1392450-e666-3926-a536-22c65f834433'
const OK = '01a27b53-b461-7caa-a89c-92572d2c3d21'
const KID_A = 'mb-b8048f24-c026-3398-b23a-b5e50716cbc7'
const BLUE = 'mb-f5093c06-23e3-404f-aeaa-40f72885ee3a'
const RADIOHEAD_MBID = 'a74b1b7f-71a5-4011-9441-d0b5e4122711'
const RADIOHEAD_ID = '01a27b53-b461-7caa-a89c-92572d2c3d22'
const RADIOHEAD = `airmeta:artist:${RADIOHEAD_ID}`
const okKey = `airmeta:album:${OK}`
const kidAKey = `airmeta:album:${KID_A}`
const blueKey = `airmeta:album:${BLUE}`

function album(mediaKey: string, title: string, overrides: Partial<LibraryAlbum> = {}): LibraryAlbum {
  return {
    mediaKey,
    title,
    artist: 'Radiohead',
    artistKey: RADIOHEAD,
    releaseYear: '1997',
    coverUrl: `https://covers.test/${title}.jpg`,
    genres: ['art rock'],
    trackCount: 2,
    listedTrackCount: 2,
    durationMs: 667000,
    formats: ['flac'],
    addedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  }
}

function track(id: string, albumKey: string, number: number, title: string): LibraryTrack {
  return {
    id,
    albumKey,
    albumTitle: albumKey === okKey ? 'OK Computer' : 'Kid A',
    artist: 'Radiohead',
    artistKey: RADIOHEAD,
    coverUrl: 'https://covers.test/ok.jpg',
    discNumber: 1,
    trackNumber: number,
    title,
    songKey: `airmeta:song:am-${id}`,
    durationMs: 200000 + number,
    format: 'flac',
    bitDepth: 16,
    sampleRateHz: 44100,
    sizeBytes: 10,
    addedAt: '2026-12-01T00:00:00.000Z',
    streamUrl: `https://app.test/api/library-tracks/${id}/stream`,
  }
}

const okTracks = [track('t1', okKey, 1, 'Airbag'), track('t2', okKey, 2, 'Paranoid Android')]

function catalogAlbum(id: string, title: string, tracks: Array<[string, string | null]>) {
  const groupMbid = id === OK ? OK_MBID : id.replace(/^mb-/, '')
  const edition = {
    mediaKey: `musicbrainz:release:${groupMbid}`,
    resourceType: 'edition',
    albumId: id,
    idAliases: [],
    externalIds: [
      { source: 'deezer', type: 'release-group', id: '123' },
      { source: 'musicbrainz', type: 'artist', id: RADIOHEAD_MBID },
      { source: 'musicbrainz', type: 'release-group', id: groupMbid },
    ],
    title,
    artist: 'Radiohead',
    artists: [{ id: RADIOHEAD_ID, name: 'Radiohead', joinPhrase: '' }],
    firstReleaseDate: '1997-05-21',
    releaseYear: '1997',
    releaseDate: '1997-05-21',
    country: 'GB',
    primaryType: 'Album',
    secondaryTypes: [],
    disambiguation: null,
    coverArt: { frontUrl: null, frontThumbnailUrl: null, backUrl: null, backThumbnailUrl: null },
    albumMediaKey: `airmeta:album:${id}`,
    aliases: [],
    formats: ['CD'],
    barcode: null,
    status: 'Official',
    discs: [
      {
        position: 1,
        format: 'CD',
        title: null,
        trackCount: tracks.length,
        tracks: tracks.map(([name, song], index) => ({
          position: index + 1,
          number: String(index + 1),
          title: name,
          lengthMs: 200000 + index + 1,
          externalIds: song?.startsWith('mb-') ? [{ source: 'musicbrainz', type: 'recording', id: song.slice(3) }] : [],
          songKey: song ? `airmeta:song:${isAirMetaId(song) ? song : `am-${song}`}` : null,
          isrcs: [],
        })),
      },
    ],
    links: {},
  }
  return {
    ...edition,
    mediaKey: `airmeta:album:${id}`,
    resourceType: 'album',
    preferredEdition: edition,
  }
}

function favorite(track: {
  mediaKey: string
  title: string
  artists: string[]
  release: { mediaKey?: string | null; title: string } | null
  coverUrl: string | null
  durationMs: number | null
}): FavoriteSong {
  return {
    mediaKey: track.mediaKey,
    title: track.title,
    artists: track.artists,
    album: track.release?.mediaKey ? { mediaKey: track.release.mediaKey, title: track.release.title } : null,
    coverUrl: track.coverUrl,
    durationSeconds: track.durationMs === null ? null : Math.round(track.durationMs / 1000),
    held: false,
    identity: 'matched',
    favoritedAt: '2026-12-01T00:00:00.000Z',
  }
}

const played: string[] = []

beforeEach(() => {
  played.length = 0
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
    played.push(this.src)
    this.dispatchEvent(new Event('play'))
    return Promise.resolve()
  })
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
    this.dispatchEvent(new Event('pause'))
  })
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined)
})
afterEach(() => vi.restoreAllMocks())

const THOM_ID = 'mb-8ed2e0b3-aa4c-4e13-bec3-dc7393ed4d6b'
const AIRBAG = 'mb-d1000000-0000-4000-8000-0000000000a1'

function release(id: string, title: string, year: string, kind: Record<string, unknown> = {}) {
  return { ...catalogAlbum(id, title, []), releaseYear: year, appearance: false, listenCount: null, ...kind }
}

const artistReleases = [
  release(KID_A, 'Kid A', '2000', { listenCount: 15086135 }),
  release(OK, 'OK Computer', '1997', { listenCount: 24379986 }),
  release(BLUE, 'The Bends', '1995', {
    fallbackImageUrl: 'https://coverartarchive.org/release-group/the-bends/front-250',
  }),
  release('mb-c1000000-0000-4000-8000-000000000001', 'Creep', '1992', { primaryType: 'Single' }),
  release('mb-c1000000-0000-4000-8000-000000000005', 'My Iron Lung', '1994', { primaryType: 'EP' }),
  release('mb-c1000000-0000-4000-8000-000000000002', 'I Might Be Wrong', '2001', { secondaryTypes: ['Live'] }),
  release('mb-c1000000-0000-4000-8000-000000000003', 'Radiohead: The Best Of', '2008', {
    secondaryTypes: ['Compilation'],
  }),
  release('mb-c1000000-0000-4000-8000-000000000004', 'Help!', '1995', {
    appearance: true,
    artist: 'Various Artists',
    secondaryTypes: ['Compilation'],
  }),
]

function serveLibrary() {
  const liked: FavoriteSong[] = []
  const likes: string[] = []
  server.use(
    http.get('/api/music-page-states/:key', ({ params }) =>
      HttpResponse.json({
        request: null,
        follow: null,
        heldAlbum: params.key === okKey ? album(okKey, 'OK Computer') : null,
        tracks: params.key === okKey ? okTracks : [],
        artistAlbums: [album(okKey, 'OK Computer'), album(kidAKey, 'Kid A')],
        savedAlbumKeys: [],
        favoriteKeys: liked.map((track) => track.mediaKey),
      }),
    ),
    http.get('/api/library-albums', () =>
      HttpResponse.json(
        paged({
          items: [
            album(okKey, 'OK Computer'),
            album(kidAKey, 'Kid A', { releaseYear: '2000', genres: ['electronic'] }),
          ],
        }),
      ),
    ),
    http.get('/api/library-artists', () =>
      HttpResponse.json(
        paged({
          items: [
            { artistKey: RADIOHEAD, name: 'Radiohead', albumCount: 2, trackCount: 4, coverUrl: null },
          ] satisfies LibraryArtist[],
        }),
      ),
    ),
    http.get('/api/library-tracks', () =>
      HttpResponse.json(paged({ items: [...okTracks, track('t3', kidAKey, 1, 'Everything In Its Right Place')] })),
    ),
    http.get('/api/library-albums/:key', ({ params }) =>
      params.key === okKey
        ? HttpResponse.json({ album: album(okKey, 'OK Computer'), tracks: okTracks })
        : HttpResponse.json({ type: 'not-found' }, { status: 404 }),
    ),
    http.get('/api/favorite-songs', () => HttpResponse.json(paged({ items: liked }))),
    http.put('/api/favorite-songs/:key', async ({ request }) => {
      const body = (await request.json()) as { track: Parameters<typeof favorite>[0] }
      likes.push(body.track.mediaKey)
      liked.unshift(favorite(body.track))
      return new HttpResponse(null, { status: 204 })
    }),
    http.get('/api/catalog/artists/:key', () =>
      HttpResponse.json({
        mediaKey: RADIOHEAD,
        externalIds: [{ source: 'musicbrainz', type: 'artist', id: RADIOHEAD_MBID }],
        id: RADIOHEAD_ID,
        name: 'Radiohead',
        type: 'Group',
        country: 'GB',
        disambiguation: null,
        beginYear: '1991',
        endYear: null,
        genres: ['alternative rock'],
        photoUrl: 'https://cdn/radiohead.jpg',
        backgroundUrl: 'https://fanart/radiohead-wide.jpg',
        biography: {
          summary: 'Radiohead are an English rock band formed in Abingdon, Oxfordshire, in 1985.',
          url: 'https://en.wikipedia.org/wiki/Radiohead',
        },
        similarArtists: [
          {
            id: 'mb-11111111-1111-4111-8111-111111111111',
            deezerId: '42',
            name: 'Portishead',
            imageUrl: null,
            thumbnailUrl: null,
          },
          { id: null, deezerId: '43', name: 'Unmatched artist', imageUrl: null, thumbnailUrl: null },
        ],
        albums: artistReleases,
        essentialAlbums: [artistReleases[1], artistReleases[0]],
        topTracks: [
          {
            mediaKey: `airmeta:song:${AIRBAG}`,
            title: 'Airbag',
            artist: 'Radiohead',
            durationMs: 284000,
            listenCount: 3890683,
            albumTitle: 'OK Computer',
            coverUrl: 'https://caa/airbag-500.jpg',
            thumbnailUrl: 'https://caa/airbag-250.jpg',
          },
          ...Array.from({ length: 6 }, (_, index) => ({
            mediaKey: `airmeta:song:mb-d1000000-0000-4000-8000-00000000000${index}`,
            title: `Top song ${index + 1}`,
            artist: 'Radiohead',
            durationMs: null,
            listenCount: 1000 - index,
            albumTitle: null,
            coverUrl: null,
            thumbnailUrl: null,
          })),
        ],
        members: [
          {
            mediaKey: `airmeta:artist:${THOM_ID}`,
            id: THOM_ID,
            name: 'Thom Yorke',
            beginYear: null,
            endYear: null,
            ended: false,
          },
        ],
        groups: [],
        listens: { listenCount: 503541, listenerCount: 12122 },
        links: {},
      }),
    ),
  )
  return { likes }
}

describe('Music', () => {
  it.each([
    { status: 404, problem: 'request-item-unknown', message: 'This item is not in its source — its id may be stale.' },
    {
      status: 502,
      problem: 'request-source-off',
      message: 'This item’s source is turned off. An administrator can turn it on in Settings › Metadata.',
    },
  ])('shows the localized sentence for $problem on the detail page', async ({ status, problem, message }) => {
    server.use(
      http.get('/api/catalog/albums/:key', () =>
        HttpResponse.json({ type: `https://app.test/problems/${problem}`, detail: 'Upstream detail' }, { status }),
      ),
    )
    renderApp(`/music/albums/${OK}`, { role: 'user' })
    expect(await screen.findByText(message)).toBeVisible()
  })

  it('browses the drive by album, artist and song [spec: music/library/browse]', async () => {
    serveLibrary()
    const { router } = renderApp('/music', { role: 'user' })

    const albums = await screen.findByRole('region', { name: 'Albums' })
    expect(await within(albums).findAllByRole('link', { name: /OK Computer|Kid A/ })).not.toHaveLength(0)
    expect(screen.getByText('2 albums')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Library', current: 'page' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Artists' }))
    const artists = await screen.findByRole('region', { name: 'Artists' })
    expect(within(artists).getByRole('link', { name: /Radiohead/ })).toHaveAttribute(
      'href',
      `/music/artists/${RADIOHEAD_ID}`,
    )
    expect(router.state.location.search).toBe('?view=artists')

    fireEvent.click(screen.getByRole('button', { name: 'Songs' }))
    const songs = await screen.findByRole('region', { name: 'Songs' })
    expect(await within(songs).findByText('Everything In Its Right Place')).toBeInTheDocument()
    expect(screen.getByText('3 songs')).toBeInTheDocument()
    expect(router.state.location.search).toBe('?view=songs')
  })

  it('plays a held album and gets one the drive does not hold [spec: music/library/album-plays, music/get/albums/request-shown-to-everyone]', async () => {
    serveLibrary()
    const asked: unknown[] = []
    server.use(
      http.get('/api/catalog/albums/:key', ({ params }) =>
        params.key === okKey
          ? HttpResponse.json({
              ...catalogAlbum(OK, 'OK Computer', [
                ['Airbag', 't1'],
                ['Paranoid Android', 't2'],
                ['Subterranean Homesick Alien', null],
              ]),
              relatedAlbums: [catalogAlbum(KID_A, 'Kid A', [])],
            })
          : HttpResponse.json(catalogAlbum(BLUE, 'The Bends', [['Planet Telex', null]])),
      ),
      http.post('/api/requests', async ({ request }) => {
        asked.push(await request.json())
        return HttpResponse.json({ id: 'r1' }, { status: 201 })
      }),
    )
    const { router } = renderApp(`/music/albums/${OK}`, { role: 'user' })

    expect(await screen.findByRole('heading', { level: 1, name: 'OK Computer' })).toBeInTheDocument()
    expect(await screen.findByText(/1997 · 3 songs · 11 min · FLAC 16-bit \/ 44\.1 kHz/)).toBeInTheDocument()
    const tracks = screen.getByRole('region', { name: 'Track list' })
    expect(within(tracks).getAllByText('FLAC')).toHaveLength(2)
    expect(within(tracks).queryByRole('button', { name: 'Play Subterranean Homesick Alien' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Shuffle' })).toBeInTheDocument()
    expect(await screen.findByRole('region', { name: 'More by Radiohead' })).toBeInTheDocument()

    await act(() => router.navigate(`/music/albums/${BLUE}`))
    expect(await screen.findByRole('heading', { level: 1, name: 'The Bends' })).toBeInTheDocument()
    fireEvent.click((await screen.findAllByRole('button', { name: 'Request' }))[0])
    await waitFor(() => expect(asked).toEqual([{ mediaKey: blueKey }]))
    expect(screen.queryByRole('button', { name: 'Shuffle' })).toBeNull()
  })

  it('shows the album and its tracks from one detail request [spec: music/discover/album-page-at-once]', async () => {
    serveLibrary()
    const full = catalogAlbum(BLUE, 'The Bends', [['Planet Telex', null]])
    const albumReads = vi.fn(() => HttpResponse.json(full))
    const editionReads = vi.fn(() => new HttpResponse(null, { status: 500 }))
    server.use(
      http.get('/api/catalog/albums/:key', albumReads),
      http.get('/api/catalog/album-editions/:key', editionReads),
    )
    renderApp(`/music/albums/${BLUE}`, { role: 'user' })
    expect(await screen.findByRole('heading', { level: 1, name: 'The Bends' })).toBeInTheDocument()
    expect(await screen.findByText('Planet Telex')).toBeInTheDocument()
    expect(albumReads).toHaveBeenCalledOnce()
    expect(editionReads).not.toHaveBeenCalled()
  })

  it('opens an album from its card at once, showing what the card knew while the album loads [spec: music/discover/open-at-once]', async () => {
    serveLibrary()
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(
      http.get('/api/catalog/albums/:key', async () => {
        await held
        return HttpResponse.json(catalogAlbum(BLUE, 'The Bends', [['Planet Telex', null]]))
      }),
    )
    renderApp(`/music/artists/${RADIOHEAD_ID}`, { role: 'user' })
    const albums = await screen.findByRole('region', { name: 'Albums' })
    fireEvent.click(within(albums).getAllByRole('link', { name: 'The Bends' })[0])

    expect(await screen.findByRole('heading', { level: 1, name: 'The Bends' })).toBeInTheDocument()
    expect(screen.getByRole('status', { name: 'Loading…' })).toBeInTheDocument()
    release()
    expect(await screen.findByText('Planet Telex')).toBeInTheDocument()
    expect(screen.queryByRole('status', { name: 'Loading…' })).toBeNull()
  })

  it('keeps the mini player and its song across pages [spec: music/library/mini-player]', async () => {
    serveLibrary()
    server.use(
      http.get('/api/catalog/albums/:key', () =>
        HttpResponse.json(
          catalogAlbum(OK, 'OK Computer', [
            ['Airbag', 't1'],
            ['Paranoid Android', 't2'],
          ]),
        ),
      ),
    )
    const { router } = renderApp(`/music/albums/${OK}`, { role: 'user' })

    fireEvent.click(await screen.findByRole('button', { name: 'Play' }))
    const bar = await screen.findByRole('region', { name: 'Now playing' })
    expect(within(bar).getByText('Airbag')).toBeInTheDocument()
    await waitFor(() => expect(played).toEqual(['https://app.test/api/library-tracks/t1/stream']))

    await act(() => router.navigate('/music?view=artists'))
    await screen.findByRole('region', { name: 'Artists' })
    const still = screen.getByRole('region', { name: 'Now playing' })
    expect(within(still).getByText('Airbag')).toBeInTheDocument()
    expect(played).toHaveLength(1)
    expect(within(still).getByRole('button', { name: 'Pause' })).toBeInTheDocument()

    fireEvent.click(within(still).getByRole('button', { name: 'Next' }))
    expect(await within(still).findByText('Paranoid Android')).toBeInTheDocument()
    await waitFor(() => expect(played.at(-1)).toBe('https://app.test/api/library-tracks/t2/stream'))
    fireEvent.click(within(still).getByRole('button', { name: 'Pause' }))
    expect(await within(still).findByRole('button', { name: 'Play' })).toBeInTheDocument()
    fireEvent.click(within(still).getByRole('button', { name: 'Close the player' }))
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Now playing' })).toBeNull())
  })

  it('sends a saved playlists address to Mine → Playlists [spec: music/playlists/synced]', async () => {
    serveLibrary()
    server.use(http.get('/api/playlists', () => HttpResponse.json(pageOf([]))))
    const { router } = renderApp('/music/saved?view=playlists', { role: 'user' })

    await waitFor(() => expect(router.state.location.pathname).toBe('/playlists'))
  })

  it('lists a liked song in Saved and plays it from there [spec: music/library/liked-songs]', async () => {
    const { likes } = serveLibrary()
    server.use(
      http.get('/api/catalog/albums/:key', () =>
        HttpResponse.json(
          catalogAlbum(OK, 'OK Computer', [
            ['Airbag', 't1'],
            ['Paranoid Android', 't2'],
          ]),
        ),
      ),
    )
    const { router } = renderApp(`/music/albums/${OK}`, { role: 'user' })

    const tracks = await screen.findByRole('region', { name: 'Track list' })
    await within(tracks).findByText('Paranoid Android')
    fireEvent.click(within(tracks).getAllByRole('button', { name: 'Save' })[1])
    await waitFor(() => expect(likes).toEqual(['airmeta:song:am-t2']))

    await act(() => router.navigate('/music/saved?view=songs'))
    const saved = await screen.findByRole('region', { name: 'Songs' })
    const play = await within(saved).findByRole('button', { name: 'Play Paranoid Android' })
    expect(within(saved).getByText('Paranoid Android')).toBeInTheDocument()
    fireEvent.click(play)
    const bar = await screen.findByRole('region', { name: 'Now playing' })
    expect(within(bar).getByText('Paranoid Android')).toBeInTheDocument()
  })

  it('shows who the artist is, their top songs, essential albums and whole discography by kind, and narrows it to what is missing [spec: music/artists/page]', async () => {
    serveLibrary()
    const asked: unknown[] = []
    server.use(
      http.get('/api/music-page-states/:key', () =>
        HttpResponse.json({
          request: null,
          follow: null,
          heldAlbum: null,
          tracks: [{ ...okTracks[0], songKey: `airmeta:song:${AIRBAG}` }, okTracks[1]],
          artistAlbums: [album(okKey, 'OK Computer'), album(kidAKey, 'Kid A')],
          savedAlbumKeys: [],
          favoriteKeys: [],
        }),
      ),
      http.post('/api/requests', async ({ request }) => {
        asked.push(await request.json())
        return HttpResponse.json({ items: [] }, { status: 201 })
      }),
      http.get('/api/catalog/albums/:key', () =>
        HttpResponse.json(
          catalogAlbum(OK, 'OK Computer', [
            ['Airbag', 't1'],
            ['Paranoid Android', 't2'],
            ['Lucky', null],
          ]),
        ),
      ),
    )
    renderApp(`/music/artists/${RADIOHEAD_ID}`, { role: 'user' })

    expect(await screen.findByRole('heading', { level: 1, name: 'Radiohead' })).toBeInTheDocument()
    expect(screen.getByText(/Group · GB · 1991–/)).toBeInTheDocument()

    const top = screen.getByRole('region', { name: 'Top songs' })
    expect(within(top).getAllByRole('listitem')).toHaveLength(5)
    expect(within(top).getByRole('link', { name: 'Airbag' })).toHaveAttribute('href', `/music/songs/${AIRBAG}`)
    expect(top.querySelector('img[src="https://caa/airbag-250.jpg"]')).not.toBeNull()
    expect(await within(top).findByRole('button', { name: 'Play Airbag' })).toBeInTheDocument()
    fireEvent.click(within(top).getByRole('button', { name: 'Get Top song 1' }))
    await waitFor(() =>
      expect(asked).toEqual([
        expect.objectContaining({ mediaKey: 'airmeta:song:mb-d1000000-0000-4000-8000-000000000000' }),
      ]),
    )
    fireEvent.click(within(top).getByRole('button', { name: 'Show more' }))
    expect(within(top).getAllByRole('listitem')).toHaveLength(7)

    const discography = await screen.findByRole('region', { name: 'Discography' })
    const sections = within(discography)
      .getAllByRole('region')
      .map((section) => section.getAttribute('aria-label'))
    expect(sections).toEqual(['Albums', 'Singles & EPs', 'Compilations', 'Live', 'Appears on'])
    const albums = within(discography).getByRole('region', { name: 'Albums' })
    expect(
      within(albums)
        .getAllByText(/^(OK Computer|Kid A|The Bends)$/)
        .map((title) => title.textContent),
    ).toEqual(['OK Computer', 'Kid A', 'The Bends'])
    expect(within(albums).getAllByRole('link', { name: 'OK Computer' }).length).toBeGreaterThan(0)
    expect(within(albums).getAllByRole('link', { name: 'The Bends' }).length).toBeGreaterThan(0)
    expect(within(albums).queryByRole('link', { name: 'Creep' })).toBeNull()
    expect(within(discography).getAllByRole('link', { name: 'OK Computer' })).toHaveLength(1)
    expect(
      within(within(discography).getByRole('region', { name: 'Appears on' })).getByText(/Various Artists/),
    ).toBeInTheDocument()
    expect(
      albums.querySelector('img[src="https://coverartarchive.org/release-group/the-bends/front-250"]'),
    ).not.toBeNull()

    fireEvent.click(within(discography).getByRole('button', { name: /^Missing/ }))
    expect(within(discography).queryByRole('link', { name: 'OK Computer' })).toBeNull()
    expect(within(discography).getAllByRole('link', { name: 'The Bends' })).not.toHaveLength(0)
    fireEvent.click(within(discography).getByRole('button', { name: /^In library/ }))
    expect(
      within(discography)
        .getAllByRole('region')
        .map((section) => section.getAttribute('aria-label')),
    ).toEqual(['Albums'])

    fireEvent.click(within(discography).getByRole('button', { name: 'List' }))
    fireEvent.click(within(discography).getByRole('button', { name: 'Show the tracks of OK Computer' }))
    expect(await within(discography).findByText('Paranoid Android')).toBeInTheDocument()
    expect(await within(discography).findByText('2 of 3 songs')).toBeInTheDocument()

    expect(screen.getByText(/an English rock band formed in Abingdon/)).toBeInTheDocument()
    expect(document.querySelector('img[src="https://fanart/radiohead-wide.jpg"]')).not.toBeNull()
    const similar = screen.getByRole('region', { name: 'Similar artists' })
    expect(within(similar).getAllByRole('link', { name: 'Portishead' })[0]).toHaveAttribute(
      'href',
      '/music/artists/mb-11111111-1111-4111-8111-111111111111',
    )
  })

  it('opens the discography filtered to missing albums when the address says show=missing', async () => {
    serveLibrary()
    renderApp(`/music/artists/${RADIOHEAD_ID}?show=missing`, { role: 'user' })

    const discography = await screen.findByRole('region', { name: 'Discography' })
    expect(within(discography).getByRole('button', { name: /^Missing/ })).toHaveAttribute('aria-pressed', 'true')
    expect(within(discography).getAllByRole('link', { name: 'The Bends' })).not.toHaveLength(0)
    await waitFor(() => expect(within(discography).queryByRole('link', { name: 'OK Computer' })).toBeNull())
  })

  it('writes the discography filter to the address and keeps the other parameters', async () => {
    serveLibrary()
    const { router } = renderApp(`/music/artists/${RADIOHEAD_ID}?show=missing&x=1`, { role: 'user' })

    const discography = await screen.findByRole('region', { name: 'Discography' })
    fireEvent.click(within(discography).getByRole('button', { name: /^In library/ }))
    await waitFor(() => {
      const params = new URLSearchParams(router.state.location.search)
      expect(params.get('show')).toBe('held')
      expect(params.get('x')).toBe('1')
      expect([...params.keys()].sort()).toEqual(['show', 'x'])
    })
    fireEvent.click(within(discography).getByRole('button', { name: /^All/ }))
    await waitFor(() => {
      const params = new URLSearchParams(router.state.location.search)
      expect(params.get('x')).toBe('1')
      expect(params.has('show')).toBe(false)
    })
  })

  it('shows every release when the address carries an unknown show value', async () => {
    serveLibrary()
    renderApp(`/music/artists/${RADIOHEAD_ID}?show=bogus`, { role: 'user' })

    const discography = await screen.findByRole('region', { name: 'Discography' })
    expect(within(discography).getByRole('button', { name: /^All/ })).toHaveAttribute('aria-pressed', 'true')
    expect(within(discography).getAllByRole('link', { name: 'OK Computer' })).not.toHaveLength(0)
    expect(within(discography).getAllByRole('link', { name: 'The Bends' })).not.toHaveLength(0)
  })

  it('choosing a discography filter adds no history entry', async () => {
    serveLibrary()
    const { router } = renderApp('/music', { role: 'user' })
    await screen.findByRole('region', { name: 'Albums' })
    await act(() => router.navigate(`/music/artists/${RADIOHEAD_ID}`))

    const discography = await screen.findByRole('region', { name: 'Discography' })
    fireEvent.click(within(discography).getByRole('button', { name: /^Missing/ }))
    await waitFor(() => expect(new URLSearchParams(router.state.location.search).get('show')).toBe('missing'))
    await act(() => router.navigate(-1))
    expect(router.state.location.pathname).toBe('/music')
    expect(await screen.findByRole('region', { name: 'Albums' })).toBeInTheDocument()
  })

  it('offers only its albums to request at once from an artist page [spec: music/artists/request]', async () => {
    serveLibrary()
    renderApp(`/music/artists/${RADIOHEAD_ID}`, { role: 'user' })

    expect(await screen.findByRole('heading', { level: 1, name: 'Radiohead' })).toBeInTheDocument()
    fireEvent.click((await screen.findAllByRole('button', { name: 'Request' }))[0])
    const albums = within(await screen.findByRole('dialog')).getByRole('group', { name: 'Albums' })
    expect(within(albums).getByText('The Bends')).toBeInTheDocument()
    expect(within(albums).getByText('OK Computer')).toBeInTheDocument()
    expect(within(albums).queryByText('My Iron Lung')).toBeNull()
    expect(within(albums).queryByText('Creep')).toBeNull()
    expect(within(albums).queryByText('I Might Be Wrong')).toBeNull()
  })

  it("shows the artist's own photo, and no album cover in place of a missing one [spec: music/artists/photo-or-placeholder]", async () => {
    serveLibrary()
    const { router } = renderApp(`/music/artists/${RADIOHEAD_ID}`, { role: 'user' })
    const portrait = async () =>
      (await screen.findByRole('heading', { level: 1 })).parentElement?.previousElementSibling as HTMLElement
    expect((await portrait()).querySelector('img')).toHaveAttribute('src', 'https://cdn/radiohead.jpg')

    server.use(
      http.get('/api/catalog/artists/:key', () =>
        HttpResponse.json({
          mediaKey: `airmeta:artist:${THOM_ID}`,
          id: THOM_ID,
          externalIds: [],
          name: 'Thom Yorke',
          type: 'Person',
          country: null,
          disambiguation: null,
          beginYear: null,
          endYear: null,
          genres: [],
          photoUrl: null,
          backgroundUrl: null,
          biography: null,
          albums: [],
          members: [],
          groups: [],
          listens: null,
          links: {},
        }),
      ),
    )
    await act(() => router.navigate(`/music/artists/${THOM_ID}`))
    expect(await screen.findByRole('heading', { level: 1, name: 'Thom Yorke' })).toBeInTheDocument()
    expect((await portrait()).querySelector('img')).toBeNull()
  })

  it('links a band and its members, with how many listen to it, and a musician to their bands [spec: music/artists/members]', async () => {
    serveLibrary()
    const { router } = renderApp(`/music/artists/${RADIOHEAD_ID}`, { role: 'user' })

    expect(await screen.findByRole('heading', { level: 1, name: 'Radiohead' })).toBeInTheDocument()
    expect(screen.getByText(/12,122 listeners/)).toBeInTheDocument()
    expect(screen.getByText('Members')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Thom Yorke' })).toHaveAttribute('href', `/music/artists/${THOM_ID}`)

    server.use(
      http.get('/api/catalog/artists/:key', () =>
        HttpResponse.json({
          mediaKey: `airmeta:artist:${THOM_ID}`,
          id: THOM_ID,
          externalIds: [],
          name: 'Thom Yorke',
          type: 'Person',
          country: 'GB',
          disambiguation: null,
          beginYear: '1968',
          endYear: null,
          genres: [],
          photoUrl: null,
          backgroundUrl: null,
          biography: null,
          albums: [],
          members: [],
          groups: [
            {
              mediaKey: RADIOHEAD,
              id: RADIOHEAD_ID,
              name: 'Radiohead',
              beginYear: null,
              endYear: null,
              ended: false,
            },
            {
              mediaKey: 'airmeta:artist:mb-9055fca5-69bc-4d47-b569-ab2012a19565',
              id: 'mb-9055fca5-69bc-4d47-b569-ab2012a19565',
              name: 'The Smile',
              beginYear: null,
              endYear: null,
              ended: false,
            },
          ],
          listens: null,
          links: {},
        }),
      ),
    )
    await act(() => router.navigate(`/music/artists/${THOM_ID}`))
    expect(await screen.findByRole('heading', { level: 1, name: 'Thom Yorke' })).toBeInTheDocument()
    expect(screen.getByText('Member of')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Radiohead' })).toHaveAttribute('href', `/music/artists/${RADIOHEAD_ID}`)
    expect(screen.getByRole('link', { name: 'The Smile' })).toHaveAttribute(
      'href',
      '/music/artists/mb-9055fca5-69bc-4d47-b569-ab2012a19565',
    )
  })

  it('says how far the request for an album has come', async () => {
    serveLibrary()
    const request: Partial<RequestSummary> = {
      id: 'r1',
      mediaKey: blueKey,
      stage: 'downloading',
      status: 'approved',
      download: {
        id: 'd1',
        status: 'running',
        stage: 'downloading',
        downloadedBytes: 40,
        storageUploadedBytes: 0,
        checkedBytes: null,
        totalBytes: 100,
        downloadBps: 0,
        storageUploadBps: 0,
      },
    }
    server.use(
      http.get('/api/catalog/albums/:key', () =>
        HttpResponse.json(catalogAlbum(BLUE, 'The Bends', [['Planet Telex', null]])),
      ),
      http.get('/api/music-page-states/:key', () =>
        HttpResponse.json({
          request,
          tracks: [],
          heldAlbum: null,
          artistAlbums: [],
          savedAlbumKeys: [],
          favoriteKeys: [],
        }),
      ),
    )
    renderApp(`/music/albums/${BLUE}`, { role: 'user' })

    expect(await screen.findByText('Arriving · 40%')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Request' })).toBeNull()
  })

  it('shows a filed track and its Play button when a download that ended is announced as changed', async () => {
    serveLibrary()
    const request: Partial<RequestSummary> = {
      id: 'r1',
      mediaKey: blueKey,
      stage: 'searching',
      status: 'approved',
      download: {
        id: 'd1',
        status: 'completed',
        stage: null,
        downloadedBytes: 100,
        storageUploadedBytes: 100,
        checkedBytes: null,
        totalBytes: 100,
        downloadBps: 0,
        storageUploadBps: 0,
      },
    }
    let filed = false
    server.use(
      http.get('/api/catalog/albums/:key', () =>
        HttpResponse.json(catalogAlbum(BLUE, 'The Bends', [['Planet Telex', null]])),
      ),
      http.get('/api/music-page-states/:key', () =>
        HttpResponse.json({
          request,
          tracks: filed ? [track('b1', blueKey, 1, 'Planet Telex')] : [],
          heldAlbum: filed ? album(blueKey, 'The Bends') : null,
          artistAlbums: [],
          savedAlbumKeys: [],
          favoriteKeys: [],
        }),
      ),
    )
    const { queryClient } = renderApp(`/music/albums/${BLUE}`, { role: 'user' })

    expect(await screen.findByText('Waiting for release')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Play' })).toBeNull()

    filed = true
    const handler = createLiveEventHandler(queryClient)
    act(() => {
      handler.handle({ type: 'download.changed', id: 'd1' })
    })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument())
    expect(screen.queryByText('Waiting for release')).toBeNull()
    handler.dispose()
  })

  it('says the album is being filed while a finished download is filed', async () => {
    serveLibrary()
    const request: Partial<RequestSummary> = {
      id: 'r1',
      mediaKey: blueKey,
      stage: 'filing',
      status: 'approved',
      download: {
        id: 'd1',
        status: 'completed',
        stage: null,
        downloadedBytes: 100,
        storageUploadedBytes: 100,
        checkedBytes: null,
        totalBytes: 100,
        downloadBps: 0,
        storageUploadBps: 0,
      },
    }
    server.use(
      http.get('/api/catalog/albums/:key', () =>
        HttpResponse.json(catalogAlbum(BLUE, 'The Bends', [['Planet Telex', null]])),
      ),
      http.get('/api/music-page-states/:key', () =>
        HttpResponse.json({
          request,
          tracks: [],
          heldAlbum: null,
          artistAlbums: [],
          savedAlbumKeys: [],
          favoriteKeys: [],
        }),
      ),
    )
    renderApp(`/music/albums/${BLUE}`, { role: 'user' })

    expect(await screen.findByText('Filing')).toBeInTheDocument()
    expect(screen.queryByText('Waiting for release')).toBeNull()
  })

  it('finds artists and songs in search, to follow and to get [spec: music/discover/search]', async () => {
    serveLibrary()
    const asked: unknown[] = []
    const recording = 'airmeta:song:mb-9a1c0ef2-0000-4000-8000-000000000001'
    server.use(
      globalSearchHandler({
        artists: [
          {
            mediaKey: RADIOHEAD,
            name: 'Radiohead',
            type: 'Group',
            country: 'GB',
            disambiguation: null,
            photoUrl: 'https://cdn/radiohead.jpg',
          },
        ],
        songs: [
          {
            mediaKey: recording,
            title: 'Karma Police',
            artists: ['Radiohead'],
            durationMs: 264000,
            disambiguation: null,
            album: { mediaKey: okKey, title: 'OK Computer', releaseYear: '1997' },
            coverUrl: 'https://cdn/ok-computer.jpg',
          },
          {
            mediaKey: 'airmeta:song:mb-9a1c0ef2-0000-4000-8000-000000000002',
            title: 'Unfiled Demo',
            artists: ['Radiohead'],
            durationMs: null,
            disambiguation: null,
            album: null,
            coverUrl: null,
          },
        ],
      }),
      http.post('/api/requests', async ({ request }) => {
        asked.push(await request.json())
        return HttpResponse.json({ id: 'r1' }, { status: 201 })
      }),
      http.put('/api/subscriptions/:key', async ({ request, params }) => {
        asked.push({ followed: decodeURIComponent(String(params.key)), ...((await request.json()) as object) })
        return HttpResponse.json({ id: 's1' })
      }),
    )
    const { router } = renderApp('/music', { role: 'user' })

    await screen.findByRole('heading', { level: 1 })
    fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true })
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'radiohead' } })
    const artist = await screen.findByText('Artist · Group · GB', {}, { timeout: 3000 })
    expect(artist).toBeInTheDocument()
    expect(await screen.findByText('Karma Police')).toBeInTheDocument()
    expect(screen.getByText('Radiohead · OK Computer')).toBeInTheDocument()

    const picture = (text: string) =>
      screen.getByText(text).closest('[cmdk-item]')?.querySelector('span[aria-hidden="true"] img')?.getAttribute('src')
    expect(picture('Artist · Group · GB')).toBe('https://cdn/radiohead.jpg')
    expect(picture('Karma Police')).toBe('https://cdn/ok-computer.jpg')
    expect(picture('Unfiled Demo')).toBeUndefined()

    fireEvent.click(screen.getByRole('button', { name: 'Get Karma Police' }))
    await waitFor(() => expect(asked).toEqual([{ mediaKey: recording }]))

    await act(() => router.navigate(`/music/artists/${RADIOHEAD_ID}`))
    const follow = await screen.findByRole('button', { name: 'Follow' })
    await waitFor(() => expect(follow).toBeEnabled())
    fireEvent.click(follow)
    expect(await screen.findByRole('menuitemradio', { name: 'Tell me of new albums' })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    fireEvent.click(screen.getByRole('menuitem', { name: 'Follow' }))
    await waitFor(() => expect(asked.at(-1)).toEqual({ followed: RADIOHEAD, mode: 'notify' }))
  })

  it('shows an artist the member follows, clears their new albums, and changes or stops the follow [spec: music/discover/search, follows/choice, follows/saved]', async () => {
    serveLibrary()
    const writes: unknown[] = []
    let following: Subscription | null = artistFollow(RADIOHEAD, 'Radiohead', { mode: 'notify', newCount: 2 })
    server.use(
      http.get('/api/music-page-states/:key', () =>
        HttpResponse.json({ request: null, follow: following, artistAlbums: [], savedAlbumKeys: [] }),
      ),
      http.put('/api/subscriptions/:key/seen-marker', ({ params }) => {
        writes.push({ seen: decodeURIComponent(String(params.key)) })
        return new HttpResponse(null, { status: 204 })
      }),
      http.patch('/api/subscriptions/:key', async ({ request }) => {
        const body = (await request.json()) as Partial<Subscription>
        writes.push({ change: body })
        following = { ...(following as Subscription), ...body, scope: body.mode === 'auto' ? 'new' : null }
        return HttpResponse.json(following)
      }),
      http.delete('/api/subscriptions/:key', ({ params }) => {
        writes.push({ unfollow: decodeURIComponent(String(params.key)) })
        following = null
        return new HttpResponse(null, { status: 204 })
      }),
    )
    renderApp(`/music/artists/${RADIOHEAD_ID}`, { role: 'user' })

    const button = await screen.findByRole('button', { name: 'Following' })
    await waitFor(() => expect(writes).toEqual([{ seen: RADIOHEAD }]))
    fireEvent.click(button)
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Request new albums' }))
    await waitFor(() => expect(writes.at(-1)).toEqual({ change: { mode: 'auto' } }))
    expect(screen.queryByRole('menuitemradio', { name: 'Earlier ones too' })).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Stop following' }))
    await waitFor(() => expect(writes.at(-1)).toEqual({ unfollow: RADIOHEAD }))
    expect(await screen.findByRole('button', { name: 'Follow' })).toBeInTheDocument()
  })

  it('lists the followed artists in Music › Saved with their new albums [spec: follows/saved]', async () => {
    serveLibrary()
    const unfollowed: string[] = []
    let follows = [
      artistFollow(RADIOHEAD, 'Radiohead', { mode: 'notify', newCount: 2 }),
      artistFollow('airmeta:artist:mb-b10bbbfc-cf9e-42e0-be17-e2c3e1d2600d', 'The Beatles', { scope: 'all' }),
    ]
    server.use(
      http.get('/api/subscriptions', ({ request }) => {
        expect(new URL(request.url).searchParams.get('subject')).toBe('artist')
        return HttpResponse.json(pageOf(follows))
      }),
      http.delete('/api/subscriptions/:key', ({ params }) => {
        const key = decodeURIComponent(String(params.key))
        unfollowed.push(key)
        follows = follows.filter((follow) => follow.subjectKey !== key)
        return new HttpResponse(null, { status: 204 })
      }),
    )
    renderApp('/music/saved?view=artists', { role: 'user' })
    const list = await screen.findByRole('region', { name: 'Artists' })
    const radiohead = within(list).getByRole('article', { name: 'Radiohead' })
    expect(within(radiohead).getByRole('link', { name: 'Radiohead' })).toHaveAttribute(
      'href',
      `/music/artists/${RADIOHEAD_ID}`,
    )
    expect(within(radiohead).getByText('2 new works')).toBeInTheDocument()
    expect(within(list).getByText('Requests every work')).toBeInTheDocument()
    expect(screen.getByText('2 artists')).toBeInTheDocument()

    fireEvent.click(within(radiohead).getByRole('button', { name: 'Following' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Stop following' }))
    await waitFor(() => expect(within(list).queryByRole('article', { name: 'Radiohead' })).toBeNull())
    expect(unfollowed).toEqual([RADIOHEAD])
  })

  it('opens Songs and plays standalone recordings without linking their album tags [spec: music/library/browse]', async () => {
    serveLibrary()
    const standalone = {
      ...track(AIRBAG, okKey, 1, 'Airbag'),
      songKey: `airmeta:song:${AIRBAG}`,
      albumKey: null,
      artistKey: null,
      trackNumber: null,
      coverUrl: null,
    } satisfies LibraryTrack
    const saved: unknown[] = []
    server.use(
      http.get('/api/library-albums', () => HttpResponse.json(paged({ items: [] }))),
      http.get('/api/library-tracks', () =>
        HttpResponse.json(
          paged({
            items: [
              standalone,
              {
                ...standalone,
                id: 'untagged',
                title: 'Untitled',
                songKey: `airmeta:song:${BLUE}`,
                albumTitle: null,
              },
            ],
          }),
        ),
      ),
      http.put('/api/favorite-songs/:key', async ({ request }) => {
        saved.push(await request.json())
        return new HttpResponse(null, { status: 204 })
      }),
    )
    const { router } = renderApp('/music', { role: 'user' })
    const songs = within(await screen.findByRole('region', { name: 'Songs' }))
    expect(router.state.location.search).toBe('?view=songs')
    expect(songs.getByText('OK Computer').closest('a')).toBeNull()
    expect(songs.getByRole('link', { name: 'Untitled' })).toHaveAttribute('href', `/music/songs/${BLUE}`)
    fireEvent.click(songs.getByRole('button', { name: 'Play Airbag' }))
    const bar = within(await screen.findByRole('region', { name: 'Now playing' }))
    expect(bar.getByText('Radiohead · OK Computer')).toBeInTheDocument()
    expect(bar.getByRole('link')).toHaveAttribute('href', `/music/songs/${AIRBAG}`)
    await waitFor(() => expect(played).toEqual([standalone.streamUrl]))
    fireEvent.click(bar.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(saved).toMatchObject([
        {
          track: {
            mediaKey: standalone.songKey,
            externalId: AIRBAG,
            release: null,
            artists: ['Radiohead'],
          },
        },
      ]),
    )
  })

  it('redirects to Discover when the music library is empty [spec: library/empty-opens-discover]', async () => {
    server.use(
      http.get('/api/library-albums', () => HttpResponse.json(paged({ items: [] }))),
      http.get('/api/library-tracks', () => HttpResponse.json(paged({ items: [] }))),
      http.get('/api/catalog/music', () =>
        HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 24, totalItems: 0, totalPages: 0 } }),
      ),
    )
    const { router } = renderApp('/music', { role: 'user' })
    await waitFor(() => expect(router.state.location.pathname).toBe('/music/discover'))
  })
})

function chartItem(
  resourceType: 'album' | 'track' | 'artist',
  id: number,
  title: string,
  extra: Record<string, unknown> = {},
) {
  return {
    mediaKey: `deezer:${resourceType}:${id}`,
    provider: 'deezer',
    resourceType,
    pageKey: `deezer:${resourceType}:${id}`,
    title,
    artist: resourceType === 'artist' ? null : 'Radiohead',
    albumTitle: null,
    releaseType: resourceType === 'album' ? 'album' : null,
    releaseDate: null,
    explicit: false,
    imageUrl: `https://cdn/${id}-1000.jpg`,
    thumbnailUrl: `https://cdn/${id}-500.jpg`,
    standing: null,
    links: {},
    held: false,
    ...extra,
  }
}

function cardTitles(region: HTMLElement): string[] {
  return within(region)
    .getAllByRole('link')
    .map((link) => link.querySelector('b')?.textContent ?? '')
    .filter(Boolean)
}

function serveCharts() {
  const asked: URL[] = []
  server.use(
    http.get('/api/charts/:chart/entries', ({ params, request }) => {
      const url = new URL(request.url)
      asked.push(url)
      const genre = url.searchParams.get('country') ?? url.searchParams.get('genre') ?? '0'
      if (params.chart === 'songs-spotify' && genre === 'kr') return HttpResponse.json({}, { status: 502 })
      if (params.chart === 'songs-spotify') {
        const moving = (title: string, standing: Record<string, unknown>) =>
          chartItem('track', 9, title, { mediaKey: `kworb:track:${title}`, provider: 'kworb', standing })
        const items = [
          moving(`songs-spotify ${genre}`, { move: 3, entry: null, days: 20, peak: 1, streams: 1000 }),
          moving('Falling', { move: -2, entry: null, days: 5, peak: 2, streams: 900 }),
          moving('Debut', { move: null, entry: 'new', days: 1, peak: 3, streams: 800 }),
        ]
        return HttpResponse.json({
          items: items.map((item, index) => ({ rank: index + 1, item })),
          pagination: { page: 1, pageSize: 50, totalItems: 3, totalPages: 1 },
        })
      }
      const kind = String(params.chart).startsWith('songs-')
        ? 'track'
        : params.chart === 'artists-top'
          ? 'artist'
          : 'album'
      const items =
        params.chart === 'albums-top' && genre === '0'
          ? [chartItem('album', 1, 'OK Computer', { pageKey: okKey, held: true }), chartItem('album', 2, 'In Rainbows')]
          : [chartItem(kind, 3, `${params.chart} ${genre}`)]
      return HttpResponse.json({
        items: items.map((item, index) => ({ rank: index + 1, item })),
        pagination: {
          page: 1,
          pageSize: Number(url.searchParams.get('pageSize')),
          totalItems: items.length,
          totalPages: 1,
        },
      })
    }),
  )
  return asked
}

function stubRailObserver({ autoIntersect }: { autoIntersect: boolean }) {
  const callbacks = new Map<Element, IntersectionObserverCallback>()
  const original = window.IntersectionObserver
  class MockObserver implements IntersectionObserver {
    readonly root = null
    readonly rootMargin = ''
    readonly scrollMargin = ''
    readonly thresholds = []
    constructor(private readonly callback: IntersectionObserverCallback) {}
    observe(target: Element) {
      callbacks.set(target, this.callback)
      if (autoIntersect) {
        this.callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this)
      }
    }
    unobserve(target: Element) {
      callbacks.delete(target)
    }
    disconnect() {
      for (const [target, cb] of callbacks) {
        if (cb === this.callback) callbacks.delete(target)
      }
    }
    takeRecords() {
      return []
    }
  }
  window.IntersectionObserver = MockObserver as unknown as typeof IntersectionObserver
  return {
    reveal(target: Element) {
      const cb = callbacks.get(target)
      if (cb) cb([{ target, isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver)
    },
    restore() {
      window.IntersectionObserver = original
    },
  }
}

describe('Music → Discover', () => {
  it('shows a failed chart with a retry button and renders entries after retry', async () => {
    serveLibrary()
    let failed = true
    server.use(
      http.get('/api/charts/:chart/entries', () =>
        failed
          ? HttpResponse.json({ title: 'Unavailable' }, { status: 502 })
          : HttpResponse.json({
              items: [{ rank: 1, item: chartItem('artist', 1, 'Radiohead') }],
              pagination: { page: 1, pageSize: 50, totalItems: 1 },
            }),
      ),
    )
    renderApp('/music/discover?kind=artists&chart=top', { role: 'user' })
    const retry = await screen.findByRole('button', { name: 'Retry' })
    expect(screen.getByText("The music catalogue couldn't be read.")).toBeInTheDocument()
    failed = false
    fireEvent.click(retry)
    expect(await screen.findByRole('link', { name: 'Radiohead' })).toBeInTheDocument()
  })

  it('shows Deezer charts as rails, turns into a grid once a genre is chosen, and clears back [spec: music/discover/rails-and-grid]', async () => {
    const observer = stubRailObserver({ autoIntersect: true })
    try {
      serveLibrary()
      const asked = serveCharts()
      const { router } = renderApp('/music/discover', { role: 'user' })

      for (const heading of ['New releases', 'Top albums', 'Top songs', 'Top artists', 'Browse by genre', 'Pop']) {
        expect(await screen.findByRole('region', { name: heading })).toBeInTheDocument()
      }
      expect(screen.getByText('From Deezer')).toBeInTheDocument()
      const top = screen.getByRole('region', { name: 'Top albums' })
      await waitFor(() => expect(cardTitles(top)).toEqual(['OK Computer', 'In Rainbows']))
      expect(within(top).getByRole('link', { name: 'OK Computer' })).toHaveAttribute('href', `/music/albums/${OK}`)
      expect(within(top).getByText('Radiohead · In library')).toBeInTheDocument()
      expect(within(top).getByRole('link', { name: 'In Rainbows' })).toHaveAttribute('href', '/music/albums/deezer-2')
      expect(within(top).getByRole('link', { name: 'All' })).toHaveAttribute(
        'href',
        '/music/discover?kind=albums&chart=top',
      )
      expect(within(screen.getByRole('region', { name: 'Pop' })).getByRole('link', { name: 'All' })).toHaveAttribute(
        'href',
        '/music/discover?kind=albums&genre=pop',
      )
      await waitFor(() =>
        expect(
          asked.some(
            (url) => url.pathname === '/api/charts/albums-top/entries' && url.searchParams.get('genre') === '132',
          ),
        ).toBe(true),
      )

      fireEvent.click(screen.getByRole('button', { name: 'Artists' }))
      await waitFor(() => expect(router.state.location.search).toBe('?kind=artists'))
      expect(await screen.findByRole('region', { name: 'Top artists' })).toBeInTheDocument()
      expect(screen.queryByRole('region', { name: 'Top albums' })).toBeNull()
      await waitFor(() => expect(cardTitles(screen.getByRole('region', { name: 'Rock' }))).toEqual(['artists-top 152']))

      fireEvent.click(screen.getByRole('button', { name: 'Genre' }))
      fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Jazz' }))
      await waitFor(() => expect(router.state.location.search).toBe('?kind=artists&genre=jazz'))
      const grid = await screen.findByRole('region', { name: 'Artists' })
      await waitFor(() => expect(cardTitles(grid)).toEqual(['artists-top 129']))
      expect(screen.queryByRole('region', { name: 'Top artists' })).toBeNull()

      fireEvent.click(screen.getByRole('link', { name: 'Clear filters' }))
      await waitFor(() => expect(router.state.location.search).toBe('?kind=artists'))
      expect(await screen.findByRole('region', { name: 'Top artists' })).toBeInTheDocument()
    } finally {
      observer.restore()
    }
  })

  it('fetches rails below the fold only when they scroll into view [spec: music/discover/charts-load-in-view]', async () => {
    const observer = stubRailObserver({ autoIntersect: false })
    const languages = vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-US'])
    try {
      serveLibrary()
      const asked = serveCharts()
      renderApp('/music/discover', { role: 'user' })

      const newReleases = await screen.findByRole('region', { name: 'New releases' })
      const localSongs = screen.getByRole('region', { name: 'Top songs in United States · Spotify' })
      const topSongs = screen.getByRole('region', { name: 'Top songs' })
      const pop = screen.getByRole('region', { name: 'Pop' })
      const rock = screen.getByRole('region', { name: 'Rock' })

      act(() => {
        observer.reveal(newReleases.parentElement as Element)
        observer.reveal(localSongs.parentElement as Element)
      })
      await waitFor(() => expect(cardTitles(newReleases)).toEqual(['albums-new 0']))
      await waitFor(() => expect(cardTitles(localSongs)).toEqual(['songs-spotify us', 'Falling', 'Debut']))

      expect(
        asked.map((url) => `${url.pathname}?${url.searchParams.get('genre') ?? url.searchParams.get('country') ?? ''}`),
      ).toEqual(['/api/charts/albums-new/entries?', '/api/charts/songs-spotify/entries?us'])
      expect(within(pop).queryByText('albums-top 132')).toBeNull()
      expect(within(topSongs).queryByText('songs-top 0')).toBeNull()

      act(() => {
        observer.reveal(pop.parentElement as Element)
      })
      await waitFor(() => expect(cardTitles(pop)).toEqual(['albums-top 132']))
      expect(
        asked.some(
          (url) => url.pathname === '/api/charts/albums-top/entries' && url.searchParams.get('genre') === '132',
        ),
      ).toBe(true)
      expect(
        asked.some(
          (url) => url.pathname === '/api/charts/albums-top/entries' && url.searchParams.get('genre') === '152',
        ),
      ).toBe(false)
      expect(within(rock).queryByText('albums-top 152')).toBeNull()
    } finally {
      languages.mockRestore()
      observer.restore()
    }
  })

  it('shows each genre as a tile in its own colour that opens its grid [spec: music/discover/genre-tiles]', async () => {
    const observer = stubRailObserver({ autoIntersect: true })
    try {
      serveLibrary()
      serveCharts()
      const { router } = renderApp('/music/discover', { role: 'user' })

      const browse = await screen.findByRole('region', { name: 'Browse by genre' })
      const tiles = within(browse).getAllByRole('link')
      expect(tiles).toHaveLength(18)
      const hues = tiles.map((tile) => tile.className.match(/\bbg-genre-[a-z-]+/)?.[0])
      expect(new Set(hues).size).toBe(18)
      expect(tiles.every((tile) => tile.querySelector('svg'))).toBe(true)

      fireEvent.click(within(browse).getByRole('link', { name: 'Jazz' }))
      await waitFor(() => expect(router.state.location.search).toBe('?genre=jazz'))
    } finally {
      observer.restore()
    }
  })

  it("shows a country's Apple Music chart once a country is chosen", async () => {
    const observer = stubRailObserver({ autoIntersect: true })
    try {
      serveLibrary()
      const asked = serveCharts()
      const { router } = renderApp('/music/discover?kind=songs', { role: 'user' })

      fireEvent.click(await screen.findByRole('button', { name: 'Country or region' }))
      fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Japan' }))
      await waitFor(() => expect(router.state.location.search).toBe('?kind=songs&region=jp'))
      expect(await screen.findByText('songs-spotify jp')).toBeInTheDocument()
      expect(screen.getByText('Radiohead · ▲3')).toBeInTheDocument()
      expect(screen.getByText('Radiohead · ▼2')).toBeInTheDocument()
      expect(screen.getByText('Radiohead · New')).toBeInTheDocument()
      expect(screen.getByText('From Spotify')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Country or region' }))
      fireEvent.click(await screen.findByRole('menuitemradio', { name: 'South Korea' }))
      expect(await screen.findByText('songs-country kr')).toBeInTheDocument()
      expect(screen.getByText('From Apple Music')).toBeInTheDocument()
      expect(asked.some((url) => url.pathname === '/api/charts/songs-country/entries')).toBe(true)
      expect(screen.queryByRole('region', { name: 'Top songs' })).toBeNull()

      fireEvent.click(screen.getByRole('button', { name: 'Genre' }))
      fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Pop' }))
      await waitFor(() => expect(router.state.location.search).toBe('?kind=songs&genre=pop'))
      expect(await screen.findByText('songs-top 132')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Artists' }))
      await waitFor(() => expect(router.state.location.search).toBe('?kind=artists&genre=pop'))
      expect(screen.queryByRole('button', { name: 'Country or region' })).toBeNull()
    } finally {
      observer.restore()
    }
  })

  it.each([
    ['/music/discover?kind=songs&region=us', false],
    ['/music/discover?kind=songs', true],
  ])('does not fall back to Apple Music after an AirMeta busy response (%s)', async (path, rail) => {
    const observer = stubRailObserver({ autoIntersect: true })
    const languages = vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-US'])
    try {
      serveLibrary()
      const asked = serveCharts()
      const busy = vi.fn(() => HttpResponse.json({ type: 'https://app.test/problems/metadata-busy' }, { status: 503 }))
      server.use(http.get('/api/charts/songs-spotify/entries', busy))
      renderApp(path, { role: 'user' })
      if (rail) {
        const local = await screen.findByRole('region', { name: 'Top songs in United States · Spotify' })
        expect(await within(local).findByRole('button', { name: /retry|try again/i })).toBeInTheDocument()
      } else {
        expect(await screen.findByRole('button', { name: /retry|try again/i })).toBeInTheDocument()
      }
      expect(busy).toHaveBeenCalledTimes(1)
      expect(asked.some(({ pathname }) => pathname === '/api/charts/songs-country/entries')).toBe(false)
    } finally {
      languages.mockRestore()
      observer.restore()
    }
  })

  it("opens with the songs most played in the browser's country, Spotify's or else Apple Music's", async () => {
    const observer = stubRailObserver({ autoIntersect: true })
    try {
      serveLibrary()
      serveCharts()
      const languages = vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-US'])
      const first = renderApp('/music/discover', { role: 'user' })
      const local = await screen.findByRole('region', { name: 'Top songs in United States · Spotify' })
      await waitFor(() => expect(cardTitles(local)).toEqual(['songs-spotify us', 'Falling', 'Debut']))
      expect(within(local).getByText('Radiohead · ▲3')).toBeInTheDocument()
      expect(within(local).getByRole('link', { name: 'All' })).toHaveAttribute(
        'href',
        '/music/discover?kind=songs&region=us',
      )
      first.unmount()

      languages.mockReturnValue(['ko-KR'])
      renderApp('/music/discover?kind=songs', { role: 'user' })
      const korea = await screen.findByRole('region', { name: 'Top songs in South Korea · Apple Music' })
      await waitFor(() => expect(cardTitles(korea)).toEqual(['songs-country kr']))
      languages.mockRestore()
    } finally {
      observer.restore()
    }
  })

  it("finds the charted country of the browser's languages", () => {
    expect(localChartCountry(['zh-CN'])).toBe('cn')
    expect(localChartCountry(['zh'])).toBe('cn')
    expect(localChartCountry(['zh-TW'])).toBe('tw')
    expect(localChartCountry(['zh-Hant'])).toBe('tw')
    expect(localChartCountry(['ja'])).toBe('jp')
    expect(localChartCountry(['not a tag!', 'eo', 'en-GB'])).toBe('gb')
    expect(localChartCountry(['eo'])).toBeNull()
  })
})

describe('Music addresses', () => {
  const PARANOID_MBID = '2321576e-141e-4a00-b403-bfd8da62b17c'
  const PARANOID = '01a27b53-b461-7caa-a89c-92572d2c3d23'
  const LUCKY = 'mb-5ad8c5a1-0000-4000-8000-000000000002'
  const EDITION = 'mb-9f2c1bd6-0000-4000-8000-000000000003'
  const SPOTIFY_ID = '6LgJvl0Xdtc73RJ1mmpotq'
  const paranoidKey = `airmeta:song:${PARANOID}`
  const luckyKey = `airmeta:song:${LUCKY}`

  function serveSongs() {
    const asked: unknown[] = []
    server.use(
      http.get('/api/music-page-states/:key', ({ params }) =>
        HttpResponse.json({
          request: null,
          heldAlbum: null,
          artistAlbums: [],
          savedAlbumKeys: [],
          favoriteKeys: [],
          tracks: params.key === paranoidKey ? [{ ...okTracks[1], songKey: paranoidKey }] : [],
        }),
      ),
      http.get('/api/library-tracks', () =>
        HttpResponse.json(paged({ items: [{ ...okTracks[1], songKey: paranoidKey }] })),
      ),
      http.get('/api/catalog/albums/:key', () =>
        HttpResponse.json(
          catalogAlbum(OK, 'OK Computer', [
            ['Paranoid Android', PARANOID],
            ['Lucky', LUCKY],
          ]),
        ),
      ),
      http.get('/api/catalog/album-editions/:key', ({ params }) =>
        HttpResponse.json({
          ...catalogAlbum(OK, 'OK Computer', []).preferredEdition,
          mediaKey: params.key,
        }),
      ),
      http.get('/api/catalog/recordings/:key', ({ params }) => {
        const key = params.key === `airmeta:song:mb-${PARANOID_MBID}` ? paranoidKey : params.key
        return HttpResponse.json({
          mediaKey: key,
          idAliases: [],
          externalIds: [
            { source: 'spotify', type: 'recording', id: SPOTIFY_ID },
            { source: 'musicbrainz', type: 'release-group', id: OK_MBID },
            ...(key === paranoidKey ? [{ source: 'musicbrainz', type: 'recording', id: PARANOID_MBID }] : []),
          ],
          title: key === paranoidKey ? 'Paranoid Android' : 'Lucky',
          artists: [{ id: RADIOHEAD_ID, name: 'Radiohead', joinPhrase: '' }],
          durationMs: key === paranoidKey ? 387000 : 259000,
          isrcs: [],
          albumEditions: [],
          album: {
            mediaKey: okKey,
            albumId: OK,
            title: 'OK Computer',
            primaryType: 'Album',
            releaseYear: '1997',
            coverArt: {
              frontUrl: 'https://covers.test/ok-front.jpg',
              frontThumbnailUrl: null,
              backUrl: null,
              backThumbnailUrl: null,
            },
          },
          links: {},
        })
      }),
      http.post('/api/requests', async ({ request }) => {
        asked.push(await request.json())
        return HttpResponse.json({ id: 'r1' }, { status: 201 })
      }),
    )
    return { asked }
  }

  it('links each chart entry straight to its page by its AirMeta id, else by its source id [spec: music/discover/chart-entries-link-directly]', async () => {
    serveLibrary()
    serveSongs()
    const SONG_ID = '4GvJskA0Jn4NorP2YWxuaf'
    const entries = [
      chartItem('track', 1, 'Paranoid Android', { pageKey: paranoidKey }),
      chartItem('track', 2, 'Lucky', { provider: 'applemusic', mediaKey: 'applemusic:track:2', pageKey: luckyKey }),
      chartItem('track', 3, 'Creep', {
        provider: 'kworb',
        mediaKey: 'kworb:track:3',
        pageKey: `airmeta:song:${EDITION}`,
      }),
      chartItem('track', 4, 'Unmatched', {
        provider: 'kworb',
        mediaKey: `kworb:track:${SONG_ID}`,
        pageKey: `spotify:track:${SONG_ID}`,
      }),
      chartItem('album', 5, 'OK Computer', { pageKey: okKey, artist: 'Someone Else' }),
      chartItem('artist', 6, 'Radiohead', { pageKey: RADIOHEAD }),
    ]
    const requested: URL[] = []
    const record = ({ request }: { request: Request }) => {
      requested.push(new URL(request.url))
    }
    server.events.on('request:start', record)
    server.use(
      http.get('/api/charts/:chart/entries', () =>
        HttpResponse.json({
          items: entries.map((item, index) => ({ rank: index + 1, item })),
          pagination: { page: 1, pageSize: 50, totalItems: entries.length, totalPages: 1 },
        }),
      ),
    )
    const { router } = renderApp('/music/discover?kind=songs&genre=pop', { role: 'user' })
    const grid = await screen.findByRole('region', { name: 'Discover' })
    const href = (name: string) => within(grid).getByRole('link', { name }).getAttribute('href')
    await waitFor(() => expect(href('Paranoid Android')).toBe(`/music/songs/${PARANOID}`))
    expect(href('Lucky')).toBe(`/music/songs/${LUCKY}`)
    expect(href('Creep')).toBe(`/music/songs/${EDITION}`)
    expect(href('Unmatched')).toBe(`/music/songs/spotify-${SONG_ID}`)
    expect(href('OK Computer')).toBe(`/music/albums/${OK}`)
    expect(href('Radiohead')).toBe(`/music/artists/${RADIOHEAD_ID}`)

    requested.length = 0
    fireEvent.click(within(grid).getByRole('link', { name: 'Paranoid Android' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/music/songs/${PARANOID}`))
    await waitFor(() => expect(screen.queryByRole('status', { name: 'Loading…' })).toBeNull())
    expect(screen.getByRole('heading', { name: 'Paranoid Android' })).toBeInTheDocument()
    server.events.removeListener('request:start', record)
    const searches = requested.filter(
      (url) =>
        /^\/api\/catalog\/(songs|albums|artists)$/.test(url.pathname) || url.pathname.includes('music-source-items'),
    )
    expect(searches).toEqual([])
    expect(requested.some((url) => url.pathname === `/api/catalog/recordings/${encodeURIComponent(paranoidKey)}`)).toBe(
      true,
    )
  })

  it('opens albums, songs and artists at their AirMeta id [spec: music/discover/one-address]', async () => {
    serveLibrary()
    const { asked } = serveSongs()
    server.use(
      globalSearchHandler({
        songs: [
          {
            mediaKey: luckyKey,
            title: 'Lucky',
            artists: ['Radiohead'],
            durationMs: 259000,
            disambiguation: null,
            album: { mediaKey: okKey, title: 'OK Computer', releaseYear: '1997' },
            coverUrl: null,
          },
        ],
      }),
    )

    const { router } = renderApp('/music?view=songs', { role: 'user' })
    const songs = await screen.findByRole('region', { name: 'Songs' })
    expect(await within(songs).findByRole('link', { name: 'Paranoid Android' })).toHaveAttribute(
      'href',
      `/music/songs/${PARANOID}`,
    )
    expect(within(songs).getByRole('link', { name: 'OK Computer' })).toHaveAttribute('href', `/music/albums/${OK}`)

    await act(() => router.navigate(`/music/albums/${OK}`))
    const tracks = await screen.findByRole('region', { name: 'Track list' })
    expect(await within(tracks).findByRole('link', { name: 'Lucky' })).toHaveAttribute('href', `/music/songs/${LUCKY}`)

    await act(() => router.navigate(`/music/songs/${PARANOID}`))
    expect(await screen.findByRole('heading', { level: 1, name: 'Paranoid Android' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Radiohead' })).toHaveAttribute('href', `/music/artists/${RADIOHEAD_ID}`)
    expect(screen.getByRole('link', { name: 'On OK Computer' })).toHaveAttribute('href', `/music/albums/${OK}`)
    const cover = screen.getByRole('link', { name: 'OK Computer' })
    expect(cover).toHaveAttribute('href', `/music/albums/${OK}`)
    expect(cover.querySelector('img')).toHaveAttribute('src', 'https://covers.test/ok-front.jpg')
    expect(screen.getByText(/6:27/)).toBeInTheDocument()

    fireEvent.click(await screen.findByRole('button', { name: 'Play' }))
    await waitFor(() => expect(played).toEqual([okTracks[1].streamUrl]))
    const player = await screen.findByRole('region', { name: 'Now playing' })
    expect(within(player).getByRole('link', { name: 'Paranoid Android' })).toHaveAttribute(
      'href',
      `/music/songs/${PARANOID}`,
    )

    await act(() => router.navigate(`/music/songs/${LUCKY}`))
    expect(await screen.findByRole('heading', { level: 1, name: 'Lucky' })).toBeInTheDocument()
    fireEvent.click((await screen.findAllByRole('button', { name: 'Request' }))[0])
    await waitFor(() => expect(asked).toEqual([{ mediaKey: luckyKey }]))

    fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true })
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'lucky' } })
    fireEvent.click(await screen.findByRole('option', { name: /Radiohead · OK Computer/ }, { timeout: 3000 }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/music/songs/${LUCKY}`))

    await act(() => router.navigate(`/music/artists/${RADIOHEAD_ID}`))
    expect(await screen.findByRole('heading', { level: 1, name: 'Radiohead' })).toBeInTheDocument()
  })

  it.each([
    [`/music/songs/${PARANOID}`, `recording/${PARANOID_MBID}`],
    [`/music/albums/${OK}`, `release-group/${OK_MBID}`],
  ])('opens the matching MusicBrainz link for %s [spec: music/discover/musicbrainz-links]', async (path, target) => {
    serveLibrary()
    serveSongs()
    const open = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    renderApp(path, { role: 'user' })
    fireEvent.click(await screen.findByRole('button', { name: 'More' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Open on MusicBrainz' }))
    expect(open.mock.contexts[0]).toHaveAttribute('href', `https://musicbrainz.org/${target}`)
  })

  it('lets an administrator search the indexers for a song from its page, as for any title [spec: music/get/songs/song-release-search]', async () => {
    serveLibrary()
    serveSongs()
    const searched: URLSearchParams[] = []
    server.use(
      http.get('/api/fulfilment-rules', () => HttpResponse.json(DEFAULT_FULFILMENT_RULES)),
      http.get('/api/storages', () => HttpResponse.json(paged({ items: [] }))),
      http.get('/api/torrents', ({ request }) => {
        searched.push(new URL(request.url).searchParams)
        return streamedSearch([fileRelease('Radiohead - Paranoid Android [FLAC]')])
      }),
    )
    renderApp(`/music/songs/${PARANOID}`, { role: 'admin' })

    fireEvent.click(await screen.findByRole('button', { name: 'More' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Search releases' }))
    const dialog = await screen.findByRole('dialog', { name: 'Paranoid Android' })
    expect(await within(dialog).findByText('Radiohead - Paranoid Android [FLAC]')).toBeInTheDocument()
    expect(within(dialog).getByText('File download')).toBeInTheDocument()
    expect(searched[0]?.has('q')).toBe(false)
    expect(searched[0]?.get('target')).toBe('music')
    expect(searched[0]?.get('mediaKey')).toBe(paranoidKey)
  })

  it("offers a member no download of a song, neither on the song's page nor on its album [spec: music/get/songs/no-song-device-download]", async () => {
    serveLibrary()
    serveSongs()
    const { router } = renderApp(`/music/songs/${LUCKY}`, { role: 'user' })
    fireEvent.click(await screen.findByRole('button', { name: 'More' }))
    expect(await screen.findByRole('menuitem', { name: 'Go to album' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Search releases' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Download locally' })).not.toBeInTheDocument()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })

    await act(() => router.navigate(`/music/albums/${OK}`))
    expect(await screen.findByText('Lucky')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Download locally' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'More' }))
    expect(await screen.findByRole('menu')).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Search releases' })).not.toBeInTheDocument()
  })

  it('hides MusicBrainz when only the source or type matches [spec: music/discover/musicbrainz-links]', async () => {
    serveLibrary()
    serveSongs()
    renderApp(`/music/songs/${LUCKY}`, { role: 'user' })
    fireEvent.click(await screen.findByRole('button', { name: 'More' }))
    expect(await screen.findByRole('menuitem', { name: 'Go to album' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Open on MusicBrainz' })).not.toBeInTheDocument()
  })

  it('moves an old MusicBrainz address to its AirMeta id [spec: music/discover/one-address]', async () => {
    serveLibrary()
    serveSongs()
    const { router } = renderApp(`/music/albums/${OK_MBID}?view=tracks`, { role: 'user' })
    await waitFor(() => expect(router.state.location.pathname).toBe(`/music/albums/${OK}`))
    expect(router.state.location.search).toBe('?view=tracks')
    expect(await screen.findByRole('heading', { level: 1, name: 'OK Computer' })).toBeInTheDocument()

    await act(() => router.navigate(`/music/songs/${PARANOID_MBID}`))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/music/songs/${PARANOID}`))
    expect(await screen.findByRole('heading', { level: 1, name: 'Paranoid Android' })).toBeInTheDocument()

    await act(() => router.navigate(`/music/artists/${RADIOHEAD_MBID}`))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/music/artists/${RADIOHEAD_ID}`))
    expect(await screen.findByRole('heading', { level: 1, name: 'Radiohead' })).toBeInTheDocument()
  })

  it('moves to the id AirMeta answers when it knows the music under another id [spec: music/discover/one-address]', async () => {
    serveLibrary()
    serveSongs()
    const MERGED = 'am-01a27b53-b461-7caa-a89c-92572d2c3d23'
    server.use(
      http.get('/api/catalog/recordings/:key', () =>
        HttpResponse.json({
          mediaKey: paranoidKey,
          idAliases: [MERGED],
          externalIds: [{ source: 'musicbrainz', type: 'recording', id: PARANOID_MBID }],
          title: 'Paranoid Android',
          artists: [{ id: RADIOHEAD_ID, name: 'Radiohead', joinPhrase: '' }],
          durationMs: 387000,
          isrcs: [],
          albumEditions: [],
          album: null,
          links: {},
        }),
      ),
    )
    const { router } = renderApp(`/music/albums/${MERGED}`, { role: 'user' })
    await waitFor(() => expect(router.state.location.pathname).toBe(`/music/albums/${OK}`))
    expect(await screen.findByRole('heading', { level: 1, name: 'OK Computer' })).toBeInTheDocument()

    await act(() => router.navigate(`/music/songs/${MERGED}`))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/music/songs/${PARANOID}`))
    expect(await screen.findByRole('heading', { level: 1, name: 'Paranoid Android' })).toBeInTheDocument()

    await act(() => router.navigate(`/music/artists/${MERGED}`))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/music/artists/${RADIOHEAD_ID}`))
    expect(await screen.findByRole('heading', { level: 1, name: 'Radiohead' })).toBeInTheDocument()
  })

  it.each([
    { status: 404, problem: 'request-item-unknown', message: 'This item is not in its source — its id may be stale.' },
    {
      status: 502,
      problem: 'request-source-off',
      message: 'This item’s source is turned off. An administrator can turn it on in Settings › Metadata.',
    },
  ])('shows $problem when opening a direct source link', async ({ status, problem, message }) => {
    server.use(
      http.get('/api/catalog/music-source-items/:source/:type/:id', () =>
        HttpResponse.json({ type: `https://app.test/problems/${problem}`, detail: 'Upstream detail' }, { status }),
      ),
    )
    renderApp('/music/songs/deezer-3135556', { role: 'user' })
    expect(await screen.findByText(message)).toBeVisible()
  })

  it("opens music AirMeta has not identified yet by its service's id [spec: music/discover/not-yet-in-musicbrainz]", async () => {
    serveLibrary()
    serveSongs()
    server.use(
      http.get('/api/catalog/music-source-items/:source/:type/:id', ({ params }) => {
        const item = { source: params.source, type: params.type, id: params.id, links: {} }
        if (params.source === 'deezer')
          return HttpResponse.json({
            ...item,
            airmeta: { song: PARANOID, album: OK, artist: RADIOHEAD_ID },
            title: 'Paranoid Android',
            artist: 'Radiohead',
            sourceUrl: `https://www.deezer.com/${params.type}/${params.id}`,
          })
        if (params.source === 'spotify')
          return HttpResponse.json({
            ...item,
            airmeta: null,
            title: 'Unreleased Demo',
            artist: 'Radiohead',
            sourceUrl: `https://open.spotify.com/${params.type}/${params.id}`,
          })
        return HttpResponse.json(
          { type: 'https://app.test/problems/upstream-unavailable', title: 'Unavailable', status: 502 },
          { status: 502 },
        )
      }),
    )

    const { router } = renderApp(`/music/songs/spotify-${SPOTIFY_ID}`, { role: 'user' })
    expect(await screen.findByRole('heading', { level: 1, name: 'Unreleased Demo' })).toBeInTheDocument()
    expect(screen.getByText('Radiohead')).toBeInTheDocument()
    expect(screen.getByText("AirMeta hasn't identified it yet, so it can't be got and has no page here.")).toBeVisible()
    expect(screen.getByRole('link', { name: 'Open on Spotify' })).toHaveAttribute(
      'href',
      `https://open.spotify.com/track/${SPOTIFY_ID}`,
    )

    await act(() => router.navigate('/music/songs/deezer-3135556'))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/music/songs/${PARANOID}`))
    await act(() => router.navigate('/music/albums/deezer-302127'))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/music/albums/${OK}`))
    await act(() => router.navigate('/music/artists/deezer-399'))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/music/artists/${RADIOHEAD_ID}`))

    await act(() => router.navigate('/music/artists/applemusic-657515'))
    expect(await screen.findByText("It can't be checked right now. Try again later.")).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })
})

function artistFollow(subjectKey: string, title: string, extra: Partial<Subscription> = {}): Subscription {
  return {
    id: `s-${subjectKey}`,
    subject: 'artist',
    subjectKey,
    mode: 'auto',
    scope: 'new',
    bookFormats: null,
    title,
    subtitle: null,
    imageUrl: null,
    newCount: 0,
    createdAt: '2026-12-04T00:00:00Z',
    ...extra,
  }
}

it('opens a ListenBrainz chart entry by its old address until AirMeta identifies it', () => {
  expect(chartItemPath({ resourceType: 'artist', pageKey: `listenbrainz:artist:${RADIOHEAD_MBID}` })).toBe(
    `/music/artists/${RADIOHEAD_MBID}`,
  )
  expect(chartItemPath({ resourceType: 'artist', pageKey: RADIOHEAD })).toBe(`/music/artists/${RADIOHEAD_ID}`)
})
