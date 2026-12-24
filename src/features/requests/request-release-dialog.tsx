import { getMediaKeyLibraryKind, musicRequestTarget, parseTmdbMediaKey } from '@shared/media-key'
import { seasonSearchToken } from '@shared/release-season'
import type { MediaKind } from '@shared/types/common'
import type { BookFormat } from '@shared/types/library'
import type { RequestSummary } from '@shared/types/requests'
import { useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { getTmdbLanguage } from '@/app/i18n'
import { useMediaDetails } from '@/shared/lib/hooks/use-media-queries'
import { useMusicRecording } from '@/shared/lib/hooks/use-music-queries'
import { useBookDetails, useMusicAlbumPage } from '@/shared/lib/hooks/use-resource-queries'
import {
  getBookReleaseSearchContext,
  getMediaReleaseSearchContext,
  getMusicReleaseSearchContext,
  getSongReleaseSearchContext,
  songReleaseSubject,
} from '@/shared/lib/release-search-context'
import type { ReleaseSearchMedia } from '@/shared/ui/release-search-dialog'
import { type ReleaseSearchPreview, ReleaseSearchRunDialog } from '@/shared/ui/release-search-run-dialog'

type Requested = Pick<RequestSummary, 'mediaKey' | 'bookFormat'>

type RequestReleaseTarget =
  | { kind: 'video'; mediaKind: MediaKind; tmdbId: number }
  | { kind: 'book'; bookFormat: Extract<BookFormat, 'ebook' | 'audiobook'> }
  | { kind: 'album' }
  | { kind: 'song' }

function requestReleaseTarget(request: Requested): RequestReleaseTarget | null {
  const tmdb = parseTmdbMediaKey(request.mediaKey)
  if (tmdb) return { kind: 'video', mediaKind: tmdb.kind, tmdbId: tmdb.tmdbId }
  if (getMediaKeyLibraryKind(request.mediaKey) === 'book') {
    return { kind: 'book', bookFormat: request.bookFormat === 'audiobook' ? 'audiobook' : 'ebook' }
  }
  const music = musicRequestTarget(request.mediaKey)
  if (music === 'album' || music === 'song') return { kind: music }
  return null
}

export function canSearchRequestReleases(request: Requested): boolean {
  return requestReleaseTarget(request) !== null
}

export function RequestReleaseDialog({ request, onClose }: { request: RequestSummary; onClose: () => void }) {
  const { t } = useTranslation()
  const { context, failed } = useRequestReleaseSearchContext(request)
  const preview = useMemo(() => requestReleasePreview(request), [request])
  const close = useRef(onClose)
  close.current = onClose

  useEffect(() => {
    if (!failed) return
    toast.error(t('releaseSearchDetailsFailed'))
    close.current()
  }, [failed, t])

  return <ReleaseSearchRunDialog context={context} preview={preview} requestId={request.id} onClose={onClose} />
}

function useRequestReleaseSearchContext(request: RequestSummary) {
  const { i18n } = useTranslation()
  const language = getTmdbLanguage(i18n.language)
  const target = requestReleaseTarget(request)
  const video = useMediaDetails(
    target?.kind === 'video' ? target.mediaKind : 'movie',
    target?.kind === 'video' ? target.tmdbId : 0,
    language,
  )
  const book = useBookDetails(request.mediaKey, { enabled: target?.kind === 'book' })
  const album = useMusicAlbumPage(target?.kind === 'album' ? request.mediaKey : '')
  const song = useMusicRecording(request.mediaKey, { enabled: target?.kind === 'song' })
  const { seasonNumber, mediaKey } = request
  const failed =
    target?.kind === 'video'
      ? video.isError
      : target?.kind === 'book'
        ? book.isError
        : target?.kind === 'album'
          ? Boolean(album.error)
          : target?.kind === 'song'
            ? song.isError
            : false

  const context = useMemo(() => {
    if (target?.kind === 'video') {
      return video.data ? getMediaReleaseSearchContext(video.data, seasonNumber ?? undefined) : null
    }
    if (target?.kind === 'book') {
      return book.data ? getBookReleaseSearchContext(book.data, target.bookFormat, mediaKey) : null
    }
    if (target?.kind === 'album') {
      return album.album ? getMusicReleaseSearchContext(album.album, mediaKey) : null
    }
    if (target?.kind === 'song') {
      return song.data ? getSongReleaseSearchContext(songReleaseSubject(song.data)) : null
    }
    return null
  }, [target, video.data, book.data, album.album, song.data, seasonNumber, mediaKey])

  return { context, failed }
}

function requestReleasePreview(request: RequestSummary): ReleaseSearchPreview {
  const media: ReleaseSearchMedia = {
    id: 0,
    kind: request.kind === 'tv' ? 'tv' : 'movie',
    title: request.title,
    originalTitle: request.title,
    overview: '',
    posterUrl: request.imageUrl,
    backdropUrl: null,
    releaseYear: request.year,
    rating: null,
    genres: [],
  }
  const displayQuery = [request.title, request.seasonNumber === null ? null : seasonSearchToken(request.seasonNumber)]
    .filter(Boolean)
    .join(' ')

  return {
    media,
    displayQuery,
    fulfilmentTarget: { kind: request.kind, seasonNumber: request.seasonNumber, bookFormat: request.bookFormat },
  }
}
