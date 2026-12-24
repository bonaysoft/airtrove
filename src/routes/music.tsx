import { type LibraryTrack, MUSIC_LIBRARY_ALBUM_SORTS } from '@shared/types/library'
import { useQueryClient } from '@tanstack/react-query'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, Navigate, useSearchParams } from 'react-router'
import { useMusicPlayer } from '@/app/providers/music-player'
import { FollowedGrid } from '@/features/follows/followed-grid'
import {
  AlbumCard,
  AlbumGrid,
  AlbumGridSkeleton,
  ArtistCard,
  MusicHeader,
  musicTabPaths,
  TrackRow,
  TrackTableHead,
} from '@/features/music/music-chrome'
import { albumPath, artistPath, formatLabel, songPath } from '@/features/music/music-format'
import { EmptyList, FilterBar, FilterMenu, Segments } from '@/features/title/films-chrome'
import { getLibraryAlbum } from '@/shared/api'
import {
  libraryTrackFavorite,
  useFavoriteSongs,
  useLibraryAlbums,
  useLibraryArtists,
  useLibraryTracks,
  useLibraryTracksOf,
  useSavedAlbums,
} from '@/shared/lib/hooks/use-music-queries'
import { useSubscriptions } from '@/shared/lib/hooks/use-subscription-queries'
import { queryKeys } from '@/shared/lib/query-keys'
import { LoadMore } from '@/shared/ui/load-more'
import { Skeleton } from '@/shared/ui/skeleton'

const LIBRARY_VIEWS = ['albums', 'artists', 'songs'] as const

export function usePlayAlbum() {
  const queryClient = useQueryClient()
  const player = useMusicPlayer()
  return async (albumKey: string, options?: { shuffle?: boolean }) => {
    const album = await queryClient.fetchQuery({
      queryKey: queryKeys.music.drive.album(albumKey),
      queryFn: () => getLibraryAlbum(albumKey),
    })
    if (album) player.play(album.tracks, 0, options)
  }
}

