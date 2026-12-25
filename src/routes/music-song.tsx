import { musicBrainzId } from '@shared/music-external-ids'
import type { MusicArtistCredit } from '@shared/types/metadata'
import { Disc3, Download, Ellipsis, ExternalLink, Play, Search } from 'lucide-react'
import type { ReactNode } from 'react'
import { Fragment, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate } from 'react-router'
import { useAuth } from '@/app/providers/auth'
import { useMusicPlayer } from '@/app/providers/music-player'
import { AlbumCover } from '@/features/music/music-chrome'
import { albumPath, artistPath, formatClock, songPath } from '@/features/music/music-format'
import { SongReleaseDialog } from '@/features/music/song-release-dialog'
import { RequestRefusal, useRequestComposer } from '@/features/requests/request-composer'
import { mediaFailureMessage } from '@/features/requests/request-status'
import { EmptyList } from '@/features/title/films-chrome'
import { AlbumSkeleton, RequestState } from '@/routes/music-album'
import { ActionSibling, brandClassName, primaryClassName, TopBar } from '@/routes/title-page'
import { useCanonicalMusicAddress, useMusicPageState, useMusicRecording } from '@/shared/lib/hooks/use-music-queries'
import { openExternal } from '@/shared/lib/open-external'
import { songReleaseSubject } from '@/shared/lib/release-search-context'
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

