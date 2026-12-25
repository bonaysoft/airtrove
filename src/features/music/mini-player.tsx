import { Heart, ListMusic, MicVocal, Pause, Play, SkipBack, SkipForward, Volume2, VolumeX, X } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { useMusicPlayer } from '@/app/providers/music-player'
import { BookMiniPlayer } from '@/features/books/book-mini-player'
import { libraryTrackFavorite, useFavoriteSongs } from '@/shared/lib/hooks/use-music-queries'
import { cn } from '@/shared/lib/utils'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/shared/ui/dropdown-menu'
import { LyricsPanel } from './lyrics-panel'
import { AlbumCover } from './music-chrome'
import { albumPath, formatClock, songPath } from './music-format'

export function MiniPlayer() {
  const { t } = useTranslation()
  const player = useMusicPlayer()
  const favorites = useFavoriteSongs(undefined, Boolean(player.current))
  const [lyricsOpen, setLyricsOpen] = useState(false)
  const track = player.current
  if (player.book) return <BookMiniPlayer />
  if (!track) return null
  const favorite = libraryTrackFavorite(track)
  const song = songPath(track.songKey)
  const liked = favorite ? favorites.has(favorite.mediaKey) : false
  const cover = <AlbumCover url={track.coverUrl} className="size-[52px] rounded-lg" />
  const share = player.duration > 0 ? Math.min(1, player.position / player.duration) : 0

  return (
    <>
      {lyricsOpen ? <LyricsPanel onClose={() => setLyricsOpen(false)} /> : null}
      <section
        aria-label={t('musicNowPlaying')}
        className="fixed right-[calc(0.5rem+var(--safe-right))] bottom-[calc(0.5rem+var(--tab-bar))] left-[calc(0.5rem+var(--safe-left))] z-40 grid h-[68px] grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 rounded-2xl border border-line bg-[color-mix(in_srgb,var(--ground-raise)_92%,transparent)] pr-2.5 pl-2 shadow-[0_20px_50px_color-mix(in_srgb,var(--shadow)_50%,transparent)] backdrop-blur-[24px] sm:right-[calc(1rem+var(--safe-right))] sm:bottom-[calc(1rem+var(--tab-bar))] sm:left-[calc(1rem+var(--safe-left))] sm:h-[72px] sm:pr-[18px] sm:pl-2.5 md:grid-cols-[auto_minmax(0,260px)_auto_1fr_auto] md:gap-5 lg:left-[248px]"
      >
        {track.albumKey !== null ? (
          <Link to={albumPath(track.albumKey)} className="shrink-0" aria-label={track.albumTitle}>
            {cover}
          </Link>
        ) : (
          cover
        )}
        <div className="min-w-0">
          <b className="block truncate font-semibold text-[14px] text-ink md:font-bold md:text-[24px] md:leading-tight">
            {song ? (
              <Link to={song} className="hover:underline">
                {track.title}
              </Link>
            ) : (
              track.title
            )}
          </b>
          <small className="mt-[3px] block truncate text-[12px] text-ink-3">
            {[track.artist, track.albumTitle].filter(Boolean).join(' · ')}
          </small>
        </div>
        <div className="flex items-center gap-1.5">
          <RoundButton label={t('musicPrevious')} onClick={player.previous} className="max-sm:hidden">
            <SkipBack className="size-[18px] fill-current" />
          </RoundButton>
          <button
            type="button"
            aria-label={player.playing ? t('musicPause') : t('musicPlay')}
            onClick={player.toggle}
            className="grid size-[42px] place-items-center rounded-full bg-brand text-brand-ink transition hover:brightness-105 focus-visible:outline-2 focus-visible:outline-brand focus-visible:outline-offset-2"
          >
            {player.playing ? (
              <Pause className="size-[18px] fill-current" />
            ) : (
              <Play className="ml-0.5 size-[18px] fill-current" />
            )}
          </button>
          <RoundButton label={t('musicNext')} onClick={player.next}>
            <SkipForward className="size-[18px] fill-current" />
          </RoundButton>
          <RoundButton label={t('musicLyrics')} pressed={lyricsOpen} onClick={() => setLyricsOpen((open) => !open)}>
            <MicVocal className="size-[18px]" />
          </RoundButton>
        </div>
        <div className="flex items-center gap-2.5 text-[12px] text-ink-3 tabular-nums max-md:hidden">
          <span>{formatClock(player.position)}</span>
          <input
            type="range"
            aria-label={t('musicSeek')}
            min={0}
            max={Math.max(1, Math.round(player.duration))}
            step={1}
            value={Math.round(player.position)}
            onChange={(event) => player.seek(Number(event.target.value))}
            style={{ ['--share' as string]: `${share * 100}%` }}
            className="music-range h-1 flex-1"
          />
          <span>{formatClock(player.duration)}</span>
        </div>
        <div className="flex gap-1 max-md:hidden">
          {favorite ? (
            <SquareButton
              label={liked ? t('musicUnlikeSong') : t('musicLikeSong')}
              pressed={liked}
              onClick={() => favorites.toggle(favorite)}
            >
              <Heart className={cn('size-[18px]', liked && 'fill-current')} />
            </SquareButton>
          ) : null}
          <QueueMenu />
          <VolumeMenu />
          <SquareButton label={t('musicClosePlayer')} onClick={player.close}>
            <X className="size-[18px]" />
          </SquareButton>
        </div>
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-4 bottom-1 h-0.5 overflow-hidden rounded-full bg-glass md:hidden"
        >
          <span className="block h-full bg-ink-2" style={{ width: `${share * 100}%` }} />
        </span>
      </section>
    </>
  )
}

