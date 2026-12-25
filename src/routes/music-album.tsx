import { airMetaKey } from '@shared/media-key'
import { musicBrainzId } from '@shared/music-external-ids'
import { artistReleaseKind } from '@shared/music-releases'
import type { LibraryTrack } from '@shared/types/library'
import type { MusicAlbumDetails, MusicArtistDetails, MusicArtistLink } from '@shared/types/metadata'
import type { RequestSummary } from '@shared/types/requests'
import type { MusicFavoriteTrackInput } from '@shared/types/shelf'
import type { MusicPageState } from '@shared/types/views'
import { Clock3, Download, Ellipsis, ExternalLink, Play, Search, Shuffle } from 'lucide-react'
import type { ReactNode } from 'react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useLocation } from 'react-router'
import { toast } from 'sonner'
import { useAuth } from '@/app/providers/auth'
import { useLibrary } from '@/app/providers/library'
import { useMusicPlayer } from '@/app/providers/music-player'
import { FollowControl } from '@/features/follows/follow-control'
import { AlbumReleaseDialog } from '@/features/music/album-release-dialog'
import { ArtistDiscography, type DiscographyEntry } from '@/features/music/artist-discography'
import { ArtistRequestDialog } from '@/features/music/artist-request-dialog'
import { ArtistTopSongs } from '@/features/music/artist-top-songs'
import { AlbumCard, AlbumCover, ArtistCard, TrackRow, TrackTableHead } from '@/features/music/music-chrome'
import {
  albumPath,
  albumQualityLabel,
  artistPath,
  formatLabel,
  songPath,
  totalMinutes,
} from '@/features/music/music-format'
import { RequestRefusal, useRequestComposer } from '@/features/requests/request-composer'
import { mediaFailureMessage } from '@/features/requests/request-status'
import { EmptyList } from '@/features/title/films-chrome'
import { SaveMarkIcon, saveMarkLabel } from '@/features/title/save-mark'
import { ActionSibling, brandClassName, primaryClassName, quietClassName, TopBar } from '@/routes/title-page'
import {
  albumKeyOf,
  favoriteTrackInput,
  useCanonicalMusicAddress,
  useFavoriteSongs,
  useMusicArtist,
  useMusicPageState,
} from '@/shared/lib/hooks/use-music-queries'
import { isRequestDownloadActive, requestProgress } from '@/shared/lib/hooks/use-request-queries'
import { type AlbumTracksState, useMusicAlbumPage } from '@/shared/lib/hooks/use-resource-queries'
import { useMarkFollowSeen } from '@/shared/lib/hooks/use-subscription-queries'
import { routeMusicPreview } from '@/shared/lib/media-preview'
import { openExternal } from '@/shared/lib/open-external'
import { cn } from '@/shared/lib/utils'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/shared/ui/dropdown-menu'
import { ScrollRow } from '@/shared/ui/scroll-row'
import { Skeleton } from '@/shared/ui/skeleton'
import { TextExcerpt } from '@/shared/ui/text-excerpt'
import { usePlayAlbum } from './music'