export function MusicLibraryPage() {
  const { t } = useTranslation()
  const [params, setParams] = useSearchParams()
  const view = pick(params.get('view'), LIBRARY_VIEWS, 'albums')
  const sort = pick(params.get('sort'), MUSIC_LIBRARY_ALBUM_SORTS, 'added')
  const genre = params.get('genre') ?? ''
  const albums = useLibraryAlbums({ genre: genre || undefined, sort })
  const noAlbums = !genre && !albums.isPlaceholderData && albums.data?.pages[0]?.pagination.totalItems === 0
  const artists = useLibraryArtists(view === 'artists')
  const songs = useLibraryTracks({ genre: genre || undefined }, view === 'songs' || noAlbums)
  const playAlbum = usePlayAlbum()

  const firstAlbums = albums.data?.pages[0]
  const genres = firstAlbums?.genres ?? []
  const albumItems = albums.data?.pages.flatMap((page) => page.items) ?? []
  const artistItems = artists.data?.pages.flatMap((page) => page.items) ?? []
  const songItems = songs.data?.pages.flatMap((page) => page.items) ?? []
  const totalOf = (query: { data?: { pages: Array<{ pagination: { totalItems: number } }> } }) =>
    query.data?.pages[0]?.pagination.totalItems ?? 0

  function update(key: string, value: string, fallback: string) {
    setParams(
      (current) => {
        const next = new URLSearchParams(current)
        if (value && value !== fallback) next.set(key, value)
        else next.delete(key)
        return next
      },
      { replace: true },
    )
  }

  const count =
    view === 'albums'
      ? albums.data && t('musicAlbumCount', { count: totalOf(albums) })
      : view === 'artists'
        ? artists.data && t('musicArtistCount', { count: totalOf(artists) })
        : songs.data && t('musicSongCount', { count: totalOf(songs) })
  if (noAlbums && songs.data && !songs.isPlaceholderData) {
    if (!totalOf(songs)) return <Navigate to={musicTabPaths.discover} replace />
    if (view !== 'songs') return <Navigate to="?view=songs" replace />
  }

  return (
    <>
      <MusicHeader tab="library" />
      <FilterBar count={count || null}>
        <Segments
          label={t('musicView')}
          value={view}
          options={[
            { value: 'albums', label: t('musicViewAlbums'), disabled: noAlbums },
            { value: 'artists', label: t('musicViewArtists'), disabled: noAlbums },
            { value: 'songs', label: t('musicViewSongs') },
          ]}
          onChange={(value) => update('view', value, 'albums')}
        />
        {view === 'artists' || noAlbums ? null : (
          <FilterMenu
            label={t('musicGenreFilter')}
            anyLabel={t('all')}
            value={genres.includes(genre) ? genre : ''}
            options={genres.map((name) => ({ value: name, label: name }))}
            onChange={(value) => update('genre', value, '')}
            className="max-sm:hidden"
          />
        )}
        {view === 'albums' ? (
          <FilterMenu
            label={t('sort')}
            value={sort}
            options={[
              { value: 'added', label: t('filmsSortAdded') },
              { value: 'title', label: t('musicSortTitle') },
              { value: 'artist', label: t('musicSortArtist') },
            ]}
            onChange={(value) => update('sort', value, 'added')}
          />
        ) : null}
      </FilterBar>
      {albums.isPending ? <AlbumGridSkeleton /> : null}
      {albums.error || ((view === 'songs' || noAlbums) && songs.error) ? (
        <EmptyList>{t('musicLibraryFailed')}</EmptyList>
      ) : null}
      {view === 'albums' && albumItems.length > 0 ? (
        <AlbumGrid label={t('musicViewAlbums')}>
          {albumItems.map((album) => (
            <AlbumCard
              key={album.mediaKey}
              to={albumPath(album.mediaKey)}
              title={album.title}
              subtitle={[album.artist, album.releaseYear].filter(Boolean).join(' · ')}
              coverUrl={album.coverUrl}
              saveKey={album.mediaKey}
              onPlay={() => void playAlbum(album.mediaKey)}
              holding="held"
            />
          ))}
        </AlbumGrid>
      ) : null}
      {view === 'albums' ? <LoadMore list={albums} className="mt-6 mb-10" /> : null}
      {view === 'artists' ? (
        artists.isPending ? (
          <AlbumGridSkeleton />
        ) : (
          <AlbumGrid label={t('musicViewArtists')}>
            {artistItems.map((artist) => (
              <ArtistCard
                key={artist.artistKey ?? artist.name}
                to={artist.artistKey ? artistPath(artist.artistKey) : null}
                name={artist.name || t('unknown')}
                subtitle={t('musicArtistCaption', { albums: artist.albumCount, songs: artist.trackCount })}
                coverUrl={artist.coverUrl}
              />
            ))}
          </AlbumGrid>
        )
      ) : null}
      {view === 'artists' ? <LoadMore list={artists} className="mt-6 mb-10" /> : null}
      {view === 'songs' ? (
        songs.isPending ? (
          <TrackListSkeleton />
        ) : (
          <SongList tracks={songItems} label={t('musicViewSongs')} />
        )
      ) : null}
      {view === 'songs' ? <LoadMore list={songs} className="mt-6 mb-10" /> : null}
    </>
  )
}

export function SongList({ tracks, label }: { tracks: LibraryTrack[]; label: string }) {
  const { t } = useTranslation()
  const player = useMusicPlayer()
  const favorites = useFavoriteSongs()
  return (
    <section aria-label={label} className="px-1 pt-3 pb-14 sm:px-[44px]">
      <TrackTableHead withAlbum />
      {tracks.map((track, index) => {
        const favorite = libraryTrackFavorite(track)
        const current = player.current?.id === track.id
        return (
          <TrackRow
            key={track.id}
            number={index + 1}
            title={track.title}
            to={songPath(track.songKey)}
            subtitle={track.artist ?? t('unknown')}
            album={track.albumKey ? <Link to={albumPath(track.albumKey)}>{track.albumTitle}</Link> : track.albumTitle}
            quality={formatLabel(track.format)}
            durationMs={track.durationMs}
            current={current}
            playing={current && player.playing}
            onPlay={() => player.play(tracks, index)}
            liked={favorite ? favorites.has(favorite.mediaKey) : false}
            likePending={Boolean(favorite) && favorites.pendingMediaKey === favorite?.mediaKey}
            onLike={favorite ? () => favorites.toggle(favorite) : undefined}
          />
        )
      })}
    </section>
  )
}

export function TrackListSkeleton({ rows = 8 }: { rows?: number }) {
  return (
    <div className="space-y-2 px-4 pt-4 sm:px-[56px]">
      {Array.from({ length: rows }, (_, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: placeholders have no identity
        <Skeleton key={index} className="h-11 w-full rounded-[10px] bg-glass" />
      ))}
    </div>
  )
}

const SAVED_VIEWS = ['albums', 'songs', 'artists'] as const