export function MusicSongPage({ mediaKey }: { mediaKey: string }) {
  const { t } = useTranslation()
  const recording = useMusicRecording(mediaKey)
  const song = recording.data ?? null
  const state = useMusicPageState(song?.mediaKey ?? null, mediaKey).data
  const moving = useCanonicalMusicAddress(mediaKey, song?.mediaKey ?? null, songPath(song?.mediaKey))
  const request = state?.request ?? null
  const held = state?.tracks[0] ?? null
  const player = useMusicPlayer()
  const { requestItem, pending, refusalFor } = useRequestComposer()
  const navigate = useNavigate()
  const { isAdmin } = useAuth()
  const [searching, setSearching] = useState(false)

  if (recording.isPending || moving) return <AlbumSkeleton />
  if (!song) {
    return (
      <>
        <TopBar />
        <div className="pt-[calc(4rem+var(--safe-top))]">
          <EmptyList>{mediaFailureMessage(recording.error, t) ?? t('mediaNotFound')}</EmptyList>
        </div>
      </>
    )
  }
  const recordingId = musicBrainzId(song.externalIds, 'recording')
  const album = song.album
  const coverUrl = album ? (album.coverArt.frontUrl ?? album.coverArt.frontThumbnailUrl) : null
  const durationMs = song.durationMs ?? held?.durationMs ?? null

  let primary: ReactNode
  if (held) {
    primary = (
      <button type="button" onClick={() => player.play([held])} className={cn(primaryClassName, brandClassName)}>
        <Play className="size-5 shrink-0 fill-current" aria-hidden="true" />
        {t('musicPlay')}
      </button>
    )
  } else if (request) {
    primary = <RequestState request={request} arrivingHint={t('musicSongArriving')} />
  } else {
    primary = (
      <button
        type="button"
        disabled={pending}
        onClick={() => requestItem({ mediaKey, kind: 'music', title: song.title }, { inline: true })}
        className={cn(primaryClassName, brandClassName, 'disabled:opacity-70')}
      >
        <Download className="size-5 shrink-0" strokeWidth={2} aria-hidden="true" />
        {t('titleGet')}
      </button>
    )
  }

  return (
    <div className="relative">
      <TopBar />
      <div className="relative isolate grid grid-cols-1 items-end gap-6 px-4 pt-[calc(5rem+var(--safe-top))] pb-10 sm:grid-cols-[220px_1fr] sm:gap-10 sm:px-[56px] sm:pt-[calc(100px+var(--safe-top))] lg:grid-cols-[280px_1fr]">
        {coverUrl ? (
          <div
            aria-hidden="true"
            className="absolute inset-0 -z-10 bg-center bg-cover opacity-35 blur-[60px] saturate-[1.3] [mask-image:linear-gradient(black_30%,transparent)]"
            style={{ backgroundImage: `url(${album?.coverArt.frontThumbnailUrl ?? coverUrl})` }}
          />
        ) : null}
        <div
          aria-hidden="true"
          className="absolute inset-0 -z-10 bg-[linear-gradient(0deg,var(--ground),color-mix(in_srgb,var(--ground)_20%,transparent))]"
        />
        {album ? (
          <Link to={albumPath(album.mediaKey)} aria-label={album.title} className="mx-auto sm:mx-0">
            <AlbumCover
              url={coverUrl}
              className="size-[220px] rounded-xl shadow-[0_24px_60px_color-mix(in_srgb,var(--shadow)_55%,transparent)] lg:size-[280px]"
            />
          </Link>
        ) : (
          <AlbumCover url={null} className="mx-auto size-[220px] rounded-xl sm:mx-0 lg:size-[280px]" />
        )}
        <div className="min-w-0">
          <small className="font-semibold text-[13px] text-ink-2">{t('musicSong')}</small>
          <h1 className="mt-2 font-bold text-[34px] text-ink leading-none tracking-[-0.02em] sm:text-[56px]">
            {song.title}
          </h1>
          <div className="mt-3 font-semibold text-[17px] text-ink">
            {song.artists.length > 0 ? <Credits artists={song.artists} /> : t('unknown')}
          </div>
          <div className="mt-1.5 text-[14px] text-ink-2 tabular-nums">
            {album ? (
              <Link to={albumPath(album.mediaKey)} className="hover:text-ink hover:underline">
                {t('musicSongOnAlbum', { album: album.title })}
              </Link>
            ) : null}
            {[album?.releaseYear, durationMs ? formatClock(durationMs / 1000) : null].filter(Boolean).map((part) => (
              <span key={part}>{` · ${part}`}</span>
            ))}
          </div>
          <div className="mt-6 flex items-start gap-3">
            {primary}
            {album || recordingId || isAdmin ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <ActionSibling label={t('more')}>
                      <Ellipsis className="size-[22px]" strokeWidth={1.8} aria-hidden="true" />
                    </ActionSibling>
                  }
                />
                <DropdownMenuContent align="end" sideOffset={8} className="w-60 rounded-xl p-1.5">
                  {album ? (
                    <DropdownMenuItem
                      className="gap-2.5 rounded-lg px-2.5 py-2 text-[14px]"
                      onClick={() => navigate(albumPath(album.mediaKey))}
                    >
                      <Disc3 strokeWidth={1.8} />
                      {t('musicGoToAlbum')}
                    </DropdownMenuItem>
                  ) : null}
                  {recordingId ? (
                    <DropdownMenuItem
                      className="gap-2.5 rounded-lg px-2.5 py-2 text-[14px]"
                      onClick={() => openExternal(`https://musicbrainz.org/recording/${recordingId}`)}
                    >
                      <ExternalLink strokeWidth={1.8} />
                      {t('musicOpenMusicBrainz')}
                    </DropdownMenuItem>
                  ) : null}
                  {isAdmin ? (
                    <>
                      {album || recordingId ? <DropdownMenuSeparator /> : null}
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
            ) : null}
          </div>
          <RequestRefusal message={refusalFor({ mediaKey })} className="mt-3" />
        </div>
      </div>
      {searching ? (
        <SongReleaseDialog
          song={songReleaseSubject(song)}
          requestId={request?.status === 'approved' ? request.id : undefined}
          onClose={() => setSearching(false)}
        />
      ) : null}
    </div>
  )
}

function Credits({ artists }: { artists: MusicArtistCredit[] }) {
  return artists.map((artist, index) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: an artist credit is fixed and may name one artist twice
    <Fragment key={`${artist.id ?? artist.name}:${index}`}>
      {artist.id ? (
        <Link to={artistPath(artist.id)} className="hover:underline">
          {artist.name}
        </Link>
      ) : (
        artist.name
      )}
      {artist.joinPhrase}
    </Fragment>
  ))
}