export function MusicAlbumPage({ mediaKey: key }: { mediaKey: string }) {
  const { t } = useTranslation()
  const details = useMusicAlbumPage(key)
  const album = details.album
  const albumKey = album ? albumKeyOf(album) : null
  const artistId = album?.artists.find((artist) => artist.id)?.id ?? null
  const artistKey = artistId ? airMetaKey('artist', artistId) : null
  const state = useMusicPageState(albumKey, key, artistKey ?? undefined).data ?? null
  const request = state?.request ?? null
  const held = state?.heldAlbum ?? null
  const moving = useCanonicalMusicAddress(key, albumKey, albumKey ? albumPath(albumKey) : null)

  if (details.isPending || moving) return <AlbumSkeleton />
  if (!album || !albumKey) {
    return (
      <>
        <TopBar />
        <div className="pt-[calc(4rem+var(--safe-top))]">
          <EmptyList>{mediaFailureMessage(details.error, t) ?? t('mediaNotFound')}</EmptyList>
        </div>
      </>
    )
  }
  const tracks = state?.tracks ?? []
  const listed = album.media.flatMap((medium) =>
    medium.tracks.map((track) => ({ disc: medium.position, track, discs: album.media.length })),
  )
  const minutes = totalMinutes(
    held?.durationMs || listed.reduce((total, item) => total + (item.track.lengthMs ?? 0), 0),
  )
  const counted = details.tracks === 'ready' || tracks.length > 0
  const meta = [
    album.releaseYear,
    counted ? t('musicTrackCount', { count: listed.length || tracks.length }) : null,
    minutes ? t('musicMinutes', { count: minutes }) : null,
    albumQualityLabel(held?.formats ?? [], tracks),
  ]
    .filter(Boolean)
    .join(' · ')
  const coverUrl = album.coverArt.frontUrl ?? album.coverArt.frontThumbnailUrl

  return (
    <div className="relative">
      <TopBar />
      <div className="relative isolate grid grid-cols-1 items-end gap-6 px-4 pt-[calc(5rem+var(--safe-top))] pb-6 sm:grid-cols-[220px_1fr] sm:gap-10 sm:px-[56px] sm:pt-[calc(100px+var(--safe-top))] sm:pb-9 lg:grid-cols-[280px_1fr]">
        {coverUrl ? (
          <div
            aria-hidden="true"
            className="absolute inset-0 -z-10 bg-center bg-cover opacity-35 blur-[60px] saturate-[1.3] [mask-image:linear-gradient(black_30%,transparent)]"
            style={{ backgroundImage: `url(${album.coverArt.frontThumbnailUrl ?? coverUrl})` }}
          />
        ) : null}
        <div
          aria-hidden="true"
          className="absolute inset-0 -z-10 bg-[linear-gradient(0deg,var(--ground),color-mix(in_srgb,var(--ground)_20%,transparent))]"
        />
        <AlbumCover
          url={coverUrl}
          className="mx-auto size-[220px] rounded-xl shadow-[0_24px_60px_color-mix(in_srgb,var(--shadow)_55%,transparent)] sm:mx-0 lg:size-[280px]"
        />
        <div className="min-w-0">
          <small className="font-semibold text-[13px] text-ink-2">{albumTypeLabel(album, t)}</small>
          <h1 className="mt-2 font-bold text-[34px] text-ink leading-none tracking-[-0.02em] sm:text-[56px]">
            {album.title}
          </h1>
          <div className="mt-3 font-semibold text-[17px] text-ink">
            {artistKey ? (
              <Link to={artistPath(artistKey)} className="hover:underline">
                {album.artist}
              </Link>
            ) : (
              (album.artist ?? t('unknown'))
            )}
          </div>
          <div className="mt-1.5 text-[14px] text-ink-2 tabular-nums">{meta}</div>
          <AlbumActions album={album} albumKey={albumKey} tracks={tracks} request={request} />
        </div>
      </div>
      <AlbumTracks
        state={details.tracks}
        onRetry={details.retryTracks}
        album={album}
        listed={listed}
        tracks={tracks}
        favoriteKeys={state?.favoriteKeys ?? []}
      />
      {artistKey ? (
        <MoreByArtist
          artistKey={artistKey}
          artist={album.artist ?? ''}
          albums={album.relatedAlbums ?? []}
          heldAlbums={state?.artistAlbums ?? []}
          requests={state?.albumRequests ?? []}
        />
      ) : null}
    </div>
  )
}