export function MusicSavedPage() {
  const { t } = useTranslation()
  const [params, setParams] = useSearchParams()
  const archivedView = params.get('view')
  const view = pick(params.get('view'), SAVED_VIEWS, 'albums')
  const saved = useSavedAlbums()
  const favorites = useFavoriteSongs()
  const artists = useSubscriptions('artist', view === 'artists')
  const player = useMusicPlayer()
  const liked = favorites.favorites.data ?? []
  const library = useLibraryTracksOf(
    liked.map((song) => song.mediaKey),
    view === 'songs',
  )
  const albums = saved.albums.data ?? []

  const playable = useMemo(() => {
    const byKey = new Map<string, LibraryTrack>()
    for (const track of library.data ?? []) if (track.songKey) byKey.set(track.songKey, track)
    return liked.map((song) => byKey.get(song.mediaKey) ?? null)
  }, [library.data, liked])
  const queue = playable.filter((track): track is LibraryTrack => track !== null)

  if (archivedView === 'playlists') return <Navigate to="/playlists" replace />

  const count =
    view === 'albums'
      ? saved.albums.data && t('musicAlbumCount', { count: albums.length })
      : view === 'songs'
        ? favorites.favorites.data !== undefined && t('musicSongCount', { count: liked.length })
        : artists.data && t('musicArtistCount', { count: artists.data.totalItems })

  return (
    <>
      <MusicHeader tab="saved" />
      <FilterBar count={count || null}>
        <Segments
          label={t('musicView')}
          value={view}
          options={[
            { value: 'albums', label: t('musicViewAlbums') },
            { value: 'songs', label: t('musicViewLikedSongs') },
            { value: 'artists', label: t('musicViewFollowedArtists') },
          ]}
          onChange={(value) =>
            setParams(value === 'albums' ? {} : { view: value }, {
              replace: true,
            })
          }
        />
      </FilterBar>
      {view === 'albums' ? (
        saved.albums.isPending ? (
          <AlbumGridSkeleton />
        ) : albums.length === 0 ? (
          <EmptyList>{t('musicSavedAlbumsEmpty')}</EmptyList>
        ) : (
          <AlbumGrid label={t('musicViewAlbums')}>
            {albums.map((album) => (
              <AlbumCard
                key={album.mediaKey}
                to={albumPath(album.mediaKey)}
                title={album.title}
                subtitle={
                  [
                    'creators' in album ? album.creators.join(', ') : null,
                    album.held === false ? t('searchNotInLibrary') : null,
                  ]
                    .filter(Boolean)
                    .join(' · ') || null
                }
                coverUrl={'creators' in album ? album.coverUrl : album.posterUrl}
                saveKey={album.mediaKey}
                holding={album.held ? 'held' : null}
              />
            ))}
          </AlbumGrid>
        )
      ) : null}
      {view === 'songs' ? (
        favorites.favorites.isPending ? (
          <TrackListSkeleton />
        ) : liked.length === 0 ? (
          <EmptyList>{t('musicLikedSongsEmpty')}</EmptyList>
        ) : (
          <section aria-label={t('musicViewLikedSongs')} className="px-1 pt-3 pb-14 sm:px-[44px]">
            <TrackTableHead withAlbum />
            {liked.map((song, index) => {
              const track = playable[index]
              const current = Boolean(track && player.current?.id === track.id)
              return (
                <TrackRow
                  key={song.mediaKey}
                  number={index + 1}
                  title={song.title}
                  to={songPath(song.mediaKey)}
                  subtitle={song.artists.join(', ') || t('unknown')}
                  album={
                    song.album?.mediaKey ? (
                      <Link to={albumPath(song.album.mediaKey)}>{song.album.title}</Link>
                    ) : (
                      (song.album?.title ?? '')
                    )
                  }
                  quality={track ? formatLabel(track.format) : null}
                  durationMs={song.durationSeconds === null ? null : song.durationSeconds * 1000}
                  current={current}
                  playing={current && player.playing}
                  onPlay={track ? () => player.play(queue, queue.indexOf(track)) : undefined}
                  liked
                  likePending={favorites.pendingMediaKey === song.mediaKey}
                  onLike={() => favorites.unlike(song.mediaKey)}
                />
              )
            })}
          </section>
        )
      ) : null}
      {view === 'artists' ? (
        <FollowedGrid
          subject="artist"
          query={artists}
          label={t('musicViewFollowedArtists')}
          pathOf={(follow) => artistPath(follow.subjectKey)}
          empty={t('followedEmpty_artist')}
          emptyAction={
            <Link to={musicTabPaths.discover} className="font-semibold text-[14px] text-ink underline">
              {t('musicFollowedEmptyAction')}
            </Link>
          }
        />
      ) : null}
    </>
  )
}

function pick<T extends string>(value: string | null, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback
}