function QueueMenu() {
  const { t } = useTranslation()
  const player = useMusicPlayer()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={t('musicQueue')}
        title={t('musicQueue')}
        className="grid size-9 place-items-center rounded-[9px] text-ink-2 transition-colors hover:bg-glass hover:text-ink"
      >
        <ListMusic className="size-[18px]" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="top" className="max-h-[360px] w-[300px] overflow-y-auto p-1.5">
        <p className="px-2 pt-1 pb-2 font-semibold text-[12px] text-ink-3">{t('musicQueue')}</p>
        {player.queue.map((item, index) => (
          <button
            key={item.id}
            type="button"
            onClick={() => player.jump(index)}
            aria-current={index === player.index ? 'true' : undefined}
            className={cn(
              'flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-[13px] text-ink-2 hover:bg-glass hover:text-ink',
              index === player.index && 'font-semibold text-ink',
            )}
          >
            <span className="w-5 shrink-0 text-right text-ink-3 tabular-nums">{index + 1}</span>
            <span className="min-w-0 flex-1 truncate">{item.title}</span>
            <span className="shrink-0 text-ink-3 tabular-nums">
              {item.durationMs ? formatClock(item.durationMs / 1000) : ''}
            </span>
          </button>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function VolumeMenu() {
  const { t } = useTranslation()
  const player = useMusicPlayer()
  const Icon = player.volume === 0 ? VolumeX : Volume2
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={t('musicVolume')}
        title={t('musicVolume')}
        className="grid size-9 place-items-center rounded-[9px] text-ink-2 transition-colors hover:bg-glass hover:text-ink"
      >
        <Icon className="size-[18px]" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="top" className="w-[200px] px-3 py-3">
        <input
          type="range"
          aria-label={t('musicVolume')}
          min={0}
          max={100}
          value={Math.round(player.volume * 100)}
          onChange={(event) => player.setVolume(Number(event.target.value) / 100)}
          style={{ ['--share' as string]: `${player.volume * 100}%` }}
          className="music-range h-1 w-full"
        />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function RoundButton({
  label,
  pressed,
  onClick,
  className,
  children,
}: {
  label: string
  pressed?: boolean
  onClick: () => void
  className?: string
  children: ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        'grid size-9 place-items-center rounded-full text-ink-2 transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-brand',
        pressed && 'text-brand',
        className,
      )}
    >
      {children}
    </button>
  )
}

function SquareButton({
  label,
  pressed,
  onClick,
  children,
}: {
  label: string
  pressed?: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        'grid size-9 place-items-center rounded-[9px] text-ink-2 transition-colors hover:bg-glass hover:text-ink focus-visible:outline-2 focus-visible:outline-brand',
        pressed && 'text-ink',
      )}
    >
      {children}
    </button>
  )
}