function AlbumActions({
  album,
  albumKey,
  tracks,
  request,
}: {
  album: MusicAlbumDetails
  albumKey: string
  tracks: LibraryTrack[]
  request: RequestSummary | null
}) {
  const { t } = useTranslation()
  const player = useMusicPlayer()
  const library = useLibrary()
  const { requestItem, pending, refusalFor } = useRequestComposer()
  const releaseGroupId = musicBrainzId(album.externalIds, 'release-group')
  const albumMark = { mediaKey: album.mediaKey, kind: 'music' as const }
  const editionMark = { mediaKey: albumKey, kind: 'music' as const }
  const markedEdition = library.getResourceStatus(editionMark) !== 'none'
  const mark = markedEdition ? 'saved' : library.getResourceStatus(albumMark)
  const { isAdmin } = useAuth()
  const [searching, setSearching] = useState(false)

  let primary: ReactNode
  if (tracks.length > 0) {
    primary = (
      <button type="button" onClick={() => player.play(tracks)} className={cn(primaryClassName, brandClassName)}>
        <Play className="size-5 shrink-0 fill-current" aria-hidden="true" />
        {t('musicPlay')}
      </button>
    )
  } else if (request) {
    primary = <RequestState request={request} />
  } else {
    primary = (
      <button
        type="button"
        disabled={pending}
        onClick={() => requestItem({ mediaKey: album.mediaKey, kind: 'music', title: album.title }, { inline: true })}
        className={cn(primaryClassName, brandClassName, 'disabled:opacity-70')}
      >
        <Download className="size-5 shrink-0" strokeWidth={2} aria-hidden="true" />
        {t('titleGet')}
      </button>
    )
  }

  return (
    <>
      {searching ? (
        <AlbumReleaseDialog
          albumKey={albumKey}
          requestId={request?.status === 'approved' ? request.id : undefined}
          onClose={() => setSearching(false)}
        />
      ) : null}
      <div className="mt-6 flex items-start gap-3">
        {primary}
        {tracks.length > 0 ? (
          <button
            type="button"
            onClick={() => player.play(tracks, 0, { shuffle: true })}
            className={cn(primaryClassName, quietClassName, 'hover:bg-glass max-sm:hidden')}
          >
            <Shuffle className="size-5 shrink-0" aria-hidden="true" />
            {t('musicShuffle')}
          </button>
        ) : null}
        <ActionSibling
          label={saveMarkLabel(mark, t, 'music')}
          pressed={mark !== 'none'}
          aria-pressed={mark !== 'none'}
          onClick={() =>
            void library
              .setResourceStatus(markedEdition ? editionMark : albumMark, mark === 'none' ? 'saved' : 'none')
              .catch((error: unknown) =>
                toast.error(error instanceof Error ? error.message : t('mediaStatusToggleFailed')),
              )
          }
        >
          <SaveMarkIcon status={mark} className="size-[22px]" />
        </ActionSibling>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <ActionSibling label={t('more')}>
                <Ellipsis className="size-[22px]" strokeWidth={1.8} aria-hidden="true" />
              </ActionSibling>
            }
          />
          <DropdownMenuContent align="end" sideOffset={8} className="w-60 rounded-xl p-1.5">
            {tracks.length > 0 ? (
              <DropdownMenuItem
                className="gap-2.5 rounded-lg px-2.5 py-2 text-[14px] sm:hidden"
                onClick={() => player.play(tracks, 0, { shuffle: true })}
              >
                <Shuffle strokeWidth={1.8} />
                {t('musicShuffle')}
              </DropdownMenuItem>
            ) : null}
            {releaseGroupId ? (
              <DropdownMenuItem
                className="gap-2.5 rounded-lg px-2.5 py-2 text-[14px]"
                onClick={() => openExternal(`https://musicbrainz.org/release-group/${releaseGroupId}`)}
              >
                <ExternalLink strokeWidth={1.8} />
                {t('musicOpenMusicBrainz')}
              </DropdownMenuItem>
            ) : null}
            {isAdmin ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuGroup>
                  <DropdownMenuLabel className="px-2.5 pt-2 text-[12px] text-ink-3">
                    {t('navGroupAdmin')}
                  </DropdownMenuLabel>
                  <DropdownMenuItem
                    className="gap-2.5 rounded-lg px-2.5 py-2 text-[14px]"
                    onClick={() => setSearching(true)}
                  >
                    <Search strokeWidth={1.8} />
                    {t('searchReleases')}
                  </DropdownMenuItem>
                </DropdownMenuGroup>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <RequestRefusal message={refusalFor({ mediaKey: album.mediaKey })} className="mt-3" />
    </>
  )
}

