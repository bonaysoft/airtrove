import { airMetaKey, editionKey, isAirMetaId, isMusicBrainzId } from '@shared/media-key'
import { parseMusicSourceRef } from '@shared/music-source'
import type { MusicIdSource, MusicIdType } from '@shared/types/metadata'
import { isRequestMetadataProblem } from '@shared/types/requests'
import type { MusicSourceItem } from '@shared/types/views'
import { ExternalLink, RefreshCw } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Navigate, useLocation, useParams } from 'react-router'
import { albumPath, artistPath, songPath } from '@/features/music/music-format'
import { mediaFailureMessage } from '@/features/requests/request-status'
import { EmptyList } from '@/features/title/films-chrome'
import { AlbumSkeleton, MusicAlbumPage, MusicArtistPage } from '@/routes/music-album'
import { MusicSongPage } from '@/routes/music-song'
import { primaryClassName, quietClassName, TopBar } from '@/routes/title-page'
import { ApiError } from '@/shared/api'
import { useMusicSourceItem } from '@/shared/lib/hooks/use-music-queries'
import { useMusicAlbumDetails } from '@/shared/lib/hooks/use-resource-queries'
import { cn } from '@/shared/lib/utils'

type MusicPageKind = 'albums' | 'songs' | 'artists'

const SOURCE_TYPES: Record<MusicPageKind, MusicIdType> = { albums: 'album', songs: 'track', artists: 'artist' }
const SOURCE_NAMES: Record<MusicIdSource, string> = { deezer: 'Deezer', spotify: 'Spotify', applemusic: 'Apple Music' }

function legacyPath(kind: MusicPageKind, id: string): string | null {
  return isMusicBrainzId(id) ? `/music/${kind}/mb-${id.toLowerCase()}` : null
}

export function MusicAlbumAddress() {
  const { id = '' } = useParams()
  const { search, state } = useLocation()
  if (isAirMetaId(id)) return <MusicAlbumPage key={id} mediaKey={airMetaKey('album', id)} />
  const legacy = legacyPath('albums', id)
  if (legacy) return <Navigate to={`${legacy}${search}`} replace state={state} />
  return <MusicSourceAddress kind="albums" value={id} />
}

export function MusicSongAddress() {
  const { id = '' } = useParams()
  const { search, state } = useLocation()
  if (isAirMetaId(id)) return <MusicSongPage key={id} mediaKey={airMetaKey('song', id)} />
  const legacy = legacyPath('songs', id)
  if (legacy) return <Navigate to={`${legacy}${search}`} replace state={state} />
  return <MusicSourceAddress kind="songs" value={id} />
}

export function MusicArtistAddress() {
  const { id = '' } = useParams()
  const { search, state } = useLocation()
  if (isAirMetaId(id)) return <MusicArtistPage key={id} artistKey={airMetaKey('artist', id)} />
  const legacy = legacyPath('artists', id)
  if (legacy) return <Navigate to={`${legacy}${search}`} replace state={state} />
  return <MusicSourceAddress kind="artists" value={id} />
}

export function MusicEditionAddress() {
  const { id = '' } = useParams()
  if (!isMusicBrainzId(id)) return <MusicNotFound />
  return <EditionRedirect mediaKey={editionKey(id)} />
}

function EditionRedirect({ mediaKey }: { mediaKey: string }) {
  const { t } = useTranslation()
  const details = useMusicAlbumDetails(mediaKey)
  const album = details.data?.mediaKey === mediaKey ? details.data : null
  if (album) return <Navigate to={albumPath(album.albumId)} replace />
  if (details.isPending || details.isFetching) return <AlbumSkeleton />
  return <MusicNotFound message={mediaFailureMessage(details.error, t) ?? undefined} />
}

function MusicSourceAddress({ kind, value }: { kind: MusicPageKind; value: string }) {
  const ref = parseMusicSourceRef(value)
  if (!ref) return <MusicNotFound />
  return <MusicSourcePage key={value} kind={kind} source={ref.source} id={ref.id} />
}

function matchedPath(kind: MusicPageKind, item: MusicSourceItem): string | null {
  const ids = item.airmeta
  if (kind === 'songs') return songPath(ids?.song)
  if (kind === 'albums') return ids?.album ? albumPath(ids.album) : null
  return ids?.artist ? artistPath(ids.artist) : null
}

function MusicSourcePage({ kind, source, id }: { kind: MusicPageKind; source: MusicIdSource; id: string }) {
  const { t } = useTranslation()
  const item = useMusicSourceItem(source, SOURCE_TYPES[kind], id)
  const { state } = useLocation()
  const target = item.data ? matchedPath(kind, item.data) : null
  if (target) return <Navigate to={target} replace state={state} />
  if (item.isPending) return <AlbumSkeleton />
  if (item.error instanceof ApiError) {
    if (isRequestMetadataProblem(item.error.problemType)) {
      return <MusicNotFound message={mediaFailureMessage(item.error, t) ?? undefined} />
    }
    if (item.error.status === 404) return <MusicNotFound />
  }
  if (!item.data) {
    return (
      <>
        <TopBar />
        <div className="pt-[calc(4rem+var(--safe-top))]">
          <EmptyList
            action={
              <button
                type="button"
                onClick={() => void item.refetch()}
                disabled={item.isFetching}
                className={cn(primaryClassName, quietClassName, 'disabled:opacity-70')}
              >
                <RefreshCw className="size-5 shrink-0" strokeWidth={1.8} aria-hidden="true" />
                {t('musicSourceRetry')}
              </button>
            }
          >
            {t('musicSourceUnavailable')}
          </EmptyList>
        </div>
      </>
    )
  }
  const label = kind === 'albums' ? t('musicTypeAlbum') : kind === 'songs' ? t('musicSong') : t('musicArtist')
  const name = SOURCE_NAMES[source]
  return (
    <div className="relative">
      <TopBar />
      <section className="px-4 pt-[calc(5rem+var(--safe-top))] pb-14 sm:px-[56px] sm:pt-[calc(100px+var(--safe-top))]">
        <small className="font-semibold text-[13px] text-ink-2">{`${label} · ${name}`}</small>
        <h1 className="mt-2 font-bold text-[34px] text-ink leading-none tracking-[-0.02em] sm:text-[56px]">
          {item.data.title ?? name}
        </h1>
        {kind !== 'artists' && item.data.artist ? (
          <div className="mt-3 font-semibold text-[17px] text-ink">{item.data.artist}</div>
        ) : null}
        <p className="mt-4 max-w-[560px] text-[15px] text-ink-2 leading-[1.55]">{t('musicSourceUnknown')}</p>
        <a
          href={item.data.sourceUrl}
          target="_blank"
          rel="noreferrer"
          className={cn(primaryClassName, quietClassName, 'mt-6 hover:bg-glass')}
        >
          <ExternalLink className="size-5 shrink-0" strokeWidth={1.8} aria-hidden="true" />
          {t('musicSourceOpen', { source: name })}
        </a>
      </section>
    </div>
  )
}

function MusicNotFound({ message }: { message?: string }) {
  const { t } = useTranslation()
  return (
    <>
      <TopBar />
      <div className="pt-[calc(4rem+var(--safe-top))]">
        <EmptyList>{message ?? t('mediaNotFound')}</EmptyList>
      </div>
    </>
  )
}
