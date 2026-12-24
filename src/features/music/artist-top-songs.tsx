import type { LibraryTrack } from '@shared/types/library'
import type { MusicArtistTopTrack } from '@shared/types/metadata'
import { Play } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { useMusicPlayer } from '@/app/providers/music-player'
import { useRequestComposer } from '@/features/requests/request-composer'
import { cn } from '@/shared/lib/utils'
import { AlbumCover } from './music-chrome'
import { formatClock, songPath } from './music-format'

const FIRST = 5
const MORE = 10

export function ArtistTopSongs({ songs, held }: { songs: MusicArtistTopTrack[]; held: LibraryTrack[] }) {
  const { t, i18n } = useTranslation()
  const player = useMusicPlayer()
  const [limit, setLimit] = useState(FIRST)
  if (songs.length === 0) return null
  const files = new Map(held.flatMap((track) => (track.songKey ? [[track.songKey, track]] : [])))
  const shown = songs.slice(0, limit)
  const listens = new Intl.NumberFormat(i18n.language, { notation: 'compact', maximumFractionDigits: 1 })
  const next = limit < MORE ? MORE : songs.length
  return (
    <section aria-label={t('musicTopSongs')} className="pb-10">
      <h2 className="px-4 pt-2 pb-3 font-bold text-[20px] text-ink sm:px-[56px]">{t('musicTopSongs')}</h2>
      <ol className="px-1 sm:px-[44px]">
        {shown.map((song, index) => {
          const file = files.get(song.mediaKey) ?? null
          const current = Boolean(file && player.current?.id === file.id)
          const to = songPath(song.mediaKey)
          return (
            <li
              key={song.mediaKey}
              aria-current={current ? 'true' : undefined}
              className="group/song grid h-[60px] grid-cols-[1.5rem_44px_minmax(0,1fr)_auto] items-center gap-3 rounded-[10px] px-3 text-[15px] transition-colors hover:bg-glass sm:grid-cols-[1.5rem_44px_minmax(0,1fr)_minmax(0,14rem)_6rem_auto_3.5rem]"
            >
              <span className="text-center text-[14px] text-ink-3 tabular-nums">{index + 1}</span>
              <AlbumCover url={song.thumbnailUrl} fallbackUrl={song.coverUrl} className="size-11 rounded-[5px]" />
              <span className="min-w-0">
                {to ? (
                  <Link to={to} className={cn('block truncate text-ink hover:underline', current && 'font-bold')}>
                    {song.title}
                  </Link>
                ) : (
                  <span className="block truncate text-ink">{song.title}</span>
                )}
                <span className="block truncate text-[12px] text-ink-3 sm:hidden">
                  {t('musicSongListens', { count: song.listenCount, formatted: listens.format(song.listenCount) })}
                </span>
              </span>
              <span className="truncate text-[13px] text-ink-3 max-sm:hidden">{song.albumTitle ?? ''}</span>
              <span className="text-right text-[13px] text-ink-3 tabular-nums max-sm:hidden">
                {listens.format(song.listenCount)}
              </span>
              <span className="justify-self-end">
                {file ? (
                  <button
                    type="button"
                    aria-label={t('musicPlayTrack', { title: song.title })}
                    onClick={() => player.play([file])}
                    className="grid size-9 place-items-center rounded-full text-ready transition-colors hover:bg-glass"
                  >
                    <Play className="size-4 fill-current" aria-hidden="true" />
                  </button>
                ) : (
                  <RequestSong mediaKey={song.mediaKey} title={song.title} />
                )}
              </span>
              <span className="text-right text-[14px] text-ink-3 tabular-nums max-sm:hidden">
                {song.durationMs ? formatClock(song.durationMs / 1000) : ''}
              </span>
            </li>
          )
        })}
      </ol>
      {songs.length > FIRST ? (
        <button
          type="button"
          onClick={() => setLimit(limit >= songs.length ? FIRST : next)}
          className="mx-4 mt-2 rounded-full px-3 py-1.5 font-semibold text-[13px] text-ink-2 transition-colors hover:bg-glass hover:text-ink sm:mx-[56px]"
        >
          {limit >= songs.length ? t('musicShowFewerSongs') : t('musicShowMoreSongs')}
        </button>
      ) : null}
    </section>
  )
}

function RequestSong({ mediaKey, title }: { mediaKey: string; title: string }) {
  const { t } = useTranslation()
  const { requestItem, pending } = useRequestComposer()
  return (
    <button
      type="button"
      disabled={pending}
      aria-label={t('musicGetSong', { title })}
      onClick={() => requestItem({ mediaKey, kind: 'music', title })}
      className="h-8 rounded-full border border-line px-3 font-semibold text-[12px] text-ink-2 transition-colors hover:bg-glass hover:text-ink disabled:opacity-70"
    >
      {t('titleGet')}
    </button>
  )
}