export function RequestState({ request, arrivingHint }: { request: RequestSummary; arrivingHint?: string }) {
  const { t } = useTranslation()
  if (request.stage === 'downloading' || isRequestDownloadActive(request)) {
    const progress = requestProgress(request)
    return (
      <span title={arrivingHint ?? t('musicArrivingHint')} className={cn(primaryClassName, quietClassName)}>
        <Download className="size-5 shrink-0" strokeWidth={1.8} aria-hidden="true" />
        <span className="truncate tabular-nums">
          {progress === null ? t('titleArriving') : `${t('titleArriving')} · ${progress}%`}
        </span>
      </span>
    )
  }
  if (request.stage === 'pending') {
    return (
      <span title={t('titleAwaitingApprovalHint')} className={cn(primaryClassName, quietClassName)}>
        <Clock3 className="size-5 shrink-0" strokeWidth={1.8} aria-hidden="true" />
        {t('titleAwaitingApproval')}
      </span>
    )
  }
  return (
    <span title={t('titleAwaitingReleaseHint')} className={cn(primaryClassName, quietClassName)}>
      <Clock3 className="size-5 shrink-0" strokeWidth={1.8} aria-hidden="true" />
      {request.stage === 'completed' || request.stage === 'filing' ? t('musicFiling') : t('titleAwaitingRelease')}
    </span>
  )
}

function AlbumTracks({
  state,
  onRetry,
  ...list
}: { state: AlbumTracksState; onRetry: () => void } & Parameters<typeof TrackList>[0]) {
  const { t } = useTranslation()
  if (state === 'loading' && list.tracks.length === 0) {
    return (
      <section aria-label={t('trackList')} aria-busy="true" className="space-y-2 px-4 pb-10 sm:px-[56px]">
        {Array.from({ length: 6 }, (_, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: placeholder rows have no identity
          <Skeleton key={index} className="h-10 w-full rounded-lg bg-glass" />
        ))}
      </section>
    )
  }
  if (state === 'failed') {
    return (
      <>
        <div role="alert" className="flex items-center gap-3 px-4 pb-4 text-[14px] text-ink-2 sm:px-[56px]">
          {t('musicTracksUnavailable')}
          <button
            type="button"
            onClick={onRetry}
            className="rounded-full border border-line px-3 py-1 font-semibold text-[13px] text-ink hover:bg-glass"
          >
            {t('tryAgain')}
          </button>
        </div>
        {list.tracks.length > 0 ? <TrackList {...list} /> : null}
      </>
    )
  }
  return <TrackList {...list} />
}

function TrackList({
  album,
  listed,
  tracks,
  favoriteKeys,
}: {
  album: MusicAlbumDetails
  listed: Array<{ disc: number; track: MusicAlbumDetails['media'][number]['tracks'][number]; discs: number }>
  tracks: LibraryTrack[]
  favoriteKeys: string[]
}) {
  const { t } = useTranslation()
  const player = useMusicPlayer()
  const favorites = useFavoriteSongs(favoriteKeys)
  const byPlace = new Map(tracks.map((track) => [`${track.discNumber}:${track.trackNumber}`, track]))
  const placed = new Set<string>()
  const rows = listed.map(({ disc, track }) => {
    const file = byPlace.get(`${disc}:${track.position}`) ?? null
    if (file) placed.add(file.id)
    return {
      key: `${disc}:${track.position}`,
      number: track.position,
      title: track.title,
      songKey: track.songKey,
      durationMs: track.lengthMs ?? file?.durationMs ?? null,
      file,
      favorite: favoriteTrackInput(album, {
        discNumber: disc,
        trackNumber: track.position,
        title: track.title,
        songKey: track.songKey,
        durationMs: track.lengthMs,
        isrcs: track.isrcs,
      }),
    }
  })
  for (const file of tracks) {
    if (placed.has(file.id)) continue
    rows.push({
      key: file.id,
      number: file.trackNumber ?? 0,
      title: file.title,
      songKey: null,
      durationMs: file.durationMs,
      file,
      favorite: favoriteTrackInput(album, {
        discNumber: file.discNumber,
        trackNumber: file.trackNumber ?? 0,
        title: file.title,
        songKey: file.songKey,
        durationMs: file.durationMs,
      }),
    })
  }
  const queue = rows.flatMap((row) => (row.file ? [row.file] : []))
  if (rows.length === 0) return <EmptyList>{t('musicNoTracks')}</EmptyList>

  return (
    <section aria-label={t('trackList')} className="px-1 pb-10 sm:px-[44px]">
      <TrackTableHead />
      {rows.map((row) => {
        const current = Boolean(row.file && player.current?.id === row.file.id)
        const file = row.file
        return (
          <TrackRow
            key={row.key}
            number={row.number || null}
            title={row.title}
            to={songPath(row.songKey ?? row.file?.songKey)}
            quality={
              file ? (
                formatLabel(file.format)
              ) : row.songKey ? (
                <GetSongButton mediaKey={row.songKey} title={row.title} />
              ) : null
            }
            durationMs={row.durationMs}
            current={current}
            playing={current && player.playing}
            onPlay={file ? () => player.play(queue, queue.indexOf(file)) : undefined}
            liked={row.favorite ? favorites.has(row.favorite.mediaKey) : false}
            likePending={Boolean(row.favorite) && favorites.pendingMediaKey === row.favorite?.mediaKey}
            onLike={row.favorite ? () => favorites.toggle(row.favorite as MusicFavoriteTrackInput) : undefined}
          />
        )
      })}
    </section>
  )
}

