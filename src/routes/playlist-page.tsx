import type { RequestStage } from '@shared/types/requests'
import type {
  MusicAvailabilityReason,
  MusicLibraryTrack,
  PlaylistDetails,
  PlaylistEntry,
  PlaylistTrackEntry,
} from '@shared/types/shelf'
import type { MusicCollectionDetails } from '@shared/types/views'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Download,
  Ellipsis,
  GripVertical,
  LoaderCircle,
  Play,
  RadioTower,
  Shuffle,
  Star,
  Trash2,
  X,
} from 'lucide-react'
import { type KeyboardEvent, type PointerEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { PlaylistCountLine, PlaylistThumb } from '@/components/collections/playlist-dialogs'
import { albumPath, songPath } from '@/components/music/music-format'
import { useRequestComposer } from '@/components/requests/request-composer'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { useMusicPlayer } from '@/contexts/music-player'
import { findMusicPlatformUiModule } from '@/features/music-platforms/registry'
import {
  useDeletePlaylist,
  useMovePlaylistEntry,
  usePlaylist,
  useRemovePlaylistEntry,
} from '@/hooks/use-collection-queries'
import { useLibraryTracksOf } from '@/hooks/use-music-queries'
import { ApiError, disablePlaylistRequests, enablePlaylistRequests, getMusicCollection } from '@/lib/api'
import { startLocalDownload } from '@/lib/local-download'
import { queueItems, startQueue } from '@/lib/play-queue'
import { queryKeys } from '@/lib/query-keys'
import { cn } from '@/lib/utils'
import { brandClassName, primaryClassName, TopBar } from '@/routes/title-page'

type Translate = (key: string, options?: Record<string, unknown>) => string

function videoEntry(entry: PlaylistEntry) {
  return entry.kind === 'movie' || entry.kind === 'episode' ? entry : null
}

function trackEntry(entry: PlaylistEntry): entry is PlaylistTrackEntry {
  return entry.kind === 'track'
}

function entryLabel(entry: PlaylistEntry, t: Translate): string {
  const video = videoEntry(entry)
  if (!video) return entry.title
  if (video.kind !== 'episode') return video.title
  return `${video.title} · ${t('playlistEpisode', {
    season: video.seasonNumber,
    episode: video.episodeNumber,
    title: video.episodeTitle ?? '',
  })}`
}

function formatDuration(seconds: number, t: Translate): string {
  const minutes = Math.max(1, Math.round(seconds / 60))
  if (minutes >= 600) return t('runtimeHours', { hours: Math.round(minutes / 60) })
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  if (hours && rest) return t('runtimeHoursMinutes', { hours, minutes: rest })
  return hours ? t('runtimeHours', { hours }) : t('runtimeMinutes', { minutes })
}

function formatClock(seconds: number | null): string {
  if (seconds === null) return '--:--'
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function entryHref(entry: PlaylistEntry): string | null {
  if (entry.kind === 'movie') return `/movies/${entry.tmdbId}`
  if (entry.kind === 'episode')
    return `/series/${entry.tmdbId}${entry.seasonNumber !== null ? `?s=${entry.seasonNumber}` : ''}`
  if (entry.kind === 'track') return songPath(entry.mediaKey)
  return null
}

export function PlaylistPage() {
  const { id = '' } = useParams()
  const { t } = useTranslation()
  const playlist = usePlaylist(id)

  if (playlist.isPending) {
    return (
      <div className="relative px-4 pt-24 sm:px-[56px]">
        <TopBar />
        <Skeleton className="aspect-video w-full max-w-[360px] rounded-[14px] bg-glass" />
        <Skeleton className="mt-6 h-10 w-64 bg-glass" />
      </div>
    )
  }
  if (!playlist.data) {
    return (
      <div className="relative grid min-h-[60vh] place-items-center px-4 text-ink-2">
        <TopBar />
        {playlist.error instanceof ApiError && playlist.error.status === 404
          ? t('playlistNotFound')
          : t('playlistFailed')}
      </div>
    )
  }
  return <PlaylistView playlist={playlist.data} />
}

function PlaylistView({ playlist }: { playlist: PlaylistDetails }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [deleting, setDeleting] = useState(false)
  const remove = useDeletePlaylist()
  const player = useMusicPlayer()
  const music = playlist.media === 'music'

  const sync = useQuery({
    queryKey: queryKeys.music.collection(playlist.id),
    queryFn: () => getMusicCollection(playlist.id),
    enabled: music,
    retry: false,
  })
  const tracks = new Map((sync.data?.tracks ?? []).map((track) => [track.mediaKey, track]))
  const recordingKeys = playlist.entries.flatMap((entry) => (trackEntry(entry) ? [entry.mediaKey] : []))
  const libraryTracks = useLibraryTracksOf(recordingKeys, music)

  function play(shuffle: boolean) {
    if (music) {
      const held = new Map(
        (libraryTracks.data ?? []).flatMap((track) => (track.recordingKey ? [[track.recordingKey, track]] : [])),
      )
      const queue = playlist.entries.flatMap((entry) => {
        const track = trackEntry(entry) ? held.get(entry.mediaKey) : undefined
        return track ? [track] : []
      })
      if (queue.length > 0) player.play(queue, 0, shuffle ? { shuffle: true } : undefined)
      return
    }
    const path = startQueue(
      playlist.id,
      queueItems(playlist.entries, (entry) => entryLabel(entry, t), shuffle),
    )
    if (path) navigate(path)
  }

  const playable = music
    ? (libraryTracks.data ?? []).length > 0
    : playlist.entries.some((entry) => videoEntry(entry) !== null)
  const duration = playlist.durationSeconds ? formatDuration(playlist.durationSeconds, t) : null

  return (
    <div className="relative pb-16">
      <TopBar />
      <header className="grid items-end gap-6 px-4 pt-20 pb-6 sm:grid-cols-[360px_1fr] sm:gap-9 sm:px-[56px] sm:pt-24">
        <PlaylistThumb
          covers={playlist.covers}
          square={music}
          className="w-full max-w-[360px] rounded-[14px] shadow-[0_18px_40px_color-mix(in_srgb,var(--shadow)_50%,transparent)]"
        />
        <div className="min-w-0">
          <small className="font-semibold text-[13px] text-ink-3">
            {t(music ? 'playlistsMusic' : 'playlistLabel')}
          </small>
          <h1 className="mt-1.5 font-bold text-[32px] text-ink leading-tight tracking-[-0.02em] sm:text-[40px]">
            {playlist.name}
          </h1>
          <div className="mt-2 text-[15px] text-ink-2 tabular-nums">
            <PlaylistCountLine playlist={playlist} />
            {duration ? ` · ${t('playlistRuntime', { duration })}` : null}
          </div>
          {sync.data ? <PlaylistSource collection={sync.data} /> : null}
          <div className="mt-[22px] flex items-center gap-3">
            <button
              type="button"
              disabled={!playable}
              onClick={() => play(false)}
              className={cn(primaryClassName, brandClassName, 'disabled:opacity-50')}
            >
              <Play className="size-5 shrink-0 fill-current" aria-hidden="true" />
              {t('playlistPlayAll')}
            </button>
            <button
              type="button"
              disabled={!playable}
              onClick={() => play(true)}
              className="inline-flex h-[52px] items-center gap-[9px] rounded-xl bg-glass-hover px-[22px] font-bold text-[16px] text-ink whitespace-nowrap transition-colors hover:bg-glass disabled:opacity-50 max-sm:flex-1 max-sm:px-3.5 max-sm:justify-center"
            >
              <Shuffle className="size-[18px]" aria-hidden="true" />
              {t('playlistShuffle')}
            </button>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <button
                    type="button"
                    aria-label={t('more')}
                    className="grid size-[52px] shrink-0 place-items-center rounded-xl bg-glass text-ink-2 transition-colors hover:bg-glass-hover hover:text-ink"
                  >
                    <Ellipsis className="size-[22px]" strokeWidth={1.8} aria-hidden="true" />
                  </button>
                }
              />
              <DropdownMenuContent align="end" sideOffset={8} className="w-56 rounded-xl p-1.5">
                <DropdownMenuItem
                  variant="destructive"
                  className="gap-2.5 rounded-lg px-2.5 py-2 text-[14px]"
                  onClick={() => setDeleting(true)}
                >
                  <Trash2 strokeWidth={1.8} />
                  {t('playlistDelete')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      </header>

      {playlist.entries.length === 0 ? (
        <p className="px-4 pt-6 text-[15px] text-ink-2 sm:px-[56px]">{t('playlistEmpty')}</p>
      ) : (
        <PlaylistEntries playlist={playlist} tracks={tracks} />
      )}

      <Dialog open={deleting} onOpenChange={(next) => (remove.isPending ? null : setDeleting(next))}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('playlistDelete')}</DialogTitle>
            <DialogDescription>{t('playlistDeleteConfirm', { name: playlist.name })}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setDeleting(false)}>
              {t('cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={remove.isPending}
              onClick={() =>
                remove.mutate(playlist.id, {
                  onSuccess: () => {
                    toast.success(t('playlistDeleted'))
                    navigate('/playlists', { replace: true })
                  },
                  onError: (error) => toast.error(error.message),
                })
              }
            >
              {remove.isPending ? <LoaderCircle data-icon="inline-start" className="animate-spin" /> : null}
              {t('delete')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function PlaylistSource({ collection }: { collection: MusicCollectionDetails }) {
  const { t, i18n } = useTranslation()
  const queryClient = useQueryClient()
  const switchId = useId()
  const platform = findMusicPlatformUiModule(collection.provider)
  const provider = platform ? t(platform.titleKey) : collection.provider
  const check = useMutation({
    mutationFn: async (enabled: boolean) => {
      if (enabled) await enablePlaylistRequests(collection.id)
      else await disablePlaylistRequests(collection.id)
    },
    onSuccess: async (_item, enabled) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.music.collection(collection.id) })
      toast.success(enabled ? t('playlistRequestsEnabled') : t('playlistRequestsDisabled'))
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : t('playlistRequestsEnableFailed')),
  })

  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-2 text-[13px] text-ink-3">
      <span>{provider}</span>
      {collection.ownerName ? <span>· {collection.ownerName}</span> : null}
      <span>
        · {t('lastSynced')}{' '}
        {collection.lastSyncedAt
          ? new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium' }).format(new Date(collection.lastSyncedAt))
          : t('neverSynced')}
      </span>
      {collection.kind === 'playlist' ? (
        <label
          htmlFor={switchId}
          className="inline-flex cursor-pointer items-center gap-2 rounded-lg bg-glass px-2.5 py-1 text-ink-2"
        >
          <RadioTower className="size-3.5" aria-hidden="true" />
          {t('automaticRequest')}
          <Switch
            id={switchId}
            checked={collection.automaticRequests.enabled}
            disabled={check.isPending}
            onCheckedChange={(enabled) => check.mutate(enabled)}
          />
        </label>
      ) : null}
    </div>
  )
}

interface Drag {
  entryId: string
  from: number
  startY: number
  deltaY: number
  over: number
  middles: number[]
  height: number
}

function PlaylistEntries({ playlist, tracks }: { playlist: PlaylistDetails; tracks: Map<string, MusicLibraryTrack> }) {
  const { t } = useTranslation()
  const move = useMovePlaylistEntry(playlist.id)
  const removeEntry = useRemovePlaylistEntry(playlist.id)
  const rows = useRef(new Map<string, HTMLLIElement>())
  const handles = useRef(new Map<string, HTMLButtonElement>())
  const [drag, setDrag] = useState<Drag | null>(null)
  const [announcement, setAnnouncement] = useState('')
  const [focusAfterMove, setFocusAfterMove] = useState<string | null>(null)

  useEffect(() => {
    if (!focusAfterMove) return
    handles.current.get(focusAfterMove)?.focus()
    setFocusAfterMove(null)
  }, [focusAfterMove])

  function commit(entryId: string, position: number) {
    move.mutate(
      { entryId, position },
      {
        onSuccess: () => setAnnouncement(t('playlistMoved', { position: position + 1 })),
        onError: (error) => toast.error(error.message),
      },
    )
  }

  function startDrag(event: PointerEvent<HTMLButtonElement>, entryId: string, from: number) {
    if (event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    const rects = playlist.entries.map((entry) => rows.current.get(entry.entryId)?.getBoundingClientRect())
    setDrag({
      entryId,
      from,
      startY: event.clientY,
      deltaY: 0,
      over: from,
      middles: rects.map((rect) => (rect ? rect.top + rect.height / 2 : 0)),
      height: rects[from]?.height ?? 0,
    })
  }

  function dragMove(event: PointerEvent<HTMLButtonElement>) {
    if (!drag) return
    const deltaY = event.clientY - drag.startY
    const center = (drag.middles[drag.from] ?? 0) + deltaY
    const over = drag.middles.filter((middle, index) => index !== drag.from && middle < center).length
    setDrag({ ...drag, deltaY, over })
  }

  function endDrag() {
    if (!drag) return
    if (drag.over !== drag.from) commit(drag.entryId, drag.over)
    setDrag(null)
  }

  function keyMove(event: KeyboardEvent<HTMLButtonElement>, entryId: string, index: number) {
    const step = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0
    const position = index + step
    if (!step || position < 0 || position >= playlist.entries.length) return
    event.preventDefault()
    commit(entryId, position)
    setFocusAfterMove(entryId)
  }

  function shift(index: number): number {
    if (!drag || index === drag.from) return 0
    if (drag.from < index && index <= drag.over) return -drag.height
    if (drag.over <= index && index < drag.from) return drag.height
    return 0
  }

  return (
    <section aria-label={playlist.name} className="px-4 sm:px-[56px]">
      <p aria-live="polite" className="sr-only">
        {announcement}
      </p>
      <ol className="flex flex-col">
        {playlist.entries.map((entry, index) => {
          const dragging = drag?.entryId === entry.entryId
          const href = entryHref(entry)
          const label = entryLabel(entry, t)
          const video = videoEntry(entry)
          const track = trackEntry(entry) ? tracks.get(entry.mediaKey) : undefined
          return (
            <li
              key={entry.entryId}
              ref={(node) => {
                if (node) rows.current.set(entry.entryId, node)
                else rows.current.delete(entry.entryId)
              }}
              style={{ transform: `translateY(${dragging ? drag.deltaY : shift(index)}px)` }}
              className={cn(
                'relative grid grid-cols-[28px_22px_56px_1fr_auto] items-center gap-x-3 border-line border-b bg-ground py-3.5 sm:grid-cols-[28px_28px_56px_1fr_auto] sm:gap-x-5',
                dragging
                  ? 'z-10 rounded-lg shadow-[0_12px_28px_color-mix(in_srgb,var(--shadow)_45%,transparent)]'
                  : drag && 'transition-transform duration-200 ease-out-quint',
              )}
            >
              <button
                type="button"
                ref={(node) => {
                  if (node) handles.current.set(entry.entryId, node)
                  else handles.current.delete(entry.entryId)
                }}
                aria-label={t('playlistDragHandle', { title: label })}
                onPointerDown={(event) => startDrag(event, entry.entryId, index)}
                onPointerMove={dragMove}
                onPointerUp={endDrag}
                onPointerCancel={() => setDrag(null)}
                onKeyDown={(event) => keyMove(event, entry.entryId, index)}
                className={cn(
                  'grid size-7 touch-none place-items-center rounded-md text-ink-3 hover:text-ink focus-visible:outline-2 focus-visible:outline-brand',
                  dragging ? 'cursor-grabbing' : 'cursor-grab',
                )}
              >
                <GripVertical className="size-4" aria-hidden="true" />
              </button>
              <span className="text-center font-bold text-[18px] text-ink-3 tabular-nums">{index + 1}</span>
              <EntryLink href={href}>
                <span
                  className={cn(
                    'block overflow-hidden bg-ground-raise',
                    entry.kind === 'track' ? 'aspect-square rounded-[6px]' : 'aspect-[2/3] rounded-[7px]',
                  )}
                >
                  {entry.kind === 'track' ? (
                    entry.coverUrl ? (
                      <img src={entry.coverUrl} alt="" loading="lazy" className="size-full object-cover" />
                    ) : null
                  ) : video?.posterUrl ? (
                    <img src={video.posterUrl} alt="" loading="lazy" className="size-full object-cover" />
                  ) : null}
                </span>
              </EntryLink>
              <div className="min-w-0">
                {entry.kind === 'track' ? (
                  <>
                    <h3 className="truncate font-bold text-[16px] text-ink">
                      {href ? (
                        <Link to={href} className="hover:underline">
                          {entry.title}
                        </Link>
                      ) : (
                        entry.title
                      )}
                    </h3>
                    <p className="mt-0.5 truncate text-[13px] text-ink-3">
                      {entry.artists.join(', ')}
                      {entry.album ? (
                        <>
                          {' · '}
                          {entry.album.mediaKey ? (
                            <Link to={albumPath(entry.album.mediaKey)} className="hover:underline">
                              {entry.album.title}
                            </Link>
                          ) : (
                            entry.album.title
                          )}
                        </>
                      ) : null}
                    </p>
                  </>
                ) : (
                  <>
                    <h3 className="truncate font-bold text-[16px] text-ink">
                      {entry.title}
                      {entry.kind === 'episode' ? (
                        <span className="ml-2 font-medium text-[14px] text-ink-2">
                          {t('playlistEpisode', {
                            season: entry.seasonNumber,
                            episode: entry.episodeNumber,
                            title: entry.episodeTitle ?? '',
                          })}
                        </span>
                      ) : video?.releaseYear ? (
                        <span className="ml-2 font-medium text-[14px] text-ink-3 tabular-nums">
                          {video.releaseYear}
                        </span>
                      ) : null}
                    </h3>
                    {video?.overview ? (
                      <p className="mt-1.5 line-clamp-2 max-w-[72ch] text-[14px] text-ink-2 leading-[1.6] max-sm:hidden">
                        {video.overview}
                      </p>
                    ) : null}
                  </>
                )}
              </div>
              <div className="flex items-center gap-2.5 text-[13px] text-ink-3">
                {entry.kind === 'track' ? (
                  <>
                    {track ? <TrackState track={track} collectionId={playlist.id} /> : null}
                    <span className="tabular-nums">{formatClock(entry.durationSeconds)}</span>
                  </>
                ) : (
                  <>
                    {video?.durationSeconds ? (
                      <span className="tabular-nums max-sm:hidden">{formatClock(video.durationSeconds)}</span>
                    ) : null}
                    {video?.rating ? (
                      <span className="mr-2 inline-flex items-center gap-1 text-ink-2 tabular-nums max-sm:hidden">
                        <Star className="size-[13px] fill-in-flight text-in-flight" aria-hidden="true" />
                        {video.rating.toFixed(1)}
                      </span>
                    ) : null}
                  </>
                )}
                <button
                  type="button"
                  aria-label={t('playlistRemove', { title: label })}
                  disabled={removeEntry.isPending}
                  onClick={() =>
                    removeEntry.mutate(entry.entryId, {
                      onSuccess: () => setAnnouncement(t('playlistRemoved')),
                      onError: (error) => toast.error(error.message),
                    })
                  }
                  className="grid size-[34px] place-items-center rounded-[9px] bg-glass-hover text-ink transition-colors hover:bg-glass disabled:opacity-60"
                >
                  <X className="size-3.5" aria-hidden="true" />
                </button>
              </div>
            </li>
          )
        })}
      </ol>
    </section>
  )
}

function TrackState({ track, collectionId }: { track: MusicLibraryTrack; collectionId: string }) {
  const { t } = useTranslation()
  const { requestItem, pending } = useRequestComposer()
  const queryClient = useQueryClient()
  const [downloading, setDownloading] = useState(false)

  if (track.held) return <Badge variant="secondary">{t('musicTrackHeld')}</Badge>
  if (track.musicbrainz.status !== 'matched') {
    return (
      <span className={track.musicbrainz.status === 'not_found' ? 'text-destructive' : undefined}>
        {track.musicbrainz.status === 'not_found' ? t('musicNotOnMusicBrainz') : t('musicMatchingMusicBrainz')}
      </span>
    )
  }
  if (track.request) {
    return (
      <Badge
        variant={track.request.stage === 'failed' || track.request.stage === 'rejected' ? 'destructive' : 'secondary'}
      >
        {t(requestStageKeys[track.request.stage])}
      </Badge>
    )
  }
  return (
    <span className="flex items-center gap-1.5">
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={pending}
        onClick={() =>
          requestItem(
            { mediaKey: track.mediaKey, kind: 'music', title: track.title },
            {
              onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.music.collection(collectionId) }),
            },
          )
        }
      >
        {t('titleGet')}
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        disabled={downloading || track.downloadStatus === 'unavailable'}
        title={
          track.downloadStatus === 'unavailable'
            ? track.downloadReason
              ? t(musicAvailabilityReasonKeys[track.downloadReason])
              : t('musicTrackUnavailable')
            : t('downloadToLocal')
        }
        aria-label={t('downloadToLocal')}
        onClick={() => {
          setDownloading(true)
          void startLocalDownload(`music-track:${track.mediaKey}`)
            .catch((error) => toast.error(error instanceof Error ? error.message : t('downloadSubmitFailed')))
            .finally(() => setDownloading(false))
        }}
      >
        {downloading ? <LoaderCircle className="animate-spin" /> : <Download />}
      </Button>
    </span>
  )
}