function GetSongButton({ mediaKey, title }: { mediaKey: string; title: string }) {
  const { t } = useTranslation()
  const { requestItem, pending } = useRequestComposer()
  return (
    <button
      type="button"
      disabled={pending}
      aria-label={t('musicGetSong', { title })}
      onClick={() => requestItem({ mediaKey, kind: 'music', title })}
      className="rounded-full border border-line px-2.5 py-0.5 font-semibold text-[12px] text-ink-2 hover:bg-glass hover:text-ink disabled:opacity-70"
    >
      {t('titleGet')}
    </button>
  )
}

function MoreByArtist({
  artistKey,
  artist,
  albums,
  heldAlbums,
  requests,
}: {
  artistKey: string
  artist: string
  albums: NonNullable<MusicAlbumDetails['relatedAlbums']>
  heldAlbums: MusicPageState['artistAlbums']
  requests: MusicPageState['albumRequests']
}) {
  const { t } = useTranslation()
  const held = new Set(heldAlbums.map((album) => album.mediaKey))
  const requested = new Set(requests.map((request) => request.mediaKey))
  const others = [...albums].sort((a, b) => Number(held.has(b.mediaKey)) - Number(held.has(a.mediaKey))).slice(0, 12)
  if (others.length === 0) return null
  return (
    <section aria-label={t('musicMoreBy', { artist })} className="pb-14">
      <div className="flex items-baseline justify-between px-4 pb-4 sm:px-[56px]">
        <h2 className="font-bold text-[20px] text-ink">{t('musicMoreBy', { artist })}</h2>
        <Link to={artistPath(artistKey)} className="font-semibold text-[14px] text-ink-2 hover:text-ink">
          {t('musicAllAlbums')}
        </Link>
      </div>
      <div className="px-4 sm:px-[56px]">
        <ScrollRow className="gap-[18px] pb-2">
          {others.map((album) => (
            <AlbumCard
              key={album.mediaKey}
              to={albumPath(album.mediaKey)}
              title={album.title}
              subtitle={[album.releaseYear, held.has(album.mediaKey) ? t('musicInLibrary') : null]
                .filter(Boolean)
                .join(' · ')}
              coverUrl={album.coverArt.frontThumbnailUrl}
              fallbackCoverUrl={album.fallbackImageUrl}
              saveKey={album.mediaKey}
              holding={held.has(album.mediaKey) ? 'held' : requested.has(album.mediaKey) ? 'requested' : null}
              className="w-[150px] flex-none snap-start sm:w-[180px]"
            />
          ))}
        </ScrollRow>
      </div>
    </section>
  )
}

export function MusicArtistPage({ artistKey: key }: { artistKey: string }) {
  const { t, i18n } = useTranslation()
  const details = useMusicArtist(key)
  const artist = details.data ?? null
  const state = useMusicPageState(artist?.mediaKey ?? null, key).data ?? null
  const moving = useCanonicalMusicAddress(key, artist?.mediaKey ?? null, artist ? artistPath(artist.mediaKey) : null)
  useMarkFollowSeen(state?.follow)
  const playAlbum = usePlayAlbum()
  const mine = state?.artistAlbums ?? []
  const entries = discographyEntries(
    artist?.albums ?? [],
    artist?.essentialAlbums ?? [],
    mine,
    state?.albumRequests ?? [],
    t,
  )
  const albumEntries = entries.filter((entry) => entry.kind === 'album')
  const { requestItem } = useRequestComposer()
  const [requesting, setRequesting] = useState(false)
  const [choosing, setChoosing] = useState<DiscographyEntry | null>(null)
  const { isAdmin } = useAuth()
  const missing = albumEntries.filter((entry) => !entry.held && !entry.request).length

  if (details.isPending || moving) return <AlbumSkeleton />
  if (!artist) {
    return (
      <>
        <TopBar />
        <div className="pt-[calc(4rem+var(--safe-top))]">
          <EmptyList>{mediaFailureMessage(details.error, t) ?? t('mediaNotFound')}</EmptyList>
        </div>
      </>
    )
  }
  const facts = [
    artist.type ? t(`musicArtistType.${artist.type}`, { defaultValue: artist.type }) : null,
    artist.country,
    artist.beginYear ? `${artist.beginYear}–${artist.endYear ?? ''}` : null,
    artist.genres.slice(0, 3).join(' / ') || null,
    artist.listens?.listenerCount
      ? t('musicArtistListeners', {
          count: artist.listens.listenerCount,
          formatted: new Intl.NumberFormat(i18n.language).format(artist.listens.listenerCount),
        })
      : null,
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <div className="relative">
      <TopBar />
      <div
        className={cn(
          'relative isolate grid grid-cols-1 items-end gap-6 px-4 pt-[calc(5rem+var(--safe-top))] pb-8 sm:grid-cols-[220px_1fr] sm:gap-10 sm:px-[56px] sm:pt-[calc(100px+var(--safe-top))] sm:pb-10',
          artist.backgroundUrl && 'pt-[200px] sm:pt-[min(34vh,320px)]',
        )}
      >
        <ArtistBackdrop backgroundUrl={artist.backgroundUrl} photoUrl={artist.photoUrl} />
        <div className="mx-auto w-[180px] sm:mx-0 sm:w-[220px]">
          <ArtistCard to={null} name="" subtitle="" coverUrl={artist.photoUrl} />
        </div>
        <div className="min-w-0">
          <small className="font-semibold text-[13px] text-ink-2">{t('musicArtist')}</small>
          <h1 className="mt-2 font-bold text-[34px] text-ink leading-none tracking-[-0.02em] sm:text-[56px]">
            {artist.name}
          </h1>
          {artist.disambiguation ? <div className="mt-3 text-[15px] text-ink-2">{artist.disambiguation}</div> : null}
          <div className="mt-1.5 text-[14px] text-ink-2 tabular-nums">{facts}</div>
          <ArtistLinks label={t('musicMembers')} artists={artist.members ?? []} />
          <ArtistLinks label={t('musicMemberOf')} artists={artist.groups ?? []} />
          {artist.biography ? (
            <TextExcerpt
              text={artist.biography.summary}
              title={artist.name}
              label={t('textExcerptLabel')}
              source={{ label: t('musicArtistBioWikipedia'), url: artist.biography.url }}
              className="mt-4"
              textClassName="text-[14px] leading-[1.55]"
            />
          ) : null}
          <div className="mt-6 flex flex-wrap gap-3">
            {mine.length > 0 ? (
              <button
                type="button"
                onClick={() => void playAlbum(mine[0].mediaKey)}
                className={cn(primaryClassName, brandClassName)}
              >
                <Play className="size-5 shrink-0 fill-current" aria-hidden="true" />
                {t('musicPlay')}
              </button>
            ) : null}
            {missing > 0 ? (
              <button
                type="button"
                onClick={() => setRequesting(true)}
                className={cn(primaryClassName, mine.length > 0 ? quietClassName : brandClassName)}
              >
                <Download className="size-5 shrink-0" strokeWidth={2} aria-hidden="true" />
                {t('titleGet')}
              </button>
            ) : null}
            <FollowControl
              subject="artist"
              subjectKey={key}
              name={artist.name}
              follow={state ? state.follow : undefined}
              look="pill"
            />
          </div>
        </div>
      </div>
      <ArtistTopSongs songs={artist.topTracks ?? []} held={state?.tracks ?? []} />
      <ArtistDiscography
        entries={entries}
        onPlay={(mediaKey) => void playAlbum(mediaKey)}
        onRequest={(entry) => requestItem({ mediaKey: entry.mediaKey, kind: 'music', title: entry.title })}
        tracks={state?.tracks ?? []}
        onChooseRelease={isAdmin ? setChoosing : undefined}
      />
      {artist.similarArtists?.length ? (
        <ArtistRow title={t('musicSimilarArtists')}>
          {artist.similarArtists.map((similar) => (
            <ArtistCard
              key={similar.deezerId}
              to={similar.id ? artistPath(airMetaKey('artist', similar.id)) : null}
              name={similar.name}
              subtitle=""
              coverUrl={similar.thumbnailUrl ?? similar.imageUrl}
              className="w-[120px] flex-none snap-start sm:w-[150px]"
            />
          ))}
        </ArtistRow>
      ) : null}
      {choosing ? (
        <AlbumReleaseDialog
          albumKey={choosing.mediaKey}
          requestId={choosing.request?.status === 'approved' ? choosing.request.id : undefined}
          onClose={() => setChoosing(null)}
        />
      ) : null}
      <ArtistRequestDialog
        open={requesting}
        artist={{ mediaKey: key, name: artist.name, photoUrl: artist.photoUrl }}
        following={state?.follow?.mode ?? null}
        entries={albumEntries}
        onClose={() => setRequesting(false)}
      />
    </div>
  )
}