const requestStageKeys = {
  pending: 'requestLinePending',
  searching: 'requestLineSearching',
  waiting: 'requestLineWaiting',
  downloading: 'requestLineArriving',
  completed: 'musicInLibrary',
  failed: 'requestLineFailed',
  rejected: 'requestLineRejected',
} as const satisfies Record<RequestStage, string>

const musicAvailabilityReasonKeys = {
  membership_required: 'musicAvailabilityReason_membership_required',
  purchase_required: 'musicAvailabilityReason_purchase_required',
  trial_only: 'musicAvailabilityReason_trial_only',
  region_restricted: 'musicAvailabilityReason_region_restricted',
  removed_or_unlicensed: 'musicAvailabilityReason_removed_or_unlicensed',
  authentication_required: 'musicAvailabilityReason_authentication_required',
  risk_control: 'musicAvailabilityReason_risk_control',
  rate_limited: 'musicAvailabilityReason_rate_limited',
  provider_unavailable: 'musicAvailabilityReason_provider_unavailable',
  provider_error: 'musicAvailabilityReason_provider_error',
  malformed_response: 'musicAvailabilityReason_malformed_response',
} as const satisfies Record<MusicAvailabilityReason, string>

function EntryLink({ href, children }: { href: string | null; children: ReactNode }) {
  return href ? (
    <Link to={href} className="block">
      {children}
    </Link>
  ) : (
    <span className="block">{children}</span>
  )
}