function discographyEntries(
  albums: MusicArtistDetails['albums'],
  essentials: NonNullable<MusicArtistDetails['essentialAlbums']>,
  held: MusicPageState['artistAlbums'],
  requests: MusicPageState['albumRequests'],
  t: (key: string) => string,
): DiscographyEntry[] {
  const holding = new Map(held.map((album) => [album.mediaKey, album]))
  const requested = new Map(requests.map((request) => [request.mediaKey, request]))
  const listed = new Set(albums.map((album) => album.mediaKey))
  const entries: DiscographyEntry[] = [
    ...albums.map((album) => ({
      mediaKey: album.mediaKey,
      title: album.title,
      year: album.releaseYear,
      kind: artistReleaseKind(album),
      label: releaseLabel(album, t),
      coverUrl: holding.get(album.mediaKey)?.coverUrl ?? album.coverArt.frontThumbnailUrl,
      fallbackCoverUrl: album.fallbackImageUrl ?? null,
      held: holding.has(album.mediaKey),
      heldTracks: holding.get(album.mediaKey)?.trackCount ?? 0,
      listedTracks: holding.get(album.mediaKey)?.listedTrackCount ?? 0,
      request: requested.get(album.mediaKey) ?? null,
    })),
    ...held
      .filter((album) => !listed.has(album.mediaKey))
      .map((album) => ({
        mediaKey: album.mediaKey,
        title: album.title,
        year: album.releaseYear,
        kind: 'album' as const,
        label: null,
        coverUrl: album.coverUrl,
        fallbackCoverUrl: null,
        held: true,
        heldTracks: album.trackCount,
        listedTracks: album.listedTrackCount,
        request: null,
      })),
  ]
  const rank = new Map(essentials.map((album, index) => [album.mediaKey, index]))
  const rankOf = (entry: DiscographyEntry) => rank.get(entry.mediaKey) ?? rank.size
  return entries.sort((a, b) => rankOf(a) - rankOf(b) || (b.year ?? '').localeCompare(a.year ?? ''))
}

function releaseLabel(album: MusicArtistDetails['albums'][number], t: (key: string) => string): string | null {
  const kind = artistReleaseKind(album)
  if (kind === 'appears-on') return album.artist
  if (kind !== 'single-ep') return null
  return album.primaryType?.toLowerCase() === 'ep' ? 'EP' : t('musicTypeSingle')
}

function ArtistLinks({ label, artists }: { label: string; artists: MusicArtistLink[] }) {
  if (artists.length === 0) return null
  return (
    <p className="mt-2 text-[14px] text-ink-2">
      <span className="text-ink-3">{label} </span>
      {artists.map((artist, index) => (
        <span key={artist.id}>
          {index > 0 ? ', ' : null}
          <Link to={artistPath(artist.mediaKey)} className="font-semibold text-ink hover:underline">
            {artist.name}
          </Link>
        </span>
      ))}
    </p>
  )
}

function ArtistBackdrop({ backgroundUrl, photoUrl }: { backgroundUrl: string | null; photoUrl: string | null }) {
  return (
    <>
      {backgroundUrl ? (
        <img
          src={backgroundUrl}
          alt=""
          aria-hidden="true"
          className="absolute inset-0 -z-10 size-full object-cover object-[center_22%] opacity-80 [mask-image:linear-gradient(black_45%,transparent)]"
          onError={(event) => {
            event.currentTarget.style.display = 'none'
          }}
        />
      ) : photoUrl ? (
        <div
          aria-hidden="true"
          className="absolute inset-0 -z-10 bg-center bg-cover opacity-45 blur-[60px] saturate-[1.4] [mask-image:linear-gradient(black_30%,transparent)]"
          style={{ backgroundImage: `url(${photoUrl})` }}
        />
      ) : null}
      <div
        aria-hidden="true"
        className="absolute inset-0 -z-10 bg-[linear-gradient(0deg,var(--ground),color-mix(in_srgb,var(--ground)_20%,transparent)_70%,transparent)]"
      />
    </>
  )
}

function ArtistRow({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="pb-12">
      <h2 className="px-4 pt-2 pb-4 font-bold text-[20px] text-ink sm:px-[56px]">{title}</h2>
      <div className="px-4 sm:px-[56px]">
        <ScrollRow className="gap-[18px] pb-2">{children}</ScrollRow>
      </div>
    </section>
  )
}

export function AlbumSkeleton() {
  const { t } = useTranslation()
  const preview = routeMusicPreview(useLocation().state)
  return (
    <div className="relative">
      <TopBar />
      <div className="grid grid-cols-1 items-end gap-6 px-4 pt-[calc(5rem+var(--safe-top))] pb-6 sm:grid-cols-[220px_1fr] sm:gap-10 sm:px-[56px] sm:pt-[calc(100px+var(--safe-top))] lg:grid-cols-[280px_1fr]">
        {preview ? (
          <AlbumCover
            url={preview.coverUrl}
            className={cn(
              'mx-auto size-[220px] shadow-[0_24px_60px_color-mix(in_srgb,var(--shadow)_55%,transparent)] sm:mx-0 lg:size-[280px]',
              preview.round ? 'rounded-full' : 'rounded-xl',
            )}
          />
        ) : (
          <Skeleton className="mx-auto size-[220px] rounded-xl bg-glass sm:mx-0 lg:size-[280px]" />
        )}
        <div className="min-w-0 space-y-3" role="status" aria-label={t('loading')}>
          {preview ? (
            <>
              <h1 className="font-bold text-[34px] text-ink leading-none tracking-[-0.02em] sm:text-[52px]">
                {preview.title}
              </h1>
              {preview.subtitle ? <div className="font-semibold text-[17px] text-ink">{preview.subtitle}</div> : null}
            </>
          ) : (
            <>
              <Skeleton className="h-4 w-16 bg-glass" />
              <Skeleton className="h-12 w-2/3 bg-glass" />
              <Skeleton className="h-5 w-40 bg-glass" />
            </>
          )}
          <Skeleton className="mt-6 h-[52px] w-56 rounded-xl bg-glass" />
        </div>
      </div>
    </div>
  )
}

function albumTypeLabel(album: MusicAlbumDetails, t: (key: string) => string): string {
  const type = album.primaryType?.toLowerCase()
  if (type === 'ep') return 'EP'
  if (type === 'single') return t('musicTypeSingle')
  return t('musicTypeAlbum')
}
